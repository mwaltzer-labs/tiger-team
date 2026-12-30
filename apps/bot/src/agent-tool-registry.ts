import { CARTRIDGE_ACCESS } from "./cartridges.ts";

export type PrivacyClass = "member" | "officer";

export type ChannelAudience = "public" | "members" | "officers";

const CHANNEL_SCOPED_PRIVATE_READS: ReadonlySet<string> = new Set([
  "earlier_answers",
  "my_reminders",
  "conversation",
  "read_channel_context",
  "earlier_images",
]);

export function isChannelScopedPrivateRead(name: string): boolean {
  return CHANNEL_SCOPED_PRIVATE_READS.has(name);
}

export function toolPrivacyClass(access: ToolAccess, name: string, audience: ChannelAudience | undefined): PrivacyClass | undefined {
  if (!access.private) return undefined;

  if (access.who !== "member") return "officer";

  if (CHANNEL_SCOPED_PRIVATE_READS.has(name) && audience === "officers") return "officer";

  if (name === "my_reminders" && audience === undefined) return "officer";

  return "member";
}

export function audienceAllowsPrivacy(audience: ChannelAudience, privacy: PrivacyClass): boolean {
  if (audience === "officers") return true;

  if (audience === "members") return privacy === "member";

  return false;
}

const AUDIENCE_RANK: Readonly<Record<ChannelAudience, number>> = {
  public: 0,
  members: 1,
  officers: 2,
};

export function audienceCovers(source: ChannelAudience, destination: ChannelAudience): boolean {
  return AUDIENCE_RANK[source] <= AUDIENCE_RANK[destination];
}

export function privacyForAudience(audience: ChannelAudience): PrivacyClass | "channel" {
  if (audience === "officers") return "officer";

  if (audience === "members") return "member";

  return "channel";
}

export type ToolWho = "member" | "officer" | "raid_lead" | "loot_officer" | "gm";

export type ToolWhere = "anywhere" | "officers" | "source" | "dm";

export interface ToolAccess {
  readonly access: "read" | "write";
  readonly who: ToolWho;
  readonly where: ToolWhere;
  readonly private: boolean;
  readonly confirmation?: true;
  readonly handler?: string;
}

export interface ToolCallerContext {
  readonly holds: ReadonlySet<ToolWho>;
  readonly dm: boolean;
  readonly audience?: ChannelAudience | undefined;
}

export type ToolAccessDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly block: "rank" | "place"; readonly reason: string };

export const WHO_REASONS: Readonly<Record<ToolWho, string>> = {
  member: "Only guild members can do this.",
  officer: "Only officers and the GM can do this.",
  raid_lead: "Only the Raid Lead or the GM can do this.",
  loot_officer: "Only the Loot & Gear Officer or the GM can do this.",
  gm: "Only the GM can do this.",
};

const OFFICERS_PLACE = "Ask me in an officers channel or a DM.";

export function rolesOf(rank: string | null | undefined, duties: readonly string[] = []): ReadonlySet<ToolWho> {
  if (rank === "gm") return new Set(["member", "officer", "raid_lead", "loot_officer", "gm"]);

  if (rank !== "officer") return new Set(["member"]);
  const held = new Set<ToolWho>(["member", "officer"]);

  if (duties.includes("raid_lead")) held.add("raid_lead");

  if (duties.includes("loot")) held.add("loot_officer");

  return held;
}

const read = { access: "read", who: "member", where: "anywhere", private: false } as const;

export const privateRead = { access: "read", who: "member", where: "anywhere", private: true } as const;

const officerRead = { access: "read", who: "officer", where: "officers", private: true } as const;

const officerSourceRead = { access: "read", who: "officer", where: "source", private: true, handler: "The tool reads a channel only when everyone who sees the reply can see that channel." } as const;

const officerPublicRead = { access: "read", who: "officer", where: "anywhere", private: false } as const;

const own = { access: "write", who: "member", where: "anywhere", private: false } as const;

