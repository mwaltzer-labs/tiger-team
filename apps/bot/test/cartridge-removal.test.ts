import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import * as Schema from "effect/Schema";
import { runArchitectureCheck } from "../../../tools/architecture/check.ts";

const ROOT = resolve(import.meta.dirname, "../../..");

const COPIED = ["package.json", "tsconfig.json", "apps/bot/package.json", "apps/bot/src", "packages", "tools/infra-contract"];

export interface CartridgeRemovalEdit {
  readonly file: string;
  readonly find: string;
  readonly replace?: string;
}

export interface CartridgeRemovalSpec {
  readonly id: string;
  readonly ids?: readonly string[];
  readonly tools: readonly string[];
  readonly skill?: string;
  readonly skills?: readonly string[];
  readonly references?: readonly string[];
  readonly cartridgeDir: string;
  readonly registrations: readonly CartridgeRemovalEdit[];
  readonly residue: RegExp;
  readonly promptResidue?: RegExp;
  readonly skillBodyResidue?: RegExp;
}

const WARCRAFT_LOGS_TOOLS = [
  "raid_log_summary",
  "raid_log_fight",
  "raid_log_pull",
  "raid_log_player",
  "raid_log_compare",
  "wcl_search",
  "wcl_query",
  "compare_report",
  "review_player",
  "raid_night_review",
  "save_goal",
  "my_goals",
  "drop_goal",
  "link_raid_log",
  "live_pull_analysis",
] as const;

const WARCRAFT_LOGS_REFERENCES = [
  "raid-logs/archive-search",
  "raid-logs/attribution",
  "raid-logs/compare-report",
  "raid-logs/damage-comparison",
  "raid-logs/player-review",
  "raid-logs/queries",
] as const;

