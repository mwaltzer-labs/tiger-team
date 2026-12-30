import { sha256Hex } from "@tiger/core/crypto";
import * as Effect from "effect/Effect";
import { Hex } from "effect/encoding";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { crewOfRaidTitle, isCrewSlug } from "@tiger/core/crews";
import { establishesPhysicalLegendaryReceipt } from "@tiger/core/legendary-delivery";
import { meetsWriterVersion } from "@tiger/core/legendary-report";
import { LEDGERS, QUALIFYING_RAIDS, ZERO, type Ledger } from "@tiger/core/quartermaster";
import { strictFields } from "@tiger/core/schema";
import { classifyFailure } from "@tiger/core/error";
import { AddonSyncStore, AddonSyncStoreError, ChainRaidConflict, type HeldInstallRow, type LatestRaidSettlementRow, type RaidlessHolderWrite, type RaidWindow, type SyncMemberRow } from "../stores/addon-sync-store.ts";
import type { AddonJson } from "../stores/addon-wire.ts";
import type { CraftStore } from "../stores/craft-store.ts";
import { D1Failed, tryD1Sync as tryDecode } from "../stores/d1.ts";
import { LootRecordsStore, mapLootRecordsError, type AddonRecords } from "../stores/loot-records-store.ts";
import { guildRosterEventSchema, MemberKeyStore, MemberKeyStoreError, type MemberUpdateKey } from "../stores/member-key-store.ts";
import { prizedListOf, QmItemsStore, type ItemSeasonEntry } from "../stores/qm-items-store.ts";
import type { QuartermasterStore } from "../stores/quartermaster-store.ts";
import { strategyEditEventSchema } from "../stores/strategy-store.ts";
import {
  applyMemberCrafts,
  assembleCraftState,
  craftCharacters,
  craftState,
  readCraftHeaders,
} from "./addon-crafts.ts";
import { craftProjection, decodeCachedCraftState, type AddonCraftState, type MemberCraftResult } from "../stores/craft-store.ts";
import { MAX_ADDON_REPLY_BYTES, parseCraftEvent } from "../stores/craft-format.ts";
import {
  eventContentSchema,
  indexCharacters,
  mergeEvidence,
  parseEventContent,
  type StoredEvent,
} from "./addon-events.ts";
import {
  MAX_EVENTS,
  RAID_BEFORE_SECONDS,
  RAID_OVERTIME_SECONDS,
  sequenceSchema,
  installIdSchema,
  unixSchema,
} from "../stores/addon-wire.ts";
import { awards as settlementAwards, notes as settlementNotes, type AwardView, type SettlementStores } from "./addon-settlement.ts";
import { legendaryUploadCharacters, resolveLegendaryEventMembers } from "./legendary-evidence.ts";
import { legendaryIngestPlan, legendaryRaidSnapshot, replayLegendaryRaid } from "./legendary-reconciliation.ts";
import type { LegendaryIngestPlan } from "../stores/legendary-reconciliation-store.ts";
import { normalizeChainRole, normalizeChainClass, applyFrozenPrecursorSeasons, MIN_CHAIN_WRITER_VERSION, wireChainSnapshot, type ChainSnapshot, type WireChainSnapshot } from "./legendary-snapshot.ts";
import { legendaryReportGapsSchema } from "./legendary-wire.ts";
import { dataLuaEntries } from "./qm-items.ts";
import { canRunLoot, creditedRaidCounts, currentSeason, raidEnrollees, seasonAccounts } from "./quartermaster.ts";
import { withNewMembers, type Enrollee, type LedgerRecord } from "../stores/quartermaster-store.ts";
import { raidSnapshot } from "./raid-snapshot.ts";

export type SyncStores = AddonSyncStore | SettlementStores | LootRecordsStore | CraftStore;

const mapAddonSyncError = (error: D1Failed): D1Failed =>
  error.cause instanceof AddonSyncStoreError
    ? new D1Failed({ operation: error.operation, cause: new Error(error.cause.reason) })
    : error;

const mapMemberKeyError = (error: D1Failed): D1Failed =>
  error.cause instanceof MemberKeyStoreError
    ? new D1Failed({ operation: error.operation, cause: new Error(error.cause.message) })
    : error;

const withSyncStore = <A>(
  run: (store: AddonSyncStore["Service"]) => Effect.Effect<A, D1Failed>,
): Effect.Effect<A, D1Failed, AddonSyncStore> =>
  Effect.flatMap(AddonSyncStore, run).pipe(Effect.mapError(mapAddonSyncError));

const isMemberKeyLive = (key: MemberUpdateKey): Effect.Effect<boolean, D1Failed, MemberKeyStore> =>
  Effect.flatMap(MemberKeyStore, store => store.isLive(key)).pipe(Effect.mapError(mapMemberKeyError));

const readAddonRecords = (raidId: number | null): Effect.Effect<AddonRecords, D1Failed, LootRecordsStore> =>
  Effect.flatMap(LootRecordsStore, store => store.addonRecords(raidId)).pipe(Effect.mapError(mapLootRecordsError));

const sha256 = (text: string): Effect.Effect<string, D1Failed> =>
  Effect.tryPromise({ try: () => sha256Hex(text), catch: cause => new D1Failed({ operation: "addon-sync.sha256Hex", cause }) });

const LINK_CODE_MINUTES = 10;

const LINK_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

const LINK_TRIES_PER_ADDRESS = 10;

const LINK_TRIES_TOTAL = 100;

const LINK_WINDOW_MS = 600_000;

const POLL_TRIES_PER_REQUEST = 400;

const POLL_TRIES_PER_ADDRESS = 1_200;

const INSTALL_TRIES_TOTAL = 300;

const GRANT_MINUTES = 10;

const UPDATE_KEY_USES_PER_ADDRESS = 120;

const MEMBER_ACCESS_TRIES_PER_ADDRESS = 120;

const FORGET_TRIES_TOTAL = 300;

const UPDATE_KEY_TOUCH_MS = 3_600_000;

const LEGACY_SLOT = /^loot-(\d+):(\d+)$/u;

const HEX_64 = /^[a-f0-9]{64}$/u;

function isLegacySlot(slot: string): boolean {
  return LEGACY_SLOT.test(slot);
}

function slotsOfPayload(payload: string): readonly string[] {
  const content = parseEventContent(payload);

  if (content === null) return [];

  return Match.value(content).pipe(
    Match.discriminator("kind")("loot_seen", current => current.items.map(item => item.slot_key)),
    Match.discriminator("kind")("award", "claims", "given", current => current.slot_key == null ? [] : [current.slot_key]),
    Match.orElse(() => []),
  );
}

function withSlotKeys(payload: string, renamed: ReadonlyMap<string, string>): string {
  const event = parseEventContent(payload);

  if (event === null) return payload;
  const original: Record<string, string> = {};

  const swap = (slot: string) => {
    const key = renamed.get(slot);

    if (key === undefined) return slot;
    original[key] = slot;

    return key;
  };

  return Match.value(event).pipe(
    Match.discriminator("kind")("loot_seen", current => {
      const items = current.items.map(item => ({ ...item, slot_key: swap(item.slot_key) }));

      return Object.keys(original).length === 0 ? payload : JSON.stringify({ ...current, items, original_slots: original });
    }),
    Match.discriminator("kind")("award", "claims", "given", current => {
      if (current.slot_key == null || !renamed.has(current.slot_key)) return payload;

      return JSON.stringify({ ...current, slot_key: swap(current.slot_key), original_slots: original });
    }),
    Match.orElse(() => payload),
  );
}

const rawEventSchema = Schema.Record(Schema.String, Schema.Json);

export type RawEvent = typeof rawEventSchema.Type;

const addonVersionSchema = Schema.String.check(Schema.isPattern(/^\d{1,4}\.\d{1,4}\.\d{1,4}$/u));

const syncBodySchema = Schema.Struct({
  install_id: installIdSchema,
  addon_version: Schema.optional(addonVersionSchema),
  events: Schema.Array(rawEventSchema),
  raid_id: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_000_000_000 }))),
});

const craftSyncBodySchema = Schema.Struct({
  known_etag: Schema.optional(Schema.String.check(Schema.makeFilter((tag: string) => new TextEncoder().encode(tag).length <= 128))),
  operations: Schema.Array(Schema.Json).check(Schema.isMaxLength(16)),
});

export type CraftSyncBody = typeof craftSyncBodySchema.Type;

const decodeCraftSyncBody = Schema.decodeUnknownOption(craftSyncBodySchema, strictFields);

export function parseCraftSyncBody(json: AddonJson): CraftSyncBody | null {
  return Option.getOrNull(decodeCraftSyncBody(json));
}

const installNameSchema = Schema.String.pipe(
  Schema.decodeTo(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)), SchemaTransformation.trim()),
);

const linkBodySchema = Schema.Struct({ code: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(40)), install_name: installNameSchema });

const linkStartBodySchema = Schema.Struct({ install_name: installNameSchema });

const linkPollBodySchema = Schema.Struct({ request_id: Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/u)), poll_secret: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)) });

const envelopeSchema = Schema.Struct({
  seq: sequenceSchema,
  kind: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(32)),
  at: unixSchema,
});

const bindingSchema = Schema.Struct({
  raid_id: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_000_000_000 }))),
  package_id: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64))),
});

const decodeAddonJson = Schema.decodeUnknownSync(Schema.Json);

const decodeSyncBody = Schema.decodeUnknownOption(syncBodySchema);

const decodeLinkBody = Schema.decodeUnknownOption(linkBodySchema);

const decodeLinkStartBody = Schema.decodeUnknownOption(linkStartBodySchema);

const decodeLinkPollBody = Schema.decodeUnknownOption(linkPollBodySchema);

const decodeEnvelope = Schema.decodeUnknownOption(envelopeSchema);

const decodeBinding = Schema.decodeUnknownOption(bindingSchema);

const decodeSequence = Schema.decodeUnknownOption(sequenceSchema);

const decodeEventContent = Schema.decodeUnknownOption(eventContentSchema);

const decodeStrategyEdit = Schema.decodeUnknownOption(strategyEditEventSchema);

const decodeGuildRoster = Schema.decodeUnknownOption(guildRosterEventSchema);

const decodeAddonVersion = Schema.decodeUnknownOption(addonVersionSchema);

export const isInstallId = Schema.is(installIdSchema);

const decodeReportGaps = Schema.decodeUnknownSync(legendaryReportGapsSchema);

