import { sha256Hex } from "@tiger/core/crypto";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { looseStruct, strictFields } from "@tiger/core/schema";
import { AddonDiagnosticsBatchRequired, AddonDiagnosticsStore, type DiagnosticRecordEntry } from "../stores/addon-diagnostics-store.ts";
import { D1Failed } from "../stores/d1.ts";

export const MAX_DIAGNOSTIC_REPORTS = 8;

export const MAX_DIAGNOSTICS_BYTES = 16_384;

const MAX_V1_DIAGNOSTICS_BYTES = 2_048;

export const SHIPPED_FILES: ReadonlySet<string> = new Set([
  "Rule.lua", "Crafts.lua", "Talents.lua", "Gear.lua", "WorkOrders.lua", "Calendar.lua", "Ledger.lua", "Strategy.lua", "Totems.lua",
  "Store.lua", "SyncBus.lua", "Demo.lua", "ClientAdapter.lua", "GuideData.lua", "UI.lua", "RaidTools.lua",
  "Courier.lua", "GuildOps.lua", "MemberPages.lua", "RaidPages.lua", "OrderChecks.lua", "HubPages.lua",
  "Data.lua", "CraftsData.lua", "StrategyData.lua", "CalendarData.lua", "RecapData.lua", "LedgerData.lua",
  "MarketData.lua", "CoachData.lua", "NewsData.lua", "BountyData.lua", "GuildBankData.lua", "LockoutData.lua", "Main.lua",
]);

export const CONTEXT_LABELS: ReadonlySet<string> = new Set([
  "action", "slash", "minimap", "OnUpdate", "raid_tools_tick", "raid_tools_event", "ui_callback", "ui_setup", "startup",
  "TRADE_TARGET_ITEM_CHANGED", "MAIL_SHOW", "MAIL_CLOSED", "MAIL_SEND_INFO_UPDATE", "MAIL_INBOX_UPDATE",
  "BANKFRAME_OPENED", "BANKFRAME_CLOSED", "PLAYERBANKSLOTS_CHANGED", "UPDATE_INSTANCE_INFO",
  "GUILDBANKFRAME_OPENED", "GUILDBANKFRAME_CLOSED", "GUILDBANKBAGSLOTS_CHANGED", "GUILDBANK_UPDATE_TABS",
  "PLAYER_INTERACTION_MANAGER_FRAME_SHOW", "PLAYER_INTERACTION_MANAGER_FRAME_HIDE",
  "PLAYER_CONTROL_LOST", "PLAYER_CONTROL_GAINED", "TAXIMAP_OPENED", "TAXIMAP_CLOSED",
  "BOSS_KILL", "ENCOUNTER_START", "ENCOUNTER_END",
  "ADDON_LOADED", "PLAYER_LOGIN", "PLAYER_ENTERING_WORLD", "PLAYER_LOGOUT", "GROUP_ROSTER_UPDATE", "RAID_ROSTER_UPDATE",
  "ZONE_CHANGED_NEW_AREA", "UNIT_CONNECTION", "PARTY_LOOT_METHOD_CHANGED", "LOOT_OPENED", "LOOT_SLOT_CLEARED", "LOOT_CLOSED",
  "CHAT_MSG_LOOT", "CHAT_MSG_WHISPER", "BAG_UPDATE_DELAYED", "TRADE_SHOW", "TRADE_PLAYER_ITEM_CHANGED", "TRADE_CLOSED",
  "UI_INFO_MESSAGE", "UI_ERROR_MESSAGE", "CHAT_MSG_ADDON", "CHAT_MSG_SYSTEM", "GET_ITEM_INFO_RECEIVED",
  "PLAYER_REGEN_DISABLED", "PLAYER_REGEN_ENABLED", "GUILD_ROSTER_UPDATE", "PLAYER_GUILD_UPDATE", "GUILD_RANKS_UPDATE",
  "TRADE_SKILL_SHOW", "TRADE_SKILL_UPDATE", "TRADE_SKILL_CLOSE", "TRADE_SKILL_DATA_SOURCE_CHANGED", "TRADE_SKILL_LIST_UPDATE",
  "CRAFT_SHOW", "CRAFT_UPDATE", "CRAFT_CLOSE", "PLAYER_TALENT_UPDATE", "ACTIVE_TALENT_GROUP_CHANGED",
  "CHARACTER_POINTS_CHANGED", "PLAYER_EQUIPMENT_CHANGED", "UNIT_INVENTORY_CHANGED",
]);

