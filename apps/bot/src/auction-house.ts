import type { BotOperation } from "./operation-layer.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AuctionStore } from "./stores/auction-store.ts";
import { D1Failed } from "./stores/d1.ts";
import { findLeaseLost, LeaseLost } from "./capabilities/lease.ts";
import { dieOnLeaseStop } from "./lease-stop.ts";
import { formatCopper } from "./auction-money.ts";
import { AUCTION_SNAPSHOT_PACKS, snapshotCurrent, snapshotHistory, type AuctionBucket } from "./auction-snapshot.ts";
import { ahConfig, type BlizzardAhEnv } from "./blizzard-ah-client.ts";
import { AuctionHouse, AuctionSnapshotError, DISABLED, GameData, NO_DATA, WowheadUnavailable, ahPrice, craftCost, type AuctionServices, type Observation } from "./capabilities/auction.ts";
import type { AhHistoryWindow, AhPrice, AhPriceRefusal, CraftCost, CraftCostRefusal, CraftProfit, CraftProfitRefusal } from "./capabilities/auction-contracts.ts";
import { InvalidInput, RequestTime, runEffect } from "./capabilities/contract.ts";
import { GameLookupCache, foreverSearch, resolveRecipe, type GameLookupCacheState } from "./game-lookup.ts";
import { listRecipeReagents } from "./domain/addon-crafts.ts";

export type AuctionOperationServices = BotOperation | AuctionTableCache | GameLookupCache;

export type AhPriceResult = AhPrice | AhPriceRefusal;

export type CraftCostResult = CraftCost | CraftCostRefusal;

const CARD_LIMIT = 1_900;

interface CachedAuctionTable {
  readonly version: string;
  readonly prices: Awaited<ReturnType<typeof snapshotCurrent>>;
  readonly hourly: Map<number, Observation[]>;
}

export function createAuctionTableCache(): WeakMap<AuctionBucket, CachedAuctionTable> {
  return new WeakMap();
}

export class AuctionTableCache extends Context.Service<AuctionTableCache, WeakMap<AuctionBucket, CachedAuctionTable>>()(
  "@tiger/bot/AuctionTableCache",
) {
  static readonly layer: Layer.Layer<AuctionTableCache> = Layer.sync(AuctionTableCache, createAuctionTableCache);
}

export async function currentAuctionTable(bucket: AuctionBucket, version: string, tables: WeakMap<AuctionBucket, CachedAuctionTable>): Promise<CachedAuctionTable> {
  const kept = tables.get(bucket);

  if (kept?.version === version) return kept;
  const prices = await snapshotCurrent(bucket, version);
  const table = { version, prices, hourly: new Map<number, Observation[]>() };

  tables.set(bucket, table);

  return table;
}

export async function currentPrices(bucket: AuctionBucket, version: string, tables: WeakMap<AuctionBucket, CachedAuctionTable>): ReturnType<typeof snapshotCurrent> {
  return (await currentAuctionTable(bucket, version, tables)).prices;
}

function toSnapshotError(key: string, cause: unknown): AuctionSnapshotError | LeaseLost {
  const lease = findLeaseLost(cause);

  if (lease !== null) return lease;

  return cause instanceof AuctionSnapshotError ? cause : new AuctionSnapshotError({ reason: "unavailable", key });
}

function auctionHouse(env: BlizzardAhEnv, tables: WeakMap<AuctionBucket, CachedAuctionTable>): AuctionHouse["Service"] {
  return {
    snapshot: Effect.gen(function* () {
      if (ahConfig(env) === null) return yield* Effect.fail(DISABLED);

      const state = yield* Effect.flatMap(AuctionStore, store => store.readSnapshotPointer());

      if (!state?.snapshot_version || !state.last_synced_at) return yield* Effect.fail(NO_DATA);
      const bucket = env.AH_FILES;
      const version = state.snapshot_version;

      return {
        syncedAt: state.last_synced_at,
        prices: Effect.tryPromise({
          try: () => currentPrices(bucket, version, tables),
          catch: cause => toSnapshotError(`${version}/current`, cause),
        }),
        history: (itemId, granularity) => Effect.tryPromise({
          try: () => snapshotHistory(bucket, version, itemId, granularity),
          catch: cause => toSnapshotError(`${version}/${itemId % AUCTION_SNAPSHOT_PACKS}`, cause),
        }),
      };
    }),
  };
}

