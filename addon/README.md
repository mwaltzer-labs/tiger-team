# Tiger Team

Tiger Team is one addon for all Tiger Team raiders and officers. It is the guild hub for WoW Forever: live in-raid loot claims, guild craft search, officer records, settings, and the guide. The folder and SavedVariables keep the TigerQuartermaster names for compatibility.

Queue changes in Events and Work Orders. Select **Reload and send** once to send them together.
Leave combat, the raid and the instance first. Leaving does not start a reload.

> **Status.** Untested in the real game. Host tests use a Lua 5.1 API mock. Real WoW Forever loading, fonts, layout, events, master loot delivery, and SavedVariables writes need an in-game run.

Use `/qm qa start` and `/qm qa stop` to check frame delays and total Lua memory on your PC. Only `/qm qa share` lets new error reports include counts from the run. Use `/qm qa reset` to remove saved counts before the next upload.

## Raid records

The officer uploader sends character names and available levels from a complete
guild roster scan. A level belongs to that scan. It can change after the raid.

Raid leads and the GM can ask the bot in the officers channel or in a direct
message who raided on a given date. The record includes players who came
late or left early. A signup alone cannot confirm that someone played.
If the record is incomplete, check the raid log before you correct it.

## Guild calendar

The **Calendar** page lists the upcoming guild events (raids, dungeon runs, battleground runs, guild events) with the roster of each role and the waiting list. You can sign up, withdraw, say that you are away, and, with the right to do it, make, change, move and cancel an event. The rules are those of Discord and the website. The page needs the Tiger installer: it writes `CalendarData.lua`, and it sends your change after the reload that the addon asks for. The game reads new data at login or reload. See `SYNC.md`, "Guild calendar in the member installer".

## Three modes in one addon

The addon picks its mode from your in-game role and whether `Data.lua` is present.

- **Raider mode.** No `Data.lua` is installed, and you are not the master looter. The addon opens a claim popup on boss drops, sends your clicks privately to the loot writer's addon only (never to chat or the raid channel), and writes zero outbox events.
- **Stand-in officer mode.** `Data.lua` is installed by the officer uploader, and another player is the master looter. The addon follows live awards, stays ready to take over loot if the master looter leaves, and still opens the raider claim popup for your own clicks.
- **Loot master mode.** `Data.lua` is installed and you are the master looter (or the raid leader when no master looter is set). The addon opens a 30-second claim window on boss drops, collects claims, decides each item in saved order, and gives items with one click.

## Install

### Raiders

1. Download the raider installer from the guild site (guild Discord login required).
2. Run the installer. It puts `TigerQuartermaster` in your Forever client `Interface/AddOns/` folder with placeholder `Data.lua` and `CraftsData.lua` files.
3. Enable **Tiger Team** in the game AddOns list.
4. When the addon finds a newer version, it shows a one-time popup outside combat and loot windows, and prints one chat line with both versions and the update address.

### Officers and loot masters

1. Download the officer uploader from `https://tigerteam.gg/officers/addon`, open it, and click **Link this PC**.
2. The uploader installs and updates the addon by itself. It writes schema 3 `Data.lua` before each raid and uploads `TigerQuartermasterDB` after you log out.

### Manual install

1. Extract the downloaded `TigerQuartermaster-<version>.zip`.
2. Copy the `TigerQuartermaster` folder into your Forever client `Interface/AddOns/` folder.
3. Make sure the path ends in `Interface/AddOns/TigerQuartermaster/TigerQuartermaster.toc`.
4. Enable **Tiger Team** in the game AddOns list.

Without a synced `Data.lua`, a loot master sees **Not synced yet. Saves events locally.** while the addon still records raid attendance and observed loot.

## Raider claim flow

