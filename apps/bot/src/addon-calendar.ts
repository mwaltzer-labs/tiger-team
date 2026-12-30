import { readStreamBytes } from "@tiger/core/bounded-stream";
import { sha256Hex } from "@tiger/core/crypto";
import { guildLocalDate } from "./stores/guild-date.ts";
import { given } from "./capabilities/given.ts";
import type { DiscordFetch } from "@tiger/core/discord";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import { recordCalendarReceipt } from "./roster-sync.ts";
import { Temporal } from "@js-temporal/polyfill";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { isoDateString, positiveInt, strictFields } from "@tiger/core/schema";
import { authenticateAddonUpdateKey, countAddonAddress, countAddonMember } from "./domain/addon-sync.ts";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import { escapeWowText } from "./addon-strategies.ts";
import { etagMatches, limited, refusal, reply } from "./addon-http.ts";
import { LeaseLost } from "./capabilities/lease.ts";
import type { CalendarAwayNotice } from "./capabilities/away-data.ts";
import { runAwayFile, wakeEventObjects } from "./away-file-action.ts";
import { runAwayList } from "./away-list-action.ts";
import { AWAY_FILE_SAVED_MESSAGE, AWAY_FILE_UNCHANGED_MESSAGE, AwayFileInput } from "./capabilities/away-file.ts";
import { projectCalendarAway } from "./capabilities/away-list.ts";
import { AwayRemoveInput } from "./capabilities/away-remove.ts";
import { runAwayRemove } from "./away-remove-action.ts";
import { rosterDetails, type RosterDetail } from "./events-card-icons.ts";
import { resolveRaidChannelName, selectRunChannel } from "./capabilities/event-create.ts";
import { eventChannels, loadEventActor, loadEventMember, type EventActor, type EventMemberEnv } from "./events-access.ts";
import { eventHeld, eventSignupAllowed, type GuildEvent } from "./events-domain.ts";
import { isMemberRun } from "./capabilities/event-management.ts";
import type { EventNamespace } from "./events-object.ts";
import { ownerRefusalReason } from "./capabilities/event-refusal.ts";
import { managedRun, cancelGuildRun } from "./events-runs.ts";
import { runEventReschedule } from "./events-reschedule-action.ts";
import { runEventSignup, signupChoice, type EventSignupActionOutcome } from "./events-signup-action.ts";
import { readEventWindows, type EventWindowRead } from "./events-page.ts";
import { createGuildRun, runEventEdit } from "./events.ts";
import type { RunDraft } from "./capabilities/events.ts";
import { D1Failed, tryD1 } from "./stores/d1.ts";
import { AddonCalendarStore } from "./stores/addon-calendar-store.ts";
import type { AddonSyncStore } from "./stores/addon-sync-store.ts";
import type { EventAccessStore } from "./stores/event-access-store.ts";
import type { MemberCommandStore } from "./stores/member-command-store.ts";
import type { BotStores } from "./stores/layers.ts";
import { discordFailed } from "./discord-calls.ts";

const MAX_BODY_BYTES = 8_192;

const SNAPSHOT_EVENTS = 80;

const SNAPSHOT_PAST_EVENTS = 40;

const SNAPSHOT_DAYS = 62;

const SNAPSHOT_NAMES = 50;

const SNAPSHOT_NAMES_TOTAL = 1_500;

const SNAPSHOT_AWAY = 10;

const COMMAND_KEEP_MS = 14 * 24 * 60 * 60 * 1000;

const SCHEMA = 1;

export interface CalendarEnv {
  readonly FORM_SECRET?: string | undefined;
  readonly DISCORD_BOT_TOKEN?: string | undefined;
  readonly DISCORD_GUILD_ID?: string | undefined;
  readonly DISCORD_GM_ROLE_ID?: string | undefined;
  readonly DISCORD_RANK_ROLE_IDS?: string | undefined;
  readonly DISCORD_RAID_SIGNUPS_CHANNEL_ID?: string | undefined;
  readonly DISCORD_OPTIONAL_RAIDS_CHANNEL_ID?: string | undefined;
  readonly EVENT_OBJECT?: EventNamespace | undefined;
}

export function calendarText(text: string, max: number): string {
  const clean = text.normalize("NFKC")
    .replace(/[\p{Extended_Pictographic}\p{So}\p{Co}\p{Cs}\u{10000}-\u{10FFFF}\u200B\u200C\u2060\p{Variation_Selector}]|\u200D/gu, "")
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").replace(/ {2,}/gu, " ").trim();

  return escapeWowText(Array.from(clean).slice(0, max).join(""));
}

const tryCalendar = <A>(operation: string, thunk: () => Promise<A>): Effect.Effect<A, D1Failed> =>
  tryD1(`addon-calendar.${operation}`, thunk);

const failCalendar = (operation: string, cause: unknown): Effect.Effect<never, D1Failed> =>
  Effect.fail(new D1Failed({ operation: `addon-calendar.${operation}`, cause }));

type CalendarAccessEnv = EventMemberEnv & { readonly EVENT_OBJECT: EventNamespace };

