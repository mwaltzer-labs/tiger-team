import type { EventRefusalStatus } from "./capabilities/event-refusal.ts";
import { IDEMPOTENCY_KEY_PATTERN } from "./capabilities/roster-save.ts";
import type { RunDetails as RunEdit, RunDraft } from "./capabilities/events.ts";
import { failedAction, type EventActionOutcome } from "./events-action-outcome.ts";
import { readStreamText } from "@tiger/core/bounded-stream";
import type { DiscordFetch } from "@tiger/core/discord";
import { toError } from "@tiger/core/error";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Match from "effect/Match";
import * as Effect from "effect/Effect";
import { recoverEffectWith, reportDefect } from "./background-failures.ts";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { isoDateString, looseStruct, positiveInt, strictFields } from "@tiger/core/schema";
import { findLeaseLost } from "./capabilities/lease.ts";
import { RequestTime, runEffect } from "./capabilities/contract.ts";
import {
  EventEditAccess,
  EventEditCommitUnknown,
  EventEditDenied,
  EventEditEvidenceUnavailable,
  EventEditOwner,
  EventEditRequest,
  eventEdit,
  type EventEditFailure,
  type EventEditInput,
  type EventEditOutput,
  type EventEditOwnerResult,
  type EventEditRequestContext,
  type EventEditTarget,
  type PreparedEventEdit,
} from "./capabilities/event-edit.ts";
import type { EditOperation as EventEditOperation } from "./capabilities/event-edit-receipt.ts";
import { memberReport } from "./discord-report.ts";
import { D1Failed } from "./stores/d1.ts";
import { EventAccessStore } from "./stores/event-access-store.ts";
import { EventIndexStore } from "./stores/event-index-store.ts";
import { EventRaidStore } from "./stores/event-raid-store.ts";
import { type BotStores } from "./stores/layers.ts";
import { readRaid } from "./domain/raid-commands.ts";
import { eventSignupOperation } from "./capabilities/event-signup.ts";
import { channelRefusalMessage, resolveRaidChannelName, selectRunChannel, type EventCreateChannelConfig, type EventCreateRefusalReason, type EventCreateSource } from "./capabilities/event-create.ts";
import { type EventCancelActionOutcome, runEventCancel } from "./events-cancel-action.ts";
import { type EventCancelSeriesActionOutcome, runEventCancelSeries } from "./events-cancel-series-action.ts";
import { canManageRun, isMemberRun } from "./capabilities/event-management.ts";
import { loadEventCreateChannels, retryEventRepeatCreate, runEventCreate, type EventCreateActionOutcome } from "./events-create-action.ts";
import { runEventDelete } from "./events-delete-action.ts";
import { type EventPublishActionOutcome, runEventPublish } from "./events-publish-action.ts";
import { type EventSignupActionOutcome, runEventSignup, signupChoice } from "./events-signup-action.ts";
import { applyRaidWithdrawal } from "./raid-event-signup.ts";
import { activityMode } from "./events-activity-mode.ts";
import { openDungeonForm, parseDungeonForm, readDungeonFormId, dungeonPostId, dungeonLauncherMessage } from "./dungeon-form.ts";
import { rosterApi, openRosterActivity } from "./events-rosters.ts";
import { streamFromProducer } from "./events-roster-stream.ts";
import { queueChannelMessage } from "./raid-post-queue.ts";
import { accessible, applyEventSignup, checkEditReplay, managedRun, peekRunEdit, type AuthorizedEditTarget, type VerifiedEvent, RAID_OFFICER_ONLY, raidSignupRefusal, type RunCreateEnv } from "./events-runs.ts";
import type { RaidJobEnv } from "./raid-jobs.ts";
import { DUNGEON_DURATION_MINUTES, DUNGEON_REMINDER_MINUTES, DUNGEON_TIME_ZONE, RAID_DURATION_MINUTES, RAID_ROLE_DEFAULTS } from "@tiger/core/dungeon-run";
import type { PiBotService } from "@tiger/core/pi-bot";
import { Temporal } from "@js-temporal/polyfill";
import { applicationDigest } from "./application-security.ts";
import { commandReply, stringOption, integerOption, verifyCommandId, type CommandComponentInput, type CommandContext, type CommandInput } from "./command-context.ts";
import { eventSignInPath, eventAuth, eventChannels, eventRoles, type EventActionCause, type EventActionFailure, type EventChannel, eventSettingsAllowed, eventCookie, eventResponse, privateEventJson, eventSession, eventSetCookie, eventWriteAllowed, loadEventActor, membershipFailure, readEventError, type EventActor, type EventMemberEnv } from "./events-access.ts";
import { createStaticPublicDoor } from "./public-door.ts";
import {
  decodeEventInputOption,
  decodeEventInputStrippedOption,
  dungeonOptions,
  eventAwaitsRoster,
  eventInputFields,
  eventOptionSchema,
  roleOptions,
  editedPostTime,
  type EventChange,
  type EventInput,
  type EventOption,
  type GuildEvent,
} from "./events-domain.ts";
import { dismissEventRepeatCreate, getEventRepeatCreate, listEventRepeatCreates, runEventRepeatMaintenance, summarizeEventRepeatCreate, type EventRepeatSummary } from "./events-repeat.ts";
import { runEventSeriesMaintenance } from "./events-series.ts";
import { moveOptionalRaidCards, moveScheduledRaidCards } from "./events-raid-record.ts";
import type { EventNamespace, EventObjectStub } from "./events-object.ts";
import { GoogleCalendar, type GoogleCalendarEnv, type GoogleCalendarStatus } from "./cartridges/google-calendar/service.ts";
import { parseEventPage, readEventPage, type EventPage } from "./events-page.ts";
import { rosterDetails, withCharacterNames } from "./events-card-icons.ts";
import type { EventRosterStore } from "./stores/event-roster-store.ts";
import type { JobsStore } from "./stores/jobs-store.ts";

type EventServices = BotStores | GoogleCalendar;

export interface EventAppEnv extends GoogleCalendarEnv {
  readonly DISCORD_CHIEF_OF_STAFF_CHANNEL_ID?: string;
  readonly DISCORD_OFFICERS_CHANNEL_ID?: string;
  readonly JOBS?: RaidJobEnv["JOBS"];
  readonly PI_AGENT?: PiBotService;
  readonly DISCORD_ACTIVITY_MODE?: string;
  readonly EVENT_OBJECT?: EventNamespace;
  readonly ASSETS: { fetch(request: Request): Promise<Response> };
}

const failEvent = (operation: string, cause: unknown): D1Failed =>
  cause instanceof D1Failed ? cause : new D1Failed({ operation: `events.${operation}`, cause });

function failEventAction(operation: string, cause: EventActionCause | undefined, message: string): D1Failed {
  if (cause === undefined) return failEvent(operation, new Error(message));

  if (cause instanceof Error) return failEvent(operation, cause);

  if (cause.kind === "store") return cause.error;

  return failEvent(operation, cause.cause);
}

const tryEventPromise = <A>(operation: string, work: () => Promise<A>): Effect.Effect<A, D1Failed> =>
  Effect.tryPromise({ try: work, catch: cause => failEvent(operation, cause) });

const tryEventSync = <A>(operation: string, work: () => A): Effect.Effect<A, D1Failed> =>
  Effect.try({ try: work, catch: cause => failEvent(operation, cause) });

const runDetailsFields = {
  title: eventInputFields.title,
  description: eventInputFields.description,
  startsAt: eventInputFields.startsAt,
  endsAt: eventInputFields.endsAt,
  timeZone: eventInputFields.timeZone,
  reminder: Schema.optional(Schema.Boolean),
};

const runDetailsSchema = Schema.Struct(runDetailsFields);

type RunDetails = typeof runDetailsSchema.Type;

const decodeRunDetailsOption = Schema.decodeUnknownOption(runDetailsSchema, strictFields);

const battlegroundDetailsFields = { ...runDetailsFields, capacity: Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 40 }))) };

const battlegroundDetailsSchema = Schema.Struct(battlegroundDetailsFields);

type BattlegroundDetails = typeof battlegroundDetailsSchema.Type;

const decodeBattlegroundDetailsOption = Schema.decodeUnknownOption(battlegroundDetailsSchema, strictFields);

const raidSizeSchema = Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 40 }));

const raidPlaces = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 40 }));

const raidDetailsFields = {
  ...runDetailsFields,
  size: raidSizeSchema,
  roles: Schema.optional(Schema.Struct({ tank: raidPlaces, healer: raidPlaces, dps: raidPlaces })),
  optional: Schema.optional(Schema.Boolean),
};

const raidCreateSchema = Schema.Struct({
  ...raidDetailsFields,
  repeat: Schema.NullOr(Schema.Struct({ until: Schema.NullOr(isoDateString) })).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  official: Schema.optional(Schema.Boolean),
});

type RaidDetails = typeof raidCreateSchema.Type;

const decodeRaidCreateOption = Schema.decodeUnknownOption(raidCreateSchema, strictFields);

function detailsKindOf(path: string) {
  if (path.startsWith("/events/api/dungeons/")) return "dungeon";

  if (path.startsWith("/events/api/battlegrounds/")) return "battleground";

  return path.startsWith("/events/api/raids/") ? "raid" : null;
}

function raidChannelConfig(env: Pick<EventMemberEnv, "DISCORD_RAID_SIGNUPS_CHANNEL_ID" | "DISCORD_OPTIONAL_RAIDS_CHANNEL_ID">): EventCreateChannelConfig {
  return { officialRaidsChannelId: env.DISCORD_RAID_SIGNUPS_CHANNEL_ID, optionalRaidsChannelId: env.DISCORD_OPTIONAL_RAIDS_CHANNEL_ID };
}

function followRaidChannel<R>(env: RunCreateEnv, transport: DiscordFetch<R>, actor: EventActor, stub: Pick<EventObjectStub, "moveCard">, saved: EventChange, now: string): Effect.Effect<EventChange, never, R> {
  if ("error" in saved || saved.event.kind !== "raid" || saved.event.unofficial || env.DISCORD_OPTIONAL_RAIDS_CHANNEL_ID === undefined) return Effect.succeed(saved);
  const { event } = saved;
  const optionalChannelId = env.DISCORD_OPTIONAL_RAIDS_CHANNEL_ID;

  return eventChannels(env, transport, actor, "manage").pipe(
    Effect.map(channels => selectRunChannel(raidChannelConfig(env), channels, resolveRaidChannelName(optionalChannelId, event))),
    Effect.flatMap(target => target === null || target === event.channelId
      ? Effect.succeed(saved)
      : Effect.tryPromise({
        try: () => stub.moveCard?.(target, now, { eventId: event.id, channelId: event.channelId, optional: event.optional === true }) ?? Promise.resolve(undefined),
        catch: cause => cause,
      }).pipe(
        Effect.map((moved): EventChange => moved === undefined || "error" in moved ? saved : moved),
        Effect.tapError(() => Effect.sync(() => { console.warn(JSON.stringify({ event: "raid_card_move", outcome: "retry_pending", eventId: event.id })); })),
      )),
    Effect.catch(() => Effect.succeed(saved)),
  );
}

type SignupPreset = { readonly id: string; readonly name: string; readonly options: readonly EventOption[] };

type SessionReply = { readonly memberId: string; readonly displayName: string; readonly canManage: boolean; readonly canManageRosters?: boolean; readonly csrfToken: string };

type BootstrapReply = EventPage & { readonly session: SessionReply; readonly google: GoogleCalendarStatus | null };

function sessionReply(actor: EventActor, csrfToken: string): SessionReply {
  const session = { memberId: actor.memberId, displayName: actor.displayName, canManage: actor.canManage, csrfToken };

  return actor.canManageRosters ? { ...session, canManageRosters: true } : session;
}

type EventReply = GuildEvent | SignupPreset | EventPage
  | { readonly presets: readonly SignupPreset[] } | { readonly roles: Effect.Success<ReturnType<typeof eventRoles>> }
  | { readonly channels: readonly { readonly id: string; readonly name: string }[] }
  | SessionReply | BootstrapReply
  | { readonly repeats: readonly EventRepeatSummary[] }
  | { readonly repeat: EventRepeatSummary }
  | { readonly event: GuildEvent; readonly eventIds: readonly string[]; readonly repeat: EventRepeatSummary }
  | { readonly error: string; readonly repeat: EventRepeatSummary }
  | { readonly ok: boolean } | { readonly removed: true };

function json(event: EventReply, status = 200): Response {
  return privateEventJson(event, status);
}

function namedEvents(events: readonly GuildEvent[]): Effect.Effect<GuildEvent[], D1Failed, EventIndexStore | EventRosterStore> {
  const entries = events.flatMap(event => event.attendees.map(({ memberId, optionId }) => ({ eventId: event.id, memberId, optionId })));
  const creators = [...new Set(events.flatMap(event => event.kind === "raid" && event.organizerName !== null ? [event.creatorId] : []))];

  if (entries.length === 0 && creators.length === 0) return Effect.succeed([...events]);

  return Effect.gen(function* () {
    const names = new Map<string, string>();
    const details = yield* rosterDetails(entries);

    if (creators.length > 0) {
      const creatorsJson = JSON.stringify(creators);
      const rows = yield* Effect.flatMap(EventIndexStore, store => store.listMemberDisplayNames(creatorsJson));

      for (const row of rows) names.set(row.id, row.display_name);
    }

    return events.map(event => {
      const raid = event.kind === "raid" && event.organizerName !== null ? { ...event, organizerName: names.get(event.creatorId) ?? null } : event;

      return withCharacterNames(raid, new Map(event.attendees.flatMap(({ memberId }) => {
        const character = details.get(`${event.id}\t${memberId}`)?.character;

        return character === undefined ? [] : [[memberId, character] as const];
      })));
    });
  });
}

