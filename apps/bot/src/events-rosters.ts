import type { DiscordFetch } from "@tiger/core/discord";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import { streamRosterReply } from "./events-roster-stream.ts";
import { commandReply, signCommandId, type CommandComponentInput } from "./command-context.ts";
import { activityMode } from "./events-activity-mode.ts";
import { failureCode, logEffectRecovery, reportDefect } from "./background-failures.ts";
import { findLeaseLost } from "./capabilities/lease.ts";
import { Temporal } from "@js-temporal/polyfill";
import { isCrewSlug, raidCrew } from "@tiger/core/crews";
import { raidCrewOf } from "./domain/raid-snapshot.ts";
import { isServingOfficer } from "./domain/members.ts";
import { readConfirmedRoster, readRaid } from "./domain/raid-commands.ts";
import type { RaidCommandRecord } from "./stores/raid-store.ts";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { strictFields } from "./capabilities/contract.ts";
import { applicationDigest } from "./application-security.ts";
import { eventResponse, privateEventJson, loadEventActor, type EventActor } from "./events-access.ts";
import type { EventAppEnv } from "./events.ts";
import { queueChannelMessage } from "./raid-post-queue.ts";
import { pendingProposal } from "./raid-proposal-edit.ts";
import { isSeatRole, type Seat } from "./capabilities/roster-seat.ts";
import { AssistantInput, runRosterAssistant } from "./events-roster-assistant.ts";
import { IDEMPOTENCY_KEY_PATTERN, INVALID_SEATS_MESSAGE, RosterSavePayload, type RosterSaveSource } from "./capabilities/roster-save.ts";
import { loadRosterSaveTarget, runRosterSave } from "./events-roster-save-action.ts";
import { tryD1, type D1Failed } from "./stores/d1.ts";
import { AgentUsageStore } from "./stores/agent-usage-store.ts";
import { BotHistoryStore } from "./stores/bot-history-store.ts";
import { EventAccessStore } from "./stores/event-access-store.ts";
import { EventRosterStore } from "./stores/event-roster-store.ts";
import { JobsStore } from "./stores/jobs-store.ts";
import { MembershipStore } from "./stores/membership-store.ts";
import { PrepDraftStore } from "./stores/prep-draft-store.ts";
import { RaidCommandStore } from "./stores/raid-command-store.ts";
import { RaidSnapshotStore } from "./stores/raid-snapshot-store.ts";
import { canSignUpRank, draftSnapshot, RaidStore } from "./stores/raid-store.ts";
import { RosterCardStore } from "./stores/roster-card-store.ts";
import { RosterStore } from "./stores/roster-store.ts";

const decodeRosterSavePayload = Schema.decodeUnknownOption(RosterSavePayload, strictFields);

const decodeAssistantInput = Schema.decodeUnknownOption(AssistantInput, strictFields);

type RosterApiStores = AgentUsageStore | BotHistoryStore | EventAccessStore | EventRosterStore | JobsStore | MembershipStore | PrepDraftStore | RaidCommandStore | RaidSnapshotStore | RaidStore | RosterCardStore | RosterStore;

function readRosterView(raid: RaidCommandRecord, now: string) {
  const localDate = Temporal.Instant.from(raid.starts_at).toZonedDateTimeISO(GUILD_TIME_ZONE).toPlainDate().toString();

  return Effect.map(lineup(raid, localDate, now), ({ draft: _draft, expectedDraft: _expectedDraft, ...view }) => ({ localDate, view }));
}

function readInitialRoster(raidId: number, now: string) {
  return Effect.gen(function* () {
    const raid = yield* readRaid(raidId);

    if (raid === null || raid.status !== "planned" || Date.parse(raid.starts_at) <= Date.parse(now)) return null;

    return { raidId: raid.id, roster: (yield* readRosterView(raid, now)).view };
  }).pipe(
    Effect.catchCause(cause => {
      if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
      const found = Cause.findErrorOption(cause);
      const failure = Option.isSome(found) ? found.value : Cause.squash(cause);
      const lease = findLeaseLost(failure);

      if (lease !== null) return Effect.die(lease);

      if (Option.isSome(found)) {
        return Effect.sync(() => {
          logEffectRecovery("events_rosters_recovery", "initial_roster", found.value);

          return null;
        });
      }

      return Effect.map(reportDefect("events_rosters_initial", cause), () => null);
    }),
  );
}