function memberEnv(env: CalendarEnv): CalendarAccessEnv | null {
  if (env.EVENT_OBJECT === undefined || env.FORM_SECRET === undefined || env.FORM_SECRET === "" || env.DISCORD_BOT_TOKEN === undefined || env.DISCORD_GUILD_ID === undefined) return null;

  const { DISCORD_GM_ROLE_ID, DISCORD_RANK_ROLE_IDS, DISCORD_RAID_SIGNUPS_CHANNEL_ID, DISCORD_OPTIONAL_RAIDS_CHANNEL_ID } = env;

  return {
    FORM_SECRET: env.FORM_SECRET, DISCORD_BOT_TOKEN: env.DISCORD_BOT_TOKEN, DISCORD_GUILD_ID: env.DISCORD_GUILD_ID, EVENT_OBJECT: env.EVENT_OBJECT,
    ...given({ DISCORD_GM_ROLE_ID, DISCORD_RANK_ROLE_IDS, DISCORD_RAID_SIGNUPS_CHANNEL_ID, DISCORD_OPTIONAL_RAIDS_CHANNEL_ID }),
  };
}

function calendarMember(request: Request, now: string): Effect.Effect<{ readonly response: Response } | { readonly memberId: string }, D1Failed, AddonSyncStore> {
  return Effect.gen(function* () {
    const addressRetry = yield* countAddonAddress("calendar", request.headers.get("CF-Connecting-IP") ?? "unknown", now);

    if (addressRetry !== null) return { response: limited(addressRetry) } as const;
    const key = /^Bearer ([a-f0-9]{64})$/u.exec(request.headers.get("Authorization") ?? "")?.[1];
    const member = key === undefined ? null : yield* authenticateAddonUpdateKey(key, now);

    if (member === null) return { response: refusal("unauthorized", 401) } as const;
    const memberRetry = yield* countAddonMember("calendar", member.memberId, now);

    if (memberRetry !== null) return { response: limited(memberRetry) } as const;

    return { memberId: member.memberId } as const;
  });
}

function calendarActor(env: EventMemberEnv, transport: DiscordFetch, memberId: string): Effect.Effect<{ readonly actor: EventActor } | { readonly response: Response } | { readonly notAMember: true }, never, EventAccessStore> {
  return Effect.map(loadEventActor(env, transport, memberId), actor => {
    if (!(actor instanceof Response)) return { actor };

    return actor.status === 403 ? { notAMember: true } : { response: refusal("retryable", 503) };
  });
}

type Attendee = GuildEvent["attendees"][number];

interface SnapshotRow {
  readonly name: string;
  readonly seq: number;
  readonly class: string;
  readonly seat: "melee" | "ranged" | "";
  readonly group?: number;
  readonly character?: string;
}

interface SnapshotOption {
  readonly id: string;
  readonly label: string;
  readonly capacity: number | null;
  readonly allowed: boolean;
  readonly confirmed_count: number;
  readonly waiting_count: number;
  readonly confirmed: readonly string[];
  readonly waiting: readonly string[];
  readonly confirmed_rows: readonly SnapshotRow[];
  readonly waiting_rows: readonly SnapshotRow[];
}

const unix = (instant: string): number => Math.floor(Date.parse(instant) / 1_000);

interface LocalClock {
  readonly date: string;
  readonly time: string;
}

function clockIn(instant: string, zone: string): LocalClock {
  const at = Temporal.Instant.from(instant);

  const local = (() => {
    try { return at.toZonedDateTimeISO(zone); } catch { return at.toZonedDateTimeISO(GUILD_TIME_ZONE); }
  })();

  return { date: local.toPlainDate().toString(), time: local.toPlainTime().toString({ smallestUnit: "minute" }) };
}

function memberName(displayName: string): string {
  const name = calendarText(displayName, 32);

  return name === "" ? "Guild member" : name;
}

interface NameBudget { left: number }

function pickNames(list: readonly Attendee[], budget: NameBudget): readonly Attendee[] {
  const taken = list.slice(0, Math.min(SNAPSHOT_NAMES, budget.left));

  budget.left -= taken.length;

  return taken;
}

interface RosterPick {
  readonly confirmed: readonly Attendee[];
  readonly waiting: readonly Attendee[];
}

function pickRosters(events: readonly GuildEvent[], budget: NameBudget): ReadonlyMap<string, RosterPick> {
  const picks = new Map<string, RosterPick>();

  for (const event of events) {
    const ordered = [...event.attendees].sort((a, b) => a.sequence - b.sequence);

    for (const option of event.options) {
      const here = ordered.filter(attendee => attendee.optionId === option.id);

      picks.set(`${event.id}\t${option.id}`, { confirmed: pickNames(here.filter(attendee => attendee.status === "confirmed"), budget), waiting: pickNames(here.filter(attendee => attendee.status === "waiting"), budget) });
    }
  }

  return picks;
}

type Details = ReadonlyMap<string, RosterDetail>;

