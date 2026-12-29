import { appliedReceipt, commandGuard, type AppliedCommand } from "./addon-calendar-store.ts";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";
import type { AttendanceDraft } from "./addon-wire.ts";
import type { D1Database, D1PreparedStatement } from "@tiger/core/d1-types";
import type { Actor } from "./jobs-store.ts";
import { D1Failed, tryD1 } from "./d1.ts";
import { INCIDENT_KINDS, type IncidentKind } from "./incident-kinds.ts";

export class LootRecordsStoreError extends Data.TaggedError("LootRecordsStoreError")<{
  readonly code: "invalid_actor" | "invalid_limit" | "invalid_incident_row" | "batch_required" | "batch_failed" | "bench_changed" | "settlement_changed";
  readonly reason: string;
}> {
  override get message(): string {
    return this.reason;
  }
}

export const mapLootRecordsError = (error: D1Failed): D1Failed =>
  error.cause instanceof LootRecordsStoreError
    ? new D1Failed({ operation: error.operation, cause: new Error(error.cause.reason) })
    : error;

export interface Incident {
  readonly id: number;
  readonly kind: IncidentKind;
  readonly raidId: number | null;
  readonly itemName: string;
  readonly slotKey: string | null;
  readonly dropId: number | null;
  readonly fromMemberId: string | null;
  readonly fromName: string | null;
  readonly toMemberId: string | null;
  readonly toName: string | null;
  readonly summary: string;
  readonly source: "officer" | "settlement";
  readonly recordedBy: string | null;
  readonly recordedAt: string;
  readonly resolution: string | null;
  readonly resolvedBy: string | null;
  readonly resolvedAt: string | null;
}

export interface BenchMark {
  readonly raidId: number;
  readonly memberId: string;
  readonly name: string;
  readonly fromMinute: number;
  readonly toMinute: number;
  readonly recordedBy: string;
  readonly recordedAt: string;
}

export interface IncidentInput {
  readonly kind: IncidentKind;
  readonly raidId: number | null;
  readonly itemName: string;
  readonly slotKey?: string | null | undefined;
  readonly fromMemberId: string | null;
  readonly toMemberId: string | null;
  readonly summary: string;
  readonly key: string;
  readonly now: string;
}

export type RecordOutcome =
  | { readonly outcome: "recorded" | "already_recorded"; readonly incident: Incident }
  | { readonly outcome: "not_authorized" | "invalid" | "missing_raid" | "unknown_member" | "unknown_copy" };

export interface AwardCopy {
  readonly slotKey: string;
  readonly raidId: number;
  readonly raidStartsAt: string;
  readonly itemName: string;
  readonly boss: string;
  readonly winnerName: string | null;
  readonly state: "delivered" | "unclaimed" | "conflict" | "undelivered";
}

export type ResolveOutcome =
  | { readonly outcome: "resolved" | "already_resolved"; readonly incident: Incident }
  | { readonly outcome: "not_authorized" | "invalid" | "not_found" };

export interface BenchInput {
  readonly raidId: number;
  readonly memberId: string;
  readonly fromMinute: number | null;
  readonly toMinute: number | null;
  readonly now: string;
}

export type BenchOutcome =
  | { readonly outcome: "marked" | "removed"; readonly mark: BenchMark }
  | { readonly outcome: "not_authorized" | "missing_raid" | "invalid" | "unknown_member" | "not_marked" };

export interface SqlGuard {
  readonly sql: string;
  readonly values: readonly (string | number)[];
}

export type BenchRecountFacts =
  | { readonly kind: "unsettled" }
  | { readonly kind: "no_officer"; readonly uploadGeneration: number }
  | { readonly kind: "protected"; readonly uploadGeneration: number; readonly onlineIds: string }
  | {
    readonly kind: "delete";
    readonly uploadGeneration: number;
    readonly onlineIds: string;
    readonly benchMarkGuard: string | null;
  }
  | {
    readonly kind: "upsert";
    readonly uploadGeneration: number;
    readonly onlineIds: string;
    readonly benchMarkGuard: string | null;
    readonly officer: string;
    readonly now: string;
    readonly draft: AttendanceDraft;
  };

export const OFFICIAL_RAID_SQL = "r.is_optional = 0 AND r.status <> 'cancelled'";

export const ACTIVE_RAID_SQL = `EXISTS (SELECT 1 FROM raids r WHERE r.id = ? AND ${OFFICIAL_RAID_SQL})`;

export const SETTLED_RAID_FROM_SQL = `FROM raids r JOIN addon_raid_settlements s ON s.raid_id = r.id AND s.state = 'settled' WHERE r.id = ? AND ${OFFICIAL_RAID_SQL}`;

export const RECOUNTABLE_ATTENDANCE_SQL = `(attendance.status = 'reserve_unused' OR EXISTS (
  SELECT 1 FROM characters c JOIN members m ON m.id = c.member_id
  WHERE c.id = attendance.character_id AND c.member_id = attendance.member_id
    AND c.archived_at IS NULL AND m.left_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM characters alt WHERE alt.member_id = attendance.member_id
        AND alt.archived_at IS NOT NULL AND alt.id IN (SELECT value FROM json_each(?))
    )
))`;

