# Tiger Team uploader

A small program for officers. It links your PC to the Tiger Team bot, installs the Tiger Team addon, keeps the addon
current, and sends the addon's loot records to the bot. You do not use CurseForge, an addon manager or a zip file.

The WoW addon cannot use the network. It saves its records to a file when you log out or reload the UI. The uploader reads
that file, sends the new records, and writes the answer (the characters, the ledgers, the prized list) back into the addon
folder. The game reads the files at login or reload. A compatible addon can also load updates during play.

Raiders do not use the uploader. They use the installer, `qm-installer` (see "Raider installer" below). The contract between
the addon, the uploader and the bot is in [`addon/SYNC.md`](../../addon/SYNC.md). `qm-uploader --help` lists every command.

## Install (one time)

1. **Download.** Open `https://tigerteam.gg/officers/addon` and log in with Discord. The page shows the file for your
   computer. Download it.
2. **Open it.**
   - **Windows.** Double-click the Windows uploader. If Windows SmartScreen reports an unknown publisher or an invalid
     signature, close the warning. Confirm the publisher with the release owner before you open the file.
   - **macOS (Apple Silicon).** The download is a ZIP with the app **Tiger Team uploader**. Double-click the ZIP if your browser
     did not open it, then double-click the app. The app is not notarized, so macOS blocks it the first time: click **Done**,
     open System Settings, go to **Privacy & Security** and click **Open Anyway**, and confirm in the next window. macOS can ask for access to a folder or a
     disk: click **Allow**. The app shows its result in a window. There is no Intel Mac build.
   - **Linux.** Open the properties of the file, allow it to run as a program, then open it.
3. **Click Link this PC.** The program opens your browser on a page of tigerteam.gg. Click **Link this PC**. An officer, a raid lead,
   or the GM can click it.

The program finds your WoW folder. If it cannot, or finds more than one, it asks you to choose or to paste the path of your
**World of Warcraft** folder. On a Mac it also looks on your external disks (`/Volumes`). When it finds nothing, it opens a
folder window: choose your **World of Warcraft** folder. If you cancel or choose a wrong folder, it stops: open the app again.
It then installs the addon, copies itself to your user folder, starts at login and runs in the
background. You can delete the file you downloaded.

**No browser on this PC?** The program prints the page address. Open it on any other device where you are logged in with
Discord. **Fallback with a code:** type `/officer addon link` in Discord. The bot gives a code like `ABCD-1234` that works once
and expires in 10 minutes. Run `qm-uploader link ABCD-1234`.

A new officer needs the same steps. A stand-in loot master installs it ahead of time, so the stand-in starts the night with
the right ledgers.

If `qm-uploader status` shows "This PC is not allowed to sync any more", an officer removed the link or you are no longer an
officer. Run `qm-uploader link` and click **Link this PC** again.

## Use one watcher for officer and member sync

Officers and raid leads can run both syncs with the uploader. First link the uploader as described above.
Then select one command.

- If you already use the installer for the same WoW client, run `qm-uploader member enable`.
  This keeps the member key and work order binding. The installer must use only this client.
- For a new member link, run `qm-uploader member link`. In the browser, click **Install on this PC**.
  Use your own Discord account. The officer link alone cannot read your member data.

Both commands stop the separate installer watcher and remove its login entry.
The uploader checks the addon and writes the combat recap. Member sync downloads guild data and your private reports.
It sends eligible craft, talent, and gear scans. Only the officer link can send loot events, bench marks and designated bank stock.

Run `qm-uploader sync` for a manual refresh. Otherwise the uploader checks saved files every three seconds
and does a full refresh about every 15 minutes. It checks for changed feeds about once a minute.
Restart WoW once after installation so the game can find the courier folders.
Log out or use `/reload` to save outgoing changes.
Work orders normally bind automatically. For manual pairing, use `qm-uploader orders bind INSTALL_ID`.
Use `qm-uploader orders export-string` for the results.

Run `qm-uploader status` to check both links. If the server refuses the member key, run
`qm-uploader member link` again. To remove only the member link, run `qm-uploader member forget`.
This revokes the member key and clears private files, including the inbox and all three sets of courier slots.
If the server cannot confirm removal, the command keeps the link so you can try again.

## Receive updates during play

The installer and the uploader with a member link use `GET /api/addon/sync-bundle?seq=N`.
The first request uses zero. Later requests use the last saved server sequence and send `If-None-Match` only for the same query.
If a feed is unavailable, the companion keeps the last good copy.
A 304 uses no slot unless a new command receipt needs delivery. An older server can still supply the separate feeds.