1. **Boss loot opens.** The loot master's addon sends the boss drops over `TigerQM`.
2. **Check the drops.** Everyone sees the items up for rolls from this boss. Items your class cannot equip have no buttons. The addon sends a silent pass with reason `unusable`. Tokens and items with unknown requirements keep their buttons.
3. **Choose Need, Offspec, or Pass.** You have up to 30 seconds. No answer counts as **Pass**. Only the loot master's addon receives your choice.
4. **Change your choice** until the timer ends or the loot master closes claims. The window stays open in combat. Press Escape or select **Hide** at any time. The timer continues. Use `/qm` or the minimap button to reopen it. Point to an item to see your gear. Hold Shift to compare.
5. **Check the results.** The same window shows each winner, even if you could not roll on any item. The next boss replaces this list.

## Loot master flow

1. **Before the raid.** Do nothing in game. The uploader writes schema 3 `Data.lua` with guild characters, ledgers, and the prized list.
2. **During the raid.** Attendance runs by itself. The addon records the raid group on roster changes, every 5 minutes, and before each decision. Only online minutes inside the scheduled raid window count toward attendance. Attendance minutes stop at the scheduled raid end, while overtime loot after the scheduled end uses normal rules and normal credit.
3. **Collecting claims.** Open the boss corpse. Only raid-rank mains who were in the raid group when the boss died can claim that boss's loot. A player who joins after the kill cannot claim loot from that boss. Guest claims are excluded with `Guest cannot claim.` and never block members or win unclaimed items. The window opens in collecting state with a 30-second countdown, live `(N Need, M Offspec)` counts, a **Waiting for N answers** counter (offline members are not counted), and an inline **Your claim** strip for your own character.
4. **Proxy claims.** If a raider disconnects or cannot answer, click **Proxy claim**. If there is more than one item, click **Proxy here** on the item. Enter the player’s choice (`source = "lm_proxy"`). Proxy claims work only inside the 30-second window so claims stay blind.
5. **Close and decide.** Claims close after 30 seconds. They close earlier if all eligible online raiders have the addon and answer for each item. The addon writes one `claims` event per item and decides winners in deterministic batch order.
6. **Two copies of an item.** When two copies of a single-slot item drop in one batch, the copy 1 winner is excluded from copy 2 with `already won copy in batch`. For multi-slot items (rings, trinkets, and one-handed weapons), a copy 1 winner keeps their copy 2 claim only if they clicked **Need** on both copies. An **Offspec** claim on copy 2 is dropped after a win (`already won copy in batch`) and never blocks other players or the drop. Copy 3 excludes the two prior winners.
7. **Leavers, offline winners, and pending deliveries.** If a winner leaves the raid group before delivery, the item moves to the next valid claimant with no credit change for the player who left. A disconnected winner who stays in the raid group keeps the win while **Give** stays disabled with **Wait for the winner to reconnect.** If an offline winner does not reconnect before the raid ends, click **Raid ended: reassign** or run `/qm endraid` to move the item to the next valid claimant with no credit change. A pending delivery does not stop the next boss: only decisions on the same ledger that share a claimant with the pending item wait.
8. **Factual pass or give the item.** After close, only a factual pass before delivery is allowed (for example, the player already owns the item or it breaks a set bonus). **Need** cannot change to **Offspec** after close. Click **Details** to see claimants, exclusion reasons, and standings, or click an eligible name to pass or undo a pass. Check the recipient. Click **Give** once to send master loot. Delivery records `given` only after the loot slot clears, a loot chat message arrives, or a trade completes.
9. **No valid claims.** If nobody has a valid claim, the window shows **Unclaimed**. Use **Give to player** to record a completed trade.
10. **After the raid.** Log out as normal. The uploader sends the frozen outbox events to the bot. The addon keeps every outbox event until your install acknowledges it and for 30 days after that. Only then does the addon prune it.
11. **Officer records (read-only).** If `Data.lua` includes an optional `records` table from D1 (incidents, bench marks, and corrections), the header shows **Records (N)**. Click **Records (N)** or run `/qm records` to view them read-only. When `records` is absent or empty, the button stays hidden.