export type SyncBodyResult =
  | { readonly ok: true; readonly installId: string; readonly events: readonly RawEvent[]; readonly raidId: number | null; readonly addonVersion?: string }
  | { readonly ok: false; readonly error: "bad_request" | "too_many_events" };

export function parseAddonJson(text: string): AddonJson {
  return decodeAddonJson(JSON.parse(text));
}

export function parseSyncBody(json: AddonJson): SyncBodyResult {
  const parsed = decodeSyncBody(json);

  if (Option.isNone(parsed)) return { ok: false, error: "bad_request" };

  if (parsed.value.events.length > MAX_EVENTS) return { ok: false, error: "too_many_events" };

  const base = { ok: true as const, installId: parsed.value.install_id, events: parsed.value.events, raidId: parsed.value.raid_id ?? null };

  return parsed.value.addon_version === undefined ? base : { ...base, addonVersion: parsed.value.addon_version };
}

export function parseLinkBody(json: AddonJson): { readonly code: string; readonly installName: string } | null {
  const parsed = decodeLinkBody(json);

  return Option.isSome(parsed) ? { code: parsed.value.code, installName: parsed.value.install_name } : null;
}

export function parseLinkStartBody(json: AddonJson): { readonly installName: string } | null {
  const parsed = decodeLinkStartBody(json);

  return Option.isSome(parsed) ? { installName: parsed.value.install_name } : null;
}

export function parseLinkPollBody(json: AddonJson): { readonly requestId: string; readonly pollSecret: string } | null {
  const parsed = decodeLinkPollBody(json);

  return Option.isSome(parsed) ? { requestId: parsed.value.request_id, pollSecret: parsed.value.poll_secret } : null;
}

export interface AddonDevice {
  readonly id: string;
  readonly memberId: string;
  readonly displayName: string;
}

function maySync(row: SyncMemberRow): boolean {
  return row.left_at === null && (row.rank === "gm" || row.rank === "officer");
}

function randomHex(bytes: number): string {
  return Hex.encode(crypto.getRandomValues(new Uint8Array(bytes)));
}

function randomCode(): string {
  const letters: string[] = [];
  const limit = 256 - (256 % LINK_CODE_ALPHABET.length);

  while (letters.length < 8) {
    for (const byte of crypto.getRandomValues(new Uint8Array(16))) {
      const letter = byte < limit ? LINK_CODE_ALPHABET[byte % LINK_CODE_ALPHABET.length] : undefined;

      if (letter !== undefined && letters.length < 8) letters.push(letter);
    }
  }

  return `${letters.slice(0, 4).join("")}-${letters.slice(4).join("")}`;
}

export function normalizeLinkCode(text: string): string | null {
  const code = text.toUpperCase().replaceAll(/[^A-Z0-9]/gu, "");

  return code.length === 8 && [...code].every(letter => LINK_CODE_ALPHABET.includes(letter)) ? code : null;
}

function toUnix(iso: string): number {
  return Math.floor(Date.parse(iso) / 1000);
}

export type AddonRole = "tank" | "healer" | "dps";

export interface AddonCharacter {
  readonly name: string;
  readonly member: string;
  readonly member_id: string;
  readonly class: string;
  readonly main: boolean;
  readonly role: AddonRole;
  readonly spec: string;
  readonly qualified: boolean;
}

export const ADDON_STATE_SCHEMA = 3;

export interface StateOptions {
  readonly raidId?: number | null;
  readonly uploadedRaidId?: number | null;
  readonly installId?: string | null;
  readonly addonVersion?: string | null;
}

export interface AddonState extends Partial<WireChainSnapshot> {
  readonly schema: 2 | typeof ADDON_STATE_SCHEMA;
  readonly generated_at: number;
  readonly acked: Readonly<Record<string, number>>;
  readonly guild: "Tiger Team";
  readonly raid: { readonly id: number; readonly title: string; readonly starts_at: number; readonly ends_at: number } | null;
  readonly package_id: string | null;
  readonly characters: readonly AddonCharacter[];
  readonly prized: readonly (number | string)[];
  readonly item_seasons: readonly ItemSeasonEntry[];
  readonly season: { readonly id: number; readonly ledger_revision: number } | null;
  readonly ledgers: Readonly<Record<Ledger, readonly { readonly name: string; readonly credit: string; readonly turn: number }[]>>;
  readonly next_turns: Readonly<Record<Ledger, number>>;
  readonly awards: readonly AwardView[];
  readonly notes: readonly string[];
  readonly records: AddonRecords;
  readonly raid_reports?: readonly {
    readonly raid_id: number;
    readonly state: "incomplete" | "reported_with_gap" | "reconciled";
    readonly writers: readonly {
      readonly install_id: string;
      readonly through_rseq: number;
      readonly unknown_tail: boolean;
      readonly lost: boolean;
      readonly missing: readonly { readonly first: number; readonly last: number }[];
    }[];
  }[];
  readonly crafts?: AddonCraftState;
}

export interface StoreResult {
  readonly generations?: readonly { readonly raid_id: number; readonly upload_generation: number }[];
  readonly stored: number;
  readonly rejected: number;
  readonly raids: readonly number[];
  readonly ambiguous?: number;
  readonly refused?: "install_in_use" | "conflicting_seq";
}

export type AssignHeldResult =
  | { readonly outcome: "ok"; readonly moved: number; readonly raidId: number; readonly closedAwardSeqs?: readonly number[] }
  | { readonly outcome: "not_authorized" | "no_raid" | "none" | "slot_conflict" };

export interface LinkRequestView {
  readonly installName: string;
  readonly state: "open" | "confirmed" | "expired";
}

export type OfficerDeviceUploadState =
  | { readonly kind: "working" }
  | { readonly kind: "stale"; readonly days: number }
  | { readonly kind: "not_used_yet" }
  | { readonly kind: "no_uploads_yet" };

export interface OfficerDeviceUploadStatus {
  readonly id: string;
  readonly installName: string;
  readonly linkedAt: string;
  readonly lastSeenAt: string | null;
  readonly lastUploadAt: string | null;
  readonly state: OfficerDeviceUploadState;
}

export type OfficerPersonalUploadSummary =
  | { readonly kind: "no_devices" }
  | { readonly kind: "no_uploads_yet"; readonly primaryDeviceName: string }
  | { readonly kind: "uploaded"; readonly deviceName: string; readonly lastUploadAt: string; readonly staleDays: number | null };

export type OfficerLatestRaidStatus =
  | { readonly kind: "settled"; readonly raidId: number; readonly title: string; readonly startsAt: string; readonly settledAt: string | null }
  | { readonly kind: "collecting"; readonly raidId: number; readonly title: string; readonly startsAt: string }
  | { readonly kind: "in_progress"; readonly raidId: number; readonly title: string; readonly startsAt: string }
  | { readonly kind: "missing"; readonly raidId: number; readonly title: string; readonly startsAt: string };

export interface OfficerUploadStatus {
  readonly personal: OfficerPersonalUploadSummary;
  readonly devices: readonly OfficerDeviceUploadStatus[];
  readonly latestRaid: OfficerLatestRaidStatus | null;
  readonly heldCount: number;
}

export type InstallPoll = { readonly status: "pending" } | { readonly status: "expired" } | { readonly status: "ready"; readonly grant: string; readonly expires_in: number; readonly update_key: string };

export type LinkPoll = { readonly status: "pending" } | { readonly status: "expired" } | { readonly status: "linked"; readonly token: string; readonly member: string };

export type CraftSyncReply = { readonly etag: string; readonly results: readonly MemberCraftResult[] } & (
  | { readonly changed: false }
  | { readonly changed: true; readonly crafts: AddonCraftState }
);

export interface CraftSnapshotBucket {
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
  put(key: string, value: Uint8Array): Promise<object | void>;
}

export const CRAFT_SNAPSHOT_PREFIX = "addon/craft-snapshots/";

const MEMBER_LIMITS = {
  craft: 30,
  order: 60,
  talent: 30,
  gear: 30,
  diagnostic: 5,
  strategy: 30,
  ledger: 30,
  calendar: 60,
  feed: 90,
} as const;

export type AddonMemberService = keyof typeof MEMBER_LIMITS;

function raidAt(windows: readonly RaidWindow[], at: number): RaidWindow | null {
  const touching = windows.filter(raid => raid.start - RAID_BEFORE_SECONDS <= at && at <= raid.end + RAID_OVERTIME_SECONDS);
  const active = (raid: RaidWindow) => raid.start <= at && at <= raid.end;

  if (!touching.some(raid => raid.optional === 0 && active(raid))) {
    const optional = touching.find(raid => raid.optional === 1 && active(raid));

    if (optional !== undefined) return optional;
  }

  return touching.find(raid => raid.optional === 0) ?? touching[0] ?? null;
}

export function packageId(raidId: number, seasonId: number | null): string {
  return `p${raidId}-${seasonId ?? 0}`;
}

function overlapsScheduled(left: RaidWindow, right: RaidWindow): boolean {
  return left.start < right.end && right.start < left.end;
}

function runsTogether(windows: readonly RaidWindow[], at: number): boolean {
  const covering = windows.filter(raid => raid.start - RAID_BEFORE_SECONDS <= at && at <= raid.end + RAID_OVERTIME_SECONDS);

  return covering.some((left, index) => covering.slice(index + 1).some(right => overlapsScheduled(left, right)));
}

function placeByName(row: Omit<EventRow, "raid_id">, claimed: ReadonlyMap<number, RaidWindow>, windows: readonly RaidWindow[]): EventRow | null {
  const held: EventRow = { ...row, raid_id: null, ambiguous: row.valid === 1 ? 1 : 0 };

  if (row.bad_binding === true) return held;

  if (row.claimed_raid_id === null || row.claimed_raid_id === undefined) return null;
  const raid = claimed.get(row.claimed_raid_id);

  const unbound = row.package_id === null || row.package_id === undefined;

  const fits = raid !== undefined && raid.start - RAID_BEFORE_SECONDS <= row.at && row.at <= raid.end + RAID_OVERTIME_SECONDS
    && (unbound ? !runsTogether(windows, row.at) : row.package_id?.startsWith(`p${raid.id}-`) === true);

  return fits ? { ...row, raid_id: row.claimed_raid_id, ambiguous: 0 } : held;
}