const ownPrivate = { access: "write", who: "member", where: "anywhere", private: true } as const;

const admin = { access: "write", who: "officer", where: "anywhere", private: false } as const;

const officerRecordWrite = { access: "write", who: "officer", where: "officers", private: true } as const;

const confirmsOwn = { access: "write", who: "member", where: "anywhere", private: true, confirmation: true } as const;

const confirmsOfficer = { access: "write", who: "officer", where: "anywhere", private: true, confirmation: true } as const;

const heldRaids = "A held raid shows only to an officer in an officers channel or a DM.";

const organizer = "Only the run organizer or an officer changes a run. Official raids and guild events need an officer.";

const moderation = "Only the GM moderates an officer or gives or takes the Officer rank.";

const journalWrites = {
  channel_create: admin,
  channel_update: admin,
  pin_message: admin,
  channel_access: admin,
  channel_permissions_set: admin,
  role_create: admin,
  role_update: admin,
  member_roles: { ...admin, handler: moderation },
  member_nickname: admin,
  member_timeout: { ...admin, handler: moderation },
  guild_settings: admin,
  channel_delete: admin,
  role_delete: admin,
  member_kick: { ...admin, handler: moderation },
  member_ban: { ...admin, handler: moderation },
  undo: admin,
} as const;

export function usesAdminJournal(name: string): boolean {
  return Object.hasOwn(journalWrites, name);
}

const LEGACY_AGENT_TOOLS = {
  search_knowledge: read,
  game_lookup: read,
  web_search: read,
  read_source: read,
  look_at_image: read,
  check_macro: read,
  read_skill: read,
  discover_capabilities: read,
  find_member: privateRead,
  raid_schedule: { ...read, handler: heldRaids },
  forever_news: read,
  raid_roster: { ...privateRead, handler: heldRaids },
  guild_runs: { ...privateRead, handler: "Drafts and held events show only in an officers channel or a DM." },
  my_characters: privateRead,
  my_professions: privateRead,
  guild_professions: privateRead,
  guild_bounties: { ...privateRead, handler: "Requires active membership. Shows open bounty runs, missing roles and the caller's goals." },
  guild_bank_stock: { ...privateRead, handler: "Requires active membership. Includes only designated banks of confirmed serving officers." },
  raid_lockouts: { ...privateRead, handler: "Requires active membership. Includes only active shared lockouts of confirmed characters." },
  guild_time_off: officerRead,
  application_stats: officerRead,
  my_signups: privateRead,
  read_channel_context: privateRead,
  conversation: privateRead,
  earlier_answers: privateRead,
  earlier_images: privateRead,
  guild_facts: privateRead,
  my_time_off: privateRead,
  file_my_time_off: ownPrivate,
  remove_my_time_off: ownPrivate,
  remind_me: own,
  cancel_reminder: own,
  my_reminders: privateRead,
  update_my_professions: ownPrivate,
  set_my_character_spec: ownPrivate,
  manage_my_characters: ownPrivate,
  set_my_settings: ownPrivate,
  raid_plan: { ...privateRead, handler: heldRaids },
  mark_boss_ready: { ...ownPrivate, handler: heldRaids },
  post_raid_roster: { ...ownPrivate, handler: "Only an officer posts the confirmed roster card." },
  join_run: ownPrivate,
  reschedule_run: { ...confirmsOwn, handler: organizer },
  edit_run: { ...confirmsOwn, handler: organizer },
  cancel_run: { ...confirmsOwn, handler: organizer },
  delete_run: { ...confirmsOwn, handler: organizer },
  cancel_raid_series: { ...confirmsOwn, handler: "Only an officer stops a weekly raid." },
  create_run: { ...confirmsOwn, handler: "Only an officer posts an official raid or a guild event." },
  react: own,
  post_gif: own,
  create_poll: { ...own, handler: "Outside a DM or an officers channel a poll may not copy officer records." },
  post_to_channel: { ...admin, handler: "When the chat read officer records, the preview works only in a DM or an officers channel." },
  send_dm_to_members: { ...admin, where: "officers", handler: "In a DM, only the officer's own DM with the bot." },
  raid_check: officerRead,
  raid_attendance: { ...officerRead, who: "raid_lead" },
  record_attendance: { ...officerRecordWrite, who: "raid_lead" },
  draft_raid: officerRecordWrite,
  assign_boss_duty: { ...confirmsOfficer, who: "raid_lead" },
  set_class_seats: confirmsOfficer,
  set_raid_groups: { ...confirmsOfficer, who: "raid_lead" },
  set_member_rank: { ...confirmsOfficer, handler: "Only the GM sets the Officer rank or duties, or changes an officer." },
  set_member_crew: confirmsOfficer,
  open_trial_review: officerRecordWrite,
  mark_bench: officerRecordWrite,
  confirmed_strategy: privateRead,
  read_strategy_post: officerSourceRead,
  draft_boss_strategy: { ...confirmsOfficer, who: "raid_lead", handler: "Draft in the strategy post itself, or in a DM with the post id." },
  set_boss_strategy_setup: admin,
  publish_run: confirmsOfficer,
  post_events_launcher: confirmsOfficer,
  post_funnel_report: confirmsOfficer,
  profession_reminder: confirmsOfficer,
  manage_surveys: { ...officerRecordWrite, who: "gm", where: "dm", handler: "Only in the GM's own DM with the bot." },
  list_channels: officerRead,
  list_roles: officerPublicRead,
  channel_permissions: officerRead,
  find_discord_member: officerPublicRead,
  read_channel_messages: officerSourceRead,
  recent_admin_changes: officerRead,
  ...journalWrites,
} as const satisfies Record<string, ToolAccess>;

