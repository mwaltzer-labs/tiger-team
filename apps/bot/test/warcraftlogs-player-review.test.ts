import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { TOOL_RESULT_BYTES } from "@tiger/core/pi-bot";
import { AGENT_TOOLS } from "../src/agent-tool-registry.ts";
import { AgentUsageStore } from "../src/stores/agent-usage-store.ts";
import { PlayerReview, type Breakdown } from "../src/capabilities/player-review.ts";
import { saveLink } from "../src/warcraftlogs-link.ts";
import { ENCHANT_ROWS } from "../src/game-data.ts";
import { enchantName, talentAt } from "../src/warcraftlogs-build.ts";
import { BOSS_GUIDES } from "../src/boss-guides.ts";
import { guideFor } from "../src/warcraftlogs-fight.ts";
import { StrategyStore } from "../src/stores/strategy-store.ts";
import { makeBossStrategy } from "@tiger/core/boss-strategy";
import { readPlayerReview } from "../src/warcraftlogs-player-review.ts";
import { wclRuntime } from "../src/warcraftlogs-reads.ts";
import { compareSheets, consumablesOf, onPlayer, pickRanked, roleOf, sheetOf, uptimesOf, windowsOf, type Ability, type Cast, type Hit, type Play } from "../src/warcraftlogs-player-review-math.ts";
import { compareHealers, healerSheetOf, manaOf, type Heal, type ManaCast } from "../src/warcraftlogs-player-review-healer.ts";
import { compareTanks, takenOf, tankSheetOf, type Blow } from "../src/warcraftlogs-player-review-tank.ts";
import { effectTools } from "./bound-tools.ts";
import { run as runEffect, runPure } from "./run-effect.ts";
import { CODE, ENV_SECRETS, FIGHTS, FakeWcl, GUILD, LEFT_ID, MEMBER_ID, NOW, QUOTA, addLeftMember, fixture, reportBody, testWclSearchTools, type Json } from "./warcraftlogs-fixture.ts";

const THEM = "QrStUvWx55556666";

const THIRD = "MnOpQrSt77778888";

const SELF = "SeLfSeLf11112222";

const FOURTH = "AbCdEfGh99990000";

const THEM_URL = `https://www.warcraftlogs.com/reports/${THEM}#fight=8`;

const CHANNEL = "700000000000000009";

const SPELLS = [[23_881, "Bloodthirst"], [1_680, "Whirlwind"], [12_328, "Death Wish"], [17_528, "Mighty Rage"], [7_386, "Sunder Armor"], [772, "Rend"], [17_534, "Healing Potion"], [15_407, "Mind Flay"], [1, "Melee"], [10_917, "Flash Heal"], [10_916, "Flash Heal"], [17_531, "Restore Mana"], [999, "Shadow Bolt"], [871, "Shield Wall"], [2_565, "Shield Block"]] as const;

const hit = (at: number, extra: Partial<Hit> = {}): Hit => ({ at, target: "1:0", name: "Boss", boss: true, amount: 100, tick: false, area: false, healthPct: null, ...extra });

const ability = (name: string, damage: number, landed: number, extra: Partial<Ability> = {}): Ability => ({ name, pet: false, damage, landed, crits: 0, misses: 0, glancing: 0, ...extra });

const casts = (name: string, every: number, until: number): Cast[] => Array.from({ length: Math.floor(until / every) }, (_, index) => ({ name, at: index * every + 1 }));

const play = (extra: Partial<Play> = {}): Play => ({ role: "damage", seconds: 200, total: 100_000, activeSeconds: 190, itemLevel: 62, abilities: [], casts: [], hardCasts: false, hits: [], deaths: [], buffs: [], pulledWith: [], weapon: null, kit: null, struck: null, debuffs: [], ...extra });

const aura = (name: string, pct: number, bands: readonly (readonly [number, number])[], icon: string | null = null) => ({ name, icon, pct, bands });

const steady = (seconds: number, every: number, extra: Partial<Hit> = {}): Hit[] => Array.from({ length: Math.floor(seconds / every) }, (_, index) => hit(index * every + 1, extra));

test("the gaps are computed from both players' numbers and ordered by estimated damage", () => {
  const you = sheetOf(play({
    total: 100_000, activeSeconds: 120,
    abilities: [ability("Bloodthirst", 20_000, 10)], casts: casts("Bloodthirst", 20, 200),
    hits: [hit(1), hit(11, { target: "2:1", name: "Add" }), hit(16), ...steady(200, 4).slice(6)],
  }));

  const ref = sheetOf(play({
    total: 200_000, activeSeconds: 190,
    abilities: [ability("Bloodthirst", 80_000, 33)], casts: casts("Bloodthirst", 6, 200),
    hits: [hit(1), hit(2, { target: "2:1", name: "Add" }), hit(3), ...steady(200, 3).slice(1)],
    debuffs: [{ name: "Rend", pct: 80 }],
  }));

  const { gaps, abilities, reference } = compareSheets(you, [ref]);

  assert.equal(reference?.dps, 1_000);
  assert.deepEqual(abilities.find(line => line.ability === "Bloodthirst")?.perMinute, { you: 3, ref: 9.9 });
  const estimated = gaps.flatMap(item => item.damagePerSecond === null ? [] : [item.damagePerSecond]);

  assert.deepEqual(estimated, [...estimated].sort((a, b) => b - a));
  assert.ok(gaps.some(item => item.area === "idle" && item.you === 60 && item.ref === 95));
  assert.ok(gaps.some(item => item.area === "ability" && item.you === 3 && item.ref === 9.9));
  assert.ok(gaps.some(item => item.area === "switching" && item.you === 7.5 && item.ref === 1));
  assert.ok(gaps.some(item => item.area === "debuff" && item.you === 0 && item.ref === 80 && item.damagePerSecond === null));
});

test("debuff uptime is the time on any target, from before the pull when only the removal shows", () => {
  const sunder = (target: string, on: boolean, at: number) => ({ name: "Sunder Armor", target, change: on ? "apply" as const : "remove" as const, at });

  assert.deepEqual(uptimesOf([sunder("1", true, 10), sunder("1", true, 20), sunder("2", true, 30), sunder("1", false, 50), sunder("2", false, 70), sunder("3", false, 5)], 100), [{ name: "Sunder Armor", pct: 65 }]);
  assert.deepEqual(uptimesOf([sunder("1", true, 40)], 100), [{ name: "Sunder Armor", pct: 60 }]);
  assert.deepEqual(uptimesOf([], 100), []);
});

test("a player who died early is measured as dead until the next action", () => {
  const you = sheetOf(play({ casts: casts("Bloodthirst", 10, 60), hits: steady(60, 5), deaths: [60] }));

  assert.deepEqual([you.diedAt, you.deadSeconds], [60, 140]);
  assert.ok(compareSheets(you, [sheetOf(play())]).gaps.some(item => item.area === "dead" && item.you === 140));
});

test("a part that was not read stays null, never 0", () => {
  const you = sheetOf(play({ casts: null, hits: null, buffs: null, pulledWith: null, debuffs: null, activeSeconds: null }));
  const found = compareSheets(you, [sheetOf(play())]);

  assert.deepEqual([you.activePct, you.switches, you.idle, you.perSecond, you.targets], [null, null, null, null, null]);
  assert.deepEqual([found.buffs, found.debuffs, found.cooldowns, found.windows, found.consumables.seen, found.consumables.potionUses], [null, null, null, null, null, null]);
});

test("a potion window compares its damage and casts with the rest of the fight", () => {
  const sheet = sheetOf(play({
    casts: [{ name: "Death Wish", at: 95 }, { name: "Mighty Rage", at: 100 }, { name: "Bloodthirst", at: 105 }, { name: "Bloodthirst", at: 111 }, { name: "Bloodthirst", at: 150 }],
    hits: [...steady(200, 1).map(item => ({ ...item, amount: item.at > 100 && item.at < 120 ? 300 : 100 })), hit(130, { healthPct: 15, amount: 0 })],
    buffs: [aura("Mighty Rage", 10, [[100, 120]]), aura("Death Wish", 15, [[95, 125]])],
  }));

  const [wish, rage] = windowsOf(sheet, ["Death Wish"]) ?? [];

  assert.equal(wish?.name, "Death Wish");
  assert.deepEqual([rage?.name, rage?.at, rage?.seconds], ["Mighty Rage", 100, 20]);
  assert.ok((rage?.perSecond ?? 0) > 280 && (rage?.restPerSecond ?? 0) < 110);
  assert.deepEqual(rage?.casts?.find(item => item.ability === "Bloodthirst"), { ability: "Bloodthirst", n: 2 });
  assert.deepEqual(rage?.with, ["Death Wish"]);
  assert.equal(rage?.inExecute, false);
  assert.equal(wish?.inExecute, false);
});

test("a consumable that was on before the pull is seen, and a potion used before the pull counts", () => {
  const sheet = sheetOf(play({ buffs: [aura("Mighty Rage", 8, [[0, 16]])], pulledWith: [{ name: "Elixir of the Mongoose", icon: "inv_potion_32.jpg" }] }));
  const [elixir, rage] = consumablesOf(sheet) ?? [];

  assert.deepEqual(elixir, { name: "Elixir of the Mongoose", kind: "elixir", uses: null, at: null, uptimePct: null, atPull: true });
  assert.deepEqual(rage, { name: "Mighty Rage", kind: "potion", uses: 1, at: [0], uptimePct: 8, atPull: true });
});

test("a buff table that lacks every aura of the pull is not the player's own, so it is not measured", () => {
  const pulled = [{ name: "Well Fed", icon: null }];

  assert.equal(onPlayer([aura("Battle Shout", 90, [[0, 180]])], pulled), null);
  assert.equal(onPlayer([aura("Well Fed", 100, [[0, 200]])], pulled)?.length, 1);
  assert.equal(onPlayer([aura("Battle Shout", 90, [[0, 180]])], [])?.length, 1);
});

test("a player with no consumable seen gets the references' consumables as not seen", () => {
  const ref = sheetOf(play({ casts: [{ name: "Mighty Rage", at: 5 }], buffs: [aura("Flask of the Titans", 100, [[0, 200]])], pulledWith: [{ name: "Well Fed", icon: null }] }));
  const { consumables, gaps } = compareSheets(sheetOf(play()), [ref]);

  assert.deepEqual(consumables.seen, []);
  assert.deepEqual(consumables.missing?.map(item => [item.name, item.kind, item.usedBy, item.of]), [["Flask of the Titans", "flask", 1, 1], ["Mighty Rage", "potion", 1, 1], ["Well Fed", "food", 1, 1]]);
  assert.deepEqual([consumables.potionUses, consumables.potionsPossible], [0, 2]);
  assert.ok(gaps.some(item => item.area === "consumable" && item.what.startsWith("Flask of the Titans not seen")));
});

test("the references are higher, alike in length and item level, one per guild and never our own", () => {
  const row = (amount: number, seconds: number, itemLevel: number, guild: number) => ({ code: `code${amount}`, fightID: 1, amount, seconds, itemLevel, guild });
  const rows = [row(3_000, 90, 80, 1), row(1_500, 205, 63, 2), row(1_400, 300, 62, 3), row(1_450, 200, 62, 2), row(1_100, 200, 62, 4), row(2_000, 200, 62, GUILD)];
  const picked = pickRanked(rows, { dps: 1_000, seconds: 200, itemLevel: 62 }, GUILD);

  assert.deepEqual(picked.map(item => item.amount), [1_450, 1_400, 3_000]);
  assert.deepEqual(pickRanked(rows, { dps: 1_480, seconds: 200, itemLevel: 62 }, GUILD).map(item => item.guild), [1]);
  assert.deepEqual(pickRanked(rows, { dps: 2_900, seconds: 200, itemLevel: 62 }, GUILD).map(item => item.amount), [3_000]);
  assert.deepEqual(pickRanked(rows, { dps: 4_000, seconds: 200, itemLevel: 62 }, GUILD), []);
});

interface Player {
  readonly id: number;
  readonly name: string;
  readonly type: string;
  readonly spec: string;
  readonly total: number;
  readonly active?: number;
}

const OURS: readonly Player[] = [
  { id: 11, name: "Brak Stone", type: "Warrior", spec: "Fury", total: 126_000, active: 176_400 },
  { id: 12, name: "Oren Pike", type: "Warrior", spec: "Fury", total: 189_000 },
  { id: 13, name: "Hesper Vale", type: "Priest", spec: "Holy", total: 10_000 },
  { id: 14, name: "Mira Brook", type: "Rogue", spec: "Combat", total: 100_000 },
  { id: 15, name: "Tor Wall", type: "Warrior", spec: "Protection", total: 60_000 },
  { id: 16, name: "Gil Moss", type: "Warrior", spec: "Protection", total: 50_000 },
  { id: 17, name: "Sela Dawn", type: "Priest", spec: "Holy", total: 0 },
];

const THEIRS: readonly Player[] = [
  { id: 21, name: "Zorvak", type: "Warrior", spec: "Fury", total: 240_000, active: 190_000 },
  { id: 22, name: "Velk", type: "Priest", spec: "Holy", total: 0 },
  { id: 23, name: "Durn", type: "Warrior", spec: "Protection", total: 70_000 },
];

const OTHERS: readonly Player[] = [{ id: 31, name: "Quillon", type: "Warrior", spec: "Fury", total: 250_000, active: 230_000 }];

