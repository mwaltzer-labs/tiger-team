import { GUILD_CRAFTS_ACCESS, guildCraftsContract } from "../../capabilities/crafts.ts";
import { RECIPE_MATERIALS_ACCESS, recipeMaterialsContract } from "../../capabilities/game-lookup.ts";
import {
  CREATE_WORK_ORDER_ACCESS,
  GUILD_WORK_ORDERS_ACCESS,
  createWorkOrderContract,
  guildWorkOrdersContract,
} from "../../capabilities/work-orders.ts";
import { defineCartridgeDefinition, namedProgress } from "../types.ts";

const GUILD_CRAFTS_SKILL = `---
name: guild-crafts
description: Guild crafts<!-- if-tool:create_work_order --> and work orders<!-- else --><!-- if-tool:guild_work_orders --> and work orders<!-- /if-tool --><!-- /if-tool -->: <!-- if-tool:guild_crafts -->find who can craft an item or knows a recipe, profession ranks<!-- /if-tool --><!-- if-tool:recipe_materials --><!-- if-tool:guild_crafts -->, <!-- /if-tool -->how many herbs, bars or mats a recipe needs<!-- /if-tool --><!-- if-tool:guild_work_orders --><!-- if-tool:guild_crafts -->, <!-- else --><!-- if-tool:recipe_materials -->, <!-- /if-tool --><!-- /if-tool -->list open or active work orders<!-- /if-tool --><!-- if-tool:create_work_order --><!-- if-tool:guild_work_orders -->, <!-- else --><!-- if-tool:guild_crafts -->, <!-- else --><!-- if-tool:recipe_materials -->, <!-- /if-tool --><!-- /if-tool --><!-- /if-tool -->start a work order<!-- /if-tool -->
tools: guild_crafts, recipe_materials, create_work_order, guild_work_orders
---

# Guild crafts

## When to use
<!-- if-tool:guild_crafts -->- "Who can craft a Runecloth Bag?"<!-- else --><!-- if-tool:create_work_order -->- "can you start a work order for 2 Runecloth Bags"<!-- else -->- "how many mats do I need for 5 Flask of the Titans?"<!-- /if-tool --><!-- /if-tool --><!-- if-tool:create_work_order -->

Other likely phrasings: "can you start a work order for 2 Runecloth Bags", "I have the materials, ask a crafter to make it", "aim the order at one crafter"<!-- if-tool:guild_work_orders -->, "what work orders are open?", "show my claimed and requested work orders"<!-- /if-tool -->.<!-- /if-tool -->

## How<!-- if-tool:guild_crafts -->
Use \`guild_crafts({ query, profession?, character?, limit? })\`. Search by recipe name, output item, profession, or character name. Use \`item:<id>\` for an item ID or \`recipe:<id>\` for a recipe ID. Use a profession code or a character name to narrow the results. The default limit is 10 and the maximum is 25.

\`\`\`js
return JSON.parse(await tools.guild_crafts({ query: "Runecloth Bag" }));
\`\`\`

Give the character names and the relevant recipe, output, or rank from the shared scan. Include the main name if it helps the member find an alt. If a result is stale, say that the scan is more than seven days old. If \`hasMore\` is true, say that more matches are available. If the result is empty, say "No matching shared scan." A missing scan gives no evidence about who knows a recipe.<!-- /if-tool --><!-- if-tool:recipe_materials -->

## Materials
For how many materials a craft or a batch needs, call \`recipe_materials({ recipe, quantity? })\`. \`quantity\` is the number of crafts. It returns each reagent with \`perCraft\` and \`total\`, and \`basis\`: \`in_game_scan\` (the addon read the counts in the game) or \`wowhead\` (no guild scan has the recipe yet). Say which one when you give counts. Use these counts, also in a channel post. Never work them out from memory, and never assume 1 of each. If the result is an error, say that you could not confirm the materials.

<!-- if-tool:guild_crafts -->Order: the two reads do not depend on each other. Run \`recipe_materials\` and \`guild_crafts\` together when the member also asks who can craft it, then answer.

\`\`\`js
const [materials, crafters] = await Promise.all([
  tools.recipe_materials({ recipe: "Flask of the Titans", quantity: 5 }),
  tools.guild_crafts({ query: "Flask of the Titans" }),
]);
return { materials: JSON.parse(materials), crafters: JSON.parse(crafters) };
\`\`\`<!-- else -->\`\`\`js
return JSON.parse(await tools.recipe_materials({ recipe: "Flask of the Titans", quantity: 5 }));
\`\`\`<!-- /if-tool --><!-- /if-tool --><!-- if-tool:create_work_order -->

## Work orders
A member clearly asks the guild to craft something for them and says what they want. The request names the recipe or the item, or the turns above give it.

The recipe must be one that a current member's shared in-game scan lists. The details must be clear: what to craft, how many, and whether the caller has the materials. If any of that is not clear, ask the member first and call no tool.

<!-- if-tool:guild_crafts -->Order: read \`guild_crafts({ query })\` first when you are not sure that a shared scan lists the recipe, then \`create_work_order\`.

<!-- /if-tool -->Use \`create_work_order({ recipe, quantity?, materials, crafter?, note? })\`. \`recipe\` is the exact recipe name or item name from the shared scans. \`quantity\` is 1 to 20 and defaults to 1. \`materials\` is \`have\`, \`partial\` or \`none\`. \`crafter\` is the Discord id of the one member who may claim the order; leave it out for any crafter.

\`\`\`js
<!-- if-tool:guild_crafts -->const scan = JSON.parse(await tools.guild_crafts({ query: "Runecloth Bag" }));
const order = JSON.parse(await tools.create_work_order({ recipe: "Stitch Runecloth Bag", quantity: 2, materials: "have" }));
return { scan, order };<!-- else -->return JSON.parse(await tools.create_work_order({ recipe: "Stitch Runecloth Bag", quantity: 2, materials: "have" }));<!-- /if-tool -->
\`\`\`

Read the result. \`outcome: "created"\` means the order is open. \`outcome: "duplicate"\` means the same call already started it and nothing changed. \`outcome: "clarify"\` means more than one shared recipe matches: nothing was started, so show the \`candidates\` and ask which one the member means, then call the tool again with that exact \`reference\`. \`outcome: "refused"\` means nothing was started; give the \`error\` in your own words.

Trade and mail stay in the game. The order only records the request and lets a crafter claim it.<!-- /if-tool --><!-- if-tool:guild_work_orders -->

## Listing work orders
To check orders without starting a new one, call \`guild_work_orders({})\`. It returns \`available\` (open orders you can claim, excluding your own, expired, and orders aimed at someone else), \`claimedByMe\` (your active claimed and ready orders), and \`requestedByMe\` (your requests, newest first). Each bucket holds up to 5 orders and a \`truncated\` flag. Claiming, marking ready, completing and cancelling stay in the addon and slash commands.

\`\`\`js
return JSON.parse(await tools.guild_work_orders({}));
\`\`\`<!-- /if-tool -->

## When not
<!-- if-tool:craft_cost -->For what a craft costs at the auction house, or whether to craft or buy: \`craft_cost\` (skill \`auction-house\`).

<!-- /if-tool --><!-- if-tool:guild_crafts --><!-- if-tool:create_work_order -->Finding a crafter without starting an order: \`guild_crafts\` alone. <!-- /if-tool --><!-- /if-tool -->Use the profession plan skill for the caller's saved plan. Use the officer profession report for planned guild coverage.
`;

