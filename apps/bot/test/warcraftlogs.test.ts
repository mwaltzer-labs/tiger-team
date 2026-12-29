import { abbreviate, playerText } from "../src/warcraftlogs-text.ts";
import type { Stop } from "../src/capabilities/contract.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { AGENT_RULES } from "../src/agent-prompt.ts";
import { AGENT_TOOLS } from "../src/agent-tool-registry.ts";
import { routeCommand } from "../src/command-routes.ts";
import type { CommandComponentInput, CommandInput } from "../src/command-context.ts";
import { lookTools } from "../src/look-tools.ts";
import { NO_INTAKE } from "../src/outside-content.ts";
import { createWebSearch } from "../src/web-research.ts";
import { run as runEffect, run as runTestEffect, runExit, runPrepared, runPure, withTestStores } from "./run-effect.ts";
import { handleWarcraftLogsCommand, prepareWarcraftLogsComponent } from "../src/warcraftlogs-commands.ts";
import { discoverReport, parseReportCode, saveLink } from "../src/warcraftlogs-link.ts";
import { askOfficersToPick, linkRaidReport } from "../src/warcraftlogs-officer.ts";
import { bestEarlierPull, readComparison, readFight, readPlayer, readSummary, wclRuntime, type Read, type WclRuntime } from "../src/warcraftlogs-reads.ts";
import type { WclEnv } from "../src/warcraftlogs-client.ts";
import type { BotOperation } from "../src/operation-layer.ts";
import { type Json, CODE, ENV_SECRETS, FakeWcl, livePull, MEMBER_ID, NOW, NO_CALLS, OFFICER_ID, OTHER_CODE, QUOTA, RAID, REPORT_END, guildReports, testFight, reportBody, searchHit, strictThis, tableBody, fixture, testWclOfficerTools, testWclSearchTools, testWclTools } from "./warcraftlogs-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { runOptional, effectTools, boundIn, present } from "./bound-tools.ts";

const SECRET = "test-form-secret-at-least-32-chars!";

type Args = Readonly<Record<string, Json>>;

function link(f: ReturnType<typeof fixture>, code = CODE, raid = 1): void {
  f.database.prepare("INSERT INTO raid_wcl_reports (raid_id, report_code, link_method, linked_by, linked_at) VALUES (?, ?, 'manual', 'x', ?)").run(raid, code, NOW);
}

const result = looseStruct({ status: Schema.optional(Schema.String), error: Schema.optional(Schema.String), message: Schema.optional(Schema.String), outcome: Schema.optional(Schema.String), notes: Schema.optional(Schema.Array(Schema.String)) });

test("only an https address of a Warcraft Logs report, or a bare code, names a report", () => {
  assert.equal(parseReportCode("https://forever.warcraftlogs.com/reports/AbCdEfGh12345678"), "AbCdEfGh12345678");
  assert.equal(parseReportCode("https://www.warcraftlogs.com/reports/AbCdEfGh12345678#fight=3&type=damage-done?x=1"), "AbCdEfGh12345678");
  assert.equal(parseReportCode("https://classic.warcraftlogs.com/reports/AbCdEfGh12345678"), "AbCdEfGh12345678");
  assert.equal(parseReportCode("https://fresh.warcraftlogs.com/reports/AbCdEfGh12345678/"), "AbCdEfGh12345678");
  assert.equal(parseReportCode("https://de.forever.warcraftlogs.com/reports/AbCdEfGh12345678#fight=5"), "AbCdEfGh12345678");
  assert.equal(parseReportCode("https://FOREVER.WARCRAFTLOGS.COM./reports/AbCdEfGh12345678"), "AbCdEfGh12345678");
  assert.equal(parseReportCode(" AbCdEfGh12345678 "), "AbCdEfGh12345678");

  for (const bad of ["http://forever.warcraftlogs.com/reports/AbCdEfGh12345678", "https://forever.warcraftlogs.com:8443/reports/AbCdEfGh12345678", "https://notwarcraftlogs.com/reports/AbCdEfGh12345678", "https://forever.warcraftlogs.com.evil.test/reports/AbCdEfGh12345678", "https://evil.test/reports/AbCdEfGh12345678", "https://user:pw@forever.warcraftlogs.com/reports/AbCdEfGh12345678", "https://forever.warcraftlogs.com/guild/id/835194", "https://forever.warcraftlogs.com/reports/short", "javascript:alert(1)", ""]) {
    assert.equal(parseReportCode(bad), null, bad);
  }
});

async function discover(f: ReturnType<typeof fixture>, fake: FakeWcl, raid: typeof RAID = RAID) {
  return runEffect(f.db, Effect.flatMap(wclRuntime(ENV_SECRETS, fake.fetch, NOW), rt => discoverReport(rt.client, rt.guildId, raid, NOW)));
}

test("one guild report that overlaps the raid window is linked", async () => {
  const f = fixture();
  const fake = new FakeWcl().on("GuildReports", () => guildReports([searchHit(CODE)]));

  assert.deepEqual(await discover(f, fake), { status: "linked", code: CODE });
  assert.deepEqual({ ...f.database.prepare("SELECT raid_id, report_code, link_method, linked_by FROM raid_wcl_reports").get() }, { raid_id: 1, report_code: CODE, link_method: "discovered", linked_by: "raid-automation" });
  assert.deepEqual(fake.calls[0]?.variables["from"], Date.parse("2026-12-14T01:30:00Z"), "the search starts 30 minutes before the raid");
  assert.deepEqual(fake.calls[0]?.variables["to"], Date.parse("2026-12-14T05:30:00Z"), "the search ends 90 minutes after the raid");
  assert.deepEqual(await discover(f, fake), { status: "already_linked" });
  assert.equal(fake.count("GuildReports"), 1, "a raid with a link is not searched again");
  assert.deepEqual(fake.unexpected, []);
});

test("no report, a report of another guild, or a report outside the window links nothing", async () => {
  const f = fixture();
  const none = new FakeWcl().on("GuildReports", () => guildReports([searchHit(OTHER_CODE, { guild: 7 }), searchHit("OutsideWindow0001", { start: Date.parse("2026-12-13T10:00:00Z"), end: Date.parse("2026-12-13T12:00:00Z") })]));

  assert.deepEqual(await discover(f, none), { status: "none" });
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM raid_wcl_reports").get()?.["n"], 0);
});

test("two reports that fit are not linked: the officers pick, and they are asked once", async () => {
  const f = fixture();
  const fake = new FakeWcl().on("GuildReports", () => guildReports([searchHit(CODE), searchHit(OTHER_CODE)]));
  const found = await discover(f, fake);

  assert.deepEqual(found, { status: "ambiguous", codes: [CODE, OTHER_CODE] });
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM raid_wcl_reports").get()?.["n"], 0);

  const sent: string[] = [];
  const env = { DB: f.db, JOBS: { async send(input: { readonly id: string }) { sent.push(input.id); } }, DISCORD_BOT_TOKEN: "t", DISCORD_OFFICERS_CHANNEL_ID: "500000000000000009" };

  assert.equal(await runTestEffect(env, askOfficersToPick(env, RAID, [CODE, OTHER_CODE], NOW)), true);
  await runTestEffect(env, askOfficersToPick(env, RAID, [CODE, OTHER_CODE], NOW));
  assert.deepEqual(sent, ["wcl-pick:1"], "one job, one post");
  const job = f.database.prepare("SELECT payload FROM jobs WHERE id = 'wcl-pick:1'").get();
  const payload = Schema.decodeUnknownSync(Schema.Struct({ channel_id: Schema.String, message: Schema.Struct({ content: Schema.String, allowed_mentions: Schema.Struct({ parse: Schema.Array(Schema.String) }) }) }))(JSON.parse(String(job?.["payload"])));

  assert.equal(payload.channel_id, "500000000000000009");
  assert.match(payload.message.content, new RegExp(`${CODE}.*${OTHER_CODE}`, "su"));
  assert.deepEqual(payload.message.allowed_mentions.parse, []);
  assert.equal(await runTestEffect(env, askOfficersToPick({ ...env, DISCORD_OFFICERS_CHANNEL_ID: "" }, RAID, [CODE], NOW)), false);
});

test("the report that the live tracker followed for this raid is linked, even with a raid straight after it", async () => {
  const f = fixture();
  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-12-14T04:15:00Z', '2026-12-14T06:15:00Z', 'Barrow Deeps', 10, 'done')").run();
  livePull(f, CODE, 1, "posted");
  const end = Date.parse("2026-12-14T04:01:00Z");
  const search = (at: number) => new FakeWcl().on("GuildReports", () => guildReports([searchHit(CODE, { end: at }), searchHit(OTHER_CODE)]));

  assert.deepEqual(await discover(f, search(Date.parse("2026-12-14T05:00:00Z"))), { status: "ambiguous", codes: [CODE] }, "a report that runs into the next raid holds its fights too");
  assert.deepEqual(await discover(f, search(end)), { status: "linked", code: CODE });
});

test("a report that fits two raids is left to the officers", async () => {
  const f = fixture();
  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-12-14T03:00:00Z', '2026-12-14T05:00:00Z', 'Hyjal Summit', 20, 'done')").run();
  const fake = new FakeWcl().on("GuildReports", () => guildReports([searchHit(CODE)]));

  assert.deepEqual(await discover(f, fake), { status: "ambiguous", codes: [CODE] });
});

test("a report that another raid owns is not linked to this raid", async () => {
  const f = fixture();
  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-12-07T02:00:00Z', '2026-12-07T04:00:00Z', 'Hyjal Summit', 20, 'done')").run();
  link(f, CODE, 2);
  const fake = new FakeWcl().on("GuildReports", () => guildReports([searchHit(CODE)]));

  assert.deepEqual(await discover(f, fake), { status: "none" });
});

test("a late upload is found by the second search, and the search can fail without harm", async () => {
  const f = fixture();
  let uploaded = false;
  const fake = new FakeWcl().on("GuildReports", () => guildReports(uploaded ? [searchHit(CODE)] : []));

  assert.deepEqual(await discover(f, fake), { status: "none" });
  uploaded = true;
  assert.deepEqual(await discover(f, fake), { status: "linked", code: CODE });

  const g = fixture();
  const failing = new FakeWcl().on("GuildReports", () => new Response("no", { status: 503 }));

  assert.deepEqual(await discover(g, failing), { status: "unfinished", reason: "temporary_failure", retryAfterSeconds: null });
  assert.equal((await discover(g, new FakeWcl())).status, "unfinished", "an unplanned call is a failure, not a link");
  assert.deepEqual(await runEffect(g.db, discoverReport(null, 0, RAID, NOW)), { status: "disabled" });
});

