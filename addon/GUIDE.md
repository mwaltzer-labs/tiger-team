# Tiger Team addon guide

<!-- Single source of truth for the addon Guide panel, Discord /loot guide, bot chat skill, Discord pin file, and /addon page consent and update sections. Regenerate copies with: nix develop -c node scripts/build-loot-guide.ts -->

## Raiders
<!-- guide: id=raiders; tab=Raiders; summary=Install, claim boss loot, and find guild crafters. -->

### Install the addon
- Sign in with Discord at https://tigerteam.gg/addon and run the raider installer.
- Click Install on this PC in your browser. Only officers use the uploader.
- For a manual install, or if Windows Defender blocks the installer, download the addon ZIP from the same page. Extract the TigerQuartermaster folder into Interface/AddOns in WoW Forever.
- To update without a browser, double-click the Update Tiger Team addon shortcut.

### Resize windows and HUD
- Open `/qm settings` and choose Windows & HUD. Use the Hub scale slider (80% to 140% in 5% steps) and Raid windows scale slider (80% to 160%). Right-click a slider or click Reset to restore automatic fit.
- Adjust global or per-window HUD background opacity, pick a shared HUD font and text outline style, or click the gear icon on any floating raid window to jump straight to its settings.
- The hub remembers your scale across pages and reloads. Scroll inside the page to read longer lists.

### Before raid night
- Set your main character, class, and spec with `/me character set` in Discord.
- Set your main, spec, and role at least 30 minutes before the raid. They lock at that point.
- Use `/qm settings` for preferences. Try `/qm demo raider` to roll on sample loot and see simulated winners.

### Find a guild crafter
- Open each of your profession windows to scan its recipes. Gathering ranks can appear when you open a different profession window.
- Click Crafts or enter `/qm crafts <recipe or profession>`. Use the profession buttons to filter the results.
- If you see "Syncing guild crafts," you can search the scans that are already available.
- Log out or reload the WoW interface to save your scans. The raider installer sends eligible shared scans and downloads guild crafts.
- After the download, log in or reload the interface to find offline crafters. Ask the Discord bot to search the same shared recipes.

### Claiming loot in raid
- The loot window shows all drops up for rolls from this boss. Only items your class can equip have buttons.
- Choose Need for your main spec, Offspec, or Pass. You have up to 30 seconds to change your choice. No answer counts as Pass.
- Only the loot master receives your choice. A solid button confirms receipt. Point to a dim button to check the send status.
- When claims close, select a result to see its list. Use `/qm` to reopen hidden results for 10 minutes or until the next drop.
- Use `/qm standings compact` to see your place. An arrow shows a change since the raid started. A result shows the change for one item.

### Wins, prized items, and disconnects
- Need takes priority over Offspec. Within each group, higher credit wins. Uncontested drops cost no credit.
- On a prized item, qualified members (6 credited 60+ minute raids) come before recruits in each group. A recruit's Need still comes before a qualified member's Offspec.
- If you disconnect but stay in the group, your sent claim counts and the item waits until you reconnect. Full rules: https://tigerteam.gg/loot-system.

### Legendary lists
- Each Legendary uses the current season's opening Prized Main Spec order, fixed for the season (original draw in Season 1, inherited closing order after that). Qualified members come first; late enrollees join the back.
- Opt in with `/me legendary`. The addon offers a copy to the first eligible member whose main was in the raid at loot open. List awards change no credit, turn, or priority for another Legendary.
- You have 60 seconds to pass that copy. Select Pass this copy and Confirm pass in the addon or whisper PASS and the offer code to the loot master. Do nothing to keep it. If the loot master changes, pass again when it reopens.
- If nobody on the list can take the copy, it uses prized loot rules. Anyone who passed on that copy, has the item, or has an open award cannot claim it.
- If a precursor belongs to a closed season, send it to the officers. There is no automatic offer or award.
- Existing ownership and chain progress stay intact across seasons. Check the list with `/loot legendary`.