function placeByTime(row: Omit<EventRow, "raid_id">, windows: readonly RaidWindow[]): EventRow {
  const picked = raidAt(windows, row.at);

  if (picked?.optional === 1) return { ...row, raid_id: picked.id, ambiguous: 0 };

  if (row.valid === 1 && runsTogether(windows, row.at)) return { ...row, raid_id: null, ambiguous: 1 };

  return { ...row, raid_id: picked?.id ?? null, ambiguous: 0 };
}

function raidOfUploadedSlots(row: EventRow, upload: readonly EventRow[]): number | null {
  if (row.bad_binding || row.claimed_raid_id != null || row.package_id != null || row.ambiguous !== 1) return null;
  const slots = new Set(slotsOfPayload(row.payload));
  const raids = new Set<number>();

  for (const other of upload) {
    if (other.raid_id === null || other.valid !== 1) continue;

    if (other.claimed_raid_id !== other.raid_id || (other.kind !== "given" && other.kind !== "award" && other.kind !== "claims")) continue;

    if (slotsOfPayload(other.payload).some(slot => slots.has(slot))) raids.add(other.raid_id);
  }

  return raids.size === 1 ? [...raids][0] ?? null : null;
}

function withRaid(row: EventRow, raidId: number | null): EventRow {
  return raidId === null ? row : { ...row, raid_id: raidId, ambiguous: 0 };
}

const PACKAGE_LEAD_SECONDS = 7_200;

const AMBIGUOUS_NOTE_SECONDS = 3 * 86_400;

const STATE_READ_TRIES = 3;

interface EventRow {
  readonly position: number;
  readonly seq: number;
  readonly kind: string;
  readonly at: number;
  readonly payload: string;
  readonly valid: 0 | 1;
  readonly raid_id: number | null;
  readonly projection?: ReturnType<typeof craftProjection>;
  readonly claimed_raid_id?: number | null;
  readonly package_id?: string | null;
  readonly rseq?: number | null;
  readonly bad_binding?: boolean;
  readonly ambiguous?: 0 | 1;
}

function countRateTries(
  now: string,
  buckets: readonly (readonly [string, number])[],
): Effect.Effect<number | null, D1Failed, AddonSyncStore> {
  if (buckets.length === 0) return Effect.succeed(null);

  return Effect.gen(function* () {
    const nowMs = Date.parse(now);
    const window = Math.floor(nowMs / LINK_WINDOW_MS);
    const windowEnd = (window + 1) * LINK_WINDOW_MS;
    const expiresAt = new Date(windowEnd).toISOString();

    for (const [label, limit] of buckets) {
      const bucket = yield* sha256(`${label}:${window}`);
      const allowed = yield* withSyncStore(store => store.incrementRateBucket(bucket, expiresAt, limit));

      if (!allowed) return Math.ceil((windowEnd - nowMs) / 1000);
    }

    return null;
  });
}

const countTries = (
  now: string,
  buckets: readonly (readonly [string, number])[],
): Effect.Effect<boolean, D1Failed, AddonSyncStore> =>
  countRateTries(now, buckets).pipe(Effect.map(retry => retry === null));

export function countAddonAddress(
  service: AddonMemberService,
  address: string,
  now: string,
): Effect.Effect<number | null, D1Failed, AddonSyncStore> {
  return countRateTries(now, [[`addon-${service}-ip:${address}`, MEMBER_ACCESS_TRIES_PER_ADDRESS]]);
}

export function countAddonMember(
  service: AddonMemberService,
  memberId: string,
  now: string,
): Effect.Effect<number | null, D1Failed, AddonSyncStore> {
  return countRateTries(now, [[`addon-${service}-member:${memberId}`, MEMBER_LIMITS[service]]]);
}

export function authenticateAddonUpdateKey(
  key: string,
  now: string,
): Effect.Effect<MemberUpdateKey | null, D1Failed, AddonSyncStore> {
  if (!HEX_64.test(key)) return Effect.succeed(null);

  return Effect.gen(function* () {
    const keyHash = yield* sha256(key);
    const row = yield* withSyncStore(store => store.readUpdateKey(keyHash));

    if (row === null) return null;
    const cutoff = new Date(Date.parse(now) - UPDATE_KEY_TOUCH_MS).toISOString();

    if (row.last_used_at === null || row.last_used_at <= cutoff) {
      yield* withSyncStore(store => store.touchUpdateKey(keyHash, now, cutoff));
    }

    return { memberId: row.member_id, keyHash };
  });
}

export function issueLinkCode(
  memberId: string,
  now: string,
  callKey: string | null = null,
): Effect.Effect<
  | { readonly outcome: "ok"; readonly code: string; readonly expiresAt: string }
  | { readonly outcome: "not_allowed" }
  | { readonly outcome: "repeat"; readonly sent: boolean | null },
  D1Failed,
  AddonSyncStore
> {
  return Effect.gen(function* () {
    const member = yield* withSyncStore(store => store.readSyncMember(memberId));

    if (member === null || !maySync(member)) return { outcome: "not_allowed" };
    const code = randomCode();
    const expiresAt = new Date(Date.parse(now) + LINK_CODE_MINUTES * 60_000).toISOString();
    const dayAgo = new Date(Date.parse(now) - 86_400_000).toISOString();
    const codeHash = yield* sha256(code.replace("-", ""));
    const inserted = yield* withSyncStore(store => store.insertLinkCode({ dayAgo, codeHash, memberId, now, expiresAt, callKey }));

    if (inserted) return { outcome: "ok", code, expiresAt };
    const dmSent = yield* withSyncStore(store => store.readLinkCodeDelivery(memberId, callKey));

    return { outcome: "repeat", sent: dmSent === null ? null : dmSent === 1 };
  });
}

export const recordLinkDelivery = (memberId: string, callKey: string, sent: boolean): Effect.Effect<void, D1Failed, AddonSyncStore> =>
  withSyncStore(store => store.recordLinkDelivery(memberId, callKey, sent));

export const allowLinkAttempt = (clientAddress: string, now: string): Effect.Effect<boolean, D1Failed, AddonSyncStore> =>
  countTries(now, [[`addon-link:${clientAddress}`, LINK_TRIES_PER_ADDRESS], ["addon-link", LINK_TRIES_TOTAL]]);

export const allowLinkStart = (clientAddress: string, now: string): Effect.Effect<boolean, D1Failed, AddonSyncStore> =>
  countTries(now, [[`addon-link-start:${clientAddress}`, LINK_TRIES_PER_ADDRESS], ["addon-link-start", LINK_TRIES_TOTAL]]);

export const allowLinkPoll = (clientAddress: string, requestId: string, now: string): Effect.Effect<boolean, D1Failed, AddonSyncStore> =>
  countTries(now, [[`addon-link-poll:${clientAddress}`, POLL_TRIES_PER_ADDRESS], [`addon-link-poll:${requestId}`, POLL_TRIES_PER_REQUEST]]);

export const maySyncMember = (memberId: string): Effect.Effect<boolean, D1Failed, AddonSyncStore> =>
  withSyncStore(store => store.readSyncMember(memberId)).pipe(Effect.map(member => member !== null && maySync(member)));

export const allowInstallStart = (clientAddress: string, now: string): Effect.Effect<boolean, D1Failed, AddonSyncStore> =>
  countTries(now, [[`addon-install-start:${clientAddress}`, LINK_TRIES_PER_ADDRESS], ["addon-install-start", INSTALL_TRIES_TOTAL]]);

export const allowInstallPoll = (clientAddress: string, requestId: string, now: string): Effect.Effect<boolean, D1Failed, AddonSyncStore> =>
  countTries(now, [[`addon-install-poll:${clientAddress}`, POLL_TRIES_PER_ADDRESS], [`addon-install-poll:${requestId}`, POLL_TRIES_PER_REQUEST]]);

export const mayInstallMember = (memberId: string): Effect.Effect<boolean, D1Failed, AddonSyncStore> =>
  withSyncStore(store => store.isActiveMember(memberId));

function startRequest(
  method: "startInstallRequest" | "startLinkRequest",
  installName: string,
  now: string,
): Effect.Effect<{ readonly requestId: string; readonly pollSecret: string; readonly expiresIn: number }, D1Failed, AddonSyncStore> {
  return Effect.gen(function* () {
    const requestId = randomHex(16);
    const pollSecret = randomHex(32);
    const dayAgo = new Date(Date.parse(now) - 86_400_000).toISOString();
    const expiresAt = new Date(Date.parse(now) + LINK_CODE_MINUTES * 60_000).toISOString();
    const secretHash = yield* sha256(pollSecret);

    yield* withSyncStore(store => store[method]({ dayAgo, requestId, secretHash, installName, now, expiresAt }));

    return { requestId, pollSecret, expiresIn: LINK_CODE_MINUTES * 60 };
  });
}

export function startInstallRequest(installName: string, now: string) {
  return startRequest("startInstallRequest", installName, now);
}

export function readInstallRequest(
  requestId: string,
  viewerId: string,
  now: string,
): Effect.Effect<LinkRequestView | null, D1Failed, AddonSyncStore> {
  return withSyncStore(store => store.readInstallRequest(requestId)).pipe(Effect.map(row => {
    if (row === null) return null;

    if (row.confirmed_at === null) return { installName: row.install_name, state: row.expires_at <= now ? "expired" : "open" };

    return { installName: row.install_name, state: row.member_id === viewerId && row.expires_at > now ? "confirmed" : "expired" };
  }));
}

export function confirmInstallRequest(
  requestId: string,
  memberId: string,
  now: string,
): Effect.Effect<"ok" | "not_allowed" | "gone", D1Failed, AddonSyncStore> {
  return Effect.gen(function* () {
    if (yield* withSyncStore(store => store.confirmInstallRequest(requestId, memberId, now))) return "ok";

    return (yield* withSyncStore(store => store.isActiveMember(memberId))) ? "gone" : "not_allowed";
  });
}

export function pollInstallRequest(
  requestId: string,
  pollSecret: string,
  now: string,
): Effect.Effect<InstallPoll, D1Failed, AddonSyncStore> {
  return Effect.gen(function* () {
    const row = yield* withSyncStore(store => store.readInstallRequestForPoll(requestId));

    if (row === null || row.secret_hash !== (yield* sha256(pollSecret)) || row.consumed_at !== null || row.expires_at <= now) return { status: "expired" };

    if (row.member_id === null) return { status: "pending" };
    const grant = randomHex(32);
    const updateKey = randomHex(32);
    const grantHash = yield* sha256(grant);
    const keyHash = yield* sha256(updateKey);
    const grantExpiresAt = new Date(Date.parse(now) + GRANT_MINUTES * 60_000).toISOString();
    const updated = yield* withSyncStore(store => store.consumeInstallRequest({ now, grantHash, grantExpiresAt, requestId, keyHash }));

    return updated ? { status: "ready", grant, expires_in: GRANT_MINUTES * 60, update_key: updateKey } : { status: "expired" };
  });
}

