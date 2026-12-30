---
name: guild-professions
description: Guild profession totals, gaps and bank reagents: count professions, compare mains and alts, find shortages, list missing or undecided plans, check reported guild bank reagent counts
tools: guild_professions, guild_bank_stock
---

# Guild profession totals

## When to use

Use this skill for a member's questions such as:
- "List how many of each profession we have in the guild thus far"
- "who has no plan yet?"

Other likely phrasings ask how many enchanters the guild has, which professions need more mains, who is still undecided, or how many reagents the guild bank reported.

Any current guild member (including social members) can use this read in a DM or a guild channel. Non-members and departed members are refused. The reply goes where the member asked, also in a public channel.

## How

Order: call `guild_professions({})` for saved profession plans and `guild_bank_stock({ item_id? })` for reported guild bank reagent counts. Run them independently or together when both are asked.

Call `guild_professions({})`.

```js
return JSON.parse(await tools.guild_professions({}));
```

The result contains every primary and secondary profession in `counts`, including zero counts. Each entry has `label`, `mains`, and `characters`. The `characters` count includes mains and alts. Do not add `mains` to `characters`, or call character counts unique members.

Answer from these counts. Label each count directly, such as "Alchemy: 2 mains, 3 total characters". Do not use an unexplained "2 / 3". For one profession, give its counts. For a full tally, include primary and secondary professions. Do not count chat mentions or ask the member to copy forum posts.

State that the counts come from saved profession plans. Both tentative and confirmed choices count. These are planned professions, not a check of live game skills or skill levels.

Use `plannedCharacters` and `plannedMains` for response coverage. `mainsWithoutPlan` counts registered active raid-rank mains without a saved plan. It does not count every member who has no registered main. `undecidedCharacters` counts plans with an unchosen primary slot. `flexibleCharacters` counts character plans that can change for coverage.

For a follow-up such as "who has no plan yet?", call `guild_professions({})` again. List `missingMainPlans`, not names inferred from chat. Each item has `name` for the character, `display_name` for the guild member, and `isMain`. Show both names when they differ. The list has exactly `mainsWithoutPlan` entries. Do not add members without a registered main or alts without a plan.

For undecided names, list `undecidedPlans`. Its entries have the same fields and include mains and alts. Label alts as alts. The list has exactly `undecidedCharacters` entries. If either list is empty, say that no matching plans were found. Do not say that you cannot see the names or ask the member to cross-check the forum when the tool returned them.

Use `shortages` and `coverageMinimumMains` for coverage questions. Do not invent a target or add names outside the returned plan-gap lists. If no plans exist, say that no plans have been recorded. Zero responses do not prove that the guild has no trained crafters.

If access is refused or the read fails, give that result in one short sentence. Do not infer counts or names from your own plan or earlier chat. Never send these names to a web search.

For reported guild bank reagent stock, call `guild_bank_stock({ item_id? })`. Pass a positive integer `item_id` to check one reagent, or `{}` to list up to 20 reported reagent IDs and totals from designated banks of confirmed serving officers.

```js
return JSON.parse(await tools.guild_bank_stock({ item_id: 13468 }));
```

Report the returned counts as reported guild bank stock from designated officer banks. If `truncated` is true, say that more than 20 reagent IDs matched. If `incomplete` is true, say that totals may be incomplete because the bank source limit was reached. An empty list does not prove zero stock.

## When not

Use `my_professions` for the caller's own plan and `update_my_professions` for an explicit change. The named lists identify only missing and undecided plans. This report cannot read another member's full individual plan, edit plans, or change the forum.