## Stand-in loot master

Several officers can install the addon and uploader ahead of time.

- **Single active writer.** Only the authorized writer sends `O`, `C`, `A`, and `G` on `TigerQM`. Follower and raider addons ignore messages from other senders.
- **Take over loot.** If the loot master is not in the raid or goes offline, an officer who is online in the raid group gets one **Take over loot** button. One click writes and broadcasts a `handoff` event and makes that officer the writer. Raiders accept `C` from the new writer after a valid handoff. An in-game master looter change to an officer also records a `handoff` event.

## Commands

| Command | Action |
| --- | --- |
| `/qm`, `/tigerqm`, `/tigerteam` | Open or close the main window, or reopen a hidden claim. Use `/tt` if it is free. Disable it in **Settings > General**. |
| `/qm loot` | Open the Loot panel. |
| `/qm catalog`, `/qm closeout`, `/qm simulator` | Open the Catalog, Closeout (officers), or Simulator hub tab. |
| `/qm passport`, `/qm coach`, `/qm directory` | Open Passport, Coach, or Directory in the hub. |
| `/qm duties`, `/qm summons`, `/qm bench`, `/qm autopsy`, `/qm survival` | Open the folded Raid Tools tab (Bench is for officers and raid leads). |
| `/qm professions`, `/qm profs`, `/qm crafts` | Open guild professions. Add words to search recipes, items, categories, professions, or crafters. |
| `/qm market`, `/qm bank`, `/qm stock`, `/qm lockouts`, `/qm bounties` | Open the folded Guild tab in Professions or Events. |
| `/qm desk` | Open Overview, Me in the hub. |
| `/qm settings` | Set window and minimap preferences. Open the demos, raid tests, and diagnostics. |
| `/qm records` | Open the read-only officer records view when `Data.lua` includes records. |
| `/qm demo` | Open loot master demo mode with simulated raider claims, a no-addon player, proxy claims, passes, and one-click give. Real SavedVariables do not change. |
| `/qm demo raider` | Try a roll on sample loot. After 30 seconds, the window shows a simulated winner for each drop. The demo sends no claims and saves no awards. |
| `/qm test`, `/qm test stop` | Collect real raid claims on sample items. The Give button simulates delivery. |
| `/qm practice [on\|off]` | Collect real raid claims on green or better drops for this login. The Give button delivers real items. |
| `/qm endraid` | Reassign pending items whose winners did not reconnect before the raid ended. |
| `/qm diag` | Print one safe status line with client build, API flags, role, outbox count, and last error. |
| `/qm reset` | Clear local SavedVariables (`TigerQuartermasterDB`) if a save has an unknown schema. |

The active loot master can run the dry run and practice loot without a scheduled raid or synced data. These modes keep the writer's loot and ledger changes in memory.

## Raid Tools

Raid Tools are in the RAID part of the hub sidebar: **Strategy**, **Checks**,
**Groups** (raid members can read the totem plan), and **Recap**. On-screen
frames are the Strategy window, the Lead bar (raid leads and assistants), Timers,
Cooldown bars, Raider claim, Loot master, Standings and Chain offer.

The hub opens to the page that you used last. The first time, it opens Raid Tools (Overview).
When loot is open, it opens Loot. The Loot page lists the awards of tonight, newest first. Before
the first award, it shows a short empty state with two buttons: **Open Raid Tools** and
**Open Professions**.

The hub keeps its size when you change pages. Use the minus and plus buttons in **Settings > General** to
change the window scale in 5% steps. Right-click the percentage to fit your screen. The hub
remembers your choice after a reload. The limit is 200% or the size that fits your screen.
Use **Raid windows** on the same page to select a scale from 80% to 160%.

