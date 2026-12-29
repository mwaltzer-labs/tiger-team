import { effectTools, effectToolsIn } from "./bound-tools.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { countD1 } from "../../../packages/core/test/data-test-adapter.ts";
import { signCommandId, type CommandComponentInput, type CommandInput } from "../src/command-context.ts";
import { d1Budget } from "../src/warcraftlogs-client.ts";
import { handleWarcraftLogsCommand, prepareWarcraftLogsComponent, reportControlTag } from "../src/warcraftlogs-commands.ts";
import { linkedFor } from "../src/warcraftlogs-compare.ts";
import { discoverReport, readLink, readLinkByCode, readLiveReport, saveLink } from "../src/warcraftlogs-link.ts";
import { linkRaidReport } from "../src/warcraftlogs-officer.ts";
import { wclQueryTool } from "../src/warcraftlogs-query.ts";
import { bestEarlierPull, cacheGet, cachePut, readComparison, readPull, readSummary, wclRuntime } from "../src/warcraftlogs-reads.ts";
import { discoveredReport, searchReports } from "../src/warcraftlogs-search.ts";
import { run, withTestStores, runFake, runPrepared, runWithStores, runPure } from "./run-effect.ts";
import { trackAllStores } from "./store-runtime-tracker.ts";
import { CODE, ENV_SECRETS, FIGHTS, FakeWcl, GUILD, MEMBER_ID, NO_CALLS, NOW, OFFICER_ID, OTHER_CODE, QUOTA, RAID, REPORT_END, REPORT_START, fixture, guildReports, livePull, testFight, reportBody, searchHit, testWclOfficerTools, testWclSearchTools, testWclTools } from "./warcraftlogs-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

const FORM_SECRET = "synthetic-form-secret-at-least-32-chars";

const COMMAND_RAID = {
  id: RAID.id,
  starts_at: RAID.starts_at,
  ends_at: RAID.ends_at,
  instance: RAID.instance,
  title: "",
  size: 20,
  is_optional: 0,
  status: "done",
  discord_msg: null,
  discord_thread: null,
  roster_discord_message: null,
  cancel_reason: null,
  cancelled_by: null,
  cancelled_at: null,
} as const;

function command(name: string, path: readonly string[], actorId: string, values: ReadonlyMap<string, string | number | boolean> = new Map()): CommandInput {
  return { id: "cmd-1", token: "tok-1", name, path, actorId, channelId: "300000000000000001", guildId: "200000000000000001", values, users: {} };
}

function component(customId: string, actorId: string, selectedValues: readonly string[] = []): CommandComponentInput {
  return { id: "cmp-1", token: "tok-1", type: 3, customId, actorId, channelId: "300000000000000001", guildId: "200000000000000001", values: new Map(), selectedValues, messageId: "msg-1" };
}

