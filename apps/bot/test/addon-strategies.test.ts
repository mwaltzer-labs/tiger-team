import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { looseStruct, strictFields } from "@tiger/core/schema";
import { bossKey, makeBossStrategy, withConsumableIds, type StrategyBody } from "@tiger/core/boss-strategy";
import * as Effect from "effect/Effect";
import { StrategyStore } from "../src/stores/strategy-store.ts";
import type { D1Database } from "@tiger/core/d1-types";
import { UPLOAD, openFixture } from "./core/addon-fixture.ts";
import { prepareAddonRequest } from "../src/addon-api.ts";
import { escapeWowText } from "../src/addon-strategies.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run, runPreparedAddon } from "./run-effect.ts";

const PATH = "/api/addon/strategies";

const NOW = "2026-12-05T18:00:00.000Z";

const LEAD = "900000000000000001";

const body = {
  summary: "Kill adds | then boss.",
  phases: [{ name: "Phase |c1", lines: ["{skull} tanks |TInterface\\x:16|t", "Plain line."] }],
  cooldowns: [{ when: "Pull", player: "Brindle", ability: "Heroism", note: "after the add" }],
  pull_check: { buffs: ["Fort|cff"], consumables: ["Flask"], resistances: [{ school: "fire", min: 120 }], min_durability_pct: 80 },
} satisfies StrategyBody;

const replySchema = Schema.Struct({
  duties: Schema.Array(Schema.Unknown),
  schema: Schema.Literal(1),
  revision: Schema.String.check(Schema.isPattern(/^s1-[0-9a-f]{64}$/u)),
  nights: Schema.Array(Schema.Struct({ key: Schema.Literals(["wednesday", "sunday"]), label: Schema.String })),
  my_nights: Schema.Array(Schema.String),
  strategies: Schema.Array(looseStruct({
    id: Schema.Finite,
    night: Schema.String,
    boss: Schema.String,
    boss_key: Schema.String,
    summary: Schema.optional(Schema.String),
    phases: Schema.Array(Schema.Struct({ name: Schema.String, lines: Schema.Array(Schema.String) })),
    cooldowns: Schema.Array(Schema.Struct({ when: Schema.String, player: Schema.String, ability: Schema.String, note: Schema.optional(Schema.String) })),
    pull_check: Schema.Struct({ buffs: Schema.Array(Schema.String), consumables: Schema.Array(Schema.String), consumable_ids: Schema.optional(Schema.Array(Schema.Struct({ name: Schema.String, item_id: Schema.Finite, aura_spell_id: Schema.optional(Schema.Finite) }))), resistances: Schema.Array(Schema.Struct({ school: Schema.String, min: Schema.Finite })), min_durability_pct: Schema.optional(Schema.Finite) }),
    confirmed_at: Schema.String,
  })),
});

async function live(db: D1Database, boss: string, at = NOW): Promise<number> {
  const made = makeBossStrategy(boss, body);

  assert.ok(made.ok, made.ok ? "" : made.error);
  const draft = await run(db, Effect.flatMap(StrategyStore, store => store.saveDraft({ strategy: made.strategy, threadId: "820000000000000001", draftedBy: LEAD, now: at })));

  assert.equal(await run(db, Effect.flatMap(StrategyStore, store => store.confirm(draft.id, LEAD, at, draft.strategy))), "done");

  return draft.id;
}

async function fixture() {
  const f = await openFixture();
  const requests: string[] = [];

  const discord: typeof fetch = async input => {
    requests.push(String(input instanceof Request ? input.url : input));

    return new Response("{}", { status: 500 });
  };

  const env = { DB: f.d1, JOBS: { async send() {} }, DISCORD_BOT_TOKEN: "token", DISCORD_GUILD_ID: "830000000000000001" };
  await run(f.d1, Effect.flatMap(StrategyStore, store => store.saveSetup({ forum_id: "840000000000000001" }, LEAD, NOW)));

  const get = (key: string | undefined, init: { readonly address?: string; readonly at?: string; readonly etag?: string; readonly method?: string } = {}) => {
    const headers = new Headers({ "CF-Connecting-IP": init.address ?? "203.0.113.9" });

    if (key !== undefined) headers.set("authorization", `Bearer ${key}`);

    if (init.etag !== undefined) headers.set("If-None-Match", init.etag);

    return runPreparedAddon(env, prepareAddonRequest(new Request(`https://tigerteam.gg${PATH}`, { method: init.method ?? "GET", headers }), env, init.at ?? UPLOAD, undefined, withDiscordGlobalLimit(discord, createDiscordGlobalLimit())));
  };

  return { f, env, get, requests };
}

