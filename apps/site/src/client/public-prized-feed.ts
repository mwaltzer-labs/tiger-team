import * as Predicate from "effect/Predicate";
import type { PublicPrized } from "@tiger/core/contracts";
import type { PublicFeedClient } from "./public-feed.ts";

function isSafeInt(value: unknown): value is number {
  return Predicate.isNumber(value) && Number.isSafeInteger(value);
}

export function decodePublicPrized<Input>(input: Input): PublicPrized | null {
  if (!Predicate.isReadonlyObject(input)) return null;
  const revision = Object.hasOwn(input, "revision") ? input["revision"] : undefined;
  const prizedRaw = Object.hasOwn(input, "prized") ? input["prized"] : undefined;

  if (!isSafeInt(revision) || revision < 0 || !Array.isArray(prizedRaw)) return null;

  const prized: PublicPrized["prized"][number][] = [];

  for (const item of prizedRaw) {
    if (!Predicate.isReadonlyObject(item)) return null;
    const itemId = Object.hasOwn(item, "item_id") ? item["item_id"] : undefined;
    const name = Object.hasOwn(item, "name") ? item["name"] : undefined;

    if ((itemId !== null && !isSafeInt(itemId)) || !Predicate.isString(name)) return null;

    if (Object.hasOwn(item, "season")) {
      const season = item["season"];

      if (season !== undefined && season !== null && !Predicate.isString(season)) return null;
      prized.push({ item_id: itemId, name, season });
    } else {
      prized.push({ item_id: itemId, name });
    }
  }

  return { revision, prized };
}

export const publicPrizedFeed: PublicFeedClient<PublicPrized> = {
  path: "/public/prized.json",
  decode: decodePublicPrized,
};