### See the loot lists
- Under Loot, open Standings to see the three ranked lists. Open History to see awards and claims for this season.
- History shows wins after settlement. Allow 10 minutes after the scheduled end and 5 minutes after the last new raid upload. Missing records can delay settlement. Use `/reload` after the next guild data update.
- In Discord: the #loot-standings post, `/loot standings` and `/loot history`.

### First raid checklist
- The first raid checklist sits at the top of Overview, Me until you select Dismiss.
- Check your main, spec, attendance passport, and gear before your first raid night.
- Select Show first raid checklist below to open Overview, Me again.

### Hub shortcuts
- Open Drops and Standings tabs with `/qm drops` (or `/qm loot`), `/qm catalog`, `/qm closeout` (officers), `/qm records` (officers), and `/qm simulator`.
- Open Profile and Guild tabs with `/qm profile` (or `/qm passport`), `/qm coach`, `/qm directory`, `/qm market`, `/qm bank` (or `/qm stock`), `/qm lockouts`, and `/qm bounties`.
- Open Raid tabs with `/qm duties`, `/qm summons`, `/qm bench` (officers), `/qm autopsy`, and `/qm survival`.
- `/qm news` opens addon patch notes, and `/qm strategy` toggles the floating strategy window.

## Loot masters
<!-- guide: id=loot-masters; tab=Loot masters; summary=Run boss loot, practice with the raid, and hand off. -->

### One-time officer setup
- Get the uploader at https://tigerteam.gg/officers/addon, open it, and click Link this PC.
- Without a browser, run `/officer addon link` and `qm-uploader link CODE`.
- It updates your guild data every 15 minutes and uploads events on logout.

### Running boss loot
- Open the corpse or chest. The first successful message starts the 30 seconds. Select your own claim too.
- Click Hide to close the window. Use `/qm` to show it again during loot. Open addon shows the full Drops page with Tonight and End raid.
- Claims close after 30 seconds. They close automatically before time runs out if every eligible online raider has the addon and has answered for every item.
- Use free rolls on optional runs. The addon does not open a claim window.

### Practice in a raid
- Use `/qm test` to collect real claims on sample items and simulate delivery. Use `/qm test stop` to exit.
- Use `/qm practice` to collect claims on green or better drops and give real items. Turn it off with `/qm practice off`. It resets when you log in again.
- Both commands work without a scheduled raid. The loot master's addon keeps these runs in memory. Find both controls in Settings, then Advanced.

### Giving items and proxy claims
- Check the winner. Click Give for one item. Wait for delivery confirmation before you give the next item.
- After you trade an unclaimed item, select its Bank / DE row in Drops, Tonight. Click Give to player. Select Choose player and select the recipient. Click Review trade. Click Confirm trade only after the trade is complete. This records the trade. Credit and turns stay the same.
- Before delivery, use Pass in the Claims list to mark a factual pass (already owned or breaks a set bonus). Need cannot become Offspec.
- If a player disconnects or cannot answer, click Proxy claim during the 30-second window. Select the item in the small window or click Proxy here on the Drops page. Then select the player’s claim.

### Offline winners and handoff
- Offline winners keep their win while other ledgers continue. At raid end, click Raid ended: reassign or run `/qm endraid`.
- Wrong deliveries log an officer incident without changing ledgers.
- An officer with the uploader can select Take over loot and Confirm transfer, or take Master Looter, to continue.
- Log out after the raid to upload the records. To remove the uploader later, run `qm-uploader uninstall --forget`.

## Officers
<!-- guide: id=officers; tab=Officers; summary=Mark bench, review drops, manage seasons, log issues. -->

### Check the raid
- Start a ready check. Problems shows failed checks, missing answers and warnings. A player can answer Ready and still fail a check.
- Check the required flask and the active flask. Older addons can report a flask without its name. Point to a row for details.
- Select All to include passes. Open Checks and select Detail for the full table. The totals include the full raid.

### Raid lock and bench
- Main, spec, and role lock 30 minutes before start until settlement.
- Mark bench with `/officer raid bench`. Online time and bench time count toward the 60-minute requirement. Overlapping minutes count once.