function andSqlGuard(left: SqlGuard, right: SqlGuard | null | undefined): SqlGuard {
  return right === null || right === undefined ? left : { sql: `${left.sql} AND ${right.sql}`, values: [...left.values, ...right.values] };
}

export function attendanceWriteStatement(
  db: D1Database,
  draft: AttendanceDraft,
  raidId: number,
  officer: string,
  now: string,
  guard: SqlGuard,
  onlineIds: string,
): D1PreparedStatement {
  return db.prepare(`
      INSERT INTO attendance (raid_id, member_id, character_id, status, minutes, recorded_by, recorded_at, source, spans)
      SELECT ?, ?, ?, ?, ?, ?, ?, 'addon', ? WHERE ${guard.sql} AND ${ACTIVE_RAID_SQL}
      ON CONFLICT (raid_id, member_id) DO UPDATE SET character_id = excluded.character_id, status = excluded.status, minutes = excluded.minutes,
        recorded_by = excluded.recorded_by, recorded_at = excluded.recorded_at, spans = excluded.spans
      WHERE attendance.source = 'addon' AND ${RECOUNTABLE_ATTENDANCE_SQL} AND (attendance.status <> excluded.status OR attendance.minutes IS NOT excluded.minutes OR attendance.character_id IS NOT excluded.character_id OR attendance.spans IS NOT excluded.spans)`)
    .bind(raidId, draft.memberId, draft.characterId, draft.status, draft.minutes, officer, now, JSON.stringify(draft.spans), ...guard.values, raidId, onlineIds);
}

export function buildBenchRecountParts(
  db: D1Database,
  raidId: number,
  memberId: string,
  facts: BenchRecountFacts,
) {
  const noRecount = (settlementGuard: SqlGuard) => ({ recounted: false, settlementGuard, statements: () => [] });

  if (facts.kind === "unsettled") return noRecount({ sql: `NOT EXISTS (SELECT 1 ${SETTLED_RAID_FROM_SQL})`, values: [raidId] });
  const settlementGuard: SqlGuard = { sql: `EXISTS (SELECT 1 ${SETTLED_RAID_FROM_SQL} AND s.upload_generation = ?)`, values: [raidId, facts.uploadGeneration] };

  if (facts.kind === "no_officer") return noRecount(settlementGuard);

  if (facts.kind === "protected") {
    const protectedRow: SqlGuard = {
      sql: `EXISTS (SELECT 1 FROM attendance WHERE raid_id = ? AND member_id = ? AND source = 'addon' AND NOT ${RECOUNTABLE_ATTENDANCE_SQL})`,
      values: [raidId, memberId, facts.onlineIds],
    };

    return noRecount(andSqlGuard(settlementGuard, protectedRow));
  }

  const notProtected: SqlGuard = {
    sql: `NOT EXISTS (SELECT 1 FROM attendance WHERE raid_id = ? AND member_id = ? AND source = 'addon' AND NOT ${RECOUNTABLE_ATTENDANCE_SQL})`,
    values: [raidId, memberId, facts.onlineIds],
  };

  const markGuard: SqlGuard | null = facts.benchMarkGuard === null ? null : {
    sql: "COALESCE((SELECT json_array(from_minute, to_minute) FROM raid_bench_marks WHERE raid_id = ? AND member_id = ?), '') = ?",
    values: [raidId, memberId, facts.benchMarkGuard],
  };

  const planGuard = andSqlGuard(andSqlGuard(settlementGuard, notProtected), markGuard);

  return {
    recounted: true,
    settlementGuard: planGuard,
    statements: (extraGuard?: SqlGuard) => {
      const guard = andSqlGuard(planGuard, extraGuard);

      return facts.kind === "delete"
        ? [db.prepare(`DELETE FROM attendance WHERE raid_id = ? AND member_id = ? AND source = 'addon' AND ${guard.sql}`)
          .bind(raidId, memberId, ...guard.values)]
        : [attendanceWriteStatement(db, facts.draft, raidId, facts.officer, facts.now, guard, facts.onlineIds)];
    },
  };
}

export type RemoveBenchRecountOutcome =
  | { readonly outcome: "removed"; readonly mark: BenchMark; readonly recounted: boolean }
  | { readonly outcome: "not_authorized" | "not_marked" };

export const MAX_MEMBER_LOOT_INCIDENTS_LIMIT = 25;

export type MemberLootIncidentsRead =
  | { readonly status: "ok"; readonly incidents: readonly Incident[] }
  | { readonly status: "denied" };

export const BENCH_WINDOW_MINUTES = 120;

export interface AddonIncident {
  readonly id: number;
  readonly kind: IncidentKind;
  readonly raid_id: number | null;
  readonly item: string;
  readonly slot_key: string | null;
  readonly member: string | null;
  readonly from: string | null;
  readonly to: string | null;
  readonly summary: string;
  readonly recorded_by: string;
  readonly at: number;
  readonly resolution: string | null;
  readonly resolved_by: string | null;
  readonly resolved_at: number | null;
}