const FOREIGN = ["Zorvak", "Quillon", "Velk", "Durn"];

const HEALERS = ["Hesper Vale", "Sela Dawn", "Velk"];

const TANKS = ["Tor Wall", "Gil Moss", "Durn"];

const HEALER_IDS: ReadonlySet<number> = new Set([13, 17, 22]);

const TANK_IDS: ReadonlySet<number> = new Set([15, 16, 23]);

type Variables = Readonly<Record<string, Json>>;

type Kind = "fight" | "master" | "player" | "hits" | "heals" | "taken" | "enemies" | "adds" | "moment";

interface Options {
  readonly rankPages?: (page: number) => Json;
  readonly kills?: readonly { readonly code: string; readonly seconds: number; readonly guild: number; readonly players: readonly { readonly name: string; readonly class: string; readonly spec: string; readonly percentile: number | null }[] }[];
  readonly percentiles?: Readonly<Record<string, number>>;
  readonly rankings?: Json[];
  readonly deaths?: Json[];
  readonly rosters?: Readonly<Record<string, readonly Player[]>>;
  readonly events?: (variables: Variables) => Partial<Record<"casts" | "debuffs" | "hits" | "buffs" | "heals" | "taken", Json[]>>;
  readonly pullRoster?: (fight: Json | undefined) => readonly Player[] | undefined;
  readonly tableHealed?: number;
  readonly tableOverheal?: number | null;
  readonly noDamage?: boolean;
  readonly partial?: Kind | undefined;
  readonly broken?: (variables: Variables) => boolean;
  readonly pullInfo?: (variables: Variables) => Record<string, Json>;
  readonly moment?: (variables: Variables) => Partial<Record<"mine" | "auras" | "hurt", { readonly data: Json[]; readonly nextPageTimestamp: number | null }>>;
  readonly enemies?: (variables: Variables) => Record<string, Json>;
  readonly boss?: string;
  readonly addsCut?: boolean;
  readonly castsCut?: boolean;
  readonly abilities?: (variables: Variables) => Json | undefined;
  readonly struck?: (variables: Variables) => Json | undefined;
  readonly damageEntries?: (variables: Variables) => Json[] | undefined;
}

const rosterOf = (code: Json | undefined, options: Options): readonly Player[] =>
  options.rosters?.[String(code)] ?? (code === THEM ? THEIRS : code === THIRD ? OTHERS : OURS);

const guildOf = (code: Json | undefined): Json => {
  if (code === CODE) return { id: GUILD };

  if (code === THEM) return { id: 111 };

  if (code === THIRD) return { id: 222 };

  return code === FOURTH ? { id: 333 } : null;
};

const fightOf = (code: Json | undefined, fight: Json | undefined) => {
  if (code === THEM) return { encounterID: 601, start: 900, seconds: 200 };

  if (code !== CODE) return { encounterID: 601, start: 500, seconds: 250 };

  return fight === 5 ? { encounterID: 602, start: 2_400, seconds: 300 } : { encounterID: 601, start: 1_500, seconds: 252 };
};

const answer = (report: Json): Json => ({ reportData: { report }, rateLimitData: QUOTA });

const masterData = (roster: readonly Player[]): Json => ({
  actors: [{ id: 1, name: "Rage Winterchill", type: "NPC", subType: "Boss" }, { id: 2, name: "Ghoul", type: "NPC", subType: "NPC" }, ...roster.map(player => ({ id: player.id, name: player.name, type: "Player", subType: player.type }))],
  abilities: SPELLS.map(([gameID, name]) => ({ gameID, name })),
});

function contextBody(variables: Variables, options: Options): Json {
  const code = variables["code"];
  const { encounterID, start, seconds } = fightOf(code, variables["fight"]);
  const roster = options.pullRoster?.(variables["fight"]) ?? rosterOf(code, options);
  const listed = (names: readonly string[]): Json => ({ characters: roster.filter(player => names.includes(player.name) && player.spec !== "Shadow").map(player => ({ name: player.name, rankPercent: 60 })) });

  return answer({
    startTime: Date.parse("2026-12-14T01:55:00Z"),
    guild: guildOf(code),
    fights: [{ encounterID, difficulty: 1, size: 20, kill: true, startTime: start * 1_000, endTime: (start + seconds) * 1_000 }],
    masterData: masterData(roster),
    damage: { data: { entries: options.damageEntries?.(variables) ?? roster.map(player => ({ name: player.name, id: player.id, type: player.type, icon: `${player.type}-${player.spec}`, itemLevel: 62, total: player.total, activeTime: player.active ?? 200_000 })) } },
    healing: { data: { entries: roster.filter(player => HEALER_IDS.has(player.id)).map(player => ({ name: player.name, id: player.id, type: player.type, icon: `${player.type}-${player.spec}`, itemLevel: 62, total: options.tableHealed ?? 24_600, overheal: options.tableOverheal === undefined ? 36_900 : options.tableOverheal, activeTime: 126_000 })) } },
    deaths: { data: { entries: code === CODE ? options.deaths ?? [] : [] } },
    ranks: { data: [{ roles: { dps: { characters: [{ name: "Brak Stone", rankPercent: 18 }, { name: "Mira Brook", rankPercent: 40 }, ...roster.flatMap(player => options.percentiles?.[player.name] === undefined ? [] : [{ name: player.name, rankPercent: options.percentiles[player.name] ?? null }])] }, healers: listed(HEALERS), tanks: listed(TANKS) } }] },
  });
}

const row = (name: string, total: number, hitCount: number, extra: Record<string, Json> = {}): Json => ({ name, total, hitCount, tickCount: 0, critHitCount: 2, critTickCount: 0, missCount: 0, tickMissCount: 0, hitdetails: [{ type: "Hit", count: hitCount }], ...extra });

const band = (name: string, from: number, start: number, end: number, uptime: number, icon = "spell_holy.jpg"): Json => ({ name, abilityIcon: icon, totalUptime: uptime * 1_000, bands: [{ startTime: from + start * 1_000, endTime: from + end * 1_000 }] });

const steps = (every: number, until: number): number[] => Array.from({ length: Math.floor((until - 3) / every) + 1 }, (_, index) => 3 + index * every);

function roleCasts(variables: Variables): Json[] {
  const from = Number(variables["start"]);
  const source = Number(variables["source"]);
  const good = variables["code"] !== CODE;
  const cast = (id: number, at: number, extra: Record<string, Json> = {}): Json => ({ timestamp: from + at * 1_000, type: "cast", abilityGameID: id, sourceID: source, ...extra });

  if (TANK_IDS.has(source)) return [...steps(6, 190).map(at => cast(2_565, at)), ...good ? [cast(871, 30)] : []];

  if (!HEALER_IDS.has(source)) return [];
  const [id, cost, max, drop] = good ? [10_916, 315, 6_000, 80] : [10_917, 380, 8_000, 150];

  return steps(good ? 4 : 6, good ? 195 : 243).map((at, index) => cast(id ?? 0, at, { resourceActor: 1, classResources: [{ amount: (max ?? 0) - index * (drop ?? 0), max: max ?? 0, type: 0, cost: cost ?? 0 }] }));
}

function healsBody(variables: Variables, options: Options): Json {
  const source = Number(variables["source"]);
  const good = variables["code"] !== CODE;
  const from = Number(variables["start"]);
  const data = roleCasts(variables).map((_, index) => ({ timestamp: from + (3 + index * (good ? 4 : 6)) * 1_000, type: "heal", sourceID: source, targetID: index % 2 === 0 ? good ? 23 : 15 : 14, abilityGameID: good ? 10_916 : 10_917, amount: good ? 900 : 600, overheal: good ? 100 : 900 }));

  return answer({ events: { data: [...data, ...options.events?.(variables).heals ?? []], nextPageTimestamp: null } });
}

const SWINGS: Readonly<Record<"ours" | "theirs", readonly number[]>> = { ours: [1, 1, 4, 7, 8, 15, 0, 2], theirs: [1, 4, 4, 7, 8, 1, 0, 4] };

const SWING_AMOUNT = new Map([[1, 1_000], [2, 2_000], [4, 800], [15, 1_500]]);

function takenBody(variables: Variables, options: Options): Json {
  const source = Number(variables["source"]);
  const from = Number(variables["start"]);
  const good = variables["code"] !== CODE;
  const pattern = SWINGS[good ? "theirs" : "ours"];
  const blow = (at: number, sourceID: number, abilityGameID: number, hitType: number, amount: number): Json => ({ timestamp: from + at * 1_000, type: "damage", sourceID, targetID: source, abilityGameID, hitType, amount, resourceActor: 2, hitPoints: 4_000, maxHitPoints: 8_000 });
  const swings = Array.from({ length: source === 16 ? 20 : good ? 99 : 125 }, (_, index) => blow(2 + index * 2, 1, 1, pattern[index % 8] ?? 1, SWING_AMOUNT.get(pattern[index % 8] ?? 1) ?? 0));
  const bolts = Array.from({ length: 19 }, (_, index) => blow(5 + index * 10, 2, 999, 1, 500));

  return answer({ events: { data: [...swings, ...bolts, ...options.events?.(variables).taken ?? []], nextPageTimestamp: null } });
}

function playerBody(variables: Variables, options: Options): Json {
  const from = Number(variables["start"]);
  const good = variables["code"] !== CODE;
  const source = Number(variables["source"]);
  const cast = (id: number, at: number): Json => ({ timestamp: from + at * 1_000, type: "cast", abilityGameID: id, sourceID: source });
  const every = good ? 6 : 14;
  const debuff = (id: number, type: string, at: number): Json => ({ timestamp: from + at * 1_000, type, sourceID: source, targetID: 1, abilityGameID: id });
  const changed = options.events?.(variables);

  const role = HEALER_IDS.has(source) || TANK_IDS.has(source);
  const worn = good ? ["Flask of Distilled Wisdom", "Battle Shout"] : ["Battle Shout"];

  const struck: Json = options.struck?.(variables) ?? { data: { entries: [{ name: "Shadow Bolt", guid: 999, total: 1_500, hitCount: 3, tickCount: 0 }] } };

  if (role) return answer({
    taken: struck,
    abilities: options.abilities?.(variables) ?? { data: options.noDamage === true ? [] : { entries: [] } },
    buffs: { data: { auras: [...worn.map(name => band(name, from, 0, 200, 200)), ...good && TANK_IDS.has(source) ? [band("Shield Wall", from, 30, 40, 10)] : [], ...changed?.buffs ?? []] } },
    debuffs: { data: [], nextPageTimestamp: null },
    casts: { data: [...roleCasts(variables), ...changed?.casts ?? []], nextPageTimestamp: null },
    pull: { data: [{ type: "combatantinfo", auras: worn.map(name => ({ name, icon: "spell_holy.jpg" })), gear: [], ...options.pullInfo?.(variables) }] },
  });

  return answer({
    taken: struck,
    abilities: options.abilities?.(variables) ?? { data: { entries: [
      row("Melee", good ? 100_000 : 60_000, 60, { actor: source, missCount: good ? 1 : 10, hitdetails: [{ type: "Glancing Blow", count: 20 }] }),
      row("Bloodthirst", good ? 90_000 : 36_000, good ? 30 : 18, { actor: source }),
      { name: "Power Infusion", subentries: [row("Whirlwind", good ? 50_000 : 26_000, 12, { actor: source })] },
      ...good ? [] : [row("Claw", 4_000, 8, { actor: 99 })],
    ] } },
    buffs: { data: { auras: good
      ? [band("Flask of the Titans", from, 0, 200, 200, "inv_potion_62.jpg"), band("Well Fed", from, 0, 200, 200, "inv_misc_food_01.jpg"), band("Battle Shout", from, 0, 200, 200), band("Death Wish", from, 2, 32, 30), band("Mighty Rage", from, 100, 120, 20), band("Power Infusion", from, 2, 17, 15)]
      : [band("Battle Shout", from, 0, 100, 100), band("Death Wish", from, 40, 70, 30), ...changed?.buffs ?? []] } },
    debuffs: { data: changed?.debuffs ?? [debuff(772, "applydebuff", 10), debuff(772, "removedebuff", good ? 170 : 60), ...good ? [debuff(7_386, "applydebuff", 5), debuff(7_386, "removedebuff", 180)] : []], nextPageTimestamp: null },
    casts: { data: [...Array.from({ length: Math.floor(190 / every) }, (_, index) => cast(23_881, 3 + index * every)), cast(12_328, good ? 2 : 40), ...good ? [cast(17_528, 100)] : [], ...changed?.casts ?? []], nextPageTimestamp: null },
    pull: { data: [{ type: "combatantinfo", auras: good ? [{ name: "Flask of the Titans", icon: "inv_potion_62.jpg" }, { name: "Well Fed", icon: "inv_misc_food_01.jpg" }] : [], gear: Array.from({ length: 19 }, (_, slot) => ({ id: slot, temporaryEnchant: slot === 15 && good ? 25 : null })), ...options.pullInfo?.(variables) }] },
  });
}

