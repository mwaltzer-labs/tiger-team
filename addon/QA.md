# Quartermaster checks

## Check shared controls

Run `lua addon/test/client.test.lua addon/TigerQuartermaster filter "design controls"`.
Compare the rows and the column headings with the System sheet. In the game,
check long names, the four font sizes, contrast, hover, selection and missing icons.
Change the target during a press. The old action must stop.
Run the client test again with the filter "G1". Run
`lua addon/test/design-source.test.lua` to check the colours and fonts.
Move the hub, loot window, Standings and Ready check to the front in turn.
Check that each window shows all its controls. Point at the ledger tabs and
at rows in Standings and History. The text must stay visible.

## Check the raid windows

1. Enter `/qm demo`. Click Hide in the loot window. Click Ready check on the lead bar. Check the durability values, resistance rules and silent rows. Use Problems and the mouse wheel.
2. Point to a row. Check that the window stays open for 20 seconds after the result and while the pointer is over it.
3. Open Checks in the hub. A normal Pull check closes. A Ready check stays open through the game check and for 20 seconds after it. Compare the results in both views.
4. Check that both views open on Problems. Select All and compare the totals. Open Detail for the full table. Check member access separately.
5. With two clients, change which client has the earlier version. Check that C1 still gives a result. Check that a nine-field C2 gives no flask name.
6. Enter `/qm demo off`, then `/qm demo`. Wait 8 seconds for sample claims. Check the counts and proxy selection. Wait for the 30-second timer to end. Check Give, the item that waits and the unclaimed item.
7. Open Details. Cancel a pass, then confirm it. Check the trade picker, Hide, `/qm` and Open addon. Compare the result on the full Loot page.
8. Enter `/qm demo off`. With an approved group, check automatic opening and closing. Check that the loot master sees one claim window and the raider can claim in combat.
9. With an approved test group, run a pull check with a Warlock. Compare the active Spellstone or Firestone with the lead's details. Repeat with less than one minute left and after the effect ends. Only the last check should show a missing weapon buff. Check Demonic Sacrifice separately. Record which active effect the game reports and confirm that the optional details do not change the result.

## Check loot messages

The addon checks use the reader from revision
`61bf70123384a400115a7e084975842388912b63`. To run the check separately,
use `lua addon/test/syncbus.test.lua --old-reader` in the development shell.

The previous reader must ignore K, N and R and accept a close message.
Before you build downloads, run
`lua addon/test/manifest.test.lua addon/TigerQuartermaster --downloads`.
Check that the receipt version matches the first release with receipt support.

## Forever demo check

1. Enter `/qm demo raider`. Check the item icons, names, choices and timer. Check that a selection has a four-sided brand frame. Only a receipt can add a check mark.
2. Check the winner and rank change for each item. Hide the results. Use `/qm` to restore them within ten minutes. Enter `/qm demo off`.
3. Enter `/qm demo`. Check the 400 by 64 Lead bar. Check that the nine marker targets stay in place during a countdown. Do not use the markers.
4. Run a sample check. A player who passes must leave Problems even during hover. Check that 42% and the game reply can appear together. Point to each grid icon to read its name. Compare both groups of 20 on basic Detail. Check the last player on the wide table.
5. Read a strategy and its assignments. Check that no strategy alert or phase control appears. Check the cooldown panel at its saved size.
6. Open a menu over the hub. Press Esc once for the menu and again for the hub. Check chat and a game prompt separately. Check that cancelling an edit keeps the unsent text. Pressing Esc must never submit a claim or end the demo.
7. Compare each view with the approved sample. Check the selected page, longest name, last row, missing textures and all four text sizes. Test the hub from 80% to 140% at the normal game scale and the reader from 80% to 160% in Settings, Windows & HUD. Check global and per-window HUD opacity, HUD font, text outline, and floating window gear routing. Repeat with a small display.
8. Enter `/qm demo off`. Use an approved group for delivery and mixed versions.

## Checks for an approved test group

These checks need a test group. They are pending.

1. Reload a raider after 15 seconds. Compare the time and choices on both clients. Block the first open message and a later whisper separately.
2. Reload the loot master before and after close. Check death, ghost form, range, combat, Release Spirit and delivery confirmation.
3. Keep Standings open for two awards. Compare each result with Loot tonight. Leave the zone, return and reopen the result.
4. Include an older client. Check local sends, the result and the nine-field C2 message.
5. Block addon messages for more than 30 seconds. The writer stops retrying the close, award and delivery. Check that the reader closes on its own timer. After messages resume, check that a digest restores missing awards and deliveries. A refused request must leave all three attempts available.
6. During combat, open and edit a strategy as a lead. Use Open strategy as a raider. Check the reader position after `/qm frames reset`. Check that ReloadUI and changes to secure marker frames still wait.
7. Use 40 players at minimum scale. Check scrolling, names, the two flask names, Problems, All and Detail.

## Check a game session

1. Use the live addon. Demo mode does not record error reports.
2. Enter `/qm qa start` for a local check. Use `/qm qa status` to read the counts.
3. Repeat the action under the same raid conditions. Enter `/qm qa stop` to freeze the result. Record the addon version and whether it was a release build.
4. Use `/qm qa reset` to clear the result and any saved QA counts. A reload ends the run.