function gameData(transport: typeof fetch, lookupCache: GameLookupCacheState): GameData["Service"] {
  return {
    items: name => Effect.tryPromise({ try: () => foreverSearch(transport, name, "item", lookupCache), catch: cause => findLeaseLost(cause) ?? new WowheadUnavailable() }),
    recipe: name => resolveRecipe(transport, name).pipe(Effect.provideService(GameLookupCache, lookupCache)).pipe(Effect.flatMap(found => {
      if (!("error" in found)) return Effect.succeed(found);

      return found.unavailable === true ? Effect.fail(new WowheadUnavailable()) : Effect.succeed(null);
    })),
    recipes: profession => listRecipeReagents(profession).pipe(Effect.map(rows => rows.map(row => ({
      recipeId: row.recipeId,
      profession: row.profession,
      name: row.recipeName,
      reagents: row.reagents.map(reagent => ({ item: reagent.name, itemId: reagent.item_id, count: reagent.count })),
    })))),
  };
}

export const auctionServices = (
  env: BlizzardAhEnv,
  transport: typeof fetch,
  now: string,
): Effect.Effect<Context.Context<AuctionServices>, never, AuctionTableCache | GameLookupCache> =>
  Effect.gen(function* () {
    const tableCache = yield* AuctionTableCache;
    const lookupCache = yield* GameLookupCache;

    return Context.make(AuctionHouse, auctionHouse(env, tableCache)).pipe(
      Context.add(GameData, gameData(transport, lookupCache)),
      Context.add(RequestTime, { now }),
    );
  });

const invokeEffect = <A, E, R>(program: Effect.Effect<A, E | InvalidInput | D1Failed | LeaseLost, R>): Effect.Effect<A | E, D1Failed | LeaseLost, R> =>
  program.pipe(Effect.catch((error): Effect.Effect<E, D1Failed | LeaseLost> => {
    if (error instanceof InvalidInput) return Effect.die(error);

    if (error instanceof D1Failed || error instanceof LeaseLost) return Effect.fail(error);

    // SAFETY: InvalidInput, D1Failed and LeaseLost were handled above, so the remaining failure is E.
    return Effect.succeed(error as E);
  }));

export function readAhPrice(
  env: BlizzardAhEnv,
  transport: typeof fetch,
  item: string | number,
  options: { readonly history?: AhHistoryWindow | undefined; readonly now?: string | undefined } = {},
): Effect.Effect<AhPriceResult, D1Failed, AuctionOperationServices> {
  if (ahConfig(env) === null) return Effect.succeed(DISABLED);

  return Effect.gen(function* () {
    const services = yield* auctionServices(env, transport, options.now ?? new Date().toISOString());

    return yield* dieOnLeaseStop(invokeEffect(runEffect(ahPrice, options.history === undefined ? { item } : { item, history: options.history }, services)));
  });
}

export function readCraftCost(
  env: BlizzardAhEnv,
  transport: typeof fetch,
  recipe: string,
  count = 1,
  now = new Date().toISOString(),
): Effect.Effect<CraftCostResult, D1Failed, AuctionOperationServices> {
  if (ahConfig(env) === null) return Effect.succeed(DISABLED);

  return Effect.gen(function* () {
    const services = yield* auctionServices(env, transport, now);

    return yield* dieOnLeaseStop(invokeEffect(runEffect(craftCost, { recipe, count: Math.min(1_000, Math.max(1, Math.floor(count))) }, services)));
  });
}

