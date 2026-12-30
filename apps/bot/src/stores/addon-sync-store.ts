import { RAID_RANK_SQL } from "./raid-ranks.ts";
import type { SnapshotCharacterRow } from "./raid-snapshot-store.ts";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { RAID_BEFORE_SECONDS, RAID_OVERTIME_SECONDS } from "./addon-wire.ts";
import type { D1Database, D1PreparedStatement, D1Row } from "@tiger/core/d1-types";
import { buildAndRunD1Batch, D1Failed, d1BatchRows, d1Failure, d1Num, d1OptText, d1Text, runCheckedD1BatchWith, runD1Batch, tryD1, tryD1Sync } from "./d1.ts";
import { duplicateHolderStatements } from "./legendary-holders.ts";
import { prepareLegendaryIngestStatements, type LegendaryIngestPlan } from "./legendary-reconciliation-store.ts";

export class AddonSyncStoreError extends Data.TaggedError("AddonSyncStoreError")<{
  readonly code: "batch_required";
  readonly reason: string;
}> {}

const DEVICE_ALLOWED_SQL = `EXISTS (SELECT 1 FROM addon_devices d JOIN members m ON m.id = d.member_id
  WHERE d.id = ? AND d.revoked_at IS NULL AND m.left_at IS NULL AND m.rank IN ('gm', 'officer'))`;

const INSTALL_OWNED_SQL = "EXISTS (SELECT 1 FROM addon_installs WHERE install_id = ? AND device_id = ?)";

const HELD_OWNER_SQL = `(d.member_id = ? OR (EXISTS (SELECT 1 FROM members g WHERE g.id = ? AND g.rank = 'gm' AND g.left_at IS NULL)
  AND EXISTS (SELECT 1 FROM members o WHERE o.id = d.member_id AND o.left_at IS NULL AND o.rank IN ('gm', 'officer'))))`;

function raidWindowSql(row: string): string {
  return `${row}.at BETWEEN (SELECT CAST(strftime('%s', starts_at) AS INTEGER) FROM raids WHERE id = ?) - ${RAID_BEFORE_SECONDS} AND (SELECT CAST(strftime('%s', ends_at) AS INTEGER) FROM raids WHERE id = ?) + ${RAID_OVERTIME_SECONDS}`;
}

function slotClashSql(row: string): string {
  const slots = `SELECT json_extract(${row}.payload, '$.slot_key') AS slot WHERE ${row}.kind IN ('award', 'claims', 'given')
    UNION ALL SELECT json_extract(i.value, '$.slot_key') FROM json_each(${row}.payload, '$.items') AS i WHERE ${row}.kind = 'loot_seen'`;

  const legacy = "own.slot GLOB 'loot-[0-9]*:[0-9]*' AND own.slot NOT GLOB 'loot-*[^0-9:]*'";

  const keys = `SELECT slot FROM slots UNION ALL SELECT r.value FROM slots JOIN renamed r ON r.key = slots.slot`;

  return `EXISTS (WITH slots AS (${slots}) SELECT 1 FROM (${keys}) AS own WHERE own.slot IS NOT NULL AND (
    (NOT (${legacy}) AND EXISTS (SELECT 1 FROM addon_awards a WHERE a.slot_key = own.slot AND a.raid_id <> ?))
    OR EXISTS (SELECT 1 FROM addon_events o WHERE o.valid = 1 AND o.raid_id IS NOT NULL AND o.raid_id <> ? AND (NOT (${legacy}) OR o.install_id = ${row}.install_id) AND ((o.kind IN ('award', 'claims', 'given') AND json_extract(o.payload, '$.slot_key') = own.slot)
      OR (o.kind = 'loot_seen' AND EXISTS (SELECT 1 FROM json_each(o.payload, '$.items') AS oi WHERE json_extract(oi.value, '$.slot_key') = own.slot))))))`;
}

const HELD_TARGET_SQL = `h.install_id = ? AND h.ambiguous = 1 AND (? = 1 OR h.seq IN (SELECT value FROM json_each(?))) AND h.device_id IN (SELECT d.id FROM addon_devices d WHERE d.revoked_at IS NULL AND ${HELD_OWNER_SQL}) AND ${raidWindowSql("h")}`;

const SELECTED_ASSIGN_SQL = `WITH renamed AS (SELECT key, value FROM json_each(?)), selected AS MATERIALIZED (SELECT h.* FROM addon_events h WHERE ${HELD_TARGET_SQL})`;

const OFFICIAL_RAID_SQL = "SELECT 1 FROM raids WHERE id = ? AND is_optional = 0 AND status <> 'cancelled'";

const CLASH_ASSIGN_SQL = `EXISTS (SELECT 1 FROM selected h WHERE ${slotClashSql("h")})`;

export interface SyncMemberRow {
  readonly rank: string;
  readonly left_at: string | null;
  readonly display_name: string;
}

export interface UpdateKeyRow {
  readonly member_id: string;
  readonly last_used_at: string | null;
}

export interface InstallRequestRow {
  readonly install_name: string;
  readonly expires_at: string;
  readonly member_id: string | null;
  readonly confirmed_at: string | null;
}

export interface LinkRequestRow {
  readonly install_name: string;
  readonly expires_at: string;
  readonly member_id: string | null;
  readonly confirmed_at: string | null;
  readonly consumed_at: string | null;
  readonly device_id: string | null;
}

export interface PollRequestRow {
  readonly secret_hash: string;
  readonly expires_at: string;
  readonly member_id: string | null;
  readonly consumed_at: string | null;
}

export interface DeviceByTokenRow extends SyncMemberRow {
  readonly id: string;
  readonly member_id: string;
}

export interface InsertLinkCodeInput {
  readonly dayAgo: string;
  readonly codeHash: string;
  readonly memberId: string;
  readonly now: string;
  readonly expiresAt: string;
  readonly callKey: string | null;
}

export interface StartRequestInput {
  readonly dayAgo: string;
  readonly requestId: string;
  readonly secretHash: string;
  readonly installName: string;
  readonly now: string;
  readonly expiresAt: string;
}

export interface ConsumeInstallRequestInput {
  readonly now: string;
  readonly grantHash: string;
  readonly grantExpiresAt: string;
  readonly requestId: string;
  readonly keyHash: string;
}

export interface ConsumeLinkRequestInput {
  readonly deviceId: string;
  readonly tokenHash: string;
  readonly now: string;
  readonly requestId: string;
}

export interface RedeemLinkCodeInput {
  readonly deviceId: string;
  readonly tokenHash: string;
  readonly installName: string;
  readonly now: string;
  readonly codeHash: string;
}

export interface RaidWindow {
  readonly id: number;
  readonly title: string;
  readonly start: number;
  readonly end: number;
  readonly optional: number;
}

export interface BindStateInput {
  readonly deviceId: string;
  readonly installId: string;
  readonly version: string;
  readonly now: string;
  readonly pkg: {
    readonly raidId: number;
    readonly packageId: string;
    readonly snapshotId: string;
    readonly dataSchema: number;
  } | null;
}

export interface SeasonRevisionRow {
  readonly id: number;
  readonly ledger_revision: number;
}

export interface ActiveMemberMainRow {
  readonly id: string;
  readonly display_name: string;
  readonly main: string | null;
}

export interface ChainReportRow {
  readonly raid_id: number;
  readonly state: "incomplete" | "reported_with_gap" | "reconciled";
  readonly gaps: string;
}

export interface RaidRosterEventRow {
  readonly event_id: string;
  readonly install_id: string;
  readonly seq: number;
  readonly at: number;
  readonly payload: string;
  readonly member_id: string;
}

export interface LegacySlotAliasRow {
  readonly raid_id: number;
  readonly slot: string;
  readonly original: string;
}

export interface ExistingSequenceRow {
  readonly seq: number;
  readonly raid_id: number | null;
}

export interface DeviceAuthorityRow {
  readonly rank: string | null;
  readonly valid: number;
}

export interface SequenceIncidentWrite {
  readonly key: string;
  readonly raid: number;
  readonly event: string;
}

export interface RaidlessHolderWrite {
  readonly chainId: number;
  readonly recipientMemberId: string | null;
  readonly eventId: string;
}

export class ChainRaidConflict extends Error {
  public constructor(cause: Error) {
    super(cause.message, { cause });
    this.name = "ChainRaidConflict";
  }
}

