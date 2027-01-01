# Tiger Team addon guide

<!-- Single source of truth for the addon Guide panel, Discord /loot guide, bot chat skill, Discord pin file, and /addon page consent and update sections. Regenerate copies with: nix develop -c node scripts/build-loot-guide.ts -->

## Raiders
<!-- guide: id=raiders; tab=Raiders; summary=Install, claim boss loot, and find guild crafters. -->

### Install the addon
- Sign in with Discord at https://tigerteam.gg/addon, run the raider installer, and click Install on this PC. Only officers use the uploader.
- For a manual install or if Windows Defender blocks the installer, download the ZIP from that page and extract TigerQuartermaster into Interface/AddOns in WoW Forever.
- Double-click the Update Tiger Team addon shortcut to update without a browser.

### What every page is for
- Me: Profile holds Character (spec check, attendance, enchants, resists) and Coach (28-day goals and trends).
- Loot: Drops holds Tonight, Catalog (prized items, BiS, owners), and officer Closeout and Records. Standings adds Simulator; History shows awards.
- Raid: Overview (plus Market), Strategy (plus HUD and Duties), Checks (plus Summons), Groups (plus Totems and Bench), and Recap (Pulls, Bosses, Autopsy, Survival).
- Guild: Professions (Browse, Recipes, Crafters, and Bank with Guild Bank vault plus local bags and banks), Orders (with mail C.O.D. alerts), Events (List, Calendar, Lockouts, Bounties), and Directory (mains, alts, 8k Forever News).
- Footer: Guide opens this help; Settings -> Windows & HUD holds opacity, scale, and fonts. Full guide: https://tigerteam.gg/addon.

### Flight paths and news
- Flights open a movable Flight Timer bar with a live mount progress badge, Frequent Flier (+20% speed) detection, base-speed learning, and `/reload` persistence.
- Click Land early to stop at the next flight master, or WoW News (N) for the standalone Forever news reader. Toggles live in `/qm settings` -> General.

### Resize windows and HUD
- Open `/qm settings` -> Windows & HUD for Hub scale (80% to 140%) and Raid windows scale (80% to 160%). Right-click a slider or click Reset for auto-fit.
- Set global or per-window HUD opacity, shared HUD fonts, and text outlines, or click the gear icon on any floating raid window.

### Before raid night
- Set your main, class, and spec with `/me character set` in Discord at least 30 minutes before raid, when they lock.
- Use `/qm settings` for preferences, or `/qm demo raider` to practice sample loot rolls.

### Find a guild crafter
- Open each profession window to scan recipes. Open Professions or type `/qm crafts <recipe or profession>` and filter by profession.
- Log out or reload to save scans. The raider installer sends eligible shared scans and downloads guild crafts.
- After the download, log in or reload the interface to find offline crafters. Ask the Discord bot to search the same shared recipes.

### Claiming loot in raid
- Boss drops show only items your class can equip. Choose Need (main spec), Offspec, or Pass within 30 seconds; no answer counts as Pass.
- Only the loot master receives your pick. A solid button confirms receipt; hover a dim button to check send status.
- Select any closed result to view its claims, or use `/qm` to reopen hidden results for 10 minutes. Use `/qm standings compact` to check your place.

### Wins, prized items, and disconnects
- Need beats Offspec, then higher credit wins. Uncontested drops cost no credit.
- On prized items, qualified members (6 credited 60+ minute raids) come before recruits in each group, though a recruit's Need still beats a qualified Offspec.
- If you disconnect while in the group, your sent claim waits until you reconnect. Full rules: https://tigerteam.gg/loot-system.

### Legendary lists
- Each Legendary uses the current season's opening Prized Main Spec order, fixed for the season (original draw in Season 1, inherited closing order after that). Qualified members come first; late enrollees join the back.
- Opt in with `/me legendary`. The addon offers a copy to the first eligible member whose main was in the raid at loot open. List awards change no credit, Queue place, or priority for another Legendary.
- You have 60 seconds to pass that copy. Select Pass this copy and Confirm pass in the addon or whisper PASS and the offer code to the loot master. Do nothing to keep it. If the loot master changes, pass again when it reopens.
- If nobody on the list can take the copy, it uses prized loot rules. Anyone who passed on that copy, has the item, or has an open award cannot claim it.
- If a precursor belongs to a closed season, send it to the officers. There is no automatic offer or award.
- Existing ownership and chain progress stay intact across seasons. Check the list with `/loot legendary`.

### See the loot lists
- Open Loot -> Standings for the three ranked lists and History for this season's settled awards.
- Settlement runs 10 minutes after scheduled end and 5 minutes after the last raid upload. Use `/reload` after the next guild data update.
- In Discord: #loot-standings, `/loot standings`, and `/loot history`.

### First raid checklist
- The checklist sits at the top of Overview, Me until you select Dismiss. Check your main, spec, attendance, and gear before your first raid.
- Select Show first raid checklist below to reopen it.