const SOURCE = /^([A-Za-z]+\.lua):[1-9]\d{0,4}$/u;

function knownContext(context: string): boolean {
  const [label, source, ...rest] = context.split("@");

  if (label === undefined || !CONTEXT_LABELS.has(label) || rest.length > 0) return false;

  return source === undefined || SOURCE.test(source) && SHIPPED_FILES.has(source.slice(0, source.indexOf(":")));
}

const MILESTONES = [1, 5, 25, 100] as const;

export const CATEGORIES = [
  "secret_value", "combat_lockdown", "nil_index", "nil_call", "bad_arg", "compare_err", "arithmetic_err", "concat_err", "length_err",
  "sort_err", "stack_overflow", "script_timeout", "setup_failed", "unknown",
] as const;

export const SITES = [
  "loot_target_guid", "cooldown_target", "craft_scan", "strategy_load", "news_popup", "update_popup", "claim_view", "combat_bar", "startup", "other",
] as const;

export const RAID_TOOLS_EVENTS: readonly string[] = [
  "CHAT_MSG_ADDON", "GROUP_ROSTER_UPDATE", "PLAYER_REGEN_DISABLED", "PLAYER_REGEN_ENABLED", "PLAYER_TARGET_CHANGED", "ENCOUNTER_START",
  "ENCOUNTER_END", "PLAYER_EQUIPMENT_CHANGED", "GET_ITEM_INFO_RECEIVED", "UNIT_AURA", "UNIT_INVENTORY_CHANGED", "UPDATE_INVENTORY_DURABILITY",
  "UNIT_SPELLCAST_SENT", "UNIT_SPELLCAST_SUCCEEDED", "UNIT_SPELLCAST_FAILED", "UNIT_SPELLCAST_INTERRUPTED", "SPELLS_CHANGED", "PLAYER_LOGIN",
  "PLAYER_DEAD", "CHAT_MSG_WHISPER", "PARTY_INVITE_REQUEST", "ZONE_CHANGED_NEW_AREA", "PLAYER_ENTERING_WORLD", "READY_CHECK",
  "READY_CHECK_CONFIRM", "READY_CHECK_FINISHED",
];

const FRAME_SCRIPTS = [
  "OnClick", "OnShow", "OnHide", "OnDragStop", "OnEvent", "OnEnter", "OnLeave", "OnMouseDown", "OnMouseUp", "OnValueChanged", "OnTextChanged",
  "OnDragStart", "OnLoad", "OnSizeChanged", "OnKeyDown", "OnMouseWheel", "OnEnterPressed", "OnEscapePressed", "OnCheckButtonClicked",
  "OnCursorChanged", "OnEditFocusGained", "OnEditFocusLost", "OnKeyUp", "OnTabPressed",
];

const FAMILIES = ["loot", "crafts", "calendar", "orders", "strategy", "raid", "settings", "trade", "claims", "sync", "other"];

export const TRIGGERS: ReadonlySet<string> = new Set([...CONTEXT_LABELS, ...RAID_TOOLS_EVENTS, ...FRAME_SCRIPTS, ...FAMILIES]);

const trigger = Schema.String.check(Schema.makeFilter(value => TRIGGERS.has(value)));

const source = Schema.String.check(Schema.isPattern(SOURCE), Schema.makeFilter(value => SHIPPED_FILES.has(value.slice(0, value.indexOf(":")))));

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(1_000_000));

const build = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(99_999_999));

const flag = Schema.optional(Schema.Boolean);

const qaCounter = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(100_000_000));

const qaSchema = Schema.Struct({
  seconds: qaCounter, frames: qaCounter, stalls: qaCounter, frame_max_ms: qaCounter, events: qaCounter, slow_events: qaCounter,
  slow_max_ms: qaCounter, restricted: qaCounter, messages_in: qaCounter, messages_out: qaCounter, memory_high_kb: qaCounter,
});

