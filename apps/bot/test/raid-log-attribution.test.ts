import { effectTools } from "./bound-tools.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import * as Effect from "effect/Effect";
import { StrategyStore } from "../src/stores/strategy-store.ts";
import { SKILL_REFERENCES, SKILLS } from "../src/agent-skills.ts";
import { CODE, ENV_SECRETS, FakeWcl, MEMBER_ID, NOW, QUOTA, fixture, testWclSearchTools, type Json } from "./warcraftlogs-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runEffect, runPure } from "./run-effect.ts";

const forum = "700000000000000002";

const guildId = "800000000000000001";

const post = "700000000000000004";

const reference = SKILL_REFERENCES.find(item => item.id === "raid-logs/attribution")?.body ?? "";

const ALDRIN = 1;

const BRENNA = 2;

const CAEL = 3;

const DANA = 4;

const ABSENT = 99;

const ENEMY = 77;

const OTHER_ENEMY = 88;

const AURA = 12345;

const CAST = 54321;

const actors = [{ id: ALDRIN, name: "Aldrin" }, { id: BRENNA, name: "Brenna" }, { id: CAEL, name: "Cael" }, { id: DANA, name: "Dana" }];

const PULLS = [1, 2, 3, 4, 5, 6, 7];

const startOf = (fight: number) => fight * 10_000;

const fights = PULLS.map(id => ({ id, startTime: startOf(id), endTime: startOf(id) + 9_000 }));

const PAGE_BREAK = 4_000;

type LogEvent = {
  type: string;
  timestamp?: number;
  targetID: number;
  targetInstance?: number;
  sourceID?: number;
};

function mark(fight: number, type: string, offset: number, instance: number | null, sourceID?: number): LogEvent {
  const event: LogEvent = { type, timestamp: startOf(fight) + offset, targetID: ENEMY };

  if (instance !== null) event.targetInstance = instance;

  if (sourceID !== undefined) event.sourceID = sourceID;

  return event;
}

function cast(sourceID: number, targetID: number, instance: number | null = 1): LogEvent {
  const event: LogEvent = { type: "cast", sourceID, targetID };

  if (instance !== null) event.targetInstance = instance;

  return event;
}

interface Pull {
  readonly first: LogEvent[];
  readonly second: LogEvent[];
  readonly casts: LogEvent[];
  readonly moreCasts?: LogEvent[];
}

const pullData = new Map<number, Pull>([
  [1, { first: [mark(1, "applydebuff", 500, 1, ALDRIN), mark(1, "refreshdebuff", 1_500, 1, CAEL)], second: [mark(1, "applydebuff", 5_000, 2, BRENNA), mark(1, "applydebuffstack", 6_000, 1, DANA)], casts: [cast(ALDRIN, ENEMY), cast(BRENNA, ENEMY), cast(CAEL, OTHER_ENEMY), cast(DANA, ENEMY)] }],
  [2, { first: [mark(2, "applydebuff", 500, 1, ALDRIN)], second: [mark(2, "applydebuff", 5_000, null, DANA)], casts: [cast(BRENNA, OTHER_ENEMY), cast(BRENNA, ENEMY, null), cast(CAEL, ENEMY), cast(DANA, ENEMY)] }],
  [3, { first: [mark(3, "applydebuff", 500, 1, ALDRIN)], second: [], casts: [{ ...cast(CAEL, ENEMY), type: "begincast" }] }],
  [4, { first: [mark(4, "applydebuff", 500, 1, ALDRIN)], second: [], casts: [cast(CAEL, ENEMY)] }],
  [5, { first: [mark(5, "applydebuff", 500, 1, ALDRIN)], second: [], casts: [cast(BRENNA, ENEMY)] }],
  [6, { first: [mark(6, "applydebuff", 500, 1, ALDRIN)], second: [mark(6, "refreshdebuff", 5_000, 1, CAEL)], casts: [] }],
  [7, { first: [mark(7, "applydebuff", 500, 1, ALDRIN), mark(7, "refreshdebuff", 1_500, 1)], second: [mark(7, "refreshdebuff", 5_000, 1, ABSENT)], casts: [cast(BRENNA, ENEMY)], moreCasts: [cast(DANA, OTHER_ENEMY), cast(CAEL, -1), { type: "cast", targetID: ENEMY, targetInstance: 1 }] }],
]);

