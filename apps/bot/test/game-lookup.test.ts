import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { D1Database } from "@tiger/core/d1-types";
import { looseStruct } from "@tiger/core/schema";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { AGENT_TOOLS } from "../src/agent-tool-registry.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { toolDefinition } from "../src/capabilities/agent.ts";
import type { ResolvedRecipe } from "../src/capabilities/auction.ts";
import { strictFields } from "../src/capabilities/contract.ts";
import { GameLookup, RecipeLookup, gameLookup, gameLookupContract, recipeMaterials, recipeMaterialsContract } from "../src/capabilities/game-lookup.ts";
import { createGameLookupCache, foreverUseSpell, gameLookupTool, lookupCacheSize, parseReagents, recipeMaterialsTool, resolveRecipe } from "../src/game-lookup.ts";
import { run as runEffect, runCapability as run, runPure, runSyncPure } from "./run-effect.ts";
import { effectTools } from "./bound-tools.ts";

const NO_DB: D1Database = { prepare: () => { throw new Error("no db"); } };

const TOOLTIP = '<table><tr><td><a href="/forever/spell=402004"><b>Pain Suppression</b></a><table><tr><td>8% of base mana</td><th>40 yd range</th></tr></table><table><tr><td>Instant</td><th><!--cooldownText-->3 min cooldown<!--cooldownText--><!--baseCooldown:3 min cooldown--></th></tr></table><div>Requires Priest</div><br /></td></tr></table><table><tr><td><div class="q">Reduces damage taken by 40% &amp; more.</div></td></tr></table>';

const resultSchema = Schema.Struct({
  matches: Schema.Array(Schema.Struct({ kind: Schema.String, id: Schema.Finite, name: Schema.String, url: Schema.String, category: Schema.optional(Schema.String), summary: Schema.optional(Schema.String), details: Schema.optional(Schema.String) })),
  error: Schema.optional(Schema.String),
});

function fakeWowhead(calls: string[], ok = true): typeof fetch {
  return async (input, init) => {
    const url = String(input);
    calls.push(url);

    if (!ok) return new Response(null, { status: 503 });

    if (!new Headers(init?.headers).get("User-Agent")?.startsWith("TigerTeamBot/")) return new Response(null, { status: 403 });

    if (url.startsWith("https://www.wowhead.com/forever/search/suggestions-template?q=")) return Response.json({ results: [
      { type: 6, id: 402004, name: "Pain Suppression", pinDescription: "Reduces damage taken.", pinBreadcrumb: ["Abilities", "Priest"] },
      { type: 3, id: 19019, name: "Thunderfury", pinDescription: "A sword.", pinBreadcrumb: null },
      { type: 162, id: 321179, name: "News about Pain Suppression", pinBreadcrumb: null },
    ] });

    if (url === "https://nether.wowhead.com/forever/tooltip/spell/402004") return Response.json({ tooltip: TOOLTIP });

    return new Response(null, { status: 404 });
  };
}

test("game_lookup returns exact Forever data as plain text and only spells, items, quests and NPCs", async () => {
  const calls: string[] = [];
  const result = Schema.decodeUnknownSync(resultSchema)(JSON.parse(await runPure(gameLookupTool(fakeWowhead(calls)).run('{"name":"Pain Suppression","query":"ignored"}'))));

  assert.deepEqual(result.matches.map(match => match.kind), ["spell", "item"], "the news post is dropped");
  const spell = result.matches[0];
  assert.ok(spell);
  assert.equal(spell.url, "https://www.wowhead.com/forever/spell=402004");
  assert.equal(spell.category, "Abilities / Priest");
  assert.equal(spell.details, "Pain Suppression\n8% of base mana 40 yd range\nInstant 3 min cooldown\nRequires Priest\nReduces damage taken by 40% & more.");
  assert.equal(result.matches[1]?.details, undefined, "a missing tooltip leaves the search summary");
  assert.ok(calls.every(url => url.startsWith("https://www.wowhead.com/forever/") || url.startsWith("https://nether.wowhead.com/forever/")));
});

