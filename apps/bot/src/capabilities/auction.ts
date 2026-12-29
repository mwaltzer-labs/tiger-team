import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { recipeName, RECIPE_PREFIX } from "./game-lookup-names.ts";
import { ahPriceContract, craftCostContract, craftProfitContract, MAX_REAGENTS, MAX_SERIES, type AhHistory, type AhHistoryWindow, type AhPrice, type AhPriceRefusal, type CraftCost, type CraftCostRefusal, type CraftProfit, type CraftProfitRefusal, type PricesUnavailableStatus } from "./auction-contracts.ts";
import { CRAFT_ITEMS, auctionOffers, flipValues, pricedMaterials, priceReagents, rankCrafts, rankedByMaterialCost, typicalWeekPrice, type ScannedRecipe } from "./craft-profit.ts";
import { MATERIALS, material } from "./disenchant.ts";
import { implement, RequestTime, type Operation, type Stop, type Operations } from "./contract.ts";

const HOUR_MS = 3_600_000;

const MAX_UTC_MS = Date.UTC(9_999, 11, 31, 23, 59, 59, 999);

interface PricesUnavailable {
  readonly status: PricesUnavailableStatus;
  readonly message: string;
}

export const DISABLED: PricesUnavailable = { status: "disabled", message: "Auction house prices are not set up yet." };

export const NO_DATA: PricesUnavailable = { status: "no_data_yet", message: "The auction house has not been read yet. Try again after the next hourly update." };

export const SNAPSHOT_UNAVAILABLE: PricesUnavailable = { status: "snapshot_unavailable", message: "The auction house snapshot could not be read right now. Try again after the next hourly update." };

export class AuctionSnapshotError extends Schema.TaggedError<AuctionSnapshotError>()("AuctionSnapshotError", {
  reason: Schema.Literals(["missing", "corrupt", "unavailable"]),
  key: Schema.String,
}) {}

export type Observation = [bucket: number, minimum: number, median: number, quantity: number];

export type AuctionPrice = Pick<Extract<AhPrice, { status: "ok" }>, "kind" | "minPrice" | "medianPrice" | "quantity" | "listings">;

export interface AuctionSnapshot {
  readonly syncedAt: string;
  readonly prices: Operation<ReadonlyMap<number, AuctionPrice>, AuctionSnapshotError>;
  readonly history: (itemId: number, granularity: AhHistory["granularity"]) => Operation<readonly Observation[], AuctionSnapshotError>;
}

export class AuctionHouse extends Context.Service<AuctionHouse, { readonly snapshot: Operation<AuctionSnapshot, PricesUnavailable> }>()("tiger/auction/AuctionHouse") {}

export class WowheadUnavailable extends Schema.TaggedError<WowheadUnavailable>()("WowheadUnavailable", {}) {}

export interface GameItem {
  readonly id: number;
  readonly name: string;
}

export interface ResolvedRecipe {
  readonly basis: "in_game_scan" | "wowhead";
  readonly source: string;
  readonly name: string;
  readonly recipe: Readonly<Record<string, string | number | undefined>>;
  readonly makes: string | undefined;
  readonly reagents: readonly { readonly item: string; readonly itemId: number | undefined; readonly count: number }[];
  readonly note: string;
}

export class GameData extends Context.Service<GameData, {
  readonly items: (name: string) => Operation<readonly GameItem[], WowheadUnavailable>;
  readonly recipe: (name: string) => Operation<ResolvedRecipe | null, WowheadUnavailable>;
  readonly recipes: (profession: string | null) => Operation<readonly ScannedRecipe[]>;
}>()("tiger/auction/GameData") {}

interface Item {
  readonly itemId: number;
  readonly name: string | null;
}

const refuse = (status: AhPriceRefusal["status"], message: string) => Effect.fail<AhPriceRefusal>({ status, message });

