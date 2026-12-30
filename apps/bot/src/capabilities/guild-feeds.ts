import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { positiveInt } from "@tiger/core/schema";
import { AGENT_TOOLS, type AgentToolName } from "../agent-tool-registry.ts";
import type { BountyAgentBoardResult } from "../stores/bounty-store.ts";
import type { Chat } from "./chat-tool.ts";
import {
  INTERNAL_READ_ANNOTATIONS,
  Refusal,
  defineContract,
  implement,
  refuse,
  strictFields,
  type Operation,
} from "./contract.ts";
import { effectParameters, emptyParameters, jsonInputWithMessage } from "./effect-parameters.ts";

const EmptyFields = Schema.Record(Schema.String, Schema.Never);

export const GUILD_BOUNTIES_INVALID_MESSAGE = "guild_bounties takes no arguments.";

export const GUILD_BANK_STOCK_INVALID_MESSAGE = "Give no arguments or a positive integer item_id.";

export const RAID_LOCKOUTS_INVALID_MESSAGE = "Give scope mine or guild, or {}.";

export const GUILD_BOUNTIES_NOT_MEMBER_MESSAGE = "Only active guild members can read the bounty board.";

export const GUILD_BANK_STOCK_NOT_MEMBER_MESSAGE = "Only active guild members can read guild bank stock.";

export const RAID_LOCKOUTS_NOT_MEMBER_MESSAGE = "Only active guild members can read raid lockouts.";

const BountyRunSummary = Schema.Struct({
  text: Schema.String,
  recruits: Schema.Int,
  missing_roles: Schema.Array(Schema.Literals(["tank", "healer"])),
  my_role: Schema.NullOr(Schema.Literals(["recruit", "tank", "healer"])),
});

const BountyGoalSummary = Schema.Struct({
  text: Schema.String,
});

export const GuildBountiesOutput = Schema.Struct({
  runs: Schema.Array(BountyRunSummary),
  truncated: Schema.Boolean,
  goals: Schema.Array(BountyGoalSummary),
});

export type GuildBountiesOutput = typeof GuildBountiesOutput.Type;

const GuildBankStockFields = Schema.Struct({
  item_id: Schema.optionalKey(positiveInt),
});

export const GuildBankStockInput = jsonInputWithMessage(GuildBankStockFields, GUILD_BANK_STOCK_INVALID_MESSAGE);

export type GuildBankStockInput = typeof GuildBankStockFields.Type;

const BankReagentCount = Schema.Struct({
  item_id: Schema.Int,
  count: Schema.Int,
});

export const GuildBankStockOutput = Schema.Struct({
  items: Schema.Array(BankReagentCount),
  banks: Schema.Int,
  truncated: Schema.Boolean,
  incomplete: Schema.Boolean,
});

export type GuildBankStockOutput = typeof GuildBankStockOutput.Type;

export type GuildBankStockRead =
  | { readonly status: "not_member" }
  | ({ readonly status: "ok" } & GuildBankStockOutput);

const RaidLockoutsFields = Schema.Struct({
  scope: Schema.Literals(["mine", "guild"])
    .annotate({ default: "mine" })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed<"mine">("mine"))),
});

export const RaidLockoutsInput = jsonInputWithMessage(RaidLockoutsFields, RAID_LOCKOUTS_INVALID_MESSAGE);

export type RaidLockoutsInput = typeof RaidLockoutsFields.Type;

const SharedRaidLockout = Schema.Struct({
  character: Schema.String,
  instance: Schema.String,
  reset_at: Schema.Int,
  max_players: Schema.Int,
  bosses_killed: Schema.Int,
});

export const RaidLockoutsOutput = Schema.Struct({
  scope: Schema.Literals(["mine", "guild"]),
  lockouts: Schema.Array(SharedRaidLockout),
  truncated: Schema.Boolean,
});

export type RaidLockoutsOutput = typeof RaidLockoutsOutput.Type;