const asChainRaidConflict = (failed: D1Failed): D1Failed =>
  failed.cause instanceof Error && failed.cause.message.includes("chain_raid_changed")
    ? new D1Failed({ operation: failed.operation, cause: new ChainRaidConflict(failed.cause) })
    : failed;

const generationRowSchema = Schema.Struct({
  raid_id: Schema.Finite,
  upload_generation: Schema.Finite,
});

const decodeGenerationRows = Schema.decodeUnknownSync(Schema.Array(generationRowSchema));

export type GenerationRow = typeof generationRowSchema.Type;

export interface CommittedEvents {
  readonly stored: number;
  readonly generations: Effect.Effect<readonly GenerationRow[], D1Failed>;
}

const closedAwardRowSchema = Schema.Struct({
  closed_award_seq: Schema.NullOr(Schema.Finite),
});

const decodeClosedAwardRows = Schema.decodeUnknownSync(Schema.Array(closedAwardRowSchema));

export type ClosedAwardRow = typeof closedAwardRowSchema.Type;

export interface CommittedAssignment {
  readonly moved: number;
  readonly closedAwards: Effect.Effect<readonly ClosedAwardRow[], D1Failed>;
}

export interface CommitStoreEventsInput {
  readonly installId: string;
  readonly deviceId: string;
  readonly memberId: string;
  readonly now: string;
  readonly importedBy: string | null;
  readonly receiveBatch: string;
  readonly actorRank: string | null;
  readonly actorValid: number;
  readonly eventsJson: string;
  readonly raids: readonly number[];
  readonly seenSequencesJson: string;
  readonly plans: readonly LegendaryIngestPlan[];
  readonly sequenceIncidents: readonly SequenceIncidentWrite[];
  readonly raidlessHolders: readonly RaidlessHolderWrite[];
  readonly recordedRaidlessHolder: boolean;
}

export interface BoundInstallPackageRow {
  readonly id: string;
  readonly memberId: string;
  readonly displayName: string;
  readonly package_id: string;
  readonly snapshot_id: string;
}

export interface HeldInstallRow {
  readonly installId: string;
  readonly owner: string;
  readonly events: number;
  readonly firstAt: number;
  readonly lastAt: number;
}

export interface OfficerDeviceUploadRow {
  readonly id: string;
  readonly install_name: string;
  readonly created_at: string;
  readonly last_seen_at: string | null;
  readonly last_upload_at: string | null;
}

export interface LatestRaidSettlementRow {
  readonly id: number;
  readonly title: string;
  readonly starts_at: string;
  readonly ends_at: string;
  readonly state: "collecting" | "settled" | null;
  readonly settled_at: string | null;
}

export interface OfficerUploadStatusRows {
  readonly isOfficer: boolean;
  readonly devices: readonly OfficerDeviceUploadRow[];
  readonly latestRaid: LatestRaidSettlementRow | null;
  readonly heldCount: number;
}

export interface AgentOfficerDeviceUploadRow {
  readonly created_at: string;
  readonly last_seen_at: string | null;
  readonly last_upload_at: string | null;
}

export interface AgentOfficerUploadStatusRows {
  readonly isOfficer: boolean;
  readonly totalActiveDevices: number;
  readonly lastUploadAt: string | null;
  readonly devices: readonly AgentOfficerDeviceUploadRow[];
  readonly truncated: boolean;
  readonly heldCount: number;
}

const AGENT_OFFICER_DEVICE_LIMIT = 10;

function readSettlementState(row: D1Row): "collecting" | "settled" | null {
  const state = d1OptText(row, "state");

  if (state === null || state === "collecting" || state === "settled") return state;

  throw new Error(`Unexpected settlement state: ${state}`);
}

export interface HeldTargetEventRow {
  readonly event_id: string;
  readonly seq: number;
  readonly payload: string;
}

export interface PayloadRewriteWrite {
  readonly payload: string;
  readonly eventId: string;
  readonly previousPayload: string;
}

export interface CommitAssignAmbiguousInput {
  readonly renamedJson: string;
  readonly installId: string;
  readonly targetSeqsJson: string;
  readonly actorId: string;
  readonly raidId: number;
  readonly now: string;
  readonly rewrites: readonly PayloadRewriteWrite[];
}

const batchRequired = (operation: string): D1Failed =>
  d1Failure(operation, new AddonSyncStoreError({ code: "batch_required", reason: "D1 batch is required for the addon sync" }));