function rowsOf(event: GuildEvent, list: readonly Attendee[], details: Details): readonly SnapshotRow[] {
  return list.map(attendee => {
    const detail = details.get(`${event.id}\t${attendee.memberId}`);

    const written = detail?.character === undefined ? "" : calendarText(detail.character, 40);
    const character = Buffer.byteLength(written) > 128 ? "" : written;

    const base: SnapshotRow = { name: memberName(detail?.character ?? attendee.displayName), seq: Math.max(1, attendee.sequence), class: detail?.class ?? "", seat: detail?.seat ?? "" };
    const named = character === "" ? base : { ...base, character };

    return detail?.group === undefined ? named : { ...named, group: detail.group };
  });
}

function snapshotEvent(event: GuildEvent, actor: EventActor, now: string, picks: ReadonlyMap<string, RosterPick>, details: Details) {
  const organizerRun = isMemberRun(event) && event.creatorId === actor.memberId;
  const manages = actor.canManage || organizerRun;
  const mine = event.attendees.find(attendee => attendee.memberId === actor.memberId);
  const clock = clockIn(event.startsAt, event.timeZone);

  const options: SnapshotOption[] = event.options.map(option => {
    const here = event.attendees.filter(attendee => attendee.optionId === option.id);
    const pick = picks.get(`${event.id}\t${option.id}`) ?? { confirmed: [], waiting: [] };
    const confirmed = rowsOf(event, pick.confirmed, details);
    const waiting = rowsOf(event, pick.waiting, details);

    return {
      id: option.id, label: calendarText(option.label, 60), capacity: event.unofficial ? null : option.capacity, allowed: eventSignupAllowed(event, option.id, actor.roles),
      confirmed_count: here.filter(attendee => attendee.status === "confirmed").length, waiting_count: here.filter(attendee => attendee.status === "waiting").length,
      confirmed: confirmed.map(row => row.name), waiting: waiting.map(row => row.name), confirmed_rows: confirmed, waiting_rows: waiting,
    };
  });

  return {
    id: event.id, version: event.version, kind: event.kind, unofficial: event.unofficial, optional: event.optional === true, title: calendarText(event.title, 120), notes: calendarText(event.description, 300),
    starts_at: unix(event.startsAt), ends_at: unix(event.endsAt), signup_closes_at: Math.min(unix(event.signupClosesAt ?? event.startsAt), unix(event.endsAt)),
    day: guildLocalDate(event.startsAt), local_date: clock.date, local_time: clock.time, time_zone: event.timeZone, status: event.status, held: eventHeld(event), capacity: event.capacity,
    mine_organizer: event.creatorId === actor.memberId,
    can_edit: manages && event.status !== "cancelled" && Date.parse(event.startsAt) > Date.parse(now),
    can_cancel: manages && event.status !== "cancelled" && Date.parse(event.endsAt) > Date.parse(now),
    mine: mine === undefined ? null : { option: mine.optionId, status: mine.status },
    options,
  };
}

const addDays = (day: string, days: number): string => Temporal.PlainDate.from(day).add({ days }).toString();

function coverage(ended: EventWindowRead, coming: EventWindowRead, listed: readonly GuildEvent[], trimmed: boolean, today: Temporal.ZonedDateTime, until: string) {
  const more = coming.cut || trimmed;
  const earliestEnded = ended.events.map(event => event.startsAt).sort()[0];
  const last = listed.at(-1);
  const monthStart = today.with({ day: 1 }).toPlainDate().toString();
  const to = more && last !== undefined ? addDays(guildLocalDate(last.startsAt), -1) : guildLocalDate(until);
  const toDay = to < today.toPlainDate().toString() ? today.toPlainDate().toString() : to;
  const from = ended.cut && earliestEnded !== undefined ? addDays(guildLocalDate(earliestEnded), 1) : monthStart;

  return { covers_from: from > toDay ? toDay : from, covers_to: toDay, more };
}

class NotAMember extends Error {}

function readSnapshotAway(memberId: string, now: string): Effect.Effect<readonly CalendarAwayNotice[], D1Failed, MemberCommandStore> {
  return Effect.flatMap(runAwayList({ memberId, source: "addon", now }), result =>
    Match.value(result).pipe(
      Match.discriminator("kind")("loaded", "empty", current => Effect.succeed(projectCalendarAway(current.decision).slice(0, SNAPSHOT_AWAY))),
      Match.discriminatorsExhaustive("kind")({
        refused: current => failCalendar("readSnapshotAway", new NotAMember(current.decision.message)),
        unavailable_evidence: current => failCalendar("readSnapshotAway", new Transient(current.decision.message)),
      }),
    ),
  );
}