test("game_lookup filters by kind, cleans the name and reports a miss or an outage", async () => {
  const calls: string[] = [];
  const tool = gameLookupTool(fakeWowhead(calls));

  const items = Schema.decodeUnknownSync(resultSchema)(JSON.parse(await runPure(tool.run('{"name":"Thunderfury","kind":"item"}'))));
  assert.deepEqual(items.matches.map(match => match.name), ["Thunderfury"]);

  await runPure(tool.run('{"name":"<@123456> Pain Suppression!!","kind":"bogus"}'));
  assert.equal(new URL(calls.at(-3) ?? "").searchParams.get("q"), "123456 Pain Suppression", "symbols are dropped from the name");

  const quests = Schema.decodeUnknownSync(resultSchema)(JSON.parse(await runPure(tool.run('{"name":"Pain Suppression","kind":"quest"}'))));
  assert.deepEqual(quests.matches, []);
  assert.match(quests.error ?? "", /no Forever quest named Pain Suppression/u);

  assert.match(Schema.decodeUnknownSync(resultSchema)(JSON.parse(await runPure(tool.run("not json")))).error ?? "", /Give the name/u);

  const down = Schema.decodeUnknownSync(resultSchema)(JSON.parse(await runPure(gameLookupTool(fakeWowhead([], false)).run('{"name":"Innervate"}'))));
  assert.match(down.error ?? "", /unavailable/u);
});

test("game_lookup keeps a found answer, so a repeat needs no request and an outage after it still answers", async () => {
  const calls: string[] = [];
  const cache = createGameLookupCache();
  const first = await runPure(gameLookupTool(fakeWowhead(calls), cache).run('{"name":"Pain Suppression","kind":"spell"}'));
  const used = calls.length;

  assert.equal(await runPure(gameLookupTool(fakeWowhead(calls), cache).run('{"name":"pain suppression","kind":"spell"}')), first);
  assert.equal(calls.length, used, "the repeat made no request");

  const blocked = gameLookupTool(async () => new Response(null, { status: 403 }), cache);

  assert.equal(await runPure(blocked.run('{"name":"Pain Suppression","kind":"spell"}')), first, "a block of Wowhead does not hide a name that was found");
  assert.match(Schema.decodeUnknownSync(resultSchema)(JSON.parse(await runPure(blocked.run('{"name":"Innervate","kind":"spell"}')))).error ?? "", /unavailable.*nothing about whether the name exists/u);
});

test("game_lookup tries a 5xx or a network error once more, and a 403 not at all", async () => {
  let blockedCalls = 0;
  let flakyCalls = 0;

  const blocked = gameLookupTool(async () => {
    blockedCalls += 1;

    return new Response(null, { status: 403 });
  });

  await runPure(blocked.run('{"name":"Innervate"}'));
  assert.equal(blockedCalls, 1);

  const flaky = gameLookupTool(async (input, init) => {
    flakyCalls += 1;

    if (flakyCalls === 1) throw new Error("network");

    return fakeWowhead([])(input, init);
  });

  assert.equal(Schema.decodeUnknownSync(resultSchema)(JSON.parse(await runPure(flaky.run('{"name":"Pain Suppression","kind":"spell"}')))).matches[0]?.name, "Pain Suppression");
  assert.ok(flakyCalls >= 2);
});

const recorded = Schema.decodeUnknownSync(Schema.Struct({
  search: Schema.Record(Schema.String, Schema.Array(looseStruct({ type: Schema.Finite, id: Schema.Finite, name: Schema.String }))),
  tooltips: Schema.Record(Schema.String, Schema.String),
}))(JSON.parse(readFileSync(new URL("./fixtures/wowhead-recipes.json", import.meta.url), "utf8")));