function hitsBody(variables: Variables, options: Options): Json {
  const from = Number(variables["start"]);
  const source = Number(variables["source"]);
  const every = variables["code"] === CODE ? 4 : 3;
  const data = Array.from({ length: Math.floor(190 / every) }, (_, index) => ({ timestamp: from + (1 + index * every) * 1_000, type: "damage", sourceID: source, targetID: index % 9 === 4 ? 2 : 1, targetInstance: 1, abilityGameID: 1, amount: 500, resourceActor: 2, hitPoints: 100 - index, maxHitPoints: 100 }));

  return answer({ events: { data: [...data, ...options.events?.(variables).hits ?? []], nextPageTimestamp: null } });
}

function enemiesBody(variables: Variables, options: Options): Json {
  const from = Number(variables["start"]);
  const cast = (at: number, type: string, abilityGameID: number, sourceID: number): Json => ({ timestamp: from + at * 1_000, type, sourceID, abilityGameID });

  return answer({
    fights: [{ enemyNPCs: [{ id: 1, instanceCount: 1 }, { id: 2, instanceCount: 3 }] }],
    casts: { data: [cast(10, "cast", 999, 1), cast(38, "begincast", 999, 1), cast(40, "cast", 999, 1), cast(70, "cast", 999, 1), cast(100, "cast", 999, 1)], nextPageTimestamp: options.castsCut === true ? from + 110_000 : null },
    deaths: { data: [{ timestamp: from + 50_000, type: "death", targetID: 2, targetInstance: 1 }, { timestamp: from + 90_000, type: "death", targetID: 2, targetInstance: 2 }], nextPageTimestamp: null },
    ...options.enemies?.(variables),
  });
}

function addsBody(variables: Variables, options: Options): Json {
  const from = Number(variables["start"]);
  const hitAt = (at: number, targetInstance: number): Json => ({ timestamp: from + at * 1_000, type: "damage", sourceID: 11, targetID: 2, targetInstance, abilityGameID: 1, amount: 10 });

  return answer({ a0: { data: [hitAt(20, 1), hitAt(25, 2), hitAt(30, 1), hitAt(60, 3)], nextPageTimestamp: options.addsCut === true ? from + 70_000 : null } });
}

function momentBody(variables: Variables, options: Options): Json {
  const from = Number(variables["from"]);
  const source = Number(variables["source"]);
  const changed = options.moment?.(variables);

  return answer({
    mine: changed?.mine ?? { data: [
      { timestamp: from + 2_000, type: "cast", sourceID: source, targetID: 1, abilityGameID: 23_881, resourceActor: 1, classResources: [{ amount: 500, max: 2_000, type: 0 }] },
      { timestamp: from + 9_000, type: "cast", sourceID: source, targetID: 14, abilityGameID: 1_680 },
    ], nextPageTimestamp: null },
    auras: changed?.auras ?? { data: [
      { timestamp: from + 3_000, type: "applybuff", sourceID: source, targetID: source, abilityGameID: 12_328 },
      { timestamp: from + 4_000, type: "removebuff", sourceID: source, targetID: 14, abilityGameID: 12_328 },
    ], nextPageTimestamp: null },
    hurt: changed?.hurt ?? { data: [{ timestamp: from + 5_000, type: "damage", sourceID: 1, targetID: source, abilityGameID: 999, amount: 700, resourceActor: 2, hitPoints: 3_000, maxHitPoints: 6_000 }], nextPageTimestamp: null },
  });
}

const ranked = (name: string, amount: number, seconds: number, code: string, fightID: number, guild: number | null): Json =>
  ({ name, amount, duration: seconds * 1_000, bracketData: 62, report: { code, fightID }, guild: guild === null ? null : { id: guild } });

const RANKED = [ranked("Zorvak", 1_200, 200, THEM, 8, 111), ranked("Quillon", 1_000, 250, THIRD, 3, 222), ranked("Oren Pike", 900, 252, CODE, 4, GUILD)];

function world(options: Options = {}): FakeWcl {
  const wcl = new FakeWcl();

  return wcl
    .on("ReportFights", variables => ({ reportData: { report: variables["code"] === CODE ? reportBody(CODE, { fights: FIGHTS.map(fight => ({ ...fight, name: fight.name === "Rage Winterchill" ? options.boss ?? fight.name : fight.name })) }) : reportBody(THEM, { guild: 111, fights: [{ id: 8, encounterID: 601, name: "Rage Winterchill", difficulty: 1, size: 20, kill: true, startTime: 900_000, endTime: 1_100_000 }] }) }, rateLimitData: QUOTA }))
    .on("FightAbilityTable", () => ({ reportData: { report: { table: { data: { entries: [{ name: "Shadow Bolt", guid: 999, total: 9_000, hitCount: 18 }, { name: "Melee", guid: 1, total: 4_000, hitCount: 40 }] } } } }, rateLimitData: QUOTA }))
    .on("Query", variables => {
      if (options.broken?.(variables) === true) return new Response("bad", { status: 503 });

      const { query } = wcl.calls.at(-1) ?? { query: "" };

      if (query.includes("fightRankings")) return { worldData: { p2: { fightRankings: { rankings: (options.kills ?? []).map(kill => ({ duration: kill.seconds * 1_000, report: { code: kill.code, fightID: 1 }, guild: { id: kill.guild } })) } } }, rateLimitData: QUOTA };

      if (query.includes("ReviewParses")) return {
        reportData: Object.fromEntries([...query.matchAll(/\b(r\d+): report\(code: "(\w+)"/gu)].map(([, alias, code]) => [alias, { ranks: { data: [{ roles: { dps: { characters: (options.kills?.find(kill => kill.code === code)?.players ?? []).map(({ percentile, ...player }) => ({ ...player, rankPercent: percentile ?? "-" })) } } }] } }])),
        rateLimitData: QUOTA,
      };

      const listed = options.rankings ?? (variables["class"] === "Priest" ? [ranked("Velk", 200, 200, THEM, 8, 111)] : variables["spec"] === "Protection" ? [ranked("Durn", 350, 200, THEM, 8, 111)] : RANKED);

      if ("class" in variables && options.rankPages !== undefined) return { worldData: Object.fromEntries([...wcl.calls.at(-1)?.query.matchAll(/\bp(\d+): encounter/gu) ?? []].map(([, page]) => [`p${page}`, { characterRankings: options.rankPages?.(Number(page)) ?? null }])), rateLimitData: QUOTA };

      if ("class" in variables) return { worldData: { e0: { characterRankings: { rankings: listed } }, e1: { characterRankings: { rankings: listed } } }, rateLimitData: QUOTA };

      const events: Kind = Match.value(variables["kind"]).pipe(
        Match.withReturnType<Kind>(),
        Match.when("Healing", () => "heals"),
        Match.when("DamageTaken", () => "taken"),
        Match.orElse(() => "hits"),
      );

      const around: Kind = "from" in variables ? "moment" : "a0" in variables ? "adds" : "enemies";

      const kindOf = (): Kind => {
        if ("pull" in variables) return around;

        if ("filter" in variables) return "player";

        if ("source" in variables) return events;

        return "fight" in variables ? "fight" : "master";
      };

      const kind = kindOf();
      const read = { player: playerBody, hits: hitsBody, heals: healsBody, taken: takenBody, fight: contextBody, enemies: enemiesBody, adds: addsBody, moment: momentBody };
      const body = kind === "master" ? answer({ masterData: masterData(rosterOf(variables["code"], options)) }) : read[kind](variables, options);

      return options.partial === kind ? Response.json({ data: body, errors: [{ message: "Some of it failed" }] }) : body;
    });
}

const Reply = Schema.Struct({ status: Schema.String, notes: Schema.Array(Schema.String), ...PlayerReview.fields });

async function setup(options: Options = {}) {
  const f = fixture();
  const wcl = world(options);
  const character = f.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, ?, ?, ?, 'melee', ?)");

  character.run(MEMBER_ID, "Brak", "Stone", "warrior", "fury", 1);
  assert.equal((await runEffect(f.db, saveLink({ raidId: 1, code: CODE, method: "manual", actor: "officer", now: NOW, replace: false }))).outcome, "linked");

  const call = async (args: Record<string, Json>, input: { readonly requester?: string; readonly requestText?: string } = {}) => {
    const env = { DB: f.db, ...ENV_SECRETS };
    const tools = effectTools(env, testWclSearchTools(env, withDiscordGlobalLimit(wcl.fetch, createDiscordGlobalLimit()), { requester: input.requester ?? MEMBER_ID, requestId: "run-1", channelId: CHANNEL, now: NOW, requestText: input.requestText ?? "help me with my DPS" }));
    const tool = tools.find(item => item.definition.function.name === "review_player");

    if (tool === undefined) throw new Error("No review_player");
    const text = await runPure(tool.run(JSON.stringify(args), { id: "call-1" }));

    return { text, body: Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(JSON.parse(text)) };
  };

  return { f, wcl, character, call };
}

const review = (body: Record<string, Json>) => Schema.decodeUnknownSync(Reply)(body);

function anyBreakdown(body: Record<string, Json>): Breakdown {
  const found = review(body).players[0]?.breakdown;

  if (found === undefined) throw new Error(`No breakdown: ${JSON.stringify(body)}`);

  return found;
}

function breakdown(body: Record<string, Json>): Extract<Breakdown, { readonly role: "damage" }> {
  const found = anyBreakdown(body);

  if (found.role !== "damage") throw new Error(`Not a damage review: ${JSON.stringify(body)}`);

  return found;
}

test("a member reads their own boss breakdown in a DM, and no name of another guild comes out", async () => {
  const { call, wcl } = await setup();
  const { text, body } = await call({ boss: "winterchill" });

  assert.partialDeepStrictEqual(AGENT_TOOLS.review_player, { access: "read", who: "member", where: "anywhere", private: true });
  assert.equal(review(body).status, "ok", text);
  const found = breakdown(body);

  for (const name of FOREIGN) assert.equal(text.includes(name), false, name);
  assert.equal(review(body).players[0]?.name, "Brak Stone");
  assert.deepEqual([found.you.dps, found.you.activePct, found.you.petPct !== null && found.you.petPct > 0], [500, 70, true]);
  assert.deepEqual(found.references.map(item => [item.from, item.dps, item.aheadPct]), [["public", 1_000, 100], ["public", 1_200, 140]]);
  assert.ok(found.references.every(item => item.report?.includes("#fight=") === true && item.externals?.includes("Power Infusion") === true));
  assert.ok(found.abilities.some(line => line.ability === "Pet: Claw"));
  assert.ok(found.abilities.some(line => line.ability === "Whirlwind"));
  assert.deepEqual(found.debuffs, [{ name: "Rend", you: 20, ref: 72 }]);
  assert.deepEqual(found.cooldowns?.find(line => line.name === "Death Wish")?.you, { uses: 1, firstAt: 40 });
  assert.deepEqual(found.consumables.seen, []);
  assert.deepEqual(found.consumables.missing?.map(item => item.name).sort(), ["Flask of the Titans", "Mighty Rage", "Well Fed"]);
  assert.deepEqual([found.consumables.weaponEnchant, found.consumables.referencesWithWeaponEnchant], [{ mainHand: null, offHand: null }, 2]);
  assert.ok(found.gaps.some(item => item.area === "ability" && item.what.startsWith("Bloodthirst")));
  assert.ok(wcl.calls.some(item => item.variables["filter"] === 'source.name = "Brak Stone"'), "a filter expression cannot use the report actor number");
  assert.ok(wcl.calls.length <= 20, `${wcl.calls.length} requests`);
  const again = wcl.calls.length;

  await call({ boss: "winterchill" });
  assert.equal(wcl.calls.length, again, "the second review comes from the cache");
});

test("only a current member can read a review", async () => {
  const { call, f, wcl } = await setup();

  addLeftMember(f.database);

  for (const requester of [LEFT_ID, "499999999999999999"]) assert.match(String((await call({}, { requester })).body["error"]), /Only guild members/u);
  assert.equal(wcl.calls.length, 0);
});

test("without a boss the night is one line per kill with the gap to higher players", async () => {
  const { call } = await setup();
  const { text, body } = await call({});
  const found = review(body);
  const [player] = found.players;

  assert.equal(found.scope, "night", text);
  assert.deepEqual(player?.fights?.map(line => line.role === "damage" ? [line.boss, line.dps, line.reference?.from] : []), [["Rage Winterchill", 500, "public"], ["Anetheron", 420, "public"]]);
  assert.equal(player?.fights?.[0]?.role === "damage" ? player.fights[0].percentile : null, 18);
  assert.deepEqual(player?.mostToGain?.[0], { boss: "Anetheron", damagePerSecond: 680 });
  assert.equal(found.raidHours, 2);
});

test("with no public kill the best player of the same spec in our raid is the reference", async () => {
  const { call } = await setup({ rankings: [] });
  const { body } = await call({ fight: 4 });

  assert.deepEqual(breakdown(body).references.map(item => [item.from, item.label, item.dps]), [["raid", "Oren Pike", 750]]);
  assert.match(review(body).notes.join(" "), /best player of the same spec in our raid/u);
});

test("a failed read makes a partial answer with the part left null", async () => {
  const { call } = await setup({ broken: variables => variables["code"] === CODE && "source" in variables && !("filter" in variables) });
  const { body } = await call({ fight: 4 });
  const found = breakdown(body);

  assert.equal(review(body).status, "partial");
  assert.deepEqual([found.you.switches, found.you.longestIdle, found.you.targets], [null, null, null]);
  assert.equal(found.you.dps, 500);
});

