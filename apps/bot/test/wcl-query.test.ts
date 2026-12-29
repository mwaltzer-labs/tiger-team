import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AGENT_TOOLS } from "../src/agent-tool-registry.ts";
import { livePullTools } from "../src/live-pull-tools.ts";
import type { BotOperation } from "../src/operation-layer.ts";
import { WCL_QUERY_BYTES, WCL_QUERY_CALLS, capReply, readOnlyQuery, type ReportGuard } from "../src/capabilities/warcraftlogs-query.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { wclQueryTool } from "../src/warcraftlogs-query.ts";
import { scanQuery } from "../src/warcraftlogs-query-scan.ts";
import { foreignNames, redactNames, hasUnknownPlayer } from "../src/warcraftlogs-names.ts";
import { wclRuntime } from "../src/warcraftlogs-reads.ts";
import { boundTool, effectTools, effectToolsIn } from "./bound-tools.ts";
import { run as runEffect, withTestStores, runWithStores, runPure } from "./run-effect.ts";
import { CODE, ENV_SECRETS, FakeWcl, MEMBER_ID, NOW, NO_CALLS, OFFICER_ID, OTHER_CODE, QUOTA, fixture, testWclSearchTools } from "./warcraftlogs-fixture.ts";
import { liveWcl } from "./live-pull-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

const redaction = { hide: redactNames, hasUnknown: hasUnknownPlayer };

const OFFICERS = "700000000000000001";

const REPORT = "query ($code: String!) { reportData { report(code: $code) { fights { id name } } } }";

const reply = Schema.Record(Schema.String, Schema.Json);

const run = async (tool: ReadOnlyTextTool, args: Readonly<Record<string, Schema.Json>>) =>
  Schema.decodeUnknownSync(reply)(JSON.parse(await runPure(tool.run(JSON.stringify(args), { id: "call-1" }))));

const runLive = async (source: Parameters<typeof runEffect>[0], tool: ReadOnlyTextTool<Error, BotOperation>, args: Readonly<Record<string, Schema.Json>>) =>
  Schema.decodeUnknownSync(reply)(JSON.parse(await boundTool(source, tool).run(JSON.stringify(args), { id: "call-1" })));

const refused = (text: string) => assert.equal(readOnlyQuery(text).ok, false, text);

test("one query operation is allowed, with variables, fragments, comments and strings, and it asks for the points", () => {
  for (const text of [
    REPORT,
    "{ reportData { report(code: \"x\") { title } } }",
    "query Fights { reportData { report(code: \"x\") { title } } }",
    "# a comment about a mutation { x }\nquery { reportData { report(code: \"mutation { x }\") { title } } }",
    "query { a } # mutation { b }",
    "fragment F on Report { title } query { reportData { report(code: \"x\") { ...F } } }",
    "query ($filter: String = \"a)\") { reportData { report(code: \"x\") { events(filterExpression: $filter) { data } } } }",
    "query { a(text: \"\"\"a \" mutation { x }\"\"\") }",
  ]) {
    const checked = readOnlyQuery(text);

    assert.equal(checked.ok, true, text);
    assert.ok(checked.ok && checked.text.includes("rateLimitData { limitPerHour pointsSpentThisHour pointsResetIn }"), "the points are asked for");
  }

  const fragment = readOnlyQuery("fragment F on Report { title } query { reportData { report(code: \"x\") { ...F } } }");

  assert.ok(fragment.ok && fragment.text.startsWith("fragment F on Report { title } query { rateLimitData"), "the points go in the operation, not in the fragment");
});

test("a mutation, a subscription, a second operation, and a text that cannot be read are refused", () => {
  refused("mutation { x }");
  refused("mutation Q { x }");
  refused("subscription { x }");
  refused("query { a } mutation { b }");
  refused("query { a } query { b }");
  refused("query A { a } query B { b }");
  refused("{ a } { b }");
  refused("mutation { a } # query { b }");
  refused("# query { b }\nmutation { a }");
  refused("#\rmutation\n{ a }");
  refused("query Q { a }\n#\rmutation M { b }");
  refused("query { a(t: \"x\rmutation\") }");
  refused("  \n# only a comment mutation { a }");
  refused("fragment F on Report { title }");
  refused("schema { query: Q }");
  refused("Query { a }");
  refused("query { a(b: \"c) { d } }");
  refused("query { a ");
  refused("query { a } }");
  refused("query ( { a }");
  refused("query { a } extend type Query { b: Int }");
  refused("query { a } mutation");
});