The companion creates `TigerTeamSyncSlot1` through `TigerTeamSyncSlot12` before WoW starts.
Each folder is a LoadOnDemand addon. A compatible reader can load each folder once per session.
The companion uses empty slots first. Then it replaces the oldest update on disk.
If WoW has loaded all twelve, reload the interface to read the persistent files.
The six `TigerTeamCalSlot` folders still carry identical copies of the calendar for older readers.
The live `slices.calendar` table has the same `seq`, `generated_at`, `receipts_revision` and `receipts` as `CalendarData.lua`.

Each new slot sets `TigerQuartermasterSync` in `Data.lua`. The table has `schema = 1`,
a local `seq`, the separate `server_seq`, `next_slot`, `slices`, `binding_id`, and `receipts`.
Each persistent data file in the update has the same local sequence in `sync_seq` and the same `next_slot`.
The `seq` in `CalendarData.lua` still applies only to the calendar.

At login, find the highest `sync_seq` in the saved files. Use `next_slot` from that file for the next refresh.
The slot number is between 1 and 12. After each new update, use its `next_slot` for the next refresh.
Do not load more slots to find an update. Loading an empty slot uses it for the rest of the session.
Apply only a higher local sequence. Keep each slice that is absent from an update.
The local sequence can reach 9007199254740991. It never wraps.
The companion saves the local sequence before it writes the files and advances the server cursor after all clients succeed.

| Slice | Persistent file | Lua name or format |
| --- | --- | --- |
| calendar | `CalendarData.lua` | `TigerQuartermasterCalendar` |
| orders | Bound account inbox | `payload` in the existing `QMWO1` format and `binding_epoch` |
| strategies | `StrategyData.lua` | `TigerQuartermasterStrategies` |
| ledger | `LedgerData.lua` | `TigerQuartermasterLedgerData` |
| bounties | `BountyData.lua` | `TigerQuartermasterBountyData` |
| market | `MarketData.lua` | `TigerQuartermasterMarketData` |
| coach | `CoachData.lua` | `TigerQuartermasterCoachData` |
| news | `NewsData.lua` | `TigerQuartermasterNewsData` |
| lockouts | `LockoutData.lua` | `TigerQuartermasterLockoutData` |
| guild_bank | `GuildBankData.lua` | `TigerQuartermasterGuildBankData` |

The ledger includes personal attendance and loot incidents. A member key refusal (HTTP 401), a key change,
or a confirmed `forget` clears the private files and snapshots. This includes `RecapData.lua` and
`TigerTeamRecapSlot1` through `TigerTeamRecapSlot20`. If a folder is read-only, restore write access.
The companion keeps the old key ID and client list for the next cleanup attempt.
It keeps the public market and news files.
It keeps sequence numbers and withdrawal markers to prevent old data from returning.

## Read a local pull during play

The companion installs 20 add-ons named `TigerTeamRecapSlot1` through `TigerTeamRecapSlot20`.
Start WoW after installation so it can find the folders. Each manifest has `## LoadOnDemand: 1`.
The companion writes the pull to `TigerQuartermaster/RecapData.lua` and one slot when the encounter ends.
After 20 seconds without more events, an open encounter ends with result `unknown`.
The combat log, recap files and survival cards stay on this PC. Do not put them in a saved command or chat message.

Each slot has a `Data.lua` file that sets one global. This example shows its format.

```lua
TigerQuartermasterRecapSlot = {
    schema = 1, seq = 1795651210000, next_slot = 2, generated_at = 1795651210,
    pull = {
        boss = "Bear", started_at = 1795651200, duration_ms = 10000, result = "wipe",
        causal_chain = {
            { t = 9000, kind = "taunt_resist", source = "Alder", target = "Bear", spell = "Growl" },
        },
        survival = {
            { name = "Alder", extra_ground_ticks = 1,
              trail = { { t = 9400, source = "Bear", spell = "Fire", amount = 100 } } },
        },
    },
}
```

The `pull` table has the same fields as one entry in `TigerQuartermasterRecapData.pulls`.
Times in `t` are milliseconds from the start. The optional lists `resists` and `cc_breaks` give the control events.
For a break, `spell` is the control effect and `extra` is the spell that broke it.
The optional `causal_chain` gives up to three events in time order.
It includes the first death and the closest events, or the first events if nobody died.
The kinds are `death`, `taunt_resist`, `interrupt_resist`, `cc_break`, `missed_cast` and `fast_swing`.
A death can include `healer_mana_pct`, a map from healer name to the last mana percentage in the preceding five seconds.
The log must give the player's power type and mana values. A missing value is unknown.