test("when the reference reads hang, the player still gets their own numbers as a partial answer", async () => {
  const { f, wcl } = await setup();

  const slow: typeof fetch = async (input, init) => {
    const body = Predicate.isString(init?.body) ? init.body : "";

    if (body.includes("ReviewRankings")) return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));

    if (body.includes('"source":12')) await setTimeout(50);

    return wcl.fetch(input, init);
  };

  const rt = await runEffect(f.db, wclRuntime(ENV_SECRETS, slow, NOW, { readMs: 2_000 }));
  const read = await runEffect(f.db, readPlayerReview(rt, 1, { player: undefined, boss: undefined, fight: 4, compareWith: undefined, parse: undefined, window: null, requester: MEMBER_ID, linked: new Map() }));

  if (!("data" in read)) throw new Error(read.message);
  assert.equal(read.status, "partial");
  assert.equal(read.data.players[0]?.breakdown?.role === "damage" ? read.data.players[0].breakdown.you.dps : null, 500);
  assert.deepEqual(read.data.players[0]?.breakdown?.references.map(item => item.label), ["Oren Pike"], "time is left for the reference from our raid");
  assert.match(read.notes.join(" "), /slow/u);
});

test("a name that is not in the fights is refused", async () => {
  const { call } = await setup();

  assert.equal((await call({ player: "Nobody" })).body["status"], "no_such_player");
});

test("each of the caller's characters in the report is reviewed", async () => {
  const { call, character } = await setup();

  character.run(MEMBER_ID, "Mira", "Brook", "rogue", "combat", 0);
  const found = review((await call({})).body);

  assert.deepEqual(found.players.map(player => player.name), ["Brak Stone", "Mira Brook"]);
});

test("a death is in the breakdown", async () => {
  const { call } = await setup({ deaths: [{ id: 11, name: "Brak Stone", deathTime: 1_750_000 }] });
  const found = breakdown((await call({ fight: 4 })).body);

  assert.deepEqual([found.you.diedAt, found.you.deadSeconds, found.you.dps], [250, 2, 500]);
});

test("a pasted link is the comparison, only when someone pasted it, with their names hidden", async () => {
  const { call } = await setup();
  const refused = await call({ compareWith: THEM_URL });

  assert.equal(refused.body["status"], "no_report");
  const { text, body } = await call({ compareWith: THEM_URL }, { requestText: `why is my damage so much lower than ${THEM_URL}` });
  const found = breakdown(body);

  assert.deepEqual(found.references.map(item => [item.from, item.label, item.dps]), [["link", "Linked reference 1", 1_200]]);
  assert.equal(found.fight, 4);
  assert.equal(text.includes("Zorvak"), false);
});

test("consumables are not measured when the casts, or both aura reads, are missing", () => {
  const ref = sheetOf(play({ buffs: [aura("Flask of the Titans", 100, [[0, 200]])], casts: [{ name: "Mighty Rage", at: 5 }] }));

  for (const you of [play({ casts: null, pulledWith: [{ name: "Well Fed", icon: null }] }), play({ buffs: null, pulledWith: null })]) {
    const { consumables, gaps } = compareSheets(sheetOf(you), [ref]);

    assert.deepEqual([consumables.seen, consumables.missing, consumables.potionUses], [null, null, null]);
    assert.deepEqual(gaps.filter(item => item.area === "potion" || item.area === "consumable"), []);
  }
});

test("a debuff refreshed or removed without its application counts only what the log proves", () => {
  const rend = (change: "apply" | "held" | "remove", at: number) => ({ name: "Rend", target: "1", change, at });

  assert.deepEqual(uptimesOf([rend("held", 50), rend("remove", 60)], 100), [{ name: "Rend", pct: 60 }]);
  assert.deepEqual(uptimesOf([rend("apply", 10), rend("remove", 20), rend("remove", 90)], 100), [{ name: "Rend", pct: 10 }]);
});

test("an empty debuff reply is not measured, and a debuff that raiders share is never pinned on one of them", async () => {
  const empty = await setup({ events: variables => variables["code"] === CODE ? { debuffs: [] } : {} });
  const nothing = breakdown((await empty.call({ fight: 4 })).body);

  assert.equal(nothing.debuffs, null);
  assert.deepEqual(nothing.gaps.filter(item => item.area === "debuff"), []);
  const { body } = await (await setup()).call({ fight: 4 });

  assert.deepEqual(breakdown(body).debuffs?.map(line => line.name), ["Rend"]);
  assert.match(review(body).notes.join(" "), /several raiders share/u);
});

test("time dead is counted once, not again as idle time or slow casts", () => {
  const ref = sheetOf(play({ abilities: [ability("Bloodthirst", 80_000, 33)], casts: casts("Bloodthirst", 6, 200), hits: steady(200, 3), buffs: [aura("Battle Shout", 95, [[0, 190]])] }));

  const you = sheetOf(play({ total: 50_000, activeSeconds: 95, deaths: [100], abilities: [ability("Bloodthirst", 40_000, 16)], casts: casts("Bloodthirst", 6, 96), hits: steady(96, 3) }));
  const found = compareSheets(you, [ref]);

  assert.deepEqual(found.gaps.filter(item => item.area === "idle" || item.area === "ability" || item.area === "buff"), []);
  assert.equal(found.you.activePct, 95);
});

test("a reply that came with errors is not kept for the next review", async () => {
  for (const partial of ["fight", "master", "player", "hits"] as const) {
    const { call, wcl } = await setup({ partial });

    await call({ fight: 4 });
    const first = wcl.calls.length;

    assert.notEqual(review((await call({ fight: 4 })).body).status, "ok", partial);
    assert.ok(wcl.calls.length > first, `${partial} was cached`);
  }
});

test("names and abilities are read once for each report, and not for the night view", async () => {
  const { call, wcl } = await setup();
  const masters = (): string[] => wcl.calls.filter(item => item.query.includes("masterData")).map(item => String(item.variables["code"]));

  await call({});
  assert.deepEqual(masters(), []);
  await call({ fight: 4 });
  assert.deepEqual(masters().sort(), [THIRD, CODE, THEM].sort());
});

const FURY = (id: number, name: string, total: number): Player => ({ id, name, type: "Warrior", spec: "Fury", total });

const labels = async (options: Options, args: Record<string, Json> = { fight: 4 }, requestText?: string) =>
  breakdown((await (await setup(options)).call(args, requestText === undefined ? {} : { requestText })).body).references.map(item => [item.from, item.dps]);

test("a reference is never the player themself, and is really ahead in the opened fight", async () => {
  assert.deepEqual(await labels({ rankings: [ranked("Brak Stone", 1_500, 250, SELF, 1, null)], rosters: { [SELF]: [FURY(41, "Brak Stone", 375_000)] } }), [["raid", 750]]);
  assert.deepEqual(await labels({ rankings: [ranked("Zorvak", 1_200, 200, THEM, 8, 111)], rosters: { [THEM]: [FURY(21, "Zorvak", 80_000)] } }), [["raid", 750]]);
  assert.deepEqual(await labels({ rosters: { [THEM]: [FURY(21, "Zorvak", 80_000)] } }, { compareWith: THEM_URL }, `compare me with ${THEM_URL}`), []);
});

test("every candidate is tried until there are three references", async () => {
  const rankings = [
    ranked("Zorvak", 1_200, 252, THEM, 8, 111), ranked("Quillon", 1_100, 252, THIRD, 3, 222),
    ranked("Gone", 1_000, 253, SELF, 1, 444), ranked("Away", 1_000, 260, SELF, 2, 555), ranked("Tamsin", 1_000, 270, FOURTH, 1, 333),
  ];

  assert.equal((await labels({ rankings, rosters: { [FOURTH]: [FURY(51, "Tamsin", 250_000)] } })).length, 3);
});

const LADDER = Array.from({ length: 200 }, (_, index) => ({ name: `Rung ${index}`, code: `Ladder${String(index).padStart(10, "0")}`, amount: 1_400 - index * 5 }));

const ladder = (percentile: (index: number) => number, pages = 2): Options => ({
  rosters: Object.fromEntries(LADDER.map((rung, index) => [rung.code, [FURY(1_000 + index, rung.name, rung.amount * 250)]])),
  rankPages: page => ({ hasMorePages: page < pages, rankings: LADDER.slice((page - 1) * 100, page * 100).map((rung, index) => ranked(rung.name, rung.amount, 250, rung.code, 1, 5_000 + (page - 1) * 100 + index)) }),
  percentiles: Object.fromEntries(LADDER.map((rung, index) => [rung.name, percentile(index)])),
});

test("a parse target finds kills whose own log shows a parse near it", async () => {
  const { call, wcl } = await setup(ladder(index => 100 - index / 2));
  const { text, body } = await call({ boss: "winterchill", parse: 60 });
  const found = breakdown(body);

  assert.equal(found.references.length, 3, text);
  assert.ok(found.references.every(item => item.from === "public" && Math.abs((item.percentile ?? 0) - 60) <= 10), text);
  assert.equal(found.percentile, 18);
  assert.match(review(body).notes.join(" "), /within 10 points of 60/u);
  assert.equal(text.includes("Rung"), false);
  const before = wcl.calls.length;

  await call({ boss: "winterchill", parse: 60 });
  assert.equal(wcl.calls.length, before, "the second review comes from the cache");
});

test("when the place in the list does not match the parse, the search moves until it does", async () => {
  const { call } = await setup(ladder(index => Math.max(1, 90 - index / 2)));
  const { text, body } = await call({ boss: "winterchill", parse: 40 });

  assert.equal(breakdown(body).references.length, 3, text);
  assert.ok(breakdown(body).references.every(item => Math.abs((item.percentile ?? 0) - 40) <= 10), text);
});

test("with no kill near the parse there is no stand-in from our raid", async () => {
  const { call } = await setup(ladder(() => 99));
  const { body } = await call({ boss: "winterchill", parse: 40 });

  assert.deepEqual(breakdown(body).references, []);
  assert.match(review(body).notes.join(" "), /No public kill .* near 40 could be read/u);
});

test("a deep list is searched by jumps to the right page, not read in full", async () => {
  const rows = 12_500;
  const percentile = (place: number): number => Math.max(1, Math.round(100 - place / rows * 100));
  const nameOf = (place: number): string => `Deep ${place}`;
  const codeOf = (place: number): string => `Deep${String(place).padStart(12, "0")}`;

  for (const [parse, total] of [[95, rows], [60, 1_900], [5, 1_900], [60, 900], [60, 150], [60, 30], [20, 1_500], [40, 450]] as const) {
    const scale = rows / total;
    const kills = Array.from({ length: total }, (_, place) => place);

    const { call, wcl } = await setup({
      rosters: Object.fromEntries(kills.map(place => [codeOf(place), [FURY(20_000 + place, nameOf(place), 250_000)]])),
      percentiles: Object.fromEntries(kills.map(place => [nameOf(place), percentile(place * scale)])),
      rankPages: page => ({ hasMorePages: page <= 20 && page * 100 < total, rankings: (page > 20 ? [] : kills.slice((page - 1) * 100, page * 100)).map(place => ranked(nameOf(place), 1_400 - place * scale / 20, 250, codeOf(place), 1, 30_000 + place)) }),
    });

    const { body, text } = await call({ boss: "winterchill", parse });
    const lists = wcl.calls.filter(item => "class" in item.variables).length;

    assert.equal(breakdown(body).references.length, 3, `${parse} of ${total}: ${text}`);
    assert.ok(breakdown(body).references.every(item => Math.abs((item.percentile ?? 0) - parse) <= 10), text);
    assert.ok(lists <= 5, `${parse} of ${total}: ${lists} list reads`);
  }
});

const CUT_KILLS = Array.from({ length: 60 }, (_, index) => ({
  code: `Kill${String(index).padStart(12, "0")}`, seconds: 200 + index, guild: 7_000 + index,
  players: [{ name: `Raider ${index}`, class: "Warrior", spec: "Fury", percentile: index % 10 === 0 ? 58 + index / 10 : 5 }, { name: `Other ${index}`, class: "Warrior", spec: "Arms", percentile: 60 }, { name: `Unranked ${index}`, class: "Warrior", spec: "Fury", percentile: null }, { name: "Brak Stone", class: "Warrior", spec: "Fury", percentile: 60 }],
}));

const CUT_LIST: Options = {
  rosters: Object.fromEntries(CUT_KILLS.map(({ code }, index) => [code, [FURY(40_000 + index, `Raider ${index}`, 250_000)]])),
  percentiles: Object.fromEntries(CUT_KILLS.flatMap(({ players }) => players.map(player => [player.name, player.percentile ?? 0]))),
  rankPages: page => ({ hasMorePages: page <= 20, rankings: page > 20 ? [] : Array.from({ length: 100 }, (_, index) => ranked(`Top ${page} ${index}`, 1_400, 250, `Top${String(page * 100 + index).padStart(13, "0")}`, 1, 30_000 + page * 100 + index)) }),
  kills: CUT_KILLS,
};

test("when the list stops above the parse, the kills of other raids give players near it", async () => {
  const { call, wcl } = await setup(CUT_LIST);
  const { body, text } = await call({ boss: "winterchill", parse: 60 });

  assert.equal(breakdown(body).references.length, 3, text);
  assert.ok(breakdown(body).references.every(item => Math.abs((item.percentile ?? 0) - 60) <= 10), text);
  assert.equal(text.includes("Raider"), false);
  const before = wcl.calls.length;

  await call({ boss: "winterchill", parse: 60 });
  assert.equal(wcl.calls.length, before, "the second review comes from the cache");
});

