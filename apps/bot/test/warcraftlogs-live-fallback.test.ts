import { effectTools } from "./bound-tools.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { handleWarcraftLogsCommand, prepareWarcraftLogsComponent } from "../src/warcraftlogs-commands.ts";
import { readSummary, wclRuntime } from "../src/warcraftlogs-reads.ts";
import { run, runPrepared, runPure } from "./run-effect.ts";
import type { CommandComponentInput, CommandInput } from "../src/command-context.ts";
import { CODE, ENV_SECRETS, FakeWcl, livePull, MEMBER_ID, NOW, OTHER_CODE, fixture, testWclTools } from "./warcraftlogs-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

type Fixture = ReturnType<typeof fixture>;

const answer = looseStruct({ status: Schema.optional(Schema.String), notes: Schema.optional(Schema.Array(Schema.String)), error: Schema.optional(Schema.String), raid: Schema.optional(Schema.Finite), totals: Schema.optional(looseStruct({ pulls: Schema.optional(Schema.Finite) })), fights: Schema.optional(Schema.Array(looseStruct({ fight: Schema.Finite }))), report: Schema.optional(looseStruct({ code: Schema.String, linkedBy: Schema.String })) });

async function ask(f: Fixture, fake: FakeWcl, name: string, args: Readonly<Record<string, number | string>> = {}) {
  const tool = (effectTools(f.db, testWclTools({ ...ENV_SECRETS }, withDiscordGlobalLimit(fake.fetch, createDiscordGlobalLimit()), { requester: MEMBER_ID, now: NOW }))).find(item => item.definition.function.name === name);

  if (tool === undefined) throw new Error(`No tool ${name}`);

  return Schema.decodeUnknownSync(answer)(JSON.parse(await runPure(tool.run(JSON.stringify(args), { id: "call-1" }))));
}

const count = (f: Fixture, table: string) => Number(f.database.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.["n"]);

test("a raid with posted live pulls and no link reads the live report, only its observed fights, and saves no link", async () => {
  const f = fixture();

  for (const fight of [2, 3, 4]) livePull(f, CODE, fight, "posted");
  const fake = new FakeWcl().standard();
  const summary = await ask(f, fake, "raid_log_summary");

  assert.equal(summary.status, "ok");
  assert.equal(summary.report?.code, CODE);
  assert.equal(summary.report?.linkedBy, "live");
  assert.equal(summary.totals?.pulls, 3, "fight 5 was never seen by the live watcher");
  assert.deepEqual(summary.fights?.map(fight => fight.fight), [2, 3, 4]);
  assert.equal(count(f, "raid_wcl_reports"), 0, "the fallback saves no link");

  const outside = await ask(f, fake, "raid_log_pull", { raid: 1, fight: 5 });

  assert.equal(outside.status, "no_such_fight");
  assert.deepEqual(fake.unexpected, []);
});

test("an explicit link wins over the live report", async () => {
  const f = fixture();
  linkRaid(f, 1, CODE);
  livePull(f, OTHER_CODE, 2, "posted");
  const summary = await ask(f, new FakeWcl().standard(), "raid_log_summary", { raid: 1 });

  assert.equal(summary.report?.code, CODE);
  assert.equal(summary.report?.linkedBy, "manual");
  assert.equal(summary.totals?.pulls, 4, "a linked report keeps all its fights");
});