function schedule(now: string, eventId: string | null) {
  return Effect.gen(function* () {
    const rows = yield* Effect.flatMap(EventRosterStore, store => store.listSchedule(now));

    const raids = rows.map(({ is_optional, signupCrews, draft, confirmed, ...raid }) => ({
      ...raid,
      optional: Boolean(is_optional),
      crew: is_optional ? null : raidCrew(raid.title, signupCrews?.split(",").filter(isCrewSlug) ?? []),
      draft: Boolean(draft),
      confirmed: Boolean(confirmed),
    }));

    const target = eventId !== null ? raids.find(item => item.eventId === eventId) : raids[0];
    const initial = target === undefined ? null : yield* readInitialRoster(target.id, now);

    return privateEventJson({ raids, initial });
  });
}

function lineup(raid: RaidCommandRecord, day: string, now: string) {
  return Effect.gen(function* () {
    const draft = yield* pendingProposal(raid, now);
    const expectedDraft = draft === null ? null : draftSnapshot(draft);
    const confirmed = yield* readConfirmedRoster(raid.id);
    const rows = yield* Effect.flatMap(EventRosterStore, store => store.listLineup(day, raid.id, draft?.id ?? null));

    const players = rows.map(({ away, character_id, raid_group: _group, updated_at, roster_omitted_at, ...player }) => {
      const omitted = roster_omitted_at !== null && roster_omitted_at === updated_at;

      const blockedReason = () => {
        if (!canSignUpRank(player.rank, Boolean(raid.is_optional))) return "Social member";

        if (away) return "Away";

        if (player.state === "out" && !omitted) return "Signed out";

        if (player.state && character_id !== player.id) return "Signup changed";

        return raid.is_optional && !player.state ? "Signup required" : null;
      };

      const blocked = blockedReason();

      return { ...player, blocked };
    });

    const source = draft ? "draft" : confirmed ? "confirmed" : "signups";
    const seats: Seat[] = [];
    const groups = Array.from({ length: Math.ceil(raid.size / 5) }, () => 0);

    const candidates = draft ? draft.members.map(m => ({ id: m.character_id, group: m.raid_group, reserve: m.seat_kind === "reserve", role: m.role }))
      : rows.filter(row => row.state === "in" || row.state === "late" || row.state === "reserve")
        .map(row => ({ id: row.id, group: row.raid_group, reserve: row.state === "reserve", role: row.role }));

    for (const item of candidates.sort((a, b) => Number(Boolean(b.group)) - Number(Boolean(a.group)))) {
      const player = players.find(p => p.id === item.id);

      if (!player || player.blocked || !isSeatRole(item.role)) continue;
      const index = item.group && (groups[item.group - 1] ?? 5) < 5 ? item.group - 1 : groups.findIndex(count => count < 5);
      const group = item.reserve || index < 0 ? null : index + 1;

      if (group !== null) groups[index] = (groups[index] ?? 0) + 1;
      seats.push({ id: item.id, role: item.role, group });
    }

    const revision = yield* tryD1("events-rosters.digest", () => applicationDigest(JSON.stringify([raid, draft?.id, confirmed?.id, rows, seats])));

    const saved = draft ?? confirmed;

    const needsProposal = !saved || seats.length !== saved.members.length || seats.some(item =>
      !saved.members.some(member => member.character_id === item.id && member.role === item.role &&
        member.seat_kind === (item.group === null ? "reserve" : "main") && (member.raid_group ?? null) === item.group));

    return { revision, players, seats, source, draft, expectedDraft, needsProposal };
  });
}