function recordedWowhead(calls: string[] = []): typeof fetch {
  return async input => {
    const url = String(input);
    calls.push(url);

    if (url.startsWith("https://www.wowhead.com/forever/search/suggestions-template?q=")) {
      const query = new URL(url).searchParams.get("q") ?? "";

      return Response.json({ results: recorded.search[query] ?? [] });
    }

    const tooltip = recorded.tooltips[url.replace("https://nether.wowhead.com/forever/tooltip/", "")];

    return tooltip === undefined ? new Response(null, { status: 404 }) : Response.json({ tooltip });
  };
}

const materialsSchema = Schema.Struct({
  basis: Schema.optional(Schema.Literals(["in_game_scan", "wowhead"])),
  recipe: Schema.optional(Schema.Struct({ name: Schema.String, url: Schema.optional(Schema.String), requires: Schema.optional(Schema.String) })),
  quantity: Schema.optional(Schema.Finite),
  reagents: Schema.optional(Schema.Array(Schema.Struct({ item: Schema.String, perCraft: Schema.Finite, total: Schema.Finite }))),
  note: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
});

test("parseReagents keeps the counts that Wowhead writes, and 1 where it writes none", () => {
  const flask = [{ item: "Gromsblood", itemId: 8846, count: 30 }, { item: "Stonescale Oil", itemId: 13423, count: 10 }, { item: "Black Lotus", itemId: 13468, count: 1 }, { item: "Crystal Vial", itemId: 8925, count: 1 }];

  assert.deepEqual(parseReagents(recorded.tooltips["spell/17635"] ?? ""), flask, "the craft spell: Reagents:");
  assert.deepEqual(parseReagents(recorded.tooltips["item/13519"] ?? ""), flask, "the recipe item: Requires ...");
  assert.deepEqual(parseReagents(recorded.tooltips["spell/7259"] ?? "")?.map(reagent => reagent.count), [1, 1, 1]);
  assert.equal(parseReagents(TOOLTIP), null, "a spell with no reagents has no list");
});

test("recipe_materials gives the counts for one craft and the totals for a batch", async () => {
  const calls: string[] = [];
  const result = Schema.decodeUnknownSync(materialsSchema)(JSON.parse(await runPure(effectTools(NO_DB, await runEffect(NO_DB, recipeMaterialsTool(recordedWowhead(calls)))).run('{"recipe":"Flask of the Titans","quantity":5}'))));

  assert.equal(result.recipe?.url, "https://www.wowhead.com/forever/spell=17635", "the craft spell wins over the flask item");
  assert.deepEqual(result.reagents, [
    { item: "Gromsblood", perCraft: 30, total: 150 },
    { item: "Stonescale Oil", perCraft: 10, total: 50 },
    { item: "Black Lotus", perCraft: 1, total: 5 },
    { item: "Crystal Vial", perCraft: 1, total: 5 },
  ]);
  assert.match(result.note ?? "", /exact, including the 1s/u);
  assert.ok(calls.every(url => url.startsWith("https://www.wowhead.com/forever/") || url.startsWith("https://nether.wowhead.com/forever/")));

  const potions = Schema.decodeUnknownSync(materialsSchema)(JSON.parse(await runPure(effectTools(NO_DB, await runEffect(NO_DB, recipeMaterialsTool(recordedWowhead()))).run('{"recipe":"Recipe: Nature Protection Potion","quantity":40}'))));
  assert.deepEqual(potions.reagents?.map(reagent => `${reagent.total} ${reagent.item}`), ["40 Liferoot", "40 Stranglekelp", "40 Leaded Vial"]);
});

