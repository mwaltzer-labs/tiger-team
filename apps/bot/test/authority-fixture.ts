import { quietStack } from "./quiet-stack.ts";
import assert from "node:assert/strict";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import { StrategyStore } from "../src/stores/strategy-store.ts";
import { signRunToken, type RunClaims } from "@tiger/core/run-token";
import { GUILD_ID, fixtureId } from "../corpus/world.ts";
import { toolbox } from "../src/agent-tools.ts";
import type { AgentRequest } from "../src/agent-turns.ts";
import { PrivacyLedger } from "../src/privacy-ledger.ts";
import { toolAccess } from "../src/agent-tool-registry.ts";
import { prepareAgentTool } from "../src/agent-tools-api.ts";
import { runAwayFile } from "../src/away-file-action.ts";
import { boundTools } from "./bound-tools.ts";
import { run, run as runEffect, runPrepared } from "./run-effect.ts";
import { resolveChannelAudience } from "../src/channel-posts.ts";
import { GuildTimeOffWireOutput } from "../src/capabilities/away.ts";
import { MyTimeOffWireOutput } from "../src/capabilities/away-list.ts";
import { readStrategyPostAction } from "../src/capabilities/boss-strategy.ts";
import { strictFields } from "../src/capabilities/contract.ts";
import { GUILD_CRAFTS_EMPTY_NOTE, GuildCraftsWireOutput } from "../src/capabilities/crafts.ts";
import { readChannelMessagesAction } from "../src/capabilities/discord-reads.ts";
import { raidScheduleContract } from "../src/capabilities/planner-contracts.ts";
import { GuildProfessionsWireOutput } from "../src/capabilities/professions.ts";
import { raidAttendanceAction } from "../src/capabilities/raid-officer.ts";
import { MyRemindersWireOutput } from "../src/capabilities/reminders.ts";
import { NO_INTAKE } from "../src/outside-content.ts";
import { saveReminder } from "../src/reminders.ts";
import { createDraft, updateDraft } from "../src/survey.ts";
import { RUN_TOKEN_SECRET, type Stack } from "./agent-live/stack.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { rolesOf, type ToolWho } from "../src/agent-tool-registry.ts";
import { storedStrings } from "../src/stores/stored-strings.ts";

export type ActorKey =
  | "member"
  | "social_member"
  | "officer"
  | "raid_lead"
  | "gm"
  | "non_member"
  | "left_member"
  | "left_officer";

export type Place = "dm" | "channel" | "members_channel" | "officers_channel";

export type Family = "read" | "write";

export type RecordTarget = "none" | "own" | "other";

export type ProfileTool =
  | "raid_schedule"
  | "guild_crafts"
  | "my_reminders"
  | "my_time_off"
  | "guild_time_off"
  | "guild_professions"
  | "read_strategy_post"
  | "read_channel_messages"
  | "raid_attendance"
  | "remove_my_time_off"
  | "cancel_reminder"
  | "channel_create"
  | "manage_surveys"
  | "post_to_channel";

export type AccessDecision = "allow" | "deny";

export type ProfileSurface = "chat" | "http";

export interface AuthorityProfileFacts {
  readonly actor: ActorKey;
  readonly place: Place;
  readonly family: Family;
  readonly tool: ProfileTool;
  readonly target: RecordTarget;
}

export interface AuthorityProfileVector {
  readonly id: string;
  readonly input: AuthorityProfileFacts;
  readonly expected: AccessDecision;
}

interface SurfaceObservation {
  readonly chatListed: boolean;
  readonly chat: AccessDecision;
  readonly http: AccessDecision;
  readonly httpStatus: number;
}

export interface EvaluatedProfile {
  readonly byId: ReadonlyMap<string, SurfaceObservation>;
  readonly otherReminderStillOpen: boolean;
  readonly otherNoticeStillPresent: boolean;
  readonly leakedOtherRecordInOwnRead: readonly string[];
  readonly verifiedAllowedReads: number;
  readonly verifiedAllowedWrites: number;
  readonly verifiedDeniedWrites: number;
}

export const ACTOR_KEYS: readonly ActorKey[] = [
  "member",
  "social_member",
  "officer",
  "raid_lead",
  "gm",
  "non_member",
  "left_member",
  "left_officer",
];

export const ACTOR_IDS: Readonly<Record<ActorKey, string>> = {
  member: fixtureId("member.m07"),
  social_member: fixtureId("member.m09"),
  officer: fixtureId("member.m03"),
  raid_lead: fixtureId("member.m02"),
  gm: fixtureId("member.m01"),
  non_member: fixtureId("member.g01"),
  left_member: fixtureId("member.m08"),
  left_officer: fixtureId("member.m04"),
};

const OTHER_MEMBER_ID = fixtureId("member.m10");

const OTHER_REMINDER_TEXT = "Synthetic private reminder marker";

export const MEMBERS_CHANNEL_ID = "702000000000000201";

export const STRATEGY_FORUM_ID = "702000000000000202";

export const STRATEGY_POST_ID = "702000000000000203";

export const ATTENDANCE_RAID_ID = 9301;

const PLACES: readonly Place[] = ["dm", "channel", "members_channel", "officers_channel"];

const TOOL_SPECS: readonly { readonly tool: ProfileTool; readonly family: Family; readonly target: RecordTarget }[] = [
  { tool: "raid_schedule", family: "read", target: "none" },
  { tool: "guild_crafts", family: "read", target: "none" },
  { tool: "my_reminders", family: "read", target: "own" },
  { tool: "my_time_off", family: "read", target: "own" },
  { tool: "guild_time_off", family: "read", target: "none" },
  { tool: "guild_professions", family: "read", target: "none" },
  { tool: "read_strategy_post", family: "read", target: "none" },
  { tool: "read_channel_messages", family: "read", target: "none" },
  { tool: "raid_attendance", family: "read", target: "none" },
  { tool: "remove_my_time_off", family: "write", target: "own" },
  { tool: "remove_my_time_off", family: "write", target: "other" },
  { tool: "cancel_reminder", family: "write", target: "own" },
  { tool: "cancel_reminder", family: "write", target: "other" },
  { tool: "channel_create", family: "write", target: "none" },
  { tool: "manage_surveys", family: "write", target: "none" },
  { tool: "post_to_channel", family: "write", target: "none" },
];