function saveRosterRequest(
  request: Request,
  env: EventAppEnv,
  actor: EventActor,
  now: string,
  parseBody: () => Promise<Schema.Json | undefined>,
  rawRaidId: string,
  source: RosterSaveSource,
): Effect.Effect<Response, D1Failed, RosterApiStores> {
  return Effect.gen(function* () {
    const parsedId = Number(rawRaidId);
    const raidId = Number.isSafeInteger(parsedId) && parsedId > 0 ? parsedId : null;
    const target = yield* loadRosterSaveTarget(actor, raidId, now);

    if (target.kind === "denied") return eventResponse({ error: target.error.message }, target.error.status);

    if (target.kind === "unavailable") {
      console.error(JSON.stringify({ event: "roster_save", outcome: "unavailable_evidence", reason: target.error.reason, failure: target.failure }));

      return eventResponse({ error: target.error.message }, 503);
    }

    const key = request.headers.get("Idempotency-Key");
    const input = decodeRosterSavePayload(yield* tryD1("events-rosters.parseSaveBody", parseBody));

    if (Option.isNone(input) || key === null || !IDEMPOTENCY_KEY_PATTERN.test(key)) return eventResponse({ error: INVALID_SEATS_MESSAGE }, 400);
    const stores = yield* Effect.context<EventRosterStore | PrepDraftStore | RaidStore | RosterStore>();

    const outcome = yield* runRosterSave(env, {
      actor,
      verified: target.verified,
      raidId: target.verified.raid.id,
      idempotencyKey: key,
      revision: input.value.revision,
      seats: input.value.seats,
      source,
      now,
      readLineup: (raid, localDate, at) => Effect.provideContext(lineup(raid, localDate, at), stores).pipe(
        Effect.map(view => ({ revision: view.revision, expectedDraft: view.expectedDraft, players: view.players })),
      ),
    });

    if ("cause" in outcome && outcome.cause !== undefined) {
      console.error(JSON.stringify({
        event: "roster_save",
        outcome: outcome.kind,
        reason: "reason" in outcome.decision ? outcome.decision.reason : undefined,
        failure: failureCode(outcome.cause.cause),
      }));
    }

    return Match.value(outcome).pipe(
      Match.discriminator("kind")("refused", "saved_incomplete_notification", current => eventResponse({ error: current.decision.message }, current.decision.status)),
      Match.discriminator("kind")("unavailable_evidence", "unknown_commit", current => eventResponse({ error: current.decision.message }, 503)),
      Match.discriminatorsExhaustive("kind")({
        applied: () => privateEventJson({ ok: true }),
        invalid: () => eventResponse({ error: INVALID_SEATS_MESSAGE }, 400),
      }),
    );
  });
}

export function rosterApi(
  request: Request,
  env: EventAppEnv,
  transport: DiscordFetch,
  actor: EventActor,
  now: string,
  source: RosterSaveSource,
  parseBody: () => Promise<Schema.Json | undefined>,
): Effect.Effect<Response, D1Failed, RosterApiStores> {
  const url = new URL(request.url);
  const path = url.pathname;
  const match = /^\/events\/api\/rosters\/(\d+)(\/assistant)?$/u.exec(path);

  if (!actor.canManageRosters) return Effect.succeed(eventResponse({ error: "Only current officers can manage raid rosters." }, 403));

  if (request.method === "POST" && match !== null && match[2] === undefined) {
    return saveRosterRequest(request, env, actor, now, parseBody, match[1] ?? "", source);
  }

  return Effect.gen(function* () {
    if (!(yield* isServingOfficer(actor.memberId))) return eventResponse({ error: "Only current officers can manage raid rosters." }, 403);

    if (path === "/events/api/rosters" && request.method === "GET") {
      const requestedEventId = url.searchParams.get("eventId");

      return yield* schedule(now, requestedEventId !== null && requestedEventId !== "" ? requestedEventId : null);
    }

    const id = match?.[1];
    const raid = id && Number.isSafeInteger(Number(id)) ? yield* readRaid(Number(id)) : null;

    if (!raid || raid.status !== "planned" || Date.parse(raid.starts_at) <= Date.parse(now)) return eventResponse({ error: "Choose an upcoming raid." }, 404);
    const { localDate, view } = yield* readRosterView(raid, now);

    if (match?.[2] === undefined && request.method === "GET") return privateEventJson(view);

    if (match?.[2] !== undefined) {
      if (request.method !== "POST") return eventResponse({ error: "Method not allowed." }, 405);
      const asked = decodeAssistantInput(yield* tryD1("events-rosters.parseAssistantBody", parseBody));

      if (Option.isNone(asked)) return eventResponse({ error: "Check your question and try again." }, 400);
      const askedValue = asked.value;

      const started = Date.now();
      const crew = raid.is_optional ? null : yield* raidCrewOf(raid.id, raid.title || raid.instance);

      const runAssistant = (onPartial?: (raw: string) => void): Effect.Effect<Response, D1Failed, RosterApiStores> => Effect.gen(function* () {
        const result = yield* runRosterAssistant(env, actor.memberId, raid, crew, view, askedValue, onPartial);

        if ("error" in result) return eventResponse({ error: result.error }, result.status);

        const current = yield* loadEventActor(env, transport, actor.memberId);

        if (current instanceof Response) return current;

        if (!current.canManageRosters || !(yield* isServingOfficer(actor.memberId))) return eventResponse({ error: "Only current officers can manage raid rosters." }, 403);
        const fresh = yield* readRaid(raid.id);
        const later = new Date(Date.parse(now) + (Date.now() - started)).toISOString();

        if (!fresh || fresh.status !== "planned" || fresh.starts_at !== raid.starts_at || Date.parse(fresh.starts_at) <= Date.parse(later)
          || (yield* lineup(fresh, localDate, later)).revision !== view.revision) return eventResponse({ error: "The roster changed. Reload it before asking." }, 409);

        return privateEventJson(result);
      });

      if (request.headers.get("Accept") === "application/x-ndjson") {
        return yield* streamRosterReply(runAssistant);
      }

      return yield* runAssistant();
    }

    return eventResponse({ error: "Method not allowed." }, 405);
  });
}