test("recipe_materials says it could not confirm the materials, and does not guess", async () => {
  const missing = Schema.decodeUnknownSync(materialsSchema)(JSON.parse(await runPure(effectTools(NO_DB, await runEffect(NO_DB, recipeMaterialsTool(recordedWowhead()))).run('{"recipe":"Elixir of Nothing"}'))));
  assert.match(missing.error ?? "", /could not confirm the materials; do not guess the counts/u);
  assert.equal(missing.reagents, undefined);

  const down = Schema.decodeUnknownSync(materialsSchema)(JSON.parse(await runPure(effectTools(NO_DB, await runEffect(NO_DB, recipeMaterialsTool(async () => new Response(null, { status: 503 })))).run('{"recipe":"Flask of the Titans"}'))));
  assert.match(down.error ?? "", /not confirmed/u);
});

test("game_lookup also returns the reagents of a craft with their counts", async () => {

  const result = Schema.decodeUnknownSync(Schema.Struct({ matches: Schema.Array(Schema.Struct({ id: Schema.Finite, reagents: Schema.optional(Schema.Array(Schema.Struct({ item: Schema.String, count: Schema.Finite }))) })) }))(JSON.parse(await runPure(gameLookupTool(recordedWowhead()).run('{"name":"Flask of the Titans","kind":"spell"}'))));

  assert.deepEqual(result.matches.find(match => match.id === 17635)?.reagents?.map(reagent => reagent.count), [30, 10, 1, 1]);
});

test("recipe_materials uses the in-game scan first and Wowhead only when no scan has the recipe", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  database.prepare("INSERT INTO addon_recipe_reagents (recipe_id, profession, recipe_name, item_name, reagents, observed_at, member_id) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(17635, "alchemy", "Flask of the Titans", "Flask of the Titans", JSON.stringify([{ item_id: 8846, name: "Gromsblood", count: 1 }, { name: "Crystal Vial", count: 1 }]), 1_795_651_200, "900000000000000001");
  const calls: string[] = [];
  const scan = await runEffect(d1, resolveRecipe(recordedWowhead(calls), "Flask of the Titans"));
  assert.ok("basis" in scan && scan.basis === "in_game_scan");
  assert.ok("error" in await runEffect(d1, resolveRecipe(async () => Response.json({ results: [] }), "No Such")));
  const tool = effectTools(d1, await runEffect(d1, recipeMaterialsTool(recordedWowhead(calls))));

  const scannedRaw = await runPure(tool.run('{"recipe":"flask of the titans","quantity":3}'));
  assert.equal(scannedRaw.includes("900000000000000001"), false, "scanner member_id stays out of the reply");
  const scanned = Schema.decodeUnknownSync(materialsSchema)(JSON.parse(scannedRaw));
  assert.equal(scanned.basis, "in_game_scan");
  assert.deepEqual(scanned.reagents, [{ item: "Gromsblood", perCraft: 1, total: 3 }, { item: "Crystal Vial", perCraft: 1, total: 3 }]);
  assert.deepEqual(calls, [], "a scanned recipe needs no Wowhead request");

  const fallback = Schema.decodeUnknownSync(materialsSchema)(JSON.parse(await runPure(tool.run('{"recipe":"Nature Protection Potion","quantity":2}'))));
  assert.equal(fallback.basis, "wowhead");
  assert.deepEqual(fallback.reagents?.map(reagent => reagent.total), [2, 2, 2]);
});


test("game_lookup and recipe_materials stay separate with pinned schemas and no serviceAction", async () => {
  assert.notEqual(gameLookupContract, recipeMaterialsContract);
  assert.equal(gameLookup.contract, gameLookupContract);
  assert.equal(recipeMaterials.contract, recipeMaterialsContract);
  assert.deepEqual(gameLookupContract.access, AGENT_TOOLS.game_lookup);
  assert.deepEqual(recipeMaterialsContract.access, AGENT_TOOLS.recipe_materials);
  assert.deepEqual(gameLookupContract.annotations, { readOnly: true, destructive: false, idempotent: true, openWorld: true });
  assert.deepEqual(recipeMaterialsContract.annotations, { readOnly: true, destructive: false, idempotent: true, openWorld: true });

  const lookupDef = toolDefinition(gameLookupContract);
  const recipeDef = toolDefinition(recipeMaterialsContract);
  assert.deepEqual(gameLookupTool().definition, lookupDef);
  assert.deepEqual((await runEffect(NO_DB, recipeMaterialsTool())).definition, recipeDef);
});