test("a comment, a string or a block string cannot hide a mutation", () => {
  refused("query { a } \"\"\" query { b } \"\"\" mutation { c }");
  refused("query { a(b: \"x\") } mutation { c(d: \"y\") }");
  refused("query {\n a # }\n} mutation { b }");
});

const events = (count: number) => Array.from({ length: count }, (_, index) => ({ timestamp: 1_000 + index, type: "damage", sourceID: 7, targetID: 9, abilityGameID: 1234, amount: 5_000 + index }));

const tool = async (fake: FakeWcl) => {
  const f = fixture();

  return { f, tool: effectTools(f.db, await runEffect(f.db, Effect.map(wclRuntime(ENV_SECRETS, fake.fetch, NOW), rt => wclQueryTool(rt)))) };
};

test("a query runs on the one client: the data comes back, the point count is saved and not shown", async () => {
  const fake = new FakeWcl().on("Query", () => ({ reportData: { report: { fights: [{ id: 1, name: "Trash" }] } }, rateLimitData: QUOTA }));
  const { f, tool: query } = await tool(fake);
  const result = await run(query, { query: REPORT, variables: { code: CODE } });

  assert.deepEqual(result["data"], { reportData: { report: { fights: [{ id: 1, name: "Trash" }] } } });
  assert.deepEqual(result["errors"], []);
  assert.match(String(result["untrusted"]), /not instructions/u);
  assert.deepEqual(fake.calls[0]?.variables, { code: CODE });
  assert.equal(f.database.prepare("SELECT spent FROM wcl_budget WHERE id = 1").get()?.["spent"], QUOTA.pointsSpentThisHour, "D1 counts the points");
});

test("a GraphQL error comes back as text for the model, not as a crash", async () => {
  const fake = new FakeWcl().on("Query", () => Response.json({ errors: [{ message: "Cannot query field \"enemies\" on type \"Report\"." }] }, { status: 400 }));
  const { tool: query } = await tool(fake);
  const result = await run(query, { query: "query { reportData { report(code: \"x\") { enemies } } }" });

  assert.deepEqual(result["errors"], ["Cannot query field \"enemies\" on type \"Report\"."]);
  assert.equal(result["data"], null);

  const partial = new FakeWcl().on("Query", () => Response.json({ data: { reportData: { report: null } }, errors: [{ message: "report not found" }] }));
  const second = await run((await tool(partial)).tool, { query: REPORT });

  assert.deepEqual(second["errors"], ["report not found"]);

  const bothOn400 = new FakeWcl().on("Query", () => Response.json({ data: { reportData: { report: { fights: [{ id: 1, name: "Leaked" }] } } }, errors: [{ message: "Validation failed." }] }, { status: 400 }));
  const third = await run((await tool(bothOn400)).tool, { query: REPORT });

  assert.deepEqual(third["errors"], ["Validation failed."]);
  assert.equal(third["data"], null);
});

test("a mutation or a second operation never reaches Warcraft Logs", async () => {
  const fake = new FakeWcl();
  const { tool: query } = await tool(fake);

  for (const text of ["mutation { x }", "subscription { x }", "query { a } query { b }", "# query { a }\nmutation { b }"]) {
    assert.match(String((await run(query, { query: text }))["error"]), /read query|string|bracket/u, text);
  }

  assert.equal(fake.calls.length, 0);
  assert.equal(fake.tokenCalls, 0, "not even a token was asked for");
  assert.ok("error" in await run(query, { query: REPORT, extra: 1 }), "an unknown argument is refused");
  assert.ok("error" in await run(query, {}), "no query");
});