Show only the local player's `survival` row. Its `trail` has up to eight hits from the last five seconds
before the player's last death or the end of the pull. The companion counts extra periodic hits from the same
enemy and spell up to five seconds apart. This count can include damage over time from other sources.

At login, read `seq` and `next_slot` from `TigerQuartermasterRecapData`. Start with 0 and slot 1 if they are absent.
After each pull, load the slot with that number. Use the new `seq` and `next_slot` for the next pull.
Clear the slot global before each call to `C_AddOns.LoadAddOn`. Ignore an empty slot or a `seq` at or below the last one read.
The companion fills empty slots first, then replaces the oldest sequence. It cannot tell which slots WoW has loaded.
WoW can load each slot once per session. After 20 loads, use `/reload` for the saved history.
A live client must confirm that it reads a file that changed after startup.

## Send saved commands

Use the current work order binding. In `TigerQuartermasterDB`, each command table has `v = 1`, `binding_id`,
and a `queue` of up to 16 entries. Each entry needs an immutable `id` and an `op`.
Use a different ID across all four tables. Use 1 to 80 letters, digits, underscores or hyphens.
The companion sends the ID as `command_id` for member actions. It saves receipts on the PC.
A slot maps each settled ID to `applied` or `refused` in `receipts`. Check the binding before using a receipt or order.

| Table | Operation | Other fields |
| --- | --- | --- |
| `bounties` | `add_goal` | `goal` |
| `bounties` | `clear_goal` | None |
| `bounties` | `claim_spot` | `run_id`, `role` (`tank` or `healer`) |
| `bounties` | `complete_run` | `run_id` |
| `strategies` | `mark_boss_ready` | `raid_id`, `boss` |
| `ledger` | `set_my_character_spec` | `character_id`, `version`, `spec`, optional `role` |
| `guild_bank` | `stock` | `character`, optional `realm`, `designated = true`, optional `source = "vault"`, optional `scanned_at`, `reagents` with `item_id` and `count` |

Submit a spec change before the lock. Use the version from the current profile.
The linked uploader sends bank stock with the officer token only. The bank route replaces the designated snapshot.
The server receives only `character`, `designated`, `reagents`, and optional `source` and `scanned_at`. The command ID stays on the PC.
Personal alt bags and reagent tables stay local.

For bank stock and lockout shares, save the optional `realm` beside the character name.
The companion checks the name and realm against the last complete `guild_sync.members` list before each upload or retry.
The companion ignores spaces in the realm name. Without `realm`, exactly one guild character must have that name. If the list is missing or invalid, uploads pause.
The realm and roster stay on the PC.

Save resistance sets with a new `scanned_at` time in the character's `gear.own` observation.
The optional `resistance_sets` list has up to 12 unique names. Each entry has `name`, `fire`, `nature`, `frost`,
and `shadow`. Use integers from 0 through 2000. An empty list clears the sets. Omit the field to keep them.

### Member lockouts

Save one current row per character in the bound account. Use up to 16 rows.
Use the current work order binding ID in place of the example.

```lua
TigerQuartermasterDB.lockouts = {
    v = 1, binding_id = "current-binding",
    queue = {
        { character_name = "Alder", realm = "Forever", shared = true, lockouts = {
            { instance_name = "Cave", lockout_id = "a-1", reset_at = 1795654800,
              max_players = 10, killed_bosses = { "Bear" } },
        } },
        { character_name = "Birch", shared = false, lockouts = {} },
    },
}
```

The companion sends only the last row for each character to `POST /api/addon/lockouts` with the member key.
Use a positive integer or text for the ID and Unix seconds for the reset. Use at most 100 instances,
100 players per instance and 100 boss names per instance. Keep each request within 32 KiB.
The PC saves a digest for each character. A changed row replaces the old receipt.
After HTTP 403, the companion waits at least 15 minutes before it retries that character. Other characters can still upload.
HTTP 429 or 503 stops lockout uploads for the rest of the pass.
Set `shared = false` to withdraw a list. The companion sends withdrawals first with an empty list,
even if a previous share is waiting for a retry. After a character leaves the guild, the companion can withdraw
only a list that this PC recorded as shared for that character and binding. Deleting a row does not withdraw it.
A member key refusal (401) or a confirmed `forget` clears the receipts, `LockoutData.lua` and member slots.