function namedPage(page: EventPage): Effect.Effect<EventPage, D1Failed, EventIndexStore | EventRosterStore> {
  return Effect.map(namedEvents(page.events), events => ({ ...page, events }));
}

function changed(result: EventChange): Effect.Effect<Response, D1Failed, EventIndexStore | EventRosterStore> {
  if ("error" in result) return Effect.succeed(eventResponse({ error: result.error }, result.status));

  return Effect.map(namedEvents([result.event]), ([event = result.event]) => json(event));
}

type RunChange = EventEditActionOutcome | EventCancelSeriesActionOutcome | EventCancelActionOutcome | EventPublishActionOutcome;

function actionResponse(result: RunChange | EventSignupActionOutcome, invalid: string) {
  if (result.kind === "applied") return changed({ event: result.event });

  if (result.kind === "invalid") return Effect.succeed(eventResponse({ error: invalid }, 400));

  return Effect.succeed(eventResponse({ error: result.decision.message }, result.kind === "refused" ? result.decision.status : 503));
}

function runChange(result: RunChange, operation: string, invalid: string): Effect.Effect<EventChange, D1Failed> {
  if (result.kind === "applied") return Effect.succeed({ event: result.event });

  if (result.kind === "invalid") return Effect.succeed({ error: invalid, status: 400 });

  if (result.kind === "refused") {
    return Effect.succeed({ error: result.decision.message, status: result.decision.status === 401 ? 403 : result.decision.status });
  }

  return Effect.fail(failEventAction(operation, result.cause, result.decision.message));
}

export function eventBootstrap(env: EventAppEnv, transport: DiscordFetch, actor: EventActor, csrfToken: string, surface: "website" | "activity", now = new Date().toISOString()): Effect.Effect<BootstrapReply, D1Failed, EventServices> {
  const objects = env.EVENT_OBJECT;

  if (objects === undefined) return Effect.fail(failEvent("bootstrap", new Error("Events are not available yet.")));

  return Effect.gen(function* () {
    const [page, google] = yield* Effect.all([
      readEventPage(env, transport, actor, objects, { period: "upcoming", at: now, after: null }),
      surface === "website"
        ? recoverEffectWith("events_recovery", "event_calendar_status", () => null, Effect.flatMap(GoogleCalendar, calendar => calendar.status(env, actor.memberId)))
        : Effect.succeed(null),
    ], { concurrency: "unbounded" });

    return { session: sessionReply(actor, csrfToken), ...yield* namedPage(page), google };
  });
}

export async function attachStream(
  response: Response,
  body: ReadableStream<Uint8Array>,
  handoff: () => (() => Promise<void>) | undefined,
): Promise<Response> {
  const dispose = handoff();

  if (dispose === undefined) return response;

  try {
    return new Response(attachStreamDispose(body, dispose), { status: response.status, headers: response.headers });
  } catch (error) {
    await dispose();
    throw error;
  }
}

export function attachStreamDispose(body: ReadableStream<Uint8Array>, dispose: () => Promise<void>): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let finished = false;
  let cancelled = false;

  const finish = (): Promise<void> => {
    if (finished) return Promise.resolve();
    finished = true;
    reader.releaseLock();

    return dispose();
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await reader.read();

        if (cancelled) return;

        if (chunk.done) {
          await finish();
          controller.close();
        } else {
          controller.enqueue(chunk.value);
        }
      } catch (error) {
        if (cancelled) return;
        await finish();
        controller.error(error);
      }
    },
    async cancel(reason) {
      cancelled = true;
      await reader.cancel(reason).catch(() => undefined);
      await finish();
    },
  });
}

function escapeInlineJson(value: string): string {
  return value
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function initialData(env: EventAppEnv, transport: DiscordFetch, actor: EventActor, csrfToken: string, now: string, wanted: Deferred.Deferred<boolean>): Effect.Effect<ReadableStream<Uint8Array>, never, EventServices> {
  return streamFromProducer(emit => Deferred.await(wanted).pipe(
    Effect.flatMap(load => load
      ? eventBootstrap(env, transport, actor, csrfToken, "website", now).pipe(
        Effect.map(data => JSON.stringify({ status: 200, data })),
        Effect.catchCause(cause => Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.succeed(JSON.stringify({ status: 503, error: "Events could not be loaded. Try again." }))),
      )
      : Effect.succeed("")),
    Effect.flatMap(reply => Effect.sync(() => { emit(new TextEncoder().encode(escapeInlineJson(reply))); })),
  ));
}

function initialReportData(reportId: string, memberId: string): Effect.Effect<string, never, BotStores> {
  return memberReport(reportId, memberId).pipe(
    Effect.map(report => escapeInlineJson(JSON.stringify(
      report === null ? { status: 404, id: reportId } : { status: 200, id: reportId, data: report },
    ))),
    Effect.catchCause(cause => Cause.hasInterruptsOnly(cause)
      ? Effect.interrupt
      : Effect.map(reportDefect("events_report_bootstrap", cause), () =>
        escapeInlineJson(JSON.stringify({ status: 503, id: reportId })))),
  );
}

const decodeJsonOption = Schema.decodeUnknownOption(Schema.Json);

const decodeSettingsErrorBodyOption = Schema.decodeUnknownOption(Schema.Struct({ error: Schema.String }));

const decodeSignupOption = Schema.decodeUnknownOption(Schema.Struct({ optionId: Schema.NullOr(Schema.String) }), strictFields);

const decodeExpectedVersionOption = Schema.decodeUnknownOption(Schema.Struct({ expectedVersion: positiveInt }), strictFields);

const decodeOptionalVersionOption = Schema.decodeUnknownOption(Schema.Struct({ expectedVersion: Schema.optional(positiveInt) }), strictFields);

async function body(request: Request, allowPlainJson = false): Promise<Option.Option<Schema.Json>> {
  const type = request.headers.get("Content-Type")?.split(";")[0]?.trim();

  if (type !== "application/json" && !(allowPlainJson && type === "text/plain")) return Option.none();

  try {
    const text = await readStreamText(request.body, 32_768, new TextDecoder("utf-8", { fatal: true }));

    if (text === null) return Option.none();

    return decodeJsonOption(JSON.parse(text, (key, value) => key === "__proto__" ? undefined : value));
  } catch { return Option.none(); }
}

function refusedCreate(source: EventCreateSource, status: EventRefusalStatus, reason: EventCreateRefusalReason, message: string): EventCreateActionOutcome {
  return { kind: "refused", decision: { outcome: "refused", source, reason, status, message } };
}

function createdEventResponse(outcome: EventCreateActionOutcome, invalidMessage: string): Response {
  return Match.value(outcome).pipe(
    Match.discriminator("kind")("unavailable_evidence", "unknown_commit", "lost_reply", current => eventResponse({ error: current.decision.message }, 503)),
    Match.discriminatorsExhaustive("kind")({
      applied: current => json(current.event.kind === "raid" ? { ...current.event, organizerName: current.actor.displayName } : current.event, 201),
      invalid: () => eventResponse({ error: invalidMessage }, 400),
      refused: current => eventResponse({ error: current.decision.message }, current.decision.status),
      partial_commit: current => eventResponse({ error: current.decision.message }, current.decision.failureKind === "refused" ? current.decision.refusalStatus ?? 409 : 503),
    }),
  );
}

function createdEventCommandReply(outcome: EventCreateActionOutcome, invalidMessage: string, successLabel: string, origin: string): Response {
  if (outcome.kind === "applied") {
    return commandReply(`${successLabel} Discord delivery is queued. ${new URL(`/events?event=${outcome.event.id}`, origin).href}`);
  }

  return commandReply(outcome.kind === "invalid" ? invalidMessage : outcome.decision.message);
}

function createGuildEvent(env: RunCreateEnv, transport: DiscordFetch, actor: EventActor, input: EventInput, key: string, now: string, source: EventCreateSource): Effect.Effect<EventCreateActionOutcome, never, BotStores> {
  return runEventCreate(env, transport, { memberId: actor.memberId, verifiedMember: actor, input, key, source, now, requireOfficer: true });
}

function createGroupRun<R>(kind: "dungeon" | "battleground", env: RunCreateEnv, transport: DiscordFetch<R>, actor: EventActor, details: RunDetails | BattlegroundDetails, key: string, now: string, source: EventCreateSource): Effect.Effect<EventCreateActionOutcome, D1Failed, BotStores | R> {
  return Effect.gen(function* () {
    const loaded = yield* loadEventCreateChannels(env, transport, actor, "organize", source);

    if (loaded.kind === "failed") return loaded.outcome;
    const channelId = selectRunChannel(raidChannelConfig(env), loaded.channels);

    if (channelId === null) return refusedCreate(source, 409, "conflict", channelRefusalMessage("lfg"));
    const { reminder, ...run } = details;

    const group = kind === "dungeon" ? { capacity: 5, options: dungeonOptions } : { options: [{ id: "player", label: "Player", capacity: null }] };

    const input = decodeEventInputOption({ ...run, kind, channelId, status: "published",
      ...group, createThread: true,
      reminderMinutes: reminder === false ? [] : [DUNGEON_REMINDER_MINUTES] });

    if (Option.isNone(input)) return refusedCreate(source, 400, "invalid", `Check the ${kind} name and dates. The end must follow the start.`);

    return yield* runEventCreate(env, transport, { memberId: actor.memberId, verifiedMember: actor, channels: loaded.channels, input: input.value, key, source, now, requireOfficer: false });
  });
}

function raidGroup(size: number, roles: RaidDetails["roles"]) {
  const defaults: Partial<Record<number, NonNullable<RaidDetails["roles"]>>> = RAID_ROLE_DEFAULTS;
  const places = roles ?? defaults[size] ?? { tank: 1, healer: 1, dps: size - 2 };

  return { capacity: size, options: roleOptions(places) };
}

const expectedVersionField = { expectedVersion: positiveInt };

const dungeonEditSchema = Schema.Struct({ ...runDetailsFields, ...expectedVersionField });

type DungeonEdit = typeof dungeonEditSchema.Type;

const decodeDungeonEditOption = Schema.decodeUnknownOption(dungeonEditSchema, strictFields);

const battlegroundEditSchema = Schema.Struct({ ...battlegroundDetailsFields, ...expectedVersionField });

type BattlegroundEdit = typeof battlegroundEditSchema.Type;

const decodeBattlegroundEditOption = Schema.decodeUnknownOption(battlegroundEditSchema, strictFields);

const raidEditInputSchema = Schema.Struct({ ...raidDetailsFields, ...expectedVersionField });

const decodeRaidEditInputOption = Schema.decodeUnknownOption(raidEditInputSchema, strictFields);

type RaidEdit = Omit<typeof raidEditInputSchema.Type, "size" | "roles"> & ReturnType<typeof raidGroup>;

const decodeExpectedVersionEnvelopeOption = Schema.decodeUnknownOption(looseStruct(expectedVersionField));

const decodePresetOptions = Schema.decodeUnknownSync(Schema.Array(eventOptionSchema), strictFields);

const decodePresetCreateOption = Schema.decodeUnknownOption(Schema.Struct({
  name: Schema.String.pipe(Schema.decodeTo(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)), SchemaTransformation.trim())),
  options: Schema.Array(eventOptionSchema).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(4),
    Schema.makeFilter(options => new Set(options.map(option => option.id)).size === options.length),
  ),
}), strictFields);

function createRaidRun<R>(env: RunCreateEnv, transport: DiscordFetch<R>, actor: EventActor, details: RaidDetails, key: string, now: string, source: EventCreateSource, publishAt: string | null = null): Effect.Effect<EventCreateActionOutcome, D1Failed, BotStores | R> {
  const { reminder, size, roles, repeat, official, optional, ...run } = details;
  const unofficial = official === undefined ? !actor.canManage : !official;

  if (!unofficial && !actor.canManage) return Effect.succeed(refusedCreate(source, 403, "not_allowed", RAID_OFFICER_ONLY));

  if (unofficial && optional === true) return Effect.succeed(refusedCreate(source, 400, "invalid", "Only an official raid can be an optional run."));

  if (unofficial && (repeat !== null || publishAt !== null)) return Effect.succeed(refusedCreate(source, 400, "invalid", "A member raid group posts at once and does not repeat. Only an official raid has a post time or a weekly repeat."));

  return Effect.gen(function* () {
    const group = raidGroup(size, roles);

    const channelName = resolveRaidChannelName(env.DISCORD_OPTIONAL_RAIDS_CHANNEL_ID, { unofficial, optional });
    const loaded = yield* loadEventCreateChannels(env, transport, actor, actor.canManage ? "manage" : "organize", source);

    if (loaded.kind === "failed") return loaded.outcome;
    const channelId = selectRunChannel(raidChannelConfig(env), loaded.channels, channelName);

    if (channelId === null) return refusedCreate(source, 409, "conflict", channelRefusalMessage(channelName));

    const input = decodeEventInputOption({ ...run, ...group, kind: "raid", unofficial, optional: !unofficial && optional === true, channelId, status: "published", createThread: true, publishAt,
      reminderMinutes: reminder === false ? [] : [DUNGEON_REMINDER_MINUTES] });

    if (Option.isNone(input)) return refusedCreate(source, 400, "invalid", unofficial ? "Check the raid name and dates. The group has 10 to 40 places. If you give role counts, they must add up to the size." : "Check the raid name, dates and role places. The places must add up to the raid size, and the end must follow the start.");
    const firstDate = Temporal.Instant.from(input.value.startsAt).toZonedDateTimeISO(input.value.timeZone).toPlainDate().toString();

    if (repeat !== null && repeat.until !== null && repeat.until < firstDate) return refusedCreate(source, 400, "invalid", "The last repeat date must not precede the first raid.");

    return yield* runEventCreate(env, transport, { memberId: actor.memberId, verifiedMember: actor, channels: loaded.channels, input: input.value, key, source, now, requireOfficer: false, weekly: repeat ?? undefined });
  });
}