const FAIL_SECOND_PAGE = 4;

const STUCK_CURSOR = 5;

const FAIL_CASTS = 6;

const ours = { code: CODE, startTime: 123, guild: { id: 835194 }, zone: { id: 12, name: "Hyjal" }, fights: [{ id: 1, name: "Archimonde", encounterID: 601, kill: false }] };

const failure = () => Response.json({ data: { reportData: { report: null } }, errors: [{ message: "Something went wrong." }] });

type Metadata = "available" | "missing" | "truncated";

function setup(metadata: Metadata) {
  const { database, db } = fixture();
  const fake = new FakeWcl();
  const env = { ...ENV_SECRETS, DB: db, DISCORD_GUILD_ID: guildId, DISCORD_BOT_TOKEN: "fixture" };
  const transport: typeof fetch = (input, init) => /\/channels\/\d+$/u.test(String(input)) ? Promise.resolve(Response.json({ type: 11, parent_id: forum, guild_id: guildId })) : fake.fetch(input, init);
  const wrong: string[] = [];
  const expect = (query: string, pattern: RegExp, why: string) => { if (!pattern.test(query)) wrong.push(why); };

  fake.on("Query", variables => {
    const query = fake.calls.at(-1)?.query ?? "";

    if (query.includes("reports(")) return { reportData: { reports: { has_more_pages: false, data: [ours] } }, rateLimitData: QUOTA };

    if (query.includes("masterData")) {
      if (metadata === "missing") return failure();
      const roster = metadata === "truncated" ? Array.from({ length: 1000 }, (_, id) => ({ id, name: "Synthetic actor " + id })) : actors;

      return { reportData: { report: { fights, masterData: { actors: roster } } }, rateLimitData: QUOTA };
    }

    const fight = Number(/fightIDs: \[(\d+)\]/u.exec(query)?.[1]);
    const from = Number(variables["from"]);
    const kind = /dataType: (\w+)/u.exec(query)?.[1];
    const pull = pullData.get(fight);
    const page = (data: LogEvent[] | undefined, next: number | null) => ({ reportData: { report: { events: { data: data ?? [], nextPageTimestamp: next } } }, rateLimitData: QUOTA });

    if (kind === "Casts") {
      expect(query, new RegExp(`abilityID: ${CAST},`, "u"), "casts are read by the cast id, not the aura id");
      expect(query, /hostilityType: Friendlies/u, "casts are read for friendly players");
      expect(query, /^(?:(?!filterExpression)[\s\S])*$/u, "casts have no aura filter");

      if (fight === FAIL_CASTS) return failure();

      return from === startOf(fight) && pull?.moreCasts !== undefined ? page(pull.casts, startOf(fight) + PAGE_BREAK) : page(from === startOf(fight) ? pull?.casts : pull?.moreCasts, null);
    }

    expect(query, /dataType: Debuffs/u, "the other read is the debuffs");
    expect(query, /hostilityType: Enemies/u, "debuffs are read for the enemy");
    expect(query, /targetID: 77/u, "debuffs are read for the one enemy");
    expect(query, new RegExp(`abilityID: ${AURA},`, "u"), "debuffs are read by the aura id");
    expect(query, /filterExpression: "type in \(\\"applydebuff\\",\\"refreshdebuff\\",\\"applydebuffstack\\"\)"/u, "debuffs keep the apply and refresh filter");

    if (from === startOf(fight)) return page(pull?.first, fight === STUCK_CURSOR ? from : startOf(fight) + PAGE_BREAK);

    return fight === FAIL_SECOND_PAGE ? failure() : page(pull?.second, null);
  });

  return { database, db, fake, env, transport, wrong };
}

interface PullResult {
  fight: number;
  applied: Record<string, number>;
  refreshSources: Record<string, number>;
  stackSources: Record<string, number>;
  unplacedMarks: number;
  castNoRecordedEffect: string[] | null;
  castAtOtherTarget: string[] | null;
  castUnplaced: string[] | null;
  instancesSeen: (number | null)[];
  casts: string;
  complete: boolean;
}

