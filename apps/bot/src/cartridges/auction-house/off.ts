import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { craftCard, priceCard, profitCard } from "../../auction-house.ts";
import { textTool } from "../../capabilities/agent.ts";
import {
  AuctionHouse as CapabilityAuctionHouse,
  DISABLED,
  GameData,
  ahPrice,
  craftCost,
  craftProfit,
  type AuctionServices,
} from "../../capabilities/auction.ts";
import { RequestTime } from "../../capabilities/contract.ts";
import { AuctionHouse } from "./service.ts";

function offServices(now: string): Context.Context<AuctionServices> {
  return Context.make(CapabilityAuctionHouse, { snapshot: Effect.fail(DISABLED) }).pipe(
    Context.add(GameData, {
      items: () => Effect.succeed([]),
      recipe: () => Effect.succeed(null),
      recipes: () => Effect.succeed([]),
    }),
    Context.add(RequestTime, { now }),
  );
}

export const AuctionHouseOff: Layer.Layer<AuctionHouse> = Layer.succeed(
  AuctionHouse,
  AuctionHouse.of({
    readAddonMarket: () => Effect.succeed({ synced_at: null, items: [], disenchant: [] }),
    readPrice: () => Effect.succeed(DISABLED),
    readCraftCost: () => Effect.succeed(DISABLED),
    buildTools: (_env, _transport, now) => {
      const services = offServices(now);

      return Effect.succeed([
        textTool(ahPrice, services, priceCard),
        textTool(craftCost, services, craftCard),
        textTool(craftProfit, services, profitCard),
      ]);
    },
    runMaintenance: () => Effect.void,
  }),
);
