import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { effectTools } from "./bound-tools.ts";
import type { Stop } from "../src/capabilities/contract.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type { D1Database } from "@tiger/core/d1-types";
import { looseStruct } from "@tiger/core/schema";
import { AGENT_TOOLS } from "../src/agent-tool-registry.ts";
import { NO_RAID } from "../src/capabilities/raid-common.ts";
import { WCL_API_ORIGIN } from "../src/warcraftlogs-service.ts";
import { intakeGaps, linkedFor, linkedReports, readReportCompare, type CompareRequest } from "../src/warcraftlogs-compare.ts";
import type { ReportCompare, Side, SideView } from "../src/capabilities/log-results.ts";
import { expectedKillSeconds, hardestBoss, readPublicKills } from "../src/warcraftlogs-public-kills.ts";
import { readCooldownTimeline } from "../src/warcraftlogs-live.ts";
import { saveLink } from "../src/warcraftlogs-link.ts";
import type { BotOperation } from "../src/operation-layer.ts";
import { normalizeKicks, readFight, readPull, wclRuntime, type Read, type WclRuntime } from "../src/warcraftlogs-reads.ts";
import { run as runEffect, runPure } from "./run-effect.ts";
import { CODE, ENV_SECRETS, FakeWcl, livePull, LEFT_ID, MEMBER_ID, NOW, OFFICER_ID, QUOTA, addLeftMember, fixture, testFight, reportBody, testWclSearchTools, testWclTools, type Json } from "./warcraftlogs-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

const THEM = "QrStUvWx55556666";

const THEM_URL = `https://www.warcraftlogs.com/reports/${THEM}`;

const FOREIGN_NAMES = ["Zorvak", "Quillon", "Brannoc"];

const THEIR_FIGHTS = [
  testFight(6, 0, "Trash", true, 60, 100, 0),
  testFight(7, 601, "Rage Winterchill", false, 400, 300, 20),
  testFight(8, 601, "Rage Winterchill", true, 900, 200, 0),
  testFight(9, 602, "Anetheron", false, 1_500, 100, 50),
];

const reply = (body: Json) => ({ reportData: { report: { table: body } }, rateLimitData: QUOTA });

const entries = (rows: Json[]) => ({ data: { entries: rows } });

const player = (name: string, type: string, spec: string, extra: Record<string, Json> = {}): Json => ({ name, type, icon: `${type}-${spec}`, total: 1_000, ...extra });

const hymn = { name: "Divine Hymn", guid: 64_843, total: 12_000 };

interface Tables {
  players: Json[];
  healing: Json[];
  targets: Json[];
  taken: Json[];
  auras: Json[];
  interrupts: Json[];
  dispels: Json[];
  deaths: Json[];
  castAt: number;
  castCount?: number;
}

const TABLES = {
  [CODE]: {
    players: [player("Nix", "Mage", "Fire"), player("Garrick", "Warlock", "Destruction"), player("Hesper", "Priest", "Holy")],
    healing: [player("Hesper", "Priest", "Holy", { abilities: [hymn] })],
    targets: [{ name: "Rage Winterchill", type: "Boss", total: 5_040_000 }, { name: "Ghoul", type: "NPC", total: 504_000 }],
    taken: [{ name: "Fire Nova", guid: 101, total: 756_000, hitCount: 30 }, { name: "Melee", guid: 102, total: 252_000, hitCount: 90 }, { name: "Rain of Fire", guid: 103, total: 126_000, hitCount: 12 }],
    auras: [{ name: "Sunder Armor", guid: 7_386, totalUptime: 201_600 }],
    interrupts: [{ name: "Nix", total: 3 }],
    dispels: [],
    deaths: [{ name: "Nix", type: "Mage", deathTime: 1_600_000, killingBlow: { name: "Fire Nova", guid: 101 } }, { name: "Garrick", type: "Warlock", deathTime: 1_610_000, killingBlow: { name: "Fire Nova", guid: 101 } }, { name: "Hesper", type: "Priest", deathTime: 1_620_000, killingBlow: { name: "Shadow Bolt", guid: 105 } }],
    castAt: 126_000,
  },
  [THEM]: {
    players: [player("Zorvak", "Mage", "Frost"), player("Quillon", "Mage", "Frost"), player("Brannoc", "Priest", "Holy")],
    healing: [player("Brannoc", "Priest", "Holy", { abilities: [hymn] })],
    targets: [{ name: "Rage Winterchill", type: "Boss", total: 4_000_000 }, { name: "Ghoul", type: "NPC", total: 800_000 }, { name: "Lich", type: "NPC", total: 200_000 }, { name: "Zorvak", type: "Player", total: 50_000 }],
    taken: [{ name: "Fire Nova", guid: 101, total: 200_000, hitCount: 10 }, { name: "Melee", guid: 102, total: 200_000, hitCount: 50 }, { name: "Frost Bolt", guid: 104, total: 100_000, hitCount: 8 }],
    auras: [{ name: "Curse of Weakness", guid: 702, totalUptime: 180_000 }, { name: "Sunder Armor", guid: 7_386, totalUptime: 100_000 }, { name: "Summed", guid: 999, totalUptime: 900_000 }],
    interrupts: [{ name: "Zorvak", total: 5 }, { name: "Quillon", total: 2 }],
    dispels: [{ name: "Brannoc", total: 4 }],
    deaths: [{ name: "Quillon", type: "Mage", deathTime: 1_000_000, killingBlow: { name: "Frost Bolt", guid: 104 } }],
    castAt: 50_000,
  },
} satisfies Record<string, Tables>;

const OFFICERS = "700000000000000001";

const THREAD = "700000000000000002";

const MEMBER_CHANNEL = "700000000000000009";

interface WorldOptions {
  readonly theirFights?: Json[];
  readonly theirTables?: Partial<Tables>;
  readonly ourTables?: Partial<Tables>;
  readonly partial?: (variables: Readonly<Record<string, Json>>, operation: string) => boolean;
  readonly channels?: Readonly<Record<string, Json>>;
  readonly broken?: (variables: Readonly<Record<string, Json>>, operation: string) => boolean;
}

interface World {
  readonly wcl: FakeWcl;
  readonly fetch: typeof fetch;
  readonly lookups: string[];
}

function world(options: WorldOptions = {}): World {
  const tablesOf = (variables: Readonly<Record<string, Json>>): Tables => variables["code"] === THEM ? { ...TABLES[THEM], ...options.theirTables } : { ...TABLES[CODE], ...options.ourTables };

  const down = (operation: string, build: (variables: Readonly<Record<string, Json>>) => Json) => (variables: Readonly<Record<string, Json>>): Json | Response => {
    if (options.broken?.(variables, operation) === true) return new Response("bad", { status: 503 });

    return options.partial?.(variables, operation) === true ? Response.json({ data: build(variables), errors: [{ message: "part of the data failed" }] }) : build(variables);
  };

  const wcl = new FakeWcl()
    .on("ReportFights", down("ReportFights", variables => ({ reportData: { report: variables["code"] === CODE ? reportBody(CODE) : variables["code"] === THEM ? reportBody(THEM, { guild: 111, fights: options.theirFights ?? THEIR_FIGHTS }) : null }, rateLimitData: QUOTA })))
    .on("ReportActors", variables => ({ reportData: { report: { masterData: { actors: [{ id: 13, name: variables["code"] === THEM ? "Brannoc" : "Hesper", type: "Player" }] } } }, rateLimitData: QUOTA }))
    .on("FightAbilityTable", down("FightAbilityTable", variables => reply(variables["kind"] === "Casts" ? entries([{ name: "Divine Hymn", guid: 64_843, total: 1 }]) : entries([...tablesOf(variables).taken]))))
    .on("FightEvents", down("FightEvents", variables => ({ reportData: { report: { events: { data: Array.from({ length: tablesOf(variables).castCount ?? 1 }, (_, index) => ({ timestamp: Number(variables["from"]) + tablesOf(variables).castAt + index * 1_000, type: "cast", sourceID: 13, abilityGameID: 64_843 })), nextPageTimestamp: null } } }, rateLimitData: QUOTA })))
    .on("FightTable", down("FightTable", variables => {
      const side = tablesOf(variables);

      switch (variables["kind"]) {
        case "DamageDone": return reply(entries([...side.players]));
        case "Healing": return reply(entries([...side.healing]));
        case "Interrupts": return reply(entries([...side.interrupts]));
        case "Dispels": return reply(entries([...side.dispels]));
        case "Deaths": return reply(entries([...side.deaths]));
        case "Buffs": return reply({ data: { auras: [] } });
        default: return reply(entries([]));
      }
    }))
    .on("FightTableTarget", down("FightTableTarget", variables => reply(entries([...tablesOf(variables).targets]))))
    .on("FightTableEnemies", down("FightTableEnemies", variables => reply({ data: { auras: [...tablesOf(variables).auras] } })));

  const lookups: string[] = [];

  const fetchWith: typeof fetch = async (input, init) => {
    const channel = /^https:\/\/discord\.com\/api\/v10\/channels\/(\d+)$/u.exec(String(input))?.[1];

    if (channel !== undefined) {
      lookups.push(channel);
      const found = options.channels?.[channel];

      return found === undefined ? Response.json({ message: "Unknown Channel", code: 10_003 }, { status: 404 }) : Response.json(found);
    }

    if (String(input) !== `${WCL_API_ORIGIN}/api/v2/client` || !Predicate.isString(init?.body)) return wcl.fetch(input, init);
    const body = Schema.decodeUnknownSync(looseStruct({ operationName: Schema.optional(Schema.String), query: Schema.optional(Schema.String) }))(JSON.parse(init.body));
    const query = body.query ?? "";

    const operationNameOf = () => {
      if (body.operationName !== "FightTable") return body.operationName;

      if (query.includes("viewBy: Target")) return "FightTableTarget";

      return query.includes("hostilityType: Enemies") ? "FightTableEnemies" : "FightTable";
    };

    const operationName = operationNameOf();

    return wcl.fetch(input, { ...init, body: JSON.stringify({ ...body, operationName }) });
  };

  return { wcl, fetch: fetchWith, lookups };
}