The counts show observations. A short run with no stalls cannot prove that a raid will run smoothly.
A stall is a frame longer than 100 ms. A slow handler takes more than 5 ms.
The event count includes main and RaidTools event handlers and the main half-second tick.
One game event can run both handlers. The timer does not cover every UI callback.
Outgoing messages count attempts. Memory covers the Lua heap for all addons.
The addon samples the heap without forcing collection. Missing readers show as off.
A frame delay or a change in memory alone cannot identify its cause.

Only `/qm qa share` starts a run that can attach counters to new error reports.
It needs error reports enabled. It starts fresh and does not share a past local run.
Stopping, resetting or entering a demo or practice session ends sharing. An error already saved can still upload.
Use `/qm diagnostics off` to clear saved reports and end sharing.

## Verify delivery after a release

1. Check the installed addon version and the linked installer or uploader version.
   Use the current releases. Check `/qm diagnostics status`. Respect the player's choice if reports are off.
2. For a player who agrees to share counts, use `/qm qa share` before normal play.
   Wait for a real error. Do not cause an error on a live client.
3. Use `/qm qa stop` and check `/qm diagnostics status` before logout or reload.
   The count shows local records only. Let the linked program read the save.
4. Check for a new sample in the Worker and then in the bot's Sentry project.
   Delivery runs every 15 minutes. Check an existing issue for a new event.
   A change in counters alone does not cause an upload. A new error, a change
   in its [recorded conditions](SYNC.md), or hit 5, 25 or 100 can cause one.
5. Match the addon and uploader versions, trigger and newest addon location.
   Verify the QA counts in the event context. Record only the result, versions
   and an approved issue reference. Keep raw data out of files, logs and prompts.

If there is no eligible sample, leave delivery unverified. If a sample stops
at one step, investigate that step before changing the client or the server.

## Replay a report

Run these commands at the repository root in `nix develop .#addon`.
Give `node apps/bot/scripts/qa-replay.ts` one approved Sentry event on standard input.
The limit is 256 KiB. Use an event with the stack and contexts, not an issue summary.
Only a fixed case name reaches Lua. The tool makes no network request.

| Exit | Meaning | Action |
| --- | --- | --- |
| 0 | A known 0.14.11 case passed | Check the release and the actual failing action before closing a report. |
| 1 | The synthetic case failed | Check that the assertion matches the incident. |
| 2 | Evidence is incomplete or the runner is unavailable | Check schema 2, tags, game build, interface, newest frame and Lua 5.1. |
| 3 | New evidence | Add a synthetic test that fails on the affected code. |

The two historical cases cover a hidden loot GUID and a hidden cooldown target.
A different trigger, source file or release needs its own investigation.
Use synthetic data for every new case. Run the same test before and after the fix.
For issues and `#addon-bugs` reports, keep the case in Coherence or a suite that
CI runs. Check that `addon/check.sh` or the nightly job runs the Lua test.
Include the file, test name, runner and both results in the repair PR.

## Check the tests

- `lua addon/test/qa-live.test.lua` checks local and shared runs. One deliberate failure must produce a report.
- `lua addon/test/qa-pending-delivery.test.lua` checks two drops of the same item when a claimant leaves and returns.
- `sh addon/test/qa-mutations.sh` changes one guard at a time in a temporary copy. A crash or the wrong failure stops the check.
- In the default `nix develop` shell, `sh addon/test/qa/nightly.test.sh` checks that the summary gives a working replay command and lists every performance scenario.
- `sh addon/test/qa-controls.sh` checks simulated faults in loot, message handling, memory and UI work.
- `lua addon/test/qa/run.lua 713941 120` repeats the standard raid sequence. Use the seed and step count from a failed run to repeat it on the same commit.
- `sh addon/test/diagnostics-roundtrip.test.sh` checks the path from a synthetic save through the uploader, Worker and mock Sentry endpoint to replay.

The performance tests check allocations, retained memory, frame creation and UI operations. CPU time is advisory because hosts vary. Use `--strict-cpu` for a local timing check on a stable host. Only the test process pauses garbage collection to measure allocations.

Pull requests run the short raid check. The nightly workflow runs longer sequences with fixed and changing seeds.
Open the job summary for the commit, run link and failed step. For a raid failure,
use the same commit and run the following command with the reported values.

```sh
lua addon/test/qa/run.lua SEED STEPS --sim-only --profile PROFILE --stop-at STEP
```

Check that the same action fails. For a performance failure, use
`lua addon/test/qa/run.lua --perf-only --perf-runs 5 --scenario NAME`.
The summary compares each scenario with up to seven earlier runs where that scenario passed or had only a CPU advisory. The comparison needs at least three such runs. A rise of ten percentage points of a budget calls for
review. The original limits still apply when the history cache is empty.
The summary stays in GitHub Actions. It does not start an incident in Sentry.

Release checks also run the local counter tests from the unpacked ZIP. After deployment, a GET checks that the diagnostics route still requires POST. It sends no report and cannot verify delivery.
Host tests cannot confirm game restrictions, frame rates or delivery in a real raid.