const resolveItem = Effect.fnUntraced(function* (input: string): Effect.fn.Return<Item, AhPriceRefusal | Stop, GameData | Operations> {
  const text = input.trim();
  const id = /^(?:item\s*[:=]\s*)?(\d{1,9})$/iu.exec(text)?.[1];

  if (id !== undefined && Number(id) > 0) return { itemId: Number(id), name: null };

  if (recipeName(text) === "") return yield* refuse("unknown_item", "Give the name or the id of an item.");
  const game = yield* GameData;
  const found = yield* game.items(text).pipe(Effect.catchTag("WowheadUnavailable", () => refuse("lookup_failed", "The Wowhead lookup is unavailable, so I cannot find that item right now.")));
  const match = found.find(item => item.name.toLowerCase() === text.toLowerCase()) ?? found.find(item => !RECIPE_PREFIX.test(item.name)) ?? found[0];

  return match === undefined ? yield* refuse("unknown_item", `Wowhead has no Forever item named ${text}.`) : { itemId: match.id, name: match.name };
});

const readHistory = Effect.fnUntraced(function* (snapshot: AuctionSnapshot, itemId: number, window: AhHistoryWindow): Effect.fn.Return<AhHistory | null, AuctionSnapshotError | Stop, RequestTime | Operations> {
  const { now } = yield* RequestTime;
  const history = yield* snapshot.history(itemId, Number.parseInt(window, 10) <= 14 ? "hourly" : "daily");

  return yield* historySummary(history, itemId, window, now);
});

export const historySummary = Effect.fnUntraced(function* (history: readonly Observation[], itemId: number, window: AhHistoryWindow, now: string): Effect.fn.Return<AhHistory | null, AuctionSnapshotError> {
  const days = Number.parseInt(window, 10);
  const granularity = days <= 14 ? "hourly" : "daily";
  const unit = granularity === "daily" ? 24 * HOUR_MS : HOUR_MS;
  const since = Date.parse(now) - days * 24 * HOUR_MS;
  const start = granularity === "daily" ? Math.floor(since / unit) * unit : since;

  for (const [bucket, minPrice, medianPrice, quantity] of history) {
    if (
      !Number.isInteger(bucket)
      || bucket < 0
      || bucket * unit > MAX_UTC_MS
      || !Number.isFinite(minPrice)
      || minPrice <= 0
      || !Number.isFinite(medianPrice)
      || medianPrice <= 0
      || !Number.isFinite(quantity)
      || quantity < 0
    ) {
      return yield* Effect.fail(new AuctionSnapshotError({ reason: "corrupt", key: `history:${itemId}:${granularity}` }));
    }
  }

  const baseline = history.findLastIndex(([bucket]) => bucket * unit < start);
  const points = history.slice(Math.max(0, baseline));
  const first = points[0];
  const last = points.at(-1);

  if (first === undefined || last === undefined) return null;

  const trendPercent = points.length < 2 ? baseline < 0 ? null : 0 : Math.round(((last[2] - first[2]) / first[2]) * 1_000) / 10;

  if (trendPercent !== null && !Number.isFinite(trendPercent)) {
    return yield* Effect.fail(new AuctionSnapshotError({ reason: "corrupt", key: `history:${itemId}:${granularity}` }));
  }

  const average = Math.round(points.reduce((sum, [, , median]) => sum + median, 0) / points.length);

  if (!Number.isFinite(average)) {
    return yield* Effect.fail(new AuctionSnapshotError({ reason: "corrupt", key: `history:${itemId}:${granularity}` }));
  }

  const shown = points.length <= MAX_SERIES ? points : Array.from({ length: MAX_SERIES }, (_, index) => points[Math.round(index * (points.length - 1) / (MAX_SERIES - 1))] ?? last);

  return {
    window,
    granularity,
    points: points.length,
    low: Math.min(...points.map(([, min]) => min)),
    high: Math.max(...points.map(([, min]) => min)),
    average,
    trendPercent,
    series: shown.map(([bucket, minPrice, medianPrice, quantity]) => ({ at: new Date(bucket * unit).toISOString(), minPrice, medianPrice, quantity })),
  };
});

