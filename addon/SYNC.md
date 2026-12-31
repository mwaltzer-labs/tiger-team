# Quartermaster sync contract

This file is the one source for the data that moves between the addon, the
uploader and the bot. Change it first when a field changes.

## Who does what

- **Addon** (`addon/TigerQuartermaster/`). Every raider
  installs the same addon. It has three modes:
  - **Raider mode.** `Data.lua` is the placeholder, or the player is not the
    raid leader or the master looter. The addon writes no attendance outbox.
    It opens only for a live claim window or for `/qm`.
  - **Stand-in officer mode.** `Data.lua` is valid and another player is the
    loot master. The addon shows the raider popup, follows `award` and
    `given`, and shows **Take over loot** when the loot master is gone.
  - **Loot master mode.** The active loot master: the master looter, the raid
    leader when no master looter is set, or the officer after **Take over
    loot**. It records raid group snapshots, the items that drop, the claims
    and who receives the items. It cannot use the network.
- **Uploader** (`tools/qm-uploader/`). Only officers run it. A small app on
  the officer's PC. After a one-time link, it needs no action. It watches the
  addon's SavedVariables file. When the file changes (logout or UI reload), it
  posts the new outbox events, then downloads the state and writes `Data.lua`
  into the addon folder.
- **Installer** (`qm-installer`, from the same Go code as the uploader). A
  raider runs it once to install the addon and start the craft watcher.
  A shortcut checks for updates on demand. The watcher writes `CraftsData.lua`
  and sends class and talent points only for confirmed Tiger Team characters
  (see "Character talents").
- **Bot** (`apps/bot`, D1). It owns all decisions. A sync only stores the
  events as evidence. A settlement job then replays each award with the
  published rule and makes the official ledger change. Discord keeps records
  and answers questions only: it opens no drop, takes no claim and confirms no
  delivery. The addon runs all live loot.

## The loot master flow

Raiders do not type, use Discord or chat during the raid.

1. Before the raid, members set their main spec and raid role in Discord. The
   approved spec and role lock at the raid's planned start. The uploader of
   each officer already wrote `Data.lua` with the characters, the ledgers and
   the prized list.
2. During the raid, attendance needs no action.
3. A boss dies. The loot master opens the loot. The addon finds the eligible
   items (quality 4 (epic) and up, and items on the prized list), sorts them
   in the saved batch order, writes `loot_seen`, and sends `O` (see "Raid
   addon messages"). This opens one claim window of 30 seconds for the full
   batch.
4. Each raider sees all items in the batch. Only usable items have **Need**,
   **Offspec** and **Pass** buttons. For each unusable item, the addon sends
   `pass` with reason `unusable`. Other raiders cannot see the choices.
   Raiders can change their choices until claims close. No answer counts as
   **Pass**. The window shows the results for this batch as awards arrive,
   even if the raider could not roll on any item.
5. The loot master's window shows `Collecting claims (19s)`, the number of
   answers that it waits for, and the live counts. **Give** is off. The loot
   master claims in the same window when the item is usable for them. A raid
   member who has no addon (no `P` message) counts as **Pass**; the loot
   master can set **Need** or **Offspec** for that player with one click
   (`source = "lm_proxy"`). The same is true for a raid member who
   disconnected: the claim sent before the disconnect counts, and the loot
   master can set one with `lm_proxy`.
6. The window closes at the end of the 30 seconds, or earlier if each eligible
   online raider has the addon and answered for each item. The addon sends `C`, freezes the claims, and writes one
   `claims` event for each item. It applies the published rule (groups,
   ledgers, credit, turns, saved order for several items) to item 1, writes
   the `award`, and shows the recipient beside **Give**.
7. The loot master gives the item. When the winner is disconnected, the award
   waits until the winner is back; the addon does not decide again or give
   the item to another player because of a disconnect. The addon sees the
   trade or loot award to the winner, records `given`, updates its local copy of the ledgers, applies
   "Two copies of an item", and decides the next item of the batch from its
   locked claims. There is no second wait.
8. After the raid, log out. The uploader sends the saved events. When the
   settlement checks are due, the bot checks each award
   again with the same rule and the `claims` event, and makes the official
   ledger changes.

Discord has no claim card and no claim window. Officers use Discord to
record corrections and incidents after the raid (see "Settlement").

## Stand-in loot master

Several officers can install the addon and the uploader ahead of time. Each
PC has its own `install_id` and token. Each uploader downloads the same state,
so a stand-in starts the night with current ledgers.

- **Whole raid.** The stand-in runs loot as normal. Nothing else changes.
- **Hand-over in the raid.** The addon of the active loot master sends each
  `award` and `given` to the other Tiger Team addons in the raid group with an
  addon message (prefix `TigerQM`, raid channel only). A stand-in addon keeps
  these in a local list, so its ledger copy stays current. It moves its next
  `order` past the highest `order` it knows. The loot master is the group's
  master looter, or the raid leader when no master looter is set. Only that
  player's addon decides and writes awards. Other addons only show them.
- **Take over loot.** A stand-in officer selects **Take over loot** and confirms the transfer. The addon
  writes a `handoff` event and sends the hand-over to the other addons. From
  that time on, the stand-in's addon is the raid's writer. The addon also
  writes a `handoff` when the game makes that officer the master looter. The
  bot books only the writer's awards and deliveries (see "The writer").
- **Same item twice.** `slot_key` is the identity of an item. The bot merges
  the events of all PCs before it settles, so the upload order of the PCs does
  not matter. See "Settlement".

## Raid practice

The active master looter runs practice. The raid leader can run it when no
master looter is set. `/qm test` opens sample items and simulates delivery.
`/qm practice` opens real loot of quality 2 or higher and can give real items.
Both use the existing `TQM2` presence, open, private claim, and close messages.
For both modes, the writer adds `|practice` to the open message. This tells
raiders that no results will follow. Live opens keep the original format.
The writer keeps practice decisions and deliveries in memory. The writer
sends no award, given, or handoff messages for these runs.

## Version message

The addon tells other players its version, so an old addon can learn that an
update exists. This message is not part of the raid wire protocol below. It has
its own prefix `TigerQMV` and the body `V1|<addon version>`, for example
`V1|0.10.2`. **This format must never change**, because installed addons read
it. An addon ignores a body that does not match. The only version form that
counts is three numbers with dots, each of 1 to 4 digits (`0.10.2`). Text
after it, a prefix such as `v`, or a longer number is not a version: the
addon ignores it for updates, in this message and in the raid presence `P`.
Versions are compared number by number, so `0.10.0` is newer than `0.9.0`.

Local builds omit the guild hello and the whisper reply. They send `local` in
the version field of `P` so that peers still receive raid presence and data status.
Release packages send the numeric version on all three paths.

- **Hello.** About 10 s after the first `PLAYER_ENTERING_WORLD`, an addon in a
  guild sends one hello on the `GUILD` channel. It sends one per session.
  If the send fails, it tries again 30 s later, at most 3 tries in all. If the
  addon is not in a guild at 10 s (guild data can come late), it checks again
  every 5 s until 120 s after the first `PLAYER_ENTERING_WORLD`, and then stops.
  A hello or a reply counts as done only after a send that worked.
- **Reply.** An addon that gets a hello with an older version whispers its own
  version to that sender. It replies once per sender per session. A whisper
  never gets a reply.
- **Notice.** A newer version from a hello, a reply or the raid presence
  `P` sets the newer version of the session, prints one chat line per
  session, and shows a one-time popup outside combat and active loot windows.
  The session data (newer version, notice shown, popup state, senders that got
  a reply, hello state) lives outside the saved store state, so `/qm reset`
  and the demo do not change it, and the demo does not stop version messages.

## Strategy pick message

The prefix is `TigerQMST`. The raid leader or an assistant sends on `RAID`:
`S1|<night>|<boss_key>|<strategy_id>`. The ID is the confirmed strategy row ID.
The body carries no strategy text. The addon sends at most one pick every two
seconds. It accepts a pick only from a current raid leader or assistant in the
raid roster. It opens the matching local strategy if its ID is equal or newer.
If that copy is missing or older, the addon saves the pick in account data. On
the next reload it opens the strategy if the new file has the same or a newer
ID. Turning Boss strategy off clears the pending pick and ignores new picks.

**This format must never change.** Installed addons read it for their lifetime.
Add a new message version for an incompatible change. The night is `wednesday`
or `sunday`. A boss key can contain doubled pipe characters; the last pipe
separates the ID. The prefix, separator, and body fit in 255 bytes together.

## Strategy edit message

A raid leader or an assistant can edit a boss strategy in the game (Strategy, **Edit**). The
edit shows on the PC of the lead at once. It goes to the raid as numbered parts, so every
raider with the addon sees the new text. It is **not confirmed**: it is shown as an edit
until a newer confirmed strategy arrives. The bot makes a draft from it later (see
"Strategy edits" in "Rules the bot applies").

The prefix is `TigerQMT`, the prefix of the other Raid Tools messages. The sender uses `RAID`.
Each part is:

```
E1|<edit_id>|<night>|<base_id>|<part>/<parts>|<boss_key>|<text part>
```

- `edit_id`: a number from 100000 to 999999 that the sender makes for each Save. All parts of one
  edit have the same one.
- `night`: `wednesday` or `sunday`. `base_id`: the ID of the strategy that the edit starts from
  (the `id` of the confirmed strategy in `StrategyData.lua`, a whole number without a leading
  zero). `boss_key`: the boss key, with no `|` sign and no control character, at most 80 bytes.
  A strategy whose boss key has a `|` sign cannot be edited in the game.
- `part` and `parts`: whole numbers without a leading zero, `1 <= part <= parts <= 64`.
- `text part`: a piece of the edit text of the strategy, in the exact format of
  `strategyToEditText` and `parseStrategyEditText` (`packages/core/src/boss-strategy.ts`:
  `SUMMARY:`, `## phase`, `- line`, `CD: when | player | ability | note`, `BUFF:`, `CONSUMABLE:`,
  `RESIST: fire 120`, `DURABILITY: 80`). The text has real `|` signs (not doubled). On the wire
  `%`, `|`, CR and LF are written `%25`, `%7C`, `%0D` and `%0A` (capital letters), so the text part
  never holds a `|` sign or a control character. A part never cuts a `%XX` code.
- Each message, with the prefix and one separator, fits 255 bytes. The sender cuts the text so each
  part is as long as it can be.

Sender rules:

- Only a raid leader or an assistant (raid rank 1 or 2) saves an edit, with the Boss strategy module
  on. In the demo (`/qm demo`) the editor works on the PC only: no message, no outbox event.
- The Save checks the text with the same limits as the bot (4,000 characters of edit text, 3,500
  of Discord text, phases 1 to 8, 1 to 12 lines in a phase, 40 cooldowns, 20 items in each pull check list,
  5 resistances, the line lengths of `STRATEGY_LIMITS`), and refuses what the bot would
  refuse, with the line number. The edit box of the game shows each `|` sign as `||`: the addon
  converts an item or spell link to its name before checking other pipe
  codes. It reads `||` as one `|` sign and rejects other single pipes.
  The editor and saved live edit can keep a check ID in brackets.
  E1 and the bot draft always use plain check names.
- Before E1, the sender can send one or more `I1|<edit_id>|<night>|<base_id>|<boss_key>|<checks>`
  messages. Each check has a list letter (B for buffs or C for consumables),
  a position from 1 to 20 and a link, for example `B1:spell:42,C2:item:123`.
  Each message fits the same 255-byte limit. Older clients ignore I1.
  A receiver uses only IDs that arrive before E1 completes and match the
  sender, edit, night, base and boss. It discards unused IDs after 30 seconds.
  Missing IDs do not prevent the receiver from using the names.
- The sender puts the parts in a queue. It sends one part about every 0.35 s, waits while
  `InChatMessagingLockdown` is true, and tries a refused part again after 1.5 s (8 tries).
  A newer Save replaces the parts that are not sent. If no part goes out for 25 s (counted from
  the last sent part, or from the Save when no part went out), the sender drops the rest and
  prints one chat line.

Receiver rules (the addon of every raider):

- It accepts a part only on `RAID`, from a current raid leader or assistant in the raid roster
  (the same check as for the raid timers), never from itself, and only with the Boss strategy module on.
- It keeps one open edit for each sender. A part of a new `edit_id` replaces the open edit. Parts can
  come in any order. It drops the edit if a part repeats with other content, if `night`, `boss_key`,
  `base_id` or `parts` differ between parts, if the form is not exact, or if 30 s pass with no new
  part (150 s in all).
- When all parts are in, it joins the text and reads it with the same parser as the sender. Any
  error drops the edit with no message. A raider whose confirmed strategy has an ID higher than
  `base_id` ignores the edit.
- A good edit shows in place of the confirmed strategy of that night and boss. It is marked
  `Edited in raid by <name>, not confirmed.` A confirmed strategy with a higher ID in the
  downloaded data replaces it. The addon also keeps the edit text in `TigerQuartermasterDB.live_edits`
  (one per night and boss, at most 20, for 18 hours). A `/reload` reads the kept text again with the
  same parser and shows the edit, unless a confirmed strategy with a higher ID is in the data. The
  uploader does not send `live_edits`. The stored text has each `|` sign doubled, as for downloaded text, so a color,
  picture or link code in an edit shows as text and never runs.

**This format must never change.** Installed addons read it for their lifetime. Add a new
message version (`E2`) for an incompatible change. An addon that does not know `E1` (0.9.x and
the first 0.10.0 builds) reads no `E1` body: the `TigerQMST` handler accepts only `S1`, and the
`TigerQMT` handler ignores a body that it does not know. The strategy pick `S1` is not changed.

## Pull check messages

The raid lead or an assistant sends the query on `RAID` with prefix `TigerQMT`.
Each player whispers the answers to the sender with the same prefix.

```
C1|q|<nonce>|<night or ->|<boss key or ->|<strategy id>
C1|a|<nonce>|<strategy id>|<durability or ->|<buff mask or ->|<consumable mask or ->|<resists or ->
C2|a|<nonce>|<addon version>|<flask>|<elixirs>|<food>|<main>|<off>|<flask id>[|<effects>]
```

Keep both C1 formats exact. Do not add fields. Durability is the lowest
percentage on equipped items. Each mask has one bit per rule in order.
Resistance values use commas. A dash means no reading or an empty list.
A basic query uses ID 0. A boss key can contain doubled pipes.

Send C2 once after a successful C1 answer. Only the C1 answer can give or
remove a pass. C2 reports active effects. It contains no item names or bag counts.

| C2 field | Value |
| --- | --- |
| nonce | The four digits from the query |
| addon version | Three numbers of one to four digits each with dots between them, or `local` |
| flask | 1 for an active flask, otherwise 0 |
| elixirs | 0 to 9 active elixirs |
| food | 1 for an active food buff, otherwise 0 |
| main, off | 0 to 999 whole minutes left on each active weapon buff. A zero can mean less than one minute. Use `-` for none. |
| flask id | One to seven digits for the active flask spell. Use 0 if the ID is unknown or no flask is active. |
| effects | Optional decimal sum of the flags below. Omit it when no flag is set. |

Use 1 for a main-hand Spellstone, 2 for an off-hand Spellstone, 4 for a
main-hand Firestone and 8 for an off-hand Firestone. Use 16 for an observed
Demonic Sacrifice buff. Ignore invalid flags. Only show a stone on a hand
with an active enchant. A hand cannot have both stones. Demonic Sacrifice
is separate from weapon buffs. These details do not change the C1 result.

An older player who sends nine fields gives no flask name. Use only a local
spell match for the name. The ID cannot change the C1 result.

Accept C2 only by whisper from a player on the check roster while the check
waits for that nonce. Either answer can arrive first. Add future fields only
at the end of C2. Ignore those extra fields. Keep the prefix, separator and
body within 255 bytes. An older lead ignores C2. For an older player who
sends only C1, the lead keeps the result and shows `?` for each unknown effect.

## Shaman totem plan message

A raid leader or an assistant sets one totem for each shaman and element (Earth, Fire, Water, Air) and
shares the plan with the raid. The plan only tells the shamans what to drop. The addon casts nothing.
Discord and the bot do not see it. Each player can read the shared assignments. The addon keeps one local
`ui.totem_plan` in TigerQuartermasterDB for up to 12 hours. It contains the
player identity, raid leader identity, save time, draft, and last complete
shared plan with its publisher and revision. It stores the plans as A1 parts.
Restore requires the same player and raid leader. Check the publisher rank
and shaman roster again. Only a lead can recover a draft. Demo data, incomplete
messages and pending sends never enter this record.

The prefix is `TigerQMT`. The sender uses `RAID`. Each part is:

```
A1|<revision>|<part>/<parts>|<shaman>:<digits>;<shaman>:<digits>
```

- `revision`: a whole number without a leading zero, `1 <= revision <= 2147483647`. The sender uses the
  clock in seconds, and a number above its last one. One share has one revision.
- `part` and `parts`: whole numbers without a leading zero, `1 <= part <= parts <= 12`.
- `shaman`: the full identity, lower case: the short name, then `-` and the realm when the player has
  one. The realm has no space, hyphen or apostrophe. The own realm is added when the roster gives none.
  No `|`, `;`, `:`, space or control character. The name has at most 24 bytes, the realm 32.
- `digits`: four digits, one for each element in the order Earth, Fire, Water, Air. `0` is no totem. A
  shaman with four zeros is not in the plan. Earth: 1 Stoneskin, 2 Strength of Earth, 3 Tremor, 4 Earthbind,
  5 Stoneclaw. Fire: 1 Flametongue, 2 Frost Resistance, 3 Searing, 4 Magma. Water: 1 Mana Spring,
  2 Healing Stream, 3 Mana Tide, 4 Fire Resistance, 5 Poison Cleansing, 6 Disease Cleansing. Air: 1 Windfury,
  2 Grace of Air, 3 Windwall, 4 Grounding, 5 Nature Resistance. A code never changes. A new totem gets a new digit.
- A plan with no shaman is one part with `-` in place of the list: it clears the plan of the raid.
- At most 40 shamans in a plan. Each message, with the prefix and one separator, fits 255 bytes.

Sender rules:

- Only a raid leader or an assistant (raid rank 1 or 2) in a raid sets totems and shares. The sender sends one
  part about every 0.35 s, waits while `InChatMessagingLockdown` is true, tries a refused part again after
  1.5 s (8 tries), and drops the rest after 60 s.
- A share replaces the whole plan of the raid. It never sends a shaman who is not in the raid.

Receiver rules (the addon of every raider, with the Raid groups module on):

- It accepts a part only on `RAID`, from a current raid leader or assistant in the raid roster now (the
  full identity, so a same-name player of another realm does not pass), never from itself.
- It keeps one open plan for each sender. Parts can come in any order. It drops the plan if a part
  repeats a shaman of another part, if `parts` differs, or if the form is not exact. A plan expires after
  20 s with no new part (60 s in all). A revision that is not above the last finished one of the sender is ignored.
- A finished plan replaces the shared plan. Rows for players who are not shamans of this raid are dropped.
  The group of a shaman always comes from the live roster, never from the message.
- The plan is dropped when the player leaves the raid, when the sharing lead leaves or loses the rank, and
  for each shaman who leaves the raid. A plan never reaches the next raid group. A joining or returning client can send `A0` on RAID.
  Only the current publisher answers a roster member. It sends the last
  shared A1 plan with a new revision. Requests are limited to one reply
  per ten seconds. An unpublished draft stays private. A change of raid
  leader keeps the current plan if the publisher still has permission.
  The saved leader identifies the raid when the addon loads the plan.
- A lead with unshared changes keeps them when another plan arrives. **Load shared** takes the other plan.

**This format must never change.** Add `A2` for an incompatible change. An addon that does not know `A1`
ignores the body.

## Raid role overrides

On the TigerQMT prefix, `O1|<full identity>|<role>` on RAID sets one current
member's role. Identity follows A1. Role is `tank`, `healer`, `dps` or `auto`.
Auto removes the override. Accept only a current raid leader or assistant,
with the same realm check as other Raid Tools messages. Ignore ambiguous
names. Use the existing local role override record and expiry. Demo changes
stay local. This message cannot move players or change loot.

## Raid timers

Keep the `TigerQMT` prefix and existing channel and leader checks. Accept only
`T1|pull|<seconds>`, `T1|pullx`, `T1|break|<seconds>`, `T1|breakx`,
`T1|timer|<seconds>|<name>` and `T1|timerx|<name>`. Never send or reuse the
retired `T1|phase|<n>` tag. Ignore it and unknown kinds from all senders.
Do not change state, reply, redraw, record an event or play a sound.

## Fight recap: live data of a pull

The Recap tab saves each boss pull on this PC only (`prefs().recap`, at most 80 pulls). No message
carries these fields. The addon reads the game's unit calls (`UnitHealth`, `UnitIsDeadOrGhost`,
`UnitInRange`, `UnitPower`, `UnitGroupRolesAssigned`, `GetRaidRosterInfo`) because this client gives
addons no combat log. Reads run only during a live pull, at most every 0.5 s, and only with the
Recap module on. Each field is bounded and an old pull may lack any of them.

| Field of a saved pull | Meaning |
| --- | --- |
| `boss_pct` | Boss health in whole percent, the lowest read before a wipe (a boss that resets reads 100% before `ENCOUNTER_END`). The boss is the unit whose name is the encounter name, found through `target` and `raidNtarget`; else a `worldboss` unit, and after that only a unit with the same name as that first `worldboss`. Not set for a kill. |
| `deaths` | As before. The poll adds a death when a raid member goes from alive to dead. Players who were dead at the pull do not count. A report `R1` and a poll of the same player within 3 s are one death. |
| `not_ready` | At `ENCOUNTER_START`: `offline`, `dead`, `away` (other zone than this player), `range` (`UnitInRange` is false). Names, at most 40 for each list. The range is the range of the PC that saved the pull. |
| `mana` | One snapshot (`label`, `secs`, `avg`, `healers`, `by_class`) at the end. Healers have the healer role; when nobody has it, the classes priest, paladin, druid and shaman (`by_class`). Dead and offline healers are skipped. At most 15 healers in one snapshot. |
| `aggro` | `{secs, name}` when the boss target changes to a raid member who is not a tank. Tanks have the raid role `MAINTANK` or the group role `TANK`; when nobody has one, the first player the boss targets is the tank, and `tank_guess` keeps that name. At most 40. A new entry needs a change of target, so a player who gets the boss again after the tank has it is added again. |
| `cds` | With Cooldown bars on, `ready` counts reported cooldowns at the pull by group (`bres`, `def`, `util`) and by ability role (`tank`, `healer`). Each cooldown counts once in `total`. Each entry in `used` records `name`, `ability` and `group`. Tank and Healer focus use the ability role for ready and used counts. For old pulls without role counts, Tank uses `def` and Healer uses `bres` plus `util` for ready counts. |
| `enrage` | Seconds. The game gives no enrage time. The lead writes it in the shown strategy, for example `Enrage 10:00` or `Berserk at 8:30`, in the summary, a phase name, a phase line, or the `when` of a cooldown. The first text with the word `enrage` or `berserk` followed by a time `m:ss` counts; a time before the word does not count. A strategy of another boss gives none. |
| `kill_diff`, `first_kill` | A kill: seconds against the best earlier saved kill of the same boss, or `first_kill = true`. |

| `deaths[].kind`, `cause` | The cause of a death from the health of the last 5 s: `burst` (40% or more to 0% in 1 s), `low` (under 35% for 2 s or more) or `drop`. `cause` is the text, for example `burst 92% > 0% in 0.5 s`. |
| `deaths[].debuffs`, `cast`, `boss_pct` | The last harmful auras (at most 3, without Weakened Soul, Forbearance and Recently Bandaged), the boss cast, and the boss health at the death. The cast and the boss health need a boss unit that was read. |
| `deaths[].ready`, `divint` | `ready`: the survival check of that player (see `API-EVIDENCE.md`). Send only `R1|d|<key>|<secs>`. Read the optional readiness flag from older clients for a lead only. Keep new checks local. `divint`: a Divine Intervention, which is no death. |
| `raid_size`, `wipe_called` | The raid size at the pull, and the time when 90% of the raid was dead in a wipe. `death_stages` uses them: `early` (before the raid fell, at least the first 3), `fall` (from the first 10 s with `max(4, 20% of the raid)` deaths) and `after` (after the wipe call). |
| `started_at`, `log_on` | The start time of the pull (unix seconds) and the state of the combat log at the pull. Encounters with combat logging off are not recorded. Legacy saved pulls with `log_on == false` and no matched Layer 2 entry in `RecapData.lua` are pruned on load and hidden from Recap views. |
| `result`, `duration` | A pull starts at `ENCOUNTER_START` and ends at `ENCOUNTER_END`. The game can skip `ENCOUNTER_END` for a client that left the instance as a ghost after a wipe. So a pull with no result ends as a wipe when the next `ENCOUNTER_START` comes, when the player leaves the raid instance (a pull that started in one), and at addon load. A pull that ends this way has `duration` = the time of its last saved event (death, aggro, cooldown or mana read), so it does not grow. These ends post no chat line, except the one at the zone change, which posts the lead line once. The Recap shows `Live` only for the pull that is open now. |

### Full log: `RecapData.lua`

A tool that reads `WoWCombatLog.txt` can write `RecapData.lua`. The game loads it at login or reload. The file sets `TigerQuartermasterRecapData = {schema = 1, generated_at, pulls = {...}}`. The uploader (`tools/qm-uploader`, package `combatlog`) owns this shape. An entry of `pulls` has `boss`, `encounter_id`, `difficulty`, `group_size`, `result`, `started_at` (unix seconds), `duration_ms`, `raid_damage`, `raid_healing` and these lists. Every `t` is in milliseconds from the pull start. The addon shows seconds (`t / 1000`).

| List | Row |
| --- | --- |
| `deaths` | `t`, `name`, `spell`, `source` (both are `""` when no damage came before), `amount`, `overkill`, `last_5s` (one number: the damage that the player took in the 5 s before the death), `trail = {{t, kind, spell, source, amount, over}}` (up to 3 events, oldest first; `kind` is `damage` or `heal`). The trail time is relative to the pull start, so the addon shows `(trail.t - death.t) / 1000`. |
| `taken` | `spell`, `source`, `total`, `hits`, `max`, `targets` |
| `players` | `name`, `taken`, `hits = {{t, spell, source, amount}}` (the heaviest hits on that player, biggest first). HEAVIEST HITS takes the biggest hits of all players. |
| `interrupts`, `dispels` | A table, not a list: `count`, `by = {{name, n}}`, `events = {{t, who, spell, target, extra}}`. `extra` is the spell that was interrupted or the aura that was removed. `events` has the first events only, so use `count` for the number. |
| `healing` | `name`, `total`, `hps`, `over_pct` (overheal percent). The share is `total / raid_healing`. |
| `damage` | `name`, `total`, `dps`. The share is `total / raid_damage`. |
| `cooldowns` | `t`, `who`, `spell`, `kind` (`bres` or `cd`) |

The log has no roles. The role icons come from the deaths of the pull and the roster. The addon matches an entry to a saved pull by the encounter key, a start time less than 15 s away, and a death of the first-death player less than 3 s from that death in the pull (any death of that player in the log).

A log adds detail to the summary and the death rows, and adds the sections VS BEST PULL, DAMAGE TAKEN, STOPS, HEAVIEST HITS, HEALING and DAMAGE. The Recap shows **Reload for full log** for a pull with the combat log on and no matching entry.
A pull with no log detail shows one muted line in its detail: `Log detail loads on reload, after the uploader app runs.` when `log_on` is true, and `No match in the log. Check that the uploader app runs.` after a reload that found no entry. When Recap has no logged pulls and combat logging and auto-logging are off, the empty state card shows a one-click **Auto-log** button.

The uploader app and the installer write `RecapData.lua` while the log grows. The game starts a new `WoWCombatLog-*.txt` each time combat logging turns on, so one night can have several files. The tool reads every log that was written less than 12 hours before the newest one (at most 4), keeps one tail for each file, and merges the pulls. It reads no file whose name does not start with `WoWCombatLog`.

After a pull the lead or an assistant gets one chat line on this PC, for example
`Wipe 2:41 at 23% (best 18%). 2 deaths, first: Cat 0:41. Not ready: 2. Boss on Dog 2x.`

## Raid addon messages

Prefix `TigerQM`. Each message goes to the raid channel, except `K`, `L` and `R`.
Claims and repair requests go only to the current writer. Receipts go only to the claimant
(policy section 2, rule 13). Each message is cut into chunks of the
form `TQM2|<msg_id>|<idx>/<total>|<payload>`. The tags `A` (award), `G`
(given) and `H` (handoff) keep their field positions. The claim window adds four tags:

| Tag | From and to | Payload |
| --- | --- | --- |
| `P` | Any addon to the raid | `P|<addon_version>|<has_data 0/1>`. Sent on raid join, and before the first answer to an `O` when it was not sent yet. |
| `O` | Authorized writer to the raid | `O|<batch_id>|<boss>|<window_sec>|<opened_at>|<items>[|practice]`. Each item is `slot_key,item_id,name,quality,prized`. `window_sec` is 30. |
| `L` | Raider to the authorized writer, by whisper (never the raid channel) | `L|<batch_id>|<slot_key>|<choice main/offspec/pass>|<reason "" or unusable>`. It has no name field. |
| `C` | Authorized writer to the raid | `C|<batch_id>|<closed_at>` |

The writer sends `N|<entries>` on the raid channel after an open, on presence
and five seconds after the last award or delivery. Allow at least ten seconds
between digests. Each entry is `key.revision.given`, with commas between
entries. The delivery flag is 0 or 1. An empty night gives `N|`.
Each addon applies a confirmed delivery to Standings and History at once. It
keeps the delivery in `TigerQuartermasterDB.live_loot` for 18 hours, so a relog
after the raid still shows it. The uploader does not send `live_loot`. The
bot books a raid in one run. When the downloaded History has one of these
deliveries, the downloaded lists decide every delivery from before the download.
A writer that missed an award before handoff can reuse its order. Use the
six lower-case hexadecimal digits of the slot key hash for repair. Start at
zero and multiply by 131, add each byte and keep the low 24 bits.
The reader whispers `R|<keys>` for missing or old records, at most once in
ten seconds. Separate keys with commas. The writer collects current roster
requests for two seconds. Accept one request per sender and known key in
ten seconds. Repeat only the latest matching awards and deliveries.
The reader still checks the full slot key on each award. On a hash collision,
send both records. Request each missing key at most three times for the same
writer, revision and delivery status. Count only successful sends. Wait ten
seconds after a refused send before trying again. Keep an unresolved gap visible.
Retry refused closes, awards and deliveries every two seconds for up to
30 seconds. Discard old retries when a decision changes. Stop on raid exit.

If the first open fails, retry it. Do not decide an unseen batch. A successful open starts the full claim period. For a late
open, compare the writer's timestamps. Use the local time of the first close
for the 60-second retry limit and the ten-minute results window.

**Wire version.** The version in the chunk changes when the claim protocol
changes. `TQM1` raiders sent the claim on the raid channel. `TQM2` sends it by
whisper to the writer only. An addon reads no message of another version, so a
`TQM1` addon does not accept the `O` of a `TQM2` writer and sends no claim that
the writer would drop. A `TQM2` addon notes only two old messages and never
decodes them as current ones: a `TQM1` presence (`P`), and the first chunk of a
`TQM1` open (`O`). The loot master's proxy list marks a raider with a `TQM1`
presence as "old addon", and the proxy claim for that raider counts (rule 13).
A raider whose loot master sends a `TQM1` open gets one chat notice. The
raider's claim stays blind: nothing of it goes to the raid channel.

An addon ignores a tag that it does not know. An optional tag does not change the wire version.

The writer whispers `K|<batch_id>|<choices>` to the claimant one second after
the last claim or on presence. In open order, m means Need, o means Offspec,
p means Pass and - means no answer. Only the current writer can confirm the
current batch. The client tries blocked claims again each three seconds.
For a writer with receipt support, it waits four seconds for confirmation.
After close it can send a missing Need or Offspec once within 60 seconds.

Trust rules:

- A claim belongs to `Rule.strip_realm(sender)` of `CHAT_MSG_ADDON`. Nobody
  can claim for another player.
- **Claims are blind (rule 13).** A raider's addon sends `L` as a whisper to
  the current authorized writer only. It sends no `L` on the raid channel, so
  no other raider receives a claim, a choice or a slot of another raider. With
  no known writer the addon sends nothing and keeps the choice on its own PC.
  Every addon refuses an `L` that arrives on the raid channel, and refuses any
  other tag except `K` and `R` that arrives as a whisper. The writer sees every claim; the others
  see the result only after the window closes (`C`, then `A`).
- **Officer handoff.** After a valid handoff (`H` from the writer before, to an
  officer who is online in the group) the raider's addon sends its current
  choices of the open window again to the new writer, by whisper, within the
  open window: at the `H`, and again at the next `O` of the new writer for the
  same `batch_id` (the new writer opens the same corpse). A choice that the new
  writer got after its `O` is not sent twice. A closed window sends nothing.
- A raider's addon accepts `O`, `C`, `CO` and `CS` only from the current
  authorized writer.
- The loot master's addon accepts claims only from active raid-rank main
  characters in `Data.lua` who are in the current roster snapshot. It logs
  the others as excluded, with a reason.
- There is one entry for each `(slot_key, player)`. A new click replaces the
  old one. After `C`, a late `L` cannot change the award. A late Need or Offspec for a timeout gives the writer a warning.
- When the `P` versions show a newer addon in the raid, the addon shows one
  update popup outside combat and active loot windows, and prints one quiet
  chat line with the newer and local versions and the update address.

In schema 3 raids, the presence message adds
`P|<addon_version>|<has_data 0/1>|<possession>|<install_id>|<chain_rseq>`. The possession field is a
comma-separated list of chain IDs for which the sender has at least one
`possession_ids` item in bags or bank. Before setting a possession flag,
subtract this install's known, still-held custody copies of that item
from its count. Apply this check to each item. A remote custody record
does not reduce the count. Read the current local count at the first
loot open. An empty list reports no possession.
A missing possession field supplies no observation. Only an addon with the
frozen chain package adds its install ID. Use that ID for the old writer
if the writer changes and no status arrived. The optional `chain_rseq`
reports the writer's sequence when the writer has recorded chain loot.
An offer also shows that the writer started a walk. With neither status
nor chain evidence, a handoff before loot does not hold later copies.
Send presence after a raid join, reload or handoff. Rate-limit retries.
Use the game sender identity to match the
report to its own member. Freeze the reports with the loot-open
roster. A report excludes that member for this copy and can open an
incident. It does not create a holder.

| Tag | From and to | Payload after the tag |
| --- | --- | --- |
| `CO` | Current writer to the raid | `raid_id\|snapshot_id\|copy_key\|attempt\|offer_no\|code\|member_id\|main\|window_sec\|deadline\|renewed\|unreported_raids\|server_deadline\|ls`. Use 0 or 1 for `renewed`. The optional raid list separates IDs with commas. |
| `CR` | Offered main to the raid | `raid_id\|snapshot_id\|copy_key\|offer_no\|code\|answer`. Use the game sender identity. The current writer records `received_at`. |
| `CS` | Current writer to the raid | `raid_id\|snapshot_id\|install_id\|last_rseq\|active_copy\|copies\|loot_open\|offers\|passes\|failures\|holders\|codes\|server_deadline\|ls\|fallback_claims\|fallback_entries`. Omit `fallback_claims` and `fallback_entries` when no blocked `exhausted` copy has saved fallback claims; leave `server_deadline` and `ls` empty before them when absent. |

Use the existing chunking and field escaping. A `CS` can have up to 512 chunks.
Other messages can have up to 64 chunks. Remove each completed chunk set.
Discard an incomplete set 30 seconds after its first chunk. If an `O`
send fails, retry it once while that claim window is open.

Send `CS` and the active `CO` again when a peer joins or sends presence.
Keep the writer's original `deadline` in the offer record. If the writer
can read the server clock, send the offer expiry on that clock in
`server_deadline`. Leave that field empty if the writer cannot read it.
When the writer queues a `CO` or a `CS` with an open offer, put the
remaining whole seconds on the writer's clock in `ls`. Use a value from
0 to 60. Recalculate the value for each resend.

If both clients can read the server clock, use the server expiry for the
countdown. Otherwise, subtract 5 seconds from `ls` and start that countdown
at receipt. If the result is zero or less, show the whisper code in chat
once for the offer. Keep the offer in memory for the raw `ls` seconds
from receipt, up to 5 seconds. A reload or logout clears the offer.
The offer has no timed popup or expiry text.
If the packet has neither a usable server expiry nor `ls`,
do not start a countdown. The 5-second margin covers a combined queue and
network delay of up to 5 seconds. If an open offer's queued `CS` is more
than 5 seconds old before the last chunk goes out, the writer can start
one new `CS` for that offer with a new `ls`. The receiver drops the
incomplete set after its timeout. The writer sends the new set to
completion even if it takes more than 5 seconds. A repeat status for the
same offer can only shorten the member's countdown. A longer delay can
leave a recovered offer open after the writer's deadline. The writer
refuses a Pass after its deadline. Limit the countdown to 60 seconds
from receipt.
Save the member's open timed offer and deadline across reload. A member can also
recover an open offer from `CS`. Show the PASS code in the window and
in chat. Send the first Pass `CR` on the click. Show the Pass as
pending until the writer answers in `CS`. Stop retries when the local
countdown ends. If the local timer closes a timed offer, clear its save
and hide the buttons. Show "Time is up. If you did not pass, the Bough is
yours." after silence. Clear the text on raid leave, on a new raid, or
when a new offer arrives for the member. The text is held in memory.
If the offer is still open on the member's addon, the offer's writer can
close it in `CS`. Show "You passed this copy" for a Pass. Show "Too late,
you keep it" for Keep or timeout if the member did not click Keep.
Only a `CS` that shows a Pass can confirm a remote Pass for a later
same-code renewal.
The writer whispers the current PASS code and time left to an offered
main on another client. It sends this information for a new offer, a
renewal, or after the writer reloads an open offer. The whisper gives the member a way
to reply if the addon message does not arrive or the clocks differ.

The ordinary claim stays on `L` and remains blind. The writer accepts a
game whisper `PASS <code>` from the offered main. Compare case without
regard to spaces. Check the code and sender before the writer's deadline.
A bare, wrong or expired code changes no decision.

In `CS`, leave `active_copy` empty when the raid has no active chain copy.
Use comma-separated fields and semicolon-separated rows in these lists.
Leave absent optional fields empty.

| List | Row fields |
| --- | --- |
| `copies` | `copy_key,slot_key,chain_id,attempt,state,winner_member_id,roster_ref,loot_seen_ref,awarded_at,route,custody,has_loot_list` with optional trailing `fallback_closed_attempt,fallback_order`. Use 1 for `has_loot_list` when the first game candidate list is nonempty. Send in loot order. Use 1 for `custody` when the writer took the item out of the loot window for the winner. Leave it empty otherwise. State is `seen`, `walking`, `open`, `kept`, `awarded`, `exhausted`, `failed`, `held`, `unclaimed` or `delivered`. For a decided copy, `awarded_at` is the award time and `route` is `chain` or `fallback`. Append `fallback_closed_attempt,fallback_order` only when an `exhausted` copy has closed fallback claims waiting for an earlier award; readers accept 11, 12 or 14 columns. |
| `loot_open` | `copy_key,member_id,main,group_state,lootable,possession`. The group state is `online`, `offline` or `absent`. Use 0 or 1 for possession. Use 1 for lootable and 0 for absent from a nonempty game list. Leave `lootable` empty if the game list is missing or empty. |
| `offers` | `copy_key,attempt,offer_no,code,member_id,main,deadline,answer`. Answer is empty, `keep`, `pass` or `timeout`. |
| `passes` | `copy_key,member_id`. Keep passes from all attempts. |
| `failures` | `copy_key,member_id,evidence_kind,roster_ref,at`. Keep proven failures from all attempts. |
| `holders` | `chain_id,member_id`. Include holders established in this raid. |
| `codes` | One code per row. Include every code used in this raid. |
| `fallback_claims` | Optional. `copy_key,opened_at,closed_at,closed_by,multi_slot,revision`. Include only for a blocked `exhausted` copy whose `fallback_closed_attempt` equals `attempt`. `closed_by` is `timer`, `all_answered` or `manual`. Use `0` or `1` for `multi_slot`. |
| `fallback_entries` | Optional; send together with `fallback_claims` (empty when zero entries exist). `copy_key,name,claim,source,at,reason`. `claim` is `main`, `offspec` or `pass`. `source` is `addon`, `lm_self`, `lm_proxy` or `timeout`. |

Preserve copy identity and all known decisions when the loot master
changes. With `CS`, renew an inherited open offer before accepting a reply.
Keep its code and give the member 60 seconds. The member addon resends a
Pass that the writer confirmed for that code.

If `CS` carries an `exhausted` copy whose `fallback_closed_attempt` equals
`attempt`, do not reopen its fallback claim window on loot open. When
`fallback_order`, matching `fallback_claims`, and every earlier award in
saved order are present and no decision already exists for that copy, the
new writer keeps the copy waiting with its saved order, claims and custody.
If the new writer has not written a `claims` event for that closed attempt,
it writes the restored `claims` event immediately before its `award` event
once the earlier award resolves. If `fallback_order`, `fallback_claims` or
an earlier saved-order award is missing, or if a decision or delivery
already exists for the copy, the new writer places that copy in `held`,
keeps its `custody` flag unchanged, clears `active_copy`, and records that
`held` state with cleared `active_copy` in the `handoff` event's
`chain_status`.

With no usable `CS`, renew the copy named by `held_copy` for the member
named by the prior `CO`. If the writer has no state for that loot source,
use the named copy number for the first remaining slot. Number later
slots from that copy. If presence indicates prior chain loot and the
copy and member are unknown, use the first reopened copy and the first
member on its present eligible list. Exclude known holders and pending
winners. Record `chain_start` and a new first `chain_offer` with a new code
and a 60-second deadline. Do not set `renewed` for this event. Continue the
walk for later copies. Keep `missing_status` pending while the old report
is missing. Supersede it if the old report agrees. If the old evidence
shows a different outcome, record an incident. Use a corrective trade
within the trade window to correct delivery. Keep the original evidence.

## Saved file written by the addon

SavedVariables name: `TigerQuartermasterDB`. Set `Store.DB_SCHEMA = 2`. The game writes it to
`WTF/Account/<ACCOUNT>/SavedVariables/TigerQuartermaster.lua` on reload and
logout.

```lua
TigerQuartermasterDB = {
  schema = 2,
  chain_raids = {
    ["512"] = { snapshot_id = "snapshot-512", rseq = 5, presence = {} }, -- also holds the saved walk and peer status
  },
  chain_remote_offer = { ... },    -- current timed member offer, its deadline and its pending answer
  install_id = "q8f3k2...",         -- 16+ chars, made once; mixes a counter and random values, so two new installs in one second differ
  next_seq = 42,                    -- next event sequence number
  acked_seq = 37,                   -- copied from acked[install_id] of Data.lua at load
  acked_at = { [37] = 1795651000 }, -- Unix time when each acknowledged seq was first seen as acked
  outbox = {                        -- unacknowledged events (seq > acked_seq) plus acknowledged events retained for 30 days
    {
      seq = 38,
      kind = "roster",              -- see the kinds below
      at = 1795651200,              -- time() at the event, Unix seconds
      ... kind fields ...
    },
  },
  ui = { ... },                     -- UI-only state, never uploaded
}
```

The local `ui` table also holds `claim_frame`, `standings_frame`,
`chain_offer_frame` and `loot_master_frame` (anchor point, optional relative
point and x and y offsets). Frame reset clears these positions.
`raid_scale` is a factor from 0.8 to 1.6. `scale` (hub scale) is a factor
from 0.8 to 1.4. `hud_bg` is an integer from 0 to 100 in steps of 5
(default 75). `window_bg` is an optional map of per-window background
overrides (`strategy`, `cooldowns`, `timers`, `totems`, `lead_bar`), each
an integer from 0 to 100 in steps of 5 (`nil` inherits `hud_bg`).
`font_face` is an optional global HUD font path (`nil` uses the addon or
locale default). `hud_outline` is `"auto"`, `"always"`, or `"none"` (default
`"auto"`). `disable_tt` is true to leave /tt free. A missing choice respects
an existing handler. None of these fields goes to the server.

The addon keeps every unacknowledged event (`seq > acked_seq`) until a later
`Data.lua` has `acked[install_id]` (its own `install_id`) at or above its
`seq`. After acknowledgement, it retains the event in `outbox` for 30 days
(recording the acknowledgement time in `acked_at`) before pruning it. It never
reads the entry of another install. Event ids are `install_id .. ":" .. seq`.
The bot stores the first copy of an id. An identical resend counts once. For
chain raids, retain evidence of a conflicting duplicate so the report cannot
reconcile.

**An event never changes after it was in a saved file.** The addon may update
an `award` event in place only while that event was not yet saved (no reload
or logout since it was written). A new decision for a slot after that is a new
`award` event with a new `seq`. For each slot, the bot uses the `award` with
the highest `seq` of each install that has no `revision` above 1 (the decision),
and then the latest corrected award of that decision (see "Corrected award").

### Error reports

`TigerQuartermasterDB.diagnostics` is a list of error reports. It is not an
event: it has no `seq`, it is not in the outbox, and an ack does not clear it.
The uploader may read it and send it to the bot. The addon owns the list, so the
uploader must not write to the file while the game runs.

```lua
TigerQuartermasterDB.diagnostics = {
  { version = "0.14.9", code = "addon_action_failed", context = "CHAT_MSG_SYSTEM@ClientAdapter.lua:1084" },
}
```

- The list is on by default for every install. `/qm diagnostics off` sets
  `TigerQuartermasterDB.diagnostics_disabled = true` and removes the list. A
  later load with that flag removes the list again. `/qm diagnostics on`
  clears the flag. `/qm diagnostics status` shows the state in chat.
- The addon saves a record when a live action, Raid Tools handler, UI callback or setup step fails
  (`addon_action_failed`). It saves nothing in the demo, practice loot or the
  dry run.
- `version` is the addon version. `code` is always `addon_action_failed`.
  `context` is a registered game event such as `PLAYER_LOGOUT`, or `action`, `slash`,
  `minimap`, `OnUpdate`, `raid_tools_tick`, `raid_tools_event`, `ui_callback`,
  `ui_setup` or `startup`, with an optional `@File.lua:line` (a positive line).
  The record has no raw error text, id, player name, chat or `/qm diag` output.
- The list holds at most 8 records. Two records with the same `version` and
  `context` are one record. A full list drops the oldest record to make room for a new one. The addon rebuilds the list on each load and drops a record that does
  not follow these rules.
- The addon prints one chat line about the reports, once, after combat and the
  boss fight end (`diagnostics_notice_seen`). The What's new popup names them in
  0.14.9.
- `/qm diag` stays local. It prints the last error and context to the chat only.

### Diagnostic detail

Keep each original record at three fields. Older uploaders skip records with
extra fields. `TigerQuartermasterDB.diagnostic_details` holds optional evidence
under the exact key `version|context`. Remove it with its record and clear both
tables on opt-out. The local command output stays private.

A [shared QA run](QA.md) can add `diagnostic_qa` under the same `version|context`
key as the error detail. The uploader joins it as `detail.qa` only with valid detail.
The fields are `seconds`, `frames`, `stalls`, `frame_max_ms`, `events`, `slow_events`,
`slow_max_ms`, `restricted`, `messages_in`, `messages_out` and `memory_high_kb`.
All eleven must be integers from 0 to 100,000,000. Missing timer or heap readings
give zero. Sentry stores the counts in `contexts.qa`. Changes to counts alone
do not start a new upload or create a new sample.

Linked installers and uploaders send `POST /api/addon/diagnostics` after a save
with the existing member or officer key. The body has a `reports` array of
one to eight records. A plain batch still fits in 2,048 bytes. A detailed
batch can use 16,384 bytes. A released uploader adds its kind and version
when it sends detail. The server checks the kind against the credential.

A synthetic example of a detailed request follows.

```json
{
  "uploader": { "kind": "member", "version": "0.8.6" },
  "reports": [{
    "version": "0.14.11",
    "code": "addon_action_failed",
    "context": "raid_tools_event@RaidTools.lua:12042",
    "detail": {
      "schema": 2, "category": "unknown", "site": "cooldown_target",
      "trigger": "UNIT_SPELLCAST_SUCCEEDED", "hits": 5, "sessions": 1,
      "stack": ["RaidTools.lua:12042", "RaidTools.lua:12484"],
      "trail": [{ "event": "UNIT_SPELLCAST_SENT", "ago": 1 }],
      "interface": 16001, "combat": true, "encounter": false
    }
  }]
}
```

The stack has up to six addon file locations, newest first. The trail has
up to eight fixed event labels, oldest first, with relative times in seconds.
Unknown optional values stay absent. A missing combat flag means that the
state was unavailable. Only an explicit false means out of combat.
Counts apply to the retained local record. Never add cumulative totals
from different uploads or treat them as counts of affected players.
The uploader can send a new sample for a new call path, game build,
combat or encounter state, or when hits reach 5, 25 or 100.

The Worker accepts only known fields. The uploader can discard invalid
detail and still send the original report. With Sentry enabled, a detailed
issue groups by addon version, category and operation. If the operation is
unknown, use the original context. Each distinct sample has its own event ID.
A retry keeps that ID. The Worker stores only a bounded set of samples and
prunes old rows. Delivery runs every 15 minutes and requires HTTP 200.
A temporary failure stays pending. A permanent refusal retires only the rejected report.
Normal sync proceeds independently.
The old direct route sends plain reports in batches. A permanent refusal retires the whole batch. Detailed samples wait for
Sentry. Automated issue triage receives the issue reference when Sentry creates or reopens
an issue. It reads the evidence from Sentry.

### The raid and the package of an event

Two crews can raid at the same time, so the time of an event does not tell its
raid. `Data.lua` has `raid.id` and `package_id`. The addon writes both on each
`roster`, `loot_seen`, `claims`, `award`, `given` and `handoff` event, as
`raid_id` and `package_id`. Other kinds (`crafts`, `strategy_edit`, `guild_roster`) have
neither. `package_id` is `p<raid id>-<season id>`.

- On a reload the addon replays an unacked event only when its `raid_id` is the
  `raid.id` of the loaded `Data.lua`, or when it has no `raid_id` (an event of
  an older addon). It never recovers the event of another raid.
- The addon writes `raid_id` only together with a `package_id`. A `Data.lua`
  with no `package_id` leaves its raid events unbound. The bot sends no
  `package_id` while two raids run together and nothing tells which one is the
  officer's (no raid in the request, no sign-up, no crew role, no earlier
  upload): the events of that officer are held for `/officer addon held`.
- A loot slot with no GUID from the game gets the key
  `loot-<install_id>-<raid id>-<open number>:<slot>`, so two PCs never share
  `loot-1:1`. The open number is saved in `TigerQuartermasterDB.loot_open_seq`,
  so a `/reload` never gives a key twice.
- The bot checks the binding after the envelope (`seq`, `kind`, `at`), so a bad
  value never blocks `acked_seq`. An event with a `raid_id` goes to that raid when
  the raid exists, is scheduled (not optional), is not cancelled, the event time
  is in its window and the `package_id` starts with `p<raid id>-`. An event with
  a binding that does not fit, or a `raid_id` or `package_id` that is null, zero
  or empty, is stored with no raid and `ambiguous = 1` (only when the event itself
  is valid). An event with a `raid_id` and no `package_id` follows the same rule
  while two raids run together: its raid id is not proof.
- A slot that has a raid keeps it: an `award`, `claims` or `given` event of a
  known `slot_key`, and a `loot_seen` that lists one, go to the raid of the slot
  before the name and the time are used, also after the 6 hour limit.
- An event with no `raid_id` (an older addon) goes to the one raid that its slot
  or its time names. When two scheduled raids that run at the same time can take
  its time (the window of a raid is 30 minutes before the start to 6 hours after
  the end) and its slot names none, it is stored with no raid and
  `ambiguous = 1`. The officer's state shows a note with the count. No settlement
  reads these events until an officer checks them.
- When two scheduled raids can take the time of a state request, the package is
  the raid that the request names, then the one raid that the officer signed up
  for, then the raid of the events just uploaded, then the raid of the last
  upload, then the latest start.

### Event kinds

