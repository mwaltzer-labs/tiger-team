import assert from "node:assert/strict";
import { test } from "node:test";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { TOOL_RESULT_BYTES } from "@tiger/core/pi-bot";
import { coaching } from "../src/addon-coach.ts";
import { pruneBotHistory } from "../src/bot-history.ts";
import { NightReview } from "../src/capabilities/night-review.ts";
import { runGoalChecks, setGoalMessages } from "../src/member-goals.ts";
import { saveLink } from "../src/warcraftlogs-link.ts";
import { effectTools } from "./bound-tools.ts";
import { run as runEffect, runPure } from "./run-effect.ts";
import { CODE, ENV_SECRETS, FakeWcl, GUILD, MEMBER_ID, NOW, OFFICER_ID, QUOTA, fixture, testFight, reportBody, testWclSearchTools, type Json } from "./warcraftlogs-fixture.ts";

const LATER = "LaTeRaId12345678";

const AGAIN = "AgAiNrAiD1234567";

const DM = "500000000000000001";

const LATER_START = Date.parse("2026-12-21T01:55:00Z");

const AFTER = "2026-12-21T12:00:00.000Z";

const PLAYERS = [
  { id: 11, name: "Brak Stone", type: "Warrior", spec: "Fury" },
  { id: 12, name: "Oren Pike", type: "Warrior", spec: "Fury" },
  { id: 13, name: "Hesper Vale", type: "Priest", spec: "Holy" },
  { id: 14, name: "Mira Brook", type: "Rogue", spec: "Combat" },
  { id: 15, name: "Tor Wall", type: "Warrior", spec: "Protection" },
];

const SPELLS = [[12_328, "Death Wish"], [23_881, "Bloodthirst"], [20_186, "Judgement of Wisdom"], [6_673, "Battle Shout"], [17_392, "Faerie Fire (Feral)"], [10_174, "Amplify Magic"], [7_386, "Sunder Armor"]] as const;

const PARSES = new Map([["Brak Stone", 40], ["Oren Pike", 80]]);

interface Fight {
  readonly id: number;
  readonly encounter: number;
  readonly boss: string;
  readonly kill: boolean;
  readonly start: number;
  readonly seconds: number;
}

const bossFight = (id: number, encounter: number, boss: string, kill: boolean, start: number, seconds: number): Fight => ({ id, encounter, boss, kill, start, seconds });

const FIRST: readonly Fight[] = [
  bossFight(2, 601, "Rage Winterchill", false, 600, 180),
  bossFight(3, 601, "Rage Winterchill", false, 900, 200),
  bossFight(4, 601, "Rage Winterchill", true, 1_500, 250),
  bossFight(5, 602, "Anetheron", true, 2_400, 300),
];

interface Night {
  readonly fights: readonly Fight[];
  readonly tank?: string;
  readonly deathWishes?: number;
}

interface Options {
  readonly first?: Night;
  readonly later?: Night;
  readonly failAuras?: boolean;
  readonly limitAfter?: number;
  readonly bands?: readonly (readonly [number, number])[];
  readonly auraEvents?: readonly (readonly [number, string, number])[];
  readonly noDeaths?: number;
  readonly deathRows?: (fight: Fight) => readonly Json[] | undefined;
  readonly masterReply?: () => Json | Response;
  readonly brokenGoal?: () => boolean;
}

type Variables = Readonly<Record<string, Json>>;

const answer = (report: Json): Json => ({ reportData: { report }, rateLimitData: QUOTA });