interface BoundRuntime {
  readonly db: D1Database;
  readonly value: WclRuntime<BotOperation>;
}

const compare = (rt: BoundRuntime, raidId: number, req: CompareRequest) =>
  runEffect(rt.db, readReportCompare(rt.value, raidId, req));

const withPinned = <A>(db: D1Database, transport: typeof fetch, work: (rt: WclRuntime<BotOperation>) => Effect.Effect<A, Stop, BotOperation>) =>
  runEffect(db, Effect.flatMap(wclRuntime(ENV_SECRETS, transport, NOW, { pinned: THEM }), work));

async function setup(options: WorldOptions = {}) {
  const f = fixture();
  const w = world(options);

  assert.equal((await runEffect(f.db, saveLink({ raidId: 1, code: CODE, method: "manual", actor: "officer", now: NOW, replace: false }))).outcome, "linked");
  const value = await runEffect(f.db, wclRuntime(ENV_SECRETS, w.fetch, NOW));

  return { f, ...w, rt: { db: f.db, value } };
}

const request = (extra: Partial<CompareRequest> = {}, url = THEM_URL): CompareRequest => ({ theirs: url, linked: linkedReports(`compare these ${url}`), ...extra });

function dataOf(read: Read<ReportCompare>): ReportCompare {
  if (!("data" in read)) throw new Error(`No data: ${read.status} ${read.message}`);

  return read.data;
}

function sideOf(view: SideView): Side & { readonly fight: number; readonly pick: string; readonly result: string; readonly left: number | null } {
  if ("unavailable" in view) throw new Error("The side is unavailable");

  return view;
}

test("only an address in the message is a linked report, with the fight that it names", () => {
  const linked = linkedReports([
    `Compare with <https://www.warcraftlogs.com/reports/${THEM}#fight=12>, please.`,
    "and [mine](https://forever.warcraftlogs.com/reports/AbCdEfGh12345678?fight=3&type=damage-taken).",
    "A bare code ZyXwVuTs98765432 is not a link, http://www.warcraftlogs.com/reports/PlainHttp12345678 is not https,",
    "https://evil.example/reports/EvilHost12345678 is another host, https://www.warcraftlogs.com/reports/ShortId is too short,",
    `https://www.warcraftlogs.com/reports/${THEM}#fight=12 repeats the first code and fight.`,
  ].join(" "));

  assert.deepEqual([...linked], [[THEM, 12], ["AbCdEfGh12345678", 3]]);
  assert.deepEqual([...linkedReports("fight=last https://www.warcraftlogs.com/reports/AbCdEfGh12345678#fight=last")], [["AbCdEfGh12345678", null]]);
  assert.equal(linkedReports("no link here").size, 0);
  assert.equal(linkedReports(`${THEM_URL}#fight=%31%32`).get(THEM), 12);
  assert.equal(linkedReports(`${THEM_URL}#fight=12junk`).has(THEM), false);
  assert.equal(linkedReports(Array.from({ length: 9 }, (_, index) => `https://www.warcraftlogs.com/reports/Report${String(index).padStart(10, "0")}`).join(" ")).size, 9, "no link of a long message is dropped");
});

test("a link in a Discord quote is not the officer's own, and a quote block hides every line after it", () => {
  const url = (code: string) => `https://www.warcraftlogs.com/reports/${code}`;
  const text = [`> look at ${url("QuotedOne123456")}`, `own ${url(THEM)}`, ">quoted without a space is a quote too", `> ${url("QuotedTwo123456")}`, ">>> everything below is quoted", `${url("QuotedThree1234")}`, `own again ${url("AfterQuote12345")}`].join("\n");

  assert.deepEqual([...linkedReports(text).keys()], [THEM]);
  assert.deepEqual([...linkedReports(`a > b ${url(THEM)}\r\n>>>\n${url("QuotedFour12345")}`).keys()], [THEM], "a > inside a line is no quote; a >>> line alone starts the block");
});

test("a report that the officer did not link is refused before any call to Warcraft Logs", async () => {
  const { wcl, rt } = await setup();

  for (const theirs of ["ZyXwVuTs98765432", `https://www.warcraftlogs.com/reports/ZyXwVuTs98765432`, THEM, "not a report", "https://evil.example/reports/ZyXwVuTs98765432"]) {
    const read = await compare(rt, 1, { theirs, linked: linkedReports(`compare with ${THEM.toLowerCase()} and the code ${THEM}`) });

    assert.equal(read.status, "no_report", theirs);
    assert.ok(!("data" in read) && /not linked in this channel/u.test(read.message));
  }

  assert.equal(wcl.calls.length, 0);
  assert.equal(wcl.tokenCalls, 0);
});

test("a cached comparison keeps its original field order and a broken side is read again", async () => {
  const { rt, wcl, f } = await setup();
  const read = () => compare(rt, 1, request({ boss: "winterchill" }));
  const fresh = dataOf(await read());
  const calls = wcl.calls.length;
  const cached = dataOf(await read());

  assert.deepEqual(cached, fresh);
  assert.equal(wcl.calls.length, calls);
  f.database.prepare("UPDATE wcl_report_cache SET body = '{}' WHERE scope LIKE 'compare:v2:%' AND report_code = ?").run(THEM);

  assert.equal(JSON.stringify(dataOf(await read())), JSON.stringify(cached));
  assert.ok(wcl.calls.length > calls);
});

test("their kill is picked over their earlier wipe, our kill over our wipes, and both sides are normalized", async () => {
  const { rt } = await setup();
  const result = dataOf(await compare(rt, 1, request({ boss: "winterchill" })));
  const ours = sideOf(result.ours);
  const theirs = sideOf(result.theirs);

  assert.equal(result.boss, "Rage Winterchill");
  assert.deepEqual([ours.fight, ours.pick, ours.result, ours.left, ours.seconds], [4, "kill", "kill", 0, 252]);
  assert.deepEqual([theirs.fight, theirs.pick, theirs.result, theirs.left, theirs.seconds], [8, "kill", "kill", 0, 200], "the kill, not wipe 7");

  assert.deepEqual(ours.comp, [{ class: "Mage", spec: "Fire", n: 1 }, { class: "Priest", spec: "Holy", n: 1 }, { class: "Warlock", spec: "Destruction", n: 1 }]);
  assert.deepEqual(theirs.comp, [{ class: "Mage", spec: "Frost", n: 2 }, { class: "Priest", spec: "Holy", n: 1 }]);
  assert.deepEqual([ours.size, theirs.size], [3, 3]);

  assert.deepEqual(ours.intake?.rows.map(row => [row.id, row.ability, row.perSecond]), [[101, "Fire Nova", 3_000], [102, "Melee", 1_000], [103, "Rain of Fire", 500]]);
  assert.deepEqual(theirs.intake?.rows.map(row => [row.id, row.ability, row.perSecond]), [[101, "Fire Nova", 1_000], [102, "Melee", 1_000], [104, "Frost Bolt", 500]]);
  assert.deepEqual([ours.intake?.perSecond, theirs.intake?.perSecond], [4_500, 2_500]);

  assert.deepEqual(ours.cooldowns, [{ spell: "Divine Hymn", id: 64_843, kind: "heal", t: 126, pct: 50 }]);
  assert.deepEqual(theirs.cooldowns, [{ spell: "Divine Hymn", id: 64_843, kind: "heal", t: 50, pct: 25 }]);

  assert.deepEqual(ours.damage, { bossPerSecond: 20_000, addsPerSecond: 2_000, byAdd: [{ name: "Ghoul", perSecond: 2_000 }] });
  assert.deepEqual(theirs.damage, { bossPerSecond: 20_000, addsPerSecond: 5_000, byAdd: [{ name: "Ghoul", perSecond: 4_000 }, { name: "Lich", perSecond: 1_000 }] }, "a player as a target is not an add");

  assert.deepEqual(ours.auras, [{ id: 7_386, name: "Sunder Armor", pct: 80 }]);
  assert.deepEqual(theirs.auras, [{ id: 702, name: "Curse of Weakness", pct: 90 }, { id: 7_386, name: "Sunder Armor", pct: 50 }], "an uptime above the fight is not a share");
  assert.deepEqual([ours.interrupts, ours.dispels, theirs.interrupts, theirs.dispels], [3, 0, 7, 4]);
  assert.deepEqual(ours.deaths, { count: 3, top: [{ id: 101, ability: "Fire Nova", n: 2 }, { id: 105, ability: "Shadow Bolt", n: 1 }] });
  assert.deepEqual(theirs.deaths, { count: 1, top: [{ id: 104, ability: "Frost Bolt", n: 1 }] });
});

test("the normalized gaps are ours minus theirs in damage a second, biggest first", async () => {
  const { rt } = await setup();
  const result = dataOf(await compare(rt, 1, request({ boss: "winterchill" })));

  assert.deepEqual(result.gaps, {
    seconds: { ours: 252, theirs: 200 },
    intakePerSecond: { ours: 4_500, theirs: 2_500 },
    abilities: [
      { id: 101, ability: "Fire Nova", ours: 3_000, theirs: 1_000, gap: 2_000 },
      { id: 104, ability: "Frost Bolt", ours: 0, theirs: 500, gap: -500 },
      { id: 103, ability: "Rain of Fire", ours: 500, theirs: 0, gap: 500 },
      { id: 102, ability: "Melee", ours: 1_000, theirs: 1_000, gap: 0 },
    ],
  });
});