test("without a key, with an unknown key, or with the key of a member who left, the reply is 401 and holds no strategy", async t => {
  const { f, get } = await fixture();

  t.after(() => f.database.close());
  await live(f.d1, "Kael'thas");
  const installer = await f.memberInstall("m1");

  for (const key of [undefined, "short", "0".repeat(64), "A".repeat(64)]) {
    const response = await get(key);

    assert.equal(response?.status, 401);
    assert.deepEqual(await response?.json(), { error: "unauthorized" });
  }

  assert.equal((await get(installer.update_key))?.status, 200);
  f.database.prepare("UPDATE members SET left_at = ? WHERE id = 'm1'").run(UPLOAD);
  const left = await get(installer.update_key);

  assert.equal(left?.status, 401);
  assert.doesNotMatch(await left?.text() ?? "", /Kael/u);
});

test("only GET is allowed", async t => {
  const { f, get } = await fixture();

  t.after(() => f.database.close());
  const installer = await f.memberInstall("m1");
  const response = await get(installer.update_key, { method: "POST" });

  assert.equal(response?.status, 405);
  assert.equal(response?.headers.get("Allow"), "GET");
});

test("the reply holds the live plan of each boss under one night that fits every raid, and reads no Discord role", async t => {
  const { f, get, requests } = await fixture();

  t.after(() => f.database.close());
  const installer = await f.memberInstall("m1");
  const drafted = makeBossStrategy("Draft Boss", body);

  assert.ok(drafted.ok);
  await run(f.d1, Effect.flatMap(StrategyStore, store => store.saveDraft({ strategy: drafted.strategy, threadId: "820000000000000002", draftedBy: LEAD, now: NOW })));
  const kael = await live(f.d1, "Kael'thas", "2026-12-05T18:00:00.000Z");
  const vashj = await live(f.d1, "Lady Vashj", "2026-12-05T18:05:00.000Z");
  const response = await get(installer.update_key);

  assert.equal(response?.status, 200);
  assert.equal(response?.headers.get("Cache-Control"), "private, no-store");
  const reply = Schema.decodeUnknownSync(replySchema, strictFields)(await response?.json());

  assert.deepEqual(reply.my_nights, []);
  assert.deepEqual(reply.nights, [{ key: "wednesday", label: "All raids" }]);
  assert.deepEqual(reply.strategies.map(item => [item.id, item.night, item.boss, item.boss_key]), [[kael, "wednesday", "Kael'thas", "kael'thas"], [vashj, "wednesday", "Lady Vashj", "lady vashj"]]);
  assert.equal(reply.strategies[1]?.confirmed_at, "2026-12-05T18:05:00.000Z");
  assert.equal(reply.strategies[1]?.pull_check.min_durability_pct, 80);
  assert.deepEqual(requests, [], "no Discord role is read");

  const other = Schema.decodeUnknownSync(replySchema, strictFields)(await (await get((await f.memberInstall("m3")).update_key, { address: "203.0.113.10" }))?.json());

  assert.deepEqual(other, reply, "every member gets the same reply");
});

