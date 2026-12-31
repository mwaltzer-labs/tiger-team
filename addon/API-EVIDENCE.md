# API evidence and compatibility boundary

This addon is independently written code. No third-party addon code was copied. The manifest targets Forever beta interface **16001** and game type **camelot**, based on installed beta manifests below. This is a packaging target, not proof that the addon has run in the real game.

## Food buff

The pull check uses the English aura name `Well Fed` without regard to case.
The existing consumable reader and icon list use this name. A synthetic test
checks the match. The name still needs confirmation on a Forever client.
After the meal, check the active aura and the Food line in Checks.

## Manifest evidence

The installed Forever beta `.build.info` reports `wow_classic_beta`, version `1.60.1.70338`, and `.flavor.info` matches it. Read-only inspection of adjacent beta manifests found:

- `MWTimeline/MWTimeline.toc`: `Interface: 16001`.
- `MWAffliction/MWAffliction.toc`: `Interface: 16001`.
- `EllesmereUIForeverEssentials/EllesmereUIForeverEssentials_Camelot.toc`: `Interface: 16001`, `AllowLoadGameType: camelot`.
- `BigWigs/BigWigs.toc`: includes `16001`.

`TigerQuartermaster.toc` declares `Interface: 16001`, `AllowLoadGameType: camelot`, a `Version` and `SavedVariables: TigerQuartermasterDB`. Manifest tests require these exact values and load order (`Data.lua` before `Main.lua`).

Public Blizzard UI mirror references (candidate shapes only, pinned to commit `18c6d677b605b312f3d813d498404631fb941977`):