A lead or assistant can share totems and set roles in **Groups**. A returning
Shaman requests the shared plan. A reload keeps the shared plan and unsent
edits separate for up to 12 hours in the same raid. In the Strategy editor,
Shift-click an item or spell to insert its name. A check line keeps its ID.

**Move** in the Raid Tools tabs closes the hub and starts edit mode. A grid, a name plate on each
frame, and a **Done** control show above everything. The Lead bar and the other frames show also
outside a raid, so you can place them. Press **Done** to lock them again.

To move one raid window outside combat, click its lock. Drag the window,
then click the lock again. On **Raid cooldowns**, use the gear to choose spells. Unlock the
window to show the grip in the lower right corner. Drag the grip to resize the window or
right-click it to restore the default size.

The Lead bar starts at the top of the screen, below the minimap area, and it draws above the action
bars. A bar that you moved stays where you put it. **Move** puts it back with the other frames.

The Strategy window on your screen defaults to a dark background at 75 % with a crisp drop shadow (and a thin text outline below 75 %). Move the
mouse over it: a chip shows the lines that the window shows (**All lines**, **My lines**, **Tank
lines**, **Healer lines**), with **Edit** for a raid lead or assistant (it opens the editor in the hub),
the gear, and a close control. With a filter on, the chip stays, and the last row says how many lines are
hidden. The filter works in combat. Press the gear to set the background opacity (0 to 100 %; 0 is text
only), the text size (10 to 20), and the font (four game fonts, and the fonts of LibSharedMedia when it
is loaded). The header, the summary and all lines use the one font that you choose. Close the settings with
the close control, with a click outside the panel, or hide the window. To move the window or change its
size, press **Move** in the hub (or type `/qm unlock`): every frame moves together, and the window shows
**Done**. Drag the grip in the bottom right corner to change the size; the grip also shows when you point at
the window. Settings, Raid Tools has the same three look settings. The settings are saved in
`TigerQuartermasterDB.ui`: `last_page`, `raid_view`, `role_overrides`, and in `strategy_frame`: `filter`,
`bg`, `font_px`, `font_face`, and the size. An old save with `mine = true` becomes the filter **My lines**.

Each raid member has a role (tank, healer or DPS): the override of the lead, the main tank, the role set
in the game, the guild roster, or the class. A lead sets a role with one click on the role icon in **Groups**;
the raid receives the choice and keeps it for 18 hours. The role icons need game files that
are not verified yet; with no file, the letters `T`, `H` and `D` show. **Groups** also shows the buffs: a row of
raid buffs and Paladin buffs under the boxes (bright = up, dim with an outline = a player here can give it, gray = nobody
here can), and small icons on each group box for the party buffs that this group gets. The icons follow a move of a
player. The aura names are not verified in game (`API-EVIDENCE.md`). The **Overview** page has four views:
**Raid** (for a lead), **Tanks**, **Healers** and **Me**. The page opens on the view of your role, and a click
on another chip saves your choice. In **Checks**, a raider sees **My readiness** and the own lines of the
shown boss. A lead can choose the boss at the top right of **Checks** or use **Send to the raid** in
**Strategy**. Manual pull checks and checks that start with a ready check use that shared boss.
**Open on my screen** leaves the shared boss unchanged. With no boss selected, the check covers
durability only. Run a new check after you change bosses.

In the strategy editor, a tool bar adds a phase, a line, a cooldown or a check line, and moves or deletes the
line of the cursor. `/` at the start of a line also inserts only the start of the line, for example
`CD: `. The hint under the box shows the order of the parts, for example
`when | player | ability | note`.

The pull check has one view. With the hub open, the table of the Checks page is the view. With the
hub closed, a small window shows the check and the result (`Done, 5/7 ready`), and it closes by itself
a few seconds later. While a check runs, **Run pull check** is off and its tooltip says how many
seconds remain.