const WARCRAFT_LOGS_REMOVAL: CartridgeRemovalSpec = {
  id: "warcraftlogs",
  ids: ["warcraftlogs", "warcraftlogs-officer"],
  tools: WARCRAFT_LOGS_TOOLS,
  skills: ["raid-logs", "officer-raid-logs"],
  references: WARCRAFT_LOGS_REFERENCES,
  cartridgeDir: "apps/bot/src/cartridges/warcraftlogs",
  registrations: [
    { file: "apps/bot/src/cartridges.ts", find: 'import { warcraftlogsCartridge, warcraftlogsOfficerCartridge } from "./cartridges/warcraftlogs/definition.ts";\n' },
    { file: "apps/bot/src/cartridges.ts", find: "\n  .with(warcraftlogsCartridge)\n  .with(warcraftlogsOfficerCartridge)", replace: "" },
    { file: "apps/bot/src/cartridges-runtime.ts", find: 'import { warcraftlogsOfficerRuntime, warcraftlogsRuntime } from "./cartridges/warcraftlogs/runtime.ts";\n' },
    { file: "apps/bot/src/cartridges-runtime.ts", find: "  warcraftlogsRuntime,\n  warcraftlogsOfficerRuntime,\n" },
    {
      file: "apps/bot/src/operation-layer.ts",
      find: 'import { WarcraftLogsLive } from "./cartridges/warcraftlogs/live.ts";\nimport { WarcraftLogsOff } from "./cartridges/warcraftlogs/off.ts";\nimport type { WarcraftLogs } from "./cartridges/warcraftlogs/service.ts";\n',
    },
    { file: "apps/bot/src/operation-layer.ts", find: " | WarcraftLogs", replace: "" },
    { file: "apps/bot/src/operation-layer.ts", find: "  readonly WCL_CLIENT_ID?: string | undefined;\n  readonly WCL_CLIENT_SECRET?: string | undefined;\n" },
    {
      file: "apps/bot/src/operation-layer.ts",
      find: "function hasWarcraftLogsCredentials(env: OperationBindings): boolean {\n  return Boolean(env.WCL_CLIENT_ID?.trim() && env.WCL_CLIENT_SECRET?.trim());\n}\n\n",
    },
    {
      file: "apps/bot/src/operation-layer.ts",
      find: "  const withLogs = hasWarcraftLogsCredentials(env)\n    ? WarcraftLogsLive.pipe(Layer.provideMerge(core))\n    : Layer.merge(core, WarcraftLogsOff);\n",
      replace: "  const withLogs = core;\n",
    },
    {
      file: "apps/bot/src/index.ts",
      find: '  wcl: async (input, context, stores) => {\n    const { WarcraftLogs } = await import("./cartridges/warcraftlogs/service.ts");\n\n    return stores(Effect.flatMap(WarcraftLogs, service => service.handleCommand(input, context)));\n  },\n',
      replace: "  wcl: async () => null,\n",
    },
    {
      file: "apps/bot/src/index.ts",
      find: '    Match.when("wcl", async () => {\n      const { verifyCommandId } = await import("./command-context.ts");\n      const verified = await verifyCommandId(input.customId, context.env.FORM_SECRET);\n\n      if (verified === null || verified.scope !== "wcl") return null;\n      const { WarcraftLogs } = await import("./cartridges/warcraftlogs/service.ts");\n\n      return stores(Effect.flatMap(WarcraftLogs, service => service.handleComponent(input, context)));\n    }),\n',
      replace: '    Match.when("wcl", async () => null),\n',
    },
    {
      file: "apps/bot/src/index.ts",
      find: '        || await stores(Effect.flatMap((await import("./cartridges/warcraftlogs/service.ts")).WarcraftLogs, service => service.processLivePullJob(job, env, transport, undefined, onClaim)))\n',
    },
    {
      file: "apps/bot/src/index.ts",
      find: 'async function runLivePullTick(env: Env, now: string, transport: DiscordFetch, stores: BotStores, report?: TelemetryService): Promise<void> {\n  const [{ noopTelemetry }, { WarcraftLogs }] = await Promise.all([\n    import("@tiger/core/telemetry"),\n    import("./cartridges/warcraftlogs/service.ts"),\n  ]);\n\n  const telemetry = report ?? noopTelemetry;\n\n  try {\n    await telemetry.step("scheduled", "live pull minute", () => stores(Effect.flatMap(WarcraftLogs, service => service.runLivePullMinute(env, now, transport))));',
      replace: 'async function runLivePullTick(_env: Env, now: string, _transport: DiscordFetch, stores: BotStores, report?: TelemetryService): Promise<void> {\n  const { noopTelemetry } = await import("@tiger/core/telemetry");\n  const telemetry = report ?? noopTelemetry;\n\n  try {\n    await telemetry.step("scheduled", "live pull minute", async () => undefined);',
    },
    {
      file: "apps/bot/src/index.ts",
      find: '      ["goal checks", async () => stores(Effect.flatMap((await import("./cartridges/warcraftlogs/service.ts")).WarcraftLogs, service => service.runGoalChecks(env, now, transport)))],\n',
    },
    {
      file: "apps/bot/src/index.ts",
      find: '      ["live pulls", async () => stores(Effect.flatMap((await import("./cartridges/warcraftlogs/service.ts")).WarcraftLogs, service => service.runLivePullWatcher(env, now, transport)))],\n',
    },
    { file: "apps/bot/src/addon-coach.ts", find: 'import { WarcraftLogs } from "./cartridges/warcraftlogs/service.ts";\n' },
    {
      file: "apps/bot/src/addon-coach.ts",
      find: "    const trends = yield* (yield* WarcraftLogs).readAddonCoachTrends(member, now, env, transport);\n",
      replace: "    const trends = empty.trends;\n",
    },
    { file: "apps/bot/src/raid-jobs.ts", find: 'import { WarcraftLogs } from "./cartridges/warcraftlogs/service.ts";\n' },
    { file: "apps/bot/src/raid-jobs.ts", find: 'import { askOfficersToPick } from "./warcraftlogs-officer.ts";\n' },
    { file: "apps/bot/src/raid-jobs.ts", find: 'import { LeaseLost } from "./capabilities/lease.ts";\n' },
    { file: "apps/bot/src/raid-jobs.ts", find: "JobsStore | RaidJobStore | WarcraftLogs", replace: "JobsStore | RaidJobStore" },
    { file: "apps/bot/src/raid-jobs.ts", find: "JobsStore | PostOnceStore | RaidJobStore | WarcraftLogs", replace: "JobsStore | PostOnceStore | RaidJobStore" },
    {
      file: "apps/bot/src/raid-jobs.ts",
      find: '  return Effect.gen(function* () {\n    const now = nowIso();\n    const found = yield* Effect.flatMap(WarcraftLogs, service => service.discoverRaidReport(env, transport, raid, now));\n\n    if (found.status === "linked" || found.status === "already_linked") return `wcl:${found.status}`;\n\n    const current = yield* readEligibility(kind, raid.id, env);\n\n    if (current.eligibility !== "due" || current.raid === null) {\n      return yield* failD1("raid-jobs.linkLogReport", new RaidJobNotDueError(current.eligibility === "due" ? "missing" : current.eligibility));\n    }\n\n    if (kind === "raid_log_link_late" && found.status === "unfinished") {\n      return yield* failD1("raid-jobs.linkLogReport", new Error(`Warcraft Logs did not answer: ${found.reason}`));\n    }\n\n    if (found.status === "ambiguous") yield* askOfficersToPick(env, current.raid, found.codes, now);\n\n    return `wcl:${found.status}`;\n  }).pipe(Effect.catch(error => error instanceof LeaseLost ? Effect.die(error) : Effect.fail(error)));',
      replace: '  void env;\n  void kind;\n  void raid;\n  void transport;\n\n  return Effect.succeed("wcl:disabled");',
    },
  ],
  residue: /cartridges\/warcraftlogs|warcraftlogsCartridge|warcraftlogsOfficerCartridge|warcraftlogsRuntime|warcraftlogsOfficerRuntime|WarcraftLogsLive|WarcraftLogsOff/u,
  promptResidue: /Warcraft Logs|raid_log_|wcl_search|wcl_query|compare_report|review_player|raid_night_review|save_goal|my_goals|drop_goal|link_raid_log|live_pull_analysis|raid-logs|officer-raid-logs/u,
  skillBodyResidue: /(?<![a-z0-9_-])(?:raid_log_|wcl_search|wcl_query|compare_report|review_player|raid_night_review|save_goal|my_goals|drop_goal|link_raid_log|live_pull_analysis|raid-logs|officer-raid-logs)(?![a-z0-9_-])/u,
};

const GUILD_CRAFTS_REMOVAL: CartridgeRemovalSpec = {
  id: "guild-crafts",
  ids: ["guild-crafts", "work-orders", "recipe-materials"],
  tools: ["guild_crafts", "create_work_order", "guild_work_orders", "recipe_materials"],
  skill: "guild-crafts",
  cartridgeDir: "apps/bot/src/cartridges/guild-crafts",
  registrations: [
    { file: "apps/bot/src/cartridges.ts", find: 'import { guildCraftsCartridge, recipeMaterialsCartridge, workOrdersCartridge } from "./cartridges/guild-crafts/definition.ts";\n' },
    { file: "apps/bot/src/cartridges.ts", find: "\n  .with(guildCraftsCartridge)", replace: "" },
    { file: "apps/bot/src/cartridges.ts", find: "\n  .with(workOrdersCartridge)", replace: "" },
    { file: "apps/bot/src/cartridges.ts", find: "\n  .with(recipeMaterialsCartridge)", replace: "" },
    { file: "apps/bot/src/cartridges-runtime.ts", find: 'import { guildCraftsRuntime, recipeMaterialsRuntime, workOrdersRuntime } from "./cartridges/guild-crafts/runtime.ts";\n' },
    { file: "apps/bot/src/cartridges-runtime.ts", find: "  guildCraftsRuntime,\n" },
    { file: "apps/bot/src/cartridges-runtime.ts", find: "  workOrdersRuntime,\n" },
    { file: "apps/bot/src/cartridges-runtime.ts", find: "  recipeMaterialsRuntime,\n" },
  ],
  residue: /cartridges\/guild-crafts|guildCraftsCartridge|workOrdersCartridge|recipeMaterialsCartridge|guildCraftsRuntime|workOrdersRuntime|recipeMaterialsRuntime|agent-crafts|agent-work-orders/u,
  promptResidue: /guild_crafts|create_work_order|guild_work_orders|recipe_materials|guild-crafts|shared craft/u,
};

