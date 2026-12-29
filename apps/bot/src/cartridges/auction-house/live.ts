import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  auctionServices,
  craftCard,
  priceCard,
  profitCard,
  readAhPrice,
  readCraftCost,
} from "../../auction-house.ts";
import { runAuctionHouseSync } from "../../blizzard-ah-client.ts";
import { textTool } from "../../capabilities/agent.ts";
import { ahPrice, craftCost, craftProfit } from "../../capabilities/auction.ts";
import type { BotOperation } from "../../operation-layer.ts";
import { readAddonMarket } from "./addon-market.ts";
import { AuctionHouse, type AuctionHouseService } from "./service.ts";

export type AuctionHouseLiveDependencies = Exclude<BotOperation, AuctionHouse>;

export const AuctionHouseLive: Layer.Layer<AuctionHouse, never, AuctionHouseLiveDependencies> = Layer.effect(
  AuctionHouse,
  Effect.map(Effect.context<AuctionHouseLiveDependencies>(), base => {
    const service: AuctionHouseService = AuctionHouse.of({
      readAddonMarket: bucket => Effect.provideContext(readAddonMarket(bucket), base),
      readPrice: (env, transport, item, options) =>
        Effect.provideContext(readAhPrice(env, transport, item, options), Context.add(base, AuctionHouse, service)),
      readCraftCost: (env, transport, recipe, count, now) =>
        Effect.provideContext(readCraftCost(env, transport, recipe, count, now), Context.add(base, AuctionHouse, service)),
      buildTools: (env, transport, now) =>
        Effect.provideContext(
          Effect.map(auctionServices(env, transport, now), services => [
            textTool(ahPrice, services, priceCard),
            textTool(craftCost, services, craftCard),
            textTool(craftProfit, services, profitCard),
          ]),
          base,
        ),
      runMaintenance: (env, now, transport, clock) =>
        Effect.provideContext(runAuctionHouseSync(env, now, transport, clock), base),
    });

    return service;
  }),
);
