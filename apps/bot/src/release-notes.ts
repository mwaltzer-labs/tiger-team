import type { DiscordMessagePayload } from "@tiger/core/discord";

interface Notes {
  readonly date: string;
  readonly revision?: number;
  readonly added?: readonly string[];
  readonly improved?: readonly string[];
  readonly fixed?: readonly string[];
  readonly removed?: readonly string[];
}

interface BotRelease extends Notes {
  readonly product?: "bot";
  readonly version: string;
}

interface AddonRelease extends Notes {
  readonly product: "addon";
  readonly version: string;
}

interface BotAndAddonRelease extends Notes {
  readonly product: "both";
  readonly version: string;
  readonly addon: string;
}

export type Release = BotRelease | AddonRelease | BotAndAddonRelease;

export function releaseId(release: Release): string {
  return release.product === "addon" ? `addon-${release.version}` : release.version;
}

export function botVersionOf(release: Release): string | undefined {
  return release.product === "addon" ? undefined : release.version;
}

export function addonVersionOf(release: Release): string | undefined {
  if (release.product === "addon") return release.version;

  return release.product === "both" ? release.addon : undefined;
}

export const RELEASES: readonly Release[] = [
  {
    product: "both",
    version: "2.35.0",
    addon: "0.16.0",
    date: "2026-12-30",
    added: [
      "**Addon (0.16.0):** Added Profile (Character, Coach), Loot Catalog, Simulator, Market, Guild Bank, Lockouts, Bounties, Directory, News, Duties, Summons, Bench, Autopsy, and Survival views. See what every page is for and how it works at https://tigerteam.gg/addon or with `/qm guide`.",
      "**Addon:** Added a centralized Settings -> Windows & HUD tab with opacity and scale sliders, shared HUD fonts (including LibSharedMedia), text outline options, Lock all, and gear shortcuts on every floating HUD window.",
      "**Discord bot:** You can now ask the bot about open guild bounties, guild bank stock, raid lockouts, and guild work orders (and officers can check their addon upload status).",
    ],
    improved: [
      "**Addon:** Reorganized the sidebar into Me, Loot, Raid, and Guild (with Records inside Drops and `/qm profile`), and made labels and Queue loot rules plain English across every screen.",
      "**Website:** Improved layout consistency, mobile tap targets, and WCAG AAA readability across the site and member portal.",
      "**Addon, uploader:** Faster companion uploader (0.8.29) with lower memory use and cleaner sync.",
    ],
    fixed: [
      "**Addon:** Locking a floating HUD window now disables resizing, cross-realm Loot Master detection no longer false-triggers, Bank paging no longer skips items when stock shrinks, wide Market savings fit cleanly, Totem dropdown icons stay inside their boxes, and Recap pull headers no longer overlap.",
    ],
  },
  {
    product: "bot",
    version: "2.34.62",
    date: "2026-12-24",
    added: [
      "**Discord bot:** You can now ask for help with your own raid performance. DM the bot \"help me with my DPS\", \"help me heal better\" or \"how did I do as tank?\" It goes boss by boss and compares you with strong logs of your class and spec.",
      "**Discord bot:** Damage dealers see their rotation, time spent not attacking, buffs, cooldowns and target switches.",
      "**Discord bot:** Healers see overhealing, mana through the fight, and which spell ranks give the most healing for their mana. Healing per second is shown, but never used as a score.",
      "**Discord bot:** Tanks see what hit them while they were tanking, crushing blows and critical hits, and the last seconds before each death.",
      "**Discord bot:** Every review covers your flasks, food, potions and runes: what you used, what similar players used that you didn't, and what it would cost per night.",
    ],
  },
  {
    product: "addon",
    version: "0.15.0",
    date: "2026-12-21",
    added: [
      "Standings and History now update during the raid, as soon as an item is given.",
      "Your choice turns solid when the loot master has your claim.",
    ],
    improved: [
      "Every page has a new look, with more room for your loot and raid info.",
      "The raid check shows problems first.",
    ],
    fixed: ["Tonight's loot stays after you relog or reload."],
  },
  {
    product: "bot",
    version: "2.34.61",
    date: "2026-12-20",
    added: [
      "**Discord bot:** Members can now sign up for optional raids and get reminders for them. Official raids stay for raid ranks.",
    ],
    improved: [
      "**Discord bot:** Reminders now stay in the channel where you set them.",
      "**Addon, installer:** The uploader is now version 0.8.17. On a Mac, the install command checks the download before it runs.",
      "**Discord bot:** You must have the guild rank Member or higher to DM the bot.",
    ],
  },
  {
    product: "bot",
    version: "2.34.60",
    date: "2026-12-16",
    fixed: [
      "**Discord bot:** If you lose access to a channel, the bot stops reading your requests and forwarded messages there.",
      "**Discord bot:** If two officers publish a raid plan at the same time, you now see one brief and one thread per boss.",
      "**Addon, installer:** Your in-game calendar now accepts updates even if your computer clock moves back.",
      "**Discord bot:** When you ask for Forever news by date, stories published at midnight now appear on the correct guild day.",
      "**Discord bot:** Officers no longer see a false refusal in the change history when a saved result contains a number instead of a yes or no answer.",
    ],
  },
  {
    product: "bot",
    version: "2.34.59",
    date: "2026-12-16",
    fixed: [
      "**Discord bot:** If another officer takes over loot before the raid starts, the bot keeps the earlier officer’s loot decisions.",
      "**Discord bot:** If claims reopen for the same Bough, the bot records one drop. Only the final contest affects your Prized credit.",
      "**Discord bot:** Chat now recognizes your existing character even if you change the capitalization or omit an accent.",
      "**Discord bot:** If two main changes overlap in chat, the first one saved stays in place.",
      "**Discord bot:** If your character changes while you edit it in chat, the bot asks you to check it again before saving.",
    ],
  },
  {
    product: "bot",
    version: "2.34.58",
    date: "2026-12-16",
    fixed: [
      "**Discord bot:** Your Legendary priority now follows the current season's opening Prized Main Spec order. It stays fixed until the next loot season.",
      "**Discord bot:** Your existing Legendary ownership and chain progress stay intact when a new loot season opens.",
      "**Website:** The loot policy now explains when your Legendary priority changes.",
    ],
  },
  {
    product: "both",
    version: "2.34.57",
    addon: "0.14.16",
    date: "2026-12-15",
    added: [
      "**Discord bot:** You can now join the Legendary list or report your Bough with `/me legendary`.",
      "**Discord bot:** You can now see Bough order and drops with `/loot legendary`.",
      "**Addon:** You can now pass a Twisted Bough within 60 seconds. Click Pass or whisper `PASS <code>` to the loot master. Otherwise you keep it.",
      "**Addon:** A Bough from the list costs no loot credit or turn.",
      "**Addon:** A new loot master restarts your 60 seconds.",
    ],
    improved: [
      "**Addon:** The Raid groups switch now reads Raid groups, invites and totems.",
    ],
    fixed: [
      "**Addon:** Closed Bough claims stay closed at handoff.",
      "**Addon:** Blocked Boughs stay on hold after the raid.",
      "**Discord bot:** Only published raids count in public loot standings.",
      "**Discord bot:** Handoffs use the new loot master’s roster.",
      "**Addon:** Events waits until you leave combat, raids and instances to reload.",
      "**Addon:** Uploader 0.8.13 refreshes your loot data when you switch accounts or addon versions.",
      "**Discord bot:** Reviewers get missed reply alerts after an outage.",
      "**Discord bot:** Officers see when late arrivals got their acceptance message.",
      "**Discord bot:** Your application result survives a restart.",
      "**Discord bot:** Your application reminders arrive even on busy days.",
      "**Events app:** Officers see when a held raid can post.",
      "**Discord bot:** Your gear list flags missing items for your class.",
      "**Discord bot:** If your model is offline, the default can reply when allowed.",
      "**Discord bot:** You can now pick a spreadsheet tab.",
      "**Discord bot:** A missing file no longer costs you a read.",
      "**Discord bot:** Check for changes before you retry a lost reply.",
      "**Discord bot:** A retry keeps your original addon link code.",
      "**Discord bot:** Each reply allows three channel reads or searches total.",
    ],
  },
  {
    product: "bot",
    version: "2.34.56",
    date: "2026-12-15",
    added: [
      "**Discord bot:** Your answer can include a table when you compare guides or ask about several options.",
    ],
    fixed: [
      "**Discord bot:** Price histories and crafting costs no longer need a separate request for a chart or table.",
    ],
  },
  {
    product: "bot",
    version: "2.34.55",
    date: "2026-12-15",
    added: [
      "**Discord bot:** You can now get tables and charts with answers on any topic, including guides, forum discussions and your own notes.",
      "**Discord bot:** You can now compare auction prices and crafting costs in tables and track price changes on a chart.",
      "**Discord bot:** You can now ask for Warcraft Logs rankings, boss progress and raid comparisons.",
      "**Website:** You can now open your report from Discord to sort and filter the rows.",
    ],
  },
  {
    product: "bot",
    version: "2.34.54",
    date: "2026-12-15",
    added: [
      "**Discord bot:** You can now ask for a plan in chat, compare options and check off tasks in a private reply.",
      "**Events app:** You can now ask for a custom roster report in chat or on a Discord roster card if you’re an officer.",
      "**Discord bot:** You can now review groups, reserves and missing buffs on roster proposals if you’re an officer.",
      "**Discord bot:** You can now check raid readiness and group buffs in a private reply if you’re an officer.",
      "**Discord bot:** You can now check whether your uploader received the confirmed groups if you’re an officer.",
    ],
  },
  {
    product: "bot",
    version: "2.34.53",
    added: [
      "**Events app:** You can now arrange raid groups, check buffs and send a roster to Discord for confirmation if you’re an officer.",
      "**Events app:** You can now see who is away in the officer roster editor. Optional raid withdrawals appear separately.",
      "**Events app:** You can now ask the bot to balance your groups if you’re an officer. You can undo its changes before you save.",
    ],
    date: "2026-12-14",
    fixed: [
      "**Discord bot:** You can now join a member raid group in any role until the group is full.",
      "**Discord bot:** Your signup now stays on the card when an officer changes an official raid to a member raid group.",
      "**Discord bot:** You can now reply to a raid proposal to change one role or add a reserve if you’re an officer.",
    ],
  },
  {
    product: "bot",
    version: "2.34.52",
    date: "2026-12-14",
    added: ["**Discord bot:** You can now see who is away on official raid cards."],
  },
  {
    product: "bot",
    version: "2.34.51",
    date: "2026-12-14",
    fixed: ["**Discord bot:** When Discord limits changes to an event thread, the bot waits and then resumes adding or removing members."],
  },
  {
    product: "bot",
    version: "2.34.50",
    date: "2026-12-14",
    fixed: ["**Discord bot:** You can now use Withdraw on its own row or open Manage signup on a member-run raid card."],
  },
  {
    product: "bot",
    version: "2.34.49",
    date: "2026-12-14",
    added: [
      "**Discord bot:** You can now assign a different role for one official raid if you are an officer.",
      "**Discord bot:** You can now see who organized each official or optional raid.",
    ],
    fixed: ["**Discord bot:** You can now withdraw from an optional raid even if the signup lists disagree."],
  },
  {
    product: "both",
    version: "2.34.48",
    addon: "0.14.15",
    date: "2026-12-14",
    added: [
      "**Addon:** You can now see every drop and who won it. Try `/qm demo raider`.",
      "**Addon:** You can now move or hide the totem window as a shaman, raid leader or assistant.",
      "**Discord bot:** You can now check live pulls with `/raid log` before anyone links the report.",
      "**Discord bot:** You can now compare pulls and check boss plans in the log review channel.",
      "**Discord bot:** You can now draft a roster across both crews if you are an officer.",
    ],
    fixed: [
      "**Addon:** Events can now update even if your work orders fail to sync.",
      "**Discord bot:** You can sign up again after choosing Away to reclaim your seat.",
    ],
  },
  {
    product: "both",
    version: "2.34.47",
    addon: "0.14.14",
    date: "2026-12-13",
    added: [
      "**Discord bot:** Officers can draft, swap and confirm raid seats in #chief-of-staff. The bot signs up available raiders and trials in the crew. Reserves stay on standby. Optional raids still need a signup.",
      "**Discord bot:** The confirmed roster posts in #official-raids 48 hours before the raid. A late confirmation posts it right away. If you are signed up, you get a DM 24 hours before the start. Choose **Away for this raid** on the card or in the DM if you cannot come.",
      "**Discord bot:** Ask for a new boss strategy. The bot uses guides, raid logs and your discussion to plan jobs and cooldowns for the confirmed roster. Without a roster, it assigns jobs by role.",
    ],
    fixed: ["**Discord bot:** If your addon reports different surnames for your main, the bot waits for a recent guild scan to confirm the full name before it changes your nickname."],
  },
  {
    product: "both",
    version: "2.34.46",
    addon: "0.14.13",
    date: "2026-12-13",
    improved: [
      "**Discord bot:** Raid lists, event cards and the addon calendar use linked character names. The bot updates your server nickname when the addon confirms your main’s full name.",
      "**Discord bot:** You can ask the bot to compare attendance, roles and signups across raids.",
      "**Discord bot:** When the bot searches raid logs and strategy discussions, it checks for other possible causes and flags gaps in the evidence.",
      "**Discord bot:** Attendance history loads faster, even across many raids.",
    ],
    added: [
      "**Discord bot:** Attendance answers now separate who signed up from who raided and flag missing records.",
      "**Addon:** Guild roster scans now include your character level when the game shows it.",
      "**Addon:** Use `/qm qa start` and `/qm qa stop` to check frame delays and memory use. Results stay on your PC unless you start a shared run with `/qm qa share`.",
    ],
  },
  {
    version: "2.34.45",
    date: "2026-12-13",
    improved: ["**Addon 0.14.12:** Quartermaster uses less memory when you open Loot and does less work during busy raids. Loot and cooldowns skip data that the game hides."],
  },
  {
    version: "2.34.44",
    date: "2026-12-13",
    improved: ["**Addon 0.14.11:** Quartermaster diagnostics now include what happened before an error and how often it happened. Reports leave out names and chat. Use `/qm diagnostics off` to turn them off."],
  },
  {
    version: "2.34.43",
    date: "2026-12-13",
    improved: ["**Discord bot:** We send cleaned posts from #addon-bug-report to Sentry to investigate bugs. Please leave out personal details and passwords."],
  },
  {
    version: "2.34.42",
    date: "2026-12-13",
    improved: [
      "**Discord bot:** The GM can start a survey any time with `/officer members survey` or in a DM. The bot no longer sends a monthly reminder.",
    ],
  },
  {
    version: "2.34.41",
    date: "2026-12-12",
    added: [
      "**Discord bot:** Post a Quartermaster bug in <#1581530961730867311> without tagging the bot. The bot sends the report text for investigation. Include what you did and what happened. Leave out private details.",
    ],
  },
  {
    version: "2.34.39",
    date: "2026-12-12",
    fixed: ["**Discord bot:** Guild replies no longer tag you twice at the start of an answer."],
  },
  {
    version: "2.34.38",
    date: "2026-12-12",
    improved: [
      "**Discord bot:** When you ask for a change to a raid plan, the bot can check earlier screenshots and read the full draft in the same channel.",
      "**Discord bot:** Complex questions about group balance, conflicting records and addon errors can get a closer review.",
    ],
  },
  {
    version: "2.34.37",
    date: "2026-12-12",
    improved: ["**Addon 0.14.10:** Error reports now cover Raid Tools, window controls and startup. Use `/qm diagnostics off` to stop reports."],
    fixed: ["**Addon 0.14.10:** Raid Tools skips health and power values that the game hides. Error warnings stay out of combat chat."],
  },
  {
    version: "2.34.34",
    date: "2026-12-12",
    added: ["**Addon 0.14.9:** After logout or reload, linked uploaders automatically send short error reports to help fix addon bugs. Reports contain the addon version, error code, event and source location. They exclude chat and character names. Use `/qm diagnostics off` to stop reports."],
  },
  {
    version: "2.34.33",
    date: "2026-12-12",
    improved: ["**Addon 0.14.8:** Update popups and chat notices wait until combat and the boss fight end."],
    fixed: ["**Addon 0.14.8:** Quartermaster skips system messages it cannot read. These messages no longer cause repeated warnings in chat."],
  },
  {
    version: "2.34.32",
    date: "2026-12-12",
    added: ["**Addon 0.14.7:** After an update, reload to see what's new in game. Use `/qm news` to read the notes again."],
    improved: [
      "**Addon 0.14.7:** The hub keeps your scale. Guide and Settings have sidebar labels. Recap puts filters above the pulls and strategy controls beside the boss. Totems has wider columns. Checks shows more players. Menu rows highlight on hover and raid locks stay visible.",
      "**Addon 0.14.7:** Loot shows each item and its winner beside the decision. Groups puts invites beside raid buffs. The calendar shows three events per day, and order forms keep the recipe beside your request.",
      "**Addon 0.14.7:** Cooldowns show who received a battle res, Innervate, Blessing of Protection or another targeted spell when the caster reports a name.",
      "**Addon 0.14.7:** In Settings > Raid Tools, you can see the Strategy window size, background opacity and text size. Choose a font by name from the same list as in the floating window.",
    ],
    fixed: ["**Addon 0.14.7:** Demo settings stay separate from live settings. Back from Guide or Records returns to your previous page."],
  },
  {
    version: "2.34.31",
    date: "2026-12-12",
    added: ["**Discord bot:** New to the guild? Tell the bot up to two things you need for raid prep. When two people need the same thing, the bot posts a run in #lfg for volunteers to help."],
  },
  {
    version: "2.34.30",
    date: "2026-12-12",
    improved: ["**Discord bot:** The bot tracks live logs during scheduled raids. Onyx and Amber tags match logs to the right team. Member-created raids don’t count toward attendance or loot credit."],
  },
  {
    version: "2.34.29",
    date: "2026-12-11",
    improved: ["**Discord bot:** Guild, loot, auction and crafting lookups are faster. The bot can read Blizzard forum posts, including details missing from Discord previews."],
  },
  {
    version: "2.34.28",
    date: "2026-12-11",
    improved: ["**Discord bot:** During raids, the bot checks Warcraft Logs every minute, so officers get the breakdown sooner after a kill or wipe. Raid log answers and pull comparisons also load faster."],
    fixed: ["**Discord bot:** If two raids start together, use `/officer raid log` to link each report to its raid. Each team gets live posts once its report is linked."],
  },
  {
    version: "2.34.27",
    date: "2026-12-11",
    improved: ["**Discord bot:** New raids start with a two-hour length."],
  },
  {
    version: "2.34.26",
    date: "2026-12-11",
    added: [
      "**Addon:** Click the lock on a raid window, drag it into place, then click the lock again. Use the gear on the cooldown tracker to choose which spells you see.",
    ],
    improved: [
      "**Website:** Pages are narrower on desktop. The orange claw marks now appear with the Tiger Team name in headers and footers.",
      "**Website:** The artwork behind Guild events now fades into the page. On phones, there is more space above Organize a run.",
      "**Addon:** The New event form shows the selected hour more clearly. Group names and raid recap times now line up.",
      "**Addon:** New event shows the tank, healer and DPS places. Official 40-player raids show the plan for Onyx and Amber.",
      "**Addon:** In Recap, Me shows your damage and healing first. You can scroll through Raid Tools without making the Settings window taller.",
      "**Website:** When you organize a run, you can check the date, time and group size while the post button stays in view. Signup results stay visible as you scroll through the roster.",
    ],
    fixed: [
      "**Addon:** In Loot Details, clicking a name no longer passes on a drop. Select Pass and check the player and item before you confirm.",
      "**Addon:** Practice loot keeps your cooldown choices. The Tiger app (0.8.3) includes damage and healing for players outside the top ten in new recaps.",
      "**Website:** On short screens, you can scroll through the roster and signup controls to reach the event settings.",
    ],
  },
  {
    version: "2.34.22",
    date: "2026-12-11",
    improved: [
      "**Website:** Open Events from the main menu to see your runs and sign up for guild events.",
      "**Website:** Apply from an open position to select it on the first question. You can change it before you continue. A saved choice takes priority.",
      "**Website:** Try the loot calculator to see how each drop changes credit and turns.",
      "**Addon:** Select Create Work Order to find a recipe. Each recipe shows how many crafters are online out of the total.",
      "**Addon:** Point to an event to see its full name. Select a busy day to see all its events.",
    ],
    fixed: ["**Addon:** The Work Orders count in the side menu now matches the Available tab when the guild board changes."],
  },
  {
    version: "2.34.21",
    date: "2026-12-11",
    fixed: ["**Website:** The raid guide now explains how Onyx and Amber join up for 40-player raids."],
  },
  {
    version: "2.34.20",
    date: "2026-12-11",
    fixed: [
      "**Addon:** When you choose Offspec, the claim window shows your Offspec credit. It tells you when the list is old or excludes tonight’s awards.",
      "**Addon:** Loot history shows why a claim did not count and lists the winner once. The sample awards in `/qm demo` now follow the loot rules.",
    ],
  },
  {
    version: "2.34.19",
    date: "2026-12-11",
    improved: ["**Addon:** Use the Away this day check box to set your availability. If you signed up, use Withdraw to leave. Use Manage to edit, move, or cancel events when you have permission.", "**Addon:** Use `/qm demo` to see sample evening events, more recipes with material icons, and work orders at different stages."],
  },
  {
    version: "2.34.18",
    date: "2026-12-10",
    fixed: ["**Discord bot:** Optional raids no longer get the last pull post. Official raids also post it in #officers and tag the raid lead. Raid posts show the real times in your own time zone."],
  },
  {
    version: "2.34.17",
    date: "2026-12-10",
    improved: ["**Discord bot:** Live pull posts compare the pull with the previous and best pulls. The bot can read death times, killing abilities, and debuff stacks by player."],
  },
  {
    version: "2.34.16",
    date: "2026-12-10",
    fixed: ["**Discord bot:** Long raid summaries use one line per pull so you can read them on your phone."],
  },
  {
    version: "2.34.15",
    date: "2026-12-10",
    improved: ["**Discord bot:** The bot can read much more of a raid log in one answer."],
  },
  {
    version: "2.34.14",
    date: "2026-12-10",
    fixed: ["**Addon:** In 0.14.2, Pull check counts items in your bags and their active buffs. It tells raid leads where to set rules in #raid-strategies. The Strategy list and window show full cooldown owner names. Recap labels sample pulls when demo is on."],
  },
  {
    version: "2.34.13",
    date: "2026-12-10",
    fixed: ["**Discord bot:** The bot reads your screenshots and full patch notes. It links the pages it used and checks more raid pulls. You can reply after its answer without another mention. It skips apologies for the wait.", "**Discord bot:** The bot can read full-pull healing and damage totals in one log query and check a healer’s mana."],
  },
  {
    version: "2.34.12",
    date: "2026-12-10",
    improved: ["**Discord bot:** The loot board refreshes when loot, roster, or raid records change. On official raid nights, it also checks from raid start until 12 hours after raid end."],
  },
  {
    version: "2.34.11",
    date: "2026-12-10",
    improved: ["**Discord bot:** The bot uses less work to answer questions in chat."],
    fixed: ["**Discord bot:** Raid reviews open in #officers if the review channel is gone. Patch news can recover from a failed feed read."],
  },
  {
    version: "2.34.10",
    date: "2026-12-10",
    improved: ["**Discord bot:** The loot board updates after loot changes. It checks for new drops every 15 minutes."],
  },
  {
    version: "2.34.9",
    date: "2026-12-10",
    improved: ["**Discord bot:** The welcome and loot boards now refresh every 15 minutes, so the bot stays light."],
  },
  {
    version: "2.34.8",
    date: "2026-12-10",
    improved: ["**Addon:** The Tiger app (0.8.2) now refreshes Work Orders in one request instead of three."],
  },
  {
    version: "2.34.7",
    date: "2026-12-10",
    fixed: ["**Discord bot:** Big Warcraft Logs questions in #raid-strategies, like tick checks across other guilds' kills, use far less work now. They no longer stall the bot or end with an error."],
  },
  {
    version: "2.34.6",
    date: "2026-12-10",
    fixed: ["**Discord bot:** Google Calendar sync works again. Calendar calls used a request setting that Cloudflare Workers refuse, so each call failed before it reached Google."],
  },
  {
    version: "2.34.5",
    date: "2026-12-10",
    improved: ["**Discord bot:** Ask why a pull fell apart or what to change on the next one. The bot checks the boss mechanic, traces the first deaths and compares the same part of each pull."],
  },
  {
    version: "2.34.4",
    date: "2026-12-10",
    added: ["**Discord bot:** Any guild member can ask in a #raid-strategies post, and officers also in #officers, to search our older Warcraft Logs reports and public boss kills, including buff use, spell ticks and exact damage by add over the same part of two pulls."],
  },
  {
    version: "2.34.3",
    date: "2026-12-10",
    fixed: [
      "**Discord bot:** a character name typed in fancy letters, in other case or without its accent is now the character you already have, not a second one. Boss strategies no longer think one person is two raiders with the same first name.",
      "**Discord bot:** a strategy draft that calls players by a class they do not play, like two hunters named as warlocks, is now caught and sent back to be fixed.",
      "**Discord bot:** pull check buffs and consumables in a strategy draft now take their exact Wowhead name, so the addon's pull check can find them. A vague name like \"Nature resist potions\" is sent back with the real item names.",
      "**Discord bot:** strategy lines are now only jobs and positions. Every cooldown is its own row, and a draft can hold 24 of them, so a cooldown that comes back on a later add gets its own rows in place of a \"repeat\" line.",
      "**Discord bot:** strategies leave healing and mana cooldowns to be called during the fight, unless a raid lead asks for them or the damage is a boss ability we know is coming. Then they are a rotation on that ability, never on a boss health percent.",
    ],
  },
  {
    version: "2.34.2",
    date: "2026-12-10",
    improved: [
      "**Discord bot:** a boss now has one strategy for every raid night. Confirm a new one and it replaces the old one for Wednesday and Sunday. No more picking a night.",
      "**Discord bot:** strategy drafts are now short pull sheets: names, assignments and cooldowns a raider can scan before a pull. Cooldowns for the same add or moment show under one header. Too long a draft is sent back to be cut.",
      "**Addon:** the Strategy page shows one list of bosses under the tab All raids, in place of the Wednesday and Sunday tabs. You still see your own lines and get your own reminders. It updates with the next sync.",
    ],
  },
  {
    version: "2.34.1",
    date: "2026-12-10",
    improved: [
      "**Discord bot:** the bot now answers in private threads of #officers, such as the live raid log thread, with the full raid-log tools. Private threads in other channels still get no answer.",
    ],
  },
  {
    version: "2.34.0",
    date: "2026-12-10",
    added: [
      "**Discord bot, raid logs:** officers can paste the link of another guild's public Warcraft Logs report in #officers or a #raid-strategies post and ask the bot to compare a boss with ours. It explains the gap in damage taken, cooldown timing, adds and deaths. No player names of the other guild.",
    ],
  },
  {
    version: "2.33.0",
    date: "2026-12-10",
    added: [
      "**Discord bot, live pulls:** the pull analysis now looks for what to change, not a recap. It checks auras, damage, enemies and cooldown timing in the log against the raid lead's saved plan, and names the spell ids to track in game.",
      "**Discord bot, live pulls:** after the last boss pull of a night, the bot posts one summary in the thread with the 3 changes that matter most for next week. Officers can rate a pull post with a thumbs up or down.",
    ],
    improved: [
      "**Discord bot, live pulls:** posts come faster, and a long post now goes in more messages and is no longer cut.",
    ],
  },
  {
    version: "2.32.6",
    date: "2026-12-10",
    revision: 2,
    fixed: [
      "**Addon 0.14.1, Loot:** during a scheduled raid, Practice loot no longer takes boss loot. A corpse with an epic or a prized item ends practice and runs as real loot, so raiders get the claim window and the drop saves. Trash greens can still be practice.",
      "**Addon 0.14.1, Raid Tools:** the ready check window now shows the real answers from the game popup. A player shows Ready only after clicking ready with nothing left to fix. Players who declined or have not answered show Not ready, Waiting or No answer.",
      "**Addon 0.14.1, Raid Tools:** Pull check looks for the buffs, consumables and resistances the boss plan needs, such as 120 fire resistance. A raider who has all of them shows Checks pass. Raid leads set the list in the boss post in #raid-strategies, or with Edit on the Strategy page.",
      "**Addon 0.14.1, Professions:** the \"No player named ... is currently playing\" lines are gone. The addon now sees when a guild member has logged off and stops asking that member for crafts.",
      "**Addon 0.14.1, Recap:** a pull no longer stays Live after a wipe. When the raid wipes and leaves the instance, the next pull starts, or you reload, the old pull ends as a wipe and its time stops growing. If the boss dies after all, the pull becomes a kill.",
      "**Addon 0.14.1, Recap:** a pull with no log detail now says why. With combat logging off it says to turn on auto-logging. With logging on it says that the detail loads on reload, after the uploader app runs.",
      "**Addon, Tiger app 0.8.1:** when the game starts a new combat log during the night, the app now reads every log of that night, not only the newest. Pulls from the earlier logs stay in the recap.",
    ],
  },
  {
    version: "2.32.5",
    date: "2026-12-10",
    fixed: [
      "**Discord bot, live pulls:** the pull analysis now finds raid cooldowns such as Tranquility in the healing and buffs of a pull too, and no longer says a cooldown was not used when the log shows it.",
    ],
  },
  {
    version: "2.32.4",
    date: "2026-12-09",
    added: [
      "**Discord bot, live pulls:** while the guild logs a raid live to Warcraft Logs, the bot posts a short analysis of each boss pull in a thread of the officers channel: what happened, the damage, why healing was tight, and what to change next pull. Officers can ask the bot to turn it off.",
      "**Discord bot, raid logs:** officers can ask the bot to dig deeper into a Warcraft Logs report. It can find the adds of a boss and when they spawned, first deaths, and interrupts and dispels. It only reads the log, uses a stronger model for logs, and says when a question has no answer yet.",
      "**Discord bot, live pulls:** the pull analysis can look further into the log when the usual numbers do not show why a pull went wrong.",
    ],
    improved: [
      "**Discord bot, answers:** links in the bot's chat answers no longer open a big preview card.",
    ],
    fixed: [
      "**Discord bot, raid review:** after a raid, the review draft thread opens in #officers again. The old review channel was gone, so no review started after any raid.",
    ],
  },
  {
    version: "2.32.3",
    date: "2026-12-09",
    fixed: [
      "**Discord bot, boss strategy:** Confirm, Edit and Discard on a strategy draft in #raid-strategies update the draft message again, and no longer answer \"That didn't go through\".",
    ],
  },
  {
    version: "2.32.2",
    date: "2026-12-09",
    fixed: [
      "**Discord bot, characters:** `/me character set` suggests your own characters in the name box. A name typed in other case, or with or without accents, changes your character and is not refused or added as a new one.",
    ],
  },
  {
    version: "2.32.1",
    date: "2026-12-09",
    fixed: [
      "**Discord bot, loot:** the season start reply lists every member of the three lists side by side, one name per line. The show option prints one full list, one name per line.",
      "**Discord bot, loot:** names written in styled letters (like 𝔞𝔟𝔠) show as plain letters, so the #loot-standings tables line up.",
    ],
  },
  {
    version: "2.32.0",
    date: "2026-12-09",
    added: [
      "**Discord bot and Addon 0.14.0, loot:** everyone can now see the loot lists and the season's loot history. Open Standings and History in the addon, read #loot-standings, or ask the bot with `/loot standings` and `/loot history`.",
      "**Discord bot and Addon 0.14.0, raids:** an official raid can be an optional run: loot is a free roll, and it does not count for attendance or loot credit. Tick Optional run when you make the raid in the events app or the addon calendar.",
      "**Discord bot, raids:** optional raids and member raid groups now post in the new #optional-raids channel. #raid-signups keeps the raids that count. If an officer flips Optional on a raid, its card moves with all the signups and nobody gets pinged again.",
    ],
    improved: [
      "**Addon 0.14.0, raid groups:** drag players between groups, save group layouts by name and load them in Planned, and invite all sign-ups with one button. Missing raid buffs show in red, and every delete asks you to confirm first.",
      "**Discord bot, addon help:** the bot now knows how Raid Tools and boss plans work in the addon. Ask it how a plan from #raid-strategies gets into the game, or how Send to the raid, the pull check, raid groups and invites work.",
    ],
    fixed: [
      "**Addon 0.14.0:** the calendar list hides events that ended, and an old raid result leaves the banner after one day.",
      "**Addon 0.14.0:** you can remove a cancelled, expired or completed request from My requests in Work Orders.",
      "**Addon, Tiger app 0.8.0:** the app updates itself and brings the loot lists into the game. It never puts an older addon over a newer one.",
    ],
  },
  {
    version: "2.31.0",
    date: "2026-12-08",
    fixed: [
      "**Discord bot, roster:** character names now follow what your addon sees in game, so the Armory links on the team page land right. Fancy letters and wrong case fix themselves, and so does a name when the addon saw only one character it could be.",
    ],
  },
  {
    version: "2.30.1",
    date: "2026-12-08",
    fixed: [
      "**Addon 0.13.1, Raid Tools:** after the demo, the Healers view no longer shows the demo's made-up cooldowns.",
    ],
  },
  {
    version: "2.30.0",
    date: "2026-12-08",
    added: [
      "**Addon, hub:** a **Configure** button in the header opens settings, and settings are now split into tabs. You can also drag the hub taller or shorter, and it keeps your size.",
      "**Addon, Fight Recap:** **Preview sample recap** shows a sample recap, so you can see the new look before a real pull.",
    ],
    improved: [
      "**Addon:** edit mode labels stay above the frames, so the content stays clear.",
      "**Addon:** Lead bar menus close when you click outside or press Escape. The Timer menu stays aligned with the bar.",
      "**Addon:** the hub uses one accent color, and Recap filters are easier to tell apart from page tabs.",
      "**Addon:** group moves, Recap details, Events, and Work Orders are easier to read.",
      "**Addon:** bigger page titles and a cleaner layout across the hub, so each page is easier to find your way around.",
      "**Addon:** an old notice no longer shows behind the New event form.",
      "**Addon, hub:** the sidebar shows how much memory and CPU the addon uses.",
      "**Addon, Fight Recap:** cleaner layout with a one-line verdict at the top, role icons on the timeline, boss health and fast/slow death pace on every early death, light red and green hit trails, and named ready defensives and potions on death.",
      "**Addon, Fight Recap:** `Interrupts` (now including missed casts) and `Dispels` (with dispel delay) are separate rows, and **Healer** and **Tank** views now surface role-specific diagnostics (mana potions and runes, cooldown overlap, heal gaps, tank crits and crushing blows, and parry haste).",
    ],
  },
  {
    version: "2.29.0",
    date: "2026-12-08",
    improved: [
      "**Website:** the team and events pages are easier to use on a phone.",
      "**Website:** the addon page shows every screenshot, and you can click one to see it full size.",
    ],
  },
  {
    version: "2.28.1",
    date: "2026-12-08",
    fixed: [
      "**Discord bot, raids:** every official raid signup card now goes to #raid-signups, from the site, the addon or a chat with me. A raid card that is up in #raid moves there with the same signups and does not ping again.",
      "**Addon, Events:** the form for a new raid says that the signup card posts in #raid-signups.",
    ],
  },
  {
    version: "2.28.0",
    date: "2026-12-08",
    added: [
      "**Discord bot, runs:** ask the bot to change a run into another kind on the same card, for example your dungeon run into a 10-player group with 2 tanks, 2 healers and 6 DPS. Everyone stays signed up. If a place shrinks, the latest signups wait. If it grows, waiting people move up.",
      "**Discord bot, runs:** any member can post a raid group of 10 to 40 players. It posts in #lfg as a **Member raid group**. It is not an official guild raid, so it never counts for the raid schedule, attendance or loot. Officers can make a raid official or a member group.",
    ],
    improved: [
      "**Addon, Raid Tools:** a member raid group is no longer the raid that Raid Tools plans by default. You can still pick it.",
    ],
  },
  {
    version: "2.27.2",
    date: "2026-12-08",
    improved: [
      "**Discord bot, long requests:** when a request takes more than 30 seconds, the progress message now says what the bot is doing right now, like reading the raid signups, pricing a craft or looking up a guildmate. It no longer says only that it used a tool.",
    ],
  },
  {
    version: "2.27.1",
    date: "2026-12-07",
    fixed: [
      "**Discord bot, formatting:** replies no longer use Markdown tables that Discord cannot render. Comparisons now use clean bullet lists or compact code blocks.",
      "**Discord bot, roster:** non-raiding **Member**-rank guildmates are no longer suggested for raid roles or fills unless they are signed up or specifically asked about.",
    ],
  },
  {
    version: "2.27.0",
    date: "2026-12-07",
    added: [
      "**Discord bot, auction house:** `/ah` shows what an item costs on the Forever auction house (US Horde). Pick **Craft cost** to price every reagent of a craft, see the total, and compare it with buying the finished item. Prices update every hour.",
      "**Discord bot, chat:** ask me in chat what an item sells for, how the price moved this week, or whether a craft is cheaper to make or to buy. I show the age of the prices, and I say when something has no listing instead of guessing.",
    ],
  },
  {
    version: "2.26.0",
    date: "2026-12-07",
    added: [
      "**Addon, Groups:** the new **Planned** tab shows your 8 raid groups from the guild sign-ups, with the party buffs of each group, before you move anyone. Click players to change the plan. Your changes stay on your PC, and **Reset plan** brings the sign-up plan back.",
      "**Addon, Groups:** on **Now**, a player who is not in the planned group shows `> N` and an accent border. **Apply layout** moves everyone in one click (not in combat). **Invite confirmed** invites the confirmed sign-ups who are not in the raid yet.",
    ],
  },
  {
    version: "2.25.0",
    date: "2026-12-07",
    added: [
      "**Addon, Recap:** with the combat log on, the uploader app can write a full log of your pulls. Click **Reload for full log** (not in combat). Each early death then shows its killer and last hits, and the pull adds damage taken, heaviest hits, stops, healing, damage and cooldowns.",
    ],
  },
  {
    version: "2.24.0",
    date: "2026-12-07",
    added: [
      "**Addon, Raid Tools:** after a pull, a raid lead sees a short notice with the result and the first death. Click it to open the Recap at that pull. It waits for the end of the fight and never opens the window by itself. Turn it on or off with `/qm lastpull on` or `/qm lastpull off`.",
      "**Addon, Recap:** the details of each pull start with a few facts: the first death, many deaths in a short time, the boss on a player who is not a tank, low healer mana, cooldowns not used, the pull check, and the time to enrage. The **Last pull** card shows the first two.",
      "**Addon, Recap:** the details have a fixed header with the result and a time strip with a mark for each death, phase and battle res. The list of pulls has a header for each day, a **Tonight** and **All saved** choice, and a thin bar for how far the raid got.",
      "**Addon, Recap:** on the **Bosses** tab, click a boss to see one bar for each wipe, oldest on the left, and the first deaths of that boss.",
    ],
  },
  {
    version: "2.23.0",
    date: "2026-12-07",
    added: [
      "**Discord bot, loot:** Onyx and Amber can raid at the same time, and each raid keeps its own loot, claims and awards. Both crews share the same three loot lists. If you change crews, your record comes with you.",
      "**Discord bot, loot:** when the Guild Master starts a season, the bot prints the opening order of all three lists and a short explainer. `/officer loot season` with the show option prints an order again later.",
      "**Discord bot, loot:** an officer can assign a Legendary to one crew or to the whole guild. The list now says which.",
      "**Discord bot, loot:** an upload that fits two raids waits for an officer. `/officer addon held` lists these events by uploader, and with a raid it puts the events from the time of that raid in that raid. With two uploaders, name one with the uploader option.",
      "**Discord bot, crews:** if you add, switch or remove the Onyx or Amber role by hand in Discord, the bot now follows within a few minutes and updates the crew. `/officer members crew` still works too.",
    ],
    improved: [
      "**Addon, officers:** when two raids run together, the uploader picks the raid that matches your Onyx or Amber role. The addon is now 0.12.4, and the uploader is 0.7.1.",
    ],
  },
  {
    version: "2.22.0",
    date: "2026-12-07",
    added: [
      "**Discord bot, raid logs:** `/raid log` now has a menu of the pulls. Pick a pull to see a card with deaths, damage taken, interrupts and dispels. Buttons show Deaths, Damage taken and Buffs, and step to the next or last pull. No fight number to type. Only you see it.",
    ],
    improved: [
      "**Discord bot, raid logs:** the summary now shows each boss with the boss health at every pull, for example `#3 64% · #4 52% · #5 31%`.",
      "**Discord bot, raid review:** the log part of the review draft now explains the wipes of the two bosses that wiped most: first deaths, top causes and top damage. It names no player.",
    ],
  },
  {
    version: "2.20.1",
    date: "2026-12-06",
    fixed: [
      "**Addon, guide:** `/qm guide` now opens the Guide when the Events or Work Orders page is open. Before, that page stayed on screen and the Guide did not show. The addon is now 0.12.1.",
      "**Discord bot, preparation:** when a raider who is not the Raid Lead tries to give a boss duty, the bot now says that only the Raid Lead or the GM can do it. Before, it said that the member was not signed up.",
      "**Discord bot, loot:** an officer needs the loot duty to record loot. The bot now checks the duty in the same strict way as every other duty.",
      "**Discord bot, characters:** a new character now keeps its class and spec in the same form as an updated one.",
      "**Events app, Discord:** when you have no guild membership, or the Discord view is not on yet, the app now tells you that. Before, it always said that Discord could not connect.",
    ],
  },
  {
    version: "2.20.0",
    date: "2026-12-06",
    improved: [
      "**Addon, events:** a change now shows after one reload. Before, you had to reload two times. The Tiger app reads the result and sends it to the game by itself, normally in a few seconds.",
      "**Addon, events:** after the reload, the Events page opens again on the same event. The page tells you what happens: it is sending your change, it waits for combat to end, or the Tiger app has not answered. In that last case, select **Check again**.",
      "**Addon, installer:** the installer looks for a new change every second. Before, it looked every five seconds. It updates itself to 0.7.0, and the addon is now 0.12.0.",
      "**Addon, installer:** after this update, restart the game one time. The installer adds six small helper add-ons that the game finds only when it starts. Until you restart, type `/reload` to see the result of a change.",
    ],
  },
  {
    version: "2.19.1",
    date: "2026-12-06",
    fixed: [
      "**Website, addon page:** if the page was open during a release, its download buttons now give you the new file. Before, the download failed with *No file*.",
      "**Addon, installer:** after the installer starts, the guild events show in the game within a minute. Before, they could take up to 15 minutes. The installer updates itself to 0.6.1.",
      "**Addon, events:** names in fancy letters, such as 𝔞𝔩𝔡𝔢𝔯, now show as plain letters in the game. Emoji and symbols are left out. Before, the game showed a box for each of these characters.",
      "**Website, addon page:** the guides now say `/qm` to open the addon. Other addons, such as TinyTip, also use `/tt`, so `/tt` can open the wrong window. `/qm` and `/tigerteam` always open the Tiger Team addon.",
    ],
  },
  {
    version: "2.19.0",
    date: "2026-12-06",
    added: [
      "**Addon, events:** the addon has a new **Events** page for every member. It shows the upcoming raids, dungeon runs, battleground runs and guild events as a month calendar or as a list. Each event shows its roster by role, with class colors, and its waiting list.",
      "**Addon, events:** you can sign up, change your role, withdraw, or say that you are away for the day of an event, all in the game. You can also post an `/away` notice. Officers can make, change, move and cancel events. Members can make dungeon and battleground runs and change their own runs.",
      "**Addon, events:** the game follows the same rules as Discord and the website. The same people can make and change events, full roles use the waiting list, and signups close at the same time. The Discord card and the website change at once, as when you press a button in Discord.",
      "**Addon, events:** after a change, the game reloads once so that the Tiger app can send it. In combat it waits until the fight is over. Run the installer again to get this version.",
      "**Website:** the addon part of the home page and the addon page have a new **Events** tab with pictures. The Guild events page says that you can also sign up in the game.",
    ],
  },
  {
    version: "2.18.1",
    date: "2026-12-06",
    fixed: [
      "**Discord bot, signup cards:** names on the waiting list now show their class icon, like the names above them. Open cards update by themselves.",
    ],
  },
  {
    version: "2.18.0",
    date: "2026-12-06",
    added: [
      "**Discord bot, raid logs:** `/raid log` shows what Warcraft Logs recorded for a raid night: kills, wipes, deaths, damage, healing, one player's night, and a comparison with last week. Ask the bot the same in chat, for example *how did the raid go last night?*",
      "**Discord bot, raid review:** if a report is linked to the raid, the review draft has a short part from the logs: kills, wipes, the most common deaths and the damage taken. Raid leads still approve the draft.",
      "**Discord bot, officers:** after a raid the bot links the guild report by itself. If two reports fit, it asks the officers. Officers can link or replace a report with `/officer raid log` or in chat.",
    ],
  },
  {
    version: "2.17.1",
    date: "2026-12-06",
    improved: [
      "**Discord bot, signup cards:** the waiting list now shows each name with the class icon and signup number, under its role, such as **DPS waiting (5)**. Before, the card showed only the count. Open cards update by themselves.",
    ],
  },
  {
    version: "2.17.0",
    date: "2026-12-06",
    added: [
      "**Addon, specs:** the addon now reads the class and the talent points of the character you play, both specs if you have dual spec. It sends them by itself through the installer, for your main and your alts, each time you log in on them. Run the installer again to get this version.",
      "**Discord bot, `/me`:** `/me` shows the specs that the addon read under each character, for example *Holy 31/0/20 (active) · Retribution 0/11/40*. If your active spec is not the spec you set, it says so. Your main spec for loot stays the one you set with `/me`. The addon never changes it.",
      "**Website, team page:** the team table shows the specs that the addon read under each class.",
      "**Discord bot, ask it:** ask the bot which specs a member plays. It tells you when the active spec is not the spec they set with `/me`.",
    ],
  },
  {
    version: "2.16.0",
    date: "2026-12-06",
    improved: [
      "**Discord bot, signup cards:** new look. Each role shows its places, such as **Tank (6/8)**, and DPS shows as **Melee** and **Ranged**. Each line shows the class icon, the signup number and the name, in the order of the signups.",
      "**Discord bot, signup cards:** a raid card now shows every name, not only the first ten. Open cards update to the new look by themselves.",
    ],
  },
  {
    version: "2.15.1",
    date: "2026-12-06",
    fixed: [
      "**Discord bot, find members:** the bot now finds a member whose Discord name uses fancy letters, such as 𝔞𝔩𝔡𝔢𝔯. Ask it for *alder* in plain letters and it finds them. Before, it found no one.",
    ],
  },
  {
    version: "2.15.0",
    date: "2026-12-06",
    added: [
      "**Discord bot, crews:** the guild has two crews now, **Onyx** and **Amber**. Officers pick the crew of a member with `/officer members crew`, or ask the bot in chat. Members get the matching crew role in Discord.",
      "**Discord bot, ask it:** ask the bot which crew a member is in, or how many members each crew has.",
    ],
    improved: [
      "**Discord bot, roles:** new icons for the class roles, the class emoji, and the Officer, Raider, Member, Onyx and Amber roles.",
      "**Discord bot, #welcome:** the board now shows both crews and their seats, and how many members are still being placed. It also names the roles the crews look for. Until the crews are set, it lists every raider by role and links to the full roster.",
      "**Discord bot, #welcome:** when many members are in a crew, the board shows fewer class icons in a row and ends the row with +N. The counts stay true, and the board always fits in one message.",
      "**Website, application:** the Tiger Team addon is now a must for members. The review step of the application says so, and an applicant must agree to install it and use it in every raid before they can send the application. Officers see this on the application card.",
    ],
  },
  {
    version: "2.14.3",
    date: "2026-12-05",
    improved: [
      "**Addon, uploader and installer:** they now show the name Tiger Team. The startup entries and the update shortcut use the new name, and the old ones are renamed on PCs that have them.",
      "**Addon:** the update messages, the update popup and the guide now say Tiger Team addon, not Quartermaster. The update shortcut is now called *Update Tiger Team addon*. The minimap button shows TT, and the hints use `/tt` (`/qm` still works).",
    ],
  },
  {
    version: "2.14.2",
    date: "2026-12-05",
    fixed: [
      "**Discord bot, channel posts:** an officer can now ask for a post from an officer channel, such as #logistics, with the words of that chat. Before, the bot refused it as private. You still see the preview and press Post. Words from officer reads, applications and member data still stop a post.",
    ],
  },
  {
    version: "2.14.1",
    date: "2026-12-05",
    fixed: [
      "**Discord bot, channel posts:** a post that you ask for from a channel that every member can read can now use what was said in that channel, such as herb counts for a call-out. Before, the bot refused it as private. Words from officer reads, applications and DMs still stop a post.",
    ],
  },
  {
    version: "2.14.0",
    date: "2026-12-05",
    improved: [
      "**Addon, Pull check:** the table now shows one column for each buff and consumable, with the icon when a player has it and a gap when the player misses it. It also shows a count of missing players for each column and the most missing item, with who can give it when it is a buff.",
      "**Addon, Overview:** Raid readiness now counts each missing buff, most missing first, in place of a long list of names.",
    ],
  },
  {
    version: "2.13.0",
    date: "2026-12-05",
    added: [
      "**Website and Discord bot, Raid Tools guide:** tigerteam.gg/addon has a Raid Tools tab with screenshots, and the bot pins a guide in #raid. It shows how boss plans go from #raid-strategies to the game, and how to turn off each part.",
    ],
    improved: [
      "**Addon, Checks:** the addon check marks an old strategy copy or a part that is off. All check tabs show the same table when they are empty. Pull check counts down while it runs, and it opens first for raid leads.",
      "**Addon, Raid Tools:** Groups shows missing raid buffs first, with a count. My gear lists the most urgent fix first. Recap says **Best wipe**. Settings says why an option is not available.",
    ],
  },
  {
    version: "2.12.0",
    date: "2026-12-05",
    added: [
      "**Addon, Raid Tools:** open Strategy to read the confirmed boss plan in game. A raid lead can show the plan to everyone. Your lines are easy to find.",
      "**Addon, Lead bar and timers:** raid leads get one bar for the boss, phase, pull countdown, break timers, ready check and markers. Everyone sees the same timers and a fight clock.",
      "**Addon, Checks:** a pull check (buffs, flasks, resistances, repairs), a gear check with missing enchants for each slot, **My gear** for your own items, and an addon version check.",
      "**Addon, Cooldown bars and reminders:** see battle res, soulstones and big cooldowns of the raid, and get a reminder a few seconds before your own cooldown.",
      "**Addon, Groups and Recap:** raid leads move players between groups with two clicks and invite by name. **Recap** keeps each pull, kill, wipe and death of the night. It also shows boss health at the wipe, phase times, who was not ready, healer mana, aggro losses and cooldowns used.",
      "**Addon:** each Raid Tools part has its own switch in Settings, so you keep only what you use.",
      "**Addon, Strategy edit:** a raid lead or assistant can press **Edit** in Strategy during a raid and change the plan as text. The whole raid sees the new text at once, marked as not confirmed. The bot then makes a new draft in #raid-strategies, and a raid lead presses **Confirm** to make it live.",
      "**Addon, Groups buffs:** see which raid and party buffs are up, and who can give a missing one.",
      "**Addon, Recap enrage:** write `Enrage 10:00` in a boss strategy, and Recap shows the time left before the enrage on a kill.",
    ],
    improved: [
      "**Addon, look:** tabs and lists use the same orange mark as the side menu, so green now means only ready or on. Overview cards are larger, the hub window hides the world behind it, and empty groups are dim.",
    ],
  },
  {
    version: "2.11.0",
    date: "2026-12-05",
    added: [
      "**Discord bot, #raid-strategies:** raid leads can plan a boss with the bot. Talk it over in a post, then mention the bot: *Write up the plan for Kael'thas.* It posts phase notes, cooldowns and a pull check. A raid lead presses **Confirm** to go live for that night, **Edit** or **Discard**.",
    ],
  },
  {
    version: "2.10.1",
    date: "2026-12-05",
    fixed: [
      "**Addon, Work Orders:** linking is automatic. The addon no longer asks for a code, and a request made before the link finishes is sent by itself.",
    ],
  },
  {
    version: "2.10.0",
    date: "2026-12-05",
    added: [
      "**Website, application:** the form asks if you are okay with being moved between our two raid teams, even if it splits you from friends. Officers see the answer at the top of the application card.",
    ],
  },
  {
    version: "2.9.2",
    date: "2026-12-04",
    added: [
      "**Discord bot, #professions:** a pinned guide shows how Professions and Work Orders work, with screenshots. It also shows how to ask for a craft from Discord: `/craft order`, or ask the bot in a channel or a DM.",
    ],
    improved: [
      "**Website, addon:** the download page shows screenshots of Loot, Professions, and Work Orders.",
    ],
    fixed: [
      "**Addon, Work Orders:** the order form now says that Place order reloads your UI to send it, not that you must reload by hand.",
    ],
  },
  {
    version: "2.9.1",
    date: "2026-12-04",
    improved: [
      "**Website, addon:** the download page now shows how to use Loot, Professions, and Work Orders, with the download at the top.",
      "**Addon, Work Orders:** claims and other changes show on guild members' boards in game within seconds, and each action reloads the UI by itself (it waits for the end of combat, a raid, or a dungeon).",
      "**Addon, Work Orders:** a clearer request card, Work Orders under Professions in the sidebar, and manual linking moved to Settings › Advanced (`/tt advanced`).",
    ],
    fixed: [
      '**Addon, Work Orders:** a new request shows its recipe name, a cancelled order no longer shows time left, and "Link account" shows only when you are not linked.',
    ],
  },
  {
    version: "2.9.0",
    date: "2026-12-02",
    added: [
      "**Addon, Tiger Team hub:** the main window now has a left sidebar for Loot, Professions, Settings, Guide, and Records when officer data is present. Run `/tt` or `/tigerteam` as well as `/qm`.",
    ],
    improved: [
      "**Addon, Professions:** master-detail browser with deduplicated recipes, item icons and tooltips, searchable Profession, Category, and Sort dropdowns, an Online filter, and a detail pane showing crafters or all professions per character.",
    ],
  },
  {
    version: "2.8.1",
    date: "2026-12-02",
    fixed: [
      "**Website, addon install:** choose **Download the addon ZIP** to install by hand if Windows Defender blocks the installer.",
      "**Addon, installer:** the Windows installer now uses standard Windows shortcuts for updates and startup at sign-in.",
      "**Addon, Forever professions and loot master:** profession scanning, guild roster matching, and Master Looter detection now work on the live WoW Forever client, and the main window shows the version number in the lower-left corner without the always-on raider footer.",
    ],
  },
  {
    version: "2.8.0",
    date: "2026-12-02",
    added: [
      "**Addon, guild crafts:** open any profession window to scan your skill level and learned recipes automatically. Open **Crafts** or run `/qm crafts` to search who in the guild can craft an item or recipe.",
      "**Discord bot, guild crafts:** ask the bot who has a profession or recipe, such as *who can craft Lionheart Helm* or *who has Enchanting*. Results come from shared in-game scans, separate from profession plans.",
      "**Addon, background sync:** the raider installer watches saved profession scans in the background, syncs only changes, and keeps your addon and guild craft list current. Existing users should open **Update Tiger Quartermaster** once to update it and once again to start background sync.",
      "**Addon, settings and rehearsal:** open **Settings** or run `/qm settings` to manage auto-open, auto-close, the minimap button, and craft sharing. Loot masters can run `/qm test` for a live dry run or `/qm practice` for session-only practice drops without affecting guild records.",
    ],
  },
  {
    version: "2.7.0",
    date: "2026-11-21",
    added: [
      "**Addon, updates:** after your first install, the installer adds a shortcut, **Update Tiger Quartermaster**. Double-click it to update the addon with no browser and no login. It keeps a small key on your PC. The privacy section of the guide tells how to remove it.",
      "**Addon, updates:** when a newer addon is out, the game shows a one-time popup with update steps. It waits until combat and loot windows finish.",
    ],
  },
  {
    version: "2.6.0",
    date: "2026-11-21",
    improved: [
      "**Addon, guide:** the in-game `/qm guide` panel and `/loot guide` are shorter and easier to scan, with orange headings, bullet lists, and a one-line summary. Raiders see only the tabs they need.",
    ],
  },
  {
    version: "2.5.1",
    date: "2026-11-21",
    fixed: [
      "**Website, addon install:** **Install on this PC** and **Link this PC** now look like buttons. Before, they looked like plain text.",
    ],
  },
  {
    version: "2.5.0",
    date: "2026-11-21",
    revision: 2,
    added: [
      "**Discord bot, joins the chat:** now and then the bot joins a conversation with one short reply, without a mention. It does this rarely: at most once in **10 minutes** in a channel. For guild questions, such as raid times, mention it as before.",
    ],
    fixed: [
      "**Website, addon install:** on the addon page, **Install on this PC** no longer asks you to reload the page and try again. **Link this PC** and the prized loot page work again too.",
      "**Website, sign-in:** a sign-in that fails or is cancelled now shows a page with a **Sign in again** link, not an error.",
      "**Events app, sign-in:** you get more time to accept the Discord sign-in.",
      "**Website, Google Calendar:** if the calendar link fails, you go back to the events page with a message, not an error.",
    ],
  },
  {
    version: "2.4.0",
    date: "2026-11-19",
    added: [
      "**Loot addon for every raider, in testing:** get it at https://tigerteam.gg/addon with your Discord login, then click **Install on this PC**. You type nothing.",
      "**Claim loot in the raid:** when a boss drops an item you can use, click **Need**, **Offspec** or **Pass** within **30 seconds**. No answer counts as **Pass**. The loot master's addon picks each winner by the published rule; the bot checks it.",
      "**Disconnects:** you lose no loot. Your click counts, and the item is yours when you are back.",
      "**Loot master:** any officer can stand in. The addon runs all live loot. Discord keeps the records and answers questions.",
      "**Loot summary:** after an addon raid, the bot posts a short list of where each item went.",
      "**Loot incidents:** officers record a wrong delivery or correction with `/officer loot incident`, picking the award from a list. It changes nobody's credit or turn. See yours with `/loot incidents`.",
      "**Bench:** officers mark it with `/officer raid bench`. Bench time counts from the planned start toward the 60 minutes of a credited raid. A minute in both counts once.",
      "**New drops and Legendary items:** a new drop counts as ordinary (`/loot prized` shows the list). Officers can assign a Legendary to one member before a raid, with no credit change. Any other Legendary is prized.",
      "**Loot guide:** `/qm guide` in the addon, `/loot guide` in Discord. It also covers addon updates and the data it sends.",
      "**New loot season:** `/officer loot season` opens it. Turns carry over and nobody draws again.",
    ],
    improved: [
      "**Main spec and role:** set them with `/me character set` before the raid. They lock from 30 minutes before the start until the loot is settled, so every claim uses the same spec and role.",
    ],
    removed: [
      "**Gear plans:** `/loot gear` is gone. You claim each item in the raid.",
    ],
  },
  {
    version: "2.3.0",
    date: "2026-11-19",
    added: [
      "**Post a raid's signups later:** officers can ask the bot to set up a raid now and post its signups at a time they choose, such as *post the signups December 3rd at noon*. Until then the raid shows to officers as held. Members see it, and can sign up, when its card is posted.",
      "**Held raids stay private:** a held raid shows only in the officers channel and in direct messages with an officer. Officers can change its post time, or post it now.",
      "**Check signup card:** if the bot cannot confirm a signup card, it posts no second one. It asks the officers in their channel, with two buttons: *Repost card* and *Card is in #raid*.",
    ],
  },
  {
    version: "2.2.0",
    date: "2026-11-15",
    added: [
      "**Raids in the events app:** officers post 10, 20 or 40 player raids in the events app, with tank, healer and DPS places. Everyone signs up there, and the raid goes to #raid.",
      "**Weekly raids:** a raid can repeat each week at the same time. Officers can cancel one week, or stop the whole series when new content replaces it.",
      "**Events from chat:** ask the bot to join or leave any run or event, pick your role, or change, move or cancel a run you organize. Officers can also ask it to post raids and guild events.",
    ],
    improved: [
      "**Raid sign-ups, roster, attendance and loot** now all use the raid in the events app. Raids that were already planned, and their sign-ups, moved over.",
      "**Daily news write-up:** the write-up can be as long as the news needs. If it is not ready at 6 pm, the bot keeps trying until 6:30 pm before it posts the plain headline list.",
    ],
    removed: [
      "**Daily GIF in #barrens:** the bot no longer posts a daily meme. GIFs in chat answers stay.",
    ],
  },
  {
    version: "2.1.0",
    date: "2026-11-11",
    added: [
      "**Your runs:** the events app lists the runs you organize or joined at the top. Tap one to open it again. In the small window, your next run shows first.",
      "**New run alerts:** a new dungeon or battleground run pings everyone who is online in #lfg. Edits to the run do not ping again.",
    ],
    improved: [
      "**Run controls:** **Edit run** and **Cancel run** now show at the top of your run, not behind **Manage run**.",
      "**Your runs in the list:** runs you organize or joined have an **Organizer**, **Signed up** or **Waiting** tag.",
    ],
  },
  {
    version: "2.0.0",
    date: "2026-11-09",
    revision: 2,
    added: [
      "**Six commands** instead of eighteen: `/raid`, `/away`, `/me`, `/loot`, `/events` and `/officer`. They work in any channel, and only you see the reply. `/ask`, `/schedule`, `/profile` and `/battleground` are gone: just ask the bot.",
      "**Just ask:** anything a command does, you can also ask the bot in plain words. Sign up or drop out, file time off, add a character, set your main, update your gear plan, and more.",
      "**Runs:** make, edit or cancel a run by asking the bot. When a run moves, its thread gets a notice with the new time.",
      "**Forever news:** one thread a day, urgent news right away, and a summary at **6 pm Central**. Class news pings your class. Press the button on the summary to join the **Forever News** role and get pinged for it.",
      '**Polls and reminders:** ask the bot to start a poll, or try *"remind me Sunday at 7 to bring flasks"*.',
      "**Files and sheets:** the bot reads `.txt` files, spreadsheets and public Google Sheets, and asks which tab you mean.",
      "**Signup heads-up:** if you have not replied to the next raid, the bot sends you a DM the day before the signup cutoff, with **In** and **Out** buttons.",
      "**Officers:** ask for application counts (never names), and do officer actions by asking the bot.",
    ],
    improved: [
      "**Friendlier bot:** it is warmer in chat and does not reuse the same few reactions.",
    ],
  },
  {
    version: "1.8.0",
    date: "2026-11-09",
    added: [
      "Officers can ask the bot for the vacation and time-off list. It shows who filed /away, for which dates, and why.",
    ],
  },
  {
    version: "1.7.0",
    date: "2026-11-08",
    added: [
      "Ask the bot to move a dungeon run, battleground run or event to a new day or time. The person who posted the run or an officer can move it, and the signup card and reminder follow the new time.",
      "Ask the bot about upcoming dungeon runs, battleground runs and events, not only raids.",
    ],
    improved: [
      "Times on run cards, reminders and bot answers now show in your own time zone, with the organizer's time and time zone beside them.",
    ],
  },
  {
    version: "1.6.0",
    date: "2026-10-29",
    added: [
      "Ask the bot to change the spec of your own character. It checks that the spec fits the class and asks you to choose tank or melee for a feral druid.",
    ],
    improved: [
      "When the bot looks up a guild member, it now shows the class, spec and role of each of their characters.",
    ],
  },
  {
    version: "1.5.0",
    date: "2026-10-29",
    improved: [
      "The bot can now keep receiving mentions, replies and direct messages through a backup connection when its usual connection is offline.",
    ],
  },
  {
    version: "1.4.0",
    date: "2026-10-29",
    improved: [
      "Answers can now continue with a simpler backup helper when the bot's main answer connection fails. Backup answers can be shorter.",
    ],
  },
  {
    version: "1.3.0",
    date: "2026-10-29",
    added: [
      "The patch notes channel now also shows Forever news from Icy Veins and patch note updates from ForeverChanges.",
    ],
  },
  {
    version: "1.2.1",
    date: "2026-10-28",
    fixed: [
      "Roster answers now include officers and the GM in the raid roster count.",
    ],
  },
  {
    version: "1.2.0",
    date: "2026-10-28",
    improved: [
      "Command help now lists the exact options and choices for each bot command.",
      "Roster answers now give the full count of active members with the Raider rank.",
    ],
    fixed: [
      "Roster answers no longer claim six fixed reserve openings or treat the old 20-seat plan as the current roster.",
      "The /ready boss picker now handles the required boss choice correctly.",
    ],
  },
  {
    version: "1.1.0",
    date: "2026-10-27",
    added: [
      "Ask the bot to read or change your own profession plan. It keeps answers you did not change and asks for missing choices before it saves.",
    ],
    fixed: [
      "Mentions of the Tiger Team bot role now reach the bot, just like mentions of its user account.",
    ],
  },
  {
    version: "1.0.0",
    date: "2026-10-26",
    added: [
      "Talk to the bot in plain words. Mention it in any channel, or send it a DM, and it answers like a guildmate, not a menu.",
      "The bot knows the guild: raid times, the roster, your characters, and what happened in recent raids.",
      "Officers can ask the bot to make Discord changes, such as making, renaming, or removing a channel, or pinning a message. Every change shows in #bot-log and can be undone.",
    ],
    improved: [
      "Macro help: ask for a macro and you get one that you can copy and use. If the spell check is down, you still get the macro with a short note.",
      'Quick answers arrive as one message. You only see "Still working on it" when a task takes longer than 30 seconds.',
    ],
    fixed: [
      'Simple questions such as "what time is raid?" no longer get the reply "Which page do you want to change?".',
      "Answers no longer drop spell names by mistake.",
    ],
  },
];

const SECTIONS = [
  ["New", "added"],
  ["Improved", "improved"],
  ["Fixed", "fixed"],
  ["Removed", "removed"],
] as const;

const releaseDate = new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeZone: "UTC" });

export function releaseTitle(release: Release): string {
  if (release.product === "addon") return `Tiger Team addon ${release.version}`;

  return release.product === "both"
    ? `Tiger Team bot ${release.version} and addon ${release.addon}`
    : `Tiger Team bot ${release.version}`;
}

export function releaseMessage(release: Release): DiscordMessagePayload {
  const sections = SECTIONS.flatMap(([title, field]) => {
    const lines = release[field] ?? [];

    return lines.length > 0
      ? [`**${title}**\n${lines.map((line) => `• ${line}`).join("\n")}`]
      : [];
  });

  return {
    content: `## ${releaseTitle(release)}\n-# ${releaseDate.format(new Date(release.date))}\n\n${sections.join("\n\n")}`,
    allowed_mentions: { parse: [] },
  };
}

export const BOT_VERSION = RELEASES.map(botVersionOf).find((version) => version !== undefined) ?? "";

export const ADDON_VERSION = RELEASES.map(addonVersionOf).find((version) => version !== undefined) ?? "";