const LOOT_GEAR_TOOLS = [
  "legendary_chains",
  "my_legendary",
  "my_loot",
  "loot_item",
  "loot_standings",
  "loot_history",
  "prized_loot_list",
  "loot_guide",
  "loot_addon_downloads",
  "bis_list",
  "my_attendance",
  "my_loot_incidents",
  "record_loot_award",
  "list_loot_items",
  "review_loot_items",
  "manage_legendary_chain",
  "start_loot_season",
  "manage_loot_addon",
  "my_addon_uploads",
  "manage_loot_incident",
  "loot_incidents",
] as const;

const LOOT_GEAR_REMOVAL: CartridgeRemovalSpec = {
  id: "loot-gear",
  ids: ["loot-gear", "loot-gear-officer"],
  tools: LOOT_GEAR_TOOLS,
  skills: ["member-loot-gear", "loot-guide", "officer-loot-awards"],
  cartridgeDir: "apps/bot/src/cartridges/loot-gear",
  registrations: [
    { file: "apps/bot/src/cartridges.ts", find: 'import { lootGearCartridge, lootGearOfficerCartridge } from "./cartridges/loot-gear/definition.ts";\n' },
    { file: "apps/bot/src/cartridges.ts", find: "\n  .with(lootGearCartridge)\n  .with(lootGearOfficerCartridge)", replace: "" },
    { file: "apps/bot/src/cartridges-runtime.ts", find: 'import { lootGearOfficerRuntime, lootGearRuntime } from "./cartridges/loot-gear/runtime.ts";\n' },
    { file: "apps/bot/src/cartridges-runtime.ts", find: "  lootGearRuntime,\n  lootGearOfficerRuntime,\n" },
  ],
  residue: /cartridges\/loot-gear|lootGearCartridge|lootGearOfficerCartridge|lootGearRuntime|lootGearOfficerRuntime/u,
  promptResidue: /member-loot-gear|loot-guide|officer-loot-awards|legendary_chains|my_legendary|my_loot|loot_item|loot_standings|loot_history|prized_loot_list|loot_guide|loot_addon_downloads|bis_list|my_attendance|my_loot_incidents|record_loot_award|list_loot_items|review_loot_items|manage_legendary_chain|start_loot_season|manage_loot_addon|my_addon_uploads|manage_loot_incident|loot_incidents/u,
  skillBodyResidue: /(?<![a-z0-9_-])(?:member-loot-gear|loot-guide|officer-loot-awards|legendary_chains|my_legendary|my_loot|loot_item|loot_standings|loot_history|prized_loot_list|loot_guide|loot_addon_downloads|bis_list|my_attendance|my_loot_incidents|record_loot_award|list_loot_items|review_loot_items|manage_legendary_chain|start_loot_season|manage_loot_addon|my_addon_uploads|manage_loot_incident|loot_incidents)(?![a-z0-9_-])/u,
};

const MEMBER_GEAR_REMOVAL: CartridgeRemovalSpec = {
  id: "member-gear",
  tools: ["member_gear"],
  skill: "member-gear",
  cartridgeDir: "apps/bot/src/cartridges/member-gear",
  registrations: [
    { file: "apps/bot/src/cartridges.ts", find: 'import { memberGearCartridge } from "./cartridges/member-gear/definition.ts";\n' },
    { file: "apps/bot/src/cartridges.ts", find: "\n  .with(memberGearCartridge)", replace: "" },
    { file: "apps/bot/src/cartridges-runtime.ts", find: 'import { memberGearRuntime } from "./cartridges/member-gear/runtime.ts";\n' },
    { file: "apps/bot/src/cartridges-runtime.ts", find: "  memberGearRuntime,\n" },
  ],
  residue: /member_gear|memberGear|member-gear/u,
};