test("rejected and disabled Warcraft Logs entry points keep the external calls bounded and release every store", async t => {
  const f = fixture();
  t.after(() => { f.database.close(); });
  const tracker = trackAllStores(t);
  const env = { ...ENV_SECRETS, DB: f.db, FORM_SECRET, DISCORD_OFFICERS_CHANNEL_ID: "300000000000000002" };

  const wcl = new FakeWcl().standard(CODE)
    .on("Query", () => ({
      reportData: { reports: { has_more_pages: false, data: [{ code: CODE, startTime: Date.parse(RAID.starts_at), guild: { id: GUILD }, zone: { id: 1, name: "Hyjal" }, fights: [{ id: 1, encounterID: 601, name: "Rage", kill: true }] }] } },
      rateLimitData: QUOTA,
    }));

  const ctx = { env, transport: NO_CALLS, now: NOW };
  const unknown = handleWarcraftLogsCommand(command("wcl", ["wcl", "unknown"], MEMBER_ID), ctx);
  assert.equal(Exit.isExit(unknown), true);
  assert.match(await (await runFake(unknown))?.text() ?? "", /Pick raid log or officer raid log/);
  const other = handleWarcraftLogsCommand(command("other", ["other"], MEMBER_ID), ctx);
  const forged = await prepareWarcraftLogsComponent(component("forged", MEMBER_ID), ctx);
  assert.equal(Exit.isExit(other), true);
  assert.equal(Exit.isExit(forged), true);
  assert.equal(await runFake(other), null);
  assert.equal(await runFake(forged), null);
  const link = { ...ctx, actor: OFFICER_ID, raid: COMMAND_RAID, confirm: false };

  for (const input of [{ ...link, report: "not-a-link" }, { ...link, env: {}, report: CODE }]) {
    const result = linkRaidReport(input);
    assert.equal(Exit.isExit(result), true);
    assert.equal((await runFake(result)).outcome, "refused");
  }

  assert.equal(tracker.totalCalls(), 0);
  tracker.assertAllReleased();

  const idleDb = countD1(f.db);

  const idleMeasured = await idleDb.measure(() => withTestStores(idleDb, async stores => {
    const disabledRt = await runWithStores(stores, wclRuntime({}, NO_CALLS, NOW));
    const enabledRt = await runWithStores(stores, wclRuntime(ENV_SECRETS, NO_CALLS, NOW));
    const idleDiscover = discoverReport(null, GUILD, RAID, NOW);
    const idleSearchDisabled = searchReports(disabledRt, "req-1", { source: "guild", args: {} });
    const idleSearchRange = searchReports(enabledRt, "req-1", { source: "guild", args: { from: 20, to: 10 } });
    const idleLinkedUrl = linkedFor("300", NOW, `https://forever.warcraftlogs.com/reports/${CODE}`, CODE);
    const idleLinkedNone = linkedFor(undefined, NOW, "none", CODE);
    const idleCachePut = cachePut(enabledRt, CODE, "big", "x".repeat(70_000), 60);

    for (const effect of [idleDiscover, idleSearchDisabled, idleSearchRange, idleLinkedUrl, idleLinkedNone, idleCachePut]) {
      assert.equal(Exit.isExit(effect), true);
    }

    assert.equal((await runWithStores(stores, idleDiscover)).status, "disabled");
    assert.deepEqual(await runWithStores(stores, idleSearchDisabled), { status: "disabled", message: "Warcraft Logs is not set up for the bot yet.", retryAfterSeconds: null });
    assert.deepEqual(await runWithStores(stores, idleSearchRange), { error: "Give the start time before the end time, in Unix milliseconds." });
    assert.deepEqual(await runWithStores(stores, idleLinkedUrl), new Map([[CODE, null]]));
    assert.equal((await runWithStores(stores, idleLinkedNone)).size, 0);
    await runWithStores(stores, idleCachePut);
  }));

  assert.deepEqual(idleMeasured.counts, { statements: 0, batches: 0 });
  assert.equal(tracker.maxCalls(), 1);
  tracker.assertAllReleased();
  tracker.reset();

  const nonMemberDb = countD1(f.db);
  const nonMemberMeasured = await nonMemberDb.measure(() => run(nonMemberDb, handleWarcraftLogsCommand(command("wcl", ["wcl", "show"], "999999999999999999", new Map([["raid", "1"]])), { env, transport: NO_CALLS, now: NOW })));
  assert.ok(nonMemberMeasured.value !== null);
  tracker.assertAllReleased();
  tracker.reset();

  const linked = await run(env, linkRaidReport({ env, transport: wcl.fetch, actor: OFFICER_ID, raid: COMMAND_RAID, report: CODE, confirm: true, now: NOW }));
  assert.equal(linked.outcome, "linked");
  assert.equal(tracker.logBudget.calls, 1);
  assert.equal(tracker.logReport.calls, 1);
  tracker.assertAllReleased();
  tracker.reset();

  const showReply = await run(env, handleWarcraftLogsCommand(command("wcl", ["wcl", "show"], MEMBER_ID, new Map([["raid", "1"], ["show", "summary"]])), { env, transport: wcl.fetch, now: NOW }));
  assert.ok(showReply !== null);
  assert.equal(tracker.maxCalls(), 1);
  tracker.assertAllReleased();
  tracker.reset();

  const pullId = await signCommandId("wcl", "pull", `1_2_deaths_${await reportControlTag(CODE, FORM_SECRET)}`, FORM_SECRET);
  const compReply = await runPrepared(env, prepareWarcraftLogsComponent(component(pullId, MEMBER_ID), { env, transport: wcl.fetch, now: NOW }));
  assert.ok(compReply !== null);
  assert.equal(tracker.maxCalls(), 1);
  tracker.assertAllReleased();
  tracker.reset();

  const tools = effectTools(env, testWclTools(env, withDiscordGlobalLimit(wcl.fetch, createDiscordGlobalLimit()), { requester: MEMBER_ID, channelId: "300", now: NOW }));
  const summaryTool = tools.find(item => item.definition.function.name === "raid_log_summary");
  assert.ok(summaryTool !== undefined);
  await runPure(summaryTool.run("{}", { id: "c1" }));
  assert.equal(tracker.maxCalls(), 1);
  tracker.assertAllReleased();
  tracker.reset();

  const searchTools = effectTools(env, testWclSearchTools(env, withDiscordGlobalLimit(wcl.fetch, createDiscordGlobalLimit()), { requester: OFFICER_ID, requestId: "req-s", channelId: "300000000000000002", now: NOW }));
  const searchTool = searchTools.find(item => item.definition.function.name === "wcl_search");
  const queryTool = searchTools.find(item => item.definition.function.name === "wcl_query");
  assert.ok(searchTool !== undefined && queryTool !== undefined);

  await runPure(searchTool.run(JSON.stringify({ source: "guild" }), { id: "c2" }));
  assert.equal(tracker.maxCalls(), 1);
  tracker.assertAllReleased();
  tracker.reset();

  const queryWcl = new FakeWcl().on("Query", () => ({ reportData: { report: { title: "X" } }, rateLimitData: QUOTA }));
  const officerSearchTools = effectTools(env, testWclSearchTools(env, withDiscordGlobalLimit(queryWcl.fetch, createDiscordGlobalLimit()), { requester: OFFICER_ID, requestId: "req-q", channelId: "300000000000000002", now: NOW }));
  const officerQueryTool = officerSearchTools.find(item => item.definition.function.name === "wcl_query");
  assert.ok(officerQueryTool !== undefined);
  await runPure(officerQueryTool.run(JSON.stringify({ query: `query { reportData { report(code: "${CODE}") { title } } }` }), { id: "c3" }));
  assert.equal(tracker.maxCalls(), 1);
  tracker.assertAllReleased();
  tracker.reset();

  await withTestStores(env, async shared => {
    const sharedTools = effectToolsIn(shared, testWclTools(env, withDiscordGlobalLimit(wcl.fetch, createDiscordGlobalLimit()), { requester: MEMBER_ID, channelId: "300", now: NOW }));
    const sharedSummary = sharedTools.find(item => item.definition.function.name === "raid_log_summary");
    const sharedPull = sharedTools.find(item => item.definition.function.name === "raid_log_pull");
    const sharedOfficer = effectToolsIn(shared, testWclOfficerTools(env, withDiscordGlobalLimit(wcl.fetch, createDiscordGlobalLimit()), { requester: OFFICER_ID, channelId: "300000000000000002", now: NOW }));
    const sharedLink = sharedOfficer.find(item => item.definition.function.name === "link_raid_log");
    assert.ok(sharedSummary !== undefined && sharedPull !== undefined && sharedLink !== undefined);
    await runPure(sharedSummary.run("{}", { id: "s1" }));
    await runPure(sharedPull.run(JSON.stringify({ raid: 1, fight: 2 }), { id: "s2" }));
    await runPure(sharedLink.run(JSON.stringify({ raid: 1, report: CODE, confirm: false }), { id: "s3" }));
  });
  assert.equal(tracker.maxCalls(), 1);
  tracker.assertAllReleased();
});