### Hub shortcuts
- Loot: `/qm drops` (or `/qm loot`), `/qm catalog`, `/qm closeout` (officers), `/qm records` (officers), `/qm simulator`.
- Me and Guild: `/qm profile`, `/qm coach`, `/qm directory`, `/qm bank` (or `/qm stock`), `/qm lockouts`, `/qm bounties`.
- Raid: `/qm market`, `/qm duties`, `/qm summons`, `/qm bench` (officers), `/qm autopsy`, `/qm survival`, `/qm strategy` (floating window).
- Help: `/qm guide` and `/qm news`.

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
- Offline winners keep their win while other lists continue. At raid end, click Raid ended: reassign or run `/qm endraid`.
- Wrong deliveries log an officer incident without changing the lists.
- An officer with the uploader can select Take over loot and Take over, or take Master Looter, to continue.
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
- The raider installer sends shared craft scans directly to the guild database. The officer relay is the fallback for members without a running installer.
- Opening the WoW Forever Guild Bank as an officer or raid lead auto-scans viewable vault tabs for `GuildBankData.lua` (or click Sync vault in Professions -> Bank).
- Outside raids, your officer addon can receive craft scans from members. Log out or reload the interface so the uploader can send them.
- Officers can also relay downloaded books to guild members in game.

### New drops and Legendaries
- Unlisted drops count as ordinary and appear for review after settlement. Legendaries (quality 5 and up) are always prized.
- Classify drops at https://tigerteam.gg/officers/prized or `/officer loot prized`.
- The Legendary list and its eligibility records freeze 30 minutes before the planned raid start.

### Seasons and incidents
- Open a season with `/officer loot season name:<new name>` once no awards or uploads are pending.
- Closing order becomes new Queue places, credit resets to zero, and old lists stay fixed.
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
- Raider mode writes no loot or attendance outbox. In raids, clicks go privately to the loot master's addon only (never to chat).
- Personal bags and personal banks (`local_inventory`), flight timer state and learned route durations, local combat-log pull recaps and Survival trails, read news history, and window layout preferences stay strictly local on your PC and are never uploaded.
- It saves worn items, enchants, resists, and talents of your Tiger Team characters for the Tiger app and bot. Non-guild alts are skipped.
- Craft sharing is on by default per character. Turn off Share crafts with guild in `/qm settings` to keep your scans private; search still shows your private scans.
- Raid lockout sharing is on by default for linked guild characters. Turn off Share lockouts with guild in `/qm settings` -> General to queue an empty withdrawal.
- Log out or reload the interface to save the withdrawal. Guild Bank vault stock uploads only from an officer's linked uploader.
- The officer uploader's local archive can retain an older observation. The member watcher keeps no raw archive.
- Loot master mode records roster snapshots, drops, claims, decisions, deliveries, bench timers, and handoffs. It never reads credentials, other addons, or unrelated chat.

### What the installer and uploader collect and send
- Both send your computer hostname for confirmation and verify guild membership via Discord sign-in on tigerteam.gg.
- The download grant lets the installer download the addon and program for 10 minutes.
- The installer keeps an update key in your user config folder. The key permits updates, member sync, error reports and revocation while you are in the guild.
- The watcher reads this addon's saved file, sends eligible Tiger Team syncs (crafts, lockouts, gear, orders, calendar signups, and withdrawals), downloads the 10-feed guild sync bundle (recipes, Guild Bank stock, market prices, strategies, calendar, lockouts, bounties, standings, coaching, and WoW Forever news), and parses local combat logs for pull recaps on your PC.
- Error reports are on by default. After logout or reload, linked programs send addon and uploader versions, game build, error type, code locations, repeat counts and recent game events, excluding names, chat, items, places and raw error text.
- Cloudflare sends error reports to Sentry. The automated repair agent checks the issue there. Use `/qm diagnostics off` and reload to clear saved reports and stop uploads. Use `/qm diagnostics on` to resume. `/qm diag` stays local.
- The officer device token permits loot sync, Guild Bank vault sync, and officer files. The uploader sends parsed pending events and the install ID.
- For rate limiting, the guild service hashes your IP address (SHA-256) for 10 minutes.

### Where data is stored and who sees it
- Official records live in Tiger Team's Cloudflare D1 database.
- https://tigerteam.gg/loot publishes date, boss, item, winner, award kind, and reason (no bank, disenchant, undelivered, optional-run, or incident rows).
- https://tigerteam.gg/loot-system publishes the prized list and loot rules.
- Every member sees the three loot lists (credit, Queue, contested wins) and the season's awards in the addon, in #loot-standings, and with `/loot standings` and `/loot history`.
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
- Uncontested drops change no credit or Queue place.
- Recruits gain prized priority after 6 credited raids (60+ minutes in raid or on bench).
- Full rules: https://tigerteam.gg/loot-system.