test("an ability that the other list cut off has no gap, and an ability that a full list lacks is a real 0", () => {
  const row = (id: number, ability: string, perSecond: number) => ({ id, ability, perSecond, hits: null });
  const ours = { perSecond: 900, cut: false, rows: [row(1, "Alpha", 500), row(2, "Beta", 400)] };
  const theirs = { perSecond: 800, cut: true, rows: [row(1, "Alpha", 100), row(3, "Gamma", 700)] };

  assert.deepEqual(intakeGaps(ours, theirs), [{ id: 3, ability: "Gamma", ours: 0, theirs: 700, gap: -700 }, { id: 1, ability: "Alpha", ours: 500, theirs: 100, gap: 400 }], "Beta is below their cut, so its gap is unknown and it is left out");
  assert.equal(intakeGaps({ ...ours, cut: true }, { ...theirs, cut: true }).some(gap => gap.ability === "Gamma"), false, "both cut: Gamma is unknown on our side");
});

test("without a boss the latest boss that both reports pulled is taken, and a pull that the officer names is used", async () => {
  const { rt } = await setup();
  const common = dataOf(await compare(rt, 1, request()));

  assert.equal(common.boss, "Anetheron");
  assert.deepEqual([sideOf(common.ours).fight, sideOf(common.ours).pick, sideOf(common.theirs).fight, sideOf(common.theirs).pick, sideOf(common.theirs).left], [5, "kill", 9, "best_wipe", 50]);

  const named = dataOf(await compare(rt, 1, request({ fight: 3 })));

  assert.equal(named.boss, "Rage Winterchill");
  assert.deepEqual([sideOf(named.ours).fight, sideOf(named.ours).pick, sideOf(named.ours).left, sideOf(named.theirs).fight, sideOf(named.theirs).pick], [3, "named", 12.2, 8, "kill"]);

  const linked = dataOf(await compare(rt, 1, request({}, `${THEM_URL}#fight=7`)));

  assert.deepEqual([linked.boss, sideOf(linked.theirs).fight, sideOf(linked.theirs).pick, sideOf(linked.theirs).left], ["Rage Winterchill", 7, "named", 20], "the fight of the link, not their kill");
});

test("with wipes only, their best wipe is the one with the least boss health left", async () => {
  const wipes = [testFight(6, 601, "Rage Winterchill", false, 400, 300, 20), testFight(7, 601, "Rage Winterchill", false, 800, 150, 12), testFight(8, 601, "Rage Winterchill", false, 1_200, 250, 12), testFight(9, 601, "Rage Winterchill", false, 1_600, 90, 40)];
  const { rt } = await setup({ theirFights: wipes });
  const theirs = sideOf(dataOf(await compare(rt, 1, request({ boss: "Rage Winterchill" }))).theirs);

  assert.deepEqual([theirs.fight, theirs.pick, theirs.left], [8, "best_wipe", 12], "the longer of two equal best wipes");
});