test("Warcraft Logs paths keep their results", async t => {
  const f1 = fixture();
  t.after(() => { f1.database.close(); });
  const budget = d1Budget(() => Date.parse(NOW));

  assert.equal(await run(f1.db, budget.admit("optional")), null);
  await run(f1.db, budget.record({ limitPerHour: 1_000, pointsSpentThisHour: 850, pointsResetIn: 1_800 }));
  assert.equal(await run(f1.db, budget.admit("optional")), 1_800);
  await run(f1.db, budget.defer(60));
  assert.equal(await run(f1.db, budget.admit("essential")), 60);

  const f2 = fixture();
  t.after(() => { f2.database.close(); });
  const qWcl = new FakeWcl().on("Query", () => ({ reportData: { report: { title: "X" } }, rateLimitData: QUOTA }));
  const failWcl = new FakeWcl().on("Query", () => new Response("err", { status: 500 }));

  const sWcl = new FakeWcl().on("Query", () => ({
    reportData: { reports: { has_more_pages: false, data: [{ code: CODE, startTime: Date.parse(RAID.starts_at), guild: { id: GUILD }, zone: { id: 1, name: "Hyjal" }, fights: [{ id: 1, encounterID: 601, name: "Rage", kill: true }] }] } },
    rateLimitData: QUOTA,
  }));

  await withTestStores(f2.db, async stores => {
    const qRt = await runWithStores(stores, wclRuntime(ENV_SECRETS, qWcl.fetch, NOW));
    const qTool = effectToolsIn(stores, wclQueryTool(qRt, undefined, "req-1", 40));
    const qInput = JSON.stringify({ query: `query { reportData { report(code: "${CODE}") { title } } }` });

    for (const id of ["c1", "c2"]) assert.match(await runPure(qTool.run(qInput, { id })), /"title":"X"/);

    const failRt = await runWithStores(stores, wclRuntime(ENV_SECRETS, failWcl.fetch, NOW));
    const failTool = effectToolsIn(stores, wclQueryTool(failRt, undefined, "req-2", 40));
    assert.match(await runPure(failTool.run(qInput, { id: "c3" })), /"status":"unavailable"/);

    const sRt = await runWithStores(stores, wclRuntime(ENV_SECRETS, sWcl.fetch, NOW));
    const search = () => runWithStores(stores, searchReports(sRt, "req-s1", { source: "guild", args: {} }));
    const found = await search();
    assert.partialDeepStrictEqual(found, { reports: [{ code: CODE }] });
    assert.deepEqual(await search(), found);
    assert.equal(await runWithStores(stores, discoveredReport(sRt, "req-s1", CODE)), "guild");
  });

  const f3 = fixture();
  t.after(() => { f3.database.close(); });
  f3.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-12-07T02:00:00Z', '2026-12-07T04:00:00Z', ?, 20, 'done')").run(RAID.instance);
  const manual = { raidId: 1, code: CODE, method: "manual", actor: OFFICER_ID, now: NOW, replace: false } as const;
  const other = { ...manual, code: OTHER_CODE };
  assert.deepEqual(await run(f3.db, saveLink(manual)), { outcome: "linked" });
  assert.deepEqual(await run(f3.db, saveLink(manual)), { outcome: "unchanged" });
  assert.deepEqual(await run(f3.db, saveLink(other)), { outcome: "exists", code: CODE });
  assert.deepEqual(await run(f3.db, saveLink({ ...other, replace: true, expected: CODE })), { outcome: "replaced" });
  assert.deepEqual(await run(f3.db, saveLink({ ...other, raidId: 2 })), { outcome: "code_in_use", raidId: 1 });
  const linked = await run(f3.db, readLink(1));
  assert.equal(linked?.code, OTHER_CODE);
  assert.deepEqual(await run(f3.db, readLinkByCode(OTHER_CODE)), linked);
  livePull(f3, CODE, 2, "posted", 2);
  assert.equal((await run(f3.db, readLiveReport(2)))?.code, CODE);

  const f4 = fixture();
  t.after(() => { f4.database.close(); });
  const dWcl = new FakeWcl().on("GuildReports", () => guildReports([searchHit(CODE)]));
  await withTestStores(f4.db, async stores => {
    const dRt = await runWithStores(stores, wclRuntime(ENV_SECRETS, dWcl.fetch, NOW));
    assert.deepEqual(await runWithStores(stores, discoverReport(dRt.client, dRt.guildId, RAID, NOW)), { status: "linked", code: CODE });
  });

  const f5 = fixture();
  t.after(() => { f5.database.close(); });
  f5.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-12-07T02:00:00Z', '2026-12-07T04:00:00Z', ?, 20, 'done')").run(RAID.instance);
  const c5 = countD1(f5.db);
  const prev = reportBody(OTHER_CODE, { start: Date.parse("2026-12-07T01:55:00Z"), end: Date.parse("2026-12-07T03:55:00Z"), fights: [testFight(1, 601, "Rage Winterchill", true, 600, 300, 0)] });

  const rWcl = new FakeWcl().standard(CODE)
    .on("ReportFights", v => v["code"] === CODE ? { reportData: { report: reportBody(CODE) }, rateLimitData: QUOTA } : v["code"] === OTHER_CODE ? { reportData: { report: prev }, rateLimitData: QUOTA } : { reportData: { report: null }, rateLimitData: QUOTA });

  const noBatch = { prepare: (query: string) => f5.db.prepare(query) };
  await withTestStores(c5, async stores => {
    const rRt = await runWithStores(stores, wclRuntime(ENV_SECRETS, rWcl.fetch, NOW));
    const schema = { parse: Schema.decodeUnknownSync(Schema.Struct({ a: Schema.Finite })) };
    assert.equal(await runWithStores(stores, cacheGet(rRt, CODE, "k", schema)), null);
    await runWithStores(stores, cachePut(rRt, CODE, "k", { a: 1 }, 60));
    assert.deepEqual(await runWithStores(stores, cacheGet(rRt, CODE, "k", schema)), { a: 1 });
    await withTestStores(noBatch, async noBatchStores => {
      const noBatchRt = await runWithStores(noBatchStores, wclRuntime(ENV_SECRETS, rWcl.fetch, NOW));
      await runWithStores(noBatchStores, cachePut(noBatchRt, CODE, "k2", { a: 2 }, 60));
      assert.deepEqual(await runWithStores(noBatchStores, cacheGet(noBatchRt, CODE, "k2", schema)), { a: 2 });
    });

    await run(f5.db, saveLink(manual));
    await run(f5.db, saveLink({ ...other, raidId: 2 }));
    const summary = await runWithStores(stores, readSummary(rRt, 1));
    assert.equal(summary.status, "ok");
    assert.deepEqual(await runWithStores(stores, readSummary(rRt, 1)), summary);
    assert.partialDeepStrictEqual(await runWithStores(stores, readPull(rRt, 1, 2)), { status: "ok", data: { fight: { id: 2 } } });
    assert.partialDeepStrictEqual(await runWithStores(stores, readComparison(rRt, 1, "last_week", null, MEMBER_ID)), { status: "ok", data: { against: { raid: 2 } } });
    const fight = FIGHTS[1];
    assert.ok(fight !== undefined);
    const meta = { code: CODE, title: "Hyjal", startTime: REPORT_START, endTime: REPORT_END, guild: { id: GUILD }, zone: { name: RAID.instance }, fights: FIGHTS };
    assert.equal((await runWithStores(stores, bestEarlierPull(rRt, 1, meta, fight))).status, "ok");

    f5.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state) VALUES ('900', ?, 'tag', '300', ?, '2026-12-16T00:00:00.000Z', '2026-12-16', 'filed')").run(MEMBER_ID, `look at https://forever.warcraftlogs.com/reports/${OTHER_CODE}#fight=1`);
    assert.equal((await runWithStores(stores, linkedFor("300", NOW, "compare it", OTHER_CODE))).get(OTHER_CODE), 1);
    assert.deepEqual((await c5.measure(() => runWithStores(stores, linkedFor("300", NOW, `https://forever.warcraftlogs.com/reports/${OTHER_CODE}#fight=1`, OTHER_CODE)))).counts, { statements: 0, batches: 0 });
  });

  const f6 = fixture();
  t.after(() => { f6.database.close(); });
  await run(f6.db, saveLink(manual));
  const aWcl = new FakeWcl().standard(CODE);
  const aTools = effectTools(f6.db, testWclTools({ ...ENV_SECRETS }, withDiscordGlobalLimit(aWcl.fetch, createDiscordGlobalLimit()), { requester: MEMBER_ID, channelId: "300", now: NOW }));
  const aSummary = aTools.find(item => item.definition.function.name === "raid_log_summary");
  assert.ok(aSummary !== undefined);
  assert.match(await runPure(aSummary.run("{}", { id: "t1" })), /"status":"ok"/);
});