| kind | When | Fields |
| --- | --- | --- |
| `roster` | Group change, every 5 minutes while in a raid group, and before each decision (see below) | `members`: list of `{ name, class, online, zone }`. `name` is the full in-game name without realm. `online` is required: a member without `online = true` counts as offline. `online` counts only for attendance: an offline member in the group can still claim and win. |
| `loot_seen` | The loot master's addon opened the loot of a boss corpse or chest | `boss` (name or `""`), `items`: list of `{ item_id, name, quality, slot_key }`. `slot_key` is `GUID .. ":" .. slot` so a second open of the same corpse does not repeat items. Items of quality 4 (epic) and up, and items on the prized list. `quality` is the WoW item quality integer (`0` to `7`); items with `quality >= 5` (Legendary and above) are prized automatically even when they are not on `prized`. The items of one event are the complete observed batch and one claim window. Only the loot master's addon writes it. |
| `claims` | The claim window of a batch closed: one event for each `slot_key` | `slot_key`, `batch_id` (of the `O` message), `item_id`, `name`, `opened_at` and `closed_at` (Unix seconds), `closed_by` (`timer`, `all_answered` or `manual`), `multi_slot` (true when the item can be worn twice: a ring, a trinket or a one-handed weapon that is not unique-equipped), `revision` (optional positive integer: `1` at window close, increased by `1` for each pre-delivery factual pass revision), `entries`: list of `{ name, claim, source, at, reason }`. `claim` is `main`, `offspec` or `pass`. `source` is `addon` (the raider clicked), `lm_self` (the loot master's own claim or factual pass revision), `lm_proxy` (the loot master set it for a player with no addon, or for a player who disconnected) or `timeout` (no answer, so `pass`). `at` is the time of the click, and `reason` is `""` or a short text (for a factual pass after close: `already-owned`, `breaks-set-bonus`, or `factual-pass`). The addon leaves out the `unusable` passes. A click of a sender that `Data.lua` does not list (a guest, a member who joined after the download, or a member who got raid rank during the raid) stays in `entries` with `guest = true` and a `main` or `offspec` claim; the addon never counts it, and a reload keeps it out of the counted claims. A factual pass before delivery writes a new `claims` event for the slot with a higher `seq` and `revision` before the new `award` event; the original `claims` event stays in the outbox. |
| `award` | The addon decided a winner, or matched a published Legendary assignment | `slot_key`, `item_id`, `name`, `boss`, `order` (nil when `assigned = true`), `season_id` (`season.id` of `Data.lua`), `ledger_revision` (`season.ledger_revision` of `Data.lua`), `selected_group` (the group name, nil when unclaimed or assigned), `contested` (true when the selected group has two or more members; false when assigned), `claimants`: list of `{ name, claim, group, included, reason, credit_before, turn_before, credit_after, turn_after }` (empty when assigned), `passes`: names the loot master removed (empty when assigned), `winner` (name or nil), `ledger` (`ordinary`, `prized`, `offspec`, or nil when unclaimed or assigned), optional `assigned` (`true` for a published Legendary assignment, omitted otherwise), optional `assigned_member_id` (member id from `assignments`, when present), optional `assigned_in_raid` (boolean: whether the assigned member was in the raid group at loot open), optional `revision` (integer above 1 for a corrected award, see "Corrected award"; absent for a decision) |
| `given` | An officer records an unclaimed trade (`how = "manual_unclaimed"`, see "Record a trade of an unclaimed item"), or the addon sees an item move to a player (master loot award, trade complete, or loot message) | `item_id` (or nil), `name`, `to` (in-game name), `how` (`master_loot`, `trade`, `loot_message`, `manual_unclaimed`), `slot_key` (when the addon matched an award, else nil). After a slot is confirmed, a duplicate for the same `slot_key` and the same `to` recipient is ignored. A later `given` for the same `slot_key` and a different `to` recipient is still written to the outbox so the bot records a `wrong_delivery` incident while keeping the first booking. |
| `handoff` | An officer pressed **Take over loot**, or the game made an officer the master looter | `to` (the in-game name of the officer who takes over: a character of the officer whose PC writes the event), `from` (the in-game name of the writer before; nil only when the raid has no writer yet) |
| `strategy_edit` | A raid leader or an assistant pressed **Save** in the strategy editor (not in the demo, and not on a PC that only received the edit) | `night` (`wednesday` or `sunday`), `boss_key`, `strategy_id` (the ID of the confirmed strategy that the edit starts from), `text` (the edit text, as in "Strategy edit message", with real `|` signs, at most 4,000 characters). One event for each Save. It never becomes a live strategy by itself: the bot makes a draft (see "Strategy edits"). |
| `guild_roster` | An officer's addon has a complete offline roster of the guild that `Data.lua` names, and the roster changed or 6 hours passed | `guild` (`Tiger Team`), `count`, `names`: the character names without realm, at most 1,000. Optional `levels` in name order. No rank, note or online state. See "Guild roster review". |

Rules for the fields:

- **Group names** of `selected_group` and of each claimant's `group`:
  `main` and `offspec` for an ordinary item, and `qualified main`,
  `recruit main`, `qualified offspec` and `recruit offspec` for a prized item.
  A claimant who passed has `claim = "pass"`, and `group` is the group of the
  claim that it had before the pass, or `""` when it had no claim.
- **Claimants.** The addon lists the members of the selected group first, in
  ranked order, with `included = true`. Then it lists the claimants in a
  lower group and the members who passed, with `included = false`. Last, it
  lists the claimants that it removed before it chose the group, with
  `included = false` and one of these exact reasons: `Not eligible for loot.`
  (the game's master loot list does not have the member),
  `already won copy in batch` (see "Two copies of an item") or
  `Did not reconnect before raid end.` (rule 4: the member won, stayed
  offline, and did not reconnect before the raid ended, so the item goes to
  the next claimant with no credit change for the member). The addon never
  removes a claimant because the member is offline before that: a disconnect
  does not cost the loot, and the addon does not write
  `Not eligible for loot.` only because a member is offline. The bot accepts
  `Did not reconnect before raid end.` only for a member whom the group of the
  award lists offline.
- **Credit and turns.** `credit_before` and `credit_after` are exact
  fractions as text, `"num/den"`, with `-` before a negative numerator and
  `"0/1"` for zero. `turn_before` and `turn_after` are the turns. For the
  members of the selected group they are the values before and after this
  award. In a contested award each member gains 1/N, and the winner spends 1
  and takes the next turn of the ledger. An award with one member in the group
  changes nothing. For a claimant outside the group, the after values are the
  same as the before values, or both are nil when the claimant has no record.
- **`order`** starts at 1 and counts every item of the night that gets an
  `award`, with no gaps. It is one sequence for the whole night across PCs: an
  addon starts after the highest `order` in the `awards` of `Data.lua`, and a
  stand-in moves past the orders that it receives in addon messages. The bot
  sorts by `order`, then by `slot_key`.
- **`ledger_revision`** is the value from `Data.lua` and stays the same for
  the whole night. Do not send a local revision. The bot does not need it: it
  tracks the revision that each of its own bookings leaves.
- **`season_id`** is `season.id` from `Data.lua`. An award with no season in
  `Data.lua` cannot be booked. `Data.lua` has one season: only the open
  season's ledgers are live in a raid (loot rules 12, 18, 19 and 36; see
  "Loot seasons"). The addon names that season for every award, whatever the
  item is. The bot decides the season of an item from its mapping, so an
  item that is mapped to the open season books, an item with no mapping
  waits, and an item that is mapped to a closed season is a `conflict` for the
  officers (see "Season of an item"). An award that names a closed season or
  no known season is also a `conflict`: the bot never books in a closed season,
  and the closed ledgers and their revision never change (rule 12). The raid
  is stale only when no award of the night names the open season.
- **Written before.** An event of an install is written before another event
  of the same install when it has a lower `seq` and an `at` at or before the
  other `at`. Two events can have the same `at` (one second), so the bot
  never uses `at` alone. An event with a higher `seq` than an award never
  belongs to that award.
- **The group of an ordinary decision.** Before the addon decides or decides again, it
  writes a `roster` event with the group that it uses, unless its last `roster`
  event has that group. The bot takes, for each award, the `roster` event of
  the same install with the highest `seq` that was written before the award.
- **Deliveries.** A `given`, `award` or `claims` event belongs to the raid of
  the first trusted `award` or `claims` with the same `slot_key`, before the
  time window picks a raid. This holds inside the window too: two raid windows
  can overlap, and a late delivery of the first raid is also inside the window
  of the second raid.
  Each ordinary award waits 6 hours for its delivery (rule 6), counted from the award, so
  the delivery counts when it comes inside that limit and the bot received it by
  the deadline of the raid. An event with no slot, or with a slot that no
  `award` or `claims` of a raid has, belongs to no raid.
- **Handoff.** The addon writes `handoff` when the officer presses **Take
  over loot**, and then a `roster` with its group.
- **Claims before the award.** The addon writes the `claims` events of a
  batch when its window closes, before the `award` of item 1. The bot uses,
  for each `slot_key`, the `claims` events from the deciding (writer) install
  that were written before the award. The first one with `revision` 1 or none
  is the close of the window and locks the claims. Every later event is an edit
  after the close, also one with no `revision` or a repeated `revision`. An
  edit counts only as a factual pass (rule 14) or the undo of one; Pass cannot
  change to Need or Offspec, and Need cannot change to Offspec.

### Legendary chain events

Apply this contract to a raid with an active chain. The bot can designate an
install as writer only if the install has a stored binding for this raid
and its `snapshot.id`, with `DATA_SCHEMA = 3` and an addon version at or
above `min_writer_version`. Apply the gate to the first writer and to every
handoff, including a game-driven change. An unsupported install supplies
evidence only. The current addon refuses to give the role to, or take it
from, an install whose presence version is below the minimum. A `given`
with `how = "master_loot"` from an install of a linked officer that fails the
stored package gate has authority `unsupported_master` and counts as a
physical wrong receipt. It can make a
linked recipient a holder. Record "given by an unsupported addon". An
unsupported `given` without that officer link and a non-writer's `given`
from a supported install are incidents only.

The uploader sends the version of the addon that wrote the saved file as
`addon_version` in the sync body or as a state query parameter. To request
a chain package it also sends `install_id`. The bot stores the package
binding for that install before returning the package.

Every writer event of the raid carries `raid_id`, `snapshot_id`,
`install_id`, `seq` and `rseq`. Keep `package_id` on raid events. `seq`
still orders the install's outbox. `rseq` starts at 1 for each install and
raid. It counts roster, loot, claim, award, delivery, chain, handoff and
raid-end events of that writer. Keep the counter across reload. Events
outside this raid do not use its counter. Keep the current walk even when
the bot acknowledges its outbox events. Store the current walk in the saved file separately from the unacknowledged outbox, with its copy order, attempts, passes, codes and evidence. Reload restores it before the writer can offer or give an item.

A precursor entry in `loot_seen.items` adds `source_guid`, `copy_key`, and
the `candidates` array of master-loot character names at loot open. Freeze the roster, game
candidates and possession at that point. An empty or missing game list
does not exclude anyone. An offline main in the frozen group is present.
An online main missing from a nonempty game list is skipped.
Save peer versions and possession in `chain_raids[raid_id].presence`.
Save the last authorized writer as `observed_writer`. Use that name to
find the prior status if Master Looter changes during reload.
When the new writer reopens an inherited `seen` copy, record its own
`loot_seen` and roster references. Keep the copy key and inherited
loot-open exclusions.

The copy key is `raid_id:source_guid:item_id:n`. The game supplies the
source GUID from the loot slot. Number copies of each item on that source
from 1. On reopen, match undelivered copies in `n` order to matching slots
in game slot order. Give can use any matching slot of that source to
deliver the decided copy. Keep the same key for every pass, award and
delivery, also when the game changes the slot. Never reuse a copy key after the item leaves the loot window, including when
the writer takes custody. Hold the item if the GUID is missing or if a change
in the count has no explanation. A reload or handoff never restarts a decided copy.
Use presence and lootability from the first loot open on every reopen. The
new writer uses the inherited `CS.loot_open` rows and keeps their original
`roster_ref`. It records a new `loot_seen` for each reopened inherited copy,
including an exhausted copy. A nonempty candidate list with no chain mains
stays nonempty. Use `(No chain candidates)` in the new `loot_seen` when the
inherited snapshot has a nonempty game list and no lootable chain main.

All rows below except `raid_end` also carry `chain_id`, `copy_key`,
`slot_key` and `attempt`. Keep the same identity on matching `given`
events and on the one-item fallback claims and award.

| Kind | Extra fields |
| --- | --- |
| `chain_start` | `roster_ref`, `loot_seen_ref` (each `install_id:seq`), `possession` (member IDs from the bound presence reports). |
| `chain_offer` | `offer_no`, `code`, `member_id`, `main`, `window_sec` (60), `deadline` (writer clock), `renewed` (true after handoff, absent on the first send). |
| `chain_reply` | `offer_no`, `code`, `member_id`, `sender` (game character), `answer` (`keep` or `pass`), `source` (`addon` or `whisper`), `received_at`. Store no raw whisper. |
| `chain_timeout` | `offer_no`, `member_id`. The open offer times out at its deadline and the member keeps the copy. |
| `chain_exhausted` | No extra fields. The bot verifies that no eligible candidate remains before it accepts fallback claims. |
| `chain_fail` | `member_id`, `evidence = { kind, roster_ref, at }`. The kind is `left_group` or `offline_at_end`. |
| `award` with `chain = true` | `item_id`, `winner_member_id`, `winner` (main), `walk` (the ordered offer and exclusion record). A chain award has no ledger, credit, turn or ordinary batch order. |
| `raid_end` | `final_rseq` (includes this event), `handoffs` (rows of `from_install_id`, `to_install_id`, `last_rseq` seen from the old writer), `copies` (list of precursor copy keys seen, possibly empty). |

Start the walk after the normal claim window closes. Keep at most one
chain offer open per raid. Begin the next copy after the earlier copy's
award. Choose the first present, eligible member in the frozen list,
qualified members before recruits. Use the same exclusion check for the
walk, fallback claims and Give. Exclude a member for snapshot ineligibility,
holder or unresolved status, a delivery in this raid, winning another
copy of this precursor in this raid, a pass or proven failure for this
copy, or possession at loot open. Disable proxy pass and Give while an
offer is open. The writer saves a unique four-character code before sending
each new offer. The alphabet omits 0, O, 1, I and L. Reuse the code only
when renewing the same offer. Check that the reply follows the matching
offer and precedes its next transition in that install's sequence.
In the addon, confirm a pass for the same copy, code and deadline. Cancel
the confirmation if the offer changes. Keep the original deadline.

If the walk is exhausted, record that result in the copy's walk and open
a one-item claim batch for the same `copy_key`. Mark the precursor as prized
even at quality 4. Check the exclusions again. The normal prized rules
apply to the fallback, including credit, turns and unclaimed items. Keep the
closed fallback claims in the saved walk alongside `fallback_closed_attempt`
and `fallback_order` while the copy waits for an earlier award, so reload
after outbox acknowledgement retains them; hold the copy if the saved claims,
order or an earlier saved-order award is missing on reload. If an officer
requests End raid or leaves the raid group as writer while a blocked
`exhausted` copy is waiting on an unresolved earlier award, move that copy
(and any remaining `seen` or `failed` copies on the walk) to `held` without
clearing custody or reopening claims, then write `raid_end` with all seen
copy keys. Resolving the earlier award after `raid_end` emits no `claims` or
`award` event for the held copy.

### Legendary raid reports

Only End raid or the end of the raid group closes the walk. The planned
raid end does not close it. A writer who loses the role does not write
`raid_end`. The next accepted handoff closes that writer's term at its
`last_rseq`. A returning writer records another handoff and continues its
per-install raid sequence. The active writer records `raid_end` at the
end of the walk. A report reconciles when it has every valid `rseq` through
each term's end and the final writer's `raid_end`. The reported copy keys must match the
stored `loot_seen` copies. An acknowledgement can include refused events.
A refused event never fills a gap. Count identical copies once. A conflict
at the same install and `rseq` keeps the report incomplete and opens an
incident. Show the missing sequence ranges for each writer.

For a raid with chains, a gated writer can report zero copies even without a
loot window or handoff. Its report still needs the sequence of its raid
events. A handoff carries `from_install_id` and `last_rseq`. An initial
handoff can name the old loot master in `from`. It has no `from_install_id`,
`chain_status` or `held_copy`, and `last_rseq` is zero or absent. A later handoff carries `chain_status`
from the prior writer's `CS`, or `held_copy` if the new writer cannot recover
the open walk. In the outbox, use JSON arrays of objects named `copies`,
`loot_open`, `offers`, `passes`, `failures`, `holders` and `codes` inside
`chain_status`, with an optional `active_copy`. Use the CS row field names.
Use booleans for `possession`, `lootable` and `custody`. Leave unknown values empty.

Events after the writer's `final_rseq` do not extend the completeness range.
A conflicting duplicate still keeps the report incomplete.
Fold a later `given`, including a custody trade, as a late delivery fact.
Record any other kind after the end as an incident.

A handoff records the last observed sequence of the old writer. A gap in
the old writer's upload stays visible. After the evidence deadline, a GM or
Loot & Gear Officer can close that writer's part as lost with a reason.
The report can then be `reported_with_gap`. Keep the gap visible. A later
complete upload can make it `reconciled`. A lost-writer record changes no
award, holder or position. Keep all late facts. Stand-in import keeps the
original install, raid, writer and event sequences and records the
importing officer. It does not transfer install ownership or credentials.

After the evidence deadline, an incomplete raid is unreported. A later
raid's offer and permanent copy record name the unreported raids from its
package. The walk continues while they are missing.

### Guild roster review

The officer's addon reads the complete in-game roster with offline members (`Client.guild_roster`). The craft code already needs
it. When the roster is complete, the player is an officer, `Data.lua` is synced and the roster guild is the guild of `Data.lua`,
the addon queues one `guild_roster` event with the character names. It waits while an earlier `guild_roster` event is not
acknowledged. It queues a changed roster at most every 10 minutes, and an unchanged roster every 6 hours. An incomplete roster
(the game still loads it, the offline rows are hidden or the member count changed during the read) queues nothing.

An optional `levels` array follows the same order as `names` and has exactly
`count` entries. Each entry is an integer from 1 to 60, or 0 when the game
did not give a readable level. Omit the array if no level is known. A level
change follows the same ten-minute limit as a name change. Older scans with
names alone remain valid. A missing or invalid level gives no evidence about
the character's level. It cannot exclude a member from attendance or signup results.
Use only the latest accepted scan and an unambiguous character match.
Show when the scan took place. A roster level is not a level at raid time.
It changes no linked character, role or attendance record.

The bot stores the event as evidence like every event. The route is `POST /api/addon/sync`, so the device of a current officer or
GM is the only way in. The bot checks pending scans at sync and every five minutes for up to 48 hours. It checks the device and officer rank again.
A rejected scan does not block an earlier complete scan.

- The guild must be `Tiger Team`. The scan must not be more than 5 minutes ahead or 12 hours old, and it must be newer than the
  last scan that was applied. A repeat, an older file or a second officer's scan of the same second changes nothing.
- The scan must name at least half of the members who have an active linked character, when there are 4 or more. A smaller scan
  is read as partial and decides nothing.
- A member is on the roster when any active character of the member is on it. A member whose main left but whose alt stays is not
  flagged. Archived characters, members who left Discord and members without linked characters are not checked.
- A member with no active character on the roster gets one open flag. The officers channel gets the list of flags for each
  scan, split into pages when necessary. The notice lists the member and the characters that were not found, and says how to check in game. A flag is never
  announced twice. Without an officers channel the flags wait. Nothing is posted anywhere else.
- A later scan with one of the member's characters closes the flag by itself and posts one short line to the officers channel.
  A member who left Discord or has no active character closes the flag with no line. A later mismatch opens a new flag.
- The bot changes no rank, archive, sign-up or loot record, and changes a character name only when it is certain (see "Character talents"). The officers decide what a missing member needs.

## Loot seasons (rules 12, 18, 19, 20 and 36)

- **Decision: only the open season is live in a raid.** `Data.lua` carries the
  ledgers, the turns and the `season` of the open season only, and the addon
  decides every drop with them. `Data.lua` also lists the season of each mapped
  item (`item_seasons`). The bot owns the season of an item (`qm_items.season_id`)
  and settles by that season. This keeps one ledger set in the addon and one place
  (D1) that owns the season of an item.
- **An old-season item that drops in a raid** (an item that is mapped to a
  closed season) is refused in the addon and in the bot (rule 12). The addon changes no local ledger for it, holds no later
  award, and counts no won copy. The bot books nothing for it: its award is a
  `conflict` with a note and an incident for the officers. The policy (section 6)
  lets an old item use its old ledger; that needs the closed ledgers and a
  season id for each decision in the addon, and that is not built. Until then an
  old-season drop in a live raid is an officer conflict that the officers
  record by hand, and officers map new items to the open season.
- **Opening a season.** The first season draws one seeded order, once (rule 20).
  A season opened with a new name has no new draw: each ledger copies the
  closing ladder (higher credit first, then the old turn) as the new turns, and
  all credit is zero. The closed season never changes (rule 12). Members with a
  record keep their place. Members with no record join at the back, by join
  time, then member id. The change waits while any old-season award is pending
  (rule 19): a drop that is not delivered, a raid with unsettled addon awards, and
  a raid of the season that started and can still upload (the bot trusts events
  until 6 hours after the planned end). A raid keeps the season that was open
  when it was planned (`raids.season_id`). A season change moves future raids.
  In the 30 minutes before a scheduled raid starts, a frozen active Legendary
  list blocks rollover. The package ID, ledgers and list keep the same season. The close is one guarded write that fails when an award
  became pending, or when the ledgers changed after the inherited order was read. The first raid after the change downloads the new season in
  `Data.lua`. Each season's checked `qm_seasons.opening_order.prized` also sets
  the starting Legendary priority order for that season (no new draw and no
  reconstruction from past wins). Legendary priority stays fixed throughout the
  season across all chains and both crews; late enrollees, including recruits
  without a ledger account, join the back under their stable `member_id`.
  Opening a new season moves Legendary priority to the new season's opening
  Prized Main Spec order while preserving existing Legendary ownership, chain
  progress, item mappings, earlier seasons' records, and already frozen raid
  snapshots.
- **Closed-season precursors.** Check `item_seasons` before a Legendary offer
  or fallback. The bot saves precursor mappings with the raid snapshot. Repeat
  downloads, delayed replay and fallback settlement use the original mappings.
  If the precursor had no mapping at freeze, rule 18 still holds a fallback
  award until an officer maps the item. Other items keep the normal catalogue
  rules. Use the item ID first, then the exact name if there is no ID
  mapping. Send a closed-season drop to officers without an automatic award.
  Retain confirmed receipt evidence. Leave both seasons' ledgers unchanged.
- **Mapping items.** With one season, a new drop maps to it at once (rule 31).
  With two or more, a new drop has no season until an officer maps it (rule 18).
  The season of each mapped item is part of the bot's records and of `Data.lua`
  (`item_seasons`), so the addon refuses an item of a closed season too. Every
  client shows it the same way: no winner, no give-to, and a delivery of it is
  never a wrong recipient, also on a follower (the writer's award message has a
  last field that marks it, and an older reader ignores it) and after a reload.
- The sim covers the rules: the oracle, the bot and the addon agree on a
  variant that is mapped to the open season after the raid, and the bot's
  season change gives the oracle's order (`apps/bot/test/core/sim`).

## Downloaded state written by the uploader

File: `Interface/AddOns/TigerQuartermaster/Data.lua`, listed last in the
TOC before `Main.lua`. The uploader replaces it in one atomic rename.

```lua
TigerQuartermasterData = {
  schema = 3,
  generated_at = 1795651300,
  acked = {                         -- the acked seq of each install (game account) of this PC
    ["q8f3k2..."] = 41,
    ["w7d1m9..."] = 12,
  },
  guild = "Tiger Team",
  raid = { id = 512, title = "Wednesday raid", starts_at = 1795651200, ends_at = 1795658400 },  -- or nil
  package_id = "p512-3",            -- or nil; written on each raid event with raid.id
  characters = {                    -- active raid-rank characters of members with a ledger record
    { name = "Alder Stone", member = "Alder", member_id = "123456789012345678", class = "WARRIOR", main = true,
      role = "tank", spec = "protection", qualified = true },
  },
  prized = { 17063, "Thunderfury", ... },  -- numeric item_id values (matched first) and fallback item names on the prized list
  snapshot = { id = "snapshot-512", version = 3 },
  min_writer_version = "1.2.3",      -- illustrative format, not an activation version
  chains = {                       -- arrays, also for numeric IDs
    { id = 1, name = "Taldramir, the Whispering Wood", version = 1, precursor_id = 266151, possession_ids = { 266151, 266152, 266153 },
      classes = { "PRIEST", "SHAMAN", "DRUID" }, roles = { "healer" },
      candidates = {
        { member_id = "synthetic-1", main = "Syntheticmain", position = 1, tier = "qualified",
          eligible = true, interested = true, holder = false, unresolved = false },
      },
    },
  },
  unreported_raids = { 511 },
  raid_reports = {
    { raid_id = 510, state = "reported_with_gap", writers = {
      { install_id = "synthetic-writer-one", through_rseq = 4, unknown_tail = true, lost = true, missing = { { first = 2, last = 4 } } },
    } },
    { raid_id = 511, state = "incomplete", writers = {} },
  },
  item_seasons = {                  -- optional: the season of each item that an officer mapped (rule 12)
    { item_id = 12640, season_id = 2 },
    { name = "Band of Accuria", season_id = 2 },  -- an item that an officer mapped by name: it has no id yet
  },
  season = { id = 3, ledger_revision = 57 },
  ledgers = {                       -- exact credit as "num/den" text
    ordinary = { { name = "Alder Stone", credit = "1/3", turn = 4 }, ... },
    prized   = { ... },
    offspec  = { ... },
  },
  next_turns = { ordinary = 31, prized = 29, offspec = 30 },  -- the next unused turn of each ledger
  awards = {                        -- every award of the current raid that the bot has
    { slot_key = "...", item_id = 12640, name = "Lionheart Helm", boss = "Ragnaros", order = 3,
      winner = "Alder Stone", ledger = "ordinary",          -- winner and ledger are nil when unclaimed
      state = "pending" | "delivered" | "unclaimed" | "conflict" | "undelivered",
      given_to = "Alder Stone",                             -- or nil
      claimants = { { name = "Alder Stone", claim = "main", group = "main", included = true, reason = "Wins: highest credit.",
                      credit_before = "1/3", turn_before = 4, credit_after = "-1/6", turn_after = 31 } },
      passes = { "Birch Vale" } },
  },
  notes = { "2 names in the group have no character: Bob, Cy" },
  records = {                       -- officer records from D1, read only in the addon (see "Officer records")
    incidents = { { id = 7, kind = "wrong_delivery", raid_id = 512, item = "Lionheart Helm", slot_key = "...",
                    member = "Alder Stone", from = "Alder Stone", to = "Birch Vale",
                    summary = "Lionheart Helm: Lionheart Helm was given to Birch Vale, but the rule picked Alder Stone. Nothing was booked.",
                    recorded_by = "Quartermaster", at = 1795655000, resolution = nil, resolved_by = nil, resolved_at = nil } },
    bench_marks = { { kind = "bench", raid_id = 512, member = "Cedar Moss", member_id = "123456789012345679",
                      from_minute = 0, to_minute = 90,
                      summary = "Bench from minute 0 to minute 90 after the scheduled start (90 min).", at = 1795651500 } },
    corrections = { { id = 8, kind = "correction", ... } },   -- the same fields as incidents
  },
}
```

- **`acked`** has one entry for each install of the PC: one PC can have
  several game accounts, each with its own saved file and `install_id`, and
  they share one `Data.lua`. The bot lists every install that belongs to the
  device of the token (see "Who may sync"). The uploader writes the map with
  the bot's value for each install, and adds each other install that it synced.
  There is no single `acked_seq` in `Data.lua`: an addon that read the acked seq
  of another account could drop its own events before they reach the bot.
- **`prized`** lists numeric `item_id` values (matched first) and fallback
  `item_name` strings on the published prized list.
- **`snapshot`** identifies the frozen package and its snapshot version.
  Build the chain list from values as of freeze, including main, role, raid
  rank and the active chain version. The wire format is unchanged (schema 3).
  Each candidate carries `member_id`, `main`,
  `position` (the member's fixed Legendary position for the raid's loot season,
  shared across chains and crews, from the season's checked
  `qm_seasons.opening_order.prized` plus late enrollees including recruits
  without accounts, with no new draw and no reconstruction from wins), `tier`
  (`qualified` or `recruit`), `eligible`,
  `eligibility_reason` when ineligible, and the `holder` and `unresolved`
  flags. The optional `last_change = { kind, by, at }` gives the last main
  or role change. The kind is `main` or `role`. Include all active members of
  raid rank who have a linked main. The `interested` flag controls offers.
  The same candidate rows supply eligibility for fallback claims.
  A pending award with no proven failure stays unresolved.
- **`min_writer_version`** is the package and handoff version floor.
  Set `Store.DATA_SCHEMA = 3` independently of the saved file schema.
  Only eligible installs get a chain raid package. Do not build a schema 2
  package for that raid. The uploader reads the new package and event
  fields without changing their identity.
- **`unreported_raids`** lists the IDs of earlier raids past the evidence
  deadline with incomplete reports. The package's `raid_reports` array has rows of
  `raid_id`, `state` (`incomplete`, `reported_with_gap` or `reconciled`)
  and `writers` with gaps. Each gap has `install_id`, `through_rseq` (the
  last known minimum or final sequence), `unknown_tail`, `lost` and
  `missing` (inclusive `{ first, last }` ranges). Use the same three
  states in the loot record and view.
- **Historical assignments (rule 32).** Schema 3 omits `assignments`.
  Replay assignment evidence only for closed raids by snapshot version.
  Refuse it for a new raid. The cutover requires no active assignment and
  no frozen, active or unsettled raid with an assignment snapshot.
  `qm_assignments` is read-only. Keep SyncBus award field 17 empty, with
  field 18 for revision and field 19 for the closed-season mark.
  The quality-5 prized rule stays.
- **`item_seasons`** (optional, schema stays `3`) lists `item_id` and `season_id`
  of each item that an officer mapped to a loot season (rules 18 and 31). An
  item that an officer mapped by name only, with no id yet, has an entry with
  `name` and `season_id` instead (the bot matches the exact trimmed name at the
  first drop). Only the open season (`season.id`) is live in a raid (rule 12).
  An item that is mapped to another season has no winner in the addon (the
  record is a no-claims record that says the officers record it by hand, and
  the loot master is not asked to give it), changes no local ledger, holds no
  later award, and counts as no won copy. The bot refuses its award, and the
  officers record it by hand (`/officer loot incident`). An item with no entry follows
  the normal rule: with two or more seasons the bot holds its award until an
  officer maps it (rule 18). A package without the list has no such item.
- **`ledgers`** list every account of the open season of a member who is
  still in the guild, and also each new member of the raid who has no account
  yet, with credit `0/1` and the turn that the bot will give them (see "New
  members"). So every claimant is in every ledger, and the addon needs no turn
  of its own for a missing name.
- **`characters`** list only members with a record in `ledgers`. A member who
  joined the guild after the raid's planned start is not listed, so the addon
  gives that member no turn of its own. `member_id` is the stable id of the
  member, the same for each character of the member. `role` is `tank`,
  `healer` or `dps` (melee and ranged are `dps`). `spec` is the spec of the
  character, or `""` when none is recorded. `role` and `spec` of the main
  character are the approved main spec and role: they lock at the raid's
  planned start. `qualified` is true when the member has six credited raids
  that ended before the raid's planned start (policy section 2). It is the
  same for each character of the member.
- **`next_turns`** is the turn that the next contested winner of each ledger
  takes. It is above every turn of the season, also the turns of members who
  left the guild, so the addon never uses a turn twice. The addon reads it and
  never computes an order of its own.
- **`awards`** list each award of the current raid, settled or not. `pending`:
  the bot has the award and has not settled it; the ledgers in this file do not
  include it. `given_to` is the player that a matching `given` names, when the
  bot has one. An officer note for an unclaimed trade uses the separate optional field `reported_to`. `delivered`: booked; the ledgers include it. `unclaimed`: nobody
  claimed it. `conflict`: not booked; an officer checks it and records an incident in Discord.
  `undelivered`: no delivery to the winner was seen within its time limit; not
  booked. An addon that loads mid-raid rebuilds the night from this list: it
  marks each slot as seen, starts its `order` after the highest one, and applies
  each `pending` award whose `given_to` is the winner to its local ledgers, in
  `order`, as if it had seen the delivery.
- **`claimants`** and **`passes`** are the same lists that the addon sent in
  the `award` event (see the event table): the claimants with `claim`, `group`,
  `included`, `reason` and the credit and turns before and after, when the
  addon sent them, and the names that the loot master removed. They are empty lists when the bot has no `award` event
  for the slot. An addon that rebuilds a pending award from this list needs
  them for exact credit, because the winner alone does not tell who else
  claimed. An award that the bot settled keeps its lists too.
- **`notes`** name the unmatched names of every roster of the raid and the
  latest notes of refused awards.
- **`records`**: see "Officer records" below.

### Officer records

`records` holds the officer-side records of D1, the official record (loot
policy rules 23 and 24). The addon shows them read only and never changes
them. It has three lists. Each list is present, and it is empty when there
is nothing:

- **`incidents`**: the incident ledger. The bot lists the incidents of the
  current raid and every open incident of any raid, newest first, at most 50
  (with `corrections`). Fields: `id` (the incident number that officers use in
  `/officer loot resolve`), `kind` (`wrong_delivery`, `undelivered`,
  `conflict` or `other`), `raid_id` (or nil), `item`, `slot_key` (or nil),
  `member` (the from player, else the to player, or nil), `from` and `to` (main
  character names, or nil), `summary` (the item name, a colon and what
  happened), `recorded_by` (the officer's main character, or `Quartermaster`
  when the settlement recorded it), `at` (Unix seconds), `resolution`,
  `resolved_by` and `resolved_at` (nil while the incident is open).
- **`bench_marks`**: the bench marks of the current raid (none when `raid`
  is nil), by name. Fields: `kind` (always `bench`), `raid_id`, `member` (main
  character name), `member_id`, `from_minute` and `to_minute` (minutes after
  the scheduled start, rule 16), `summary` and `at`.
- **`corrections`**: incidents of kind `correction` (rule 23), with the same
  fields as `incidents`.

The bot writes an incident by itself for each award that the settlement does
not book (`conflict` or `undelivered`), and a `wrong_delivery` incident with
`from` and `to` when the item went to another player than the winner. The
facts of an incident never change, and it gets at most one resolution. An
incident never changes the ledgers. `Store.normalize_records` reads these
lists by their names, and also a flat list.

The uploader also keeps a local archive (rule 24): in its config folder,
`archive/raid-<id>.jsonl` gets one JSON line for each event that it sent and
each record of `records` that it got. An event goes to the file of its own
`raid_id`; an event with none goes to the raid of the state when its time is
in that raid's window (`no-raid.jsonl` otherwise, and for a record with no raid). Each line has `key`
(`event:<install_id>:<seq>` or `record:<list>:<SHA-256 of the record>`),
`type` (`event` or `record`), `install_id` or `category`, `archived_at` and
`data` (the event or the record as JSON). A line is written once; a record
that changes, such as an incident that gets its resolution, is a new line.
The uploader never changes or deletes the archive.

There is no `plans` list in schema 3: the claims come from the claim window.
If `Data.lua` is the placeholder, the addon is in raider mode. If `Data.lua`
or the saved file has another `schema` (for example a schema 1 file of
version 0.4), the addon shows its version mismatch prompt.

## HTTP API (Worker)

All routes are under `https://tigerteam.gg/api/addon/`. Bodies are JSON.
Errors use `{ "error": "<code>" }` with a 4xx status.

### Linking a PC (no code to type)

The normal path needs no typing:

1. The uploader starts with no token. It calls `POST /api/addon/link/start`
   with `{ "install_name": "<computer name>" }` and gets
   `{ "request_id": "<opaque>", "poll_secret": "<64 hex>", "url": "https://tigerteam.gg/officers/addon/link/<request_id>", "expires_in": 600 }`.
   The route allows 10 tries per client address, and 100 in total, in each
   10 minute window. More tries get `429 too_many_requests`.
2. It opens `url` in the default browser. The officer is already logged in
   with Discord (or logs in). The page shows the computer name and one button,
   **Link this PC**. Only an officer or the GM can press it.
3. The uploader polls `POST /api/addon/link/poll` with
   `{ "request_id", "poll_secret" }` every 2 seconds. It gets
   `{ "status": "pending" }`, then `{ "status": "linked", "token": "<64 hex>", "member": "<display name>" }`
   once, or `{ "status": "expired" }`.

D1 stores only hashes of `poll_secret` and the token. A request is single-use
and expires in 10 minutes. The token is made by the first poll after the
officer clicked, and only that poll gets it. A wrong `poll_secret`, an unknown
`request_id`, a used request and an old request all get `{ "status": "expired" }`.
A request has 400 polls in a 10 minute window, and a client address has 1200;
more get `429 too_many_requests`.

The page checks, when the officer clicks, that the Discord session belongs to
the GM or an officer who is still in the guild. The click is a form `POST` with
a same-origin check and a signed form value, so another site cannot send it.
The page is under the events app sign-in, which sends the officer back to the
page after the Discord login.

### `POST /api/addon/link` (fallback)

For a PC with no browser: body `{ "code": "ABCD-1234", "install_name": "..." }`
with a code from `/officer addon link`. Same response as a linked poll.
An officer can revoke a device with `/officer addon unlink`, which also
cancels a code that was not used yet and each browser link request that the
officer confirmed and that no poll took yet. So no token comes after an unlink. The route allows 10 tries per client
address, and 100 in total, in each 10 minute window. More tries get
`429 too_many_requests`.

Every limit counts the client address first. A try that the address limit
refuses does not count in the shared limit, so one address cannot use up the
tries of the others.

### `POST /api/addon/sync`

Header `Authorization: Bearer <token>`. Body
`{ "install_id": "...", "addon_version": "0.14.16", "events": [ ...outbox events... ], "raid_id": 512 }`, at most 500
events. `raid_id` is optional. The uploader omits `addon_version` when the saved file has no version. When two raids are active, the state in the reply is
the package of that raid, or else of the raid that the uploaded events named. The bot stores the new events in one D1 batch and returns the state.
It books nothing during the request:

```json
{ "acked_seq": 41, "state": { ...same fields as TigerQuartermasterData... } }
```

`acked_seq` is the acked seq of the install of this request. `state.acked`
has it too, with the acked seqs of the other installs of the device. The
uploader writes `state` to `Data.lua`. The reply includes the same officer-only
`bench_nights_30d` map as the state request.

### `POST /api/addon/legendary/import`

An officer uses this route to upload one raid from another officer's saved
file. The uploader parses the file and sends `raid_id`, the original
`install_id` and the original `events` in the sync body format. Each event
names the same raid. Use the importing officer's token. Only the Guild
Master or Loot & Gear Officer can import. The bot verifies the original
install and package binding. It records the importing officer and keeps
the original event identity and writer. It returns the number of stored
and refused events. A repeat of the same events adds no evidence.

### `GET /api/addon/state`

Same auth. Returns `{ "acked_seq": n, "state": { ... } }` with no upload.
Only officers, including raid leads, can read `state.bench_nights_30d`.
It maps confirmed main character names to the number of official, settled
raids with a bench mark in the last 30 days. It excludes held raids.
A missing name has no confirmed count.
`?raid_id=...` picks the package of that raid when it is a scheduled raid in its
window. When two raids are active and no raid is named, the package is the raid that
the officer signed up for, else the raid of the officer's last upload, else the raid
that starts later. `acked_seq` is for the install in the query `?install_id=...`. With no query
the bot uses the install that this token uploaded last. An install of another
device is `409 install_in_use`.

Errors: `401 unauthorized` (no token, unknown token, revoked token),
`403 not_allowed` (the member is no longer an officer or the GM),
`409 install_in_use` (the `install_id` belongs to another device),
`409 conflicting_seq` (two events in the same save or request share a `seq` with different payloads; identical duplicates remain idempotent),
`400 bad_request`, `400 too_many_events` (more than 500), `413 too_large`
(body over 256 KB), `429 too_many_requests` (link, link/start and link/poll only). `acked_seq` is the
highest `seq` such that every `seq` from 1 up to it is stored for that
install. An event that the bot cannot read is stored too, so it does not hold
`acked_seq`, but the bot never uses it. When pending events remain unacknowledged
because of a sequence gap, the uploader surfaces the gap as a sync error instead
of reporting a clean sync.

### `POST /api/addon/bench`

Use the officer uploader token. The server checks officer access again after
it reads the body. Send at most 32 KiB with `command_id`, optional `raid_id`,
`character_name`, `from_minute` and `to_minute`. Use the full confirmed guild
name. Without an ID, exactly one official raid must be in progress.
Use integer minutes from the scheduled start. The start must be at least 0.
The end must be later than the start and at most 600. A new command replaces
the member's span for that raid. This does not extend the attendance credit
window. Repeat the same command ID and body to retry. A different body with
the same ID gives `409`.

## Rules the bot applies

- **Who may sync.** Any officer or the GM, checked at each call and again in
  the batch that stores the events. The first upload of an `install_id` binds
  it to the device of that upload. Another device that sends the same
  `install_id` stores nothing and gets `409 install_in_use`, so no device can
  add events to the install of another officer. The settlement reads an event
  only from the device that its install belongs to. The regular loot master can be away, so a
  stand-in officer must be able to run loot with no setup on the night beyond
  the one-time link. The replay check keeps a stand-in from changing the rules.
  The settlement uses only events from devices that are still linked and whose
  member is still an officer or the GM. So unlinking a PC before its raid is
  settled removes that PC's evidence. The bot records each booked award for
  the officer whose device sent the `award`.
- **Names.** A name matches a character when it equals
  `first_name || ' ' || last_name`, case-insensitive, without spaces at the
  ends. A one-word name matches `first_name` only when exactly one character
  has it. For claims and deliveries the bot uses the characters of `Data.lua`
  (active raid-rank characters). Unmatched names go to `notes`. They never fail
  a sync.
- **Attendance.** The window is the first 120 minutes of the planned raid, or
  the whole raid when it is shorter. A `roster` that lists the member with
  `online = true` holds from its time to the time of the next `roster` of the
  raid, and for 5 minutes at most. The bot counts the seconds of that span
  inside the window. A `roster` at or after the end of the window counts
  nothing, because time after the scheduled end does not count. The bot stores
  the whole observed minutes, so 3,599 seconds are 59 minutes. Bench time adds
  to them, and a second that is both online and on the bench counts once.
  A member seen for all but 10 minutes of the window is `present`. Less is
  `late` (first seen after the first 5 minutes) or `left_early`. Qualification
  reads the minutes, so a raid of 45 minutes gives no credited raid (policy
  section 2 needs 60). A raid counts for qualification only after its
  scheduled end. The settlement writes attendance. An officer's manual
  attendance record always wins over an addon record.
- **Optional runs.** An optional run is outside the loot system (policy
  section 1, rules 22 and 30). It is a free roll. The state names no `raid`
  for it (`raid = nil`), so the addon gets no policy package and opens no claim
  window. The addon writes no policy loot events and shows a free-roll status.
  The bot ignores an upload of an optional raid: it books nothing, writes no
  award, attendance, incident or note, and changes no credit.
- **Which raid.** An event belongs to the raid whose window contains its
  `at`, from 30 minutes before the start to 6 hours after the end (the deadline
  of the raid). A raid that starts later takes the events inside its own window
  first. An `award`, `claims` or `given` event with a known slot belongs to the
  raid of its slot before the time window is used (see "Deliveries"). An event
  that names its `raid_id` keeps it when the binding fits (see "The raid and the
  package of an event").
- **Settlement closes on what it read.** A raid closes only when no event of the
  raid, received by the deadline, was stored after the run read its evidence. A run
  that finds one does not close, and the next run books it. An award that is
  received by the deadline and stored after the raid closed gets a `conflict`
  incident, so every award ends as a booking, a hold or an incident. An upload that
  stores no new event (a resend) does not change the upload generation.
- **Drop ids.** The settlement reads the next `qm_drops` id and writes the drop in
  one batch. When another writer took the id first, the batch writes nothing and
  the run reads the id again.

### Strategy edits

A `strategy_edit` event is evidence like every other event. It has no raid (`raid_id` is
empty) and the settlement never reads it. The sync route reads it again and makes a new
**draft** of the strategy, the same as an edit in Discord:

- **Who.** The member of the device that sent the event must be allowed to draft today: the GM, or
  an officer with the Raid Lead duty (the rule of the Edit and Confirm buttons). The sync route allows
  officers only, so the addon of a lead who is not an officer cannot reach the bot. Any other
  member gets a refusal.
- **Check.** The bot reads `text` with `parseStrategyEditText`, with the boss name of the strategy
  `strategy_id`. The boss key of the event must match that strategy. The `night` of the event is not
  used: a plan holds for every raid. An edit of a plan that exists has the limits that the addon checks
  (`Strategy.EDIT_LIMITS`: 200 characters a line, 12 lines a phase, 3,500 characters in Discord, counted
  as `Strategy.rendered_length` counts), not the stricter limits of a new draft. A text over them is refused
  with `bad_text` and the reason in `detail`. The edit text must also fit the 4,000 characters of the
  edit field (a raid marker such as `{skull}` takes 7 there), and an owner is at most 96 UTF-8 bytes. The
  bot makes each full name a first name before it saves the draft. The bot also writes a short note in the post
  that says the edit was not saved and why, as it does for `newer_exists` and `base_mismatch`.
- **Draft.** A good text makes a new row in `boss_strategies` with status `draft`, in the post
  (`thread_id`) of the strategy that it starts from, drafted by the member of the device. The bot posts
  the draft there with Confirm, Edit and Discard, as for any draft. An officer or a raid lead confirms it
  in `#raid-strategies`. The bot never confirms it. A resend of the same event, or a second sync, makes no
  second draft: a sync claims the event in `addon_strategy_edit_claims` before work, and a claim is free
  again after two minutes. If the same member has a draft of this boss in the post that was
  never posted (it has no message), the edit replaces that draft, because nobody saw it.
- **Conflict.** If a live strategy of the same boss, or a draft of another person, is newer than
  `strategy_id`, the bot stops: it makes no draft, never overwrites one, and writes one short note in the
  post. An earlier draft of the same member is not a conflict. The lead can send the edit again.
- **Record.** The table `addon_strategy_edits` holds one row for each decided event: `outcome`
  `drafted` (with the `strategy_id` of the draft) or `refused`, with `reason` (`not_allowed`, `not_set_up`,
  `base_missing`, `base_mismatch`, `newer_exists`, `bad_text` or `cannot_post`) and `detail`.
  The row is written once. An event with no row waits: each sync of the same device tries it again, for 48
  hours after the bot got it, when Discord had an error or the bot had no token.
- An event that does not fit the fields is kept with `valid = 0`, as for every other kind. The uploader
  needs no change: it sends each event of the outbox as it is.

### The writer

One addon writes the raid (policy section 16). At the start, the writer is the
install of the first `loot_seen` of the raid: the loot master's addon opened
the first loot. (A first `handoff` that is valid as below also sets it.)

A later `handoff` from another install makes that install the writer, from
the handoff on, only when all of these are true. The stored chain package gate above also applies at the start and at every handoff in a chain raid:

- `from` names a character of the officer whose PC is the writer before.
- `to` names a character of the officer whose PC sent the handoff.
- `to` is online in the raid group when the handoff is sent: the latest
  `roster` at or before the handoff lists `to` with `online = true`.
  If rosters have the same time, use the incoming officer's roster first.
  This includes a roster sent immediately after the handoff in the same second.
  Before the scheduled raid start, the addon can send a handoff before the first
  roster. Only then can the officer take over without a roster.

The addon writes the handoff for **Take over loot**, and when the game makes
an officer the master looter. Any other handoff changes nothing.

The bot uses `award`, `given` and `loot_seen` events only when their install
was the writer at the event. An event of the writer before, in the same second
as the handoff, stays the writer's evidence; so does every event of the writer
before that came earlier. The bot keeps the events of other installs as
evidence and never books them. A slot that only another install decided is a
conflict. The note of a refused award says when another install sent events
for that item.

### Claims

The bot never trusts the `winner` or the ledger values of an award. For one
award, it finds the claims as the addon does, from the locked `claims` event
and the official records in D1:

1. The claims are the `entries` of the `claims` event with the award's
   `slot_key` and the highest `seq` from the deciding install that was
   written before the award (see "Written before"). An award with no such
   event, or with an event of another `item_id`, is a conflict.
2. The group is the latest `roster` of the deciding install that was written
   before the award (see "The group of a decision").
3. An entry counts only when its `name` is the main character of an active
   raid-rank member (an alt is another character), and that character is in
   the group, online or not. A member who disconnected keeps the claim that
   the member sent before the disconnect, or that the loot master set for the
   member (`lm_proxy`), and can win. A member who is not in the group cannot
   claim. The bot keeps each other entry as excluded, with its reason.
4. A member that the addon lists with `included = false` and the reason
   `Not eligible for loot.` cannot claim: the game does not let that member
   receive the item. The same holds for the reason
   `Did not reconnect before raid end.` when the group of the award lists the
   member offline (rule 4).
5. When two entries name the same member, the entry with the latest `at`
   counts.
6. A member in the award's `passes` passes: the loot master marked a factual
   pass before the delivery.
7. A `claims` event can carry a `revision` (a positive integer; no revision is
   revision 1). When a slot has events of the same install with a revision
   above 1, written before the award, each claimant takes the entry of the
   highest revision that is valid after the close (rule 14): a factual pass
   (`already-owned`, `breaks-set-bonus` or `factual-pass`), or the undo of one,
   which restores the locked claim of the revision 1 event. Any other revision
   is refused and the earlier entry stays: Need to Offspec, Pass to Need and
   Pass to Offspec after the close cannot count or book.
8. "Two copies of an item" can exclude the winner of an earlier copy.
9. The qualification, the prized status, the group, the ledger, the credit and
   the turns come from the published rule, with the records of the current
   ledgers in D1. An item is prized when its `quality` in the writer's
   `loot_seen` event for that `slot_key` is `5` or higher (Legendary), or when
   it matches the raid's `prized` list (numeric `item_id` first, then
   case-insensitive trimmed `name` as a fallback). Any other eligible drop
   counts as ordinary for that raid. `quality` stays on `loot_seen.items`
   (schema stays `3`; `award` and `claims` carry no separate `quality` field).
10. The bot's replay must give the same `winner`, `ledger`, `selected_group`
   and `contested` as the award, the same members with `included = true`, and
   for each of them the same `credit_before`, `turn_before`, `credit_after` and
   `turn_after` (exact fractions). Any other result is a conflict with an
   officer note.

The bot stores the entries with their `source` (`addon`, `lm_self`,
`lm_proxy` or `timeout`) and each exclusion reason with the award outcome, so
the officers can check the claim log after the raid.

### The records of the raid start

The approved main spec and role, the main character, the prized list, the
Legendary chain versions, the raid's seasonal Legendary positions, and the qualification lock 30 minutes before
the raid's planned start (policy sections 2 and 15), when the raid's loot window
opens. The bot saves them once, as the loot snapshot of the raid: the
maintenance run from that time on, or the first state or settlement that needs
it. The snapshot has the raid-rank members and their active characters with
class, spec and role, the members that the raid enrolls, the credited raids
before the start, the prized list with its version (the first 16 hex digits of
the SHA-256 of the sorted entries, one per line: the item ids, then the names)
and the frozen chains. It never changes. Opening a later loot season never changes an already frozen raid snapshot.

The prized list holds the `item_id` of each prized item that the bot saw in a
loot window, and the name of each prized item that nobody saw yet. An item
matches by `item_id` first and by name as a fallback, as in `Rule.is_prized`.
An item with a `quality` of 5 or higher is prized without a list entry. Any other drop that is not on the list counts as ordinary for the raid
where it dropped (rule 31). The bot learns each new drop from the writer's
`loot_seen` events when it settles the raid. An officer reviews the new drops
after the raid, and a change applies from the next raid, because the list of a
raid is frozen.

`Data.lua` of a raid in its loot window and the replay of its awards read the
snapshot, not the live records, so an edit after the freeze cannot change a
replay. Before the freeze, `Data.lua` shows the live records. Each booked drop
records the prized list version that it used. A member cannot change the main
character or the spec or role of the main from the freeze (30 minutes before the
raid start) until the raid's loot is settled (at the latest 6 hours after the planned end, or later
while its settlement still collects).

### New members

The new members of a raid are the raid-rank members who joined the guild
roster at or before its planned start and have no account in a ledger. Each
gets an account at the back (policy section 3). In each ledger, the new
members take the turns after the highest turn of the season (also the turns of
members who left), one after another, in enrollment order: the time they
joined the guild roster, then the member id. Credit starts at `0/1`.
`Data.lua` lists them like this, so the addon reads their turns from `ledgers`
and the next turn from `next_turns`. The settlement writes these accounts with
the first award of the night that it books.

**Late joiners (rule 27).** A raid-rank member who joined the guild roster
after the planned start is not in `Data.lua`. The ledgers and the turns of the
raid use the downloaded roster from the start to the end of the raid, and the
bot accepts the turns of the addon. The member enters the back of the open
season, with credit `0/1`, in the same way, when the raid settles at its
deadline, after its last award. A member who did not claim causes no conflict.
**Rule E.** A claim of such a member (a member who joined after the planned
start, who joined after the download and before the snapshot, or who got raid
rank during the raid) is not a guest claim. The addon
cannot know the member, so it does not count the click, but it keeps the click
in the `claims` event (`guest = true`). The bot checks each such entry against
the guild records. The bot keeps the `guest` flag of each entry. A flagged
click of a raid-rank character in the records of the raid start is a member who
joined after the download, so the click is a late click. A click of a member who
is not in the downloaded roster makes the award a `conflict` with a note for the officers, books nothing (also
when the game confirmed a delivery), and the officers fix it after the raid. A
click of a real guest is excluded with its reason and changes nothing. The later
awards go on from the last confirmed state.

### Two copies of an item

When copy 1 of an item is delivered, the winner's claim on copy 2 of the same
`item_id` in the same batch is excluded with the reason
`already won copy in batch`. The batch of a copy is the writer's `loot_seen`
event that listed it first, not the `batch_id` of a `claims` event. An award
of a copy that no `loot_seen` of the writer listed before the award is a
conflict. A later settlement run keeps the winners of the copies that earlier
runs booked. The next copy goes to the next claimant by the
rule. One exception: when the `claims` event of copy 2 has
`multi_slot = true` (a ring, a trinket or a one-handed weapon that a player
can wear twice), and the winner clicked **Need** on both rows, the winner's
copy-2 claim stays. This exception covers copy 2 only. Copy 3 and later
copies of the same item in the batch exclude every earlier winner of that item
(rule 2). The copy number is the position among the writer's awards of that
item in the batch. The addon applies the same rule to its locked claims when
it sees the delivery, and the bot applies it when it books the delivery.

### Deliveries

A chain receipt after the writer’s final raid sequence follows the Legendary raid report rules. The receipt changes the copy record when the report is incomplete or the ordinary settlement has closed.

A selection is not a delivery (policy section 4). A `given` of the writer
confirms an award only when all of these are true:

- It has the award's `slot_key`: it is the same copy. A `given` without a
  `slot_key` confirms no award.
- The item matches (by `item_id` when the `given` has one, otherwise by name).
- `to` is the winner's main character. An alt of the winner is another
  character.
- It came after the award. A `given` of the deciding install must be
  written after the award (a higher `seq`, see "Written before"). A `given` of
  another install (the writer after a handoff) needs an `at` at or after the
  `at` of the award. A `given` before the decision does not confirm it.

The earliest `given` of the writer for the slot decides (rules 8, 28 and 29).
When it names a player who is not the winner, the award is a conflict, and the
bot records a `wrong_delivery` incident. The copy stays given to that player:
the books do not change, an officer cannot mark it undelivered, and no later
award waits for it. When the earliest `given` names the winner and a later
`given` for the same item and slot names another player, the award stays booked.
The bot records one `wrong_delivery` incident and sends one alert to the
officers channel if configured. This applies even if both reports arrive in
one upload. After booking, the bot checks the saved item and winner even if
a later award names a different item in that slot. A true duplicate (`given` with the
same `slot_key` and the same recipient) counts once. The same award and `given`
from two PCs count once and are not a conflict.

For a chain copy, use the same writer and ordering checks with the
bound `copy_key`, slot and item. Record a final receipt when a writer
`given` to the winner's main follows the award. Write the holder from
that receipt as soon as it is stored. Settlement can run later.
Record custody when a writer loots to their own character for another
member's pending award. A writer who is the winner receives the copy.
A trade from custody to the winner is a final receipt.

A later bound roster proves failure if the winner left the group before
delivery, or the planned-end roster has the winner offline. A disconnect
before the planned end or a writer change supplies no proof of failure.
A wrong receipt opens an incident. A trusted wrong receipt with a linked
recipient records that recipient as holder, including receipt on an alt.
An unknown recipient supplies no holder identity. An ordinary non-writer
observation opens an incident only. A verified physical award by the game's
master looter on an unsupported addon is a wrong receipt. Record it as
"given by an unsupported addon". It cannot set the writer or decide a copy.

An award stays unresolved without receipt or proven failure. A member
can confirm receipt. Confirmed non-receipt needs the member's declaration
for that copy and a GM or Loot & Gear Officer record with a reason after
the evidence deadline. Attach a possession observation when available.
Record the copy as lost. Restore the member's eligibility at the next
freeze. A late receipt makes the recipient a holder and opens a distinct
incident. Time alone never clears an unresolved award.

A correction uses the recipient from replay. Record a corrective
transfer only after the giver confirms and a writer observes the
transfer or the recipient declares receipt. Keep both the original and
the corrective evidence. Re-importing the original receipt keeps the
transfer in effect. If the trade is no longer possible, record the
outcome and keep the original holder. A late receipt to the decided
winner can resolve a pending award without an incident. Record conflicts
as new facts with distinct incident keys.

### Corrected award

The addon books in the saved order (policy section 4). Rule 6 lets a later
award with no claimant in common with a pending earlier award be decided and
delivered first. When the earlier award is delivered afterwards, it books
before the later one and can change the credit or the turns of the later award
(for example the next turn that its winner takes). The books of the addon are
then right, and the `award` event that it wrote at decision time is stale.

- **The addon.** When a new calculation in the saved order changes the
  credit or the turns of a claimant of an award that was already delivered and
  has an `award` event, the addon appends a new `award` event for the same
  `slot_key`. It has the same `winner`, `ledger`,
  `selected_group`, `order` and `claimants` list, with the new numbers, and a
  `revision` field: `2` for the first correction after the decision, then `3`,
  and so on. It never changes an event that exists. A new decision for the slot
  (an event with no `revision`) starts again, with no correction. The addon
  sends a correction only when a number changed. A reload sends none.
- **The bot books in the saved order too.** When an earlier award is delivered
  after a later award that the bot already booked on the same ledger, the bot
  replays the earlier award from the books without the later booking. It books
  the earlier award at its turn, then moves the winner of each later booking to
  the next turn after it (the saved result of that drop changes with it). The
  later award has no claimant in common with the earlier one (rule 6), so only
  the turn of its winner moves, never a credit. The corrected `award` of the
  addon then matches the books.
- **A new writer after a handoff.** The `A` message of the raid channel ends
  with the `revision` of the award (empty for a decision). A follower stores
  the numbers and the revision of the last `A` message of each award. After
  "Take over loot" it can correct an award of the writer before it, with the
  next revision, in the same way as the writer.
- **The bot.** A correction never replaces the decision: the decision keeps its
  `seq` and time for each check of order (the claims, the group, the delivery,
  and "Written before"). A delivery of the decision before the correction still
  confirms it. The bot takes the `claimants` of the latest correction of each
  install (the highest `seq`, written after the decision), and then checks its
  credit and turns against the bot's replay as in rule 10 of "Claims". A
  correction that changes the `winner`, the `ledger` or the `selected_group` of
  its decision is a conflict with an officer note, and nothing is booked. A
  correction with no decision before it counts for nothing. After a handoff,
  the officer who took over can correct a decision of the writer before. That
  correction counts for the earliest decision of the slot when the install
  that sent it is the writer at its time, and the latest one in time counts.

### The saved order of a batch

The addon decides the items of one `loot_seen` event in a fixed order (policy
section 4). The bot checks the same order. Inputs:

- `raid_id`: `raid.id` of `Data.lua`.
- `ledger_revision`: `season.ledger_revision` of `Data.lua`. Both stay the
  same for the whole night and are recorded in D1, so nobody can choose
  another order.
- `boss`: the `boss` text of the `loot_seen` event, exactly as sent.
- `slot_key` of each item.

For each item, the key is FNV-1a with 32 bits over the UTF-8 bytes of the
text `raid_id .. ":" .. ledger_revision .. ":" .. boss .. ":" .. slot_key`
(the numbers as decimal digits, no spaces):

1. Start with `h = 2166136261`.
2. For each byte `b` of the text: `h = h XOR b`, then
   `h = (h * 16777619) mod 4294967296`.
3. The key is `h`, an integer from 0 to 4294967295.

The order is: the prized items first (the item has `quality >= 5` in
`loot_seen`, or matches the `prized` list of `Data.lua` by numeric `item_id`
first and by `name`, without case and spaces at the ends, as a fallback); then,
in each of the two groups, the lower key first; for an equal key, the lower
`slot_key` first, compared byte by byte. The first item takes the next `order`
of the night, the second item the next, and so on.

Compare the keys as numbers. Do not compare `string.format("%08x", h)`: keys
of 2^31 and above do not print correctly on every game client. In Lua 5.1,
`h * 16777619` can be more than 2^53, so a plain multiplication loses bits.
Multiply in two halves: `lo = h % 65536`, `hi = (h - lo) / 65536`, then
`h = (lo * 16777619 + ((hi * 16777619) % 65536) * 65536) % 4294967296`.
Each product is below 2^53, so the result is exact.

Test vectors:

| Text | Key |
| --- | --- |
| `""` | 2166136261 |
| `"a"` | 3826002220 |
| `"1:57:Ragnaros:Creature-0-4372-409-11502-0000:1"` | 3892959406 |
| `"1:57:Ragnaros:Creature-0-4372-409-11502-0000:2"` | 3876181787 |
| `"1:57:Ragnaros:Creature-0-4372-409-11502-0000:3"` | 3859404168 |

With raid 1, revision 57 and boss `Ragnaros`, the three slots `...:1` (a
prized item), `...:2` and `...:3` (ordinary items) have the order `...:1`,
`...:3`, `...:2`.

### Record a trade of an unclaimed item

List all raid members by class and then by name. Keep the character as the trade target.
After a trade, the loot writer can record the recipient of a closed drop
that has no winner and no ledger. The addon sends a `given` event with
`how = "manual_unclaimed"`. It must include the exact `slot_key`, item,
and recipient character in `to`. This is an officer note. It cannot confirm
a delivery, change a claim, or change credit or turns.

For a Legendary fallback with no winner, the bot keeps the note with the
unclaimed copy. The note does not create a holder or a delivery receipt.
After the raid report ends, the addon saves a note without a raid sequence.

The bot uses the first valid note from the writer for that copy after the
award. It returns the character in `reported_to` on the raid award. It keeps
the original observation in `given_to`. Repeated notes have no effect.
The item stays unclaimed and does not appear as a win in season History.

### Settlement

A settlement job owns each raid. The sync request never books.

- **When.** Settlement can start 10 minutes after the scheduled end and
  5 minutes after the latest upload of new raid events. Both periods must
  pass. A repeat upload of the same events does not restart the wait.
  If a roster shows at least two different characters online at or after the
  scheduled end, the bot can book awards but keeps the raid open for 30 minutes
  after that roster's game time. Each later group roster starts a new wait.
  At 6 hours after the scheduled end the bot checks all remaining raids,
  even if an upload just arrived. The bot's
  5-minute maintenance run starts a job for each due raid. Each sync also
  starts a job for the raids that it gave events to; that job waits until the
  raid is due.
- **One owner.** A job takes a lease on the raid in D1. A second job for the
  same raid stops at once. Each write of a job requires its lease, so a job
  that lost the lease writes nothing. A job is safe to repeat.
- **Replay.** The job reads the official records once: the raid's season and
  the ledgers, and from the snapshot of the raid start the characters, the
  qualification and the prized list (see "The records of the raid start"). It merges the
  writer's events of all PCs and goes through the awards in the saved order.
  It replays each award in memory from the confirmed state, with the claims
  above. The result must be the same as the addon's (see "Claims", rule 10).
- **Evidence.** The bot checks for new uploads before it saves each result.
  It uses events received through settlement or the 6-hour deadline,
  whichever comes first. It stores later uploads and keeps the saved awards.
- **Batch.** The items of each writer `loot_seen` event are the complete
  observed batch (policy section 4). Each ordinary item needs an `award` of the writer. A pending chain slot is
  outside this missing-order check. Unrelated loot can settle.
  In a closed schema 2 raid, an assigned Legendary (`award.assigned == true`) is outside the saved batch
  order and needs no `claims` event and no `order`: the bot verifies that the
  `slot_key` appeared in a writer `loot_seen` with `quality >= 5`, matches an
  unused entry in the raid's frozen `assignments` snapshot (by numeric
  `item_id` first, then case-insensitive trimmed `item_name`, at most once per
  raid), has `ledger == nil`, and books it as kind `assigned` with no credit
  or turn change (or holds it when the assigned member was not in the raid). A
  `given` to another player is a wrong delivery, also when the assigned member
  was not in the raid: nothing is booked and an officer incident is recorded.
  Every other item of the `loot_seen` event follows "The saved order of a
  batch", or all claim-batch awards of that event are conflicts. Two
  non-assigned awards of the writer with the same `order` are both conflicts.
  Only an award of the writer fills a position of the saved order.