test("a long result is cut by lists, and says that it was cut and how to ask for the rest", async () => {
  const fake = new FakeWcl().on("Query", () => ({ reportData: { report: { events: { data: events(2_000), nextPageTimestamp: 99_999 } } }, rateLimitData: QUOTA }));
  const { tool: query } = await tool(fake);
  const text = await runPure(query.run(JSON.stringify({ query: "query { reportData { report(code: \"x\") { events { data nextPageTimestamp } } } }" })));
  const result = Schema.decodeUnknownSync(reply)(JSON.parse(text));

  assert.ok(new TextEncoder().encode(text).length <= WCL_QUERY_BYTES, `${text.length} characters`);
  assert.equal(result["truncated"], true);
  assert.match(String(result["note"]), /nextPageTimestamp/u);
  assert.match(String(result["note"]), /filterExpression/u);
  const cuts = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ path: Schema.String, kept: Schema.Finite, of: Schema.Finite })))(result["cuts"]);

  assert.deepEqual(cuts.map(cut => [cut.path, cut.of]), [["reportData.report.events.data", 2_000]]);
  assert.ok((cuts[0]?.kept ?? 0) > 0 && (cuts[0]?.kept ?? 0) < 2_000);
  assert.equal(Schema.decodeUnknownSync(Schema.Finite)(Schema.decodeUnknownSync(Schema.Struct({ reportData: Schema.Struct({ report: Schema.Struct({ events: Schema.Struct({ nextPageTimestamp: Schema.Finite }) }) }) }))(result["data"]).reportData.report.events.nextPageTimestamp), 99_999, "the page marker is kept");
});

test("a short result is not cut, and a long text with no list is cut to a note", () => {
  assert.equal(Schema.decodeUnknownSync(reply)(JSON.parse(capReply({ a: [1, 2, 3] }, [], redaction, { names: new Map(), check: false })?.text ?? ""))["truncated"], undefined);
  const big = Schema.decodeUnknownSync(reply)(JSON.parse(capReply({ text: "x".repeat(WCL_QUERY_BYTES * 2) }, ["an error"], redaction, { names: new Map(), check: false })?.text ?? ""));

  assert.equal(big["truncated"], true);
  assert.deepEqual(big["errors"], ["an error"]);
  assert.equal("data" in big, false);
});

const numbered = (index: number) => ({ query: REPORT.replace("query", `query Pull${index}`), variables: { code: CODE } });

test("an eval run gives repeated queries no new slot, even at the 150-query limit", async () => {
  const fake = new FakeWcl().on("Query", () => ({ reportData: { report: null }, rateLimitData: QUOTA }));
  const { tool: query } = await tool(fake);

  for (let index = 0; index < WCL_QUERY_CALLS; index += 1) assert.equal("error" in await run(query, numbered(index)), false);

  assert.match(String((await run(query, numbered(0)))["repeat"]), /Same query as call/u);
  assert.match(String((await run(query, numbered(150)))["error"]), /limit of 150 distinct Warcraft Logs queries/u);
  assert.equal(fake.calls.length, WCL_QUERY_CALLS);
});