A raid leader or an assistant can press **Edit** in Strategy to change the plan of a boss as
text. **Save** shows the edit to every raider with the addon at once, marked `Edited in raid by
<name>, not confirmed`. The bot then makes a new draft in #raid-strategies, and a raid lead presses
Confirm there. Type a `|` sign as usual: the game doubles it in the box, and the addon reads it back.
The **?** button next to the title shows the format. Type `{` for a raid marker, `@` for a player, or
`/` at the start of a line for a line type: a list shows under the cursor. Use Up and Down, then Tab or
Enter, or click. Escape closes the list only. The demo (`/qm demo`) lets you try the editor with no message sent.

Each module has a switch in Settings, Raid Tools. A module that is off shows
nothing and ignores its raid messages. Run `/qm modules` to see the switches, or
`/qm modules <name> on` and `/qm modules <name> off`. A change in combat waits
until combat ends.

| Command | What it does |
| --- | --- |
| `/qm strategy`, `/qm strategy <boss>` | Show or hide the Strategy window, or open one boss. |
| `/qm pull`, `/qm pull 15`, `/qm pull stop` | Start or stop the raid pull countdown (raid lead or assistant). |
| `/qm break 5`, `/qm break stop` | Start or stop a raid break timer, 1 to 30 minutes. |
| `/qm timer 1:30 Buff up` | Start a raid timer. `/qm timer me 45 Soulstone` is for you only. |
| `/qm stop` | Stop all raid timers. |
| `/qm pullcheck`, `/qm gearcheck`, `/qm addoncheck` | Run a check for the raid (leads), and open Checks. |
| `/qm lastpull on`, `/qm lastpull off` | Show or hide the notice after each pull. It is on for raid leads by default. |
| `/qm unlock`, `/qm lock` | Move mode for every frame (the Strategy window shows **Done**), then lock them. |
| `/qm frames reset` | Reset all floating window positions outside combat. |

**Recap** also saves what a raid lead needs between pulls: boss health at the wipe and the best
wipe of each boss, the deaths of everyone, who was not ready at the pull, healer mana,
the players that the boss attacked after the tank, raid cooldowns used against ready, the kill time
against the best kill, and the time left before enrage. A lead gets a short summary in the chat frame
after each pull. Scroll the pull detail with the mouse wheel. The game gives no enrage time, so write it
in the strategy, for example `Enrage 10:00` or `Berserk at 8:30` in the summary, a phase line, or the
`when` of a cooldown. See `SYNC.md`, "Fight recap: live data
of a pull".

The pull detail starts with a summary. The raid view shows early deaths and then the breakdown. Early deaths have two lines: the cause (for example `burst 92% > 0% in 0.5 s`), the harmful auras, the boss cast and the boss health. After the raid fell, later deaths are dim. When the combat log was on, **Reload for full log** (out of combat) loads the full breakdown from `RecapData.lua`: the spell and amount of each death with a trail you can open, and the sections VS BEST PULL, DAMAGE TAKEN, STOPS, HEAVIEST HITS, HEALING and DAMAGE. **Edit strategy** (leads) or **Open strategy** opens the strategy of that boss. In Settings, **Show the last pull after a wipe or kill** is the switch for `/qm lastpull`.

This client gives addons no combat log. Each addon reports its own casts,
cooldowns, and deaths, so a raider without the addon shows as `Ready?` in the
Cooldown bars and is missing in the recap. Raid markers use the game's secure
buttons, so they also work in combat.

### Preview

Run `/qm demo` (or `/qm demo on`). The Lead bar, Cooldown bars, and sample strategies show at once.
Pick a boss in the Lead bar, press **Pull 10**, and watch the fight timer. Open **Checks** to run a pull check, a gear check, or an addon check
with made-up answers. Open **Groups** and **Recap** to see sample data. The demo
sends no raid message. Select **Exit demo**, or run `/qm demo` again or `/qm demo off`, to return to
your normal data.

## Local build and checks

Run from the repository root:

```sh
nix develop .#addon -c bash addon/check.sh
nix develop .#addon -c sh addon/package.sh /tmp/qm-pkg
nix build .#downloads
```

Source installs and the ZIP from `addon/package.sh` keep update announcements off.
The download build (`nix build .#downloads`) enables announcements for release packages and builds the addon ZIP, uploader and installer binaries, and `manifest.json`.

All game API calls live in `ClientAdapter.lua` and are guarded. If a Forever client lacks one API, only that feature turns off and `/qm diag` shows it as `false`.

## Untested in game

The following items are not verified on a live WoW Forever client yet:

- Addon discovery and loading under Interface `16001` (`camelot`).
- Visual layout, the addon font and client font metrics, tooltips, claim retry control, and dragging at 1080p and 1440p.
- Live `LOOT_OPENED`, `GiveMasterLoot`, `GetMasterLootCandidate`, `CHAT_MSG_LOOT`, `GET_ITEM_INFO_RECEIVED`, combat events, trade events, `GetLootSourceInfo`, and `C_ChatInfo.SendAddonMessage` behavior.
- Real SavedVariables writes on logout.
- The role icons: the files `UI-LFG-ICON-PORTRAITROLES` and `UI-LFG-ICON-ROLES`, their coordinates, and whether `GetTexture()` gives nil for a missing file. The layout of the cards and the strategy window header at different UI scales.
- The crossed lines of the close controls (`CreateLine`). Without them, the controls show a text sign.

## Rebuild the crest texture

To rebuild the crest texture from `addon/source/hero-crest.png`, use ImageMagick. The second and third steps remove the small specks around the claws:

```sh
magick hero-crest.png -colorspace gray -level 3%,35% mask.png
magick mask.png -threshold 20% -define connected-components:area-threshold=3000 -define connected-components:mean-color=true -connected-components 8 keep.png
magick mask.png keep.png -compose multiply -composite mask2.png
magick hero-crest.png mask2.png -alpha off -compose CopyOpacity -composite full.png
magick full.png -trim +repage -resize 60x60 -background none -gravity center -extent 64x64 c64.png
magick c64.png -define tga:image-origin=TopLeft -compress none crest.tga
```

## Find and share crafts

Open each profession window once. The addon reads your rank and learned recipes.
A filtered or loading window can leave the previous complete scan in place.
Use `/qm professions` (or `/qm profs`, `/qm crafts`) or select **Professions** in the sidebar. The
panel has a live search box with a Clear button, searchable **Profession**,
**Category**, and **Sort** dropdowns, an **Online** filter, and a **Recipes** /
**Crafters** toggle. The left list shows deduplicated recipes with item icons,
quality colors, hover tooltips, and crafter counts (or each guild crafter once
in **Crafters** mode). Selecting a recipe shows its details and who can craft it
(online guildies first); selecting a crafter shows all of their professions and
known recipes. **Syncing guild crafts** means more results can arrive.

The member installer starts at login. Log out of WoW or reload the interface
to save your scans. The watcher sends your shared crafts and withdrawals to
the guild database. Ask the Discord bot who can craft an item. After the
watcher downloads `CraftsData.lua`, log in or reload to use the new data in
game. The officer relay still shares scans for members without the watcher.

Sharing is on by default for each character. Turn off **Share crafts with
guild** in `/qm settings` to keep your scans private. Save again to send a
withdrawal for your previously shared scans. Your private search still works.
Other members receive withdrawals on a later sync. The officer uploader can
retain earlier observations in its local archive. The member watcher keeps no
raw archive.

Run `qm-installer status` to check the watcher. Run `qm-installer stop` to
stop it and remove startup at login. Run `qm-installer forget` to revoke the
key and remove the installer files. If installer 0.3.0 updated itself, open
**Update Tiger Team addon** again to start the watcher. See the [installer
commands](../tools/qm-uploader/README.md#raider-installer).