function world(options: Options): FakeWcl {
  const nights = new Map<string, Night>([[CODE, options.first ?? { fights: FIRST }], [LATER, options.later ?? { fights: [bossFight(1, 601, "Rage Winterchill", true, 300, 240)], deathWishes: 2 }]]);

  nights.set(AGAIN, nights.get(LATER) ?? { fights: [] });
  const startOf = (code: string): number => code === CODE ? Date.parse("2026-12-14T01:55:00Z") : LATER_START;
  const nightOf = (variables: Variables): Night => nights.get(String(variables["code"])) ?? { fights: [] };
  const fightOf = (variables: Variables, key: string): Fight => nightOf(variables).fights.find(fight => fight.id === variables[key]) ?? bossFight(0, 0, "", false, 0, 1);
  const tankIn = (night: Night, fight: Fight): string => night.tank !== undefined && fight.encounter === 601 ? night.tank : "Tor Wall";

  const context = (variables: Variables, key: string) => {
    const night = nightOf(variables);
    const fight = fightOf(variables, key);
    const tank = tankIn(night, fight);
    const listed = (names: readonly string[]): Json => ({ characters: names.map(name => ({ name, rankPercent: PARSES.get(name) ?? null })) });

    const died = Match.value(fight.id).pipe(
      Match.when(4, () => [[11, "Brak Stone", 100, "Death and Decay"]] as const),
      Match.when(2, () => [[14, "Mira Brook", 30, "Icebolt"], [12, "Oren Pike", 20, "Frost Nova"], [13, "Hesper Vale", 60, "Melee"]] as const),
      Match.orElse(() => []),
    );

    return {
      fights: [{ encounterID: fight.encounter, difficulty: 1, size: 20, kill: fight.kill, startTime: fight.start * 1_000, endTime: (fight.start + fight.seconds) * 1_000 }],
      damage: { data: { entries: PLAYERS.map(player => ({ name: player.name, id: player.id, type: player.type, icon: `${player.type}-${player.spec}`, itemLevel: 62, total: 100_000, activeTime: fight.seconds * 800 })) } },
      healing: { data: { entries: [{ name: "Hesper Vale", id: 13, type: "Priest", icon: "Priest-Holy", itemLevel: 62, total: 50_000, overheal: 10_000, activeTime: fight.seconds * 500 }] } },
      deaths: options.noDeaths === fight.id ? null : { data: { entries: options.deathRows?.(fight) ?? died.map(([id, name, at, by]) => ({ id, name, deathTime: (fight.start + at) * 1_000, killingBlow: { name: by } })) } },
      ranks: { data: fight.kill ? [{ roles: { dps: listed(["Brak Stone", "Oren Pike", "Mira Brook"].filter(name => name !== tank)), healers: listed(["Hesper Vale"]), tanks: listed([tank]) } }] : [] },
    };
  };

  const casts = (variables: Variables): Json[] => {
    const wishes = nightOf(variables).deathWishes ?? 1;
    const from = Number(variables["start"]);
    const cast = (id: number, at: number): Json => ({ timestamp: from + at * 1_000, type: "cast", abilityGameID: id, sourceID: variables["source"] ?? 0 });

    return [...Array.from({ length: wishes }, (_, index) => cast(12_328, 10 + index * 100)), ...Array.from({ length: 20 }, (_, index) => cast(23_881, 3 + index * 6))];
  };

  const sheet = (variables: Variables): Json => answer({
    abilities: { data: { entries: [] } },
    buffs: { data: { auras: [{ name: "Battle Shout", totalUptime: 100_000, bands: [] }] } },
    debuffs: { data: [], nextPageTimestamp: null },
    casts: { data: casts(variables), nextPageTimestamp: null },
    pull: { data: [{ type: "combatantinfo", auras: [{ name: "Battle Shout" }], gear: [] }] },
  });

  const auras = (variables: Variables): Json => answer(Object.fromEntries(Object.keys(variables).flatMap(key => {
    const found = /^f(\d)$/u.exec(key);

    if (found === null) return [];
    const at = found[1] ?? "0";
    const fight = fightOf(variables, key);
    const start = fight.start * 1_000;
    const listed = options.auraEvents?.map(([second, type, sourceID]) => ({ timestamp: start + second * 1_000, type, sourceID, targetID: 1 }));
    const events = fight.id === 4 ? listed ?? [{ timestamp: start + 50_000, type: "applydebuff", sourceID: 12, targetID: 1 }, { timestamp: start + 175_000, type: "removedebuff", sourceID: 12, targetID: 1 }] : [];

    return [[`b${at}`, { data: { auras: options.bands === undefined ? [] : [{ name: "Amplify Magic", totalUptime: 1, bands: options.bands.map(([from, to]) => ({ startTime: start + from * 1_000, endTime: start + to * 1_000 })) }] } }], [`d${at}`, { data: events, nextPageTimestamp: null }]];
  })));

  const batch = (variables: Variables): Json => {
    const code = String(variables["code"]);

    return answer(Object.fromEntries([["startTime", startOf(code)], ["guild", { id: GUILD }], ...Object.keys(variables).flatMap(key => /^f\d$/u.test(key) ? Object.entries(context(variables, key)).map(([field, value]) => [`${field}${key.slice(1)}`, value]) : [])]));
  };

  let batches = 0;

  return new FakeWcl()
    .on("ReportFights", variables => {
      const code = String(variables["code"]);
      const night = nightOf(variables);
      const start = startOf(code);

      return { reportData: { report: reportBody(code, { start, end: start + 7_200_000, fights: night.fights.map(fight => testFight(fight.id, fight.encounter, fight.boss, fight.kill, fight.start, fight.seconds, fight.kill ? 0 : 25)) }) }, rateLimitData: QUOTA };
    })
    .on("Query", variables => {
      if ("filter" in variables && "f0" in variables) return options.failAuras === true ? new Response("bad", { status: 503 }) : auras(variables);

      if ("f0" in variables) {
        batches += 1;

        return options.limitAfter !== undefined && batches > options.limitAfter ? new Response("slow down", { status: 429 }) : batch(variables);
      }

      if ("filter" in variables) return options.brokenGoal?.() === true ? { reportData: { report: null }, errors: [{ message: "part" }] } : sheet(variables);

      if ("source" in variables) return answer({ events: { data: [], nextPageTimestamp: null } });

      if ("fight" in variables) return answer({ startTime: startOf(String(variables["code"])), guild: { id: GUILD }, ...context(variables, "fight") });

      if (options.masterReply !== undefined) return options.masterReply();

      return answer({ masterData: { actors: [{ id: 1, name: "Rage Winterchill", type: "NPC", subType: "Boss" }, ...PLAYERS.map(player => ({ id: player.id, name: player.name, type: "Player", subType: player.type }))], abilities: SPELLS.map(([gameID, name]) => ({ gameID, name })) } });
    });
}