### Share craft scans with Discord
- The raider installer sends shared scans directly to the guild database. The officer relay is the fallback for members without a running installer.
- Outside raids, your officer addon can receive scans from members. Log out or reload the interface so the uploader can send them.
- Officers can also relay downloaded books to guild members in game.

### New drops and Legendaries
- Unlisted drops count as ordinary and appear for review after settlement. Legendaries (quality 5 and up) are always prized.
- Classify drops at https://tigerteam.gg/officers/prized or `/officer loot prized`.
- The Legendary list and its eligibility records freeze 30 minutes before the planned raid start.

### Seasons and incidents
- Open a season with `/officer loot season name:<new name>` once no awards or uploads are pending.
- Closing order becomes new turns, credit resets to zero, and old ledgers stay fixed.
- Legendary lists follow the new season's opening Prized Main Spec order (no new draw), and existing Legendary ownership and chain progress stay intact.
- Map new drops to a season at https://tigerteam.gg/officers/prized. Full rules: https://tigerteam.gg/loot-system.
- Log issues with `/officer loot incident`, resolve with `/officer loot resolve`, and view via `/officer loot incidents` or `/qm records` (Drops, Records).

## Updates
<!-- guide: id=updates; tab=Updates; summary=Start the member watcher, update the addon, and check old-version behavior. -->

### How to update
- For manual updates, download the new addon ZIP from https://tigerteam.gg/addon. Keep your saved guild data files from your current addon folder.
- Raiders double-click the Update Tiger Team addon shortcut that the installer adds. It needs no browser and no login.
- With no shortcut, run `qm-installer update`, or run the installer from https://tigerteam.gg/addon again.
- The member watcher starts at login. Both programs check for updates about every 15 minutes.
- On Windows, both programs use shortcuts in your Startup folder to start at sign-in.
- Both verify file size and SHA-256 and keep your guild data files. Log in or reload the interface to load the new files.
- If installer 0.3.0 updated its own copy, open the shortcut again to start the watcher.

### Update notices
- After an update, use `/reload` to load the new version. What's new waits until combat and loot are over. Close it once for all your characters.
- To read the notes again, click the version in the hub or type `/qm news`.
- The addon shares its version on TigerQMV (guild), by private addon reply, and on TigerQM in raids.
- When it finds a newer version, it shows a one-time popup outside combat and loot windows, and prints one chat line with both versions and the update address.
- Outdated guild data shows `Guild data is out of date. Run the uploader.`

### What happens with an old version in raid
- Addons before wire version TQM2 cannot claim and miss the loot window.
- That raider counts as Pass unless the loot master enters a proxy claim during the 30-second window (marked "old addon").
- Raiders double-click Update Tiger Team addon (the raider installer adds it). Officers let the uploader update. The addon ignores guild data if the file format is incompatible.

## Consent and privacy
<!-- guide: id=privacy; tab=Privacy; summary=What data is collected, kept, and how to stop. -->

### Before you install
- Quartermaster is required for guild raids. Install it before raid time and check that it loads when you log in.

### What the addon collects and sends
- Raider mode writes no loot or attendance outbox.
- In raids, it sends your version and guild data status to TigerQM, your version to TigerQMV (guild) and private addon replies, and your clicks privately to the loot master's addon only (never to chat).
- Locally, your WoW saved data stores window position, minimap angle, a random install ID, and your profession scans.
- It saves the worn items and enchants of your guild characters. The Tiger app sends them, and active members can ask the bot about them.
- Craft sharing is on by default per character. It shares your character name, profession ranks, learned recipes, and scan times with the guild.
- Turn off Share crafts with guild in `/qm settings` to keep your scans private. Craft search still shows your private scans.
- Log out or reload the interface to save the withdrawal. Other members see it after sync and their next download and reload, or through the officer relay.
- The officer uploader's local archive can retain an older observation. The member watcher keeps no raw archive.
- Loot master mode also records roster snapshots (name, class, online, zone), drops, claims, decisions, deliveries, and handoffs.
- It never reads account credentials, other addons, or unrelated chat.

