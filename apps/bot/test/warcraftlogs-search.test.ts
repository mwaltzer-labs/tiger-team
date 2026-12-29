import { effectTools } from "./bound-tools.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { livePullsEnabled } from "../src/live-pulls.ts";
import { run, runPure } from "./run-effect.ts";

import { readSkillTool } from "../src/agent-skills.ts";
import { AGENT_TOOLS } from "../src/agent-tool-registry.ts";
import { SEARCH_PAGE_LIMIT } from "../src/warcraftlogs-search.ts";
import { CODE, ENV_SECRETS, FakeWcl, GUILD, LEFT_ID, MEMBER_ID, NOW, OFFICER_ID, OTHER_CODE, QUOTA, addLeftMember, fixture, testWclOfficerTools, testWclSearchTools, type Json } from "./warcraftlogs-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

const officers = "700000000000000001";

const guildId = "800000000000000001";

const thread = "700000000000000003";

const boss = { id: 4, name: "Archimonde", encounterID: 601, kill: true };

const ours = { code: CODE, startTime: 123, guild: { id: GUILD }, zone: { id: 12, name: "Hyjal" }, fights: [boss] };

const ranked = { worldData: { encounter: { result: { rankings: [
  { name: "Secretmage", report: { code: OTHER_CODE, fightID: 8 } }, { report: null },
], hasMorePages: false } } }, rateLimitData: QUOTA };

const evidence = {
  query: 'query ($code: String!, $filter: String!) { reportData { report(code: $code) { events(fightIDs: [8], dataType: DamageTaken, filterExpression: $filter) { data nextPageTimestamp } } } }',
  variables: { code: OTHER_CODE, filter: 'ability.name = "Writhing Agony"' },
};

function setup(extra: Readonly<Record<string, string>> = {}) {
  const { database, db } = fixture();
  const fake = new FakeWcl();
  const env = { ...ENV_SECRETS, DB: db, DISCORD_GUILD_ID: guildId, DISCORD_BOT_TOKEN: "fixture", DISCORD_OFFICERS_CHANNEL_ID: officers, ...extra };
  const channels = new Map<string, Json>();
  const discord = { reads: 0 };

  const transport: typeof fetch = (input, init) => {
    const path = /^https:\/\/discord\.com\/api\/v10\/channels\/(\d+)$/u.exec(String(input))?.[1];

    if (path !== undefined) discord.reads += 1;

    return path === undefined ? fake.fetch(input, init) : Promise.resolve(Response.json(channels.get(path) ?? {}, { status: channels.has(path) ? 200 : 404 }));
  };

  async function call(name: string, args: Record<string, Json>, overrides: { requester?: string; channelId?: string; requestId?: string; now?: string } = {}) {
    const tools = effectTools(env, testWclSearchTools(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { requester: OFFICER_ID, channelId: officers, requestId: "run", now: NOW, ...overrides }));
    const tool = tools.find(item => item.definition.function.name === name);
    assert.ok(tool);

    return Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(JSON.parse(await runPure(tool.run(JSON.stringify(args), { id: "call" }))));
  }

  return { database, db, fake, call, channels, env, transport, discord };
}

