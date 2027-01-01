import assert from "node:assert/strict";
import { test } from "node:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type { BenchInput, BenchOutcome, Incident, IncidentInput, RecordOutcome, ResolveOutcome } from "../src/stores/loot-records-store.ts";
import type { LootItem } from "../src/stores/qm-items-store.ts";
import type { lootItems, MapItemSeasonOutcome, mapItemSeason, reviewLootItems } from "../src/domain/quartermaster.ts";
import type { TrialReviewAccess } from "../src/stores/trial-store.ts";
import { KNOWN_DUTIES } from "@tiger/core/duties";
import type { SetRankOutcome } from "../src/stores/membership-store.ts";
import { authenticateAddonDevice, issueLinkCode, redeemLinkCode, storeAddonEvents } from "../src/domain/addon-sync.ts";
import { settle } from "../src/domain/addon-settlement.ts";
import type { CrewSlug } from "@tiger/core/crews";
import { wrapBenchDb } from "./bench-db-fixture.ts";
import type { D1Database } from "@tiger/core/d1-types";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { officerActions, officerMembersAccess, officerRecordsAccess } from "../src/agent-parity-officer.ts";
import { officerLootAccess, officerLootAddonAccess, officerLootIncidentsAccess } from "../src/cartridges/loot-gear/runtime.ts";
import { AGENT_TOOLS } from "../src/agent-tool-registry.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import type { Call } from "../src/capabilities/tool-call.ts";
import { chatTool, type ChatContract } from "../src/capabilities/chat-tool.ts";
import { InvalidInput, type Capability, type FailureOf, type Stop } from "../src/capabilities/contract.ts";
import { LegendaryOfficer, manageLegendaryChainAction, type LegendaryOfficerJobs } from "../src/capabilities/legendary.ts";
import {
  markBenchAction,
  OfficerBench,
  type OfficerBenchJobs,
} from "../src/capabilities/officer-records.ts";
import {
  lootIncidentsAction,
  manageLootIncidentAction,
  OfficerIncidentCall,
  OfficerIncidentReads,
  OfficerIncidentWrites,
  type OfficerIncidentReadJobs,
  type OfficerIncidentWriteJobs,
} from "../src/capabilities/officer-loot-incidents.ts";
import {
  listLootItemsAction, LootAward, LootItemReads, LootItemReview, LootSeason, recordLootAwardAction, REVIEW_LOOT_ITEMS_INVALID_MESSAGE,
  reviewLootItemsAction, startLootSeasonAction,
  type LootAwardJobs, type LootItemReadJobs, type LootItemReviewJobs, type LootSeasonJobs, type PrizedChange, type SaveAwardInput, type SeasonStarted,
} from "../src/capabilities/officer-loot.ts";
import {
  LootAddon, manageLootAddonAction,
  type LinkCodeIssue, type LootAddonJobs,
} from "../src/capabilities/officer-loot-addon.ts";
import {
  MemberCrew, MemberRank, openTrialReviewAction, setMemberCrewAction, setMemberRankAction, TrialReview,
  type CrewResult, type MemberCrewJobs, type MemberRankJobs, type RankChange, type RankTarget, type SaveRankInput, type TrialReviewJobs,
} from "../src/capabilities/officer-members.ts";
import type { CommandContext, CommandInput } from "../src/command-context.ts";
import { routeCommand } from "../src/command-routes.ts";
import { itemRef } from "../src/loot-items-ops.ts";
import { BENCH_RECOUNTED, BENCH_REFUSALS, handleLootRecordsCommand } from "../src/loot-records-commands.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import type { BotOperation } from "../src/operation-layer.ts";
import { run as runTestEffect, type WithDb, runCapability as run, runCapabilityIn as runIn, runPure, runFake } from "./run-effect.ts";
import { effectTools } from "./bound-tools.ts";
import { unreadDiscord } from "./unread-discord.ts";

const NOW = "2026-12-15T12:00:00.000Z";

const GM = "300000000000000001";

const MEMBER = "300000000000000002";

const DENIED = JSON.stringify({ error: "Only current officers and the GM can do this. Nothing was changed." });

type ItemFilter = Parameters<typeof lootItems>[0];

type Reviews = Parameters<typeof reviewLootItems>[1];

type MapInput = { readonly refs: Parameters<typeof mapItemSeason>[1]["refs"]; readonly season: string; readonly callKey: string };

type ListFilter = Parameters<OfficerIncidentReadJobs["list"]>[0];

const unexpected = (): never => assert.fail("unexpected job");

function ask<C extends ChatContract, R, E extends FailureOf<C> | Stop>(action: Capability<C, R, E>) {
  return (services: Context.Context<Exclude<R, BotOperation>> | ((call: Call) => Context.Context<Exclude<R, BotOperation>>), args: Schema.Json, id = "call-1") =>
    runFake(chatTool(action, services).run(JSON.stringify(args), { id }));
}

function officerServices<R, Jobs>(key: Context.Key<R, Jobs>, blocked: Jobs) {
  return (overrides: Partial<Jobs> = {}) => Context.make(key, {
    ...blocked,
    officer: () => Effect.succeed(true),
    ...overrides,
  });
}

const blockedAwardJobs: LootAwardJobs = {
  officer: unexpected,
  callKey: unexpected,
  raid: unexpected,
  save: unexpected,
};

const blockedAward = Context.make(LootAward, blockedAwardJobs);

const awardServices = officerServices(LootAward, blockedAwardJobs);

const askAward = ask(recordLootAwardAction);

const blockedLootReadJobs: LootItemReadJobs = {
  officer: unexpected,
  lootItems: unexpected,
  seasons: unexpected,
  words: {
    itemLine: unexpected,
    seasonNames: unexpected,
  },
};

const blockedLootReads = Context.make(LootItemReads, blockedLootReadJobs);

const lootReadServices = officerServices(LootItemReads, blockedLootReadJobs);

const askLootList = ask(listLootItemsAction);

const blockedSeasonJobs: LootSeasonJobs = {
  officer: unexpected,
  seed: unexpected,
  start: unexpected,
  reprint: unexpected,
};

const blockedSeason = Context.make(LootSeason, blockedSeasonJobs);

const seasonServices = officerServices(LootSeason, blockedSeasonJobs);

const askSeason = ask(startLootSeasonAction);

const AWARD_INVALID = JSON.stringify({ error: "Give the raid id, the member's Discord id, the item, the boss and a one-line reason. Nothing was changed." });

const LIST_INVALID = JSON.stringify({ error: "Give filter unreviewed, prized, ordinary, all or needsSeason, and an optional raid id. Nothing was read." });

const SEASON_INVALID = JSON.stringify({ error: "Give confirm true after the officer said yes, and optionally a season name, or give only show. Nothing was started." });

const blockedReviewJobs: LootItemReviewJobs = {
  officer: unexpected,
  callKey: unexpected,
  setPrized: unexpected,
  lootItems: unexpected,
  prizedRevision: unexpected,
  checkSeasonRefs: unexpected,
  reviewLootItems: unexpected,
  mapItemSeason: unexpected,
  seasons: unexpected,
  words: {
    itemRef: unexpected,
    prizedSaved: unexpected,
    ambiguousItem: unexpected,
    mapReply: unexpected,
    mapRefusals: { not_authorized: "", no_season: "" },
  },
  settle: unexpected,
};

const blockedReview = Context.make(LootItemReview, blockedReviewJobs);

const reviewServices = (overrides: Partial<LootItemReviewJobs> = {}) => Context.make(LootItemReview, {
  ...blockedReviewJobs,
  officer: () => Effect.succeed(true),
  callKey: () => Effect.succeed("k"),
  ...overrides,
});

const askReview = ask(reviewLootItemsAction);

const blockedLegendaryJobs: LegendaryOfficerJobs = {
  officer: unexpected,
  callKey: unexpected,
  legendary: { officer: unexpected, notify: unexpected },
};

const blockedLegendary = Context.make(LegendaryOfficer, blockedLegendaryJobs);

const legendaryServices = officerServices(LegendaryOfficer, blockedLegendaryJobs);

const askLegendary = ask(manageLegendaryChainAction);

const REVIEW_INVALID = JSON.stringify({ error: REVIEW_LOOT_ITEMS_INVALID_MESSAGE });

const INCIDENT_ACTION_INVALID = JSON.stringify({ error: "Give action record or resolve. Nothing was changed." });

const INCIDENT_RECORD_INVALID = JSON.stringify({ error: "Give what happened and the award copy or the item; kind, raid, fromMemberId and toMemberId are optional. Nothing was recorded." });

const INCIDENT_RESOLVE_INVALID = JSON.stringify({ error: "Give the incident id and the resolution. Nothing was changed." });

const INCIDENTS_INVALID = JSON.stringify({ error: "Give show open, all or copies and an optional raid id. Nothing was read." });

const BENCH_INVALID = JSON.stringify({ error: "Give the raid id and the member's Discord id; fromMinute, toMinute and remove are optional. Nothing was changed." });

const blockedIncidentWriteJobs: OfficerIncidentWriteJobs = {
  officer: unexpected,
  record: unexpected,
  resolve: unexpected,
  incidentLine: unexpected,
  refusals: { not_authorized: "", invalid: "", missing_raid: "", unknown_member: "", unknown_copy: "" },
};

const blockedIncidentReadJobs: OfficerIncidentReadJobs = {
  officer: unexpected,
  recentCopies: unexpected,
  list: unexpected,
  incidentLine: unexpected,
  copyLine: unexpected,
  notAuthorized: "",
};

const blockedBenchJobs: OfficerBenchJobs = {
  officer: unexpected,
  markBench: unexpected,
  removeAndRecount: unexpected,
  benchLine: unexpected,
  refusals: { not_authorized: "", missing_raid: "", invalid: "", unknown_member: "", not_marked: "" },
  recount: unexpected,
  recounted: "",
};

const blockedIncidentWrites = Context.make(OfficerIncidentWrites, blockedIncidentWriteJobs).pipe(
  Context.add(OfficerIncidentCall, { callKey: unexpected }),
);

const blockedIncidentReads = Context.make(OfficerIncidentReads, blockedIncidentReadJobs);

const blockedBench = Context.make(OfficerBench, blockedBenchJobs);

const incidentWriteServices = (
  overrides: Partial<OfficerIncidentWriteJobs> = {},
  callKey: () => Effect.Effect<string> = unexpected,
) => Context.make(OfficerIncidentWrites, {
  ...blockedIncidentWriteJobs,
  officer: () => Effect.succeed(true),
  ...overrides,
}).pipe(Context.add(OfficerIncidentCall, { callKey }));

const incidentReadServices = officerServices(OfficerIncidentReads, blockedIncidentReadJobs);

const benchServices = officerServices(OfficerBench, blockedBenchJobs);

const askIncidentWrite = ask(manageLootIncidentAction);

const askIncidentRead = ask(lootIncidentsAction);

const askBench = ask(markBenchAction);

const RANK_INVALID = JSON.stringify({ error: "Give the member's Discord id and one rank. Nothing was changed." });

const CREW_INVALID = JSON.stringify({ error: "Give the member's Discord id and onyx, amber or none. Nothing was changed." });

const TRIAL_INVALID = JSON.stringify({ error: "Give the trial member's Discord id. Nothing was changed." });

const ADDON_ACTION_INVALID = JSON.stringify({ error: "Give action link, unlink or held. Nothing was changed." });

const ADDON_LINK_INVALID = JSON.stringify({ error: "Give no other arguments for link. Nothing was changed." });

const ADDON_UNLINK_INVALID = JSON.stringify({ error: "Give no other arguments for unlink. Nothing was changed." });

const ADDON_HELD_INVALID = JSON.stringify({ error: "Give no argument to list your held events, or raid (the raid id) to put them in that raid, with uploader (the code from the list) when two uploaders have held events. Nothing was changed." });

const blockedRankJobs: MemberRankJobs = {
  officer: unexpected,
  callKey: unexpected,
  setRank: unexpected,
  roster: { target: unexpected, caller: unexpected, main: unexpected },
  labels: { rank: unexpected, duty: unexpected, code: unexpected, plain: unexpected },
  announce: unexpected,
};

const blockedCrewJobs: MemberCrewJobs = {
  officer: unexpected,
  callKey: unexpected,
  setCrew: unexpected,
};

const blockedTrialJobs: TrialReviewJobs = {
  officer: unexpected,
  openTrialReview: unexpected,
};

const blockedAddonJobs: LootAddonJobs = {
  officer: unexpected,
  callKey: unexpected,
  issueCode: unexpected,
  sendCode: unexpected,
  revoke: unexpected,
  unlinked: unexpected,
  held: unexpected,
  heldRaid: unexpected,
  moveHeld: unexpected,
};

const blockedRank = Context.make(MemberRank, blockedRankJobs);

const blockedCrew = Context.make(MemberCrew, blockedCrewJobs);

const blockedTrial = Context.make(TrialReview, blockedTrialJobs);

const blockedAddon = Context.make(LootAddon, blockedAddonJobs);

const rankServices = officerServices(MemberRank, blockedRankJobs);

const crewServices = officerServices(MemberCrew, blockedCrewJobs);

const trialServices = officerServices(TrialReview, blockedTrialJobs);

const addonServices = officerServices(LootAddon, blockedAddonJobs);

const askRank = ask(setMemberRankAction);

const askCrew = ask(setMemberCrewAction);

const askTrial = ask(openTrialReviewAction);

const askAddon = ask(manageLootAddonAction);

const item = (fields: Partial<LootItem> = {}): LootItem => ({ id: 1, item_id: 7001, name: "Fixture Blade", quality: 5, status: "unreviewed", season_id: null, first_raid_id: 3, first_boss: "Anetheron", first_seen_at: null, ...fields });

const incident: Incident = {
  id: 4, kind: "other", raidId: 3, itemName: "Fixture Blade", slotKey: null, dropId: null, fromMemberId: null, fromName: null, toMemberId: null, toName: null, summary: "It happened.",
  source: "officer", recordedBy: GM, recordedAt: NOW, resolution: null, resolvedBy: null, resolvedAt: null,
};

test("start_loot_season gives show priority over confirm, and draws no seed for a reprint", async () => {
  const shows: string[] = [];

  const services = seasonServices({ reprint: show => Effect.sync(() => {
    shows.push(show);

    return "Opening order";
  }) });

  assert.equal(await askSeason(services, { confirm: true, name: "Season 2", show: "prized" }), JSON.stringify({ outcome: "shown", message: "Opening order" }));
  assert.equal(await askSeason(services, { show: "explainer" }), JSON.stringify({ outcome: "shown", message: "Opening order" }));
  assert.deepEqual(shows, ["prized", "explainer"]);
});

test("start_loot_season refuses at the handler to start without a confirmation", async () => {
  const unconfirmed = await runFake(startLootSeasonAction.handler({ name: "Season 2" }).pipe(Effect.provideContext(seasonServices()), Effect.flip));

  assert.deepEqual(unconfirmed, { error: JSON.parse(SEASON_INVALID).error });
});

test("the twelve tools keep their names, descriptions, parameters and order, and take their access from the registry", () => {
  const allOfficerActions = [
    recordLootAwardAction,
    listLootItemsAction,
    reviewLootItemsAction,
    manageLegendaryChainAction,
    startLootSeasonAction,
    ...officerActions.slice(0, 3),
    manageLootAddonAction,
    manageLootIncidentAction,
    lootIncidentsAction,
    ...officerActions.slice(3),
  ] as const;

  const tools = allOfficerActions.map(action => {
    switch (action.contract.name) {
      case "record_loot_award": return chatTool(recordLootAwardAction, blockedAward);
      case "list_loot_items": return chatTool(listLootItemsAction, blockedLootReads);
      case "review_loot_items": return chatTool(reviewLootItemsAction, blockedReview);
      case "manage_legendary_chain": return chatTool(manageLegendaryChainAction, blockedLegendary);
      case "start_loot_season": return chatTool(startLootSeasonAction, blockedSeason);
      case "set_member_rank": return chatTool(setMemberRankAction, blockedRank);
      case "set_member_crew": return chatTool(setMemberCrewAction, blockedCrew);
      case "open_trial_review": return chatTool(openTrialReviewAction, blockedTrial);
      case "manage_loot_addon": return chatTool(manageLootAddonAction, blockedAddon);
      case "manage_loot_incident": return chatTool(manageLootIncidentAction, blockedIncidentWrites);
      case "loot_incidents": return chatTool(lootIncidentsAction, blockedIncidentReads);
      case "mark_bench": return chatTool(markBenchAction, blockedBench);
    }
  });

  const definitions = tools.map(tool => tool.definition);
  const names = definitions.map(definition => definition.function.name);

  assert.deepEqual(names, ["record_loot_award", "list_loot_items", "review_loot_items", "manage_legendary_chain", "start_loot_season", "set_member_rank", "set_member_crew", "open_trial_review", "manage_loot_addon", "manage_loot_incident", "loot_incidents", "mark_bench"]);
  assert.ok(definitions.every(definition => definition.type === "function"));
  assert.ok(tools.every(tool => tool.access === undefined));

  assert.deepEqual(recordLootAwardAction.contract.access, { access: "write", who: "loot_officer", where: "anywhere", private: true, confirmation: true });
  assert.deepEqual(recordLootAwardAction.contract.annotations, { readOnly: false });

  assert.deepEqual(listLootItemsAction.contract.access, { access: "read", who: "officer", where: "officers", private: true });
  assert.deepEqual(listLootItemsAction.contract.annotations, { readOnly: true });

  assert.partialDeepStrictEqual(startLootSeasonAction.contract.access, { access: "write", who: "officer", where: "anywhere", private: true });
  assert.deepEqual(startLootSeasonAction.contract.annotations, { readOnly: false });

  for (const [contract, where] of [[setMemberRankAction.contract, "anywhere"], [setMemberCrewAction.contract, "anywhere"], [openTrialReviewAction.contract, "officers"], [manageLootAddonAction.contract, "officers"]] as const) {
    assert.partialDeepStrictEqual(contract.access, { access: "write", who: "officer", where, private: true }, contract.name);
    assert.deepEqual(contract.annotations, { readOnly: false }, contract.name);
  }

  const reviewDefinition = definitions.find(definition => definition.function.name === "review_loot_items");

  assert.match(reviewDefinition?.function.description ?? "", /an award that waited for the season books at once, in the saved order, unless that season is closed: then it goes to the officers as a conflict/u);
  const parameters = reviewDefinition?.function.parameters;

  assert.ok(parameters !== undefined && parameters !== null && "type" in parameters && parameters.type === "object");
  assert.equal("anyOf" in parameters, false);
  assert.equal("oneOf" in parameters, false);
  assert.equal("required" in parameters, false);
  assert.equal("additionalProperties" in parameters && parameters.additionalProperties, false);

  assert.deepEqual(manageLootIncidentAction.contract.access, { access: "write", who: "officer", where: "officers", private: true });
  assert.deepEqual(manageLootIncidentAction.contract.annotations, { readOnly: false });

  assert.deepEqual(lootIncidentsAction.contract.access, { access: "read", who: "officer", where: "officers", private: true });
  assert.deepEqual(lootIncidentsAction.contract.annotations, { readOnly: true });

  assert.deepEqual(markBenchAction.contract.access, { access: "write", who: "officer", where: "officers", private: true });
  assert.deepEqual(markBenchAction.contract.annotations, { readOnly: false });

  for (const { contract } of allOfficerActions) assert.deepEqual(contract.access, AGENT_TOOLS[contract.name], contract.name);
  assert.deepEqual([AGENT_TOOLS.list_loot_items.who, AGENT_TOOLS.loot_incidents.who, AGENT_TOOLS.record_loot_award.who], ["officer", "officer", "loot_officer"]);
});