const AUCTION_HOUSE_REMOVAL: CartridgeRemovalSpec = {
  id: "auction-house",
  tools: ["ah_price", "craft_cost", "craft_profit"],
  skill: "auction-house",
  cartridgeDir: "apps/bot/src/cartridges/auction-house",
  registrations: [
    { file: "apps/bot/src/cartridges.ts", find: 'import { auctionHouseCartridge } from "./cartridges/auction-house/definition.ts";\n' },
    { file: "apps/bot/src/cartridges.ts", find: "\n  .with(auctionHouseCartridge)", replace: "" },
    { file: "apps/bot/src/cartridges-runtime.ts", find: 'import { auctionHouseRuntime } from "./cartridges/auction-house/runtime.ts";\n' },
    { file: "apps/bot/src/cartridges-runtime.ts", find: "  auctionHouseRuntime,\n" },
    { file: "apps/bot/src/operation-layer.ts", find: 'import { AuctionHouseLive } from "./cartridges/auction-house/live.ts";\n' },
    { file: "apps/bot/src/operation-layer.ts", find: 'import { AuctionHouseOff } from "./cartridges/auction-house/off.ts";\n' },
    { file: "apps/bot/src/operation-layer.ts", find: 'import type { AuctionHouse } from "./cartridges/auction-house/service.ts";\n' },
    { file: "apps/bot/src/operation-layer.ts", find: " | AuctionHouse", replace: "" },
    { file: "apps/bot/src/operation-layer.ts", find: "  readonly BLIZZARD_CLIENT_ID?: string | undefined;\n  readonly BLIZZARD_CLIENT_SECRET?: string | undefined;\n" },
    {
      file: "apps/bot/src/operation-layer.ts",
      find: "function hasAuctionHouseCredentials(env: OperationBindings): boolean {\n  return Boolean(env.BLIZZARD_CLIENT_ID?.trim() && env.BLIZZARD_CLIENT_SECRET?.trim());\n}\n\n",
    },
    {
      file: "apps/bot/src/operation-layer.ts",
      find: "  const base = hasAuctionHouseCredentials(env)\n    ? AuctionHouseLive.pipe(Layer.provideMerge(withLogs))\n    : Layer.merge(withLogs, AuctionHouseOff);\n",
      replace: "  const base = withLogs;\n",
    },
    { file: "apps/bot/src/addon-api.ts", find: 'import { AuctionHouse } from "./cartridges/auction-house/service.ts";\n' },
    { file: "apps/bot/src/addon-bundle.ts", find: 'import { AuctionHouse } from "./cartridges/auction-house/service.ts";\n' },
    {
      file: "apps/bot/src/addon-api.ts",
      find: "    return yield* (yield* AuctionHouse).readAddonMarket(env.AH_FILES);\n",
      replace: "    return { synced_at: null, items: [], disenchant: [] };\n",
    },
    {
      file: "apps/bot/src/addon-bundle.ts",
      find: "      market: (yield* AuctionHouse).readAddonMarket(env.AH_FILES),\n",
      replace: "      market: Effect.succeed({ synced_at: null, items: [], disenchant: [] }),\n",
    },
    {
      file: "apps/bot/src/ah-commands.ts",
      find: 'import { AuctionHouse } from "./cartridges/auction-house/service.ts";\n',
      replace: 'import { DISABLED } from "./capabilities/auction.ts";\n',
    },
    {
      file: "apps/bot/src/ah-commands.ts",
      find: "  ctx: AhCommandContext,\n",
      replace: "  _ctx: AhCommandContext,\n",
    },
    {
      file: "apps/bot/src/ah-commands.ts",
      find: "    const auctionHouse = yield* AuctionHouse;\n\n    if (stringOption(input, \"mode\") === \"craft\") {\n      return commandReply(craftCard(yield* auctionHouse.readCraftCost(ctx.env, ctx.transport, item, count, ctx.now)));\n    }\n\n    return commandReply(priceCard(yield* auctionHouse.readPrice(ctx.env, ctx.transport, item, { now: ctx.now }), count));\n",
      replace: "    if (stringOption(input, \"mode\") === \"craft\") {\n      return commandReply(craftCard(DISABLED));\n    }\n\n    return commandReply(priceCard(DISABLED, count));\n",
    },
    {
      file: "apps/bot/src/index.ts",
      find: '    await runTailStep("auction house sync", async () => stores(Effect.flatMap((await import("./cartridges/auction-house/service.ts")).AuctionHouse, service => service.runMaintenance(env, now, transport, Date.now))));\n',
    },
  ],
  residue: /cartridges\/auction-house|auctionHouseCartridge|auctionHouseRuntime|AuctionHouseLive|AuctionHouseOff/u,
  promptResidue: /ah_price|craft_cost|craft_profit|auction-house|auctionHouse|AuctionHouse/u,
};