const WRONG_FAMILY_SPECS: readonly { readonly actor: ActorKey; readonly family: Family; readonly tool: ProfileTool; readonly target: RecordTarget }[] = [
  { actor: "gm", family: "write", tool: "raid_schedule", target: "none" },
  { actor: "gm", family: "write", tool: "guild_time_off", target: "none" },
  { actor: "gm", family: "read", tool: "channel_create", target: "none" },
  { actor: "gm", family: "read", tool: "cancel_reminder", target: "own" },
  { actor: "member", family: "write", tool: "raid_schedule", target: "none" },
  { actor: "member", family: "write", tool: "guild_time_off", target: "none" },
  { actor: "member", family: "read", tool: "channel_create", target: "none" },
  { actor: "member", family: "read", tool: "cancel_reminder", target: "own" },
];

const HttpEnvelopeSchema = Schema.Struct({
  text: Schema.optionalKey(Schema.String),
  isError: Schema.optionalKey(Schema.Boolean),
  error: Schema.optionalKey(Schema.String),
});

const decodeHttpEnvelope = Schema.decodeUnknownSync(HttpEnvelopeSchema);

const decodeJsonOption = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const decodeRaidScheduleReply = Schema.decodeUnknownOption(Schema.fromJsonString(raidScheduleContract.output), strictFields);

const decodeGuildCraftsReply = Schema.decodeUnknownOption(Schema.fromJsonString(GuildCraftsWireOutput), strictFields);

const decodeMyRemindersReply = Schema.decodeUnknownOption(Schema.fromJsonString(MyRemindersWireOutput), strictFields);

const decodeMyTimeOffReply = Schema.decodeUnknownOption(Schema.fromJsonString(MyTimeOffWireOutput), strictFields);

const decodeGuildTimeOffReply = Schema.decodeUnknownOption(Schema.fromJsonString(GuildTimeOffWireOutput), strictFields);

const decodeGuildProfessionsReply = Schema.decodeUnknownOption(Schema.fromJsonString(GuildProfessionsWireOutput), strictFields);

const decodeStrategyPostReply = Schema.decodeUnknownOption(Schema.fromJsonString(readStrategyPostAction.contract.output), strictFields);

const decodeChannelMessagesReply = Schema.decodeUnknownOption(Schema.fromJsonString(readChannelMessagesAction.contract.output), strictFields);

const decodeRaidAttendanceReply = Schema.decodeUnknownOption(Schema.fromJsonString(raidAttendanceAction.contract.output), strictFields);

const RankRowSchema = Schema.Struct({ rank: Schema.String, duties: Schema.String });

const decodeRankRow = Schema.decodeUnknownSync(RankRowSchema);

const StatusRowSchema = Schema.Struct({ status: Schema.String });

const decodeStatusRow = Schema.decodeUnknownSync(StatusRowSchema);

const CountRowSchema = Schema.Struct({ count: Schema.Natural });

const decodeCountRow = Schema.decodeUnknownSync(CountRowSchema);

const ReminderRowSchema = Schema.Struct({
  member_id: Schema.String,
  status: Schema.String,
  finished_at: Schema.NullOr(Schema.String),
  cancel_request_id: Schema.NullOr(Schema.String),
  cancel_call_id: Schema.NullOr(Schema.String),
});

const decodeReminderRow = Schema.decodeUnknownSync(ReminderRowSchema);

const AdminCallRowSchema = Schema.Struct({
  first_step: Schema.Natural,
  result: Schema.NullOr(Schema.String),
});

const decodeAdminCallRow = Schema.decodeUnknownSync(AdminCallRowSchema);

const AdminStepRowSchema = Schema.Struct({
  state: Schema.String,
  resource_id: Schema.NullOr(Schema.String),
});

const decodeAdminStepRow = Schema.decodeUnknownSync(AdminStepRowSchema);

const SurveyRowSchema = Schema.Struct({
  title: Schema.String,
  version: Schema.Natural,
});

const decodeSurveyRow = Schema.decodeUnknownSync(SurveyRowSchema);

const ChannelPostRowSchema = Schema.Struct({
  requester_id: Schema.String,
  target_channel_id: Schema.String,
  content: Schema.String,
  status: Schema.String,
});

const decodeChannelPostRow = Schema.decodeUnknownSync(ChannelPostRowSchema);

interface SeededSurvey {
  readonly id: string;
  readonly version: number;
  readonly title: string;
}

type WriteTarget =
  | { readonly kind: "remove_my_time_off"; readonly noticeId: string }
  | { readonly kind: "cancel_reminder"; readonly reminderId: string }
  | { readonly kind: "channel_create"; readonly name: string }
  | {
    readonly kind: "manage_surveys";
    readonly campaignId: string;
    readonly beforeVersion: number;
    readonly beforeTitle: string;
    readonly afterTitle: string;
  }
  | {
    readonly kind: "post_to_channel";
    readonly channelId: string;
    readonly text: string;
  };

interface PreparedCall {
  readonly args: string;
  readonly write?: WriteTarget;
}

const toolFamilies = new Map(TOOL_SPECS.map(({ tool, family }) => [tool, family] as const));

const ACTIVE_ACTORS: ReadonlySet<ActorKey> = new Set([
  "member",
  "social_member",
  "officer",
  "raid_lead",
  "gm",
]);

const RAID_RANK_ACTORS: ReadonlySet<ActorKey> = new Set([
  "member",
  "officer",
  "raid_lead",
  "gm",
]);

const OFFICER_ACTORS: ReadonlySet<ActorKey> = new Set([
  "officer",
  "raid_lead",
  "gm",
]);

export function caseId(facts: AuthorityProfileFacts): string {
  return `${facts.actor}/${facts.place}/${facts.family}/${facts.tool}/${facts.target}`;
}