test("a kill of another raid that could not be read, or read in full, is told to the member", async () => {
  for (const [broken, references] of [[(variables: Variables) => Object.keys(variables).length === 0, 0], [(variables: Variables) => String(variables["code"]).startsWith("Kill") && "kind" in variables, 3]] as const) {
    const { call } = await setup({ ...CUT_LIST, broken });
    const { body, text } = await call({ boss: "winterchill", parse: 60 });

    assert.equal(breakdown(body).references.length, references, text);
    assert.equal(review(body).status, "partial", text);
  }
});

test("a ranking list or a kill that could not be read is an incomplete answer, not a missing player", async () => {
  for (const broken of [(variables: Variables) => "class" in variables, (variables: Variables) => String(variables["code"]).startsWith("Ladder")]) {
    const { call } = await setup({ ...ladder(index => 100 - index / 2), broken });
    const { body } = await call({ boss: "winterchill", parse: 60 });

    assert.equal(review(body).status, "partial");
    assert.deepEqual(breakdown(body).references, []);
  }
});

test("a kill near the parse that cannot be measured is replaced and leaves no warning", async () => {
  const opened: string[] = [];

  const { call } = await setup({
    ...ladder(index => 100 - index / 2),
    events: variables => {
      const code = String(variables["code"]);

      if (code.startsWith("Ladder") && !opened.includes(code)) opened.push(code);

      return code.startsWith("Ladder") && code === opened[0] ? { hits: [{ type: "damage" }], casts: [{ type: "cast" }] } : {};
    },
  });

  const { body, text } = await call({ boss: "winterchill", parse: 60 });
  const reports = breakdown(body).references.map(item => item.report);

  assert.equal(new Set(reports).size, 3, text);
  assert.equal(review(body).status, "ok", review(body).notes.join(" "));
});

test("each reference near the parse is from another guild", async () => {
  const { call } = await setup({
    ...ladder(index => 90 - index / 2),
    rankPages: page => ({ hasMorePages: page < 2, rankings: LADDER.slice((page - 1) * 100, page * 100).map(rung => ranked(rung.name, rung.amount, 250, rung.code, 1, 5_000)) }),
  });

  const { body } = await call({ boss: "winterchill", parse: 60 });

  assert.equal(breakdown(body).references.length, 1);
});

test("a night with a parse target lists the kills below it and no top players", async () => {
  const { call, wcl } = await setup();
  const { body } = await call({ parse: 60 });
  const [player] = review(body).players;

  assert.deepEqual(player?.fights?.map(line => line.role === "damage" ? line.reference : "other"), [null, null]);
  assert.deepEqual(player?.mostToGain, [{ boss: "Rage Winterchill", percentile: 18 }, { boss: "Anetheron", percentile: 18 }]);
  assert.equal(wcl.calls.some(item => "class" in item.variables), false);
});