const PROBE = `
const toolsToProbe = JSON.parse(process.argv[1] ?? "[]");
const residuePattern = new RegExp(process.argv[2] ?? "$^", "u");
const skillBodyPattern = process.argv[3] ? new RegExp(process.argv[3], "u") : null;
const Effect = await import("effect/Effect");
const { createDiscordGlobalLimit, withDiscordGlobalLimit } = await import("@tiger/core/discord");
const { AGENT_TOOL_GROUPS, toolbox } = await import("./apps/bot/src/agent-tools.ts");
const { agentToolDefinitions } = await import("./apps/bot/src/agent-definitions.ts");
const { AGENT_TOOLS, rolesOf } = await import("./apps/bot/src/agent-tool-registry.ts");
const { botOperationLayer } = await import("./apps/bot/src/operation-layer.ts");
const { NO_INTAKE } = await import("./apps/bot/src/outside-content.ts");
const { PrivacyLedger } = await import("./apps/bot/src/privacy-ledger.ts");
const { toolLine } = await import("./apps/bot/src/bot-progress.ts");
const { SKILLS, SKILL_REFERENCES, readSkillTool } = await import("./apps/bot/src/agent-skills.ts");
const { AGENT_RULES, CARD_RULES, agentRules } = await import("./apps/bot/src/agent-prompt.ts");
const defs = audience => agentToolDefinitions(audience);
const names = audience => defs(audience).map(tool => tool.function.name);
const unusedDb = {
  prepare() { throw new Error("unexpected database access during toolbox construction"); },
  batch() { throw new Error("unexpected database access during toolbox construction"); },
};
const syntheticEnv = {
  DB: unusedDb,
  AI: { websearch: async () => new Response(null, { status: 500 }) },
  WEB_SEARCH_GATEWAY_NAME: "synthetic",
  WEB_SEARCH_ENABLED: "1",
  DISCORD_BOT_TOKEN: "synthetic",
  DISCORD_GUILD_ID: "900000000000000001",
  DISCORD_APPLICATION_ID: "900000000000000002",
  DISCORD_OFFICERS_CHANNEL_ID: "900000000000000003",
  DISCORD_CHIEF_OF_STAFF_CHANNEL_ID: "900000000000000004",
  DISCORD_RANK_ROLE_IDS: "{}",
  DISCORD_CREW_ROLE_IDS: "{}",
  DISCORD_GM_ROLE_ID: "900000000000000005",
  PUBLIC_SITE_ORIGIN: "https://tigerteam.gg",
};
const transport = withDiscordGlobalLimit(async () => new Response(null, { status: 500 }), createDiscordGlobalLimit());
const row = {
  message_id: "700000000000000100",
  channel_id: "700000000000000101",
  requester_id: "700000000000000102",
  request_text: "synthetic",
  created_at: "2026-12-27T00:00:00.000Z",
  reference_id: null,
};
const buildRuntimeTools = async officer => {
  const parts = {
    holds: rolesOf(officer ? "gm" : "member"),
    dm: true,
    intake: NO_INTAKE,
    ledger: new PrivacyLedger(),
    question: "synthetic",
  };
  return Effect.runPromise(
    toolbox(syntheticEnv, transport, row, parts).pipe(Effect.provide(botOperationLayer({ DB: unusedDb }))),
  );
};
const runtimeMemberTools = await buildRuntimeTools(false);
const runtimeOfficerTools = await buildRuntimeTools(true);
const allTools = new Set([...Object.keys(AGENT_TOOLS), ...toolsToProbe]);
const progress = Object.fromEntries([...allTools].sort().map(name => [name, toolLine(name, "{}", "")]));
const officerRules = agentRules("officer");
const mentionsRemovedToolIn = text => toolsToProbe.some(name => {
  const pattern = new RegExp("(?<![a-z0-9_-])" + name + "(?![a-z0-9_-])", "u");
  return pattern.test(text);
});
const mentionsRemovedTool = mentionsRemovedToolIn(AGENT_RULES) || mentionsRemovedToolIn(officerRules);
const allRetainedDefinitions = [
  ...defs("member"),
  ...defs("officer"),
  ...runtimeMemberTools.map(tool => tool.definition),
  ...runtimeOfficerTools.map(tool => tool.definition),
];
const retainedDescriptionsWithRemovedTool = [...new Set(
  allRetainedDefinitions
    .filter(def => !toolsToProbe.includes(def.function.name) && mentionsRemovedToolIn(def.function.description ?? ""))
    .map(def => def.function.name),
)].sort();
const readSkill = readSkillTool(true);
const retainedReadSkillWithResidue = [];
for (const skill of SKILLS) {
  const raw = await Effect.runPromise(readSkill.run(JSON.stringify({ names: [skill.name] })));
  if (residuePattern.test(raw) || mentionsRemovedToolIn(raw)) {
    retainedReadSkillWithResidue.push(skill.name);
  }
}
for (const reference of SKILL_REFERENCES) {
  const raw = await Effect.runPromise(readSkill.run(JSON.stringify({ references: [reference.id] })));
  if (residuePattern.test(raw) || mentionsRemovedToolIn(raw)) {
    retainedReadSkillWithResidue.push(reference.id);
  }
}
const readSkillResidue = [];
if (skillBodyPattern !== null) {
  for (const officer of [false, true]) {
    const reader = readSkillTool(officer);
    for (const skill of SKILLS) {
      const raw = await Effect.runPromise(reader.run(JSON.stringify({ names: [skill.name] })));
      const parsed = JSON.parse(raw);
      for (const entry of parsed.skills ?? []) {
        if (skillBodyPattern.test(entry.instructions)) readSkillResidue.push(entry.name);
      }
    }
  }
}
const uniqueSkillBodyResidue = [...new Set(readSkillResidue)].sort();
console.log(JSON.stringify({
  groups: AGENT_TOOL_GROUPS.map(group => group.name),
  member: names("member"),
  officer: names("officer"),
  runtimeMember: runtimeMemberTools.map(tool => tool.definition.function.name),
  runtimeOfficer: runtimeOfficerTools.map(tool => tool.definition.function.name),
  access: Object.entries(AGENT_TOOLS),
  progress,
  skills: SKILLS.map(skill => skill.name),
  skillRefs: SKILLS.map(skill => ({ name: skill.name, tools: skill.tools, uses: skill.uses })),
  references: SKILL_REFERENCES.map(reference => reference.id),
  promptHasResidue: residuePattern.test(AGENT_RULES) || residuePattern.test(officerRules) || residuePattern.test(CARD_RULES),
  promptMentionsRemovedTool: mentionsRemovedTool,
  cardRulesHasResidue: residuePattern.test(CARD_RULES),
  retainedDescriptionsWithRemovedTool,
  retainedReadSkillWithResidue,
  skillBodyResidue: uniqueSkillBodyResidue,
}));
`;

const AccessSchema = Schema.Struct({
  access: Schema.Literals(["read", "write"]),
  who: Schema.Literals(["member", "officer", "raid_lead", "loot_officer", "gm"]),
  where: Schema.Literals(["anywhere", "officers", "source", "dm"]),
  private: Schema.Boolean,
  confirmation: Schema.optionalKey(Schema.Literal(true)),
  handler: Schema.optionalKey(Schema.String),
});

const SkillRefSchema = Schema.Struct({
  name: Schema.String,
  tools: Schema.Array(Schema.String),
  uses: Schema.Array(Schema.String),
});

const SurfaceSchema = Schema.Struct({
  groups: Schema.Array(Schema.String),
  member: Schema.Array(Schema.String),
  officer: Schema.Array(Schema.String),
  runtimeMember: Schema.Array(Schema.String),
  runtimeOfficer: Schema.Array(Schema.String),
  access: Schema.Array(Schema.Tuple([Schema.String, AccessSchema])),
  progress: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
  skills: Schema.Array(Schema.String),
  skillRefs: Schema.Array(SkillRefSchema),
  references: Schema.optionalKey(Schema.Array(Schema.String)),
  promptHasResidue: Schema.Boolean,
  promptMentionsRemovedTool: Schema.Boolean,
  cardRulesHasResidue: Schema.optionalKey(Schema.Boolean),
  retainedDescriptionsWithRemovedTool: Schema.optionalKey(Schema.Array(Schema.String)),
  retainedReadSkillWithResidue: Schema.optionalKey(Schema.Array(Schema.String)),
  skillBodyResidue: Schema.optionalKey(Schema.Array(Schema.String)),
});

export type CartridgeRemovalSurface = typeof SurfaceSchema.Type;

const decodeSurface = Schema.decodeUnknownSync(Schema.fromJsonString(SurfaceSchema));

function applyEdit(tree: string, { file, find, replace }: CartridgeRemovalEdit): void {
  const path = join(tree, file);
  const text = readFileSync(path, "utf8");

  assert.equal(text.split(find).length, 2, `${file} must hold one registration: ${find}`);

  if (replace !== undefined || find.endsWith("\n")) {
    writeFileSync(path, text.replace(find, replace ?? ""));

    return;
  }

  writeFileSync(path, text.split("\n").filter(line => !line.startsWith(find)).join("\n"));
}