- **Historical assigned Legendary (closed schema 2 raids).** The bot checks the `assigned` award against the
  frozen assignments: the slot is the first Legendary copy that fits an unused
  assignment (the same match as the addon, over the writer's loot windows in
  order), `assigned_member_id` is the assignee, and `assigned_in_raid` is the
  same as the bot's reading of the roster before the award (the assignee has a
  character in the group). A different answer is a conflict. A member who is in
  the group gets the item when the writer gives it; the delivery rules of
  "Waiting" apply, and the bot books a drop for the member with no ledger, no
  credit change and no turn change. A member who is not in the group has the
  item held (outcome `held`, no drop, no claims). The `award` keeps the record of
  the absence (`assigned_in_raid = false`). When the writer later gives the item
  to the assignee (the member joined the group), a verified `given` to that
  member changes `held` to `delivered`, with a drop, a loot row and a public
  loot log row of kind `assigned`, and with no credit or turn change. A `given`
  to another player (rules 8 and 29) changes `held` to `conflict` in the same
  commit that records a `wrong_delivery` incident (from the assignee to the
  player who got it). Nothing is booked. An item that fits an
  assignment and has an award with claims is a conflict. In `Data.lua`, an
  assigned award is listed with `assigned = true`, `assigned_in_raid` and
  `assigned_member_id`, with state `delivered` after the booking, and `pending`
  while it is held or waits.
- **Public loot log (rule 35).** Omit chain rows. Each delivered ordinary award and each given assigned
  Legendary is a row of the public loot log with its kind: `need` (ordinary
  ledger), `offspec`, `prized` or `assigned`. A held, undelivered or conflicted
  item, a bank or disenchant item and an optional run are not rows. The addon's
  local award list and this projection give the same rows for each raid.
- **Season of an item (rules 18, 31 and 36).** While one loot season exists in D1,
  a new drop uses it. With more than one season (also a closed one), the season
  of an item comes from the season mapping of the item in D1 (`qm_items.season_id`),
  never from the `season_id` that the addon named. An item with no mapping is held
  for an officer: the award waits like an award with no delivery, and holds the
  later awards that share a claimant on its ledger (they wait before any replay,
  because the addon counted the held award). **The hold has no time limit.** The
  raid stays `collecting` after the deadline, nothing is booked for the held
  award, and no conflict or incident is made. The settlement posts one officer
  note (job `prized-review:raid-N`) that lists the drops that need a season next
  to the unreviewed drops, with the `/officers/prized` link. An officer maps
  the item (`/officer loot prized` with list Set season, `review_loot_items`
  with a season, or the `/officers/prized` page). The mapping starts a
  settlement run for the raids that hold an award for the item, and the held
  awards book on the mapped season, in the saved order, with normal credit
  and turns. A later raid of the same season books nothing while an earlier raid
  holds such an award: one booking would change the ledger revision that the held
  award needs, so the held award would never book. The later raid waits, and
  settles after the mapping (its awards that the held award changes are then
  conflicts for the officers). An item that is mapped to another season than the one that the
  addon decided, which can only be a closed season, is a `conflict` at once:
  the addon decided it with the open ledgers, so the bot cannot book it.
- **Booking.** Each award commits in one D1 batch: the drop record, the
  accounts of new members (first booking only), the ledger change, the loot
  row, the receipt with evidence `addon_observed`, and the award outcome. The
  batch requires that the official ledger revision is still the one that the
  night started from (`ledger_revision`), or the one that the last booking of
  this raid left. Any other change since then, for example a booking of
  another raid, makes the batch write nothing.
- **Waiting (rule 6).** An award with no matching `given` waits for its own
  time limit: 6 hours after the `at` of the award (never later than the
  deadline). A `given` that the game confirmed after that limit does not
  count. Before its limit, the award waits. A later award, in the same loot window
  or in another, waits for it only when both use the same ledger and
  have a claimant in the selected group in common. The bot checks this before
  it replays the later award, and it uses the claimants that the later `award`
  names: the addon can decide the later award after it booked the earlier one,
  so the confirmed ledgers of the bot cannot replay it yet. It waits, and is no
  conflict. Every other award goes ahead, in the saved order. A missing `order` and an item of a `loot_seen` event with no `award`
  hold the later awards in the same way: a later award waits only when the
  `claims` event of the missing item shows a claimant in common on the same
  ledger. A missing item or position with no `claims` event holds every later
  award. After its time limit, an award with no matching `given` becomes
  `undelivered` and holds no later award; the other awards of the raid keep
  their own limits. An item seen with no `award` becomes a `conflict`. The
  officers get one note that names the items with no decision and the missing
  positions of the saved order. Then the later awards replay from the last
  confirmed state (policy section 4).
- **Refused awards.** These book nothing and get one officer note each, saved
  in the same batch as the outcome: a replay with another winner, ledger,
  group, contest, claimants, credit or turns, a winner and no ledger, two
  writers with different winners for one slot, a slot that only a PC that was
  not the writer decided, an award from other ledgers or another season than
  the night, no group snapshot before the award, no `claims` event of the
  deciding install before the award, no `loot_seen` of the writer that listed
  the copy before the award, a delivery to another player, a batch that is
  not in the saved order, two awards with the same `order`, and `undelivered`. A later award replays
  from the last confirmed state, so it can still be booked.
- **The whole raid.** When the official ledgers changed since the night
  started (for example a booking of another raid), when a new season started, when the raid
  was cancelled, the bot books none of the awards that are left and sends
  one note for the raid. A new season never starts while an award of the old
  season is pending (rule 19): the officer's command waits, nothing is saved,
  and the officer runs it again when the award is resolved. An award that
  waits for a season mapping, an award that the settlement has not finished,
  count as pending.
- **States.** A raid can settle early when the loot writer has sent awards,
  each drop has a final outcome and the saved order has no gaps. A roster
  alone cannot close a raid early. The raid stays `collecting` while the bot
  waits for missing records or deliveries. The 6-hour deadline still applies.
  An item that needs a season mapping can keep the raid open past that deadline.
  Once the raid is `settled`, later evidence changes no award, book or outcome. If an award arrives after early settlement but before the upload deadline,
  the bot records the conflict and alerts officers once. The addon does
  not show the unbooked award as pending. Under rules 8, 28 and 29, a later `given` that gives a booked copy to another player than the
  winner records one `wrong_delivery` incident and one officer alert per slot, also when
  the report arrives after the deadline, and also when the game time of the
  later report is before the booked delivery: the bot compares each later
  report with the saved receipt, not with its time. The sync of a settled raid
  starts a job that records it (one job for each acked seq of the install). The
  bot counts the uploads of each raid and keeps the count that the last such
  job read (a time cannot tell two uploads with the same receipt time apart).
  The 5-minute maintenance run starts a job for each settled raid with a higher
  count, so a lost job or two uploads in one minute lose no report. Officers fix the rest with the
  Discord commands for incidents and corrections.
- **Summary.** When the raid settles, the bot writes one loot summary of a
  raid with awards, for the raid thread or the raid channel, in the same batch
  that settles the raid. It posts once for each raid.

## Distribution

Officers get one file: the uploader. The uploader installs the addon and keeps
both up to date. Raiders get one file: the installer. Nobody uses CurseForge,
an addon manager. A manual ZIP also exists.

- **Download page.** `https://tigerteam.gg/officers/addon` needs a Discord
  login (the same OAuth as the events app) and an officer or GM. It shows the
  uploader download for Windows, macOS and Linux, the link steps, and the
  current versions. Other people get the normal not-allowed page.
- **Schema gate.** `addon/package.sh` refuses to package an addon whose
  `Store.DATA_SCHEMA` (in `Store.lua`) is not the bot's state schema
  (`ADDON_STATE_SCHEMA` in `apps/bot/src/domain/addon-sync.ts`, now 3). So
  a ZIP that cannot read the state of the bot is never published.
- **Build.** CI builds the addon ZIP (`addon/package.sh`) and the uploader
  binaries (`tools/qm-uploader/build.sh`) at deploy, and puts them with a
  manifest in the Worker's static assets under `downloads/`. The check of each
  pull request runs the same build and the Go tests, so a broken build fails
  before a deploy. The check and the deploy use one pinned Go release
  (`.github/scripts/install-go.sh`, checked by SHA-256), and the build is
  reproducible for one toolchain, so the deploy makes the same binaries that
  the check tested. The Worker routes
  `/downloads/*` itself (no direct asset access), so every download is checked:
  no credential is `401 unauthorized`, a member who is not an officer or the GM
  is `403 not_allowed`. The manifest is `downloads/manifest.json`, with the
  same fields as the answer of `/api/addon/latest`. Without it, `latest` says
  `404 not_published`. `darwin-app` is a ZIP with the Mac app that a person downloads and opens
  (`tools/qm-uploader/mac-app.sh`). `darwin-arm64` is the plain program that an installed copy updates from.
- **`GET /api/addon/latest`** (bearer token, or the officer page session; the
  sign-in sets the session cookie for this path too) returns:

  ```json
  {
    "addon": { "version": "<version>", "sha256": "<hex>", "size": 12345, "path": "/downloads/TigerQuartermaster-<version>.zip" },
    "uploader": {
      "version": "<version>",
      "windows-amd64": { "sha256": "<hex>", "size": 1, "path": "/downloads/qm-uploader-<version>-windows-amd64.exe" },
      "darwin-arm64":  { "...": "..." },
      "darwin-app":    { "...": "..." },
      "linux-amd64":   { "...": "..." }
    },
    "installer": {
      "version": "<version>",
      "windows-amd64": { "sha256": "<hex>", "size": 1, "path": "/downloads/qm-installer-<version>-windows-amd64.exe" },
      "darwin-arm64":  { "...": "..." },
      "darwin-app":    { "...": "..." },
      "linux-amd64":   { "...": "..." }
    }
  }
  ```