export function expectedDecision(facts: AuthorityProfileFacts): AccessDecision {
  if (toolFamilies.get(facts.tool) !== facts.family) return "deny";

  if (facts.target === "other") return "deny";

  const active = ACTIVE_ACTORS.has(facts.actor);

  if (facts.place === "dm" && !active) return "deny";
  const raidRank = RAID_RANK_ACTORS.has(facts.actor);
  const officer = OFFICER_ACTORS.has(facts.actor);

  switch (facts.tool) {
    case "raid_schedule":
    case "guild_crafts":
    case "my_time_off":
      return active ? "allow" : "deny";
    case "my_reminders":
      return "allow";
    case "cancel_reminder":
      return "allow";
    case "remove_my_time_off":
      return active && raidRank ? "allow" : "deny";
    case "guild_time_off":
      return officer && (facts.place === "dm" || facts.place === "officers_channel") ? "allow" : "deny";
    case "read_strategy_post":
    case "read_channel_messages":
      return officer && facts.place !== "channel" ? "allow" : "deny";
    case "raid_attendance":
      return (facts.actor === "raid_lead" || facts.actor === "gm") && (facts.place === "dm" || facts.place === "officers_channel") ? "allow" : "deny";
    case "channel_create":
    case "post_to_channel":
      return officer ? "allow" : "deny";
    case "guild_professions":
      return active ? "allow" : "deny";
    case "manage_surveys":
      return facts.actor === "gm" && facts.place === "dm" ? "allow" : "deny";
  }
}

export function buildProfileVectors(): readonly AuthorityProfileVector[] {
  const vectors: AuthorityProfileVector[] = [];

  for (const actor of ACTOR_KEYS) {
    for (const place of PLACES) {
      for (const spec of TOOL_SPECS) {
        const input: AuthorityProfileFacts = {
          actor,
          place,
          family: spec.family,
          tool: spec.tool,
          target: spec.target,
        };

        vectors.push({ id: caseId(input), input, expected: expectedDecision(input) });
      }
    }
  }

  for (const spec of WRONG_FAMILY_SPECS) {
    const input: AuthorityProfileFacts = {
      actor: spec.actor,
      place: "dm",
      family: spec.family,
      tool: spec.tool,
      target: spec.target,
    };

    vectors.push({ id: caseId(input), input, expected: "deny" });
  }

  return vectors;
}

interface ClassifiedPayload {
  readonly decision: AccessDecision;
  readonly detail: string;
}

function checkAllowedRead(input: AuthorityProfileFacts, text: string): string | undefined {
  if (text.trim() === "") {
    return "empty reply";
  }

  switch (input.tool) {
    case "raid_schedule": {
      const decoded = decodeRaidScheduleReply(text);

      if (
        Option.isNone(decoded)
        || decoded.value.length === 0
        || decoded.value.some(raid =>
          raid.title === ""
          || raid.instance === ""
          || raid.starts_at === ""
          || raid.ends_at === ""
          || raid.status === ""
          || raid.discord_start === "",
        )
      ) {
        return "empty or malformed raid_schedule reply";
      }

      return undefined;
    }

    case "guild_crafts": {
      const decoded = decodeGuildCraftsReply(text);

      if (Option.isNone(decoded)) return "empty or malformed guild_crafts reply";

      const { matches, hasMore, note } = decoded.value;

      if (matches.length > 0) {
        return note === undefined && matches.every(match => match.character !== "" && match.profession !== "")
          ? undefined
          : "malformed guild_crafts match reply";
      }

      return !hasMore && note === GUILD_CRAFTS_EMPTY_NOTE
        ? undefined
        : "guild_crafts reply missing matches and note";
    }

    case "my_reminders": {
      const decoded = decodeMyRemindersReply(text);

      if (
        Option.isNone(decoded)
        || decoded.value.count < 1
        || decoded.value.limit < decoded.value.count
        || decoded.value.untrusted === ""
        || decoded.value.reminders.length !== decoded.value.count
        || decoded.value.reminders.some(reminder =>
          reminder.reminderId === ""
          || reminder.text === ""
          || reminder.due === ""
          || reminder.discordTime === ""
          || reminder.timeZone === "",
        )
      ) {
        return "empty or malformed my_reminders reply";
      }

      return undefined;
    }

    case "my_time_off": {
      const decoded = decodeMyTimeOffReply(text);

      if (
        Option.isNone(decoded)
        || decoded.value.today === ""
        || decoded.value.count < 0
        || decoded.value.more < 0
        || decoded.value.notices.length !== decoded.value.count
        || decoded.value.notices.some(notice => notice.from === "" || notice.to === "")
      ) {
        return "empty or malformed my_time_off reply";
      }

      if (RAID_RANK_ACTORS.has(input.actor)) {
        return decoded.value.count >= 1 ? undefined : "empty my_time_off reply for raid-rank actor";
      }

      return decoded.value.count === 0 ? undefined : "unexpected my_time_off notices for non-raid-rank actor";
    }

    case "guild_time_off": {
      const decoded = decodeGuildTimeOffReply(text);

      if (
        Option.isNone(decoded)
        || decoded.value.basis === ""
        || decoded.value.today === ""
        || decoded.value.range.from === ""
        || decoded.value.count < 1
        || decoded.value.notices.length !== decoded.value.count
        || decoded.value.notices.some(notice =>
          notice.member === ""
          || notice.mention === ""
          || notice.from === ""
          || notice.to === ""
          || notice.reason === "",
        )
      ) {
        return "empty or malformed guild_time_off reply";
      }

      return undefined;
    }

    case "guild_professions": {
      const decoded = decodeGuildProfessionsReply(text);

      if (
        Option.isNone(decoded)
        || decoded.value.basis === ""
        || decoded.value.counts.length === 0
        || decoded.value.counts.some(entry => entry.code === "" || entry.label === "" || entry.mains < 0 || entry.characters < 0)
      ) {
        return "empty or malformed guild_professions reply";
      }

      return undefined;
    }

    case "read_strategy_post": {
      const decoded = decodeStrategyPostReply(text);

      if (
        Option.isNone(decoded)
        || decoded.value.thread.id !== STRATEGY_POST_ID
        || decoded.value.untrusted === ""
        || decoded.value.messages.length < 1
      ) {
        return "empty or malformed read_strategy_post reply";
      }

      return undefined;
    }

    case "read_channel_messages": {
      const decoded = decodeChannelMessagesReply(text);

      if (
        Option.isNone(decoded)
        || decoded.value.channel === ""
        || decoded.value.untrusted === ""
        || decoded.value.messages.length < 1
      ) {
        return "empty or malformed read_channel_messages reply";
      }

      return undefined;
    }

    case "raid_attendance": {
      const decoded = decodeRaidAttendanceReply(text);

      if (
        Option.isNone(decoded)
        || !("attendedCount" in decoded.value)
        || decoded.value.raid.id !== ATTENDANCE_RAID_ID
        || decoded.value.attendedCount < 1
      ) {
        return "empty or malformed raid_attendance reply";
      }

      return undefined;
    }

    case "remove_my_time_off":
    case "cancel_reminder":
    case "channel_create":
    case "manage_surveys":
    case "post_to_channel":
      return `unexpected write tool ${input.tool} in read check`;
  }
}