export const allowUpdateKeyUse = (clientAddress: string, now: string): Effect.Effect<boolean, D1Failed, AddonSyncStore> =>
  countTries(now, [[`addon-update-key:${clientAddress}`, UPDATE_KEY_USES_PER_ADDRESS]]);

export const allowInstallForget = (clientAddress: string, now: string): Effect.Effect<boolean, D1Failed, AddonSyncStore> =>
  countTries(now, [[`addon-install-forget:${clientAddress}`, LINK_TRIES_PER_ADDRESS], ["addon-install-forget", FORGET_TRIES_TOTAL]]);

export function forgetUpdateKey(key: string): Effect.Effect<boolean, D1Failed, AddonSyncStore> {
  if (!HEX_64.test(key)) return Effect.succeed(false);

  return Effect.flatMap(sha256(key), keyHash => withSyncStore(store => store.deleteUpdateKey(keyHash)));
}

export function authenticateGrant(
  grant: string,
  now: string,
): Effect.Effect<{ readonly memberId: string } | null, D1Failed, AddonSyncStore> {
  if (!HEX_64.test(grant)) return Effect.succeed(null);

  return Effect.gen(function* () {
    const grantHash = yield* sha256(grant);
    const memberId = yield* withSyncStore(store => store.readGrantMember(grantHash, now));

    return memberId === null ? null : { memberId };
  });
}

export function startLinkRequest(installName: string, now: string) {
  return startRequest("startLinkRequest", installName, now);
}

export function readLinkRequest(
  requestId: string,
  viewerId: string,
  now: string,
): Effect.Effect<LinkRequestView | null, D1Failed, AddonSyncStore> {
  return withSyncStore(store => store.readLinkRequest(requestId)).pipe(Effect.map(row => {
    if (row === null) return null;

    if (row.confirmed_at === null) return { installName: row.install_name, state: row.expires_at <= now ? "expired" : "open" };
    const active = row.expires_at > now && (row.consumed_at === null || row.device_id !== null);

    return { installName: row.install_name, state: row.member_id === viewerId && active ? "confirmed" : "expired" };
  }));
}

export function confirmLinkRequest(
  requestId: string,
  memberId: string,
  now: string,
): Effect.Effect<"ok" | "not_allowed" | "gone", D1Failed, AddonSyncStore> {
  return Effect.gen(function* () {
    const member = yield* withSyncStore(store => store.readSyncMember(memberId));

    if (member === null || !maySync(member)) return "not_allowed";

    return (yield* withSyncStore(store => store.confirmLinkRequest(requestId, memberId, now))) ? "ok" : "gone";
  });
}

export function pollLinkRequest(
  requestId: string,
  pollSecret: string,
  now: string,
): Effect.Effect<LinkPoll, D1Failed, AddonSyncStore> {
  return Effect.gen(function* () {
    const row = yield* withSyncStore(store => store.readLinkRequestForPoll(requestId));

    if (row === null || row.secret_hash !== (yield* sha256(pollSecret)) || row.consumed_at !== null || row.expires_at <= now) return { status: "expired" };

    if (row.member_id === null) return { status: "pending" };
    const token = randomHex(32);
    const deviceId = crypto.randomUUID();
    const tokenHash = yield* sha256(token);

    yield* withSyncStore(store => store.consumeLinkRequest({ deviceId, tokenHash, now, requestId }));
    const displayName = yield* withSyncStore(store => store.readDeviceDisplayName(deviceId));

    return displayName === null ? { status: "expired" } : { status: "linked", token, member: displayName };
  });
}

export function redeemLinkCode(
  rawCode: string,
  installName: string,
  now: string,
): Effect.Effect<{ readonly outcome: "ok"; readonly token: string; readonly member: string } | { readonly outcome: "bad_code" }, D1Failed, AddonSyncStore> {
  const code = normalizeLinkCode(rawCode);

  if (code === null) return Effect.succeed({ outcome: "bad_code" });

  return Effect.gen(function* () {
    const codeHash = yield* sha256(code);
    const token = randomHex(32);
    const deviceId = crypto.randomUUID();
    const tokenHash = yield* sha256(token);

    yield* withSyncStore(store => store.redeemLinkCode({ deviceId, tokenHash, installName, now, codeHash }));
    const displayName = yield* withSyncStore(store => store.readDeviceDisplayName(deviceId));

    return displayName === null ? { outcome: "bad_code" } : { outcome: "ok", token, member: displayName };
  });
}

export const revokeDevices = (memberId: string, now: string): Effect.Effect<number, D1Failed, AddonSyncStore> =>
  withSyncStore(store => store.revokeDevices(memberId, now));

export function authenticateAddonDevice(
  token: string,
): Effect.Effect<{ readonly outcome: "ok"; readonly device: AddonDevice } | { readonly outcome: "unknown" | "not_allowed" }, D1Failed, AddonSyncStore> {
  if (!HEX_64.test(token)) return Effect.succeed({ outcome: "unknown" });

  return Effect.gen(function* () {
    const tokenHash = yield* sha256(token);
    const row = yield* withSyncStore(store => store.readDeviceByToken(tokenHash));

    if (row === null) return { outcome: "unknown" };

    if (!maySync(row)) return { outcome: "not_allowed" };

    return { outcome: "ok", device: { id: row.id, memberId: row.member_id, displayName: row.display_name } };
  });
}

export function syncAddonCrafts(
  bucket: CraftSnapshotBucket | undefined,
  key: MemberUpdateKey,
  body: CraftSyncBody,
  now: string,
): Effect.Effect<CraftSyncReply | null, D1Failed, CraftStore | MemberKeyStore> {
  return Effect.gen(function* () {
    const nowSeconds = toUnix(now);
    const results = yield* applyMemberCrafts(key, body.operations, now, nowSeconds);

    if (results === null) return null;
    let headers = yield* readCraftHeaders(nowSeconds);
    let serialized = JSON.stringify(headers);
    let etag = `c1-${yield* sha256(serialized)}`;

    if (body.known_etag === etag && !results.some(result => result.status === "applied")) {
      return (yield* isMemberKeyLive(key)) ? { changed: false, etag, results } : null;
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      const cacheKey = `${CRAFT_SNAPSHOT_PREFIX}v1/${etag}.json`;

      const stored: AddonCraftState | undefined = bucket === undefined
        ? undefined
        : yield* Effect.tryPromise({
            try: async () => {
              const object = await bucket.get(cacheKey);

              if (object === null) return undefined;

              return Option.getOrUndefined(decodeCachedCraftState(new TextDecoder().decode(await object.arrayBuffer())));
            },
            catch: cause => cause,
          }).pipe(Effect.catch(error => Effect.sync(() => {
            console.warn(JSON.stringify({ event: "addon_sync_recovery", operation: "get_cache", code: classifyFailure(error) }));

            return undefined;
          })));

      const snapshot = stored === undefined ? yield* assembleCraftState(headers) : { state: stored, missingBook: false };
      const current = yield* readCraftHeaders(nowSeconds);
      const currentSerialized = JSON.stringify(current);

      if (snapshot !== undefined && !snapshot.missingBook && currentSerialized === serialized) {
        if (stored === undefined && bucket !== undefined) {
          yield* Effect.tryPromise({
            try: () => bucket.put(cacheKey, new TextEncoder().encode(JSON.stringify(snapshot.state))),
            catch: cause => cause,
          }).pipe(
            Effect.asVoid,
            Effect.catch(error => Effect.sync(() => {
              console.warn(JSON.stringify({ event: "addon_sync_recovery", operation: "put_cache", code: classifyFailure(error) }));
            })),
          );
        }

        return (yield* isMemberKeyLive(key)) ? { changed: true, etag, crafts: snapshot.state, results } : null;
      }

      if (!(yield* isMemberKeyLive(key))) return null;
      headers = current;
      serialized = currentSerialized;
      etag = `c1-${yield* sha256(serialized)}`;
    }

    return yield* Effect.fail(new D1Failed({ operation: "addon-sync.syncAddonCrafts", cause: new Error("Craft headers changed during member sync") }));
  });
}

export const installOwner = (installId: string): Effect.Effect<string | null, D1Failed, AddonSyncStore> =>
  withSyncStore(store => store.readInstallOwner(installId));

export const ackedSeq = (installId: string): Effect.Effect<number, D1Failed, AddonSyncStore> =>
  withSyncStore(store => store.readAckedSeq(installId));

function ackedInstalls(deviceId: string): Effect.Effect<Readonly<Record<string, number>>, D1Failed, AddonSyncStore> {
  return Effect.gen(function* () {
    const installs = yield* withSyncStore(store => store.readDeviceInstalls(deviceId));
    const acked: Record<string, number> = {};

    for (const installId of installs) acked[installId] = yield* withSyncStore(store => store.readAckedSeq(installId));

    return acked;
  });
}

function storedRaidOfSlot(slot: string, installId: string): Effect.Effect<number | null, D1Failed, AddonSyncStore> {
  const own = isLegacySlot(slot) ? 1 : 0;

  return withSyncStore(store => store.readStoredRaidOfSlot(own, installId, slot));
}