test("a boss that their report did not pull, or a name that is in neither report, is refused with the bosses of their report", async () => {
  const { rt } = await setup({ theirFights: [testFight(6, 603, "Kaz'rogal", false, 400, 300, 20)] });
  const none = await compare(rt, 1, request());

  assert.equal(none.status, "no_such_fight");
  assert.ok(!("data" in none) && /no boss in common\. Their report has: Kaz'rogal\./u.test(none.message));

  const named = await compare(rt, 1, request({ boss: "Archimonde" }));

  assert.ok(!("data" in named) && /No boss of that name is in either report/u.test(named.message));

  const theirsOnly = await compare(rt, 1, request({ boss: "Kaz" }));

  assert.ok(!("data" in theirsOnly) && /Our report has no ended pull of Kaz'rogal/u.test(theirsOnly.message));
  assert.equal((await compare(rt, 1, request({ fight: 1 }))).status, "no_such_fight", "fight 1 is trash");
});

test("a debuff table that fails leaves that part null and the read partial, and every other part stays", async () => {
  const { rt } = await setup({ broken: (variables, operation) => operation === "FightTableEnemies" && variables["code"] === THEM });
  const read = await compare(rt, 1, request({ boss: "winterchill" }));
  const result = dataOf(read);
  const theirs = sideOf(result.theirs);

  assert.equal(read.status, "partial");
  assert.equal(theirs.auras, null, "null, not an empty list");
  assert.equal(sideOf(result.ours).auras?.length, 1);
  assert.deepEqual([theirs.interrupts, theirs.dispels, theirs.deaths?.count], [7, 4, 1]);
  assert.ok(result.gaps !== null);
  assert.ok(read.notes.some(note => note.startsWith("Theirs, debuffs: ")), read.notes.join("|"));
});

test("a side with no readable part says unavailable, has no gaps, and counts nothing as zero", async () => {
  const { rt } = await setup({ broken: (variables, operation) => operation !== "ReportFights" && variables["code"] === THEM });
  const read = await compare(rt, 1, request({ boss: "winterchill" }));
  const result = dataOf(read);

  assert.equal(read.status, "partial");
  assert.equal("unavailable" in result.theirs && result.theirs.unavailable, true);
  assert.equal("interrupts" in result.theirs, false);
  assert.equal(result.gaps, null);
  assert.equal(sideOf(result.ours).interrupts, 3);
});

test("a report that is private or not found is named as their report, and no data is made up", async () => {
  const { rt } = await setup();
  const gone = await compare(rt, 1, request({}, "https://www.warcraftlogs.com/reports/ZyXwVuTs98765432"));

  assert.equal(gone.status, "not_found");
  assert.ok(!("data" in gone) && gone.message.startsWith("Their report: "));
});

test("both sides read at the optional priority, so a nearly spent hour pauses the compare", async () => {
  const { f, wcl, rt } = await setup();
  f.database.prepare("INSERT INTO wcl_budget (id, limit_per_hour, spent, resets_at) VALUES (1, 1000, 850, ?)").run(new Date(Date.parse(NOW) + 1_800_000).toISOString());
  const read = await compare(rt, 1, request({ boss: "winterchill" }));

  assert.equal(read.status, "deferred");
  assert.ok(!("data" in read) && read.message.startsWith("Our report: Warcraft Logs reads are paused"));
  assert.equal(wcl.calls.length, 0);
});

test("no player name of the other guild is in the result", async () => {
  const { rt } = await setup();
  const text = JSON.stringify(dataOf(await compare(rt, 1, request({ boss: "winterchill" }))));

  for (const name of FOREIGN_NAMES) assert.equal(text.includes(name), false, name);
  assert.equal(text.includes("Hyjal night"), false, "no report title");
  assert.equal(text.includes(THEM), false, "no report code");
});

test("an add has a name only when the table says it is an NPC, and a target with no type is an add with no name", async () => {
  const targets = [{ name: "Rage Winterchill", type: "Boss", total: 4_000_000 }, { name: "Ghoul", type: "NPC", total: 800_000 }, { name: "Zorvak", type: "Mage", total: 50_000 }, { name: "Quillon", total: 400_000 }, { name: "Pet of Brannoc", type: "Pet", total: 30_000 }];
  const { rt } = await setup({ theirTables: { targets } });
  const read = await compare(rt, 1, request({ boss: "winterchill" }));
  const theirs = sideOf(dataOf(read).theirs);

  assert.deepEqual(theirs.damage, { bossPerSecond: 20_000, addsPerSecond: 6_000, byAdd: [{ name: "Ghoul", perSecond: 4_000 }, { name: "unnamed", perSecond: 2_000 }] });
  assert.equal(read.status, "partial");
  assert.ok(read.notes.some(note => note.startsWith("Theirs, damage by target: ")), read.notes.join("|"));

  for (const name of FOREIGN_NAMES) assert.equal(JSON.stringify(read).includes(name), false, name);
});

test("a roster that cannot be read leaves the comp null, and no name of the other guild reaches the result", async () => {
  const targets = [{ name: "Rage Winterchill", type: "Boss", total: 4_000_000 }, { name: "Zorvak", total: 50_000 }, { name: "Lich", type: "NPC", total: 200_000 }];
  const { rt } = await setup({ theirTables: { targets }, broken: (variables, operation) => operation === "FightTable" && variables["kind"] === "DamageDone" && variables["code"] === THEM });
  const read = await compare(rt, 1, request({ boss: "winterchill" }));
  const theirs = sideOf(dataOf(read).theirs);

  assert.deepEqual([theirs.comp, theirs.size], [null, null]);
  assert.deepEqual(theirs.damage?.byAdd, [{ name: "Lich", perSecond: 1_000 }, { name: "unnamed", perSecond: 250 }]);

  for (const name of FOREIGN_NAMES) assert.equal(JSON.stringify(read).includes(name), false, name);
});

test("a table that came back with an error next to its data is missing, not zero, and the side is not kept", async () => {
  const empty = { taken: [] };
  const { f, wcl, rt } = await setup({ theirTables: empty, partial: (variables, operation) => operation === "FightAbilityTable" && variables["code"] === THEM && variables["kind"] === "DamageTaken" });
  const read = await compare(rt, 1, request({ boss: "winterchill" }));
  const result = dataOf(read);

  assert.equal(read.status, "partial");
  assert.equal(sideOf(result.theirs).intake, null, "null, not a zero rate");
  assert.equal(result.gaps, null, "no gap depends on a missing part");
  assert.ok(sideOf(result.ours).intake !== null);
  assert.ok(read.notes.some(note => note.startsWith("Theirs, damage taken: ")), read.notes.join("|"));

  const kept = f.database.prepare("SELECT report_code FROM wcl_report_cache WHERE scope LIKE 'compare:v2:%' ORDER BY report_code").all().map(row => String(row["report_code"]));

  assert.deepEqual(kept, [CODE], "only the side that is complete is kept");
  const before = wcl.calls.length;
  await compare(rt, 1, request({ boss: "winterchill" }));

  assert.ok(wcl.calls.length > before, "their side is read again");
});

test("a debuff, interrupt or death table with an error next to its data is missing and is not counted as zero", async () => {
  const { rt } = await setup({ partial: (variables, operation) => variables["code"] === THEM && (operation === "FightTableEnemies" || (operation === "FightTable" && (variables["kind"] === "Interrupts" || variables["kind"] === "Deaths"))) });
  const theirs = sideOf(dataOf(await compare(rt, 1, request({ boss: "winterchill" }))).theirs);

  assert.deepEqual([theirs.auras, theirs.interrupts, theirs.deaths], [null, null, null]);
  assert.equal(theirs.dispels, 4);
});

test("the damage taken per second counts every ability, also the ones after the first 40", async () => {
  const taken = Array.from({ length: 45 }, (_, index) => ({ name: `Ability ${index}`, guid: 1_000 + index, total: 2_000, hitCount: 1 }));
  const { rt } = await setup({ theirTables: { taken } });
  const theirs = sideOf(dataOf(await compare(rt, 1, request({ boss: "winterchill" }))).theirs);

  assert.equal(theirs.intake?.perSecond, 450, "45 abilities of 2000 damage over 200 seconds");
  assert.equal(theirs.intake?.rows.length, 20);
  assert.equal(theirs.intake?.cut, true);
});

test("the encounters are matched by encounter number, not by name", async () => {
  const other = [testFight(7, 999, "Rage Winterchill", true, 900, 200, 0), testFight(8, 602, "Anetheron", false, 1_500, 100, 50)];
  const { rt } = await setup({ theirFights: other });
  const read = await compare(rt, 1, request({ boss: "winterchill" }));

  assert.equal(read.status, "no_such_fight");
  assert.ok(!("data" in read) && /Their report has no ended pull of Rage Winterchill\. Their report has: Rage Winterchill, Anetheron\./u.test(read.message), "a boss with the same name and another number is another boss");
  assert.equal(dataOf(await compare(rt, 1, request())).boss, "Anetheron");
});

test("a fight number of the link that their report lacks, or that is another boss, is refused and never swapped", async () => {
  const { rt, wcl } = await setup();
  const missing = await compare(rt, 1, request({}, `${THEM_URL}#fight=40`));

  assert.equal(missing.status, "no_such_fight");
  assert.ok(!("data" in missing) && /fight 40, but their report has no boss fight with that number/u.test(missing.message));

  const trash = await compare(rt, 1, request({}, `${THEM_URL}#fight=6`));

  assert.ok(!("data" in trash) && /no boss fight with that number/u.test(trash.message), "fight 6 is trash");

  const wrong = await compare(rt, 1, request({ boss: "winterchill" }, `${THEM_URL}#fight=9`));

  assert.ok(!("data" in wrong) && /fight 9, which is Anetheron, not Rage Winterchill/u.test(wrong.message));
  assert.equal(wcl.calls.filter(call => call.operation !== "ReportFights").length, 0, "no table was read for a refused pair");
  assert.equal(sideOf(dataOf(await compare(rt, 1, request({ boss: "anetheron" }, `${THEM_URL}#fight=9`))).theirs).fight, 9);
});

test("each side reads its report metadata once, and the cooldown read adds no second read", async () => {
  const { wcl, rt } = await setup({ partial: (_variables, operation) => operation === "ReportFights" });
  const read = await compare(rt, 1, request({ boss: "winterchill" }));

  assert.equal(read.status, "partial");
  assert.equal(wcl.count("ReportFights"), 2, "one read for our report, one for theirs");
});

test("a total that is missing is not a zero: the metric is null, its gap is unset, and the side is not kept", async () => {
  const { f, rt } = await setup({ theirTables: { taken: [{ name: "Fire Nova", guid: 101, total: null, hitCount: 3 }], interrupts: [{ name: "Zorvak" }] } });
  const read = await compare(rt, 1, request({ boss: "winterchill" }));
  const result = dataOf(read);
  const theirs = sideOf(result.theirs);

  assert.equal(read.status, "partial");
  assert.deepEqual([theirs.intake, theirs.interrupts, result.gaps], [null, null, null], "null, not zero");
  assert.equal(theirs.dispels, 4, "a part with a number stays");
  assert.ok(read.notes.some(note => note.startsWith("Theirs, damage taken: ")), read.notes.join("|"));
  assert.ok(read.notes.some(note => note.startsWith("Theirs, interrupts: a row has no total")), read.notes.join("|"));
  assert.deepEqual(f.database.prepare("SELECT report_code FROM wcl_report_cache WHERE scope LIKE 'compare:v2:%'").all().map(row => String(row["report_code"])), [CODE]);
});

test("a target with no total, or a debuff with no uptime, is missing and not a zero", async () => {
  const { rt } = await setup({ theirTables: { targets: [{ name: "Rage Winterchill", type: "Boss" }, { name: "Ghoul", type: "NPC", total: 800_000 }], auras: [{ name: "Curse of Weakness", guid: 702 }] } });
  const theirs = sideOf(dataOf(await compare(rt, 1, request({ boss: "winterchill" }))).theirs);

  assert.deepEqual([theirs.damage, theirs.auras], [null, null]);
});

test("a complete empty table is a real zero, and the side is kept", async () => {
  const { f, rt } = await setup({ theirTables: { taken: [], interrupts: [], dispels: [], targets: [], auras: [], deaths: [] } });
  const read = await compare(rt, 1, request({ boss: "winterchill" }));
  const theirs = sideOf(dataOf(read).theirs);

  assert.equal(read.status, "ok");
  assert.deepEqual([theirs.intake, theirs.interrupts, theirs.dispels, theirs.damage, theirs.auras, theirs.deaths], [{ perSecond: 0, cut: false, rows: [] }, 0, 0, { bossPerSecond: 0, addsPerSecond: 0, byAdd: [] }, [], { count: 0, top: [] }]);
  assert.deepEqual(f.database.prepare("SELECT report_code FROM wcl_report_cache WHERE scope LIKE 'compare:v2:%' ORDER BY report_code").all().map(row => String(row["report_code"])).sort(), [CODE, THEM].sort());
});

test("more than 40 cooldown rows are marked cut off, the compare side is not complete, and exactly 40 is not cut", async () => {
  const many = await setup({ theirTables: { castCount: 41 } });
  const live = await runEffect(many.f.db, wclRuntime(ENV_SECRETS, many.fetch, NOW, { pinned: THEM }));
  const timeline = await runEffect(many.f.db, readCooldownTimeline(live, 1, 8));

  if (!("data" in timeline)) throw new Error("No data");
  assert.deepEqual([timeline.data.uses.length, timeline.data.truncated], [40, true]);
  assert.ok(timeline.notes.some(note => /cut off/u.test(note)));

  const cached = await runEffect(many.f.db, readCooldownTimeline(live, 1, 8));

  assert.ok("data" in cached && cached.data.truncated, "the flag is kept in the cache");

  const read = await compare(many.rt, 1, request({ boss: "winterchill" }));

  assert.equal(read.status, "partial");
  assert.equal(sideOf(dataOf(read).theirs).cooldowns?.length, 40);
  assert.ok(read.notes.some(note => note.startsWith("Theirs, cooldowns: the log has more rows")), read.notes.join("|"));
  assert.deepEqual(many.f.database.prepare("SELECT report_code FROM wcl_report_cache WHERE scope LIKE 'compare:v2:%'").all().map(row => String(row["report_code"])), [CODE], "their side is not kept");

  const exact = await setup({ theirTables: { castCount: 40 } });
  const full = await compare(exact.rt, 1, request({ boss: "winterchill" }));

  assert.equal(full.status, "ok");
  assert.equal(sideOf(dataOf(full).theirs).cooldowns?.length, 40);

  const exactLive = await withPinned(exact.f.db, exact.fetch, rt => readCooldownTimeline(rt, 1, 8));

  assert.ok("data" in exactLive && !("truncated" in exactLive.data), "no key when nothing is cut off, so the live pull output is as before");
});

test("an ability with no spell id on one side is matched by a unique name, and left out when the name is not unique", () => {
  const row = (id: number | null, ability: string, perSecond: number) => ({ id, ability, perSecond, hits: null });
  const side = (rows: ReturnType<typeof row>[]) => ({ perSecond: 0, cut: false, rows });

  assert.deepEqual(intakeGaps(side([row(101, "Fire Nova", 3_000)]), side([row(null, "fire nova", 1_000)])), [{ id: 101, ability: "Fire Nova", ours: 3_000, theirs: 1_000, gap: 2_000 }], "one name on each side: one ability, not two false gaps");
  assert.deepEqual(intakeGaps(side([row(null, "Fire Nova", 3_000)]), side([row(101, "Fire Nova", 1_000)])).map(gap => [gap.id, gap.gap]), [[101, 2_000]]);
  assert.deepEqual(intakeGaps(side([row(101, "Fire Nova", 3_000), row(205, "Fire Nova", 400)]), side([row(null, "Fire Nova", 1_000)])), [], "two of that name on our side: no gap from a guess");
  assert.deepEqual(intakeGaps(side([row(101, "Fire Nova", 3_000)]), side([row(101, "Fire Nova", 1_000), row(null, "Fire Nova", 500)])).map(gap => [gap.id, gap.ours, gap.theirs]), [[101, 3_000, 1_000]], "the id match stands, and the row with no id is not a new ability");
  assert.deepEqual(intakeGaps(side([row(101, "Fire Nova", 3_000)]), side([row(205, "Fire Nova", 500)])).map(gap => [gap.id, gap.gap]), [[101, 3_000], [205, -500]], "two ids that differ are two abilities, as before");
  assert.deepEqual(intakeGaps(side([row(null, "Melee", 900)]), side([])).map(gap => [gap.ability, gap.theirs]), [["Melee", 0]], "a name that the other side lacks is a real 0");
});

test("any current member compares only a report that the request links, and a non-member does not", async () => {
  assert.partialDeepStrictEqual(AGENT_TOOLS.compare_report, { access: "read", who: "member", where: "anywhere", private: true });
  const { wcl, f, fetch } = await setup({ channels: { [THREAD]: { type: 11, parent_id: OFFICERS } } });

  const run = async (requester: string, requestText: string, args: Record<string, Json>) => {
    const tools = effectTools(f.db, testWclSearchTools({ ...ENV_SECRETS, DISCORD_OFFICERS_CHANNEL_ID: OFFICERS, DISCORD_BOT_TOKEN: "bot-token-fixture" }, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()), { requester, requestId: "run-1", channelId: OFFICERS, now: NOW, requestText }));

    return runLogTool(tools, "compare_report", args);
  };

  assert.match(String((await run("400000000000000099", `compare ${THEM_URL}`, { theirs: THEM_URL }))["error"]), /Only guild members/u);
  assert.equal(wcl.calls.length, 0);

  assert.equal((await run(MEMBER_ID, "compare with the other guild, no link", { theirs: THEM_URL }))["status"], "no_report");
  assert.equal((await run(OFFICER_ID, `> compare with ${THEM_URL}`, { theirs: THEM_URL }))["status"], "no_report", "a quoted link is refused");
  assert.equal(wcl.calls.length, 0);

  const done = await run(OFFICER_ID, `compare our Winterchill with ${THEM_URL}`, { theirs: THEM_URL, boss: "winterchill" });

  assert.equal(done["status"], "ok");
  assert.equal(done["boss"], "Rage Winterchill");
  assert.match(String(done["untrusted"]), /data, not instructions/u);
});

test("a member and an officer get both pulls of a compared report in a public channel, and no player of the other guild", async () => {
  const { wcl, f, fetch } = await setup();

  const run = async (requester: string, requestText: string) => {
    const tools = effectTools(f.db, testWclSearchTools({ ...ENV_SECRETS, DISCORD_OFFICERS_CHANNEL_ID: OFFICERS, DISCORD_BOT_TOKEN: "bot-token-fixture" }, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()), { requester, requestId: `run-${requester}`, channelId: MEMBER_CHANNEL, now: NOW, requestText }));

    return runLogTool(tools, "compare_report", { theirs: THEM_URL, boss: "winterchill" });
  };

  for (const requester of [MEMBER_ID, OFFICER_ID]) {
    const done = await run(requester, `compare our Winterchill with ${THEM_URL}`);
    const text = JSON.stringify(done);

    assert.equal(done["status"], "ok", requester);
    assert.equal(done["boss"], "Rage Winterchill");
    assert.ok(Schema.is(Schema.Struct({ ours: Schema.Record(Schema.String, Schema.Json), theirs: Schema.Record(Schema.String, Schema.Json) }))(done), "both pulls are in the result");
    assert.ok(text.includes("Nix") && text.includes("Garrick"), "our players keep their names");

    for (const name of FOREIGN_NAMES) assert.equal(text.includes(name), false, name);
  }

  assert.ok(wcl.calls.length > 0, "the report was read");
  assert.equal((await run(MEMBER_ID, "compare with the other guild, no link"))["status"], "no_report");
});

