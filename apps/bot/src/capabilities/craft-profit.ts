import type { AhPrice, CraftProfit, CraftReagent } from "./auction-contracts.ts";
import { LEVEL_RANGES, MATERIALS, levelRange, requiredSkill, type Drop, type LevelRange, type MaterialId } from "./disenchant.ts";
import { CRAFT_ITEM_ROWS, type CraftGear } from "./craft-items-data.ts";

type Listing = Pick<Extract<AhPrice, { status: "ok" }>, "minPrice" | "medianPrice" | "quantity" | "listings">;

interface Offer {
  readonly price: number;
  readonly quantity: number;
}

interface ReagentLine {
  readonly item: string;
  readonly itemId: number | null;
  readonly count: number;
}

export interface ScannedRecipe {
  readonly recipeId: number;
  readonly profession: string;
  readonly name: string;
  readonly reagents: readonly { readonly item: string; readonly itemId: number | undefined; readonly count: number }[];
}

interface CraftItem {
  readonly itemId: number;
  readonly made: number;
  readonly quality: number;
  readonly itemLevel: number;
  readonly gear: CraftGear;
  readonly bindsOnPickup: boolean;
  readonly name: string;
}

export const CRAFT_ITEMS: ReadonlyMap<number, CraftItem> = new Map(CRAFT_ITEM_ROWS.map(
  ([recipeId, itemId, made, quality, itemLevel, gear, bindsOnPickup, name]) => [recipeId, { itemId, made, quality, itemLevel, gear, bindsOnPickup, name }],
));

const VENDOR_PRICES: ReadonlyMap<number, number> = new Map([
  [2320, 10], [2321, 100], [4291, 500], [8343, 2_000], [14341, 5_000],
  [2324, 25], [4340, 350], [2604, 50], [6260, 50], [2605, 100], [2325, 1_000], [6261, 1_000], [4342, 2_500], [10290, 2_500],
  [4289, 50], [3857, 500], [2880, 100], [3466, 2_000],
  [3371, 4], [3372, 40], [8925, 500],
  [2678, 2], [2692, 40], [3713, 160], [10284, 200], [4536, 5],
  [159, 5], [1179, 25], [1205, 100], [1708, 200], [1645, 400], [8766, 800], [2596, 120], [2594, 1_500], [2723, 50],
  [4470, 38], [11291, 4_500], [6217, 124], [247_786, 10], [4399, 200], [4400, 2_000], [10647, 2_000], [10648, 500], [6530, 100],
]);

export const auctionOffers = (prices: ReadonlyMap<number, Listing>) => (itemId: number): Offer | undefined => {
  const listed = prices.get(itemId);

  return listed === undefined ? undefined : { price: listed.minPrice, quantity: listed.quantity };
};

export type WeekPrices = ReadonlyMap<number, number | null>;

export const cheapestOffers = (prices: ReadonlyMap<number, Listing>) => (itemId: number, needed: number): Offer | undefined => {
  const listed = prices.get(itemId);
  const vendor = VENDOR_PRICES.get(itemId);

  if (listed !== undefined && (vendor === undefined || listed.quantity >= needed && listed.medianPrice < vendor)) return { price: listed.medianPrice, quantity: listed.quantity };

  return vendor === undefined ? undefined : { price: vendor, quantity: Number.POSITIVE_INFINITY };
};

export function priceReagents(lines: readonly ReagentLine[], crafts: number, offer: (itemId: number, needed: number) => Offer | undefined): CraftReagent[] {
  return lines.map(line => {
    const total = line.count * crafts;
    const found = line.itemId === null ? undefined : offer(line.itemId, total);

    return { item: line.item, itemId: line.itemId, perCraft: line.count, total, unitPrice: found?.price ?? null, cost: found === undefined ? null : found.price * total, enoughForSale: found !== undefined && found.quantity >= total };
  });
}

export function typicalWeekPrice(history: readonly (readonly [day: number, minimum: number, ...rest: number[]])[], today: number): number | null {
  if (!history.some(([day]) => day < today)) return null;

  const spans = history.flatMap(([day, price], index) => {
    const days = (history[index + 1]?.[0] ?? today + 1) - Math.max(day, today - 6);

    return days > 0 ? [{ price, days }] : [];
  }).sort((left, right) => left.price - right.price);

  const half = spans.reduce((sum, span) => sum + span.days, 0) / 2;
  let seen = 0;

  return spans.find(span => (seen += span.days) >= half)?.price ?? null;
}

function salePrice(itemId: number, prices: ReadonlyMap<number, Listing>, week: WeekPrices): number | undefined {
  const listed = prices.get(itemId);
  const usual = week.get(itemId);

  return listed === undefined || usual === null ? undefined : Math.min(listed.minPrice, usual ?? Number.POSITIVE_INFINITY);
}

const afterCut = (copper: number) => Math.floor(copper * 95 / 100);

const averageCount = (drop: Drop) => (drop.min + drop.max) / 2;

function materialsValue(drops: readonly Drop[], prices: ReadonlyMap<number, Listing>, week: WeekPrices): number | null {
  let value = 0;

  for (const drop of drops) {
    const price = salePrice(drop.itemId, prices, week);

    if (price === undefined) return null;
    value += drop.chance / 100 * averageCount(drop) * price;
  }

  return value;
}

export interface ProfitQuery {
  readonly sellAs: "auction" | "disenchant";
  readonly material: MaterialId | null;
  readonly enchantingSkill: number | undefined;
}

type ProfitCraft = CraftProfit["crafts"][number];

type LeftOut = { -readonly [Reason in keyof CraftProfit["leftOut"]]: number };