interface Discord {
  readonly transport: typeof fetch;
  readonly sent: string[];
  readonly state: { failures: number; status: number; lost: number };
}

function discord(): Discord {
  const sent: string[] = [];
  const state = { failures: 0, status: 400, lost: 0 };
  const history: { readonly id: string; readonly channel_id: string; readonly content: string; readonly author: { readonly id: string } }[] = [];

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace("/api/v10", "");

    if (path === "/users/@me/channels") return Response.json({ id: DM });

    if (path === `/channels/${DM}`) return Response.json({ id: DM, type: 1 });

    if (path !== `/channels/${DM}/messages`) return new Response("{}", { status: 404 });

    if (init?.method !== "POST") return Response.json(history);

    if (state.failures > 0) {
      state.failures -= 1;

      return new Response("{}", { status: state.status });
    }

    const body: { readonly content: string } = JSON.parse(String(init.body));

    sent.push(body.content);
    history.push({ id: "600000000000000001", channel_id: DM, content: body.content, author: { id: "100000000000000001" } });

    if (state.lost > 0) {
      state.lost -= 1;

      return new Response("{}", { status: 502 });
    }

    return Response.json({ id: "600000000000000001" });
  };

  return { transport, sent, state };
}

const Reply = Schema.Struct({ status: Schema.String, notes: Schema.Array(Schema.String), ...NightReview.fields });