test("the live report is refused when it is not the one report of this noncancelled raid with a posted pull", async () => {
  const cases: readonly (readonly [string, (f: Fixture) => void])[] = [
    ["no pull was posted", f => { livePull(f, CODE, 2, "queued"); livePull(f, CODE, 3, "failed"); }],
    ["a second report code", f => { livePull(f, CODE, 2, "posted"); livePull(f, OTHER_CODE, 2, "failed"); }],
    ["the report is linked to another raid", f => {
      livePull(f, CODE, 2, "posted");
      addRaid(f, 2, 15);
      linkRaid(f, 2, CODE);
    }],
    ["another raid tracked the same report", f => {
      livePull(f, CODE, 2, "posted");
      addRaid(f, 2, 15);
      livePull(f, CODE, 3, "posted", 2);
    }],
    ["a member group tracked the same report", f => {
      livePull(f, CODE, 2, "posted");
      addMemberPull(f, CODE);
    }],
    ["the live watch gave the report to a member group", f => {
      livePull(f, CODE, 2, "posted");
      f.database.prepare("INSERT INTO live_watch (scope, group_id, report_code, evidence_at) VALUES ('member', 'evt1', ?, ?)").run(CODE, NOW);
    }],
    ["the same raid now watches another report", f => {
      livePull(f, CODE, 2, "posted");
      f.database.prepare("INSERT INTO live_watch (scope, group_id, report_code, evidence_at) VALUES ('raid', '1', ?, ?)").run(OTHER_CODE, NOW);
    }],
    ["an earlier group used another report code", f => {
      livePull(f, CODE, 3, "posted");
      livePull(f, OTHER_CODE, 2, "skipped");
      f.database.prepare("UPDATE live_pulls SET reason = 'before_start' WHERE fight = 2").run();
    }],
    ["the raid is cancelled", f => { livePull(f, CODE, 2, "posted"); f.database.prepare("UPDATE raids SET status = 'cancelled' WHERE id = 1").run(); }],
  ];

  for (const [label, setup] of cases) {
    const f = fixture();
    setup(f);
    const fake = new FakeWcl().standard();
    const read = await ask(f, fake, "raid_log_summary", { raid: 1 });

    assert.equal(read.status, "no_report", label);
    assert.equal(read.totals, undefined, label);
    assert.equal(fake.calls.length, 0, `${label}: nothing is read from Warcraft Logs`);
  }
});

test("a newer raid that the watcher tracked is the default, not an older linked raid", async () => {
  const f = fixture();
  linkRaid(f, 1, CODE);
  addRaid(f, 2, 17);
  livePull(f, OTHER_CODE, 2, "posted", 2);
  const fake = new FakeWcl().standard(OTHER_CODE);
  const summary = await ask(f, fake, "raid_log_summary");

  assert.equal(summary.raid, 2, "the default is the newest raid with a report to read");
  assert.equal(summary.report?.code, OTHER_CODE);
  assert.equal(summary.totals?.pulls, 1);
});

function addMemberPull(f: Fixture, code: string) {
  f.database.prepare("INSERT INTO event_index (id, channel_id, starts_at, status, created_at) VALUES ('evt1', 'c1', '2026-12-14T02:00:00Z', 'published', ?)").run(NOW);
  f.database.prepare("INSERT INTO member_live_groups (event_id, title, seen_at) VALUES ('evt1', 'Alt run', ?)").run(NOW);
  f.database.prepare("INSERT INTO member_live_pulls (report_code, fight, event_id, boss, pull_number, state, created_at, updated_at) VALUES (?, 9, 'evt1', 'Anetheron', 1, 'posted', ?, ?)").run(code, NOW, NOW);
}

const addRaid = (f: Fixture, id: number, day: number) => f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (?, ?, ?, 'Hyjal Summit', 20, 'done')").run(id, `2026-12-${day}T02:00:00Z`, `2026-12-${day}T04:00:00Z`);

const linkRaid = (f: Fixture, id: number, code: string) => f.database.prepare("INSERT INTO raid_wcl_reports (raid_id, report_code, link_method, linked_by, linked_at) VALUES (?, ?, 'manual', 'x', ?)").run(id, code, NOW);