test("the raid skill's focused query keeps separate add instances and both page cursors", async t => {
  const { database, fake, call } = setup();
  t.after(() => database.close());

  const skill = Schema.decodeUnknownSync(Schema.Struct({ skills: Schema.Array(Schema.Struct({ instructions: Schema.String })), references: Schema.Array(Schema.Struct({ id: Schema.String, instructions: Schema.String })) }))(JSON.parse(await runPure(readSkillTool(false).run('{"names":["raid-logs"],"references":["raid-logs/queries","raid-logs/damage-comparison"]}'))));

  const body = skill.skills[0]?.instructions ?? "";
  const guide = skill.references.map(reference => reference.instructions).join("\n");
  const query = /```graphql\n(query AddTimeline\b[\s\S]*?)\n```/u.exec(guide)?.[1];
  assert.ok(query);
  assert.match(body, /compare the best, latest, and longest pulls/u);
  assert.match(body, /check a public kill of the same boss and difficulty/u);
  assert.match(guide, /Start with one whole-fight `table` for Healing/u);
  assert.match(guide, /dataType: Resources, sourceID: \$healer, filterExpression: "resourceChangeType = 0", includeResources: true/u);
  assert.match(guide, /classResources\.type = 0/u);
  assert.match(guide, /`targetInstance`/u);

  fake.on("Query", () => ({ reportData: { reports: { has_more_pages: false, data: [ours] } }, rateLimitData: QUOTA }));
  await call("wcl_search", { action: "guild", boss: "archimonde" });
  const logged = Schema.decodeUnknownSync(Schema.Struct({ reportData: Schema.Json }))(JSON.parse(readFileSync(new URL("./fixtures/gloomlurker-add-timeline.json", import.meta.url), "utf8")));
  fake.on("Query", variables => {
    assert.deepEqual(variables, { code: CODE, fight: 22, add: 73 });

    return { ...logged, rateLimitData: QUOTA };
  });
  const answer = await call("wcl_query", { query, variables: { code: CODE, fight: 22, add: 73 } });
  assert.deepEqual(answer["data"], logged);
  assert.equal(answer["truncated"], undefined);
  assert.match(fake.calls.at(-1)?.query ?? "", /query AddTimeline/u);
  assert.equal(fake.count("Query"), 2);
  assert.deepEqual(fake.unexpected, []);
});