function officerChannels(env: Pick<EventAppEnv, "DISCORD_CHIEF_OF_STAFF_CHANNEL_ID" | "DISCORD_OFFICERS_CHANNEL_ID">) {
  return new Set([env.DISCORD_CHIEF_OF_STAFF_CHANNEL_ID, env.DISCORD_OFFICERS_CHANNEL_ID].flatMap(id => id?.trim() ? [id.trim()] : []));
}

export function queueRosterLaunchers(env: EventAppEnv, now: string): Effect.Effect<void, D1Failed, JobsStore> {
  const queue = env.JOBS;

  if (!queue) return Effect.void;
  const channels = officerChannels(env);

  if (channels.size === 0) return Effect.void;

  return Effect.gen(function* () {
    const activity = activityMode(env.DISCORD_ACTIVITY_MODE) === "ready";

    for (const channelId of channels) {
      const buttons = [];

      if (activity) buttons.push({ type: 2 as const, style: 1 as const, label: "Open in Discord", custom_id: yield* tryD1("events-rosters.signLauncher", () => signCommandId("event", "rosters", "open", env.FORM_SECRET)) });
      buttons.push({ type: 2 as const, style: 5 as const, label: "Open raid rosters", url: new URL("/events?roster=1", env.PUBLIC_SITE_ORIGIN).href });

      yield* queueChannelMessage({ JOBS: queue, DISCORD_BOT_TOKEN: env.DISCORD_BOT_TOKEN }, { channelId, jobId: `roster-launcher:${channelId}:${activity ? "activity" : "web"}` }, {
        content: "**Raid rosters**\nArrange groups, check buffs and send a proposal to #chief-of-staff for confirmation.",
        components: [{ type: 1, components: buttons }], allowed_mentions: { parse: [] },
      }, now);
    }
  });
}

export function openRosterActivity(env: EventAppEnv, input: CommandComponentInput, now: string): Effect.Effect<Response, D1Failed, EventRosterStore | MembershipStore> {
  if (input.guildId !== env.DISCORD_GUILD_ID || !officerChannels(env).has(input.channelId ?? "")) return Effect.succeed(commandReply("Open raid rosters in an officer channel."));

  return Effect.gen(function* () {
    if (!(yield* isServingOfficer(input.actorId))) return commandReply("Open raid rosters in an officer channel.");

    if (activityMode(env.DISCORD_ACTIVITY_MODE) !== "ready") return commandReply("Use the website link to open raid rosters.");
    const expiresAt = new Date(Date.parse(now) + 300_000).toISOString();

    yield* Effect.flatMap(EventRosterStore, store => store.upsertRosterLaunch(input.actorId, expiresAt));

    return Response.json({ type: 12 });
  });
}