function reducedTree(t: TestContext, cartridgeDir: string, registrations: readonly CartridgeRemovalEdit[]): string {
  const tree = mkdtempSync(join(tmpdir(), "cartridge-removal-"));
  t.after(() => rmSync(tree, { recursive: true, force: true }));

  for (const path of COPIED) cpSync(join(ROOT, path), join(tree, path), { recursive: true, filter: source => basename(source) !== "node_modules" });
  symlinkSync(join(ROOT, "node_modules"), join(tree, "node_modules"));

  rmSync(join(tree, cartridgeDir), { recursive: true });

  for (const registration of registrations) applyEdit(tree, registration);
  writeFileSync(join(tree, "tsconfig.removal.json"), JSON.stringify({ extends: "./tsconfig.json", include: ["apps/bot/src/**/*.ts"] }));

  return tree;
}

const typecheck = (tree: string) => spawnSync(process.execPath, [join(ROOT, "node_modules/typescript-compiler/bin/tsc"), "--noEmit", "--project", "tsconfig.removal.json"], { cwd: tree, encoding: "utf8" });

const probe = (tree: string, spec: CartridgeRemovalSpec) => spawnSync(
  process.execPath,
  [
    "--input-type=module",
    "--eval",
    PROBE,
    JSON.stringify(spec.tools),
    (spec.promptResidue ?? spec.residue).source,
    spec.skillBodyResidue?.source ?? "",
  ],
  { cwd: tree, encoding: "utf8" },
);

function surface(tree: string, spec: CartridgeRemovalSpec): CartridgeRemovalSurface {
  const run = probe(tree, spec);
  assert.equal(run.status, 0, run.stderr);

  return decodeSurface(run.stdout);
}

export function assertCartridgeRemovalSurface(
  before: CartridgeRemovalSurface,
  after: CartridgeRemovalSurface,
  spec: Pick<CartridgeRemovalSpec, "id" | "ids" | "tools" | "skill" | "skills" | "references">,
): void {
  const removedGroups = new Set(spec.ids ?? [spec.id]);
  const removedSkills = new Set(spec.skills ?? (spec.skill === undefined ? [] : [spec.skill]));
  const removedReferences = new Set(spec.references ?? []);
  const removed = new Set(spec.tools);
  const beforeAccess = new Map(before.access);
  const afterAccess = new Map(after.access);

  for (const id of removedGroups) {
    assert.equal(before.groups.includes(id), true, `before groups should contain ${id}`);
  }

  assert.deepEqual(after.groups, before.groups.filter(name => !removedGroups.has(name)));
  assert.deepEqual(before.runtimeMember, before.member);
  assert.deepEqual(before.runtimeOfficer, before.officer);

  for (const tool of spec.tools) {
    const record = beforeAccess.get(tool);

    assert.ok(record !== undefined, `before access should contain ${tool}`);
    assert.equal(afterAccess.has(tool), false, `after access should omit ${tool}`);
    assert.equal(before.officer.includes(tool), true, `officer catalog should contain ${tool} before removal`);
    assert.equal(before.runtimeOfficer.includes(tool), true, `runtime officer catalog should contain ${tool} before removal`);

    const memberVisible = record.who === "member";

    assert.equal(before.member.includes(tool), memberVisible, `member catalog visibility for ${tool} before removal`);
    assert.equal(before.runtimeMember.includes(tool), memberVisible, `runtime member catalog visibility for ${tool} before removal`);
  }

  assert.deepEqual(after.member, before.member.filter(name => !removed.has(name)));
  assert.deepEqual(after.officer, before.officer.filter(name => !removed.has(name)));
  assert.deepEqual(after.runtimeMember, before.runtimeMember.filter(name => !removed.has(name)));
  assert.deepEqual(after.runtimeOfficer, before.runtimeOfficer.filter(name => !removed.has(name)));
  assert.deepEqual(after.runtimeMember, after.member);
  assert.deepEqual(after.runtimeOfficer, after.officer);
  assert.deepEqual(after.access, before.access.filter(([name]) => !removed.has(name)));

  for (const tool of spec.tools) {
    assert.notEqual(before.progress[tool], null);
    assert.equal(after.progress[tool], null);
  }

  for (const [name] of after.access) {
    assert.equal(after.progress[name], before.progress[name], `retained progress for ${name}`);
  }

  if (removedSkills.size > 0) {
    for (const skill of removedSkills) {
      assert.equal(before.skills.includes(skill), true, `before skills should contain ${skill}`);
    }

    assert.deepEqual(after.skills, before.skills.filter(name => !removedSkills.has(name)));
  }

  if (removedReferences.size > 0) {
    const beforeRefs = before.references ?? [];
    const afterRefs = after.references ?? [];

    for (const reference of removedReferences) {
      assert.equal(beforeRefs.includes(reference), true, `before references should contain ${reference}`);
    }

    assert.deepEqual(afterRefs, beforeRefs.filter(id => !removedReferences.has(id)));
  }

  const afterSkillOwners = new Map<string, string>();

  for (const skill of after.skillRefs) {
    for (const toolName of skill.tools) {
      assert.equal(afterAccess.has(toolName), true, `retained skill ${skill.name} owns unknown tool ${toolName}`);
      afterSkillOwners.set(toolName, skill.name);
    }
  }

  for (const skill of after.skillRefs) {
    for (const toolName of skill.uses) {
      assert.equal(afterAccess.has(toolName), true, `retained skill ${skill.name} references unknown tool ${toolName}`);
      const ownerSkill = afterSkillOwners.get(toolName);
      assert.ok(ownerSkill !== undefined && ownerSkill !== skill.name, `retained skill ${skill.name} uses ${toolName}, which must belong to another retained skill`);
    }
  }

  assert.equal(after.promptHasResidue, false);
  assert.equal(after.promptMentionsRemovedTool, false, `retained prompt rules still mention removed tools: ${spec.tools.join(", ")}`);
  assert.equal(after.cardRulesHasResidue ?? false, false);
  assert.deepEqual(after.skillBodyResidue ?? [], [], "retained read_skill bodies must not reference removed skills or tools");
}