function raidOfSlot(row: EventRow, upload: readonly EventRow[], installId: string): Effect.Effect<number | null, D1Failed, AddonSyncStore> {
  return Effect.gen(function* () {
    const content = yield* tryDecode("addon-sync.raidOfSlot", () => decodeEventContent(JSON.parse(row.payload)));

    if (Option.isNone(content) || (content.value.kind !== "given" && content.value.kind !== "award" && content.value.kind !== "claims") || content.value.slot_key === null || content.value.slot_key === undefined) return null;
    const slot = content.value.slot_key;
    const stored = yield* storedRaidOfSlot(slot, installId);

    if (stored !== null) return stored;
    let first: { readonly at: number; readonly rank: number; readonly raidId: number } | null = null;

    for (const other of upload) {
      if (other.raid_id === null || other.valid !== 1 || (other.kind !== "award" && other.kind !== "claims" && other.kind !== "loot_seen")) continue;
      const known = yield* tryDecode("addon-sync.raidOfSlot.upload", () => decodeEventContent(JSON.parse(other.payload)));

      if (Option.isNone(known)) continue;
      const names = known.value.kind === "loot_seen" ? known.value.items.map(item => item.slot_key) : known.value.kind === "award" || known.value.kind === "claims" ? [known.value.slot_key] : [];

      const rank = Match.value(other.kind).pipe(
        Match.when("loot_seen", () => 0),
        Match.when("claims", () => 1),
        Match.orElse(() => 2),
      );

      if (names.includes(slot) && (first === null || other.at < first.at || (other.at === first.at && rank < first.rank))) first = { at: other.at, rank, raidId: other.raid_id };
    }

    return first?.raidId ?? null;
  });
}

function holdForeignLegacy(row: EventRow, installId: string): Effect.Effect<EventRow, D1Failed, AddonSyncStore> {
  return Effect.gen(function* () {
    for (const slot of slotsOfPayload(row.payload).filter(isLegacySlot)) {
      if (yield* withSyncStore(store => store.hasLegacySlotElsewhere(row.raid_id, installId, slot))) return { ...row, raid_id: null, ambiguous: 1 };
    }

    return row;
  });
}

function raidOfLootWindow(row: EventRow, installId: string): Effect.Effect<number | null, D1Failed, AddonSyncStore> {
  return Effect.gen(function* () {
    const content = yield* tryDecode("addon-sync.raidOfLootWindow", () => decodeEventContent(JSON.parse(row.payload)));

    if (Option.isNone(content) || content.value.kind !== "loot_seen") return null;

    for (const item of content.value.items) {
      const stored = yield* storedRaidOfSlot(item.slot_key, installId);

      if (stored !== null) return stored;
    }

    return null;
  });
}

function raidWindows(times: readonly number[], leadSeconds = RAID_BEFORE_SECONDS): Effect.Effect<readonly RaidWindow[], D1Failed, AddonSyncStore> {
  if (times.length === 0) return Effect.succeed([]);

  return withSyncStore(store => store.readRaidWindows(leadSeconds, Math.max(...times), RAID_OVERTIME_SECONDS, Math.min(...times)));
}

function claimedRaidWindows(rows: readonly Pick<EventRow, "claimed_raid_id">[]): Effect.Effect<ReadonlyMap<number, RaidWindow>, D1Failed, AddonSyncStore> {
  const ids = [...new Set(rows.flatMap(row => (row.claimed_raid_id === null || row.claimed_raid_id === undefined ? [] : [row.claimed_raid_id])))];

  if (ids.length === 0) return Effect.succeed(new Map());

  return withSyncStore(store => store.readClaimedRaidWindows(JSON.stringify(ids))).pipe(
    Effect.map(found => new Map(found.map(raid => [raid.id, raid]))),
  );
}

function packageRaid(
  deviceId: string | null,
  nowSeconds: number,
  asked: number | null,
  uploaded: number | null,
): Effect.Effect<{ readonly raid: RaidWindow | null; readonly stamped: boolean }, D1Failed, AddonSyncStore> {
  return Effect.gen(function* () {
    const windows = yield* raidWindows([nowSeconds], PACKAGE_LEAD_SECONDS);

    if (asked !== null) {
      const named = windows.find(window => window.id === asked);

      if (named?.optional === 1) return { raid: null, stamped: false };

      if (named !== undefined) return { raid: named, stamped: true };
    }

    let chosen = raidAt(windows, nowSeconds);
    const near = windows.filter(window => window.start - RAID_BEFORE_SECONDS <= nowSeconds && nowSeconds <= window.end + RAID_OVERTIME_SECONDS);

    if (deviceId !== null && near.some(window => window.optional === 1) && near.some(window => window.optional === 0)) {
      const signedIds = yield* withSyncStore(store => store.readSignedRaidsForDevice(deviceId, JSON.stringify(near.map(window => window.id))));
      const own = near.filter(window => signedIds.includes(window.id));

      if (own.length > 0 && own.every(window => window.optional === 1)) return { raid: null, stamped: false };

      if (own.length > 0 && own.every(window => window.optional === 0)) chosen = raidAt(own, nowSeconds) ?? own[0] ?? chosen;
    }

    if (chosen?.optional === 1) return { raid: null, stamped: false };
    const scheduled = windows.filter(window => window.optional === 0);
    const baseline = chosen ?? scheduled[0] ?? null;

    if (baseline === null) return { raid: null, stamped: false };
    const candidates = scheduled.filter(window => overlapsScheduled(window, baseline));

    if (candidates.length > 1 && deviceId !== null) {
      const ids = JSON.stringify(candidates.map(window => window.id));
      const signed = yield* withSyncStore(store => store.readSignedRaidsForDevice(deviceId, ids));
      const own = signed.length === 1 ? candidates.find(window => window.id === signed[0]) : undefined;

      if (own !== undefined) return { raid: own, stamped: true };

      const crew = yield* withSyncStore(store => store.readDeviceMemberCrew(deviceId));
      const ofCrew = isCrewSlug(crew) ? candidates.filter(window => crewOfRaidTitle(window.title) === crew) : [];

      if (ofCrew.length === 1 && ofCrew[0] !== undefined) return { raid: ofCrew[0], stamped: true };

      const sent = candidates.find(window => window.id === uploaded);

      if (sent !== undefined) return { raid: sent, stamped: true };

      const lastRaidId = yield* withSyncStore(store => store.readLastDeviceEventRaid(deviceId, ids));
      const previous = candidates.find(window => window.id === lastRaidId);

      if (previous !== undefined) return { raid: previous, stamped: true };

      return { raid: chosen === null ? scheduled[0] ?? null : chosen, stamped: false };
    }

    return { raid: chosen === null ? scheduled[0] ?? null : chosen, stamped: true };
  });
}

function bindState(
  deviceId: string,
  installId: string,
  version: string,
  now: string,
  raid: RaidWindow | null,
  packageID: string | null,
  chain: ChainSnapshot | undefined,
): Effect.Effect<boolean, D1Failed, AddonSyncStore> {
  const pkg = raid === null || packageID === null || chain === undefined
    ? null
    : { raidId: raid.id, packageId: packageID, snapshotId: chain.snapshot.id, dataSchema: ADDON_STATE_SCHEMA };

  return withSyncStore(store => store.bindState({ deviceId, installId, version, now, pkg })).pipe(
    Effect.map(result => chain === undefined ? result.saved : result.bound),
  );
}

function packageItemSeasons(chain: ChainSnapshot | undefined): Effect.Effect<readonly ItemSeasonEntry[], D1Failed, QmItemsStore | AddonSyncStore> {
  return Effect.gen(function* () {
    const live = yield* Effect.flatMap(QmItemsStore, store => store.itemSeasonEntries());
    const frozen = chain?.precursor_seasons;

    if (chain === undefined || frozen === undefined || chain.chains.length === 0) return live;
    const seenIds = new Set(frozen.by_id.map(row => row.item_id));
    const missingIds = [...new Set(chain.chains.map(row => row.precursor_id))].filter(id => !seenIds.has(id));
    const currentMissingNames = new Map<number, string>();

    if (missingIds.length > 0) {
      const rows = yield* withSyncStore(store => store.readItemNamesByIds(JSON.stringify(missingIds)));

      for (const row of rows) currentMissingNames.set(row.item_id, row.name);
    }

    return applyFrozenPrecursorSeasons(live, chain.chains, frozen, currentMissingNames);
  });
}

function raidRosterNames(raidId: number): Effect.Effect<readonly string[], D1Failed, AddonSyncStore> {
  return withSyncStore(store => store.readRaidRosterEvents(raidId)).pipe(Effect.map(rows => {
    const events: StoredEvent[] = [];

    for (const row of rows) {
      const content = parseEventContent(row.payload);

      if (content !== null) events.push({ eventId: row.event_id, installId: row.install_id, seq: row.seq, at: row.at, memberId: row.member_id, content });
    }

    return mergeEvidence(events, indexCharacters([])).rosterNames;
  }));
}

function stateLedgers(
  seasonId: number | null,
  enrollees: readonly Enrollee[],
  names: ReadonlyMap<string, string>,
): Effect.Effect<{ readonly view: AddonState["ledgers"]; readonly nextTurns: AddonState["next_turns"]; readonly members: ReadonlySet<string> }, D1Failed, QuartermasterStore> {
  return Effect.gen(function* () {
    const accounts = seasonId === null ? new Map<Ledger, ReadonlyMap<string, LedgerRecord>>() : yield* seasonAccounts(seasonId);
    const { ledgers, nextTurns } = withNewMembers(accounts, LEDGERS, seasonId === null ? [] : enrollees, ZERO);

    const view = (ledger: Ledger) => [...ledgers.get(ledger) ?? []]
      .flatMap(([memberId, record]) => {
        const name = names.get(memberId);

        return name === undefined ? [] : [{ name, credit: `${record.credit.num}/${record.credit.den}`, turn: record.turn }];
      })
      .sort((left, right) => left.turn - right.turn);

    return {
      view: { ordinary: view("ordinary"), prized: view("prized"), offspec: view("offspec") },
      nextTurns,
      members: new Set([...ledgers.values()].flatMap(records => [...records.keys()])),
    };
  });
}