async function runExample(castSpell: number | null, metadata: Metadata = "available") {
  const { database, db, fake, env, transport, wrong } = setup(metadata);
  await runEffect(db, Effect.flatMap(StrategyStore, store => store.saveSetup({ forum_id: forum }, "gm", NOW)));
  const tools = effectTools(env, testWclSearchTools(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { requester: MEMBER_ID, channelId: post, requestId: "run", now: NOW }));

  let queryCalls = 0;

  const run = async (name: string, args: Json) => {
    const tool = tools.find(item => item.definition.function.name === name);

    if (name === "wcl_query" && (queryCalls += 1) > QUERY_LIMIT) throw new Error("the example does not stop reading");

    assert.ok(tool);

    return await runPure(tool.run(JSON.stringify(args), { id: "call" }));
  };

  assert.ok(JSON.parse(await run("wcl_search", { action: "guild", boss: "archi" })).reports);

  const examples = [...reference.matchAll(/```js\n([\s\S]*?)```/gu)].flatMap(match => {
    const block = match[1] ?? "";

    return block.includes("refreshdebuff") || block.includes("applydebuff") ? [block] : [];
  });

  assert.equal(examples.length, 1, "the reference has one debuff example");
  const example = examples[0];
  assert.ok(example, "the reference has the debuff example");
  const pullsPattern = /pulls = \[[\d, ]*\]/gu;
  const castPattern = /castSpell = (\d+|null)/gu;
  assert.equal([...example.matchAll(pullsPattern)].length, 1);
  assert.equal([...example.matchAll(castPattern)].length, 1);
  const code = example.replace(pullsPattern, `pulls = [${PULLS.join(", ")}]`).replace(castPattern, `castSpell = ${castSpell}`);
  assert.match(code, new RegExp(`aura = ${AURA}\\b`, "u"), "the example names the aura id");
  assert.match(code, new RegExp(`pulls = \\[${PULLS.join(", ")}\\]`, "u"), "the example reads the seven pulls");
  assert.match(code, new RegExp(`castSpell = ${castSpell}\\b`, "u"), "the example names the cast id apart from the aura id");
  const before = fake.calls.length;
  const result: unknown = await runInNewContext(`(async () => {\n${code}\n})()`, { tools: { wcl_query: (args: Json) => run("wcl_query", args) }, JSON });

  const plain: PullResult[] = JSON.parse(JSON.stringify(result));
  const queries: Record<string, number> = {};

  for (const call of fake.calls.slice(before)) {
    const kind = /dataType: (\w+)/u.exec(call.query)?.[1] ?? "report";
    queries[kind] = (queries[kind] ?? 0) + 1;
  }

  return { database, fake, wrong, result: plain, queries };
}

const QUERY_LIMIT = 30;

const marksCut = new Set([FAIL_SECOND_PAGE, STUCK_CURSOR]);

const NO_CASTS = { castNoRecordedEffect: null, castAtOtherTarget: null, castUnplaced: null };

test("the debuff example reads seven pulls in pages and keeps recorded sources, casts, unplaced rows, unknown sources and unread data apart", async t => {
  const { database, fake, wrong, result, queries } = await runExample(CAST);
  t.after(() => database.close());

  assert.deepEqual(result, [
    { fight: 1, applied: { Aldrin: 1 }, refreshSources: { Cael: 1 }, stackSources: { Dana: 1 }, unplacedMarks: 0, castNoRecordedEffect: ["Brenna"], castAtOtherTarget: [], castUnplaced: [], instancesSeen: [1, 2], casts: "read", complete: true },
    { fight: 2, applied: { Aldrin: 1 }, refreshSources: {}, stackSources: {}, unplacedMarks: 1, castNoRecordedEffect: ["Cael"], castAtOtherTarget: [], castUnplaced: ["Brenna"], instancesSeen: [1, null], casts: "read", complete: true },
    { fight: 3, applied: { Aldrin: 1 }, refreshSources: {}, stackSources: {}, unplacedMarks: 0, ...NO_CASTS, instancesSeen: [1], casts: "none", complete: true },
    { fight: 4, applied: { Aldrin: 1 }, refreshSources: {}, stackSources: {}, unplacedMarks: 0, ...NO_CASTS, instancesSeen: [1], casts: "read", complete: false },
    { fight: 5, applied: { Aldrin: 1 }, refreshSources: {}, stackSources: {}, unplacedMarks: 0, ...NO_CASTS, instancesSeen: [1], casts: "read", complete: false },
    { fight: 6, applied: { Aldrin: 1 }, refreshSources: { Cael: 1 }, stackSources: {}, unplacedMarks: 0, ...NO_CASTS, instancesSeen: [1], casts: "partial", complete: false },
    { fight: 7, applied: { Aldrin: 1 }, refreshSources: { unknown: 2 }, stackSources: {}, unplacedMarks: 0, castNoRecordedEffect: ["Brenna"], castAtOtherTarget: ["Dana"], castUnplaced: ["Cael", "unknown"], instancesSeen: [1], casts: "read", complete: true },
  ]);
  assert.deepEqual(queries, { report: 1, Debuffs: 13, Casts: 8 }, "one read of the actors, two pages of events for each pull except the failed page and the stuck cursor, and the pages of the casts");
  assert.deepEqual(wrong, []);
  assert.deepEqual(fake.unexpected, []);
});

