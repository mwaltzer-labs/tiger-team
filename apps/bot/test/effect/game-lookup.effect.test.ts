import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { TestClock } from "effect/testing";
import { LeaseLost } from "../../src/capabilities/lease.ts";
import type { ResolvedRecipe } from "../../src/capabilities/auction.ts";
import { runEffect, strictFields } from "../../src/capabilities/contract.ts";
import { GameLookup, RecipeLookup, gameLookup, recipeMaterials, recipeMaterialsContract } from "../../src/capabilities/game-lookup.ts";
import { createGameLookupCache, gameLookupTool, lookupCacheSize } from "../../src/game-lookup.ts";

import { runCapability as run, withFakeOperation } from "../run-effect.ts";

it.effect("game_lookup and recipe_materials runEffect preserve lenient defaults, quantity coercion, and strict outputs", () =>
  withFakeOperation(Effect.gen(function* () {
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

    const missingLookup = { matches: [], error: "Give the name of a spell, item, quest or NPC." };
    const missingRecipe = { error: "Give the name of a craft or the item it makes." };

    assert.deepEqual(yield* Effect.result(runEffect(gameLookup, { name: "!!!" }, lookupServices)), Result.fail(missingLookup));
    assert.deepEqual(yield* Effect.result(runEffect(recipeMaterials, { recipe: "Recipe: !!!" }, recipeServices)), Result.fail(missingRecipe));
    assert.equal(lookupCalls.length, 0);
    assert.equal(recipeCalls.length, 0);

    const lookupRun = yield* Effect.promise(() => run(gameLookup, { name: "<@9> Pain Suppression!!", kind: "bogus", member: "private-name" }, lookupServices));
    const lookupEff = yield* Effect.result(runEffect(gameLookup, { name: "<@9> Pain Suppression!!", kind: "bogus", member: "private-name" }, lookupServices));
    assert.deepEqual(lookupEff, lookupRun);
    assert.ok(Result.isSuccess(lookupRun));
    assert.deepEqual(lookupCalls, [["9 Pain Suppression", "any"], ["9 Pain Suppression", "any"]]);

    const recipeEff = yield* Effect.result(runEffect(recipeMaterials, { recipe: "Recipe: Flask of the Titans", quantity: "3" }, recipeServices));
    assert.ok(Result.isSuccess(recipeEff) && recipeEff.success.quantity === 3);
    assert.deepEqual(recipeCalls, ["Flask of the Titans"]);

    const encodeRecipeOut = Schema.encodeUnknownSync(recipeMaterialsContract.output, strictFields);
    assert.throws(() => encodeRecipeOut({ ...recipeEff.success, extra: true }), Schema.isSchemaError);
  })));

it.effect("game_lookup and recipe_materials runEffect propagate faults and LeaseLost without swallowing", () =>
  withFakeOperation(Effect.gen(function* () {
    for (const fault of [new Error("synthetic-fault"), new LeaseLost("lease lost")]) {
      const badLookup = Context.make(GameLookup, { lookup: () => Effect.promise(() => Promise.reject(fault)) });
      const badRecipe = Context.make(RecipeLookup, { resolve: () => Effect.promise(() => Promise.reject(fault)) });

      const lookupExit = yield* Effect.exit(runEffect(gameLookup, { name: "Innervate" }, badLookup));
      assert.ok(Exit.isFailure(lookupExit) && Cause.squash(lookupExit.cause) === fault);

      const recipeExit = yield* Effect.exit(runEffect(recipeMaterials, { recipe: "Flask of the Titans" }, badRecipe));
      assert.ok(Exit.isFailure(recipeExit) && Cause.squash(recipeExit.cause) === fault);
    }
  })));

it.effect("gameLookupTool expires cached answers and results after TTL using TestClock", () =>
  withFakeOperation(Effect.gen(function* () {
    let calls = 0;

    const transport: typeof fetch = async input => {
      calls += 1;
      const url = String(input);

      if (url.includes("suggestions-template")) {
        return Response.json({ results: [{ type: 6, id: 402004, name: "Pain Suppression" }] });
      }

      return Response.json({ tooltip: "<b>Pain Suppression</b>" });
    };

    const cache = createGameLookupCache({ timeToLive: "5 minutes" });
    const tool = gameLookupTool(transport, cache);

    const first = yield* tool.run('{"name":"Pain Suppression","kind":"spell"}');
    assert.equal(calls, 2);

    yield* TestClock.adjust("4 minutes");
    const hit = yield* tool.run('{"name":"Pain Suppression","kind":"spell"}');
    assert.equal(hit, first);
    assert.equal(calls, 2);

    yield* TestClock.adjust("2 minutes");
    const refreshed = yield* tool.run('{"name":"Pain Suppression","kind":"spell"}');
    assert.equal(refreshed, first);
    assert.equal(calls, 4);
  })));