test("every officer tool refuses a caller who is not a serving officer before it reads anything else", async () => {
  const deniedAward = awardServices({ officer: () => Effect.succeed(false) });
  const deniedLootReads = lootReadServices({ officer: () => Effect.succeed(false) });
  const deniedReview = reviewServices({ officer: () => Effect.succeed(false) });
  const deniedSeason = seasonServices({ officer: () => Effect.succeed(false) });

  assert.equal(await askAward(deniedAward, { raid: 1, memberId: MEMBER, item: "x", boss: "y", reason: "z" }), DENIED);
  assert.equal(await askLootList(deniedLootReads, {}), DENIED);
  assert.equal(await askReview(deniedReview, { item: "x" }), DENIED);
  assert.equal(await askReview(deniedReview, { item: "x", list: "remove" }), DENIED);
  assert.equal(await askReview(deniedReview, { prized: ["x"] }), DENIED);
  assert.equal(await askReview(deniedReview, { season: { name: "Season 2", allNeedingSeason: true } }), DENIED);
  assert.equal(await askReview(deniedReview, {}), DENIED);
  const deniedLegendary = legendaryServices({ officer: () => Effect.succeed(false) });

  assert.equal(await askLegendary(deniedLegendary, { action: "check" }), DENIED);
  assert.equal(await askLegendary(deniedLegendary, { action: "invite", memberId: MEMBER, reason: "Synthetic invite" }), DENIED);
  assert.equal(await askSeason(deniedSeason, { confirm: true }), DENIED);
  assert.equal(await askSeason(deniedSeason, { show: "prized" }), DENIED);
  const deniedRank = rankServices({ officer: () => Effect.succeed(false) });
  const deniedCrew = crewServices({ officer: () => Effect.succeed(false) });
  const deniedTrial = trialServices({ officer: () => Effect.succeed(false) });
  const deniedAddon = addonServices({ officer: () => Effect.succeed(false) });

  assert.equal(await askRank(deniedRank, { memberId: MEMBER, rank: "trial" }), DENIED);
  assert.equal(await askCrew(deniedCrew, { memberId: MEMBER, crew: "onyx" }), DENIED);
  assert.equal(await askTrial(deniedTrial, { memberId: MEMBER }), DENIED);
  assert.equal(await askAddon(deniedAddon, { action: "link" }), DENIED);
  assert.equal(await askAddon(deniedAddon, { action: "unlink" }), DENIED);
  assert.equal(await askAddon(deniedAddon, { action: "held" }), DENIED);
  const deniedIncidentWrites = incidentWriteServices({ officer: () => Effect.succeed(false) });
  const deniedIncidentReads = incidentReadServices({ officer: () => Effect.succeed(false) });
  const deniedBench = benchServices({ officer: () => Effect.succeed(false) });

  assert.equal(await runFake(chatTool(manageLootIncidentAction, deniedIncidentWrites).run('{"action":"record","summary":"x","__proto__":{}}')), DENIED);
  assert.equal(await askIncidentWrite(deniedIncidentWrites, { action: "record", summary: "x", item: "y" }), DENIED);
  assert.equal(await askIncidentWrite(deniedIncidentWrites, { action: "resolve", id: 1, resolution: "x" }), DENIED);
  assert.equal(await askIncidentRead(deniedIncidentReads, {}), DENIED);
  assert.equal(await askIncidentRead(deniedIncidentReads, { show: "copies" }), DENIED);
  assert.equal(await askBench(deniedBench, { raid: 1, memberId: MEMBER }), DENIED);
});

test("officer rank and award inputs count Unicode code points after trimming", () => {
  const rank = Schema.decodeUnknownSync(setMemberRankAction.contract.input);
  const award = Schema.decodeUnknownSync(recordLootAwardAction.contract.input);
  const member = { memberId: MEMBER, rank: "trial" };
  const item = { memberId: MEMBER, raid: 1, boss: "Moroes", reason: "Won the roll" };

  assert.equal(rank({ ...member, characterName: " A🌙B " }).characterName, "A🌙B");
  assert.throws(() => rank({ ...member, characterName: " A🌙 " }), { name: "SchemaError" });
  assert.equal(award({ ...item, item: ` ${"🌙".repeat(100)} ` }).item, "🌙".repeat(100));
  assert.throws(() => award({ ...item, item: "🌙".repeat(101) }), { name: "SchemaError" });
});

test("a bad argument is refused with the words of its tool, before the officer check", async () => {
  const awardTool = chatTool(recordLootAwardAction, blockedAward);
  const validAward = { raid: 1, memberId: MEMBER, item: "x", boss: "y", reason: "z" };

  for (const raw of [
    "{", "null", "[]", "123", "{}",
    JSON.stringify({ ...validAward, raid: 0 }),
    JSON.stringify({ ...validAward, raid: 1.5 }),
    JSON.stringify({ ...validAward, raid: 1_000_000_000 }),
    `{"raid":1e400,"memberId":"${MEMBER}","item":"x","boss":"y","reason":"z"}`,
    JSON.stringify({ ...validAward, memberId: "123" }),
    JSON.stringify({ ...validAward, item: "   " }),
    JSON.stringify({ ...validAward, item: "a".repeat(101) }),
    JSON.stringify({ ...validAward, boss: "   " }),
    JSON.stringify({ ...validAward, boss: "b".repeat(101) }),
    JSON.stringify({ ...validAward, reason: "   " }),
    JSON.stringify({ ...validAward, reason: "c".repeat(201) }),
    JSON.stringify({ ...validAward, secondCopy: "yes" }),
    JSON.stringify({ ...validAward, extra: 1 }),
  ]) {
    assert.equal(await runFake(awardTool.run(raw)), AWARD_INVALID, raw);
  }

  const invalidAward = await run(recordLootAwardAction, {}, blockedAward);

  assert.ok(Result.isFailure(invalidAward) && invalidAward.failure instanceof InvalidInput);

  const listTool = chatTool(listLootItemsAction, blockedLootReads);

  for (const raw of ["{", "null", "[]", '{"filter":"closed"}', '{"raid":0}', '{"raid":1.5}', '{"raid":1000000000}', '{"raid":1e400}', '{"extra":1}']) {
    assert.equal(await runFake(listTool.run(raw)), LIST_INVALID, raw);
  }

  const invalidList = await run(listLootItemsAction, { filter: "closed" }, blockedLootReads);

  assert.ok(Result.isFailure(invalidList) && invalidList.failure instanceof InvalidInput);

  const seasonTool = chatTool(startLootSeasonAction, blockedSeason);

  for (const raw of [
    "{", "null", "[]", "123", "{}",
    '{"name":"Season 2"}',
    '{"confirm":false}',
    '{"confirm":true,"name":"   "}',
    JSON.stringify({ confirm: true, name: "a".repeat(41) }),
    '{"show":"prized","name":"   "}',
    '{"show":"invalid"}',
    '{"confirm":true,"extra":1}',
  ]) {
    assert.equal(await runFake(seasonTool.run(raw)), SEASON_INVALID, raw);
  }

  const invalidSeason = await run(startLootSeasonAction, {}, blockedSeason);

  assert.ok(Result.isFailure(invalidSeason) && invalidSeason.failure instanceof InvalidInput);
  assert.equal(await askLegendary(blockedLegendary, { action: "swap" }), JSON.stringify({ error: "Give action publish, change, retire, invite, holder_void, non_receipt, writer_lost, transfer, transfer_impossible, check, import or activate. Nothing was changed." }));
  assert.equal(await askLegendary(blockedLegendary, { record: 1 }), JSON.stringify({ error: "Give action publish, change, retire, invite, holder_void, non_receipt, writer_lost, transfer, transfer_impossible, check, import or activate. Nothing was changed." }));
  assert.equal(await askLegendary(blockedLegendary, { action: "invite", memberId: MEMBER }), JSON.stringify({ error: "Give the Legendary action and its required details." }));
  const rankTool = chatTool(setMemberRankAction, blockedRank);

  for (const raw of [
    "{", "null", "[]", "123", "{}",
    JSON.stringify({ memberId: "123", rank: "trial" }),
    JSON.stringify({ memberId: MEMBER, rank: "gm" }),
    JSON.stringify({ memberId: MEMBER, rank: "trial", founding: "yes" }),
    JSON.stringify({ memberId: MEMBER, rank: "trial", duties: ["   "] }),
    JSON.stringify({ memberId: MEMBER, rank: "trial", duties: ["a".repeat(41)] }),
    JSON.stringify({ memberId: MEMBER, rank: "trial", duties: Array.from({ length: 9 }, (_, index) => `d${index}`) }),
    JSON.stringify({ memberId: MEMBER, rank: "trial", characterName: "  ab  " }),
    JSON.stringify({ memberId: MEMBER, rank: "trial", characterName: "a".repeat(31) }),
    JSON.stringify({ memberId: MEMBER, rank: "trial", className: "  ab  " }),
    JSON.stringify({ memberId: MEMBER, rank: "trial", className: "a".repeat(21) }),
    JSON.stringify({ memberId: MEMBER, rank: "trial", raidRole: "dps" }),
    `{"memberId":"${MEMBER}","rank":"trial","extra":1e400}`,
    JSON.stringify({ memberId: MEMBER, rank: "trial", extra: 1 }),
  ]) {
    assert.equal(await runFake(rankTool.run(raw)), RANK_INVALID, raw);
  }

  const invalidRank = await run(setMemberRankAction, { memberId: MEMBER, rank: "gm" }, blockedRank);

  assert.ok(Result.isFailure(invalidRank) && invalidRank.failure instanceof InvalidInput);

  const crewTool = chatTool(setMemberCrewAction, blockedCrew);

  for (const raw of [
    "{", "null", "[]", "123", "{}",
    JSON.stringify({ memberId: "bad", crew: "onyx" }),
    JSON.stringify({ memberId: MEMBER, crew: "teal" }),
    JSON.stringify({ memberId: MEMBER, crew: "onyx", extra: 1 }),
  ]) {
    assert.equal(await runFake(crewTool.run(raw)), CREW_INVALID, raw);
  }

  const invalidCrew = await run(setMemberCrewAction, { memberId: MEMBER, crew: "teal" }, blockedCrew);

  assert.ok(Result.isFailure(invalidCrew) && invalidCrew.failure instanceof InvalidInput);

  const trialTool = chatTool(openTrialReviewAction, blockedTrial);

  for (const raw of [
    "{", "null", "[]", "123", "{}",
    JSON.stringify({ memberId: "bad" }),
    JSON.stringify({ memberId: MEMBER, extra: 1 }),
  ]) {
    assert.equal(await runFake(trialTool.run(raw)), TRIAL_INVALID, raw);
  }

  const invalidTrial = await run(openTrialReviewAction, { memberId: "bad" }, blockedTrial);

  assert.ok(Result.isFailure(invalidTrial) && invalidTrial.failure instanceof InvalidInput);

  const addonTool = chatTool(manageLootAddonAction, blockedAddon);

  for (const [raw, expected] of [
    ["{", ADDON_ACTION_INVALID],
    ["null", ADDON_ACTION_INVALID],
    ["[]", ADDON_ACTION_INVALID],
    ["123", ADDON_ACTION_INVALID],
    ["{}", ADDON_ACTION_INVALID],
    ['{"action":1}', ADDON_ACTION_INVALID],
    ['{"action":"fly"}', ADDON_ACTION_INVALID],
    ['{"action":"toString"}', ADDON_ACTION_INVALID],
    ['{"action":"__proto__"}', ADDON_ACTION_INVALID],
    ['{"action":"held","raid":1e400}', ADDON_ACTION_INVALID],
    ['{"action":"link","extra":true}', ADDON_LINK_INVALID],
    ['{"action":"link","raid":1}', ADDON_LINK_INVALID],
    ['{"action":"unlink","extra":1}', ADDON_UNLINK_INVALID],
    ['{"action":"unlink","uploader":"a"}', ADDON_UNLINK_INVALID],
    ['{"action":"held","raid":0}', ADDON_HELD_INVALID],
    ['{"action":"held","raid":1.5}', ADDON_HELD_INVALID],
    ['{"action":"held","raid":1000000000}', ADDON_HELD_INVALID],
    [JSON.stringify({ action: "held", uploader: "a".repeat(65) }), ADDON_HELD_INVALID],
    ['{"action":"held","extra":1}', ADDON_HELD_INVALID],
  ] as const) {
    assert.equal(await runFake(addonTool.run(raw)), expected, raw);
  }

  const addonChat = manageLootAddonAction.contract.chat;

  assert.ok(Predicate.isFunction(addonChat.invalid));
  assert.equal(JSON.stringify({ error: addonChat.invalid(Object.create({ action: "link" })) }), ADDON_ACTION_INVALID);
  assert.equal(JSON.stringify({ error: addonChat.invalid(Object.assign(Object.create(null), { action: "link" })) }), ADDON_LINK_INVALID);

  for (const invalid of [{}, { action: "link", raid: 1 }, { action: "unlink", extra: 1 }, { action: "held", raid: 0 }] as const) {
    const direct = await run(manageLootAddonAction, invalid, blockedAddon);

    assert.ok(Result.isFailure(direct) && direct.failure instanceof InvalidInput, JSON.stringify(invalid));
  }

  const manageTool = chatTool(manageLootIncidentAction, blockedIncidentWrites);

  for (const [raw, expected] of [
    ["{", INCIDENT_ACTION_INVALID],
    ["null", INCIDENT_ACTION_INVALID],
    ["[]", INCIDENT_ACTION_INVALID],
    ["123", INCIDENT_ACTION_INVALID],
    ["{}", INCIDENT_ACTION_INVALID],
    ['{"action":1}', INCIDENT_ACTION_INVALID],
    ['{"action":"fly"}', INCIDENT_ACTION_INVALID],
    ['{"action":"toString"}', INCIDENT_ACTION_INVALID],
    ['{"action":"__proto__"}', INCIDENT_ACTION_INVALID],
    ['{"action":"record","summary":1e400}', INCIDENT_ACTION_INVALID],
    ['{"action":"resolve","id":1e400,"resolution":"x"}', INCIDENT_ACTION_INVALID],
    ['{"action":"record"}', INCIDENT_RECORD_INVALID],
    ['{"action":"record","summary":"   "}', INCIDENT_RECORD_INVALID],
    ['{"action":"record","summary":"x","id":1}', INCIDENT_RECORD_INVALID],
    ['{"action":"record","summary":"x","extra":1}', INCIDENT_RECORD_INVALID],
    ['{"action":"record","__proto__":{}}', INCIDENT_RECORD_INVALID],
    ['{"action":"record","summary":"x","kind":"conflict"}', INCIDENT_RECORD_INVALID],
    ['{"action":"record","summary":"x","copy":"   "}', INCIDENT_RECORD_INVALID],
    [JSON.stringify({ action: "record", summary: "x", item: "a".repeat(101) }), INCIDENT_RECORD_INVALID],
    ['{"action":"record","summary":"x","raid":0}', INCIDENT_RECORD_INVALID],
    ['{"action":"record","summary":"x","raid":1000000000}', INCIDENT_RECORD_INVALID],
    ['{"action":"record","summary":"x","fromMemberId":"123"}', INCIDENT_RECORD_INVALID],
    ['{"action":"resolve"}', INCIDENT_RESOLVE_INVALID],
    ['{"action":"resolve","id":0,"resolution":"x"}', INCIDENT_RESOLVE_INVALID],
    ['{"action":"resolve","id":1.5,"resolution":"x"}', INCIDENT_RESOLVE_INVALID],
    ['{"action":"resolve","id":1,"resolution":"   "}', INCIDENT_RESOLVE_INVALID],
    ['{"action":"resolve","id":1,"resolution":"x","summary":"y"}', INCIDENT_RESOLVE_INVALID],
    ['{"action":"resolve","id":1,"resolution":"x","extra":1}', INCIDENT_RESOLVE_INVALID],
  ] as const) {
    assert.equal(await runFake(manageTool.run(raw)), expected, raw);
  }

  const manageChat = manageLootIncidentAction.contract.chat;

  assert.ok(Predicate.isFunction(manageChat.invalid));
  assert.equal(JSON.stringify({ error: manageChat.invalid(Object.create({ action: "record" })) }), INCIDENT_ACTION_INVALID);
  assert.equal(JSON.stringify({ error: manageChat.invalid(Object.assign(Object.create(null), { action: "record" })) }), INCIDENT_RECORD_INVALID);

  for (const invalid of [{}, { action: "record" }, { action: "record", summary: "x", id: 1 }, { action: "resolve", id: 1, resolution: "x", summary: "y" }] as const) {
    const direct = await run(manageLootIncidentAction, invalid, blockedIncidentWrites);

    assert.ok(Result.isFailure(direct) && direct.failure instanceof InvalidInput, JSON.stringify(invalid));
  }

  const incidentsTool = chatTool(lootIncidentsAction, blockedIncidentReads);

  for (const raw of ["{", "null", "[]", '{"show":"closed"}', '{"raid":0}', '{"raid":1.5}', '{"raid":1000000000}', '{"raid":1e400}', '{"extra":1}']) {
    assert.equal(await runFake(incidentsTool.run(raw)), INCIDENTS_INVALID, raw);
  }

  const invalidRead = await run(lootIncidentsAction, { show: "closed" }, blockedIncidentReads);

  assert.ok(Result.isFailure(invalidRead) && invalidRead.failure instanceof InvalidInput);

  const benchTool = chatTool(markBenchAction, blockedBench);

  for (const raw of [
    "{", "null", "[]", "{}", '{"raid":1}',
    `{"raid":0,"memberId":"${MEMBER}"}`,
    `{"raid":1000000000,"memberId":"${MEMBER}"}`,
    '{"raid":1,"memberId":"bad"}',
    `{"raid":1,"memberId":"${MEMBER}","fromMinute":-1}`,
    `{"raid":1,"memberId":"${MEMBER}","fromMinute":120}`,
    `{"raid":1,"memberId":"${MEMBER}","toMinute":0}`,
    `{"raid":1,"memberId":"${MEMBER}","toMinute":121}`,
    `{"raid":1,"memberId":"${MEMBER}","fromMinute":1.5}`,
    `{"raid":1,"memberId":"${MEMBER}","remove":"yes"}`,
    `{"raid":1,"memberId":"${MEMBER}","extra":1}`,
  ]) {
    assert.equal(await runFake(benchTool.run(raw)), BENCH_INVALID, raw);
  }

  const invalidBench = await run(markBenchAction, { raid: 1 }, blockedBench);

  assert.ok(Result.isFailure(invalidBench) && invalidBench.failure instanceof InvalidInput);

  const invalidReviewInputs: readonly Schema.Json[] = [
    null,
    [],
    123,
    "Fixture Blade",
    { item: "" },
    { item: "   " },
    { item: "a".repeat(101) },
    { item: "x", list: "toggle" },
    { list: "add" },
    { list: "remove" },
    { item: "x", prized: [] },
    { item: "x", prized: ["y"] },
    { item: "x", ordinary: [] },
    { item: "x", restOrdinary: false },
    { item: "x", season: { name: "Season 2", items: ["y"] } },
    { list: "add", prized: ["y"] },
    { list: "remove", restOrdinary: true },
    { item: "x", extra: true },
    { prized: ["x"], extra: true },
    { season: { name: "Season 2" } },
    { season: { name: "Season 2", items: [] } },
    { season: { name: "Season 2", allNeedingSeason: false } },
    { season: { name: "Season 2", items: [], allNeedingSeason: false } },
    { season: { name: "Season 2", items: ["x"], allNeedingSeason: true } },
    { prized: ["7001"], season: { name: "Season 2", items: ["7002"], allNeedingSeason: true } },
    { season: { name: "   ", items: ["x"] } },
    { season: { name: "Season 2", items: ["x"], extra: true } },
    { prized: Array.from({ length: 41 }, (_, index) => `item-${index}`) },
  ];

  for (const invalid of invalidReviewInputs) {
    assert.equal(await askReview(blockedReview, invalid), REVIEW_INVALID, JSON.stringify(invalid));
    const direct = await run(reviewLootItemsAction, invalid, blockedReview);

    assert.ok(Result.isFailure(direct) && direct.failure instanceof InvalidInput, JSON.stringify(invalid));
  }

  assert.equal(await runFake(chatTool(reviewLootItemsAction, blockedReview).run("{bad")), REVIEW_INVALID);
});