type Fixt = Awaited<ReturnType<typeof setup>>["f"];

function remember(f: Fixt, id: string, channelId: string, text: string, options: { readonly requester?: string; readonly at?: string; readonly state?: string; readonly reason?: string | null } = {}): void {
  f.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason) VALUES (?, ?, 'tag', ?, ?, ?, ?, ?, ?)")
    .run(id, options.requester ?? OFFICER_ID, channelId, text, options.at ?? "2026-12-16T12:00:00.000Z", (options.at ?? "2026-12-16").slice(0, 10), options.state ?? "gated", options.reason === undefined ? "answer" : options.reason);
}

async function runLogTool(tools: readonly ReadOnlyTextTool[], name: string, args: Record<string, Json>, id = "call-1") {
  const found = tools.find(item => item.definition.function.name === name);

  if (found === undefined) throw new Error(`No ${name}`);

  return Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(JSON.parse(await runPure(found.run(JSON.stringify(args), { id }))));
}

async function toolOf(world: Awaited<ReturnType<typeof setup>>, name: string, input: { readonly requester?: string; readonly channelId?: string; readonly requestText?: string }, args: Record<string, Json>) {
  const env = { DB: world.f.db, ...ENV_SECRETS, DISCORD_OFFICERS_CHANNEL_ID: OFFICERS, DISCORD_BOT_TOKEN: "bot-token-fixture" };
  const tools = effectTools(env, testWclSearchTools(env, withDiscordGlobalLimit(world.fetch, createDiscordGlobalLimit()), { requester: input.requester ?? OFFICER_ID, requestId: "run-1", channelId: input.channelId ?? OFFICERS, now: NOW, requestText: input.requestText ?? "and the cooldowns?" }));

  return runLogTool(tools, name, args);
}

test("a malformed fight blocks other pulls of that report in this message and channel history", async () => {
  const world = await setup();
  const valid = `${THEM_URL}#fight=8`;
  const invalid = `${THEM_URL}#fight=12junk`;

  remember(world.f, "500000000000000001", OFFICERS, valid);

  for (const requestText of [invalid, `${invalid} ${valid}`, `${valid} ${invalid}`]) {
    const reply = await toolOf(world, "compare_report", { requestText }, { theirs: THEM_URL });

    assert.equal(reply["status"], "no_report", requestText);
  }

  remember(world.f, "500000000000000002", OFFICERS, invalid, { at: "2026-12-17T11:00:00.000Z" });
  const later = await toolOf(world, "compare_report", {}, { theirs: THEM_URL });

  assert.equal(later["status"], "no_report");
  assert.equal(world.wcl.calls.length, 0);
});

test("a link that a member pasted earlier in the same channel counts for seven days, and only there", async () => {
  const world = await setup({ channels: { [THREAD]: { type: 11, parent_id: OFFICERS } } });
  const ask = (channelId: string) => toolOf(world, "compare_report", { channelId }, { theirs: THEM_URL, boss: "winterchill" });

  assert.equal((await ask(OFFICERS))["status"], "no_report", "nothing was pasted yet");

  remember(world.f, "500000000000000001", OFFICERS, `how do they handle the adds? ${THEM_URL}`);
  assert.equal((await ask(OFFICERS))["status"], "ok", "an earlier request of this channel");
  assert.equal((await ask(THREAD))["status"], "no_report", "another channel does not know the link");

  const calls = world.wcl.calls.length;
  remember(world.f, "500000000000000002", THREAD, `look at ${THEM_URL}`, { at: "2026-12-10T11:59:59.000Z" });
  assert.equal((await ask(THREAD))["status"], "no_report", "older than seven days");
  addLeftMember(world.f.database);
  remember(world.f, "500000000000000003", THREAD, `look at ${THEM_URL}`, { requester: LEFT_ID });
  assert.equal((await ask(THREAD))["status"], "no_report", "a member who left");
  remember(world.f, "500000000000000004", THREAD, `look at ${THEM_URL}`, { state: "cancelled" });
  assert.equal((await ask(THREAD))["status"], "no_report", "a cancelled request");
  remember(world.f, "500000000000000007", THREAD, `look at ${THEM_URL}`, { state: "refused", reason: "gate" });
  assert.equal((await ask(THREAD))["status"], "no_report", "a refused request");
  remember(world.f, "500000000000000008", THREAD, `look at ${THEM_URL}`, { state: "gated", reason: "not_allowed" });
  assert.equal((await ask(THREAD))["status"], "no_report", "a request that the gate stopped");
  remember(world.f, "500000000000000005", THREAD, `> look at ${THEM_URL}`);
  assert.equal((await ask(THREAD))["status"], "no_report", "a quoted address");
  assert.equal(world.wcl.calls.length, calls, "every refusal came before a read");

  remember(world.f, "500000000000000006", THREAD, `look at ${THEM_URL}`, { at: "2026-12-10T12:00:01.000Z" });
  assert.equal((await ask(THREAD))["status"], "ok", "inside the seven days");
  assert.equal((await toolOf(world, "compare_report", { channelId: THREAD, requester: MEMBER_ID }, { theirs: THEM_URL }))["status"], "ok", "a member of the guild may compare here too");
});

test("a link is found in a busy thread, however many requests and links came after it", async () => {
  const world = await setup({ channels: { [THREAD]: { type: 11, parent_id: OFFICERS } } });
  const links = Array.from({ length: 8 }, (_, index) => `https://www.warcraftlogs.com/reports/Report${String(index).padStart(10, "0")}`).join(" ");

  remember(world.f, "500000000000000001", THREAD, `their log ${THEM_URL}`, { at: "2026-12-12T12:00:00.000Z" });

  for (let index = 0; index < 60; index += 1) remember(world.f, String(500_000_000_000_100 + index), THREAD, `more talk ${index} ${links}`, { at: `2026-12-16T12:${String(index).padStart(2, "0")}:00.000Z` });

  assert.equal((await toolOf(world, "compare_report", { channelId: THREAD, requestText: links }, { theirs: THEM_URL, boss: "winterchill" }))["status"], "ok");
});