for (const name of Object.keys(CARTRIDGE_ACCESS)) {
  if (Object.hasOwn(LEGACY_AGENT_TOOLS, name)) {
    throw new Error(`Bot cartridge tool ${name} duplicates a legacy tool registry entry.`);
  }
}

export const AGENT_TOOLS = {
  ...LEGACY_AGENT_TOOLS,
  ...CARTRIDGE_ACCESS,
} as const satisfies Record<string, ToolAccess>;

export type AgentToolName = keyof typeof AGENT_TOOLS;

export function toolAccess(name: string): ToolAccess | undefined {
  return TOOL_TABLE.get(name);
}

export function legacyToolAccess(name: string): ToolAccess | undefined {
  return LEGACY_TOOL_TABLE.get(name);
}

function placeBlock(where: ToolWhere, context: ToolCallerContext): string | null {
  if (context.dm) return null;

  if (where === "dm") return "Ask me in a DM.";

  return where === "officers" && context.audience !== "officers" ? OFFICERS_PLACE : null;
}

export function evaluateToolAccess(access: ToolAccess, context: ToolCallerContext): ToolAccessDecision {
  if (access.who !== "member" && !context.holds.has(access.who)) return { allowed: false, block: "rank", reason: WHO_REASONS[access.who] };

  const reason = placeBlock(access.where, context);

  return reason === null ? { allowed: true } : { allowed: false, block: "place", reason };
}

export interface BlockedTools {
  readonly reason: string;
  readonly tools: string[];
}

export function blockedTools(context: ToolCallerContext, block?: "rank" | "place"): BlockedTools[] {
  const reasons = new Map<string, string[]>();

  for (const [name, access] of TOOL_TABLE) {
    const decision = evaluateToolAccess(access, context);

    if (decision.allowed || (block !== undefined && decision.block !== block)) continue;
    const tools = reasons.get(decision.reason) ?? [];

    reasons.set(decision.reason, [...tools, name]);
  }

  return [...reasons].map(([reason, tools]) => ({ reason, tools }));
}

const LEGACY_TOOL_TABLE: ReadonlyMap<string, ToolAccess> = new Map(Object.entries(LEGACY_AGENT_TOOLS));

const TOOL_TABLE: ReadonlyMap<string, ToolAccess> = new Map(Object.entries(AGENT_TOOLS));