export function buildCalendarReply(env: CalendarAccessEnv, transport: DiscordFetch, actor: EventActor, now: string) {
  const today = Temporal.Instant.from(now).toZonedDateTimeISO(GUILD_TIME_ZONE);
  const until = Temporal.Instant.from(now).add({ hours: SNAPSHOT_DAYS * 24 }).toString();
  const keep = (event: GuildEvent): boolean => event.status !== "cancelled";

  return Effect.gen(function* () {
    const [ended = { events: [], cut: false }, coming = { events: [], cut: false }] = yield* readEventWindows(env, transport, actor, env.EVENT_OBJECT, [
      { period: "past", at: now, since: today.with({ day: 1 }).startOfDay().toInstant().toString(), limit: SNAPSHOT_PAST_EVENTS, keep },
      { period: "upcoming", at: now, until, limit: SNAPSHOT_EVENTS, keep },
    ]);

    const away = yield* readSnapshotAway(actor.memberId, now);
    const merged = [...ended.events, ...coming.events].sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt) || (a.id < b.id ? -1 : 1));
    const listed = merged.slice(0, SNAPSHOT_EVENTS);
    const picks = pickRosters(listed, { left: SNAPSHOT_NAMES_TOTAL });

    const details = yield* rosterDetails(listed.flatMap(event => event.options.flatMap(option => {
      const pick = picks.get(`${event.id}\t${option.id}`);

      return [...pick?.confirmed ?? [], ...pick?.waiting ?? []].map(attendee => ({ eventId: event.id, memberId: attendee.memberId, optionId: attendee.optionId }));
    })));

    const content = {
      schema: SCHEMA,
      viewer: { can_manage: actor.canManage, can_create: actor.canManage ? ["dungeon", "battleground", "raid", "general"] : ["dungeon", "battleground"] },
      away,
      ...coverage(ended, coming, listed, merged.length > listed.length, today, until),
      events: listed.map(event => snapshotEvent(event, actor, now, picks, details)),
    } as const;

    return { ...content, revision: `k1-${yield* tryCalendar("sha256Hex", () => sha256Hex(JSON.stringify(content)))}` };
  });
}

export function calendarMembership(env: CalendarEnv, transport: DiscordFetch, memberId: string): Effect.Effect<Response | true | null> {
  const access = memberEnv(env);

  if (access === null) return Effect.succeed(null);

  return Effect.map(loadEventMember(access, transport, memberId), member => {
    if (!(member instanceof Response)) return true;

    return member.status === 403 ? refusal("unauthorized", 401) : refusal("retryable", 503);
  });
}

export function memberCalendar(env: CalendarEnv, transport: DiscordFetch, member: string, now: string) {
  return Effect.gen(function* () {
    const access = memberEnv(env);

    if (access === null) return null;
    const caller = yield* calendarActor(access, transport, member);

    if ("response" in caller) return caller.response;

    if ("notAMember" in caller) return refusal("unauthorized", 401);

    return { body: yield* buildCalendarReply(access, transport, caller.actor, now), canManageRosters: caller.actor.canManageRosters };
  });
}

function snapshot(request: Request, env: CalendarEnv, now: string, transport: DiscordFetch): Effect.Effect<Response, D1Failed, BotStores> {
  return Effect.gen(function* () {
    const auth = yield* calendarMember(request, now);

    if ("response" in auth) return auth.response;
    const calendar = yield* memberCalendar(env, transport, auth.memberId, now);

    if (calendar === null) return refusal("retryable", 503);

    if (calendar instanceof Response) return calendar;
    const { body, canManageRosters } = calendar;
    const etag = `"${body.revision}"`;
    const headers = { ETag: etag, "Cache-Control": "private, no-cache", "X-Robots-Tag": "noindex, nofollow" };

    const cached = request.headers.get("If-None-Match");

    if (cached === etag && canManageRosters) {
      yield* recordCalendarReceipt(auth.memberId, body.events, now).pipe(
        Effect.catch(() => Effect.sync(() => console.warn("Could not record calendar receipt."))),
      );
    }

    if (etagMatches(cached, etag)) return new Response(null, { status: 304, headers });

    return Response.json(body, { headers });
  }).pipe(
    Effect.catchDefect(defect => failCalendar("snapshot", defect)),
    Effect.catch(error => {
      if (error.cause instanceof LeaseLost) return Effect.fail(error);

      return Effect.succeed(error.cause instanceof NotAMember ? refusal("unauthorized", 401) : refusal("retryable", 503));
    }),
  );
}

const commandId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9:_-]{8,120}$/u));

const eventId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{16}$/u));

const version = positiveInt;

const day = isoDateString;

const clock = Schema.String.check(Schema.isPattern(/^\d{2}:\d{2}$/u));

const title = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(120));

const notes = Schema.Trim.check(Schema.isMaxLength(2_000));

const limit = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(500));

const commandSchema = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("signup"),
    command_id: commandId,
    event_id: eventId,
    option: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(60)),
  }),
  Schema.Struct({ op: Schema.Literal("withdraw"), command_id: commandId, event_id: eventId }),
  Schema.Struct({
    op: Schema.Literal("away"),
    command_id: commandId,
    from: AwayFileInput.fields.from,
    to: AwayFileInput.fields.to,
    reason: AwayFileInput.fields.reason,
  }),
  Schema.Struct({ op: Schema.Literal("away_remove"), command_id: commandId, notice_id: AwayRemoveInput.fields.noticeId }),
  Schema.Struct({
    op: Schema.Literal("create"), command_id: commandId, kind: Schema.Literals(["dungeon", "battleground", "raid", "general"]), title, notes: Schema.optional(notes),
    date: day, time: clock, time_zone: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64))), duration_minutes: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(15), Schema.isLessThanOrEqualTo(1_440))),
    capacity: Schema.optional(Schema.NullOr(limit)), raid_size: Schema.optional(Schema.Literals([10, 20, 40])), optional: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({ op: Schema.Literal("edit"), command_id: commandId, event_id: eventId, version, title: Schema.optional(title), notes: Schema.optional(notes), capacity: Schema.optional(Schema.NullOr(limit)), optional: Schema.optional(Schema.Boolean) })
    .pipe(Schema.check(Schema.makeFilter(value => value.title !== undefined || value.notes !== undefined || value.capacity !== undefined || value.optional !== undefined))),
  Schema.Struct({ op: Schema.Literal("reschedule"), command_id: commandId, event_id: eventId, version, date: day, time: clock }),
  Schema.Struct({ op: Schema.Literal("cancel"), command_id: commandId, event_id: eventId, version }),
]);