export function verifyCartridgeRemoval(t: TestContext, spec: CartridgeRemovalSpec) {
  const tree = reducedTree(t, spec.cartridgeDir, spec.registrations);
  const checked = typecheck(tree);
  assert.equal(checked.status, 0, checked.stdout);

  const before = surface(ROOT, spec);
  const after = surface(tree, spec);

  assertCartridgeRemovalSurface(before, after, spec);

  const residue = readdirSync(join(tree, "apps/bot/src"), { recursive: true, encoding: "utf8" })
    .filter(file => file.endsWith(".ts") && spec.residue.test(readFileSync(join(tree, "apps/bot/src", file), "utf8")));

  assert.deepEqual(residue, []);

  return { tree, before, after };
}

test("removing the guild crafts cartridge directory and its registrations keeps the rest of the bot compiling, passing architecture checks, and building its retained catalogs", t => {
  const { tree, after } = verifyCartridgeRemoval(t, GUILD_CRAFTS_REMOVAL);
  const architecture = runArchitectureCheck(tree);

  assert.deepEqual(architecture.violations, []);
  assert.equal(architecture.ok, true);
  assert.deepEqual(after.retainedDescriptionsWithRemovedTool, []);
  assert.deepEqual(after.retainedReadSkillWithResidue, []);

  const spineFiles = [
    "apps/bot/src/agent-tools.ts",
    "apps/bot/src/agent-definitions.ts",
    "apps/bot/src/agent-tool-registry.ts",
    "apps/bot/src/bot-progress.ts",
    "apps/bot/src/card-composer.ts",
    "apps/bot/src/cartridges.ts",
    "apps/bot/src/cartridges-runtime.ts",
  ];

  const spineResidue = spineFiles.filter(file =>
    /guild_crafts|create_work_order|guild_work_orders|recipe_materials|guild-crafts|work-orders|recipe-materials|guildCrafts|workOrder|recipeMaterials|agent-crafts|agent-work-orders/u.test(readFileSync(join(tree, file), "utf8")),
  );

  assert.deepEqual(spineResidue, []);
});

test("removing the member gear cartridge directory and its registry entries keeps the rest of the bot", t => {
  verifyCartridgeRemoval(t, MEMBER_GEAR_REMOVAL);
});

test("removing the auction house cartridge keeps the rest of the bot compiling, passing architecture checks, and building retained catalogs", t => {
  const { tree, after } = verifyCartridgeRemoval(t, AUCTION_HOUSE_REMOVAL);
  const arch = runArchitectureCheck(tree);

  assert.deepEqual(arch.violations, []);
  assert.equal(arch.ok, true);
  assert.deepEqual(after.retainedDescriptionsWithRemovedTool, []);
  assert.deepEqual(after.retainedReadSkillWithResidue, []);

  const spineFiles = [
    "apps/bot/src/agent-tools.ts",
    "apps/bot/src/agent-definitions.ts",
    "apps/bot/src/agent-tool-registry.ts",
    "apps/bot/src/bot-progress.ts",
    "apps/bot/src/card-composer.ts",
    "apps/bot/src/cartridges.ts",
    "apps/bot/src/cartridges-runtime.ts",
  ];

  const spineResidue = spineFiles.filter(file =>
    /ah_price|craft_cost|craft_profit|auction-house|auctionHouse|AuctionHouse/u.test(readFileSync(join(tree, file), "utf8")),
  );

  assert.deepEqual(spineResidue, []);
  assert.equal(
    /cartridges\/auction-house|auctionHouse|AuctionHouse/u.test(readFileSync(join(tree, "apps/bot/src/operation-layer.ts"), "utf8")),
    false,
  );
});

test("removing the Warcraft Logs cartridge directory and its registrations keeps the rest of the bot compiling, passing architecture checks, and building its retained catalogs", t => {
  const { tree } = verifyCartridgeRemoval(t, WARCRAFT_LOGS_REMOVAL);
  const architecture = runArchitectureCheck(tree);

  assert.deepEqual(architecture.violations, []);
  assert.equal(architecture.ok, true);
});

test("removing the loot-gear cartridge directory and its registrations keeps the rest of the bot compiling, passing architecture checks, and building its retained catalogs", t => {
  const { tree, after } = verifyCartridgeRemoval(t, LOOT_GEAR_REMOVAL);
  const architecture = runArchitectureCheck(tree);

  assert.deepEqual(architecture.violations, []);
  assert.equal(architecture.ok, true);
  assert.deepEqual(after.retainedDescriptionsWithRemovedTool, []);
  assert.deepEqual(after.retainedReadSkillWithResidue, []);

  const spineFiles = [
    "apps/bot/src/agent-tools.ts",
    "apps/bot/src/agent-definitions.ts",
    "apps/bot/src/agent-tool-registry.ts",
    "apps/bot/src/bot-progress.ts",
    "apps/bot/src/card-composer.ts",
    "apps/bot/src/cartridges.ts",
    "apps/bot/src/cartridges-runtime.ts",
  ];

  const spineResidue = spineFiles.filter(file =>
    /loot-gear|lootGear|record_loot_award|list_loot_items|review_loot_items|manage_legendary_chain|start_loot_season|manage_loot_addon|my_addon_uploads|manage_loot_incident|loot_incidents|legendary_chains|my_legendary|my_loot|loot_item|loot_standings|loot_history|prized_loot_list|loot_guide|loot_addon_downloads|bis_list|my_attendance|my_loot_incidents/u.test(readFileSync(join(tree, file), "utf8")),
  );

  assert.deepEqual(spineResidue, []);
});