- [BuildDocumentation.lua](https://github.com/Gethe/wow-ui-source/blob/18c6d677b605b312f3d813d498404631fb941977/Interface/AddOns/Blizzard_APIDocumentationGenerated/BuildDocumentation.lua): `GetBuildInfo()`.
- [FrameScriptDocumentation.lua](https://github.com/Gethe/wow-ui-source/blob/18c6d677b605b312f3d813d498404631fb941977/Interface/AddOns/Blizzard_APIDocumentationGenerated/FrameScriptDocumentation.lua): `CreateFrame` and `CreateFrameWithOptions`.
- [SimpleFrameAPIDocumentation.lua](https://github.com/Gethe/wow-ui-source/blob/18c6d677b605b312f3d813d498404631fb941977/Interface/AddOns/Blizzard_APIDocumentationGenerated/SimpleFrameAPIDocumentation.lua): events, font strings, frame strata.
- [SimpleButtonAPIDocumentation.lua](https://github.com/Gethe/wow-ui-source/blob/18c6d677b605b312f3d813d498404631fb941977/Interface/AddOns/Blizzard_APIDocumentationGenerated/SimpleButtonAPIDocumentation.lua): button clicks and labels.
- [SlashCommandsRegistry.lua](https://github.com/Gethe/wow-ui-source/blob/18c6d677b605b312f3d813d498404631fb941977/Interface/AddOns/Blizzard_ChatFrameBase/Shared/SlashCommandsRegistry.lua): `SlashCmdList` and `SLASH_<name>1`.

## Runtime safety boundary

- If an API is missing on Forever, only that feature turns off. `/qm diag` reports each capability flag (`ui`, `slash`, `events`, `roster`, `loot`, `master_loot`, `item_info`, `trade`, `addon_msg`, `minimap`, `special_frames`).
- The addon uses IBM Plex. If a font fails to load or a script needs the client font, the addon uses the client font. Check both fonts in the game.
- Stand-in messages use `C_ChatInfo.SendAddonMessage` (or global `SendAddonMessage`) with prefix `TigerQM` on the `RAID` channel (and by whisper for the claim). The version message uses its own prefix, `TigerQMV`, on the `GUILD` channel (the hello) and by whisper (the reply). The Work Orders board messages use `TigerQMWO` on the `GUILD` channel (announce, notice) and by whisper (request, board part), all through `Client.send_board_message`; see the `Board messages in game` section of `SYNC.md`.
- Every call of `GiveMasterLoot`, `GetMasterLootCandidate` and `SetLootMethod` is wrapped in `pcall`. `GiveMasterLoot` and `SetLootMethod` run only on an explicit click of **Give** or **Take over loot**. `GetMasterLootCandidate` only reads, and runs when the loot window opens or the roster changes.
- Live Forever client behavior remains untested until an in-game run.

### Restricted game values

WoW can hide a value at run time. A successful API call does not prove that its result is safe to use.
The two reported failures were a target GUID when loot opened and a cooldown target lookup.
The second report identifies the operation. It does not identify which event field was hidden.

Keep these reads in `ClientAdapter.lua`. The list in `addon/test/restricted-values.test.lua` checks the API names.

| Source | Values to check |
| --- | --- |
| Loot window and target | Source and target GUIDs, name, slot count, item name, link, quality and icon |
| GetItemInfo and C_Item.GetItemInfo | Item and reagent quality, including gear and usability checks |
| Roster and loot candidates | Unit and candidate names, leader and group roles, rank and status |
| Spellcast events | Unit, target, cast ID and spell ID on sent, succeeded, failed and interrupted casts |
| Spell and aura APIs | Spell names and IDs, textures, cooldown times, aura names, stacks and cast details |
| Unit APIs | Health, power, range, class, combat, connection and death state |

Check the value before comparison, arithmetic, conversion to text or use as a table key.
If `issecretvalue` returns true, `canaccessvalue` returns false or either check fails, treat the value as unavailable.
Older clients can lack these checks. Keep the usual type and range checks.
Never save or send a restricted value, including in chat, logs and diagnostics.
Use the existing loot key order of source GUID, target GUID, then the local loot window key.
Compare a source GUID only with a key made from a source GUID. A hidden candidate blocks the slot-independent lookup.
A hidden target name must not suppress a cooldown that has a readable spell ID.

The source test checks literal API names outside the adapter. Test event arguments and the fields inside API results with simulated restrictions.
Add a test for each new source. Do not add actual game values to the list.

## Profession and guild craft APIs

The legacy trade window reads entries through `GetTradeSkillLine`,
`GetNumTradeSkills`, and `GetTradeSkillInfo`. The craft window uses
`GetCraftName`, `GetCraftDisplaySkillLine`, `GetNumCrafts`, and
`GetCraftInfo`. The addon expands and restores recipe headers when those APIs
are available. It clears and restores the trade subclass or inventory filter
only when it can verify the selection. If it cannot verify a complete list,
it keeps the previous book. Item and recipe links are optional. The
`C_TradeSkillUI` fallback requires evidence that the current book belongs
to the player and access to the full recipe ID list.

- [Legacy trade window](https://github.com/Gethe/wow-ui-source/blob/4192ac60067fc55566182291bc67c85dd9b6794d/Interface/AddOns/Blizzard_TradeSkillUI/Vanilla/Blizzard_TradeSkillUI.lua)
- [Legacy craft window](https://github.com/Gethe/wow-ui-source/blob/4192ac60067fc55566182291bc67c85dd9b6794d/Interface/AddOns/Blizzard_CraftUI/Vanilla/Blizzard_CraftUI.lua)
- [Guild rank permissions](https://github.com/Gethe/wow-ui-source/blob/4192ac60067fc55566182291bc67c85dd9b6794d/Interface/AddOns/Blizzard_GuildControlUI/Blizzard_GuildControlUI.xml)

The addon checks the full guild roster, including offline characters. The
pinned guild UI reads officer privileges from rank permission 22. The addon
also checks the local officer status through the game API, when available.
Without verified permissions it cannot relay scans for another character.
`/qm`, `/tt`, and `/tigerteam` share one handler; `/qm diag` reports the rank and book API capabilities, roster readiness,
deferred craft event count, and the last incomplete scan reason.

Live Forever verification (`version=1.60.1`, `build=71139`, `interface=16001`) confirmed:
- `GetRealmName()` returns `""` and `GetNormalizedRealmName()` returns `nil`; `UnitName("player")` and `UnitFullName("player")` return two values (`firstName`, `lastName`) while `GetGuildRosterInfo(i)` and `GetRaidRosterInfo(i)` return the space-joined full name.
- Legacy `GetNumSkillLines`, `GetTradeSkillInfo`, `GetCraftInfo`, `GetItemInfo`, and `GetLootMethod` are absent. `GetProfessions()`, `GetProfessionInfo(idx)`, `C_TradeSkillUI`, `C_Item`, and `C_PartyInfo.GetLootMethod()` (returning numeric `Enum.LootMethod`, `2` for Master Looter) are present.

Live Forever check on 2026-12-05 (Raid Tools):
- `SetRaidTarget` called from addon code is blocked ("has been blocked from an action only available to the Blizzard UI"). A `SecureActionButtonTemplate` button with `type=raidtarget`, `unit=target`, `action=set|clear`, and `marker` sets and clears the marker with no warning. The Lead bar holds these buttons, so it shows, hides, and moves only out of combat.
- `/reload` loads a new file that is added to the `.toc`; no client restart is needed.
- Some UI packs give `GameFontHighlightSmall`, `GameFontHighlight`, and `GameFontHighlightLarge` one size, so the strategy text sets exact pixel sizes.
- Addons cannot read the combat log: `CombatLogGetCurrentEventInfo` is absent, and `C_CombatLog` has only filter and retention functions (`RefilterEntries`, `ClearEntries`, `SetFilteredEventsEnabled`, `SetEntryRetentionTime`, `SetMessageLimit`, `DoesObjectMatchFilter`, `GetMessageLimit`, and others). Raid Tools therefore uses self-reports: each addon watches only its own casts.
- `UNIT_SPELLCAST_SUCCEEDED` for `player` gives the spell id (`696` for Demon Skin); `C_Spell.GetSpellName(id)` gives the name. `C_Spell.GetSpellCooldown(id)` returns a table with `startTime` and `duration`. `GetSpellInfo` is absent; `C_Spell.GetSpellInfo(name)` returns nil for a spell that the character does not know.
- `C_ChatInfo.InChatMessagingLockdown()` exists (false in a city). Raid Tools keeps addon messages while it returns true and sends them after.
- `C_TooltipInfo.GetInventoryItem("player", slot)` and `C_TooltipInfo.GetHyperlink("item:ID:ENCHANT")` return lines; every line has `type` 0, and the permanent enchant line reads `Enchanted: <name>`. A temporary weapon buff line reads `<name> (<n> min)`. `GetWeaponEnchantInfo()` returns the time in ms and the temporary enchant id. Item links use the new quality color format, so item names take their color from the item quality.
- Not checked yet: `GetReadyCheckStatus(unit)` (Raid Tools reads "ready" and "notready" once a second and at the end of a ready check, and ignores every other value), `DoReadyCheck`, `ENCOUNTER_START`/`ENCOUNTER_END`, `TigerQMT` raid messages in a real raid group, and whether `InChatMessagingLockdown` is true in raid combat.

Remaining live Forever verification items: master loot delivery on a boss corpse, trade confirmation, guild whisper transfer, officer logout upload, and Discord craft lookup.

## Roles, role icons and close controls (not verified in game)

Raid Tools gives each raid member a role. Where each part comes from, and what is not checked in the real client:

- `GetRaidRosterInfo` returns `MAINTANK` or `MAINASSIST` as its 10th value. The addon reads it in `Client.read_roster`. Verified only with the test client.
- `UnitGroupRolesAssigned("raid" .. i)` (`Client.unit_group_role`) gives `TANK`, `HEALER`, `DAMAGER` or `NONE`. The addon reads it for each roster member once for each roster read. Not verified in game: that this client gives a value.
- Raid Tools reads no talents. A hybrid class with no other data has no role. The talent scan (next section) feeds only the bot.
- Role icon files, in the order that the addon tries them (`RaidTools.ROLE_ICON_SETS`): `Interface\LFGFrame\UI-LFG-ICON-PORTRAITROLES` (64 px sheet, tank `0,19,22,41`, healer `20,39,1,20`, dps `20,39,22,41`), `Interface\LFGFrame\UI-LFG-ICON-ROLES` (256 px sheet), and the spell icons `Ability_Defend`, `Spell_Holy_Heal`, `Ability_MeleeDamage` cropped to `5,59,5,59`. **Not verified in game:** that these files exist in this client, and the coordinates.
- Texture probe: `Client.texture_loads(api, path)` sets the path on a hidden texture and reads `GetTexture()`. The first set that loads is used for the session. **Not verified in game:** whether `GetTexture()` gives nil for a file that is missing. If it gives the path back every time, the first set is used even when it is missing, and the icons are empty. The coordinator checks this in the game and, if needed, sets `RaidTools.choose_icon_set` to a fixed set.
- With no set, the addon shows the letters `T`, `H`, `D`, and a muted `?` for no role.
- Close controls (`UI.kit.make_close_button`) render a Carved Stone framed square button (or a flat inline button when `opts.flat` is true) with the packaged Lucide `x` texture `Media\close.tga` via `Client.safe_icon_texture`. If icon textures are unavailable, the control falls back to the sign `\195\151` as text.
- Custom Carved Stone media assets packaged in `Media/`: `bar.tga` (256x32 shaded status bar fill), `grain.tga` (128x128 tileable warm stone noise for 3% hub ground overlay), `glow.tga` (64x64 radial win highlight), and `crest256.tga` (128x128 aspect-preserved crest from `addon/source/hero-crest.png`), alongside existing `cut.tga`, `shadow.tga`, `crest.tga`, `resize.tga`, `ready.tga`, role icons (`tank`, `healer`, `dps`), and 13 sidebar navigation icons.
- Optional pixel and motion APIs (`SetRoundLayoutToNearestPixel`, `CreateAnimationGroup`, `StatusBar:SetStatusBarTexture`, `EnableKeyboard`, `SetPropagateKeyboardInput`) are guarded through `Client.method` and skipped in combat on protected frames. **Not verified in game:** live Forever build 16001 visual behavior across 1080p, 1440p, and 4K UI scales.
- The raid view, the overrides and the filters are saved in `TigerQuartermasterDB.ui` only. No new message goes to the raid.

## Buff coverage on the Groups page (not verified in game)

- `UnitBuff("raidN", i)` or `C_UnitAuras.GetAuraDataByIndex("raidN", i, "HELPFUL")` for the buffs of a raid member, read through `Client.unit_buffs`. **Not verified in game:** that the client gives the buffs of every raid member, also out of range.
- The aura names in `RaidTools.BUFFS`. The research of 2026-12-05 (`warcraftforever.games`, beta build 1.60.1.70205) gives the spell names, not the aura names. The totem aura names (for example `Strength of Earth`, `Grace of Air`, `Windwall`) and `Blood Pact` are guesses; the table lists the long and the short name for each. The new Paladin spells `Salvation` and `Mass Salvation` are from the Blizzard Paladin deep dive. **Not verified in game:** the exact aura names.
- Texture methods `SetTexCoord`, `SetDesaturated` and `SetAlpha` on an icon, and the icons `Interface\Icons\<name>` of `RaidTools.BUFFS`. The icon of Salvation (`Spell_Holy_GreaterBlessingofSalvation`) is a guess.

## Fight recap: live reads and the full log (not verified in game)

The Recap tab reads the raid during a pull and, after a reload, reads a saved combat log breakdown. Nothing here is checked in the real client.

- `UnitHealth` and `UnitHealthMax` for each `raidN` unit, at most every 0.5 s (`Client.unit_health_pct`). The addon keeps the last 5 s of samples for each player, at most 12. A death gets a cause from them: `burst`, `low` or `drop`. **Not verified in game:** that this client gives the health of every raid member each half second, and that a dead unit reads 0.
- `C_UnitAuras.GetAuraDataByIndex(unit, i, "HARMFUL")`, else `UnitDebuff(unit, i)` (`Client.unit_debuffs`). Only players below 100% health are read. **Not verified in game:** that the client gives the harmful auras of raid members.
- `UnitCastingInfo` and `UnitChannelInfo` on `boss1`, else on the unit that gives the boss health (`Client.boss_cast`). The cast is saved only when a boss unit was read. **Not verified in game:** that `boss1` exists in this client.
- The own survival check at a death: `C_Spell.GetSpellInfo(name)` and `C_Spell.GetSpellCooldown(id)` for the personal defensives of the class (`RaidTools.SURVIVAL_SPELLS`), `GetItemCount(name)` for a Healthstone or a Major Healing Potion, and the use time from `UNIT_SPELLCAST_SUCCEEDED` (cooldown of 120 s). The spell and item names are guesses. The check is true when one is ready, false when the player has some and none is ready, and nothing when the player has none. The check is sent as a last field of the death report `R1`. An addon shows it on every row only to a raid lead, and to a raider on the own row only. This is a rule of the interface: a message in the raid channel reaches every addon.
- `TigerQuartermasterRecapData` (file `RecapData.lua`): a global that a tool fills from the combat log. The game reads it at login or reload only. The addon matches one entry to a saved pull by the encounter key, a start time less than 15 s from the saved one, and a death of the first-death player less than 3 s from that death in the pull. It shows nothing from an entry that does not match.
- **Explicit reload.** The button **Reload for full log** calls `ReloadUI` (through `Client.reload_ui`) after one click of the player. It shows only out of combat and outside a live pull, and the click is refused in combat. Before the call, the addon saves the pull that shows (`ui.recap_reopen`, with the time). After the reload, within 10 minutes and out of combat, the Recap opens at that pull. The addon never reloads by itself.

## Class and talent specs (not verified in game)

`Talents.lua` and `Client.read_talents` read the class and the talent points of the player, for the bot (`SYNC.md`, "Character talents"). The sources are the Classic Era files of the mirror pinned at `4192ac60067fc55566182291bc67c85dd9b6794d`. **Nothing here is verified in game.** The addon asks each function in turn and keeps what the first working one gives.

- `UnitClass("player")` gives the class file token (already in use for loot rules).
- Group count: global `GetNumTalentGroups(isInspect, isPet)` and group in use: `C_SpecializationInfo.GetActiveSpecGroup(isInspect, isPet)`, with the global `GetActiveTalentGroup` as the older name ([Blizzard_TalentUI.lua](https://github.com/Gethe/wow-ui-source/blob/4192ac60067fc55566182291bc67c85dd9b6794d/Interface/AddOns/Blizzard_TalentUI/Classic/Blizzard_TalentUI.lua), lines 202-203 and 306; [Deprecated_Specialization_Vanilla.lua](https://github.com/Gethe/wow-ui-source/blob/4192ac60067fc55566182291bc67c85dd9b6794d/Interface/AddOns/Blizzard_DeprecatedSpecialization/Deprecated_Specialization_Vanilla.lua)). Without these the addon records one group, group 1.
- Tab count: `GetNumTalentTabs(isInspect, isPet)` ([Blizzard_TalentUI.lua](https://github.com/Gethe/wow-ui-source/blob/4192ac60067fc55566182291bc67c85dd9b6794d/Interface/AddOns/Blizzard_TalentUI/Classic/Blizzard_TalentUI.lua), line 515). Without it the addon reads 3 tabs.
- Tab name and points: `C_SpecializationInfo.GetSpecializationInfo(tab, false, false, nil, nil, group)` returns `specId, name, description, icon, role, primaryStat, pointsSpent, background, previewPointsSpent, isUnlocked` ([SpecializationInfoDocumentation.lua](https://github.com/Gethe/wow-ui-source/blob/4192ac60067fc55566182291bc67c85dd9b6794d/Interface/AddOns/Blizzard_APIDocumentationGenerated/SpecializationInfoDocumentation.lua); used in [TalentFrameBase_Shared.lua](https://github.com/Gethe/wow-ui-source/blob/4192ac60067fc55566182291bc67c85dd9b6794d/Interface/AddOns/Blizzard_FrameXML/Classic/TalentFrameBase_Shared.lua), line 262). The global `GetTalentTabInfo(tab, false, false, group)` is the older form. The deprecation shim returns `specId, name, description, icon, pointsSpent, ...`, and the Classic Era original returned `name, icon, pointsSpent, fileName`. The addon tells them apart by the type of the first value (a number or a string). **Not verified in game:** which one this client has, and that `pointsSpent` is the saved points and not the preview points.
- Events: `PLAYER_TALENT_UPDATE` and `ACTIVE_TALENT_GROUP_CHANGED` are registered by the pinned talent window. `CHARACTER_POINTS_CHANGED` is the older name of a points change, and the pinned files do not use it. The addon registers each event with `pcall`, so a name that this client does not know turns off only that trigger. The addon also reads at login and at each world entry.
- A client where `loadDeprecationFallbacks` is off has no `GetTalentTabInfo` and no `GetActiveTalentGroup`. The addon then uses `C_SpecializationInfo` only. With none of the functions it saves nothing and `/qm diag` shows `talents=false`.

## Worn gear for the bot (not verified in game)

`Gear.lua` saves the worn items of the player, for the bot (`SYNC.md`, "Character gear"). It reads the same values as the Gear check window: `Client.read_gear` (`GetInventoryItemLink("player", slot)`, `GetItemInfo`, `GetItemInfoInstant`, and the tooltip line "Enchanted: ..."). `read_gear` now also calls `GetInventoryItemID("player", slot)` for a slot with no link, so that a worn item that is still loading is not read as an empty slot. It adds two events: `PLAYER_EQUIPMENT_CHANGED`, which the game fires when a worn item changes, and `UNIT_INVENTORY_CHANGED` for the player, for an enchant on an item that stays worn. **Not verified in game:** that the client fires the first for each swap and one of them for a new enchant, and that item data is loaded at login. The addon does not depend on either: an item that has not loaded gives an incomplete scan, which the addon does not save, and it reads again after five seconds. A call that fails gives an unreadable slot, not an empty one.

## Companion and Desk APIs for Forever 16001

The Lua test client checks these calls. A live Forever client must still
confirm each result and the combat restrictions.

- **Mail.** Read the sender and C.O.D. amount from results 3 and 6 of
  `GetInboxHeaderInfo(i)` for each item in `GetInboxNumItems()`. Compare
  the full name and realm with the confirmed roster. For attachments,
  `GetSendMailItem(i)` can give name, item ID, texture, count and quality.
  With the older four results, read the ID from `GetSendMailItemLink(i)`
  and the count from result 3. Check both forms with a stack. Verify that
  `SendMailCODButton`, `SetSendMailCOD` and `GetSendMailCOD` clear the charge
  before the addon fills `SendMailNameEditBox` and `SendMailSubjectEditBox`.
  The player sends the draft.
- **Lockouts.** Call `RequestRaidInfo()`. After `UPDATE_INSTANCE_INFO`,
  read `GetNumSavedInstances()`. Check the name, ID, reset seconds, locked
  flag, size and boss count in results 1, 2, 3, 5, 9 and 11 of
  `GetSavedInstanceInfo(i)`. Check the boss name and kill flag in results
  1 and 3 of `GetSavedInstanceEncounterInfo(i, j)`.
- **Bags and bank.** Check `C_Container.GetContainerNumSlots` and
  `GetContainerItemInfo` for bags 0 to 4 and bank containers -1 and 5 to 11.
  Read `itemID` and `stackCount` from the table. With the older global
  functions, use `GetContainerItemID` and the second item info result.
  Open the bank before the bank check.
- **Tooltips.** Check `TooltipDataProcessor.AddTooltipPostCall` with
  `Enum.TooltipDataType.Item` and `data.id`. On older clients, check the
  `GameTooltip` hook for `OnTooltipSetItem` and the link from `GetItem()`.
  Confirm that a restricted ID adds no loot history.
- **Summons.** Outside `InCombatLockdown()`, create a
  `SecureActionButtonTemplate` on `UIParent`. Set `type` to `target` and
  `unit` to the roster token, for example `raid2`. Check that
  `RegisterStateDriver` hides the button in combat. Move and scale the
  hub, scroll the list and change raid groups. Check the target after
  each change. Without secure support, copy `/target Name`. Closeout
  copies `/logout`. The player enters the command in chat.

## Guild Bank vault and flight-path APIs (verified in game on Forever 16001)

Live WoW Forever `16001` inspection confirmed these APIs and registerable events:

- **Guild Bank vault.** `C_GuildBank.IsGuildBankEnabled()` returns `true`.
  `GetNumGuildBankTabs()`, `GetGuildBankTabInfo(tab)` (returning `name, icon, isViewable, canDeposit`),
  `GetGuildBankItemInfo(tab, slot)` (returning `texture, itemCount, locked, isFiltered`),
  `GetGuildBankItemLink(tab, slot)`, and `QueryGuildBankTab(tab)` are present.
  `MAX_GUILDBANK_SLOTS_PER_TAB` is `nil`, so `Client.guild_bank_counts` defaults to `98`
  (`api.MAX_GUILDBANK_SLOTS_PER_TAB or 98`).
- **Flight paths.** `UnitOnTaxi("player")` exists as a function and returns a boolean.
- **Verified registerable events.** `pcall(frame.RegisterEvent, ...)` succeeded for
  `GUILDBANKFRAME_OPENED`, `GUILDBANKBAGSLOTS_CHANGED`, `GUILDBANK_UPDATE_TABS`,
  `PLAYER_INTERACTION_MANAGER_FRAME_SHOW` (`Enum.PlayerInteractionType.GuildBanker == 10`),
  `PLAYER_CONTROL_LOST`, `PLAYER_CONTROL_GAINED`, and `TAXIMAP_CLOSED`.