const decodeCommand = Schema.decodeUnknownOption(commandSchema, strictFields);

type Command = typeof commandSchema.Type;

const AWAY_REMOVED_MESSAGE = "The away notice is removed.";

type Decision =
  | { readonly outcome: "applied"; readonly result: string; readonly message: string; readonly eventId: string; readonly settled?: boolean }
  | { readonly outcome: "refused"; readonly reason: string; readonly message: string; readonly eventId: string }
  | { readonly outcome: "claim_lost" };

class Transient extends Error {}

class EditNotStarted extends Transient {}

class BadRequest extends Error {}

function createRefusal(status: number): string {
  if (status === 403) return "not_allowed";

  if (status === 400) return "invalid";

  return status === 404 ? "not_found" : "conflict";
}

function refused(reason: string, message: string, id = ""): Decision {
  return { outcome: "refused", reason, message, eventId: id };
}

function fromSignupOutcome(saved: Extract<EventSignupActionOutcome, { kind: "applied" }>): Decision {
  const { event, decision } = saved;

  if (saved.signup === null) {
    return saved.outcome === "withdrawn"
      ? { outcome: "applied", result: "withdrawn", message: "You are off this event.", eventId: event.id }
      : { outcome: "applied", result: "unchanged", message: "You had no signup. Nothing was changed.", eventId: event.id };
  }

  const label = calendarText(saved.signup.role, 60);

  if (saved.outcome === "unchanged") {
    return { outcome: "applied", result: "unchanged", message: `You are signed up already as ${label}.`, eventId: event.id };
  }

  if (saved.outcome === "waiting") {
    return { outcome: "applied", result: "waiting", message: `${decision.receipt.unofficial ? "The group" : "That role"} is full. You are on the waiting list as ${label}.`, eventId: event.id };
  }

  return { outcome: "applied", result: "confirmed", message: `You are in the group as ${label}.`, eventId: event.id };
}