const QUALITY_NAMES = ["poor", "common", "uncommon", "rare", "epic", "legendary"] as const;

interface Priced {
  readonly prices: ReadonlyMap<number, Listing>;
  readonly week: WeekPrices;
  readonly query: ProfitQuery;
}

type Evaluated = { readonly craft: ProfitCraft } | { readonly missing: keyof LeftOut } | null;

function evaluate(recipe: ScannedRecipe, { prices, week, query }: Priced): Evaluated {
  const item = CRAFT_ITEMS.get(recipe.recipeId);

  if (item === undefined) return { missing: "noItemData" };
  const range = item.gear === "none" ? null : levelRange(item.quality, item.itemLevel);
  const drops = range === null || item.gear === "none" ? [] : range.drops[item.gear];
  const skill = range === null ? null : requiredSkill(range.quality, item.itemLevel);
  const wanted = drops.find(drop => drop.itemId === query.material);

  if (query.material !== null && wanted === undefined) return null;

  if (query.enchantingSkill !== undefined && (skill === null || skill > query.enchantingSkill)) return null;

  if (query.sellAs === "disenchant" && skill === null) return null;

  if (query.sellAs === "auction" && item.bindsOnPickup) return { missing: "bindsOnPickup" };
  const sellPrice = query.sellAs === "auction" ? salePrice(item.itemId, prices, week) : materialsValue(drops, prices, week);

  if (sellPrice === undefined) return { missing: "noListing" };

  if (sellPrice === null) return { missing: "unpricedMaterials" };
  const reagents = priceReagents(recipe.reagents.map(line => ({ item: line.item, itemId: line.itemId ?? null, count: line.count })), 1, cheapestOffers(prices));

  if (reagents.some(reagent => !reagent.enoughForSale)) return { missing: "unpricedReagents" };
  const cost = reagents.reduce((sum, reagent) => sum + (reagent.cost ?? 0), 0);
  const income = afterCut(sellPrice * item.made);
  const listed = query.sellAs === "auction" ? prices.get(item.itemId) : undefined;

  return { craft: {
    recipe: recipe.name,
    profession: recipe.profession,
    itemId: item.itemId,
    item: item.name,
    quality: QUALITY_NAMES[item.quality] ?? "common",
    itemLevel: item.itemLevel,
    gear: item.gear,
    bindsOnPickup: item.bindsOnPickup,
    makes: item.made,
    reagents: reagents.map(reagent => ({
      item: reagent.item,
      count: reagent.total,
      unitPrice: reagent.unitPrice ?? 0,
      from: reagent.itemId !== null && VENDOR_PRICES.get(reagent.itemId) === reagent.unitPrice ? "vendor" : "auction",
    })),
    cost,
    sellPrice: Math.floor(sellPrice),
    income,
    profit: income - cost,
    unitsForSale: listed?.quantity ?? null,
    listings: listed?.listings ?? null,
    disenchant: skill === null ? null : { enchantingSkill: skill, materials: drops.map(drop => ({ name: MATERIALS[drop.itemId], chance: drop.chance, min: drop.min, max: drop.max })) },
    costPerMaterial: wanted === undefined ? null : Math.round(cost / (item.made * wanted.chance / 100 * averageCount(wanted))),
  } };
}

interface Ranking {
  readonly crafts: readonly ProfitCraft[];
  readonly leftOut: Readonly<LeftOut>;
}

export function rankedByMaterialCost(query: ProfitQuery): boolean {
  return query.sellAs === "disenchant" && query.material !== null;
}

export function rankCrafts(recipes: readonly ScannedRecipe[], priced: Priced): Ranking {
  const { query } = priced;
  const leftOut: LeftOut = { noItemData: 0, unpricedReagents: 0, noListing: 0, bindsOnPickup: 0, unpricedMaterials: 0 };
  const ranked: { readonly recipe: ScannedRecipe; readonly craft: ProfitCraft }[] = [];

  for (const recipe of recipes) {
    const found = evaluate(recipe, priced);

    if (found === null) continue;

    if ("missing" in found) leftOut[found.missing]++;
    else ranked.push({ recipe, craft: found.craft });
  }

  const byCost = rankedByMaterialCost(query);

  ranked.sort((left, right) => (byCost ? (left.craft.costPerMaterial ?? 0) - (right.craft.costPerMaterial ?? 0) : right.craft.profit - left.craft.profit) || left.recipe.recipeId - right.recipe.recipeId);

  return { crafts: ranked.map(entry => entry.craft), leftOut };
}

const givesMaterial = (range: LevelRange, wanted: MaterialId | null) => wanted === null || [...range.drops.armor, ...range.drops.weapon].some(drop => drop.itemId === wanted);

export function pricedMaterials(wanted: MaterialId | null): MaterialId[] {
  return [...new Set(LEVEL_RANGES.filter(range => givesMaterial(range, wanted)).flatMap(range => [...range.drops.armor, ...range.drops.weapon].map(drop => drop.itemId)))];
}

export function flipValues({ prices, week, query }: Priced): CraftProfit["flipValues"] {
  return LEVEL_RANGES.flatMap(range => {
    const skill = requiredSkill(range.quality, range.to);

    if (!givesMaterial(range, query.material) || (query.enchantingSkill !== undefined && skill > query.enchantingSkill)) return [];

    const value = (drops: readonly Drop[]) => {
      const gross = materialsValue(drops, prices, week);

      return gross === null ? null : afterCut(gross);
    };

    return [{ itemLevels: `${range.from}-${range.to}`, quality: range.quality, enchantingSkill: skill, armor: value(range.drops.armor), weapon: value(range.drops.weapon) }];
  });
}