test("the default skips a newer raid whose live report is ambiguous and reads the older linked raid", async () => {
  const cases: readonly (readonly [string, (f: Fixture) => void])[] = [
    ["many newer raids share the linked report", f => {
      linkRaid(f, 1, CODE);

      for (let id = 2; id <= 11; id++) {
        addRaid(f, id, 17);
        livePull(f, CODE, id, "posted", id);
      }
    }],
    ["the live pulls repeat the report of the older linked raid", f => { linkRaid(f, 1, CODE); addRaid(f, 2, 17); livePull(f, CODE, 2, "posted", 2); }],
    ["the live pulls have two report codes", f => { linkRaid(f, 1, CODE); addRaid(f, 2, 17); livePull(f, OTHER_CODE, 2, "posted", 2); livePull(f, "ZZzzZZzz11", 3, "failed", 2); }],
    ["a member group tracked the live report", f => {
      linkRaid(f, 1, CODE); addRaid(f, 2, 17); livePull(f, OTHER_CODE, 2, "posted", 2);
      addMemberPull(f, OTHER_CODE);
    }],
    ["the live watch gave the report to a member group", f => {
      linkRaid(f, 1, CODE); addRaid(f, 2, 17); livePull(f, OTHER_CODE, 2, "posted", 2);
      f.database.prepare("INSERT INTO live_watch (scope, group_id, report_code, evidence_at) VALUES ('member', 'evt1', ?, ?)").run(OTHER_CODE, NOW);
    }],
  ];

  for (const [label, setup] of cases) {
    const f = fixture();
    setup(f);
    const fake = new FakeWcl().standard();
    const summary = await ask(f, fake, "raid_log_summary");

    assert.equal(summary.status, "ok", label);
    assert.equal(summary.raid, 1, label);
    assert.equal(summary.report?.code, CODE, label);
    assert.equal(summary.report?.linkedBy, "manual", label);
  }
});

test("the default log tools read the newest readable raid and skip an ambiguous newer one", async () => {
  const f = fixture();
  linkRaid(f, 1, CODE);
  addRaid(f, 2, 17);
  livePull(f, CODE, 2, "posted", 2);

  for (const [name, args] of [["raid_log_pull", { fight: 2 }], ["raid_log_fight", { fight: 2, section: "deaths" }], ["raid_log_player", { player: "Nix" }], ["raid_log_compare", { baseline: "best_kill" }]] as const) {
    const read = await ask(f, new FakeWcl().standard(), name, args);

    if (name === "raid_log_compare") {
      assert.equal(read.status, "no_baseline", "the linked raid has no earlier kill");
    } else {
      assert.equal(read.status, "ok", name);
      assert.equal(read.raid, 1, name);
    }
  }
});

test("the default stops at a newer raid with a plain live report, and an explicit ambiguous raid is still refused", async () => {
  const f = fixture();
  linkRaid(f, 1, CODE);
  addRaid(f, 2, 15);
  addRaid(f, 3, 16);
  livePull(f, CODE, 2, "posted", 2);
  livePull(f, OTHER_CODE, 2, "posted", 3);
  const fake = new FakeWcl().standard(OTHER_CODE);

  assert.equal((await ask(f, fake, "raid_log_summary")).raid, 3, "raid 3 is the newest raid with a readable report");
  assert.equal((await ask(f, fake, "raid_log_summary", { raid: 2 })).status, "no_report", "a named raid keeps its refusal");
});

test("the default keeps the last raid and its no_report answer when no raid has a readable report", async () => {
  const f = fixture();
  addRaid(f, 2, 17);
  livePull(f, CODE, 2, "queued", 2);
  const fake = new FakeWcl().standard();
  const summary = await ask(f, fake, "raid_log_summary");

  assert.equal(summary.status, "no_report");
  assert.equal(fake.calls.length, 0);
});