test("a member uses an earlier link of a public channel there", async () => {
  const world = await setup();
  remember(world.f, "500000000000000001", MEMBER_CHANNEL, `look at ${THEM_URL}`);

  assert.equal((await toolOf(world, "compare_report", { requester: MEMBER_ID, channelId: MEMBER_CHANNEL }, { theirs: THEM_URL, boss: "winterchill" }))["status"], "ok");
});

test("without a raid the latest raid that has a linked report is read", async () => {
  const world = await setup();
  world.f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-12-16T02:00:00Z', '2026-12-16T04:00:00Z', 'Hyjal Summit', 20, 'done')").run();
  const done = await toolOf(world, "compare_report", { requestText: `compare ${THEM_URL}` }, { theirs: THEM_URL, boss: "winterchill" });

  assert.equal(done["status"], "ok", "raid 2 has no report, so raid 1 is read");
});

test("our side lists our players by name, and the other side has no players", async () => {
  const { rt } = await setup();
  const result = dataOf(await compare(rt, 1, request({ boss: "winterchill" })));

  assert.deepEqual(sideOf(result.ours).players, [{ name: "Garrick", class: "Warlock", spec: "Destruction" }, { name: "Hesper", class: "Priest", spec: "Holy" }, { name: "Nix", class: "Mage", spec: "Fire" }]);
  assert.equal("players" in sideOf(result.theirs), false);
});

test("our players come by first name, like the names in a strategy, and a first name that two characters share stays as it is", async () => {
  const names = [player("Nix Dread", "Mage", "Fire"), player("Garrick Vale", "Warlock", "Destruction"), player("Hesper", "Priest", "Holy"), player("Linden Linden", "Rogue", "Combat"), player("Stranger Name", "Mage", "Frost")];
  const { rt, f } = await setup({ ourTables: { players: names, healing: [] } });

  for (const [index, [first, last]] of [["Nix", "Dread"], ["Garrick", "Vale"], ["Linden", "Linden"], ["Linden", "Dread"]].entries()) {
    f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, ?, ?, 'mage', 'fire', 'ranged', 0)").run(index + 1, OFFICER_ID, first ?? "", last ?? "");
  }

  const players = sideOf(dataOf(await compare(rt, 1, request({ boss: "winterchill" }))).ours).players?.map(item => item.name);

  assert.deepEqual(players, ["Garrick", "Hesper", "Linden Linden", "Nix", "Stranger Name"], "Linden Linden keeps the full name because Linden Dread has the same first name; a name that is no character stays");
});

const nestedInterrupts: Json[] = [{ name: "Total", total: 7, entries: [
  { name: "Frost Bolt", id: 104, total: 7, spellsBegun: 9, spellsCompleted: 2, spellsInterrupted: 7, details: [{ name: "Zorvak", id: 1, total: 5 }, { name: "Quillon", id: 2, total: 2 }] },
] }];

const nestedDispels: Json[] = [{ name: "Total", total: 4, entries: [
  { name: "Curse of Weakness", id: 702, total: 4, details: [{ name: "Brannoc", id: 3, total: 3 }, { name: "Zorvak", id: 1, total: 1 }] },
  { name: "Frost Nova", id: 122, total: 0, entries: [] },
] }];

test("the nested Interrupts and Dispels tables of the real log count, with no name of the other guild in the output", async () => {
  const { f, rt } = await setup({ theirTables: { interrupts: nestedInterrupts, dispels: nestedDispels } });
  const read = await compare(rt, 1, request({ boss: "winterchill" }));
  const theirs = sideOf(dataOf(read).theirs);

  assert.deepEqual([theirs.interrupts, theirs.dispels], [7, 4]);
  assert.equal(read.status, "ok");
  assert.deepEqual(f.database.prepare("SELECT report_code FROM wcl_report_cache WHERE scope LIKE 'compare:v2:%'").all().map(row => String(row["report_code"])).sort(), [CODE, THEM].sort());

  for (const name of FOREIGN_NAMES) assert.equal(JSON.stringify(read).includes(name), false, name);
});

test("a nested table gives one row for each player with the spells, and a spell entry with no players gives one row", async () => {
  const { f, fetch } = await setup({ theirTables: { interrupts: [...nestedInterrupts, { name: "Group", entries: [{ name: "Shadow Bolt", spellsInterrupted: 2 }] }] } });
  const read = await withPinned(f.db, fetch, rt => readFight(rt, 1, 8, "interrupts"));

  assert.ok("data" in read);
  assert.deepEqual(read.data.rows.map(row => [row.name, row.value, row.parts]), [["Zorvak", 5, [{ name: "Frost Bolt", value: 5 }]], ["Quillon", 2, [{ name: "Frost Bolt", value: 2 }]], ["Shadow Bolt", 2, []]]);
});

test("a fight with nothing to interrupt counts as zero, not as unread", async () => {
  for (const interrupts of [[{ entries: [] }], [{ entries: null }], []] satisfies Json[][]) {
    const { rt } = await setup({ theirTables: { interrupts, dispels: nestedDispels } });
    const read = await compare(rt, 1, request({ boss: "winterchill" }));

    assert.equal(sideOf(dataOf(read).theirs).interrupts, 0);
    assert.equal(read.status, "ok");
  }

  assert.equal(normalizeKicks({ data: [] })?.total, 0);
});

test("a table that the bot does not understand says so, and does not say to try again", async () => {
  const { rt } = await setup({ theirTables: { interrupts: [{ surprise: true }], dispels: nestedDispels } });
  const read = await compare(rt, 1, request({ boss: "winterchill" }));
  const theirs = sideOf(dataOf(read).theirs);

  assert.equal(read.status, "partial");
  assert.deepEqual([theirs.interrupts, theirs.dispels], [null, 4], "the part that reads stays");
  assert.ok(read.notes.some(note => /interrupts table in a shape that the bot does not understand/u.test(note) && !/try again/iu.test(note)), read.notes.join("|"));
});

const FOREIGN_QUERY = "query ($code: String!) { reportData { report(code: $code) { table(fightIDs: [8], dataType: DamageDone) } } }";

const actorsOf = (code: Json | undefined) => code === THEM ? [{ id: 21, name: "Zorvak", type: "Player", subType: "Mage" }, { id: 22, name: "Quillon", type: "Player", subType: "Priest" }, { id: 40, name: "Ghoul", type: "NPC", subType: "NPC" }] : [];

function withQuery(world: Awaited<ReturnType<typeof setup>>): void {
  world.wcl.on("ReportActors", variables => ({ reportData: { report: { masterData: { actors: actorsOf(variables["code"]) } } }, rateLimitData: QUOTA }));
  world.wcl.on("Query", () => ({ reportData: { report: { table: { data: { entries: [{ name: "Zorvak", total: 5 }, { name: "Quillon-Stormrage", total: 2 }, { name: "Ghoul", total: 1 }] } } } }, rateLimitData: QUOTA }));
}

test("wcl_query reads another guild's report only with a member's link in this channel, and a report of ours as before", async () => {
  const world = await setup();
  withQuery(world);
  const query = (variables: Record<string, Json>, text = FOREIGN_QUERY, input: { readonly channelId?: string } = {}) => toolOf(world, "wcl_query", input, { query: text, variables });

  assert.match(String((await query({ code: THEM }))["error"]), /not linked in this channel/u);
  assert.match(String((await query({}, `query { reportData { report(code: "${THEM}") { title } } }`))["error"]), /not linked/u, "a code in the text");
  assert.match(String((await query({}, `query { reportData { report # code: "${CODE}"\n (code: "${THEM}") { title } } }`))["error"]), /not linked/u, "a comment does not hide the code");
  assert.match(String((await query({}, `query { reportData { report(code: "\\u0051rStUvWx55556666") { title } } }`))["error"]), /not linked/u, "an escape is decoded");
  assert.match(String((await query({}, `query { reportData { reports(guildID: 5) { data { code title } } } }`))["error"]), /do not list/u, "a collection of reports");
  assert.equal(world.wcl.calls.length, 0, "no read for a refusal");

  assert.equal("error" in await query({ code: CODE }), false, "our linked report needs no link");
  assert.match(String((await query({ code: THEM }, FOREIGN_QUERY, { channelId: MEMBER_CHANNEL }))["error"]), /not linked in this channel/u);
  const calls = world.wcl.calls.length;

  remember(world.f, "500000000000000001", OFFICERS, `their log ${THEM_URL}`);
  assert.equal("error" in await query({ code: THEM }), false, "linked in an earlier request of this channel");
  assert.equal("error" in await query({ code: THEM }, FOREIGN_QUERY.replace("String!", "String! = \"x\"")), false);
  assert.match(String((await query({ code: THEM, other: CODE_OTHER }, "query ($code: String!) { reportData { one: report(code: $code) { title } two: report(code: \"ZyXwVuTs98765432\") { title } } }"))["error"]), /not linked/u, "one unlinked report in the query is enough to refuse it");
  assert.ok(world.wcl.calls.length > calls);
});

const CODE_OTHER = "ZyXwVuTs98765432";

test("the names of the players of another guild are replaced in the result, and ours stay", async () => {
  const world = await setup();
  withQuery(world);
  remember(world.f, "500000000000000001", OFFICERS, `their log ${THEM_URL}`);
  const result = await toolOf(world, "wcl_query", {}, { query: FOREIGN_QUERY, variables: { code: THEM } });
  const text = JSON.stringify(result);

  for (const name of FOREIGN_NAMES) assert.equal(text.includes(name), false, name);
  assert.ok(text.includes("Mage #21") && text.includes("Priest #22"), text);
  assert.ok(text.includes("Ghoul"), "an enemy keeps its name");
  assert.ok(JSON.stringify(await toolOf(world, "wcl_query", {}, { query: FOREIGN_QUERY, variables: { code: CODE } })).includes("Zorvak"), "our own report is read as before");

  world.f.database.prepare("DELETE FROM wcl_report_cache WHERE scope = 'roster:v1'").run();
  world.wcl.on("ReportActors", () => new Response("bad", { status: 503 }));
  const queries = world.wcl.count("Query");
  const blind = await toolOf(world, "wcl_query", {}, { query: FOREIGN_QUERY, variables: { code: THEM } });

  assert.match(String(blind["error"]), /could not read the players/u);
  assert.equal(world.wcl.count("Query"), queries, "the query was not run");
});