const detailSchema = Schema.Struct({
  schema: Schema.Literal(2),
  category: Schema.Literals(CATEGORIES),
  site: Schema.Literals(SITES),
  hits: count,
  sessions: count,
  trigger: Schema.optional(trigger),
  stack: Schema.optional(Schema.Array(source).check(Schema.isMinLength(1), Schema.isMaxLength(6))),
  build: Schema.optional(build),
  interface: Schema.optional(build),
  combat: flag, encounter: flag, chatLocked: flag, lootOpen: flag, synced: flag, secretApi: flag, modernAuras: flag, partyLoot: flag, modernCraft: flag,
  group: Schema.optional(Schema.Literals(["solo", "party", "raid"])),
  size: Schema.optional(Schema.Literals([1, 5, 10, 25, 40])),
  role: Schema.optional(Schema.Literals(["raider", "officer", "idle"])),
  lootMethod: Schema.optional(Schema.Literals(["freeforall", "roundrobin", "master", "group", "needbeforegreed", "personalloot", "unknown"])),
  instance: Schema.optional(Schema.Literals(["none", "party", "raid", "pvp", "arena", "scenario", "unknown"])),
  panel: Schema.optional(Schema.Literals(["closed", "loot", "raid", "crafts", "strategy", "calendar", "orders", "settings", "other"])),
  trail: Schema.optional(Schema.Array(Schema.Struct({ event: trigger, ago: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(3_600)) })).check(Schema.isMinLength(1), Schema.isMaxLength(8))),
  span: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(31_536_000))),
  qa: Schema.optional(qaSchema),
});

const releaseVersion = Schema.String.check(Schema.isPattern(/^(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})$/u));

const uploaderSchema = Schema.Struct({
  kind: Schema.Literals(["member", "officer"]),
  version: releaseVersion,
});

const reportSchema = Schema.Struct({
  version: releaseVersion,
  code: Schema.Literal("addon_action_failed"),
  context: Schema.String.check(Schema.isMaxLength(80), Schema.makeFilter(knownContext)),
  detail: Schema.optional(detailSchema),
});

const bodySchema = Schema.Struct({ reports: Schema.Array(reportSchema).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_DIAGNOSTIC_REPORTS)), uploader: Schema.optional(uploaderSchema) });

const sizeProbe = looseStruct({ reports: Schema.optional(Schema.Array(looseStruct({ detail: Schema.optional(Schema.Json) }))), uploader: Schema.optional(Schema.Json) });

const decodeSizeProbe = Schema.decodeUnknownOption(sizeProbe);

const decodeBody = Schema.decodeUnknownOption(bodySchema, strictFields);

const decodeReport = Schema.decodeUnknownOption(Schema.Struct({ ...reportSchema.fields, detail: Schema.fromJsonString(detailSchema) }), strictFields);

const decodeUploader = Schema.decodeUnknownOption(uploaderSchema, strictFields);

export type DiagnosticReport = typeof reportSchema.Type;

export type DiagnosticDetail = typeof detailSchema.Type;

export type DiagnosticUploader = typeof uploaderSchema.Type;

export interface DiagnosticsBody {
  readonly reports: readonly DiagnosticReport[];
  readonly uploader: DiagnosticUploader | undefined;
}

export function diagnosticsLimit(raw: Schema.Json): number {
  const probe = decodeSizeProbe(raw);

  if (Option.isNone(probe)) return MAX_V1_DIAGNOSTICS_BYTES;
  const detailed = probe.value.uploader !== undefined || probe.value.reports?.some(report => report.detail !== undefined) === true;

  return detailed ? MAX_DIAGNOSTICS_BYTES : MAX_V1_DIAGNOSTICS_BYTES;
}

export function parseDiagnosticsBody(raw: Schema.Json): DiagnosticsBody | null {
  const parsed = decodeBody(raw);

  if (Option.isNone(parsed)) return null;

  const reports = [...new Map(parsed.value.reports.map(report => [JSON.stringify(report), report])).values()];

  return { reports, uploader: parsed.value.uploader };
}