export const guildCraftsCartridge = defineCartridgeDefinition({
  id: "guild-crafts",
  audience: "member",
  placement: { afterGroup: "professions", afterTool: "update_my_professions" },
  contracts: [guildCraftsContract] as const,
  access: {
    guild_crafts: GUILD_CRAFTS_ACCESS,
  } as const,
  progress: {
    guild_crafts: "Checking who can craft what.",
  } as const,
  skills: [
    {
      file: "guild-crafts.md",
      markdown: GUILD_CRAFTS_SKILL,
    },
  ] as const,
  prompt: {
    sources: {
      inline: [
        "Use guild_crafts for recipes, makers, and profession ranks from shared scans. Active members can see the character and main names from those scans. Give the age of stale scans. Say when there is no match.",
      ],
    },
    activeMemberVisibility: ["Named shared craft results"],
  },
});

export const workOrdersCartridge = defineCartridgeDefinition({
  id: "work-orders",
  audience: "member",
  placement: { beforeGroup: "specs", beforeTool: "set_my_character_spec" },
  contracts: [createWorkOrderContract, guildWorkOrdersContract] as const,
  access: {
    create_work_order: CREATE_WORK_ORDER_ACCESS,
    guild_work_orders: GUILD_WORK_ORDERS_ACCESS,
  } as const,
  progress: {
    create_work_order: "Posting your work order.",
    guild_work_orders: "Checking the guild work orders.",
  } as const,
  skills: [
    {
      file: "guild-crafts.md",
      markdown: GUILD_CRAFTS_SKILL,
    },
  ] as const,
});

export const recipeMaterialsCartridge = defineCartridgeDefinition({
  id: "recipe-materials",
  audience: "member",
  placement: { afterGroup: "game-lookup", afterTool: "game_lookup" },
  contracts: [recipeMaterialsContract] as const,
  access: {
    recipe_materials: RECIPE_MATERIALS_ACCESS,
  } as const,
  progress: {
    recipe_materials: namedProgress("recipe", name => `Checking the materials for ${name}.`, "Checking the recipe materials."),
  } as const,
  skills: [
    {
      file: "guild-crafts.md",
      markdown: GUILD_CRAFTS_SKILL,
    },
  ] as const,
  prompt: {
    sources: {
      leadInline: [
        "Use recipe_materials for craft and batch counts. If the tool cannot confirm a count, say so. Do not assume one of each.",
      ],
    },
  },
});