test("a healer is not compared by parse, and the note says so", async () => {
  const { call } = await setup();
  const { body } = await call({ player: "Hesper Vale", boss: "winterchill", parse: 60 });

  assert.equal(anyBreakdown(body).role, "healer");
  assert.match(review(body).notes.join(" "), /parse target works only for damage/u);

  for (const player of ["Hesper Vale", "Tor Wall"]) {
    const notes = review((await call({ player, parse: 60 })).body).notes.join(" ");

    assert.match(notes, /not used for the healer or tank kills/u);
    assert.doesNotMatch(notes, /member's own parse/u);
  }
});

test("a pasted link wins over a parse target, and the note says so", async () => {
  const { call } = await setup();
  const { body } = await call({ boss: "winterchill", compareWith: THEM_URL, parse: 60 }, { requestText: `compare me with ${THEM_URL}` });

  assert.equal(breakdown(body).references[0]?.from, "link");
  assert.match(review(body).notes.join(" "), /pasted link is the comparison/u);
});

test("a ranking row that names its report at the top level is read", async () => {
  assert.deepEqual(await labels({ rankings: [{ name: "Zorvak", amount: 1_200, duration: 200_000, bracketData: 62, reportID: THEM, fightID: 8, guild: { id: 111 } }] }), [["public", 1_200]]);
});

test("a potion window is measured on whole seconds, and a late potion is not cut off", () => {
  const flat = (bands: readonly (readonly [number, number])[], wishes: number) => windowsOf(sheetOf(play({
    hits: steady(200, 1), buffs: [aura("Mighty Rage", 2, bands), ...wishes === 0 ? [] : [aura("Death Wish", 20, Array.from({ length: wishes }, (_, index) => [index * 10, index * 10 + 4] as const))]],
  })), ["Death Wish"]) ?? [];

  assert.equal(flat([[10.9, 15.1]], 0)[0]?.perSecond, 100);
  assert.ok(flat([[150, 170]], 7).some(window => window.name === "Mighty Rage"));
});

test("with an unknown time of death there is no rest, idle or switch number", () => {
  const you = sheetOf(play({ deaths: null, casts: casts("Bloodthirst", 10, 60), hits: steady(60, 5), buffs: [aura("Mighty Rage", 10, [[10, 30]])] }));

  assert.deepEqual([you.idle, you.switches, you.activePct], [null, null, null]);
  assert.equal(windowsOf(you, [])?.[0]?.restPerSecond, null);
});

test("a player who casts with a cast time or channels has no idle list, and pet hits are not the player's own", async () => {
  const { call } = await setup({ events: variables => variables["code"] === CODE ? {
    casts: [{ timestamp: Number(variables["start"]) + 1_000, type: "begincast", abilityGameID: 23_881 }],
    hits: [{ timestamp: Number(variables["start"] ?? 0) + 2_000, type: "damage", sourceID: 99, targetID: 2, targetInstance: 7, amount: 1_000_000 }],
  } : {} });

  const found = breakdown((await call({ fight: 4 })).body);

  assert.equal(found.you.longestIdle, null);
  assert.ok((found.you.targets?.find(target => target.name === "Ghoul")?.sharePct ?? 0) < 50);
  const channel = await setup({ events: variables => variables["code"] === CODE ? { casts: [{ timestamp: Number(variables["start"]) + 1_000, type: "cast", abilityGameID: 15_407 }] } : {} });

  assert.equal(breakdown((await channel.call({ fight: 4 })).body).you.longestIdle, null);
});

test("cooldown and potion uses are compared over the time the player had", () => {
  const rage = (at: number) => ({ name: "Mighty Rage", at });
  const wish = (at: number) => ({ name: "Death Wish", at });
  const you = sheetOf(play({ seconds: 140, casts: [wish(5), rage(10)], buffs: [aura("Death Wish", 20, [[5, 35]])] }));
  const ref = sheetOf(play({ seconds: 210, casts: [wish(5), wish(190), rage(10)], buffs: [aura("Death Wish", 30, [[5, 35], [190, 210]])] }));
  const found = compareSheets(you, [ref]);

  assert.deepEqual(found.gaps.filter(item => item.area === "cooldown" || item.area === "potion"), []);
  const none = compareSheets(sheetOf(play({ casts: [] })), [sheetOf(play({ casts: [rage(10)] }))]);

  assert.deepEqual(none.gaps.filter(item => item.area === "potion").map(item => [item.you, item.ref]), [[0, 1]]);
});

test("a proc that shares its name with a passive buff is not a cooldown", () => {
  const proc = (bands: readonly (readonly [number, number])[], pct: number) => aura("Missile Barrage", pct, bands);
  const you = sheetOf(play({ casts: [{ name: "Missile Barrage", at: 7 }], buffs: [proc([[0, 200]], 100), proc([[7, 10]], 2)] }));

  assert.deepEqual(compareSheets(you, [you]).cooldowns, []);
});

test("fewer misses are worth the extra hits that land", () => {
  const sheet = (misses: number) => sheetOf(play({ total: 200_000, abilities: [ability("Melee", 50, 100 - misses, { misses }), ability("Bloodthirst", 50, 10)] }));
  const miss = compareSheets(sheet(20), [sheet(5)]).gaps.find(item => item.area === "miss");

  assert.equal(miss?.damagePerSecond, 94);
});

test("no request starts after the deadline", async () => {
  const { f, wcl } = await setup();
  let now = 0;

  const late: typeof fetch = async (input, init) => {
    if (Predicate.isString(init?.body) && init.body.includes("ReviewFight")) now = 1_000_000;

    return wcl.fetch(input, init);
  };

  const rt = await runEffect(f.db, wclRuntime(ENV_SECRETS, late, NOW, { clock: () => now }));

  await runEffect(f.db, readPlayerReview(rt, 1, { player: undefined, boss: undefined, fight: 4, compareWith: undefined, parse: undefined, window: null, requester: MEMBER_ID, linked: new Map() }));
  assert.deepEqual(wcl.calls.filter(item => "source" in item.variables), []);
});

test("a healing potion is not a combat potion, target shares count every target, and a buff is not called the group's", () => {
  const spread = Array.from({ length: 8 }, (_, index) => hit(index + 1, { target: `${index}:1`, name: `Add ${index}` }));
  const you = sheetOf(play({ casts: [{ name: "Healing Potion", at: 5 }, { name: "Mighty Rage", at: 90 }], hits: spread, buffs: [] }));
  const found = compareSheets(you, [sheetOf(play({ buffs: [aura("Flurry", 80, [[10, 170]])] }))]);

  assert.equal(found.consumables.potionUses, 1);
  assert.equal(found.you.targets?.[0]?.sharePct, 12.5);
  assert.equal(found.gaps.some(item => item.what.includes("group")), false);
});

test("a pet that fights on after its owner's death does not end the death, and its cast times are not the player's", async () => {
  const { call } = await setup({
    deaths: [{ id: 11, name: "Brak Stone", deathTime: 1_692_000 }],
    events: variables => variables["code"] === CODE ? { casts: [195, 200, 240].flatMap(at => ["begincast", "cast"].map(type => ({ timestamp: Number(variables["start"]) + at * 1_000, type, sourceID: 99, abilityGameID: 772 }))) } : {},
  });

  const { you } = breakdown((await call({ fight: 4 })).body);

  assert.deepEqual([you.diedAt, you.deadSeconds], [192, 60]);
  assert.notEqual(you.longestIdle, null);
});

test("a player sheet from a damaged fight read is not kept, so a death shows in the next review", async () => {
  const deaths: Json[] = [];
  let damaged = true;

  const { call } = await setup({
    deaths,
    get partial() {
      return damaged ? "fight" as const : undefined;
    },
  });

  await call({ fight: 4 });
  damaged = false;
  deaths.push({ id: 11, name: "Brak Stone", deathTime: 1_750_000 });

  assert.equal(breakdown((await call({ fight: 4 })).body).you.diedAt, 250);
});

test("a quick battle resurrection gives no buff gap, and a shot that lands after the death is not a resurrection", () => {
  const ref = sheetOf(play({ buffs: [aura("Battle Shout", 95, [[0, 190]])] }));
  const back = sheetOf(play({ deaths: [60], casts: casts("Bloodthirst", 4, 200).filter(cast => cast.at < 60 || cast.at > 63), buffs: [aura("Battle Shout", 30, [[0, 60]])] }));
  const shot = sheetOf(play({ deaths: [60], hits: [...steady(60, 5), hit(61.4)] }));

  assert.ok((back.deadSeconds ?? 99) < 6);
  assert.deepEqual(compareSheets(back, [ref]).gaps.filter(item => item.area === "buff"), []);
  assert.equal(shot.deadSeconds, 140);
});

test("a reference with only an off-hand enchant counts as enchanted", () => {
  const enchanted = (mainHand: number | null, offHand: number | null) => sheetOf(play({ weapon: { mainHand, offHand } }));

  assert.equal(compareSheets(enchanted(null, null), [enchanted(null, 2_506), enchanted(25, null), enchanted(null, null)]).consumables.referencesWithWeaponEnchant, 2);
});

test("a very long review leaves out reference details and still reaches the member", async () => {
  const many = (variables: Variables): Json[] => Array.from({ length: 150 }, (_, index) => band(`Potion of the Long Name Number ${index}`, Number(variables["start"]), index, index + 60, 60, "inv_potion_62.jpg"));
  const { call, character } = await setup({ rankings: [], events: variables => ({ buffs: many(variables) }) });

  character.run(MEMBER_ID, "Mira", "Brook", "rogue", "combat", 0);
  const { text, body } = await call({ fight: 4 });

  assert.ok(new TextEncoder().encode(text).length <= TOOL_RESULT_BYTES, String(text.length));
  assert.deepEqual(breakdown(body).references.map(item => [item.label, item.windows]), [["Oren Pike", null]]);
  assert.notEqual(breakdown(body).windows, null);
  assert.match(review(body).notes.join(" "), /too long/u);
});

const spend = (at: number, amount: number, cost: number): ManaCast => ({ at, id: 1, name: "Flash Heal", mana: { amount, max: 8_000, cost } });

test("mana is read before each cost, and the end is measured only when a cast is near it", () => {
  const casts = [spend(10, 8_000, 1_000), spend(20, 7_200, 1_000), spend(30, 1_800, 400), spend(40, 1_500, 400), spend(95, 2_000, 400)];

  assert.deepEqual(manaOf(casts, 100, []), { endPct: 20, lowPct: 13.8, lowAt: 40, under20At: 30, secondsUnder20: 40.6, spent: 3_200 });
  assert.equal(manaOf(casts.slice(0, 4), 100, [])?.endPct, null);
  assert.equal(manaOf(casts, 100, null)?.secondsUnder20, null);
  assert.equal(manaOf(casts, 100, [[30, 95]])?.secondsUnder20, 0);
  assert.equal(manaOf([{ at: 10, id: 1, name: "Flash Heal", mana: null }], 100, []), null);
});

const blow = (at: number, hitType: number | null, amount = 1_000, extra: Partial<Blow> = {}): Blow => ({ at, enemy: "boss", id: 1, ability: "Melee", hitType, amount, healthPct: null, ...extra });

const swings = (from: number, types: readonly (number | null)[]): Blow[] => types.map((type, index) => blow(from + index * 2, type, type === 1 || type === 2 || type === 15 ? 1_000 : 0));

test("tanking time is the time under boss melee, and hit kinds are counted only when every swing is understood", () => {
  const taken = takenOf([...swings(0, [1, 1, 1, 2, 4, 5, 7, 8, 0, 15]), ...swings(100, [1, 1, 1, 1, 1, 1, 1, 1, 1, 1]), blow(5, 1, 500, { enemy: "add", id: 999, ability: "Shadow Bolt" }), blow(60, 1, 9_000, { enemy: "add", id: 999, ability: "Shadow Bolt" })], 200);

  assert.deepEqual([taken?.tankSeconds, taken?.swings, taken?.crits, taken?.dodgePct, taken?.parryPct, taken?.missPct, taken?.blockPct, taken?.critPct, taken?.crushPct], [40, 20, 2, 5, 5, 5, 10, 10, 5]);
  assert.equal(taken?.takenPerSecond, 387.5);
  assert.equal(taken?.meleePct, 96.8);
  const odd = takenOf(swings(0, [1, 99, 2, 1, 1, 1, 1, 1, 1, 1]), 100);

  assert.deepEqual([odd?.dodgePct, odd?.crits, odd?.crushPct], [null, null, null]);
  assert.equal(takenOf([blow(5, 1, 500, { enemy: null })], 100), null);
});

const healed = async (options: Options = {}, args: Record<string, Json> = { player: "Hesper", fight: 4 }) => {
  const found = await setup(options);
  const reply = await found.call(args, { requestText: "help me heal better" });

  return { ...found, ...reply };
};

function healerOf(body: Record<string, Json>) {
  const found = anyBreakdown(body);

  if (found.role !== "healer") throw new Error(`Not a healer: ${JSON.stringify(body)}`);

  return found;
}

function tankOf(body: Record<string, Json>) {
  const found = anyBreakdown(body);

  if (found.role !== "tank") throw new Error(`Not a tank: ${JSON.stringify(body)}`);

  return found;
}

test("a healer gets mana, each rank apart, overheal and tank share against a comparable healer", async () => {
  const pet = (variables: Variables): Json => ({ timestamp: Number(variables["start"]) + 5_000, type: "heal", sourceID: 99, targetID: 15, abilityGameID: 10_917, amount: 1_000_000 });
  const low = (variables: Variables): Json => ({ timestamp: Number(variables["start"]) + 7_000, type: "heal", sourceID: 13, targetID: 14, abilityGameID: 10_916, amount: 252, overheal: 0 });
  const { text, body, wcl } = await healed({ events: variables => variables["code"] === CODE ? { heals: [pet(variables), low(variables)] } : {} });
  const found = healerOf(body);

  assert.equal(review(body).status, "ok", text);

  for (const name of FOREIGN) assert.equal(text.includes(name), false, name);
  assert.deepEqual([found.you.hps, found.you.overhealPct, found.you.onTanksPct], [98.6, 59.8, 50.7]);
  assert.deepEqual([found.you.mana?.endPct, found.you.mana?.lowPct, found.you.mana?.spent], [20.3, 20.3, 15_580]);
  assert.deepEqual(found.spells?.map(line => [line.id, line.ability, line.manaCost, line.healPerCast.you, line.overhealPct.you, line.healPerMana.you]), [[10_916, "Flash Heal", 315, null, 0, null], [10_917, "Flash Heal", 380, 600, 60, 1.6]]);
  assert.deepEqual(found.references.map(item => [item.from, item.dps, item.seconds]), [["public", undefined, 200]]);
  assert.equal(found.reference?.overhealPct, 10);
  assert.ok(found.gaps.some(item => item.area === "overheal" && item.you === 59.8 && item.ref === 10));
  assert.equal(found.gaps.some(item => item.damagePerSecond !== null || /per second/u.test(item.what)), false);
  assert.match(review(body).notes.join(" "), /not a score/u);
  assert.equal(wcl.calls.length, 13, `${wcl.calls.length} requests`);
  assert.ok(wcl.calls.some(item => item.query.includes("metric: hps")));
});

test("a heal over time that ticks after death counts neither as time alive nor as healing while alive", async () => {
  const tick = (variables: Variables): Json => ({ timestamp: Number(variables["start"]) + 250_000, type: "heal", sourceID: 13, targetID: 14, abilityGameID: 10_917, amount: 10_000, tick: true });
  const { body } = await healed({ deaths: [{ id: 13, deathTime: 1_745_000 }], events: variables => variables["code"] === CODE ? { heals: [tick(variables)] } : {} });
  const { you } = healerOf(body);

  assert.deepEqual([you.diedAt, you.deadSeconds, you.hps, you.hpsWhileAlive, you.activePct], [245, 7, 137.3, 100.4, null]);
});

test("a heal page in a wrong shape gives no healing number, says so and is not kept", async () => {
  const { body, call, wcl } = await healed({ events: variables => variables["code"] === CODE ? { heals: [{ type: "heal" }] } : {} });
  const found = healerOf(body);

  assert.equal(review(body).status, "partial");
  assert.deepEqual([found.you.hps, found.you.overhealPct, found.you.onTanksPct, found.spells], [null, null, null, null]);
  assert.equal(found.you.mana?.spent, 15_580);
  assert.deepEqual(found.gaps.filter(item => item.area === "overheal"), []);
  const first = wcl.calls.length;

  await call({ player: "Hesper", fight: 4 });
  assert.ok(wcl.calls.length > first);
});

test("heal events that cover less than half of the healing table are not the whole of the healer's healing", async () => {
  const { body } = await healed({ tableHealed: 100_000 });
  const found = healerOf(body);

  assert.equal(review(body).status, "partial");
  assert.deepEqual([found.you.hps, found.you.overhealPct, found.spells], [null, null, null]);
});

test("a tank gets rates under boss melee, hit kinds, and gaps for crits and crushes against a strong tank", async () => {
  const { call, wcl } = await setup();
  const { text, body } = await call({ player: "Tor", fight: 4 }, { requestText: "how did I do as tank" });
  const found = tankOf(body);

  assert.equal(review(body).status, "ok", text);

  for (const name of FOREIGN) assert.equal(text.includes(name), false, name);
  assert.deepEqual([found.you.tankSeconds, found.you.takenPerSecond, found.you.meleePct, found.you.crits, found.you.critPct, found.you.crushPct, found.you.dodgePct, found.you.blockPct], [250, 427.2, 91.1, 15, 12, 12, 12.8, 12.8]);
  assert.deepEqual(found.incoming?.map(line => [line.ability, line.melee]), [["Melee", true], ["Shadow Bolt", false]]);
  assert.deepEqual(found.gaps.filter(item => ["critical", "crushing", "taken"].includes(item.area)).map(item => [item.area, item.you, item.ref]), [["critical", 12, 0], ["crushing", 12, 0], ["taken", 427.2, 327.8]]);
  assert.match(review(body).notes.join(" "), /no threat data/u);
  assert.equal(wcl.calls.length, 13, `${wcl.calls.length} requests`);
});

test("an off-tank gets no damage taken gap against a main tank", async () => {
  const { call } = await setup();
  const found = tankOf((await call({ player: "Gil", fight: 4 })).body);

  assert.ok((found.you.tankPct ?? 100) < 20);
  assert.deepEqual(found.gaps.filter(item => item.area === "taken" || item.area === "ability"), []);
});

test("a tank's casts that do no damage are counted, and a heal with no cast event has no cast number", async () => {
  const aimed = (variables: Variables): Json => ({ timestamp: Number(variables["start"]) + 8_000, type: "heal", sourceID: 13, targetID: 14, abilityGameID: 999, amount: 100 });
  const tank = tankOf((await (await setup()).call({ player: "Tor", fight: 4 })).body);
  const { body } = await healed({ events: variables => variables["code"] === CODE ? { heals: [aimed(variables)] } : {} });

  assert.deepEqual(tank.casts?.map(line => [line.ability, line.perMinute.you]), [["Shield Block", 7.6], ["Shield Wall", 0]]);
  assert.deepEqual(healerOf(body).spells?.filter(line => line.id === 999).map(line => [line.perMinute.you, line.healPerCast.you]), [[null, null]]);
});

test("a tank death shows the last hits with health and the defensive that was not used", async () => {
  const { call } = await setup({ deaths: [{ id: 15, deathTime: 1_700_000 }] });
  const [death] = tankOf((await call({ player: "Tor", fight: 4 })).body).deaths ?? [];

  assert.equal(death?.at, 200);
  assert.deepEqual(death?.hits.map(hit => [hit.secondsBefore, hit.ability, hit.amount, hit.healthPct, hit.kind]), [[8, "Melee", 2_000, 50, "critical"], [6, "Melee", 1_000, 50, null], [4, "Melee", 1_000, 50, null], [2, "Melee", 800, 50, "blocked"], [0, "Melee", 0, 50, "dodge"]]);
  assert.deepEqual(death?.defensives, [{ name: "Shield Block", up: false, usedBefore: 32 }, { name: "Shield Wall", up: false, usedBefore: 0 }]);
});

test("a player who changes role between fights is reviewed by the role in each fight", async () => {
  const shadow = OURS.map(player => player.name === "Hesper Vale" ? { ...player, spec: "Shadow", total: 100_000 } : player);
  const { call } = await setup({ pullRoster: fight => fight === 5 ? shadow : undefined, deaths: [{ id: 13, deathTime: 1_600_000 }] });
  const [player] = review((await call({ player: "Hesper" })).body).players;

  assert.deepEqual(player?.fights?.map(line => [line.fight, line.role]), [[4, "healer"], [5, "damage"]]);
  assert.deepEqual(player?.fights?.[0]?.role === "healer" ? [player.fights[0].hps, player.fights[0].overhealPct] : null, [97.6, 60]);
  assert.ok(player?.mostToGain?.some(item => item.boss === "Rage Winterchill" && "diedAt" in item));
});

test("a healer and a tank with very long reviews still fit in one answer", async () => {
  const many = (variables: Variables): Json[] => Array.from({ length: 150 }, (_, index) => band(`Potion of the Very Long Consumable Name Number ${index}`, Number(variables["start"]), index, index + 60, 60, "inv_potion_62.jpg"));
  const { f, call, character } = await setup({ rankings: [], deaths: [{ id: 15, deathTime: 1_700_000 }], events: variables => ({ buffs: many(variables) }) });

  f.database.prepare("DELETE FROM characters WHERE first_name = 'Brak'").run();
  character.run(MEMBER_ID, "Hesper", "Vale", "priest", "holy", 1);
  character.run(MEMBER_ID, "Tor", "Wall", "warrior", "protection", 0);
  const { text, body } = await call({ fight: 4 });

  assert.ok(new TextEncoder().encode(text).length <= TOOL_RESULT_BYTES, String(text.length));
  assert.deepEqual(review(body).players.map(player => [player.name, player.breakdown?.role]), [["Hesper Vale", "healer"], ["Tor Wall", "tank"]]);
});

interface Healed {
  readonly casts: readonly ManaCast[];
  readonly heals?: readonly Heal[];
  readonly play?: Partial<Play>;
}

const heal = (at: number, id: number, amount: number, overheal = 0): Heal => ({ at, target: 15, id, amount, overheal, absorbed: false });

const healerOn = ({ casts: made, heals = [heal(5, 1, 1_000)], play: extra = {} }: Healed) => healerSheetOf(
  play({ role: "healer", casts: made.map(({ name, at }) => ({ name, at })), ...extra }),
  { heals, casts: made, names: new Map([[1, "Flash Heal"], [2, "Greater Heal"]]), tanks: null, healingActiveSeconds: 100 },
);

const potion = (at: number, name: string): ManaCast => ({ at, id: 9, name, mana: null });

test("mana at the first potion is the last mana before it, never the mana that the potion gave", () => {
  const at = (made: readonly ManaCast[]) => healerOn({ casts: made }).firstPotion?.manaPct;

  assert.equal(at([spend(58, 3_600, 400), potion(60, "Restore Mana"), spend(62, 5_600, 400)]), 40);
  assert.equal(at([potion(60, "Restore Mana"), spend(62, 5_600, 400)]), null);
  assert.equal(at([spend(20, 3_600, 400), potion(60, "Restore Mana")]), null);
});

test("a rejuvenation potion is a healer's mana potion", () => {
  const sheet = healerOn({ casts: [spend(58, 3_600, 400), potion(60, "Major Rejuvenation Potion")] });

  assert.equal(sheet.firstPotion?.name, "Major Rejuvenation Potion");
  assert.deepEqual(consumablesOf(sheet)?.map(item => [item.kind, item.uses]), [["potion", 1]]);
});

test("healing for the mana is measured only when each cast has its mana, and a spell that only overheals is shown", () => {
  const sheet = healerOn({ casts: [spend(5, 8_000, 400), { ...spend(10, 0, 0), mana: null }], heals: [heal(5, 1, 1_000), heal(10, 1, 1_000), heal(20, 2, 0, 2_000)] });
  const lines = compareHealers(sheet, [], true).spells;

  assert.deepEqual(lines?.map(line => [line.id, line.healPerMana.you, line.overhealPct.you]), [[1, null, 0], [2, null, 100]]);
});

test("time low on mana is compared as a share of the fight, and not after a death", () => {
  const low = (seconds: number, until: number, extra: Partial<Play> = {}) => healerOn({ casts: [spend(1, 8_000, 0), spend(until - 30, 1_000, 0), spend(until, 1_000, 0)], play: { seconds, ...extra } });
  const areas = (you: ReturnType<typeof low>, ref: ReturnType<typeof low>) => compareHealers(you, [ref], false).gaps.filter(item => item.area === "mana").length;

  assert.equal(areas(low(400, 390), low(200, 190)), 0);
  assert.equal(areas(low(200, 190), healerOn({ casts: [spend(1, 8_000, 0), spend(190, 7_000, 0)] })), 1);
  assert.equal(areas(low(200, 190, { deaths: [100] }), healerOn({ casts: [spend(1, 8_000, 0), spend(190, 7_000, 0)] })), 0);
});

const tankOn = (types: readonly number[], amount = 1_000, extra: Partial<Play> = {}) => tankSheetOf(play({ role: "tank", ...extra }), types.map((type, index) => blow(index * 2, type, amount)));

const plainSwings = (count: number): number[] => Array.from({ length: count }, () => 1);

test("critical hits on a tank are a gap as a share of the swings, also without a reference", () => {
  const you = tankOn([2, 2, ...plainSwings(98)]);

  assert.deepEqual(compareTanks(you, []).gaps.map(item => [item.area, item.you, item.ref]), [["critical", 2, null]]);
  assert.deepEqual(compareTanks(tankOn([15, 2]), [tankOn(plainSwings(100))]).gaps.filter(item => item.area === "crushing" || item.area === "critical"), []);
});

test("a tank is compared only with references who tanked for a like part of the fight", () => {
  const offTank = tankOn(plainSwings(10), 100);
  const found = compareTanks(tankOn(plainSwings(90), 900), [offTank, tankOn(plainSwings(95), 1_000)]);

  assert.equal(found.reference?.takenPerSecond, 500);
  assert.deepEqual(found.gaps.filter(item => item.area === "taken"), []);
});

test("a Warden tank is a tank on a wipe, where the log lists no roles", () => {
  assert.equal(roleOf(null, "Warden"), "tank");
});

test("a healer who did no damage is measured in full and is still a reference", async () => {
  const { body } = await healed({ noDamage: true });

  assert.equal(review(body).status, "ok");
  assert.equal(healerOf(body).references.length, 1);
});

test("an overheal that the table does not give is not measured, never 0", async () => {
  const { body } = await healed({ tableOverheal: null }, { player: "Hesper" });
  const line = review(body).players[0]?.fights?.[0];

  assert.equal(line?.role === "healer" ? line.overhealPct : undefined, null);
});

test("a public candidate that was not used leaves no warning on a full answer", async () => {
  const rankings = [ranked("Velk", 200, 252, THIRD, 3, 222), ranked("Velk", 200, 200, THEM, 8, 111)];
  const velk = THEIRS.filter(player => player.name === "Velk");
  const { body } = await healed({ rankings, rosters: { [THIRD]: velk }, events: variables => variables["code"] === THIRD ? { heals: [{ type: "heal" }] } : {} });

  assert.equal(healerOf(body).references.length, 1);
  assert.equal(review(body).status, "ok", review(body).notes.join(" "));
});

test("the earliest deaths of a healer come first", async () => {
  const { call } = await setup({ deaths: [{ id: 13, deathTime: 1_745_000 }, { id: 13, deathTime: 2_425_000 }], pullRoster: () => OURS });
  const gain = review((await call({ player: "Hesper" })).body).players[0]?.mostToGain ?? [];
  const times = gain.flatMap(item => "diedAt" in item ? [item.diedAt] : []);

  assert.deepEqual(times, [...times].sort((a, b) => a - b));
  assert.ok(times.length > 1);
});

test("the live test reviews a member who raided in that role in the last logged raid", async () => {
  const { f } = await setup();
  const raider = (roles: readonly string[]) => runEffect(f.db, Effect.flatMap(AgentUsageStore, store => store.readEvalRaider(roles)));

  assert.equal(await raider(["melee", "ranged"]), null);
  const { id } = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.Int }))({ ...f.database.prepare("SELECT id FROM characters WHERE member_id = ? AND last_name = 'Stone'").get(MEMBER_ID) });

  f.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, ?, 'in', ?)").run(MEMBER_ID, id, NOW);
  assert.equal(await raider(["melee", "ranged"]), MEMBER_ID);
  assert.equal(await raider(["tank"]), null);

  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) SELECT 99, '2099-01-01T00:00:00.000Z', '2099-01-01T02:00:00.000Z', instance, size, 'cancelled' FROM raids WHERE id = 1").run();
  assert.equal((await runEffect(f.db, saveLink({ raidId: 99, code: THEM, method: "manual", actor: "officer", now: NOW, replace: false }))).outcome, "linked");
  assert.equal(await raider(["melee"]), MEMBER_ID);
  f.database.prepare("UPDATE raids SET status = 'done' WHERE id = 99").run();
  assert.equal(await raider(["melee"]), null);
});