test("emptying retained runtime tool groups fails the removal surface check", t => {
  const tree = reducedTree(t, MEMBER_GEAR_REMOVAL.cartridgeDir, MEMBER_GEAR_REMOVAL.registrations);
  const toolsPath = join(tree, "apps/bot/src/agent-tools.ts");
  const original = readFileSync(toolsPath, "utf8");

  writeFileSync(
    toolsPath,
    original.replace(
      "  group => group.name,\n);",
      "  group => group.name,\n).map(group => ({ ...group, tools: () => [] }));",
    ),
  );

  const before = surface(ROOT, MEMBER_GEAR_REMOVAL);
  const mutated = surface(tree, MEMBER_GEAR_REMOVAL);

  assert.deepEqual(mutated.runtimeMember, []);
  assert.deepEqual(mutated.runtimeOfficer, []);
  assert.throws(() => assertCartridgeRemovalSurface(before, mutated, MEMBER_GEAR_REMOVAL));
});

test("removal surface verification supports officer-only cartridges", () => {
  const memberRead = { access: "read", who: "member", where: "anywhere", private: true } as const;
  const officerRead = { access: "read", who: "officer", where: "officers", private: true } as const;

  const before: CartridgeRemovalSurface = {
    groups: ["guild-crafts", "officer-audit"],
    member: ["guild_crafts"],
    officer: ["guild_crafts", "officer_audit"],
    runtimeMember: ["guild_crafts"],
    runtimeOfficer: ["guild_crafts", "officer_audit"],
    access: [["guild_crafts", memberRead], ["officer_audit", officerRead]],
    progress: { guild_crafts: "Checking who can craft what.", officer_audit: "Checking officer audit." },
    skills: ["guild-crafts", "officer-audit"],
    skillRefs: [
      { name: "guild-crafts", tools: ["guild_crafts"], uses: [] },
      { name: "officer-audit", tools: ["officer_audit"], uses: ["guild_crafts"] },
    ],
    promptHasResidue: true,
    promptMentionsRemovedTool: true,
  };

  const after: CartridgeRemovalSurface = {
    groups: ["guild-crafts"],
    member: ["guild_crafts"],
    officer: ["guild_crafts"],
    runtimeMember: ["guild_crafts"],
    runtimeOfficer: ["guild_crafts"],
    access: [["guild_crafts", memberRead]],
    progress: { guild_crafts: "Checking who can craft what.", officer_audit: null },
    skills: ["guild-crafts"],
    skillRefs: [
      { name: "guild-crafts", tools: ["guild_crafts"], uses: [] },
    ],
    promptHasResidue: false,
    promptMentionsRemovedTool: false,
  };

  assertCartridgeRemovalSurface(before, after, { id: "officer-audit", tools: ["officer_audit"], skill: "officer-audit" });
  assert.throws(() => assertCartridgeRemovalSurface(before, { ...after, runtimeOfficer: ["guild_crafts", "officer_audit"] }, { id: "officer-audit", tools: ["officer_audit"], skill: "officer-audit" }));
  assert.throws(
    () => assertCartridgeRemovalSurface(before, { ...after, skillRefs: [{ name: "guild-crafts", tools: ["guild_crafts"], uses: ["officer_audit"] }] }, { id: "officer-audit", tools: ["officer_audit"], skill: "officer-audit" }),
    /retained skill guild-crafts references unknown tool officer_audit/u,
  );
  assert.throws(
    () => assertCartridgeRemovalSurface(before, { ...after, promptMentionsRemovedTool: true }, { id: "officer-audit", tools: ["officer_audit"], skill: "officer-audit" }),
    /retained prompt rules still mention removed tools: officer_audit/u,
  );
});

test("a removal that leaves the runtime registration fails the type check", t => {
  const tree = reducedTree(
    t,
    MEMBER_GEAR_REMOVAL.cartridgeDir,
    MEMBER_GEAR_REMOVAL.registrations.filter(entry => !entry.file.endsWith("cartridges-runtime.ts")),
  );

  const checked = typecheck(tree);

  assert.notEqual(checked.status, 0);
  assert.match(checked.stdout, /cartridges-runtime\.ts.*TS2307.*cartridges\/member-gear\/runtime\.ts/u);
});

test("a removal that leaves the declarative registration fails the type check", t => {
  const tree = reducedTree(
    t,
    MEMBER_GEAR_REMOVAL.cartridgeDir,
    MEMBER_GEAR_REMOVAL.registrations.filter(entry => !entry.file.endsWith("cartridges.ts")),
  );

  const checked = typecheck(tree);

  assert.notEqual(checked.status, 0);
  assert.match(checked.stdout, /cartridges\.ts.*TS2307.*cartridges\/member-gear\/definition\.ts/u);
});

test("planting a stale import in a retained bot module fails the removal type check", t => {
  const tree = reducedTree(t, MEMBER_GEAR_REMOVAL.cartridgeDir, MEMBER_GEAR_REMOVAL.registrations);
  const retained = join(tree, "apps/bot/src/agent-tools.ts");
  writeFileSync(retained, `import { memberGearTool } from "./cartridges/member-gear/runtime.ts";\n${readFileSync(retained, "utf8")}`);

  const checked = typecheck(tree);

  assert.notEqual(checked.status, 0);
  assert.match(checked.stdout, /agent-tools\.ts.*TS2307.*cartridges\/member-gear\/runtime\.ts/u);
});

test("planting a stale access entry in the legacy registry fails offline discovery", t => {
  const tree = reducedTree(t, MEMBER_GEAR_REMOVAL.cartridgeDir, MEMBER_GEAR_REMOVAL.registrations);
  const registryPath = join(tree, "apps/bot/src/agent-tool-registry.ts");
  const original = readFileSync(registryPath, "utf8");
  writeFileSync(registryPath, original.replace("  guild_professions: privateRead,\n", "  guild_professions: privateRead,\n  member_gear: privateRead,\n"));

  const run = probe(tree, MEMBER_GEAR_REMOVAL);

  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /Missing offline agent tool definitions: member_gear/u);
});