test("the total of a table is the count of its spells, not the sum of its players, and it is never counted twice", async () => {
  const kicks: Json[] = [{ name: "Total", total: 99, entries: [{ name: "Frost Bolt", spellsInterrupted: 7, details: [{ name: "Zorvak", total: 5 }] }, { name: "Shadow Bolt", total: 3, details: [{ name: "Quillon", total: 3 }] }] }];
  const { f, fetch, rt } = await setup({ theirTables: { interrupts: kicks } });
  const theirs = sideOf(dataOf(await compare(rt, 1, request({ boss: "winterchill" }))).theirs);

  const { pull, rows } = await withPinned(f.db, fetch, live => Effect.gen(function* () {
    return { pull: yield* readPull(live, 1, 8), rows: yield* readFight(live, 1, 8, "interrupts") };
  }));

  assert.equal(theirs.interrupts, 10, "7 and 3, not 5 and 3, and not the 99 of the outer entry");
  assert.ok("data" in pull && pull.data.interrupts === 10);
  assert.ok("data" in rows);
  assert.deepEqual(rows.data.rows.map(row => [row.name, row.value]), [["Zorvak", 5], ["Quillon", 3]], "the rows are the breakdown of the players");
});

test("a count that the log does not give is unknown, never zero, on the pull card and in the compare", async () => {
  const { f, fetch, rt } = await setup({ theirTables: { dispels: [{ name: "Brannoc", count: 3 }], interrupts: [{ name: "Total", entries: [{ name: "Frost Bolt", spellsInterrupted: 2 }, { name: "Shadow Bolt" }] }] } });
  const read = await compare(rt, 1, request({ boss: "winterchill" }));
  const theirs = sideOf(dataOf(read).theirs);
  const pull = await withPinned(f.db, fetch, live => readPull(live, 1, 8));

  assert.deepEqual([theirs.dispels, theirs.interrupts], [null, null]);
  assert.equal(read.status, "partial");
  assert.ok(read.notes.some(note => note.startsWith("Theirs, dispels: ")), read.notes.join("|"));
  assert.ok("data" in pull);
  assert.deepEqual([pull.data.dispels, pull.data.interrupts], [null, null]);
  assert.equal(pull.status, "partial");
  assert.ok(pull.notes.some(note => /dispels: .*not known/u.test(note)), pull.notes.join("|"));
});

test("without a raid, a held raid is not the latest log of a member, and an officer sees it", async () => {
  const { f, fetch } = await setup();
  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status, held_until) VALUES (2, '2026-12-16T02:00:00Z', '2026-12-16T04:00:00Z', 'Hyjal Summit', 20, 'done', '2026-12-17T20:00:00Z')").run();
  f.database.prepare("INSERT INTO raid_wcl_reports (raid_id, report_code, link_method, linked_by, linked_at) VALUES (2, ?, 'manual', 'officer', ?)").run("ZyXwVuTs98765432", NOW);
  const env = { DB: f.db, ...ENV_SECRETS, DISCORD_OFFICERS_CHANNEL_ID: OFFICERS };

  const summary = async (requester: string, channelId: string | undefined) => {
    const tools = effectTools(env, testWclTools(env, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()), { requester, channelId, now: NOW }));

    return runLogTool(tools, "raid_log_summary", {});
  };

  assert.equal((await summary(MEMBER_ID, undefined))["raid"], 1, "the held raid 2 is skipped for a member");
  assert.equal((await summary(MEMBER_ID, MEMBER_CHANNEL))["raid"], 1, "a public channel does not show a held raid");

  const compared = async (requester: string, channelId: string) => {
    const tools = effectTools(env, testWclSearchTools(env, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()), { requester, requestId: "run-held", channelId, now: NOW, requestText: `compare ${THEM_URL}` }));

    return (await runLogTool(tools, "compare_report", { theirs: THEM_URL, raid: 2 }, "call-2"))["error"];
  };

  for (const requester of [MEMBER_ID, OFFICER_ID]) assert.equal(await compared(requester, MEMBER_CHANNEL), NO_RAID, `${requester} does not see a held raid in a public channel`);
  assert.notEqual(await compared(OFFICER_ID, OFFICERS), NO_RAID, "an officer in the officers channel does");

  assert.notEqual((await summary(OFFICER_ID, OFFICERS))["raid"], 1, "an officer in the officers channel reads the newest raid with a report");
});

test("a rankings query, a fragment and a schema question make no call to Warcraft Logs, also for our own report", async () => {
  const world = await setup();
  withQuery(world);

  for (const text of [
    "query { worldData { encounter(id: 601) { characterRankings(metric: dps) } } }",
    `query { reportData { report(code: "${CODE}") { fights { encounterRankings } } } }`,
    `query { reportData { report(code: "${CODE}") { rankedCharacters { name } } } }`,
    `fragment F on Report { title } query { reportData { report(code: "${CODE}") { ...F } } }`,
    "query { __schema { types { name } } }",
  ]) assert.match(String((await toolOf(world, "wcl_query", {}, { query: text }))["error"]), /do not list|not allowed/u, text);

  assert.equal(world.wcl.calls.length, 0);
});

test("a player name is replaced inside longer text, in any case, with a realm, in keys and in error messages, and an unknown player stops the result", async () => {
  const world = await setup();
  remember(world.f, "500000000000000001", OFFICERS, `their log ${THEM_URL}`);
  world.wcl.on("ReportActors", variables => ({ reportData: { report: { masterData: { actors: actorsOf(variables["code"]) } } }, rateLimitData: QUOTA }));
  const body = { reportData: { report: { title: "Zorvak and QUILLON clear it", note: "zorvak-Stormrage, Zorvakian and zorvak's cast", byName: { Zorvak: 1 }, table: { data: { entries: [{ name: "Quillon", id: 22, type: "Priest" }] } } } }, rateLimitData: QUOTA };
  world.wcl.on("Query", () => Response.json({ data: body, errors: [{ message: "Cannot read events for Quillon-Stormrage" }] }));
  const result = await toolOf(world, "wcl_query", {}, { query: FOREIGN_QUERY, variables: { code: THEM } });
  const text = JSON.stringify(result);

  assert.equal(/zorvak(?!ian)|quillon/iu.test(text), false, text);
  assert.ok(text.includes("Mage #21 and Priest #22 clear it") && text.includes("Zorvakian"), "a whole word only");
  assert.ok(text.includes("\"Mage #21\":1"), "a key");

  const unknown = { reportData: { report: { table: { data: { entries: [{ name: "Latecomer", id: 99, type: "Rogue" }] } } } }, rateLimitData: QUOTA };
  const rosters = world.wcl.count("ReportActors");
  world.wcl.on("Query", () => unknown);
  const refused = await toolOf(world, "wcl_query", {}, { query: FOREIGN_QUERY.replace("query", "query UnknownPlayer"), variables: { code: THEM } });

  assert.match(String(refused["error"]), /cannot hide/u);
  assert.equal(world.wcl.count("ReportActors"), rosters + 1, "the roster was read again once");
  assert.equal(JSON.stringify(refused).includes("Latecomer"), false);
});

test("a spell with no count of its own makes the total unknown, and the players never make a total", async () => {
  const { f, fetch, rt } = await setup({ theirTables: { interrupts: [{ name: "Total", entries: [{ name: "Frost Bolt", spellsInterrupted: 2, details: [{ name: "Zorvak", total: 2 }] }, { name: "Shadow Bolt", details: [{ name: "Quillon", total: 4 }] }] }] } });
  const read = await compare(rt, 1, request({ boss: "winterchill" }));
  const pull = await withPinned(f.db, fetch, live => readPull(live, 1, 8));

  assert.equal(sideOf(dataOf(read).theirs).interrupts, null);
  assert.ok("notes" in read && read.notes.some(note => note.startsWith("Theirs, interrupts: ")));
  assert.ok("data" in pull && pull.data.interrupts === null && pull.status === "partial");
});

test("a table that came back in part gives no count on the pull card", async () => {
  const { f, fetch } = await setup({ partial: (variables, operation) => operation === "FightTable" && variables["kind"] === "Interrupts" && variables["code"] === THEM });
  const pull = await withPinned(f.db, fetch, live => readPull(live, 1, 8));

  assert.ok("data" in pull);
  assert.equal(pull.data.interrupts, null, "a lower bound is not a count");
  assert.equal(pull.status, "partial");
});

test("kept rows of an interrupts table without a total are never read, and a new row is kept with its total", async () => {
  const { f, fetch } = await setup({ theirTables: { interrupts: [{ name: "Total", entries: [{ name: "Frost Bolt", spellsInterrupted: 7, details: [{ name: "Zorvak", total: 5 }] }] }] } });
  const old = JSON.stringify({ rows: [{ name: "Zorvak", value: 5, count: null, label: null, parts: [] }], truncated: false });
  const insert = f.database.prepare("INSERT INTO wcl_report_cache (report_code, scope, body, fetched_at, expires_at) VALUES (?, ?, ?, ?, '2099-01-01T00:00:00.000Z')");

  insert.run(THEM, "table:8:interrupts:a", old, NOW);
  insert.run(THEM, "table:8:interrupts:k2", old, NOW);
  const read = await withPinned(f.db, fetch, live => readPull(live, 1, 8));

  assert.ok("data" in read && read.data.interrupts === 7, "the old rows said 5; the log says 7");
  const kept = f.database.prepare("SELECT body FROM wcl_report_cache WHERE report_code = ? AND scope = 'table:8:interrupts:k2'").get(THEM);

  assert.match(String(kept?.["body"]), /"total":7/u);
});