- **Addon install and update.** At start and at each state refresh, the
  uploader compares `addon.version` with the installed TOC `## Version`. When
  they differ, it downloads the ZIP with the bearer token, checks size and
  SHA-256, unpacks to a temporary folder next to `Interface/AddOns`, keeps the
  `Data.lua` and `CraftsData.lua`, and swaps the folder with renames. The game loads the new
  version at the next login or reload. A failed check leaves the old addon.
  Both programs hold a cross-process lock in the canonical client folder
  during swap recovery, file replacement, and addon swaps. They download
  outside the lock and check the version again after they take the lock.
  The program verifies both file copies before it moves the old folder.
  The old folder stays in a backup until the new one is in place. A run
  that finds the live folder missing restores the backup from an interrupted
  swap. The uploader uses `TigerQuartermaster.new` and
  `TigerQuartermaster.old`. The installer uses
  `TigerQuartermaster.install-new` and `TigerQuartermaster.install-old`.
- **Uploader update.** The same way, the uploader replaces its own binary when
  `uploader.version` is newer, after the hash check, and restarts itself.

## Raider distribution

Every raider installs the same addon. Raiders need a Discord login of a
guild member. The page is not public. The officer routes above stay
officer-only.

- **Download page.** `https://tigerteam.gg/addon` needs a Discord login (the
  same OAuth as the events app) of a current guild member. It shows one
  download button for the visitor's system: the installer. Other systems are
  in a short list below it. A visitor who is signed out goes to the Discord
  login and comes back. A visitor who is not a guild member gets the normal
  not-allowed page.
- **`GET /api/addon/raider-latest`** (the session of a guild member, a
  download grant, an update key, or the bearer token of an officer PC) returns the addon ZIP
  and the installer checksums, with the same fields as the manifest:

  ```json
  {
    "addon": { "version": "<version>", "sha256": "<hex>", "size": 12345, "path": "/downloads/TigerQuartermaster-<version>.zip" },
    "installer": {
      "version": "<version>",
      "windows-amd64": { "sha256": "<hex>", "size": 1, "path": "/downloads/qm-installer-<version>-windows-amd64.exe" },
      "darwin-arm64":  { "...": "..." },
      "darwin-app":    { "...": "..." },
      "linux-amd64":   { "...": "..." }
    }
  }
  ```

  No credential is `401 unauthorized`. A session of a person who is not a
  guild member is `403 not_allowed`. Without a manifest it is
  `404 not_published`.
- **Raider downloads.** `/downloads/TigerQuartermaster-<version>.zip` and
  `/downloads/qm-installer-<version>-<platform>` (`.exe` on Windows) are for
  guild members, with the same credentials as `raider-latest`. Every other
  file of `/downloads/` stays officer-only.

### Manual addon install

Sign in at `/addon` and select **Download the addon ZIP** if you prefer a
manual install or Windows Defender blocks the installer. Extract the
`TigerQuartermaster` folder into `Interface/AddOns` in WoW Forever. For
manual updates, keep your current `Data.lua` and `CraftsData.lua`. Use the
installer to get automatic updates and background craft sync.

### Installer flow (no typing)

The installer is a separate binary, `qm-installer`, from the uploader's Go
code. It runs on Windows, macOS and Linux:

1. It finds the Forever client and its `Interface/AddOns` folder with the
   uploader's finder. When it finds more than one Forever client, it installs
   in each. Only when it finds none, it asks for the folder.
2. It calls `POST /api/addon/install/start` with
   `{ "install_name": "<computer name>" }` and gets
   `{ "request_id": "<32 hex>", "poll_secret": "<64 hex>", "url": "https://tigerteam.gg/addon/install/<request_id>", "expires_in": 600 }`.
   The route allows 10 tries per client address, and 300 in total, in each
   10 minute window. More tries get `429 too_many_requests`.
3. It opens `url` in the default browser and prints it too. The member is
   already logged in with Discord, or logs in. The page shows the computer
   name and one button, **Install on this PC**. Any current guild member can
   press it. The click is a form `POST` with a same-origin check and a signed
   form value.
4. It polls `POST /api/addon/install/poll` with `{ "request_id", "poll_secret" }`
   every 2 seconds. It gets `{ "status": "pending" }`, then
   `{ "status": "ready", "grant": "<64 hex>", "expires_in": 600, "update_key": "<64 hex>" }` once, or
   `{ "status": "expired" }`. A request has 400 polls in a 10 minute window,
   and a client address has 1200; more get `429 too_many_requests`.
5. It saves the update key and clears the previous craft sync state. It
   copies itself to a stable folder and adds **Update Tiger Team addon**.
6. It reads `GET /api/addon/raider-latest` with the download grant. If the
   addon version differs, it downloads and verifies the ZIP. It keeps both
   generated data files during the swap.
7. It registers and starts the member watcher. The installer reports a
   startup registration error separately from addon installation.

The grant is a short-lived download grant, not a sync token. It works for
10 minutes, only for `raider-latest` and the raider downloads, and only while
its member is still in the guild. It cannot sync, read the state or download
officer files. D1 stores only hashes of `poll_secret` and the grant. A request
is single-use and expires in 10 minutes. A wrong `poll_secret`, an unknown
`request_id`, a used request and an old request all get
`{ "status": "expired" }`.

### Update key

The update key lets the installer update the addon later with no browser and
no Discord login. Only the first install needs Discord.

- **Issue.** The first poll that answers `ready` also returns `update_key`: 64
  random hex characters, shown once. The key belongs to the member who clicked
  and to the install name of the request. A new key for the same member and the
  same install name replaces the old key.
- **D1.** The table `addon_update_keys` holds `key_hash` (the SHA-256 of the
  key, the primary key), `member_id`, `install_name`, `created_at` and
  `last_used_at` (null until the first use; it changes at most once an hour).
  The key itself is never stored.
- **What it can do.** The update key permits `raider-latest`, the raider
  downloads, member craft sync, the boss strategies, and key revocation. Officer routes still
  require the officer device token. The download grant permits downloads
  during the first install.
- **`POST /api/addon/install/forget`** (`Authorization: Bearer <update_key>`)
  deletes the key and answers `{ "ok": true }`. An unknown key is
  `401 unauthorized`. The route allows 10 tries per client address, and 300 in
  total, in each 10 minute window. The installer calls it in `forget`.
- **Leaving the guild.** The key stops working at once, because the member check
  of each use finds the member gone.

### One-click update

After the first install the installer keeps these files, in the folders of the
user (no administrator rights):