it.effect("gameLookupTool enforces cache capacity bounds by evicting oldest entries", () =>
  withFakeOperation(Effect.gen(function* () {
    const fetched: string[] = [];

    const transport: typeof fetch = async input => {
      const url = String(input);
      fetched.push(url);

      if (url.includes("suggestions-template")) {
        const query = new URL(url).searchParams.get("q") ?? "";

        return Response.json({ results: [{ type: 6, id: query.length, name: query }] });
      }

      return Response.json({ tooltip: "<b>Spell</b>" });
    };

    const cache = createGameLookupCache({ answerCapacity: 4, resultCapacity: 2 });
    const tool = gameLookupTool(transport, cache);

    yield* tool.run('{"name":"Alpha","kind":"spell"}');
    yield* tool.run('{"name":"Beta","kind":"spell"}');
    assert.equal((yield* lookupCacheSize(cache)).results, 2);

    yield* tool.run('{"name":"Gamma","kind":"spell"}');
    const bounded = yield* lookupCacheSize(cache);
    assert.equal(bounded.results, 2);
    assert.ok(bounded.answers <= 4);

    const beforeHit = fetched.length;
    yield* tool.run('{"name":"Gamma","kind":"spell"}');
    assert.equal(fetched.length, beforeHit);

    yield* tool.run('{"name":"Alpha","kind":"spell"}');
    assert.ok(fetched.length > beforeHit);
  })));

it.effect("gameLookupTool deduplicates concurrent Wowhead search URL requests across distinct lookup kinds", () =>
  withFakeOperation(Effect.gen(function* () {
    let searchCalls = 0;
    let tooltipCalls = 0;

    const transport: typeof fetch = async input => {
      const url = String(input);
      await Promise.resolve();

      if (url.includes("suggestions-template")) {
        searchCalls += 1;

        return Response.json({
          results: [
            { type: 6, id: 17626, name: "Flask of the Titans" },
            { type: 3, id: 13510, name: "Flask of the Titans" },
          ],
        });
      }

      tooltipCalls += 1;

      return Response.json({ tooltip: "<b>Flask of the Titans</b>" });
    };

    const cache = createGameLookupCache();
    const tool = gameLookupTool(transport, cache);

    const [spellRaw, itemRaw] = yield* Effect.all(
      [
        tool.run('{"name":"Flask of the Titans","kind":"spell"}'),
        tool.run('{"name":"Flask of the Titans","kind":"item"}'),
      ],
      { concurrency: "unbounded" },
    );

    assert.match(spellRaw, /"kind":"spell"/u);
    assert.match(itemRaw, /"kind":"item"/u);
    assert.equal(searchCalls, 1, "concurrent spell and item lookups share one Wowhead search request");
    assert.equal(tooltipCalls, 2);
  })));

it.effect("gameLookupTool retries 5xx once after 300ms backoff, never retries 4xx or LeaseLost, and does not cache errors", () =>
  withFakeOperation(Effect.gen(function* () {
    let transientCalls = 0;

    const flakyTransport: typeof fetch = async input => {
      transientCalls += 1;
      const url = String(input);

      if (transientCalls === 1) return new Response(null, { status: 503 });

      if (url.includes("suggestions-template")) {
        return Response.json({ results: [{ type: 6, id: 10, name: "Renew" }] });
      }

      return Response.json({ tooltip: "<b>Renew</b>" });
    };

    const cache = createGameLookupCache();
    const flakyFiber = yield* Effect.forkChild(gameLookupTool(flakyTransport, cache).run('{"name":"Renew","kind":"spell"}'));
    yield* TestClock.adjust("300 millis");
    const recovered = yield* Fiber.join(flakyFiber);
    assert.match(recovered, /"name":"Renew"/u);
    assert.equal(transientCalls, 3);

    const failingCache = createGameLookupCache();
    let deniedCalls = 0;

    const denied = yield* gameLookupTool(async () => {
      deniedCalls += 1;

      return new Response(null, { status: 403 });
    }, failingCache).run('{"name":"Innervate","kind":"spell"}');

    assert.match(denied, /unavailable/u);
    assert.equal(deniedCalls, 1);
    assert.deepEqual(yield* lookupCacheSize(failingCache), { answers: 0, results: 0 });

    const lost = new LeaseLost("run closed");
    let leaseCalls = 0;

    const leaseExit = yield* Effect.exit(
      gameLookupTool(async () => {
        leaseCalls += 1;
        throw lost;
      }, failingCache).run('{"name":"Innervate","kind":"spell"}'),
    );

    assert.ok(Exit.isFailure(leaseExit) && Cause.squash(leaseExit.cause) === lost);
    assert.equal(leaseCalls, 1);
    assert.deepEqual(yield* lookupCacheSize(failingCache), { answers: 0, results: 0 });
  })));