test("chatTool and run preserve lenient defaults, quantity coercion, and strict outputs", async t => {
  const lookupCalls: (readonly [string, string])[] = [];

  const lookupServices = Context.make(GameLookup, {
    lookup: (name, kind) => Effect.sync(() => {
      lookupCalls.push([name, kind]);

      return { source: "Wowhead Forever database", matches: [{ kind: "spell" as const, id: 1, name, url: "https://www.wowhead.com/forever/spell=1" }] };
    }),
  });

  const fixtureRecipe: ResolvedRecipe = {
    basis: "in_game_scan",
    source: "scan",
    name: "Flask of the Titans",
    recipe: { name: "Flask of the Titans", profession: "alchemy", recipeId: 17635, scannedAt: "2026-11-26" },
    makes: "Flask of the Titans",
    reagents: [{ item: "Gromsblood", itemId: 8846, count: 2 }],
    note: "note",
  };

  const recipeCalls: string[] = [];

  const recipeServices = Context.make(RecipeLookup, {
    resolve: name => Effect.sync(() => {
      recipeCalls.push(name);

      return fixtureRecipe;
    }),
  });

  const neverTransport: typeof fetch = async () => assert.fail("empty input must not call transport");
  const neverDb: D1Database = { prepare: () => assert.fail("empty input must not call db") };
  const lookupTool = gameLookupTool(neverTransport);
  const recipeTool = effectTools(neverDb, await runEffect(neverDb, recipeMaterialsTool(neverTransport)));

  const missingLookup = { matches: [], error: "Give the name of a spell, item, quest or NPC." };
  const missingRecipe = { error: "Give the name of a craft or the item it makes." };

  for (const raw of ["", "not json", "null", "[]", "123", '"x"', "true", "{}", '{"name":123}', '{"name":"   "}', '{"name":"<@>!!!"}']) {
    assert.equal(await runPure(lookupTool.run(raw)), JSON.stringify(missingLookup), raw);
  }

  for (const raw of ["", "not json", "null", "[]", "123", '"x"', "true", "{}", '{"recipe":123}', '{"recipe":"Recipe: !!!"}']) {
    assert.equal(await runPure(recipeTool.run(raw)), JSON.stringify(missingRecipe), raw);
  }

  assert.deepEqual(await run(gameLookup, [], lookupServices), Result.fail(missingLookup));
  assert.deepEqual(await run(recipeMaterials, null, recipeServices), Result.fail(missingRecipe));
  assert.equal(lookupCalls.length, 0);
  assert.equal(recipeCalls.length, 0);

  const lookupHandler = t.mock.method(gameLookup, "handler");
  const lookupRun = await run(gameLookup, { name: "<@9> Pain Suppression!!", kind: "bogus", member: "private-name" }, lookupServices);
  assert.ok(Result.isSuccess(lookupRun));
  assert.deepEqual(lookupCalls, [["9 Pain Suppression", "any"]]);
  assert.equal(lookupHandler.mock.callCount(), 1);

  const recipeHandler = t.mock.method(recipeMaterials, "handler");
  let sampleRecipeOut: typeof recipeMaterialsContract.output.Type | undefined;

  for (const [quantity, expected] of [["3", 3], [" 4 ", 4], ["1e2", 100], [[2], 2], [1_000, 1_000], [0, 1], [2.5, 1], ["", 1], [null, 1], [true, 1], [false, 1], ["x", 1]] as const) {
    const out = await run(recipeMaterials, { recipe: "Recipe: Flask of the Titans", quantity, member: "private-name" }, recipeServices);
    assert.ok(Result.isSuccess(out), JSON.stringify(quantity));
    assert.equal(out.success.quantity, expected, JSON.stringify(quantity));
    assert.equal(out.success.reagents[0]?.total, expected * 2, JSON.stringify(quantity));

    if (quantity === "3") sampleRecipeOut = out.success;
  }

  const large = await run(recipeMaterials, { recipe: "Flask of the Titans", quantity: 1_001 }, recipeServices);
  assert.deepEqual(large, Result.fail({ error: "Give a quantity from 1 to 1000 crafts." }));
  assert.ok(sampleRecipeOut !== undefined);
  assert.ok(recipeCalls.every(name => name === "Flask of the Titans"));
  assert.equal(recipeHandler.mock.callCount(), 13);

  const unavailableServices = Context.make(RecipeLookup, {
    resolve: () => Effect.fail({ error: "down", unavailable: true as const }),
  });

  assert.deepEqual(await run(recipeMaterials, { recipe: "Flask of the Titans" }, unavailableServices), Result.fail({ error: "down", unavailable: true }));

  const encodeLookupOut = Schema.encodeUnknownSync(gameLookupContract.output, strictFields);
  const encodeLookupFail = Schema.encodeUnknownSync(gameLookupContract.failure, strictFields);
  const encodeRecipeOut = Schema.encodeUnknownSync(recipeMaterialsContract.output, strictFields);
  const encodeRecipeFail = Schema.encodeUnknownSync(recipeMaterialsContract.failure, strictFields);
  assert.throws(() => encodeLookupOut({ ...lookupRun.success, extra: true }), Schema.isSchemaError);
  assert.throws(() => encodeLookupFail({ ...missingLookup, extra: true }), Schema.isSchemaError);
  assert.throws(() => encodeRecipeOut({ ...sampleRecipeOut, extra: true }), Schema.isSchemaError);
  assert.throws(() => encodeRecipeFail({ error: "down", unavailable: true, extra: true }), Schema.isSchemaError);
});