| What | Windows | macOS | Linux |
| --- | --- | --- | --- |
| Config with the key, mode `0600` (`installer.json`) | `%AppData%\TigerQuartermaster\` | `~/Library/Application Support/TigerQuartermaster/` | `~/.config/TigerQuartermaster/` |
| Stable copy of the installer | `%LocalAppData%\TigerQuartermaster\qm-installer.exe` | `~/Library/Application Support/TigerQuartermaster/qm-installer` | `~/.local/share/TigerQuartermaster/qm-installer` |
| Shortcut **Update Tiger Team addon** | Start menu and Desktop, `.lnk` | Desktop, `.app` | `~/.local/share/applications/*.desktop`, and the Desktop folder when it exists |

On Windows, the member installer and officer uploader each put their own
shortcut in the current user's Startup folder. When a program registers
startup, it replaces its old Windows login entry. Uninstall removes both
forms of that program's login entry.

The shortcut runs the stable copy with `update --pause`. The installer
downloads one ZIP if any selected client needs the new version. It verifies
the size and SHA-256 before any swap. A newer installer replaces the stable
binary. The watcher releases its process lock before it starts the replacement.
Version 0.3.0 replaced its stable copy without starting a watcher. Open the
shortcut again to start version 0.4.0.

A plain run with a saved key updates, syncs crafts, and starts the watcher.
A plain run without a key opens the browser. Explicit `install` replaces the
key and resets sync state. The watcher suspends requests on `401` until relink
or key replacement. Run `sync` to sync now or `status` to check the watcher
and retry. The member process uses its own startup entry, control port, lock,
log, and state file. It serializes lifecycle commands and craft sync.

`stop` and `uninstall` stop the member watcher and remove startup at login.
They keep the key, addon, and shortcut. `forget` first revokes the key or
accepts `401` as already revoked. Once the server has confirmed that, the work
order import ends at once (see "The account inbox", "Withdrawal"), before the
watcher is stopped and before any step that can fail: a watcher that does not
stop, or a startup entry that stays, cannot keep the export or a cache alive.
Then `forget` removes the registration, key, craft state, shortcut, and stable
copy. A step that fails is reported with the others, and the later steps still
run. The private work order state is replaced by the epoch floor alone (see
"Epoch order"). If the network fails, the installer changes nothing, so that
`forget` can retry.

**One owner of the installer lock.** The command line owns the lock for
`install`, `update`, a plain run, `stop`, and `forget`: it takes the lock once,
before the first step, and holds it to the end. `Update` and `Forget` of the
installer never take it again, because the lock is not reentrant and a second
take would wait for the command itself. `sync`, `orders bind`, and each step of
the watcher take the lock themselves, as the one owner of that call. So a
command and a watcher step never run together, and a command waits for a step
that is running.

When a newer addon is in the guild or raid, the addon shows a one-time popup
outside combat and active loot windows, and prints a chat line with the newer
and local versions and the update address. The raider closes WoW and
double-clicks **Update Tiger Team addon**. The officer uploader updates the
addon on its own.

## Guild craft scans

`Crafts.lua` keeps a separate rank, complete recipe book, and removal time for
each character and profession. Only a complete book replaces a saved book.
The owner publishes changed observations. The addon can publish an unchanged
observation again after one day. An observation expires after 30 days.
Removal cutoffs last at least 31 days.

The `TigerQMC` prefix uses `C1`. The message forms are:

| Body | Channel | Use |
|---|---|---|
| `C1\|D\|scope\|root\|count` | Guild | Announce a directory for the sender or an officer cache. |
| `C1\|R\|id\|dir\|root` | Whisper | Request a directory page. From page 2, append a dot and the page number to the root. |
| `C1\|R\|id\|data\|key\|at\|hash` | Whisper | Request the exact observation in the directory. |
| `C1\|B\|id\|i\|n\|chunk` | Whisper | Return one part of the requested directory or observation. |

The addon verifies the sender against the current in-game guild roster.
It accepts data about a third party only from a verified guild officer.
It binds whisper replies to a request, sender, and version. Each packet
fits within 255 bytes with the prefix and separator. The addon sends up to
two craft packets per second with no burst. It waits while loot needs the
transport.

A verified officer with synced guild data can queue `kind = "crafts"`
events from their own shared scan or a direct owner scan. Forwarded
observations stay out of the upload queue. This path works outside raids
and does not use the loot writer. The outbox admits at most 64 unacknowledged
craft events and 1 MiB of unacknowledged craft payload. Each event has a
96 KiB limit with JSON escaping. The outbox has an 8 MiB retained craft
payload limit. The guild recipe cache has a 6 MiB payload limit. Pending
observations wait without a sequence number. They cannot displace loot
events.

`Data.lua.crafts` is optional under schema 3. It carries a recipe dictionary,
base-36 dictionary references, and observation headers. A dash reference
with a book time marks a book that did not fit in the download. A zero book
time marks a header with no current book. An empty reference with a book time
identifies a verified empty book. Invalid craft data does not stop loot
from loading.

With sharing off, the addon keeps the player's own scans for private search.
It sends removal cutoffs for previously shared professions. Offline peers
receive withdrawals later. The uploader keeps uploaded events in its
append-only local archive, including craft events. A withdrawal does not
remove an archive entry.

### Member craft sync

The watcher checks the addon's SavedVariables in each selected Forever client
every five seconds. It waits for two equal size and modification time samples
and checks again after reading. At startup and about every 15 minutes with
jitter, it looks for clients, accounts, and software updates and checks the
guild craft tag. An idle refresh sends zero operations and skips unchanged
saved files.

The watcher checks guild membership and consent for each character before
it decodes shared slots. It checks that the save is still current before each
talent or craft request. If the save changes, it stops and waits for a stable
save before it reads the permissions again.
Only slots marked as shared by that owner for Tiger Team on the same realm and
with source `self` can supply scans. It skips private history, the officer
queue, and the loot outbox. Only confirmed guild characters can send
withdrawals. They can do this with sharing off. Withdrawals go first. A withdrawal removes a scan at or before its time.

`POST /api/addon/crafts/sync` uses `Authorization: Bearer <update_key>`.
The JSON request is `{ known_etag?: string, operations: CraftOperation[] }`.
The tag is opaque and has a 128-byte limit. The server computes it from the visible craft headers.
A poll with a matching tag and no operation gets `changed: false` and reads no recipe rows. Send at most 16 operations in a
256 KiB body. The operation limit is 96 KiB with Go JSON escaping.

| Operation | Fields |
| --- | --- |
| All | `op`, `character` without realm, `profession`, `scanned_at` in Unix seconds, and `hash` |
| `rank` | `skill` and `max_skill` |
| `book` | `recipes`, with at most 1,024 entries. An empty array is a verified empty book. A recipe can have the optional `reagents` field (see "Recipe reagents"). |
| `remove` | The common fields only. |

The member route accepts only these fields. The officer route adds `seq`,
`kind`, and `at`. Both validate the canonical FNV-1a content hash. The server
accepts observations up to five minutes ahead or 30 days old, inclusive.
Published removal cutoffs stay visible for up to 31 days. The member route
resolves an active character and verifies that the key's member owns it.

A successful reply has `changed`, `etag`, and `results`, with one result per
operation in request order. Each result has an `index`, a `status`, and a
`reason` for a rejection. The watcher records `applied`, `duplicate`, and
`superseded` as delivered. It waits 30 minutes to retry `unregistered` or
`not_owned` and reads consent again before sending. Other rejections suppress
the unchanged operation and retain the reason.

When `changed` is true, the response includes `crafts`, the same extension as
officer data. The client validates the snapshot and writes the member file
only if its bytes differ. It writes `TigerQuartermasterCraftsData` with
`guild = "Tiger Team"` and the `crafts` extension. The addon loads both valid
inputs once it has a complete matching roster. It reads them over several
frames, because the game stops a long script. It processes officer data
first and uses the observation times and removal cutoffs to merge.
`changed: false` has no craft data and causes no file write. A missing,
placeholder, or replaced file forces a full download for that destination.
The watcher records each destination's tag only after its file is in place.

The server returns `400 bad_request`, `401 unauthorized`, `413 too_large`,
`429 too_many_requests`, or `503 retryable`. The member route allows 120
requests per trusted address and 30 per member in a ten-minute window.
The watcher stores the `Retry-After` deadline from a rate refusal. Network
and server failures use an exponential delay with jitter. It makes one
attempt per request and preserves the retry deadline across restarts.

#### Recipe reagents

The addon reads the required reagents of each recipe in the game with
`Client.get_recipe_reagents` when a profession window opens. It keeps them
once per recipe ID for the account, in `crafts.reagents[recipe_id]`, not once
per character. A row has 1 to 12 entries of `{ item_id?, name, count }`. The
name is safe scan text of up to 120 bytes, and the count is 1 to 100. A list
that breaks a limit is not kept. A name that the game gave before the item was
in its cache (`Item #<id>`) is read again on the next scan. One scan reads at
most 200 recipes, and the table keeps at most 4,096 recipes.

The watcher adds the kept reagents to each recipe that has a `recipe_id` in a
shared book operation: `{ recipe_name, recipe_id, ..., reagents: [{ item_id?,
name, count }] }`. The field is optional. It is not part of the canonical
content or the hash, so the hash of a book is the same with or without it, and
old scans stay valid. If a book with reagents passes the 96 KiB operation
limit, the watcher sends it without reagents. An old watcher sends no
reagents, and the server accepts that. The whisper packets, `Data.lua`, and
`CraftsData.lua` do not carry reagents.

The server checks each reagent list (1 to 12 entries, count 1 to 100, safe
names) as part of the operation; a bad list rejects the operation as
`invalid_content`. For an owned operation that it accepts (`applied`,
`duplicate`, or `superseded`), it keeps the reagents once per recipe ID in
`addon_recipe_reagents`. The newest scan wins. Each recipe write checks the
member update key. If the key is revoked, the server returns `401` and keeps
only the writes that had permission. A new key can complete the same book.
If the reagent write fails
after the book saves, the server returns `503`. The watcher can retry while
the member still shares the book. A duplicate book can supply the missing
reagents without replacing the book.

The bot's `recipe_materials`
tool uses these counts first (`basis: "in_game_scan"`) and uses the Wowhead
Forever tooltips only when no scan has the recipe (`basis: "wowhead"`).

`installer-state.json` has owner-only access where file modes are available.
It records source signatures, observation times, hashes and results, file
identities, tags, and retry times. The watcher stores no recipes, raw
SavedVariables, or event archive in this file. Officer sync still sends loot
and eligible craft events to the officer route. That uploader has a separate
archive and writes `Data.lua`.

## Guild membership for member uploads

The addon waits for the game to confirm that the player is in Tiger Team
before it starts character scans or sends messages. It stops when the player
leaves the guild.

The addon saves `TigerQuartermasterDB.guild_sync = { v = 1, guild = "Tiger Team", members = { ["nix-forever"] = true } }`.
The keys identify characters on this account that appear on the complete
Tiger Team roster, including offline members. Both programs use lower case
for ASCII and Latin-1 letters in the character name and realm.
The addon clears permission if the roster is unavailable or incomplete, or if
the player is outside Tiger Team. The installer requires an exact key match before it sends a
talent scan, craft book, rank or withdrawal, including a retry. A save without this
permission list gives no access. The list stays on the PC. The installer
cannot detect a departure until the game saves the change.
If a roster update is pending at logout, the addon checks the roster again.
It clears permission if combat prevents that check.

## Character talents

The addon reads the active character's class and talent points only after
the Tiger Team roster confirms membership. The bot shows them next to the class and spec that the member set
with `/me`. They never change that spec, its role, or the loot spec lock. Only
the member sets the main spec for loot, with `/me character set`.

`Talents.lua` and `Client.read_talents` do the reading. The addon reads at
login, at each world entry, and on a talent event (`PLAYER_TALENT_UPDATE`,
`ACTIVE_TALENT_GROUP_CHANGED`, `CHARACTER_POINTS_CHANGED`). It has no window, no
reload, and no message to the guild. It reads nothing in combat. A read that is
missing a value keeps the last saved row.

```lua
TigerQuartermasterDB.talents = {
  v = 2,
  own = {                              -- one row for each confirmed guild character
    ["nix-forever"] = {                -- the lower case "name-realm" key of the craft scans
      character = "Nix-Forever",
      class = "paladin",               -- lower case class file token of UnitClass
      scanned_at = 1795651200,         -- Unix seconds of the last change of this row
      active_group = 1,                -- 1 or 2
      groups = {                       -- 1 entry, or 2 for dual spec
        { group = 1, trees = {
          { name = "Holy", points = 31 },
          { name = "Protection", points = 0 },
          { name = "Retribution", points = 20 },
        } },
        { group = 2, trees = { ... } },
      },
    },
  },
}
```

A group has 1 to 3 trees in the order of the game. Each tree has the name that
the game gives and the points spent, 0 to 70. A client with no dual spec gives
one group. The addon keeps the old row, and its `scanned_at`, when a new read
has the same class, active group, tree names, and points. A row changes only
with a new read that differs. The row is the saved value, not an event. It has
no `seq`, it is not in the outbox, and the uploader of an officer does not send
it.

The spec of a group is the tree with the most points. Equal top points give no
spec, and the bot shows the points only. The bot stores the points and derives
the spec name when it shows them. A tree name that is not in the bot's table
(for example a localized name) shows as the game gave it.

### Talent sync

The watcher reads `talents.own` from each saved file that it already reads for
craft scans. It sends a row once, and again only when `scanned_at` or the
content changes. It keeps the same retry rules as the member craft sync. It
uses a separate request, because the craft reply carries the craft snapshot
and its tag, and a talent row has neither. The craft sharing setting does not
control talents. The watcher sends only version 2 talent rows for confirmed Tiger Team
characters. The addon discards version 1 rows and reads each eligible
character again in game. The bot keeps a row only for a registered character.

`POST /api/addon/talents/sync` uses `Authorization: Bearer <update_key>`.
The JSON request is `{ observations: TalentObservation[] }`. The watcher sends at
most 10 observations in a 32 KiB body. The route refuses more than 10 (`400`) and
a body over 256 KiB (`413`).

| Field | Value |
| --- | --- |
| `character` | The character name without realm. |
| `class` | One of the nine class tokens of the bot, in lower case. |
| `scanned_at` | Unix seconds. |
| `active_group` | 1 or 2. It must be one of the groups. |
| `groups` | 1 or 2 entries of `{ group, trees }`, with `group` 1 then 2. `trees` has 1 to 3 entries of `{ name, points }`. A name is 1 to 32 letters, spaces, hyphens, or apostrophes. |

The server checks the update key when it saves each talent scan and the
reported names. If the key is revoked during the request, the server returns
`401 unauthorized`. Earlier authorized writes remain saved.

The server resolves the character like the craft sync: an active character
that the key's member owns, by its first name or full name. A name that matches
no character, or more than one, gives `unregistered`. A character of another
member gives `not_owned`. The server accepts `scanned_at` up to five minutes
ahead and from 2001 on. A row never expires. The newest `scanned_at` wins. The
route never writes `characters.spec`, `characters.role`, or any loot spec lock.

The bot stores the names from a member's talent and craft uploads in
`addon_seen_characters`. Talent uploads also supply the class. Each accepted
officer scan checks existing links again. The bot uses the latest scan for
up to 12 hours while the device is active and its owner is an officer or GM.

A name correction keeps the same character ID. Signups, attendance, loot,
crafts and talents keep their links. The upload reply stays the same.

- For a unique full name, use the spelling from the game. Ignore case,
  styled letters and accents when comparing names.
- Add a missing surname only if one full name matches the first name and
  no other linked character has that first name. A first name alone never
  replaces a surname.
- To replace a surname, the member's report and the current officer scan
  must agree on one new full name. The scan must omit the old name and the
  bare first name. A successful change retires the old name from current
  reports. A class conflict stops the change.
- A class or Discord alias cannot identify a new character. Leave unrelated
  names for review. Reports for another member and future scans do not count.
- Wait for the name check to finish before sending an officer notice.
  If the check fails, retry the same scan on the next pass.

The bot uses the confirmed full name of the active main for the Discord
server nickname. A nickname cannot rename a character. If a current officer
scan gives a different full name, the bot waits. If the member's own reports
name more than one surname for the main's first name, the bot requires a fresh
unambiguous full name in the current officer scan and waits when that scan is
absent or expired. A unique first name can support a full name from the
member's addon. It cannot supply a surname. A signup or an attendance record
can name an alt without changing the main. The bot checks the evidence again
before it sends a nickname change. A Discord refusal leaves the stored display
name unchanged.

A successful reply is `{ results }`, with one result per observation in request
order. A result has an `index`, a `status`, and for a rejection a `reason`.

| Status | Meaning |
| --- | --- |
| `applied` | The row is new, or it has a newer `scanned_at`. |
| `duplicate` | The row has the same content and the same `scanned_at`. |
| `superseded` | The bot has a newer row, or another row at the same `scanned_at`. |
| `rejected` | The `reason` is `invalid_content`, `future_scan`, `unregistered`, or `not_owned`. |

The watcher records `applied`, `duplicate`, and `superseded` as delivered. It
waits 30 minutes to retry `unregistered` or `not_owned`. Other rejections
suppress the unchanged row. The server returns `400 bad_request`,
`401 unauthorized`, `413 too_large`, `429 too_many_requests`, or
`503 retryable`. It allows 120 requests per trusted address and 30 per member in
a ten-minute window. The watcher stores `Retry-After` and uses a delay with
jitter for network and server failures, as the craft sync does. A failed talent
request does not stop the craft sync.

### What the bot shows

- `/me` shows one line for each character under the class and spec of the
  member: `Addon specs: Holy 31/0/20 (active) · Retribution 0/11/40`. It says
  plainly when the active addon spec is not the main spec that the member set.
- The public roster JSON has an optional `talents` list for each character, with
  the spec name and points of each group and an active flag. The team page
  shows the specs as small text under the class.
- The assistant reads the same rows with the member lookup of `guild_facts`.
  Officers use it to see a mismatch.

## Character gear

The addon saves the worn items of the character that the player is on, for the bot. The bot uses them to answer
"what enchants is this character missing". `Gear.lua` keeps the rows, and `Client.read_gear` does the reading. Like the
talent read, it saves a scan only after the Tiger Team roster confirms membership. It reads one second after login,
after a world entry, after the roster confirmation, after `PLAYER_EQUIPMENT_CHANGED`, and after `UNIT_INVENTORY_CHANGED`
for the player (a new enchant on a worn item). Each event restarts the second, so a swap of many items gives one read. It reads nothing in combat: it waits five seconds and asks again. It has
no window, no reload, and no message to the guild.

```lua
TigerQuartermasterDB.gear = {
  v = 1,
  own = {                              -- one row for each confirmed guild character
    ["nix-forever"] = {                -- the lower case "name-realm" key of the craft scans
      character = "Nix-Forever",
      scanned_at = 1795651200,         -- Unix seconds of the last change of this row
      rows = {                         -- one row for each worn item, in slot order
        { slot = 5, item_id = 1234, item_name = "Chestplate", quality = 4,
          enchant_id = 1891, enchant_name = "Greater Stats +4",   -- enchant_name is nil when the tooltip gave none
          can_enchant = true, missing_enchant = false,
          equip_loc = "INVTYPE_CHEST" },   -- equip_loc is nil when the game gave none
      },
    },
  },
}
```

A row exists for each of the 17 slots of `RaidTools.GEAR_SLOTS` that holds an item. An empty slot has no row. A
character with nothing worn has an empty `rows` table: that is a complete scan. `can_enchant` is
`RaidTools.can_enchant(row)`, the one rule of the addon that the Gear check window uses too. `missing_enchant` is
`can_enchant` with `enchant_id` 0. The bot and the uploader do not know which slots take an enchant: they keep the two
flags as the addon computed them. `equip_loc` is the equip location that the game gives for the item
(`INVTYPE_SHIELD`, `INVTYPE_2HWEAPON`, `INVTYPE_WEAPON`, and so on). It is kept only when it is `INVTYPE_` and capital
letters, digits or `_`, in at most 38 bytes. The bot uses it to pick the recipe of a shield or a weapon. It is not part of
the change test: the same item with a new `equip_loc` does not move `scanned_at`.

Only a complete scan replaces the saved row. A scan is not complete when a slot could not be read (a call that raised an
error, `GetInventoryItemID` too), when an item has no name or quality yet (the game has not loaded it), when the off hand
or the ranged item has no equip location, or when a slot holds an item whose link is not ready (`GetInventoryItemID`
answers, `GetInventoryItemLink` does not). The addon then keeps the old row and reads again after five seconds, up to six
times, until the next event starts a new count. The row keeps its `scanned_at` while the scan is the same, so the watcher
sends only a change. A changed scan always gets the time of the PC: the addon keeps no rule for a clock that is wrong,
because the server limits the stored time (see Gear sync). The table holds at most 64 characters, and item and enchant
names are safe text of up to 120 bytes. A confirmed roster removes the row of a character that left the guild. The row is
a saved value, not an event: it has no `seq`, it is not in the outbox, and the uploader of an officer does not send it.
The craft sharing setting does not control gear, as it does not control talents.

### Gear sync

The watcher reads `gear.own` from each saved file that it already reads for craft scans, for confirmed Tiger Team
characters only. It sends a row once, and again only when `scanned_at` or the content changes. It uses its own request
and the retry rules of the talent sync (30 minutes for `unregistered` or `not_owned`, `Retry-After`, an exponential delay
with jitter, no effect on the craft or talent request). A request holds up to 10 rows and about 30 KiB, because a row can
hold long names.

`POST /api/addon/gear/sync` uses `Authorization: Bearer <update_key>`. The JSON request is
`{ observations: GearObservation[] }`. The route refuses more than 10 (`400`) and a body over 256 KiB (`413`). It reads
gzip like the other sync routes.

| Field | Value |
| --- | --- |
| `character` | The character name without realm. |
| `scanned_at` | Unix seconds. |
| `rows` | 0 to 18 entries in slot order (each slot at most once). |
| `resistance_sets` | Optional. Up to 12 sets with unique `name` values and integer `fire`, `nature`, `frost` and `shadow` values from 0 to 2000. |

If the server cannot confirm guild membership for the character, it skips
the resistance sets and processes the gear observation as usual.

Each row has `slot` (1 to 18), `item_id`, `item_name` (1 to 120 bytes of safe text), `quality` (0 to 7), `enchant_id`
(0 or more), `enchant_name` (safe text, or `null`; a name needs an `enchant_id` above 0), `can_enchant`,
`missing_enchant`, and optionally `equip_loc` (`INVTYPE_` and 1 to 30 capital letters, digits or `_`). The server checks
that `missing_enchant` equals `can_enchant` with `enchant_id` 0. A scan with one bad row is refused whole as
`invalid_content`, and the saved scan stays.

The server never refuses a scan for its time. It stores the lower of `scanned_at` and the time of the request. So a PC
with a fast clock cannot hold the scan ahead of a later one, and after the clock is fixed the next change is newer than
the stored one.

The server resolves the character like the talent sync, and checks the update key in the statement that writes the scan.
A scan replaces the saved one when its `scanned_at` is later than the stored time. An older scan from another PC, or
another scan at the same time, never does. A new scan replaces the whole saved scan: an item that was taken off is gone.
The reasons are the ones of the talent sync, except `future_scan`, which gear never gives. A gear upload does not report
names for `addon_seen_characters`. It never writes a character, a spec, a role, or any loot data. The statuses, the HTTP
errors, and the limits of 120 requests for each trusted address and 30 for each member in ten minutes are the same as for
the talent sync.

### What the bot shows for gear

- The `member_gear` tool of the assistant gives the worn items of an active guild character, the slots with a missing
  enchant, each with the recipe names (`craftQueries`) of an enchanter for that slot, and when the gear last changed
  (more than seven days ago is stale). For a weapon slot the recipe names fit `equip_loc`: a shield gets `Enchant
  Shield`, a two-hander `Enchant 2H Weapon`, a one-hand or off hand weapon `Enchant Weapon`, a held item none. The scan
  keeps its time while the gear is the same, so the age is the time since the last change, not since the last scan. Any
  active member can ask about any active guild character. The bot never shows gear on the website or in a public list.
- A character with no scan has not run the current addon and the Tiger app yet, or has not logged out or used /reload
  since (the game writes the file only then). The assistant says that, and never says that nothing is missing.
- For "can I make them", the assistant then asks `guild_crafts` for each of those recipe names in the enchanting
  profession, which reads the shared craft scans. A slot with no recipe name (head, legs, waist, neck, trinket,
  ranged) has no enchanter recipe. Shoulders never count as missing an enchant.

## Guild work orders in the member installer

The member installer moves work orders between the game and the Worker. It
reads commands from the SavedVariables of the bound game account, sends them to
the order routes, and keeps the results in its own private state. It never writes
to a file that the game owns, and it never writes order data into
`CraftsData.lua` or into any other file that every account of a client loads.

### The outbox of one game account

The outbox is a table in the account's own `TigerQuartermaster.lua`, next to
`install_id`:

```lua
TigerQuartermasterDB = {
  install_id = "q8f3k2...",
  orders = {
    v = 1,                 -- the version of this table
    opt_in = true,         -- the explicit marker of the account
    binding_id = "3f9c…",  -- the binding epoch that the account imported, 32 lowercase hex
    queue = {              -- the commands in the order they were queued
      { id = "cmd-8f2a...", op = "create", request_key = "rq-8f2a...", recipe = "Flask of the Titans",
        quantity = 2, materials = "have", target_member_id = "123456789012345678", note = "for sunday" },
      { id = "cmd-9c31...", op = "claim", order_id = "wo_0123456789abcdef0123456789abcdef" },
    },
  },
}
```

- `identity` is a second table of the same save, next to `orders`. The addon
  writes it and the installer reads it. See "Automatic binding".
- `v` must be `1`. Another version, a missing table, or a missing `opt_in`
  marker means no commands: an old save cannot start a request.
- `binding_id` is the binding epoch that the member imported with
  `qm-installer orders bind`. The installer sends nothing of a save whose
  `binding_id` is not the epoch of the current binding, so the commands of an
  old binding are never replayed. See "The manual import".
- `id` is the local command id, `^[A-Za-z0-9:_-]{8,120}$`. It is unique in one
  install. A command keeps its id and its content for its whole life. The addon
  builds it as `cmd-<binding_id>-<counter>-<nonce>`. The counter is part of the
  save, and a save can be restored from an older copy, so the nonce (the time,
  two random numbers and a counter of the session) keeps the id of a new command
  different from the id of every command of the timeline that was lost.
- `op` is `create`, `claim`, `ready`, `complete`, `cancel`, or `release`. A
  claimed order that its crafter gives back to the open list is `release`.
- A create command carries `request_key` (the same pattern as `id`), `recipe`
  (1 to 200 bytes of text without control characters), `quantity` (1 to 20),
  `materials` (`have`, `partial`, or `none`), and optionally
  `target_member_id` (a 17 to 20 digit member id) and `note` (at most 200
  bytes). The other commands carry `order_id`, `^wo_[a-f0-9]{32}$`.
- A field that is absent takes its default (a missing `quantity` is 1, a
  missing `target_member_id` or `note` is empty). A field that is present with
  the wrong type is not absent: the whole command is refused with the reason of
  that field (for example `invalid_target`) and never sent. A target that is a
  number can never turn a private order into an order for the whole guild.
- The installer reads at most 256 queue entries, keeps the first 32 commands
  of one save, and sends at most two commands in one pass. A save that lists
  the same `id` twice, at any place of the 256 entries that it reads, sends
  neither command.

### What the installer sends

The installer uses the same member update key, the same lock, and the same
five-second cadence as the craft sync. It reads the three lists on each full
pass, about every 15 minutes with jitter, in one request. One pass sends at most
two commands, in addition to the list read of a full pass, so a full outbox
cannot exceed the order rate limits.

| Request | Body | Reply |
| --- | --- | --- |
| `POST /api/addon/orders` | `{ request_key, recipe, quantity, materials, target_member_id?, note? }` | `{ order, created }` |
| `POST /api/addon/orders/claim`, `/ready`, `/complete`, `/cancel`, `/release` | `{ order_id, command_id }` | `{ order }` |
| `GET /api/addon/orders/lists?limit=50` | none | `{ available, mine, requested }`, each list as the old route below gives it |
| `GET /api/addon/orders/available`, `/mine`, `/requested?limit=50` | none | `{ orders }` |
| `POST /api/addon/orders/owner` | `{ character }` | `{ owned: true }`, or `403 { error: "not_owned" }` |

The `lists` route has one key check, one rate count and one expiry for all three lists. The Worker reads the lists
to compute the `ETag`. A poll with a matching tag gets `304` with no body. If the route returns `404`, the installer
uses the three old routes for 30 minutes. It tries the combined route again on the next scheduled refresh after that time.

The paths are fixed in the client and never come from a save or a reply. A
create body is at most 4096 bytes and is byte-identical on every replay of one
command, so the request key returns the order of an earlier attempt. The server
keeps a digest of what a request key asked for, and a key that comes again with
other content is refused with `key_conflict`.

An action carries the command id. The server keeps the first outcome of each
command under the member and the command id, and a retry returns exactly that
outcome, whatever the order did after it:

- A success is recorded with the change in one D1 transaction, together with
  the order as the first answer showed it. A retry returns that order, not the
  order as it is now, and never applies the change a second time.
- A refusal is recorded in the same transaction, with the reason of the state
  that refused it. A retry returns that reason, also after the state has
  changed. A rival who was refused `already_claimed` stays refused when the
  first crafter lets go; the rival sends a new command to claim again.
- A command id belongs to one action on one order. The same id for another
  action or another order is refused with `key_conflict`, whatever the first
  outcome was.

The server keeps these records for 14 days. The installer stops sending a
command that has no outcome 7 days after its first attempt (`RetryHorizon`,
`retry_horizon_days` of the contract fixture), so a record outlives the last
possible retry by a week, which covers a PC clock that is off.

A create keeps a digest of what its request key asked for, and a key that comes
again with other content is refused with `key_conflict`. An order from before
the digest has none: the server then compares the fields of the old order
(recipe, quantity, materials, target and note), and anything that is not the
same, or that it cannot prove equal, is refused with `key_conflict`.

### Receipts

The installer records a receipt for every attempt before the request leaves,
keyed by install id and command id.

- `applied`: the server changed the order for this command, or returned the
  first result of this command.
- `refused`: the server named a reason and nothing changed. The reason is kept,
  with at most five recipe candidates of an unclear recipe. A refused action
  keeps the id of the order that it named.
- `unconfirmed`: the outcome is not known and no later attempt can prove it.

A command with an outcome is never sent again, also after a restart. A save
that lists a known id with other content (the command was changed, or the save
was restored from an older copy and queued a new command under an id of the
first timeline) is not the command that was settled: the installer compares the
digest before it takes a settled receipt as done. The new content is refused
with the reason `command_changed`, never sent, and sent to the addon as that
refusal, never as the old outcome. An attempt with no outcome is tried again
after the retry time of the pass, until `RetryHorizon` (7 days) after its first
attempt. Then it ends as `unconfirmed` with the reason `retry_expired` and is
never sent again.

The installer does not read the member's own lists to guess the result of a
lost reply. The server answers the retry of an action with the first result, so
every refusal of a retry is a real refusal.

An attempt whose command no save lists any more ends as `unconfirmed`. A
change of member key moves the private state to the new key: every open
attempt and every queued command of the old member becomes `unconfirmed`, and
the snapshot of the old member is dropped. The installer keeps the settled
receipt markers and removes their order IDs and recipe candidates. The markers
prevent known commands of the old member from sending under the new key. A new
binding does the same with the reason `binding_changed`.

### Private state and the snapshot

`installer-orders.json` in the config folder has owner-only access where file
modes are available. It holds the binding of the member, the file signatures
and install ids of the saves that were read, the queued command ids, the
receipts, the retry time, and one snapshot of the three lists with the time of
its last successful refresh and its maximum age of 30 minutes. It holds no
update key and no SavedVariables content. At most 256 settled receipts are
kept; a receipt of a command that a save still lists is never dropped.

A read that fails keeps the last good snapshot. A 401 suspends the work order
pass, a 429 keeps the `Retry-After` deadline, and a network failure, a reply
that is not valid, or a 5xx uses the same exponential delay as the craft sync.
An old backend without the order routes answers 404 or 405: the pass then waits
an hour. None of these change the craft state, its retry time, or its cadence.

### The manual import

The member moves work orders into the game by hand. The installer prints text
to the terminal and the member pastes it into the game. The installer never
writes to the saves of the addon, never writes order data into a client-wide
file, and never prints the update key, a hash of it, or an order list into a
file that every account of a client loads. The account inbox below is the one
file of order data in a game folder.

`qm-installer orders bind INSTALL_ID` binds the import to one account save and
prints the pairing text and nothing else. Members do not need it: the addon
shows the command and the install id only in Settings > Advanced (`/qm advanced`),
under "Link by hand (only if automatic linking fails)". The install id is in a
box that the member can select and copy. The Work Orders board, the request
form, and the notices never show the install id or the command.

- `INSTALL_ID` must be a valid install id that a stable SavedVariables file of
  the selected WoW Forever client holds. The installer samples each save twice
  and reads only a save that did not change. It refuses an install id that no
  stable save holds, and it refuses an install id that two account saves hold:
  the import needs exactly one account.
- The command needs the saved member update key and the installer config, and
  it runs under the same lock as the watcher.
- It saves the account folder, the id of the member key, and a new binding
  epoch of 32 lowercase hexadecimal characters in `installer-orders.json`.
- A repeat for the same account and the same member key prints the same pairing
  text and does not change the epoch. When the binding was made by the
  installer (automatic binding), the command makes it the member's own with the
  same binding id and the same ordering epoch: a save that imported the epoch
  stays paired, and the installer does not check the character again.
- A bind of another account, or a change of member key, starts a new epoch. The
  snapshot is dropped, every open attempt and every queued command of the old
  binding ends as `unconfirmed`, and the queues of the old binding are cleared.
  The command also marks every inbox cache as withdrawn up to the old epoch
  (see "The account inbox"), so the cache of the old binding does not wait for
  the new save to be proved.
- **Epoch order.** A new epoch is the Unix second, and always above every epoch
  that the member ever had: the state keeps `epoch_floor`, the highest epoch
  that it gave, and the next epoch is `max(second, floor + 1)`. So two bindings
  in one second, a clock of the PC that went back, the end of a binding, and a
  change of member key never give an epoch that is equal or lower. The floor
  is saved with the state and is never lowered. `withdrawn_epoch` of the state
  is the highest epoch of a binding that ended, and the next epoch is also
  above it. `forget` keeps `installer-orders.json` with `epoch_floor`,
  `withdrawn_epoch` and `ended` (see "Withdrawal") and nothing else: no key id,
  binding, order, receipt, save path or name. A new key after `forget` then
  gets an epoch above every withdrawal that a game account already holds, also
  in the same second and when the clock of the PC went back. A PC that never
  bound an account keeps no file.
- A key that the server refused ends the import. `orders bind` and
  `orders export-string` then print an error and no document, because the key
  holds no member any more.
- The installer sends nothing until a save carries the current epoch: the
  install id, `v = 1`, `opt_in = true`, and `binding_id` must all match the
  binding. A command that a save queued under an old epoch is never sent.
- **One physical source.** The installer sends only from a save that is in the
  account folder of the binding and whose install id no other save of any
  selected client holds. A copy of a bound save, in a sibling account folder, in
  another client, or in the place of the bound save under another account
  folder, holds the same install id and the same epoch. The installer then sends
  nothing from any of them, settles nothing, and reads the saves again on every
  pass until only one is left. It also sends nothing while any save of a client
  is not stable, is reached through a link, or cannot be read as it was sampled,
  because that save could be such a copy. The lists still refresh in that case.
  The clients and the account folders are found again on every pass (about
  every five seconds), not only at the refresh of 14 to 16 minutes, so a copy that
  appeared a minute ago counts before a command is sent, a binding is made, or an
  inbox is written; a new file is stable one pass later. While a copy hides a
  save, the last known commands of that save stay in the state. An attempt that
  has no outcome yet stays open, and is not settled as withdrawn. When the save
  is alone again, the command goes on: the same command, with the same key, is
  asked again and reconciled as for a lost reply.
- **A copy suspends, and it does not end.** A copy suspends an existing
  automatic binding. The binding, its pairing, its epoch, the queue listing and
  every open attempt stay as they were: the character check is not made while a
  copy hides the save, and it does not end the binding as a change of character.
  When the save is alone and stable again, the same pairing and the same
  attempt go on. The same holds for a binding of the bind command. A copy that
  appears beside a save that did not change counts as well: the evidence that
  proved the save is dropped, so the inbox of that account is emptied (see
  "No stale cache") until the copy is gone and the save is proved again. A copy
  that is not stable yet cannot be counted: the evidence stands until the pass
  that finds the copy stable, which is one pass later.
- **A character check that failed stays open.** When the server cannot answer
  the question about a character (a transient failure), the installer saves
  `owner_pending` in `installer-orders.json`. That flag is about the authority
  of the binding. It is not the retry time, which is only request timing and
  which an order route that fails also sets. The question is asked again once
  the retry time is over, also when the save did not change and no refresh is
  due, and also after a restart. A copy that comes and goes does not clear the
  flag, and the character check is not made while a copy hides the save, so the
  first pass with the save alone asks. Only an answer of the server clears the
  flag: `owned` clears it, and `not owned` ends the binding as
  `identity_changed`. The end of a binding, a new binding, `orders bind`, and
  `forget` clear it as well. While the flag is set nothing is sent, no list is
  read, and no inbox is written or added to (the inbox stays as it is, unless a
  copy or a changed character empties it, see "The one gate").
  A saved character that is not the one that the binding was proved for, or
  that is not current, sets the flag. The watcher checks the contents even
  when the size and modification time stay the same. It does this without a
  network request during a retry delay for craft sync or Work Orders.

`qm-installer orders export-string` prints the results document of the current
binding. It reads `installer-orders.json` only. It makes no request, writes no
state, and copies nothing. Without a binding for the current member key it
prints an error and no document.

Sends and exported receipts are scoped to the bound install and the current
member key: a receipt of another install is never exported.

### Automatic binding

A member who installed the addon and the installer needs no bind command, no
pairing text and no officer. The installer binds the one account that the
server proves to be the member's, from the game character that the addon saw in
the guild roster. The bind command and the paste stay, and a binding of the
bind command is never changed by this path.

**The record.** When the guild roster shows the current character in the
`Tiger Team` guild, the addon writes this table into its own save, next to
`install_id`. It writes it again when the character changes and at most once a
day when it does not. No other character is recorded.

```lua
identity = { v = 1, name = "Willow", realm = "Forever", guild = "Tiger Team", at = 1795651200 },
```

`name` and `realm` are 1 to 48 bytes. A name can have single spaces between
words. A realm has no spaces. The fields exclude control characters, tilde,
colon, quote, and backslash. A name also excludes hyphens. `at` is Unix seconds.
The installer reads the record only when the version is `1`, the
guild is `Tiger Team`, and `at` is not more than five minutes ahead and not
older than 30 days. Any other record is not an identity and binds nothing.

**The ownership question.** `POST /api/addon/orders/owner` takes
`{ character }`, the name without the realm. It uses the member update key, the
same order limits as the other order routes (120 requests of an address and 60
of a member in each ten minutes), and the same active roster as the member craft
sync: the folded full name, or a first name that only one active character has.
It answers `{ owned: true }` when that character is an active character of the
key's member. An unknown name, an unclear name, an archived character, and a
character of another member all answer `403 { error: "not_owned" }`, so the
route does not tell a member who owns what. It changes nothing. A key that
stopped working, or a member who left, gets `401`. An old backend answers 404 or
405, and the installer waits an hour.

**What the installer does.** With no binding for the current member key, it
reads the stable saves of the selected clients when a save changed and on each
full pass. It asks about a save only if all of this holds:

- every save of the clients is stable, is a real file in real folders (no link),
  and reads as it was sampled, or the pass does nothing;
- the save has a valid install id, and no other save of the clients has the same
  install id;
- the save has a current identity, and the account folder has one folder name.

It then asks the server about each such save, at most eight, and it makes one
binding only if exactly one of them is owned by the member. No answer, an
answer that is not valid, or a 401, 429, 404, 405 or 5xx binds nothing and uses
the retry rules of the order pass. Two owned accounts bind nothing. A character
that the server did not accept is not asked about again for 30 minutes, and
that memory is not saved. The binding is made as the bind command makes it: a
new epoch of 32 lowercase hexadecimal characters, every open attempt and every
queued command of the old binding ended as `unconfirmed`, and the snapshot
dropped. Before it binds, the installer asks the server again about every
candidate whose answer is from an earlier pass, so a character that changed its
owner within the 30 minutes of the memory can neither make nor break the match.
A remembered answer only chooses the one candidate and suppresses repeated
questions. The server's answers count as a whole: every eligible candidate is
counted, also one that the server accepted on an earlier pass. The installer
remembers each answer, owned or not, for 30 minutes and for the current member
key only, so a character that changes on one account never turns two owned
accounts into one match. The memory is not saved, and a new member key starts
with none. The binding also keeps `auto = true`, the character that the server
accepted, and an ordering `epoch`: the Unix second of the binding, never less
than the epoch of the binding that it replaces. A binding that was saved before
this field gets its epoch on the next pass and keeps its binding id. The installer reads the three lists at once, so the first open of the
board shows orders.

**Pairing from the inbox.** The installer cannot write into the save, so the
inbox of an automatic binding also holds the pairing line (see "The account
inbox"). The addon reads it at the first login or reload after the installer wrote it
(while the account is not linked), and again when the Work Orders board opens.
It applies it only if the account has an `identity` record of the guild and the line is a
pairing line of this account's install id. The inbox also holds `pairing_epoch`,
the ordering epoch of the binding. The addon keeps three numbers in its
`orders` table: `binding_epoch`, the epoch of the binding that the installer
gave; `binding_estimate`, the game time of a pasted pairing, which carries no
epoch, until the installer shows the true one; and `withdrawn_epoch`, the highest
withdrawal that it applied. It replaces a binding with a pairing of another
binding id only when `pairing_epoch` is a whole number above all three, and it
refuses an older, equal, missing, or malformed one with `stale_pairing` before it
changes the queue, the receipts, the snapshot, or the command counter. So the
older cache that the game still holds after a new epoch, after a pasted pairing,
or after a withdrawal cannot bring the account back, and the next binding of the
installer is never blocked, because its epoch is above everything that the
installer gave before. A pairing of the binding that the addon holds changes
nothing, and it teaches a missing epoch. The cache of every binding, also of the
bind command, holds `binding_epoch`: when the payload is for the held binding,
the addon replaces its paste estimate with that true epoch, once, so a paste
does not hold back a binding of the installer that came a second before it. If
the estimate is not replaced yet, the member pastes the next pairing by hand,
which always applies. The first pairing of an account with no binding and no
withdrawal applies without an epoch. Then it applies the results of the same epoch. From that save on, the installer reads the commands as it does for a
bound account.

**Requests before the link finishes.** A member never types a code or follows
link steps. While the account is not linked, the board shows "Linking with the
Tiger app", and Place order does not refuse the request. It keeps it in
`orders.pending` of the saved file:

```lua
pending = { { op = "create", recipe = "tailoring:Runecloth Bag", quantity = 2, materials = "partial", target_member_id = "", note = "", at = 1795651200 } }
```

An entry has the fields of a create command, checked as `WorkOrders.queue`
checks them, and `at`, the Unix second of the request. The list holds at most 3
entries, and an entry that is 7 days old is removed. It holds no binding id, no
command id, and no epoch: it is only what the member asked for. When a pairing
applies (from the inbox at login, from the board, or from a paste),
`WorkOrders.flush_pending` turns each entry into a normal queued command of the
new binding, oldest first, with `WorkOrders.queue`, and removes the entry in the
same step, so a request is queued one time. An entry that the queue refuses as
not valid is dropped. If the queue is full, the rest stay until the next pairing
or until they expire. Entries are queued only when a pairing started a new
link, never on a plain board open or a results paste. The list keeps only
create entries and only the fields above, so an old or edited save cannot add
another action. Without a real clock (`time` is 0) the list is not checked or
changed. The pairing guards (`stale_pairing`, the epoch, the identity) are
unchanged and run before any entry is queued. A withdrawal keeps the waiting
entries, because they belong to no binding. A pairing that replaces another
binding drops them, so a request is never sent under a link that the member did
not have when they made it. Then the addon shows the queued changes a few
seconds after the pairing, with the same rules as a normal Place order (it waits
in combat, a raid, or an instance). The `/craft order` command in Discord needs
no link and works right away.

**While bound.** The installer checks ownership when the character changes and
on each full refresh. An owned character keeps the same epoch. If the bound
save has no current identity or the server refuses ownership, the binding ends as
`identity_changed`: the open attempts and queued commands end as
`unconfirmed`, the inbox is emptied, and the account binds again only if the
server accepts a character of the same save later. The watcher waits for a
stable save before it checks a change.

**Shared game accounts.** Automatic binding checks the roster identity from the
save. A game account that several members share needs the bind
command for the member who should use it.

**Old queued commands.** A command is sent only when its save carries the
current epoch. A save that queued commands before it had any epoch, or under
another epoch, never has them sent. When the addon imports a pairing that
differs from its own, or the first pairing of a save that holds a queue, it ends
that queue as `unconfirmed` with the reason `binding_changed`.

### The account inbox

The watcher also hands the results document to the game, so a member needs no
paste. The inbox is a small add-on of its own, `TigerTeamInbox`, that the game
loads on demand.

- **Files.** `Interface/AddOns/TigerTeamInbox/` holds `TigerTeamInbox.toc` and
  `TigerTeamInbox.lua`. Both are text that the installer writes. The manifest is
  the same for every member and has no member data. The helper `TigerTeamInbox.lua`
  is a comment, and after a withdrawal it also sets the one global
  `TigerTeamInboxWithdrawn` (see "Withdrawal record"). The manifest has Interface 16001,
  `AllowLoadGameType: camelot`, `LoadOnDemand: 1`, and the one SavedVariables
  global `TigerTeamInboxDB`. The member installs nothing: the watcher makes the
  folder in the client that holds the bound account.
- **Cache.** `WTF/Account/<ACCOUNT>/SavedVariables/TigerTeamInbox.lua` holds
  `TigerTeamInboxDB = { ["payload"] = "<results document>",
  ["binding_epoch"] = <whole number> }`, and for an automatic binding also
  `["pairing"] = "<pairing line>"` and `["pairing_epoch"] = <whole number>`, or,
  after a withdrawal, only `TigerTeamInboxDB = { ["withdrawn_epoch"] = <whole
  number> }`, and nothing else.
  The payload is exactly the text of `orders export-string`, built by the same
  code from `installer-orders.json`. It is a cache that the installer can
  always write again. It is never the outbox, and no other file of the game
  holds order data. The cache of a binding of the bind command has no pairing.
- **Who gets it.** One account only: the account folder of the current
  binding, in the one client whose save of that account the last read proved to
  hold the bound install id and, for a binding of the bind command, the current
  epoch. A save of an automatic binding is proven by its install id and its
  account folder before it has imported the epoch, so the inbox can hand it the
  pairing. With no binding, no proven save, or two clients that match,
  nothing is written, and every cache is emptied (see "No stale cache"). Every
  other file of the client stays as it is.
- **The one gate.** One function decides the inbox on every pass, from the
  files as they are now and not from a cached proof alone, with no request and
  also while a retry time waits. It has three results. *Publish*: the binding
  is valid for the key, the key works, one client holds the save that the last
  read proved and that is unchanged, no other save of any client holds its
  install id, and (for an automatic binding) the saved character is the one that
  the binding was proved for and `owner_pending` is not set. *Hold*: only
  `owner_pending` is in the way, so nothing is written and the inbox stays as it
  is. *Clear*: everything else, which includes no binding, a binding of another
  key, a suspended key, a save that is not proved or that changed, a copy that
  was counted this pass, and a character that changed. The retry time of an order
  request never closes the gate: an automatic binding publishes while an order
  route waits, and a copy that appears during that wait still empties the inbox
  at once, for a manual and for an automatic binding. A copy that is not stable
  yet cannot be counted, so the proof stands until the pass that finds it stable,
  which is one pass later.
- **No stale cache.** The gate empties every inbox cache that the bound cache
  does not replace *and that is the installer's*: a cache that names the install
  of the binding in another account or client, a cache that names an install that
  ended, and every account when the state is lost (see "Withdrawal"). A cache
  that names another install belongs to another configuration that shares the
  client, and a cache with no install (empty, a marker, or not valid) holds
  nothing of ours, so both stay as they are. It does so after a change of
  member key, after the end of an automatic binding, after a new bind command,
  after `forget` (under the installer lock, before the watcher is stopped and
  before the private state is replaced), after `install` with a new key (at
  once, not when a watcher starts), and when a 401 suspended the pass, also a 401 of the manifest read
  of the full refresh, which ends that pass before the order pass runs. While the
  craft key is suspended, every tick empties the caches again. An emptied cache is
  `TigerTeamInboxDB = {}` for the install of a binding that is still current, and
  the withdrawal marker of that install's epoch for an install that ended. The installer writes only to a cache file that exists
  already, and never through a link. A cache of an old key, or of an account that
  is not the binding any more, cannot reach the game again.
- **Withdrawal.** An empty cache and a withdrawal are different states. An empty
  cache, a missing cache, a failing load, a failed read, an offline installer, a
  rate limit, and an account whose save is not proved yet are transient: the
  addon keeps what it holds. A withdrawal is the end of a binding for good: a key
  that the server refused (a 401 of the manifest or of an order route), `forget`,
  a new member key, a bind of another account, and the end of an automatic
  binding. The private state ends first and is saved (binding, snapshot, queue
  listing, and `epoch_floor` and `withdrawn_epoch` kept), so a restart or a
  failed step later cannot bring it back. Then every inbox cache of the selected
  clients becomes `{ ["withdrawn_epoch"] = N }`, with `N` the highest epoch of a
  binding that ended. `forget` and the update after a refused key do the same
  before the key goes, and the update does it before the browser flow, so a flow
  that fails or stops leaves no old private data. If cleanup fails, `forget`
  returns the error after it removes the installer files. An update or install
  keeps the previous folder in the configuration so the next run can retry.
  The cleanup tries every account folder and reports each folder that
  it cannot list, check or write; only a folder that does not exist yet is not
  an error. A failed step before it (a watcher that does not stop) does not
  skip it. A
  binding that starts later has an epoch above `N`, so the marker never names it.
  A withdrawal that names its installs is *scoped*: the helper file (see
  "Withdrawal record") is the one durable authority, and the cache marker goes
  only into a cache whose payload or pairing line names an install that ended, with
  the epoch of that install. A cache of another install, which an independent
  configuration of the same client published, is never emptied or marked by it,
  so the addon of that account does not drop its orders on load. Only a
  withdrawal that cannot name an install (`"*"`, the state was lost, or a state
  from before the installs were recorded) marks every cache with the unscoped
  `N`. The addon still reads `withdrawn_epoch` of a cache, so a marker that an
  older installer wrote keeps its meaning. The cleanup covers the folders that the
  run selects now, the folder that the saved config names, and the folders that
  the watcher recorded at its last pass: `install` with a new key and another
  `--wow` folder, and `update --wow` after a refused key, still withdraw the old
  folder. An `update --wow` to another folder with the same key empties the
  inbox of the old folder, because the binding cannot be proved there any more,
  and keeps the binding and the helper.
- **What the addon does with a withdrawal.** `WorkOrders.withdraw(db, N)`, when
  the inbox loads, drops the private orders of every binding with an epoch up to
  `N`: the three lists with their notes, the receipts, and the queued actions of
  `orders`, and the waiting requests. It keeps the rest of the saved file. It records `N` as
  `withdrawn_epoch` and applies a withdrawal once: a marker that the game holds
  again, or an older one, changes nothing. A withdrawal below the epoch of the
  held binding, and a value that is not a whole number, change nothing. A held
  binding with no known epoch (a paste not yet matched) cannot be ordered, so it
  is dropped. An older copy of the inbox then cannot pair the account again, and
  the next binding pairs.
- **Withdrawal record.** The cache is a saved file, so the game can write an
  older copy of it back at logout, after the installer withdrew it. The helper
  file is not a saved file: the game only reads it, each time that the inbox
  add-on loads, and never saves it. After a withdrawal the installer writes
  `TigerTeamInboxWithdrawn = { ["<install id>"] = <whole epoch>, ... }` there,
  one entry for each install that had a binding that ended, with the highest
  epoch of the bindings that ended. The key `"*"` names every install: it is used
  only when the installer lost its private state and cannot name the installs.
  The record holds install ids and epochs and nothing else: no order, pairing,
  key, name or save path. Other installs are not named, so an account that this
  installer never bound is not touched. The installer never lowers an entry: it
  keeps the entries that are on disk, and `forget` keeps `ended` in
  `installer-orders.json`, so a later write with less or nothing keeps them. It
  writes the record only when the folder of the inbox add-on exists, never
  through a link, and with the same lock and the same rename as the cache. The
  merge with the entries that are on disk happens under the lock of the client,
  after the lock is held: an independent configuration of the same client that
  wrote its own entries meanwhile keeps them. The choice of the caches to empty
  is made again under that lock too. On
  load, `Client.read_orders_inbox` returns the record, and the addon withdraws
  `max(record[install_id], record["*"], cache.withdrawn_epoch)` before it applies
  anything of the cache. A cache that the game wrote back from an older copy
  then cannot pair the account or apply results again: its epochs are up to the
  withdrawn epoch. `install` (a new key) writes the record and the markers
  before the browser flow and before the addon install, so an install that fails
  and starts no watcher still leaves the old cache withdrawn.
- **Every pass.** The watcher compares the cache and the two fixed files with
  what they must be on every pass, also when no request was made and the state
  did not change. A file that is missing, empty, or older is written again. The
  game can write its older in-memory copy back after a reload, so the next pass
  after a reload repairs it. A write takes the installer lock and the lock of
  the client, goes to a temporary file in the same folder, and replaces the
  target with one rename. A first look without the lock only decides whether
  anything is to write. The helper, the manifest and the cache are built and
  compared again after the lock of the client is held, so every publish to a
  client that more than one installer shares is safe. The installer writes nothing through a link and
  nothing into a folder that the game did not make, except the inbox folder.
- **The addon.** `Client.read_orders_inbox` asks the game to load
  `TigerTeamInbox` and reads `TigerTeamInboxDB.pairing`, `.pairing_epoch` and
  `.payload`. It runs
  when the Work Orders board opens. It also runs one time in a session, at login
  or reload, as soon as the account has an `identity` record, but only while
  the account is not linked: the pairing of the installer then completes with no
  board opened. A linked account reads the inbox only when the board opens,
  because the game reads the cache file when the add-on loads, and a load at
  the board shows newer results than a load at login. The pairing goes through
  `WorkOrders.pair`, which needs the `identity` record of the account. The
  payload goes through the same `WorkOrders.apply_import` as a pasted document,
  except that a payload from the inbox can never be a pairing,
  so the install id, the epoch, the time, and every record are checked. A cache that is missing,
  damaged, of another account or epoch, or not newer keeps the snapshot that
  the addon holds. A cache cannot add or remove a command of the outbox except
  by a receipt of the same epoch.
- **When the data arrives.** The game reads the cache once, when the add-on
  loads in a session. A document that the installer writes later reaches the
  board after the next `/reload` or login. The paste and `orders export-string`
  stay as the way to import at once.
- **Limits of a withdrawal.** The installer cannot reach into a running game.
  The addon drops its orders only when it loads the inbox, which happens when
  the add-on loads the inbox (at login while the account is not linked, else
  when the board opens) and it was not loaded yet in that session, so a
  withdrawal that the installer wrote after the load waits for the next
  `/reload` or login: a game that already loaded the inbox keeps the old values in
  memory, and the helper file is read again only when the interface loads. The
  saved file of the addon keeps the old orders until the game saves again,
  which it does at logout or `/reload`, and until then a game that never loads
  the inbox again cannot apply the record. A game that saves an older cache after
  a withdrawal cannot undo the record, and the next load applies it. With the watcher off, no
  pass writes the marker again: a cache that the game wrote back after the
  withdrawal stays until the watcher runs, and the older cache is then refused by
  epoch only for an addon that applied the marker before. A text that a member
  already pasted or copied from `orders export-string` is not reachable. A
  cleanup of the cache can fail for a reason of the file system. It is then
  reported, not hidden. Two installers that bind the same account folder of one
  client still write the same cache file, and the last write wins: the scope of a
  withdrawal protects the caches of other accounts, not a shared account. A
  marker without an install that an older installer already wrote stays where it
  is, and the addon of that account still applies it on load. The inbox of a
  folder that the installer no longer selects, and that no recorded state names,
  is not found.

### Board messages in game

Members of the guild can pass on the open guild board and what they just did to
it, so a board changes in game before each member's own installer has synced.
**The server stays the one authority.** A board message is a hint. The addon
never queues a command from it, never writes it into the saved results of the
account, and shows it only until the own inbox is newer or equal. The wire is
`WorkOrders.gossip_*` of `WorkOrders.lua`, and the send goes only through
`Client.send_board_message` of `ClientAdapter.lua`. The addon never uses chat
text for it.

- **Prefix.** `TigerQMWO`, registered with the other prefixes. A message is
  `W1|<kind>|...`, plain UTF-8 with no control byte. The prefix, one separator and
  the body are at most 255 bytes. A new wire version has a new `W<number>`, and
  an addon drops a version that it does not know.
- **Who may send and receive.** Only a linked account in the guild `Tiger Team`.
  A receiver drops a message from itself, from a sender that is not on its guild
  roster, and from a sender that is offline in the roster. Every receiver checks
  every message again, whatever the sender claims.
- **Numbers.** A revision is a decimal whole number from 0 to 4294967295 with no
  sign and no leading zero. `0` means that the sender holds no board and is only
  said in an announce.

| Kind | Channel | Body | Meaning |
| --- | --- | --- | --- |
| `A` | `GUILD` | `W1|A|<revision>` | The sender holds a board of this revision. |
| `Q` | `WHISPER` | `W1|Q|<revision>` | The sender holds this revision and asks the receiver for a newer board. |
| `B` | `WHISPER` | `W1|B|<tid>|<index>|<count>|<chunk>` | One part of a board. |
| `N` | `GUILD` | `W1|N|<order_id>|<action>|<character>|<key>` | The member did this to the order. |

A message on the other channel than the table says is dropped.

**The board.**

- An announce goes out after the guild roster is known (after a delay of 0 to 10
  seconds, so that the guild does not announce together) and after a new inbox
  with a higher revision. An announce names the revision of the own inbox, never
  that of a guild board. A sender sends at most one in 60 seconds, and a
  receiver ignores a second one of the same sender inside 60 seconds. A member
  that holds no board says `A` with `0`. A holder that hears an announce of a
  lower revision answers with its own announce after 2 to 10 seconds, and does
  not answer when it hears one of an equal or higher revision first.
- A member that hears a higher revision than it holds sends one `Q` to that
  sender, and waits 60 seconds for the answer, with one request at a time. The
  holder answers a `Q` only when the revision of its own inbox is higher than the
  one in the `Q`, and to one requester at most once in 30 seconds. A duplicate is
  ignored. **A member serves only its own inbox, never a board that it got from
  the guild,** so a board does not travel from member to member. When the parts
  of a transfer and the messages already waiting would be more than 60, the
  holder sends nothing and does not count the request, so the requester can ask
  again.
- The holder sends the board as a text of its open guild orders and cuts it into
  parts of at most 180 characters of base64url (`A-Z a-z 0-9 - _`, no
  padding). `tid` is 8 lowercase hexadecimal characters that name one transfer,
  `index` runs from 1 to `count`, and `count` is at most 128. Every part but the
  last has exactly 180 characters. The sender spaces its messages at least half a
  second apart, waits after a throttle, and sends no board message while a loot
  window is busy. Set `partial` to 1 if the snapshot is partial or if a transfer
  limit omits an open guild order. Private and expired orders do not count.
- The receiver reads parts only from the member it asked, inside the 60 seconds,
  and only one transfer of that member at a time. When all parts are there, it
  decodes the text and refuses the whole board for any damaged part, any field
  that breaks its rule, a twice-named order, more than 20 orders, or a revision
  that is not higher than the board it holds. The text of a board is one header
  line `<revision><TAB><partial>` and one line per order with ten fields separated
  by a tab: `order_id`, `profession` (`[a-z_]` up to 64), `recipe_name` (up to
  200 bytes), `item_name` (up to 200), `quantity` (1 to 20), `materials`,
  `requester_name` (up to 64), `expires_at`, `item_id`, `recipe_id` (the last two
  as in the `O` record, or empty). Each line ends with a newline.
- The board that a member holds for display is the one of the higher revision of
  its own snapshot and a guild board. **The own snapshot wins a tie, and a
  snapshot without a revision cannot be compared, so it always wins.** The
  guild board lives only in memory. A reload of the interface (which each Work
  Orders action does) drops it, and the next announce of a holder brings it
  back. The board shows `From guild (not yet synced)` while a guild board is in
  use. The lists `mine` and `requested` always come from the own snapshot.
- A member refuses a guild board, and an announce, whose revision is more than
  1000000 above its own inbox. A guild board that the member holds expires 30
  minutes after it arrived.

**The notices.**

- A member that queues `claim`, `release`, `ready`, `complete` or `cancel` for an
  order of a board that it sees sends one `N` before the reload that sends the
  command. `character` is the name of the character with no realm (the same name
  rules as the identity of the account: no space, no `~`, no `:`, no `"`, no `\`,
  no `|`, no `-`, up to 48 bytes). `key` is the counter and the nonce of the
  command id, as `<digits>-<hex>` up to 32 characters. The part of the command id
  that holds the binding is never sent. A personal order (one with a target)
  sends no notice, and `create` sends none.
- A receiver drops a notice for an order that it does not hold on its board, for
  a personal order, for a `character` that is not the sender, and for a `key`
  that it has seen. It keeps the last notice of an order, at most 64 in all. The
  board shows the notice as `Claimed by <name> (waiting for sync)` (and the same
  for `Released by`, `Marked ready by`, `Completed by`, `Cancelled by`) until a
  board of a higher revision is held (own inbox or guild), or until 30 minutes
  pass. A notice never changes the state of an order. The notice goes out when
  the command is queued, so it can show for a command that the server later
  refuses, or before a reload that waits for the end of a raid. It still ends at
  the next board or after 30 minutes.

**Privacy.** A board message never holds a personal order (an order with a
target), a note, the requester id, the target, the crafter, an install id, a
binding id, a command id, a receipt, a queued command, or the `recipe_key`. The
text of an order holds only what every member already sees on the open guild
board.

**Limits that this version has.** The wire was written against the documented
addon message API and a local mock. It has not run in a Forever client yet. The
whisper to a member uses the same name rules as the craft sync. The server
throttle of addon messages is unknown, so the sender backs off for 10 seconds
after a throttle result (`3` or `8` of `Enum.SendAddonMessageResult`).

### SHARED CONTRACT v1

The pairing text and the results document use the same wire rules.

- A document is ASCII text, valid UTF-8, of at most 16384 bytes.
- One record is one line. A tilde (`~`) separates the fields. Every line
  ends with one newline (U+000A), the last line included. The addon also
  accepts older documents that use tabs throughout.
- A field that can hold any character is the lowercase hexadecimal of the UTF-8
  bytes of the text. An empty optional field is an empty column.
- A document holds no other control byte and no byte above 0x7E.

The pairing text is one line:

```
QMWO1~B~install_id~binding_id
```

`binding_id` is 32 lowercase hexadecimal characters. The line ends with a
newline.

The results document starts with one header line:

```
QMWO1~S~install_id~binding_id~refreshed_at_epoch~partial~revision
```

- `refreshed_at_epoch` is the Unix time in seconds of the last successful
  refresh of the snapshot, or `0` when the state holds no usable snapshot. It is
  for the display of the age. It is not the order of the snapshots.
- `partial` is `0` or `1`.
- `revision` is the revision of the snapshot, a decimal number. The installer
  saves it, raises it by one with each read of the lists, and never lowers it,
  so it orders the snapshots also when the clock of the PC went back. `0` means
  no revision.

A header of six fields, from an installer that has no revision, is still read.

Zero or more `R` and `O` records follow, and the document ends with one line
that holds the single field `END`.

An `R` record has seven columns:

```
R~command_id~outcome~reason~order_id~op~subject
```

- `outcome` is `applied`, `refused`, or `unconfirmed`.
- `reason` is lowercase snake case, or empty.
- `order_id` is an order id of the server, or empty.
- `op` and `subject` name the command that the receipt settled. `op` is
  `create`, `claim`, `ready`, `complete`, `cancel`, `release`, or empty. For a
  `create` the `subject` is its request key, a colon, and the content hash of
  the request: the djb2 sum modulo 2^32 of the recipe, quantity, materials,
  target and note joined by newlines, as 8 lowercase hex digits. For every
  other command it is the order that it acts on. Each is empty when the command had no valid one. After
  `command_changed` they name the command that the save lists now.

The addon removes a queued command only for a receipt of its id whose `op` and
`subject` are those of the queued command (`command_op` and `command_subject`
of `WorkOrders.lua`). A receipt of the same id with other values, or a receipt
of five columns, which names nothing, cannot be proved to belong to the queued
command. The addon removes the command and records the receipt as `unconfirmed`
with the reason `command_changed`, and never as `applied` or `refused`. A
receipt of a command that is not queued is kept as the installer wrote it,
except that a `command_changed` result that the addon decided stays: a later
copy of the same receipt never replaces it.
The addon also reads a record of five columns, without `op` and `subject`.

An `O` record has twenty columns:

```
O~scope~order_id~state~profession~recipe_key_hex~recipe_name_hex~item_name_hex~quantity~materials~requester_id~target_member_id~crafter_id~note_hex~expires_at_epoch~requester_name_hex~target_name_hex~crafter_name_hex~item_id~recipe_id
```

The three name columns hold the in-game name that the server shows for each
person of the order: the main character, or the display name of the member. A
name has at most 64 bytes. An empty name column is a person that the order does
not have, or a name that the server could not show. A record of fifteen columns,
without the names, and a record of eighteen columns, without the ids, are still
read.

`item_id` and `recipe_id` are the numbers that the craft scan of the addon holds
(`item_id` and `recipe_id` of a recipe of `CraftsData`), each a decimal number
from 1 to 2147483647 with no leading zero, or empty when the order has none. The
addon uses them for the icon and the materials. `recipe_key` is the catalog key
of the scan (a decimal recipe id, or a length-prefixed key) and is not an id of
the game. In the snapshot of the addon, `item_id` and `recipe_id` of an order
are numbers, or `nil` when the column is empty. `target_member_id` is `""` when
the order has no target.

- `scope` is `available`, `mine`, or `requested`.
- `quantity` is a decimal number and `expires_at_epoch` is Unix seconds.
- The `*_hex` columns are the lowercase hexadecimal of the UTF-8 bytes of
  the text, or empty when the field is absent.

The order of the records is fixed:

1. The `R` records come first. They are the terminal receipts of the commands
   that a save of the bound install still lists, ordered by command id. An
   attempt with no outcome is not a terminal receipt and is not in the
   document.
2. The `O` records follow in the order of need, so that the byte limit never
   takes the work of the member before the orders of anyone else: first the
   orders of `mine` and the orders of `requested` that are still `open`,
   `claimed`, or `ready`, then the orders of `available`, then the closed orders
   of `requested`. Each group is by scope and order id. The scope column names
   the list of each record, so the addon does not need the order.

`partial` is `1` when the state holds a record that the document does not:

- a record that does not fit as a complete line before the `END` line;
- a record whose text is not valid UTF-8 or holds a control byte;
- a snapshot that is old or incomplete: another version, no refresh time, or a
  list that was not read. Such a snapshot is not exported as data:
  `refreshed_at_epoch` is `0` and no `O` record is written.

A line is never cut, the `END` line is always written, and this version has no
pagination.

The addon side of the contract:

- The addon writes the imported `install_id` and `binding_id` into the
  `orders` table of its own account save, with `v = 1` and `opt_in = true`.
- The addon compares `revision` with the revision it already holds and ignores
  a document that is not newer, so an older document cannot replace newer data,
  also when the clock of the PC went back. A snapshot with a revision replaces
  one without (the upgrade of an old save). Two snapshots without a revision are
  ordered by `refreshed_at_epoch`, as before. A document with
  `refreshed_at_epoch = 0` adds no orders.
- The addon keeps, with each result, the kind of the command and, for a create,
  the recipe, so the board can name the result. The note is not kept.

## Boss strategies in the member installer

Raid leads agree on a strategy for each boss in the `#raid-strategies` forum
and press Confirm in Discord. A confirmed strategy is live. The member
installer copies the live strategies to the game, so the addon can show them.
This part has no UI. The addon only reads and checks the data.

### `GET /api/addon/strategies`

The request uses `Authorization: Bearer <update_key>`. The key of a member who
left the guild is `401 unauthorized`, as for the craft sync. The reply is
`Cache-Control: private, no-store` and has an `ETag`. A request with the same
tag in `If-None-Match` gets `304` with no body. The route allows 120 requests
per trusted address and 30 per member in a ten-minute window. Other errors are
`405 method not allowed`, `429 too_many_requests` (with `Retry-After`) and
`503 retryable`.

```json
{
  "schema": 1,
  "revision": "s1-<64 hex>",
  "duties": [],
  "nights": [{ "key": "wednesday", "label": "Wednesday" }],
  "my_nights": ["wednesday"],
  "strategies": [{
    "id": 7, "night": "wednesday", "boss": "Kael'thas", "boss_key": "kael'thas",
    "summary": "Kill the adds first.",
    "phases": [{ "name": "Phase 1", "lines": ["{skull} is the main tank."] }],
    "cooldowns": [{ "when": "Phase 2 start", "player": "Brindle", "ability": "Heroism", "note": "optional" }],
    "pull_check": {
      "buffs": [], "consumables": ["Greater Nature Protection Potion"],
      "consumable_ids": [{ "name": "Greater Nature Protection Potion", "item_id": 13458, "aura_spell_id": 17546 }],
      "resistances": [{ "school": "fire", "min": 120 }],
      "min_durability_pct": 80
    },
    "confirmed_at": "2026-12-05T18:00:00.000Z"
  }]
}
```

- The optional `pull_check.consumable_ids` list adds verified Wowhead Forever IDs to the existing names.
  Each entry must match one name in `consumables` exactly. Each name occurs at most once in the ID list.
  The required `item_id` and optional `aura_spell_id` are integers from 1 to 2147483647.
  The bot gets the IDs from the item record. It omits an ID it cannot verify. The installer writes
  the same fields into Lua. Older readers can still use the names. An edit that changes a name
  cannot transfer the old IDs to the new item. An item in the bags or its active aura is sufficient.
- Manual checks and ready checks use the shared boss selection. The C1 query and answer carry
  the strategy ID for an unchanged plan without item IDs. For a local edit or a plan with item IDs,
  the field carries a versioned checksum above 2147483647. It covers the strategy ID, durability,
  ordered buffs, items, confirmed item and aura IDs, and resistances. Optional I1 links help
  the client check the player. They do not change the checksum. A mismatch or missing durability cannot
  give a pass. The reply has one bit per consumable. It never includes bag counts.
  See [Pull check messages](#pull-check-messages) for the two answers.
- A confirmed raid roster can supply the assignments. The bot checks the roster again before it
  publishes the plan. The roster reference stays in Discord and the bot database.
- A boss has one plan for every raid. The addon still groups plans by night, so
  the reply has one fixed night: `nights` is always
  `[{ "key": "wednesday", "label": "All raids" }]` and every strategy has
  `"night": "wednesday"`. `strategies` are the live strategies in order of boss
  key. The fields of a strategy are those of
  `packages/core/src/boss-strategy.ts`. `summary`, `note` and
  `min_durability_pct` can be missing. A marker in a line stays as text, for
  example `{skull}`.
- **Names.** The bot stores a first name ("Oak") and Discord shows it. The addon
  matches the full in-game name ("Oak Warden") for the personal lines and the
  cooldown assignments of a player. So the reply writes the full name again: a
  cooldown `player` that is the first name of exactly one active character, and
  such a first name at a word boundary in the summary and in the phase lines. A
  full name, a first name that two characters share, and an unknown name stay as
  they are. A text that would pass its limit with the full name stays as it is: 200
  characters for a line, 400 for the summary, 24 characters and 96 bytes for an
  owner. An edit that comes back from the game with full names is saved with
  first names again.
- `my_nights` is always `[]`, so every member sees the same plans. The bot
  reads no Discord role for this route.
- `revision` is `s1-` and the SHA-256 of the reply without `revision`. It
  changes when a strategy changes. A change of
  nothing gives the same revision.
- **The `|` sign.** The server doubles each `|` in each text (boss, boss key,
  summary, phase names, lines, cooldown cells, pull check items, night
  labels). WoW then shows one `|` and never reads `|c`, `|T`, `|H` or `|K` as a
  code. The text of a strategy cannot carry an escape sequence.

`duties` contains only the caller's assignments for visible raids. Each entry
has `raid_id`, `boss`, `text`, `categories`, `position`, `marked_ready` and a
checked `macro` or null. With no assignments the array is empty.

### `StrategyData.lua`

The watcher asks for the strategies on the same schedule as the craft tag: at
startup and about every 15 minutes, and in a manual `sync`. It checks the reply
again, in `internal/strategydata`. It refuses a schema other than 1, a text with
a single `|`, a control character, and a list over its limit. The check
protects the addon if the server is not the expected one.

A good reply becomes `Interface/AddOns/TigerQuartermaster/StrategyData.lua`
in each selected client, with one atomic replace under the client lock:

```lua
TigerQuartermasterStrategies = {
  ["generated_at"] = 1795651200,
  ["my_nights"] = { "sunday" },
  ["nights"] = { { ["key"] = "sunday", ["label"] = "Sunday" } },
  ["revision"] = "s1-...",
  ["schema"] = 1,
  ["strategies"] = { ... },
}
```

- The writer is the same safe Lua writer as for the craft file. It quotes and
  escapes every string. The file holds data only.
- The watcher reads the `revision` of the file that exists. It writes a file
  only when the revision is different, or the file is missing. `generated_at`
  is the time of the write.
- A network error, a `4xx`, a `5xx` or a reply that fails the check keeps the old
  file. The next full pass tries again. An error does not fail the craft sync
  or the work orders of the same pass.
- An addon update keeps `StrategyData.lua`, like `Data.lua` and
  `CraftsData.lua`. The package has an empty placeholder (comments only). An
  installer that never wrote the file works: the addon treats the global as
  optional.
- The file reaches the game at the next login or `/reload`.

### The addon module

`Strategy.lua` is a pure module (no game API, no UI). It reads
`TigerQuartermasterStrategies` when it is first used, or when
`Strategy.load(raw)` gets a table. It never raises an error.

- It accepts schema 1 only. A missing global, another schema, or a value that
  is not a table gives no data.
- It drops each bad entry and keeps the others. A bad entry has an unknown
  night, a text that is not a string, too long, with a control character, or
  with a single `|`, no phase, or a wrong number. A strategy with no valid phase
  is dropped. It keeps at most 100 strategies, 8 phases of 12 lines, 40
  cooldowns and 20 items in each pull check list. The text limits are twice the
  server limits, because of the doubled `|`.
- It returns checked copies. Callers must not change them.

| Function | Result |
| --- | --- |
| `Strategy.nights()` | The list of `{ key, label }`. |
| `Strategy.my_nights()` | The night keys of this member. Empty means unknown: show every night. |
| `Strategy.list(night)` | The strategies of one night, by boss key. All nights when `night` is `nil`. |
| `Strategy.find(night, boss_key)` | One strategy, or `nil`. |
| `Strategy.boss_key(name)` | The key that the server makes with `bossKey`: curly quotes become `'`, white space is trimmed and made one space, and the letters are lower case. |
| `Strategy.revision()` | The loaded revision, or `nil`. |
| `Strategy.find_confirmed(night, boss_key)` | The confirmed strategy with no edit on it, or `nil`. |
| `Strategy.parse_edit(text, identity)`, `Strategy.parse_box(box_text, identity)`, `Strategy.to_edit_text(strategy)` | The edit text parser of the bot, in Lua (see "Strategy edit message"). `parse_box` reads the text of the edit box, where `||` is one `|` sign. |
| `Strategy.set_edit(item)`, `Strategy.clear_edits()` | Put an edit made in a raid on top of the confirmed strategy, until a confirmed strategy with a higher ID is loaded. `Strategy.list` and `Strategy.find` return the edit (`item.edited` is true, `item.edited_by` is the name). |

`Strategy.boss_key` lower-cases ASCII letters and the Latin-1 capitals. A boss
name in another script keeps its case in the addon, and the server lower-cases
it. No boss of the raids has such a name. `strategy.test.lua` and
`apps/bot/test/addon-strategies.test.ts` use the same vectors. The Go writer
test and `strategy.test.lua` share `addon/test/fixtures/StrategyData.sample.lua`,
so a change of the writer or of the validator that breaks the other fails a test.

## Loot lists in the member installer

Every member can see the three loot lists of the open season and the awards of the season: in the addon (Standings and
History), in the `#loot-standings` post of the bot, and with `/loot standings` and `/loot history`. The installer and the
officer uploader copy the same data to the game. The addon only reads and checks it.

### `GET /api/addon/ledger`

The request uses `Authorization: Bearer <key>`. The key is the update key of a member (the installer), or the device token
of an officer (the uploader). Another key, and the key of a member who left the guild, is `401 unauthorized`. The reply is
`Cache-Control: private, no-store` and has an `ETag`. A request with the same tag in `If-None-Match` gets `304` with no
body, and the client keeps its last body for that case. The route allows 120 requests per trusted address and 30 per member
in a ten-minute window. Other errors are `405 method not allowed`, `429 too_many_requests` (with `Retry-After`) and `503 retryable`.

```json
{
  "schema": 1,
  "revision": "l1-<64 hex>",
  "generated_at": 1796817600,
  "you": "<member id of the key>",
  "season": { "name": "Season 1" },
  "prized_items": 3,
  "ledgers": {
    "ordinary": [{
      "member_id": "m1", "position": 1, "name": "Brackenfoot", "class": "warrior", "display_name": "Bracken",
      "credit": "+1/3", "credit_dec": 0.33, "turn": 3, "wins": 0, "qualified": true, "new": false
    }],
    "prized": [], "offspec": []
  },
  "awards": [{
    "id": 4, "at": 1795651200, "raid": "Karazhan", "boss": "Prince Malchezaar",
    "item_id": 28770, "item_name": "Gloves of the Fallen Champion", "quality": 4,
    "winner_id": "m1", "winner": "Brackenfoot", "winner_class": "warrior",
    "kind": "prized", "ledger": "prized", "group": "qualified main", "n": 2,
    "change": "-1/2", "change_dec": -0.5, "reason": "Wins: highest credit.",
    "claimants": [{
      "member_id": "m1", "name": "Brackenfoot", "claim": "main", "in_group": true,
      "credit_before": "+1", "turn_before": 2, "reason": "Wins: highest credit."
    }]
  }],
  "awards_total": 1
}
```

- **`you`** is the member id of the key. The own row is the row of a list whose `member_id` equals `you`, on any character
  of the player. With no `you`, there is no own row. A winner is the own award when `winner_id` equals `you`.
- **Rows.** A list is in the order of a contested win: higher exact `credit` first, then the earlier turn. `position` is the
  place in that order. `turn` is a rank from 1 to the number of rows (1 is the earliest turn), not the stored number.
  `credit` is the exact reduced fraction (`+1/3`, `0`, `-3/4`) and `credit_dec` is the same value rounded to 2 decimals.
  Two rows tie on credit when their `credit` texts are equal. `wins` counts the contested wins of the season on that list.
- **Prized list.** The qualified members come first, then the recruits, each group in the order above. `position` counts
  through both groups. A `qualified` member has 6 credited raids. A recruit is a raid-rank member with fewer.
- **New members.** A member with a raid rank and no ledger account yet is in each list with `new` true, zero credit and a
  turn at the back, in join order. The row is marked until the settlement of a raid writes the account.
- **Names.** `name` is the main character. The standings list only mains. `display_name` is the Discord
  display name. Show the first name and last initial, for example Alder S.
  Use the character name if no member is linked. Keep character names for records and actions. `class` is the class of the main, or missing.
- **Awards.** The newest 500 delivered awards of the open season, newest first. An optional raid, an award that no delivery
  booked, a bank or disenchant item and a held award are not in it, as in the public loot log. `awards_total` is the number
  that the season has, so the addon can say that the list is cut. `kind` is `need`, `prized`, `offspec`, `assigned` or
  `free`. `n` is the number of claimants in the selected `group`. `change` is the credit change of the winner and is missing
  when the award was not contested. `claimants` are the entries that `/loot why` shows: every claim with its credit and
  turn before the award (a stored number) and its reason. `credit_before` and `turn_before` are missing for a claimant
  outside the selected group.
- **Member data.** Only the caller receives their `you_profile` (main, version, spec, role,
  crew, talent comparison, missing enchants and resistance sets), `my_attendance`
  (credited and required counts, raids and bench minutes) and `my_loot_incidents`.
  Held raids stay hidden from all callers. Incident summaries and open claims stay private.
- **Guild data.** `main_alt` links confirmed game characters to mains and crews.
  `worn_items` maps item IDs to confirmed character names. `prized_items` is the count.
  `prized_catalog` lists item IDs and names. `bis_lists` contains approved gear.
  `profession_shortages` lists gaps by profession with main and character counts.
- **Boss kills.** `boss_kills` maps each boss name to the number of settled,
  official raids with a kill in the open season. Held raids, optional raids and
  incidents do not count. A missing boss has zero kills.
- **The `|` sign.** The server doubles each `|` in each text, as for the strategies, so a name cannot make a WoW escape
  sequence such as `|c`, `|T`, `|H` or `|K`.
- **`revision`** is `l1-` and the SHA-256 of the reply without `revision` and `generated_at`. It differs for each `you`.

### `LedgerData.lua`

The installer and the uploader ask for the lists on a full pass: at startup and about every 15 minutes, and in a manual
`sync`. They check the reply again, in `internal/ledgerdata`: schema 1, the field types, the enums, the limits (500 rows
in a list, 600 awards, 60 claimants of an award), a text with a single `|`, and a control character. The check protects the
addon if the server is not the expected one. The writer copies only the fields below, so a field that the server adds later
never reaches the game.

A good reply becomes `Interface/AddOns/TigerQuartermaster/LedgerData.lua` in each selected client, with one atomic replace
under the client lock. The officer uploader writes the same file in its client, so an officer sees the same lists as a raider.
`Data.lua` does not feed these pages, and the global is not the global of `Data.lua`: a valid `Data.lua` turns raider mode off.

```lua
TigerQuartermasterLedgerData = {
  ["awards"] = { { ["at"] = ..., ["boss"] = ..., ["change"] = ..., ["change_dec"] = ..., ["claimants"] = { { ["claim"] = ...,
    ["credit_before"] = ..., ["in_group"] = ..., ["member_id"] = ..., ["name"] = ..., ["reason"] = ..., ["turn_before"] = ... } },
    ["group"] = ..., ["id"] = ..., ["item_id"] = ..., ["item_name"] = ..., ["kind"] = ..., ["ledger"] = ..., ["n"] = ...,
    ["quality"] = ..., ["raid"] = ..., ["reason"] = ..., ["winner"] = ..., ["winner_class"] = ..., ["winner_id"] = ... } },
  ["awards_total"] = 1,
  ["generated_at"] = 1795651200,
  ["ledgers"] = {
    ["offspec"] = {}, ["ordinary"] = { { ["class"] = ..., ["credit"] = ..., ["credit_dec"] = ..., ["display_name"] = ...,
      ["member_id"] = ..., ["name"] = ..., ["new"] = ..., ["position"] = ..., ["qualified"] = ..., ["turn"] = ..., ["wins"] = ... } },
    ["prized"] = {},
  },
  ["prized_items"] = 3,
  ["revision"] = "l1-...",
  ["schema"] = 1,
  ["season"] = { ["name"] = "Season 1" },
  ["you"] = "m1",
}
```

- A key with a null value is left out: `season` is missing when no season is open, `you` is missing when the reply has
  none, and so are `class`, `item_id`, `quality`, `winner_id`, `winner_class`, `ledger`, `group`, `change`, `change_dec`,
  `credit_before` and `turn_before` when they are null. Lists are `{}` when empty.
- `generated_at` is the time of the check on this PC, not the time of the server. It tells the addon how old the lists
  are. The writer writes the file when the `revision` is different, when the file is missing, or when the stamp of an unchanged
  file is 30 minutes old, so the stamp stays fresh while the lists do not change.
- A network error, a `4xx`, a `5xx` or a reply that fails the check keeps the old file. The next full pass tries again. An
  error does not fail the craft sync, the work orders or a loot upload of the same pass.
- An addon update keeps `LedgerData.lua`, like `Data.lua` and `CraftsData.lua`. An installer that never wrote the file
  works: the addon treats the global as optional and shows that the lists are not on the PC yet.
- The file reaches the game at the next login or `/reload`.
- `addon/test/fixtures/LedgerData.sample.lua` is the file that the Go writer gives for a fixed reply. The addon tests load it,
  so a change of the writer or of the addon that breaks the other fails a test. Run the writer test with `UPDATE_GOLDEN=1`
  to write it again.

## Member feeds and commands

Use the member update key. GET replies have an ETag and
`Cache-Control: private, no-store`. A matching tag gives `304`. The server
checks access again after each private read and after it reads a command.
Use JSON bodies of at most 32 KiB. The server escapes WoW text in replies.

| Route under `/api/addon/` | Contract |
| --- | --- |
| GET `market` | Snapshot time, item prices, seven-day averages and trends, craft costs, savings and disenchant values. If Auction House is off, `synced_at` is null and both lists are empty. |
| GET `news` | Published posts for the last seven days with class tags, bounded article body (`content`), structured text blocks (`blocks`), and optional `https://` article link (`url`). |
| GET `coach` | The caller's goals and raid trends. If Warcraft Logs is off, the caller gets saved goals and no trends. A muted member gets empty lists. |
| GET `bounties` | Open runs with `participants` (confirmed game name and role), `goals`, `my_goals` and `waiting` (confirmed name and goal). |
| POST `bounties/action` | Send `command_id` and `op`. Use `add_goal` with `goal`, `clear_goal`, `claim_spot` with `run_id` and `role` (tank or healer), or `complete_run` with `run_id`. |
| POST `ledger/spec` | Send `op: set_my_character_spec`, `command_id`, `character_id`, `version`, `spec` and optional `role` for your main before the raid lock. |
| POST `strategies/ready` | Send `op: mark_boss_ready`, `command_id`, `raid_id` and `boss` for your assignment. |
| GET or POST `guild-bank` | Read the shared in-game Guild Bank vault. Any serving officer with a confirmed character can send `character`, `designated: true`, optional `source: "vault"`, optional `scanned_at` (positive integer Unix seconds), and `reagents` (up to 300 unique positive `item_id` entries, count `1..100000`). The officer device token also permits this write. When `source` is `"vault"`, the server accepts reagents and raid consumables, ignores stale delayed retries whose `scanned_at` is absent or strictly older than the stored vault `scanned_at`, and stores one shared snapshot at `qm:bank:guild`. When `source` is omitted (legacy bank-alt bag scan), the server enforces the crafting reagent allowlist and writes only to `qm:bank:<member>:<charId>`, never overwriting `qm:bank:guild`. Reads return `[{ character: "Guild Bank", reagents }]` when `qm:bank:guild` exists and parses (returning empty `[]` if `qm:bank:guild` exists but is malformed, never falling back to legacy rows), and fall back to legacy `qm:bank:<member>:<charId>` officer rows only when `qm:bank:guild` is absent. |
| POST `gear` | Same request and reply as `gear/sync`. |

### `GET /api/addon/news` and `NewsData.lua`

The installer writes the `news` slice to `NewsData.lua` as
`TigerQuartermasterNewsData = { news = { ... } }`. Each entry keeps the
existing `id`, `title`, `summary`, `published_at`, and `classes` fields and
adds three optional fields:

- `blocks`: ordered list of `{ kind, text }` article blocks for rich in-game
  formatting. `kind` is `"h2"`, `"h3"`, `"li"`, or `"p"`. Total `text` length
  across all blocks is at most 8000 UTF-16 code units, truncated without
  splitting UTF-16 surrogate pairs or `||` pipe pairs. Each `text` string is
  escaped for WoW text (`escapeWowText`) and contains no line breaks or other
  control characters so `qm-uploader` passes `CheckWowText` unchanged.
- `content`: bounded single-line plain-text fallback body of at most 8000
  UTF-16 code units, truncated at a word or sentence boundary with `...` when
  longer and escaped for WoW text (`escapeWowText`). Empty when the post has
  no body text.
- `url`: valid `https://` article URL of at most 300 characters after trimming,
  with no credentials, whitespace, or control characters, and any literal `|`
  percent-encoded as `%7C`. Empty when absent or invalid.

Older `NewsData.lua` files without `blocks`, `content`, or `url` remain valid.
The addon prefers `blocks`, falls back to `content` (parsing `## `, `### `,
and `- ` lines when present) and then `summary`, and hides **Copy link** when
`url` is missing or not an `https://` address.

The addon keeps local-only preferences and tables for flight paths and WoW
News (never uploaded): `ui.flight_timer` (boolean, default `true`; `false`
hides the movable Flight Timer bar), `ui.flight_land_early` (boolean, default
`true`; `false` hides the **Land early** button on the Flight Timer bar),
`ui.flight_news` (boolean, default `true`; `false` hides the **WoW News**
button on the Flight Timer bar and disables the fallback flight-path news
banner), `ui.flight_bar_pos` (optional saved `{ point, rel, x, y }` anchor with
valid point names and finite coordinates within `[-10000, 10000]`, cleared by
**Reset positions** and `/qm reset`), `db.news_read` (a map of
`{ [article_id] = true }`, updated and persisted when a player opens an article
in News or in the standalone WoW News reader and pruned to current feed IDs),
`db.flight_base_times` (a map of `{ ["Origin>Destination"] = base_seconds }`,
integer `5..2200`, bounded to at most 200 entries with deterministic
lexicographical pruning, learned from completed normal flight paths without
early landing or mid-flight uptime reset and normalized to base flight speed by
multiplying elapsed seconds by the active flight speed multiplier), legacy
`db.flight_times` (integer `5..1800`, bounded to at most 200 entries, kept
readable as fallback when `db.flight_base_times` has no entry for that route),
and `db.active_flight` (optional in-flight state persisted across `/reload`,
validated by `Store.clean_active_flight` with required `char_key`,
`speed_mult`, `started_at`, `started_epoch`, optional `key`/`origin`/`dest`/
`duration`, and boolean `early_landing`/`unknown_start`/`check_failed`;
cleared on landing, non-taxi login, wrong-character or expired fallback, and
`/qm reset`; same-session `/reload` restores exact `started_at` and still
learns the route duration on landing, while a client restart with reset uptime
restores via `started_epoch` with `unknown_start = true` so wall-clock jitter
never enters `db.flight_base_times`).

### `GET` and `POST /api/addon/lockouts`

Send `character_name`, `shared` and `lockouts`. Each lockout has
`instance_name`, `lockout_id`, `reset_at` (Unix seconds), `max_players` and
`killed_bosses` (names). Use a positive integer or a text ID for the lockout.
Only the unique owner of a confirmed guild character
can share its list. New shares, bank uploads, resistance sets and bench marks
require an accepted roster scan from the last 12 hours. Reads use the latest
accepted scan. Set `shared` to false to delete that character's list, even when
the character no longer has a current scan.
GET returns `lockouts` with one row per shared instance, including the
confirmed `character_name`, class and role. Expired entries and characters
that lose confirmation stay out of the reply.

Linked characters share active raid lockouts by default (opt-out) when
`UPDATE_INSTANCE_INFO` runs. The addon keeps three local-only tables for this
state (never uploaded): `db.share_locks` (`{ [character] = false }` stores only
explicit opt-outs; sharing on clears the character key, and pruning removes
legacy non-`false` entries without deleting explicit `false` opt-outs),
`db.share_locks_fp` (per-character last-pushed lockout snapshot
`{ binding, locks = { { id, inst_id, inst, size, reset, bosses }, ... } }`
sorted deterministically and bounded to at most 64 characters), and
`db.share_locks_withdraw` (`{ [character] = binding }` records a pending
withdrawal retry when opt-out cannot immediately enqueue because the 16-slot
`db.lockouts` queue is full). Automatic scans deduplicate when the binding,
lockout count, identity fields, and killed bosses match and each `reset_at`
stays within 60 seconds, skip initial empty lists, push a cleared list when
previously shared lockouts reset, and stop while opted out. Local opt-out takes
effect immediately before pushing; a queued withdrawal retry runs on subsequent
`UPDATE_INSTANCE_INFO`, `locks()`, or `tick` calls until the push succeeds or
the player re-enables sharing. Before pushing a lockout update, if `db.lockouts`
belongs to an older binding or epoch, the addon discards only that stale
`db.lockouts` queue without copying old entries to the new binding.

### `GET /api/addon/sync-bundle?seq=0`

Start at zero. Save the returned `seq` and replace only the keys present
in `slices`. The keys are `calendar`, `orders`, `strategies`, `ledger`,
`bounties`, `market`, `coach`, `news`, `guild_bank` and `lockouts`.
An unavailable calendar is absent from the slices and listed in
`unavailable`. Keep the last calendar until it is available again.
A client that has the current calendar gets a new one at most every five
minutes. Each request still checks that the member is in the guild. Use
`GET /api/addon/calendar` for an immediate read after a calendar action.
The ETag applies to the member and the requested sequence.

## Guild calendar in the member installer

Members see the guild events in the game, and they can sign up, withdraw, say that they are away, and make,
change, move and cancel events. The calendar uses the transport of Guild Work Orders: a downloaded data file for
the events, and an outbox in the SavedVariables of the account for the actions, with receipts that come back in
the data file. **The server is the one authority.** Each action runs the same code as a click in Discord, a click
on the website, and a chat tool of the bot. The addon decides nothing and the installer decides nothing.

### The member

The calendar never names a member. The installer uses the member update key. The server reads the member from the
key, asks Discord for the current roles and rank of that member (`loadEventActor`), and calls the event functions
with that actor. The body of a request holds no member id, no rank, no role. The addon file holds none either, so
an edited save cannot become an officer.

A key whose member left the guild is `401 unauthorized`, as for the other routes. A Discord check that cannot
finish is `503 retryable`: nothing is applied and nothing is recorded, and the installer asks again. The Discord
check comes first on the action route too: a member who left gets `401` also for a command that has a stored outcome,
and never the stored receipt.

The installer sends commands only from the save that the work order pass proved to be the account of the current
binding (see "Guild work orders in the member installer": one physical save, the install id, the epoch, the
character check). A copy of a save, an account of another member, a PC with no binding, and a key that stopped
working send nothing. The snapshot is for every member and needs no binding. With a valid update key, the installer
still reads the snapshot if it cannot read or save the work order state or verify the account save. It keeps the receipts
for the same key when the work order state is unreadable. A successful read clears the previous calendar read error.
A failed command still shows its error until it settles. If the craft service rejects the key, a one-time sync
clears the calendar and stops before it sends more requests.

### `GET /api/addon/calendar`

The request uses `Authorization: Bearer <update_key>`. The route allows 120 requests per trusted address and 60 per
member in a ten-minute window (`429 too_many_requests` with `Retry-After`). The reply is `Cache-Control: private,
no-cache` with an `ETag` (`If-None-Match` gives `304`).

```json
{
  "schema": 1,
  "revision": "k1-<64 hex>",
  "viewer": { "can_manage": false, "can_create": ["dungeon", "battleground"] },
  "away": [{ "id": "<token>", "from": "2026-12-10", "to": "2026-12-12", "reason": "travel" }],
  "covers_from": "2026-12-01", "covers_to": "2027-02-04", "more": false,
  "events": [{
    "id": "abcdef0123456789", "version": 3, "kind": "raid", "unofficial": false, "optional": false, "title": "Karazhan", "notes": "Bring flasks.",
    "starts_at": 1795651200, "ends_at": 1795662000, "signup_closes_at": 1795651200,
    "day": "2026-12-06", "local_date": "2026-12-06", "local_time": "19:00",
    "time_zone": "America/Chicago", "status": "published", "held": false, "capacity": 10,
    "mine_organizer": false, "can_edit": false, "can_cancel": false,
    "mine": { "option": "tank", "status": "waiting" },
    "options": [{ "id": "tank", "label": "Tank", "capacity": 2, "allowed": true,
      "confirmed_count": 2, "waiting_count": 1, "confirmed": ["Ana"], "waiting": ["Bo"],
      "confirmed_rows": [{ "name": "Ana", "seq": 4, "class": "warrior", "seat": "melee" }],
      "waiting_rows": [{ "name": "Bo", "seq": 9, "class": "", "seat": "" }] }]
  }]
}
```

- The events are the events that the key's member can see, as the events page lists them, in order of start: the
  events that started earlier this guild month and are over (at most 40), the events that are not over yet and start
  within 62 days (including an event that is running now), and at most 80 events in all. The member sees only the
  events of channels that Discord lets that member view. A cancelled event is left out. A draft is never listed. A
  published event that is still held (its card is not posted yet) shows only for an officer.
- `covers_from` and `covers_to` are the guild days that the list covers in full. `covers_from` is the first day of the
  guild month, or the day after the earliest listed event when the events of the month were cut at 40. `covers_to` is
  the guild day 62 days from now, or the day before the last listed event when the cap cut the list (never before
  today). `more` is true when the cap cut the events that start within 62 days. A day outside the two dates may have
  events that are not in the list.
- `kind` is `dungeon`, `battleground`, `raid` or `general`. `unofficial` is true for a raid group that a member runs (it is no guild raid): Raid Tools does not plan it by default, but a Raid Lead can still pick it. `optional` is true for an official raid that is an optional run: its loot is a free roll, and it counts for no attendance or loot credit. Raid Tools still plans it, because it is a guild raid. A file without the field reads as false. `options` are the signup roles with their places.
  `confirmed` and `waiting` hold at most 50 names each, in order of signup. The counts are the true sizes. The names of
  one snapshot stop at 1500 in all, in order of start, so the file stays small: an event after that point has the
  counts and no names.
- `confirmed_rows` and `waiting_rows` are the same lists as rows of the Discord card, in the same order and with the
  same cap: `name` (the game name of the character of the signup, drawn from the database for each reply; a member with no
  active character keeps the name that was stored at signup), `seq` (the signup number of the event), `class` (a lowercase class key such as `warrior`, or
  empty) and `seat` (`melee` or `ranged`, only for a DPS, or empty). The class and the seat are those that the card
  uses: the character of the signup, then a character of the role (the main first), then the main (`events-card-icons.ts`).
  A member with no character has an empty class. `confirmed` and `waiting` stay for older readers.
  A row also has `group` (1 to 8) when an officer saved a planned raid group for the signup (`signups.raid_group`). The
  key is left out when there is none, also for a signup whose member has no active character. A row also has `character`
  (the game name `First Last` of the character of the signup, escaped like `name`, at most 128 bytes) when the member has
  an active character. The key is left out when there is none. Raid Tools, Groups, Planned matches the raid and the
  invites by `character` only. A row without it has a display name: the plan shows it, but the raid does not invite
  or move it. The roster roles and specs use `character`, and `name` when there is none. The uploader keeps `group`
  and `character` in `CalendarData.lua`: a `group` outside 1 to 8, or a `character` with a single `|`, makes it refuse
  the whole reply. A reader that does not know these keys can ignore them.

  On a later calendar check, the uploader sends the cached ETag in `If-None-Match`. An exact match can
  record receipt for the requesting officer and the latest confirmed proposal. The confirmed character
  names and groups must match the snapshot. A wildcard or an incomplete roster gives no receipt.
  This check does not show whether the uploader wrote the file, WoW loaded it or the lead applied the layout.
- `local_date` (`YYYY-MM-DD`) and `local_time` (`HH:MM`) are the start on the clock of the event's own `time_zone`
  (the guild zone when the zone does not work). `day` is still the guild day of the start.
- A nickname that is empty or has only spaces or control characters shows as `Guild member`, so a name is never empty.
- `viewer.can_create` is what the member may try: any member can make a dungeon or a battleground run, and only an
  officer can make a raid or a guild event. `can_edit`, `can_cancel` and `allowed` say what the rules allow now.
  They are hints for the buttons. The action is checked again on the server.
- `day` is the guild day (Central time) of the start. `/away` counts in guild days.
- `signup_closes_at` is the end of the signup in Unix seconds. The addon also checks it against the game clock.
- `away` are the open `/away` notices of the member (at most 10). `id` is the token that removes one.
- Every text goes through the same safe form as the strategies: control characters are replaced, a text is cut to
  its limit, and each `|` is doubled, so the game shows one `|` and never reads a color, texture or link code.
- `revision` is `k1-` and the SHA-256 of the reply without it. A change of nothing gives the same revision.

### `POST /api/addon/calendar/action`

One command in the body, at most 8192 bytes. Every field is checked, an unknown field is refused, and the body
carries `command_id` (`^[A-Za-z0-9:_-]{8,120}$`) and `op`:

| `op` | Fields | Runs |
| --- | --- | --- |
| `signup` | `event_id`, `option` (an option ID or label) | `runEventSignup` applies the same roles, waiting list, cutoff and Discord access rules as the card. |
| `withdraw` | `event_id` | `runEventSignup` removes the member’s answer for this event. |
| `away` | `from`, `to` (`YYYY-MM-DD`), `reason` (`work`, `family`, `travel`, `other`) | `runAwayFile` checks rank and dates for the installer and chat. Both use the same confirmation as `/away` to save the notice, withdraw signups in the date range and log the change. |
| `away_remove` | `notice_id` | the removal of `/away` |
| `create` | `kind`, `title`, `date`, `time` (`HH:MM`, guild time unless `time_zone`), optional `notes`, `duration_minutes`, `capacity` (battleground and guild event), `raid_size` (raid), `optional` (raid only: true makes an optional run) | `createGuildRun`: channels, organizer rules, thread, future start |
| `edit` | `event_id`, `version`, and at least one of `title`, `notes`, `capacity` (`null` is no limit), `optional` (an official raid before it starts: true or false) | `runEventEdit` checks current access and the event version. |
| `reschedule` | `event_id`, `version`, `date`, `time` | `runEventReschedule` checks the local time, current access and event version. A retry confirms the original move without changing a later time. |
| `cancel` | `event_id`, `version` | `cancelGuildRun` |

There is no per-event absence in the event system, so "away for this event" is an `away` command for the guild day
of the event. It is the same notice that `/away` records.

The reply is `200` with the decision of the rules:

```json
{ "outcome": "applied", "reason": "", "message": "You are in the group as Tank.", "event_id": "abcdef0123456789", "result": "confirmed" }
{ "outcome": "refused", "reason": "conflict", "message": "Signups are closed.", "event_id": "abcdef0123456789", "result": "" }
```

- `result` of an applied command is `confirmed`, `waiting`, `withdrawn`, `unchanged`, `saved`, `removed`, `created`,
  `edited`, `moved` or `cancelled`.
- `reason` of a refusal is `invalid`, `not_allowed`, `not_found`, `conflict`, `gone`, `stale` (the `version` is old)
  or `key_conflict`. `message` is the text that Discord and the website show for the same refusal.
- A body that fails the check is `400 bad_request`. The installer then records a refusal and never sends the body
  again. `401`, `429` (with `Retry-After`) and `503` are not outcomes: the command stays open.

**First outcome.** The server keeps the first outcome of each command under the member and the command id
(`addon_calendar_commands`), for 14 days. A retry returns that outcome and never applies the change a second time,
a success and a refusal alike. The same command id with other content is `key_conflict` and writes nothing.
A request claims the id first with an atomic insert of a pending row, so two requests with one id never both run the
command: the one that did not get the claim returns the stored outcome, `key_conflict` for another body, or
`503 retryable` while the other request still runs. A claim that nobody settles for two minutes is taken over, and a
command that fails before it saves a result gives its claim back. If an edit or move might have committed, the server keeps
the member’s command ID and digest together. The same command can retry immediately. A different event or
operation with that ID returns `key_conflict`. The event owner saves each change and its receipt together. A retry
checks current event access before it returns a saved result, even when the installer command already has a result.
If access fails while the result is pending, the server refuses that request and keeps the original command ID
for a retry after access returns. If an older event owner cannot check a pending receipt, the server returns
`503 retryable`. Later changes stay in effect. An `away` or `away_remove` write checks the current claim and saves its receipt in the same transaction. A retry after a lost reply cannot restore a removed notice or delete its replacement. A
create uses the command id as its request key, so a lost reply never makes a second event. The installer stops
sending a command 7 days after its first attempt. A failure that says nothing about the rules (Discord down, no
event objects on the stage, an `away` draft that ran out or did not finish) is `503` and is not recorded. Two `away`
commands with the same dates file one notice: the write refuses a second notice with the same dates, and the second
request answers `unchanged`.

**Discord and the website.** The actions call the same functions as the card buttons, so the event object updates
the Discord card, the thread, the reminders, the raid record and the index in the same way. The site shows the new
state on its next read.

### The outbox of one game account

The outbox is a table in the account's own `TigerQuartermaster.lua`, next to `orders`:

```lua
TigerQuartermasterDB = {
  calendar = {
    v = 1,
    binding_id = "3f9c…",   -- the work order binding at the time of the command, 32 lowercase hex
    next_id = 7,
    queue = {
      { id = "cmd-3f9c…-7-a1b2…", op = "signup", event_id = "abcdef0123456789", option = "tank" },
      { id = "cmd-3f9c…-8-c3d4…", op = "edit", event_id = "abcdef0123456789", version = 3, capacity = 0 },
    },
    results = { … },          -- the results that the addon shows, written by the addon only
  },
}
```

- The addon needs a linked account (`orders.v = 1`, `orders.opt_in`, `orders.binding_id`). Without it, an action is
  refused on the page with "The link with the Tiger app is not finished". `binding_id` is copied from `orders`. A new
  link drops the commands of the old link at load, and the installer sends nothing of a save whose `binding_id` is
  not the current binding.
- `id` is built as `cmd-<binding_id>-<counter>-<nonce>`, as for the work orders. A command keeps its id and content.
- The fields are those of the table above. A field that is absent takes its default. A field of the wrong type, or a
  value that breaks its rule, makes the whole command a problem: it is refused with `invalid_<field>` and never sent.
  `capacity = 0` means no limit. A queue entry has no member id, no rank and no time.
- The installer reads at most 64 queue entries, takes the first 16 commands, and sends at most two in one pass. A
  save that lists the same `id` twice sends neither command. The addon queues at most 8 commands, and it refuses a
  second command with the same op for the same event while one waits.

### Receipts

The installer records a receipt for every attempt before the request leaves, keyed by install id and command id, in
`installer-calendar.json` of the config folder (owner-only, no key, no SavedVariables content).

- `applied`, `refused` and `unconfirmed` have the meaning of the work order receipts. A command with an outcome is
  never sent again, also after a restart. A save that lists a known id with other content is refused with
  `command_changed` and never sent. A command that no save lists any more ends as `unconfirmed` with `not_queued`.
  A command that stayed open for 7 days ends as `unconfirmed` with `retry_expired`.
- **Backoff of one row.** A request that has no outcome (network, `5xx`, `429`) sets the retry time of that
  command only: `Failures` counts its failures, the delay grows to 15 minutes with jitter, a `429` keeps its
  `Retry-After`, and an old backend (`404`, `405`) waits an hour. A row that waits never holds back another row. A
  failure stops the sends of that pass.
- **A refused key (`401`)** on either calendar route is the same refusal as on the craft and order routes. The
  attempt stays open, the calendar sends and reads nothing more, and the orders pass ends the work order binding with
  the same withdrawal (the private order state is suspended until a new key replaces this one, the inbox caches carry
  the withdrawal marker), and `CalendarData.lua` is replaced by comments, so the game keeps no signups and no
  receipts of a key that does not work. The same ending runs when the craft route refuses the key, and then the
  order and calendar passes do not run on that tick. A comment-only file is not written again on later ticks.
- A command id that is not valid (`^[A-Za-z0-9:_-]{8,120}$`) is never sent and gets no receipt, so one bad entry in a
  save never blocks the snapshot or the receipts of the other commands.
- A change of member key or binding starts a clean state. `forget` deletes the state and replaces `CalendarData.lua`
  with a comment.

### Member sync slots

The companion writes a local `sync_seq` and a `next_slot` to each persistent data table in a sync bundle.
At login, use the pair from the table with the highest `sync_seq`. The calendar keeps its own `seq`.
Each `TigerQuartermasterSync` envelope has the same local sequence in `seq` and the same `next_slot`.
Use `next_slot` (1 to 12) for the next refresh. WoW can load each slot only once per session.

### `CalendarData.lua`

The watcher asks for the snapshot on each full pass (about every 15 minutes), at once after a command settled, and on
any pass once the retry time of a failed read is due. A failed read waits for its `Retry-After` (a `429`), an hour (an
old backend), or the growing delay, and no wait goes past the next full pass.
It checks the reply again (`internal/calendar`): schema 1, the limits, and no single `|` or control character in any
text. A reply that fails the check, a network error, a `4xx` or a `5xx` keeps the old file and sets a retry time of
its own. A good reply becomes `Interface/AddOns/TigerQuartermaster/CalendarData.lua` in each selected client, with
one atomic replace under the client lock, only when the revision or the receipts changed:

```lua
TigerQuartermasterCalendar = {
  ["generated_at"] = 1795651200,
  ["receipts_revision"] = "09d41581f59d5b60",
  ["seq"] = 1795651200000,  -- strictly increasing sequence number (1 to 9007199254740991)
  ["receipts"] = { { ["command_id"] = "cmd-…", ["op"] = "signup", ["subject"] = "abcdef0123456789", ["outcome"] = "applied",
    ["reason"] = "", ["message"] = "You are in the group as Tank.", ["result"] = "confirmed", ["event_id"] = "abcdef0123456789", ["at"] = 1795651200 } },
  ["revision"] = "k1-…", ["schema"] = 1,
  ["viewer"] = { … }, ["away"] = { … }, ["events"] = { … },
}
```

- **Size.** The checker takes at most 80 events and 4000 texts (a name is two texts, one in the list and one in the
  rows, and a name is at most 128 bytes), and the writer refuses a file above 1,310,720 bytes (1.25 MiB). The worst
  case that the checker allows (80 events with the longest texts and 1600 names of 128 bytes) is 1,079,072 bytes, and
  the 32 receipts add about 45 KB. A typical full month (80 raids with 18 names each) is about 426 KB. The server
  cuts the names at 1500 in all, so the worst case of the server is smaller.
- The file holds data only, written with the safe Lua writer. `receipts` are the settled commands that a bound save
  still lists, at most 32. They are the only member-specific content besides `viewer`, `mine` and `away`.
- The file is for the member of the key of the installer that wrote it. An addon update keeps the file. The package has
  a placeholder (comments only).
- The game reads the file at login or reload. A command waits in the queue until its receipt is read.

### The addon module

`Calendar.lua` is a pure module (no game API, no UI). `Calendar.load(raw)` accepts schema 1 only and drops each bad
event, option, notice, roster row and receipt, and it keeps at most `Calendar.MAX_EVENTS` (80) events. For the view
code it has `Calendar.rows(option, "confirmed"|"waiting")` (rows with `name`, `seq`, `class` and `seat`; one row for each
name when the file has no rows), `Calendar.clock(event)` (`local_date`, `local_time`, or nil) and `Calendar.coverage()`
(`from`, `to` and `more`; the days are nil in a file that has no coverage). A `create` takes `duration_minutes` (an
integer from 15 to 1440). `Calendar.queue(db, spec)` checks the fields as the installer checks them and
refuses with `not_linked`, `queue_full`, `pending`, `invalid_command` or `sequence_exhausted`.
`Calendar.apply_receipts(db, now)` removes a queued command only for a receipt of its id whose `op` and `subject`
are those of the command (`Calendar.subject`: the event id; `from:to` for an away; the notice id; `kind:date:time`
for a create, the same text as the installer). Another receipt of the same id ends the command as `unconfirmed`
with `command_changed`. `Calendar.sync_binding(db)` drops the commands of an old link. It runs at load, after each read of the work order
inbox (which can pair the account with a new link), and when the Calendar tab opens.

### The reload

The player can queue independent Events and Work Orders commands before one
reload. Each command keeps its binding, sequence, pending checks and receipt.
The game writes both queues on reload or logout. The addon shows a count
and a reload button. A click checks `Client.orders_reload_reason` again.
Combat, a raid or an instance blocks the button. Leaving them only makes
the button available. A failed reload leaves both queues intact.

With the courier slots (below) the result shows by itself, normally a few seconds after the one reload. Without them
(the game was not restarted since the installer made the folders) it shows after the next reload or login. The event
shows "Sending..." until then.

The installer looks at the stamps of the saved files every second (one `stat` each). A save that moved starts a pass at
once, and the second equal sample one second later proves it is stable. A pass that is not full runs the member pass
(work orders and calendar) before the craft sync. A quiet watcher runs a pass every five seconds and a full pass about
every 15 minutes.

### The courier slots

The game reads `CalendarData.lua` only when the addon loads. So the installer also writes the same bytes to six
load-on-demand add-ons, `Interface/AddOns/TigerTeamCalSlot1` to `TigerTeamCalSlot6`. A load-on-demand add-on is read from
disk when the addon calls `C_AddOns.LoadAddOn`, and it stays loaded until the next reload, so each read needs its own slot.
The game lists a new folder only at start, so the first change after the installer update needs one restart of the game.

- **Folder.** Made as `TigerTeamInbox` is: real folders only, no link, the client lock, an atomic write. The manifest is
  `## Interface: 16001`, `## AllowLoadGameType: camelot`, `## Dependencies: TigerQuartermaster`, `## LoadOnDemand: 1`, no
  `SavedVariables`, and the file `Data.lua`. They are made after the addon is installed. A link or a file at a slot path is
  `ErrUnsafeInbox`, also for a clear.
- **File.** `Data.lua` holds the exact bytes of `CalendarData.lua` (the same global). The installer writes `CalendarData.lua`
  first and then makes each slot a copy of it, so a failed slot is written again on the next pass. It writes both only
  when its snapshot was read at or after its newest receipt, because the game stops waiting for a command when it holds the
  receipt. A failed read keeps its retry time and writes nothing until a read succeeds. A settled command resets the retry
  time and the snapshot time, so its read runs at once and a clock that went back cannot cover it.
- **Clear.** A key change, a folder change, a refused key (`401`) and `forget` clear `CalendarData.lua` and every slot. A file
  that cannot be read is an error. The end of a binding removes the receipts only: the calendar of the key stays readable, as before.
- **Order.** `seq` is a strictly increasing integer from `1` to `9007199254740991` (`2^53 - 1`, exact in Lua 5.1). For each
  changed export, the installer uses the write time in Unix milliseconds when it is higher than the persisted floor and
  within `2^53 - 1`, and otherwise uses `floor + 1`. The floor comes from `seq` in `installer-calendar.json`, which the
  installer saves before writing client files and keeps across restarts, key changes and binding changes, plus any higher
  valid `seq` already in `CalendarData.lua` or a safe courier slot `Data.lua`. `generated_at` stays the clock's Unix
  second. An unchanged export keeps its file and `seq`. If the floor reaches `2^53 - 1`, a changed export fails instead of
  writing an unsafe or lower `seq`. The addon takes a slot only when its `seq` is higher than the `seq` it has loaded
  (`Calendar.newer`). `forget` deletes `installer-calendar.json` and clears `CalendarData.lua` and the slots, so a
  reinstall after `forget` and a clock rollback in the same game session still waits for `/reload`. An addon before 0.12.0
  ignores `seq`.
- **Poll.** `Client.read_calendar_slot(api, n)` returns `{kind = "data", raw}` or `{kind}` with `combat` (nothing is read),
  `already_loaded`, `missing` (the game does not list the add-on), `load_failed` or `empty`. When the game loads with
  commands that wait, the addon reads slots 1 to 5 about 1, 2.5, 5, 10 and 20 seconds later, never in combat, and each
  data goes through `Calendar.load` and `apply_receipts` as at login. It stops when nothing waits or a slot is missing. Slot
  6 is for **Check again**, which shows after slot 5 while a command waits, and does nothing in combat. The page shows
  one notice for each state of the poll (`Calendar.poll_notice`).
- **Resume.** A command that the page queues saves `db.calendar.resume = {event_id, at}`. After the reload the Events page
  opens on that event when the resume is not older than 60 seconds. The Month view opens the day of the event, and follows
  it when a slot moves it. The Events page is a remembered page (`ui.last_page = "calendar"`).

### Limits that this version has

- The addon, the data file and the outbox were tested against a Lua 5.1 mock and a loopback server. They have not run
  in a Forever client yet.
- The snapshot holds at most 80 events (see `covers_to` and `more`). The events of earlier months are not in it.
- The signup number says which row is a member's, but the snapshot does not mark the row of the key's own member.
- A member who is not linked can read the calendar and cannot change it. There is no pending list for the calendar
  as there is for Work Orders requests.
- The notes of an event show at most 300 characters. An edit with empty notes keeps the old notes.
- A command of the calendar and an order command use the same retry gate: while the work order pass waits after an
  error, calendar commands wait too. The snapshot read has its own retry time.

## Live companion updates

The companion writes `sync_seq` and `next_slot` to the persistent login
files for Calendar, News, Market, Coach, Bounty, Guild Bank, Lockout, Ledger
and Strategy. The `sync_seq` is the latest published sync sequence number.
The `next_slot` is the next slot the companion will write, from 1 to 12.
At login, use the highest sequence number from the saved `courier_seq` and
these files. Use a file's `seq` if it has no valid `sync_seq`. Use the
`next_slot` from the file with the highest `sync_seq`. If it has no valid
slot, use the saved slot or slot 1.

Each TigerTeamSyncSlot1 through TigerTeamSyncSlot12 can load only once per
session. Its Data.lua sets `TigerQuartermasterSync` to
`{ schema, seq, server_seq, next_slot, slices, binding_id, receipts }`.
The companion uses `server_seq`. The addon uses the local `seq`.

On Refresh outside combat, clear `TigerQuartermasterSync` before each load.
Skip used slots and positive sequence numbers at or below the current number.
Stop at the first empty slot. Apply one newer schema 1 update and stop
immediately. Keep absent slices. Save the new `seq` and `next_slot`. If the
slot is absent or invalid, advance one slot and wrap from 12 to 1.
Loading an empty slot prevents the game from reading a later write to that
slot until `/reload`.
Use the current Work Orders binding for private slices, commands and receipts.
Keep the six calendar slots for older companions. Read TigerTeamRecapSlot1
through TigerTeamRecapSlot20 with the seq and next_slot in RecapData.lua.
Read only after an encounter ends and combat stops. Keep the same slot number
on an empty or stale read. If the game already loaded that slot, use /reload.
A new pull goes to the front of the local history.

Use v 1, binding_id and queue for bounties, strategies, ledger and guild_bank.
Each command has an immutable id and op. Use add_goal, clear_goal, claim_spot,
complete_run, mark_boss_ready, set_my_character_spec or stock. Remove a row
only for an applied or refused receipt from the same binding. Lockouts use
one replacement row per character_name and realm. Save the normalized realm
on each lockout and guild_bank row. Keep it on this PC. Use a new id for
each lockout replacement. A matching bound receipt or a matching list from
the companion can confirm a change. A missing slice confirms nothing.
Save the Work Orders binding_epoch with member queues. An empty queue can
change links. Keep pending rows with the original link. Set shared to false and send an
empty list to withdraw. The officer bench queue uses v 1 and command_id.
Read bench_receipts by install_id. Count whole minutes from the raid start.
Save raid_id, raid_start, raid_end and from_minute in each standby timer.
Keep timers across reloads until Stop, Sub In or raid end. If another raid
loads, use the saved schedule to queue the old span through its scheduled end.
Keep the timer until the officer queue accepts the span.
A TigerQMT whisper with B1|HH:MM tells the named member when the timer
started. It grants no credit and cannot change a queue.

Only the active loot master can announce a live award in GUILD. Save the last
announced winner for each raid and slot. Check the loot master, guild roster,
setting and chat restrictions again before delivery. Skip practice, demo
and QA. Never include private goals, survival details or local bag and bank
records in a message or upload. Any serving officer can scan the in-game Guild
Bank vault after all viewable tabs finish loading with complete item links, and
queue a single shared `guild_bank` snapshot (`op = "stock"`, `source = "vault"`,
`scanned_at` in Unix seconds, replacing any earlier pending `guild_bank` row
with a fresh `id`) covering up to 300 unique positive item IDs (reagents and
raid consumables alike, or `{}` when an open loaded vault is empty). The server
stores vault snapshots under `qm:bank:guild` (ignoring stale delayed retries and
isolating legacy uploads without `source = "vault"` to per-character rows) so
multiple officers never double-count or clobber vault items.