test("/raid log reads the live report of a raid with no link", async () => {
  const f = fixture();
  livePull(f, CODE, 4, "posted");
  const fake = new FakeWcl().standard();
  const input: CommandInput = { id: "800000000000000001", actorId: MEMBER_ID, token: "t", channelId: null, name: "wcl", path: ["wcl", "show"], values: new Map([["raid", "1"]]), users: {} };
  const reply = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String }) }))(await (await run(f.db, handleWarcraftLogsCommand(input, { env: { FORM_SECRET: "test-form-secret-at-least-32-chars!", ...ENV_SECRETS }, transport: fake.fetch, now: NOW })))?.json());

  assert.match(reply.data.content, /^Pulls: 1$/mu);
  assert.match(reply.data.content, /only pulls tracked live/iu);
  assert.doesNotMatch(reply.data.content, /No Warcraft Logs report is linked/u);
});

test("live coverage excludes the previous group's fights on the same report", async () => {
  const f = fixture();
  livePull(f, CODE, 2, "skipped");
  f.database.prepare("UPDATE live_pulls SET reason = 'before_start' WHERE fight = 2").run();
  livePull(f, CODE, 3, "posted");
  const fake = new FakeWcl().standard();
  const summary = await ask(f, fake, "raid_log_summary");

  assert.deepEqual(summary.fights?.map(row => row.fight), [3]);
  assert.equal((await ask(f, fake, "raid_log_pull", { fight: 2 })).status, "no_such_fight");
});

test("a pinned report takes priority over the link and live pulls", async () => {
  const f = fixture();
  livePull(f, OTHER_CODE, 2, "posted");
  linkRaid(f, 1, OTHER_CODE);
  const summary = await run(f.db, Effect.flatMap(wclRuntime(ENV_SECRETS, new FakeWcl().standard().fetch, NOW, { pinned: CODE }), rt => readSummary(rt, 1)));

  assert.equal(summary.status, "ok");
  assert.equal(summary.data.report.code, CODE);
  assert.equal(summary.data.totals.pulls, 4);
});

for (const [name, args] of [["raid_log_pull", { fight: 2 }], ["raid_log_fight", { fight: 2, section: "deaths" }], ["raid_log_player", { player: "Nix" }]] as const) {
  test(name + " identifies live coverage without a summary", async () => {
    const f = fixture();
    livePull(f, CODE, 2, "posted");
    const read = await ask(f, new FakeWcl().standard(), name, args);

    assert.equal(read.status, "ok");
    assert.ok(read.notes?.includes("Only pulls tracked live are shown."));
  });
}

test("a live report menu control is rejected once another report is linked to the raid", async () => {
  const f = fixture();
  livePull(f, CODE, 4, "posted");
  const fake = new FakeWcl().standard();
  const ctx = { env: { DB: f.db, FORM_SECRET: "test-form-secret-at-least-32-chars!", ...ENV_SECRETS }, transport: fake.fetch, now: NOW };
  const input: CommandInput = { id: "800000000000000001", actorId: MEMBER_ID, token: "t", channelId: null, name: "wcl", path: ["wcl", "show"], values: new Map([["raid", "1"]]), users: {} };
  const replySchema = Schema.Struct({ data: Schema.Struct({ content: Schema.String, components: Schema.optional(Schema.Array(looseStruct({ components: Schema.Array(looseStruct({ custom_id: Schema.String })) }))) }) });

  const summaryResp = await run(ctx.env, handleWarcraftLogsCommand(input, ctx));
  assert.ok(summaryResp !== null);
  const summary = Schema.decodeUnknownSync(replySchema)(await summaryResp.json()).data;
  const menuId = summary.components?.[0]?.components?.[0]?.custom_id ?? "";
  assert.ok(menuId.length > 0);

  linkRaid(f, 1, OTHER_CODE);
  const click: CommandComponentInput = { id: "800000000000000002", type: 3, actorId: MEMBER_ID, token: "t", channelId: null, customId: menuId, values: new Map(), selectedValues: ["4"], messageId: "800000000000000003" };
  const clickedResp = await runPrepared(ctx.env, prepareWarcraftLogsComponent(click, ctx));
  assert.ok(clickedResp !== null);
  const clicked = Schema.decodeUnknownSync(replySchema)(await clickedResp.json()).data;
  assert.match(clicked.content, /reopen/iu);
});