test("game_lookup and recipe_materials propagate faults and LeaseLost without retrying or swallowing", async () => {
  for (const fault of [new Error("synthetic-fault"), new LeaseLost("lease lost")]) {
    const badLookup = Context.make(GameLookup, { lookup: () => Effect.promise(() => Promise.reject(fault)) });
    const badRecipe = Context.make(RecipeLookup, { resolve: () => Effect.promise(() => Promise.reject(fault)) });

    await assert.rejects(run(gameLookup, { name: "Innervate" }, badLookup), error => error === fault);
    await assert.rejects(run(recipeMaterials, { recipe: "Flask of the Titans" }, badRecipe), error => error === fault);
  }

  const lost = new LeaseLost("run closed");
  let searchCalls = 0;

  const lostSearch: typeof fetch = async () => {
    searchCalls += 1;

    throw lost;
  };

  await assert.rejects(runPure(gameLookupTool(lostSearch).run('{"name":"Innervate"}')), error => error === lost);
  assert.equal(searchCalls, 1, "LeaseLost is not retried");

  await assert.rejects(runPure(gameLookupTool(async input => {
    const url = String(input);

    if (url.includes("/tooltip/")) throw lost;

    return fakeWowhead([])(input, { headers: { "User-Agent": "TigerTeamBot/1.0" } });
  }).run('{"name":"Pain Suppression","kind":"spell"}')), error => error === lost);

  let recipeSearchCalls = 0;
  await assert.rejects(runPure(effectTools(NO_DB, await runEffect(NO_DB, recipeMaterialsTool(async () => {
    recipeSearchCalls += 1;

    throw lost;
  }))).run('{"recipe":"Flask of the Titans"}')), error => error === lost);
  assert.equal(recipeSearchCalls, 1, "LeaseLost is not retried in recipe_materials");

  await assert.rejects(runPure(effectTools(NO_DB, await runEffect(NO_DB, recipeMaterialsTool(async input => {
    if (String(input).includes("/tooltip/")) throw lost;

    return recordedWowhead()(input);
  }))).run('{"recipe":"Flask of the Titans"}')), error => error === lost);

  let afterDbCalls = 0;
  const lostDb: D1Database = { prepare: () => { throw lost; } };
  await assert.rejects(runPure(effectTools(lostDb, await runEffect(lostDb, recipeMaterialsTool(async () => {
    afterDbCalls += 1;

    return new Response(null, { status: 200 });
  }))).run('{"recipe":"Flask of the Titans"}')), error => error === lost);
  assert.equal(afterDbCalls, 0, "LeaseLost from D1 skips Wowhead");

  const brokenDb: D1Database = { prepare: () => { throw new Error("d1 unavailable"); } };
  const fellBack = Schema.decodeUnknownSync(materialsSchema)(JSON.parse(await runPure(effectTools(brokenDb, await runEffect(brokenDb, recipeMaterialsTool(recordedWowhead()))).run('{"recipe":"Flask of the Titans","quantity":1}'))));
  assert.equal(fellBack.basis, "wowhead");

  await assert.rejects(foreverUseSpell(async () => { throw lost; }, 13510), error => error === lost);
});