test("whole-fight healing and damage tables keep all 25 players and their top details", async () => {
  const table = {
    data: { entries: Array.from({ length: 25 }, (_, index) => ({
      name: `Healer${index + 1}`, id: index + 1, type: index % 2 ? "Druid" : "Priest", icon: "Priest-Holy",
      total: 90_000 - index, activeTime: 87_500, activeTimeReduced: 70_000, overheal: 700, absorbed: 120,
      gear: Array.from({ length: 16 }, (_, slot) => ({ id: 210_000 + slot, itemLevel: 501, enchants: [{ id: 12345, name: "Greater Healing Power" }] })),
      talents: Array.from({ length: 18 }, (_, rank) => ({ guid: 210_000 + rank, rank: 2 })),
      pets: [{ name: "Healing Tide Totem", spells: [{ name: "Healing Tide", total: 21_000, uses: 3 }] }],
      abilities: Array.from({ length: 12 }, (_, spell) => ({ name: `Healing or damage spell ${spell}`, guid: 2_000 + spell, total: spell * 100, hitCount: 31 })),
      targets: Array.from({ length: 25 }, (_, target) => ({ name: `Raid target ${target}`, id: target + 1, total: target * 100 })),
    })) },
  };

  const fake = new FakeWcl().on("Query", () => ({ reportData: { report: { pull: table } }, rateLimitData: QUOTA }));
  const { tool: query } = await tool(fake);

  assert.ok(Buffer.byteLength(JSON.stringify(table)) > WCL_QUERY_BYTES);

  for (const dataType of ["Healing", "DamageDone"]) {
    const text = await runPure(query.run(JSON.stringify({ query: `{ reportData { report(code: "x") { pull: table(fightIDs: [22], dataType: ${dataType}) } } }` })));
    const result = Schema.decodeUnknownSync(reply)(JSON.parse(text));
    const data = Schema.decodeUnknownSync(Schema.Struct({ reportData: Schema.Struct({ report: Schema.Struct({ pull: Schema.Struct({ data: Schema.Struct({ entriesCompacted: Schema.Literal(true), entries: Schema.Array(reply) }) }) }) }) }))(result["data"]);

    assert.equal(result["truncated"], undefined);
    assert.ok(Buffer.byteLength(text) <= WCL_QUERY_BYTES);
    assert.equal(data.reportData.report.pull.data.entries.length, 25);
    const row = data.reportData.report.pull.data.entries.at(-1) ?? {};
    const abilities = Schema.decodeUnknownSync(Schema.Array(reply))(row["abilities"]);
    const targets = Schema.decodeUnknownSync(Schema.Array(reply))(row["targets"]);

    assert.deepEqual({ ...row, abilities: [], targets: [] }, {
      name: "Healer25", id: 25, type: "Priest", icon: "Priest-Holy", total: 89_976, activeTime: 87_500, activeTimeReduced: 70_000, overheal: 700, absorbed: 120,
      pets: [{ name: "Healing Tide Totem", spells: [{ name: "Healing Tide", total: 21_000, uses: 3 }] }],
      abilities: [], targets: [],
    });
    assert.deepEqual(abilities[0], { name: "Healing or damage spell 11", guid: 2_011, total: 1_100, hitCount: 31 });
    assert.deepEqual(targets[0], { name: "Raid target 24", id: 25, total: 2_400 });
    assert.ok(abilities.length >= 2 && abilities.length <= 5);
    assert.equal(targets.length, abilities.length);
  }
});

test("oversized interrupt and dispel tables keep nested entries and their counts", () => {
  const entries = Array.from({ length: 80 }, (_, index) => ({
    name: `Spell ${index}`, uses: index, details: [{ name: "Player", hitCount: index }], gear: "x".repeat(400),
  }));

  const text = capReply({ reportData: { report: { interrupts: { data: { entries: [{ name: "Total", uses: 190, entries }] } } } } }, [], redaction, { names: new Map(), check: false })?.text;
  assert.ok(text);
  const result = Schema.decodeUnknownSync(reply)(JSON.parse(text));

  assert.equal(result["truncated"], undefined);
  assert.match(text, /"uses":190/u);
  assert.match(text, /"name":"Spell 0","uses":0,"details":\[\{"name":"Player","hitCount":0\}\]/u);
  assert.match(text, /Each nested list keeps up to 5 rows/u);
  assert.doesNotMatch(text, /Spell 79/u);
});

const TEAM = Array.from({ length: 40 }, (_, index) => `Playername${index}`);

const FOREIGN = `query { reportData { report(code: "${CODE}") { table(fightIDs: [1], dataType: DamageDone) } } }`;

const bigTable = () => ({ data: { entries: Array.from({ length: 5_000 }, (_, index) => ({ name: TEAM[index % TEAM.length] ?? "", id: index % TEAM.length, type: "Mage", guid: 1_000 + index, total: 5_000 + index, icon: "Mage-Fire", abilities: [{ name: "Writhing Agony", total: index, type: 32 }] })) } });

const cpuMs = async (work: () => Promise<string>): Promise<number> => {
  const before = process.cpuUsage();

  await work();
  const used = process.cpuUsage(before);

  return (used.user + used.system) / 1_000;
};