test("a search with more pages than it reads cannot prove that one report is the only one", async () => {
  const f = fixture();
  const fake = new FakeWcl().on("GuildReports", () => guildReports([searchHit(CODE)], true));

  assert.deepEqual(await discover(f, fake), { status: "ambiguous", codes: [CODE] });
  assert.equal(fake.count("GuildReports"), 3);
});

test("two links at once keep one: a raid has one report and a report has one raid", async () => {
  const f = fixture();
  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-12-07T02:00:00Z', '2026-12-07T04:00:00Z', 'Hyjal Summit', 20, 'done')").run();
  const input = { method: "manual", actor: OFFICER_ID, now: NOW, replace: false } as const;

  const same = await Promise.all([runEffect(f.db, saveLink({ ...input, raidId: 1, code: CODE })), runEffect(f.db, saveLink({ ...input, raidId: 1, code: OTHER_CODE }))]);

  assert.equal(same.filter(item => item.outcome === "linked").length, 1);
  assert.equal(same.filter(item => item.outcome === "exists" || item.outcome === "changed_meanwhile").length, 1);
  const winner = Schema.decodeUnknownSync(Schema.Struct({ report_code: Schema.String }))({ ...f.database.prepare("SELECT report_code FROM raid_wcl_reports WHERE raid_id = 1").get() }).report_code;

  assert.deepEqual(await runEffect(f.db, saveLink({ ...input, raidId: 1, code: "ThirdCode00000001" })), { outcome: "exists", code: winner });
  assert.deepEqual(await runEffect(f.db, saveLink({ ...input, raidId: 2, code: winner })), { outcome: "code_in_use", raidId: 1 });
  assert.deepEqual(await runEffect(f.db, saveLink({ ...input, raidId: 1, code: winner })), { outcome: "unchanged" });
  assert.deepEqual(await runEffect(f.db, saveLink({ ...input, raidId: 1, code: "ThirdCode00000001", replace: true })), { outcome: "replaced" });
});

const officerTool = (f: ReturnType<typeof fixture>, transport: typeof fetch, requester = OFFICER_ID) => {
  const ready = effectTools(f.db, testWclOfficerTools({ ...ENV_SECRETS }, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { requester, now: NOW }));

  return async (args: Args) => {
    const [tool] = await ready;

    if (tool === undefined) throw new Error("The link tool is missing");

    return Schema.decodeUnknownSync(result)(JSON.parse(await runPure(tool.run(JSON.stringify(args), { id: "call-1" }))));
  };
};

test("a link conflict without a remaining owner names another raid", async () => {
  const f = fixture();
  f.database.exec("CREATE TRIGGER conflict BEFORE INSERT ON raid_wcl_reports BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed'); END");
  const call = officerTool(f, new FakeWcl().standard().fetch);
  const reply = await call({ report: CODE, confirm: true });

  assert.match(reply.error ?? "", /linked to another raid/u);
});

test("totals that round to a million use millions", () => {
  assert.equal(abbreviate(999_499), "999k");
  assert.equal(abbreviate(999_600), "1.0M");
});

test("an officer checks a report, confirms it, and replaces it only with a second confirmation", async () => {
  const f = fixture();
  const fake = new FakeWcl().on("ReportFights", variables => ({ reportData: { report: reportBody(String(variables["code"])) }, rateLimitData: QUOTA }));
  const call = officerTool(f, fake.fetch);
  const url = `https://forever.warcraftlogs.com/reports/${CODE}`;

  const preview = await call({ report: url });
  assert.equal(preview.outcome, "needs_confirmation");
  assert.match(preview.message ?? "", /Nothing was linked yet/u);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM raid_wcl_reports").get()?.["n"], 0);
  assert.doesNotMatch(preview.message ?? "", /@everyone|\[x\]/u, "the title of the log is cleaned");

  assert.equal((await call({ report: url, confirm: true })).outcome, "linked");
  assert.equal((await call({ report: url, confirm: true })).outcome, "unchanged");

  const replacing = await call({ report: OTHER_CODE });
  assert.equal(replacing.outcome, "needs_confirmation");
  assert.match(replacing.message ?? "", new RegExp(`replaces the report that is linked now.*${CODE}`, "u"));
  assert.equal(f.database.prepare("SELECT report_code FROM raid_wcl_reports").get()?.["report_code"], CODE);
  assert.equal((await call({ report: OTHER_CODE, confirm: true, replaces: CODE })).outcome, "replaced");
  assert.deepEqual({ ...f.database.prepare("SELECT report_code, link_method, linked_by FROM raid_wcl_reports").get() }, { report_code: OTHER_CODE, link_method: "manual", linked_by: OFFICER_ID });
});