export interface AddonBenchMark {
  readonly kind: "bench";
  readonly raid_id: number;
  readonly member: string;
  readonly member_id: string;
  readonly from_minute: number;
  readonly to_minute: number;
  readonly summary: string;
  readonly at: number;
}

export interface AddonRecords {
  readonly incidents: readonly AddonIncident[];
  readonly bench_marks: readonly AddonBenchMark[];
  readonly corrections: readonly AddonIncident[];
}

const REMOVE_BENCH_TRIES = 3;

const OFFICER_SQL = "SELECT 1 AS ok FROM members WHERE id = ? AND left_at IS NULL AND rank IN ('gm', 'officer')";

const NAME_SQL = (column: string) => `COALESCE((SELECT c.first_name || ' ' || c.last_name FROM characters c WHERE c.member_id = ${column} AND c.is_main = 1 AND c.archived_at IS NULL), (SELECT display_name FROM members WHERE id = ${column}))`;

const INCIDENT_SELECT = `SELECT i.id, i.kind, i.raid_id, i.item_name, i.slot_key, i.drop_id, i.from_member_id, ${NAME_SQL("i.from_member_id")} AS from_name,
  i.to_member_id, ${NAME_SQL("i.to_member_id")} AS to_name, i.summary, i.source, i.recorded_by, i.recorded_at, i.resolution, i.resolved_by, i.resolved_at
  FROM loot_incidents i`;

interface IncidentRow {
  readonly id: number;
  readonly kind: IncidentKind;
  readonly raid_id: number | null;
  readonly item_name: string;
  readonly slot_key: string | null;
  readonly drop_id: number | null;
  readonly from_member_id: string | null;
  readonly from_name: string | null;
  readonly to_member_id: string | null;
  readonly to_name: string | null;
  readonly summary: string;
  readonly source: "officer" | "settlement";
  readonly recorded_by: string | null;
  readonly recorded_at: string;
  readonly resolution: string | null;
  readonly resolved_by: string | null;
  readonly resolved_at: string | null;
}

interface BenchMarkRow {
  readonly raid_id: number;
  readonly member_id: string;
  readonly name: string;
  readonly from_minute: number;
  readonly to_minute: number;
  readonly recorded_by: string;
  readonly recorded_at: string;
}

interface StoredBenchMarkRow extends BenchMarkRow {
  readonly revision: number;
}

interface StoredBenchMark {
  readonly revision: number;
  readonly mark: BenchMark;
}

const guardedMemberIncident = Schema.Struct({
  authorized: Schema.Literal(1),
  id: Schema.NullOr(Schema.Int),
  kind: Schema.NullOr(Schema.Literals(INCIDENT_KINDS)),
  raid_id: Schema.NullOr(Schema.Int),
  item_name: Schema.NullOr(Schema.String.check(Schema.isMinLength(1))),
  slot_key: Schema.NullOr(Schema.String),
  drop_id: Schema.NullOr(Schema.Int),
  from_member_id: Schema.NullOr(Schema.String),
  from_name: Schema.NullOr(Schema.String),
  to_member_id: Schema.NullOr(Schema.String),
  to_name: Schema.NullOr(Schema.String),
  summary: Schema.NullOr(Schema.String.check(Schema.isMinLength(1))),
  source: Schema.NullOr(Schema.Literals(["officer", "settlement"])),
  recorded_by: Schema.NullOr(Schema.String),
  recorded_at: Schema.NullOr(Schema.String),
  resolution: Schema.NullOr(Schema.String),
  resolved_by: Schema.NullOr(Schema.String),
  resolved_at: Schema.NullOr(Schema.String),
});

const decodeGuardedMemberIncident = Schema.decodeUnknownOption(guardedMemberIncident, strictFields);

const storeFailure = (operation: string, code: LootRecordsStoreError["code"], reason: string): D1Failed =>
  new D1Failed({ operation, cause: new LootRecordsStoreError({ code, reason }) });

function toIncident(row: IncidentRow): Incident {
  return {
    id: row.id, kind: row.kind, raidId: row.raid_id, itemName: row.item_name, slotKey: row.slot_key, dropId: row.drop_id,
    fromMemberId: row.from_member_id, fromName: row.from_name, toMemberId: row.to_member_id, toName: row.to_name,
    summary: row.summary, source: row.source, recordedBy: row.recorded_by, recordedAt: row.recorded_at,
    resolution: row.resolution, resolvedBy: row.resolved_by, resolvedAt: row.resolved_at,
  };
}

function toBenchMark(row: BenchMarkRow): BenchMark {
  return {
    raidId: row.raid_id,
    memberId: row.member_id,
    name: row.name,
    fromMinute: row.from_minute,
    toMinute: row.to_minute,
    recordedBy: row.recorded_by,
    recordedAt: row.recorded_at,
  };
}

function sameBenchMark(left: StoredBenchMark, right: StoredBenchMark): boolean {
  return left.revision === right.revision
    && left.mark.fromMinute === right.mark.fromMinute
    && left.mark.toMinute === right.mark.toMinute
    && left.mark.recordedBy === right.mark.recordedBy
    && left.mark.recordedAt === right.mark.recordedAt;
}