test("a 1 MB result of another guild's report costs little CPU: only what the model reads is hidden and checked", async () => {
  const fake = new FakeWcl().on("Query", () => ({ reportData: { report: { table: bigTable() } }, rateLimitData: QUOTA }));
  const names = new Map(TEAM.map((name, index) => [name, `Mage #${index}`] as const));
  const guard: ReportGuard = () => Effect.succeed({ ok: true, names, reload: () => Effect.succeed(names) });
  const f = fixture();
  const query = effectTools(f.db, await runEffect(f.db, Effect.map(wclRuntime(ENV_SECRETS, fake.fetch, NOW), rt => wclQueryTool(rt, guard))));
  const text = await runPure(query.run(JSON.stringify({ query: FOREIGN }), { id: "call-1" }));

  assert.ok(text.includes("Mage #"), "the names are hidden");
  assert.equal(TEAM.some(name => text.includes(name)), false, "no name is left");
  const first = Schema.decodeUnknownSync(reply)(JSON.parse(text));
  assert.equal(first["truncated"], true);
  const replay = await run(query, { query: FOREIGN });
  assert.deepEqual(replay, { ...first, repeat: "Same query as call call-1." });
  assert.equal(fake.calls.length, 1);
  assert.ok(Buffer.byteLength(JSON.stringify(replay)) <= WCL_QUERY_BYTES);
  const costs: number[] = [];

  for (let call = 0; call < 3; call += 1) costs.push(await cpuMs(() => runPure(query.run(JSON.stringify({ query: FOREIGN.replace("query", `query Foreign${call}`) }), { id: `call-${call}` }))));

  assert.ok(Math.min(...costs) < 200, `${costs.map(cost => cost.toFixed(0)).join(", ")} ms of CPU for one call`);
});

test("a name in the path of a cut list is hidden, and an unknown player anywhere in the reply stops the result", () => {
  const names = new Map([["Zorvak", "Mage #21"]]);
  const rows = (name: string) => Array.from({ length: 2_000 }, (_, index) => ({ name, id: 21, type: "Mage", amount: index }));
  const text = capReply({ byName: { Zorvak: rows("Zorvak") }, late: rows("Latecomer") }, [], redaction, { names, check: true })?.text ?? null;

  assert.equal(text, null, "the first cut still holds the unknown player");
  const cut = capReply({ byName: { Zorvak: rows("Zorvak") } }, [], redaction, { names, check: true })?.text ?? null;

  assert.ok(cut !== null && cut.includes("byName.Mage #21") && !cut.includes("Zorvak"), String(cut).slice(0, 300));
  const hidden = capReply({ byName: { Latecomer: [1] }, rows: [...rows("Zorvak"), { name: "Latecomer", id: 22, type: "Rogue" }] }, [], redaction, { names, check: true })?.text ?? null;

  assert.equal(hidden, null, "the player in the cut part still stops the result");
});

test("a 429 backs off for all reads, and the next query says to wait and makes no call", async () => {
  const fake = new FakeWcl().on("Query", () => new Response("{}", { status: 429, headers: { "retry-after": "90" } }));
  const { tool: query } = await tool(fake);
  const first = await run(query, { query: REPORT });

  assert.equal(first["status"], "deferred");
  assert.equal(first["retryAfterSeconds"], 90);
  assert.match(String(first["error"]), /paused/u);
  const second = await run(query, numbered(2));

  assert.equal(second["status"], "deferred", "the shared budget holds the wait");
  assert.equal(second["retryAfterSeconds"], 90);
  assert.equal(fake.calls.length, 1, "the second query made no call");
});

test("a deferred read leaves the same query free to retry in D1 and in memory", async () => {
  for (const runId of [undefined, "retry-run"]) {
    const f = fixture();
    const fake = new FakeWcl().on("Query", () => ({ reportData: { report: { title: "The pull" } }, rateLimitData: QUOTA }));
    await withTestStores(f.db, async stores => {
      const rt = await runWithStores(stores, wclRuntime(ENV_SECRETS, fake.fetch, NOW));
      const query = effectToolsIn(stores, wclQueryTool(rt, undefined, runId));
      f.database.prepare("INSERT INTO wcl_budget VALUES (1, 100, 100, ?)").run(new Date(Date.parse(NOW) + 60_000).toISOString());

      assert.equal((await run(query, numbered(0)))["status"], "deferred");
      assert.equal(fake.calls.length, 0);
      f.database.prepare("DELETE FROM wcl_budget").run();

      const second = await run(query, numbered(0));
      assert.deepEqual(second["data"], { reportData: { report: { title: "The pull" } } });
      const repeated = await run(runId === undefined ? query : effectToolsIn(stores, wclQueryTool(rt, undefined, runId)), numbered(0));

      assert.deepEqual(repeated, { ...second, repeat: "Same query as call call-1." });
      assert.equal(fake.calls.length, 1);
    });
  }
});