const momentOf = (body: Record<string, Json>) => {
  const found = review(body).players[0]?.moment;

  if (found === undefined) throw new Error(`No moment: ${JSON.stringify(body)}`);

  return found;
};

const talentPull = (mine: readonly (readonly [number, number])[], theirs: readonly (readonly [number, number])[], extra: (variables: Variables) => Readonly<Record<string, Json>> = () => ({})) => (variables: Variables) =>
  ({ talentTree: (variables["code"] === CODE ? mine : theirs).map(([id, rank]) => ({ id, rank, nodeID: id })), strength: 120, intellect: 30, haste: 0, ...extra(variables) });

const slots = (main: Json, offHand: number) => Array.from({ length: 19 }, (_, slot) => ({ id: slot === 16 ? offHand : slot + 1, permanentEnchant: slot === 15 ? main : null, temporaryEnchant: null }));

const oiled = (offHand: number) => slots(null, offHand).map((item, slot) => slot === 15 ? { ...item, temporaryEnchant: 25 } : item);

test("a moment lists the casts, buffs, hits and enemy casts of the window in order, and only casts of the reference", async () => {
  const { call } = await setup();
  const { text, body } = await call({ boss: "winterchill", from: 0, to: 30 });
  const found = momentOf(body);

  for (const name of FOREIGN) assert.equal(text.includes(name), false, name);
  assert.equal(review(body).players[0]?.breakdown, undefined);
  assert.deepEqual(found.casts, { rows: [{ at: 2, ability: "Bloodthirst", target: "Rage Winterchill", manaPct: 25 }, { at: 9, ability: "Whirlwind", target: "Mira Brook", manaPct: null }], found: 2, readTo: null });
  assert.deepEqual(found.buffs?.rows, [{ at: 3, buff: "Death Wish", change: "gained" }]);
  assert.deepEqual(found.taken?.rows, [{ at: 5, enemy: "Rage Winterchill", ability: "Shadow Bolt", amount: 700, healthPct: 50 }]);
  assert.deepEqual(found.enemyCasts?.rows, [{ at: 10, enemy: "Rage Winterchill", ability: "Shadow Bolt", starts: false }]);
  assert.deepEqual([found.from, found.to, found.output?.measures, found.deaths], [0, 30, "damage done", []]);
  assert.equal(found.reference?.label, "Public reference 1");
  assert.ok((found.reference?.casts.length ?? 0) > 0 && found.reference?.casts.every(cast => cast.at <= 30 && Object.keys(cast).join() === "at,ability"));
});

test("a moment whose events were cut says so with counts and is partial", async () => {
  const cast = { timestamp: 1_502_000, type: "cast", sourceID: 11, abilityGameID: 23_881 };
  const { call } = await setup({ moment: () => ({ mine: { data: [cast], nextPageTimestamp: 1_520_000 } }) });
  const { body } = await call({ fight: 4, from: 0, to: 60 });

  assert.equal(review(body).status, "partial");
  assert.deepEqual([momentOf(body).casts?.found, momentOf(body).casts?.readTo], [1, 20]);
  assert.match(review(body).notes.join(" "), /casts of the window were read only up to second 20: 1 events/u);
});

test("a window outside the fight is refused, and a bad window reads nothing", async () => {
  const { call, wcl } = await setup();

  assert.match(String((await call({ fight: 4, from: 260, to: 300 })).body["message"]), /lasted 252 seconds/u);
  const before = wcl.calls.length;

  for (const args of [{ fight: 4, from: 0, to: 91 }, { fight: 4, from: 30, to: 30 }, { fight: 4, from: 5 }, { from: 0, to: 30 }]) {
    assert.match(String((await call(args)).body["error"]), /from and to go together/u, JSON.stringify(args));
  }

  assert.equal(wcl.calls.length, before);
});

test("the boss view lists time-stamped facts, each with a link to the fight and no cause", async () => {
  const { call } = await setup({ deaths: [{ id: 11, name: "Brak Stone", deathTime: 1_700_000, killingBlow: { name: "Shadow Bolt" } }] });
  const found = breakdown((await call({ fight: 4 })).body);

  assert.ok(found.moments.length > 0 && found.moments.length <= 6);
  assert.deepEqual(found.moments.map(item => item.at), found.moments.map(item => item.at).toSorted((a, b) => a - b));
  assert.ok(found.moments.some(item => item.what === "death" && item.at === 200));
  assert.ok(found.moments.every(item => item.link === `https://forever.warcraftlogs.com/reports/${CODE}#fight=4`));
  assert.ok(found.moments.every(item => !/because|caused|should/u.test(item.what)));
});

test("enchant names use the pinned effect values and contain no game placeholders", () => {
  assert.equal(enchantName(15), "Stamina +1 and Armor +8");
  assert.equal(enchantName(1_843), "Armor +40");
  assert.equal(enchantName(8_205), "Weapon Damage +6");
  assert.equal(enchantName(7_565), "+101 HP");
  assert.equal(enchantName(7_883), "Spell Damage +15 and +1% Critical Strike");
  assert.equal(enchantName(7_885), "Stamina +16 and Defense +7");
  assert.equal(enchantName(7_920), "Tinker: Nitro Boosts");
  assert.equal(enchantName(2_802), "Agility");
  assert.equal(ENCHANT_ROWS.includes("$"), false);
});

test("Trial by Fire at rank 2 and rank 1 gives the numbers of that rank", () => {
  assert.match(talentAt(129_424, 2)?.effect ?? "", /Fire Nova spell by 20% and reduces its cooldown by 4 sec, and increases the duration of your Magma Totem by 20 sec/u);
  assert.match(talentAt(129_424, 1)?.effect ?? "", /Fire Nova spell by 10% and reduces its cooldown by 2 sec, and increases the duration of your Magma Totem by 10 sec/u);
  assert.equal(talentAt(129_424, 3)?.effect, null);
  assert.equal(talentAt(999_999, 1), null);
  assert.deepEqual([enchantName(1_643), enchantName(25), enchantName(1_900), enchantName(987_654), enchantName(null)], ["Sharpened +8", "Shadow Oil", "Crusader", "unknown enchant 987654", null]);
});

test("the build names talents, the oil and unenchanted slots, and a different build is noted", async () => {
  const { call } = await setup({ pullInfo: talentPull([[129_424, 2], [999_999, 1]], [[129_432, 5]], variables => ({ gear: variables["code"] === CODE ? oiled(0) : slots(1_900, 40) })) });
  const { body } = await call({ fight: 4 });
  const found = breakdown(body);

  assert.deepEqual(found.build?.talents?.map(item => [item.talent, item.rank, item.max]), [["Trial by Fire", 2, 2]]);
  assert.deepEqual(found.build?.unknownTalents, [999_999]);
  assert.deepEqual(found.build?.stats, { strength: 120, agility: null, stamina: null, intellect: 30, spirit: null, armor: null, critMelee: null, critRanged: null, critSpell: null });
  assert.deepEqual(found.build?.mainHand, { enchant: null, temporary: "Shadow Oil" });
  assert.equal(found.consumables.weaponEnchant?.mainHand, "Shadow Oil");
  assert.deepEqual(found.build?.unenchanted, ["Main hand"]);
  assert.deepEqual(found.talentDifferences?.find(item => item.talent === "Concussion")?.references, [5, 5]);
  assert.equal(found.talentDifferences?.find(item => item.talent === "Trial by Fire")?.you, 2);
  assert.equal(found.buildAlikePct, 0);
  assert.deepEqual(found.references.map(item => item.alikePct), [0, 0]);
  assert.match(review(body).notes.join(" "), /builds of the references differ a lot/u);
  assert.match(review(body).notes.join(" "), /another weapon setup/u);
});