export function profitCard(result: CraftProfit | CraftProfitRefusal): string {
  if (result.status !== "ok") return result.message;
  const lines = [result.sellAs === "auction" ? "**Crafts to sell on the auction house** (per craft, after the 5% cut)" : "**Crafts to disenchant** (per craft, after the 5% cut)"];

  for (const [index, craft] of result.crafts.entries()) {
    const made = craft.makes > 1 ? ` x${craft.makes}` : "";
    const gain = craft.profit >= 0 ? `profit ${formatCopper(craft.profit)}` : `loses ${formatCopper(-craft.profit)}`;
    const each = craft.costPerMaterial === null ? "" : `, ${formatCopper(craft.costPerMaterial)} for one ${result.material}`;
    const supply = craft.unitsForSale === null ? "" : `, ${craft.unitsForSale} for sale in ${craft.listings} listing${craft.listings === 1 ? "" : "s"}`;
    const bound = craft.bindsOnPickup ? ", only its crafter can disenchant it" : "";

    lines.push(`${index + 1}. ${craft.item}${made} (${craft.profession}): cost ${formatCopper(craft.cost)}, back ${formatCopper(craft.income)}, ${gain}${each}${supply}${bound}`);
  }

  if (result.crafts.length === 0) lines.push("No scanned craft has every price this needs.");

  if (result.flipValues.length > 0) {
    lines.push("**Most to pay for one item to disenchant** (item level: armor, weapon)");

    for (const flip of result.flipValues) {
      const value = (copper: number | null) => copper === null ? "unknown" : formatCopper(copper);

      lines.push(`- ${flip.quality} ${flip.itemLevels}: ${value(flip.armor)}, ${value(flip.weapon)}`);
    }
  }

  const { unpricedReagents, noListing, unpricedMaterials, noItemData, bindsOnPickup } = result.leftOut;
  lines.push(`${updated(result.syncedAt)} Left out: ${unpricedReagents} without enough reagents for sale, ${noListing + unpricedMaterials} with no sale price, ${bindsOnPickup} that bind when picked up, ${noItemData} with no item data.`);
  lines.push(result.basis);

  return lines.join("\n");
}

function updated(syncedAt: string): string {
  return `Prices as of ${syncedAt.slice(0, 16).replace("T", " ")} UTC.`;
}

function signed(percent: number): string {
  return `${percent > 0 ? "+" : ""}${percent}%`;
}

function clamp(text: string): string {
  return text.length <= CARD_LIMIT ? text : `${text.slice(0, CARD_LIMIT - 1)}…`;
}

export function priceCard(result: AhPriceResult, count = 1): string {
  return clamp(buildPriceCard(result, count));
}

function buildPriceCard(result: AhPriceResult, count: number): string {
  if (result.status !== "ok" && result.status !== "not_listed") return result.message;
  const name = result.name ?? `Item ${result.itemId}`;

  if (result.status === "not_listed") return `**${name}** has no listing on the Forever auction house right now. ${updated(result.syncedAt)}`;
  const lines = [`**${name}** on the Forever auction house (US Horde)`, `Cheapest: ${formatCopper(result.minPrice)} each. Typical: ${formatCopper(result.medianPrice)}. For sale: ${result.quantity} in ${result.listings} listing${result.listings === 1 ? "" : "s"}.`];

  if (count > 1) lines.push(`${count} at the cheapest price: ${formatCopper(result.minPrice * count)}${result.quantity < count ? ` (only ${result.quantity} for sale, so it costs more)` : ""}.`);

  if (result.history !== null) {
    const { history } = result;
    lines.push(`Last ${history.window}: low ${formatCopper(history.low)}, high ${formatCopper(history.high)}, average ${formatCopper(history.average)}${history.trendPercent === null ? "" : `, trend ${signed(history.trendPercent)}`}.`);
  }

  lines.push(updated(result.syncedAt));

  return lines.join("\n");
}

export function craftCard(result: CraftCostResult): string {
  return clamp(buildCraftCard(result));
}

function buildCraftCard(result: CraftCostResult): string {
  if (result.status !== "ok") return result.message;
  const lines = [`**${result.recipe}** x${result.count}: reagents at the lowest listing (US Horde)`];

  for (const reagent of result.reagents) {
    const price = reagent.cost === null ? "no listing" : `${formatCopper(reagent.cost)}${reagent.enoughForSale ? "" : ", not enough for sale"}`;

    lines.push(`- ${reagent.total} x ${reagent.item}: ${price}`);
  }

  lines.push(result.complete ? `Reagents total: ${formatCopper(result.reagentCost)}.` : `Reagents with a listing: ${formatCopper(result.reagentCost)}. Not counted: ${result.unpriced.join(", ") || "more reagents than I can list"}. The real total is higher.`);

  if (result.finished !== null) {
    lines.push(`Buying ${result.finished.quantity} ${result.finished.name ?? "of the finished item"}: ${formatCopper(result.finished.total)}.`);

    if (result.savesByCrafting !== null) lines.push(result.savesByCrafting >= 0 ? `Crafting saves ${formatCopper(result.savesByCrafting)}.` : `Buying is cheaper by ${formatCopper(-result.savesByCrafting)}.`);
  } else if (result.finishedQuantity === null) {
    lines.push("Recipe yield is unknown, so I cannot compare with buying the finished item.");
  } else {
    lines.push("The finished item has no listing, or I could not match its name.");
  }

  lines.push(updated(result.syncedAt));

  return lines.join("\n");
}