test("the reply writes the first name of one character in full again, as the addon matches the full name, and only where the text still fits", async t => {
  const { f, get } = await fixture();

  t.after(() => f.database.close());
  const insert = f.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES ('m1', ?, ?, 'warrior', 'arms', 'melee', 0)");

  insert.run("Twin", "Alpha");
  insert.run("Twin", "Beta");
  insert.run("Thalindrasse", "Morwennalyn");
  insert.run("Sablethornes", "Bramblewoven");

  const made = makeBossStrategy("Kael'thas", {
    summary: "Oak leads.",
    phases: [{ name: "Phase 1", lines: ["Oak: tank {skull}.", "Oak Warden: heal. oak, Stand and Ash: dps.", "Twin: dps. Twin Alpha: dps. Oaks and Nobody: wait.", "Thalindrasse: kite.", "Sablethornes: disarm."] }],
    cooldowns: [
      { when: "Pull", player: "Oak", ability: "Heroism" }, { when: "Pull", player: "Twin Alpha", ability: "Shield Wall" },
      { when: "Pull", player: "Thalindrasse", ability: "Taunt" }, { when: "Pull", player: "Nobody", ability: "Bandage" },
      { when: "Pull", player: "Sablethornes", ability: "Disarm" },
    ],
    pull_check: { buffs: [], consumables: [], resistances: [] },
  });

  assert.ok(made.ok, made.ok ? "" : made.error);
  const long = `Oak ${"z".repeat(196)}`;
  const strategy = { ...made.strategy, phases: [...made.strategy.phases, { name: "Phase 2", lines: [long] }] };
  const draft = await run(f.d1, Effect.flatMap(StrategyStore, store => store.saveDraft({ strategy, threadId: "820000000000000001", draftedBy: LEAD, now: NOW })));

  assert.equal(await run(f.d1, Effect.flatMap(StrategyStore, store => store.confirm(draft.id, LEAD, NOW, draft.strategy))), "done");
  const reply = Schema.decodeUnknownSync(replySchema, strictFields)(await (await get((await f.memberInstall("m1")).update_key))?.json());
  const item = reply.strategies[0];

  assert.equal(item?.summary, "Oak Warden leads.");
  assert.deepEqual(item?.phases[0]?.lines, [
    "Oak Warden: tank {skull}.", "Oak Warden: heal. Oak Warden, Stand In and Ash Grove: dps.", "Twin: dps. Twin Alpha: dps. Oaks and Nobody: wait.", "Thalindrasse Morwennalyn: kite.", "Sablethornes Bramblewoven: disarm.",
  ]);
  assert.deepEqual(item?.phases[1]?.lines, [long], "a line that would be over its limit stays as it is");
  assert.deepEqual(item?.cooldowns.map(cooldown => cooldown.player), ["Oak Warden", "Twin Alpha", "Thalindrasse Morwennalyn", "Nobody", "Sablethornes"]);
});

test("each | sign of each text is doubled, so a strategy cannot carry a WoW escape sequence", async t => {
  const { f, get } = await fixture();

  t.after(() => f.database.close());
  const installer = await f.memberInstall("m1");

  await live(f.d1, "Boss");
  const reply = Schema.decodeUnknownSync(replySchema, strictFields)(await (await get(installer.update_key))?.json());
  const strategy = reply.strategies[0];

  assert.equal(strategy?.summary, "Kill adds || then boss.");
  assert.equal(strategy?.phases[0]?.name, "Phase ||c1");
  assert.deepEqual(strategy?.phases[0]?.lines, ["{skull} tanks ||TInterface\\x:16||t", "Plain line."]);
  assert.equal(strategy?.cooldowns[0]?.note, "after the add");
  assert.deepEqual(strategy?.pull_check.buffs, ["Fort||cff"]);

  const json = JSON.stringify(reply);

  assert.ok(json.split("||").length > 5);
  assert.equal(json.replaceAll("||", "").includes("|"), false);
  assert.equal(escapeWowText("a|b||c"), "a||b||||c");
});

test("a guild with no strategy setup still gets the plans, and an empty reply when there is none", async t => {
  const { f, get } = await fixture();

  t.after(() => f.database.close());
  f.database.prepare("DELETE FROM settings WHERE key = 'boss_strategy'").run();
  const installer = await f.memberInstall("m1");
  const empty = Schema.decodeUnknownSync(replySchema, strictFields)(await (await get(installer.update_key))?.json());

  assert.deepEqual([empty.nights, empty.my_nights, empty.strategies], [[{ key: "wednesday", label: "All raids" }], [], []]);
  await live(f.d1, "Boss");
  assert.equal(Schema.decodeUnknownSync(replySchema, strictFields)(await (await get(installer.update_key))?.json()).strategies.length, 1);
});

test("a plan that was confirmed with the night of an old setup is exported with the one night", async t => {
  const { f, get } = await fixture();

  t.after(() => f.database.close());
  const installer = await f.memberInstall("m1");
  const id = await live(f.d1, "Old Boss");

  f.database.prepare("UPDATE boss_strategies SET content = ? WHERE id = ?").run(JSON.stringify({ v: 1, boss: "Old Boss", night: "wednesday", summary: "s".repeat(300), phases: [{ name: "Phase", lines: ["l".repeat(190)] }], cooldowns: [], pull_check: { buffs: [], consumables: [], resistances: [] } }), id);
  const reply = Schema.decodeUnknownSync(replySchema, strictFields)(await (await get(installer.update_key))?.json());

  assert.deepEqual(reply.strategies.map(item => [item.id, item.night, item.summary?.length]), [[id, "wednesday", 300]]);
});