function isKind(value: string): value is IncidentKind {
  return INCIDENT_KINDS.some(kind => kind === value);
}

function hasNoIncidentValues(row: typeof guardedMemberIncident.Type): boolean {
  return Object.entries(row).every(([field, value]) => field === "authorized" || value === null);
}

function toUnix(iso: string): number {
  return Math.floor(Date.parse(iso) / 1000);
}

function addonIncident(incident: Incident, names: ReadonlyMap<string, string>): AddonIncident {
  return {
    id: incident.id, kind: incident.kind, raid_id: incident.raidId, item: incident.itemName, slot_key: incident.slotKey,
    member: incident.fromName ?? incident.toName, from: incident.fromName, to: incident.toName,
    summary: `${incident.itemName}: ${incident.summary}`,
    recorded_by: incident.recordedBy === null ? "Quartermaster" : names.get(incident.recordedBy) ?? incident.recordedBy,
    at: toUnix(incident.recordedAt),
    resolution: incident.resolution,
    resolved_by: incident.resolvedBy === null ? null : names.get(incident.resolvedBy) ?? incident.resolvedBy,
    resolved_at: incident.resolvedAt === null ? null : toUnix(incident.resolvedAt),
  };
}

export type SettlementIncidentKind = "conflict" | "undelivered" | "wrong_delivery";

export function settlementSourceKey(slotKey: string, cause?: "manual_record" | SettlementIncidentKind): string {
  if (cause === "wrong_delivery") return `settlement-wrong:${slotKey}`;

  return cause === "manual_record" ? `settlement-manual:${slotKey}` : `settlement:${slotKey}`;
}

function decodeMemberIncidents(
  actorId: string,
  rawRows: readonly (typeof guardedMemberIncident.Encoded)[],
  limit: number,
): { readonly ok: true; readonly read: MemberLootIncidentsRead } | { readonly ok: false; readonly reason: string } {
  if (rawRows.length === 0) return { ok: true, read: { status: "denied" } };

  const incidents: Incident[] = [];
  const seenIds = new Set<number>();

  for (const raw of rawRows) {
    const parsed = decodeGuardedMemberIncident(raw);

    if (Option.isNone(parsed)) {
      return { ok: false, reason: "Member loot incidents read returned an unverified row" };
    }

    const row = parsed.value;

    if (row.id === null) {
      if (rawRows.length !== 1 || !hasNoIncidentValues(row)) {
        return { ok: false, reason: "Member loot incidents read returned an incomplete sentinel row" };
      }

      return { ok: true, read: { status: "ok", incidents: [] } };
    }

    if (rawRows.length > limit) {
      return { ok: false, reason: "Member loot incidents read returned more rows than requested" };
    }

    if (row.kind === null || row.item_name === null || row.summary === null || row.source === null || row.recorded_at === null) {
      return { ok: false, reason: "Member loot incidents read returned an incomplete incident row" };
    }

    if (row.from_member_id !== actorId && row.to_member_id !== actorId) {
      return { ok: false, reason: "Member loot incidents read returned an unrelated incident row" };
    }

    if (seenIds.has(row.id)) {
      return { ok: false, reason: "Member loot incidents read returned a duplicate incident row" };
    }

    seenIds.add(row.id);
    incidents.push(toIncident({
      ...row,
      id: row.id,
      kind: row.kind,
      item_name: row.item_name,
      summary: row.summary,
      source: row.source,
      recorded_at: row.recorded_at,
    }));
  }

  return { ok: true, read: { status: "ok", incidents } };
}