async function setup(options: Options = {}) {
  const f = fixture();
  const wcl = world(options);
  const character = f.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, ?, 'warrior', 'fury', 'melee', 1)");

  character.run(MEMBER_ID, "Brak", "Stone");
  character.run(OFFICER_ID, "Oren", "Pike");
  assert.equal((await runEffect(f.db, saveLink({ raidId: 1, code: CODE, method: "manual", actor: "officer", now: NOW, replace: false }))).outcome, "linked");

  const call = async (name: string, args: Record<string, Json>, requester = MEMBER_ID, now = NOW) => {
    const env = { DB: f.db, ...ENV_SECRETS };
    const tools = effectTools(env, testWclSearchTools(env, withDiscordGlobalLimit(wcl.fetch, createDiscordGlobalLimit()), { requester, requestId: "run-1", channelId: "700000000000000009", now, requestText: "" }));
    const tool = tools.find(item => item.definition.function.name === name);

    if (tool === undefined) throw new Error(`No ${name}`);
    const text = await runPure(tool.run(JSON.stringify(args), { id: "call-1" }));

    return { text, body: Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(JSON.parse(text)) };
  };

  const night = async (args: Record<string, Json> = {}) => Schema.decodeUnknownSync(Reply)((await call("raid_night_review", args)).body);
  const save = (args: Record<string, Json> = {}, requester = MEMBER_ID) => call("save_goal", { boss: "winterchill", metric: "cooldown_uses", name: "death wish", target: 2, ...args }, requester);

  const laterRaid = async (code = LATER) => {
    f.database.prepare("INSERT OR IGNORE INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-12-21T02:00:00Z', '2026-12-21T04:00:00Z', 'Hyjal Summit', 20, 'done')").run();
    assert.ok(["linked", "replaced"].includes((await runEffect(f.db, saveLink({ raidId: 2, code, method: "manual", actor: "officer", now: AFTER, replace: true }))).outcome));
  };

  const server = discord();

  const tick = (now = AFTER) => {
    const env = { DB: f.db, ...ENV_SECRETS, DISCORD_APPLICATION_ID: "100000000000000001", DISCORD_GUILD_ID: "800000000000000001", DISCORD_BOT_TOKEN: "token" };
    const transport: typeof fetch = (input, init) => String(input).includes("warcraftlogs") ? wcl.fetch(input, init) : server.transport(input, init);

    return runEffect(env, runGoalChecks(env, now, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  };

  const goals = () => f.database.prepare("SELECT state, checked_value, told_at FROM member_goals ORDER BY rowid").all().map(row => ({ ...row }));

  return { f, wcl, call, night, save, laterRaid, tick, server, goals };
}

test("the night view counts every pull, the first two deaths, and the parse with and without the death kills", async () => {
  const { night, wcl } = await setup();
  const found = await night();

  assert.equal(found.status, "ok", found.notes.join(" "));
  assert.deepEqual(found.pulls.map(pull => [pull.fight, pull.kill, pull.seconds, pull.bossPercentLeft]), [[2, false, 180, 25], [3, false, 200, 25], [4, true, 250, 0], [5, true, 300, 0]]);
  assert.deepEqual(found.pulls[0]?.firstDeaths, [{ name: "Oren Pike", at: 20, by: "Frost Nova" }, { name: "Mira Brook", at: 30, by: "Icebolt" }]);
  const brak = found.players.find(player => player.name === "Brak Stone");

  assert.deepEqual([brak?.kills, brak?.parsedKills, brak?.parse, brak?.parseWithoutDeaths, brak?.deaths, brak?.activePct], [2, 2, 40, 40, 1, 80]);
  assert.deepEqual(found.damageParse.all, { average: 60, count: 4 });
  assert.deepEqual(found.damageParse.withoutDeathKills, { average: 66.7, count: 3 });
  assert.deepEqual(found.damageParse.excluded, { healer: 2, tank: 2, noParse: 2 });
  assert.equal(wcl.calls.filter(call => "f0" in call.variables).length, 1);
  const again = wcl.calls.length;

  await night();
  assert.equal(wcl.calls.length, again, "the second view comes from the cache");
});

test("a player who changes role is counted by the role of each fight", async () => {
  const { night } = await setup({ first: { fights: FIRST, tank: "Brak Stone" } });
  const brak = (await night()).players.find(player => player.name === "Brak Stone");

  assert.deepEqual([brak?.roles, brak?.parsedKills], [["damage", "tank"], 1]);
});

test("an aura gets its uptime for each pull, plain and by length, and a boss filter narrows the pulls", async () => {
  const { night } = await setup();
  const found = await night({ aura: "judgement of wisdom", boss: "winterchill" });

  assert.deepEqual(found.aura, { name: "Judgement of Wisdom", kind: "debuff", pulls: [{ fight: 2, uptimePct: 0 }, { fight: 3, uptimePct: 0 }, { fight: 4, uptimePct: 50 }], average: 16.7, weighted: 19.8, count: 3 });
});

test("an aura that was never seen is 0, and one that was not read is null", async () => {
  const never = await (await setup()).night({ aura: "Arcane Brilliance" });

  assert.deepEqual([never.aura?.average, never.aura?.pulls.map(pull => pull.uptimePct)], [0, [0, 0, 0, 0]]);
  assert.match(never.notes.join(" "), /No spell with the name Arcane Brilliance/u);

  const lost = await (await setup({ failAuras: true })).night({ aura: "Judgement of Wisdom" });

  assert.equal(lost.status, "partial");
  assert.deepEqual([lost.aura?.average, lost.aura?.count, lost.aura?.pulls.map(pull => pull.uptimePct)], [null, 0, [null, null, null, null]]);
});

test("a rate limit gives a partial night view that names the fights not read, within the reply size", async () => {
  const fights = Array.from({ length: 40 }, (_, index) => bossFight(index + 1, 601, "Rage Winterchill", index % 2 === 0, 300 + index * 300, 200));
  const whole = await setup({ first: { fights } });
  const full = await whole.call("raid_night_review", {});

  assert.ok(new TextEncoder().encode(full.text).length <= TOOL_RESULT_BYTES, `${full.text.length}`);

  const cut = await (await setup({ first: { fights }, limitAfter: 2 })).night();

  assert.equal(cut.status, "partial");
  assert.equal(cut.pulls.length, 10);
  assert.deepEqual(cut.unread, fights.slice(10).map(fight => fight.id));
});

test("a goal is measured from the log, and at most three are open", async () => {
  const { save, call } = await setup();
  const saved = await save();

  assert.deepEqual(saved.body["outcome"], "saved", saved.text);
  assert.match(saved.text, /"name":"Death Wish","direction":"at_least","target":2,"before":1,"state":"open"/u);
  await save({ metric: "active_percent", target: 90, name: "x" });
  await save({ metric: "uptime", name: "Battle Shout", target: 80 });
  assert.match(String((await save({ metric: "casts_per_minute", name: "Bloodthirst", target: 12 })).body["error"]), /3 open goals/u);
  assert.equal((await save({ target: 3 })).body["outcome"], "saved", "the same metric replaces its open goal");
  assert.match(String((await save({ metric: "overheal_percent", target: 10 })).body["error"]), /3 open goals|does not fit/u);
  assert.match(String((await call("my_goals", {})).text), /"target":3/u);
});

test("a goal cannot name a spell the report does not have, and nobody else can read or drop it", async () => {
  const { save, call } = await setup();

  assert.match(String((await save({ name: "Recklessness" })).body["error"]), /No spell of that name/u);
  assert.match(String((await save({ metric: "seconds_low_mana", target: 5 })).body["error"]), /does not fit the damage role/u);
  assert.match((await save()).text, /"saved"/u);
  const goalId = /"goalId":"([^"]+)"/u.exec((await call("my_goals", {})).text)?.[1] ?? "";

  assert.deepEqual((await call("my_goals", {}, OFFICER_ID)).body["goals"], []);
  assert.match(String((await call("drop_goal", { goalId }, OFFICER_ID)).body["error"]), /not one of the caller's open goals/u);
  assert.equal((await call("drop_goal", { goalId })).body["outcome"], "dropped");
});