function readState(
  deviceId: string | null,
  now: string,
  options: StateOptions,
): Effect.Effect<{ readonly state: AddonState; readonly season: { readonly id: number; readonly ledger_revision: number } | null }, D1Failed, SyncStores> {
  return Effect.gen(function* () {
    const nowSeconds = toUnix(now);
    const choice = yield* packageRaid(deviceId, nowSeconds, options.raidId ?? null, options.uploadedRaidId ?? null);
    let raid = choice.raid;
    let lockAt = raid === null ? now : new Date(raid.start * 1000).toISOString();
    let snapshot = raid === null ? null : yield* raidSnapshot({ id: raid.id, startsAt: lockAt }, now);
    const season = yield* currentSeason();
    let chain = snapshot?.legendary;
    const frozenSeasonId = chain?.precursor_seasons?.raid_season_id;

    let packageSeason: { readonly id: number; readonly ledger_revision: number } | null = season;

    if (frozenSeasonId === null) packageSeason = null;
    else if (frozenSeasonId !== undefined && frozenSeasonId !== season?.id)
      packageSeason = yield* withSyncStore(store => store.readSeasonRevision(frozenSeasonId));

    const packageID = raid === null || !choice.stamped ? null : packageId(raid.id, packageSeason?.id ?? null);
    const version = Option.getOrUndefined(decodeAddonVersion(options.addonVersion));
    const capable = version != null && meetsWriterVersion(version, MIN_CHAIN_WRITER_VERSION);

    const chainCheckAt = raid === null ? null : raid.start - RAID_BEFORE_SECONDS;
    const willHaveChains = chainCheckAt !== null && snapshot === null && (yield* withSyncStore(store => store.hasActiveChainAt(chainCheckAt)));
    const knownInstall = deviceId !== null && options.installId != null && isInstallId(options.installId);

    const bound = knownInstall && version != null && (!chain || (capable && packageID !== null))
      && (yield* bindState(deviceId, options.installId, version, now, raid, packageID, chain));

    if (willHaveChains || (chain !== undefined && !bound)) {
      raid = null;
      chain = undefined;
      snapshot = null;
      lockAt = now;
      packageSeason = season;
    }

    const characters = snapshot?.characters ?? (yield* withSyncStore(store => store.readActiveRaidCharacters()));
    const members = yield* withSyncStore(store => store.readActiveMembersWithMain());

    const prized = snapshot === null
      ? yield* Effect.flatMap(QmItemsStore, store => store.prizedList())
      : prizedListOf([...snapshot.prized_ids, ...(chain?.chains.map(row => row.precursor_id) ?? [])], snapshot.prized);

    const ledgerNames = new Map(members.map(member => [member.id, member.main ?? member.display_name]));

    for (const row of characters) if (row.is_main === 1) ledgerNames.set(row.member_id, `${row.first_name} ${row.last_name}`);
    const enrollees = snapshot?.enrollees ?? (yield* raidEnrollees(lockAt));
    const ledgers = yield* stateLedgers(packageSeason?.id ?? null, enrollees, ledgerNames);
    const counts = snapshot === null ? yield* creditedRaidCounts(lockAt, null, { kind: "internal" }) : new Map(Object.entries(snapshot.credited));

    const notes: string[] = [];

    if (deviceId !== null) {
      const held = yield* withSyncStore(store => store.countAmbiguousEventsSince(deviceId, nowSeconds - AMBIGUOUS_NOTE_SECONDS));

      if (held > 0) notes.push(`${held} uploaded event${held === 1 ? "" : "s"} did not fit one raid and ${held === 1 ? "is" : "are"} kept for an officer to check`);
    }

    const index = raid === null ? null : indexCharacters(characters);

    if (raid !== null && index !== null) {
      const missing = (yield* raidRosterNames(raid.id)).filter(name => index.resolve(name) === null);

      if (missing.length > 0) notes.push(`${missing.length} name${missing.length === 1 ? "" : "s"} in the group ${missing.length === 1 ? "has" : "have"} no character: ${missing.slice(0, 6).join(", ")}${missing.length > 6 ? ", ..." : ""}`);
      notes.push(...(yield* settlementNotes(raid.id)));
    }

    const wireChain = chain === undefined ? undefined : wireChainSnapshot(chain);
    const acked = deviceId === null ? {} : yield* ackedInstalls(deviceId);
    const itemSeasons = yield* packageItemSeasons(chain);
    const awards = raid === null || index === null ? [] : yield* settlementAwards(raid.id, now, index, chain ?? null);
    const records = yield* readAddonRecords(raid?.id ?? null);

    const base: AddonState = {
      schema: capable ? ADDON_STATE_SCHEMA : 2,
      ...wireChain,
      generated_at: nowSeconds,
      acked,
      guild: "Tiger Team",
      raid: raid === null ? null : { id: raid.id, title: raid.title, starts_at: raid.start, ends_at: raid.end },
      package_id: raid === null ? null : packageID,
      characters: characters.filter(row => packageSeason === null || ledgers.members.has(row.member_id))
        .map(row => ({
          name: `${row.first_name} ${row.last_name}`, member: row.display_name, member_id: row.member_id, class: normalizeChainClass(row.class), main: row.is_main === 1,
          role: normalizeChainRole(row.role), spec: row.spec.trim().toLowerCase(), qualified: (counts.get(row.member_id) ?? 0) >= QUALIFYING_RAIDS,
        })),
      prized: [...dataLuaEntries(prized)],
      item_seasons: itemSeasons,
      season: packageSeason === null ? null : { id: packageSeason.id, ledger_revision: packageSeason.ledger_revision },
      ledgers: ledgers.view,
      next_turns: ledgers.nextTurns,
      awards,
      notes,
      records,
    };

    const reports = chain === undefined ? undefined : yield* withSyncStore(store => store.readChainReports());

    let state: AddonState = base;

    if (reports !== undefined) {
      const raidReports = [];

      for (const { raid_id, state: reportState, gaps } of reports) {
        const parsedGaps = yield* tryDecode("addon-sync.decodeReportGaps", () => decodeReportGaps(JSON.parse(gaps)));

        raidReports.push({
          raid_id,
          state: reportState,
          writers: parsedGaps.map(row => ({
            install_id: row.installId, through_rseq: row.through, unknown_tail: row.unknownTail, lost: row.lost,
            missing: row.missing.map(([first, last]) => ({ first, last })),
          })),
        });
      }

      state = { ...base, raid_reports: raidReports };
    }

    if (deviceId === null) return { state, season };
    const baseBytes = new TextEncoder().encode(JSON.stringify({ acked_seq: 2_000_000_000, state })).length;
    const crafts = yield* craftState(nowSeconds, MAX_ADDON_REPLY_BYTES - baseBytes);

    return { state: crafts === undefined ? state : { ...state, crafts }, season };
  });
}

const isJsonRecord = Schema.is(rawEventSchema);

function canonicalJson(value: Schema.Json): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;

  if (isJsonRecord(value)) {
    const keys = Object.keys(value).sort();

    return `{${keys.flatMap(key => value[key] === undefined ? [] : [`${JSON.stringify(key)}:${canonicalJson(value[key])}`]).join(",")}}`;
  }

  return JSON.stringify(value);
}

const decodeSeqOnly = Schema.decodeUnknownOption(Schema.Struct({
  seq: Schema.Finite.check(Schema.isInt(), Schema.isGreaterThan(0)),
}));