test("with no verified cast id the example reads no casts, gives the same recorded sources and reports the cast lists as unknown", async t => {
  const mapped = await runExample(CAST);
  const { database, fake, wrong, result, queries } = await runExample(null);
  t.after(() => { database.close(); mapped.database.close(); });

  assert.deepEqual(queries, { report: 1, Debuffs: 13 }, "no cast read");
  assert.deepEqual(
    result,
    mapped.result.map(item => ({ ...item, ...NO_CASTS, casts: "unmapped", complete: !marksCut.has(item.fight) })),
    "the recorded sources do not depend on the cast id, and the cast lists are unknown",
  );
  assert.deepEqual(wrong, []);
  assert.deepEqual(fake.unexpected, []);
});

test("the reference and the shared rules keep applier, refresh source, cast, target and unknown source apart, and an uptime question needs no event query", () => {
  const rules = reference.slice(reference.indexOf("A debuff table gives uptime"), reference.indexOf("## Steps"));

  assert.notEqual(rules, "");
  assert.match(rules, /add no event query, and make no claim about credit/u);
  assert.match(rules, /read the events of the one enemy, the one ability and each pull that matters, with every page/u);
  assert.match(rules, /applydebuff.*refreshdebuff/su);
  assert.match(rules, /recorded refresh source/u);
  assert.match(rules, /A repeated owner, a repeated refresh source or a cast never shows who made a refresh/u);
  assert.match(rules, /A cast at another target says nothing about this enemy/u);
  assert.match(rules, /Never conclude that a spell had no effect from missing events/u);
  assert.match(rules, /"unknown"/u);
  assert.match(rules, /Crusader Strike of another paladin can refresh a Judgement/u);
  assert.match(rules, /who kept a debuff up gets the uptime of the table and, apart from it, the recorded appliers and refresh sources/u);
  assert.match(reference, /A trend covers only the pulls that you read/u, "a question over many pulls says how many pulls were read");
  assert.match(rules, /`targetInstance`/u);
  assert.match(reference, /nextPageTimestamp/u);

  const steps = reference.slice(reference.indexOf("## Steps"));
  assert.match(steps, /cast id.*differ.*aura id/su, "the cast ability is not the aura");
  assert.match(steps, /castSpell = null/u, "an unverified cast id is null");
  assert.match(steps, /missing `targetInstance`/u, "a row without the instance is neither confirmed nor elsewhere");
  assert.match(steps, /never say that nobody cast/u, "an unread or empty cast read shows no absence");
  assert.match(reference, /masterData/u);
  assert.doesNotMatch(reference, /refreshed:/u, "a refresh is a recorded source, not a credit");
  assert.ok(SKILLS.some(skill => skill.name === "raid-logs" && skill.body.includes("raid-logs/attribution")), "the skill points to the reference");
});

for (const metadata of ["missing", "truncated"] as const) {
  test(`the attribution example stops before naming players when report data is ${metadata}`, async t => {
    const { database, result, queries } = await runExample(CAST, metadata);
    t.after(() => database.close());

    assert.deepEqual(queries, { report: 1 });
    assert.deepEqual(result, PULLS.map(fight => ({ fight, complete: false, reason: "incomplete report data" })));
  });
}