test("the revision is stable until the content changes, and an unchanged revision answers 304", async t => {
  const { f, get } = await fixture();

  t.after(() => f.database.close());
  const installer = await f.memberInstall("m1");

  await live(f.d1, "Kael'thas");
  const first = await get(installer.update_key);
  const etag = first?.headers.get("ETag") ?? "";
  const firstReply = Schema.decodeUnknownSync(replySchema, strictFields)(await first?.json());

  assert.equal(etag, `"${firstReply.revision}"`);
  const again = Schema.decodeUnknownSync(replySchema, strictFields)(await (await get(installer.update_key, { at: "2026-09-18T19:30:00.000Z" }))?.json());

  assert.equal(again.revision, firstReply.revision);
  const unchanged = await get(installer.update_key, { etag, at: "2026-09-18T19:40:00.000Z" });

  assert.equal(unchanged?.status, 304);
  assert.equal(await unchanged?.text(), "");
  assert.equal(unchanged?.headers.get("ETag"), etag);
  await live(f.d1, "Kael'thas", "2026-12-06T18:00:00.000Z");
  const changed = await get(installer.update_key, { etag, at: "2026-09-18T19:50:00.000Z" });

  assert.equal(changed?.status, 200);
  assert.notEqual(Schema.decodeUnknownSync(replySchema, strictFields)(await changed?.json()).revision, firstReply.revision);
  assert.equal((await get("2".repeat(64), { etag, at: "2026-09-18T20:00:00.000Z" }))?.status, 401);
});

test("the reply is limited by address and by member", async t => {
  const { f, get } = await fixture();

  t.after(() => f.database.close());
  const installer = await f.memberInstall("m2");
  const other = await f.memberInstall("m4");

  for (let i = 0; i < 30; i++) assert.equal((await get(installer.update_key))?.status, 200);
  const refused = await get(installer.update_key);

  assert.equal(refused?.status, 429);
  assert.ok(Number(refused?.headers.get("Retry-After")) > 0);
  assert.equal((await get(other.update_key))?.status, 200);
});

test("the boss key of the addon is the key of the server", () => {
  const vectors: readonly (readonly [string, string])[] = [
    ["Kael'thas", "kael'thas"], ["  Kael’thas  ", "kael'thas"], ["Kael‘thas", "kael'thas"], ["The   Lurker\tBelow\n", "the lurker below"],
    ["Nefarian Prime x", "nefarian prime x"], ["Élise", "élise"], ["A×B", "a×b"], ["", ""], ["   ", ""],
  ];

  for (const [name, key] of vectors) assert.equal(bossKey(name), key, JSON.stringify(name));
});

test("the reply carries the consumable IDs with the escaped names, an older plan has no ID key, and the revision follows the IDs", async t => {
  const { f, get } = await fixture();

  t.after(() => f.database.close());
  const installer = await f.memberInstall("m1");
  const plain = makeBossStrategy("Plain Boss", body);
  const named = makeBossStrategy("Named Boss", { ...body, pull_check: { ...body.pull_check, consumables: ["Pipe|Potion", "Flask"] } });

  assert.ok(plain.ok && named.ok);

  const save = async (strategy: typeof named.strategy, at: string) => {
    const draft = await run(f.d1, Effect.flatMap(StrategyStore, store => store.saveDraft({ strategy, threadId: "820000000000000001", draftedBy: LEAD, now: at })));

    assert.equal(await run(f.d1, Effect.flatMap(StrategyStore, store => store.confirm(draft.id, LEAD, at, draft.strategy))), "done");
  };

  await save(plain.strategy, "2026-12-05T18:00:00.000Z");
  const before = Schema.decodeUnknownSync(replySchema, strictFields)(await (await get(installer.update_key))?.json());

  await save(withConsumableIds(named.strategy, [{ name: "Pipe|Potion", item_id: 13458, aura_spell_id: 17546 }, { name: "Flask", item_id: 13510 }]), "2026-12-05T18:05:00.000Z");
  const after = Schema.decodeUnknownSync(replySchema, strictFields)(await (await get(installer.update_key))?.json());
  const first = after.strategies.find(item => item.boss === "Plain Boss");
  const second = after.strategies.find(item => item.boss === "Named Boss");

  assert.ok(first && second);
  assert.equal("consumable_ids" in first.pull_check, false, "an older plan has the names only");
  assert.deepEqual(second.pull_check.consumables, ["Pipe||Potion", "Flask"]);
  assert.deepEqual(second.pull_check.consumable_ids, [{ name: "Pipe||Potion", item_id: 13458, aura_spell_id: 17546 }, { name: "Flask", item_id: 13510 }]);
  assert.ok(second.pull_check.consumable_ids?.every(entry => second.pull_check.consumables.includes(entry.name)), "each ID names one consumable exactly");
  assert.notEqual(after.revision, before.revision);
});