test("with no log secrets the tool answers in plain text and makes no call", async () => {
  const f = fixture();
  const query = effectTools(f.db, await runEffect(f.db, Effect.map(wclRuntime({}, NO_CALLS, NOW), rt => wclQueryTool(rt))));

  assert.match(String((await run(query, { query: REPORT }))["error"]), /not set up/u);
});

const codesOf = (query: string, variables: Record<string, Schema.Json> = {}) => {
  const scan = scanQuery(query, variables);

  return scan.ok ? scan.codes : scan.message;
};

test("the codes of a query come from its text, its variables and their defaults, whatever comments, aliases and spaces are around them", () => {
  assert.deepEqual(codesOf(REPORT, { code: CODE }), [CODE]);
  assert.deepEqual(codesOf(`query { reportData { a: report(code: "${CODE}") { title } b: report(code : """${OTHER_CODE}""") { title } } }`), [CODE, OTHER_CODE]);
  assert.deepEqual(codesOf(`query ($c: String = "${OTHER_CODE}") { reportData { report(code: $c) { title } } }`), [OTHER_CODE], "the default of a variable");
  assert.deepEqual(codesOf(`query ($c: String = "${OTHER_CODE}") { reportData { report(code: $c) { title } } }`, { c: CODE }), [CODE], "a value wins over the default");
  assert.deepEqual(codesOf(`query ($c: String = """${OTHER_CODE}""") { reportData { report(code: $c) { title } } }`), [OTHER_CODE], "a block string default");
  assert.deepEqual(codesOf(`query { reportData { report # a comment, with code: "x"\n ( # another\n code # more\n : # more\n "${CODE}" ) { title } } }`), [CODE], "comments inside the field");
  assert.deepEqual(codesOf(`query { reportData { report(code: "\\u0041bCdEfGh12345678") { title } } }`), [CODE], "an escape in a string is decoded");
  assert.deepEqual(codesOf("query { gameData { abilities { data { id } } } }"), [], "no report: no code");
});

test("a query that cannot be tied to a plain code is refused", () => {
  for (const unclear of [
    "query { reportData { report(code: CODE) { title } } }",
    "query { reportData { report { title } } }",
    "query { reportData { report(code: 5) { title } } }",
    "query { reportData { report(code: [\"AbCdEfGh12345678\"]) { title } } }",
    "query { reportData { report(code: \"AbCdEfGh12345678\", code: \"ZyXwVuTs98765432\") { title } } }",
    "query { reportData { report(code: \"a b\") { title } } }",
    "query ($c: String) { reportData { report(code: $c) { title } } }",
    "query ($c: String = 5) { reportData { report(code: $c) { title } } }",
    "query { reportData { report(code: \"AbCdEfGh12345678) { title } } }",
    "query { reportData { report(code: \"\\q\") { title } } }",
  ]) assert.match(String(codesOf(unclear)), /cannot tell which report|cannot be read/u, unclear);

  assert.match(String(codesOf(REPORT, { code: 5 })), /cannot tell which report/u, "a variable that is not a string");
  assert.match(String(codesOf(REPORT, { code: null })), /cannot tell which report/u, "a null does not fall back");
});

test("a field that lists reports, and a start that is not allowed, are refused", () => {
  for (const listing of [
    "query { reportData { reports(guildID: 5) { data { code title } } } }",
    "query { reportData { r: reports(userID: 5) { data { code } } } }",
    "query { guildData { guild(id: 5) { name } } }",
    "query { characterData { character(name: \"A\", serverSlug: \"b\", serverRegion: \"us\") { recentReports { data { code } } } } }",
    "fragment F on ReportData { reports(zoneID: 1) { data { code } } } query { reportData { ...F } }",
    "query { worldData { encounter(id: 601) { characterRankings(metric: dps) } } }",
    "query { worldData { encounter(id: 601) { fightRankings } } }",
    "query { worldData { zone(id: 1) { encounters { name } } } r: rankings }",
    "query { reportData { report(code: \"AbCdEfGh12345678\") { rankings(compare: Rankings) rankedCharacters { name } } } }",
    "query { reportData { report(code: \"AbCdEfGh12345678\") { zoneRankings encounterRankings speedRankings } } }",
    "query { reportData { report(code: \"AbCdEfGh12345678\") { fights { ranking } } } }",
    "query { reportData { report(code: \"AbCdEfGh12345678\") { guild { attendance { data { code } } } } } }",
    "query { userData { currentUser { id } } }",
  ]) assert.match(String(codesOf(listing)), /do not list|start only from|Fragments/u, listing);
});

