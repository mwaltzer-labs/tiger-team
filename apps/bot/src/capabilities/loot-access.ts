import type { ToolAccess } from "../agent-tool-registry.ts";

const read = { access: "read", who: "member", where: "anywhere", private: false } as const satisfies ToolAccess;

const privateRead = { access: "read", who: "member", where: "anywhere", private: true } as const satisfies ToolAccess;

const ownPrivate = { access: "write", who: "member", where: "anywhere", private: true } as const satisfies ToolAccess;

const officerRead = { access: "read", who: "officer", where: "officers", private: true } as const satisfies ToolAccess;

const officerRecordWrite = { access: "write", who: "officer", where: "officers", private: true } as const satisfies ToolAccess;

const confirmsOfficer = { access: "write", who: "officer", where: "anywhere", private: true, confirmation: true } as const satisfies ToolAccess;

export const LOOT_GEAR_MEMBER_ACCESS = {
  legendary_chains: privateRead,
  my_legendary: ownPrivate,
  my_loot: privateRead,
  loot_item: privateRead,
  loot_standings: privateRead,
  loot_history: privateRead,
  prized_loot_list: privateRead,
  loot_guide: read,
  loot_addon_downloads: read,
  bis_list: read,
  my_attendance: privateRead,
  my_loot_incidents: privateRead,
} as const satisfies Record<string, ToolAccess>;

export const LOOT_GEAR_OFFICER_ACCESS = {
  record_loot_award: { ...confirmsOfficer, who: "loot_officer" },
  list_loot_items: officerRead,
  review_loot_items: { ...officerRecordWrite, who: "loot_officer" },
  manage_legendary_chain: { ...officerRecordWrite, who: "loot_officer" },
  start_loot_season: { ...confirmsOfficer, handler: "Only the Loot & Gear Officer or the GM opens a season, and only the GM opens the first one." },
  manage_loot_addon: officerRecordWrite,
  my_addon_uploads: { ...officerRead, handler: "Reads only the calling officer's active devices, uploads and held events." },
  manage_loot_incident: officerRecordWrite,
  loot_incidents: officerRead,
} as const satisfies Record<string, ToolAccess>;

export const LOOT_GEAR_ACCESS = {
  ...LOOT_GEAR_MEMBER_ACCESS,
  ...LOOT_GEAR_OFFICER_ACCESS,
} as const satisfies Record<string, ToolAccess>;

export type LootGearMemberToolName = keyof typeof LOOT_GEAR_MEMBER_ACCESS;