test("an award is looked up first, keyed by the call, trims fields, and translates duplicate and replay outcomes", async () => {
  const saved: SaveAwardInput[] = [];

  const services = (outcome: string, created = true) => (call: { readonly id: string } | undefined) => awardServices({
    raid: id => Effect.succeed(Match.value(id).pipe(
      Match.when(1, () => ({ id: 1, status: "ended", label: "Raid one" })),
      Match.when(2, () => ({ id: 2, status: "cancelled", label: "Raid two" })),
      Match.orElse(() => null),
    )),
    callKey: () => Effect.succeed(`key-${call?.id ?? "none"}`),
    save: entry => {
      saved.push(entry);

      if (outcome === "duplicate") return Effect.succeed({ outcome: "duplicate", created: false, record: null });

      return Effect.succeed({ outcome, created, record: { item_name: entry.itemName, boss: entry.boss } });
    },
  });

  const args = { raid: 1, memberId: MEMBER, item: "Fixture Blade", boss: "Anetheron", reason: "highest credit" };

  assert.equal(await askAward(services("ok"), args), JSON.stringify({ outcome: "ok", raid: { id: 1, label: "Raid one" }, item: "Fixture Blade", boss: "Anetheron", message: "Saved. The review updates soon." }));
  assert.deepEqual(saved, [{ raidId: 1, memberId: MEMBER, itemName: "Fixture Blade", boss: "Anetheron", reason: "highest credit", interactionId: "agent-key-call-1" }]);
  assert.match(await askAward(services("duplicate"), args), /^\{"outcome":"unchanged","message":"That member has this item recorded for this raid already\./u);
  assert.match(await askAward(services("duplicate"), { ...args, secondCopy: false }), /^\{"outcome":"unchanged","message":"That member has this item recorded for this raid already\./u);
  assert.equal(saved.at(-1)?.secondCopy, false);
  assert.match(await askAward(services("already_recorded", false), args), /^\{"outcome":"already_recorded"/u, "the same call keeps its answer");
  assert.match(await askAward(services("ok"), { ...args, secondCopy: true }, "call-2"), /^\{"outcome":"ok"/u);
  assert.equal(saved.at(-1)?.secondCopy, true);
  assert.deepEqual(saved.map(entry => entry.interactionId), ["agent-key-call-1", "agent-key-call-1", "agent-key-call-1", "agent-key-call-1", "agent-key-call-2"]);

  const maxItem = "a".repeat(100);
  const maxBoss = "b".repeat(100);
  const maxReason = "c".repeat(200);
  const trimmedReply = JSON.parse(await askAward(services("ok"), { raid: 1, memberId: MEMBER, item: ` ${maxItem} `, boss: ` ${maxBoss} `, reason: ` ${maxReason} ` }, "call-3"));

  assert.equal(trimmedReply.item, maxItem);
  assert.equal(trimmedReply.boss, maxBoss);
  assert.equal(saved.at(-1)?.reason, maxReason);

  const none = JSON.stringify({ error: "No raid matches that. Read raid_schedule (or guild_facts topic raids for a past raid) for the raid id. Nothing was changed." });

  const missingRaidServices = awardServices({
    raid: id => Effect.succeed(id === 2 ? { id: 2, status: "cancelled", label: "Raid two" } : null),
  });

  assert.equal(await askAward(missingRaidServices, { ...args, raid: 2 }), none, "a cancelled raid stops before callKey");
  assert.equal(await askAward(missingRaidServices, { ...args, raid: 9 }), none, "an unknown raid stops before callKey");
});

test("an award that the data layer refuses says why, a repeat of a saved award says so, and defects propagate", async () => {
  const result = (outcome: string, record: { readonly item_name: string; readonly boss: string | null } | null, created: boolean) => awardServices({
    raid: () => Effect.succeed({ id: 1, status: "ended", label: "Raid one" }),
    callKey: () => Effect.succeed("key-call-1"),
    save: () => Effect.succeed({ outcome, created, record }),
  });

  const args = { raid: 1, memberId: MEMBER, item: "Fixture Blade", boss: "Anetheron", reason: "highest credit" };

  for (const [outcome, expected] of [
    ["not_authorized", "Only the Loot & Gear Officer or the GM can do this. Nothing was changed."],
    ["invalid", "Something is off with the item, the boss or the reason (the boss must be on that raid's boss list). Nothing was changed."],
    ["missing_raid", "That raid is not found. Nothing was changed."],
    ["raid_not_current", "That raid has not started or is cancelled. Nothing was changed."],
    ["raid_open", "The addon books the loot while a raid is live and until it settles the raid. Record an award here after that. Nothing was changed."],
    ["addon_booked", "The addon already booked this item from this boss in this raid. Check the loot incidents to correct it. Nothing was changed."],
    ["target_not_eligible", "That member cannot get raid loot. Nothing was changed."],
    ["target_archived", "That member is not active or has no main character. Nothing was changed."],
    ["missing_main", "That member has no main character. Nothing was changed."],
    ["surprise", "The award could not be saved. Nothing was changed."],
  ] as const) {
    assert.equal(await askAward(result(outcome, null, false), args), JSON.stringify({ error: expected }), outcome);
  }

  const directRefusal = await run(recordLootAwardAction, args, result("raid_open", null, false));

  assert.ok(Result.isFailure(directRefusal) && !(directRefusal.failure instanceof InvalidInput));
  assert.deepEqual(directRefusal.failure, { error: "The addon books the loot while a raid is live and until it settles the raid. Record an award here after that. Nothing was changed." });

  assert.match(await askAward(result("ok", { item_name: "Fixture Blade", boss: null }, false), args), /^\{"outcome":"already_recorded","raid":\{"id":1,"label":"Raid one"\},"item":"Fixture Blade","boss":null,"message":"That award was recorded already\./u);

  const fault = new Error("D1 unavailable");

  const failing = awardServices({
    raid: () => Effect.succeed({ id: 1, status: "ended", label: "Raid one" }),
    callKey: () => Effect.succeed("key-call-1"),
    save: () => Effect.promise(() => Promise.reject(fault)),
  });

  await assert.rejects(askAward(failing, args), error => error === fault);
});

test("review_loot_items single-item form trims input, defaults list to add, keeps Discord words, and propagates defects", async () => {
  const calls: (readonly [string, boolean])[] = [];

  const change = (result: PrizedChange) => reviewServices({
    setPrized: (name, prized) => {
      calls.push([name, prized]);

      return Effect.succeed(result);
    },
  });

  assert.equal(await askReview(change({ outcome: "saved", revision: 4, text: "Saved (prized list v4)." }), { item: "  Fixture Blade  " }), JSON.stringify({ outcome: "saved", item: "Fixture Blade", list: "add", revision: 4, message: "The item is on the prized list. Saved (prized list v4)." }));
  const exactHundred = "a".repeat(100);

  assert.equal(await askReview(change({ outcome: "saved", revision: 4, text: "Saved." }), { item: ` ${exactHundred} ` }), JSON.stringify({ outcome: "saved", item: exactHundred, list: "add", revision: 4, message: "The item is on the prized list. Saved." }));
  assert.match(await askReview(change({ outcome: "saved", revision: 5, text: "Saved." }), { item: "Fixture Blade", list: "remove" }), /"list":"remove","revision":5,"message":"The item is off the prized list\. Saved\."\}$/u);
  assert.deepEqual(calls, [["Fixture Blade", true], [exactHundred, true], ["Fixture Blade", false]]);
  assert.equal(await askReview(change({ outcome: "not_found", text: "It was not on the list." }), { item: "x" }), JSON.stringify({ error: "It was not on the list." }));
  assert.equal(await askReview(change({ outcome: "ambiguous", text: "More than one item is named Crown (item IDs: 7001, 7002). Use the item ID instead. Nothing was changed." }), { item: "Crown" }), JSON.stringify({ error: "More than one item is named Crown (item IDs: 7001, 7002). Use the item ID instead. Nothing was changed." }));
  assert.equal(await askReview(change({ outcome: "not_authorized" }), { item: "x" }), JSON.stringify({ error: "Only the Loot & Gear Officer or the GM changes the prized list. Nothing was changed." }));

  const direct = await run(reviewLootItemsAction, { item: "Fixture Blade" }, change({ outcome: "saved", revision: 4, text: "Saved." }));

  assert.ok(Result.isSuccess(direct));
  assert.deepEqual(direct.success, { outcome: "saved", item: "Fixture Blade", list: "add", revision: 4, message: "The item is on the prized list. Saved." });

  const fault = new Error("D1 unavailable");
  const failing = reviewServices({ setPrized: () => Effect.promise(() => Promise.reject(fault)) });

  await assert.rejects(askReview(failing, { item: "Fixture Blade" }), error => error === fault);
});

test("the item list reads items and seasons concurrently, shows 60 items, lists only items with no season for needsSeason, and propagates defects", async () => {
  const reads: (readonly [ItemFilter, number | undefined])[] = [];

  const words = {
    itemLine: (row: LootItem, labels?: ReadonlyMap<number, string>) => `${row.name}${labels === undefined ? "" : " with seasons"}`,
    seasonNames: (rows: readonly { readonly id: number; readonly name: string }[]) => rows.length > 1 ? new Map(rows.map(row => [row.id, row.name])) : undefined,
  };

  const services = (seasons: readonly { readonly id: number; readonly name: string; readonly status: "open" | "closed" }[], items: readonly LootItem[]) => lootReadServices({
    lootItems: (filter, raid) => {
      reads.push([filter, raid]);

      return Effect.succeed({ revision: 4, items });
    },
    seasons: () => Effect.succeed(seasons),
    words,
  });

  const open = [{ id: 1, name: "Season 1", status: "open" as const }];

  const many = Array.from({ length: 61 }, (_, index) => item({ id: index, item_id: index === 0 ? null : index }));
  const full = JSON.parse(await askLootList(services(open, many), {}));

  assert.deepEqual(Object.keys(full), ["revision", "seasons", "items", "more"]);
  assert.equal(full.items.length, 60);
  assert.equal(full.more, 1);
  assert.deepEqual(full.items[0], { itemId: null, name: "Fixture Blade", quality: 5, status: "unreviewed", season: null, boss: "Anetheron", raid: 3, line: "Fixture Blade" });

  assert.equal(await askLootList(services(open, many), { filter: "needsSeason", raid: 3 }), JSON.stringify({ revision: 4, seasons: [{ name: "Season 1", status: "open" }], items: [], more: 0 }), "with one season no item needs a season");
  const two = [...open, { id: 2, name: "Season 2", status: "closed" as const }];
  const mixed = [item({ name: "Plain Ring", season_id: null }), item({ name: "Old Ring", season_id: 2 })];
  const needing = JSON.parse(await askLootList(services(two, mixed), { filter: "needsSeason" }));

  assert.deepEqual(needing.items.map((row: { readonly name: string; readonly line: string }) => [row.name, row.line]), [["Plain Ring", "Plain Ring with seasons"]]);
  assert.deepEqual(reads, [["unreviewed", undefined], ["all", 3], ["all", undefined]], "needsSeason reads every item");

  const started: string[] = [];

  type ItemsRead = { readonly revision: number; readonly items: readonly LootItem[] };

  type Seasons = readonly { readonly id: number; readonly name: string; readonly status: "open" | "closed" }[];

  let releaseItems: (value: ItemsRead) => void = unexpected;
  let releaseSeasons: (value: Seasons) => void = unexpected;

  const itemsPromise = new Promise<ItemsRead>(resolve => {
    releaseItems = resolve;
  });

  const seasonsPromise = new Promise<Seasons>(resolve => {
    releaseSeasons = resolve;
  });

  const concurrent = lootReadServices({
    lootItems: () => {
      started.push("lootItems");

      return Effect.promise(() => itemsPromise);
    },
    seasons: () => {
      started.push("seasons");

      return Effect.promise(() => seasonsPromise);
    },
    words,
  });

  const pending = askLootList(concurrent, {});

  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(started, ["lootItems", "seasons"]);
  releaseItems({ revision: 4, items: [] });
  releaseSeasons([]);
  assert.equal(await pending, JSON.stringify({ revision: 4, seasons: [], items: [], more: 0 }));

  const fault = new Error("D1 list unavailable");

  const failing = lootReadServices({
    lootItems: () => Effect.promise(() => Promise.reject(fault)),
    seasons: () => Effect.succeed([]),
    words,
  });

  await assert.rejects(askLootList(failing, {}), error => error === fault);
});

test("restOrdinary skips every item that the officer named, also when the item id has a leading zero", async () => {
  const reviewed: Reviews[] = [];

  const services = reviewServices({
    lootItems: () => Effect.succeed({ revision: 5, items: [item({ name: "Plain Ring", item_id: 5002 }), item({ name: "Fixture Blade", item_id: 7001 })] }),
    reviewLootItems: reviews => {
      reviewed.push(reviews);

      return Effect.succeed({ outcome: "ok" as const, value: { changed: reviews.length, missing: 0, revision: 5 } });
    },
    words: { itemRef, prizedSaved: revision => `Saved v${revision}.`, ambiguousItem: unexpected, mapReply: unexpected, mapRefusals: { not_authorized: "", no_season: "" } },
  });

  await askReview(services, { prized: ["05002"], restOrdinary: true });
  await askReview(services, { ordinary: ["05002"], restOrdinary: true });

  assert.deepEqual(reviewed, [
    [{ ref: { itemId: 5002 }, status: "prized" }, { ref: { itemId: 7001 }, status: "ordinary", onlyFrom: "unreviewed" }],
    [{ ref: { itemId: 5002 }, status: "ordinary" }, { ref: { itemId: 7001 }, status: "ordinary", onlyFrom: "unreviewed" }],
  ]);
});

test("a review marks items, then sets the season, validates season ambiguity before saving the review, skips review on season-only, and propagates defects", async () => {
  const mapped: MapInput[] = [];
  const settled: (readonly number[])[] = [];
  const reviewed: Reviews[] = [];

  const services = (map: MapItemSeasonOutcome, allItems: readonly LootItem[] = [item({ name: "Plain Ring", item_id: null })]) => reviewServices({
    lootItems: filter => Effect.succeed({ revision: 5, items: filter === "unreviewed" ? [item({ name: "Plain Ring", item_id: 5002 }), item({ name: "Fixture Blade", item_id: 7001 })] : allItems }),
    prizedRevision: () => Effect.succeed(5),
    checkSeasonRefs: () => Effect.succeed({ outcome: "ok" as const }),
    reviewLootItems: reviews => {
      reviewed.push(reviews);

      return Effect.succeed({ outcome: "ok" as const, value: { changed: 2, missing: 1, revision: 5 } });
    },
    mapItemSeason: input => {
      mapped.push(input);

      return Effect.succeed(map);
    },
    seasons: () => Effect.succeed([{ id: 2, name: "Season 2", status: "closed" as const }]),
    words: {
      itemRef: text => /^\d+$/u.test(text) ? { itemId: Number(text) } : { name: text },
      prizedSaved: revision => `Saved v${revision}.`,
      ambiguousItem: ambiguous => `Ambiguous ${ambiguous.name}: ${ambiguous.itemIds.join(", ")}. Nothing was changed.`,
      mapReply: (season, result, closed) => `${season} has ${result.changed}${closed ? " closed" : ""}.`,
      mapRefusals: { not_authorized: "No. Nothing was changed.", no_season: "No such season. Nothing was changed." },
    },
    settle: raidIds => {
      settled.push(raidIds);

      return Effect.void;
    },
  });

  const done = { outcome: "ok" as const, value: { changed: 1, missing: 0, raidIds: [3] } };

  assert.equal(await askReview(services(done), { prized: ["Fixture Blade"], ordinary: ["5003"], restOrdinary: true, season: { name: "Season 2", items: ["Ring"] } }), JSON.stringify({ outcome: "saved", changed: 2, notFound: 1, revision: 5, message: "Saved v5. 1 item was not found. Ordinary items that nobody saw have no row to change. Season 2 has 1 closed." }));
  assert.deepEqual(reviewed, [[{ ref: { name: "Fixture Blade" }, status: "prized" }, { ref: { itemId: 5003 }, status: "ordinary" }, { ref: { itemId: 5002 }, status: "ordinary", onlyFrom: "unreviewed" }]], "the rest that nobody named is ordinary, and a named prized item is not");
  assert.deepEqual(mapped, [{ refs: [{ name: "Ring" }], season: "Season 2", callKey: "agent-k" }]);
  assert.deepEqual(settled, [[3]]);

  assert.equal(await askReview(services({ outcome: "no_season" }), { prized: ["x"], season: { name: "Nope", items: ["Ring"] } }), JSON.stringify({ error: "No such season. The prized and ordinary changes were saved: Saved v5. 1 item was not found. Ordinary items that nobody saw have no row to change." }));
  assert.equal(await askReview(services({ outcome: "no_season" }), { season: { name: "Nope", items: ["Ring"] } }), JSON.stringify({ error: "No such season. Nothing was changed." }), "a season alone changes nothing else");
  assert.equal(JSON.parse(await askReview(services(done), { season: { name: "Season 2", allNeedingSeason: true } })).message, "Season 2 has 1 closed.");
  assert.deepEqual(mapped.at(-1), { refs: [{ name: "Plain Ring" }], season: "Season 2", callKey: "agent-k", onlyUnset: true }, "every item with no season is named");
  assert.equal(JSON.parse(await askReview(services(done), { season: { name: "Season 2", items: [], allNeedingSeason: true } })).message, "Season 2 has 1 closed.");
  assert.equal(JSON.parse(await askReview(services(done), { season: { name: "Season 2", items: ["Ring"], allNeedingSeason: false } })).message, "Season 2 has 1 closed.");
  assert.equal(await askReview(services(done, [item({ name: "Plain Ring", season_id: 2 })]), { season: { name: "Season 2", allNeedingSeason: true } }), JSON.stringify({ outcome: "saved", changed: 0, notFound: 0, revision: 5, message: "Every item has a season. Nothing was changed for seasons." }));
  assert.equal(await askReview(services(done), {}), JSON.stringify({ error: "Give at least one item in prized or ordinary, restOrdinary true, or a season with items. Nothing was changed." }));

  const ambiguousCombined = reviewServices({
    checkSeasonRefs: () => Effect.succeed({ outcome: "ambiguous" as const, ambiguous: { name: "Crown", itemIds: [7001, 7002] } }),
    words: { itemRef, prizedSaved: unexpected, ambiguousItem: ambiguous => `Ambiguous ${ambiguous.name}: ${ambiguous.itemIds.join(", ")}. Nothing was changed.`, mapReply: unexpected, mapRefusals: { not_authorized: "", no_season: "" } },
  });

  assert.equal(await askReview(ambiguousCombined, { prized: ["5001"], season: { name: "Season 2", items: ["Crown"] } }), JSON.stringify({ error: "Ambiguous Crown: 7001, 7002. Nothing was changed." }));

  const ambiguousCombinedAll = reviewServices({
    lootItems: () => Effect.succeed({ revision: 5, items: [item({ name: "Crown", item_id: null, season_id: null })] }),
    checkSeasonRefs: refs => {
      assert.deepEqual(refs, [{ name: "Crown" }]);

      return Effect.succeed({ outcome: "ambiguous" as const, ambiguous: { name: "Crown", itemIds: [7001] } });
    },
    words: { itemRef, prizedSaved: unexpected, ambiguousItem: ambiguous => `Ambiguous ${ambiguous.name}: ${ambiguous.itemIds.join(", ")}. Nothing was changed.`, mapReply: unexpected, mapRefusals: { not_authorized: "", no_season: "" } },
  });

  assert.equal(await askReview(ambiguousCombinedAll, { prized: ["5001"], season: { name: "Season 2", allNeedingSeason: true } }), JSON.stringify({ error: "Ambiguous Crown: 7001. Nothing was changed." }));

  const replayedSeasonRevision = reviewServices({
    mapItemSeason: () => Effect.succeed({ outcome: "ok" as const, value: { changed: 1, missing: 0, raidIds: [] }, revision: 2, replayed: true, closed: false }),
    settle: () => Effect.void,
    words: { itemRef, prizedSaved: unexpected, ambiguousItem: unexpected, mapReply: (season, result) => `${season} has ${result.changed}.`, mapRefusals: { not_authorized: "", no_season: "" } },
  });

  assert.equal(
    await askReview(replayedSeasonRevision, { season: { name: "Season 2", items: ["5001"] } }),
    JSON.stringify({ outcome: "saved", changed: 0, notFound: 0, revision: 2, message: "Season 2 has 1." }),
  );

  const emptyRest = reviewServices({
    lootItems: () => Effect.succeed({ revision: 5, items: [] }),
    reviewLootItems: reviews => {
      assert.deepEqual(reviews, []);

      return Effect.succeed({ outcome: "ok" as const, value: { changed: 0, missing: 0, revision: 5 } });
    },
    words: { itemRef, prizedSaved: unexpected, ambiguousItem: unexpected, mapReply: unexpected, mapRefusals: { not_authorized: "", no_season: "" } },
  });

  assert.equal(await askReview(emptyRest, { restOrdinary: true }), JSON.stringify({ outcome: "saved", changed: 0, notFound: 0, revision: 5, message: "No unreviewed items to mark ordinary. Nothing was changed." }));

  const unauthorized = reviewServices({
    words: { itemRef: name => ({ name }), prizedSaved: unexpected, ambiguousItem: unexpected, mapReply: unexpected, mapRefusals: { not_authorized: "", no_season: "" } },
    reviewLootItems: () => Effect.succeed({ outcome: "not_authorized" as const }),
  });

  assert.equal(await askReview(unauthorized, { prized: ["Fixture Blade"] }), JSON.stringify({ error: "Only the Loot & Gear Officer or the GM reviews loot items. Nothing was changed." }));

  const fault = new Error("settlement failed");

  const failingSettle = reviewServices({
    lootItems: () => Effect.succeed({ revision: 5, items: [item({ name: "Plain Ring", item_id: null })] }),
    prizedRevision: () => Effect.succeed(5),
    mapItemSeason: () => Effect.succeed(done),
    words: { itemRef: name => ({ name }), prizedSaved: unexpected, ambiguousItem: unexpected, mapReply: unexpected, mapRefusals: { not_authorized: "", no_season: "" } },
    settle: () => Effect.promise(() => Promise.reject(fault)),
  });

  await assert.rejects(askReview(failingSettle, { season: { name: "Season 2", allNeedingSeason: true } }), error => error === fault);
});

test("officerLootAccess preserves unseen name-only items, item IDs, default add, and role checks on D1", async t => {
  const LOOT_OFFICER = "300000000000000003";
  const RAID_LEAD = "300000000000000004";
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  const insertMember = database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, founding, left_at) VALUES (?, ?, ?, ?, ?, ?, ?)");

  insertMember.run(GM, "Leader", "gm", "[]", NOW, 0, null);
  insertMember.run(LOOT_OFFICER, "Quartermaster", "officer", '["loot"]', NOW, 0, null);
  insertMember.run(RAID_LEAD, "Lead", "officer", '["raid_lead"]', NOW, 0, null);
  insertMember.run(MEMBER, "Tess", "raider", "[]", NOW, 0, null);
  database.prepare("INSERT INTO qm_items (item_id, name, quality, status) VALUES (7001, 'Crown of Ids', 4, 'ordinary')").run();
  database.prepare("INSERT INTO qm_seasons (name, status, seed, started_by, started_at) VALUES ('Season 2', 'open', 'seed', ?, ?)").run(GM, NOW);

  const callAs = async (requester: string, args: Schema.Json) => runPure(effectTools(d1, chatTool(reviewLootItemsAction, (officerLootAccess({  }, unreadDiscord, { requester, requestId: "loot-review", now: NOW })).review)).run(JSON.stringify(args)));

  assert.equal(await callAs(MEMBER, { item: "Unseen Relic" }), DENIED);
  assert.equal(await callAs(RAID_LEAD, { item: "Unseen Relic" }), JSON.stringify({ error: "Only the Loot & Gear Officer or the GM changes the prized list. Nothing was changed." }));
  assert.equal(await callAs(RAID_LEAD, { item: "Missing Item", list: "remove" }), JSON.stringify({ error: "Only the Loot & Gear Officer or the GM changes the prized list. Nothing was changed." }));
  assert.equal(await callAs(RAID_LEAD, { prized: ["Unseen Relic"] }), JSON.stringify({ error: "Only the Loot & Gear Officer or the GM reviews loot items. Nothing was changed." }));

  const added = JSON.parse(await callAs(GM, { item: "Unseen Relic" }));

  assert.deepEqual(added, { outcome: "saved", item: "Unseen Relic", list: "add", revision: added.revision, message: `The item is on the prized list. Saved (prized list v${added.revision}). It applies from the next raid.` });
  assert.deepEqual({ ...database.prepare("SELECT item_id, name, status FROM qm_items WHERE name = 'Unseen Relic'").get() }, { item_id: null, name: "Unseen Relic", status: "prized" });

  const removed = JSON.parse(await callAs(LOOT_OFFICER, { item: "Unseen Relic", list: "remove" }));

  assert.equal(removed.outcome, "saved");
  assert.equal(removed.list, "remove");
  assert.equal(database.prepare("SELECT status FROM qm_items WHERE name = 'Unseen Relic'").get()?.["status"], "ordinary");

  assert.equal(JSON.parse(await callAs(LOOT_OFFICER, { item: "7001" })).outcome, "saved");
  assert.equal(database.prepare("SELECT status FROM qm_items WHERE item_id = 7001").get()?.["status"], "prized");
  assert.equal(JSON.parse(await callAs(LOOT_OFFICER, { item: "7001", list: "remove" })).outcome, "saved");
  assert.equal(database.prepare("SELECT status FROM qm_items WHERE item_id = 7001").get()?.["status"], "ordinary");
  assert.equal(await callAs(LOOT_OFFICER, { item: "7001", list: "remove" }), JSON.stringify({ error: "7001 was not on the prized list. Nothing was changed." }));
  assert.equal(await callAs(LOOT_OFFICER, { item: "9999" }), JSON.stringify({ error: "No item with id 9999 is known yet. Use the item name, or wait for the item to drop. Nothing was changed." }));
  assert.equal(Number(database.prepare("SELECT COUNT(*) AS n FROM qm_items WHERE name IN ('7001', '9999')").get()?.["n"]), 0);

  const mapped = JSON.parse(await callAs(LOOT_OFFICER, { season: { name: "Season 2", items: ["7001"] } }));

  assert.equal(mapped.outcome, "saved");
  assert.equal(mapped.message, "Saved. 1 item is in Season 2 now.");
});

test("a loot season starts once, reprints without starting, trims names, keeps its seed for the first draw only, and propagates defects", async () => {
  const started = (outcome: SeasonStarted["outcome"], from: string | null) => seasonServices({
    seed: () => Effect.succeed("feed"),
    start: () => Effect.succeed({ outcome, text: `Reply ${outcome}.`, from, members: 24 }),
  });

  assert.equal(await askSeason(started("ok", null), { confirm: true }), JSON.stringify({ outcome: "started", season: "Season 1", from: null, membersInEachLedger: 24, seed: "feed", message: "Reply ok." }));
  assert.equal(await askSeason(started("ok", "Season 1"), { confirm: true, name: "Season 2" }), JSON.stringify({ outcome: "started", season: "Season 2", from: "Season 1", membersInEachLedger: 24, seed: null, message: "Reply ok." }));
  const maxName = "s".repeat(40);

  assert.equal(await askSeason(started("ok", null), { confirm: true, name: ` ${maxName} ` }), JSON.stringify({ outcome: "started", season: maxName, from: null, membersInEachLedger: 24, seed: "feed", message: "Reply ok." }));
  assert.equal(await askSeason(started("already_open", null), { confirm: true }), JSON.stringify({ outcome: "open_already", message: "Reply already_open." }));
  assert.equal(await askSeason(started("waiting", null), { confirm: true }), JSON.stringify({ outcome: "waiting", message: "Reply waiting." }));

  for (const outcome of ["not_gm", "not_authorized", "name_taken"] as const) {
    assert.equal(await askSeason(started(outcome, null), { confirm: true }), JSON.stringify({ error: `Reply ${outcome}.` }));
  }

  const reprintOnly = seasonServices({ reprint: show => Effect.succeed(`Order of ${show}`) });

  assert.equal(await askSeason(reprintOnly, { show: "prized" }), JSON.stringify({ outcome: "shown", message: "Order of prized" }));
  assert.equal(await askSeason(reprintOnly, { confirm: true, show: "prized" }), JSON.stringify({ outcome: "shown", message: "Order of prized" }));

  const fault = new Error("D1 season unavailable");

  const failing = seasonServices({
    seed: () => Effect.succeed("feed"),
    start: () => Effect.promise(() => Promise.reject(fault)),
  });

  await assert.rejects(askSeason(failing, { confirm: true }), error => error === fault);
});

test("officerLootAccess shares officer and Quartermaster bindings, enqueues award jobs, enforces GM and Loot & Gear checks, and stops demoted callers", async t => {
  const LOOT_OFFICER = "300000000000000003";
  const RAID_LEAD = "300000000000000004";
  const AFTER_DEADLINE = "2026-12-16T00:00:00.000Z";
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  const insertMember = database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, founding, left_at) VALUES (?, ?, ?, ?, ?, ?, ?)");

  insertMember.run(GM, "Leader", "gm", "[]", NOW, 0, null);
  insertMember.run(LOOT_OFFICER, "Quartermaster", "officer", '["loot"]', NOW, 0, null);
  insertMember.run(RAID_LEAD, "Lead", "officer", '["raid_lead"]', NOW, 0, null);
  insertMember.run(MEMBER, "Tess", "raider", "[]", NOW, 0, null);
  database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Tess', 'Thorn', 'mage', '', 'ranged', 1)").run(MEMBER);
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (1, '2026-12-15T10:00:00.000Z', '2026-12-15T12:00:00.000Z', 'Hyjal', 25, 'done')").run();
  database.prepare("INSERT INTO raid_bosses (raid_id, boss, position, status) VALUES (1, 'Anetheron', 1, 'progress')").run();
  database.prepare("INSERT INTO qm_items (item_id, name, quality, status) VALUES (7001, 'Crown of Ids', 4, 'unreviewed')").run();

  const queued: string[] = [];

  const env = {
    DB: d1,
    JOBS: {
      send: async (input: { readonly id: string }) => {
        queued.push(input.id);
      },
    },
  };

  const access = async (requester: string, requestId = "req-loot", now = AFTER_DEADLINE) => (officerLootAccess(env, unreadDiscord, { requester, requestId, now }));

  assert.equal(await runPure(effectTools(env, chatTool(listLootItemsAction, (await access(MEMBER)).list)).run("{}")), DENIED);
  assert.equal(await runPure(effectTools(env, chatTool(startLootSeasonAction, (await access(MEMBER)).season)).run('{"confirm":true}')), DENIED);
  assert.equal(await runPure(effectTools(env, chatTool(recordLootAwardAction, (await access(MEMBER)).award)).run(JSON.stringify({ raid: 1, memberId: MEMBER, item: "Fixture Blade", boss: "Anetheron", reason: "highest credit" }), { id: "a0" })), DENIED);

  assert.match(JSON.parse(await runPure(effectTools(env, chatTool(startLootSeasonAction, (await access(LOOT_OFFICER)).season)).run('{"confirm":true}'))).error ?? "", /GM/u);
  const firstSeason = JSON.parse(await runPure(effectTools(env, chatTool(startLootSeasonAction, (await access(GM)).season)).run('{"confirm":true,"name":"Season 1"}')));

  assert.equal(firstSeason.outcome, "started");
  assert.equal(firstSeason.from, null);
  assert.match(firstSeason.seed, /^[0-9a-f]{32}$/u);
  assert.match(JSON.parse(await runPure(effectTools(env, chatTool(startLootSeasonAction, (await access(RAID_LEAD)).season)).run('{"show":"prized"}'))).message, /Season 1/u);
  assert.match(JSON.parse(await runPure(effectTools(env, chatTool(startLootSeasonAction, (await access(RAID_LEAD)).season)).run('{"confirm":true,"name":"Season 2"}'))).error ?? "", /Loot & Gear/u);

  const secondSeason = JSON.parse(await runPure(effectTools(env, chatTool(startLootSeasonAction, (await access(LOOT_OFFICER)).season)).run('{"confirm":true,"name":"Season 2"}')));

  assert.equal(secondSeason.outcome, "started");
  assert.equal(secondSeason.from, "Season 1");
  assert.equal(secondSeason.seed, null);

  const lootOfficer = await access(LOOT_OFFICER);
  const listed = JSON.parse(await runPure(effectTools(env, chatTool(listLootItemsAction, lootOfficer.list)).run('{"filter":"needsSeason"}')));

  assert.equal(listed.items.length, 1);
  assert.equal(JSON.parse(await runPure(effectTools(env, chatTool(reviewLootItemsAction, lootOfficer.review)).run('{"season":{"name":"Season 2","items":["7001"]}}'))).outcome, "saved");
  assert.deepEqual(JSON.parse(await runPure(effectTools(env, chatTool(listLootItemsAction, lootOfficer.list)).run('{"filter":"needsSeason"}'))).items, []);

  const awardArgs = JSON.stringify({ raid: 1, memberId: MEMBER, item: "Fixture Blade", boss: "Anetheron", reason: "highest credit" });

  assert.match(JSON.parse(await runPure(effectTools(env, chatTool(recordLootAwardAction, (await access(RAID_LEAD)).award)).run(awardArgs, { id: "a1" }))).error ?? "", /Loot & Gear/u);
  assert.match(JSON.parse(await runPure(effectTools(env, chatTool(recordLootAwardAction, (await access(LOOT_OFFICER, "req-live", "2026-12-15T11:00:00.000Z")).award)).run(awardArgs, { id: "a1" }))).error ?? "", /addon books the loot/u);

  const awardTool = chatTool(recordLootAwardAction, lootOfficer.award);
  const saved = JSON.parse(await runPure(effectTools(env, awardTool).run(awardArgs, { id: "a1" })));
  const replay = JSON.parse(await runPure(effectTools(env, awardTool).run(awardArgs, { id: "a1" })));

  assert.equal(saved.outcome, "ok");
  assert.equal(replay.outcome, "already_recorded");
  assert.ok(queued.length > 0, "new manual award enqueues gear jobs");
  const enqueuedCount = queued.length;

  assert.equal(JSON.parse(await runPure(effectTools(env, awardTool).run(awardArgs, { id: "a2" }))).outcome, "unchanged");
  assert.equal(queued.length, enqueuedCount);

  database.prepare("UPDATE members SET rank = 'raider' WHERE id = ?").run(LOOT_OFFICER);
  assert.equal(await runPure(effectTools(env, chatTool(listLootItemsAction, lootOfficer.list)).run("{}")), DENIED);
  assert.equal(await runPure(effectTools(env, chatTool(startLootSeasonAction, lootOfficer.season)).run('{"show":"prized"}')), DENIED);
  assert.equal(await runPure(effectTools(env, awardTool).run(awardArgs, { id: "a3" })), DENIED);
});

const labels = { rank: (rank: string) => rank.toUpperCase(), duty: (duty: string) => `<${duty}>`, code: (typed: string) => typed.toLowerCase().replaceAll(" ", "_"), plain: (name: string) => name.replace(/[*_]/gu, "") };

function rankJobs(caller: string | null, duties: readonly string[], outcome: SetRankOutcome = { duties }, rank = "trial", founding = false) {
  const set: SaveRankInput[] = [];
  const announced: RankChange[] = [];
  const target: RankTarget = { displayName: "T*ess", rank, founding, duties };

  const base = (call: { readonly id: string } | undefined, overrides: Partial<MemberRankJobs> = {}) => rankServices({
    callKey: () => Effect.succeed(`key-${call?.id ?? "none"}`),
    labels,
    setRank: input => {
      set.push(input);

      return Effect.succeed(outcome);
    },
    roster: {
      target: memberId => Effect.succeed(memberId === MEMBER ? target : null),
      caller: () => Effect.succeed(caller),
      main: () => Effect.succeed({ name: "Tess Thorn", className: "Mage", role: "ranged" }),
    },
    announce: change => {
      announced.push(change);

      return Effect.succeed({ roles: false, dm: true });
    },
    ...overrides,
  });

  const services = (call?: { readonly id: string }) => base(call);

  return { services, withOverrides: (overrides: Partial<MemberRankJobs>, call?: { readonly id: string }) => base(call, overrides), set, announced };
}

test("set_member_rank runs directly through Effect contracts with typed targets, call keys, and defect propagation", async () => {
  const unchangedFounding = rankJobs("officer", [], { duties: [] }, "trial", true);
  const kept = await run(setMemberRankAction, { memberId: MEMBER, rank: "trial", founding: true }, unchangedFounding.withOverrides({ callKey: unexpected }));

  assert.ok(Result.isSuccess(kept));
  assert.deepEqual(kept.success, { outcome: "unchanged", message: "That member has this rank already. Nothing was changed." });
  assert.equal(unchangedFounding.set.length, 0);

  const clearedFounding = rankJobs("officer", [], { duties: [] }, "trial", true);
  const cleared = await run(setMemberRankAction, { memberId: MEMBER, rank: "trial", founding: false }, clearedFounding.services());

  assert.ok(Result.isSuccess(cleared));
  assert.equal(cleared.success.outcome, "set");
  assert.equal(clearedFounding.set[0]?.founding, false);

  const legacy = rankJobs("gm", ["legacy"], "unknown_duty");
  const legacyRefused = await run(setMemberRankAction, { memberId: MEMBER, rank: "raider" }, legacy.withOverrides({ callKey: unexpected }));

  assert.ok(Result.isFailure(legacyRefused) && !(legacyRefused.failure instanceof InvalidInput));
  assert.deepEqual(legacyRefused.failure, { error: `Duties must be from: ${KNOWN_DUTIES.map(labels.duty).join(", ")}. Nothing was changed.` });
  assert.deepEqual(legacy.set.map(input => input.duties), [undefined]);

  const clearedDuties = rankJobs("gm", ["loot"], { duties: [] });
  const emptied = await run(setMemberRankAction, { memberId: MEMBER, rank: "trial", duties: [] }, clearedDuties.services());

  assert.ok(Result.isSuccess(emptied));
  assert.equal(emptied.success.outcome, "set");
  assert.deepEqual(clearedDuties.set.map(input => input.duties), [[]]);

  const keptOrder = rankJobs("gm", ["loot", "raid_lead"]);
  const reordered = await run(setMemberRankAction, { memberId: MEMBER, rank: "trial", duties: ["raid_lead", "loot"] }, keptOrder.services());

  assert.ok(Result.isSuccess(reordered));
  assert.equal(reordered.success.outcome, "unchanged");

  const directSet = rankJobs("gm", ["loot"]);
  const executed = await run(setMemberRankAction, { memberId: MEMBER, rank: "raider" }, directSet.services({ id: "direct-1" }));

  assert.ok(Result.isSuccess(executed));
  assert.deepEqual(executed.success, { outcome: "set", member: "Tess", rank: "RAIDER", duties: "<loot>", discordRolesUpdated: false, dmQueued: true, message: "Tess is now RAIDER with <loot>. Discord roles were not changed: tell the officer to check them." });
  assert.equal(directSet.set[0]?.displayName, "T*ess");
  assert.equal(directSet.announced[0]?.name, "T*ess");
  assert.equal(directSet.announced[0]?.key, "key-direct-1");

  const refused = await run(setMemberRankAction, { memberId: MEMBER, rank: "raider" }, rankServices({ officer: () => Effect.succeed(false) }));

  assert.ok(Result.isFailure(refused) && !(refused.failure instanceof InvalidInput));
  assert.deepEqual(refused.failure, { error: "Only current officers and the GM can do this. Nothing was changed." });

  const invalid = await run(setMemberRankAction, { memberId: MEMBER, rank: "gm" }, blockedRank);

  assert.ok(Result.isFailure(invalid) && invalid.failure instanceof InvalidInput);

  const fault = new LeaseLost("rank lease lost");
  const failing = rankJobs("gm", []).withOverrides({ setRank: () => Effect.promise(() => Promise.reject(fault)) });

  await assert.rejects(askRank(failing, { memberId: MEMBER, rank: "raider" }), error => error === fault);
});

test("a rank-only request does not read character details", async () => {
  const rankOnly = rankJobs("gm", []).withOverrides({
    roster: {
      target: () => Effect.succeed({ displayName: "T*ess", rank: "trial", founding: false, duties: [] }),
      caller: () => Effect.succeed("gm"),
      main: unexpected,
    },
  });

  for (const rank of ["trial", "raider"] as const) {
    const result = await run(setMemberRankAction, { memberId: MEMBER, rank }, rankOnly);

    assert.ok(Result.isSuccess(result));
    assert.equal(result.success.outcome, rank === "trial" ? "unchanged" : "set");
  }
});

test("a rank change reads the roster in order, keeps the duties of a GM call, and reports each refusal", async () => {
  const same = rankJobs("officer", []);

  assert.equal(await askRank(same.services, { memberId: MEMBER, rank: "trial" }), JSON.stringify({ outcome: "unchanged", message: "That member has this rank already. Nothing was changed." }));
  assert.equal(await askRank(same.services, { memberId: MEMBER, rank: "trial", className: "Warrior" }).then(JSON.parse).then(reply => reply.outcome), "set", "a main that differs is a change");
  assert.equal(same.set.length, 1);

  const gm = rankJobs("gm", ["loot"]);

  assert.equal(await askRank(gm.services, { memberId: MEMBER, rank: "raider" }), JSON.stringify({ outcome: "set", member: "Tess", rank: "RAIDER", duties: "<loot>", discordRolesUpdated: false, dmQueued: true, message: "Tess is now RAIDER with <loot>. Discord roles were not changed: tell the officer to check them." }));
  assert.deepEqual(gm.set, [{ memberId: MEMBER, displayName: "T*ess", rank: "raider", duties: undefined, founding: undefined, characterName: undefined, className: undefined, raidRole: undefined }], "a GM omits duties to preserve them in the store");
  assert.deepEqual(gm.announced, [{ memberId: MEMBER, name: "T*ess", rank: "raider", duties: ["loot"], dutyText: "<loot>", key: "key-call-1" }]);

  const lead = rankJobs("officer", [], { duties: ["loot"] });

  await askRank(lead.services, { memberId: MEMBER, rank: "raider" });
  assert.deepEqual(lead.set.map(input => input.duties), [undefined], "an officer omits duties to preserve them in the store");
  assert.deepEqual(lead.announced, gm.announced);

  assert.equal(await askRank(same.services, { memberId: "300000000000000009", rank: "raider" }), JSON.stringify({ error: "That member is not on the active roster. Nothing was changed." }));
  assert.equal(await askRank(same.services, { memberId: "300000000000000009", rank: "member" }), JSON.stringify({ error: "That person is not on the active roster yet. To add a current Discord member as a basic Member without a character or application, use member_roles (skill discord-roles-members) to give them the Member role. Nothing was changed." }));
  assert.equal(await askRank(rankJobs("officer", [], "gm_only").services, { memberId: MEMBER, rank: "officer" }).then(JSON.parse).then(reply => reply.error), "Officers can set Raider, Trial, Reserve and Member (and Founding) on members who are not officers. Officer, duties and any change to an officer are the GM's call. Nothing was changed.");
  assert.equal(await askRank(rankJobs("gm", [], "unknown_duty").services, { memberId: MEMBER, rank: "raider" }), JSON.stringify({ error: `Duties must be from: ${KNOWN_DUTIES.map(labels.duty).join(", ")}. Nothing was changed.` }));
  assert.equal(await askRank(rankJobs("gm", [], "self").services, { memberId: MEMBER, rank: "raider" }).then(JSON.parse).then(reply => reply.error), "You cannot change your own rank. Ask another GM. Nothing was changed.");
  assert.equal(await askRank(rankJobs("gm", [], "not_gm").services, { memberId: MEMBER, rank: "raider" }), JSON.stringify({ error: "Only an officer or the GM can set a rank. Nothing was changed." }));
  assert.equal(await askRank(rankJobs("gm", [], "unknown_rank").services, { memberId: MEMBER, rank: "raider" }), JSON.stringify({ error: "That rank is not one of the settable ranks. Nothing was changed." }));
  assert.equal(await askRank(rankJobs("gm", [], "missing_character").services, { memberId: MEMBER, rank: "raider" }), JSON.stringify({ error: "This member has no main character. Give characterName, className and raidRole. Nothing was changed." }));
  assert.equal(await askRank(rankJobs("gm", [], "invalid_character").services, { memberId: MEMBER, rank: "raider" }), JSON.stringify({ error: "Use a name of two parts with 2 to 12 letters each, one of the nine classes, and tank, healer, melee or ranged. Nothing was changed." }));

  const trimmed = rankJobs("gm", []);
  const maxDuty = "d".repeat(40);
  const maxChar = "c".repeat(30);
  const maxClass = "k".repeat(20);
  const trimmedReply = JSON.parse(await askRank(trimmed.services, { memberId: MEMBER, rank: "raider", duties: [` ${maxDuty} `], characterName: ` ${maxChar} `, className: ` ${maxClass} `, raidRole: "ranged" }));

  assert.equal(trimmedReply.outcome, "set");
  assert.deepEqual(trimmed.set[0]?.duties, [maxDuty]);
  assert.equal(trimmed.set[0]?.characterName, maxChar);
  assert.equal(trimmed.set[0]?.className, maxClass);

  const noDm = rankJobs("gm", []).withOverrides({ announce: () => Effect.succeed({ roles: true, dm: false }) });

  assert.equal(await askRank(noDm, { memberId: MEMBER, rank: "raider" }), JSON.stringify({ outcome: "set", member: "Tess", rank: "RAIDER", duties: "no duties", discordRolesUpdated: true, dmQueued: false, message: "Tess is now RAIDER with no duties. The DM was not queued: tell the member yourself." }));

  const order: string[] = [];

  const step = <T>(name: string, value: T) => Effect.sync(() => {
    order.push(name);

    return value;
  });

  await askRank(rankServices({
    labels,
    officer: () => step("officer", true),
    roster: {
      target: () => step("target", { displayName: "T*ess", rank: "trial", founding: false, duties: [] }),
      caller: () => step("caller", "gm"),
      main: () => step("main", null),
    },
    setRank: () => step("setRank", { duties: [] }),
    callKey: () => step("key", "k1"),
    announce: () => step("announce", { roles: true, dm: true }),
  }), { memberId: MEMBER, rank: "trial", characterName: "Tess Thorn" });
  assert.deepEqual(order, ["officer", "target", "main", "setRank", "key", "announce"]);
});

test("officerMembersAccess preserves D1 rank targets, confirmed main vs alias, crew, trial, addon receipts, and officer rules", async t => {
  const OFFICER = "300000000000000003";
  const PEER = "300000000000000004";
  const DEPARTED = "300000000000000005";
  const TRIAL_MEMBER = "300000000000000006";
  const OFFICERS_CHANNEL = "500000000000000010";
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  const insert = database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, founding, left_at) VALUES (?, ?, ?, ?, ?, ?, ?)");

  insert.run(GM, "Leader", "gm", "[]", NOW, 0, null);
  insert.run(OFFICER, "Lead", "officer", '["raid_lead"]', NOW, 0, null);
  insert.run(PEER, "Peer", "officer", "[]", NOW, 0, null);
  insert.run(MEMBER, "T*ess", "trial", '["loot"]', NOW, 1, null);
  insert.run(DEPARTED, "Old", "raider", "[]", NOW, 0, NOW);
  insert.run(TRIAL_MEMBER, "Novice", "trial", "[]", NOW, 0, null);
  database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Tess', 'Thorn', 'mage', '', 'ranged', 1)").run(MEMBER);
  database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Alt', 'Name', 'warrior', '', 'melee', 0)").run(MEMBER);
  database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main, archived_at) VALUES (?, 'Gone', 'Main', 'priest', '', 'healer', 1, ?)").run(MEMBER, NOW);
  database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Alt', 'Only', 'warrior', '', 'melee', 0)").run(TRIAL_MEMBER);
  database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main, archived_at) VALUES (?, 'Old', 'Main', 'priest', '', 'healer', 1, ?)").run(TRIAL_MEMBER, NOW);
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status, held_until) VALUES (10, '2026-12-31T02:00:00Z', '2026-12-31T04:00:00Z', 'Hyjal', 'Hyjal', 20, 0, 'planned', '2026-12-20T18:00:00Z')").run();

  const env = { DB: d1, DISCORD_GUILD_ID: "200000000000000001", DISCORD_BOT_TOKEN: "test-token", DISCORD_OFFICERS_CHANNEL_ID: OFFICERS_CHANNEL };
  const askRank = (services: Context.Context<MemberRank> | ((call: { readonly id: string } | undefined) => Context.Context<MemberRank>), args: Schema.Json, id = "call-1") => runPure(effectTools(env, chatTool(setMemberRankAction, services)).run(JSON.stringify(args), { id }));
  const askCrew = (services: Context.Context<MemberCrew> | ((call: { readonly id: string } | undefined) => Context.Context<MemberCrew>), args: Schema.Json, id = "call-1") => runPure(effectTools(env, chatTool(setMemberCrewAction, services)).run(JSON.stringify(args), { id }));
  const askTrial = (services: Context.Context<TrialReview>, args: Schema.Json, id = "call-1") => runPure(effectTools(env, chatTool(openTrialReviewAction, services)).run(JSON.stringify(args), { id }));
  const askAddon = (services: Context.Context<LootAddon> | ((call: { readonly id: string } | undefined) => Context.Context<LootAddon>), args: Schema.Json, id = "call-1") => runPure(effectTools(env, chatTool(manageLootAddonAction, services)).run(JSON.stringify(args), { id }));

  const access = async (requester: string, requestId = "req-1", transport: typeof fetch = unexpected, channelId?: string) => ({
    ...officerMembersAccess(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { requester, requestId, channelId, now: NOW }),
    addon: officerLootAddonAccess(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { requester, requestId, channelId, now: NOW }),
  });

  const rowOf = (id = MEMBER) => database.prepare("SELECT rank, founding, duties FROM members WHERE id = ?").get(id);

  const matching = await runIn(env, setMemberRankAction, { memberId: MEMBER, rank: "trial", characterName: "tess  THORN", className: "Mage", raidRole: "ranged" }, (await access(GM)).rank(undefined));

  assert.ok(Result.isSuccess(matching));
  assert.equal(matching.success.outcome, "unchanged");

  const aliasMismatch = await runIn(env, setMemberRankAction, { memberId: MEMBER, rank: "trial", characterName: "T*ess" }, (await access(GM)).rank(undefined));

  assert.ok(Result.isFailure(aliasMismatch) && !(aliasMismatch.failure instanceof InvalidInput));
  assert.match(aliasMismatch.failure.error, /two parts/u);

  for (const characterName of ["Alt Only", "Old Main"] as const) {
    const mismatch = await runIn(env, setMemberRankAction, { memberId: TRIAL_MEMBER, rank: "trial", characterName }, (await access(GM)).rank(undefined));

    assert.ok(Result.isFailure(mismatch) && !(mismatch.failure instanceof InvalidInput), characterName);
    assert.match(mismatch.failure.error, /no main character/u, characterName);
  }

  const sameFounding = await runIn(env, setMemberRankAction, { memberId: MEMBER, rank: "trial", founding: true }, (await access(GM)).rank(undefined));

  assert.ok(Result.isSuccess(sameFounding));
  assert.equal(sameFounding.success.outcome, "unchanged");
  assert.equal(await askRank((await access(GM)).rank, { memberId: MEMBER, rank: "trial", founding: true }), JSON.stringify(sameFounding.success));

  const retained = await runIn(env, setMemberRankAction, { memberId: MEMBER, rank: "raider" }, (await access(GM, "req-retain")).rank({ id: "c1" }));

  assert.ok(Result.isSuccess(retained));
  assert.equal(retained.success.outcome, "set");
  assert.equal(retained.success.member, "T\\*ess");
  assert.equal(retained.success.duties, "Loot & Gear Officer");
  assert.deepEqual({ ...rowOf() }, { rank: "raider", founding: 1, duties: '["loot"]' });

  const clearedFounding = await runIn(env, setMemberRankAction, { memberId: MEMBER, rank: "raider", founding: false }, (await access(GM, "req-founding")).rank({ id: "c2" }));

  assert.ok(Result.isSuccess(clearedFounding));
  assert.equal(rowOf()?.["founding"], 0);
  assert.equal(rowOf()?.["duties"], '["loot"]');

  const officerChange = await runIn(env, setMemberRankAction, { memberId: MEMBER, rank: "reserve" }, (await access(OFFICER, "req-off")).rank({ id: "c3" }));

  assert.ok(Result.isSuccess(officerChange));
  assert.equal(officerChange.success.outcome, "set");
  assert.equal(officerChange.success.duties, "Loot & Gear Officer");
  assert.match(officerChange.success.message, /Reserve with Loot & Gear Officer/u);
  assert.deepEqual({ ...rowOf() }, { rank: "reserve", founding: 0, duties: '["loot"]' });

  for (const [args, pattern] of [
    [{ memberId: MEMBER, rank: "officer" }, /GM/u],
    [{ memberId: MEMBER, rank: "raider", duties: ["loot"] }, /GM/u],
    [{ memberId: PEER, rank: "raider" }, /GM/u],
    [{ memberId: GM, rank: "raider" }, /GM/u],
    [{ memberId: OFFICER, rank: "raider" }, /own rank/u],
    [{ memberId: DEPARTED, rank: "raider" }, /active roster/u],
  ] as const) {
    const blockedCall = await runIn(env, setMemberRankAction, args, (await access(OFFICER, "req-refuse")).rank(undefined));

    assert.ok(Result.isFailure(blockedCall) && !(blockedCall.failure instanceof InvalidInput));
    assert.match(blockedCall.failure.error, pattern);
  }

  const nonOfficer = await runIn(env, setMemberRankAction, { memberId: MEMBER, rank: "raider" }, (await access(MEMBER, "req-denied")).rank(undefined));

  assert.ok(Result.isFailure(nonOfficer) && !(nonOfficer.failure instanceof InvalidInput));
  assert.equal(nonOfficer.failure.error, "Only current officers and the GM can do this. Nothing was changed.");

  const unknownDuty = await runIn(env, setMemberRankAction, { memberId: MEMBER, rank: "raider", duties: ["legacy"] }, (await access(GM, "req-legacy")).rank(undefined));

  assert.ok(Result.isFailure(unknownDuty) && !(unknownDuty.failure instanceof InvalidInput));
  assert.match(unknownDuty.failure.error, /Duties must be from:/u);

  for (const [index, raw] of ["not json", "", "{}", "null", "123", '"loot"', "[1]", '["loot", 2]'].entries()) {
    database.prepare("UPDATE members SET rank = 'trial', duties = ? WHERE id = ?").run(raw, MEMBER);

    const same = await runIn(env, setMemberRankAction, { memberId: MEMBER, rank: "trial", duties: [] }, (await access(GM)).rank(undefined));

    assert.ok(Result.isSuccess(same));
    assert.equal(same.success.outcome, "unchanged", raw);

    const updated = await runIn(env, setMemberRankAction, { memberId: MEMBER, rank: "raider" }, (await access(GM, `req-bad-${index}`)).rank({ id: "c1" }));

    assert.ok(Result.isSuccess(updated));
    assert.equal(updated.success.outcome, "set", raw);
    assert.equal(updated.success.duties, "no duties", raw);
  }

  database.prepare("UPDATE members SET rank = 'trial', duties = '[1]' WHERE id = ?").run(MEMBER);
  const officerNonStrings = await runIn(env, setMemberRankAction, { memberId: MEMBER, rank: "raider" }, (await access(OFFICER, "req-off-bad")).rank({ id: "c1" }));

  assert.ok(Result.isSuccess(officerNonStrings));
  assert.equal(officerNonStrings.success.outcome, "set");
  assert.equal(officerNonStrings.success.duties, "no duties");

  const crewDone = JSON.parse(await askCrew((await access(OFFICER, "req-crew")).crew, { memberId: MEMBER, crew: "amber" }, "crew-1"));

  assert.equal(crewDone.outcome, "set");
  assert.equal(crewDone.member, "T\\*ess");
  assert.equal(database.prepare("SELECT crew FROM members WHERE id = ?").get(MEMBER)?.["crew"], "amber");
  assert.equal(JSON.parse(await askCrew((await access(OFFICER, "req-crew")).crew, { memberId: MEMBER, crew: "none" }, "crew-2")).outcome, "set");
  assert.equal(database.prepare("SELECT crew FROM members WHERE id = ?").get(MEMBER)?.["crew"], null);

  const opened = JSON.parse(await askTrial((await access(OFFICER)).trial, { memberId: TRIAL_MEMBER }));
  const openedAgain = JSON.parse(await askTrial((await access(OFFICER)).trial, { memberId: TRIAL_MEMBER }));

  assert.equal(opened.outcome, "opened");
  assert.equal(openedAgain.outcome, "already_open");
  assert.equal(openedAgain.reviewId, opened.reviewId);

  let dmPosts = 0;

  const dmTransport: typeof fetch = async input => {
    const url = input instanceof Request ? input.url : String(input);

    if (url.endsWith("/users/@me/channels")) return Response.json({ id: "600000000000000099" });
    dmPosts++;

    return Response.json({ id: "700000000000000099" });
  };

  const addonAccess = await access(OFFICER, "req-addon", dmTransport, OFFICERS_CHANNEL);
  const firstLink = await askAddon(addonAccess.addon, { action: "link" }, "link-1");
  const repeatLink = await askAddon(addonAccess.addon, { action: "link" }, "link-1");

  assert.equal(JSON.parse(firstLink).outcome, "sent");
  assert.equal(repeatLink, firstLink);
  assert.equal(dmPosts, 1);

  const uncertainTransport: typeof fetch = async input => {
    const url = input instanceof Request ? input.url : String(input);

    return url.endsWith("/users/@me/channels") ? Response.json({ id: "600000000000000098" }) : new Response("busy", { status: 502 });
  };

  const uncertain = await askAddon((await access(OFFICER, "req-addon-502", uncertainTransport)).addon, { action: "link" }, "link-502");

  assert.match(uncertain, /could not confirm delivery/u);
  assert.equal(database.prepare("SELECT dm_sent FROM addon_link_codes WHERE dm_sent IS NULL").all().length, 1);

  assert.match(await askAddon((await access(OFFICER, "req-held", unexpected, "500000000000000099")).addon, { action: "held", raid: 10 }), /No raid matches that/u);
  assert.doesNotMatch(await askAddon(addonAccess.addon, { action: "held", raid: 10 }), /No raid matches that/u);

  database.prepare("UPDATE members SET rank = 'raider' WHERE id = ?").run(OFFICER);
  assert.equal(await askRank(addonAccess.rank, { memberId: MEMBER, rank: "reserve" }), DENIED);
  assert.equal(await askCrew(addonAccess.crew, { memberId: MEMBER, crew: "onyx" }), DENIED);
  assert.equal(await askTrial(addonAccess.trial, { memberId: TRIAL_MEMBER }), DENIED);
  assert.equal(await askAddon(addonAccess.addon, { action: "unlink" }), DENIED);
});

test("a crew change passes the call key, takes none as no crew, says what the Discord command says, and propagates defects", async () => {
  const given: (readonly [string, CrewSlug | null, string])[] = [];

  const services = (result: CrewResult) => (call: { readonly id: string } | undefined) => crewServices({
    callKey: () => Effect.succeed(`key-${call?.id ?? "none"}`),
    setCrew: (memberId, crew, key) => {
      given.push([memberId, crew, key]);

      return Effect.succeed(result);
    },
  });

  assert.equal(await askCrew(services({ kind: "set", member: "Tess", roles: "updated", text: "Tess is now in no crew." }), { memberId: MEMBER, crew: "none" }), JSON.stringify({ outcome: "set", member: "Tess", crew: "none", discordRoles: "updated", message: "Tess is now in no crew." }));
  await askCrew(services({ kind: "set", member: "Tess", roles: "failed", text: "x" }), { memberId: MEMBER, crew: "amber" }, "call-2");
  assert.deepEqual(given, [[MEMBER, null, "key-call-1"], [MEMBER, "amber", "key-call-2"]]);
  assert.equal(await askCrew(services({ kind: "refused", text: "That member is not on the active roster. Nothing was changed." }), { memberId: MEMBER, crew: "onyx" }), JSON.stringify({ error: "That member is not on the active roster. Nothing was changed." }));

  const fault = new Error("D1 crew unavailable");
  const failing = crewServices({ callKey: () => Effect.succeed("k1"), setCrew: () => Effect.promise(() => Promise.reject(fault)) });

  await assert.rejects(askCrew(failing, { memberId: MEMBER, crew: "onyx" }), error => error === fault);
});

test("a trial review opens once, refuses the caller's own trial and a non-trial, and propagates defects", async () => {
  const trial = { id: 5, targetId: MEMBER, targetName: "Tess", status: "open" as const, decision: null, extensionNights: 0, threadId: null, evidence: { attendance: {}, raids: 0 }, scores: [] };

  const review = (outcome: TrialReviewAccess["outcome"]) => trialServices({
    openTrialReview: () => Effect.succeed(outcome === "opened" || outcome === "already_open" ? { outcome, review: trial, staff: [] } : { outcome }),
  });

  assert.equal(await askTrial(review("opened"), { memberId: MEMBER }), JSON.stringify({ outcome: "opened", reviewId: 5, message: "The trial review is open. The officer gives their own score with /officer members trial in Discord." }));
  assert.match(await askTrial(review("already_open"), { memberId: MEMBER }), /^\{"outcome":"already_open","reviewId":5,/u);
  assert.match(await askTrial(review("self"), { memberId: MEMBER }), /cannot review your own trial/u);
  assert.match(await askTrial(review("not_authorized"), { memberId: MEMBER }), /Only an officer or the GM can open a trial review/u);
  assert.match(await askTrial(review("not_trial"), { memberId: MEMBER }), /not an active trial/u);

  const fault = new Error("D1 trial unavailable");
  const failing = trialServices({ openTrialReview: () => Effect.promise(() => Promise.reject(fault)) });

  await assert.rejects(askTrial(failing, { memberId: MEMBER }), error => error === fault);
});

test("the addon link goes to the officer's direct messages only, held events stay scoped, and defects propagate", async () => {
  const sent: (readonly [string, string])[] = [];
  const issuedKeys: string[] = [];

  const services = (delivered: boolean | null, moved = 0, issue: LinkCodeIssue = { outcome: "ok", code: "ABC-123" }) => (call: { readonly id: string } | undefined) => addonServices({
    callKey: () => Effect.succeed(`key-${call?.id ?? "none"}`),
    issueCode: key => {
      issuedKeys.push(key);

      return Effect.succeed(issue);
    },
    sendCode: (code, key) => {
      sent.push([code, key]);

      return Effect.succeed(delivered);
    },
    revoke: () => Effect.succeed(2),
    unlinked: count => `Unlinked ${count}.`,
    held: () => Effect.succeed("No held events."),
    heldRaid: id => Effect.succeed(id === 1 ? { id: 1, label: "Raid one" } : null),
    moveHeld: (raid, uploader) => Effect.succeed({ moved, text: `${raid.label} ${uploader ?? "any"}` }),
  });

  const link = await runFake(chatTool(manageLootAddonAction, services(true)).run('{"action":"link","__proto__":{"extra":true}}', { id: "call-link" }));

  assert.equal(link, JSON.stringify({ outcome: "sent", message: "I sent the link code to you in a direct message. It works once for 10 minutes. Do not post it here." }));
  assert.ok(!link.includes("ABC-123"));
  assert.deepEqual(issuedKeys, ["key-call-link"]);
  assert.deepEqual(sent, [["ABC-123", "key-call-link"]]);
  assert.equal(await askAddon(services(false), { action: "link" }), JSON.stringify({ error: "I could not send you a direct message. Open your DMs from this server and ask again. The code was not shown." }));
  assert.equal(await askAddon(services(null), { action: "link" }), JSON.stringify({ error: "I could not confirm delivery. Check your direct messages before you ask for another code." }));
  assert.equal(await askAddon(addonServices({ callKey: () => Effect.succeed("k1"), issueCode: () => Effect.succeed({ outcome: "refused", text: "Only officers." }), sendCode: unexpected }), { action: "link" }), JSON.stringify({ error: "Only officers. Nothing was changed." }));
  assert.equal(await askAddon(addonServices({ callKey: () => Effect.succeed("k1"), issueCode: () => Effect.succeed({ outcome: "repeat", sent: true }), sendCode: unexpected }), { action: "link" }), JSON.stringify({ outcome: "sent", message: "I sent the link code to you in a direct message. It works once for 10 minutes. Do not post it here." }));
  assert.equal(await askAddon(addonServices({ callKey: () => Effect.succeed("k1"), issueCode: () => Effect.succeed({ outcome: "repeat", sent: false }), sendCode: unexpected }), { action: "link" }), JSON.stringify({ error: "I could not send you a direct message. Open your DMs from this server and ask again. The code was not shown." }));
  assert.equal(await askAddon(addonServices({ callKey: () => Effect.succeed("k1"), issueCode: () => Effect.succeed({ outcome: "repeat", sent: null }), sendCode: unexpected }), { action: "link" }), JSON.stringify({ error: "I could not confirm delivery. Check your direct messages before you ask for another code." }));
  assert.equal(await askAddon(addonServices({ revoke: () => Effect.succeed(2), unlinked: count => `Unlinked ${count}.` }), { action: "unlink" }), JSON.stringify({ outcome: "unlinked", count: 2, message: "Unlinked 2." }));
  assert.equal(await askAddon(addonServices({ revoke: () => Effect.succeed(0), unlinked: count => `Unlinked ${count}.` }), { action: "unlink" }), JSON.stringify({ outcome: "unchanged", count: 0, message: "Unlinked 0." }));
  assert.equal(await askAddon(addonServices({ held: () => Effect.succeed("No held events.") }), { action: "held" }), JSON.stringify({ outcome: "listed", message: "No held events." }));
  assert.equal(await askAddon(addonServices({ heldRaid: () => Effect.succeed({ id: 1, label: "Raid one" }), moveHeld: (raid, uploader) => Effect.succeed({ moved: 3, text: `${raid.label} ${uploader ?? "any"}` }) }), { action: "held", raid: 1, uploader: "abcd" }), JSON.stringify({ outcome: "assigned", moved: 3, message: "Raid one abcd" }));
  assert.equal(await askAddon(addonServices({ heldRaid: () => Effect.succeed({ id: 1, label: "Raid one" }), moveHeld: (raid, uploader) => Effect.succeed({ moved: 1, text: `${raid.label} ${uploader ?? "any"}` }) }), { action: "held", raid: 1, uploader: " ab " }), JSON.stringify({ outcome: "assigned", moved: 1, message: "Raid one  ab " }));
  assert.equal(await askAddon(addonServices({ heldRaid: () => Effect.succeed({ id: 1, label: "Raid one" }), moveHeld: (raid, uploader) => Effect.succeed({ moved: 0, text: `${raid.label} ${uploader ?? "any"}` }) }), { action: "held", raid: 1 }), JSON.stringify({ error: "Raid one any" }));
  assert.match(await askAddon(addonServices({ heldRaid: () => Effect.succeed(null) }), { action: "held", raid: 2 }), /^\{"error":"No raid matches that\./u);

  const fault = new LeaseLost("addon lease lost");
  const failing = addonServices({ callKey: () => Effect.succeed("k1"), issueCode: () => Effect.promise(() => Promise.reject(fault)) });

  await assert.rejects(askAddon(failing, { action: "link" }), error => error === fault);
});

test("an incident is recorded under the key of the call, resolves once without reading a call key, and propagates defects", async () => {
  const given: Omit<IncidentInput, "now">[] = [];
  const refusals = { not_authorized: "Only officers.", invalid: "Pick one.", missing_raid: "No raid.", unknown_member: "No member.", unknown_copy: "No copy." };

  const writeServices = (result: RecordOutcome) => incidentWriteServices({
    incidentLine: row => `Incident ${row.id}`,
    refusals,
    record: input => {
      given.push(input);

      return Effect.succeed(result);
    },
  }, () => Effect.succeed("key-call-1"));

  const resolvedInputs: { readonly id: number; readonly resolution: string }[] = [];

  const resolveServices = (resolved: ResolveOutcome) => incidentWriteServices({
    incidentLine: row => `Incident ${row.id}`,
    refusals,
    resolve: input => {
      resolvedInputs.push(input);

      return Effect.succeed(resolved);
    },
  });

  const exactHundred = "a".repeat(100);
  const args = { action: "record", summary: "  It happened.  ", item: "  Fixture Blade  ", raid: 3 } as const;

  assert.equal(await askIncidentWrite(writeServices({ outcome: "recorded", incident }), args), JSON.stringify({ outcome: "recorded", id: 4, line: "Incident 4", message: "Incident recorded. It changes nobody's credit or turn." }));
  assert.equal(await askIncidentWrite(writeServices({ outcome: "recorded", incident }), { action: "record", summary: "x", item: `  ${exactHundred}  ` }), JSON.stringify({ outcome: "recorded", id: 4, line: "Incident 4", message: "Incident recorded. It changes nobody's credit or turn." }));
  assert.deepEqual(given, [
    { kind: "other", raidId: 3, itemName: "Fixture Blade", slotKey: null, summary: "It happened.", fromMemberId: null, toMemberId: null, key: "chat:key-call-1" },
    { kind: "other", raidId: null, itemName: exactHundred, slotKey: null, summary: "x", fromMemberId: null, toMemberId: null, key: "chat:key-call-1" },
  ]);
  assert.match(await askIncidentWrite(writeServices({ outcome: "already_recorded", incident }), args), /^\{"outcome":"already_recorded","id":4,"line":"Incident 4","message":"That incident was recorded already\./u);
  assert.equal(await askIncidentWrite(writeServices({ outcome: "unknown_copy" }), args), JSON.stringify({ error: "No copy. Nothing was recorded." }));

  assert.equal(await askIncidentWrite(resolveServices({ outcome: "resolved", incident }), { action: "resolve", id: 4, resolution: "  Traded back.  " }), JSON.stringify({ outcome: "resolved", line: "Incident 4", message: "Resolution saved. It changes nobody's credit or turn." }));
  assert.deepEqual(resolvedInputs, [{ id: 4, resolution: "Traded back." }]);
  assert.match(await askIncidentWrite(resolveServices({ outcome: "already_resolved", incident }), { action: "resolve", id: 4, resolution: "Other." }), /^\{"outcome":"unchanged","line":"Incident 4","message":"That incident has a resolution already\./u);
  assert.equal(await askIncidentWrite(resolveServices({ outcome: "not_found" }), { action: "resolve", id: 9, resolution: "x" }), JSON.stringify({ error: "There is no incident #9. Nothing was changed." }));
  assert.equal(await askIncidentWrite(resolveServices({ outcome: "invalid" }), { action: "resolve", id: 4, resolution: "x" }), JSON.stringify({ error: "Give the resolution in 1 to 500 letters. Nothing was changed." }));
  assert.equal(await askIncidentWrite(resolveServices({ outcome: "not_authorized" }), { action: "resolve", id: 4, resolution: "x" }), JSON.stringify({ error: "Only officers. Nothing was changed." }));

  const direct = await run(manageLootIncidentAction, { action: "resolve", id: 9, resolution: "x" }, resolveServices({ outcome: "not_found" }));

  assert.ok(Result.isFailure(direct) && !(direct.failure instanceof InvalidInput));
  assert.deepEqual(direct.failure, { error: "There is no incident #9. Nothing was changed." });

  const fault = new Error("D1 write unavailable");
  const failing = incidentWriteServices({ record: () => Effect.promise(() => Promise.reject(fault)) }, () => Effect.succeed("key-call-1"));

  await assert.rejects(askIncidentWrite(failing, args), error => error === fault);
});

test("the incident list and the award copies are read for an officer only, newest first, 25 at most", async () => {
  const filters: ListFilter[] = [];
  const copy = { slotKey: "Creature-0-1:1", raidId: 3, raidStartsAt: NOW, itemName: "Fixture Blade", boss: "Anetheron", winnerName: null, state: "unclaimed" as const };

  const services = (rows: readonly Incident[] | null) => incidentReadServices({
    incidentLine: row => `Incident ${row.id}`,
    copyLine: row => `Copy ${row.slotKey}`,
    notAuthorized: "Only officers.",
    list: filter => {
      filters.push(filter);

      return Effect.succeed(rows);
    },
    recentCopies: () => Effect.succeed(rows === null ? null : [copy]),
  });

  assert.equal(await askIncidentRead(services([incident]), {}), JSON.stringify({ incidents: [{ id: 4, kind: "other", raid: 3, item: "Fixture Blade", from: null, to: null, summary: "It happened.", source: "officer", resolution: null, line: "Incident 4" }] }));
  await askIncidentRead(services([]), { show: "all", raid: 3 });
  assert.deepEqual(filters, [{ open: true, raidId: null, limit: 25 }, { open: false, raidId: 3, limit: 25 }]);
  assert.equal(await askIncidentRead(services([incident]), { show: "copies" }), JSON.stringify({ copies: [{ copy: "Creature-0-1:1", raid: 3, item: "Fixture Blade", boss: "Anetheron", winner: null, state: "unclaimed", line: "Copy Creature-0-1:1" }] }));
  assert.equal(await askIncidentRead(services(null), {}), JSON.stringify({ error: "Only officers." }));
  assert.equal(await askIncidentRead(services(null), { show: "copies" }), JSON.stringify({ error: "Only officers." }));

  const fault = new Error("D1 read unavailable");
  const failing = incidentReadServices({ list: () => Effect.promise(() => Promise.reject(fault)) });

  await assert.rejects(askIncidentRead(failing, {}), error => error === fault);
});

test("a bench mark is saved or removed, a settled raid is counted again, and refusals skip recount", async () => {
  const marks: Omit<BenchInput, "now">[] = [];
  const mark = { raidId: 1, memberId: MEMBER, name: "Tess", fromMinute: 0, toMinute: 90, recordedBy: GM, recordedAt: NOW };

  const services = (recounted: boolean, removeResult: BenchOutcome = { outcome: "not_marked" }) => benchServices({
    markBench: input => {
      marks.push(input);

      return Effect.succeed({ outcome: "marked" as const, mark });
    },
    removeAndRecount: () => Effect.succeed("mark" in removeResult ? { ...removeResult, recounted } : removeResult),
    benchLine: row => `Bench ${row.name}`,
    refusals: { not_authorized: "A", missing_raid: "B", invalid: "C", unknown_member: "D", not_marked: "Not on the bench." },
    recount: () => Effect.succeed(recounted),
    recounted: "Recounted.",
  });

  assert.equal(await askBench(services(false), { raid: 1, memberId: MEMBER, toMinute: 90 }), JSON.stringify({ outcome: "marked", line: "Bench Tess", message: "Bench saved." }));
  assert.deepEqual(marks, [{ raidId: 1, memberId: MEMBER, fromMinute: null, toMinute: 90 }]);
  assert.equal(await askBench(services(true), { raid: 1, memberId: MEMBER }), JSON.stringify({ outcome: "marked", line: "Bench Tess", message: "Bench saved. Recounted." }));
  assert.equal(await askBench(services(true, { outcome: "removed", mark }), { raid: 1, memberId: MEMBER, remove: true }), JSON.stringify({ outcome: "removed", line: "Bench Tess", message: "Taken off the bench. Recounted." }));

  const refusedRemove = benchServices({
    removeAndRecount: () => Effect.succeed({ outcome: "not_marked" as const }),
    refusals: { not_authorized: "A", missing_raid: "B", invalid: "C", unknown_member: "D", not_marked: "Not on the bench." },
    recount: unexpected,
  });

  assert.equal(await askBench(refusedRemove, { raid: 1, memberId: MEMBER, remove: true }), JSON.stringify({ error: "Not on the bench. Nothing was changed." }));

  const fault = new Error("recount failed");

  const failing = benchServices({
    markBench: () => Effect.succeed({ outcome: "marked" as const, mark }),
    recount: () => Effect.promise(() => Promise.reject(fault)),
  });

  await assert.rejects(askBench(failing, { raid: 1, memberId: MEMBER }), error => error === fault);
});

test("officerRecordsAccess preserves D1 officer checks, idempotent incident recording, reads, and bench updates", async t => {
  const OFFICER = "300000000000000003";
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  const insert = database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, founding, left_at) VALUES (?, ?, ?, ?, ?, ?, ?)");

  insert.run(GM, "Leader", "gm", "[]", NOW, 0, null);
  insert.run(OFFICER, "StandIn", "officer", "[]", NOW, 0, null);
  insert.run(MEMBER, "Tess", "raider", "[]", NOW, 0, null);
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (1, '2026-12-15T10:00:00.000Z', '2026-12-15T12:00:00.000Z', 'Hyjal', 25, 'ended')").run();
  database.prepare("INSERT INTO addon_awards (slot_key, raid_id, ord, item_id, item_name, boss, winner_name, winner_member_id, state, settled_at) VALUES ('Creature-0-1:1', 1, 1, 7001, 'Fixture Blade', 'Anetheron', 'Tess', ?, 'delivered', ?)").run(MEMBER, NOW);

  const access = async (requester: string, requestId = "req-rec") => ({
    ...officerRecordsAccess({ requester, requestId, now: NOW }),
    ...officerLootIncidentsAccess({ requester, requestId, now: NOW }),
  });

  const officerAccess = await access(OFFICER);
  const member = await access(MEMBER);

  assert.equal(await runPure(effectTools(d1, chatTool(lootIncidentsAction, member.incidents)).run("{}")), DENIED);
  assert.equal(await runPure(effectTools(d1, chatTool(manageLootIncidentAction, member.manageIncident)).run(JSON.stringify({ action: "record", summary: "x", item: "y" }), { id: "c1" })), DENIED);
  assert.equal(await runPure(effectTools(d1, chatTool(markBenchAction, member.bench)).run(JSON.stringify({ raid: 1, memberId: MEMBER }))), DENIED);

  const copies = JSON.parse(await runPure(effectTools(d1, chatTool(lootIncidentsAction, officerAccess.incidents)).run(JSON.stringify({ show: "copies", raid: 1 }))));

  assert.equal(copies.copies.length, 1);
  assert.equal(copies.copies[0].copy, "Creature-0-1:1");

  const manage = chatTool(manageLootIncidentAction, officerAccess.manageIncident);
  const recordArgs = JSON.stringify({ action: "record", kind: "wrong_delivery", summary: "  Wrong recipient.  ", copy: "Creature-0-1:1", toMemberId: MEMBER });
  const first = JSON.parse(await runPure(effectTools(d1, manage).run(recordArgs, { id: "inc-1" })));
  const retry = JSON.parse(await runPure(effectTools(d1, manage).run(recordArgs, { id: "inc-1" })));

  assert.equal(first.outcome, "recorded");
  assert.equal(retry.outcome, "already_recorded");
  assert.equal(retry.id, first.id);
  assert.equal(Number(database.prepare("SELECT COUNT(*) AS n FROM loot_incidents").get()?.["n"]), 1);

  const resolved = JSON.parse(await runPure(effectTools(d1, manage).run(JSON.stringify({ action: "resolve", id: first.id, resolution: "  Traded back.  " }), { id: "res-1" })));
  const again = JSON.parse(await runPure(effectTools(d1, manage).run(JSON.stringify({ action: "resolve", id: first.id, resolution: "Other." }), { id: "res-2" })));

  assert.equal(resolved.outcome, "resolved");
  assert.equal(again.outcome, "unchanged");

  const open = JSON.parse(await runPure(effectTools(d1, chatTool(lootIncidentsAction, officerAccess.incidents)).run("{}")));
  const all = JSON.parse(await runPure(effectTools(d1, chatTool(lootIncidentsAction, officerAccess.incidents)).run(JSON.stringify({ show: "all", raid: 1 }))));

  assert.deepEqual(open.incidents, []);
  assert.equal(all.incidents.length, 1);
  assert.equal(all.incidents[0].resolution, "Traded back.");

  const bench = chatTool(markBenchAction, officerAccess.bench);

  assert.equal(JSON.parse(await runPure(effectTools(d1, bench).run(JSON.stringify({ raid: 1, memberId: MEMBER, toMinute: 90 })))).outcome, "marked");
  assert.equal(JSON.parse(await runPure(effectTools(d1, bench).run(JSON.stringify({ raid: 1, memberId: MEMBER, remove: true })))).outcome, "removed");
  assert.equal(Number(database.prepare("SELECT COUNT(*) AS n FROM raid_bench_marks").get()?.["n"]), 0);

  database.prepare("UPDATE members SET rank = 'raider' WHERE id = ?").run(OFFICER);
  assert.equal(await runPure(effectTools(d1, chatTool(lootIncidentsAction, officerAccess.incidents)).run("{}")), DENIED);
  assert.equal(await runPure(effectTools(d1, manage).run(recordArgs, { id: "inc-2" })), DENIED);
  assert.equal(await runPure(effectTools(d1, bench).run(JSON.stringify({ raid: 1, memberId: MEMBER }))), DENIED);
});

const DiscordBenchReply = Schema.Struct({
  type: Schema.Literal(4),
  data: Schema.Struct({
    content: Schema.String,
    flags: Schema.Literal(64),
    allowed_mentions: Schema.Struct({ parse: Schema.Tuple([]) }),
  }),
});

const DISCORD_BENCH_FAILED = "The bot didn't get an answer. Try again in a minute.";

const BENCH_RAID_START = Date.parse("2026-09-18T17:00:00.000Z") / 1000;

const BENCH_UPLOAD = "2026-09-18T19:10:00.000Z";

const BENCH_NOW = "2026-09-21T01:00:00.000Z";

function benchCommandContext(db: D1Database, now: string): CommandContext {
  // SAFETY: synthetic CommandEnv supplies only the D1 binding read by handleLootRecordsCommand.
  const env = { DB: db } as WithDb<CommandContext["env"]>;

  return {
    env,
    context: { waitUntil: () => {} },
    transport: withDiscordGlobalLimit(() => Promise.reject(new Error("unexpected transport call")), createDiscordGlobalLimit()),
    now,
  };
}

async function openBenchWorld() {
  const OFFICER = "300000000000000003";
  const BENCH_ONLY = "300000000000000004";
  const DEPARTED = "300000000000000005";
  const { database, d1 } = openMigratedDatabase();

  const insertMember = database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, founding, left_at) VALUES (?, ?, ?, ?, ?, ?, ?)");

  insertMember.run(GM, "Leader", "gm", "[]", "2026-01-01T00:00:00.000Z", 0, null);
  insertMember.run(OFFICER, "StandIn", "officer", "[]", "2026-01-01T00:00:00.000Z", 0, null);
  insertMember.run(MEMBER, "Tess", "raider", "[]", "2026-01-01T00:00:00.000Z", 0, null);
  insertMember.run(BENCH_ONLY, "Bram", "raider", "[]", "2026-01-01T00:00:00.000Z", 0, null);
  insertMember.run(DEPARTED, "Old", "raider", "[]", "2026-01-01T00:00:00.000Z", 0, BENCH_NOW);

  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Tess', 'Thorn', 'mage', '', 'ranged', 1)").run(MEMBER);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (2, ?, 'Bram', 'Vale', 'warrior', '', 'melee', 1)").run(BENCH_ONLY);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (3, ?, 'Stand', 'In', 'priest', '', 'healer', 1)").run(OFFICER);

  const insertRaid = database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (?, ?, ?, ?, 10, ?)");

  insertRaid.run(1, "2026-09-18T17:00:00.000Z", "2026-09-18T19:00:00.000Z", "Settled", "done");
  insertRaid.run(2, "2026-09-19T17:00:00.000Z", "2026-09-19T19:00:00.000Z", "Unsettled", "done");
  insertRaid.run(3, "2026-09-20T17:00:00.000Z", "2026-09-20T19:00:00.000Z", "Cancelled", "cancelled");

  const issued = await runTestEffect(d1, issueLinkCode(OFFICER, BENCH_UPLOAD));

  if (issued.outcome !== "ok") assert.fail("expected link code");
  const redeemed = await runTestEffect(d1, redeemLinkCode(issued.code, "Synthetic PC", BENCH_UPLOAD));

  if (redeemed.outcome !== "ok") assert.fail("expected redeem token");
  const authenticated = await runTestEffect(d1, authenticateAddonDevice(redeemed.token));

  if (authenticated.outcome !== "ok") assert.fail("expected authenticated device");

  const events = Array.from({ length: 8 }, (_, index) => ({
    seq: (index + 1) * 10,
    kind: "roster",
    at: BENCH_RAID_START + index * 300,
    members: [{ name: "Tess Thorn", class: "MAGE", online: true, zone: "Settled" }],
  }));

  await runTestEffect(d1, storeAddonEvents(authenticated.device, "install-bench-012345", events, BENCH_UPLOAD));

  for (;;) {
    const settled = await runTestEffect(d1, settle(1, "2026-09-19T01:00:00.000Z", { officers: "500000000000000001", raid: "500000000000000002" }));

    if (settled.outcome !== "more") break;
  }

  assert.equal(database.prepare("SELECT state FROM addon_raid_settlements WHERE raid_id = 1").get()?.["state"], "settled");

  const wrapped = wrapBenchDb(d1);

  const snapshot = () => ({
    marks: database.prepare("SELECT raid_id, member_id, from_minute, to_minute, recorded_by, recorded_at FROM raid_bench_marks ORDER BY raid_id, member_id").all().map(row => ({ ...row })),
    attendance: database.prepare("SELECT raid_id, member_id, status, minutes, source FROM attendance ORDER BY raid_id, member_id").all().map(row => ({ ...row })),
  });

  const runDiscord = async (actorId: string, values: ReadonlyMap<string, string | number | boolean>, db: D1Database = wrapped.db) => {
    const menu: CommandInput = {
      id: "800000000000000001",
      actorId,
      token: "synthetic-token",
      channelId: "800000000000000002",
      guildId: "200000000000000001",
      name: "officer",
      path: ["officer", "raid", "bench"],
      values,
      users: {},
    };

    const routed = await runTestEffect(db, routeCommand(menu, BENCH_NOW));
    const response = await runTestEffect(db, handleLootRecordsCommand(routed, benchCommandContext(db, BENCH_NOW)));

    assert.ok(response !== null);

    return Schema.decodeUnknownSync(DiscordBenchReply)(await response.json());
  };

  const runChat = async (requester: string, args: Schema.Json, db: D1Database = wrapped.db) =>
    runPure(effectTools(db, chatTool(markBenchAction, (officerRecordsAccess({ requester, requestId: "req-bench", now: BENCH_NOW })).bench)).run(JSON.stringify(args), { id: "bench-call" }));

  return {
    OFFICER,
    BENCH_ONLY,
    DEPARTED,
    database,
    raw: d1,
    wrapped,
    snapshot,
    runDiscord,
    runChat,
    close: () => database.close(),
  };
}

test("/officer raid bench and mark_bench match on synthetic D1 writes, removals, recounts, and refusals while keeping each interface's wording", async t => {
  const discord = await openBenchWorld();
  const chat = await openBenchWorld();
  t.after(discord.close);
  t.after(chat.close);

  const expectSameState = (label: string, expectedRecounts: number) => {
    assert.deepEqual(discord.snapshot(), chat.snapshot(), label);
    assert.equal(discord.wrapped.recountReads(), expectedRecounts, `${label} (discord recounts)`);
    assert.equal(chat.wrapped.recountReads(), expectedRecounts, `${label} (chat recounts)`);
  };

  expectSameState("initial", 0);
  assert.deepEqual(discord.snapshot().attendance, [{ raid_id: 1, member_id: MEMBER, status: "left_early", minutes: 40, source: "addon" }]);

  const unsettledDiscord = await discord.runDiscord(discord.OFFICER, new Map<string, string | number | boolean>([["member", MEMBER]]));
  const unsettledChat = await chat.runChat(chat.OFFICER, { raid: 2, memberId: MEMBER });
  const wholeLine = "Tess Thorn: bench from minute 0 to minute 120 after the scheduled start (120 min)";

  assert.equal(unsettledDiscord.data.content, `Bench saved. 60 minutes in the raid or on the bench credit the raid; a minute that is both counts once.\n${wholeLine}`);
  assert.equal(unsettledChat, JSON.stringify({ outcome: "marked", line: wholeLine, message: "Bench saved." }));
  expectSameState("unsettled mark", 1);

  const settledDiscord = await discord.runDiscord(discord.OFFICER, new Map<string, string | number | boolean>([["raid", "1"], ["member", MEMBER], ["from", 40], ["to", 70]]));
  const settledChat = await chat.runChat(chat.OFFICER, { raid: 1, memberId: MEMBER, fromMinute: 40, toMinute: 70 });
  const settledLine = "Tess Thorn: bench from minute 40 to minute 70 after the scheduled start (30 min)";

  assert.equal(settledDiscord.data.content, `Bench saved. 60 minutes in the raid or on the bench credit the raid; a minute that is both counts once.\n${settledLine}\n${BENCH_RECOUNTED}`);
  assert.equal(settledChat, JSON.stringify({ outcome: "marked", line: settledLine, message: `Bench saved. ${BENCH_RECOUNTED}` }));
  expectSameState("settled mark", 2);
  assert.deepEqual(discord.snapshot().attendance, [{ raid_id: 1, member_id: MEMBER, status: "left_early", minutes: 70, source: "addon" }]);

  const replaceDiscord = await discord.runDiscord(discord.OFFICER, new Map<string, string | number | boolean>([["raid", "1"], ["member", MEMBER], ["from", 30], ["to", 70]]));
  const replaceChat = await chat.runChat(chat.OFFICER, { raid: 1, memberId: MEMBER, fromMinute: 30, toMinute: 70 });
  const overlapLine = "Tess Thorn: bench from minute 30 to minute 70 after the scheduled start (40 min)";

  assert.equal(replaceDiscord.data.content, `Bench saved. 60 minutes in the raid or on the bench credit the raid; a minute that is both counts once.\n${overlapLine}\n${BENCH_RECOUNTED}`);
  assert.equal(replaceChat, JSON.stringify({ outcome: "marked", line: overlapLine, message: `Bench saved. ${BENCH_RECOUNTED}` }));
  expectSameState("overlap replace", 3);
  assert.deepEqual(discord.snapshot().attendance, [{ raid_id: 1, member_id: MEMBER, status: "left_early", minutes: 70, source: "addon" }]);

  const removeSettledDiscord = await discord.runDiscord(discord.OFFICER, new Map<string, string | number | boolean>([["raid", "1"], ["member", MEMBER], ["remove", true]]));
  const removeSettledChat = await chat.runChat(chat.OFFICER, { raid: 1, memberId: MEMBER, remove: true });

  assert.equal(removeSettledDiscord.data.content, `Taken off the bench: Tess Thorn.\n${BENCH_RECOUNTED}`);
  assert.equal(removeSettledChat, JSON.stringify({ outcome: "removed", line: overlapLine, message: `Taken off the bench. ${BENCH_RECOUNTED}` }));
  expectSameState("settled remove", 4);
  assert.deepEqual(discord.snapshot().attendance, [{ raid_id: 1, member_id: MEMBER, status: "left_early", minutes: 40, source: "addon" }]);

  await discord.runDiscord(discord.OFFICER, new Map<string, string | number | boolean>([["raid", "1"], ["member", discord.BENCH_ONLY], ["from", 0], ["to", 30]]));
  await chat.runChat(chat.OFFICER, { raid: 1, memberId: chat.BENCH_ONLY, fromMinute: 0, toMinute: 30 });
  expectSameState("bench-only mark", 5);
  assert.equal(discord.snapshot().attendance.some(row => row["member_id"] === discord.BENCH_ONLY && row["status"] === "reserve_unused" && row["minutes"] === 30), true);

  const removeOnlyDiscord = await discord.runDiscord(discord.OFFICER, new Map<string, string | number | boolean>([["raid", "1"], ["member", discord.BENCH_ONLY], ["remove", true]]));
  const removeOnlyChat = await chat.runChat(chat.OFFICER, { raid: 1, memberId: chat.BENCH_ONLY, remove: true });

  assert.equal(removeOnlyDiscord.data.content, `Taken off the bench: Bram Vale.\n${BENCH_RECOUNTED}`);
  assert.equal(JSON.parse(removeOnlyChat).outcome, "removed");
  expectSameState("bench-only remove", 6);
  assert.equal(discord.snapshot().attendance.some(row => row["member_id"] === discord.BENCH_ONLY), false);

  const removeUnsettledDiscord = await discord.runDiscord(discord.OFFICER, new Map<string, string | number | boolean>([["raid", "2"], ["member", MEMBER], ["remove", true]]));
  const removeUnsettledChat = await chat.runChat(chat.OFFICER, { raid: 2, memberId: MEMBER, remove: true });

  assert.equal(removeUnsettledDiscord.data.content, "Taken off the bench: Tess Thorn.");
  assert.equal(removeUnsettledChat, JSON.stringify({ outcome: "removed", line: wholeLine, message: "Taken off the bench." }));
  expectSameState("unsettled remove", 7);

  const refusals = [
    ["not_marked", new Map<string, string | number | boolean>([["raid", "1"], ["member", MEMBER], ["remove", true]]), { raid: 1, memberId: MEMBER, remove: true }],
    ["invalid", new Map<string, string | number | boolean>([["raid", "1"], ["member", MEMBER], ["from", 60], ["to", 30]]), { raid: 1, memberId: MEMBER, fromMinute: 60, toMinute: 30 }],
    ["missing_raid", new Map<string, string | number | boolean>([["raid", "3"], ["member", MEMBER]]), { raid: 3, memberId: MEMBER }],
    ["unknown_member", new Map<string, string | number | boolean>([["raid", "1"], ["member", discord.DEPARTED]]), { raid: 1, memberId: chat.DEPARTED }],
  ] as const;

  for (const [outcome, discordValues, chatArgs] of refusals) {
    const discordRefusal = await discord.runDiscord(discord.OFFICER, discordValues);
    const chatRefusal = await chat.runChat(chat.OFFICER, chatArgs);

    assert.equal(discordRefusal.data.content, BENCH_REFUSALS[outcome], `${outcome} discord`);
    assert.equal(chatRefusal, JSON.stringify({ error: `${BENCH_REFUSALS[outcome]} Nothing was changed.` }), `${outcome} chat`);
    expectSameState(`refusal ${outcome}`, 7);
  }

  const deniedDiscord = await discord.runDiscord(MEMBER, new Map<string, string | number | boolean>([["raid", "1"], ["member", MEMBER]]));
  const deniedChat = await chat.runChat(MEMBER, { raid: 1, memberId: MEMBER });

  assert.equal(deniedDiscord.data.content, BENCH_REFUSALS.not_authorized);
  assert.equal(deniedChat, DENIED);
  expectSameState("non-officer refusal", 7);

  const demotedBench = benchServices({
    markBench: () => Effect.succeed({ outcome: "not_authorized" as const }),
    refusals: BENCH_REFUSALS,
    recount: unexpected,
  });

  assert.equal(await askBench(demotedBench, { raid: 1, memberId: MEMBER }), JSON.stringify({ error: `${BENCH_REFUSALS.not_authorized} Nothing was changed.` }));
});

test("/officer raid bench and mark_bench preserve their current input validation and LeaseLost handling", async t => {
  const world = await openBenchWorld();
  t.after(world.close);

  const missingMember = await world.runDiscord(world.OFFICER, new Map<string, string | number | boolean>([["raid", "1"]]));
  const missingRaid = await world.runDiscord(world.OFFICER, new Map<string, string | number | boolean>([["raid", "999"], ["member", MEMBER]]));
  const nonSnowflakeDiscord = await world.runDiscord(world.OFFICER, new Map<string, string | number | boolean>([["raid", "1"], ["member", "not-a-snowflake"]]));
  const negativeFromDiscord = await world.runDiscord(world.OFFICER, new Map<string, string | number | boolean>([["raid", "1"], ["member", MEMBER], ["from", -1]]));

  assert.equal(missingMember.data.content, "Pick a raid and a member.");
  assert.equal(missingRaid.data.content, "No matching raid has started. Nothing changed.");
  assert.equal(nonSnowflakeDiscord.data.content, BENCH_REFUSALS.unknown_member);
  assert.equal(negativeFromDiscord.data.content, BENCH_REFUSALS.invalid);
  assert.equal(world.wrapped.recountReads(), 0);

  assert.equal(await world.runChat(world.OFFICER, { raid: 1, memberId: "not-a-snowflake" }), BENCH_INVALID);
  assert.equal(await world.runChat(world.OFFICER, { raid: 1, memberId: MEMBER, fromMinute: -1 }), BENCH_INVALID);
  assert.equal(world.wrapped.recountReads(), 0);

  const officerLease = new LeaseLost("officer check lost");
  const officerFail = wrapBenchDb(world.raw, { onOfficerCheck: () => { throw officerLease; } });

  await assert.rejects(world.runChat(world.OFFICER, { raid: 1, memberId: MEMBER }, officerFail.db), error => error === officerLease);
  assert.equal(officerFail.recountReads(), 0);

  const writeLease = new LeaseLost("write lost");
  const chatWriteFail = wrapBenchDb(world.raw, { onBenchWrite: () => { throw writeLease; } });

  await assert.rejects(world.runChat(world.OFFICER, { raid: 1, memberId: MEMBER }, chatWriteFail.db), error => error === writeLease);
  assert.equal(chatWriteFail.recountReads(), 0);

  const discordWriteFail = wrapBenchDb(world.raw, { onBenchWrite: () => { throw writeLease; } });
  const discordWriteReply = await world.runDiscord(world.OFFICER, new Map<string, string | number | boolean>([["raid", "1"], ["member", MEMBER]]), discordWriteFail.db);

  assert.equal(discordWriteReply.data.content, DISCORD_BENCH_FAILED);
  assert.equal(discordWriteFail.recountReads(), 0);

  const recountLease = new LeaseLost("recount lost");
  const chatRecountFail = wrapBenchDb(world.raw, { onRecountRead: () => { throw recountLease; } });

  await assert.rejects(world.runChat(world.OFFICER, { raid: 1, memberId: MEMBER }, chatRecountFail.db), error => error === recountLease);

  const discordRecountFail = wrapBenchDb(world.raw, { onRecountRead: () => { throw recountLease; } });
  const discordRecountReply = await world.runDiscord(world.OFFICER, new Map<string, string | number | boolean>([["raid", "1"], ["member", MEMBER]]), discordRecountFail.db);

  assert.equal(discordRecountReply.data.content, DISCORD_BENCH_FAILED);

  const removeLease = new LeaseLost("remove lost");
  const chatRemoveFail = wrapBenchDb(world.raw, { onBenchWrite: () => { throw removeLease; } });

  await assert.rejects(world.runChat(world.OFFICER, { raid: 1, memberId: MEMBER, remove: true }, chatRemoveFail.db), error => error === removeLease);
  assert.equal(chatRemoveFail.recountReads(), 1, "prepare the recount before the batch");

  const discordFaultFail = wrapBenchDb(world.raw, { onBenchWrite: () => { throw new Error("D1 unavailable"); } });
  const discordFaultReply = await world.runDiscord(world.OFFICER, new Map<string, string | number | boolean>([["raid", "1"], ["member", MEMBER], ["remove", true]]), discordFaultFail.db);

  assert.equal(discordFaultReply.data.content, DISCORD_BENCH_FAILED);
  assert.equal(discordFaultFail.recountReads(), 1, "prepare the recount before the batch");
});
