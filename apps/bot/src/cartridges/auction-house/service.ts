import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import type { AhPriceResult, CraftCostResult } from "../../auction-house.ts";
import type { BlizzardAhEnv } from "../../blizzard-ah-client.ts";
import type { AhHistoryWindow, CraftProfit } from "../../capabilities/auction-contracts.ts";
import type { BotOperation } from "../../operation-layer.ts";
import type { D1Failed } from "../../stores/d1.ts";

export type AuctionHouseEnv = BlizzardAhEnv;

export interface AddonMarket {
  readonly synced_at: string | null;
  readonly items: readonly {
    readonly item_id: number;
    readonly buyout: number | null;
    readonly average_7d: number | null;
    readonly trend_pct: number | null;
    readonly craft_cost: number | null;
    readonly savesByCrafting: number | null;
  }[];
  readonly disenchant: CraftProfit["flipValues"];
}

export interface AuctionHouseService {
  readonly readAddonMarket: (bucket: AuctionHouseEnv["AH_FILES"] | undefined) => Effect.Effect<AddonMarket, D1Failed>;
  readonly readPrice: (
    env: AuctionHouseEnv,
    transport: typeof fetch,
    item: string | number,
    options?: { readonly history?: AhHistoryWindow | undefined; readonly now?: string | undefined },
  ) => Effect.Effect<AhPriceResult, D1Failed>;
  readonly readCraftCost: (
    env: AuctionHouseEnv,
    transport: typeof fetch,
    recipe: string,
    count?: number,
    now?: string,
  ) => Effect.Effect<CraftCostResult, D1Failed>;
  readonly buildTools: (
    env: AuctionHouseEnv,
    transport: typeof fetch,
    now: string,
  ) => Effect.Effect<readonly ReadOnlyTextTool<Error | D1Failed, BotOperation>[]>;
  readonly runMaintenance: (
    env: AuctionHouseEnv,
    now: string,
    transport?: typeof fetch,
    clock?: () => number,
  ) => Effect.Effect<void, D1Failed>;
}

export class AuctionHouse extends Context.Service<AuctionHouse, AuctionHouseService>()(
  "@tiger/bot/cartridges/AuctionHouse",
) {}