test("game_lookup treats malformed Wowhead responses as unavailable without caching and caches valid empty arrays", async () => {
  const malformedCases: readonly [string, () => Response][] = [
    ["missing results", () => Response.json({})],
    ["wrong array type", () => Response.json({ results: "bad" })],
    ["malformed item", () => Response.json({ results: [{ type: "bad", id: 1, name: "Innervate" }] })],
    ["invalid JSON", () => new Response("not json", { status: 200 })],
  ];

  for (const [label, makeResponse] of malformedCases) {
    const cache = createGameLookupCache();
    let recovered = false;

    const transport: typeof fetch = async (input, init) => {
      if (!recovered) return makeResponse();

      return fakeWowhead([])(input, init);
    };

    const bad = Schema.decodeUnknownSync(resultSchema)(JSON.parse(await runPure(gameLookupTool(transport, cache).run('{"name":"Pain Suppression","kind":"spell"}'))));
    assert.deepEqual(bad.matches, [], label);
    assert.match(bad.error ?? "", /unavailable.*nothing about whether the name exists/u, label);
    assert.deepEqual(runSyncPure(lookupCacheSize(cache)), { answers: 0, results: 0 }, `${label}: caches stay empty`);

    recovered = true;
    const good = Schema.decodeUnknownSync(resultSchema)(JSON.parse(await runPure(gameLookupTool(transport, cache).run('{"name":"Pain Suppression","kind":"spell"}'))));
    assert.equal(good.matches[0]?.name, "Pain Suppression", `${label}: retry after malformed response succeeds`);
    const populated = runSyncPure(lookupCacheSize(cache));
    assert.ok(populated.answers > 0, `${label}: valid response populates answers cache`);
    assert.ok(populated.results > 0, `${label}: valid response populates results cache`);
  }

  const emptyCache = createGameLookupCache();
  let emptyCalls = 0;

  const emptyTransport: typeof fetch = async () => {
    emptyCalls += 1;

    return Response.json({ results: [] });
  };

  const miss = Schema.decodeUnknownSync(resultSchema)(JSON.parse(await runPure(gameLookupTool(emptyTransport, emptyCache).run('{"name":"No Such Spell","kind":"spell"}'))));
  assert.deepEqual(miss.matches, []);
  assert.match(miss.error ?? "", /no Forever spell named No Such Spell/u);
  assert.equal(emptyCalls, 1);
  assert.deepEqual(runSyncPure(lookupCacheSize(emptyCache)), { answers: 1, results: 1 });

  const cachedMiss = Schema.decodeUnknownSync(resultSchema)(JSON.parse(await runPure(gameLookupTool(async () => new Response(null, { status: 503 }), emptyCache).run('{"name":"No Such Spell","kind":"spell"}'))));
  assert.equal(cachedMiss.error, miss.error);
});