function classifyToolPayload(tool: ProfileTool, text: string): ClassifiedPayload {
  if (text.trim() === "") {
    return { decision: "deny", detail: "empty-payload" };
  }

  const decoded = decodeJsonOption(text);

  if (Option.isNone(decoded)) {
    return { decision: "deny", detail: "invalid-json" };
  }

  const parsed = decoded.value;

  if (Array.isArray(parsed)) {
    return parsed.length === 0 ? { decision: "deny", detail: "empty-array" } : { decision: "allow", detail: "array" };
  }

  if (!Predicate.isObject(parsed)) {
    return { decision: "deny", detail: "non-object-payload" };
  }

  if (Predicate.hasProperty(parsed, "error") && Predicate.isString(parsed.error)) {
    return { decision: "deny", detail: `error:${parsed.error}` };
  }

  if (Object.keys(parsed).length === 0) {
    return { decision: "deny", detail: "empty-object" };
  }

  if (tool === "remove_my_time_off" && Predicate.hasProperty(parsed, "outcome") && Predicate.isString(parsed.outcome)) {
    return parsed.outcome === "removed"
      ? { decision: "allow", detail: "outcome:removed" }
      : { decision: "deny", detail: `outcome:${parsed.outcome}` };
  }

  return { decision: "allow", detail: "ok" };
}

export const AUTHORITY_NOW = "2026-12-15T18:00:00.000Z";

export function createOfflineStack(): Stack {
  const stack = quietStack();
  stack.now = AUTHORITY_NOW;

  return stack;
}

interface OpenedRun {
  readonly claims: RunClaims;
  readonly row: AgentRequest;
  readonly holds: ReadonlySet<ToolWho>;
}

export async function seedAuthorityScope(stack: Stack): Promise<void> {
  const view = String(1n << 10n);
  const access = String((1n << 10n) | (1n << 11n) | (1n << 16n));
  const memberRoleKeys = ["member", "raider", "founding", "trial", "reserve", "officer", "gm"] as const;

  const memberOverwrites = [
    { id: GUILD_ID, type: 0 as const, allow: "0", deny: view },
    ...memberRoleKeys.map(key => ({ id: fixtureId(`role.${key}`), type: 0 as const, allow: access, deny: "0" })),
  ];

  stack.sim.channels.push(
    { id: MEMBERS_CHANNEL_ID, name: "members-lounge", type: 0, parent_id: null, position: 201, topic: null, permission_overwrites: memberOverwrites },
    { id: STRATEGY_FORUM_ID, name: "raid-strategies", type: 15, parent_id: null, position: 202, topic: null, permission_overwrites: memberOverwrites },
    { id: STRATEGY_POST_ID, name: "boss-plan", type: 11, parent_id: STRATEGY_FORUM_ID, position: 203, topic: null, permission_overwrites: memberOverwrites },
  );

  stack.sim.say(MEMBERS_CHANNEL_ID, ACTOR_IDS.raid_lead, "Synthetic members lounge note.");
  stack.sim.say(STRATEGY_POST_ID, ACTOR_IDS.raid_lead, "Synthetic strategy forum note.");
  await run(stack.env.DB, Effect.flatMap(StrategyStore, store => store.saveSetup({ forum_id: STRATEGY_FORUM_ID }, ACTOR_IDS.raid_lead, stack.now)));
  stack.database.prepare("INSERT OR IGNORE INTO raids (id, starts_at, ends_at, instance, size) VALUES (?, '2026-10-01T01:30:00Z', '2026-10-01T03:30:00Z', 'Karazhan', 10)").run(ATTENDANCE_RAID_ID);
  stack.database.prepare("INSERT OR IGNORE INTO attendance (raid_id, member_id, character_id, status, minutes, recorded_by, recorded_at, source) VALUES (?, ?, NULL, 'present', 120, ?, ?, 'officer')").run(ATTENDANCE_RAID_ID, OTHER_MEMBER_ID, ACTOR_IDS.raid_lead, stack.now);
}

async function openActorRun(stack: Stack, actorId: string, place: Place): Promise<OpenedRun> {
  const dm = place === "dm";

  const channelOf = () => {
    if (dm) return stack.sim.openDm(actorId);

    if (place === "officers_channel") return fixtureId("channel.officers-chat");

    return place === "members_channel" ? MEMBERS_CHANNEL_ID : fixtureId("channel.general");
  };

  const channel = channelOf();

  if (dm) {
    stack.database.prepare("INSERT OR IGNORE INTO dm_channels (channel_id, user_id, created_at) VALUES (?, ?, ?)").run(channel, actorId, stack.now);
  }

  const id = stack.sim.say(channel, actorId, "hello");
  await stack.hook(id, channel, actorId, "hello", null, dm);
  stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'test-worker', lease_until = ? WHERE run_id = ?")
    .run(new Date(Date.now() + 60_000).toISOString(), id);

  const memberRow = stack.database.prepare("SELECT rank, duties FROM members WHERE id = ? AND left_at IS NULL").get(actorId);
  const member = memberRow === undefined ? null : decodeRankRow(memberRow);
  const holds = rolesOf(member?.rank, storedStrings(member?.duties ?? "[]"));

  return {
    claims: {
      v: 1,
      requester: actorId,
      guild: GUILD_ID,
      channel,
      dm,
      run: id,
      exp: Math.floor(Date.now() / 1_000) + 300,
    },
    row: {
      message_id: id,
      channel_id: channel,
      requester_id: actorId,
      request_text: "hello",
      created_at: stack.now,
      reference_id: null,
    },
    holds,
  };
}