export class LootRecordsStore extends Context.Service<LootRecordsStore, {
  readonly readMemberLootIncidents: (actor: Actor, limit: number, publishedOnly?: boolean) => Effect.Effect<MemberLootIncidentsRead, D1Failed>;
  readonly record: (actor: { readonly member_id: string }, input: IncidentInput) => Effect.Effect<RecordOutcome, D1Failed>;
  readonly resolve: (actor: { readonly member_id: string }, input: { readonly id: number; readonly resolution: string; readonly now: string }) => Effect.Effect<ResolveOutcome, D1Failed>;
  readonly recentCopies: (actor: { readonly member_id: string }, filter: { readonly raidId: number | null; readonly limit: number }) => Effect.Effect<readonly AwardCopy[] | null, D1Failed>;
  readonly list: (actor: { readonly member_id: string }, filter: { readonly open: boolean; readonly raidId: number | null; readonly limit: number }) => Effect.Effect<readonly Incident[] | null, D1Failed>;
  readonly benchNights: (now: string) => Effect.Effect<ReadonlyMap<string, number>, D1Failed>;
  readonly stampBench: <R>(
    receipt: AppliedCommand, raidId: number | null, mark: Pick<BenchMark, "memberId" | "fromMinute" | "toMinute">,
    readRecount: (raidId: number) => Effect.Effect<BenchRecountFacts, D1Failed, R>,
  ) => Effect.Effect<boolean | "claim_lost", D1Failed, R>;
  readonly markBench: (actor: { readonly member_id: string }, input: BenchInput) => Effect.Effect<BenchOutcome, D1Failed>;
  readonly removeBenchWithRecount: <R>(actor: { readonly member_id: string }, input: { readonly raidId: number; readonly memberId: string }, readRecount: () => Effect.Effect<BenchRecountFacts, D1Failed, R>) => Effect.Effect<RemoveBenchRecountOutcome, D1Failed, R>;
  readonly benchMarks: (raidId: number, memberId?: string) => Effect.Effect<readonly BenchMark[], D1Failed>;
  readonly addonRecords: (raidId: number | null) => Effect.Effect<AddonRecords, D1Failed>;
}>()("tiger/bot/LootRecordsStore") {
  static layer(db: D1Database): Layer.Layer<LootRecordsStore> {
    const isOfficer = (memberId: string) =>
      tryD1("loot-records.isOfficer", async () =>
        await db.prepare(OFFICER_SQL).bind(memberId).first<{ readonly ok: number }>() !== null);

    const memberExists = (memberId: string) =>
      tryD1("loot-records.memberExists", async () =>
        await db.prepare("SELECT 1 AS ok FROM members WHERE id = ?").bind(memberId).first<{ readonly ok: number }>() !== null);

    const byId = (id: number) =>
      tryD1("loot-records.byId", async () => {
        const row = await db.prepare(`${INCIDENT_SELECT} WHERE i.id = ?`).bind(id).first<IncidentRow>();

        return row === null ? null : toIncident(row);
      });

    const raidWindow = (raidId: number) =>
      tryD1("loot-records.raidWindow", async () => {
        const row = await db.prepare("SELECT CAST(round((julianday(ends_at) - julianday(starts_at)) * 1440) AS INTEGER) AS minutes FROM raids WHERE id = ? AND status <> 'cancelled'").bind(raidId).first<{ readonly minutes: number }>();

        return row === null ? null : { minutes: Math.max(0, Math.min(BENCH_WINDOW_MINUTES, row.minutes)) };
      });

    const benchMarkRow = (raidId: number, memberId: string) =>
      tryD1("loot-records.benchMarkRow", async () => {
        const row = await db.prepare(`SELECT (SELECT revision FROM loot_board_revision WHERE id = 1) AS revision, b.raid_id, b.member_id, ${NAME_SQL("b.member_id")} AS name, b.from_minute, b.to_minute, b.recorded_by, b.recorded_at
      FROM raid_bench_marks b WHERE b.raid_id = ? AND b.member_id = ?`)
          .bind(raidId, memberId)
          .first<StoredBenchMarkRow>();

        return row === null ? null : { revision: row.revision, mark: toBenchMark(row) };
      });

    const benchMarks = (raidId: number, memberId?: string) =>
      tryD1("loot-records.benchMarks", async () => {
        const rows = await db.prepare(`SELECT b.raid_id, b.member_id, ${NAME_SQL("b.member_id")} AS name, b.from_minute, b.to_minute, b.recorded_by, b.recorded_at
      FROM raid_bench_marks b WHERE b.raid_id = ? AND (? IS NULL OR b.member_id = ?) ORDER BY name, b.member_id`)
          .bind(raidId, memberId ?? null, memberId ?? null)
          .all<BenchMarkRow>();

        return rows.results.map(toBenchMark);
      });

    return Layer.succeed(LootRecordsStore, LootRecordsStore.of({
      readMemberLootIncidents: (actor, limit, publishedOnly = false) => Effect.gen(function* () {
        if (actor.member_id.trim().length === 0) {
          return yield* Effect.fail(storeFailure("loot-records.readMemberLootIncidents", "invalid_actor", "actor must be identified"));
        }

        if (!Number.isInteger(limit) || limit < 1 || limit > MAX_MEMBER_LOOT_INCIDENTS_LIMIT) {
          return yield* Effect.fail(storeFailure("loot-records.readMemberLootIncidents", "invalid_limit", `limit must be an integer between 1 and ${MAX_MEMBER_LOOT_INCIDENTS_LIMIT}`));
        }

        const rows = yield* tryD1("loot-records.readMemberLootIncidents", () => db.prepare(`
    WITH caller AS (
      SELECT 1 AS ok
      FROM members
      WHERE id = ? AND left_at IS NULL
    ),
    matched AS (
      ${INCIDENT_SELECT}
      WHERE (i.from_member_id = ? OR i.to_member_id = ?)
        ${publishedOnly ? "AND NOT EXISTS (SELECT 1 FROM raids r WHERE r.id = i.raid_id AND r.held_until IS NOT NULL)" : ""}
        AND EXISTS (SELECT 1 FROM caller)
      ORDER BY i.id DESC
      LIMIT ?
    )
    SELECT caller.ok AS authorized, m.*
    FROM caller
    LEFT JOIN matched m ON 1 = 1
    ORDER BY m.id DESC
  `).bind(actor.member_id, actor.member_id, actor.member_id, limit).all<typeof guardedMemberIncident.Encoded>());

        const decoded = decodeMemberIncidents(actor.member_id, rows.results, limit);

        if (!decoded.ok) {
          return yield* Effect.fail(storeFailure("loot-records.readMemberLootIncidents", "invalid_incident_row", decoded.reason));
        }

        return decoded.read;
      }),
      record: (actor, input) => Effect.gen(function* () {
        if (!(yield* isOfficer(actor.member_id))) return { outcome: "not_authorized" };
        const summary = input.summary.trim();
        const slotKey = input.slotKey ?? null;

        const copy = slotKey === null
          ? null
          : yield* tryD1("loot-records.record.copy", () =>
              db.prepare("SELECT raid_id, item_name FROM addon_awards WHERE slot_key = ?").bind(slotKey).first<{ readonly raid_id: number; readonly item_name: string }>());

        if (slotKey !== null && (copy === null || (input.raidId !== null && input.raidId !== copy.raid_id))) return { outcome: "unknown_copy" };
        const raidId = copy?.raid_id ?? input.raidId;
        const itemName = input.itemName.trim() === "" ? copy?.item_name ?? "" : input.itemName.trim();

        if (!isKind(input.kind) || itemName.length === 0 || itemName.length > 100 || summary.length === 0 || summary.length > 500 || input.key.length === 0) return { outcome: "invalid" };

        if (raidId !== null) {
          const raidRow = yield* tryD1("loot-records.record.raid", () =>
            db.prepare("SELECT 1 AS ok FROM raids WHERE id = ?").bind(raidId).first());

          if (raidRow === null) return { outcome: "missing_raid" };
        }

        for (const member of [input.fromMemberId, input.toMemberId]) {
          if (member !== null && !(yield* memberExists(member))) return { outcome: "unknown_member" };
        }

        const sourceKey = `officer:${input.key}`;

        const result = yield* tryD1("loot-records.record.insert", () => db.prepare(`INSERT OR IGNORE INTO loot_incidents (kind, raid_id, item_name, slot_key, drop_id, from_member_id, to_member_id, summary, source, source_key, recorded_by, recorded_at)
        SELECT ?, ?, ?, COALESCE(d.slot_key, ?), d.id, ?, ?, ?, 'officer', ?, ?, ?
        FROM (SELECT 1) LEFT JOIN (
          SELECT id, slot_key FROM qm_drops WHERE ? IS NOT NULL AND raid_id = ? AND CASE WHEN ? IS NOT NULL THEN slot_key = ?
            ELSE lower(item_name) = lower(?) AND winner_id IS NOT NULL AND (? IS NULL OR winner_id IN (?, ?)) END ORDER BY id DESC LIMIT 1
        ) AS d ON 1 = 1`)
          .bind(input.kind, raidId, itemName, slotKey, input.fromMemberId, input.toMemberId, summary, sourceKey, actor.member_id, input.now,
            raidId, raidId, slotKey, slotKey, itemName, input.fromMemberId ?? input.toMemberId, input.fromMemberId, input.toMemberId).run());

        const row = yield* tryD1("loot-records.record.read", () =>
          db.prepare(`${INCIDENT_SELECT} WHERE i.source_key = ?`).bind(sourceKey).first<IncidentRow>());

        if (row === null) return { outcome: "invalid" };

        return { outcome: result.meta.changes === 1 ? "recorded" : "already_recorded", incident: toIncident(row) };
      }),
      resolve: (actor, input) => Effect.gen(function* () {
        if (!(yield* isOfficer(actor.member_id))) return { outcome: "not_authorized" };
        const resolution = input.resolution.trim();

        if (!Number.isSafeInteger(input.id) || resolution.length === 0 || resolution.length > 500) return { outcome: "invalid" };

        const result = yield* tryD1("loot-records.resolve", () =>
          db.prepare("UPDATE loot_incidents SET resolution = ?, resolved_by = ?, resolved_at = ? WHERE id = ? AND resolved_at IS NULL").bind(resolution, actor.member_id, input.now, input.id).run());

        const incident = yield* byId(input.id);

        if (incident === null) return { outcome: "not_found" };

        return { outcome: result.meta.changes === 1 ? "resolved" : "already_resolved", incident };
      }),
      recentCopies: (actor, filter) => Effect.gen(function* () {
        if (!(yield* isOfficer(actor.member_id))) return null;

        const rows = yield* tryD1("loot-records.recentCopies", () => db.prepare(`SELECT a.slot_key, a.raid_id, r.starts_at, a.item_name, a.boss, a.winner_name, a.state FROM addon_awards a JOIN raids r ON r.id = a.raid_id
        WHERE (? IS NULL OR a.raid_id = ?) ORDER BY r.starts_at DESC, a.ord DESC LIMIT ?`)
          .bind(filter.raidId, filter.raidId, Math.max(1, Math.min(100, filter.limit)))
          .all<{ readonly slot_key: string; readonly raid_id: number; readonly starts_at: string; readonly item_name: string; readonly boss: string; readonly winner_name: string | null; readonly state: AwardCopy["state"] }>());

        return rows.results.map(row => ({ slotKey: row.slot_key, raidId: row.raid_id, raidStartsAt: row.starts_at, itemName: row.item_name, boss: row.boss, winnerName: row.winner_name, state: row.state }));
      }),
      list: (actor, filter) => Effect.gen(function* () {
        if (!(yield* isOfficer(actor.member_id))) return null;

        const rows = yield* tryD1("loot-records.list", () => db.prepare(`${INCIDENT_SELECT} WHERE (? = 0 OR i.resolved_at IS NULL) AND (? IS NULL OR i.raid_id = ?) ORDER BY i.id DESC LIMIT ?`)
          .bind(filter.open ? 1 : 0, filter.raidId, filter.raidId, Math.max(1, Math.min(50, filter.limit))).all<IncidentRow>());

        return rows.results.map(toIncident);
      }),
      benchNights: now => tryD1("loot-records.benchNights", async () => {
        const rows = await db.prepare(`SELECT b.member_id, COUNT(*) AS nights FROM raid_bench_marks b
          JOIN raids r ON r.id = b.raid_id JOIN addon_raid_settlements s ON s.raid_id = r.id AND s.state = 'settled'
          WHERE ${OFFICIAL_RAID_SQL} AND r.held_until IS NULL
          AND julianday(r.starts_at) BETWEEN julianday(?1, '-30 days') AND julianday(?1)
          GROUP BY b.member_id`).bind(now).all<{ member_id: string; nights: number }>();

        return new Map(rows.results.map(row => [row.member_id, row.nights]));
      }),
      stampBench: (receipt, raidId, mark, readRecount) => Effect.gen(function* () {
        const target = raidId === null
          ? { sql: "julianday(?) >= julianday(r.starts_at) AND julianday(?) < julianday(r.ends_at)", values: [receipt.claimedAt, receipt.claimedAt] }
          : { sql: "r.id = ?", values: [raidId] };

        const raid = `SELECT MIN(r.id) AS id FROM raids r WHERE ${OFFICIAL_RAID_SQL} AND r.held_until IS NULL
          AND ${target.sql}
          AND EXISTS (${OFFICER_SQL}) AND EXISTS (SELECT 1 FROM members WHERE id = ? AND left_at IS NULL)
          HAVING COUNT(*) = 1`;

        const args = [...target.values, receipt.memberId, mark.memberId];
        const selected = yield* tryD1("loot-records.stampBench.raid", () => db.prepare(raid).bind(...args).first<{ id: number }>());

        if (!selected) return false;
        const facts = yield* readRecount(selected.id);

        return yield* tryD1("loot-records.stampBench", async () => {
          if (!db.batch) throw new Error("Bench marks require a D1 batch.");
          const claim = commandGuard(receipt);
          const plan = buildBenchRecountParts(db, selected.id, mark.memberId, facts);
          const eligible = andSqlGuard(plan.settlementGuard, { sql: `(${raid}) = ?`, values: [...args, selected.id] });

          const write = db.prepare(`INSERT INTO raid_bench_marks (raid_id, member_id, from_minute, to_minute, recorded_by, recorded_at)
            SELECT ?, ?, ?, ?, ?, ? WHERE ${claim.sql} AND ${eligible.sql}
            ON CONFLICT (raid_id, member_id) DO UPDATE SET from_minute = excluded.from_minute, to_minute = excluded.to_minute,
              recorded_by = excluded.recorded_by, recorded_at = excluded.recorded_at`)
            .bind(selected.id, mark.memberId, mark.fromMinute, mark.toMinute, receipt.memberId, receipt.claimedAt, ...claim.values, ...eligible.values);

          const results = await db.batch([
            write, ...plan.statements(andSqlGuard(claim, { sql: "changes() = 1", values: [] })),
            ...appliedReceipt(db, receipt, eligible),
          ]);

          return results.at(-1)?.meta.changes === 1 ? true : "claim_lost" as const;
        });
      }),
      markBench: (actor, input) => Effect.gen(function* () {
        if (!(yield* isOfficer(actor.member_id))) return { outcome: "not_authorized" };
        const window = yield* raidWindow(input.raidId);

        if (window === null) return { outcome: "missing_raid" };
        const fromMinute = input.fromMinute ?? 0;
        const toMinute = input.toMinute ?? window.minutes;

        if (!Number.isSafeInteger(fromMinute) || !Number.isSafeInteger(toMinute) || fromMinute < 0 || toMinute <= fromMinute || toMinute > window.minutes) return { outcome: "invalid" };

        const active = yield* tryD1("loot-records.markBench.member", () =>
          db.prepare("SELECT 1 AS ok FROM members WHERE id = ? AND left_at IS NULL").bind(input.memberId).first());

        if (active === null) return { outcome: "unknown_member" };

        yield* tryD1("loot-records.markBench.upsert", () => db.prepare(`INSERT INTO raid_bench_marks (raid_id, member_id, from_minute, to_minute, recorded_by, recorded_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (raid_id, member_id) DO UPDATE SET from_minute = excluded.from_minute, to_minute = excluded.to_minute, recorded_by = excluded.recorded_by, recorded_at = excluded.recorded_at`)
          .bind(input.raidId, input.memberId, fromMinute, toMinute, actor.member_id, input.now).run());

        const [mark] = yield* benchMarks(input.raidId, input.memberId);

        return mark === undefined ? { outcome: "invalid" } : { outcome: "marked", mark };
      }),
      removeBenchWithRecount: <R>(actor: { readonly member_id: string }, input: { readonly raidId: number; readonly memberId: string }, readRecount: () => Effect.Effect<BenchRecountFacts, D1Failed, R>) => Effect.gen(function* () {
        const batch = db.batch?.bind(db);

        if (batch === undefined) {
          return yield* Effect.fail(storeFailure("loot-records.removeBenchWithRecount", "batch_required", "D1 batch is required for bench removal with recount"));
        }

        if (!(yield* isOfficer(actor.member_id))) return { outcome: "not_authorized" };
        const initial = yield* benchMarkRow(input.raidId, input.memberId);

        if (initial === null) return { outcome: "not_marked" };
        const actorGuard: SqlGuard = { sql: `EXISTS (${OFFICER_SQL})`, values: [actor.member_id] };
        const recountGuard: SqlGuard = { sql: "changes() = 1", values: [] };

        for (let attempt = 0; attempt < REMOVE_BENCH_TRIES; attempt++) {
          const facts = yield* readRecount();

          const plan = buildBenchRecountParts(db, input.raidId, input.memberId, facts);

          const statements = yield* tryD1("loot-records.removeBenchWithRecount.build", async () => {
            const remove = db.prepare(`DELETE FROM raid_bench_marks
          WHERE raid_id = ? AND member_id = ? AND (SELECT revision FROM loot_board_revision WHERE id = 1) = ?
            AND from_minute = ? AND to_minute = ? AND recorded_by = ? AND recorded_at = ?
            AND ${actorGuard.sql} AND ${plan.settlementGuard.sql}
          RETURNING 1 AS removed`)
              .bind(
                input.raidId,
                input.memberId,
                initial.revision,
                initial.mark.fromMinute,
                initial.mark.toMinute,
                initial.mark.recordedBy,
                initial.mark.recordedAt,
                ...actorGuard.values,
                ...plan.settlementGuard.values,
              );

            return [remove, ...plan.statements(recountGuard)];
          });

          const results = yield* tryD1("loot-records.removeBenchWithRecount.batch", () => batch(statements));

          if (results.length !== statements.length || results.some(result => !result.success)) {
            return yield* Effect.fail(storeFailure("loot-records.removeBenchWithRecount", "batch_failed", "Bench removal batch failed"));
          }

          if ((results[0]?.results ?? []).length === 1) {
            return { outcome: "removed", mark: initial.mark, recounted: plan.recounted };
          }

          if (!(yield* isOfficer(actor.member_id))) return { outcome: "not_authorized" };
          const current = yield* benchMarkRow(input.raidId, input.memberId);

          if (current === null) return { outcome: "not_marked" };

          if (!sameBenchMark(initial, current)) {
            return yield* Effect.fail(storeFailure("loot-records.removeBenchWithRecount", "bench_changed", "Bench mark changed or the loot board advanced before removal completed"));
          }
        }

        return yield* Effect.fail(storeFailure("loot-records.removeBenchWithRecount", "settlement_changed", "Raid settlement state changed while removing bench mark"));
      }),
      benchMarks,
      addonRecords: raidId => Effect.gen(function* () {
        const rows = yield* tryD1("loot-records.addonRecords", () =>
          db.prepare(`${INCIDENT_SELECT} WHERE (? IS NOT NULL AND i.raid_id = ?) OR i.resolved_at IS NULL ORDER BY i.id DESC LIMIT 50`).bind(raidId, raidId).all<IncidentRow>());

        const incidents = rows.results.map(toIncident);
        const names = new Map<string, string>();
        const actorIds = [...new Set(incidents.flatMap(incident => [incident.recordedBy, incident.resolvedBy]).filter(id => id !== null))];

        for (let offset = 0; offset < actorIds.length; offset += 500) {
          const chunk = actorIds.slice(offset, offset + 500);

          const resolved = yield* tryD1("loot-records.addonRecords.name", () =>
            db.prepare(`SELECT ids.value AS id, ${NAME_SQL("ids.value")} AS name FROM json_each(?) AS ids`)
              .bind(JSON.stringify(chunk)).all<{ readonly id: string; readonly name: string | null }>());

          for (const row of resolved.results) names.set(row.id, row.name ?? row.id);
        }

        const bench = raidId === null ? [] : yield* benchMarks(raidId);
        const view = incidents.map(incident => addonIncident(incident, names));

        return {
          incidents: view.filter(record => record.kind !== "correction"),
          bench_marks: bench.map(mark => ({
            kind: "bench", raid_id: mark.raidId, member: mark.name, member_id: mark.memberId, from_minute: mark.fromMinute, to_minute: mark.toMinute,
            summary: `Bench from minute ${mark.fromMinute} to minute ${mark.toMinute} after the scheduled start (${mark.toMinute - mark.fromMinute} min).`,
            at: toUnix(mark.recordedAt),
          })),
          corrections: view.filter(record => record.kind === "correction"),
        };
      }),
    }));
  }
}