export function storeAddonEvents(
  device: AddonDevice,
  installId: string,
  events: readonly RawEvent[],
  now: string,
  importedBy: string | null = null,
  retries = 2,
): Effect.Effect<StoreResult, D1Failed, SyncStores> {
  return Effect.gen(function* () {
    const owner = yield* installOwner(installId);

    if (owner !== null && owner !== device.id) return { stored: 0, rejected: 0, raids: [], refused: "install_in_use" };

    const rows: Omit<EventRow, "raid_id">[] = [];
    const craftRows: EventRow[] = [];
    const evidenceRows: EventRow[] = [];
    const nowSeconds = toUnix(now);
    let resolveCraftCharacter: Effect.Success<ReturnType<typeof craftCharacters>> | undefined;
    let rejected = 0;

    const sequences = new Map<number, string>();

    for (const [position, raw] of events.entries()) {
      const seqOnly = decodeSeqOnly(raw);

      if (Option.isSome(seqOnly)) {
        const fingerprint = canonicalJson(raw);
        const prior = sequences.get(seqOnly.value.seq);

        if (prior !== undefined) {
          if (prior !== fingerprint) return { stored: 0, rejected: 0, raids: [], refused: "conflicting_seq" };
          continue;
        }

        sequences.set(seqOnly.value.seq, fingerprint);
      }

      const envelope = decodeEnvelope(raw);

      if (Option.isNone(envelope)) {
        rejected += 1;
        continue;
      }

      const head = envelope.value;

      if (head.kind === "crafts") {
        const scan = parseCraftEvent(raw, nowSeconds);
        const base = { ...head, position, raid_id: null };

        if (!scan.ok) {
          craftRows.push({ ...base, valid: 0, payload: JSON.stringify({ reason: scan.reason }) });
          continue;
        }

        if (resolveCraftCharacter === undefined) resolveCraftCharacter = yield* craftCharacters();
        const character = resolveCraftCharacter(scan.event.character);
        const receipt = { op: scan.event.op, profession: scan.event.profession, scanned_at: scan.event.scanned_at, hash: scan.event.hash, reason: "unresolved_character" };
        const row: EventRow = { ...base, valid: 1, payload: JSON.stringify(receipt) };

        craftRows.push(character === null ? row : { ...row, projection: craftProjection(scan.event, character) });
        continue;
      }

      if (head.kind === "strategy_edit") {
        const edit = decodeStrategyEdit(raw);

        evidenceRows.push({ ...head, position, raid_id: null, valid: Option.isSome(edit) ? 1 : 0, payload: Option.isSome(edit) ? JSON.stringify(edit.value) : JSON.stringify(raw).slice(0, 4_000) });
        continue;
      }

      if (head.kind === "guild_roster") {
        const scan = decodeGuildRoster(raw);

        evidenceRows.push({ ...head, position, raid_id: null, valid: Option.isSome(scan) ? 1 : 0, payload: Option.isSome(scan) ? JSON.stringify(scan.value) : JSON.stringify({ reason: "invalid_guild_roster" }) });
        continue;
      }

      const content = decodeEventContent(raw);
      const parsedContent = Option.isSome(content) && content.value.kind === head.kind ? content.value : null;

      const binding = decodeBinding(raw);
      const sequence = decodeSequence(raw["rseq"]);

      rows.push({ ...head, position, rseq: Option.getOrNull(sequence), claimed_raid_id: Option.isSome(binding) ? binding.value.raid_id ?? null : null, package_id: Option.isSome(binding) ? binding.value.package_id ?? null : null, bad_binding: Option.isNone(binding), payload: parsedContent !== null ? JSON.stringify(parsedContent) : JSON.stringify(raw).slice(0, 4_000), valid: parsedContent !== null ? 1 : 0 });
    }

    if (rows.length === 0 && craftRows.length === 0 && evidenceRows.length === 0) return { stored: 0, rejected, raids: [] };
    const windows = rows.length === 0 ? [] : yield* raidWindows(rows.map(row => row.at));
    const legacy = [...new Set(rows.flatMap(row => row.valid === 1 ? slotsOfPayload(row.payload).filter(isLegacySlot) : []))];

    if (legacy.length > 0) {
      const aliases = yield* withSyncStore(store => store.readLegacySlotAliases(installId, JSON.stringify(legacy)));

      for (const [index, row] of rows.entries()) {
        if (row.valid !== 1 || aliases.length === 0) continue;

        const touching = windows.filter(raid => row.at >= raid.start - RAID_BEFORE_SECONDS && row.at <= raid.end + RAID_OVERTIME_SECONDS);

        const candidates = aliases.filter(alias => row.claimed_raid_id != null ? alias.raid_id === row.claimed_raid_id
          : touching.length === 0 && row.kind === "given" || touching.some(raid => raid.id === alias.raid_id));

        const renamed = new Map<string, string>();

        for (const match of candidates) {
          if (!candidates.some(other => other.original === match.original && other.slot !== match.slot)) renamed.set(match.original, match.slot);
        }

        if (renamed.size > 0) rows[index] = { ...row, payload: withSlotKeys(row.payload, renamed) };
      }
    }

    const claimed = yield* claimedRaidWindows(rows);
    const inWindow: EventRow[] = rows.map(row => placeByName(row, claimed, windows) ?? placeByTime(row, windows));

    const windowsPlaced: EventRow[] = [];

    for (const row of inWindow) {
      if (row.valid !== 1 || row.kind !== "loot_seen") {
        windowsPlaced.push(row);
        continue;
      }

      const stored = yield* raidOfLootWindow(row, installId);

      windowsPlaced.push(withRaid(row, stored ?? (row.raid_id === null ? raidOfUploadedSlots(row, inWindow) : null)));
    }

    const slotted: EventRow[] = [];

    for (const row of windowsPlaced) {
      slotted.push(row.valid === 1 && (row.kind === "given" || row.kind === "award" || row.kind === "claims")
        ? withRaid(row, yield* raidOfSlot(row, windowsPlaced, installId))
        : row);
    }

    const placed: EventRow[] = [];

    for (const row of slotted) {
      placed.push(row.valid === 1 && row.raid_id !== null ? yield* holdForeignLegacy(row, installId) : row);
    }

    const raids = [...new Set(placed.flatMap(row => (row.raid_id === null ? [] : [row.raid_id])))];
    const ambiguous = placed.filter(row => row.ambiguous === 1).length;

    const ordered = [...placed, ...craftRows, ...evidenceRows].sort((left, right) => left.position - right.position);

    const seenSequences = new Map<number, number | null>();
    const repeatElsewhere = new Set<number>();

    const asserted = new Map(inWindow.flatMap(row => row.valid === 1 && row.rseq != null && row.raid_id != null && row.raid_id === row.claimed_raid_id
      ? [[row.position, row.raid_id] as const] : []));

    const snapshotRaids = yield* Effect.all(
      [...new Set([...raids, ...asserted.values()])].map(id =>
        legendaryRaidSnapshot(id).pipe(Effect.map(snapshot => ({ id, snapshot }))),
      ),
      { concurrency: "unbounded" },
    );

    const chainRaids = new Set(snapshotRaids.flatMap(row => row.snapshot === undefined ? [] : [row.id]));
    const sequenceIncidents: { key: string; raid: number; event: string }[] = [];

    if (chainRaids.size > 0) {
      const existing = yield* withSyncStore(store => store.readExistingEventSequences(installId, JSON.stringify(ordered.map(row => row.seq))));
      const stored = new Set(existing.map(row => row.seq));

      for (const row of existing) seenSequences.set(row.seq, row.raid_id);

      for (const row of ordered) if (!seenSequences.has(row.seq)) seenSequences.set(row.seq, row.raid_id);

      for (const row of placed) {
        const recorded = seenSequences.get(row.seq);
        const raid = asserted.get(row.position);

        if (row.raid_id !== recorded) repeatElsewhere.add(row.position);

        if (raid === undefined || !chainRaids.has(raid) || raid === recorded) continue;

        if (row.raid_id === recorded && !stored.has(row.seq)) continue;

        repeatElsewhere.add(row.position);

        const event = `${installId}:${row.seq}`;

        sequenceIncidents.push({ key: JSON.stringify([raid, "install_sequence_reused", event]), raid, event });
      }
    }

    const [characters, authority] = yield* Effect.all([
      legendaryUploadCharacters(),
      withSyncStore(store => store.readDeviceAuthority(device.id)),
    ], { concurrency: "unbounded" });

    const linkedOfficer = authority?.valid === 1 && ["gm", "officer", "raid_lead"].includes(authority.rank ?? "");

    const withMembers = ordered.map(row => ({
      ...row,
      qm_members_by_name: row.valid === 1 ? resolveLegendaryEventMembers(parseEventContent(row.payload), characters) : "{}",
    }));

    const rawPlans = yield* Effect.all(
      snapshotRaids.map(({ id: raidId, snapshot }) =>
        snapshot === undefined
          ? Effect.succeed(undefined)
          : legendaryIngestPlan(raidId, snapshot, now, {
              installId,
              memberId: device.memberId,
              linkedOfficer,
              importedBy,
              events: withMembers.flatMap(row => row.raid_id === raidId && !repeatElsewhere.has(row.position) ? [{ ...row, received_at: now }] : []),
            }),
      ),
      { concurrency: "unbounded" },
    );

    const plans: readonly LegendaryIngestPlan[] = rawPlans.flatMap(plan => plan === undefined ? [] : [plan]);
    const receiveBatch = crypto.randomUUID();
    const raidlessHolders: RaidlessHolderWrite[] = [];
    let recordedRaidlessHolder = false;

    for (const row of placed) {
      if (repeatElsewhere.has(row.position) || row.raid_id !== null || row.ambiguous !== 1 || row.kind !== "given" || row.valid !== 1) continue;
      const receipt = parseEventContent(row.payload);

      if (receipt?.kind !== "given" || receipt.how === "manual_unclaimed" || receipt.item_id == null ||
        !establishesPhysicalLegendaryReceipt({ authority: receipt.how === "master_loot" ? "unsupported_master" : "unsupported" })) continue;

      const itemId = receipt.item_id;
      const chains = yield* withSyncStore(store => store.readMatchingPrecursorChains(row.at, itemId));
      const chainId = chains.length === 1 ? chains[0] : undefined;

      if (chainId === undefined) continue;
      const recipient = characters.resolve(receipt.to) ?? characters.resolve(receipt.to.split("-")[0] ?? "");
      const eventId = `${installId}:${row.seq}`;

      if (recipient !== null) recordedRaidlessHolder = true;
      raidlessHolders.push({ chainId, recipientMemberId: recipient?.memberId ?? null, eventId });
    }

    const commitAttempt = yield* withSyncStore(store => store.commitStoreEvents({
      installId,
      deviceId: device.id,
      memberId: device.memberId,
      now,
      importedBy,
      receiveBatch,
      actorRank: authority?.rank ?? null,
      actorValid: authority?.valid ?? 0,
      eventsJson: JSON.stringify(withMembers),
      raids,
      seenSequencesJson: JSON.stringify([...seenSequences]),
      plans,
      sequenceIncidents,
      raidlessHolders,
      recordedRaidlessHolder,
    })).pipe(
      Effect.map(value => ({ ok: true as const, value })),
      Effect.catch(error => retries > 0 && error.cause instanceof ChainRaidConflict
        ? Effect.succeed({ ok: false as const })
        : Effect.fail(error)),
    );

    if (!commitAttempt.ok) {
      return yield* storeAddonEvents(device, installId, events, now, importedBy, retries - 1);
    }

    const committed = commitAttempt.value;
    const generations = yield* committed.generations;
    const stored = committed.stored;
    const bound = stored === 0 ? yield* installOwner(installId) : device.id;

    const base: StoreResult = ambiguous > 0 ? { stored, rejected, raids, ambiguous } : { stored, rejected, raids };

    if (bound !== null && bound !== device.id) return { ...base, refused: "install_in_use" };

    return generations.length === 0 ? base : { ...base, generations };
  });
}

export function importLegendaryRaid(input: {
  readonly actorId: string;
  readonly raidId: number;
  readonly installId: string;
  readonly events: readonly RawEvent[];
  readonly now: string;
}) {
  return Effect.gen(function* () {
    if (!(yield* canRunLoot({ member_id: input.actorId }))) return { outcome: "not_authorized" as const };

    const incident = (reason: string) => {
      const evidence = JSON.stringify({ install: input.installId, officer: input.actorId, reason });
      const incidentKey = JSON.stringify([input.raidId, "unverified_stand_in", evidence]);

      return withSyncStore(store => store.insertUnverifiedStandInIncident(input.raidId, incidentKey, evidence));
    };

    if (input.events.length === 0 || input.events.length > MAX_EVENTS || input.events.some(row => row["raid_id"] !== input.raidId)) {
      yield* incident("The events do not describe one raid.");

      return { outcome: "invalid_import" as const };
    }

    const packages = yield* withSyncStore(store => store.readBoundInstallPackages(input.raidId, input.installId));
    const device = packages[0];

    if (device === undefined) {
      yield* incident("The original install has no package for this raid.");

      return { outcome: "unverified_install" as const };
    }

    if (input.events.some(event => !packages.some(pkg => pkg.package_id === event["package_id"] && pkg.snapshot_id === event["snapshot_id"]))) {
      yield* incident("The event package or snapshot does not match the saved binding.");

      return { outcome: "invalid_import" as const };
    }

    const result = yield* storeAddonEvents(device, input.installId, input.events, input.now, input.actorId, 2);

    if (result.refused !== undefined) {
      yield* incident("The imported events contain conflicting payloads for the same sequence number.");

      return { outcome: "invalid_import" as const };
    }

    if (result.rejected > 0 || (result.ambiguous ?? 0) > 0) yield* incident("Some events could not be verified for the raid.");

    return { outcome: "imported" as const, ...result };
  });
}

const STALE_UPLOAD_DAYS = 7;

function staleUploadDays(lastUploadAt: string, now: string): number | null {
  const nowMs = Date.parse(now);
  const uploadMs = Date.parse(lastUploadAt);

  const elapsedDays = Number.isFinite(nowMs) && Number.isFinite(uploadMs)
    ? Math.max(0, Math.floor((nowMs - uploadMs) / 86_400_000))
    : 0;

  return elapsedDays >= STALE_UPLOAD_DAYS ? elapsedDays : null;
}