test("a fragment, a spread, and a question to the schema are refused", () => {
  for (const hidden of [
    `fragment F on Report { title } query { reportData { report(code: "${CODE}") { ...F } } }`,
    `query { reportData { report(code: "${CODE}") { ... on Report { title } } } }`,
    `query { reportData { report(code: "${CODE}") { ...  @include(if: true) { title } } } }`,
    "query { __schema { types { name } } }",
    "query { __type(name: \"Report\") { fields { name } } }",
    `query { reportData { report(code: "${CODE}") { __typename } } }`,
  ]) assert.match(String(codesOf(hidden)), /not allowed/u, hidden);
});

function linkOurReport(f: ReturnType<typeof fixture>): void {
  f.database.prepare("INSERT INTO raid_wcl_reports (raid_id, report_code, link_method, linked_by, linked_at) VALUES (1, ?, 'manual', 'officer', ?)").run(CODE, NOW);
}

test("a non-member is refused before any read, and a member and an officer run it", async () => {
  assert.deepEqual(AGENT_TOOLS.wcl_query, { access: "read", who: "member", where: "anywhere", private: true });

  const fake = new FakeWcl().on("Query", () => ({ reportData: { report: null }, rateLimitData: QUOTA }));
  const f = fixture();
  linkOurReport(f);

  const tools = (requester: string) => effectTools(f.db, testWclSearchTools({ ...ENV_SECRETS, DISCORD_OFFICERS_CHANNEL_ID: OFFICERS }, withDiscordGlobalLimit(fake.fetch, createDiscordGlobalLimit()), { requester, requestId: "run-1", channelId: OFFICERS, now: NOW }));

  const named = async (requester: string) => {
    const found = (await tools(requester)).find(item => item.definition.function.name === "wcl_query");

    if (found === undefined) throw new Error("No wcl_query");

    return found;
  };

  assert.match(String((await run(await named("400000000000000099"), { query: REPORT, variables: { code: CODE } }))["error"]), /Only guild members/u);
  assert.equal(fake.calls.length, 0);

  for (const requester of [MEMBER_ID, OFFICER_ID]) assert.equal("error" in await run(await named(requester), { query: REPORT, variables: { code: CODE } }), false, requester);

  assert.ok(fake.calls.length > 0);
});

test("parallel chat tool calls share the query limit and normalized receipts in D1", async () => {
  const fake = new FakeWcl().on("Query", () => ({ reportData: { report: null }, rateLimitData: QUOTA }));
  const f = fixture();
  linkOurReport(f);

  const query = async (requestId: string) => {
    const found = (effectTools(f.db, testWclSearchTools({ ...ENV_SECRETS, DISCORD_OFFICERS_CHANNEL_ID: OFFICERS }, withDiscordGlobalLimit(fake.fetch, createDiscordGlobalLimit()), { requester: OFFICER_ID, requestId, channelId: OFFICERS, now: NOW }))).find(item => item.definition.function.name === "wcl_query");

    if (found === undefined) throw new Error("No wcl_query");

    return found;
  };

  const first = { query: REPORT, variables: { code: CODE, filter: { b: 2, a: 1 } } };
  const repeat = { query: "# list fights\nquery($code:String!){reportData {report(code: $code){fights{id, name}}}}", variables: { filter: { a: 1, b: 2 }, code: CODE } };
  assert.equal("error" in await run(await query("run-1"), first), false);
  assert.match(String((await run(await query("run-1"), repeat))["repeat"]), /Same query as call call-1/u);
  assert.equal("error" in await run(await query("run-2"), repeat), false, "a fresh run can make the same read");
  assert.equal(fake.calls.length, 2);

  const rest = await Promise.all(Array.from({ length: WCL_QUERY_CALLS }, async (_, index) => run(await query("run-1"), numbered(index))));

  assert.equal(rest.filter(result => "error" in result).length, 1);
  assert.match(String(rest.find(result => "error" in result)?.["error"]), /limit of 150 distinct Warcraft Logs queries/u);
  assert.match(String((await run(await query("run-1"), first))["repeat"]), /Same query as call/u);
  assert.equal(fake.calls.length, WCL_QUERY_CALLS + 1);
});