test("another player with the same first name never stands in for the member's character", async () => {
  const { save, laterRaid, tick, server, goals, f } = await setup();

  await save();
  await laterRaid();
  f.database.prepare("UPDATE characters SET last_name = 'Other' WHERE member_id = ?").run(MEMBER_ID);
  await tick();
  await tick();
  assert.deepEqual([server.sent.length, goals()[0]?.["state"]], [0, "open"]);
  assert.match(String((await save()).body["error"]), /None of the caller's characters/u);
});

test("after a later raid one private note goes out once across repeated ticks and a second upload", async () => {
  const { save, laterRaid, tick, server, goals } = await setup();

  await save();
  await laterRaid();
  await tick();
  assert.deepEqual(goals().map(goal => [goal["state"], goal["checked_value"], goal["told_at"]]), [["met", 2, null]]);
  await tick();
  assert.equal(server.sent.length, 1);
  assert.match(server.sent[0] ?? "", /Rage Winterchill on Brak Stone: Death Wish uses, 2 now and 1 before \(goal: at least 2\)\. Met, nice work\./u);
  assert.equal(goals()[0]?.["told_at"], AFTER);
  await tick();
  await laterRaid(AGAIN);
  await tick("2026-12-21T13:00:00.000Z");
  assert.equal(server.sent.length, 1);
});

test("a missed goal says not yet", async () => {
  const { save, laterRaid, tick, server, goals } = await setup({ later: { fights: [bossFight(1, 601, "Rage Winterchill", true, 300, 240)], deathWishes: 1 } });

  await save();
  await laterRaid();
  await tick();
  await tick();
  assert.equal(goals()[0]?.["state"], "missed");
  assert.match(server.sent.join(), /1 now and 1 before \(goal: at least 2\)\. Not yet, and that is fine\./u);
});

test("a refused DM is final", async () => {
  const { save, laterRaid, tick, server, f } = await setup();

  await save();
  await laterRaid();
  await tick();
  server.state.failures = 1;
  await tick();
  await tick("2026-12-21T12:30:00.000Z");
  assert.equal(server.sent.length, 0);
  assert.deepEqual(f.database.prepare("SELECT state FROM member_goal_checks").all().map(row => row["state"]), ["failed"]);
});

test("a send whose answer was lost, or that Discord asked to wait for, is told exactly once", async () => {
  for (const trouble of [{ lost: 1, failures: 0 }, { lost: 0, failures: 1 }]) {
    const { save, laterRaid, tick, server, f } = await setup();

    await save();
    await laterRaid();
    await tick();
    Object.assign(server.state, trouble, { status: 429 });
    await tick();
    await tick("2026-12-21T12:20:00.000Z");
    await tick("2026-12-21T12:40:00.000Z");
    assert.equal(server.sent.length, 1, JSON.stringify(trouble));
    assert.deepEqual(f.database.prepare("SELECT state FROM member_goal_checks").all().map(row => row["state"]), ["sent"]);
  }
});

test("no note goes out when the boss did not appear or the role changed, and the goal stays open", async () => {
  for (const later of [{ fights: [bossFight(1, 602, "Anetheron", true, 300, 240)] }, { fights: [bossFight(1, 601, "Rage Winterchill", true, 300, 240)], tank: "Brak Stone" }]) {
    const { save, laterRaid, tick, server, goals } = await setup({ later });

    await save();
    await laterRaid();
    await tick();
    await tick();
    assert.deepEqual([server.sent.length, goals()[0]?.["state"]], [0, "open"]);
  }
});

test("a member with goal notes off or who left gets no note, and nothing is sent during raid hours", async () => {
  const muted = await setup();

  await muted.save();
  await runEffect(muted.f.db, setGoalMessages(MEMBER_ID, "off", NOW));
  await muted.laterRaid();
  await muted.tick("2026-12-21T03:00:00.000Z");
  assert.equal(muted.goals()[0]?.["state"], "open", "nothing is checked during raid hours");
  await muted.tick();
  await muted.tick();
  assert.deepEqual([muted.server.sent.length, muted.goals()[0]?.["state"]], [0, "met"]);

  const left = await setup();

  await left.save();
  await left.laterRaid();
  left.f.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(AFTER, MEMBER_ID);
  await left.tick();
  await left.tick();
  assert.equal(left.server.sent.length, 0);
  await runEffect(left.f.db, pruneBotHistory(AFTER));
  assert.deepEqual(left.goals(), []);
});

test("an open goal closes quietly after four weeks", async () => {
  const { save, tick, server, goals } = await setup();

  await save();
  await tick("2027-01-11T12:00:00.000Z");
  assert.equal(goals()[0]?.["state"], "open");
  await tick("2027-01-15T12:00:00.000Z");
  assert.deepEqual([goals()[0]?.["state"], server.sent.length], ["not_measured", 0]);
});

test("a raid buff counts the time at least one raider had it, and its spans never add up past that", async () => {
  const { night } = await setup({ bands: [[0, 40], [10, 50], [10, 50], [90, 100]] });
  const { aura, notes } = await night({ aura: "Amplify Magic", boss: "winterchill" });

  assert.deepEqual([aura?.kind, aura?.pulls.map(pull => pull.uptimePct)], ["buff", [33, 30, 24]]);
  assert.match(notes.join(" "), /at least one raider had it/u);
});

test("a shared debuff that another raider refreshes stays one span, and a name with brackets is read by its spell ids", async () => {
  const { night, wcl } = await setup({ auraEvents: [[50, "applydebuff", 11], [70, "refreshdebuff", 12], [100, "removedebuff", 12]] });

  assert.equal((await night({ aura: "Judgement of Wisdom", boss: "winterchill" })).aura?.pulls.at(-1)?.uptimePct, 20);
  assert.equal((await night({ aura: "Faerie Fire (Feral)", boss: "winterchill" })).aura?.pulls.at(-1)?.uptimePct, 20);
  assert.equal(wcl.calls.at(-1)?.variables["filter"], "ability.id in (17392)");
});

test("a pull with no readable deaths makes a player's death count unknown, not 0", async () => {
  const { night } = await setup({ noDeaths: 2 });
  const found = await night();
  const brak = found.players.find(player => player.name === "Brak Stone");

  assert.deepEqual([brak?.deaths, brak?.parsedKills, brak?.parsedKillsWithoutDeaths], [null, 2, 1]);
  assert.match(found.notes.join(" "), /deaths of some pulls could not be read/u);
});

test("a shared debuff cannot be an uptime goal", async () => {
  const { save } = await setup();

  assert.match(String((await save({ metric: "uptime", name: "Sunder Armor", target: 80 })).body["error"]), /could not be measured/u);
});

test("a check with a part of the log missing is tried again, not closed", async () => {
  let broken = false;
  const { save, laterRaid, tick, server, goals } = await setup({ brokenGoal: () => broken });

  await save();
  await laterRaid();
  broken = true;
  await tick();
  assert.equal(goals()[0]?.["state"], "open");
  broken = false;
  await tick("2026-12-21T12:40:00.000Z");
  await tick("2026-12-21T12:45:00.000Z");
  assert.deepEqual([goals()[0]?.["state"], server.sent.length], ["met", 1]);
});

test("a note that waits is not sent to a member who left", async () => {
  const { save, laterRaid, tick, server, f } = await setup();

  await save();
  await laterRaid();
  await tick();
  f.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(AFTER, MEMBER_ID);
  await tick();
  assert.equal(server.sent.length, 0);
});

test("night review marks deaths unknown when a death row lacks an id or timestamp, while preserving a missing killing ability", async () => {
  const missingId = await setup({
    deathRows: fight => fight.id === 4 ? [{ id: 11, name: "Brak Stone", deathTime: (fight.start + 100) * 1_000, killingBlow: { name: "Death and Decay" } }, { name: "Oren Pike", deathTime: (fight.start + 110) * 1_000 }] : undefined,
  });

  const partialId = await missingId.night();
  const pull4 = partialId.pulls.find(pull => pull.fight === 4);
  const brakId = partialId.players.find(player => player.name === "Brak Stone");

  assert.equal(partialId.status, "partial");
  assert.equal(pull4?.firstDeaths, null);
  assert.deepEqual([brakId?.deaths, brakId?.parsedKills, brakId?.parsedKillsWithoutDeaths], [null, 2, 1]);
  assert.equal(missingId.f.database.prepare("SELECT COUNT(*) AS n FROM wcl_report_cache WHERE scope = 'review:fight:v5:4'").get()?.["n"], 0);

  const missingTime = await setup({
    deathRows: fight => fight.id === 4 ? [{ id: 11, name: "Brak Stone", killingBlow: { name: "Death and Decay" } }] : undefined,
  });

  const partialTime = await missingTime.night();
  assert.equal(partialTime.status, "partial");
  assert.equal(partialTime.pulls.find(pull => pull.fight === 4)?.firstDeaths, null);

  const missingAbility = await setup({
    deathRows: fight => fight.id === 4 ? [{ id: 11, name: "Brak Stone", deathTime: (fight.start + 100) * 1_000 }] : undefined,
  });

  const known = await missingAbility.night();
  assert.equal(known.status, "ok");
  assert.deepEqual(known.pulls.find(pull => pull.fight === 4)?.firstDeaths, [{ name: "Brak Stone", at: 100, by: null }]);
  assert.equal(missingAbility.f.database.prepare("SELECT COUNT(*) AS n FROM wcl_report_cache WHERE scope = 'review:fight:v5:4'").get()?.["n"], 1);
});

test("night review refreshes stale or missing-spell master cache against the latest selected pull and distinguishes unavailable from empty ability catalogs", async () => {
  const startMs = Date.parse("2026-12-14T01:55:00Z");
  const [firstFight] = FIRST;
  assert.ok(firstFight !== undefined);
  const reversed = [...FIRST].reverse();
  const stale = await setup({ first: { fights: reversed } });
  const betweenFirstAndLast = new Date(startMs + (firstFight.start + firstFight.seconds + 60) * 1_000).toISOString();
  const expires = new Date(Date.parse(NOW) + 3_600_000).toISOString();

  stale.f.database.prepare("INSERT INTO wcl_report_cache (report_code, scope, body, fetched_at, expires_at) VALUES (?, 'review:master:v2', ?, ?, ?)")
    .run(CODE, JSON.stringify({ npcs: [{ id: 1, name: "Rage Winterchill", boss: true }], spells: [] }), betweenFirstAndLast, expires);

  const refreshed = await stale.night({ aura: "Judgement of Wisdom" });
  assert.equal(refreshed.status, "ok");
  assert.equal(refreshed.aura?.pulls.find(pull => pull.fight === 4)?.uptimePct, 50);

  let failRefresh = true;

  const cachedMiss = await setup({
    masterReply: () => failRefresh ? new Response("bad", { status: 503 }) : answer({ masterData: { actors: [{ id: 1, name: "Rage Winterchill", type: "NPC", subType: "Boss" }], abilities: SPELLS.map(([gameID, name]) => ({ gameID, name })) } }),
  });

  cachedMiss.f.database.prepare("INSERT INTO wcl_report_cache (report_code, scope, body, fetched_at, expires_at) VALUES (?, 'review:master:v2', ?, ?, ?)")
    .run(CODE, JSON.stringify({ npcs: [{ id: 1, name: "Rage Winterchill", boss: true }], spells: [{ id: 23_881, name: "Bloodthirst" }] }), NOW, expires);

  const failedMiss = await cachedMiss.night({ aura: "Judgement of Wisdom" });
  assert.equal(failedMiss.status, "partial");
  assert.deepEqual([failedMiss.aura?.average, failedMiss.aura?.weighted, failedMiss.aura?.count, failedMiss.aura?.pulls.map(pull => pull.uptimePct)], [null, null, 0, [null, null, null, null]]);

  const unavailable = await setup({
    masterReply: () => answer({ masterData: { actors: [{ id: 1, name: "Rage Winterchill", type: "NPC", subType: "Boss" }], abilities: null } }),
  });

  const missingAbilities = await unavailable.night({ aura: "Judgement of Wisdom" });
  assert.equal(missingAbilities.status, "partial");
  assert.deepEqual([missingAbilities.aura?.average, missingAbilities.aura?.weighted, missingAbilities.aura?.count, missingAbilities.aura?.pulls.map(pull => pull.uptimePct)], [null, null, 0, [null, null, null, null]]);

  const malformedEntry = await setup({
    masterReply: () => answer({ masterData: { actors: [{ id: 1, name: "Rage Winterchill", type: "NPC", subType: "Boss" }], abilities: [{ name: "Judgement of Wisdom" }] } }),
  });

  const malformedCatalog = await malformedEntry.night({ aura: "Judgement of Wisdom" });
  assert.equal(malformedCatalog.status, "partial");
  assert.deepEqual([malformedCatalog.aura?.average, malformedCatalog.aura?.weighted, malformedCatalog.aura?.count, malformedCatalog.aura?.pulls.map(pull => pull.uptimePct)], [null, null, 0, [null, null, null, null]]);

  const validEmpty = await setup({
    masterReply: () => answer({ masterData: { actors: [{ id: 1, name: "Rage Winterchill", type: "NPC", subType: "Boss" }], abilities: [] } }),
  });

  const emptyCatalog = await validEmpty.night({ aura: "Judgement of Wisdom" });
  assert.equal(emptyCatalog.status, "ok");
  assert.deepEqual([emptyCatalog.aura?.average, emptyCatalog.aura?.weighted, emptyCatalog.aura?.count, emptyCatalog.aura?.pulls.map(pull => pull.uptimePct)], [0, 0, 4, [0, 0, 0, 0]]);
});

test("the addon coach returns the caller's own Warcraft Logs trend and drops held reports", async () => {
  const { f, save, wcl } = await setup();

  await save();
  f.database.prepare(`INSERT INTO attendance (raid_id, member_id, character_id, status, minutes, recorded_by, recorded_at)
    SELECT 1, member_id, id, 'present', 120, ?, ? FROM characters WHERE member_id = ?`).run(OFFICER_ID, NOW, MEMBER_ID);
  const env = { DB: f.db, ...ENV_SECRETS };
  const read = () => runEffect(env, coaching(MEMBER_ID, NOW, ENV_SECRETS, wcl.fetch));
  const reply = await read();

  assert.deepEqual(reply.trends, [{ raid_id: 1, character: "Brak Stone", kills: 2, deaths: 1, parse: 40, active_pct: 80, partial: false }]);
  assert.doesNotMatch(JSON.stringify(reply), /Oren|Mira|report_code/u);
  f.database.prepare("UPDATE raids SET held_until = ? WHERE id = 1").run(AFTER);
  assert.deepEqual(await read(), { member_goals: [], trends: [] });
});
