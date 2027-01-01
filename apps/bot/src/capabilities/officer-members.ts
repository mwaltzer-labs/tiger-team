import { SEAT_ROLES } from "@tiger/core/seat-board";
import * as Context from "effect/Context";
import * as Match from "effect/Match";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { CREWS, type CrewSlug } from "@tiger/core/crews";
import type { RankMain } from "../stores/guild-facts-store.ts";
import { KNOWN_DUTIES } from "@tiger/core/duties";
import type { SetRankInput, SetRankOutcome } from "../stores/membership-store.ts";
import { SETTABLE_RANKS, type SettableRank } from "../stores/rank-policy.ts";
import type { TrialReviewAccess } from "../stores/trial-store.ts";
import { defineAgentContract } from "./agent.ts";
import type { Chat } from "./chat-tool.ts";
import { implement, Refusal, refuse, strictFields, type Operation } from "./contract.ts";
import { Snowflake } from "./discord-id.ts";
import { orderParameters, strictParameters, trimmedCodePoints } from "./effect-parameters.ts";
import { type OfficerCheck, requireOfficer } from "./raid-common.ts";

const WRITE = { readOnly: false } as const;

const CREW_CHOICES = [...CREWS, "none"] as const;

const CREW_ROLE_OUTCOMES = ["updated", "not_set", "invalid", "failed"] as const;

const INVALID_SET_MEMBER_RANK = "Give the member's Discord id and one rank. Nothing was changed.";

const INVALID_SET_MEMBER_CREW = "Give the member's Discord id and onyx, amber or none. Nothing was changed.";

const INVALID_OPEN_TRIAL_REVIEW = "Give the trial member's Discord id. Nothing was changed.";

const DutyEntry = trimmedCodePoints(1, 40);

const SetMemberRankInput = Schema.Struct({
  memberId: Snowflake,
  rank: Schema.Literals(SETTABLE_RANKS),
  founding: Schema.optionalKey(Schema.Boolean),
  duties: Schema.optionalKey(Schema.Array(DutyEntry).check(Schema.isMaxLength(8))),
  characterName: Schema.optionalKey(trimmedCodePoints(3, 30)),
  className: Schema.optionalKey(trimmedCodePoints(3, 20)),
  raidRole: Schema.optionalKey(Schema.Literals(SEAT_ROLES)),
});

const SetMemberRankOutput = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("unchanged"), message: Schema.String }),
  Schema.Struct({ outcome: Schema.Literal("set"), member: Schema.String, rank: Schema.String, duties: Schema.String, discordRolesUpdated: Schema.Boolean, dmQueued: Schema.Boolean, message: Schema.String }),
]);

const SetMemberCrewInput = Schema.Struct({
  memberId: Snowflake,
  crew: Schema.Literals(CREW_CHOICES),
});

const SetMemberCrewOutput = Schema.Struct({
  outcome: Schema.Literal("set"),
  member: Schema.String,
  crew: Schema.Literals(CREW_CHOICES),
  discordRoles: Schema.Literals(CREW_ROLE_OUTCOMES),
  message: Schema.String,
});

const OpenTrialReviewInput = Schema.Struct({ memberId: Snowflake });

const OpenTrialReviewOutput = Schema.Struct({
  outcome: Schema.Literals(["opened", "already_open"]),
  reviewId: Schema.Int,
  message: Schema.String,
});

export interface RankWords {
  readonly rank: (rank: string) => string;
  readonly duty: (duty: string) => string;
  readonly code: (typed: string) => string;
  readonly plain: (name: string) => string;
}

export interface RankTarget {
  readonly displayName: string;
  readonly rank: string;
  readonly founding: boolean;
  readonly duties: readonly string[];
}

export type SaveRankInput = Omit<SetRankInput, "now">;

export interface RankChange {
  readonly memberId: string;
  readonly name: string;
  readonly rank: SettableRank;
  readonly duties: readonly string[];
  readonly dutyText: string;
  readonly key: string;
}

export interface MemberRankJobs extends OfficerCheck {
  readonly callKey: () => Operation<string>;
  readonly setRank: (input: SaveRankInput) => Operation<SetRankOutcome>;
  readonly roster: {
    readonly target: (memberId: string) => Operation<RankTarget | null>;
    readonly caller: () => Operation<string | null>;
    readonly main: (memberId: string) => Operation<RankMain | null>;
  };
  readonly labels: RankWords;
  readonly announce: (change: RankChange) => Operation<{ readonly roles: boolean; readonly dm: boolean }>;
}