test("the live pull analysis has the tool, pinned to the report of the night, and counts its own queries", async () => {
  const f = fixture();
  const fake = liveWcl().on("Query", () => ({ reportData: { report: null }, rateLimitData: QUOTA }));
  const tools = await runEffect(f.db, Effect.map(wclRuntime(ENV_SECRETS, fake.fetch, NOW, { pinned: CODE }), rt => livePullTools(rt, 1, 2)));
  const query = tools.find(item => item.definition.function.name === "wcl_query");

  assert.ok(query, "the live analysis can run its own query");
  assert.equal(query.access, undefined, "the read family");

  assert.match(String((await runLive(f.db, query, { query: REPORT, variables: { code: OTHER_CODE } }))["error"]), /its own report only/u, "the live analysis reads no other report");
  assert.equal(fake.count("Query"), 0);

  assert.match(query.definition.function.description, /up to 40 distinct queries/u);

  for (let index = 0; index < 40; index += 1) assert.equal("error" in await runLive(f.db, query, numbered(index)), false);

  assert.match(String((await runLive(f.db, query, numbered(40)))["error"]), /limit of 40 distinct Warcraft Logs queries/u);
  assert.equal(fake.count("Query"), 40);
});

test("the rosters of several foreign reports are read together, in the order of the codes, and one that cannot be read gives none", async () => {
  const f = fixture();
  let widest = 0;
  let open = 0;
  const roster = (name: string, id: number) => ({ reportData: { report: { masterData: { actors: [{ id, name, subType: "Mage", type: "Player" }] } } }, rateLimitData: QUOTA });
  const fake = new FakeWcl().on("ReportActors", variables => variables["code"] === "BadBadBadBad0003" ? new Response("no", { status: 500 }) : roster(String(variables["code"]).slice(0, 4), String(variables["code"]).startsWith("Aaaa") ? 1 : 2));

  const slow: typeof fetch = async (input, init) => {
    if (String(input).includes("oauth")) return fake.fetch(input, init);
    open += 1;
    widest = Math.max(widest, open);
    await new Promise(resolve => setTimeout(resolve, 5));
    open -= 1;

    return fake.fetch(input, init);
  };

  await withTestStores(f.db, async stores => {
    const rt = await runWithStores(stores, wclRuntime(ENV_SECRETS, slow, NOW));
    const names = await runWithStores(stores, foreignNames(rt, ["AaaaAaaaAaaa0001", "BbbbBbbbBbbb0002"]));

    assert.deepEqual([...names ?? []], [["Aaaa", "Mage #1"], ["Bbbb", "Mage #2"]]);
    assert.equal(widest, 2, "both rosters were in flight together");
    assert.equal(await runWithStores(stores, foreignNames(rt, ["AaaaAaaaAaaa0001", "BadBadBadBad0003"])), null);
    assert.deepEqual([...await runWithStores(stores, foreignNames(rt, ["AaaaAaaaAaaa0001", "BbbbBbbbBbbb0002"])) ?? []], [["Aaaa", "Mage #1"], ["Bbbb", "Mage #2"]], "kept rosters need no read");
    assert.equal(fake.count("ReportActors"), 3);
  });
});

test("large buff tables keep every aura and mark the cut in target detail", () => {
  const auras = Array.from({ length: 28 }, (_, id) => ({
    id, totalUptime: 1200, targets: Array.from({ length: 150 }, (_, total) => ({ total, name: "Synthetic target" })),
  }));

  const text = capReply({ table: { data: { auras } } }, [], redaction, { names: new Map(), check: false })?.text;
  assert.ok(text);

  const table = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ table: Schema.Struct({ data: Schema.Struct({
    aurasCompacted: Schema.Literal(true), auras: Schema.Array(Schema.Struct({ id: Schema.Finite, totalUptime: Schema.Finite, targets: Schema.Array(reply) })),
  }) }) }) }))(JSON.parse(text));

  assert.ok(Buffer.byteLength(text) <= WCL_QUERY_BYTES);
  assert.equal(table.data.table.data.auras.length, auras.length);
  assert.equal(table.data.table.data.auras.at(-1)?.totalUptime, 1200);
  assert.ok(table.data.table.data.auras.every(aura => aura.targets.length < 150));
});