export const ahPrice = implement(ahPriceContract, Effect.fnUntraced(function* (input: typeof ahPriceContract.input.Type): Effect.fn.Return<AhPrice, AhPriceRefusal | Stop, AuctionHouse | GameData | RequestTime | Operations> {
  const snapshot = yield* (yield* AuctionHouse).snapshot;
  const item = yield* resolveItem(input.item);
  const price = (yield* snapshot.prices.pipe(Effect.catchTag("AuctionSnapshotError", () => Effect.fail(SNAPSHOT_UNAVAILABLE)))).get(item.itemId);

  if (price === undefined) return { status: "not_listed", itemId: item.itemId, name: item.name, syncedAt: snapshot.syncedAt };

  return {
    status: "ok",
    itemId: item.itemId,
    name: item.name,
    kind: price.kind,
    minPrice: price.minPrice,
    medianPrice: price.medianPrice,
    quantity: price.quantity,
    listings: price.listings,
    syncedAt: snapshot.syncedAt,
    history: input.history === undefined ? null : yield* readHistory(snapshot, item.itemId, input.history).pipe(Effect.catchTag("AuctionSnapshotError", () => Effect.fail(SNAPSHOT_UNAVAILABLE))),
  };
}));

const refuseCraft = (status: CraftCostRefusal["status"], message: string) => Effect.fail<CraftCostRefusal>({ status, message });

export const craftCost = implement(craftCostContract, Effect.fnUntraced(function* (input: typeof craftCostContract.input.Type): Effect.fn.Return<CraftCost, CraftCostRefusal | Stop, AuctionHouse | GameData | Operations> {
  const snapshot = yield* (yield* AuctionHouse).snapshot;
  const game = yield* GameData;
  const wanted = recipeName(input.recipe);

  if (wanted === "") return yield* refuseCraft("unknown_recipe", "Give the name of a craft or the item it makes.");
  const recipe = yield* game.recipe(wanted).pipe(Effect.catchTag("WowheadUnavailable", () => refuseCraft("lookup_failed", "The Wowhead lookup is unavailable, so I cannot work out that craft right now.")));

  if (recipe === null) return yield* refuseCraft("unknown_recipe", `I found no reagent list for ${wanted} in the guild scans or Wowhead's Forever data.`);

  const crafts = input.count ?? 1;
  const lines = recipe.reagents.slice(0, MAX_REAGENTS);
  const makes = recipeName(recipe.makes ?? recipe.name);
  const itemsOrNone = (name: string) => game.items(name).pipe(Effect.catchTag("WowheadUnavailable", (): Effect.Effect<readonly GameItem[]> => Effect.succeed([])));

  const [ids, finishedFound, prices] = yield* Effect.all([
    Effect.forEach(lines, line => line.itemId === undefined
      ? itemsOrNone(line.item).pipe(Effect.map(found => found.find(match => match.name.toLowerCase() === line.item.toLowerCase())?.id ?? null))
      : Effect.succeed(line.itemId), { concurrency: "unbounded" }),
    itemsOrNone(makes),
    snapshot.prices.pipe(Effect.catchTag("AuctionSnapshotError", () => Effect.fail(SNAPSHOT_UNAVAILABLE))),
  ], { concurrency: "unbounded" });

  const finishedItem = finishedFound.find(match => match.name.toLowerCase() === makes.toLowerCase());

  const reagents = priceReagents(lines.map((line, index) => ({ item: line.item, itemId: ids[index] ?? null, count: line.count })), crafts, auctionOffers(prices));

  const unpriced = reagents.flatMap(reagent => reagent.cost === null ? [reagent.item] : []);
  const reagentCost = reagents.reduce((sum, reagent) => sum + (reagent.cost ?? 0), 0);
  const finishedPrice = finishedItem === undefined ? undefined : prices.get(finishedItem.id);
  const complete = unpriced.length === 0 && recipe.reagents.length <= MAX_REAGENTS;

  const recipeId = recipe.recipe["recipeId"];

  const output = Schema.is(Schema.Int)(recipeId)
    ? CRAFT_ITEMS.get(recipeId)
    : [...CRAFT_ITEMS.values()].find(item => item.itemId === finishedItem?.id);

  const yieldPerCraft = output !== undefined && Number.isInteger(output.made) && output.made > 0 ? output.made : null;
  const finishedQuantity = yieldPerCraft === null ? null : crafts * yieldPerCraft;

  const finished = finishedQuantity === null || finishedItem === undefined || finishedPrice === undefined
    ? null
    : { itemId: finishedItem.id, name: finishedItem.name, quantity: finishedQuantity, unitPrice: finishedPrice.minPrice, total: finishedPrice.minPrice * finishedQuantity };

  return {
    status: "ok",
    recipe: recipe.name,
    basis: recipe.basis,
    count: crafts,
    reagents,
    reagentCost,
    unpriced,
    complete,
    finishedQuantity,
    finished,
    savesByCrafting: complete && finished !== null ? finished.total - reagentCost : null,
    syncedAt: snapshot.syncedAt,
  };
}));