export type RaidLockoutsRead =
  | { readonly status: "not_member" }
  | ({ readonly status: "ok" } & RaidLockoutsOutput);

export class GuildFeedsReads extends Context.Service<GuildFeedsReads, {
  readonly readBounties: () => Operation<BountyAgentBoardResult>;
  readonly readBankStock: (itemId: number | undefined) => Operation<GuildBankStockRead>;
  readonly readRaidLockouts: (scope: "mine" | "guild") => Operation<RaidLockoutsRead>;
}>()("tiger/capabilities/GuildFeedsReads") {}

export const guildBountiesContract = defineContract({
  name: "guild_bounties" satisfies AgentToolName,
  description: "List open bounty runs and missing roles.",
  access: AGENT_TOOLS.guild_bounties,
  parameters: emptyParameters(),
  chat: { arguments: "required", json: "plain", invalid: GUILD_BOUNTIES_INVALID_MESSAGE } as const satisfies Chat,
  input: jsonInputWithMessage(EmptyFields, GUILD_BOUNTIES_INVALID_MESSAGE),
  decodeOptions: strictFields,
  output: GuildBountiesOutput,
  failure: Refusal,
  annotations: INTERNAL_READ_ANNOTATIONS,
});

export const guildBankStockContract = defineContract({
  name: "guild_bank_stock" satisfies AgentToolName,
  description: "List reported guild bank reagent counts.",
  access: AGENT_TOOLS.guild_bank_stock,
  parameters: effectParameters(GuildBankStockFields, strictFields),
  chat: { arguments: "required", json: "plain", invalid: GUILD_BANK_STOCK_INVALID_MESSAGE } as const satisfies Chat,
  input: GuildBankStockInput,
  decodeOptions: strictFields,
  output: GuildBankStockOutput,
  failure: Refusal,
  annotations: INTERNAL_READ_ANNOTATIONS,
});

export const raidLockoutsContract = defineContract({
  name: "raid_lockouts" satisfies AgentToolName,
  description: "List active shared raid lockouts. Default mine.",
  access: AGENT_TOOLS.raid_lockouts,
  parameters: effectParameters(RaidLockoutsFields, strictFields),
  chat: { arguments: "required", json: "plain", invalid: RAID_LOCKOUTS_INVALID_MESSAGE } as const satisfies Chat,
  input: RaidLockoutsInput,
  decodeOptions: strictFields,
  output: RaidLockoutsOutput,
  failure: Refusal,
  annotations: INTERNAL_READ_ANNOTATIONS,
});

export const guildBountiesAction = implement(guildBountiesContract, () =>
  Effect.flatMap(GuildFeedsReads, reads => reads.readBounties()).pipe(
    Effect.flatMap(result =>
      result.status === "not_member"
        ? refuse(GUILD_BOUNTIES_NOT_MEMBER_MESSAGE)
        : Effect.succeed({
            runs: result.runs,
            truncated: result.truncated,
            goals: result.goals,
          }),
    ),
  ));

export const guildBankStockAction = implement(guildBankStockContract, ({ item_id }) =>
  Effect.flatMap(GuildFeedsReads, reads => reads.readBankStock(item_id)).pipe(
    Effect.flatMap(result =>
      result.status === "not_member"
        ? refuse(GUILD_BANK_STOCK_NOT_MEMBER_MESSAGE)
        : Effect.succeed({
            items: result.items,
            banks: result.banks,
            truncated: result.truncated,
            incomplete: result.incomplete,
          }),
    ),
  ));

export const raidLockoutsAction = implement(raidLockoutsContract, ({ scope }) =>
  Effect.flatMap(GuildFeedsReads, reads => reads.readRaidLockouts(scope)).pipe(
    Effect.flatMap(result =>
      result.status === "not_member"
        ? refuse(RAID_LOCKOUTS_NOT_MEMBER_MESSAGE)
        : Effect.succeed({
            scope: result.scope,
            lockouts: result.lockouts,
            truncated: result.truncated,
          }),
    ),
  ));