export class AddonSyncStore extends Context.Service<AddonSyncStore, {
  readonly incrementRateBucket: (bucketHash: string, expiresAt: string, limit: number) => Effect.Effect<boolean, D1Failed>;
  readonly readUpdateKey: (keyHash: string) => Effect.Effect<UpdateKeyRow | null, D1Failed>;
  readonly touchUpdateKey: (keyHash: string, now: string, cutoff: string) => Effect.Effect<void, D1Failed>;
  readonly readInstallOwner: (installId: string) => Effect.Effect<string | null, D1Failed>;
  readonly readSyncMember: (memberId: string) => Effect.Effect<SyncMemberRow | null, D1Failed>;
  readonly insertLinkCode: (input: InsertLinkCodeInput) => Effect.Effect<boolean, D1Failed>;
  readonly readLinkCodeDelivery: (memberId: string, callKey: string | null) => Effect.Effect<number | null, D1Failed>;
  readonly recordLinkDelivery: (memberId: string, callKey: string, sent: boolean) => Effect.Effect<void, D1Failed>;
  readonly isActiveMember: (memberId: string) => Effect.Effect<boolean, D1Failed>;
  readonly startInstallRequest: (input: StartRequestInput) => Effect.Effect<void, D1Failed>;
  readonly readInstallRequest: (requestId: string) => Effect.Effect<InstallRequestRow | null, D1Failed>;
  readonly confirmInstallRequest: (requestId: string, memberId: string, now: string) => Effect.Effect<boolean, D1Failed>;
  readonly readInstallRequestForPoll: (requestId: string) => Effect.Effect<PollRequestRow | null, D1Failed>;
  readonly consumeInstallRequest: (input: ConsumeInstallRequestInput) => Effect.Effect<boolean, D1Failed>;
  readonly deleteUpdateKey: (keyHash: string) => Effect.Effect<boolean, D1Failed>;
  readonly readGrantMember: (grantHash: string, now: string) => Effect.Effect<string | null, D1Failed>;
  readonly startLinkRequest: (input: StartRequestInput) => Effect.Effect<void, D1Failed>;
  readonly readLinkRequest: (requestId: string) => Effect.Effect<LinkRequestRow | null, D1Failed>;
  readonly confirmLinkRequest: (requestId: string, memberId: string, now: string) => Effect.Effect<boolean, D1Failed>;
  readonly readLinkRequestForPoll: (requestId: string) => Effect.Effect<PollRequestRow | null, D1Failed>;
  readonly consumeLinkRequest: (input: ConsumeLinkRequestInput) => Effect.Effect<void, D1Failed>;
  readonly readDeviceDisplayName: (deviceId: string) => Effect.Effect<string | null, D1Failed>;
  readonly redeemLinkCode: (input: RedeemLinkCodeInput) => Effect.Effect<void, D1Failed>;
  readonly revokeDevices: (memberId: string, now: string) => Effect.Effect<number, D1Failed>;
  readonly readDeviceByToken: (tokenHash: string) => Effect.Effect<DeviceByTokenRow | null, D1Failed>;
  readonly readAckedSeq: (installId: string) => Effect.Effect<number, D1Failed>;
  readonly readDeviceInstalls: (deviceId: string) => Effect.Effect<readonly string[], D1Failed>;
  readonly readLatestInstall: (deviceId: string) => Effect.Effect<string | null, D1Failed>;
  readonly readRaidWindows: (leadSeconds: number, maxTime: number, overtimeSeconds: number, minTime: number) => Effect.Effect<readonly RaidWindow[], D1Failed>;
  readonly readClaimedRaidWindows: (idsJson: string) => Effect.Effect<readonly RaidWindow[], D1Failed>;
  readonly readSignedRaidsForDevice: (deviceId: string, idsJson: string) => Effect.Effect<readonly number[], D1Failed>;
  readonly readDeviceMemberCrew: (deviceId: string) => Effect.Effect<string | null, D1Failed>;
  readonly readLastDeviceEventRaid: (deviceId: string, idsJson: string) => Effect.Effect<number | null, D1Failed>;
  readonly bindState: (input: BindStateInput) => Effect.Effect<{ readonly saved: boolean; readonly bound: boolean }, D1Failed>;
  readonly readSeasonRevision: (seasonId: number) => Effect.Effect<SeasonRevisionRow | null, D1Failed>;
  readonly hasActiveChainAt: (effectiveUnix: number) => Effect.Effect<boolean, D1Failed>;
  readonly readActiveRaidCharacters: () => Effect.Effect<readonly SnapshotCharacterRow[], D1Failed>;
  readonly readActiveMembersWithMain: () => Effect.Effect<readonly ActiveMemberMainRow[], D1Failed>;
  readonly countAmbiguousEventsSince: (deviceId: string, sinceUnix: number) => Effect.Effect<number, D1Failed>;
  readonly readChainReports: () => Effect.Effect<readonly ChainReportRow[], D1Failed>;
  readonly readItemNamesByIds: (idsJson: string) => Effect.Effect<readonly { readonly item_id: number; readonly name: string }[], D1Failed>;
  readonly readRaidRosterEvents: (raidId: number) => Effect.Effect<readonly RaidRosterEventRow[], D1Failed>;
  readonly readStoredRaidOfSlot: (own: 0 | 1, installId: string, slot: string) => Effect.Effect<number | null, D1Failed>;
  readonly hasLegacySlotElsewhere: (exceptRaid: number | null, installId: string, slot: string) => Effect.Effect<boolean, D1Failed>;
  readonly readLegacySlotAliases: (installId: string, legacyJson: string) => Effect.Effect<readonly LegacySlotAliasRow[], D1Failed>;
  readonly readExistingEventSequences: (installId: string, seqsJson: string) => Effect.Effect<readonly ExistingSequenceRow[], D1Failed>;
  readonly readDeviceAuthority: (deviceId: string) => Effect.Effect<DeviceAuthorityRow | null, D1Failed>;
  readonly readMatchingPrecursorChains: (at: number, itemId: number) => Effect.Effect<readonly number[], D1Failed>;
  readonly commitStoreEvents: (input: CommitStoreEventsInput) => Effect.Effect<CommittedEvents, D1Failed>;
  readonly insertUnverifiedStandInIncident: (raidId: number, incidentKey: string, evidence: string) => Effect.Effect<void, D1Failed>;
  readonly readBoundInstallPackages: (raidId: number, installId: string) => Effect.Effect<readonly BoundInstallPackageRow[], D1Failed>;
  readonly readHeldEvents: (memberId: string, raidId: number | null) => Effect.Effect<readonly HeldInstallRow[], D1Failed>;
  readonly readOfficerUploadStatus: (memberId: string, now: string) => Effect.Effect<OfficerUploadStatusRows, D1Failed>;
  readonly readAgentOfficerUploadStatus: (memberId: string, limit?: number) => Effect.Effect<AgentOfficerUploadStatusRows, D1Failed>;
  readonly isActiveOfficer: (actorId: string) => Effect.Effect<boolean, D1Failed>;
  readonly isOfficialActiveRaid: (raidId: number) => Effect.Effect<boolean, D1Failed>;
  readonly readHeldTargetEvents: (installId: string, every: 0 | 1, pickedJson: string, actorId: string, raidId: number) => Effect.Effect<readonly HeldTargetEventRow[], D1Failed>;
  readonly hasAlreadyMovedEvents: (installId: string, raidId: number, actorId: string, every: 0 | 1, pickedJson: string) => Effect.Effect<boolean, D1Failed>;
  readonly commitAssignAmbiguousEvents: (input: CommitAssignAmbiguousInput) => Effect.Effect<CommittedAssignment, D1Failed>;
  readonly isAssignBlockedBySlotClash: (renamedJson: string, installId: string, targetSeqsJson: string, actorId: string, raidId: number) => Effect.Effect<boolean, D1Failed>;
}>()("tiger/bot/AddonSyncStore") {
  static layer(db: D1Database): Layer.Layer<AddonSyncStore> {
    return Layer.succeed(AddonSyncStore, AddonSyncStore.of({
      incrementRateBucket: (bucketHash, expiresAt, limit) => tryD1("addon-sync.incrementRateBucket", async () => {
        const row = await db.prepare(`INSERT INTO addon_link_rates (bucket_hash, requests, expires_at) VALUES (?, 1, ?)
      ON CONFLICT (bucket_hash) DO UPDATE SET requests = requests + 1 WHERE requests < ? RETURNING requests`)
          .bind(bucketHash, expiresAt, limit).first<{ readonly requests: number }>();

        return row !== null;
      }),
      readUpdateKey: keyHash => tryD1("addon-sync.readUpdateKey", () =>
        db.prepare(`SELECT k.member_id, k.last_used_at FROM addon_update_keys k JOIN members m ON m.id = k.member_id AND m.left_at IS NULL
    WHERE k.key_hash = ? AND m.rank IN (${RAID_RANK_SQL}, 'member')`).bind(keyHash).first<UpdateKeyRow>()),
      touchUpdateKey: (keyHash, now, cutoff) => tryD1("addon-sync.touchUpdateKey", async () => {
        await db.prepare("UPDATE addon_update_keys SET last_used_at = ? WHERE key_hash = ? AND (last_used_at IS NULL OR last_used_at <= ?)")
          .bind(now, keyHash, cutoff).run();
      }),
      readInstallOwner: installId => tryD1("addon-sync.readInstallOwner", async () =>
        (await db.prepare("SELECT device_id FROM addon_installs WHERE install_id = ?").bind(installId).first<{ readonly device_id: string }>())?.device_id ?? null),
      readSyncMember: memberId => tryD1("addon-sync.readSyncMember", () =>
        db.prepare("SELECT rank, left_at, display_name FROM members WHERE id = ?").bind(memberId).first<SyncMemberRow>()),
      insertLinkCode: input => Effect.gen(function* () {
        const [, inserted] = yield* buildAndRunD1Batch(db, "addon-sync.insertLinkCode", batchRequired, () => [
          db.prepare("DELETE FROM addon_link_codes WHERE expires_at < ?").bind(input.dayAgo),
          db.prepare(`INSERT INTO addon_link_codes (code_hash, member_id, created_at, expires_at, call_key)
          VALUES (?, ?, ?, ?, ?) ON CONFLICT(member_id, call_key) DO NOTHING`).bind(input.codeHash, input.memberId, input.now, input.expiresAt, input.callKey),
          db.prepare("UPDATE addon_link_codes SET used_at = ? WHERE changes() = 1 AND member_id = ? AND used_at IS NULL AND code_hash <> ?").bind(input.now, input.memberId, input.codeHash),
        ]);

        return inserted?.meta.changes === 1;
      }),
      readLinkCodeDelivery: (memberId, callKey) => tryD1("addon-sync.readLinkCodeDelivery", async () =>
        (await db.prepare("SELECT dm_sent FROM addon_link_codes WHERE member_id = ? AND call_key = ?")
          .bind(memberId, callKey).first<{ readonly dm_sent: number | null }>())?.dm_sent ?? null),
      recordLinkDelivery: (memberId, callKey, sent) => tryD1("addon-sync.recordLinkDelivery", async () => {
        await db.prepare("UPDATE addon_link_codes SET dm_sent = ? WHERE member_id = ? AND call_key = ? AND dm_sent IS NULL")
          .bind(sent ? 1 : 0, memberId, callKey).run();
      }),
      isActiveMember: memberId => tryD1("addon-sync.isActiveMember", async () =>
        await db.prepare("SELECT 1 AS ok FROM members WHERE id = ? AND left_at IS NULL").bind(memberId).first<{ readonly ok: number }>() !== null),
      startInstallRequest: input => Effect.gen(function* () {
        yield* buildAndRunD1Batch(db, "addon-sync.startInstallRequest", batchRequired, () => [
          db.prepare("DELETE FROM addon_install_requests WHERE expires_at < ? AND (grant_expires_at IS NULL OR grant_expires_at < ?)").bind(input.dayAgo, input.dayAgo),
          db.prepare("INSERT INTO addon_install_requests (request_id, secret_hash, install_name, created_at, expires_at) VALUES (?, ?, ?, ?, ?)")
            .bind(input.requestId, input.secretHash, input.installName, input.now, input.expiresAt),
        ]);
      }),
      readInstallRequest: requestId => tryD1("addon-sync.readInstallRequest", () =>
        db.prepare("SELECT install_name, expires_at, member_id, confirmed_at FROM addon_install_requests WHERE request_id = ?").bind(requestId)
          .first<InstallRequestRow>()),
      confirmInstallRequest: (requestId, memberId, now) => Effect.gen(function* () {
        const [updated] = yield* buildAndRunD1Batch(db, "addon-sync.confirmInstallRequest", batchRequired, () => [
          db.prepare(`UPDATE addon_install_requests SET member_id = ?, confirmed_at = ?
        WHERE request_id = ? AND confirmed_at IS NULL AND consumed_at IS NULL AND expires_at > ?
          AND EXISTS (SELECT 1 FROM members WHERE id = ? AND left_at IS NULL)`).bind(memberId, now, requestId, now, memberId),
        ]);

        return (updated?.meta.changes ?? 0) === 1;
      }),
      readInstallRequestForPoll: requestId => tryD1("addon-sync.readInstallRequestForPoll", () =>
        db.prepare("SELECT secret_hash, expires_at, member_id, consumed_at FROM addon_install_requests WHERE request_id = ?").bind(requestId)
          .first<PollRequestRow>()),
      consumeInstallRequest: input => Effect.gen(function* () {
        const [updated] = yield* buildAndRunD1Batch(db, "addon-sync.consumeInstallRequest", batchRequired, () => [
          db.prepare(`UPDATE addon_install_requests SET consumed_at = ?, grant_hash = ?, grant_expires_at = ?
          WHERE request_id = ? AND confirmed_at IS NOT NULL AND consumed_at IS NULL AND expires_at > ?
            AND EXISTS (SELECT 1 FROM members m WHERE m.id = addon_install_requests.member_id AND m.left_at IS NULL)`)
            .bind(input.now, input.grantHash, input.grantExpiresAt, input.requestId, input.now),
          db.prepare("INSERT INTO addon_update_keys (key_hash, member_id, install_name, created_at) SELECT ?, member_id, install_name, ? FROM addon_install_requests WHERE request_id = ? AND grant_hash = ?")
            .bind(input.keyHash, input.now, input.requestId, input.grantHash),
          db.prepare(`DELETE FROM addon_update_keys WHERE key_hash != ?
          AND member_id = (SELECT member_id FROM addon_install_requests WHERE request_id = ? AND grant_hash = ?)
          AND install_name = (SELECT install_name FROM addon_install_requests WHERE request_id = ? AND grant_hash = ?)`)
            .bind(input.keyHash, input.requestId, input.grantHash, input.requestId, input.grantHash),
        ]);

        return (updated?.meta.changes ?? 0) === 1;
      }),
      deleteUpdateKey: keyHash => Effect.gen(function* () {
        const [deleted] = yield* buildAndRunD1Batch(db, "addon-sync.deleteUpdateKey", batchRequired, () => [
          db.prepare("DELETE FROM addon_update_keys WHERE key_hash = ?").bind(keyHash),
        ]);

        return (deleted?.meta.changes ?? 0) === 1;
      }),
      readGrantMember: (grantHash, now) => tryD1("addon-sync.readGrantMember", async () =>
        (await db.prepare(`SELECT r.member_id FROM addon_install_requests r JOIN members m ON m.id = r.member_id AND m.left_at IS NULL
        WHERE r.grant_hash = ? AND r.grant_expires_at > ?`).bind(grantHash, now).first<{ readonly member_id: string }>())?.member_id ?? null),
      startLinkRequest: input => Effect.gen(function* () {
        yield* buildAndRunD1Batch(db, "addon-sync.startLinkRequest", batchRequired, () => [
          db.prepare("DELETE FROM addon_link_requests WHERE expires_at < ?").bind(input.dayAgo),
          db.prepare("INSERT INTO addon_link_requests (request_id, secret_hash, install_name, created_at, expires_at) VALUES (?, ?, ?, ?, ?)")
            .bind(input.requestId, input.secretHash, input.installName, input.now, input.expiresAt),
        ]);
      }),
      readLinkRequest: requestId => tryD1("addon-sync.readLinkRequest", () =>
        db.prepare(`SELECT r.install_name, r.expires_at, r.member_id, r.confirmed_at, r.consumed_at, d.id AS device_id FROM addon_link_requests r
        LEFT JOIN addon_devices d ON d.id = r.device_id AND d.revoked_at IS NULL WHERE r.request_id = ?`).bind(requestId)
          .first<LinkRequestRow>()),
      confirmLinkRequest: (requestId, memberId, now) => Effect.gen(function* () {
        const [updated] = yield* buildAndRunD1Batch(db, "addon-sync.confirmLinkRequest", batchRequired, () => [
          db.prepare(`UPDATE addon_link_requests SET member_id = ?, confirmed_at = ?
        WHERE request_id = ? AND confirmed_at IS NULL AND consumed_at IS NULL AND expires_at > ?
          AND EXISTS (SELECT 1 FROM members WHERE id = ? AND left_at IS NULL AND rank IN ('gm', 'officer'))`).bind(memberId, now, requestId, now, memberId),
        ]);

        return (updated?.meta.changes ?? 0) === 1;
      }),
      readLinkRequestForPoll: requestId => tryD1("addon-sync.readLinkRequestForPoll", () =>
        db.prepare("SELECT secret_hash, expires_at, member_id, consumed_at FROM addon_link_requests WHERE request_id = ?").bind(requestId)
          .first<PollRequestRow>()),
      consumeLinkRequest: input => Effect.gen(function* () {
        yield* buildAndRunD1Batch(db, "addon-sync.consumeLinkRequest", batchRequired, () => [
          db.prepare(`INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at)
          SELECT ?, r.member_id, ?, r.install_name, ? FROM addon_link_requests r JOIN members m ON m.id = r.member_id AND m.left_at IS NULL AND m.rank IN ('gm', 'officer')
          WHERE r.request_id = ? AND r.confirmed_at IS NOT NULL AND r.consumed_at IS NULL AND r.expires_at > ?`).bind(input.deviceId, input.tokenHash, input.now, input.requestId, input.now),
          db.prepare("UPDATE addon_link_requests SET consumed_at = ?, device_id = ? WHERE request_id = ? AND consumed_at IS NULL AND EXISTS (SELECT 1 FROM addon_devices WHERE id = ?)").bind(input.now, input.deviceId, input.requestId, input.deviceId),
        ]);
      }),
      readDeviceDisplayName: deviceId => tryD1("addon-sync.readDeviceDisplayName", async () =>
        (await db.prepare("SELECT m.display_name FROM addon_devices d JOIN members m ON m.id = d.member_id WHERE d.id = ?").bind(deviceId).first<{ readonly display_name: string }>())?.display_name ?? null),
      redeemLinkCode: input => Effect.gen(function* () {
        yield* buildAndRunD1Batch(db, "addon-sync.redeemLinkCode", batchRequired, () => [
          db.prepare(`INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at)
          SELECT ?, c.member_id, ?, ?, ? FROM addon_link_codes c JOIN members m ON m.id = c.member_id AND m.left_at IS NULL AND m.rank IN ('gm', 'officer')
          WHERE c.code_hash = ? AND c.used_at IS NULL AND c.expires_at > ?`).bind(input.deviceId, input.tokenHash, input.installName, input.now, input.codeHash, input.now),
          db.prepare("UPDATE addon_link_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ? AND EXISTS (SELECT 1 FROM addon_devices WHERE id = ?)").bind(input.now, input.codeHash, input.now, input.deviceId),
        ]);
      }),
      revokeDevices: (memberId, now) => Effect.gen(function* () {
        const [revoked] = yield* buildAndRunD1Batch(db, "addon-sync.revokeDevices", batchRequired, () => [
          db.prepare("UPDATE addon_devices SET revoked_at = ? WHERE member_id = ? AND revoked_at IS NULL").bind(now, memberId),
          db.prepare("UPDATE addon_link_codes SET used_at = ? WHERE member_id = ? AND used_at IS NULL").bind(now, memberId),
          db.prepare("UPDATE addon_link_requests SET consumed_at = ? WHERE member_id = ? AND consumed_at IS NULL").bind(now, memberId),
        ]);

        return revoked?.meta.changes ?? 0;
      }),
      readDeviceByToken: tokenHash => tryD1("addon-sync.readDeviceByToken", () =>
        db.prepare(`SELECT d.id, d.member_id, m.rank, m.left_at, m.display_name FROM addon_devices d JOIN members m ON m.id = d.member_id
        WHERE d.token_hash = ? AND d.revoked_at IS NULL`).bind(tokenHash).first<DeviceByTokenRow>()),
      readAckedSeq: installId => tryD1("addon-sync.readAckedSeq", async () =>
        (await db.prepare(`SELECT MIN(e.seq) AS acked FROM addon_events e WHERE e.install_id = ?1
      AND EXISTS (SELECT 1 FROM addon_events first WHERE first.install_id = ?1 AND first.seq = 1)
      AND NOT EXISTS (SELECT 1 FROM addon_events n WHERE n.install_id = e.install_id AND n.seq = e.seq + 1)`).bind(installId).first<{ readonly acked: number | null }>())?.acked ?? 0),
      readDeviceInstalls: deviceId => tryD1("addon-sync.readDeviceInstalls", async () =>
        (await db.prepare("SELECT install_id FROM addon_installs WHERE device_id = ? ORDER BY install_id").bind(deviceId).all<{ readonly install_id: string }>()).results.map(row => row.install_id)),
      readLatestInstall: deviceId => tryD1("addon-sync.readLatestInstall", async () =>
        (await db.prepare("SELECT install_id FROM addon_events WHERE device_id = ? ORDER BY received_at DESC, seq DESC LIMIT 1").bind(deviceId).first<{ readonly install_id: string }>())?.install_id ?? null),
      readRaidWindows: (leadSeconds, maxTime, overtimeSeconds, minTime) => tryD1("addon-sync.readRaidWindows", async () =>
        (await db.prepare(`SELECT id, CASE WHEN title <> '' THEN title ELSE instance END AS title,
        unixepoch(starts_at) AS start, unixepoch(ends_at) AS "end", is_optional AS optional
      FROM raids WHERE status <> 'cancelled'
        AND unixepoch(ends_at) >= ? AND unixepoch(starts_at) <= ?
      ORDER BY is_optional ASC, starts_at DESC, id DESC`).bind(minTime - overtimeSeconds, maxTime + leadSeconds).all<RaidWindow>()).results),
      readClaimedRaidWindows: idsJson => tryD1("addon-sync.readClaimedRaidWindows", async () =>
        (await db.prepare(`SELECT id, CASE WHEN title <> '' THEN title ELSE instance END AS title,
        CAST(strftime('%s', starts_at) AS INTEGER) AS start, CAST(strftime('%s', ends_at) AS INTEGER) AS "end", is_optional AS optional
      FROM raids WHERE status <> 'cancelled' AND is_optional = 0 AND id IN (SELECT value FROM json_each(?))`).bind(idsJson).all<RaidWindow>()).results),
      readSignedRaidsForDevice: (deviceId, idsJson) => tryD1("addon-sync.readSignedRaidsForDevice", async () =>
        (await db.prepare(`SELECT DISTINCT s.raid_id FROM signups s JOIN addon_devices d ON d.member_id = s.member_id
        WHERE d.id = ? AND s.state IN ('in', 'late', 'reserve') AND s.raid_id IN (SELECT value FROM json_each(?))`).bind(deviceId, idsJson).all<{ readonly raid_id: number }>()).results.map(row => row.raid_id)),
      readDeviceMemberCrew: deviceId => tryD1("addon-sync.readDeviceMemberCrew", async () =>
        (await db.prepare("SELECT m.crew FROM addon_devices d JOIN members m ON m.id = d.member_id WHERE d.id = ?").bind(deviceId).first<{ readonly crew: string | null }>())?.crew ?? null),
      readLastDeviceEventRaid: (deviceId, idsJson) => tryD1("addon-sync.readLastDeviceEventRaid", async () =>
        (await db.prepare(`SELECT raid_id FROM addon_events WHERE device_id = ? AND valid = 1 AND raid_id IN (SELECT value FROM json_each(?))
        ORDER BY received_at DESC, seq DESC LIMIT 1`).bind(deviceId, idsJson).first<{ readonly raid_id: number }>())?.raid_id ?? null),
      bindState: input => Effect.gen(function* () {
        const [, saved, bound] = yield* buildAndRunD1Batch(db, "addon-sync.bindState", batchRequired, () => [
          db.prepare(`INSERT INTO addon_installs (install_id, device_id, created_at)
        SELECT ?, ?, ? WHERE ${DEVICE_ALLOWED_SQL} ON CONFLICT DO NOTHING`).bind(input.installId, input.deviceId, input.now, input.deviceId),
          db.prepare(`INSERT INTO qm_chain_installs (install_id, addon_version) SELECT ?, ? WHERE ${DEVICE_ALLOWED_SQL} AND ${INSTALL_OWNED_SQL}
        ON CONFLICT (install_id) DO UPDATE SET addon_version = excluded.addon_version`).bind(input.installId, input.version, input.deviceId, input.installId, input.deviceId),
          ...(input.pkg === null ? [] : [
            db.prepare(`INSERT INTO qm_chain_packages (raid_id, install_id, package_id, snapshot_id, data_schema, addon_version, bound_at)
          SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${DEVICE_ALLOWED_SQL} AND ${INSTALL_OWNED_SQL} ON CONFLICT (raid_id, install_id, package_id) DO UPDATE SET addon_version = qm_chain_packages.addon_version`)
              .bind(input.pkg.raidId, input.installId, input.pkg.packageId, input.pkg.snapshotId, input.pkg.dataSchema, input.version, input.now, input.deviceId, input.installId, input.deviceId),
          ]),
        ]);

        return { saved: saved?.meta.changes === 1, bound: bound?.meta.changes === 1 };
      }),
      readSeasonRevision: seasonId => tryD1("addon-sync.readSeasonRevision", () =>
        db.prepare("SELECT id, ledger_revision FROM qm_seasons WHERE id = ?").bind(seasonId).first<SeasonRevisionRow>()),
      hasActiveChainAt: effectiveUnix => tryD1("addon-sync.hasActiveChainAt", async () =>
        await db.prepare(`SELECT 1 FROM qm_chain_activation a
      WHERE EXISTS (SELECT 1 FROM qm_chain_versions v WHERE v.chain_id = a.chain_id
        AND v.active = 1 AND v.version = (SELECT MAX(w.version) FROM qm_chain_versions w WHERE w.chain_id = a.chain_id AND unixepoch(w.effective_at) <= ?)) LIMIT 1`)
          .bind(effectiveUnix).first() !== null),
      readActiveRaidCharacters: () => tryD1("addon-sync.readActiveRaidCharacters", async () =>
        (await db.prepare(`SELECT c.id, c.member_id, c.first_name, c.last_name, c.is_main, m.display_name, c.class, c.spec, c.role FROM characters c JOIN members m ON m.id = c.member_id
      WHERE c.archived_at IS NULL AND m.left_at IS NULL AND m.rank IN (${RAID_RANK_SQL}) ORDER BY m.display_name, c.is_main DESC, c.first_name, c.last_name`)
          .all<SnapshotCharacterRow>()).results),
      readActiveMembersWithMain: () => tryD1("addon-sync.readActiveMembersWithMain", async () =>
        (await db.prepare(`SELECT m.id, m.display_name, c.first_name || ' ' || c.last_name AS main
      FROM members m LEFT JOIN characters c ON c.member_id = m.id AND c.is_main = 1 AND c.archived_at IS NULL WHERE m.left_at IS NULL`)
          .all<ActiveMemberMainRow>()).results),
      countAmbiguousEventsSince: (deviceId, sinceUnix) => tryD1("addon-sync.countAmbiguousEventsSince", async () =>
        (await db.prepare("SELECT COUNT(*) AS n FROM addon_events WHERE device_id = ? AND ambiguous = 1 AND at >= ?").bind(deviceId, sinceUnix).first<{ readonly n: number }>())?.n ?? 0),
      readChainReports: () => tryD1("addon-sync.readChainReports", async () =>
        (await db.prepare("SELECT raid_id, state, gaps FROM qm_chain_reports ORDER BY raid_id DESC LIMIT 30").all<ChainReportRow>()).results),
      readItemNamesByIds: idsJson => tryD1("addon-sync.readItemNamesByIds", async () =>
        (await db.prepare("SELECT item_id, name FROM qm_items WHERE item_id IN (SELECT value FROM json_each(?))")
          .bind(idsJson).all<{ readonly item_id: number; readonly name: string }>()).results),
      readRaidRosterEvents: raidId => tryD1("addon-sync.readRaidRosterEvents", async () =>
        (await db.prepare(`SELECT e.event_id, e.install_id, e.seq, e.at, e.payload, d.member_id FROM addon_events e
    JOIN addon_devices d ON d.id = e.device_id AND d.revoked_at IS NULL
    JOIN addon_installs i ON i.install_id = e.install_id AND i.device_id = e.device_id
    WHERE e.raid_id = ? AND e.kind = 'roster' AND e.valid = 1`).bind(raidId).all<RaidRosterEventRow>()).results),
      readStoredRaidOfSlot: (own, installId, slot) => tryD1("addon-sync.readStoredRaidOfSlot", async () =>
        (await db.prepare(`SELECT e.raid_id FROM addon_events e
      JOIN addon_devices d ON d.id = e.device_id AND d.revoked_at IS NULL
      JOIN addon_installs i ON i.install_id = e.install_id AND i.device_id = e.device_id
      JOIN members m ON m.id = d.member_id AND m.left_at IS NULL AND m.rank IN ('gm', 'officer')
      WHERE e.valid = 1 AND e.raid_id IS NOT NULL AND (? = 0 OR e.install_id = ?) AND ((e.kind IN ('award', 'claims') AND json_extract(e.payload, '$.slot_key') = ?)
        OR (e.kind = 'loot_seen' AND EXISTS (SELECT 1 FROM json_each(e.payload, '$.items') WHERE json_extract(value, '$.slot_key') = ?)))
      ORDER BY CASE e.kind WHEN 'loot_seen' THEN 1 ELSE 0 END, e.at ASC, CASE e.kind WHEN 'claims' THEN 0 ELSE 1 END LIMIT 1`)
          .bind(own, installId, slot, slot).first<{ readonly raid_id: number }>())?.raid_id ?? null),
      hasLegacySlotElsewhere: (exceptRaid, installId, slot) => tryD1("addon-sync.hasLegacySlotElsewhere", async () =>
        await db.prepare(`SELECT 1 AS ok FROM addon_events e WHERE e.valid = 1 AND e.raid_id IS NOT NULL AND (? IS NULL OR e.raid_id <> ?) AND e.install_id <> ? AND ((e.kind IN ('award', 'claims', 'given') AND json_extract(e.payload, '$.slot_key') = ?)
      OR (e.kind = 'loot_seen' AND EXISTS (SELECT 1 FROM json_each(e.payload, '$.items') WHERE json_extract(value, '$.slot_key') = ?))) LIMIT 1`)
          .bind(exceptRaid, exceptRaid, installId, slot, slot).first<{ readonly ok: number }>() !== null),
      readLegacySlotAliases: (installId, legacyJson) => tryD1("addon-sync.readLegacySlotAliases", async () =>
        (await db.prepare(`SELECT DISTINCT e.raid_id, key.key AS slot, key.value AS original FROM addon_events e, json_each(e.payload, '$.original_slots') AS key
          WHERE e.install_id = ? AND e.raid_id IS NOT NULL AND e.valid = 1 AND key.value IN (SELECT value FROM json_each(?))`)
          .bind(installId, legacyJson).all<LegacySlotAliasRow>()).results),
      readExistingEventSequences: (installId, seqsJson) => tryD1("addon-sync.readExistingEventSequences", async () =>
        (await db.prepare("SELECT seq, raid_id FROM addon_events WHERE install_id = ? AND seq IN (SELECT value FROM json_each(?))")
          .bind(installId, seqsJson).all<ExistingSequenceRow>()).results),
      readDeviceAuthority: deviceId => tryD1("addon-sync.readDeviceAuthority", () =>
        db.prepare("SELECT CASE WHEN m.left_at IS NULL THEN m.rank END AS rank, d.revoked_at IS NULL AS valid FROM addon_devices d JOIN members m ON m.id = d.member_id WHERE d.id = ?")
          .bind(deviceId).first<DeviceAuthorityRow>()),
      readMatchingPrecursorChains: (at, itemId) => tryD1("addon-sync.readMatchingPrecursorChains", async () =>
        (await db.prepare(`SELECT DISTINCT chain.value ->> '$.id' AS chain_id FROM raid_loot_snapshots s
          JOIN raids r ON r.id = s.raid_id, json_each(s.payload, '$.legendary.chains') AS chain
          WHERE ? BETWEEN unixepoch(r.starts_at) - ? AND unixepoch(r.ends_at) + ? AND chain.value ->> '$.precursor_id' = ?
          AND r.status <> 'cancelled' LIMIT 2`)
          .bind(at, RAID_BEFORE_SECONDS, RAID_OVERTIME_SECONDS, itemId).all<{ readonly chain_id: number }>()).results.map(row => row.chain_id)),
      commitStoreEvents: input => Effect.gen(function* () {
        const built = yield* tryD1("addon-sync.commitStoreEvents.build", async () => {
          const uploaderAllowed = input.importedBy === null ? DEVICE_ALLOWED_SQL : `EXISTS (SELECT 1 FROM members m
        WHERE m.id = ? AND m.left_at IS NULL AND (m.rank = 'gm' OR (m.rank = 'officer' AND EXISTS
          (SELECT 1 FROM json_each(m.duties) WHERE value = 'loot'))))`;

          const uploadActor = input.importedBy ?? input.deviceId;
          const projections = input.plans.map(plan => prepareLegendaryIngestStatements(db, plan));
          const guards = projections.flatMap(row => row.guards);

          if (guards.length > 0) {
            guards.unshift(db.prepare(`INSERT INTO qm_chain_write_guard (ready) SELECT ${uploaderAllowed}
          AND NOT EXISTS (SELECT 1 FROM addon_installs WHERE install_id = ? AND device_id <> ?)
          AND NOT EXISTS (SELECT 1 FROM addon_events e, json_each(?) saved
            WHERE e.install_id = ? AND e.seq = saved.value ->> '$[0]' AND e.raid_id IS NOT saved.value ->> '$[1]')`)
              .bind(uploadActor, input.installId, input.deviceId, input.seenSequencesJson, input.installId));
          }

          const writes = projections.flatMap(row => row.writes);

          if (input.sequenceIncidents.length > 0) {
            writes.push(db.prepare(`INSERT OR IGNORE INTO qm_chain_incidents (incident_key, raid_id, kind, evidence)
          SELECT claim.value ->> '$.key', claim.value ->> '$.raid', 'install_sequence_reused',
            json_object('event', e.event_id, 'recorded_raid', e.raid_id, 'claimed_raid', claim.value ->> '$.raid')
          FROM json_each(?) claim JOIN addon_events e ON e.event_id = claim.value ->> '$.event'
          WHERE e.raid_id IS NOT (claim.value ->> '$.raid') AND ${uploaderAllowed} AND ${INSTALL_OWNED_SQL}`)
              .bind(JSON.stringify(input.sequenceIncidents), uploadActor, input.installId, input.deviceId));
          }

          for (const holder of input.raidlessHolders) {
            if (holder.recipientMemberId !== null) {
              writes.push(db.prepare(`INSERT OR IGNORE INTO qm_chain_events
          (chain_id, member_id, kind, source, evidence, by, at, fact_key, reason)
          SELECT ?, ?, 'holder', 'delivery', ?, ?, ?, ?, 'given by an unsupported addon'
          WHERE EXISTS (SELECT 1 FROM addon_events WHERE event_id = ? AND device_id = ? AND ambiguous = 1 AND receive_batch = ?)`)
                .bind(holder.chainId, holder.recipientMemberId, holder.eventId, input.memberId, input.now, `receipt:${holder.eventId}`, holder.eventId, input.deviceId, input.receiveBatch));
            }

            writes.push(db.prepare(`INSERT OR IGNORE INTO qm_chain_incidents (incident_key, kind, evidence)
          SELECT ?, 'unsupported_given_raid_unknown', ? WHERE EXISTS (SELECT 1 FROM addon_events WHERE event_id = ? AND device_id = ? AND ambiguous = 1)`)
              .bind(`unsupported:${holder.eventId}`, holder.eventId, holder.eventId, input.deviceId));
          }

          if (input.recordedRaidlessHolder) writes.push(...duplicateHolderStatements(db, input.now));

          const statements: readonly D1PreparedStatement[] = [
            ...guards,
            db.prepare(`INSERT INTO addon_installs (install_id, device_id, created_at) SELECT ?, ?, ? WHERE ? IS NULL AND ${uploaderAllowed} ON CONFLICT (install_id) DO NOTHING`)
              .bind(input.installId, input.deviceId, input.now, input.importedBy, uploadActor),
            db.prepare(`INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, raid_id, received_at, package_id, ambiguous, rseq, imported_by, receive_batch,
            qm_actor_id, qm_actor_rank, qm_device_valid, qm_members_by_name)
            SELECT ? || ':' || (e.value ->> '$.seq'), ?, ?, e.value ->> '$.seq', e.value ->> '$.kind', e.value ->> '$.at',
              CASE WHEN EXISTS (SELECT 1 FROM characters c JOIN members m ON m.id = c.member_id
                WHERE c.id = e.value ->> '$.projection.character_id' AND c.member_id = e.value ->> '$.projection.member_id'
                  AND (c.first_name || ' ' || c.last_name) = e.value ->> '$.projection.character'
                  AND c.archived_at IS NULL AND m.left_at IS NULL)
                THEN e.value -> '$.projection' ELSE e.value ->> '$.payload' END,
              e.value ->> '$.valid', e.value ->> '$.raid_id', ?, e.value ->> '$.package_id', COALESCE(e.value ->> '$.ambiguous', 0), e.value ->> '$.rseq', ?, ?,
              ?, ?, ?, e.value ->> '$.qm_members_by_name'
            FROM json_each(?) AS e WHERE ${uploaderAllowed} AND ${INSTALL_OWNED_SQL}
            ON CONFLICT DO NOTHING RETURNING seq`)
              .bind(input.installId, input.deviceId, input.installId, input.now, input.importedBy, input.receiveBatch, input.memberId, input.actorRank, input.actorValid, input.eventsJson, uploadActor, input.installId, input.deviceId),
            ...input.raids.map(raidId => db.prepare(`INSERT INTO addon_raid_settlements (raid_id, state, last_upload_at, updated_at, upload_generation) SELECT ?, 'collecting', ?, ?, 1
              WHERE ${uploaderAllowed} AND ${INSTALL_OWNED_SQL} AND EXISTS (SELECT 1 FROM addon_events WHERE install_id = ? AND raid_id = ? AND receive_batch = ?)
            ON CONFLICT (raid_id) DO UPDATE SET last_upload_at = excluded.last_upload_at, updated_at = excluded.updated_at, upload_generation = upload_generation + 1
            RETURNING raid_id, upload_generation`)
              .bind(raidId, input.now, input.now, uploadActor, input.installId, input.deviceId, input.installId, raidId, input.receiveBatch)),
            db.prepare(`UPDATE addon_devices SET last_seen_at = ? WHERE id = ? AND ? IS NULL AND ${DEVICE_ALLOWED_SQL}`)
              .bind(input.now, input.deviceId, input.importedBy, input.deviceId),
            ...writes,
          ];

          return { statements, guardCount: guards.length };
        });

        const results = yield* runD1Batch(db, "addon-sync.commitStoreEvents", batchRequired, built.statements).pipe(Effect.mapError(asChainRaidConflict));
        const eventInsertIndex = built.guardCount + 1;
        const generationRows = results.slice(eventInsertIndex + 1, eventInsertIndex + 1 + input.raids.length).flatMap(result => result.results ?? []);
        const stored = results[eventInsertIndex]?.results?.length ?? 0;

        return {
          stored,
          generations: tryD1Sync("addon-sync.decodeGenerations", () => decodeGenerationRows(generationRows)),
        };
      }),
      insertUnverifiedStandInIncident: (raidId, incidentKey, evidence) => tryD1("addon-sync.insertUnverifiedStandInIncident", async () => {
        await db.prepare(`INSERT OR IGNORE INTO qm_chain_incidents (incident_key, raid_id, kind, evidence)
          SELECT ?, raid_id, 'unverified_stand_in', ? FROM raid_loot_snapshots
          WHERE raid_id = ? AND json_type(payload, '$.legendary') = 'object'`)
          .bind(incidentKey, evidence, raidId).run();
      }),
      readBoundInstallPackages: (raidId, installId) => tryD1("addon-sync.readBoundInstallPackages", async () =>
        (await db.prepare(`SELECT d.id, d.member_id AS memberId, m.display_name AS displayName, p.package_id, p.snapshot_id
        FROM addon_installs i JOIN addon_devices d ON d.id = i.device_id JOIN members m ON m.id = d.member_id
        JOIN qm_chain_packages p ON p.install_id = i.install_id AND p.raid_id = ?
        WHERE i.install_id = ?`).bind(raidId, installId).all<BoundInstallPackageRow>()).results),
      readHeldEvents: (memberId, raidId) => tryD1("addon-sync.readHeldEvents", async () =>
        (await db.prepare(`SELECT e.install_id AS installId, m.display_name AS owner, COUNT(*) AS events, MIN(e.at) AS firstAt, MAX(e.at) AS lastAt
        FROM addon_events e JOIN addon_devices d ON d.id = e.device_id AND d.revoked_at IS NULL JOIN members m ON m.id = d.member_id
        WHERE e.ambiguous = 1 AND ${HELD_OWNER_SQL} AND (? IS NULL OR ${raidWindowSql("e")})
        GROUP BY e.install_id, m.display_name ORDER BY MIN(e.at), e.install_id`)
          .bind(memberId, memberId, raidId, raidId, raidId).all<HeldInstallRow>()).results),
      readOfficerUploadStatus: (memberId, now) => Effect.flatMap(
        runCheckedD1BatchWith(db, "addon-sync.readOfficerUploadStatus", () => [
          db.prepare("SELECT 1 AS ok FROM members WHERE id = ? AND left_at IS NULL AND rank IN ('gm', 'officer')").bind(memberId),
          db.prepare(`WITH active_devices AS (
              SELECT
                d.id,
                d.install_name,
                d.created_at,
                d.last_seen_at,
                (
                  SELECT e.received_at
                  FROM addon_events e
                  WHERE e.device_id = d.id
                  ORDER BY e.received_at DESC, e.seq DESC
                  LIMIT 1
                ) AS last_upload_at
              FROM addon_devices d
              WHERE d.member_id = ? AND d.revoked_at IS NULL
            )
            SELECT id, install_name, created_at, last_seen_at, last_upload_at
            FROM active_devices
            ORDER BY
              CASE WHEN last_upload_at IS NOT NULL THEN 0 WHEN last_seen_at IS NOT NULL THEN 1 ELSE 2 END ASC,
              COALESCE(last_upload_at, last_seen_at, created_at) DESC,
              created_at DESC,
              id ASC`)
            .bind(memberId),
          db.prepare(`SELECT r.id, CASE WHEN r.title <> '' THEN r.title ELSE r.instance END AS title,
              r.starts_at, r.ends_at, s.state, s.settled_at
            FROM raids r
            LEFT JOIN addon_raid_settlements s ON s.raid_id = r.id
            WHERE r.is_optional = 0 AND r.status <> 'cancelled' AND unixepoch(r.starts_at) <= unixepoch(?)
            ORDER BY unixepoch(r.starts_at) DESC, r.id DESC
            LIMIT 1`)
            .bind(now),
          db.prepare(`SELECT COUNT(*) AS count
            FROM addon_events e
            JOIN addon_devices d ON d.id = e.device_id AND d.revoked_at IS NULL
            WHERE e.ambiguous = 1 AND d.member_id = ?`)
            .bind(memberId),
        ]),
        ([officerRes, devicesRes, latestRaidRes, heldRes]) => tryD1Sync("addon-sync.readOfficerUploadStatus", (): OfficerUploadStatusRows => {
          const isOfficer = d1BatchRows(officerRes).length > 0;

          const devices: OfficerDeviceUploadRow[] = d1BatchRows(devicesRes).map(row => ({
            id: d1Text(row, "id"),
            install_name: d1Text(row, "install_name"),
            created_at: d1Text(row, "created_at"),
            last_seen_at: d1OptText(row, "last_seen_at"),
            last_upload_at: d1OptText(row, "last_upload_at"),
          }));

          const latestRaidRow = d1BatchRows(latestRaidRes)[0];

          const latestRaid: LatestRaidSettlementRow | null = latestRaidRow === undefined
            ? null
            : {
                id: d1Num(latestRaidRow, "id"),
                title: d1Text(latestRaidRow, "title"),
                starts_at: d1Text(latestRaidRow, "starts_at"),
                ends_at: d1Text(latestRaidRow, "ends_at"),
                state: readSettlementState(latestRaidRow),
                settled_at: d1OptText(latestRaidRow, "settled_at"),
              };

          const heldRow = d1BatchRows(heldRes)[0];
          const heldCount = heldRow === undefined ? 0 : d1Num(heldRow, "count");

          return { isOfficer, devices, latestRaid, heldCount };
        }),
      ),
      readAgentOfficerUploadStatus: (memberId, limit = AGENT_OFFICER_DEVICE_LIMIT) => {
        const capped = Math.max(1, Math.min(20, limit));
        const fetchLimit = capped + 1;

        return Effect.flatMap(
          runCheckedD1BatchWith(db, "addon-sync.readAgentOfficerUploadStatus", () => [
            db.prepare("SELECT 1 AS ok FROM members WHERE id = ? AND left_at IS NULL AND rank IN ('gm', 'officer')").bind(memberId),
            db.prepare(`SELECT
                COUNT(*) AS total_active_devices,
                MAX((
                  SELECT e.received_at
                  FROM addon_events e
                  WHERE e.device_id = d.id
                  ORDER BY e.received_at DESC, e.seq DESC
                  LIMIT 1
                )) AS last_upload_at
              FROM addon_devices d
              WHERE d.member_id = ? AND d.revoked_at IS NULL`)
              .bind(memberId),
            db.prepare(`SELECT
                d.created_at,
                d.last_seen_at,
                (
                  SELECT e.received_at
                  FROM addon_events e
                  WHERE e.device_id = d.id
                  ORDER BY e.received_at DESC, e.seq DESC
                  LIMIT 1
                ) AS last_upload_at
              FROM addon_devices d
              WHERE d.member_id = ? AND d.revoked_at IS NULL
              ORDER BY d.rowid DESC
              LIMIT ?`)
              .bind(memberId, fetchLimit),
            db.prepare(`SELECT COUNT(*) AS count
              FROM addon_events e
              JOIN addon_devices d ON d.id = e.device_id AND d.revoked_at IS NULL
              WHERE e.ambiguous = 1 AND d.member_id = ?`)
              .bind(memberId),
          ]),
          ([officerRes, summaryRes, devicesRes, heldRes]) => tryD1Sync("addon-sync.readAgentOfficerUploadStatus", (): AgentOfficerUploadStatusRows => {
            const isOfficer = d1BatchRows(officerRes).length > 0;
            const summaryRow = d1BatchRows(summaryRes)[0];
            const totalActiveDevices = summaryRow === undefined ? 0 : d1Num(summaryRow, "total_active_devices");
            const lastUploadAt = summaryRow === undefined ? null : d1OptText(summaryRow, "last_upload_at");

            const allDevices: AgentOfficerDeviceUploadRow[] = d1BatchRows(devicesRes).map(row => ({
              created_at: d1Text(row, "created_at"),
              last_seen_at: d1OptText(row, "last_seen_at"),
              last_upload_at: d1OptText(row, "last_upload_at"),
            }));

            const truncated = allDevices.length > capped || totalActiveDevices > capped;
            const devices = allDevices.slice(0, capped);
            const heldRow = d1BatchRows(heldRes)[0];
            const heldCount = heldRow === undefined ? 0 : d1Num(heldRow, "count");

            return { isOfficer, totalActiveDevices, lastUploadAt, devices, truncated, heldCount };
          }),
        );
      },
      isActiveOfficer: actorId => tryD1("addon-sync.isActiveOfficer", async () =>
        await db.prepare("SELECT 1 AS ok FROM members WHERE id = ? AND left_at IS NULL AND rank IN ('gm', 'officer')").bind(actorId).first() !== null),
      isOfficialActiveRaid: raidId => tryD1("addon-sync.isOfficialActiveRaid", async () =>
        await db.prepare(OFFICIAL_RAID_SQL).bind(raidId).first() !== null),
      readHeldTargetEvents: (installId, every, pickedJson, actorId, raidId) => tryD1("addon-sync.readHeldTargetEvents", async () =>
        (await db.prepare(`SELECT h.event_id, h.seq, h.payload FROM addon_events h WHERE ${HELD_TARGET_SQL}`)
          .bind(installId, every, pickedJson, actorId, actorId, raidId, raidId).all<HeldTargetEventRow>()).results),
      hasAlreadyMovedEvents: (installId, raidId, actorId, every, pickedJson) => tryD1("addon-sync.hasAlreadyMovedEvents", async () =>
        await db.prepare(`SELECT 1 FROM addon_events e JOIN addon_devices d ON d.id = e.device_id
          WHERE e.install_id = ? AND e.raid_id = ? AND e.ambiguous = 0 AND d.revoked_at IS NULL AND ${HELD_OWNER_SQL}
            AND (? = 1 OR e.seq IN (SELECT value FROM json_each(?))) LIMIT 1`)
          .bind(installId, raidId, actorId, actorId, every, pickedJson).first() !== null),
      commitAssignAmbiguousEvents: input => Effect.gen(function* () {
        const [moved] = yield* buildAndRunD1Batch(db, "addon-sync.commitAssignAmbiguousEvents", batchRequired, () => {
          const binds = [input.renamedJson, input.installId, 0, input.targetSeqsJson, input.actorId, input.actorId, input.raidId, input.raidId] as const;

          return [
            db.prepare(`${SELECTED_ASSIGN_SQL} UPDATE addon_events SET raid_id = ?, ambiguous = 0
          WHERE event_id IN (SELECT event_id FROM selected) AND NOT ${CLASH_ASSIGN_SQL} AND EXISTS (${OFFICIAL_RAID_SQL}) RETURNING CASE WHEN kind = 'award' AND valid = 1 AND EXISTS
              (SELECT 1 FROM addon_raid_settlements WHERE raid_id = ? AND state = 'settled') THEN seq END AS closed_award_seq`)
              .bind(...binds, input.raidId, input.raidId, input.raidId, input.raidId, input.raidId),
            db.prepare(`INSERT INTO addon_raid_settlements (raid_id, state, last_upload_at, updated_at, upload_generation) SELECT ?, 'collecting', ?, ?, 1 WHERE changes() > 0
          ON CONFLICT (raid_id) DO UPDATE SET last_upload_at = excluded.last_upload_at, updated_at = excluded.updated_at, upload_generation = upload_generation + 1`)
              .bind(input.raidId, input.now, input.now),
            ...input.rewrites.map(rewrite => db.prepare(`UPDATE addon_events SET payload = ? WHERE event_id = ? AND raid_id = ? AND payload = ? AND EXISTS (${OFFICIAL_RAID_SQL})`)
              .bind(rewrite.payload, rewrite.eventId, input.raidId, rewrite.previousPayload, input.raidId)),
          ];
        });

        const rows = moved?.results ?? [];

        return {
          moved: rows.length,
          closedAwards: tryD1Sync("addon-sync.decodeClosedAwardRows", () => decodeClosedAwardRows(rows)),
        };
      }),
      isAssignBlockedBySlotClash: (renamedJson, installId, targetSeqsJson, actorId, raidId) => tryD1("addon-sync.isAssignBlockedBySlotClash", async () => {
        const blocked = await db.prepare(`${SELECTED_ASSIGN_SQL} SELECT ${CLASH_ASSIGN_SQL} AS blocked`)
          .bind(renamedJson, installId, 0, targetSeqsJson, actorId, actorId, raidId, raidId, raidId, raidId)
          .first<{ readonly blocked: number }>();

        return blocked?.blocked === 1;
      }),
    }));
  }
}