test("a log with no talent tree gives no build numbers and no differences", async () => {
  const { call } = await setup();
  const found = breakdown((await call({ fight: 4 })).body);

  assert.deepEqual([found.build?.talents, found.talentDifferences, found.buildAlikePct], [null, null, null]);
});

test("the fight facts name enemy abilities, adds that lived to the end and the confirmed plan", async () => {
  const { call, f } = await setup();
  const bare = breakdown((await call({ fight: 4 })).body).fightContext;
  const bolt = bare?.abilities.find(item => item.ability === "Shadow Bolt");

  assert.equal(bare?.plan, null);
  assert.deepEqual([bolt?.spell, bolt?.casts, bolt?.firstAt, bolt?.usualGap, bolt?.raidDamage, bolt?.hitsOnYou, bolt?.damageOnYou], [999, 4, [10, 40, 70], 30, 9_000, 3, 1_500]);
  assert.deepEqual(bare?.adds, [{ name: "Ghoul", count: 3, firstHitAt: 20, died: 2, shortestLived: 30, longestLived: 65, aliveAtEnd: 1 }]);

  const made = makeBossStrategy("Winterchill", { phases: [{ name: "Phase 1", lines: ["Spread out."] }], cooldowns: [], pull_check: { buffs: [], consumables: [], resistances: [] } });

  assert.ok(made.ok);
  const draft = await runEffect(f.db, Effect.flatMap(StrategyStore, store => store.saveDraft({ strategy: made.strategy, threadId: "700000000000000555", draftedBy: MEMBER_ID, now: NOW })));

  await runEffect(f.db, Effect.flatMap(StrategyStore, store => store.setMessage(draft.id, "700000000000000999")));
  await runEffect(f.db, Effect.flatMap(StrategyStore, store => store.confirm(draft.id, MEMBER_ID, NOW, draft.strategy)));

  assert.deepEqual(breakdown((await call({ fight: 4 })).body).fightContext?.plan?.phases, [{ name: "Phase 1", lines: ["Spread out."] }]);

  const secondMade = makeBossStrategy("Rage", { phases: [{ name: "Phase 1", lines: ["Stack up."] }], cooldowns: [], pull_check: { buffs: [], consumables: [], resistances: [] } });

  assert.ok(secondMade.ok);
  const secondDraft = await runEffect(f.db, Effect.flatMap(StrategyStore, store => store.saveDraft({ strategy: secondMade.strategy, threadId: "700000000000000556", draftedBy: MEMBER_ID, now: NOW })));

  await runEffect(f.db, Effect.flatMap(StrategyStore, store => store.setMessage(secondDraft.id, "700000000000000998")));
  await runEffect(f.db, Effect.flatMap(StrategyStore, store => store.confirm(secondDraft.id, MEMBER_ID, NOW, secondDraft.strategy)));

  assert.equal(breakdown((await call({ fight: 4 })).body).fightContext?.plan, null);
});

test("a second member shares the fight reads", async () => {
  const { call, wcl } = await setup();

  await call({ fight: 4 });
  await call({ fight: 4, player: "Oren Pike" });
  assert.equal(wcl.calls.filter(item => "pull" in item.variables && !("from" in item.variables)).length, 2);
  assert.equal(wcl.calls.filter(item => item.operation === "FightAbilityTable").length, 1);
});

test("long talent lists stay within the reply size", async () => {
  const many = Array.from({ length: 60 }, (_, index) => [129_389 + index, 1] as const);
  const { call } = await setup({ pullInfo: talentPull(many, many.map(([id]) => [id + 200, 1] as const)) });
  const { text, body } = await call({ fight: 4 });

  assert.ok(new TextEncoder().encode(text).length <= TOOL_RESULT_BYTES, `${text.length}`);
  assert.ok((breakdown(body).build?.talents?.length ?? 0) > 10);
});

test("a boss guide matches the encounter name with loose spelling, and no entry is a normal state", () => {
  for (const name of ["Old Gloomlurker", "old  gloomlurker", "Gloomlurker"]) assert.equal(guideFor(name)?.boss, "Old Gloomlurker", name);
  assert.equal(guideFor("Ghalralis the Abyssal")?.boss, "Gharalis the Abyssal");
  assert.equal(guideFor("Valdrus Blackthorne")?.boss, "The Wild King");
  assert.equal(guideFor("Rage Winterchill"), null);
});

test("the fight facts carry the guide of the boss with its disputed point and sources", async () => {
  const none = breakdown((await (await setup()).call({ fight: 4 })).body);

  assert.equal(none.fightContext?.guide, null);
  const found = breakdown((await (await setup({ boss: "Old Gloomlurker" })).call({ fight: 4 })).body);
  const blow = found.fightContext?.guide?.abilities.find(ability => ability.name === "Mournful Blow");

  assert.match(blow?.disputed ?? "", /threat stays and no swap is needed/u);
  assert.deepEqual(found.fightContext?.guide?.sources.map(source => source.name), ["Umbral Market", "Method"]);
});

test("every guide ability is unique within its boss and every source is an https link", () => {
  for (const guide of BOSS_GUIDES) {
    const names = guide.abilities.map(ability => ability.name);

    assert.equal(new Set(names).size, names.length, guide.boss);
    assert.ok(guide.sources.length > 0 && guide.sources.every(source => new URL(source.url).protocol === "https:"), guide.boss);
    assert.equal(guideFor(guide.boss)?.boss, guide.boss);
  }
});

test("cut hits on an add leave its lived times unknown", async () => {
  const { call } = await setup({ addsCut: true });
  const [ghoul] = breakdown((await call({ fight: 4 })).body).fightContext?.adds ?? [];

  assert.deepEqual([ghoul?.count, ghoul?.died, ghoul?.shortestLived, ghoul?.longestLived], [3, 2, null, null]);
});

test("a cut list of enemy casts gives no cast count and says where it stopped", async () => {
  const { call } = await setup({ castsCut: true });
  const { body } = await call({ fight: 4 });
  const bolt = breakdown(body).fightContext?.abilities.find(item => item.ability === "Shadow Bolt");

  assert.deepEqual([bolt?.casts, bolt?.firstAt[0], body["status"]], [null, 10, "partial"]);
  assert.match(review(body).notes.join(" "), /enemy casts were read only to second 110/u);
});

test("an omitted ability total makes the ability table unavailable", async () => {
  const { call } = await setup({
    abilities: variables => variables["code"] === CODE
      ? { data: { entries: [{ name: "Bloodthirst", actor: 11, hitCount: 18 }] } }
      : undefined,
  });

  const { body } = await call({ fight: 4 });
  assert.equal(review(body).status, "partial");
  assert.ok(breakdown(body).abilities.every(item => item.sharePct.you === null));
});

test("a null ability total makes the ability table unavailable", async () => {
  const { call } = await setup({
    abilities: variables => variables["code"] === CODE
      ? { data: { entries: [{ name: "Bloodthirst", actor: 11, total: null, hitCount: 18 }] } }
      : undefined,
  });

  const { body } = await call({ fight: 4 });
  assert.equal(review(body).status, "partial");
  assert.ok(breakdown(body).abilities.every(item => item.sharePct.you === null));
});

test("a measured zero ability total remains zero", async () => {
  const { call } = await setup({
    abilities: variables => variables["code"] === CODE
      ? { data: { entries: [row("Bloodthirst", 0, 0, { actor: 11, critHitCount: 0 }), row("Melee", 60_000, 60, { actor: 11 })] } }
      : undefined,
  });

  const { body } = await call({ fight: 4 });
  const bloodthirst = breakdown(body).abilities.find(item => item.ability === "Bloodthirst");
  assert.equal(bloodthirst?.sharePct.you, 0);
});

test("omitted ability counters retain zero-event meaning while explicit null counters are unavailable", async () => {
  const { call: omittedCall } = await setup({
    abilities: variables => variables["code"] === CODE
      ? { data: { entries: [{ name: "Bloodthirst", actor: 11, total: 36_000 }] } }
      : undefined,
  });

  const omitted = await omittedCall({ fight: 4 });
  const line = breakdown(omitted.body).abilities.find(item => item.ability === "Bloodthirst");
  assert.equal(line?.sharePct.you, 100);
  assert.equal(line?.critPct.you, null);

  const { call: nullCounterCall } = await setup({
    abilities: variables => variables["code"] === CODE
      ? { data: { entries: [{ name: "Bloodthirst", actor: 11, total: 36_000, hitCount: null }] } }
      : undefined,
  });

  const withNull = await nullCounterCall({ fight: 4 });
  assert.equal(review(withNull.body).status, "partial");
  assert.ok(breakdown(withNull.body).abilities.every(item => item.sharePct.you === null));
});

test("a nested ability uses its measured child total and inherits actor", async () => {
  const { call } = await setup({
    abilities: variables => variables["code"] === CODE
      ? { data: { entries: [{ name: "Power Infusion", actor: 11, subentries: [row("Whirlwind", 26_000, 12)] }, row("Bloodthirst", 36_000, 18, { actor: 11 })] } }
      : undefined,
  });

  const { body } = await call({ fight: 4 });
  const whirlwind = breakdown(body).abilities.find(item => item.ability === "Whirlwind");
  assert.ok(whirlwind !== undefined && whirlwind.sharePct.you !== null && whirlwind.sharePct.you > 0);
});

test("a missing incoming damage total makes incoming damage unavailable", async () => {
  const { call } = await setup({
    struck: variables => variables["code"] === CODE
      ? { data: { entries: [{ name: "Shadow Bolt", hitCount: 3, tickCount: 0 }] } }
      : undefined,
  });

  const { body } = await call({ fight: 4 });
  const bolt = breakdown(body).fightContext?.abilities.find(item => item.ability === "Shadow Bolt");
  assert.deepEqual([bolt?.hitsOnYou, bolt?.damageOnYou], [null, null]);
});

test("an incomplete damage roster row does not report zero DPS", async () => {
  const { call } = await setup({
    damageEntries: variables => variables["code"] === CODE && variables["fight"] === 4
      ? OURS.map(player => player.name === "Brak Stone"
        ? { name: player.name, id: player.id, type: player.type, icon: `${player.type}-${player.spec}`, itemLevel: 62, total: null, activeTime: player.active ?? 200_000 }
        : { name: player.name, id: player.id, type: player.type, icon: `${player.type}-${player.spec}`, itemLevel: 62, total: player.total, activeTime: player.active ?? 200_000 })
      : undefined,
  });

  const { body } = await call({});
  const fights = review(body).players[0]?.fights ?? [];
  assert.equal(fights.some(fight => fight.fight === 4), false);
  assert.equal(fights.some(fight => fight.fight === 5 && fight.role === "damage" && fight.dps > 0), true);
});

test("review_player refuses prefix resolution and missing-player certainty when fight evidence is incomplete", async () => {
  const { call } = await setup({ partial: "fight" });

  const prefix = await call({ fight: 4, player: "Brak" });
  assert.equal(prefix.body["status"], "unavailable");

  const missing = await call({ fight: 4, player: "Nobody Here" });
  assert.equal(missing.body["status"], "unavailable");

  const exact = await call({ fight: 4, player: "Brak Stone" });
  assert.equal(exact.body["status"], "partial");
});

test("review_player rejects conflicting compareWith fight links without falling back to channel history", async () => {
  const THEM = "QrStUvWx55556666";
  const THEM_URL = `https://www.warcraftlogs.com/reports/${THEM}`;
  const { f, call } = await setup();

  f.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state) VALUES ('req-rev-hist', ?, 'member', ?, ?, ?, '2026-12-13', 'filed')")
    .run(MEMBER_ID, CHANNEL, `earlier ${THEM_URL}#fight=7`, "2026-12-13T12:00:00Z");

  const conflicted = await call({ fight: 4, player: "Brak Stone", compareWith: THEM_URL }, { requestText: `compare ${THEM_URL}#fight=7 and ${THEM_URL}#fight=8` });
  assert.equal(conflicted.body["status"], "no_report");
});

test("review_player marks death evidence unavailable when a death entry lacks an id or timestamp", async () => {
  const missingId = await setup({
    deaths: [{ name: "Brak Stone", deathTime: (1_500 + 60) * 1_000, killingBlow: { name: "Shadow Bolt" } }],
  });

  const partial = await missingId.call({ fight: 4, player: "Brak Stone" });
  const fight = breakdown(partial.body);

  assert.equal(review(partial.body).status, "partial");
  assert.equal(fight.you.activePct, null);
  assert.equal(fight.you.diedAt, null);
  assert.equal(missingId.f.database.prepare("SELECT COUNT(*) AS n FROM wcl_report_cache WHERE scope = 'review:fight:v5:4'").get()?.["n"], 0);

  const missingAbility = await setup({
    deaths: [{ id: 11, name: "Brak Stone", deathTime: (1_500 + 60) * 1_000 }],
  });

  const known = await missingAbility.call({ fight: 4, player: "Brak Stone" });
  const knownFight = breakdown(known.body);

  assert.equal(review(known.body).status, "ok");
  assert.equal(knownFight.you.diedAt, 60);
});