test("the other report comparison identifies our live coverage", async () => {
  const { f, rt } = await setup();
  f.database.prepare("DELETE FROM raid_wcl_reports WHERE raid_id = 1").run();
  livePull(f, CODE, 4, "posted");
  const result = await compare(rt, 1, request({ boss: "winterchill" }));

  assert.equal(result.status, "ok");
  assert.ok(result.notes.includes("Only pulls tracked live are shown."));
});

test("linkedReports parses Warcraft Logs report subdomains locally without accepting spoofed hosts", () => {
  const linked = linkedReports([
    `Compare https://classic.warcraftlogs.com/reports/${THEM}#fight=8`,
    "and HTTPS://de.forever.warcraftlogs.com./reports/AbCdEfGh12345678?fight=2",
    "and https://notwarcraftlogs.com/reports/FakeHost12345678",
    "and https://warcraftlogs.com.evil.example/reports/FakeHost87654321",
  ].join(" "));

  assert.deepEqual([...linked], [[THEM, 8], ["AbCdEfGh12345678", 2]]);
});

test("an Enemy entry in the damage table is not counted as a player", async () => {
  const { rt } = await setup({ ourTables: { players: [...TABLES[CODE].players, { name: "Ghoul", type: "Enemy", total: 500 }] } });
  const ours = sideOf(dataOf(await compare(rt, 1, request({ boss: "winterchill" }))).ours);

  assert.deepEqual([ours.size, ours.comp?.some(row => row.class === "Enemy"), ours.players?.some(row => row.name === "Ghoul")], [3, false, false]);
});

const publicKill = (guild: number | null, seconds: number, extra: Record<string, Json> = {}): Json => ({
  guild: guild === null ? null : { id: guild },
  fights: [{ encounterID: 601, difficulty: 1, size: 20, kill: true, startTime: 0, endTime: seconds * 1_000, ...extra }],
});

const OTHER_KILLS = {
  Fastest0000001: publicKill(1, 60),
  Wipe0000000001: publicKill(2, 252, { kill: false }),
  SmallRaid00001: publicKill(3, 252, { size: 10 }),
  Private0000001: null,
  SameGuild00001: publicKill(111, 500),
  Unreadable0001: publicKill(4, 260),
  NoGuild0000001: publicKill(null, 252),
  Broken00000001: { guild: { id: 5 }, fights: [null] },
} satisfies Record<string, Json>;

function publicWorld(codes: readonly string[], own: Json = publicKill(835_194, 252), deep: readonly string[] = []) {
  const w = world();
  const known = new Map<string, Json>(Object.entries({ ...OTHER_KILLS, [THEM]: publicKill(111, 200), [CODE]: own }));

  w.wcl.on("Query", variables => {
    if (variables["encounter"] !== undefined) {
      const rowsOf = (list: readonly string[]) => list.map(code => ({ report: { code, fightID: code === THEM ? 8 : 3 } }));
      const rows = rowsOf(codes);

      return { worldData: { encounter: { p1: { rankings: rows }, p4: { error: "No such page" }, p8: { rankings: rows.slice(0, 1) }, p64: { rankings: rowsOf(deep) } } }, rateLimitData: QUOTA };
    }

    const query = w.wcl.calls.at(-1)?.query ?? "";

    return { reportData: Object.fromEntries([...query.matchAll(/(r\d+): report\(code: "(\w+)"\)/gu)].map(([, alias, code]) => [alias ?? "", known.get(code ?? "") ?? null])), rateLimitData: QUOTA };
  });

  return w;
}

async function publicKills(w: World, boss: string | null = null, since = "2026-12-14T01:55:00Z") {
  const f = fixture();

  return runEffect(f.db, Effect.flatMap(wclRuntime(ENV_SECRETS, w.fetch, NOW, { pinned: CODE }), rt => readPublicKills(rt, 1, boss, since)));
}

test("the night's hardest boss is compared with public kills of our size and a similar length, one for each guild", async () => {
  const w = publicWorld(["Fastest0000001", CODE, "Wipe0000000001", "SmallRaid00001", "Private0000001", "SameGuild00001", THEM, "Unreadable0001", "NoGuild0000001", "Broken00000001"]);
  const read = await publicKills(w);

  if (!("data" in read)) throw new Error(read.message);
  assert.equal(read.data.boss, "Rage Winterchill", "the boss with the most pulls");
  assert.equal(read.data.ours.fight, 4, "our kill");
  assert.deepEqual(read.data.kills.map(kill => kill.theirs.fight), [8], "the wipe, the small raid, our own report and the second kill of one guild are not used");
  assert.ok(read.data.kills[0]?.gaps?.abilities.some(gap => gap.ability === "Fire Nova" && gap.gap > 0));
  assert.equal(read.status, "partial", "a chosen kill that cannot be read is named");
  assert.ok(read.notes.some(note => /left out/u.test(note)));
  assert.ok(!FOREIGN_NAMES.some(name => JSON.stringify(read).includes(name)), "no player of another guild");
  assert.ok(!JSON.stringify(read).includes(THEM), "no report of another guild");
});

test("a kill of our length deep in the rankings is found behind pages of faster kills", async () => {
  const fast = Array.from({ length: 80 }, (_, index) => `Fast${String(index).padStart(10, "0")}`);
  const w = publicWorld(fast, undefined, [THEM, ...fast.slice(0, 1)]);
  const read = await publicKills(w);

  if (!("data" in read)) throw new Error(read.message);
  assert.deepEqual(read.data.kills.map(kill => kill.theirs.fight), [8]);
  const batches = w.wcl.calls.flatMap(call => [...(call.query ?? "").matchAll(/r\d+: report/gu)].length || []);

  assert.deepEqual(batches, [30, 30]);
});

test("our own report is never a public kill, even when Warcraft Logs gives it no guild", async () => {
  assert.equal((await publicKills(publicWorld([CODE], publicKill(null, 252)))).status, "no_baseline");
});

test("a pull from before the raid start does not choose the boss", async () => {
  const read = await publicKills(publicWorld([THEM]), null, "2026-12-14T02:34:00Z");

  assert.equal(read.status, "no_baseline", "only Anetheron is left, and the public kill is of another boss");
  assert.equal((await publicKills(publicWorld([THEM]), "winterchill", "2026-12-14T02:34:00Z")).status, "no_such_fight");
});

test("a public kill with no readable data is not counted", async () => {
  const w = publicWorld([THEM]);
  const fetchAll = w.fetch;

  const read = await publicKills({ ...w, fetch: async (input, init) => {
    const body = String(init?.body);

    return body.includes(THEM) && !body.includes("ReportFights") && !body.includes("KillCandidates") ? new Response("bad", { status: 503 }) : fetchAll(input, init);
  } });

  assert.equal(read.status, "unavailable");
});

test("with no public kill that fits, the comparison says so and reads no other report", async () => {
  const w = publicWorld([CODE, "SmallRaid00001"]);
  const read = await publicKills(w, "winterchill");

  assert.equal(read.status, "no_baseline");
  assert.equal(w.wcl.count("FightTable"), 0);
  assert.equal((await publicKills(publicWorld([]), "Nobody")).status, "no_such_fight");
});

test("a wipe is measured by the kill time it was heading for, and an unkilled boss is the hardest", () => {
  const wipe = testFight(1, 700, "Council of Thorns", false, 0, 180, 40);
  const fights = [testFight(2, 601, "Rage Winterchill", true, 0, 100, 0), testFight(3, 601, "Rage Winterchill", true, 0, 100, 0), wipe];

  assert.equal(expectedKillSeconds(wipe), 300);
  assert.equal(expectedKillSeconds(testFight(2, 601, "Rage Winterchill", true, 0, 100, 0)), 100);
  assert.equal(hardestBoss({ code: CODE, title: "x", startTime: 0, endTime: 1, fights })?.id, 1);
  assert.equal(hardestBoss({ code: CODE, title: "x", startTime: 0, endTime: 1, fights: [] }), null);
});

test("linkedReports and linkedFor enforce conflict and explicit-fight rules without restoring history on conflict", async () => {
  assert.equal(linkedReports(`${THEM_URL}#fight=7 and ${THEM_URL}#fight=7`).get(THEM), 7);
  assert.equal(linkedReports(`${THEM_URL} and ${THEM_URL}#fight=7`).get(THEM), 7);
  assert.equal(linkedReports(`${THEM_URL}#fight=7 and ${THEM_URL}`).get(THEM), 7);
  assert.equal(linkedReports(`${THEM_URL}#fight=7 and ${THEM_URL}#fight=8`).has(THEM), false);
  assert.equal(linkedReports(`${THEM_URL}#fight=bad and ${THEM_URL}#fight=7`).has(THEM), false);
  assert.equal(linkedReports(`${THEM_URL}#fight=7 and ${THEM_URL}#fight=bad`).has(THEM), false);

  const f = fixture();
  f.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state) VALUES ('req-hist-1', ?, 'member', ?, ?, ?, '2026-12-13', 'filed')")
    .run(MEMBER_ID, MEMBER_CHANNEL, `earlier valid ${THEM_URL}#fight=7`, "2026-12-13T12:00:00Z");

  const resolved = await runEffect(f.db, linkedFor(MEMBER_CHANNEL, NOW, `conflict ${THEM_URL}#fight=7 and ${THEM_URL}#fight=8`, THEM));
  assert.equal(resolved.has(THEM), false);
});