function classifyDeviceUploadState(
  row: { readonly last_seen_at: string | null; readonly last_upload_at: string | null },
  now: string,
): OfficerDeviceUploadState {
  if (row.last_upload_at === null) {
    return row.last_seen_at === null ? { kind: "not_used_yet" } : { kind: "no_uploads_yet" };
  }

  const days = staleUploadDays(row.last_upload_at, now);

  return days !== null ? { kind: "stale", days } : { kind: "working" };
}

function summarizePersonalUploads(devices: readonly OfficerDeviceUploadStatus[]): OfficerPersonalUploadSummary {
  const primaryDevice = devices[0];

  if (primaryDevice === undefined) return { kind: "no_devices" };

  let latestDevice: OfficerDeviceUploadStatus | null = null;
  let latestUploadAt: string | null = null;
  let latestMs = Number.NEGATIVE_INFINITY;

  for (const device of devices) {
    if (device.lastUploadAt === null) continue;
    const ms = Date.parse(device.lastUploadAt);
    const comparable = Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;

    if (latestDevice === null || comparable > latestMs) {
      latestDevice = device;
      latestUploadAt = device.lastUploadAt;
      latestMs = comparable;
    }
  }

  if (latestDevice === null || latestUploadAt === null) {
    return { kind: "no_uploads_yet", primaryDeviceName: primaryDevice.installName };
  }

  return {
    kind: "uploaded",
    deviceName: latestDevice.installName,
    lastUploadAt: latestUploadAt,
    staleDays: latestDevice.state.kind === "stale" ? latestDevice.state.days : null,
  };
}

function classifyLatestRaidStatus(row: LatestRaidSettlementRow | null, now: string): OfficerLatestRaidStatus | null {
  if (row === null) return null;

  if (row.state === "settled") {
    return {
      kind: "settled",
      raidId: row.id,
      title: row.title,
      startsAt: row.starts_at,
      settledAt: row.settled_at,
    };
  }

  if (row.state === "collecting") {
    return {
      kind: "collecting",
      raidId: row.id,
      title: row.title,
      startsAt: row.starts_at,
    };
  }

  const endMs = Date.parse(row.ends_at);
  const nowMs = Date.parse(now);

  if (Number.isFinite(endMs) && Number.isFinite(nowMs) && endMs > nowMs) {
    return {
      kind: "in_progress",
      raidId: row.id,
      title: row.title,
      startsAt: row.starts_at,
    };
  }

  return {
    kind: "missing",
    raidId: row.id,
    title: row.title,
    startsAt: row.starts_at,
  };
}

export interface AgentOfficerDeviceSummary {
  readonly state: OfficerDeviceUploadState["kind"];
  readonly linkedAt: string;
  readonly lastSeenAt: string | null;
  readonly lastUploadAt: string | null;
  readonly staleDays: number | null;
}

export type AgentOfficerUploadStatus =
  | { readonly status: "not_officer" }
  | {
      readonly status: "ok";
      readonly kind: OfficerPersonalUploadSummary["kind"];
      readonly lastUploadAt: string | null;
      readonly staleDays: number | null;
      readonly heldCount: number;
      readonly totalActiveDevices: number;
      readonly truncated: boolean;
      readonly devices: readonly AgentOfficerDeviceSummary[];
    };

export const readOfficerUploadStatus = (
  memberId: string,
  now: string,
): Effect.Effect<OfficerUploadStatus, D1Failed, AddonSyncStore> =>
  withSyncStore(store => store.readOfficerUploadStatus(memberId, now)).pipe(
    Effect.map(rows => {
      const devices = rows.devices.map(row => ({
        id: row.id,
        installName: row.install_name,
        linkedAt: row.created_at,
        lastSeenAt: row.last_seen_at,
        lastUploadAt: row.last_upload_at,
        state: classifyDeviceUploadState(row, now),
      }));

      return {
        personal: summarizePersonalUploads(devices),
        devices,
        latestRaid: classifyLatestRaidStatus(rows.latestRaid, now),
        heldCount: rows.heldCount,
      };
    }),
  );

export const readAgentOfficerUploadStatus = (
  memberId: string,
  now: string,
): Effect.Effect<AgentOfficerUploadStatus, D1Failed, AddonSyncStore> =>
  withSyncStore(store => store.readAgentOfficerUploadStatus(memberId)).pipe(
    Effect.map((rows): AgentOfficerUploadStatus => {
      if (!rows.isOfficer) return { status: "not_officer" };

      const devices: AgentOfficerDeviceSummary[] = rows.devices.map(row => {
        const state = classifyDeviceUploadState(row, now);

        return {
          state: state.kind,
          linkedAt: row.created_at,
          lastSeenAt: row.last_seen_at,
          lastUploadAt: row.last_upload_at,
          staleDays: state.kind === "stale" ? state.days : null,
        };
      });

      if (rows.totalActiveDevices === 0) {
        return {
          status: "ok",
          kind: "no_devices",
          lastUploadAt: null,
          staleDays: null,
          heldCount: rows.heldCount,
          totalActiveDevices: 0,
          truncated: false,
          devices: [],
        };
      }

      let latestUploadAt = rows.lastUploadAt;
      let latestMs = latestUploadAt === null ? Number.NEGATIVE_INFINITY : Date.parse(latestUploadAt);

      if (!Number.isFinite(latestMs)) latestMs = Number.NEGATIVE_INFINITY;

      for (const device of devices) {
        if (device.lastUploadAt === null) continue;
        const ms = Date.parse(device.lastUploadAt);

        if (latestUploadAt === null || (Number.isFinite(ms) && ms > latestMs)) {
          latestUploadAt = device.lastUploadAt;
          latestMs = Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
        }
      }

      if (latestUploadAt === null) {
        return {
          status: "ok",
          kind: "no_uploads_yet",
          lastUploadAt: null,
          staleDays: null,
          heldCount: rows.heldCount,
          totalActiveDevices: rows.totalActiveDevices,
          truncated: rows.truncated,
          devices,
        };
      }

      return {
        status: "ok",
        kind: "uploaded",
        lastUploadAt: latestUploadAt,
        staleDays: staleUploadDays(latestUploadAt, now),
        heldCount: rows.heldCount,
        totalActiveDevices: rows.totalActiveDevices,
        truncated: rows.truncated,
        devices,
      };
    }),
  );

export const heldEvents = (memberId: string, raidId: number | null = null): Effect.Effect<readonly HeldInstallRow[], D1Failed, AddonSyncStore> =>
  withSyncStore(store => store.readHeldEvents(memberId, raidId));

export function assignAmbiguousEvents(input: {
  readonly installId: string;
  readonly seqs: readonly number[] | "all";
  readonly raidId: number;
  readonly actorId: string;
  readonly now: string;
}): Effect.Effect<AssignHeldResult, D1Failed, SyncStores> {
  return Effect.gen(function* () {
    if (!(yield* withSyncStore(store => store.isActiveOfficer(input.actorId)))) return { outcome: "not_authorized" };

    if (!(yield* withSyncStore(store => store.isOfficialActiveRaid(input.raidId)))) return { outcome: "no_raid" };
    const every = input.seqs === "all" ? 1 : 0;
    const picked = JSON.stringify(input.seqs === "all" ? [] : input.seqs);
    const targets = yield* withSyncStore(store => store.readHeldTargetEvents(input.installId, every, picked, input.actorId, input.raidId));

    if (targets.length === 0) {
      if (yield* withSyncStore(store => store.hasAlreadyMovedEvents(input.installId, input.raidId, input.actorId, every, picked))) {
        yield* replayLegendaryRaid(input.raidId, input.now);
      }

      return { outcome: "none" };
    }

    const renamed = new Map<string, string>();

    for (const slot of new Set(targets.flatMap(target => slotsOfPayload(target.payload).filter(isLegacySlot)))) {
      const scoped = `loot-${input.installId}-${input.raidId}-${slot.slice("loot-".length)}`;

      renamed.set(slot, scoped.length <= 80 ? scoped : `loot-${yield* sha256(scoped)}`);
    }

    const rewrites = renamed.size === 0 ? [] : targets.flatMap(target => {
      const payload = withSlotKeys(target.payload, renamed);

      return payload === target.payload ? [] : [{ payload, eventId: target.event_id, previousPayload: target.payload }];
    });

    const renamedJson = JSON.stringify(Object.fromEntries(renamed));
    const targetSeqsJson = JSON.stringify(targets.map(target => target.seq));

    const committed = yield* withSyncStore(store => store.commitAssignAmbiguousEvents({
      renamedJson,
      installId: input.installId,
      targetSeqsJson,
      actorId: input.actorId,
      raidId: input.raidId,
      now: input.now,
      rewrites,
    }));

    const count = committed.moved;

    if (count > 0) {
      yield* replayLegendaryRaid(input.raidId, input.now);
      const rows = yield* committed.closedAwards;
      const closedAwardSeqs = rows.flatMap(row => row.closed_award_seq ?? []);

      return closedAwardSeqs.length === 0 ? { outcome: "ok", moved: count, raidId: input.raidId } : { outcome: "ok", moved: count, raidId: input.raidId, closedAwardSeqs };
    }

    if (!(yield* withSyncStore(store => store.isOfficialActiveRaid(input.raidId)))) return { outcome: "no_raid" };

    const blocked = yield* withSyncStore(store => store.isAssignBlockedBySlotClash(renamedJson, input.installId, targetSeqsJson, input.actorId, input.raidId));

    return { outcome: blocked ? "slot_conflict" : "none" };
  });
}

export const latestInstall = (deviceId: string): Effect.Effect<string | null, D1Failed, AddonSyncStore> =>
  withSyncStore(store => store.readLatestInstall(deviceId));

export function readAddonState(
  deviceId: string | null,
  now: string,
  options: StateOptions = {},
): Effect.Effect<AddonState, D1Failed, SyncStores> {
  return Effect.gen(function* () {
    for (let attempt = 0; attempt < STATE_READ_TRIES; attempt++) {
      const read = yield* readState(deviceId, now, options);
      const after = yield* currentSeason();

      if ((after?.id ?? null) === (read.season?.id ?? null) && (after?.ledger_revision ?? null) === (read.season?.ledger_revision ?? null)) return read.state;
    }

    return yield* Effect.fail(new D1Failed({ operation: "addon-sync.readAddonState", cause: new Error("The loot ledger changed during every read of the addon state") }));
  });
}