### Officer bench minutes

Save up to 16 commands in the officer account. Each command needs its own permanent ID.

```lua
TigerQuartermasterDB.bench = {
    v = 1, queue = {
        { command_id = "bench_7", raid_id = 512, character_name = "Alder",
          from_minute = 0, to_minute = 90 },
    },
}
```

Only the uploader sends these rows to `POST /api/addon/bench`. It uses the officer token.
If the bench request fails, the uploader still requests the current officer data and reports the error.
Omit `raid_id` only when one official raid is in progress. Use the full confirmed name.
Use whole minutes from the scheduled start. Start at 0 or later and end after the start, by minute 600.
Use a new ID to replace a span. Keep the original ID and fields for a retry.
Read `TigerQuartermasterData.bench_receipts[install_id][command_id]` in the officer's `Data.lua`.
Remove the command after `applied` or `refused`. The officer state also includes `bench_nights_30d`,
a map from main character name to the number of nights on the bench.

## Import a raid from another PC

Use your own linked uploader. Run `qm-uploader legendary-import --raid N --saved-file PATH`.
Set `N` to the raid ID and `PATH` to the other officer's `TigerQuartermaster.lua` saved file.
The command sends the available events for that raid and reports the counts from the bot.
The bot keeps the source install and event numbers.

## Stop or remove it

1. Run `qm-uploader uninstall --forget`. It first removes any member link that the uploader uses.
   Then it stops the program, removes the login entry and deletes the officer link.
2. Delete the folder `TigerQuartermaster` in your config folder: `%AppData%\TigerQuartermaster` on Windows,
   `~/Library/Application Support/TigerQuartermaster` on macOS, `~/.config/TigerQuartermaster` on Linux. This also deletes the
   local `archive` folder. Copy it first if you want to keep it.
3. To remove the addon, delete `Interface/AddOns/TigerQuartermaster` in your WoW folder.

An officer can also remove a PC from Discord with `/officer addon unlink`.

## Files on your PC

All files are in the config folder and private to your user (mode 0600). `config.json` holds the link token, your member name,
the PC name and the WoW folder. The program never prints the token. `state.json` holds the last confirmed event number, the
last sync time and the last error. `uploader.log` is a small log with counts and error codes, and no token or player names.
`archive/` is the local record of the loot (loot policy rule 24), one file for each raid. The program never changes or
deletes these files. D1 stays the official record.

After a link failure, check `uploader-status.txt` or `member-status.txt` in the config folder for recovery steps.
If the uploader did not restart after an update, run `qm-uploader install`.
For a separate installer watcher, run `qm-installer update`. If the server refused its key, run `qm-installer install`.

## Privacy

The officer sync sends the events that the addon saved in `TigerQuartermaster.lua`: the raid group snapshots, the items that
drop and the awards. It also sends the install id of the addon and the PC name you gave at link time. It reads no account
files, other addons, or chat logs. It reads only the saved file of this addon, the addon manifests (`.toc`) in the WoW folder
to find the Forever client, and your local combat log (`Logs/WoWCombatLog*.txt`) to write `RecapData.lua` on your PC.
Combat log data stays local and is never uploaded. Nothing goes to any other server.

Both programs also send the short error reports that the addon keeps in that saved file (`TigerQuartermasterDB.diagnostics`, at
most 8). A report is the addon version, one fixed error code and the place in the addon code, for example
`CHAT_MSG_SYSTEM@ClientAdapter.lua:1084`. It holds no error text, name, chat, file path or ID. Each list goes once to
`/api/addon/diagnostics` with the same key as the sync. A failed send never stops a sync. To stop the reports, type
`/qm diagnostics off` in the game: the addon sets `diagnostics_disabled`, and the programs send nothing.

A newer addon also keeps a small companion for each report in `TigerQuartermasterDB.diagnostic_details`. The programs send it
with the report that has the same version and place. The companion holds only fixed fields and values from a list: the
error category, the feature area, how often it happened, the game build, a few yes/no states (for example in combat),
the group size, the role and the last few game events with their age in seconds. The programs drop a companion that has
any other field or value, and the plain report still goes. The same opt-out stops it. With a companion, the request also
says which program sent it (officer or member) and its version. A new call path, game build, combat or encounter state can send a fresh sample.
For an unchanged failure, the next samples are at 5, 25 and 100 hits.