test("a link is refused for a member, another guild, a time that does not fit, another raid, a bad address, and a feature that is off", async () => {
  const f = fixture();

  const fake = new FakeWcl().on("ReportFights", variables => {
    const code = variables["code"];

    return { reportData: { report: Match.value(code).pipe(
      Match.when("OtherGuild0000001", () => reportBody(String(code), { guild: 7 })),
      Match.when("WrongNight0000001", () => reportBody(String(code), { start: Date.parse("2026-12-01T00:00:00Z"), end: Date.parse("2026-12-01T02:00:00Z") })),
      Match.orElse(() => reportBody(String(code))),
    ) }, rateLimitData: QUOTA };
  });

  assert.match((await officerTool(f, fake.fetch, MEMBER_ID)({ report: CODE, confirm: true })).error ?? "", /Only current officers/u);
  assert.equal(fake.calls.length, 0, "a member's call makes no read");

  const call = officerTool(f, fake.fetch);
  assert.match((await call({ report: "OtherGuild0000001", confirm: true })).error ?? "", /another guild/u);
  assert.match((await call({ report: "WrongNight0000001", confirm: true })).error ?? "", /did not run near/u);
  assert.match((await call({ report: "https://evil.example.test/reports/AbCdEfGh12345678", confirm: true })).error ?? "", /not a Warcraft Logs report address/u);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM raid_wcl_reports").get()?.["n"], 0);

  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-12-07T02:00:00Z', '2026-12-07T04:00:00Z', 'Hyjal Summit', 20, 'done')").run();
  link(f, OTHER_CODE, 2);
  assert.match((await call({ report: OTHER_CODE, confirm: true })).error ?? "", /linked to raid #2 already/u);

  const rt = await runEffect(f.db, wclRuntime({}, NO_CALLS, NOW));

  assert.equal(rt.client, null);
  const disabled = await runTestEffect(f.db, linkRaidReport({ env: {}, transport: NO_CALLS, actor: OFFICER_ID, raid: { id: 1, starts_at: RAID.starts_at, ends_at: RAID.ends_at, instance: RAID.instance, title: "", size: 20, is_optional: 0, status: "done", discord_msg: null, discord_thread: null, roster_discord_message: null, cancel_reason: null, cancelled_by: null, cancelled_at: null }, report: CODE, confirm: true, now: NOW }));

  assert.equal(disabled.outcome, "refused");
});

function tools(f: ReturnType<typeof fixture>, transport: typeof fetch, now = NOW, secrets: WclEnv = ENV_SECRETS) {
  const list = effectTools(f.db, testWclTools({ ...secrets }, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { requester: MEMBER_ID, now }));

  const call = async (name: string, args: Args) => {
    const tool = (await list).find(item => item.definition.function.name === name);

    if (tool === undefined) throw new Error(`No tool ${name}`);

    return JSON.parse(await runPure(tool.run(JSON.stringify(args), { id: `call-${name}` })));
  };

  return { call, list };
}

const nightSummary = looseStruct({
  status: Schema.String,
  totals: Schema.Struct({ pulls: Schema.Finite, kills: Schema.Finite, wipes: Schema.Finite }),
  report: Schema.Struct({ url: Schema.String, title: Schema.String, linkedBy: Schema.String }),
  bosses: Schema.Array(looseStruct({ boss: Schema.String, kills: Schema.Finite, wipes: Schema.Finite, bestWipePercent: Schema.NullOr(Schema.Finite), killDurationSeconds: Schema.NullOr(Schema.Finite) })),
  fights: Schema.Array(looseStruct({ fight: Schema.Finite, result: Schema.String, pullAt: Schema.String, durationSeconds: Schema.Finite, wipePercent: Schema.NullOr(Schema.Finite) })),
  deaths: Schema.Struct({ total: Schema.NullOr(Schema.Finite), fightsCounted: Schema.Finite, fightsTotal: Schema.Finite }),
  live: Schema.Boolean,
});

test("with no secret the feature is off and every read says so without any outbound call", async () => {
  const f = fixtureWithLink();
  const { call } = tools(f, NO_CALLS, NOW, {});

  for (const [name, args] of [["raid_log_summary", {}], ["raid_log_fight", { fight: 2, section: "deaths" }], ["raid_log_pull", { fight: 2 }], ["raid_log_player", { player: "Nix" }], ["raid_log_compare", { baseline: "last_week" }]] as const) {
    const answer = Schema.decodeUnknownSync(result)(await call(name, args));

    assert.equal(answer.status, "disabled", name);
    assert.match(answer.message ?? "", /not set up/u);
  }
});

test("a raid with no report says no_report, and a report with no boss fight says not_ready", async () => {
  const f = fixture();
  const fake = new FakeWcl().standard();
  const { call } = tools(f, fake.fetch);

  assert.equal(Schema.decodeUnknownSync(result)(await call("raid_log_summary", {})).status, "no_report");
  assert.match(Schema.decodeUnknownSync(result)(await call("raid_log_summary", {})).message ?? "", /\/officer raid log/u);
  assert.equal(fake.calls.length, 0);

  link(f);
  const early = new FakeWcl().on("ReportFights", () => ({ reportData: { report: reportBody(CODE, { fights: [testFight(1, 0, "Trash", true, 60, 120, 0)] }) }, rateLimitData: QUOTA }));

  assert.equal(Schema.decodeUnknownSync(result)(await tools(f, early.fetch).call("raid_log_summary", {})).status, "not_ready");
});

test("the summary has kills, wipes, pull times, durations, wipe percent and deaths, and the text of a log is cleaned", async () => {
  const f = fixtureWithLink();
  const fake = new FakeWcl().standard();
  const summary = Schema.decodeUnknownSync(nightSummary)(await tools(f, fake.fetch).call("raid_log_summary", {}));

  assert.equal(summary.status, "ok");
  assert.deepEqual(summary.totals, { pulls: 4, kills: 2, wipes: 2 });
  assert.equal(summary.report.url, `https://forever.warcraftlogs.com/reports/${CODE}`);
  assert.equal(summary.report.linkedBy, "manual");
  assert.doesNotMatch(summary.report.title, /[@[\]()]/u);
  assert.deepEqual(summary.fights.map(fight => [fight.fight, fight.result, fight.durationSeconds, fight.wipePercent, fight.pullAt]), [
    [2, "wipe", 180, 31.4, "2026-12-14T02:05:00.000Z"],
    [3, "wipe", 200, 12.2, "2026-12-14T02:10:00.000Z"],
    [4, "kill", 252, null, "2026-12-14T02:20:00.000Z"],
    [5, "kill", 300, null, "2026-12-14T02:35:00.000Z"],
  ]);
  assert.deepEqual(summary.bosses.map(boss => [boss.boss, boss.kills, boss.wipes, boss.killDurationSeconds, boss.bestWipePercent]), [["Rage Winterchill", 1, 2, 252, 12.2], ["Anetheron", 1, 0, 300, null]]);
  assert.deepEqual(summary.deaths, { total: 12, fightsCounted: 4, fightsTotal: 4 });
  assert.equal(summary.live, false);
  assert.ok(JSON.stringify(summary).length < 64_000);
  assert.deepEqual(fake.unexpected, []);
});

test("a repeat read uses the cache, an expired row is a miss, and a recent report is kept for a short time", async () => {
  const f = fixtureWithLink();
  const fake = new FakeWcl().standard();

  await tools(f, fake.fetch).call("raid_log_summary", {});
  const first = fake.calls.length;
  assert.equal(fake.count("ReportFights"), 1);
  await tools(f, fake.fetch).call("raid_log_summary", {});
  assert.equal(fake.calls.length, first, "the second read makes no call");

  const row = f.database.prepare("SELECT fetched_at, expires_at FROM wcl_report_cache WHERE scope = 'fights'").get();
  assert.equal((Date.parse(String(row?.["expires_at"])) - Date.parse(String(row?.["fetched_at"]))) / 1_000, 3_600, "a finished report: the fights live one hour");
  const table = f.database.prepare("SELECT fetched_at, expires_at FROM wcl_report_cache WHERE scope LIKE 'table:2:deaths%'").get();
  assert.equal((Date.parse(String(table?.["expires_at"])) - Date.parse(String(table?.["fetched_at"]))) / 1_000, 21_600, "a finished fight: the table lives six hours");

  const later = new Date(Date.parse(NOW) + 2 * 3_600_000).toISOString();
  await tools(f, fake.fetch, later).call("raid_log_summary", {});
  assert.equal(fake.count("ReportFights"), 2, "the fights expired after one hour");
  assert.equal(fake.count("FightTable"), 4, "the tables are still kept");

  const recent = fixture();
  link(recent);
  const live = new FakeWcl().standard();
  const during = new Date(REPORT_END + 30 * 60_000).toISOString();
  const read = Schema.decodeUnknownSync(nightSummary)(await tools(recent, live.fetch, during).call("raid_log_summary", {}));
  const quick = recent.database.prepare("SELECT fetched_at, expires_at FROM wcl_report_cache WHERE scope = 'fights'").get();

  assert.equal(read.live, true);
  assert.equal((Date.parse(String(quick?.["expires_at"])) - Date.parse(String(quick?.["fetched_at"]))) / 1_000, 300, "a recent report is kept for five minutes");
  assert.ok(Number(f.database.prepare("SELECT COUNT(*) AS n FROM wcl_report_cache").get()?.["n"]) <= 400);
});

test("a partial answer is not kept in the cache", async () => {
  const f = fixtureWithLink();
  const fake = new FakeWcl().on("ReportFights", () => Response.json({ data: { reportData: { report: reportBody() } }, errors: [{ message: "part missing" }] })).on("FightTable", variables => ({ reportData: { report: { table: tableBody(String(variables["kind"]), Number(variables["fight"])) } } }));
  const summary = Schema.decodeUnknownSync(nightSummary)(await tools(f, fake.fetch).call("raid_log_summary", {}));

  assert.equal(summary.status, "partial");
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM wcl_report_cache WHERE scope = 'fights'").get()?.["n"], 0);
});

test("when the points of the hour run low the summary says partial and the missing deaths are null, not zero", async () => {
  const f = fixtureWithLink();
  f.database.prepare("INSERT INTO wcl_budget (id, limit_per_hour, spent, resets_at) VALUES (1, 1000, 850, ?)").run(new Date(Date.parse(NOW) + 600_000).toISOString());
  const fake = new FakeWcl().standard().on("ReportFights", () => ({ reportData: { report: reportBody() }, rateLimitData: { ...QUOTA, pointsSpentThisHour: 850, pointsResetIn: 600 } }));
  const summary = Schema.decodeUnknownSync(looseStruct({ ...nightSummary.schema.fields, notes: Schema.Array(Schema.String) }))(await tools(f, fake.fetch).call("raid_log_summary", {}));

  assert.equal(summary.status, "partial");
  assert.equal(summary.deaths.total, null);
  assert.equal(summary.deaths.fightsCounted, 0);
  assert.equal(fake.count("FightTable"), 0);
  assert.match(summary.notes.join(" "), /paused/u);
  assert.equal(summary.totals.kills, 2, "the kills do not depend on the extra reads");
});

test("a failed read of the report is a plain refusal with the wait, and no provider text", async () => {
  const f = fixtureWithLink();
  const fake = new FakeWcl().on("ReportFights", () => new Response("secret provider text", { status: 429, headers: { "retry-after": "120" } }));
  const text = await runOptional((await tools(f, fake.fetch).list)[0]?.run("{}", { id: "c" })) ?? "";
  const answer = Schema.decodeUnknownSync(looseStruct({ ...result.schema.fields, retryAfterSeconds: Schema.NullOr(Schema.Finite) }))(JSON.parse(text));

  assert.equal(answer.status, "deferred");
  assert.equal(answer.retryAfterSeconds, 120);
  assert.doesNotMatch(text, /secret provider text|client-secret|token-/u);
});

test("interrupt rows keep their original field order on fresh reads and cache hits", async () => {
  const f = fixtureWithLink();
  const table = { data: { entries: [{ name: "Kick", id: 42, total: 3 }] } };
  const fake = new FakeWcl().standard().on("FightTable", () => ({ reportData: { report: { table } }, rateLimitData: QUOTA }));
  const { call } = tools(f, fake.fetch);
  const read = async () => JSON.stringify((await call("raid_log_fight", { fight: 4, section: "interrupts" })).rows);

  assert.equal(await read(), '[{"name":"Kick","id":42,"value":3,"count":null,"label":null,"parts":[]}]');
  assert.equal(await read(), '[{"id":42,"name":"Kick","value":3,"count":null,"label":null,"parts":[]}]');
});

test("each section of a fight has its rows, in order, with units, and an empty section is not a proof of nothing", async () => {
  const f = fixtureWithLink();
  const fake = new FakeWcl().standard();
  const { call } = tools(f, fake.fetch);
  const section = async (name: string, fight = 4) => Schema.decodeUnknownSync(looseStruct({ status: Schema.String, rows: Schema.Array(looseStruct({ name: Schema.String, value: Schema.NullOr(Schema.Finite), count: Schema.NullOr(Schema.Finite), label: Schema.NullOr(Schema.String) })), unit: Schema.String, notes: Schema.Array(Schema.String), fight: looseStruct({ boss: Schema.String, durationSeconds: Schema.Finite }) }))(await call("raid_log_fight", { fight, section: name }));

  const deaths = await section("deaths");
  assert.deepEqual(deaths.rows.map(row => [row.name, row.value, row.label]), [["Garrick", 40, "Fire Nova"], ["Nix", 95, "Fire Nova"], ["Hesper", 120, "Shadow Bolt"]], "seconds into the fight, earliest first");
  assert.equal(deaths.fight.boss, "Rage Winterchill");
  assert.equal(deaths.fight.durationSeconds, 252);
  assert.equal((await section("damage_done")).rows[0]?.value, 1_200_000);
  assert.equal((await section("healing")).rows[0]?.name, "Hesper");
  assert.equal((await section("damage_taken")).rows[0]?.name, "Garrick");
  assert.deepEqual((await section("buffs")).rows.map(row => [row.name, row.value]), [["Power Word: Fortitude", 250], ["Flask of the Titans", 240]]);
  assert.deepEqual((await section("consumables")).rows.map(row => row.name), ["Flask of the Titans"]);
  assert.deepEqual((await section("interrupts")).rows.map(row => [row.name, row.value]), [["Nix", 3]]);
  const parses = await section("parses");
  assert.deepEqual(parses.rows.map(row => [row.name, row.value, row.count]), [["Nix", 91.2, 4_800], ["Hesper", 64, 3_900]]);
  assert.match(parses.unit, /percent rank/u);

  const dispels = await section("dispels");
  assert.equal(dispels.status, "ok");
  assert.deepEqual(dispels.rows, []);
  assert.match(dispels.notes.join(" "), /not proof/u);
  assert.deepEqual(fake.unexpected, []);
});

test("the pull tool gives the card of one pull in one call, and refuses trash and extra fields", async () => {
  const f = fixtureWithLink();
  const fake = new FakeWcl().standard();
  const { call } = tools(f, fake.fetch);
  const card = Schema.decodeUnknownSync(looseStruct({ status: Schema.String, pull: looseStruct({ number: Schema.Finite, of: Schema.Finite }), deaths: Schema.NullOr(looseStruct({ total: Schema.Finite })), interrupts: Schema.NullOr(Schema.Finite), dispels: Schema.NullOr(Schema.Finite) }))(await call("raid_log_pull", { fight: 4 }));

  assert.equal(card.status, "ok");
  assert.equal(card.deaths?.total, 3);
  assert.equal(card.interrupts, 3);
  assert.ok(card.pull.number >= 1 && card.pull.number <= card.pull.of);
  assert.equal(Schema.decodeUnknownSync(result)(await call("raid_log_pull", { fight: 1 })).status, "no_such_fight");
  assert.ok(Schema.decodeUnknownSync(result)(await call("raid_log_pull", { fight: 4, report: OTHER_CODE })).error);
});

test("a fight that is not a boss fight, a bad section, an extra field, and a report address are refused", async () => {
  const f = fixtureWithLink();
  const fake = new FakeWcl().standard();
  const { call } = tools(f, fake.fetch);

  assert.equal(Schema.decodeUnknownSync(result)(await call("raid_log_fight", { fight: 1, section: "deaths" })).status, "no_such_fight", "trash is not a boss fight");
  assert.equal(Schema.decodeUnknownSync(result)(await call("raid_log_fight", { fight: 99, section: "deaths" })).status, "no_such_fight");
  assert.ok(Schema.decodeUnknownSync(result)(await call("raid_log_fight", { fight: 4, section: "bogus" })).error);
  assert.ok(Schema.decodeUnknownSync(result)(await call("raid_log_fight", { fight: 4, section: "deaths", report: OTHER_CODE })).error, "a member cannot name another report");
  assert.ok(Schema.decodeUnknownSync(result)(await call("raid_log_summary", { code: OTHER_CODE })).error);
  assert.equal(fake.calls.filter(item => item.variables["code"] === OTHER_CODE).length, 0);
});

test("names from a log cannot ping or format", async () => {
  const f = fixtureWithLink();
  const fake = new FakeWcl().standard().on("FightTable", () => ({ reportData: { report: { table: { data: { entries: [{ name: "Evil@everyone <@123>", total: 5 }, { name: "`**Bad**`‮", total: 4 }] } } } } }));
  const answer = Schema.decodeUnknownSync(Schema.Struct({ rows: Schema.Array(Schema.Struct({ name: Schema.String })) }))(await tools(f, fake.fetch).call("raid_log_fight", { fight: 4, section: "damage_done" }));

  for (const row of answer.rows) assert.doesNotMatch(row.name, /[@<>`*‮]/u);
  assert.deepEqual(answer.rows.map(row => row.name), ["Evileveryone 123", "Bad"]);
});

test("one player over the night: damage, healing, deaths, and a number the log lacks is null", async () => {
  const f = fixtureWithLink();
  const fake = new FakeWcl().standard();
  const playerNight = looseStruct({ status: Schema.String, player: Schema.String, totals: Schema.Struct({ damage: Schema.NullOr(Schema.Finite), healing: Schema.NullOr(Schema.Finite), deaths: Schema.NullOr(Schema.Finite), fightsRead: Schema.Finite }), fights: Schema.Array(looseStruct({ fight: Schema.Finite, damage: Schema.NullOr(Schema.Finite), healing: Schema.NullOr(Schema.Finite), diedAtSeconds: Schema.NullOr(Schema.Finite), diedTo: Schema.NullOr(Schema.String) })) });
  const decodePlayerNight = Schema.decodeUnknownSync(playerNight);
  const nix = decodePlayerNight(await tools(f, fake.fetch).call("raid_log_player", { player: "nix" }));

  assert.equal(nix.player, "Nix");
  assert.deepEqual(nix.totals, { damage: 4_800_000, healing: 0, deaths: 4, fightsRead: 4 });
  assert.deepEqual(nix.fights[0], { fight: 2, boss: "Rage Winterchill", result: "wipe", damage: 1_200_000, healing: 0, damageTaken: 200_000, deaths: 1, diedAtSeconds: 95, diedTo: "Fire Nova" });
  assert.equal(decodePlayerNight(await tools(f, fake.fetch).call("raid_log_player", { player: "gar" })).player, "Garrick", "the start of one name is enough");
  assert.equal(Schema.decodeUnknownSync(result)(await tools(f, fake.fetch).call("raid_log_player", { player: "Zed" })).status, "no_such_player");

  const broken = new FakeWcl().standard().on("FightTable", variables => variables["kind"] === "Healing" ? new Response("no", { status: 503 }) : { reportData: { report: { table: tableBody(String(variables["kind"]), Number(variables["fight"])) } } });
  const partial = decodePlayerNight(await tools(fixtureWithLink(), broken.fetch).call("raid_log_player", { player: "Nix" }));

  assert.equal(partial.status, "partial");
  assert.equal(partial.totals.healing, null, "a table that could not be read is null, not 0");
  assert.equal(partial.totals.damage, 4_800_000);
});

function fixtureWithLink(): ReturnType<typeof fixture> {
  const f = fixture();
  link(f);

  return f;
}

function twoWeeks(f: ReturnType<typeof fixture>): FakeWcl {
  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-12-07T02:00:00Z', '2026-12-07T04:00:00Z', 'Hyjal Summit', 20, 'done')").run();
  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (3, '2026-11-30T02:00:00Z', '2026-11-30T04:00:00Z', 'Hyjal Summit', 20, 'done')").run();
  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (4, '2026-12-07T02:00:00Z', '2026-12-07T04:00:00Z', 'Karazhan', 10, 'done')").run();
  link(f, CODE, 1);
  link(f, OTHER_CODE, 2);
  link(f, "ThirdCode00000001", 3);
  link(f, "KaraCode00000001", 4);
  const start = Date.parse("2026-12-07T01:55:00Z");

  return new FakeWcl().standard().on("ReportFights", variables => {
    const code = variables["code"];

    if (code === CODE) return { reportData: { report: reportBody(CODE) }, rateLimitData: QUOTA };

    if (code === OTHER_CODE) return { reportData: { report: reportBody(OTHER_CODE, { start, end: start + 7_200_000, fights: [testFight(2, 601, "Rage Winterchill", true, 600, 300, 0), testFight(3, 602, "Anetheron", false, 1_200, 240, 40)] }) }, rateLimitData: QUOTA };

    return { reportData: { report: reportBody(String(code), { start: start - 7 * 86_400_000, end: start - 7 * 86_400_000 + 7_200_000, fights: [testFight(2, 601, "Rage Winterchill", true, 600, 280, 0)] }) }, rateLimitData: QUOTA };
  });
}

const comparisonReply = looseStruct({ status: Schema.String, reportsChecked: Schema.optional(Schema.Finite), against: Schema.optional(Schema.NullOr(Schema.Struct({ raid: Schema.Finite }))), lines: Schema.optional(Schema.Array(looseStruct({ boss: Schema.String, killDeltaSeconds: Schema.NullOr(Schema.Finite), wipeDeltaPercent: Schema.NullOr(Schema.Finite), baseline: Schema.NullOr(looseStruct({ killDurationSeconds: Schema.NullOr(Schema.Finite) })) }))), message: Schema.optional(Schema.String) });

test("the comparison with last week uses the linked raid of the same instance, and a wipe is never compared with a kill", async () => {
  const f = fixture();
  const fake = twoWeeks(f);
  const answer = Schema.decodeUnknownSync(comparisonReply)(await tools(f, fake.fetch).call("raid_log_compare", { baseline: "last_week" }));

  assert.equal(answer.status, "ok");
  assert.equal(answer.against?.raid, 2, "not the raid of another instance");
  assert.deepEqual(answer.lines?.map(line => [line.boss, line.killDeltaSeconds, line.wipeDeltaPercent]), [["Rage Winterchill", -48, null], ["Anetheron", null, null]], "Anetheron: a kill now and a wipe then, so no delta");
  assert.deepEqual(fake.unexpected, []);

  const one = Schema.decodeUnknownSync(comparisonReply)(await tools(f, fake.fetch).call("raid_log_compare", { baseline: "last_week", fight: 5 }));

  assert.deepEqual(one.lines?.map(line => line.boss), ["Anetheron"], "one boss only");
  assert.equal(Schema.decodeUnknownSync(comparisonReply)(await tools(f, fake.fetch).call("raid_log_compare", { baseline: "last_week", fight: 1 })).status, "no_such_fight");
});

test("the comparison with the best kill reads the earlier linked reports and says how many it checked", async () => {
  const f = fixture();
  const fake = twoWeeks(f);
  const answer = Schema.decodeUnknownSync(comparisonReply)(await tools(f, fake.fetch).call("raid_log_compare", { baseline: "best_kill" }));

  assert.equal(answer.status, "ok");
  assert.equal(answer.reportsChecked, 2);
  assert.deepEqual(answer.lines?.map(line => [line.boss, line.killDeltaSeconds, line.baseline?.killDurationSeconds ?? null]), [["Rage Winterchill", -28, 280], ["Anetheron", null, null]]);
});

test("a comparison with no earlier linked raid says no_baseline", async () => {
  const f = fixtureWithLink();
  const answer = Schema.decodeUnknownSync(comparisonReply)(await tools(f, new FakeWcl().standard().fetch).call("raid_log_compare", { baseline: "best_kill" }));

  assert.equal(answer.status, "no_baseline");
  assert.match(answer.message ?? "", /No earlier raid/u);
});

const command = (path: readonly string[], values: readonly (readonly [string, string | number | boolean])[], actorId = MEMBER_ID): CommandInput => ({ id: "800000000000000001", actorId, token: "t", channelId: null, name: path[0] ?? "", path, values: new Map(values), users: {} });

test("the menu paths /raid log and /officer raid log go to the log handler, preserving omission on officer writes", async () => {
  const f = fixture();
  const member = await runTestEffect(f.db, routeCommand(command(["raid", "log"], []), NOW));
  const officer = await runTestEffect(f.db, routeCommand(command(["officer", "raid", "log"], [["report", CODE]], OFFICER_ID), NOW));

  assert.deepEqual([member.name, member.path, member.values.get("raid")], ["wcl", ["wcl", "show"], "1"]);
  assert.deepEqual([officer.name, officer.path, officer.values.get("raid")], ["wcl", ["wcl", "link"], undefined]);
});

async function say(response: Response | null): Promise<string> {
  if (response === null) throw new Error("No reply");

  return Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String, allowed_mentions: Schema.Struct({ parse: Schema.Array(Schema.String) }), flags: Schema.Finite }) }))(await response.json()).data.content;
}

test("/raid log answers with the same facts as the chat tools, and only to active members", async () => {
  const f = fixtureWithLink();
  const fake = new FakeWcl().standard();
  const ctx = { env: { DB: f.db, FORM_SECRET: SECRET, ...ENV_SECRETS }, transport: fake.fetch, now: NOW };
  const ask = async (values: readonly (readonly [string, string | number | boolean])[], actor = MEMBER_ID) => say(await runTestEffect(ctx.env, handleWarcraftLogsCommand({ ...command(["wcl", "show"], [["raid", "1"], ...values], actor), name: "wcl" }, ctx)));

  const summary = await ask([]);
  assert.match(summary, /^Pulls: 4\nKills: 2\nWipes: 2\nDeaths: 12$/mu);
  assert.match(summary, /\*\*Rage Winterchill\*\* · killed in 4:12 · 2 wipes/u);
  assert.match(summary, new RegExp(`https://forever.warcraftlogs.com/reports/${CODE}`, "u"));
  assert.ok(summary.length <= 2_000);

  assert.match(await ask([["show", "deaths"], ["fight", 4]]), /^1\. Garrick · Fire Nova · 0:40$/mu);
  assert.match(await ask([["show", "deaths"]]), /Give the fight number/u);
  assert.match(await ask([["player", "nix"]]), /^\*\*Nix\*\*\n4 boss fights\nDamage: 4\.8M\nHealing: 0\nDeaths: 4\n\n\*\*Fights\*\*\n• \*\*#2 Rage Winterchill\*\* · wipe\nDamage 1\.2M/mu);
  assert.match(await ask([["show", "last_week"]]), /No raid of the same instance/u);
  assert.match(await ask([], "400000000000000099"), /Only guild members/u);

  f.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, MEMBER_ID);
  assert.match(await ask([]), /Only guild members/u);
});

test("/officer raid log checks first, writes with confirm, and refuses a member", async () => {
  const f = fixture();
  const fake = new FakeWcl().standard();
  const ctx = { env: { DB: f.db, FORM_SECRET: SECRET, ...ENV_SECRETS }, transport: fake.fetch, now: NOW };
  const run = async (values: readonly (readonly [string, string | number | boolean])[], actor = OFFICER_ID) => say(await runTestEffect(ctx.env, handleWarcraftLogsCommand({ ...command(["wcl", "link"], [["raid", "1"], ...values], actor), name: "wcl" }, ctx)));

  assert.match(await run([["report", CODE]], MEMBER_ID), /Only current officers/u);
  assert.match(await run([["report", CODE]]), /Nothing was linked yet/u);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM raid_wcl_reports").get()?.["n"], 0);
  assert.match(await run([["report", CODE], ["confirm", true]]), /^Linked /u);
  assert.equal(f.database.prepare("SELECT report_code FROM raid_wcl_reports").get()?.["report_code"], CODE);
});

test("the read tools are for every member and the link tool is for officers", async () => {
  for (const name of ["raid_log_summary", "raid_log_fight", "raid_log_player", "raid_log_compare"] as const) {
    assert.partialDeepStrictEqual(AGENT_TOOLS[name], { access: "read", who: "member", where: "anywhere", private: true });
  }

  assert.deepEqual(AGENT_TOOLS.link_raid_log, { access: "write", who: "officer", where: "anywhere", private: true, confirmation: true });
  assert.deepEqual(AGENT_TOOLS.live_pull_analysis, { access: "write", who: "officer", where: "anywhere", private: false });
  const f = fixture();

  assert.deepEqual((effectTools(f.db, testWclTools({}, withDiscordGlobalLimit(NO_CALLS, createDiscordGlobalLimit()), { requester: MEMBER_ID, now: NOW }))).map(tool => tool.definition.function.name), ["raid_log_summary", "raid_log_fight", "raid_log_pull", "raid_log_player", "raid_log_compare"]);
  assert.deepEqual((effectTools(f.db, testWclOfficerTools({}, withDiscordGlobalLimit(NO_CALLS, createDiscordGlobalLimit()), { requester: OFFICER_ID, now: NOW }))).map(tool => tool.definition.function.name), ["link_raid_log", "live_pull_analysis"]);
  assert.deepEqual((effectTools(f.db, testWclSearchTools({}, withDiscordGlobalLimit(NO_CALLS, createDiscordGlobalLimit()), { requester: MEMBER_ID, requestId: "run-1", now: NOW }))).map(tool => tool.definition.function.name), ["wcl_search", "wcl_query", "compare_report", "review_player", "raid_night_review", "save_goal", "my_goals", "drop_goal"]);
});

test("the readers return refusals, never throw, for a read with no link or a missing fight", async () => {
  const f = fixture();
  await runEffect(f.db, Effect.flatMap(wclRuntime(ENV_SECRETS, new FakeWcl().standard().fetch, NOW), rt => Effect.gen(function* () {
    assert.equal((yield* readSummary(rt, 1)).status, "no_report");
    assert.equal((yield* readFight(rt, 1, 2, "deaths")).status, "no_report");
    assert.equal((yield* readPlayer(rt, 1, "Nix")).status, "no_report");
    assert.equal((yield* readComparison(rt, 1, "last_week", null)).status, "no_report");
  })));
});

const withRt = <A>(f: ReturnType<typeof fixture>, transport: typeof fetch, work: (rt: WclRuntime<BotOperation>) => Effect.Effect<A, Stop, BotOperation>, options: Parameters<typeof wclRuntime>[3] = {}) =>
  runEffect(f.db, Effect.flatMap(wclRuntime(ENV_SECRETS, transport, NOW, options), work));

function dataOf<T>(read: Read<T>): T {
  if (!("data" in read)) throw new Error(`The read was refused: ${read.status} ${read.message}`);

  return read.data;
}

const tableReply = (variables: Readonly<Record<string, Json>>, body: Json = tableBody(String(variables["kind"]), Number(variables["fight"]))) => ({ reportData: { report: { table: body } }, rateLimitData: QUOTA });

test("the reads work with a transport that fails on a method call, as the Worker fetch does", async () => {
  const f = fixtureWithLink();
  const fake = new FakeWcl().standard();
  const answer = Schema.decodeUnknownSync(nightSummary)(await tools(f, strictThis(fake.fetch)).call("raid_log_summary", {}));

  assert.equal(answer.status, "ok");
  assert.equal(answer.totals.pulls, 4);
});

test("the chat tools read for active members only, like /raid log", async () => {
  const f = fixtureWithLink();
  const fake = new FakeWcl().standard();
  f.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, MEMBER_ID);
  const args: readonly (readonly [string, Args])[] = [["raid_log_summary", {}], ["raid_log_fight", { fight: 4, section: "deaths" }], ["raid_log_player", { player: "Nix" }], ["raid_log_compare", { baseline: "last_week" }]];

  for (const requester of [MEMBER_ID, "400000000000000099"]) {
    const list = effectTools(f.db, testWclTools({ ...ENV_SECRETS }, withDiscordGlobalLimit(fake.fetch, createDiscordGlobalLimit()), { requester, now: NOW }));

    for (const [name, input] of args) {
      const tool = list.find(item => item.definition.function.name === name);
      const answer = Schema.decodeUnknownSync(result)(JSON.parse(await runOptional(tool?.run(JSON.stringify(input), { id: "c" })) ?? "{}"));

      assert.match(answer.error ?? "", /Only guild members/u, `${name} for ${requester}`);
    }
  }

  assert.equal(fake.calls.length, 0, "a refused caller makes no read");
  assert.equal(fake.tokenCalls, 0);
});

test("a guild search that is partial links nothing", async () => {
  const f = fixture();
  const fake = new FakeWcl().on("GuildReports", () => Response.json({ data: guildReports([searchHit(CODE)]), errors: [{ message: "A part of the search could not be read." }] }));
  const found = await discover(f, fake);

  assert.equal(found.status, "unfinished");
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM raid_wcl_reports").get()?.["n"], 0);
});

test("an exact player name in a later fight takes precedence over an earlier prefix", async () => {
  const f = fixtureWithLink();

  const fake = new FakeWcl().standard().on("FightTable", variables => tableReply(variables, { data: { entries: variables["fight"] === 2
    ? [{ name: "Anabel", id: 11, total: 900 }]
    : [{ name: "Ana", id: 12, total: 100 }, { name: "Anabel", id: 11, total: 900 }] } }));

  const night = dataOf(await withRt(f, fake.fetch, rt => readPlayer(rt, 1, "Ana")));

  assert.equal(night.player, "Ana");
  assert.deepEqual(night.fights.map(fight => fight.damage), [0, 100, 100, 100]);
});

test("an ambiguous prefix cannot select a player from a later fight alone", async () => {
  const f = fixtureWithLink();

  const fake = new FakeWcl().standard().on("FightTable", variables => tableReply(variables, { data: { entries: variables["fight"] === 2
    ? [{ name: "Bobert", id: 11, total: 900 }, { name: "Bobby", id: 12, total: 100 }]
    : [{ name: "Bobby", id: 12, total: 100 }] } }));

  assert.equal((await withRt(f, fake.fetch, rt => readPlayer(rt, 1, "Bob"))).status, "no_such_player");
  const night = dataOf(await withRt(f, fake.fetch, rt => readPlayer(rt, 1, "Bobby")));
  assert.equal(night.totals.damage, 400);
});

test("a player whose death tables all failed has deaths null, not 0", async () => {
  const f = fixtureWithLink();
  const fake = new FakeWcl().standard().on("FightTable", variables => variables["kind"] === "Deaths" ? new Response("no", { status: 503 }) : tableReply(variables));
  const read = await withRt(f, fake.fetch, rt => readPlayer(rt, 1, "Nix"));
  const night = dataOf(read);

  assert.equal(read.status, "partial");
  assert.equal(night.totals.deaths, null);
  assert.deepEqual(night.fights.map(line => line.deaths), [null, null, null, null]);
  assert.equal(night.totals.damage, 4_800_000);
});

test("every death of a player in a fight counts, also a repeat death and a death with no time", async () => {
  const f = fixtureWithLink();
  const base = 600_000;

  const fake = new FakeWcl().standard().on("FightTable", variables => variables["kind"] === "Deaths" && variables["fight"] === 2
    ? tableReply(variables, { data: { entries: [
      { name: "Nix", id: 11, deathTime: base + 95_000, killingBlow: { name: "Fire Nova" } },
      { name: "Nix", id: 11, killingBlow: { name: "Melee" } },
      { name: "Garrick", id: 12, deathTime: base + 40_000, killingBlow: { name: "Fire Nova" } },
    ] } })
    : tableReply(variables));

  const night = dataOf(await withRt(f, fake.fetch, rt => readPlayer(rt, 1, "Nix")));

  assert.equal(night.fights[0]?.deaths, 2);
  assert.equal(night.fights[0]?.diedAtSeconds, 95);
  assert.equal(night.fights[0]?.diedTo, "Fire Nova");
  assert.equal(night.totals.deaths, 5);
  assert.equal(dataOf(await withRt(f, fake.fetch, rt => readPlayer(rt, 1, "Hesper"))).fights[1]?.deaths, 1);
});

test("a player row that is missing from a table that was cut is null, not 0", async () => {
  const f = fixtureWithLink();
  const filler = Array.from({ length: 45 }, (_item, index) => ({ name: `Filler${index}`, id: 100 + index, total: 2_000_000 - index * 1_000 }));
  const fake = new FakeWcl().standard().on("FightTable", variables => variables["kind"] === "DamageDone" && variables["fight"] === 2 ? tableReply(variables, { data: { entries: [...filler, { name: "Nix", id: 11, total: 10 }] } }) : tableReply(variables));
  const read = await withRt(f, fake.fetch, rt => readPlayer(rt, 1, "Nix"));
  const night = dataOf(read);

  assert.equal(night.fights[0]?.damage, null, "the row of Nix is cut off, so its value is unknown");
  assert.equal(night.fights[1]?.damage, 1_200_000);
  assert.equal(night.totals.damage, 3_600_000);
  assert.equal(read.status, "partial");
  assert.match(read.status === "partial" ? read.notes.join(" ") : "", /Some log data is missing/u);
});

test("a player read that finds the points of the hour spent says deferred, with the wait", async () => {
  const f = fixtureWithLink();
  f.database.prepare("INSERT INTO wcl_budget (id, limit_per_hour, spent, resets_at) VALUES (1, 1000, 850, ?)").run(new Date(Date.parse(NOW) + 600_000).toISOString());
  const fake = new FakeWcl().standard().on("ReportFights", () => ({ reportData: { report: reportBody() }, rateLimitData: { ...QUOTA, pointsSpentThisHour: 850, pointsResetIn: 600 } }));
  const read = await withRt(f, fake.fetch, rt => readPlayer(rt, 1, "Nix"));

  assert.deepEqual([read.status, "retryAfterSeconds" in read ? read.retryAfterSeconds : "none"], ["deferred", 600]);
  assert.equal(fake.count("FightTable"), 0, "the read stops at the first refusal of the budget");
});

test("a player name that is empty after cleaning is refused before any read", async () => {
  const f = fixtureWithLink();
  const fake = new FakeWcl().standard();

  for (const name of ["@@@", " <>`` ", "​"]) {
    assert.equal((await withRt(f, fake.fetch, rt => readPlayer(rt, 1, name))).status, "no_such_player", JSON.stringify(name));
  }

  assert.equal(fake.calls.length + fake.tokenCalls, 0);
});

test("a report of many fights is read with at most six calls at once and stops at its deadline with a partial read", async () => {
  const f = fixtureWithLink();
  const fights = Array.from({ length: 30 }, (_item, index) => testFight(index + 2, 601, "Rage Winterchill", index % 3 === 2, 600 + index * 400, 300, 20));
  const fake = new FakeWcl().standard().on("ReportFights", () => ({ reportData: { report: reportBody(CODE, { fights }) }, rateLimitData: QUOTA }));
  const clock = { time: 0 };
  const flight = { now: 0, most: 0 };

  const slow: typeof fetch = async (input, init) => {
    flight.now += 1;
    flight.most = Math.max(flight.most, flight.now);
    await new Promise(resolve => setTimeout(resolve, 4));
    clock.time += 5_000;
    flight.now -= 1;

    return fake.fetch(input, init);
  };

  const read = await withRt(f, slow, rt => readSummary(rt, 1), { readMs: 18_000, clock: () => clock.time });
  const summary = dataOf(read);

  assert.equal(read.status, "partial");
  assert.ok(flight.most >= 2 && flight.most <= 6, `calls at once: ${flight.most}`);
  assert.ok(fake.count("FightTable") > 0 && fake.count("FightTable") < 30, `table calls: ${fake.count("FightTable")}`);
  assert.ok(summary.deaths.fightsCounted < summary.deaths.fightsTotal);
  assert.equal(summary.deaths.total === null, false);
  assert.match(read.status === "partial" ? read.notes.join(" ") : "", /slow|time/iu);
  assert.equal(summary.totals.pulls, 30, "the pulls come from the report, not from the extra reads");
});

test("a player read stops at its deadline with a partial read too", async () => {
  const f = fixtureWithLink();
  const fights = Array.from({ length: 14 }, (_item, index) => testFight(index + 2, 601, "Rage Winterchill", false, 600 + index * 400, 300, 20));
  const fake = new FakeWcl().standard().on("ReportFights", () => ({ reportData: { report: reportBody(CODE, { fights }) }, rateLimitData: QUOTA }));
  const clock = { time: 0 };

  const slow: typeof fetch = async (input, init) => {
    await new Promise(resolve => setTimeout(resolve, 2));
    clock.time += 3_000;

    return fake.fetch(input, init);
  };

  const read = await withRt(f, slow, rt => readPlayer(rt, 1, "Nix"), { readMs: 18_000, clock: () => clock.time });

  assert.equal(read.status, "partial");
  assert.ok(fake.count("FightTable") < 56, `table calls: ${fake.count("FightTable")}`);
  assert.equal(dataOf(read).player, "Nix");
});

test("an officer who replaces a link must name the report that the check showed, and a change in between is refused", async () => {
  const f = fixture();
  const fake = new FakeWcl().on("ReportFights", variables => ({ reportData: { report: reportBody(String(variables["code"])) }, rateLimitData: QUOTA }));
  const call = officerTool(f, fake.fetch);
  link(f, CODE, 1);

  const bare = await call({ report: OTHER_CODE, confirm: true });
  assert.match(bare.error ?? "", new RegExp(`replaces.*${CODE}`, "su"));
  assert.equal(f.database.prepare("SELECT report_code FROM raid_wcl_reports").get()?.["report_code"], CODE);

  f.database.prepare("UPDATE raid_wcl_reports SET report_code = 'ThirdCode00000001' WHERE raid_id = 1").run();
  assert.match((await call({ report: OTHER_CODE, confirm: true, replaces: CODE })).error ?? "", /Another officer changed the link/u);
  assert.equal(f.database.prepare("SELECT report_code FROM raid_wcl_reports").get()?.["report_code"], "ThirdCode00000001");

  assert.equal((await call({ report: OTHER_CODE, confirm: true, replaces: "https://forever.warcraftlogs.com/reports/ThirdCode00000001" })).outcome, "replaced");
});

test("a replacement is written only when the report that is linked now is the one that the caller expected", async () => {
  const f = fixture();
  link(f, CODE, 1);
  const input = { raidId: 1, method: "manual", actor: OFFICER_ID, now: NOW, replace: true } as const;

  assert.deepEqual(await runEffect(f.db, saveLink({ ...input, code: OTHER_CODE, expected: "ThirdCode00000001" })), { outcome: "changed_meanwhile" });
  assert.equal(f.database.prepare("SELECT report_code FROM raid_wcl_reports").get()?.["report_code"], CODE);
  assert.deepEqual(await runEffect(f.db, saveLink({ ...input, code: OTHER_CODE, expected: CODE })), { outcome: "replaced" });
});

test("a comparison does not use a held raid for a member, and does for an officer", async () => {
  const f = fixture();
  const fake = twoWeeks(f);
  f.database.prepare("UPDATE raids SET held_until = '2026-12-30T00:00:00Z' WHERE id = 2").run();
  await withRt(f, fake.fetch, rt => Effect.gen(function* () {
    assert.equal((yield* readComparison(rt, 1, "last_week", null, MEMBER_ID)).status, "no_baseline");
    assert.equal((yield* readComparison(rt, 1, "last_week", null, "")).status, "no_baseline");
    assert.equal(dataOf(yield* readComparison(rt, 1, "last_week", null, OFFICER_ID)).against?.raid, 2);
  }));
});

test("a partial answer or a cut table makes the status partial, with the note that data is missing", async () => {
  const f = fixture();
  const fake = twoWeeks(f);
  fake.on("ReportFights", variables => variables["code"] === OTHER_CODE
    ? Response.json({ data: { reportData: { report: reportBody(OTHER_CODE, { start: Date.parse("2026-12-07T01:55:00Z"), end: Date.parse("2026-12-07T03:55:00Z"), fights: [testFight(2, 601, "Rage Winterchill", true, 600, 300, 0)] }) } }, errors: [{ message: "A part is missing." }] })
    : { reportData: { report: reportBody(String(variables["code"])) }, rateLimitData: QUOTA });

  const comparison = await withRt(f, fake.fetch, rt => readComparison(rt, 1, "last_week", null));

  assert.equal(comparison.status, "partial");
  assert.match("notes" in comparison ? comparison.notes.join(" ") : "", /Some log data is missing/u);

  const g = fixtureWithLink();
  const crowd = Array.from({ length: 45 }, (_item, index) => ({ name: `Raider${index}`, id: 100 + index, deathTime: 600_000 + index * 1_000, killingBlow: { name: "Fire Nova" } }));
  const cut = new FakeWcl().standard().on("FightTable", variables => variables["kind"] === "Deaths" && variables["fight"] === 2 ? tableReply(variables, { data: { entries: crowd } }) : tableReply(variables));
  const summary = await withRt(g, cut.fetch, rt => readSummary(rt, 1));

  assert.equal(summary.status, "partial", "a death list that was cut is a lower bound");
  assert.match("notes" in summary ? summary.notes.join(" ") : "", /Some log data is missing/u);
});

test("the cache keeps at most 400 rows", async () => {
  const f = fixtureWithLink();
  const fake = new FakeWcl().standard();
  const insert = f.database.prepare("INSERT INTO wcl_report_cache (report_code, scope, body, fetched_at, expires_at) VALUES (?, ?, '{}', ?, '2027-01-01T00:00:00Z')");

  for (let index = 0; index < 450; index += 1) insert.run(`Old${String(index).padStart(10, "0")}`, "fights", new Date(Date.parse(NOW) - 1_000_000 + index).toISOString());

  await withRt(f, fake.fetch, rt => readSummary(rt, 1));
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM wcl_report_cache").get()?.["n"], 400);
});

test("the comparison with last week identifies live coverage", async () => {
  const f = fixture();
  const fake = twoWeeks(f);
  f.database.prepare("DELETE FROM raid_wcl_reports WHERE raid_id = 1").run();
  livePull(f, CODE, 4, "posted");
  const read = Schema.decodeUnknownSync(Schema.Struct({ notes: Schema.Array(Schema.String) }))(await tools(f, fake.fetch).call("raid_log_compare", { raid: 1, baseline: "last_week" }));

  assert.ok(read.notes.includes("Only pulls tracked live are shown."));
});

test("API denial, outage, and disabled states never permit web_search or read_source fallback for Warcraft Logs, and prompt/skills state the rule", async () => {
  for (const [label, status, envExtra, fake] of [
    ["access_denied", "access_denied", ENV_SECRETS, new FakeWcl().on("ReportFights", () => new Response("forbidden", { status: 403 }))],
    ["unavailable", "unavailable", ENV_SECRETS, new FakeWcl().on("ReportFights", () => new Response("down", { status: 503 }))],
    ["disabled", "disabled", {}, new FakeWcl()],
  ] as const) {
    const f = fixtureWithLink();
    const summaryTool = (effectTools(f.db, testWclTools({ ...envExtra }, withDiscordGlobalLimit(fake.fetch, createDiscordGlobalLimit()), { requester: MEMBER_ID, now: NOW }))).find(item => item.definition.function.name === "raid_log_summary");
    assert.ok(summaryTool, label);
    const read = Schema.decodeUnknownSync(result)(JSON.parse(await runPure(summaryTool.run("{}"))));

    assert.equal(read.status, status, label);

    let searchCalls = 0;
    let browserCalls = 0;

    const searchReply = await runEffect(f.db, present(createWebSearch({
      WEB_SEARCH_GATEWAY_NAME: "synthetic",
      AI: {
        async websearch() {
          searchCalls += 1;

          return Response.json({ items: [] });
        },
      },
    }))({ requestId: `fallback-${label}`, requesterId: MEMBER_ID, question: `site:forever.warcraftlogs.com/reports/${CODE}`, now: NOW, timeoutMs: 1_000 }, "general"));

    assert.deepEqual(searchReply.items, [], label);
    assert.match(searchReply.error ?? "", /official Warcraft Logs API/u, label);
    assert.equal(searchCalls, 0, label);

    const openLink = (effectTools(f.db, lookTools({
      AI_GATEWAY_NAME: "synthetic",
      AI: { async run() { return {}; } },
      BROWSER: {
        async quickAction() {
          browserCalls += 1;

          return Response.json({ success: true, result: "Scraped" });
        },
      },
    }, fake.fetch, {
      ...NO_INTAKE,
      links: [{ handle: "link1", url: `https://forever.warcraftlogs.com/reports/${CODE}`, from: "your message", preview: { title: "Hidden", description: "Hidden" } }],
    }, { requestId: `fallback-${label}`, actorId: MEMBER_ID }))).find(item => item.definition.function.name === "read_source");

    assert.ok(openLink);
    const linkReply = Schema.decodeUnknownSync(looseStruct({ error: Schema.String, preview: Schema.optional(Schema.Unknown) }))(JSON.parse(await runPure(openLink.run('{"handle":"link1"}'))));

    assert.match(linkReply.error, /official Warcraft Logs API/u, label);
    assert.equal(linkReply.preview, undefined, label);
    assert.equal(browserCalls, 0, label);
  }

  assert.match(AGENT_RULES, /official Warcraft Logs API tools/u);
  assert.match(AGENT_RULES, /Never use web_search, read_source/u);
  assert.doesNotMatch(AGENT_RULES, /link_raid_log|live_pull_analysis|officer-raid-logs/u);
});

test("a failed store read in a raid log tool is a typed failure of the call, not a defect", async () => {
  const f = fixture();
  f.database.exec("ALTER TABLE members RENAME TO members_gone");
  const [summary] = testWclTools({ ...ENV_SECRETS }, withDiscordGlobalLimit(new FakeWcl().standard().fetch, createDiscordGlobalLimit()), { requester: MEMBER_ID, now: NOW });
  assert.ok(summary !== undefined);

  const exit = await runExit(f.db, summary.run("{}", { id: "c" }));

  assert.ok(Exit.isFailure(exit));
  assert.ok(Cause.hasFails(exit.cause) && !Cause.hasDies(exit.cause), "the store failure stays in the failure channel");
});

test("a raid log tool call is refused after the entry closed", async () => {
  const f = fixture();
  const [summary] = testWclTools({ ...ENV_SECRETS }, withDiscordGlobalLimit(new FakeWcl().standard().fetch, createDiscordGlobalLimit()), { requester: MEMBER_ID, now: NOW });
  assert.ok(summary !== undefined);
  let closed: Parameters<Parameters<typeof withTestStores>[1]>[0] | undefined;

  await withTestStores(f.db, async stores => {
    closed = stores;
    assert.notEqual(await boundIn(stores, summary).run("{}", { id: "open" }), "");
  });

  assert.ok(closed !== undefined);
  await assert.rejects(boundIn(closed, summary).run("{}", { id: "closed" }), /scope is closed/u);
});

test("held raid cannot make a WCL match ambiguous", async () => {
  const f = fixture();
  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status, held_until) VALUES (2, '2026-12-14T03:00:00Z', '2026-12-14T05:00:00Z', 'Hyjal Summit', 20, 'planned', '2026-12-14T01:00:00Z')").run();
  const fake = new FakeWcl().on("GuildReports", () => guildReports([searchHit(CODE)]));

  assert.deepEqual(await discover(f, fake), { status: "linked", code: CODE });
  assert.equal(f.database.prepare("SELECT report_code FROM raid_wcl_reports WHERE raid_id = 1").get()?.["report_code"], CODE);

  for (const mutation of ["hold", "cancel", "reschedule"] as const) {
    const raced = fixture();

    const mutatingFake = new FakeWcl().on("GuildReports", () => {
      if (mutation === "hold") {
        raced.database.prepare("UPDATE raids SET held_until = '2026-12-15T00:00:00Z' WHERE id = 1").run();
      } else if (mutation === "cancel") {
        raced.database.prepare("UPDATE raids SET status = 'cancelled' WHERE id = 1").run();
      } else {
        raced.database.prepare("UPDATE raids SET starts_at = '2026-12-15T02:00:00Z', ends_at = '2026-12-15T04:00:00Z' WHERE id = 1").run();
      }

      return guildReports([searchHit(CODE)]);
    });

    const outcome = await discover(raced, mutatingFake);
    assert.notEqual(outcome.status, "linked", mutation);
    assert.equal(raced.database.prepare("SELECT COUNT(*) AS n FROM raid_wcl_reports").get()?.["n"], 0, mutation);
  }
});

test("equivalent ISO timestamps allow discovered report linking", async () => {
  const f = fixture();
  f.database.prepare("UPDATE raids SET starts_at = '2026-12-14T02:00:00.000Z', ends_at = '2026-12-14T04:00:00.000Z' WHERE id = 1").run();
  const fake = new FakeWcl().on("GuildReports", () => guildReports([searchHit(CODE)]));

  assert.deepEqual(await discover(f, fake, RAID), { status: "linked", code: CODE });
  assert.equal(f.database.prepare("SELECT report_code FROM raid_wcl_reports WHERE raid_id = 1").get()?.["report_code"], CODE);
});

test("readPlayer requires complete evidence before resolving a prefix or declaring a player absent, while allowing partial reads for exact names", async () => {
  const f = fixtureWithLink();

  const broken = new FakeWcl().standard().on("FightTable", variables => variables["kind"] === "Healing"
    ? new Response("no", { status: 503 })
    : tableReply(variables));

  const prefix = await withRt(f, broken.fetch, rt => readPlayer(rt, 1, "gar"));
  assert.equal(prefix.status, "unavailable");

  const missing = await withRt(f, broken.fetch, rt => readPlayer(rt, 1, "Zed"));
  assert.equal(missing.status, "unavailable");

  const exact = await withRt(f, broken.fetch, rt => readPlayer(rt, 1, "Nix"));
  assert.equal(exact.status, "partial");
  assert.equal(dataOf(exact).player, "Nix");
  assert.equal(dataOf(exact).totals.healing, null);

  const g = fixtureWithLink();
  const crowd = Array.from({ length: 45 }, (_item, index) => ({ name: index === 0 ? "Garrick" : `Raider${index}`, total: 1000 }));

  const truncated = new FakeWcl().standard().on("FightTable", variables => variables["kind"] === "DamageDone"
    ? tableReply(variables, { data: { entries: crowd } })
    : tableReply(variables));

  const truncPrefix = await withRt(g, truncated.fetch, rt => readPlayer(rt, 1, "gar"));
  assert.equal(truncPrefix.status, "unavailable");
  const truncMissing = await withRt(g, truncated.fetch, rt => readPlayer(rt, 1, "Zed"));
  assert.equal(truncMissing.status, "unavailable");
});

test("last_week comparison selects from the previous guild-local calendar week by weekday and start time proximity", async () => {
  const f = fixture();
  f.database.prepare("UPDATE raids SET starts_at = '2026-12-18T02:00:00Z', ends_at = '2026-12-18T04:00:00Z' WHERE id = 1").run();
  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-12-16T02:00:00Z', '2026-12-16T04:00:00Z', 'Hyjal Summit', 20, 'done')").run();
  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (3, '2026-12-13T02:00:00Z', '2026-12-13T04:00:00Z', 'Hyjal Summit', 20, 'done')").run();
  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (4, '2026-12-11T02:00:00Z', '2026-12-11T04:00:00Z', 'Hyjal Summit', 20, 'done')").run();
  link(f, CODE, 1);
  link(f, "SameWeek00000001", 2);
  link(f, "LastWeekSat00001", 3);
  link(f, "LastWeekThu00001", 4);

  const fake = new FakeWcl().standard().on("ReportFights", variables => ({
    reportData: { report: reportBody(String(variables["code"])) },
    rateLimitData: QUOTA,
  }));

  const read = await withRt(f, fake.fetch, rt => readComparison(rt, 1, "last_week", null));
  assert.equal(read.status, "ok");
  assert.equal(dataOf(read).against?.raid, 4);
});

test("best_kill and bestEarlierPull enforce the 8-report cap after eligibility filters and mark partial when more eligible reports exist", async () => {
  const f = fixture();
  link(f, CODE, 1);

  for (let index = 1; index <= 9; index += 1) {
    const id = index + 1;
    const start = new Date(Date.parse("2026-12-14T02:00:00Z") - index * 3 * 86_400_000).toISOString();
    const end = new Date(Date.parse(start) + 7_200_000).toISOString();
    f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (?, ?, ?, 'Hyjal Summit', 20, 'done')").run(id, start, end);
    link(f, `BestRep${String(index).padStart(9, "0")}`, id);
  }

  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (20, '2026-12-14T01:00:00Z', '2026-12-14T01:30:00Z', 'Hyjal Summit', 20, 'done')").run();
  link(f, "SameNight0000001", 20);

  const fake = new FakeWcl().standard().on("ReportFights", variables => ({
    reportData: { report: reportBody(String(variables["code"])) },
    rateLimitData: QUOTA,
  }));

  const best = await withRt(f, fake.fetch, rt => readComparison(rt, 1, "best_kill", null));
  assert.equal(best.status, "partial");
  assert.equal(dataOf(best).reportsChecked, 8);
  assert.ok(best.notes.some(note => /8/u.test(note)));

  const currentFight = testFight(4, 601, "Rage Winterchill", true, 1_500, 252, 0);
  const currentMeta = { code: CODE, title: "Hyjal", startTime: Date.parse("2026-12-14T01:55:00Z"), endTime: Date.parse("2026-12-14T03:55:00Z"), fights: [currentFight] };
  const earlier = await withRt(f, fake.fetch, rt => bestEarlierPull(rt, 1, currentMeta, currentFight));
  assert.equal(earlier.status, "partial");
  assert.ok(earlier.notes.some(note => /8/u.test(note)));
});

test("Discord /raid log controls bind to the displayed report identity and reject stale clicks after report replacement", async () => {
  const f = fixture();
  const longCode = "A".repeat(32);
  link(f, longCode, 1);

  const fake = new FakeWcl().standard().on("ReportFights", variables => ({
    reportData: { report: reportBody(String(variables["code"])) },
    rateLimitData: QUOTA,
  }));

  const ctx = { env: { DB: f.db, FORM_SECRET: SECRET, ...ENV_SECRETS }, transport: fake.fetch, now: NOW };
  const replySchema = Schema.Struct({ data: Schema.Struct({ content: Schema.String, components: Schema.optional(Schema.Array(looseStruct({ components: Schema.Array(looseStruct({ custom_id: Schema.String })) }))) }) });

  const summaryResp = await runTestEffect(ctx.env, handleWarcraftLogsCommand({ ...command(["wcl", "show"], [["raid", "1"]]), name: "wcl" }, ctx));
  assert.ok(summaryResp !== null);
  const summaryData = Schema.decodeUnknownSync(replySchema)(await summaryResp.json()).data;
  const menuId = summaryData.components?.[0]?.components?.[0]?.custom_id ?? "";
  assert.ok(menuId.length > 0 && menuId.length <= 100);

  const pullResp = await runTestEffect(ctx.env, handleWarcraftLogsCommand({ ...command(["wcl", "show"], [["raid", "1"], ["fight", 2]]), name: "wcl" }, ctx));
  assert.ok(pullResp !== null);
  const pullData = Schema.decodeUnknownSync(replySchema)(await pullResp.json()).data;
  const buttonIds = (pullData.components ?? []).flatMap(row => row.components.map(item => item.custom_id));
  assert.ok(buttonIds.length > 0 && buttonIds.every(id => id.length <= 100));

  f.database.prepare("UPDATE raid_wcl_reports SET report_code = ? WHERE raid_id = 1").run(OTHER_CODE);
  const callsBefore = fake.calls.length;

  const clickInput = (customId: string, selectedValues: readonly string[] = []): CommandComponentInput => ({
    id: "800000000000000099", type: 3, actorId: MEMBER_ID, token: "t", channelId: null, customId, values: new Map(), selectedValues, messageId: "800000000000000098",
  });

  const staleMenuResp = await runPrepared(ctx.env, prepareWarcraftLogsComponent(clickInput(menuId, ["2"]), ctx));
  assert.ok(staleMenuResp !== null);
  const staleMenu = Schema.decodeUnknownSync(replySchema)(await staleMenuResp.json()).data;
  assert.match(staleMenu.content, /reopen/iu);

  const staleButtonResp = await runPrepared(ctx.env, prepareWarcraftLogsComponent(clickInput(buttonIds[1] ?? ""), ctx));
  assert.ok(staleButtonResp !== null);
  const staleButton = Schema.decodeUnknownSync(replySchema)(await staleButtonResp.json()).data;
  assert.match(staleButton.content, /reopen/iu);
  assert.equal(fake.calls.length, callsBefore);
});

test("raid_log_compare reuses the resolved viewer and checks Discord channel visibility at most once", async () => {
  const f = fixture();
  const fake = twoWeeks(f);
  let channelLookups = 0;

  const transport: typeof fetch = async (input, init) => {
    const url = String(input);

    if (url.endsWith("/guilds/700000000000000000/channels")) {
      channelLookups += 1;

      return Response.json([{ id: "700000000000000002", guild_id: "700000000000000000", name: "officers", type: 0, permission_overwrites: [{ id: "700000000000000000", type: 0, allow: "0", deny: "1024" }] }]);
    }

    if (url.endsWith("/guilds/700000000000000000/roles")) return Response.json([{ id: "700000000000000000", name: "@everyone", position: 0, permissions: "0" }]);

    if (url.endsWith("/guilds/700000000000000000")) return Response.json({ id: "700000000000000000", owner_id: OFFICER_ID });

    return fake.fetch(input, init);
  };

  const list = effectTools(f.db, testWclTools({ ...ENV_SECRETS, DISCORD_BOT_TOKEN: "tok", DISCORD_GUILD_ID: "700000000000000000", DISCORD_OFFICERS_CHANNEL_ID: "700000000000000001" }, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { requester: OFFICER_ID, channelId: "700000000000000002", now: NOW }));
  const compareTool = list.find(item => item.definition.function.name === "raid_log_compare");
  assert.ok(compareTool);
  await runPure(compareTool.run(JSON.stringify({ baseline: "last_week" })));
  assert.equal(channelLookups, 1);
});

test("a report replacement between click verification and fight read never serves the new report with old controls", async () => {
  const f = fixture();
  link(f, CODE, 1);
  const requestedCodes: string[] = [];

  const fake = new FakeWcl().standard().on("ReportFights", variables => {
    const code = String(variables["code"]);
    requestedCodes.push(code);

    return {
      reportData: {
        report: code === OTHER_CODE
          ? reportBody(OTHER_CODE, { fights: [testFight(2, 602, "Anetheron", true, 600, 180, 0)] })
          : reportBody(CODE),
      },
      rateLimitData: QUOTA,
    };
  });

  const ctx = { env: { DB: f.db, FORM_SECRET: SECRET, ...ENV_SECRETS }, transport: fake.fetch, now: NOW };
  const replySchema = Schema.Struct({ data: Schema.Struct({ content: Schema.String, components: Schema.optional(Schema.Array(looseStruct({ components: Schema.Array(looseStruct({ custom_id: Schema.String })) }))) }) });
  const pullResp = await runTestEffect(ctx.env, handleWarcraftLogsCommand({ ...command(["wcl", "show"], [["raid", "1"], ["fight", 2]]), name: "wcl" }, ctx));
  assert.ok(pullResp !== null);
  const pullData = Schema.decodeUnknownSync(replySchema)(await pullResp.json()).data;
  const deathsButtonId = pullData.components?.[0]?.components?.[1]?.custom_id ?? "";
  assert.ok(deathsButtonId.length > 0);

  let linkReads = 0;

  const racingDb = {
    ...f.db,
    prepare: (query: string) => {
      const stmt = f.db.prepare(query);

      if (!query.includes("FROM raid_wcl_reports WHERE raid_id = ?")) return stmt;

      return {
        ...stmt,
        bind: (...values: Parameters<typeof stmt.bind>) => {
          const bound = stmt.bind(...values);

          return {
            ...bound,
            first: async <T extends object>() => {
              const row = await bound.first<T>();
              linkReads += 1;

              if (linkReads === 1) {
                f.database.prepare("UPDATE raid_wcl_reports SET report_code = ? WHERE raid_id = 1").run(OTHER_CODE);
              }

              return row;
            },
          };
        },
      };
    },
  };

  requestedCodes.length = 0;
  const racingCtx = { env: { DB: racingDb, FORM_SECRET: SECRET, ...ENV_SECRETS }, transport: fake.fetch, now: NOW };

  const clickInput: CommandComponentInput = {
    id: "800000000000000199", type: 3, actorId: MEMBER_ID, token: "t", channelId: null, customId: deathsButtonId, values: new Map(), selectedValues: [], messageId: "800000000000000198",
  };

  const clickedResp = await runPrepared(racingCtx.env, prepareWarcraftLogsComponent(clickInput, racingCtx));
  assert.ok(clickedResp !== null);
  const clicked = Schema.decodeUnknownSync(replySchema)(await clickedResp.json()).data;

  assert.equal(linkReads, 1);
  assert.equal(requestedCodes.includes(OTHER_CODE), false);
  assert.match(clicked.content, /Rage Winterchill/u);
});

test("readPlayer with multiple prefix matches on incomplete evidence returns unavailable instead of no_such_player", async () => {
  const f = fixtureWithLink();

  const broken = new FakeWcl().standard().on("FightTable", variables => {
    if (variables["kind"] === "Healing") return new Response("no", { status: 503 });

    if (variables["kind"] === "DamageDone") {
      return tableReply(variables, { data: { entries: [{ name: "Garrick", total: 1_000_000 }, { name: "Garrett", total: 900_000 }] } });
    }

    return tableReply(variables);
  });

  const prefix = await withRt(f, broken.fetch, rt => readPlayer(rt, 1, "gar"));
  assert.equal(prefix.status, "unavailable");
});

test("last_week comparison treats fractional-second boundary timestamps as instants and excludes the current week", async () => {
  const f = fixture();
  f.database.prepare("UPDATE raids SET starts_at = '2026-12-18T02:00:00Z', ends_at = '2026-12-18T04:00:00Z' WHERE id = 1").run();
  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-12-14T06:00:00.000Z', '2026-12-14T08:00:00.000Z', 'Hyjal Summit', 20, 'done')").run();
  link(f, CODE, 1);
  link(f, "CurrentWeekBnd01", 2);

  const fake = new FakeWcl().standard().on("ReportFights", variables => ({
    reportData: { report: reportBody(String(variables["code"])) },
    rateLimitData: QUOTA,
  }));

  const read = await withRt(f, fake.fetch, rt => readComparison(rt, 1, "last_week", null));
  assert.equal(read.status, "no_baseline");
});

test("best_kill marks coverage partial and excludes reports with missing fight lists from reportsChecked", async () => {
  const f = fixture();

  const fake = twoWeeks(f).on("ReportFights", variables => {
    const code = String(variables["code"]);

    if (code === "ThirdCode00000001") {
      return {
        reportData: { report: { code, title: "Empty", startTime: Date.parse("2026-11-30T01:55:00Z"), endTime: Date.parse("2026-11-30T03:55:00Z"), fights: null } },
        rateLimitData: QUOTA,
      };
    }

    return { reportData: { report: reportBody(code) }, rateLimitData: QUOTA };
  });

  const read = await withRt(f, fake.fetch, rt => readComparison(rt, 1, "best_kill", null));
  assert.equal(read.status, "partial");
  assert.equal(dataOf(read).reportsChecked, 1);
});

test("readPlayer reports full eligible fightsTotal and counts only fights with a measured section in fightsRead and playerText", async () => {
  const fCap = fixtureWithLink();
  const fifteen = Array.from({ length: 15 }, (_, index) => testFight(index + 2, 601, "Rage Winterchill", index === 14, 600 + index * 200, 120, 10));
  const wclCap = new FakeWcl().standard().on("ReportFights", () => ({ reportData: { report: reportBody(CODE, { fights: fifteen }) }, rateLimitData: QUOTA }));
  const capped = await withRt(fCap, wclCap.fetch, rt => readPlayer(rt, 1, "Nix"));
  const cappedData = dataOf(capped);

  assert.equal(capped.status, "partial");
  assert.deepEqual([cappedData.totals.fightsRead, cappedData.totals.fightsTotal], [14, 15]);
  assert.match(playerText(capped), /14 of 15 boss fights/u);

  const fMissing = fixtureWithLink();

  const wclMissing = new FakeWcl().standard().on("FightTable", variables => {
    if (variables["fight"] === 3) return new Response("no", { status: 503 });

    if (variables["fight"] === 4 && variables["kind"] !== "DamageDone") return new Response("no", { status: 503 });

    return tableReply(variables);
  });

  const partial = await withRt(fMissing, wclMissing.fetch, rt => readPlayer(rt, 1, "Nix"));
  const partialData = dataOf(partial);
  const fight3 = partialData.fights.find(item => item.fight === 3);
  const fight4 = partialData.fights.find(item => item.fight === 4);

  assert.equal(partial.status, "partial");
  assert.deepEqual([partialData.totals.fightsRead, partialData.totals.fightsTotal], [3, 4]);
  assert.deepEqual([fight3?.damage, fight3?.healing, fight3?.damageTaken, fight3?.deaths], [null, null, null, null]);
  assert.deepEqual([fight4?.damage, fight4?.healing, fight4?.damageTaken, fight4?.deaths], [1_200_000, null, null, null]);
  assert.match(playerText(partial), /3 of 4 boss fights/u);
});
