export interface AddonShot {
  readonly file: string;
  readonly width: number;
  readonly height: number;
  readonly alt: string;
  readonly caption: string;
  readonly ready: boolean;
  readonly fullWidth?: number;
}

export interface AddonFeature {
  readonly id: string;
  readonly label: string;
  readonly intro: string;
  readonly steps: readonly string[];
  readonly privacy: string;
  readonly note?: string;
  readonly shots: readonly AddonShot[];
}

export interface AddonPrivacyRow {
  readonly data: string;
  readonly source: string;
  readonly visibility: string;
  readonly control: string;
}

export const ADDON_FEATURES: readonly AddonFeature[] = [
  {
    id: "loot",
    label: "Loot",
    intro: "Settle every boss drop in 30 seconds with one click and zero chat spam. Published fairness rules pick the winner automatically, credit everyone who contested the drop, and keep the full season record searchable in game.",
    steps: [
      "When a boss corpse or chest opens, a claim window pops up for 30 seconds (closing early once every eligible online raider answers). Items your class can equip show Need, Offspec, and Pass, while unusable items auto-pass.",
      "Your choice travels by private addon whisper to the loot master and never appears in raid chat. Need beats Offspec, then highest credit wins, with saved Queue turns breaking ties. Season Legendaries open a dedicated 60-second list offer window with a two-step pass confirmation.",
      "Open Drops under Loot for Tonight's awards and Catalog, which merges the published prized list, class and spec BiS rankings, boss drop counts, and current guild owners. Officers and raid leads also run the five-step Closeout checklist, proxy claims, Records, and Take over loot handoff here.",
      "Open Standings to check your rank, credit, Queue turn, and prized qualification across Ordinary, Prized, and Offspec, read the plain-English How loot works card, or test credit shifts in Simulator.",
      "Open History to search every settled award and claim from the current season by player, item, or ledger.",
    ],
    privacy: "Claims travel over private in-game TQM2 whispers between raiders and the active loot master. Raider mode writes zero loot or attendance outbox files. Only the active loot master's addon queues raid snapshots, claims, awards, and trade deliveries for upload to Cloudflare D1.",
    shots: [
      { file: "loot-claim", width: 840, height: 436, alt: "The 30-second claim window with Need, Offspec, and Pass buttons for equippable boss drops and live countdown timer.", caption: "Blind 30-second claims out of chat.", ready: true },
      { file: "loot-master", width: 1200, height: 991, alt: "Loot Drops Tonight tab showing active boss drops, live Need, Offspec, and Pass claim counts, countdown timer, and proxy claim controls.", caption: "Live claim tracking and instant rule decisions.", ready: true, fullWidth: 1462 },
      { file: "loot-catalog", width: 1200, height: 991, alt: "Loot Drops Catalog tab showing prized badges, spec BiS tags, boss drop counts, and current guild owners.", caption: "Prized list, BiS rankings, and current guild owners.", ready: false, fullWidth: 2342 },
      { file: "loot-standings", width: 1200, height: 991, alt: "Loot Standings showing Ordinary, Prized, and Offspec rank cards, the How loot works rule summary, and member standings.", caption: "Transparent credit and Queue turns across all three ledgers.", ready: true, fullWidth: 1462 },
    ],
  },
  {
    id: "raid-tools",
    label: "Raid Tools",
    intro: "Bring your crew's Discord boss plan, personal duties, consumable market math, readiness checks, group buff coverage, cooldown bars, and combat-log pull analysis onto one quiet screen in game.",
    steps: [
      "Open Overview for the unified Raid, Tanks, Healers, Me, and Market tab strip. Role tabs track pull readiness, missing buffs, battle-res count, and the last pull, while Market checks tonight's boss consumables against your live Bags and synced Guild Bank stock, compares Auction House buyouts against repeatable craft cost (excluding daily and multi-day cooldown transmutes), and lists disenchant averages.",
      "Open Strategy for confirmed Discord boss plans by raid night with your character's lines and inline raid markers highlighted, paired with a movable floating Strategy HUD when the lead picks a boss. Leads can broadcast live edits in raid, and Duties gives one-click Mark ready and assignment macro copy.",
      "Open Checks for My readiness and My gear before the pull, or Summons for out-of-zone raiders and Warlock Soul Shard counts. Raid leads and assistants also run raid-wide Pull check, Gear check, and Addons audits.",
      "Open Groups to compare Now against the Planned roster, spot missing party buffs, and assign Shaman totems to a floating Totem Window. Officers and raid leads use Bench to track 60-minute standby credit, review 30-day standby rotation, and run one-click subgroup swaps.",
      "During encounters, raiders see synchronized Raid Timers and live Cooldown Bars while leads get a compact floating Lead Bar with pull countdowns and target markers. Three seconds after a pull ends, Recap hot-loads local combat logs to power Pulls, Bosses, three-beat wipe Autopsy, and your private last-five-seconds Survival trail.",
    ],
    privacy: "Confirmed strategies, duties, and Auction House snapshots arrive through the companion sync bundle, while live checks, timers, and totem plans use verified raid addon messages. Pull recaps, WoWCombatLog files, and personal Survival hit trails stay 100% local on your PC and are never uploaded.",
    note: "Every Raid Tools module has its own switch in Settings under Raid Tools. Only the raid lead and assistants see the Lead Bar, raid-wide checks, and group management controls.",
    shots: [
      { file: "raid-overview", width: 1200, height: 991, alt: "Raid Overview with the unified Raid, Tanks, Healers, Me, and Market tab strip, pull readiness, and consumable stock comparisons.", caption: "Overview and Market with live bag and Guild Bank stock.", ready: true, fullWidth: 1462 },
      { file: "raid-strategy", width: 1200, height: 991, alt: "Raid Strategy tab showing the confirmed Discord boss plan with personal assignments and raid markers highlighted.", caption: "Confirmed Discord boss plan with your lines marked.", ready: true, fullWidth: 1462 },
      { file: "raid-checks", width: 1200, height: 991, alt: "Raid Checks matrix showing pre-pull buff, flask, consumable, resistance, and gear readiness across the raid.", caption: "Pre-pull buff, consumable, gear, and summon checks.", ready: true, fullWidth: 1462 },
      { file: "raid-groups", width: 1200, height: 991, alt: "Raid Groups tab comparing live subgroups against the planned roster with party buff coverage, Totems, and Bench tabs.", caption: "Live vs planned groups, missing buffs, totems, and bench swaps.", ready: true, fullWidth: 1462 },
      { file: "raid-recap", width: 1200, height: 991, alt: "Raid Recap tab with combat-log pull timeline, wipe Autopsy turning points, and personal Survival breakdown.", caption: "Local combat-log pull recap, wipe Autopsy, and personal Survival.", ready: true, fullWidth: 1462 },
      { file: "raid-settings", width: 1200, height: 991, alt: "Settings Raid Tools tab with independent switches for every raid module and behavior.", caption: "Independent switches for every Raid Tools module.", ready: true, fullWidth: 1462 },
    ],
  },
  {
    id: "professions",
    label: "Professions & Bank",
    intro: "Search every learned recipe and crafter across the guild, online or offline, and check real WoW Forever Guild Bank vault stock alongside your own characters' bags and personal banks in one table.",
    steps: [
      "Open each profession window once on your Tiger Team characters so Quartermaster scans your learned recipes and skill rank.",
      "Open Professions under Guild (or type /qm professions) and use Browse, Recipes, and Crafters to search by item, profession, category, or guildmate, including offline crafters, then select Request order on any recipe.",
      "Switch to Bank and filter by All locations, Guild bank, Bags, or Personal bank. Officers and raid leads auto-scan every viewable WoW Forever Guild Bank vault tab whenever they open the vault in game (with a manual Sync vault button in the toolbar).",
      "Hover any Bank or reagent row to open its full item tooltip appended with every holding location across the Guild Bank, your active character, and your alts, plus a combined total.",
    ],
    privacy: "Craft recipe sharing is per-character opt-out under Settings, General (turning Share crafts with guild off queues a withdrawal while keeping local search). Guild Bank vault stock uploads only through an officer's linked uploader. Your personal bags and personal banks stay strictly local on your PC and are never uploaded or shared.",
    shots: [
      { file: "professions-bank", width: 1200, height: 991, alt: "Professions Bank tab combining synced Guild Bank vault stock with local bags and personal bank holdings and a full-holdings item tooltip.", caption: "Synced Guild Bank vault stock beside your local bags and banks.", ready: true, fullWidth: 1462 },
      { file: "professions-browse", width: 1200, height: 991, alt: "Professions Browse tab with search, shared recipe totals, and one card per profession showing online crafters.", caption: "Search every guild crafter, online or offline.", ready: true, fullWidth: 1462 },
      { file: "professions-recipe", width: 1200, height: 991, alt: "Professions Recipes view showing required reagents, guild crafters, and a Request order button.", caption: "Reagent breakdown, crafter list, and one-click Request order.", ready: true, fullWidth: 1462 },
    ],
  },
  {
    id: "work-orders",
    label: "Work Orders",
    intro: "Request any guild craft from game or Discord, claim active jobs for teammates, and let docked mailbox and trade verification panels prevent missing reagents or C.O.D. scams.",
    steps: [
      "Select Request order on any recipe in Professions (or run /craft order in Discord), set quantity from 1 to 20, specify whether you bring all, partial, or no materials, optionally pick one crafter, and add a short note.",
      "Crafters see a live count badge on Orders in the sidebar, claim jobs under Available, craft the item, and mark it Ready under My claims. Requesters track status under My requests and mark Complete after delivery.",
      "Open any mailbox in WoW to see the docked Guild order mail card. It flags any C.O.D. mail from a non-guild sender in red (naming the exact mail slot, sender, and gold demand) and gives one-click Fill in addressing for active orders while leaving the final Send click to you.",
      "Open a trade with your crafter or requester to see the docked Guild order check card verifying You give versus You get item counts before anyone accepts.",
    ],
    privacy: "Work orders sync privately through your bound account inbox in the companion app (with a manual copy-paste fallback in Settings, Advanced for ZIP-only installs). Running qm-installer forget revokes your key and clears the bound order inbox immediately.",
    shots: [
      { file: "work-orders-board", width: 1200, height: 991, alt: "Guild Orders board showing Available, My claims, and My requests tabs with reagent details for the selected order.", caption: "Live guild crafting board synced across WoW and Discord.", ready: true, fullWidth: 1462 },
      { file: "work-orders-request", width: 1200, height: 991, alt: "New work order form with quantity, materials policy, target crafter, and note fields.", caption: "Request a craft directly from any recipe.", ready: true, fullWidth: 1462 },
      { file: "work-orders-mail", width: 1200, height: 991, alt: "WoW MailFrame with Quartermaster's docked Guild order mail panel showing a red non-guild C.O.D. scam alert and one-click Fill in addressing.", caption: "Docked mailbox helper with non-guild C.O.D. scam warnings.", ready: false, fullWidth: 2342 },
    ],
  },
  {
    id: "events",
    label: "Events & Bounties",
    intro: "Sign up for raids, publish dungeon or battleground runs to #lfg, coordinate saved raid lockouts across alts, and form five-player bounty groups for pre-raid gear without leaving WoW.",
    steps: [
      "Open Events under Guild to view List and monthly Calendar schedules converted cleanly from guild Central time into your local time zone, with confirmed and waiting rosters in class colors.",
      "Select Join to sign up or switch roles, withdraw, mark Away days, or click New event to publish a dungeon or battleground run straight to Discord #lfg. Officers also post and manage official raids here, and sync reloads wait until combat and instances end.",
      "Switch to Lockouts to view the Who is free open-role matrix across Barrow Deeps, Onyxia, and Hyjal by Tank, Healer, and DPS counts above per-character raid save rows and reset countdowns.",
      "Switch to Bounties to add a dungeon or item goal. The guild service matches teammates chasing compatible drops into five-player group cards (1 tank, 1 healer, 3 DPS) with live online counts, open-seat Join buttons, and a one-click Invite run button.",
    ],
    privacy: "Instance lockouts are read only for confirmed Tiger Team characters. Lockout sharing is on by default for linked characters and can be turned off per character at any time in Settings, General under Share lockouts with guild, which immediately queues an empty withdrawal.",
    shots: [
      { file: "events-calendar", width: 1200, height: 991, alt: "Events Calendar month grid with List, Calendar, Lockouts, and Bounties tabs, raid nights, dungeon runs, and away days.", caption: "Full guild month in your local time zone.", ready: true, fullWidth: 1462 },
      { file: "events-list", width: 1200, height: 991, alt: "Events List view with an upcoming raid selected, class-colored role columns, and in-game signup controls.", caption: "Class-colored role rosters and in-game signups.", ready: true, fullWidth: 1462 },
      { file: "events-lockouts", width: 1200, height: 991, alt: "Events Lockouts tab showing the Who is free matrix across Barrow Deeps, Onyxia, and Hyjal above per-character reset rows.", caption: "Shared raid lockouts and open-role availability across alts.", ready: false, fullWidth: 2342 },
      { file: "events-bounties", width: 1200, height: 991, alt: "Events Bounties tab matching guildmates into a five-player dungeon card with online counts and an Invite run button.", caption: "Five-player dungeon bounty matching and one-click party invites.", ready: false, fullWidth: 2342 },
      { file: "events-new", width: 1200, height: 991, alt: "New event form for posting a dungeon or battleground run to Discord #lfg from inside WoW.", caption: "Publish dungeon and battleground runs straight to #lfg.", ready: true, fullWidth: 1462 },
    ],
  },
  {
    id: "profile-guild",
    label: "Profile & Directory",
    intro: "Check your confirmed main passport and private 28-day coaching trends under Me, look up every main and alt across Onyx and Amber under Guild, and read full structured Forever news articles in game.",
    steps: [
      "Open Profile under Me (or type /qm profile) for Character. If your active WoW talent spec differs from your registered raid spec, an orange sidebar dot and a one-click Use Spec button let you update it before the 30-minute pre-raid lock, alongside your six-raid prized attendance progress, missing-enchant item tooltips, and saved resistance gear sets.",
      "Switch to Coach inside Profile (or type /qm coach) to track your private 28-day boss improvement goals from Discord alongside a three-raid trend table of kills, deaths, parse, and active uptime.",
      "Open Directory under Guild (or type /qm directory) to search every confirmed main and linked alt across Onyx and Amber and see where the guild needs extra profession coverage.",
      "Switch to News inside Directory to read full 8,000-character WoW Forever patch notes and class updates formatted with headings and bullet lists. Articles mentioning your class carry a Your class chip, unread posts sort first above a collapsible Read archive, and the reader toolbar provides Prev, Next, Copy text, and Copy link.",
    ],
    privacy: "Character reads live equipped gear, talents, and saved resistance sets on Tiger Team characters, paired with personal attendance and Coach goals scoped to your member key. Which Forever news articles you have read stays strictly local on your PC.",
    shots: [
      { file: "profile-character", width: 1200, height: 991, alt: "Me Profile Character tab showing main spec check, six-raid prized attendance bar, missing-enchant item tooltip, and resistance sets.", caption: "Personal raid passport, prized progress, and missing-enchant tooltips.", ready: true, fullWidth: 1462 },
      { file: "profile-coach", width: 1200, height: 991, alt: "Me Profile Coach tab displaying private 28-day boss improvement goals and a three-raid trend table.", caption: "Private 28-day boss goals and three-raid trend tracking.", ready: false, fullWidth: 2342 },
      { file: "directory-roster", width: 1200, height: 991, alt: "Guild Directory tab mapping alts to confirmed mains across Onyx and Amber alongside profession coverage callouts.", caption: "Instant main-to-alt lookup across Onyx and Amber.", ready: false, fullWidth: 2342 },
      { file: "directory-news", width: 1200, height: 991, alt: "Guild Directory News feed showing unread Forever articles first with Your class chips above a collapsible Read archive.", caption: "Structured 8k WoW Forever news reader with class chips.", ready: true, fullWidth: 1462 },
    ],
  },
  {
    id: "flight-hud",
    label: "Flight & HUD",
    intro: "Know to the second when your wyvern lands, drop off at the next flight stop with one click, catch up on unread Forever news in a standalone reader while airborne, and customize every floating window in one place.",
    steps: [
      "Take any flight path outside combat and a movable Carved Stone Flight Timer bar opens automatically with Origin > Destination, a countdown clock, and a live faction mount progress badge.",
      "Built-in directed WoW Forever route durations pair with automatic Frequent Flier (+20% flight speed perk) detection, normalize full landings back to 1.0x base speed so learned route times stay accurate across characters, and persist active flights across mid-flight /reload.",
      "Click the compact 24x24 Land early icon button at the bottom-right of the Flight Timer bar to drop off at the next connected flight master without polluting saved route times, or click WoW News (N) at the bottom-left to open the movable standalone Forever news reader directly to your newest unread article.",
      "Control Show flight timer, Show Land early button, and Offer WoW news independently in Settings, General under Flight paths (when the timer bar is turned off, Offer WoW news falls back to a quiet one-time flight prompt when unread articles wait).",
      "Open Settings, Windows & HUD (or click the hover gear icon on any floating raid window) to move or lock frames, set Hub scale (80% to 140%) and Raid windows scale (80% to 160%), fade tracker backgrounds from 0% to 100% while keeping text and bars crisp, and choose shared HUD fonts and text outlines.",
    ],
    privacy: "Flight state, bar coordinates, learned base route durations, read-news state, and all Windows & HUD preferences come strictly from local WoW APIs and stay 100% local on your PC. They are never uploaded or shared.",
    shots: [
      { file: "flight-in-air", width: 1200, height: 991, alt: "In-flight WoW Forever view showing the Carved Stone Flight Timer bar with wyvern progress badge, WoW News (2), and compact Land early button above the standalone structured WoW News reader.", caption: "Live Flight Timer bar, Land early control, and standalone Forever news reader in the air.", ready: false, fullWidth: 2342 },
      { file: "flight-timer-land", width: 840, height: 320, alt: "Close-up of the movable Flight Timer bar showing the wyvern progress badge, unread WoW News count, and Land early tooltip.", caption: "Close-up of the mount progress badge, WoW News button, and 24x24 Land early icon.", ready: false },
      { file: "settings-windows-hud", width: 1200, height: 991, alt: "Settings Windows & HUD tab with frame lock controls, scale and background opacity sliders, HUD font picker, and text outline choices.", caption: "Unified scale, background opacity, font, and frame-lock controls.", ready: true, fullWidth: 1462 },
      { file: "settings-general-flight", width: 1200, height: 991, alt: "Settings General tab showing Loot and interface, Guild sharing opt-outs, and independent Flight paths switches.", caption: "Guild sharing opt-outs and independent Flight paths switches on one screen.", ready: true, fullWidth: 1462 },
    ],
  },
];