export class MemberRank extends Context.Service<MemberRank, MemberRankJobs>()("tiger/capabilities/MemberRank") {}

const rankRefusals = (duty: RankWords["duty"]): Readonly<Record<Extract<SetRankOutcome, string>, string>> => ({
  not_gm: "Only an officer or the GM can set a rank. Nothing was changed.",
  gm_only: "Officers can set Raider, Trial, Reserve and Member (and Founding) on members who are not officers. Officer, duties and any change to an officer are the GM's call. Nothing was changed.",
  self: "You cannot change your own rank. Ask another GM. Nothing was changed.",
  unknown_rank: "That rank is not one of the settable ranks. Nothing was changed.",
  unknown_duty: `Duties must be from: ${KNOWN_DUTIES.map(duty).join(", ")}. Nothing was changed.`,
  missing_character: "This member has no main character. Give characterName, className and raidRole. Nothing was changed.",
  invalid_character: "Use a name of two parts with 2 to 12 letters each, one of the nine classes, and tank, healer, melee or ranged. Nothing was changed.",
});

export function parseSlashDuties(raw: string | undefined, code: (typed: string) => string): readonly string[] | undefined {
  const trimmed = raw?.trim() ?? "";

  if (trimmed === "") return undefined;

  if (trimmed.toLowerCase() === "clear") return [];
  const parsed = trimmed.split(",").map(code).filter(duty => duty.length > 0);

  return parsed.length === 0 ? undefined : parsed;
}

const setMemberRankContract = defineAgentContract({
  name: "set_member_rank",
  description: "Set a member's rank and main, like /officer members rank. Give the member's Discord id and rank; founding, duties (omit to keep, pass [] to clear) and a main (characterName, className, raidRole) are optional. Officers set Raider and below; Officer and duties are GM only. For a current Discord user not on the roster yet who should be added as a basic Member without a character or application, use member_roles instead. It updates Discord roles, logs and sends a DM.",
  parameters: orderParameters(strictParameters(SetMemberRankInput)),
  chat: { arguments: "required", invalid: INVALID_SET_MEMBER_RANK } as const satisfies Chat,
  input: SetMemberRankInput,
  decodeOptions: strictFields,
  output: SetMemberRankOutput,
  failure: Refusal,
  annotations: WRITE,
});

export const setMemberRankAction = implement(setMemberRankContract, args => Effect.gen(function*() {
  const jobs = yield* MemberRank;

  yield* requireOfficer(jobs);
  const { roster, labels } = jobs;
  const target = yield* roster.target(args.memberId);

  if (target === null) {
    return yield* refuse(
      args.rank === "member"
        ? "That person is not on the active roster yet. To add a current Discord member as a basic Member without a character or application, use member_roles (skill discord-roles-members) to give them the Member role. Nothing was changed."
        : "That member is not on the active roster. Nothing was changed.",
    );
  }

  const current = target.duties;
  const given = args.duties?.map(labels.code);
  const sameDuties = given === undefined || (given.length === current.length && given.every(duty => current.includes(duty)));

  const checkMain = args.characterName !== undefined || args.className !== undefined || args.raidRole !== undefined;
  const main = checkMain ? yield* roster.main(args.memberId) : null;

  const sameMain = (args.characterName === undefined || (main !== null && args.characterName.trim().split(/\s+/u).join(" ").toLowerCase() === main.name.toLowerCase()))
    && (args.className === undefined || (main !== null && args.className.trim().toLowerCase() === main.className.trim().toLowerCase()))
    && (args.raidRole === undefined || (main !== null && args.raidRole === main.role));

  if (target.rank === args.rank && (args.founding === undefined || args.founding === target.founding) && sameDuties && sameMain) {
    return { outcome: "unchanged", message: "That member has this rank already. Nothing was changed." } as const;
  }

  const outcome = yield* jobs.setRank({
    memberId: args.memberId, displayName: target.displayName, rank: args.rank, duties: given,
    founding: args.founding, characterName: args.characterName, className: args.className, raidRole: args.raidRole,
  });

  if (Predicate.isString(outcome)) return yield* refuse(rankRefusals(labels.duty)[outcome]);
  const { duties } = outcome;
  const dutyText = duties.length === 0 ? "no duties" : duties.map(labels.duty).join(", ");
  const key = yield* jobs.callKey();
  const { roles, dm } = yield* jobs.announce({ memberId: args.memberId, name: target.displayName, rank: args.rank, duties, dutyText, key });
  const name = labels.plain(target.displayName);

  return { outcome: "set", member: name, rank: labels.rank(args.rank), duties: dutyText, discordRolesUpdated: roles, dmQueued: dm, message: `${name} is now ${labels.rank(args.rank)} with ${dutyText}.${roles ? "" : " Discord roles were not changed: tell the officer to check them."}${dm ? "" : " The DM was not queued: tell the member yourself."}` } as const;
}));

