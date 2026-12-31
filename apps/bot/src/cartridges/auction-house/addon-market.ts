import * as Effect from "effect/Effect";
import { AuctionTableCache, createAuctionTableCache, currentAuctionTable } from "../../auction-house.ts";
import { snapshotHistories, type AuctionBucket } from "../../auction-snapshot.ts";
import { historySummary } from "../../capabilities/auction.ts";
import { CRAFT_ITEMS, cheapestOffers, flipValues } from "../../capabilities/craft-profit.ts";
import { reagents } from "../../capabilities/addon-reagents.ts";
import { AuctionStore } from "../../stores/auction-store.ts";
import { CraftStore } from "../../stores/craft-store.ts";
import { D1Failed, tryD1 } from "../../stores/d1.ts";
import { StrategyStore, mapStrategyError } from "../../stores/strategy-store.ts";

const consumables = [
  13444, 13446, 13452, 13454, 13457, 13458, 13459, 13461, 13462, 13510, 13511, 13512, 20520,
];

const enchants = [3824, 3829, 15564, 20748, 20749, 20750, 252487, 252488];

const BASE_MARKET_IDS: readonly number[] = [...consumables, ...enchants, ...reagents];

const RECIPES_WITH_A_GAME_COOLDOWN: ReadonlySet<number> = new Set([
  11479, 11480, 17187, 17559, 17560, 17561, 17562, 17563, 17564, 17565, 17566, 18560, 19566, 25146, 1317279,
]);

const publicSnapshots = AuctionTableCache.of(createAuctionTableCache());

export function readAddonMarket(bucket: AuctionBucket | undefined) {
  return Effect.gen(function* () {
    const state = yield* (yield* AuctionStore).readSnapshotPointer();
    const version = state?.snapshot_version;

    if (!bucket || !version || !state?.last_synced_at) return { synced_at: null, items: [], disenchant: [] };

    const [strategies, table, recipes] = yield* Effect.all([
      Effect.flatMap(StrategyStore, store => store.listLive()).pipe(Effect.mapError(mapStrategyError)),
      tryD1("addon.market.prices", () => currentAuctionTable(bucket, version, publicSnapshots)),
      Effect.flatMap(CraftStore, store => store.listRecipeReagents(null)),
    ], { concurrency: "unbounded" });

    const ids = new Set(BASE_MARKET_IDS);

    for (const record of strategies) {
      for (const entry of record.strategy.pull_check.consumable_ids ?? []) ids.add(entry.item_id);
    }

    const { prices, hourly } = table;
    const missing: number[] = [];

    for (const id of ids) {
      if (prices.has(id) && !hourly.has(id)) missing.push(id);
    }

    const syncedAt = state.last_synced_at;

    if (missing.length > 0) {
      const fresh = yield* tryD1("addon.market.history", () => snapshotHistories(bucket, version, missing, "hourly"));

      for (const [id, rows] of fresh) hourly.set(id, rows);
    }

    const offers = cheapestOffers(prices);
    const costs = new Map<number, number>();

    for (const recipe of recipes) {
      const result = CRAFT_ITEMS.get(recipe.recipeId);

      if (result === undefined || RECIPES_WITH_A_GAME_COOLDOWN.has(recipe.recipeId) || !ids.has(result.itemId) || recipe.reagents.length === 0) continue;
      let totalCost = 0;
      let craftable = true;

      for (const row of recipe.reagents) {
        const offer = row.item_id === undefined ? undefined : offers(row.item_id, row.count);

        if (offer === undefined || offer.quantity < row.count) {
          craftable = false;
          break;
        }

        totalCost += offer.price * row.count;
      }

      if (!craftable) continue;
      const cost = Math.ceil(totalCost / result.made);

      costs.set(result.itemId, Math.min(cost, costs.get(result.itemId) ?? cost));
    }

    const sortedIds = [...ids].sort((a, b) => a - b);
    const items = [];

    for (const itemId of sortedIds) {
      const buyout = prices.get(itemId)?.minPrice ?? null;
      const rows = hourly.get(itemId);

      const history = rows === undefined || rows.length === 0
        ? null
        : yield* historySummary(rows, itemId, "7d", syncedAt).pipe(Effect.mapError(cause => new D1Failed({ operation: "addon.market.summary", cause })));

      const cost = costs.get(itemId) ?? null;

      items.push({
        item_id: itemId,
        buyout,
        average_7d: history?.average ?? null,
        trend_pct: history?.trendPercent ?? null,
        craft_cost: cost,
        savesByCrafting: cost === null || buyout === null ? null : buyout - cost,
      });
    }

    return {
      synced_at: state.last_synced_at, items,
      disenchant: flipValues({ prices, week: new Map(), query: { sellAs: "disenchant", material: null, enchantingSkill: undefined } }),
    };
  });
}