export const ADDON_PRIVACY_ROWS: readonly AddonPrivacyRow[] = [
  {
    data: "Personal bags and personal bank",
    source: "Live WoW container APIs",
    visibility: "Strictly local on your PC (local_inventory). Never uploaded to guild servers or visible to anyone else.",
    control: "Automatic for your guild characters; cleared by /qm reset.",
  },
  {
    data: "Flight timer, active flight, and learned route times",
    source: "Live WoW Taxi and C_Traits APIs",
    visibility: "Strictly local on your PC (flight_base_times, active_flight). Never uploaded.",
    control: "Toggle timer, Land early, and WoW News independently in Settings, General.",
  },
  {
    data: "Combat logs, pull recaps, and personal Survival trails",
    source: "Live unit polls and local WoWCombatLog*.txt",
    visibility: "Strictly local on your PC (RecapData.lua and TigerTeamRecapSlot1..20). Never uploaded.",
    control: "Toggle Fight recap or Auto-log in Settings, Raid Tools.",
  },
  {
    data: "Read news history and UI layout preferences",
    source: "Local clicks and sliders",
    visibility: "Strictly local on your PC (news_read, ui). Never uploaded.",
    control: "Reset positions and scale in Settings, Windows & HUD.",
  },
  {
    data: "Learned profession recipes",
    source: "Profession window scan (Tiger Team characters only)",
    visibility: "Shared with guild members and the Discord bot (CraftsData.lua) so teammates can find crafters offline.",
    control: "Opt out per character via Share crafts with guild in Settings, General (sends withdrawal).",
  },
  {
    data: "Saved raid lockouts",
    source: "GetNumSavedInstances (Tiger Team characters only)",
    visibility: "Shared with guild members (LockoutData.lua) to plan runs. On by default for linked characters.",
    control: "Opt out per character via Share lockouts with guild in Settings, General (sends empty withdrawal).",
  },
  {
    data: "Equipped gear, enchants, resistance sets, and talents",
    source: "Equipment and talent scan (Tiger Team characters only)",
    visibility: "Synced via companion app for raid readiness, Profile, Catalog, and guild bot lookups. Non-guild alts are never scanned.",
    control: "Stop or revoke companion sync anytime with qm-installer stop or qm-installer forget.",
  },
  {
    data: "Guild Bank vault stock",
    source: "WoW Forever Guild Bank tabs",
    visibility: "Scanned and uploaded only by officers and raid leads into shared GuildBankData.lua.",
    control: "Officer-only action when opening the vault or clicking Sync vault.",
  },
  {
    data: "Boss loot claims, awards, bench timers, and attendance",
    source: "Private TQM2 whispers and officer outbox",
    visibility: "Raiders send private whispers to the loot master only and write zero outbox files. Officer uploader posts raid events to Cloudflare D1; settled wins publish on /loot.",
    control: "Governed by the published loot policy; officers unlink via /officer addon unlink.",
  },
  {
    data: "Anonymized addon error diagnostics",
    source: "Protected error trap",
    visibility: "Version, code line, and fixed state enums sent to Sentry for automated bug repair. Excludes player names, chat, items, and raw error text.",
    control: "Opt out and clear saved diagnostics with /qm diagnostics off and /reload.",
  },
];