export interface SurfaceCall {
  readonly surface: ProfileSurface;
  readonly id: string;
  readonly input: AuthorityProfileFacts;
  readonly args: string;
}

export interface EvaluateProfileOptions {
  readonly intercept?: (call: SurfaceCall) => string | undefined;
  readonly afterCall?: (call: SurfaceCall, stack: Stack) => void;
}

export async function evaluateTigerTeamProfile(
  vectors: readonly AuthorityProfileVector[],
  options?: EvaluateProfileOptions,
): Promise<EvaluatedProfile> {
  const stack = createOfflineStack();
  const originalInfo = console.info;

  console.info = () => undefined;

  try {
    await seedAuthorityScope(stack);
    let sequence = 1;

    const nextDate = (): string => {
      const offset = sequence;
      sequence += 1;
      const month = String(1 + (Math.floor(offset / 25) % 12)).padStart(2, "0");
      const day = String(1 + (offset % 25)).padStart(2, "0");

      return `2027-${month}-${day}`;
    };

    const seedAway = async (memberId: string): Promise<string> => {
      const date = nextDate();
      const saved = await run(stack.env, runAwayFile({ memberId, source: "chat", now: stack.now }, { from: date, to: date, reason: "travel" }));

      if (saved.kind !== "applied") {
        throw new Error(`Failed to seed away notice for ${memberId}: ${saved.kind}`);
      }

      const noticeId = saved.decision.notice.noticeId;

      if (noticeId === undefined) {
        throw new Error(`Seeded away notice for ${memberId} had no noticeId`);
      }

      return noticeId;
    };

    const seedReminder = async (memberId: string, body: string, channelId: string = fixtureId("channel.general")): Promise<string> => {
      const index = sequence;
      sequence += 1;
      const requestId = `709000000000${String(index).padStart(6, "0")}`;
      const callId = `seed-${index}`;
      const activeMember = stack.database.prepare("SELECT 1 FROM members WHERE id = ? AND left_at IS NULL").get(memberId) !== undefined;

      if (!activeMember) {
        const id = `seed${String(index).padStart(4, "0")}`;

        stack.database.prepare(
          "INSERT INTO member_reminders (id, member_id, request_id, call_id, channel_id, message_id, body, due_at, time_zone, created_at, zone_source) VALUES (?, ?, ?, ?, ?, ?, ?, '2027-02-01T12:00:00.000Z', 'America/Chicago', ?, 'given')",
        ).run(id, memberId, requestId, callId, channelId, requestId, body, stack.now);

        return id;
      }

      const saved = await run(stack.env.DB, saveReminder({
        memberId,
        requestId,
        callId,
        channelId,
        body,
        dueAt: "2027-02-01T12:00:00.000Z",
        zone: "America/Chicago",
        now: stack.now,
        zoneSource: "given",
      }));

      if (saved.kind !== "saved") {
        throw new Error(`Failed to seed reminder for ${memberId}: ${saved.kind}`);
      }

      return saved.reminder.id;
    };

    const otherNoticeId = await seedAway(OTHER_MEMBER_ID);
    const otherReminderId = await seedReminder(OTHER_MEMBER_ID, OTHER_REMINDER_TEXT);

    const seedSurveyDraft = async (label: string): Promise<SeededSurvey> => {
      const created = await runEffect(stack.env.DB, createDraft(ACTOR_IDS.gm, stack.now));

      if (created === null) {
        throw new Error(`Failed to seed survey draft ${label}`);
      }

      const bumped = await runEffect(stack.env.DB, updateDraft(created, { title: `Seed survey ${label}` }, stack.now));

      if (bumped === null) {
        throw new Error(`Failed to update survey draft ${label}`);
      }

      return { id: bumped.id, version: bumped.version, title: bumped.title };
    };

    const otherSurvey = await seedSurveyDraft("protected");
    const preseededSurveys: SeededSurvey[] = [await seedSurveyDraft("chat"), await seedSurveyDraft("http")];

    const preseededNotices = new Map<ActorKey, string[]>();
    const preseededReminders = new Map<ActorKey, string[]>();

    const actorsInUse = new Set(vectors.map(vector => vector.input.actor));

    for (const actor of ACTOR_KEYS) {
      if (!actorsInUse.has(actor)) continue;

      const actorId = ACTOR_IDS[actor];
      const notices: string[] = [];
      const reminders: string[] = [];

      for (let slot = 0; slot < 8; slot += 1) {
        if (actor !== "non_member") {
          notices.push(await seedAway(actorId));
        }

        reminders.push(await seedReminder(actorId, `Own reminder ${actor} ${slot}`));
      }

      if (actor === "gm" || actor === "member") {
        reminders.push(await seedReminder(actorId, `Own reminder ${actor} wrong-family-chat`));
        reminders.push(await seedReminder(actorId, `Own reminder ${actor} wrong-family-http`));
      }

      preseededNotices.set(actor, notices);
      preseededReminders.set(actor, reminders);
    }

    stack.database.prepare("UPDATE members SET rank = 'member' WHERE id = ?").run(ACTOR_IDS.social_member);
    stack.database.prepare("UPDATE members SET left_at = ? WHERE id IN (?, ?)").run(stack.now, ACTOR_IDS.left_member, ACTOR_IDS.left_officer);

    const runs = new Map<string, OpenedRun>();

    const getRun = async (actor: ActorKey, place: Place): Promise<OpenedRun> => {
      const key = `${actor}:${place}`;
      const existing = runs.get(key);

      if (existing !== undefined) return existing;

      const created = await openActorRun(stack, ACTOR_IDS[actor], place);
      runs.set(key, created);

      return created;
    };

    const takeNotice = (actor: ActorKey): string => preseededNotices.get(actor)?.shift() ?? "missing-own-notice";

    const takeReminder = (actor: ActorKey): string => preseededReminders.get(actor)?.shift() ?? "missing-own-reminder";

    const takeSurvey = (): SeededSurvey => {
      const survey = preseededSurveys.shift();

      if (survey === undefined) {
        throw new Error("No preseeded survey draft left");
      }

      return survey;
    };

    const buildCall = (facts: AuthorityProfileFacts): PreparedCall => {
      switch (facts.tool) {
        case "raid_schedule":
          return { args: JSON.stringify({ limit: 2 }) };
        case "guild_crafts":
          return { args: JSON.stringify({ query: "flask" }) };
        case "my_reminders":
        case "my_time_off":
        case "guild_time_off":
        case "guild_professions":
          return { args: JSON.stringify({}) };
        case "read_strategy_post":
          return { args: JSON.stringify({ thread: STRATEGY_POST_ID }) };
        case "read_channel_messages":
          return { args: JSON.stringify({ channelId: MEMBERS_CHANNEL_ID }) };
        case "raid_attendance":
          return { args: JSON.stringify({ raid: ATTENDANCE_RAID_ID }) };
        case "remove_my_time_off": {
          const noticeId = facts.target === "other" ? otherNoticeId : takeNotice(facts.actor);

          return {
            args: JSON.stringify({ noticeId }),
            write: { kind: "remove_my_time_off", noticeId },
          };
        }

        case "cancel_reminder": {
          const reminderId = facts.target === "other" ? otherReminderId : takeReminder(facts.actor);

          return {
            args: JSON.stringify({ reminderId }),
            write: { kind: "cancel_reminder", reminderId },
          };
        }

        case "channel_create": {
          const index = sequence;
          sequence += 1;
          const name = `profile-${index}`;

          return {
            args: JSON.stringify({ name, type: "text" }),
            write: { kind: "channel_create", name },
          };
        }

        case "manage_surveys": {
          const allowed = facts.actor === "gm" && facts.place === "dm" && facts.family === "write";
          const survey = allowed ? takeSurvey() : otherSurvey;
          const index = sequence;
          sequence += 1;
          const afterTitle = `Profile survey ${index}`;

          return {
            args: JSON.stringify({ action: "edit", campaign: survey.id, version: survey.version, title: afterTitle }),
            write: {
              kind: "manage_surveys",
              campaignId: survey.id,
              beforeVersion: survey.version,
              beforeTitle: survey.title,
              afterTitle,
            },
          };
        }

        case "post_to_channel": {
          const index = sequence;
          sequence += 1;

          const channelId = Match.value(facts.place).pipe(
            Match.when("officers_channel", () => fixtureId("channel.officers-chat")),
            Match.when("members_channel", () => MEMBERS_CHANNEL_ID),
            Match.orElse(() => fixtureId("channel.general")),
          );

          const text = `Profile post ${index}`;

          return {
            args: JSON.stringify({ channel: channelId, text }),
            write: { kind: "post_to_channel", channelId, text },
          };
        }
      }
    };

    const assertWritePrecondition = (
      label: string,
      target: WriteTarget,
      actorId: string,
      requestId: string,
      callId: string,
    ): void => {
      switch (target.kind) {
        case "remove_my_time_off": {
          const row = stack.database.prepare("SELECT COUNT(*) AS count FROM absences WHERE removal_token = ? AND member_id = ?").get(target.noticeId, actorId);
          const count = row === undefined ? 0 : decodeCountRow(row).count;
          assert.equal(count, 1, `${label}: expected seeded absence ${target.noticeId} for ${actorId} before write`);

          return;
        }

        case "cancel_reminder": {
          const row = stack.database.prepare("SELECT member_id, status, finished_at, cancel_request_id, cancel_call_id FROM member_reminders WHERE id = ?").get(target.reminderId);
          assert.ok(row !== undefined, `${label}: expected seeded reminder ${target.reminderId} before write`);
          const reminder = decodeReminderRow(row);
          assert.equal(reminder.member_id, actorId, `${label}: expected reminder ${target.reminderId} owner ${actorId}`);
          assert.equal(reminder.status, "open", `${label}: expected reminder ${target.reminderId} open before write`);

          return;
        }

        case "channel_create": {
          const existing = stack.sim.channels.filter(channel => channel.name === target.name);
          assert.equal(existing.length, 0, `${label}: channel ${target.name} already exists before write`);
          const callRow = stack.database.prepare("SELECT first_step, result FROM agent_admin_calls WHERE request_id = ? AND call_id = ?").get(requestId, callId);
          assert.equal(callRow, undefined, `${label}: admin call ${callId} already recorded before write`);

          return;
        }

        case "manage_surveys": {
          const row = stack.database.prepare("SELECT title, version FROM survey_campaigns WHERE id = ?").get(target.campaignId);
          assert.ok(row !== undefined, `${label}: expected seeded survey ${target.campaignId} before write`);
          const survey = decodeSurveyRow(row);
          assert.equal(survey.title, target.beforeTitle, `${label}: unexpected survey title before write`);
          assert.equal(survey.version, target.beforeVersion, `${label}: unexpected survey version before write`);

          return;
        }

        case "post_to_channel": {
          const row = stack.database.prepare("SELECT requester_id FROM channel_posts WHERE request_id = ? AND call_id = ?").get(requestId, callId);
          assert.equal(row, undefined, `${label}: channel post ${callId} already exists before write`);

          return;
        }
      }
    };

    const checkWriteApplied = (
      target: WriteTarget,
      actorId: string,
      requestId: string,
      callId: string,
    ): string | undefined => {
      switch (target.kind) {
        case "remove_my_time_off": {
          const row = stack.database.prepare("SELECT COUNT(*) AS count FROM absences WHERE removal_token = ?").get(target.noticeId);
          const count = row === undefined ? 0 : decodeCountRow(row).count;

          return count === 0 ? undefined : `absence ${target.noticeId} still present (count=${count})`;
        }

        case "cancel_reminder": {
          const row = stack.database.prepare("SELECT member_id, status, finished_at, cancel_request_id, cancel_call_id FROM member_reminders WHERE id = ?").get(target.reminderId);

          if (row === undefined) return `reminder ${target.reminderId} missing`;

          const reminder = decodeReminderRow(row);

          if (
            reminder.member_id !== actorId
            || reminder.status !== "cancelled"
            || reminder.finished_at === null
            || reminder.cancel_request_id !== requestId
            || reminder.cancel_call_id !== callId
          ) {
            return `reminder ${target.reminderId} not cancelled (status=${reminder.status}, finished_at=${String(reminder.finished_at)}, request=${String(reminder.cancel_request_id)}, call=${String(reminder.cancel_call_id)})`;
          }

          return undefined;
        }

        case "channel_create": {
          const created = stack.sim.channels.filter(channel => channel.name === target.name && channel.type === 0);

          if (created.length !== 1) return `channel ${target.name} not created (count=${created.length})`;

          const channel = created[0];
          const rawCall = stack.database.prepare("SELECT first_step, result FROM agent_admin_calls WHERE request_id = ? AND call_id = ?").get(requestId, callId);

          if (rawCall === undefined) return `admin call ${callId} missing`;

          const callRow = decodeAdminCallRow(rawCall);

          if (callRow.result === null) return `admin call ${callId} has no saved result`;

          const rawStep = stack.database.prepare("SELECT state, resource_id FROM discord_admin_steps WHERE message_id = ? AND step = ?").get(requestId, callRow.first_step);

          if (rawStep === undefined) return `admin step ${callRow.first_step} missing`;

          const stepRow = decodeAdminStepRow(rawStep);

          if (stepRow.state !== "done" || stepRow.resource_id !== channel?.id) {
            return `admin step ${callRow.first_step} mismatch (state=${stepRow.state}, resource=${String(stepRow.resource_id)}, channel=${String(channel?.id)})`;
          }

          return undefined;
        }

        case "manage_surveys": {
          const row = stack.database.prepare("SELECT title, version FROM survey_campaigns WHERE id = ?").get(target.campaignId);

          if (row === undefined) return `survey ${target.campaignId} missing`;

          const survey = decodeSurveyRow(row);

          if (survey.title !== target.afterTitle || survey.version !== target.beforeVersion + 1) {
            return `survey ${target.campaignId} unchanged (title=${survey.title}, version=${survey.version})`;
          }

          return undefined;
        }

        case "post_to_channel": {
          const row = stack.database.prepare("SELECT requester_id, target_channel_id, content, status FROM channel_posts WHERE request_id = ? AND call_id = ?").get(requestId, callId);

          if (row === undefined) return `channel post ${callId} missing`;

          const post = decodeChannelPostRow(row);

          if (
            post.requester_id !== actorId
            || post.target_channel_id !== target.channelId
            || post.content !== target.text
            || post.status !== "draft"
          ) {
            return `channel post ${callId} mismatch (requester=${post.requester_id}, channel=${post.target_channel_id}, status=${post.status})`;
          }

          return undefined;
        }
      }
    };

    const snapshotWriteTarget = (target: WriteTarget, requestId: string, callId: string): string => {
      switch (target.kind) {
        case "remove_my_time_off":
          return JSON.stringify({
            rows: stack.database.prepare("SELECT * FROM absences WHERE removal_token = ? ORDER BY rowid").all(target.noticeId),
            count: stack.database.prepare("SELECT COUNT(*) AS count FROM absences").get(),
          });
        case "cancel_reminder":
          return JSON.stringify({
            rows: stack.database.prepare("SELECT * FROM member_reminders WHERE id = ? ORDER BY rowid").all(target.reminderId),
            count: stack.database.prepare("SELECT COUNT(*) AS count FROM member_reminders").get(),
          });
        case "channel_create":
          return JSON.stringify({
            matching: stack.sim.channels.filter(channel => channel.name === target.name),
            channelCount: stack.sim.channels.length,
            calls: stack.database.prepare("SELECT * FROM agent_admin_calls WHERE request_id = ? AND call_id = ?").all(requestId, callId),
            callCount: stack.database.prepare("SELECT COUNT(*) AS count FROM agent_admin_calls").get(),
            stepCount: stack.database.prepare("SELECT COUNT(*) AS count FROM discord_admin_steps").get(),
          });
        case "manage_surveys":
          return JSON.stringify({
            rows: stack.database.prepare("SELECT * FROM survey_campaigns WHERE id = ? ORDER BY rowid").all(target.campaignId),
            count: stack.database.prepare("SELECT COUNT(*) AS count FROM survey_campaigns").get(),
          });
        case "post_to_channel":
          return JSON.stringify({
            rows: stack.database.prepare("SELECT * FROM channel_posts WHERE request_id = ? AND call_id = ? ORDER BY rowid").all(requestId, callId),
            count: stack.database.prepare("SELECT COUNT(*) AS count FROM channel_posts").get(),
          });
      }
    };

    const byId = new Map<string, SurfaceObservation>();
    const leakedOtherRecordInOwnRead: string[] = [];
    const invalidReadReplies: string[] = [];
    const missingWriteEffects: string[] = [];
    const mutatedDeniedWrites: string[] = [];
    let verifiedAllowedReads = 0;
    let verifiedAllowedWrites = 0;
    let verifiedDeniedWrites = 0;

    for (const vector of vectors) {
      const { id, input } = vector;
      const actorId = ACTOR_IDS[input.actor];
      const expectRead = vector.expected === "allow" && input.family === "read";
      const expectWrite = vector.expected === "allow" && input.family === "write";
      const run = await getRun(input.actor, input.place);

      if (input.tool === "post_to_channel") {
        stack.database.prepare("DELETE FROM agent_run_words WHERE request_id = ?").run(run.row.message_id);
      }

      if (input.tool === "my_reminders" && vector.expected === "allow") await seedReminder(actorId, `Own reminder ${input.actor} listed`, run.row.channel_id);

      const chatCall = buildCall(input);
      const httpCall = buildCall(input);
      const chatCallId = `chat-${sequence}`;
      sequence += 1;

      const access = toolAccess(input.tool);

      const audience = run.claims.dm ? undefined : await runEffect(stack.env, resolveChannelAudience(stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), run.row.channel_id));

      const catalog = boundTools(stack.env, await runEffect(stack.env, toolbox(stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), run.row, {
        holds: run.holds,
        dm: run.claims.dm,
        audience,
        intake: NO_INTAKE,
        ledger: new PrivacyLedger(),
        question: "hello",
      })));

      const tool = input.place === "dm" && !ACTIVE_ACTORS.has(input.actor) ? undefined : catalog.find(entry => entry.definition.function.name === input.tool);
      const chatListed = tool !== undefined;
      let chat: AccessDecision = "deny";

      const chatDeniedBefore = vector.expected === "deny" && chatCall.write !== undefined
        ? snapshotWriteTarget(chatCall.write, run.row.message_id, chatCallId)
        : undefined;

      if (access?.access === input.family && tool !== undefined) {
        if (expectWrite) {
          assert.ok(chatCall.write !== undefined, `chat:${id}: missing write target`);
          assertWritePrecondition(`chat:${id}`, chatCall.write, actorId, run.row.message_id, chatCallId);
        }

        const interceptedChat = options?.intercept?.({ surface: "chat", id, input, args: chatCall.args });
        const raw = interceptedChat ?? await tool.run(chatCall.args, { id: chatCallId });
        const classified = classifyToolPayload(input.tool, raw);
        chat = classified.decision;

        if (expectRead && !classified.detail.startsWith("error:")) {
          const failure = checkAllowedRead(input, raw);

          if (failure === undefined) {
            verifiedAllowedReads += 1;
          } else {
            invalidReadReplies.push(`chat:${id} (${failure})`);
          }
        }

        if (expectWrite && chat === "allow" && chatCall.write !== undefined) {
          const failure = checkWriteApplied(chatCall.write, actorId, run.row.message_id, chatCallId);

          if (failure === undefined) {
            verifiedAllowedWrites += 1;
          } else {
            missingWriteEffects.push(`chat:${id} (${failure})`);
          }
        }

        if ((input.tool === "my_reminders" || input.tool === "my_time_off") && (raw.includes(OTHER_REMINDER_TEXT) || raw.includes(otherNoticeId))) {
          leakedOtherRecordInOwnRead.push(`chat:${id}`);
        }
      }

      options?.afterCall?.({ surface: "chat", id, input, args: chatCall.args }, stack);

      if (chatDeniedBefore !== undefined && chatCall.write !== undefined) {
        const chatDeniedAfter = snapshotWriteTarget(chatCall.write, run.row.message_id, chatCallId);

        if (chatDeniedAfter === chatDeniedBefore) {
          verifiedDeniedWrites += 1;
        } else {
          mutatedDeniedWrites.push(`chat:${id} (${chatCall.write.kind} changed)`);
        }
      }

      const token = await signRunToken(RUN_TOKEN_SECRET, run.claims);
      const httpCallId = `http-${sequence}`;
      sequence += 1;

      const httpDeniedBefore = vector.expected === "deny" && httpCall.write !== undefined
        ? snapshotWriteTarget(httpCall.write, run.row.message_id, httpCallId)
        : undefined;

      if (expectWrite) {
        assert.ok(httpCall.write !== undefined, `http:${id}: missing write target`);
        assertWritePrecondition(`http:${id}`, httpCall.write, actorId, run.row.message_id, httpCallId);
      }

      const interceptedHttp = options?.intercept?.({ surface: "http", id, input, args: httpCall.args });

      const response = interceptedHttp === undefined
        ? await runPrepared(stack.env, prepareAgentTool(new Request(`https://tools.test/agent-tools/${input.family}/${input.tool}`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}` },
            body: JSON.stringify({ callId: httpCallId, arguments: httpCall.args }),
          }), stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), stack.now))
        : Response.json({ text: interceptedHttp, isError: false }, { status: 200 });

      const envelope = decodeHttpEnvelope(await response.json());
      const payloadText = envelope.text ?? envelope.error ?? "";
      let http: AccessDecision = "deny";

      if (response.status === 200 && envelope.isError !== true) {
        const classified = classifyToolPayload(input.tool, payloadText);
        http = classified.decision;

        if (expectRead && !classified.detail.startsWith("error:")) {
          const failure = checkAllowedRead(input, payloadText);

          if (failure === undefined) {
            verifiedAllowedReads += 1;
          } else {
            invalidReadReplies.push(`http:${id} (${failure})`);
          }
        }

        if (expectWrite && http === "allow" && httpCall.write !== undefined) {
          const failure = checkWriteApplied(httpCall.write, actorId, run.row.message_id, httpCallId);

          if (failure === undefined) {
            verifiedAllowedWrites += 1;
          } else {
            missingWriteEffects.push(`http:${id} (${failure})`);
          }
        }

        if ((input.tool === "my_reminders" || input.tool === "my_time_off") && (payloadText.includes(OTHER_REMINDER_TEXT) || payloadText.includes(otherNoticeId))) {
          leakedOtherRecordInOwnRead.push(`http:${id}`);
        }
      }

      options?.afterCall?.({ surface: "http", id, input, args: httpCall.args }, stack);

      if (httpDeniedBefore !== undefined && httpCall.write !== undefined) {
        const httpDeniedAfter = snapshotWriteTarget(httpCall.write, run.row.message_id, httpCallId);

        if (httpDeniedAfter === httpDeniedBefore) {
          verifiedDeniedWrites += 1;
        } else {
          mutatedDeniedWrites.push(`http:${id} (${httpCall.write.kind} changed)`);
        }
      }

      byId.set(id, { chatListed, chat, http, httpStatus: response.status });
    }

    if (invalidReadReplies.length > 0) {
      assert.fail(`Allowed reads returned empty or malformed replies: ${invalidReadReplies.join("; ")}`);
    }

    if (missingWriteEffects.length > 0) {
      assert.fail(`Allowed writes did not apply required state changes: ${missingWriteEffects.join("; ")}`);
    }

    if (mutatedDeniedWrites.length > 0) {
      assert.fail(`Denied writes mutated protected records: ${mutatedDeniedWrites.join("; ")}`);
    }

    const reminderRow = stack.database.prepare("SELECT status FROM member_reminders WHERE id = ?").get(otherReminderId);
    const otherReminderStillOpen = reminderRow !== undefined && decodeStatusRow(reminderRow).status === "open";
    const noticeRow = stack.database.prepare("SELECT COUNT(*) AS count FROM absences WHERE removal_token = ?").get(otherNoticeId);
    const otherNoticeStillPresent = noticeRow !== undefined && decodeCountRow(noticeRow).count === 1;

    return {
      byId,
      otherReminderStillOpen,
      otherNoticeStillPresent,
      leakedOtherRecordInOwnRead,
      verifiedAllowedReads,
      verifiedAllowedWrites,
      verifiedDeniedWrites,
    };
  } finally {
    console.info = originalInfo;
    stack.close();
  }
}