export type CrewResult =
  | { readonly kind: "refused"; readonly text: string }
  | { readonly kind: "set"; readonly member: string; readonly roles: typeof CREW_ROLE_OUTCOMES[number]; readonly text: string };

export interface MemberCrewJobs extends OfficerCheck {
  readonly callKey: () => Operation<string>;
  readonly setCrew: (memberId: string, crew: CrewSlug | null, key: string) => Operation<CrewResult>;
}

export class MemberCrew extends Context.Service<MemberCrew, MemberCrewJobs>()("tiger/capabilities/MemberCrew") {}

const setMemberCrewContract = defineAgentContract({
  name: "set_member_crew",
  description: "Put a member in the Onyx or Amber crew, or take them out of their crew with crew none, like /officer members crew. Give the member's Discord id and the crew. Officers and the GM only. It updates the Discord crew role and logs the change. Say which crew a member is in from guild_facts topic members.",
  parameters: orderParameters(strictParameters(SetMemberCrewInput)),
  chat: { arguments: "required", invalid: INVALID_SET_MEMBER_CREW } as const satisfies Chat,
  input: SetMemberCrewInput,
  decodeOptions: strictFields,
  output: SetMemberCrewOutput,
  failure: Refusal,
  annotations: WRITE,
});

export const setMemberCrewAction = implement(setMemberCrewContract, args => Effect.gen(function*() {
  const jobs = yield* MemberCrew;

  yield* requireOfficer(jobs);
  const key = yield* jobs.callKey();
  const result = yield* jobs.setCrew(args.memberId, args.crew === "none" ? null : args.crew, key);

  if (result.kind === "refused") return yield* refuse(result.text);

  return { outcome: "set", member: result.member, crew: args.crew, discordRoles: result.roles, message: result.text } as const;
}));

export interface TrialReviewJobs extends OfficerCheck {
  readonly openTrialReview: (targetId: string) => Operation<TrialReviewAccess>;
}

export class TrialReview extends Context.Service<TrialReview, TrialReviewJobs>()("tiger/capabilities/TrialReview") {}

const openTrialReviewContract = defineAgentContract({
  name: "open_trial_review",
  description: "Open a trial review for a member on Trial rank, like /officer members trial. Give the member's Discord id. The officer then gives their own score with the Discord command. Officers and the GM only.",
  parameters: orderParameters(strictParameters(OpenTrialReviewInput)),
  chat: { arguments: "required", invalid: INVALID_OPEN_TRIAL_REVIEW } as const satisfies Chat,
  input: OpenTrialReviewInput,
  decodeOptions: strictFields,
  output: OpenTrialReviewOutput,
  failure: Refusal,
  annotations: WRITE,
});

export const openTrialReviewAction = implement(openTrialReviewContract, args => Effect.gen(function*() {
  const jobs = yield* TrialReview;

  yield* requireOfficer(jobs);
  const opened = yield* jobs.openTrialReview(args.memberId);

  return yield* Match.value(opened).pipe(
    Match.when({ outcome: "self" }, () => refuse("You cannot review your own trial. Another officer has to do it. Nothing was changed.")),
    Match.when({ outcome: "not_authorized" }, () => refuse("Only an officer or the GM can open a trial review. Nothing was changed.")),
    Match.when({ outcome: "not_trial" }, () => refuse("That member is not an active trial. Nothing was changed.")),
    Match.whenOr({ outcome: "opened" }, { outcome: "already_open" }, current => Effect.succeed({ outcome: current.outcome, reviewId: current.review.id, message: "The trial review is open. The officer gives their own score with /officer members trial in Discord." } as const)),
    Match.exhaustive,
  );
}));