const PROFIT_LIMIT = 10;

const PRICE_CHECKS = 20;

const PRICE_CHECK_ROUNDS = 4;

const DISENCHANT_BASIS = "A reagent costs its typical listing, not the cheapest one. Disenchant odds are the public Classic tables, not confirmed for Forever. A crafted item that binds when picked up can only be disenchanted by its crafter.";

const AUCTION_BASIS = "A sale price is the lower of the cheapest listing now and the usual price of the last 7 days; an item first seen today is left out. A reagent costs its typical listing, not the cheapest one. These are listings, not sales, and nothing says how fast an item sells.";

export const craftProfit = implement(craftProfitContract, Effect.fnUntraced(function* (input: typeof craftProfitContract.input.Type): Effect.fn.Return<CraftProfit, CraftProfitRefusal | Stop, AuctionHouse | GameData | RequestTime | Operations> {
  const snapshot = yield* (yield* AuctionHouse).snapshot;
  const wanted = input.material === undefined ? null : material(input.material);

  if (input.material !== undefined && wanted === null) return yield* Effect.fail<CraftProfitRefusal>({ status: "unknown_material", message: `The disenchant materials are: ${Object.values(MATERIALS).join(", ")}.` });
  const { now } = yield* RequestTime;
  const game = yield* GameData;

  const [recipes, prices] = yield* Effect.all([
    game.recipes(input.profession ?? null),
    snapshot.prices.pipe(Effect.catchTag("AuctionSnapshotError", () => Effect.fail(SNAPSHOT_UNAVAILABLE))),
  ], { concurrency: "unbounded" });

  const query = { sellAs: input.sellAs, material: wanted, enchantingSkill: input.enchantingSkill };
  const limit = input.limit ?? PROFIT_LIMIT;
  const today = Math.floor(Date.parse(now) / (24 * HOUR_MS));
  const week = new Map<number, number | null>();
  const priced = { prices, week, query };

  const check = (ids: readonly number[]) => Effect.forEach(ids.filter(id => prices.has(id) && !week.has(id)), itemId => snapshot.history(itemId, "daily").pipe(
    Effect.catchTag("AuctionSnapshotError", () => Effect.fail(SNAPSHOT_UNAVAILABLE)),
    Effect.map(history => week.set(itemId, typicalWeekPrice(history, today))),
  ), { concurrency: 6, discard: true });

  if (input.sellAs === "disenchant") yield* check(pricedMaterials(wanted));
  else {
    for (let round = 0; round < PRICE_CHECK_ROUNDS; round++) {
      const best = rankCrafts(recipes, priced).crafts;

      if (best.slice(0, limit).every(craft => week.has(craft.itemId))) break;
      yield* check([...new Set(best.slice(0, PRICE_CHECKS).map(craft => craft.itemId))]);
    }
  }

  const ranking = rankCrafts(recipes, priced);
  const crafts = input.sellAs === "disenchant" ? ranking.crafts : ranking.crafts.filter(craft => week.has(craft.itemId));

  return {
    status: "ok",
    sellAs: input.sellAs,
    rankedBy: rankedByMaterialCost(query) ? "cost_per_material" : "profit",
    material: wanted === null ? null : MATERIALS[wanted],
    crafts: crafts.slice(0, limit),
    flipValues: input.sellAs === "disenchant" ? flipValues(priced) : [],
    leftOut: ranking.leftOut,
    scannedRecipes: recipes.length,
    basis: `Only recipes from the guild's in-game scans. ${input.sellAs === "disenchant" ? DISENCHANT_BASIS : AUCTION_BASIS}`,
    syncedAt: snapshot.syncedAt,
  };
}));

export type AuctionServices = AuctionHouse | GameData | RequestTime;