function runCommand(env: CalendarAccessEnv, transport: DiscordFetch, actor: EventActor, command: Command, { claim, takeover }: CommandOwnership): Effect.Effect<Decision, D1Failed, BotStores> {
  const objects = env.EVENT_OBJECT;
  const { claimedAt: now, commandId, digest } = claim;
  const operation = { id: `addon:${commandId}`, digest };

  return Match.value(command).pipe(
    Match.withReturnType<Effect.Effect<Decision, D1Failed, BotStores>>(),
    Match.discriminator("op")("signup", "withdraw", current => Effect.gen(function* () {
      const result = yield* runEventSignup(env, transport, {
        memberId: actor.memberId,
        verifiedMember: actor,
        eventId: current.event_id,
        operationId: commandId,
        source: "addon",
        now,
        choice: signupChoice(current.op === "withdraw" ? null : current.option),
        legacyOperation: operation,
      });

      if (result.kind === "applied") return fromSignupOutcome(result);

      if (result.kind === "invalid") return yield* failCalendar("signup", new BadRequest(result.error.message));
      const failure = result.decision;

      if (failure.outcome !== "refused") return yield* failCalendar("signup", new Transient(failure.message));

      if (failure.reason === "key_conflict") return refused("key_conflict", failure.message);

      const reason = failure.status === 409 && failure.message.startsWith("This event changed.") ? "stale" : failure.reason;

      return refused(reason, calendarText(failure.message, 200), current.event_id);
    })),
    Match.discriminator("op")("edit", "reschedule", current => Effect.gen(function* () {
      const request = { memberId: actor.memberId, verifiedMember: actor, eventId: current.event_id, version: current.version, operation, requireReceiptLookup: takeover, now };

      const result = current.op === "edit"
        ? yield* runEventEdit(env, transport, {
          ...request,
          source: "guild_run",
          change: { title: current.title, description: current.notes, capacity: current.capacity, optional: current.optional },
        })
        : yield* runEventReschedule(env, transport, { ...request, source: "addon", date: current.date, time: current.time });

      if (result.kind === "applied") {
        return current.op === "edit"
          ? { outcome: "applied", result: "edited", message: "The event is saved.", eventId: result.event.id }
          : { outcome: "applied", result: "moved", message: "The new time is saved.", eventId: result.event.id };
      }

      if (result.kind === "invalid") return yield* failCalendar("edit", new BadRequest(result.error.message));
      const failure = result.decision;

      if (failure.outcome === "unavailable_evidence") return yield* failCalendar("edit", new EditNotStarted(failure.message));

      if (failure.outcome !== "refused") return yield* failCalendar("edit", new Transient(failure.message));

      if (failure.reason === "key_conflict") return refused("key_conflict", failure.message);

      return refused(failure.reason, calendarText(failure.message, 200), current.event_id);
    })),
    Match.discriminatorsExhaustive("op")({
      away: current => Effect.gen(function* () {
        const message = calendarText(AWAY_FILE_SAVED_MESSAGE, 200);

        const result = yield* runAwayFile({
          memberId: actor.memberId, source: "addon", now,
          calendarClaim: { ...claim, message },
          wakeAwayEvents: wakeEventObjects(env.EVENT_OBJECT),
          from: current.from, to: current.to, reason: current.reason,
        });

        return yield* Match.value(result).pipe(
          Match.withReturnType<Effect.Effect<Decision, D1Failed, AddonCalendarStore>>(),
          Match.discriminatorsExhaustive("kind")({
            applied: currentResult => {
              const saved = currentResult.decision.outcome === "saved";

              return Effect.succeed({ outcome: "applied", result: currentResult.decision.outcome, message: saved ? message : calendarText(AWAY_FILE_UNCHANGED_MESSAGE, 200), eventId: "", settled: saved });
            },
            invalid: currentResult => failCalendar("away", new BadRequest(currentResult.error.message)),
            refused: currentResult => {
              const { reason, message: refusalMessage } = currentResult.decision;
              const invalid = reason === "invalid_dates" || reason === "past_dates" || reason === "invalid_reason";

              return Effect.succeed(refused(invalid ? "invalid" : "not_allowed", calendarText(refusalMessage, 200)));
            },
            unavailable_evidence: currentResult => Effect.gen(function* () {
              const row = yield* readRecord(claim.memberId, claim.commandId);

              if (row?.outcome !== "pending" || row.reason !== claim.token) return { outcome: "claim_lost" };

              return yield* failCalendar("away", new Transient(currentResult.decision.message));
            }),
            unknown_commit: currentResult => failCalendar("away", new Transient(currentResult.decision.message)),
          }),
        );
      }),
      away_remove: current => Effect.flatMap(runAwayRemove({
        memberId: actor.memberId,
        noticeId: current.notice_id,
        source: "addon",
        calendarClaim: { ...claim, message: AWAY_REMOVED_MESSAGE },
      }), result => Match.value(result).pipe(
        Match.withReturnType<Effect.Effect<Decision, D1Failed>>(),
        Match.discriminator("kind")("unavailable_evidence", "unknown_commit", currentResult =>
          failCalendar("away_remove", new Transient(currentResult.decision.message)),
        ),
        Match.discriminatorsExhaustive("kind")({
          applied: currentResult => Effect.succeed({
            outcome: "applied",
            result: currentResult.decision.outcome,
            message: AWAY_REMOVED_MESSAGE,
            eventId: "",
            settled: currentResult.decision.outcome === "removed",
          }),
          claim_lost: () => Effect.succeed({ outcome: "claim_lost" }),
          invalid: currentResult => failCalendar("away_remove", new BadRequest(currentResult.error.message)),
          refused: currentResult => Effect.succeed(refused(
            currentResult.decision.reason === "not_found" ? "not_found" : "not_allowed",
            currentResult.decision.reason === "not_found" ? "That is not one of your open away notices." : "Only raid ranks can manage away notices.",
          )),
        }),
      )),
      create: current => {
        if (current.kind !== "raid" && (current.raid_size !== undefined || current.optional !== undefined) || current.kind !== "battleground" && current.kind !== "general" && current.capacity !== undefined) {
          return Effect.succeed(refused("invalid", "Only a raid takes a raid size or the optional flag. Only a battleground run or a guild event takes a group limit."));
        }

        const draft: RunDraft = {
          kind: current.kind === "general" ? "event" : current.kind, title: current.title, description: current.notes,
          date: current.date, time: current.time, timeZone: current.time_zone, durationMinutes: current.duration_minutes,
          capacity: current.capacity,
          raid: current.kind === "raid" ? { size: current.raid_size ?? 10, official: true, optional: current.optional } : undefined,
        };

        return Effect.flatMap(createGuildRun(env, transport, actor, draft, operation.id, now, "addon"), (created): Effect.Effect<Decision, D1Failed> => {
          if ("error" in created) {
            if (created.status === 503) return failCalendar("create", new Transient(created.error));

            return Effect.succeed(refused(createRefusal(created.status), calendarText(created.error, 200)));
          }

          return Effect.succeed({ outcome: "applied", result: "created", message: `Created ${calendarText(created.event.title, 80)}.`, eventId: created.event.id });
        });
      },
      cancel: current => Effect.map(cancelGuildRun(env, objects, transport, actor, current.event_id, current.version, now, "addon"), result => {
        if ("error" in result) return refused(ownerRefusalReason(result.status, result.error), calendarText(result.error, 200), current.event_id);

        return { outcome: "applied", result: "cancelled", message: "The event is cancelled.", eventId: result.event.id };
      }),
    }),
  );
}