export function issueOperation(report: DiagnosticReport & { readonly detail: DiagnosticDetail }): string {
  return report.detail.site === "other" ? report.context : report.detail.site;
}

export function milestoneFor(hits: number): number {
  return MILESTONES.filter(milestone => milestone <= hits).at(-1) ?? 1;
}

export async function reproductionKey(detail: DiagnosticDetail): Promise<string> {
  const text = JSON.stringify({ ...detail, hits: undefined, sessions: undefined, span: undefined, qa: undefined, trail: detail.trail?.map(step => step.event) });

  return `shape:${await sha256Hex(text, 8)}`;
}

export interface DiagnosticSample {
  readonly id: number;
  readonly version: string;
  readonly category: DiagnosticDetail["category"];
  readonly operation: string;
  readonly key: string;
  readonly reason: "shape" | "milestone";
  readonly context: string;
  readonly detail: DiagnosticDetail;
  readonly uploader: DiagnosticUploader | undefined;
  readonly createdAt: string;
}

const mapDiagnosticsError = (error: D1Failed): D1Failed =>
  error.cause instanceof AddonDiagnosticsBatchRequired
    ? new D1Failed({ operation: error.operation, cause: new Error(error.cause.message) })
    : error;

export const recordDiagnostics = (
  body: DiagnosticsBody,
  now: string,
  uploaderKind?: DiagnosticUploader["kind"],
): Effect.Effect<void, D1Failed, AddonDiagnosticsStore> =>
  Effect.gen(function* () {
    const entries = yield* Effect.all(
      body.reports.map((report): Effect.Effect<DiagnosticRecordEntry> => {
        const { detail } = report;

        if (detail === undefined) {
          return Effect.succeed({ kind: "plain", version: report.version, code: report.code, context: report.context });
        }

        const milestone = milestoneFor(detail.hits);

        return Effect.map(Effect.promise(() => reproductionKey(detail)), sampleKey => ({
          kind: "sample",
          version: report.version,
          category: detail.category,
          operation: issueOperation({ ...report, detail }),
          sampleKey,
          milestone,
          context: report.context,
          detailJson: JSON.stringify(detail),
          uploaderKind: uploaderKind ?? body.uploader?.kind ?? null,
          uploaderVersion: body.uploader?.version ?? null,
          milestoneKey: `hits:${milestone}`,
        }));
      }),
      { concurrency: "unbounded" },
    );

    const store = yield* AddonDiagnosticsStore;

    yield* store.record(entries, now);
  }).pipe(Effect.mapError(mapDiagnosticsError));

export const pendingDiagnosticSamples = (
  limit: number,
): Effect.Effect<readonly DiagnosticSample[], D1Failed, AddonDiagnosticsStore> =>
  Effect.gen(function* () {
    const store = yield* AddonDiagnosticsStore;
    const results = yield* store.listPendingSamples(limit);
    const samples: DiagnosticSample[] = [];

    for (const row of results) {
      const report = decodeReport({ version: row.version, code: "addon_action_failed", context: row.context, detail: row.detail });
      const uploader = decodeUploader({ kind: row.uploader_kind, version: row.uploader_version });

      if (Option.isSome(report) && report.value.detail.category === row.category && row.operation === issueOperation(report.value)) {
        const { detail } = report.value;

        samples.push({
          id: row.id, version: row.version, category: detail.category, operation: row.operation, key: row.sample_key, reason: row.reason,
          context: row.context, detail, uploader: Option.isSome(uploader) ? uploader.value : undefined, createdAt: row.created_at,
        });
      } else {
        yield* store.finishSample(row.id, "obsolete");
      }
    }

    return samples;
  }).pipe(Effect.mapError(mapDiagnosticsError));

export const finishDiagnosticSample = (
  id: number,
  state: "sent" | "obsolete",
): Effect.Effect<void, D1Failed, AddonDiagnosticsStore> =>
  Effect.flatMap(AddonDiagnosticsStore, store => store.finishSample(id, state)).pipe(Effect.mapError(mapDiagnosticsError));