type GeneralEventDetails = NonNullable<RunDraft["general"]>;

function generalEventChannel(channels: readonly EventChannel[], wanted: string | undefined): EventChannel | { readonly error: string } {
  const name = wanted?.trim().replace(/^#/u, "").toLowerCase() ?? "events";
  const found = /^\d{17,20}$/u.test(name) ? channels.filter(channel => channel.id === name) : channels.filter(channel => channel.name.toLowerCase() === name);

  if (found.length === 1 && found[0] !== undefined) return found[0];
  const names = channels.slice(0, 12).map(channel => `#${channel.name}`).join(", ");
  const reason = found.length > 1 ? `More than one channel is named #${name}. Give the channel id.` : wanted === undefined ? "There is no single #events channel with posting access. Name the channel." : "That channel is not one that you and the bot can post in.";

  return { error: `${reason}${names === "" ? "" : ` Channels you can use: ${names}.`}` };
}

function createGeneralEventRun<R>(env: RunCreateEnv, transport: DiscordFetch<R>, actor: EventActor, details: RunDetails, capacity: number | null, general: GeneralEventDetails, key: string, now: string, source: EventCreateSource, publishAt: string | null = null): Effect.Effect<EventCreateActionOutcome, D1Failed, BotStores | R> {
  if (!actor.canManage) return Effect.succeed(refusedCreate(source, 403, "not_allowed", "Only a current officer can manage events."));

  return Effect.gen(function* () {
    const loaded = yield* loadEventCreateChannels(env, transport, actor, "manage", source);

    if (loaded.kind === "failed") return loaded.outcome;
    const channel = generalEventChannel(loaded.channels, general.channel);

    if ("error" in channel) return refusedCreate(source, 409, "conflict", channel.error);
    const { reminder, ...event } = details;
    const options = general.options === undefined ? [{ id: "attending", label: "Attend", capacity: null }] : general.options.map((option, index) => ({ id: `option${index + 1}`, label: option.label, capacity: option.capacity ?? null }));

    const input = decodeEventInputOption({ ...event, kind: "general", channelId: channel.id, status: "published", capacity, options, publishAt,
      createThread: general.thread ?? false, reminderMinutes: reminder === false ? [] : [15] });

    if (Option.isNone(input)) return refusedCreate(source, 400, "invalid", "Check the event title, dates, group limit and signup options. The end must follow the start.");

    return yield* runEventCreate(env, transport, { memberId: actor.memberId, verifiedMember: actor, channels: loaded.channels, input: input.value, key, source, now, requireOfficer: false });
  });
}

async function settingsRefusal(refusal: Response): Promise<{ readonly error: string; readonly status: 400 | 403 }> {
  const parsed = decodeSettingsErrorBodyOption(await refusal.json());

  return { error: Option.isSome(parsed) ? parsed.value.error : "The event settings were refused.", status: refusal.status === 400 ? 400 : 403 };
}

type PostTime = NonNullable<RunDraft["postAt"]>;

function completedPostTime(post: { readonly date?: string | undefined; readonly time?: string | undefined }, event: GuildEvent): PostTime | { readonly error: string; readonly status: 400 } {
  if (post.date !== undefined && post.time !== undefined) return { date: post.date, time: post.time };

  if (event.publishAt === null) return { error: "This event has no post time yet. Give the post date and the post time together.", status: 400 };
  const saved = Temporal.Instant.from(event.publishAt).toZonedDateTimeISO(event.timeZone);

  return { date: post.date ?? saved.toPlainDate().toString(), time: post.time ?? saved.toPlainTime().toString({ smallestUnit: "minute" }) };
}

const FUTURE_POST_MESSAGE = "Choose a future post time. To post the card now, ask for the card to post now.";

const FUTURE_START_MESSAGE = "Choose a future start time.";

function postInstant(post: PostTime, zone: string, startsAt: string, now: string, pastMode: "reject" | "defer" = "reject"): { readonly publishAt: string; readonly pastError?: string | undefined } | { readonly error: string; readonly status: 400 } {
  let at: Temporal.Instant;

  try { at = Temporal.PlainDateTime.from(`${post.date}T${post.time}`, { overflow: "reject" }).toZonedDateTime(zone, { disambiguation: "reject" }).toInstant(); }
  catch { return { error: "Give a real post date (YYYY-MM-DD) and a 24-hour post time (HH:MM). On a clock-change day, one hour is missing or happens twice: choose another time.", status: 400 }; }

  const past = Date.parse(at.toString()) <= Date.parse(now);

  if (past && pastMode === "reject") return { error: FUTURE_POST_MESSAGE, status: 400 };

  if (Date.parse(at.toString()) >= Date.parse(startsAt)) return { error: "The post time must be before the start of the event.", status: 400 };

  return past ? { publishAt: at.toString(), pastError: FUTURE_POST_MESSAGE } : { publishAt: at.toString() };
}

type RunOption = Pick<EventOption, "id" | "label" | "capacity"> & Partial<Omit<EventOption, "id" | "label" | "capacity">>;

function runPlaces(event: GuildEvent, change: RunEdit, wanted: GuildEvent["kind"]): { readonly capacity: number | null; readonly options: readonly RunOption[] } | { readonly error: string; readonly status: 400 } {
  const retyped = wanted !== event.kind;
  const limit = change.capacity === undefined ? retyped ? null : event.capacity : change.capacity;

  if (wanted === "dungeon") return { capacity: 5, options: dungeonOptions };

  if (wanted === "battleground") return { capacity: limit, options: retyped ? [{ id: "player", label: "Player", capacity: null }] : event.options };

  if (wanted === "general") return { capacity: limit, options: change.roles !== undefined ? labelledOptions(event, change.roles) : retyped ? [{ id: "attending", label: "Attend", capacity: null }] : event.options };
  const roles = change.raid?.roles;
  const size = change.raid?.size ?? (retyped && roles !== undefined ? roles.tank + roles.healer + roles.dps : undefined);

  if (retyped && size === undefined) return { error: "Give the raid size (10 to 40) when you change a run to a raid.", status: 400 };

  if (size !== undefined) return raidGroup(size, roles);

  return { capacity: event.capacity, options: roles === undefined ? event.options : roleOptions(roles) };
}

const INVALID_EDIT = "Give eventId and version from guild_runs, and the title, notes, groupLimit, roles, kind, official, optional, raidSize, raidRoles, postDate, postTime or postNow to change.";

export type EventEditEnv = Omit<EventMemberEnv, "FORM_SECRET">
  & Partial<Pick<EventMemberEnv, "FORM_SECRET">>
  & { readonly EVENT_OBJECT?: EventNamespace | undefined };

export type EventDetailsPatch =
  | { readonly detailsKind: "dungeon"; readonly details: Omit<DungeonEdit, "expectedVersion"> }
  | { readonly detailsKind: "battleground"; readonly details: Omit<BattlegroundEdit, "expectedVersion"> }
  | { readonly detailsKind: "raid"; readonly details: Omit<RaidEdit, "expectedVersion"> };

interface EventEditActionBase {
  readonly memberId: string;
  readonly verifiedMember?: EventActor | undefined;
  readonly verified?: VerifiedEvent | undefined;
  readonly eventId: string;
  readonly version: number;
  readonly now: string;
}

export type EventEditActionRequest =
  | (EventEditActionBase & {
    readonly source: "guild_run";
    readonly change: RunEdit;
    readonly operation?: EventEditOperation | undefined;
    readonly requireReceiptLookup?: boolean;
  })
  | (EventEditActionBase & EventDetailsPatch & {
    readonly source: "website" | "activity";
    readonly mode: "details";
  })
  | (EventEditActionBase & {
    readonly source: "website" | "activity";
    readonly mode: "settings";
    readonly input: EventInput;
  });

export type EventEditActionOutcome = EventActionOutcome<EventEditOutput, EventEditFailure>;

type EditPayload = { -readonly [K in keyof EventEditInput]: EventEditInput[K] };

function toEditPayload(eventId: string, version: number, change: RunEdit): EditPayload {
  const payload: EditPayload = { eventId, version };

  if (change.title !== undefined) payload.title = change.title;

  if (change.description !== undefined) payload.notes = change.description;

  if (change.capacity !== undefined) payload.groupLimit = change.capacity;

  if (change.roles !== undefined) payload.roles = change.roles;

  if (change.raid?.size !== undefined) payload.raidSize = change.raid.size;

  if (change.raid?.roles !== undefined) {
    payload.raidRoles = { tanks: change.raid.roles.tank, healers: change.raid.roles.healer, dps: change.raid.roles.dps };
  }

  if (change.postAt === null) payload.postNow = true;
  else {
    if (change.postAt?.date !== undefined) payload.postDate = change.postAt.date;

    if (change.postAt?.time !== undefined) payload.postTime = change.postAt.time;
  }

  if (change.kind !== undefined) payload.kind = change.kind;

  if (change.official !== undefined) payload.official = change.official;

  if (change.optional !== undefined) payload.optional = change.optional;

  return payload;
}

type PreparedCandidate =
  | { readonly kind: "invalid"; readonly message: string }
  | { readonly kind: "unchanged" }
  | { readonly kind: "ready"; readonly input: EventInput };

function matchesDetailsKind(detailsKind: EventDetailsPatch["detailsKind"], eventKind: GuildEvent["kind"]): boolean {
  return detailsKind === "dungeon" ? eventKind !== "battleground" && eventKind !== "raid" : eventKind === detailsKind;
}

function canonicalOptional(input: EventInput): EventInput {
  return input.kind === "raid" && !input.unofficial ? input : { ...input, optional: false };
}

function isUnchangedEdit(event: GuildEvent, candidate: EventInput): boolean {
  const current = decodeEventInputStrippedOption(event);

  return Option.isSome(current) && JSON.stringify(canonicalOptional(current.value)) === JSON.stringify(canonicalOptional(candidate));
}

function prepareEdit(event: GuildEvent, wanted: GuildEvent["kind"], unofficial: boolean, optional: boolean, change: RunEdit, now: string): PreparedCandidate {
  let publishAt = editedPostTime(event, { kind: wanted, unofficial, optional, startsAt: event.startsAt });

  if (change.postAt === null) publishAt = null;
  else if (change.postAt !== undefined) {
    const complete = completedPostTime(change.postAt, event);

    if ("error" in complete) return { kind: "invalid", message: complete.error };
    const set = postInstant(complete, event.timeZone, event.startsAt, now);

    if ("error" in set) return { kind: "invalid", message: set.error };
    publishAt = set.publishAt;
  }

  const places = runPlaces(event, change, wanted);

  if ("error" in places) return { kind: "invalid", message: places.error };

  const input = decodeEventInputStrippedOption({ ...event, kind: wanted, unofficial, optional, ...places, title: change.title ?? event.title, description: change.description ?? event.description, publishAt });

  if (Option.isNone(input)) {
    return {
      kind: "invalid",
      message: wanted === "raid"
        ? unofficial
          ? "These details do not fit a member raid group. Choose 10 to 40 places. If you give role counts, they must add up to the size."
          : "These details do not fit this raid. The tank, healer and DPS places must add up to the raid size (10, 20 or 40)."
        : "These details do not fit this event (title, notes, group size or roles). Check them and try again.",
    };
  }

  if (isUnchangedEdit(event, input.value)) return { kind: "unchanged" };

  return { kind: "ready", input: input.value };
}

function prepareDetailsEdit(event: GuildEvent, details: EventDetailsPatch["details"]): PreparedCandidate {
  const { reminder, ...changes } = details;
  const updated = { ...event, ...changes };

  const input = decodeEventInputStrippedOption({
    ...updated,
    publishAt: editedPostTime(event, { kind: updated.kind, unofficial: updated.unofficial, optional: updated.optional === true, startsAt: updated.startsAt }),
    reminderMinutes: event.kind !== "general" && reminder !== undefined ? reminder ? [DUNGEON_REMINDER_MINUTES] : [] : event.reminderMinutes,
  });

  if (Option.isNone(input)) {
    return {
      kind: "invalid",
      message: event.kind === "raid"
        ? "Check the raid dates and role places. The places must add up to the raid size."
        : "Check the run dates. The end must follow the start.",
    };
  }

  if (isUnchangedEdit(event, input.value)) return { kind: "unchanged" };

  return { kind: "ready", input: input.value };
}

function prepareSettingsEdit(event: GuildEvent, rawInput: EventInput): PreparedCandidate {
  const parsed = decodeEventInputOption(rawInput);

  if (Option.isNone(parsed)) return { kind: "invalid", message: "Check the event settings." };

  if (isUnchangedEdit(event, parsed.value)) return { kind: "unchanged" };

  return { kind: "ready", input: parsed.value };
}

function parseDetailsPatch(detailsKind: EventDetailsPatch["detailsKind"], payload: Schema.Json | undefined): ({ readonly expectedVersion: number } & EventDetailsPatch) | null {
  if (detailsKind === "raid") {
    const parsed = decodeRaidEditInputOption(payload);

    if (Option.isNone(parsed)) return null;
    const { expectedVersion, size, roles, ...rest } = parsed.value;

    return { expectedVersion, detailsKind, details: { ...rest, ...raidGroup(size, roles) } };
  }

  if (detailsKind === "battleground") {
    const parsed = decodeBattlegroundEditOption(payload);

    if (Option.isNone(parsed)) return null;
    const { expectedVersion, ...details } = parsed.value;

    return { expectedVersion, detailsKind, details };
  }

  const parsed = decodeDungeonEditOption(payload);

  if (Option.isNone(parsed)) return null;
  const { expectedVersion, ...details } = parsed.value;

  return { expectedVersion, detailsKind, details };
}

interface StoredPreparedEdit {
  readonly eventId: string;
  readonly input: EventInput;
}

function toPreparedEventEdit(input: EventInput): PreparedEventEdit {
  return {
    kind: "ready",
    wanted: input.kind,
    unofficial: input.unofficial,
    optional: input.optional === true,
    channelId: input.channelId,
    publishAt: input.publishAt,
  };
}

function matchesPreparedEdit(prepared: StoredPreparedEdit | undefined, target: EventEditTarget): prepared is StoredPreparedEdit {
  return prepared !== undefined
    && prepared.eventId === target.eventId
    && prepared.input.kind === target.wanted
    && prepared.input.unofficial === target.unofficial
    && (prepared.input.optional === true) === target.optional
    && prepared.input.channelId === target.channelId
    && prepared.input.publishAt === target.publishAt;
}

export function runEventEdit<R>(env: EventEditEnv, transport: DiscordFetch<R>, request: EventEditActionRequest): Effect.Effect<EventEditActionOutcome, never, EventAccessStore | R> {
  return Effect.gen(function* () {
    const storeContext = yield* Effect.context<EventAccessStore | R>();
    let authorized: AuthorizedEditTarget | undefined;
    let prepared: StoredPreparedEdit | undefined;
    let saved: GuildEvent | undefined;
    let failure: EventActionFailure | undefined;

    const tryStep = <T, E>(work: (() => Promise<T>) | Effect.Effect<T, E, EventAccessStore | R>): Effect.Effect<{ readonly ok: true; readonly value: T } | { readonly ok: false }> =>
      (Effect.isEffect(work) ? Effect.provideContext(work, storeContext) : Effect.tryPromise({ try: work, catch: error => error })).pipe(
        Effect.map(value => ({ ok: true as const, value })),
        Effect.catch(error => {
          const lease = findLeaseLost(error);

          if (lease !== null) return Effect.die(lease);

          if (error instanceof D1Failed) {
            failure = { cause: { kind: "store", error } };

            return Effect.succeed({ ok: false as const });
          }

          failure = { cause: error instanceof Error ? error : { kind: "owner", cause: error } };

          return Effect.succeed({ ok: false as const });
        }),
      );

    const requestContext: EventEditRequestContext = request.source === "guild_run"
      ? { source: "guild_run", mode: "run", operation: request.operation }
      : { source: request.source, mode: request.mode };

    const services = Context.make(EventEditRequest, requestContext).pipe(
      Context.add(RequestTime, { now: request.now }),
      Context.add(EventEditAccess, {
        authorize: authRequest => Effect.gen(function*() {
          const secret = env.FORM_SECRET;

          if (secret === undefined || secret === "") {
            return yield* Effect.fail(new EventEditEvidenceUnavailable({ reason: "binding", message: "Events are not available here." }));
          }

          const access: EventMemberEnv = { ...env, FORM_SECRET: secret };
          let target: VerifiedEvent;

          if (request.verified !== undefined) {
            if (request.verified.actor.memberId !== request.memberId) {
              return yield* Effect.die(new Error("Verified actor does not match memberId."));
            }

            target = request.verified;
          } else {
            const objects = env.EVENT_OBJECT;

            if (objects === undefined) {
              return yield* Effect.fail(new EventEditEvidenceUnavailable({ reason: "binding", message: "Events are not available here." }));
            }

            const loadedActor = request.verifiedMember ?? (yield* Effect.provideContext(loadEventActor(access, transport, request.memberId), storeContext));

            if (loadedActor instanceof Response) {
              const failure = yield* Effect.promise(() => membershipFailure(loadedActor));

              return yield* Effect.fail(failure.reason === "membership"
                ? new EventEditEvidenceUnavailable(failure)
                : new EventEditDenied(failure));
            }

            if (loadedActor.memberId !== request.memberId) {
              return yield* Effect.die(new Error("Verified actor does not match memberId."));
            }

            const loaded = yield* tryStep(managedRun(access, objects, transport, loadedActor, authRequest.eventId));

            if (!loaded.ok) {
              return yield* Effect.fail(new EventEditEvidenceUnavailable({ reason: "read", message: "The event or its access could not be checked. Try again." }));
            }

            if ("error" in loaded.value) {
              return yield* Effect.fail(new EventEditDenied({
                status: loaded.value.status,
                reason: loaded.value.status === 404 ? "not_found" : "not_allowed",
                message: loaded.value.error,
              }));
            }

            target = { ...loaded.value, actor: loadedActor };
          }

          if (request.source !== "guild_run" && request.mode === "details" && !matchesDetailsKind(request.detailsKind, target.event.kind)) {
            return yield* Effect.fail(new EventEditDenied({ status: 404, reason: "not_found", message: "Event not found." }));
          }

          authorized = { access, ...target };

          return { actor: target.actor, channel: target.channel, event: target.event };
        }),
      checkOfficialChannel: channelRequest => Effect.suspend(() => {
        const current = authorized;

        if (current === undefined || current.event.id !== channelRequest.eventId) {
          return Effect.die(new Error("Official channel check ran without a matching authorized event."));
        }

        const name = resolveRaidChannelName(current.access.DISCORD_OPTIONAL_RAIDS_CHANNEL_ID, { unofficial: false, optional: channelRequest.optional });

        return tryStep(eventChannels(current.access, transport, current.actor, "manage")).pipe(
          Effect.flatMap((step): Effect.Effect<void, EventEditDenied | EventEditEvidenceUnavailable> => {
            if (!step.ok) {
              return Effect.fail(new EventEditEvidenceUnavailable({ reason: "channels", message: "Event access could not be checked. Try again." }));
            }

            if (selectRunChannel(raidChannelConfig(current.access), step.value, name) !== current.event.channelId) {
              return Effect.fail(new EventEditDenied({
                status: 409,
                reason: "conflict",
                message: `An official raid posts in #${name}, and this run is in another channel. Post a new raid in #${name} instead.`,
              }));
            }

            return Effect.void;
          }),
        );
      }),
      checkSettings: settingsRequest => Effect.suspend(() => {
        const current = authorized;
        const candidate = prepared;

        if (current === undefined || !matchesPreparedEdit(candidate, settingsRequest)) {
          return Effect.die(new Error("Settings check ran without a matching prepared edit."));
        }

        return tryStep(Effect.gen(function* () {
          const refusal = yield* eventSettingsAllowed(current.access, transport, current.actor, candidate.input, current.channel);

          if (refusal === null) return { kind: "ok" as const };

          if (refusal.status === 400 || refusal.status === 403) {
            return { kind: "denied" as const, ...(yield* Effect.tryPromise({ try: () => settingsRefusal(refusal), catch: toError })) };
          }

          const message = yield* Effect.promise(() => readEventError(refusal, "The event settings were refused."));

          return { kind: "unavailable" as const, message };
        })).pipe(Effect.flatMap((step): Effect.Effect<void, EventEditDenied | EventEditEvidenceUnavailable> => {
          if (!step.ok) {
            return Effect.fail(new EventEditEvidenceUnavailable({ reason: "settings", message: "Event settings could not be checked. Try again." }));
          }

          if (step.value.kind === "ok") return Effect.void;

          if (step.value.kind === "denied") {
            return Effect.fail(new EventEditDenied({
              status: step.value.status,
              reason: step.value.status === 400 ? "invalid" : "not_allowed",
              message: step.value.error,
            }));
          }

          return Effect.fail(new EventEditEvidenceUnavailable({ reason: "settings", message: step.value.message }));
        }));
      }),
    }),
    Context.add(EventEditOwner, {
      peekOperation: peekRequest => Effect.suspend(() => {
        const current = authorized;

        if (current === undefined || current.event.id !== peekRequest.eventId || current.actor.memberId !== peekRequest.memberId) {
          return Effect.die(new Error("Edit replay check ran without a matching authorized target."));
        }

        return tryStep(Effect.gen(function* () {
          const existing = yield* peekRunEdit(current, transport, peekRequest.operation, request.source === "guild_run" && request.requireReceiptLookup);

          if (existing !== null && "event" in existing) saved = existing.event;

          return existing;
        })).pipe(Effect.flatMap((step): Effect.Effect<EventEditOwnerResult | null, EventEditEvidenceUnavailable> => (
          step.ok
            ? Effect.succeed(step.value)
            : Effect.fail(new EventEditEvidenceUnavailable({ reason: "replay", message: "The event edit could not be checked. Try again." }))
        )));
      }),
      prepare: prepareRequest => Effect.suspend(() => {
        const current = authorized;

        if (current === undefined || current.event.id !== prepareRequest.eventId) {
          return Effect.die(new Error("Edit preparation ran before authorization succeeded."));
        }

        let next: PreparedCandidate;

        if (request.source === "guild_run") {
          if (prepareRequest.mode !== "run") {
            return Effect.die(new Error("Edit preparation mode did not match the guild_run request."));
          }

          next = prepareEdit(current.event, prepareRequest.wanted, prepareRequest.unofficial, prepareRequest.optional, prepareRequest.change, prepareRequest.now);
        } else if (request.mode === "details") {
          next = prepareDetailsEdit(current.event, request.details);
        } else {
          next = prepareSettingsEdit(current.event, request.input);
        }

        if (next.kind !== "ready") {
          prepared = undefined;

          return Effect.succeed(next);
        }

        const candidateInput = next.input;

        if (
          candidateInput.publishAt === null
          && current.event.publishAt !== null
          && current.event.version === prepareRequest.expectedVersion + 1
          && candidateInput.kind === current.event.kind
          && candidateInput.unofficial === current.event.unofficial
          && candidateInput.channelId === current.event.channelId
          && current.stub.peekClearedPublishEdit !== undefined
        ) {
          const { stub } = current;

          return tryStep(async () => stub.peekClearedPublishEdit?.(prepareRequest.eventId, candidateInput, prepareRequest.expectedVersion) ?? false).pipe(
            Effect.flatMap((step): Effect.Effect<PreparedEventEdit, EventEditEvidenceUnavailable> => {
              if (!step.ok) {
                prepared = undefined;

                return Effect.fail(new EventEditEvidenceUnavailable({ reason: "replay", message: "The event edit could not be checked. Try again." }));
              }

              if (step.value) {
                prepared = undefined;

                return Effect.succeed({ kind: "unchanged" });
              }

              prepared = { eventId: prepareRequest.eventId, input: candidateInput };

              return Effect.succeed(toPreparedEventEdit(candidateInput));
            }),
          );
        }

        prepared = { eventId: prepareRequest.eventId, input: candidateInput };

        return Effect.succeed(toPreparedEventEdit(candidateInput));
      }),
      edit: editRequest => Effect.suspend(() => {
        const current = authorized;
        const candidate = prepared;

        if (current === undefined || !matchesPreparedEdit(candidate, editRequest)) {
          return Effect.die(new Error("Edit owner ran without a matching prepared edit."));
        }

        if (editRequest.memberId !== undefined && editRequest.memberId !== current.actor.memberId) {
          return Effect.die(new Error("Edit owner memberId does not match the authorized actor."));
        }

        const editArgs: Parameters<EventObjectStub["edit"]> = editRequest.operation === undefined
          ? [candidate.input, editRequest.expectedVersion, editRequest.now]
          : [candidate.input, editRequest.expectedVersion, editRequest.now, {
            operation: { memberId: current.actor.memberId, id: editRequest.operation.id, digest: editRequest.operation.digest },
          }];

        return Effect.gen(function* () {
          const edited = yield* tryStep(() => current.stub.edit(...editArgs));

          if (!edited.ok) return edited;
          const step = yield* tryStep(checkEditReplay(current, transport, edited.value));

          if (!step.ok || "error" in step.value) return step;

          const applied = step.value;

          const settled = editRequest.followRaidChannel && applied.replayed !== true
            ? yield* Effect.provideContext(followRaidChannel(current.access, transport, current.actor, current.stub, applied, editRequest.now), storeContext)
            : applied;

          saved = "event" in settled ? settled.event : applied.event;

          return { ok: true as const, value: { ...applied, event: saved } };
        }).pipe(Effect.flatMap((step): Effect.Effect<EventEditOwnerResult, EventEditCommitUnknown> => (
          step.ok
            ? Effect.succeed(step.value)
            : Effect.fail(new EventEditCommitUnknown({ message: "The edit could not be confirmed." }))
        )));
      }),
    }),
  );

    const editPayload: EditPayload = request.source === "guild_run"
      ? toEditPayload(request.eventId, request.version, request.change)
      : { eventId: request.eventId, version: request.version };

    const result = yield* Effect.result(runEffect(eventEdit, editPayload, services));

    if (Result.isFailure(result)) return failedAction(result.failure, failure);

    if (authorized === undefined) {
      return yield* Effect.die(new Error("Edit capability succeeded without an authorized event snapshot."));
    }

    const event = result.success.outcome === "unchanged" ? authorized.event : saved;

    if (event === undefined) {
      return yield* Effect.die(new Error("Edit capability succeeded without a saved owner snapshot."));
    }

    return { kind: "applied", decision: result.success, actor: authorized.actor, event };
  });
}

export function editGuildRun<R>(env: EventMemberEnv, objects: EventNamespace, transport: DiscordFetch<R>, actor: EventActor, id: string, change: RunEdit, expectedVersion: number, now: string): Effect.Effect<EventChange, D1Failed, EventAccessStore | R> {
  return Effect.gen(function* () {
    const result = yield* runEventEdit({ ...env, EVENT_OBJECT: objects }, transport, {
      memberId: actor.memberId,
      verifiedMember: actor,
      eventId: id,
      version: expectedVersion,
      change,
      source: "guild_run",
      now,
    });

    return yield* runChange(result, "editGuildRun", INVALID_EDIT);
  });
}

function labelledOptions(event: GuildEvent, roles: NonNullable<RunEdit["roles"]>): GuildEvent["options"] {
  const taken = new Set(event.options.map(option => option.id));

  return roles.map(role => {
    const kept = event.options.find(option => option.label.toLowerCase() === role.label.trim().toLowerCase());

    if (kept !== undefined) return { ...kept, capacity: role.capacity };
    let number = taken.size + 1;

    while (taken.has(`role${number}`)) number++;
    taken.add(`role${number}`);

    return { id: `role${number}`, label: role.label.trim(), capacity: role.capacity, emoji: null, requiredRoleIds: [], reminders: true };
  });
}

export function publishGuildRun<R>(env: EventMemberEnv, objects: EventNamespace, transport: DiscordFetch<R>, actor: EventActor, id: string, expectedVersion: number, now: string): Effect.Effect<EventChange, D1Failed, EventAccessStore | R> {
  return Effect.flatMap(runEventPublish({ ...env, EVENT_OBJECT: objects }, transport, {
    memberId: actor.memberId,
    verifiedMember: actor,
    eventId: id,
    version: expectedVersion,
    source: "chat",
    now,
  }), result => runChange(result, "publishGuildRun", "Give eventId and version from guild_runs with period drafts."));
}

export function deleteGuildRun<R>(env: EventMemberEnv, objects: EventNamespace, transport: DiscordFetch<R>, actor: EventActor, id: string, expectedVersion: number): Effect.Effect<{ readonly removed: true; readonly event: GuildEvent } | { readonly error: string; readonly status: 400 | 403 | 404 | 409 | 503 }, D1Failed, BotStores | R> {
  return Effect.flatMap(runEventDelete({ ...env, EVENT_OBJECT: objects }, transport, {
    memberId: actor.memberId, verifiedMember: actor, eventId: id, version: expectedVersion, source: "chat",
  }), result => Match.value(result).pipe(
    Match.withReturnType<Effect.Effect<{ readonly removed: true; readonly event: GuildEvent } | { readonly error: string; readonly status: 400 | 403 | 404 | 409 | 503 }, D1Failed>>(),
    Match.discriminatorsExhaustive("kind")({
      applied: current => Effect.succeed({ removed: current.decision.removed, event: current.event }),
      invalid: () => Effect.succeed({ error: "Give eventId and version from guild_runs, and confirm true after the member says yes.", status: 400 as const }),
      refused: current => Effect.succeed({ error: current.decision.message, status: current.decision.status === 401 ? 403 as const : current.decision.status }),
      unavailable_evidence: current => {
        if (current.decision.reason === "remove_unavailable") return Effect.succeed({ error: current.decision.message, status: 503 as const });

        return Effect.fail(failEventAction("deleteGuildRun", current.cause, current.decision.message));
      },
      unknown_commit: current => Effect.fail(failEventAction("deleteGuildRun", current.cause, current.decision.message)),
    }),
  ));
}

export function cancelGuildSeries<R>(env: EventMemberEnv, objects: EventNamespace, transport: DiscordFetch<R>, actor: EventActor, id: string, now: string): Effect.Effect<EventChange, D1Failed, BotStores | R> {
  return Effect.flatMap(runEventCancelSeries({ ...env, EVENT_OBJECT: objects }, transport, {
    memberId: actor.memberId,
    verifiedMember: actor,
    eventId: id,
    source: "chat",
    now,
  }), result => runChange(result, "cancelGuildSeries", "Give the eventId of one week of the raid from guild_runs."));
}

export function createGuildRun<R>(env: RunCreateEnv, transport: DiscordFetch<R>, actor: EventActor, draft: RunDraft, key: string, now: string, source: "chat" | "addon" = "chat"): Effect.Effect<{ readonly event: GuildEvent } | { readonly error: string; readonly status: number }, D1Failed, BotStores | R> {
  if (env.EVENT_OBJECT === undefined) return Effect.succeed({ error: "Events are not available yet.", status: 503 });
  const zone = draft.timeZone ?? DUNGEON_TIME_ZONE;
  let start: Temporal.Instant;

  try { start = Temporal.PlainDateTime.from(`${draft.date}T${draft.time}`, { overflow: "reject" }).toZonedDateTime(zone, { disambiguation: "reject" }).toInstant(); }
  catch { return Effect.succeed({ error: "Give a real date (YYYY-MM-DD), a 24-hour time (HH:MM) and a time zone such as America/Chicago. On a clock-change day, one hour is missing or happens twice: choose another time.", status: 400 }); }

  const details = { title: draft.title, description: draft.description ?? "", startsAt: start.toString(), endsAt: start.add({ minutes: draft.durationMinutes ?? (draft.kind === "raid" ? RAID_DURATION_MINUTES : DUNGEON_DURATION_MINUTES) }).toString(), timeZone: zone, reminder: draft.reminder };

  let publishAt: string | null = null;
  let pastPostError: string | null = null;

  if (draft.postAt !== undefined) {
    if (draft.kind === "dungeon" || draft.kind === "battleground") return Effect.succeed({ error: "A dungeon or battleground run is posted at once, so it has no post time.", status: 400 });
    const post = postInstant(draft.postAt, zone, details.startsAt, now, Date.parse(details.startsAt) <= Date.parse(now) ? "defer" : "reject");

    if ("error" in post) return Effect.succeed(post);
    publishAt = post.publishAt;
    pastPostError = post.pastError ?? null;
  }

  const bad = { error: Match.value(draft.kind).pipe(
    Match.when("raid", () => "Check the raid name, the zone, the size (10 to 40), the role places and the last repeat date (YYYY-MM-DD)."),
    Match.when("event", () => "Check the event title, the zone, the group limit (1 to 500) and the signup options."),
    Match.orElse(() => "Check the run name, the zone and the group limit (1 to 40)."),
  ), status: 400 };

  let outcomeEffect: Effect.Effect<EventCreateActionOutcome, D1Failed, BotStores | R>;

  if (draft.kind === "raid") {
    const parsed = decodeRaidCreateOption({ ...details, ...draft.raid });

    if (Option.isNone(parsed)) return Effect.succeed(bad);
    outcomeEffect = createRaidRun(env, transport, actor, parsed.value, key, now, source, publishAt);
  } else if (draft.kind === "event") {
    const parsed = decodeRunDetailsOption(details);

    if (Option.isNone(parsed)) return Effect.succeed(bad);
    outcomeEffect = createGeneralEventRun(env, transport, actor, parsed.value, draft.capacity ?? null, draft.general ?? {}, key, now, source, publishAt);
  } else if (draft.kind === "dungeon") {
    const parsed = decodeRunDetailsOption(details);

    if (Option.isNone(parsed)) return Effect.succeed(bad);
    outcomeEffect = createGroupRun("dungeon", env, transport, actor, parsed.value, key, now, source);
  } else {
    const parsed = decodeBattlegroundDetailsOption({ ...details, capacity: draft.capacity ?? null });

    if (Option.isNone(parsed)) return Effect.succeed(bad);
    outcomeEffect = createGroupRun("battleground", env, transport, actor, parsed.value, key, now, source);
  }

  return Effect.flatMap(outcomeEffect, outcome => Match.value(outcome).pipe(
    Match.withReturnType<Effect.Effect<{ readonly event: GuildEvent } | { readonly error: string; readonly status: number }, D1Failed>>(),
    Match.discriminator("kind")("partial_commit", "unknown_commit", "lost_reply", current =>
      Effect.fail(failEventAction("createGuildRun", current.cause, current.decision.message))),
    Match.discriminatorsExhaustive("kind")({
      applied: current => Effect.succeed({ event: current.event }),
      invalid: () => Effect.succeed(bad),
      refused: current => Effect.succeed({
        error: pastPostError !== null && current.decision.status === 400 && current.decision.reason === "invalid" && current.decision.message === FUTURE_START_MESSAGE
          ? pastPostError
          : current.decision.message,
        status: current.decision.status === 401 ? 403 : current.decision.status,
      }),
      unavailable_evidence: current => {
        if (current.decision.reason === "binding") return Effect.succeed({ error: current.decision.message, status: 503 });

        return Effect.fail(failEventAction("createGuildRun", current.cause, current.decision.message));
      },
    }),
  ));
}

function handleAuthenticatedEventRequest(
  request: Request,
  url: URL,
  path: string,
  reportPage: boolean,
  reportId: string | null,
  env: EventAppEnv,
  transport: DiscordFetch,
  now: string,
): Effect.Effect<Response, D1Failed, EventServices> {
  return Effect.gen(function* () {
    const session = yield* eventSession(request, env, transport, now);

    if (session instanceof Response) {
      if (session.status === 401 && !path.startsWith("/events/api/") && (request.method === "GET" || request.method === "HEAD")) return unauthenticatedEventResponse(url, path, reportPage, reportId, request.method);

      return session;
    }

    const { actor, csrfToken } = session;

    if (!["GET", "HEAD"].includes(request.method) && !(yield* tryEventPromise("eventWriteAllowed", () => eventWriteAllowed(request, env)))) return eventResponse({ error: "Reload this page before trying again." }, 403);

    if (path === "/events/auth/logout" && request.method === "POST") {
      const token = eventCookie(request, "tt_event_session");

      if (token !== null) {
        const tokenHash = yield* tryEventPromise("digest", () => applicationDigest(token));
        yield* Effect.flatMap(EventAccessStore, store => store.deleteSession(tokenHash));
      }

      return new Response(null, { status: 303, headers: { Location: "/", "Set-Cookie": eventSetCookie("tt_event_session", "", 0), "Cache-Control": "no-store" } });
    }

    const reportKey = /^\/events\/api\/reports\/(\d{16,20})$/u.exec(path)?.[1];

    if (reportKey && request.method === "GET") {
      const report = yield* memberReport(reportKey, actor.memberId);

      return report ? privateEventJson(report)
        : eventResponse({ error: "Report unavailable. Ask for it again in Discord." }, 404);
    }

    const calendar = yield* Effect.flatMap(GoogleCalendar, service => service.handleRequest(request, env, actor, transport, now));

    if (calendar !== null) return calendar;

    if (!path.startsWith("/events/api/")) {
      if (!["GET", "HEAD"].includes(request.method)) return eventResponse({ error: "Method not allowed." }, 405);
      const assetRequest = new Request(new URL(reportPage ? "/report" : "/events", url), request);

      for (const name of ["If-None-Match", "If-Modified-Since", "If-Match", "If-Unmodified-Since", "Range", "If-Range"]) assetRequest.headers.delete(name);
      const assets = env.ASSETS;
      const response = yield* tryEventPromise("assetsFetch", () => assets.fetch(assetRequest));
      const headers = new Headers(response.headers);
      headers.set("Cache-Control", "private, no-store"); headers.set("Vary", "Cookie"); headers.set("X-Robots-Tag", "noindex, nofollow");
      headers.delete("ETag"); headers.delete("Last-Modified");
      const html = response.status === 200 && response.headers.get("Content-Type")?.startsWith("text/html");

      if (html) headers.delete("Content-Length");
      const page = new Response(response.body, { status: response.status, headers });

      if (request.method !== "GET" || !html) return page;

      if (reportPage) {
        if (reportId === null || typeof HTMLRewriter === "undefined") return page;
        const payload = yield* initialReportData(reportId, actor.memberId);

        const rewritten = yield* tryEventSync("htmlRewrite", () => new HTMLRewriter().on('script[type="application/json"][data-report-bootstrap]', {
          element(element) {
            element.setInnerContent(new Response(payload), { html: true });
          },
        }).transform(page));

        return new Response(rewritten.body, { status: rewritten.status, headers });
      }

      const wanted = Deferred.makeUnsafe<boolean>();
      const data = yield* initialData(env, transport, actor, csrfToken, now, wanted);

      const rewritten = yield* tryEventSync("htmlRewrite", () => new HTMLRewriter().on('script[type="application/json"][data-events-bootstrap]', {
        element(element) {
          Deferred.doneUnsafe(wanted, Effect.succeed(true));
          element.setInnerContent(new Response(data), { html: true });
        },
      }).transform(page));

      const body = rewritten.body === null ? null : attachStreamDispose(rewritten.body, async () => { Deferred.doneUnsafe(wanted, Effect.succeed(false)); });

      return new Response(body, { status: rewritten.status, headers });
    }

    return yield* handleEventApi(request, env, transport, now, { actor, csrfToken, surface: "website" });
  });
}

const PUBLIC_EVENTS_PATHS = new Set(["/events", "/events.html", "/events/index.html"]);

const publicEventsDoor = createStaticPublicDoor(() => ({
  id: "events-door",
  currentPath: "/events",
  title: "Guild events",
  lede: "Where Tiger Team schedules raids, dungeons, and battlegrounds.",
  summary: "Official raids run Wednesday and Sunday, 8:00 to 10:00 pm Central. Current members sign up, pick roles, and post dungeon or battleground runs here.",
  signInHref: "/events/auth/login",
  memberNote: "Event sign-ups and rosters are for current members. Discord tells us who you are. It does not share your messages.",
  imageBase: "/images/addon/events-list",
  imageAlt: "Guild events list in Tiger Quartermaster",
}));

function unauthenticatedEventResponse(url: URL, path: string, reportPage: boolean, reportId: string | null, method: string): Response {
  if (!path.startsWith("/events/api/") && (method === "GET" || method === "HEAD")) {
    if (!reportPage && url.searchParams.get("roster") !== "1" && PUBLIC_EVENTS_PATHS.has(path)) {
      return publicEventsDoor(method === "HEAD");
    }

    if (method === "GET") {
      return new Response(null, { status: 302, headers: { Location: reportPage ? eventSignInPath("/events/report?id=" + reportId) : url.searchParams.get("roster") === "1" ? eventSignInPath("/events?roster=1") : "/events/auth/login", "Cache-Control": "no-store" } });
    }
  }

  return eventResponse({ error: "Sign in with Discord." }, 401);
}

export function handleEventRequest(request: Request, env: EventAppEnv, transport: DiscordFetch, clock: () => Date = () => new Date()): Effect.Effect<Response | null, never, EventServices> {
  const url = new URL(request.url);
  let path: string;

  try { path = decodeURIComponent(url.pathname); }
  catch { return Effect.succeed(eventResponse({ error: "Invalid path." }, 400)); }

  if (["/report", "/report/", "/report.html"].includes(path)) return Effect.succeed(eventResponse({ error: "Report unavailable." }, 404));

  if (path !== "/events" && path !== "/events.html" && !path.startsWith("/events/")) return Effect.succeed(null);
  const now = clock().toISOString();
  const authProgram = eventAuth(request, env, transport, now);
  const reportPage = path === "/events/report";
  const reportId = url.searchParams.get("id");

  const afterAuth = (auth: Response | null): Effect.Effect<Response, D1Failed, EventServices> => {
    if (auth !== null) return Effect.succeed(auth);

    if (reportPage && !/^\d{16,20}$/u.test(reportId ?? "")) return Effect.succeed(eventResponse({ error: "Invalid report." }, 400));
    const sessionToken = eventCookie(request, "tt_event_session");

    if (sessionToken === null || !/^[a-f0-9]{32}$/u.test(sessionToken)) {
      return Effect.succeed(unauthenticatedEventResponse(url, path, reportPage, reportId, request.method));
    }

    return handleAuthenticatedEventRequest(request, url, path, reportPage, reportId, env, transport, now);
  };

  const recover = (cause: Cause.Cause<D1Failed>) => Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.map(reportDefect("events_request", cause), () =>
    eventResponse({ error: "Events could not be loaded. Try again." }, 503),
  );

  if (Exit.isExit(authProgram)) {
    if (Exit.isFailure(authProgram)) return Effect.succeed(eventResponse({ error: "Events could not be loaded. Try again." }, 503));

    const response = afterAuth(authProgram.value instanceof Response ? authProgram.value : null);

    if (Exit.isExit(response) && Exit.isSuccess(response) && response.value instanceof Response) return Effect.succeed(response.value);

    return response.pipe(Effect.catchCause(recover));
  }

  return Effect.flatMap(authProgram, afterAuth).pipe(Effect.catchCause(recover));
}

interface EventApiContext {
  readonly actor: EventActor;
  readonly csrfToken: string;
  readonly surface: "website" | "activity";
}

export function handleEventApi(request: Request, env: EventAppEnv, transport: DiscordFetch, now: string, access: EventApiContext): Effect.Effect<Response, D1Failed, EventServices> {
  const path = new URL(request.url).pathname;
  const { actor, csrfToken } = access;

  if (!path.startsWith("/events/api/")) return Effect.succeed(eventResponse({ error: "Not found." }, 404));

  if (path === "/events/api/rosters" || path.startsWith("/events/api/rosters/")) {
    return rosterApi(request, env, transport, actor, now, access.surface, async () => Option.getOrUndefined(await body(request)));
  }

  if (path === "/events/api/session" && request.method === "GET") return Effect.succeed(json(sessionReply(actor, csrfToken)));

  if (path === "/events/api/channels" && request.method === "GET" && !actor.canManage) return Effect.succeed(eventResponse({ error: "Only a current officer can manage events." }, 403));

  if (path === "/events/api/roles" && request.method === "GET" && !actor.canManage) return Effect.succeed(eventResponse({ error: "Only a current officer can manage event roles." }, 403));

  return Effect.gen(function* () {
    if (path === "/events/api/channels" && request.method === "GET") return json({ channels: yield* eventChannels(env, transport, actor, "manage").pipe(Effect.mapError(cause => failEvent("eventChannels", cause))) });

    if (path === "/events/api/roles" && request.method === "GET") return json({ roles: yield* eventRoles(env, transport, actor).pipe(Effect.mapError(cause => failEvent("eventRoles", cause))) });

    if (path === "/events/api/presets" || /^\/events\/api\/presets\/[a-f0-9]{32}$/u.test(path)) {
      if (!actor.canManage) return eventResponse({ error: "Only a current officer can manage signup presets." }, 403);

      if (path === "/events/api/presets" && request.method === "GET") {
        const rows = yield* Effect.flatMap(EventIndexStore, store => store.listSignupPresets());

        return yield* tryEventSync("decodePresets", () => json({ presets: rows.map(row => ({ id: row.id, name: row.name, options: decodePresetOptions(JSON.parse(row.options_json)) })) }));
      }

      if (path === "/events/api/presets" && request.method === "POST") {
        const content = yield* tryEventPromise("body", () => body(request));
        const parsed = decodePresetCreateOption(Option.getOrUndefined(content));

        if (Option.isNone(parsed)) return eventResponse({ error: "Check the preset name and signup options." }, 400);
        const id = (yield* tryEventPromise("digest", () => applicationDigest(`event-preset:${parsed.value.name.toLowerCase()}`))).slice(0, 32);
        const options = JSON.stringify(parsed.value.options);
        const indexStore = yield* EventIndexStore;
        const previous = yield* indexStore.readSignupPreset(id);

        if (previous !== null) return previous.options_json === options ? json({ id, name: previous.name, options: parsed.value.options }) : eventResponse({ error: "A preset with this name already exists. Choose another name." }, 409);
        const count = yield* indexStore.countSignupPresets();

        if (count >= 100) return eventResponse({ error: "Remove an old preset before adding another." }, 409);
        yield* indexStore.insertSignupPresetIgnore(id, parsed.value.name, options, actor.memberId, now);
        const saved = yield* indexStore.readSignupPreset(id);

        return saved?.options_json === options ? json({ id, name: saved.name, options: parsed.value.options }, 201) : eventResponse({ error: "A preset with this name already exists. Choose another name." }, 409);
      }

      if (path !== "/events/api/presets" && request.method === "DELETE") {
        const presetId = path.split("/").at(-1) ?? "";
        yield* Effect.flatMap(EventIndexStore, store => store.deleteSignupPreset(presetId));

        return json({ ok: true });
      }

      return eventResponse({ error: "Method not allowed." }, 405);
    }

    const objects = env.EVENT_OBJECT;

    if (objects === undefined) return eventResponse({ error: "Events are not available yet." }, 503);

    if (path === "/events/api/bootstrap" && request.method === "GET") {
      return json(yield* eventBootstrap(env, transport, actor, csrfToken, access.surface, now));
    }

    if (path === "/events/api/events" && request.method === "GET") {
      const page = yield* tryEventPromise("parseEventPage", () => parseEventPage(new URL(request.url), now, env, actor));

      if (page === null) return eventResponse({ error: "The event page is invalid. Refresh the schedule." }, 400);

      return json(yield* namedPage(yield* readEventPage(env, transport, actor, objects, page)));
    }

    if (request.method === "POST" && ["/events/api/dungeons", "/events/api/battlegrounds", "/events/api/raids", "/events/api/events"].includes(path)) {
      const key = request.headers.get("Idempotency-Key");

      if (key === null || !IDEMPOTENCY_KEY_PATTERN.test(key)) return eventResponse({ error: "A request key is required. Reload the form." }, 400);
      const content = yield* tryEventPromise("body", () => body(request));

      if (path === "/events/api/dungeons") {
        const parsed = decodeRunDetailsOption(Option.getOrUndefined(content));

        if (Option.isNone(parsed)) return eventResponse({ error: "Check the dungeon name and start time." }, 400);

        return createdEventResponse(yield* createGroupRun("dungeon", env, transport, actor, parsed.value, key, now, access.surface), "Check the dungeon name and dates. The end must follow the start.");
      }

      if (path === "/events/api/battlegrounds") {
        const parsed = decodeBattlegroundDetailsOption(Option.getOrUndefined(content));

        return Option.isSome(parsed) ? createdEventResponse(yield* createGroupRun("battleground", env, transport, actor, parsed.value, key, now, access.surface), "Check the battleground name and dates. The end must follow the start.") : eventResponse({ error: "Check the battleground details and group limit." }, 400);
      }

      if (path === "/events/api/raids") {
        const parsed = decodeRaidCreateOption(Option.getOrUndefined(content));

        return Option.isSome(parsed) ? createdEventResponse(yield* createRaidRun(env, transport, actor, { ...parsed.value, official: parsed.value.official ?? true }, key, now, access.surface, null), "Check the raid details, size and role places.") : eventResponse({ error: "Check the raid details, size and role places." }, 400);
      }

      const parsed = decodeEventInputOption(Option.getOrUndefined(content));

      return Option.isSome(parsed) ? createdEventResponse(yield* createGuildEvent(env, transport, actor, parsed.value, key, now, access.surface), "Check the event title, dates, channel and signup options.") : eventResponse({ error: "Check the event title, dates, channel and signup options." }, 400);
    }

    if (path === "/events/api/events/repeats") {
      if (request.method !== "GET") return eventResponse({ error: "Method not allowed." }, 405);

      if (!actor.canManage) return eventResponse({ error: "Only a current officer can manage events." }, 403);
      const query = new URL(request.url).searchParams;
      const scope = query.get("scope") ?? "open";

      if (query.getAll("scope").length > 1 || (scope !== "open" && scope !== "all")) {
        return eventResponse({ error: "Invalid repeat list scope." }, 400);
      }

      const loaded = yield* loadEventCreateChannels(env, transport, actor, "manage", access.surface);

      if (loaded.kind === "failed") return eventResponse({ error: loaded.outcome.decision.message }, 503);
      const repeats = yield* listEventRepeatCreates(actor.memberId, loaded.channels.map(channel => channel.id), scope, now);

      return json({ repeats });
    }

    const repeatRoute = /^\/events\/api\/events\/repeats\/([a-f0-9]{16})(?:\/(retry))?$/u.exec(path);

    if (repeatRoute !== null) {
      const batchId = repeatRoute[1];
      const repeatAction = repeatRoute[2];

      if (batchId === undefined) return eventResponse({ error: "Not found." }, 404);

      if (repeatAction === "retry") {
        if (request.method !== "POST") return eventResponse({ error: "Method not allowed." }, 405);
        const outcome = yield* retryEventRepeatCreate(env, transport, { memberId: actor.memberId, verifiedMember: actor, batchId, source: access.surface, now });

        return Match.value(outcome).pipe(
          Match.discriminator("kind")("unavailable_evidence", "unknown_commit", "lost_reply", current => eventResponse({ error: current.message }, 503)),
          Match.discriminatorsExhaustive("kind")({
            applied: current => json({ event: current.event, eventIds: current.eventIds, repeat: current.repeat }, 201),
            already_completed: current => json({ repeat: current.repeat }),
            refused: current => eventResponse({ error: current.message }, current.status),
            partial_commit: current => {
              const status = current.decision.failureKind === "refused" ? current.decision.refusalStatus ?? 409 : 503;

              return current.repeat === undefined
                ? eventResponse({ error: current.decision.message }, status)
                : json({ error: current.decision.message, repeat: current.repeat }, status);
            },
          }),
        );
      }

      if (request.method !== "GET" && request.method !== "DELETE") return eventResponse({ error: "Method not allowed." }, 405);

      if (!actor.canManage) return eventResponse({ error: "Only a current officer can manage events." }, 403);
      const record = yield* getEventRepeatCreate(batchId);

      if (record === null) return eventResponse({ error: "Incomplete repeating event not found." }, 404);
      const loaded = yield* loadEventCreateChannels(env, transport, actor, "manage", access.surface);

      if (loaded.kind === "failed") return eventResponse({ error: loaded.outcome.decision.message }, 503);

      if (!loaded.channels.some(channel => channel.id === record.channelId)) {
        return record.creatorId === actor.memberId
          ? eventResponse({ error: "You cannot use this event channel." }, 403)
          : eventResponse({ error: "Incomplete repeating event not found." }, 404);
      }

      if (request.method === "GET") {
        return json({ repeat: summarizeEventRepeatCreate(record, actor.memberId, now) });
      }

      const dismissed = yield* dismissEventRepeatCreate(batchId, now);

      if (dismissed.kind === "not_found") return eventResponse({ error: "Incomplete repeating event not found." }, 404);

      if (dismissed.kind === "completed") return eventResponse({ error: "This repeating event is already complete." }, 409);

      if (dismissed.kind === "in_progress") return eventResponse({ error: "This repeating event is currently being saved. Wait a moment and try again." }, 409);

      return json({ ok: true });
    }

    const detailsKind = detailsKindOf(path);
    const detailsPatch = detailsKind !== null;
    const route = /^\/events\/api\/(?:events|dungeons|battlegrounds|raids)\/([a-f0-9]{16})(?:\/(signup|publish|cancel|cancel-series))?$/u.exec(path);
    const id = route?.[1];

    if (id === undefined) return eventResponse({ error: "Not found." }, 404);
    const stub = objects.getByName(id);
    const event = yield* tryEventPromise("eventRead", () => stub.read(request.method === "DELETE"));

    if (event === null || !(yield* accessible(event, env, transport, actor).pipe(Effect.mapError(cause => failEvent("accessible", cause))))) return eventResponse({ error: "Event not found." }, 404);

    if (detailsKind !== null && !matchesDetailsKind(detailsKind, event.kind)) return eventResponse({ error: "Event not found." }, 404);
    const action = route?.[2];

    if (request.method === "GET" && action === undefined) return yield* changed({ event });

    if (request.method === "POST" && action === "signup") {
      const content = yield* tryEventPromise("body", () => body(request));
      const parsed = decodeSignupOption(Option.getOrUndefined(content));

      if (Option.isNone(parsed)) return eventResponse({ error: "Choose a signup option." }, 400);
      const key = request.headers.get("Idempotency-Key");

      if (key !== null && !/^[A-Za-z0-9-]{1,80}$/u.test(key)) return eventResponse({ error: "Invalid signup request key." }, 400);
      const { optionId } = parsed.value;

      if (key === null) {
        const refusal = optionId === null ? null : yield* raidSignupRefusal(event, actor.memberId);

        if (refusal !== null) return eventResponse({ error: refusal.error }, refusal.status);

        return yield* changed(yield* tryEventPromise("applyEventSignup", () => applyEventSignup(env, stub, actor, event, optionId, now, access.surface)));
      }

      const result = yield* runEventSignup(env, transport, {
        memberId: actor.memberId,
        eventId: id,
        choice: signupChoice(optionId),
        operationId: key,
        source: access.surface,
        now,
        verified: { actor, stub, event },
        optionMode: "exact",
      });

      return yield* actionResponse(result, "Choose an event option.");
    }

    const organizerAction = request.method === "DELETE" && action === undefined || request.method === "POST" && action === "cancel" || request.method === "PATCH" && detailsPatch && action === undefined;

    const allowed = organizerAction ? canManageRun(actor, event) : actor.canManage;

    if (!allowed) return eventResponse({
      error: event.kind === "raid" && !event.unofficial ? RAID_OFFICER_ONLY : isMemberRun(event) && event.creatorId !== actor.memberId ? "Only the run organizer or a current officer can change this run." : "Only a current officer can manage event settings.",
    }, 403);

    const postsNow = request.method === "POST" && action === "publish" && event.status === "draft"
      && !eventAwaitsRoster(event) && (event.publishAt === null || Date.parse(event.publishAt) <= Date.parse(now));

    const managedChannel = (yield* eventChannels(env, transport, actor, actor.canManage ? "manage" : "organize", postsNow || event.cardPosted === true).pipe(Effect.mapError(cause => failEvent("eventChannels", cause)))).find(channel => channel.id === event.channelId);

    if (managedChannel === undefined) return eventResponse({ error: "You cannot manage this event channel." }, 403);

    if (request.method === "DELETE" && action === undefined) {
      const content = yield* tryEventPromise("body", () => body(request));
      const parsed = decodeExpectedVersionOption(Option.getOrUndefined(content));

      if (Option.isNone(parsed)) return eventResponse({ error: "Reload the run before deletion." }, 400);

      const result = yield* runEventDelete(env, transport, {
        memberId: actor.memberId, verified: { actor, channel: managedChannel, event, stub },
        eventId: id, version: parsed.value.expectedVersion, source: access.surface,
      });

      return Match.value(result).pipe(
        Match.discriminator("kind")("unavailable_evidence", "unknown_commit", current => eventResponse({ error: current.decision.message }, 503)),
        Match.discriminatorsExhaustive("kind")({
          applied: current => json({ removed: current.decision.removed }),
          invalid: () => eventResponse({ error: "Reload the run before deletion." }, 400),
          refused: current => eventResponse({ error: current.decision.message }, current.decision.status),
        }),
      );
    }

    if (request.method === "POST" && action === "cancel-series") {
      const result = yield* runEventCancelSeries(env, transport, {
        memberId: actor.memberId,
        eventId: id,
        source: access.surface,
        now,
        verified: { actor, channel: managedChannel, event, stub },
      });

      return yield* actionResponse(result, "Reload the event before stopping the weekly raid.");
    }

    if (request.method === "POST" && (action === "publish" || action === "cancel")) {
      const content = request.body === null ? Option.some<Schema.Json>({}) : yield* tryEventPromise("body", () => body(request, true));
      const parsed = decodeOptionalVersionOption(Option.getOrUndefined(content));
      const invalid = action === "publish" ? "Reload the event before publication." : "Reload the event before cancellation.";

      if (Option.isNone(parsed)) return eventResponse({ error: invalid }, 400);

      const target = {
        memberId: actor.memberId,
        eventId: id,
        version: parsed.value.expectedVersion ?? event.version,
        source: access.surface,
        now,
      };

      const result = action === "publish"
        ? yield* runEventPublish(env, transport, { ...target, verified: { actor, channel: managedChannel, event, stub } })
        : yield* runEventCancel(env, transport, { ...target, verifiedMember: actor }, () => Effect.succeed({ stub, event }));

      return yield* actionResponse(result, invalid);
    }

    if (request.method === "PATCH" && action === undefined) {
      const content = yield* tryEventPromise("body", () => body(request));
      const payload = Option.getOrUndefined(content);
      const verified = { actor, channel: managedChannel, event, stub };
      let invalid: string;
      let result: EventEditActionOutcome;

      if (detailsKind !== null) {
        invalid = "Check the run details.";
        const patch = parseDetailsPatch(detailsKind, payload);

        if (patch === null) return eventResponse({ error: invalid }, 400);
        const { expectedVersion, ...details } = patch;

        result = yield* runEventEdit(env, transport, {
          memberId: actor.memberId,
          verified,
          eventId: id,
          version: expectedVersion,
          source: access.surface,
          mode: "details",
          ...details,
          now,
        });
      } else {
        invalid = "Check the event settings.";
        const envelope = decodeExpectedVersionEnvelopeOption(payload);

        if (Option.isNone(envelope)) return eventResponse({ error: invalid }, 400);
        const { expectedVersion, ...rest } = envelope.value;
        const parsed = decodeEventInputOption(rest);

        if (Option.isNone(parsed)) return eventResponse({ error: invalid }, 400);
        const input = parsed.value;

        result = yield* runEventEdit(env, transport, {
          memberId: actor.memberId,
          verified,
          eventId: id,
          version: expectedVersion,
          source: access.surface,
          mode: "settings",
          input,
          now,
        });
      }

      return yield* actionResponse(result, invalid);
    }

    return eventResponse({ error: "Method not allowed." }, 405);
  });
}

export function runEventMaintenance(env: EventAppEnv, now: string, transport: DiscordFetch): Effect.Effect<void, D1Failed, EventServices> {
  const objects = env.EVENT_OBJECT;

  if (objects === undefined) return Effect.void;

  return Effect.gen(function* () {
    const accessStore = yield* EventAccessStore;
    yield* accessStore.pruneExpiredSessions(now);
    yield* accessStore.pruneExpiredOAuthStates(now);
    const dueIds = yield* Effect.flatMap(EventIndexStore, store => store.listDueIds(Date.parse(now)));

    for (const id of dueIds) {
      yield* tryEventPromise("wake", () => objects.getByName(id).wake()).pipe(
        Effect.catch(() => Effect.sync(() => console.warn(JSON.stringify({ event: "event_delivery", outcome: "retry_pending", eventId: id })))),
      );
    }

    yield* runEventSeriesMaintenance(objects, now);
    yield* runEventRepeatMaintenance(objects, now);

    yield* moveOptionalRaidCards(objects, env.DISCORD_RAID_SIGNUPS_CHANNEL_ID, env.DISCORD_OPTIONAL_RAIDS_CHANNEL_ID, now);
    yield* moveScheduledRaidCards(objects, env.DISCORD_OPTIONAL_RAIDS_CHANNEL_ID, env.DISCORD_RAID_SIGNUPS_CHANNEL_ID, now);

    yield* Effect.flatMap(GoogleCalendar, service => service.runMaintenance(env, transport, now));
  });
}

type ParsedEventComponent =
  | { readonly kind: "reply"; readonly response: Response | null }
  | { readonly kind: "rosters" }
  | { readonly kind: "card"; readonly action: "cardnew" | "cardok"; readonly reference: string }
  | { readonly kind: "signup"; readonly id: string; readonly option: string | null; readonly withdraw: boolean; readonly objects: EventNamespace };

async function parseEventComponent(input: CommandComponentInput, env: EventAppEnv): Promise<ParsedEventComponent> {
  const custom = await verifyCommandId(input.customId, env.FORM_SECRET);

  if (custom?.scope !== "event") return { kind: "reply", response: null };

  if (custom.action === "rosters") return { kind: "rosters" };

  if ((custom.action === "cardnew" || custom.action === "cardok") && /^[a-f0-9]{16}$/u.test(custom.reference)) return { kind: "card", action: custom.action, reference: custom.reference };
  const match = /^([a-f0-9]{16})_(.+)$/u.exec(custom.reference);
  const withdraw = custom.action === "w" && /^[a-f0-9]{16}$/u.test(custom.reference);
  const id = withdraw ? custom.reference : custom.action === "s" ? match?.[1] : undefined;
  const option = withdraw ? null : match?.[2];
  const objects = env.EVENT_OBJECT;

  if (id === undefined || option === undefined || objects === undefined) return { kind: "reply", response: commandReply("This event button is not available.") };

  return { kind: "signup", id, option, withdraw, objects };
}

function executeEventComponent(parsed: Exclude<ParsedEventComponent, { readonly kind: "reply" }>, input: CommandComponentInput, env: EventAppEnv, transport: DiscordFetch, now: string): Effect.Effect<Response | null, D1Failed, BotStores> {
  if (parsed.kind === "rosters") return openRosterActivity(env, input, now);

  if (parsed.kind === "card") return resolveCardButton(input, env, transport, parsed.action, parsed.reference);
  const { id, option, withdraw, objects } = parsed;

  return Effect.gen(function* () {
    const actor = yield* loadEventActor(env, transport, input.actorId);

    if (actor instanceof Response) return commandReply("I could not verify your guild membership.");

    return yield* Effect.gen(function* () {
      const stub = objects.getByName(id);
      const event = yield* tryEventPromise("eventRead", () => stub.read());

      if (event === null || !(yield* accessible(event, env, transport, actor).pipe(Effect.mapError(cause => failEvent("accessible", cause))))) return commandReply("You cannot use this event.");

      if (input.channelId !== event.channelId) {
        const url = new URL(`/events?event=${encodeURIComponent(id)}`, env.PUBLIC_SITE_ORIGIN);

        return commandReply(`Your signup has not changed. Use the card in <#${event.channelId}> or [manage your signup](${url.href}).`);
      }

      if (withdraw && eventAwaitsRoster(event)) {
        const raidId = yield* Effect.flatMap(EventRaidStore, store => store.readRaidIdByEvent(id));
        const raid = raidId !== null ? yield* readRaid(raidId) : null;

        if (!raid) return commandReply("I couldn't find this raid.");

        const operation = yield* tryEventPromise("signupOp", () => eventSignupOperation(actor.memberId, "raid_card", {
          operationId: input.id,
          eventId: id,
          choice: { kind: "withdraw" },
        }));

        const decision = yield* applyRaidWithdrawal(env, transport, actor.memberId, raid, now, "raid_card", { kind: "operation", operation });

        return commandReply(decision.kind === "outcome" && decision.outcome === "withdrawn" ? "You're marked away for this raid. Your other raids are unchanged." : "I couldn't change your signup. Check your place with an officer.");
      }

      const result = yield* runEventSignup(env, transport, {
        memberId: actor.memberId,
        eventId: id,
        choice: signupChoice(option),
        operationId: input.id,
        source: "raid_card",
        now,
        verified: { actor, stub, event },
        optionMode: "exact",
      });

      return Match.value(result).pipe(
        Match.discriminator("kind")("refused", "unavailable_evidence", "unknown_commit", current => commandReply(current.decision.message)),
        Match.discriminatorsExhaustive("kind")({
          applied: current => {
            if (current.signup === null) {
              return commandReply(current.outcome === "withdrawn" ? "Your signup was removed." : "No signup was removed. Check the current list.");
            }

            return commandReply(current.signup.status === "waiting" ? "You are on the waiting list." : "You are signed up.");
          },
          invalid: () => commandReply("This event button is not available."),
        }),
      );
    }).pipe(Effect.catch(() => Effect.succeed(commandReply("The event could not be updated. Try again."))));
  });
}

export async function prepareEventComponent(input: CommandComponentInput, env: EventAppEnv, transport: DiscordFetch, now: string): Promise<Effect.Effect<Response | null, D1Failed, BotStores>> {
  const parsed = await parseEventComponent(input, env);

  return parsed.kind === "reply" ? Effect.succeed(parsed.response) : executeEventComponent(parsed, input, env, transport, now);
}

function resolvedNote(content: string): Response {
  return Response.json({ type: 7, data: { content, embeds: [], components: [], allowed_mentions: { parse: [] } } });
}

function resolveCardButton(input: CommandComponentInput, env: EventAppEnv, transport: DiscordFetch, action: "cardnew" | "cardok", id: string): Effect.Effect<Response, D1Failed, EventAccessStore> {
  return Effect.gen(function* () {
    const actor = yield* loadEventActor(env, transport, input.actorId);

    if (actor instanceof Response) return commandReply("I could not verify your guild membership.");

    if (!actor.canManage) return commandReply("Only an officer or the GM can use this button.");
    const objects = env.EVENT_OBJECT;
    const stub = objects?.getByName(id);
    const event = stub === undefined ? null : yield* tryEventPromise("eventRead", () => stub.read());

    if (stub === undefined || event === null) return commandReply("This event is not available.");

    if (event.cardPosted === true && event.cardUnconfirmed !== true) return commandReply(`The signup card for ${event.title} is posted already. Nothing changed.`);

    return yield* Effect.gen(function* () {
      const result = action === "cardnew"
        ? yield* tryEventPromise("repostCard", async () => stub.repostCard?.())
        : yield* tryEventPromise("confirmCard", async () => stub.confirmCard?.());

      if (result === undefined) return commandReply("This step is not available yet.");

      if ("error" in result) return commandReply(result.status === 404 && action === "cardok" ? `I do not see a card for ${event.title} in <#${event.channelId}>. Press Repost card to post one.` : result.error);

      return resolvedNote(action === "cardnew" ? `Signup card posted in <#${event.channelId}> by <@${actor.memberId}>.` : `Confirmed in <#${event.channelId}> by <@${actor.memberId}>. Signups are open.`);
    }).pipe(Effect.catch(() => Effect.succeed(commandReply("The card could not be checked. Try again."))));
  });
}

export function eventAppLaunch(guildId: string | null | undefined, env: EventAppEnv): Response {
  if (guildId !== env.DISCORD_GUILD_ID) return commandReply("Use this command in the Tiger Team server.");

  if (activityMode(env.DISCORD_ACTIVITY_MODE) === "ready") return Response.json({ type: 12 });

  return Response.json({ type: 4, data: { flags: 64, allowed_mentions: { parse: [] },
    content: "Browse guild events or organize a run on the website. The Discord view is being set up.",
    components: [{ type: 1, components: [{ type: 2, style: 5, label: "Open guild events", url: new URL("/events", env.PUBLIC_SITE_ORIGIN).href }] }],
  } });
}

export function handleEventCommand(input: CommandInput, context: CommandContext): Effect.Effect<Response | null, D1Failed, BotStores> {
  if (input.name === "events") return Effect.succeed(eventAppLaunch(input.guildId, context.env));

  if (input.name !== "event") return Effect.succeed(null);

  return Effect.gen(function* () {
    const actor = yield* loadEventActor(context.env, context.transport, input.actorId);

    if (actor instanceof Response) return commandReply("This app is for current Tiger Team members. Guild membership must be verified first.");

    return yield* Effect.gen(function* () {
      const zone = stringOption(input, "zone") ?? "America/Chicago";
      const toInstant = (value: string): string => /Z$|[+-]\d\d:\d\d$/u.test(value) ? Temporal.Instant.from(value).toString() : Temporal.PlainDateTime.from(value).toZonedDateTime(zone, { disambiguation: "reject" }).toInstant().toString();

      const parsed = yield* tryEventSync("decodeEventInput", () => decodeEventInputOption({ title: stringOption(input, "title"), startsAt: toInstant(stringOption(input, "start") ?? ""), endsAt: toInstant(stringOption(input, "end") ?? ""), timeZone: zone,
        channelId: stringOption(input, "channel") ?? input.channelId, status: "published", capacity: integerOption(input, "capacity") ?? null,
        options: [{ id: "attending", label: "Attend", capacity: null }], reminderMinutes: [15], repeat: null }));

      if (Option.isNone(parsed)) return commandReply("Check the title, channel, capacity and start/end dates. Use YYYY-MM-DDTHH:mm and a named time zone.");
      const outcome = yield* createGuildEvent(context.env, context.transport, actor, parsed.value, input.id, context.now, "command");

      return createdEventCommandReply(outcome, "Check the title, channel, capacity and start/end dates. Use YYYY-MM-DDTHH:mm and a named time zone.", "Event created.", context.env.PUBLIC_SITE_ORIGIN);
    }).pipe(Effect.catch(() => Effect.succeed(commandReply("The event could not be created. Check its dates and try again."))));
  });
}

function handleDungeonCommand(input: CommandInput, context: CommandContext): Effect.Effect<Response | null, D1Failed, EventAccessStore> {
  if (input.name !== "dungeon") return Effect.succeed(null);

  if (input.guildId !== context.env.DISCORD_GUILD_ID) return Effect.succeed(commandReply("Use this command in the Tiger Team server."));

  if (input.path[1] === "create" && activityMode(context.env.DISCORD_ACTIVITY_MODE) === "ready") return Effect.succeed(eventAppLaunch(input.guildId, context.env));

  if (input.path[1] === "create") {
    return tryEventPromise("openDungeonForm", () => openDungeonForm(input.actorId, input.id, context.env.FORM_SECRET));
  }

  if (input.path[1] !== "launcher") return Effect.succeed(null);

  return Effect.gen(function* () {
    const actor = yield* loadEventActor(context.env, context.transport, input.actorId);

    if (actor instanceof Response) return commandReply("I could not verify your guild membership.");
    const channel = yield* dungeonLauncherChannel(actor, context).pipe(Effect.mapError(cause => failEvent("dungeonLauncherChannel", cause)));

    if (channel instanceof Response) return channel;
    const launcher = yield* tryEventPromise("dungeonLauncherMessage", () => dungeonLauncherMessage(context.env.FORM_SECRET, context.env.PUBLIC_SITE_ORIGIN));

    return Response.json({ type: 4, data: { ...launcher, flags: 64,
      content: `Preview for #lfg. Select Post in #lfg to send this shared button.\n\n${launcher.content}`,
      components: [...launcher.components ?? [], { type: 1, components: [{ type: 2, style: 1, label: "Post in #lfg", custom_id: yield* tryEventPromise("dungeonPostId", () => dungeonPostId(input.actorId, input.id, context.env.FORM_SECRET)) }] }],
    } });
  }).pipe(Effect.catch(() => Effect.succeed(commandReply("The launcher could not be prepared. Try again."))));
}

export async function prepareDungeonCommand(input: CommandInput, context: CommandContext): Promise<Effect.Effect<Response | null, D1Failed, EventAccessStore>> {
  if (input.name === "dungeon" && input.guildId === context.env.DISCORD_GUILD_ID && input.path[1] === "create" && activityMode(context.env.DISCORD_ACTIVITY_MODE) !== "ready") {
    return Effect.succeed(await openDungeonForm(input.actorId, input.id, context.env.FORM_SECRET));
  }

  return handleDungeonCommand(input, context);
}

export const dungeonLauncherTarget = <R>(env: EventMemberEnv, transport: DiscordFetch<R>, actor: EventActor): Effect.Effect<{ readonly channelId: string } | { readonly error: string }, Error, R> =>
  actor.canManage
    ? Effect.map(eventChannels(env, transport, actor, "manage"), channels => {
      const channel = selectRunChannel(raidChannelConfig(env), channels);

      return channel === null ? { error: "A single #lfg channel with posting access is required." } : { channelId: channel };
    })
    : Effect.succeed({ error: "Only a current officer can post the shared form." });

const dungeonLauncherChannel = (actor: EventActor, context: CommandContext): Effect.Effect<string | Response, Error> =>
  Effect.map(dungeonLauncherTarget(context.env, context.transport, actor), target => "error" in target ? commandReply(target.error) : target.channelId);

export function queueDungeonLauncher<R>(env: EventMemberEnv & Pick<RaidJobEnv, "JOBS"> & { readonly PUBLIC_SITE_ORIGIN: string }, transport: DiscordFetch<R>, actor: EventActor, key: string, now: string): Effect.Effect<{ readonly channelId: string } | { readonly error: string }, D1Failed, JobsStore | R> {
  return Effect.gen(function* () {
    const target = yield* dungeonLauncherTarget(env, transport, actor).pipe(Effect.mapError(cause => failEvent("dungeonLauncherTarget", cause)));

    if ("error" in target) return target;
    const message = yield* tryEventPromise("dungeonLauncherMessage", () => dungeonLauncherMessage(env.FORM_SECRET, env.PUBLIC_SITE_ORIGIN));
    yield* queueChannelMessage(env, { jobId: `dungeon-launcher:${key}`, channelId: target.channelId }, message, now);

    return target;
  });
}

type ParsedDungeonComponent =
  | { readonly kind: "reply"; readonly response: Response }
  | { readonly kind: "post"; readonly openingId: string }
  | { readonly kind: "save"; readonly details: NonNullable<ReturnType<typeof parseDungeonForm>>; readonly openingId: string };

async function parseDungeonComponent(input: CommandComponentInput, context: CommandContext): Promise<ParsedDungeonComponent> {
  if (input.guildId !== context.env.DISCORD_GUILD_ID) return { kind: "reply", response: commandReply("Use this button in the Tiger Team server.") };
  const custom = await verifyCommandId(input.customId, context.env.FORM_SECRET);

  if (custom?.scope !== "dungeon") return { kind: "reply", response: commandReply("This dungeon button is invalid. Open a new form.") };

  if (custom.action === "open" && custom.reference === "runs" && input.type === 3) return { kind: "reply", response: await openDungeonForm(input.actorId, input.id, context.env.FORM_SECRET) };

  if (!((custom.action === "save" && input.type === 5) || (custom.action === "post" && input.type === 3))) return { kind: "reply", response: commandReply("This dungeon control is invalid.") };
  const identity = await readDungeonFormId(input.customId, custom.action, input.actorId, context.env.FORM_SECRET, context.now);

  if (identity === null) return { kind: "reply", response: commandReply("This form is invalid or has expired. Open a new form.") };

  if (custom.action === "post") return { kind: "post", openingId: identity.openingId };
  const details = parseDungeonForm(input.values, input.selected);

  if (details === null) return { kind: "reply", response: commandReply("Check the dungeon, Central Time start and duration. Missing or repeated local times are not accepted.") };

  return { kind: "save", details, openingId: identity.openingId };
}

function executeDungeonComponent(parsed: Exclude<ParsedDungeonComponent, { readonly kind: "reply" }>, input: CommandComponentInput, context: CommandContext): Effect.Effect<Response, never, BotStores> {
  return Effect.gen(function* () {
    const actor = yield* loadEventActor(context.env, context.transport, input.actorId);

    if (actor instanceof Response) return commandReply("I could not verify your guild membership.");

    if (parsed.kind === "post") {
      const posted = yield* queueDungeonLauncher(context.env, context.transport, actor, parsed.openingId, context.now);

      return commandReply("error" in posted ? posted.error : "The dungeon form button is queued for #lfg.");
    }

    const outcome = yield* createGroupRun("dungeon", context.env, context.transport, actor, parsed.details, parsed.openingId, context.now, "command");

    return createdEventCommandReply(outcome, "Check the run details.", "Run created.", context.env.PUBLIC_SITE_ORIGIN);
  }).pipe(Effect.catch(() => Effect.succeed(commandReply("The run could not be prepared. Try again."))));
}

export async function prepareDungeonComponent(input: CommandComponentInput, context: CommandContext): Promise<Effect.Effect<Response, D1Failed, BotStores>> {
  const parsed = await parseDungeonComponent(input, context);

  return parsed.kind === "reply" ? Effect.succeed(parsed.response) : executeDungeonComponent(parsed, input, context);
}