test("officers page through unlinked guild reports, then query the matching fight", async () => {
  const { fake, call } = setup();
  const args = { action: "guild", from: 10, to: 500, zone: 12, encounter: 601, boss: "archi", outcome: "kill" };
  fake.on("Query", variables => variables["page"] === 1
    ? { reportData: { reports: { has_more_pages: true, data: [{ ...ours, fights: [] }] } }, rateLimitData: QUOTA }
    : { reportData: { reports: { has_more_pages: false, data: [ours, { ...ours, code: OTHER_CODE, guild: { id: 999 } }] } }, rateLimitData: QUOTA });
  const first = await call("wcl_search", args);
  assert.deepEqual(first["reports"], []);
  assert.equal(first["nextPage"], 2);
  const next = await call("wcl_search", { ...args, page: 2 });
  assert.deepEqual(next["reports"], [{ code: CODE, startTime: 123, zone: ours.zone, fightCount: 1, fights: [boss] }]);
  assert.equal(next["nextPage"], null);
  assert.deepEqual(fake.calls[0]?.variables, { guild: GUILD, from: 10, to: 500, page: 1, zone: 12, encounter: 601, kills: "Kills" });
  assert.match(fake.calls[0]?.query ?? "", /reports\(guildID: \$guild/u);
  assert.match(fake.calls[0]?.query ?? "", /fights\(encounterID: \$encounter, killType: \$kills\)/u);
  assert.deepEqual(await call("wcl_search", { ...args, page: 2 }, { requestId: "next-run" }), next);
  assert.equal(fake.count("Query"), 2);
  fake.on("Query", () => ({ reportData: { report: { events: { data: [{ name: "Guildmage" }], nextPageTimestamp: null } } }, rateLimitData: QUOTA }));
  assert.match(JSON.stringify(await call("wcl_query", { ...evidence, variables: { ...evidence.variables, code: CODE } })), /Guildmage/u);
  assert.match(String((await call("wcl_query", evidence))["error"]), /not linked/u);
  assert.deepEqual(fake.unexpected, []);
});

test("public rankings authorize only returned codes in this run and remove names before chat", async () => {
  const { fake, call } = setup();
  const args = { action: "public", encounter: 601, difficulty: 3 };
  fake.on("Query", () => ranked);
  const result = await call("wcl_search", args);
  assert.deepEqual(result["reports"], [{ code: OTHER_CODE, fightID: 8 }]);
  assert.equal(result["withoutReport"], 1);
  assert.doesNotMatch(JSON.stringify(result), /Secretmage/u);
  assert.match(fake.calls[0]?.query ?? "", /fightRankings\(page: \$page/u);
  assert.deepEqual(fake.calls[0]?.variables, { page: 1, encounter: 601, difficulty: 3 });
  fake.on("ReportActors", () => ({ reportData: { report: { masterData: { actors: [{ id: 7, name: "Secretmage", subType: "Mage", type: "Player" }] } } }, rateLimitData: QUOTA }));
  fake.on("Query", () => ({ reportData: { report: { events: { data: [{ name: "Secretmage", targetID: 7, timestamp: 500, amount: 750 }], nextPageTimestamp: null } } }, rateLimitData: QUOTA }));
  const events = JSON.stringify(await call("wcl_query", evidence));
  assert.match(events, /Mage #7/u);
  assert.match(events, /"amount":750/u);
  assert.doesNotMatch(events, /Secretmage/u);
  assert.match(String((await call("wcl_query", evidence, { requestId: "other" }))["error"]), /not linked/u);
  assert.match(String((await call("wcl_query", evidence, { now: "2026-12-17T14:00:00Z" }))["error"]), /not linked/u);
  assert.equal(fake.count("Query"), 2);
});

test("character rankings yield each fight once and retain a report with no fight ID", async () => {
  const { fake, call } = setup();
  fake.on("Query", () => ({ worldData: { encounter: { result: {
    hasMorePages: true, rankings: [{ reportID: OTHER_CODE, name: "Secretmage" },
      { report: { code: CODE, fightID: 8 }, name: "Secretpriest" }, { report: { code: CODE, fightID: 8 }, name: "Secretmage" }],
  } } }, rateLimitData: QUOTA }));
  const result = await call("wcl_search", { action: "public", encounter: 601, ranking: "characters" });
  assert.deepEqual(result["reports"], [{ code: OTHER_CODE }, { code: CODE, fightID: 8 }]);
  assert.match(fake.calls[0]?.query ?? "", /result: characterRankings\(page:/u);
  assert.equal(result["withoutReport"], 0);
  assert.doesNotMatch(JSON.stringify(result), /Secretmage|Secretpriest/u);
  assert.equal(result["nextPage"], 2);
});

test("every current member searches and queries in any channel, callers cannot supply GraphQL or the guild ID, and anyone else is refused", async t => {
  const { database, fake, call, discord } = setup();
  t.after(() => database.close());
  const normal = "700000000000000006";
  const gone = "400000000000000099";
  addLeftMember(database);
  const args = { action: "guild", boss: "archi" };
  const theirs = { theirs: "https://www.warcraftlogs.com/reports/AbCd1234" };
  const ourQuery = { ...evidence, variables: { ...evidence.variables, code: CODE } };

  for (const name of ["wcl_search", "wcl_query", "compare_report"] as const) assert.partialDeepStrictEqual(AGENT_TOOLS[name], { access: "read", who: "member", where: "anywhere", private: true });

  for (const bad of [{ action: "public", encounter: 601, query: "mutation {}" }, { action: "guild", guildID: 999 }, { action: "public" }, { action: "guild", from: 15, to: 10 }]) {
    assert.ok((await call("wcl_search", bad))["error"]);
  }

  assert.equal(fake.tokenCalls, 0);
  fake.on("Query", () => ({ reportData: { reports: { has_more_pages: false, data: [ours] } }, rateLimitData: QUOTA }));

  for (const channelId of [normal, officers, thread]) {
    const found = await call("wcl_search", args, { requester: MEMBER_ID, channelId });
    assert.deepEqual(found["reports"], [{ code: CODE, startTime: 123, zone: ours.zone, fightCount: 1, fights: [boss] }], channelId);
  }

  fake.on("Query", () => ({ reportData: { report: { events: { data: [{ name: "Guildmage" }], nextPageTimestamp: null } } }, rateLimitData: QUOTA }));
  assert.match(JSON.stringify(await call("wcl_query", ourQuery, { requester: MEMBER_ID, channelId: normal })), /Guildmage/u);
  assert.match(String((await call("wcl_query", evidence, { requester: MEMBER_ID, channelId: normal }))["error"]), /not linked/u);
  assert.doesNotMatch(String((await call("compare_report", theirs, { requester: MEMBER_ID, channelId: normal }))["error"]), /Only guild members|Not here/u);
  const reads = fake.count("Query");

  for (const [name, input] of [["wcl_search", args], ["wcl_query", ourQuery], ["compare_report", theirs]] as const) {
    for (const requester of [LEFT_ID, gone]) assert.match(String((await call(name, input, { requester, channelId: normal }))["error"]), /Only guild members/u, `${name} for ${requester}`);
  }

  assert.equal(fake.count("Query"), reads, "a refusal reads nothing");
  assert.equal(discord.reads, 0, "no log tool needs a read of the channel");
  assert.deepEqual(fake.unexpected, []);
});

test("a member cannot link a report or change the live pull analysis", async t => {
  for (const channel of ["700000000000000050", "700000000000000051"]) {
    const { database, db, env, transport } = setup();
    t.after(() => database.close());
    const before = await run(db, livePullsEnabled());
    const tools = effectTools(env, testWclOfficerTools(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { requester: MEMBER_ID, channelId: channel, now: NOW }));
    assert.deepEqual(tools.map(item => item.definition.function.name).sort(), ["link_raid_log", "live_pull_analysis"]);

    const attempts = new Map<string, Record<string, Json>[]>([["link_raid_log", [{ report: `https://www.warcraftlogs.com/reports/${CODE}` }, { report: `https://www.warcraftlogs.com/reports/${CODE}`, confirm: true }]], ["live_pull_analysis", [{ enabled: !before }, {}]]]);

    for (const tool of tools) {
      const calls = attempts.get(tool.definition.function.name) ?? [];
      assert.equal(calls.length, 2);

      for (const args of calls) {
        const reply = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(JSON.parse(await runPure(tool.run(JSON.stringify(args), { id: "call" }))));
        assert.match(String(reply["error"]), /Only current officers and the GM/u, tool.definition.function.name);
      }
    }

    assert.equal(await run(db, livePullsEnabled()), before);
    assert.equal(database.prepare("SELECT COUNT(*) AS n FROM raid_wcl_reports").get()?.["n"], 0);
  }
});

test("partial pages grant no access, stay out of cache and can be retried", async () => {
  const { fake, call } = setup();
  const args = { action: "public", encounter: 601 };
  fake.on("Query", () => Response.json({ data: ranked, errors: [{ message: "Secretmage" }] }));
  assert.match(String((await call("wcl_search", args))["error"]), /incomplete search page/u);
  assert.match(String((await call("wcl_query", evidence))["error"]), /not linked/u);
  fake.on("Query", () => ranked);
  assert.deepEqual((await call("wcl_search", args))["reports"], [{ code: OTHER_CODE, fightID: 8 }]);
  assert.equal(fake.count("Query"), 2);
});

test("search reserves the last run slot once and honors the shared point limit on cache misses", async () => {
  const { database, fake, call } = setup();
  const args = { action: "public", encounter: 601 };
  const insert = database.prepare("INSERT INTO wcl_search_pages (request_id, source, expires_at) VALUES ('run', 'public', ?)");

  for (let i = 1; i < SEARCH_PAGE_LIMIT; i += 1) insert.run(Date.parse(NOW) + 60_000);
  fake.on("Query", () => ({ ...ranked, rateLimitData: { ...QUOTA, pointsSpentThisHour: 810 } }));
  const replies = await Promise.all([call("wcl_search", args), call("wcl_search", args)]);
  assert.equal(replies.filter(reply => reply["reports"]).length, 1);
  assert.ok(replies.some(reply => String(reply["error"]).includes("search limit")));
  assert.deepEqual((await call("wcl_search", args, { requestId: "other" }))["reports"], [{ code: OTHER_CODE, fightID: 8 }]);
  const denied = await call("wcl_search", { ...args, page: 2 }, { requestId: "other" });
  assert.equal(denied["status"], "deferred");
  assert.match(String(denied["message"]), /Try again/u);
  assert.equal(fake.count("Query"), 1);
});