const recordSchema = Schema.Struct({
  op: Schema.String, digest: Schema.String, outcome: Schema.Literals(["pending", "applied", "refused"]), reason: Schema.String, message: Schema.String, event_id: Schema.String, result: Schema.String, created_at: Schema.String,
});

const decodeRecord = Schema.decodeUnknownSync(recordSchema);

type CommandRecord = typeof recordSchema.Type;

interface CommandOwnership {
  readonly claim: CommandClaim;
  readonly takeover: boolean;
}

interface CommandClaim {
  readonly memberId: string;
  readonly commandId: string;
  readonly digest: string;
  readonly token: string;
  readonly claimedAt: string;
}

const CLAIM_STALE_MS = 2 * 60 * 1000;

function readRecord(memberId: string, id: string): Effect.Effect<CommandRecord | null, D1Failed, AddonCalendarStore> {
  return Effect.flatMap(AddonCalendarStore, store => store.readCommand(memberId, id)).pipe(
    Effect.flatMap(row => row === null
      ? Effect.succeed(null)
      : Effect.try({ try: () => decodeRecord(row), catch: cause => new D1Failed({ operation: "addon-calendar.decodeRecord", cause }) })),
  );
}

function recordReply(record: Pick<CommandRecord, "outcome" | "reason" | "message" | "event_id" | "result">): Response {
  return reply({ outcome: record.outcome, reason: record.reason, message: record.message, event_id: record.event_id, result: record.result });
}

function refusalReply(reason: string, message: string): Response {
  return reply({ outcome: "refused", reason, message, event_id: "", result: "" });
}

const keyConflict = (): Response => refusalReply("key_conflict", "This command id was used for another command.");

function isEventEdit(command: Command): command is Extract<Command, { op: "edit" | "reschedule" }> {
  return command.op === "edit" || command.op === "reschedule";
}

type Replay = (record: CommandRecord) => Effect.Effect<Response, D1Failed>;

function storedReply(record: CommandRecord, digest: string, command: Command, env: CalendarAccessEnv, actor: EventActor, transport: DiscordFetch): Effect.Effect<Response, D1Failed> {
  if (record.digest !== digest) return Effect.succeed(keyConflict());

  if (record.outcome === "pending") return Effect.succeed(refusal("retryable", 503));

  if (record.outcome === "refused") return Effect.succeed(recordReply(record));

  return Effect.gen(function* () {
    if (isEventEdit(command)) {
      const current = yield* managedRun(env, env.EVENT_OBJECT, transport, actor, command.event_id).pipe(discordFailed("addon-calendar.managedRun"));

      if ("error" in current) return refusalReply(current.status === 404 ? "not_found" : "not_allowed", calendarText(current.error, 200));
    }

    if (command.op === "create") {
      const officer = command.kind === "general" || command.kind === "raid";
      const denied = () => refusalReply("not_allowed", "This event is no longer available.");

      if (officer && !actor.canManage) return denied();
      const channels = yield* eventChannels(env, transport, actor, officer ? "manage" : "organize").pipe(discordFailed("addon-calendar.eventChannels"));
      const config = { officialRaidsChannelId: env.DISCORD_RAID_SIGNUPS_CHANNEL_ID, optionalRaidsChannelId: env.DISCORD_OPTIONAL_RAIDS_CHANNEL_ID };
      const name = command.kind === "raid" ? resolveRaidChannelName(config.optionalRaidsChannelId, command) : "lfg";

      const expected = command.kind === "general"
        ? channels.filter(channel => channel.name.toLowerCase() === "events").map(channel => channel.id)
        : [selectRunChannel(config, channels, name)];

      const stub = env.EVENT_OBJECT.getByName(record.event_id);
      const event = yield* tryCalendar("readEvent", () => stub.read());

      if (event === null || event.id !== record.event_id || event.creatorId !== actor.memberId || expected.length !== 1 || event.channelId !== expected[0]) return denied();
    }

    return recordReply(record);
  });
}

function latestReply(memberId: string, id: string, replay: Replay): Effect.Effect<Response, D1Failed, AddonCalendarStore> {
  return Effect.flatMap(readRecord(memberId, id), current => current === null ? Effect.succeed(refusal("retryable", 503)) : replay(current));
}

function claimCommand(memberId: string, command: Command, digest: string, now: string, replay: Replay): Effect.Effect<CommandOwnership | { readonly response: Response }, D1Failed, AddonCalendarStore> {
  return Effect.gen(function* () {
    const store = yield* AddonCalendarStore;
    const token = `claim:${crypto.randomUUID()}`;
    const claim: CommandClaim = { memberId, commandId: command.command_id, digest, token, claimedAt: now };
    const claimed = yield* store.insertCommandClaim(memberId, command.command_id, command.op, digest, token, now);

    if (claimed) return { claim, takeover: false };
    const prior = yield* readRecord(memberId, command.command_id);

    if (prior === null) return { response: refusal("retryable", 503) };

    if (prior.outcome === "pending" && prior.digest === digest && (prior.reason === "retry_move" || Date.parse(now) - Date.parse(prior.created_at) >= CLAIM_STALE_MS)) {
      const taken = yield* store.takeoverCommandClaim(token, now, memberId, command.command_id, digest, prior.reason, prior.created_at);

      if (taken) return { claim, takeover: true };

      return { response: yield* latestReply(memberId, command.command_id, replay) };
    }

    return { response: yield* replay(prior) };
  });
}