If you start a shared run with `/qm qa share`, a new report can also contain eleven
numbers from `TigerQuartermasterDB.diagnostic_qa`. They include frame delays,
event and message counts, restricted value counts and peak Lua memory for all
addons. The programs skip invalid counts. Counts alone never trigger an upload.
Use `/qm qa start` for a local run or `/qm qa reset` to clear saved counts.

## Raider installer

1. Open https://tigerteam.gg/addon on the PC where you play. Sign in with Discord.
2. Download and open `qm-installer`. On a Mac, it is an app in a ZIP (see the Mac steps above). The program finds your WoW Forever folder.
3. Click **Install on this PC** in the browser. The installer checks the download and installs the addon.
4. Check the install result. The installer adds **Update Tiger Team addon** and starts the craft watcher. The watcher starts
   again at login.

If the installer cannot find the Forever client, it asks for your **World of Warcraft** folder. On a Mac it opens a folder
window. On Windows and Linux, drag the folder onto the terminal and press Enter.
Without a terminal, both programs try the Windows folder picker or Linux `zenity` or `kdialog`.
If no picker opens, run the program in a terminal with `--wow FOLDER`. Replace `FOLDER` with the quoted folder path.
On Linux, both programs also check Steam Deck cards, Flatpak Steam and common Wine prefixes. If Windows
SmartScreen reports an unknown publisher or an invalid signature, close the warning and contact a Tiger Team officer. For a
manual install, or if Windows Defender blocks the installer, sign in at https://tigerteam.gg/addon and select **Download the
addon ZIP**. Extract the `TigerQuartermaster` folder into `Interface/AddOns` in WoW Forever. Automatic updates, craft sync and Events need the installer or an uploader with a member link.

If Events says the events are not on your PC, run `qm-installer sync` or use the uploader with a member link.
The manual ZIP does not download the calendar. After the sync, type `/reload` in WoW.

Update both the addon and the installer. The installer sends talents and shared
crafts only for characters on the last complete Tiger Team roster saved by
the addon. If the roster is unavailable, uploads pause. Log in with a guild
character and let the roster load. Old talent scans are skipped. Each guild
character gets a new scan when you play that character.

Log out of WoW or reload the interface to save scans and withdrawals. After the watcher writes `CraftsData.lua`, log in or
reload to use the new guild crafts. Sharing is on by default per character. Turn it off in `/qm settings` to submit a
withdrawal. Your private search keeps its scans. The officer archive can keep old records.

- `qm-installer status` shows whether the watcher runs and starts at login, the last craft sync, the last error and the WoW
  folders. On a Mac it shows three facts: the login file is saved, launchd loaded the agent, and the program answers.
- `qm-installer stop` (or `uninstall`) stops the watcher and removes its startup entry. It keeps the key and the addon.
- `qm-installer forget` revokes the key on the server first. When the server confirms, it ends the work order import, stops
  the watcher, and removes the key, state, shortcut and installer copy. It keeps the addon. If the server is unavailable, it
  changes nothing and keeps the key for another attempt.

Both programs check file size and SHA-256 before they update. Addon updates keep the generated data files.

## Build (for developers)

```sh
nix build .#qm-uploader
nix build .#downloads
nix develop path:.#addon --command sh tools/qm-uploader/build.sh /tmp/qm-up
```

`nix build .#qm-uploader` runs `go vet ./...`, runs `go test ./...`, and builds the six unsigned binaries with `SHA256SUMS`.
`nix build .#downloads` builds the full downloads bundle (release addon ZIP, uploader and installer binaries, signed macOS apps, and `manifest.json`).
The shell script builds both programs for Windows AMD64, macOS ARM64 (Apple Silicon only) and Linux AMD64. The version comes from `VERSION`.
`addon/build-downloads.sh` also packs each macOS program as an app with `mac-app.sh`. `rcodesign` gives the app an ad-hoc signature.
If you configure [Windows signing](../../docs/windows-signing.md), the script signs the Windows files before it writes
`SHA256SUMS`. Use `nix develop .#release` to get `osslsigncode` for local Authenticode verification. Run the tests with `nix develop .#addon --command go -C tools/qm-uploader test ./...`. A build with no release
version reports `dev` and never updates itself.

Every member PC updates only when `VERSION` is higher than its own build. After a change to the program code, raise `VERSION`,
then run `UPDATE_RELEASE_SUM=1 go test -run TestVersionChangesWithTheCode .` in this folder. `RELEASE.sum` holds the version and a
hash of the code, and the test fails in CI when the code changed and `VERSION` did not.