### What the installer and uploader collect and send
- Both send your computer hostname for confirmation and verify guild membership via Discord sign-in on tigerteam.gg.
- The download grant lets the installer download the addon and program for 10 minutes.
- The installer keeps an update key in your user config folder. The key permits updates, member sync, error reports and revocation while you are in the guild.
- The watcher reads this addon's saved file. It sends eligible shared crafts and withdrawals, then downloads guild crafts.
- Error reports are on by default. After logout or reload, linked installers and uploaders send the addon and uploader versions, game build, error type, code locations, repeat counts and recent game events. Reports can include combat status, group size range, role, loot method, instance type and open page. Reports exclude names, chat, items, places and raw error text.
- Cloudflare sends error reports to Sentry. The automated repair agent checks the issue there. Use `/qm diagnostics off` and reload to clear saved reports and stop uploads. Use `/qm diagnostics on` to resume. `/qm diag` stays local.
- The officer device token permits loot sync and officer files. The uploader sends parsed pending events and the install ID.
- For rate limiting, the guild service hashes your IP address (SHA-256) for 10 minutes.

### Where data is stored and who sees it
- Official records live in Tiger Team's Cloudflare D1 database.
- https://tigerteam.gg/loot publishes date, boss, item, winner, award kind, and reason (no bank, disenchant, undelivered, optional-run, or incident rows).
- https://tigerteam.gg/loot-system publishes the prized list and loot rules.
- Every member sees the three loot lists (credit, turn, contested wins) and the season's awards in the addon, in #loot-standings, and with `/loot standings` and `/loot history`.
- Members see their own attendance and incidents via `/loot me` and `/loot incidents`.
- Officers and the Guild Master see full claim logs, attendance, bench marks, incidents, and sync status.

### How long data is kept
- The addon keeps up to eight distinct errors. Cloudflare removes reports after 30 days without a repeat.
- Outbox events stay until upload acknowledgement and for 30 days after acknowledgement, then prune.
- The uploader keeps a local append-only JSONL archive per raid and never deletes it automatically.
- The update key stays until you run `qm-installer forget`, or until a new install from the same computer replaces it. Leaving the guild stops it, but the row stays until then.
- D1 removes install requests, link requests, and link codes that are more than 24 hours past their expiry when a later request of the same kind runs cleanup.
- D1 removes rate-limit hashes when a later request checks limits after 10 minutes. Rows stay longer when nobody makes a new request.
- Official loot, attendance, and incident records in D1 have no automatic expiry and use 30-day point-in-time restore.

### How to stop or request removal
- Run `qm-installer stop` to stop the watcher and remove startup at login. The PC keeps the key, addon and shortcut.
- Run `qm-installer forget` to revoke the key first, then remove the watcher, key, state, shortcut and installer copy. If the guild service is unavailable, the PC keeps the key so you can try again.
- As a raider, disable the addon, delete Interface/AddOns/TigerQuartermaster and WTF/Account/<ACCOUNT>/SavedVariables/TigerQuartermaster.lua, or run `/qm reset`.
- As an officer, run `/officer addon unlink`, uninstall the uploader, and delete its local TigerQuartermaster config folder.
- For access, correction, or removal of D1 records, message an officer privately in Discord (https://tigerteam.gg/privacy).

## FAQ
<!-- guide: id=faq; tab=FAQ; summary=Quick answers and link to the full loot policy. -->

### Do I need a gear plan before raid?
- No. Set main, class, and spec with `/me character set` before the 30-minute lock, then click in raid.

### Can I claim loot in Discord?
- No. Claim in game during the 30-second window. Check records with `/loot me`, `/loot why`, `/loot prized`, `/loot item`, and `/loot incidents`.

### Wrong button or disconnect?
- Change clicks before close. After close, only a factual pass before delivery is allowed. Need cannot become Offspec.
- If you disconnect but stay in the group, your sent claim counts and the item waits for you. If you leave or are not back by raid end, the item goes to the next claimant and your credit does not change.

### Free drops and recruit priority?
- Uncontested drops cost no credit or turn.
- Recruits gain prized priority after 6 credited raids (60+ minutes in raid or on bench).
- Full rules: https://tigerteam.gg/loot-system.