function releaseClaim(claim: CommandClaim, keepEditKey = false): Effect.Effect<void, D1Failed, AddonCalendarStore> {
  return Effect.flatMap(AddonCalendarStore, store => store.releaseCommandClaim(keepEditKey, claim.memberId, claim.commandId, claim.digest, claim.token, claim.claimedAt));
}

function settle(claim: CommandClaim, decision: Exclude<Decision, { readonly outcome: "claim_lost" }>, replay: Replay): Effect.Effect<Response, D1Failed, AddonCalendarStore> {
  const row = decision.outcome === "applied"
    ? { outcome: decision.outcome, reason: "", message: decision.message, event_id: decision.eventId, result: decision.result }
    : { outcome: decision.outcome, reason: decision.reason, message: decision.message, event_id: decision.eventId, result: "" };

  if (decision.outcome === "applied" && decision.settled) return Effect.succeed(recordReply(row));

  return Effect.flatMap(AddonCalendarStore, store => store.settleCommand({
    outcome: row.outcome,
    reason: row.reason,
    message: row.message,
    eventId: row.event_id,
    result: row.result,
    memberId: claim.memberId,
    commandId: claim.commandId,
    digest: claim.digest,
    token: claim.token,
    claimedAt: claim.claimedAt,
  })).pipe(
    Effect.flatMap(updated => updated ? Effect.succeed(recordReply(row)) : latestReply(claim.memberId, claim.commandId, replay)),
  );
}

async function readCommand(request: Request): Promise<Command | null> {
  try {
    const bytes = await readStreamBytes(request.body, MAX_BODY_BYTES);

    if (bytes === null) return null;
    const parsed = decodeCommand(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));

    return Option.isSome(parsed) ? parsed.value : null;
  } catch {
    return null;
  }
}

function action(request: Request, env: CalendarEnv, now: string, transport: DiscordFetch): Effect.Effect<Response, D1Failed, BotStores> {
  return Effect.gen(function* () {
    const auth = yield* calendarMember(request, now);

    if ("response" in auth) return auth.response;
    const command = yield* tryCalendar("readCommand", () => readCommand(request));

    if (command === null) return refusal("bad_request", 400);
    const digest = yield* tryCalendar("sha256Hex", () => sha256Hex(JSON.stringify(command)));
    const access = memberEnv(env);

    if (access === null) return refusal("retryable", 503);
    const caller = yield* calendarActor(access, transport, auth.memberId);

    if ("response" in caller) return caller.response;

    if ("notAMember" in caller) return refusal("unauthorized", 401);
    const replay: Replay = record => storedReply(record, digest, command, access, caller.actor, transport);
    const ownership = yield* claimCommand(auth.memberId, command, digest, now, replay);

    if ("response" in ownership) return ownership.response;

    return yield* Effect.gen(function* () {
      const decision = yield* runCommand(access, transport, caller.actor, command, ownership);

      if (decision.outcome === "claim_lost") {
        return yield* latestReply(ownership.claim.memberId, ownership.claim.commandId, replay);
      }

      if (decision.outcome === "refused" && decision.reason === "key_conflict") {
        yield* releaseClaim(ownership.claim);

        return keyConflict();
      }

      if (ownership.takeover && isEventEdit(command) && decision.outcome === "refused"
        && (decision.reason === "not_allowed" || decision.reason === "not_found" || decision.reason === "unauthorized")) {
        yield* releaseClaim(ownership.claim, true);

        return refusalReply(decision.reason, decision.message);
      }

      return yield* settle(ownership.claim, decision, replay);
    }).pipe(
      Effect.catchDefect(defect => failCalendar("action", defect)),
      Effect.catch(error => Effect.gen(function* () {
        const beforeEdit = error.cause instanceof EditNotStarted || error.cause instanceof BadRequest;

        yield* releaseClaim(ownership.claim, isEventEdit(command) && (ownership.takeover || !beforeEdit));

        if (error.cause instanceof BadRequest) return refusal("bad_request", 400);

        return yield* Effect.fail(error);
      })),
    );
  }).pipe(
    Effect.catchDefect(defect => failCalendar("action", defect)),
    Effect.catch(() => Effect.succeed(refusal("retryable", 503))),
  );
}

export function handleCalendarRequest(request: Request, env: CalendarEnv, now: string, transport: DiscordFetch): Effect.Effect<Response, D1Failed, BotStores> {
  return new URL(request.url).pathname === "/api/addon/calendar" ? snapshot(request, env, now, transport) : action(request, env, now, transport);
}

export function pruneCalendarCommands(now: string): Effect.Effect<void, D1Failed, AddonCalendarStore> {
  const cutoff = new Date(Date.parse(now) - COMMAND_KEEP_MS).toISOString();

  return Effect.flatMap(AddonCalendarStore, store => store.pruneCommands(cutoff));
}
