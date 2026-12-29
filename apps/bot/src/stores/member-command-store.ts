import { SEAT_ROLES } from "@tiger/core/seat-board";
import { RAID_RANK_SQL } from "./raid-ranks.ts";
import { guildLocalDate } from "./guild-date.ts";
import { Temporal } from "@js-temporal/polyfill";
import { CHARACTER_CLASSES, classSpecs, specRole } from "@tiger/core/character-classes";
import type { D1Database, D1PreparedStatement, D1Result, D1Value } from "@tiger/core/d1-types";
import { foldName, plainName, validName } from "@tiger/core/name-fold";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { storedStrings } from "./stored-strings.ts";
import { batchRequiredError, requireD1Batch, storeFail, tryD1, type D1Failed } from "./d1.ts";
import type { Actor } from "./jobs-store.ts";
import { talentLine, TalentStore } from "./talent-store.ts";
import { MAX_AWAY_LIST, RAIDER_RANKS, isRaidRank, characterVersion, isValidTimezone } from "./member-policy.ts";

export class MemberCommandStoreError extends Data.TaggedError("MemberCommandStoreError")<{
  readonly operation: string;
  readonly reason: string;
}> {
  override get message(): string {
    return this.reason;
  }
}

export interface WriteObserver {
  readonly onDispatch?: () => void;
  readonly onBatchError?: (error: Error) => void;
}

const failStore = storeFail(input => new MemberCommandStoreError(input));

const batchRequired = batchRequiredError(input => new MemberCommandStoreError(input), "D1 batch support is required for member writes");

function stmt(db: D1Database, query: string, values: readonly D1Value[] = []): D1PreparedStatement {
  return db.prepare(query).bind(...values);
}

const REASON_CLASSES = ["work", "family", "travel", "other"] as const;

const MAX_CHARACTER_LIST = 10;

const MAX_ACTION_MINUTES = 15;

export type CharacterRole = typeof SEAT_ROLES[number];

export type AwayReasonClass = typeof REASON_CLASSES[number];

export interface CharacterRecord {
  readonly id: number;
  readonly firstName: string;
  readonly lastName: string;
  readonly className: string;
  readonly spec: string;
  readonly role: CharacterRole;
  readonly isMain: boolean;
  readonly level: number | null;
  readonly addonSpecs?: string;
}

export interface CharacterList {
  readonly characters: readonly CharacterRecord[];
  readonly omittedCount: number;
}

export interface ExpectedCharacter {
  readonly id: number;
  readonly firstName: string;
  readonly lastName: string;
  readonly className: string;
  readonly spec: string;
  readonly role: string;
  readonly isMain: boolean;
}

export type CharacterAddInput = {
  readonly firstName: string;
  readonly lastName: string;
  readonly className: string;
  readonly spec: string;
  readonly role: string;
  readonly now: string;
  readonly expected?: ExpectedCharacter | "none" | undefined;
};

export type CharacterMutationInput = {
  readonly firstName: string;
  readonly lastName: string;
  readonly now: string;
  readonly expected?: ExpectedCharacter | undefined;
};

export type CharacterMutationOutcome =
  | "added"
  | "updated"
  | "removed"
  | "main_set"
  | "stale"
  | "not_member"
  | "forbidden"
  | "invalid_name"
  | "invalid_class"
  | "invalid_spec"
  | "invalid_role"
  | "duplicate"
  | "unknown_character"
  | "future_signup"
  | "locked";

export interface CharacterMutationResult {
  readonly outcome: CharacterMutationOutcome;
  readonly character?: CharacterRecord;
}

type SpecSnapshot = Omit<CharacterRecord, "role"> & { readonly role: CharacterRole | "dps" };

export type CharacterSpecInput = {
  readonly characterId: number;
  readonly spec: string;
  readonly role?: string | undefined;
  readonly expectedVersion: string;
  readonly call: { readonly requestId: string; readonly callId: string; readonly arguments: string };
  readonly now: string;
};

export type CharacterSpecOutcome = "updated" | "unchanged" | "stale" | "call_mismatch" | "not_member" | "unknown_character" | "invalid_class" | "invalid_spec" | "needs_role" | "invalid_role" | "locked";

export interface CharacterSpecResult {
  readonly outcome: CharacterSpecOutcome;
  readonly character?: SpecSnapshot;
  readonly previous?: Pick<SpecSnapshot, "spec" | "role">;
}

export interface CharacterSpecRunLease {
  readonly owner: string;
  readonly at: string;
}

export type CharacterSpecLeasedInput = CharacterSpecInput & {
  readonly runLease: CharacterSpecRunLease;
};

export type CharacterSpecLeasedResult = CharacterSpecResult | { readonly outcome: "lease_lost" };

export interface CharacterAddRunLease extends CharacterSpecRunLease {
  readonly runId: string;
}

export type CharacterAddLeasedInput = CharacterAddInput & {
  readonly runLease: CharacterAddRunLease;
};

export type CharacterAddLeasedResult = CharacterMutationResult | { readonly outcome: "lease_lost" };

export interface MemberProfile {
  readonly rank: string;
  readonly duties: readonly string[];
  readonly timezone: string | null;
  readonly surveyOptIn: boolean;
  readonly signupReminders: boolean;
}

export type ProfileSettingsInput =
  | { readonly timezone: string; readonly surveyOptIn?: boolean | undefined; readonly signupReminders?: boolean | undefined }
  | { readonly timezone?: undefined; readonly surveyOptIn: boolean; readonly signupReminders?: boolean | undefined }
  | { readonly timezone?: undefined; readonly surveyOptIn?: undefined; readonly signupReminders: boolean };

export interface SavedProfileSettings {
  readonly timezone: string | null;
  readonly surveyOptIn: boolean;
  readonly signupReminders: boolean;
}

export type ProfileSettingsResult =
  | ({ readonly outcome: "saved" } & SavedProfileSettings)
  | { readonly outcome: "not_member" | "invalid_timezone" };

export interface RaidSignupSummary {
  readonly raidId: number;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly instance: string;
  readonly state: string | null;
  readonly characterName: string | null;
}

export interface AbsenceRecord {
  readonly id: number;
  readonly removalToken: string;
  readonly fromDate: string;
  readonly toDate: string;
  readonly reasonClass: AwayReasonClass | null;
  readonly createdAt: string;
}

export interface AwayListResult {
  readonly absences: readonly AbsenceRecord[];
  readonly omittedCount: number;
}

export interface WhoAmIResult extends MemberProfile {
  readonly characters: CharacterList;
  readonly nextSignups: readonly RaidSignupSummary[];
  readonly omittedSignups: number;
  readonly absences: readonly AbsenceRecord[];
  readonly omittedAbsences: number;
}

export interface AwayDraft {
  readonly id: string;
  readonly fromDate: string | null;
  readonly toDate: string | null;
  readonly reasonClass: AwayReasonClass | null;
  readonly expiresAt: string;
}

export type AwayDraftInput = {
  readonly fromDate?: string | null;
  readonly toDate?: string | null;
  readonly reasonClass?: string | null;
  readonly now: string;
};

export type AwayDraftOutcome = "created" | "updated" | "not_member" | "forbidden" | "invalid_dates" | "invalid_reason" | "expired" | "unknown";

export interface AwayDraftResult {
  readonly outcome: AwayDraftOutcome;
  readonly draft?: AwayDraft;
}

export type AwayConfirmOutcome = "confirmed" | "already_confirmed" | "not_member" | "forbidden" | "invalid_dates" | "expired" | "unknown";

export interface AwayConfirmResult {
  readonly outcome: AwayConfirmOutcome;
  readonly absence?: AbsenceRecord;
  readonly withdrawnSignups: number;
  readonly affectedEventIds?: readonly string[];
}

export type AwayRemoveOutcome = "removed" | "already_removed" | "not_member" | "forbidden" | "not_found";

export interface AwayCalendarClaim {
  readonly commandId: string;
  readonly digest: string;
  readonly token: string;
  readonly claimedAt: string;
  readonly message: string;
}

export type AwayRemoveClaimedOutcome = AwayRemoveOutcome | "claim_lost";

export type AwayDates = { readonly from: string; readonly to: string };

type MemberRow = {
  readonly rank: string;
  readonly duties: string;
  readonly timezone: string | null;
  readonly survey_optout: number;
  readonly signup_reminders: number;
};

type CharacterRow = {
  readonly id: number;
  readonly first_name: string;
  readonly last_name: string;
  readonly class: string;
  readonly spec: string;
  readonly role: string;
  readonly is_main: number;
  readonly level: number | null;
};

type AbsenceRow = {
  readonly id: number;
  readonly removal_token: string | null;
  readonly from_date: string;
  readonly to_date: string;
  readonly reason_class: string | null;
  readonly created_at: string;
};

type ActionRow = {
  readonly id: string;
  readonly actor_id: string;
  readonly action: string;
  readonly payload: string;
  readonly expires_at: string;
  readonly consumed_at: string | null;
  readonly revision: number;
};

const storedSpecResult = Schema.Struct({
  outcome: Schema.Literal("updated"),
  character: Schema.Struct({
    id: Schema.Finite, firstName: Schema.String, lastName: Schema.String, className: Schema.String, spec: Schema.String,
    role: Schema.Literals(SEAT_ROLES), isMain: Schema.Boolean, level: Schema.NullOr(Schema.Finite),
  }),
  previous: Schema.Struct({ spec: Schema.String, role: Schema.Literals([...SEAT_ROLES, "dps"]) }),
});

const decodeStoredSpecResult = Schema.decodeUnknownSync(storedSpecResult);

function toCharacter(row: CharacterRow): CharacterRecord | null {
  const rowRole = SEAT_ROLES.find(role => role === row.role);

  return rowRole === undefined ? null : characterSnapshot(row, rowRole);
}

function characterSnapshot<R extends SpecSnapshot["role"]>(row: CharacterRow, rowRole: R) {
  return {
    id: row.id,
    firstName: row.first_name,
    lastName: row.last_name,
    className: row.class,
    spec: row.spec,
    role: rowRole,
    isMain: row.is_main === 1,
    level: row.level,
  };
}

function toAbsence(row: AbsenceRow): AbsenceRecord {
  const reasonClass = validReason(row.reason_class) ? row.reason_class : "other";
  const removalToken = row.removal_token ?? `legacy-${row.id}`;

  return {
    id: row.id,
    removalToken,
    fromDate: row.from_date,
    toDate: row.to_date,
    reasonClass,
    createdAt: row.created_at,
  };
}

type OwnedCharacterRow = CharacterRow & { readonly archived_at: string | null };

const ACTIVE_MEMBER_PREDICATE = "left_at IS NULL AND rank IN ('gm', 'officer', 'raider', 'founding', 'trial', 'reserve', 'member')";

const ACTIVE_MEMBER_EXISTS = `EXISTS (SELECT 1 FROM members WHERE id = ? AND ${ACTIVE_MEMBER_PREDICATE})`;

const RAID_MEMBER_PREDICATE = `left_at IS NULL AND rank IN (${RAID_RANK_SQL})`;

const RAID_MEMBER_EXISTS = `EXISTS (SELECT 1 FROM members WHERE id = ? AND ${RAID_MEMBER_PREDICATE})`;

const AWAY_REMOVE_MATCH = "member_id = ? AND (removal_token = ? OR (removal_token IS NULL AND 'legacy-' || id = ?))";

const CALENDAR_CLAIM_WHERE = "member_id = ? AND command_id = ? AND op = ? AND digest = ? AND outcome = 'pending' AND reason = ? AND created_at = ?";

const activeRankRow = Schema.Struct({ rank: Schema.NullOr(Schema.String) });

const savedProfileSettingsRow = Schema.Struct({
  timezone: Schema.NullOr(Schema.String),
  survey_optout: Schema.Literals([0, 1]),
  signup_reminders: Schema.Literals([0, 1]),
});

const claimedAwayRemoveRow = Schema.Struct({ rank: Schema.NullOr(Schema.String), claim_held: Schema.Finite });

const decodeActiveRankRow = Schema.decodeUnknownSync(activeRankRow);

const decodeSavedProfileSettingsRow = Schema.decodeUnknownSync(savedProfileSettingsRow);

const decodeClaimedAwayRemoveRow = Schema.decodeUnknownSync(claimedAwayRemoveRow);

const RUN_LEASE_EXISTS = `EXISTS (
  SELECT 1 FROM bot_runs AS b
  WHERE b.run_id = ? AND b.state = 'running' AND b.lease_owner = ?
    AND strftime('%Y-%m-%dT%H:%M:%fZ', b.lease_until) > max(
      strftime('%Y-%m-%dT%H:%M:%fZ', ?),
      strftime('%Y-%m-%dT%H:%M:%fZ', unixepoch('now', 'subsec'), 'unixepoch')
    )
)`;

const runLeaseHeldRow = Schema.Struct({ lease_held: Schema.Finite });

const decodeRunLeaseHeldRow = Schema.decodeUnknownSync(runLeaseHeldRow);

export function parseRunLease(runId: string, lease: CharacterSpecRunLease | undefined): readonly D1Value[] | null {
  if (lease === undefined) return [];
  const atMs = Date.parse(lease.at);

  if (runId.trim() === "" || lease.owner.trim() === "" || !Number.isFinite(atMs)) return null;

  return [runId, lease.owner, new Date(atMs).toISOString()];
}

function classifyMissedAwayRemove(rank: string | null): "not_member" | "forbidden" | "not_found" {
  if (rank === null) return "not_member";

  if (!isRaidRank(rank)) return "forbidden";

  return "not_found";
}

const MAX_NO_ACTIVE_ATTEMPTS = 3;

const NO_NEW_ACTIVE_SQL = `NOT EXISTS (
  SELECT 1 FROM characters AS c
  WHERE c.member_id = ? AND c.archived_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM json_each(?) AS k
      WHERE json_extract(k.value, '$[0]') = c.id
        AND json_extract(k.value, '$[1]') = c.first_name
        AND json_extract(k.value, '$[2]') = c.last_name
    )
)`;

export function characterNameKey(firstName: string, lastName: string): string {
  return foldName(`${plainName(firstName)} ${plainName(lastName)}`);
}

function memberQuery(db: D1Database, actorId: string): D1PreparedStatement {
  return db.prepare(`
    SELECT rank, duties, timezone, survey_optout, signup_reminders
    FROM members
    WHERE id = ? AND ${ACTIVE_MEMBER_PREDICATE}
  `).bind(actorId);
}

function futureSignupSql(alias?: "c." | "characters."): string {
  return `EXISTS (
    SELECT 1 FROM signups AS s
    INNER JOIN raids AS r ON r.id = s.raid_id
    WHERE s.member_id = ${alias === undefined ? "?" : alias + "member_id"} AND s.character_id = ${alias === undefined ? "?" : alias + "id"}
      AND s.state <> 'out' AND r.starts_at > ? AND r.status <> 'cancelled'
  )`;
}

interface SqlPredicate {
  readonly sql: string;
  readonly values: readonly D1Value[];
}

function targetPredicate(alias: string, id: number, expected: ExpectedCharacter | undefined, memberId: string): SqlPredicate {
  if (expected === undefined) {
    return { sql: `${alias}id = ? AND ${alias}member_id = ? AND ${alias}archived_at IS NULL`, values: [id, memberId] };
  }

  return {
    sql: `${alias}id = ? AND ${alias}member_id = ? AND ${alias}archived_at IS NULL AND ${alias}first_name = ? AND ${alias}last_name = ? AND ${alias}class = ? AND ${alias}spec = ? AND ${alias}role = ? AND ${alias}is_main = ? AND ${ACTIVE_MEMBER_EXISTS}`,
    values: [expected.id, memberId, expected.firstName, expected.lastName, expected.className, expected.spec, expected.role, expected.isMain ? 1 : 0, memberId],
  };
}

function matchesExpected(row: CharacterRow, expected: ExpectedCharacter): boolean {
  return row.id === expected.id
    && row.first_name === expected.firstName
    && row.last_name === expected.lastName
    && row.class === expected.className
    && row.spec === expected.spec
    && row.role === expected.role
    && (row.is_main === 1) === expected.isMain;
}

function mutationResult(outcome: CharacterMutationOutcome, row: CharacterRow | null): CharacterMutationResult {
  const character = row === null ? null : toCharacter(row);

  return character === null ? { outcome } : { outcome, character };
}

function activeNameSnapshot(rows: readonly OwnedCharacterRow[]): string {
  const entries: (readonly [number, string, string])[] = [];

  for (const row of rows) {
    if (row.archived_at === null) entries.push([row.id, row.first_name, row.last_name]);
  }

  return JSON.stringify(entries);
}

async function readCharacterById(db: D1Database, id: number): Promise<CharacterRow | null> {
  return stmt(db, `
    SELECT id, first_name, last_name, class, spec, role, is_main, level FROM characters WHERE id = ?
  `, [id]).first<CharacterRow>();
}

async function readActiveCharacterById(db: D1Database, memberId: string, id: number): Promise<CharacterRow | null> {
  return stmt(db, `
    SELECT id, first_name, last_name, class, spec, role, is_main, level
    FROM characters WHERE id = ? AND member_id = ? AND archived_at IS NULL
  `, [id, memberId]).first<CharacterRow>();
}

async function readOwnedCharacters(db: D1Database, memberId: string, activeOnly = false): Promise<readonly OwnedCharacterRow[]> {
  const filter = activeOnly ? "AND archived_at IS NULL" : "";

  return (await stmt(db, `
    SELECT id, first_name, last_name, class, spec, role, is_main, level, archived_at
    FROM characters WHERE member_id = ? ${filter}
    ORDER BY archived_at IS NOT NULL, id
  `, [memberId]).all<OwnedCharacterRow>()).results;
}

async function resolveTarget(db: D1Database, memberId: string, firstName: string, lastName: string, expected: ExpectedCharacter | undefined): Promise<{ readonly row: CharacterRow } | { readonly outcome: "unknown_character" | "stale" }> {
  if (expected === undefined) {
    const wanted = characterNameKey(firstName, lastName);
    const found = (await readOwnedCharacters(db, memberId, true)).find(row => characterNameKey(row.first_name, row.last_name) === wanted) ?? null;

    return found === null ? { outcome: "unknown_character" } : { row: found };
  }

  if (characterNameKey(firstName, lastName) !== characterNameKey(expected.firstName, expected.lastName)) return { outcome: "unknown_character" };
  const current = await readActiveCharacterById(db, memberId, expected.id);

  if (current === null) return { outcome: "unknown_character" };

  return matchesExpected(current, expected) ? { row: current } : { outcome: "stale" };
}

async function readMember(db: D1Database, actor: Actor): Promise<MemberRow | null> {
  return memberQuery(db, actor.member_id).first<MemberRow>();
}

async function diagnoseMissedTarget(db: D1Database, actor: Actor, id: number): Promise<"not_member" | "unknown_character" | "stale"> {
  if (await readMember(db, actor) === null) return "not_member";

  return await readActiveCharacterById(db, actor.member_id, id) === null ? "unknown_character" : "stale";
}

async function hasFutureSignup(db: D1Database, memberId: string, characterId: number, now: string): Promise<boolean> {
  return await stmt(db, `SELECT 1 AS found WHERE ${futureSignupSql()}`, [memberId, characterId, now]).first() !== null;
}

function normalizedClass(value: string): string {
  return value.trim().toLowerCase();
}

function validDate(value: string): boolean {
  try {
    return Temporal.PlainDate.from(value).toString() === value;
  } catch {
    return false;
  }
}

function validDateRange(fromDate: string | null | undefined, toDate: string | null | undefined): boolean {
  if (fromDate === null || fromDate === undefined || toDate === null || toDate === undefined) return false;

  if (!validDate(fromDate) || !validDate(toDate)) return false;

  return Temporal.PlainDate.compare(Temporal.PlainDate.from(fromDate), Temporal.PlainDate.from(toDate)) <= 0;
}

function validReason(value: string | null | undefined): value is AwayReasonClass {
  return value !== null && value !== undefined && REASON_CLASSES.some(reason => reason === value);
}

function actionExpiry(now: string): string {
  return new Date(Date.parse(now) + MAX_ACTION_MINUTES * 60_000).toISOString();
}

function localDateInstant(date: string): string {
  return Temporal.PlainDate.from(date).toZonedDateTime({ timeZone: GUILD_TIME_ZONE, plainTime: "00:00" }).toInstant().toString();
}

function nextLocalDateInstant(date: string): string {
  return Temporal.PlainDate.from(date).add({ days: 1 }).toZonedDateTime({ timeZone: GUILD_TIME_ZONE, plainTime: "00:00" }).toInstant().toString();
}

function runBatch(
  db: D1Database,
  statements: readonly D1PreparedStatement[],
  operation: string,
  observer?: WriteObserver,
): Effect.Effect<readonly D1Result[], D1Failed> {
  return Effect.flatMap(requireD1Batch(db, operation, batchRequired), execute =>
    tryD1(operation, async () => {
      observer?.onDispatch?.();

      try {
        return await execute(statements);
      } catch (error) {
        if (error instanceof Error) observer?.onBatchError?.(error);

        throw error;
      }
    }));
}

function writeCharacter(
  db: D1Database,
  write: D1PreparedStatement,
  memberId: string,
  characterId: number | null,
  operation: string,
  leaseValues: readonly D1Value[] = [],
): Effect.Effect<{ readonly result: D1Result; readonly leaseHeld: boolean }, D1Failed> {
  return Effect.gen(function* () {
    const statements = yield* tryD1(operation, async () => {
      const built: D1PreparedStatement[] = [write, stmt(db, `DELETE FROM member_discord_role_overrides
    WHERE member_id = ? AND changes() = 1 AND EXISTS (
      SELECT 1 FROM characters WHERE id = COALESCE(?, last_insert_rowid()) AND member_id = ? AND is_main = 1 AND archived_at IS NULL
    )`, [memberId, characterId, memberId])];

      if (leaseValues.length > 0) {
        built.push(stmt(db, `SELECT ${RUN_LEASE_EXISTS} AS lease_held`, leaseValues));
      }

      return built;
    });

    const results = yield* runBatch(db, statements, operation);
    const result = results[0];

    if (result === undefined) return yield* failStore(operation, "The character write has no result");

    const leaseHeld = yield* tryD1(operation, async () =>
      leaseValues.length === 0 || decodeRunLeaseHeldRow(results[2]?.results?.[0]).lease_held === 1,
    );

    return { result, leaseHeld };
  });
}

const ACTIVE_MEMBER_RANKS = [...RAIDER_RANKS, "officer", "gm", "member"] as const;

const activeMemberRank = Schema.Literals(ACTIVE_MEMBER_RANKS);

const guardedAbsenceRow = Schema.Struct({
  caller_rank: activeMemberRank,
  total: Schema.NullOr(Schema.Int),
  id: Schema.NullOr(Schema.Int),
  removal_token: Schema.NullOr(Schema.String.check(Schema.isMinLength(1))),
  from_date: Schema.NullOr(Schema.String.check(Schema.isMinLength(1))),
  to_date: Schema.NullOr(Schema.String.check(Schema.isMinLength(1))),
  reason_class: Schema.NullOr(Schema.String),
  created_at: Schema.NullOr(Schema.String.check(Schema.isMinLength(1))),
});

const decodeGuardedAbsenceRow = Schema.decodeUnknownOption(guardedAbsenceRow);

interface GuardedAbsenceRow {
  readonly caller_rank: string;
  readonly total: number | null;
  readonly id: number | null;
  readonly removal_token: string | null;
  readonly from_date: string | null;
  readonly to_date: string | null;
  readonly reason_class: string | null;
  readonly created_at: string | null;
}

function readGuardedAbsences(
  db: D1Database,
  actorId: string,
  now: string,
  operation: string,
  dates?: AwayDates,
): Effect.Effect<{ readonly rank: MemberProfile["rank"]; readonly list: AwayListResult } | null, D1Failed> {
  return Effect.gen(function* () {
    const localDate = guildLocalDate(now);
    const limit = dates === undefined ? MAX_AWAY_LIST : 1;

    const rows = yield* tryD1(operation, () => stmt(db, `
    SELECT
      caller.rank AS caller_rank,
      row.total,
      row.id,
      row.removal_token,
      row.from_date,
      row.to_date,
      row.reason_class,
      row.created_at
    FROM (
      SELECT rank
      FROM members
      WHERE id = ? AND ${ACTIVE_MEMBER_PREDICATE}
    ) AS caller
    LEFT JOIN (
      SELECT id, removal_token, from_date, to_date, reason_class, created_at, COUNT(*) OVER () AS total
      FROM absences
      WHERE member_id = ? AND to_date >= ?
        ${dates === undefined ? "" : "AND from_date = ? AND to_date = ?"}
        AND ${RAID_MEMBER_EXISTS}
      ORDER BY from_date, id
      LIMIT ?
    ) AS row ON 1 = 1
    ORDER BY row.from_date, row.id
  `, [actorId, actorId, localDate, ...(dates === undefined ? [] : [dates.from, dates.to]), actorId, limit]).all<GuardedAbsenceRow>());

    if (rows.results.length === 0) return null;

    const parsed = rows.results.map(row => decodeGuardedAbsenceRow(row));
    const first = parsed[0];

    if (first === undefined || Option.isNone(first)) {
      return yield* failStore(operation, "Away list read returned an unverified row");
    }

    const callerRank = first.value.caller_rank;
    const absences: AbsenceRecord[] = [];

    for (const entry of parsed) {
      if (Option.isNone(entry)) return yield* failStore(operation, "Away list read returned an unverified row");
      const row = entry.value;

      if (row.caller_rank !== callerRank) {
        return yield* failStore(operation, "Away list read returned an inconsistent caller rank");
      }

      if (row.id === null) {
        if (
          parsed.length !== 1
          || row.removal_token !== null
          || row.from_date !== null
          || row.to_date !== null
          || row.reason_class !== null
          || row.created_at !== null
        ) {
          return yield* failStore(operation, "Away list read returned an incomplete sentinel row");
        }

        return { rank: callerRank, list: { absences: [], omittedCount: 0 } };
      }

      if (!isRaidRank(row.caller_rank)) {
        return yield* failStore(operation, "Away list read returned notices for a non-raid rank");
      }

      if (row.from_date === null || row.to_date === null || row.created_at === null) {
        return yield* failStore(operation, "Away list read returned an incomplete notice row");
      }

      absences.push(toAbsence({
        id: row.id,
        removal_token: row.removal_token,
        from_date: row.from_date,
        to_date: row.to_date,
        reason_class: row.reason_class,
        created_at: row.created_at,
      }));
    }

    return { rank: callerRank, list: { absences, omittedCount: (first.value.total ?? 0) - absences.length } };
  });
}

const lenientNullableString = Schema.NullOr(Schema.String).pipe(Schema.catchDecoding(() => Effect.succeedSome(null)));

const awayDraftPayload = Schema.Struct({
  fromDate: Schema.optional(lenientNullableString),
  toDate: Schema.optional(lenientNullableString),
  reasonClass: Schema.optional(lenientNullableString),
}).pipe(
  Schema.decodeTo(
    Schema.Struct({
      fromDate: Schema.NullOr(Schema.String),
      toDate: Schema.NullOr(Schema.String),
      reasonClass: Schema.NullOr(Schema.String),
    }),
    SchemaTransformation.transform({
      decode: value => ({
        fromDate: value.fromDate ?? null,
        toDate: value.toDate ?? null,
        reasonClass: value.reasonClass ?? null,
      }),
      encode: value => value,
    }),
  ),
);

const decodeAwayDraftPayload = Schema.decodeUnknownSync(awayDraftPayload);

function normalizeDraft(row: ActionRow): AwayDraft | null {
  try {
    const payload = decodeAwayDraftPayload(JSON.parse(row.payload));
    const reasonClass = payload.reasonClass !== null && validReason(payload.reasonClass) ? payload.reasonClass : null;

    return { id: row.id, fromDate: payload.fromDate, toDate: payload.toDate, reasonClass, expiresAt: row.expires_at };
  } catch {
    return null;
  }
}

async function readAction(db: D1Database, actorId: string, id: string): Promise<ActionRow | null> {
  return stmt(db, `
    SELECT id, actor_id, action, payload, expires_at, consumed_at, revision
    FROM member_command_actions
    WHERE id = ? AND actor_id = ? AND action = 'away'
  `, [id, actorId]).first<ActionRow>();
}

const awayConfirmStateRow = Schema.Struct({
  rank: Schema.NullOr(Schema.String),
  action_state: Schema.NullOr(Schema.Literals(["consumed", "expired", "stale"])),
  has_twin: Schema.Finite,
});

const decodeAwayConfirmStateRow = Schema.decodeUnknownSync(awayConfirmStateRow);

const decodeAwayAffectedEventRows = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ id: Schema.String })));

function classifyUnconsumedAwayConfirm(
  state: typeof awayConfirmStateRow.Type,
): Exclude<AwayConfirmOutcome, "confirmed" | "invalid_dates"> {
  if (state.rank === null) return "not_member";

  if (!isRaidRank(state.rank)) return "forbidden";

  if (state.action_state === "consumed") return "already_confirmed";

  if (state.action_state === "expired") return "expired";

  return "unknown";
}

const SETTLEMENT_DAYS = 6 / 24;

const FREEZE_SECONDS = 1_800;

async function raidLock(db: D1Database, now: string): Promise<boolean> {
  return await stmt(db, `
    SELECT 1 AS found FROM raids r WHERE r.status <> 'cancelled' AND r.is_optional = 0 AND CAST(strftime('%s', r.starts_at) AS INTEGER) - ? <= CAST(strftime('%s', ?) AS INTEGER)
      AND NOT EXISTS (SELECT 1 FROM addon_raid_settlements s WHERE s.raid_id = r.id AND s.state = 'settled')
      AND (julianday(r.ends_at) + ? > julianday(?) OR EXISTS (SELECT 1 FROM addon_raid_settlements s WHERE s.raid_id = r.id AND s.state = 'collecting'))
    LIMIT 1
  `, [FREEZE_SECONDS, now, SETTLEMENT_DAYS, now]).first<{ readonly found: number }>() !== null;
}

function checkActor(actor: Actor, operation: string): Effect.Effect<void, D1Failed> {
  return actor.member_id.length === 0 ? failStore(operation, "actor.member_id must not be empty") : Effect.void;
}

export interface AwayEditInput {
  readonly id: string;
  readonly renewId?: boolean | undefined;
  readonly fromDate: string | null;
  readonly toDate: string | null;
  readonly reasonClass: string | null;
  readonly now: string;
}

export interface AwayConfirmInput {
  readonly id: string;
  readonly now: string;
  readonly calendarClaim?: AwayCalendarClaim | undefined;
}

export interface AwayRemoveInput {
  readonly removalToken: string;
  readonly calendarClaim?: AwayCalendarClaim | undefined;
}

export class MemberCommandStore extends Context.Service<MemberCommandStore, {
  readonly supportsBatch: boolean;
  readonly characterAdd: (actor: Actor, raw: CharacterAddInput & { readonly runLease?: CharacterAddRunLease | undefined }) => Effect.Effect<CharacterAddLeasedResult, D1Failed>;
  readonly characterRemove: (actor: Actor, input: CharacterMutationInput) => Effect.Effect<CharacterMutationResult, D1Failed>;
  readonly characterMain: (actor: Actor, input: CharacterMutationInput & { readonly previousMainId?: number | null }) => Effect.Effect<CharacterMutationResult, D1Failed>;
  readonly characterSpecSet: (actor: Actor, input: CharacterSpecInput & { readonly runLease?: CharacterSpecRunLease | undefined }, observer?: WriteObserver) => Effect.Effect<CharacterSpecLeasedResult, D1Failed>;
  readonly characterList: (actor: Actor) => Effect.Effect<CharacterList | null, D1Failed>;
  readonly mainCharacter: (actor: Actor) => Effect.Effect<CharacterRecord | null, D1Failed>;
  readonly profile: (actor: Actor) => Effect.Effect<MemberProfile | null, D1Failed>;
  readonly setProfileSettings: (actor: Actor, input: ProfileSettingsInput, observer?: WriteObserver) => Effect.Effect<ProfileSettingsResult, D1Failed>;
  readonly whoami: (actor: Actor, input: { readonly now: string }) => Effect.Effect<WhoAmIResult | null, D1Failed>;
  readonly awayCreate: (actor: Actor, input: AwayDraftInput, observer?: WriteObserver) => Effect.Effect<AwayDraftResult, D1Failed>;
  readonly awayGet: (actor: Actor, input: { readonly id: string; readonly now: string }) => Effect.Effect<AwayDraftResult, D1Failed>;
  readonly awayEdit: (actor: Actor, input: AwayEditInput, observer?: WriteObserver) => Effect.Effect<AwayDraftResult, D1Failed>;
  readonly awayConfirm: (actor: Actor, input: AwayConfirmInput, observer?: WriteObserver) => Effect.Effect<AwayConfirmResult, D1Failed>;
  readonly awayList: (actor: Actor, input: { readonly now: string; readonly dates?: AwayDates | undefined }) => Effect.Effect<AwayListResult | null, D1Failed>;
  readonly awayRemove: (actor: Actor, input: AwayRemoveInput, observer?: WriteObserver) => Effect.Effect<AwayRemoveClaimedOutcome, D1Failed>;
}>()("tiger/bot/MemberCommandStore") {
  static layer(db: D1Database): Layer.Layer<MemberCommandStore, never, TalentStore> {
    return Layer.effect(MemberCommandStore, Effect.gen(function* () {
      const talentStore = yield* TalentStore;

      const readCharacters = (actorId: string, operation: string, limit = MAX_CHARACTER_LIST): Effect.Effect<CharacterList, D1Failed> =>
        Effect.gen(function* () {
          const rows = yield* tryD1(operation, () => stmt(db, `
    SELECT id, first_name, last_name, class, spec, role, is_main, level, COUNT(*) OVER () AS total
    FROM characters
    WHERE member_id = ? AND archived_at IS NULL
    ORDER BY is_main DESC, first_name, last_name, id
    LIMIT ?
  `, [actorId, limit]).all<CharacterRow & { readonly total: number }>());

          const shown = rows.results.flatMap(row => {
            const parsed = toCharacter(row);

            return parsed === null ? [] : [parsed];
          });

          const talents = yield* talentStore.forCharacters(shown.map(character => character.id));

          const characters = shown.map(character => {
            const line = talentLine(character, talents.get(character.id));

            return line === null ? character : { ...character, addonSpecs: line };
          });

          return { characters, omittedCount: (rows.results[0]?.total ?? 0) - rows.results.length };
        });

      const awayAction = (actor: Actor, input: { readonly id: string; readonly now: string }, operation: string) =>
        Effect.gen(function* () {
          yield* checkActor(actor, operation);
          const member = yield* tryD1(operation, () => readMember(db, actor));

          if (member === null) return { outcome: "not_member" } as const;

          if (!isRaidRank(member.rank)) return { outcome: "forbidden" } as const;
          const action = yield* tryD1(operation, () => readAction(db, actor.member_id, input.id));

          if (action === null) return { outcome: "unknown" } as const;

          if (action.consumed_at !== null) return { outcome: "already_confirmed" } as const;

          if (Date.parse(action.expires_at) <= Date.parse(input.now)) return { outcome: "expired" } as const;

          return action;
        });

      return MemberCommandStore.of({
        supportsBatch: db.batch !== undefined,

        characterAdd: (actor, raw) => Effect.gen(function* () {
          const op = "member-command.characterAdd";
          yield* checkActor(actor, op);
          const leaseValues = raw.runLease === undefined ? [] : parseRunLease(raw.runLease.runId, raw.runLease);

          if (leaseValues === null) return { outcome: "lease_lost" as const };
          const input = { ...raw, firstName: plainName(raw.firstName), lastName: plainName(raw.lastName) };
          const member = yield* tryD1(op, () => readMember(db, actor));

          if (member === null) return { outcome: "not_member" as const };

          if (!validName(input.firstName) || !validName(input.lastName)) return { outcome: "invalid_name" as const };
          const className = normalizedClass(input.className);

          if (!CHARACTER_CLASSES.some(value => value === className)) return { outcome: "invalid_class" as const };
          const spec = input.spec.trim();

          if (!classSpecs(className).some(value => value === spec.toLowerCase())) return { outcome: "invalid_spec" as const };

          if (!SEAT_ROLES.some(value => value === input.role)) return { outcome: "invalid_role" as const };

          const leaseGuard: SqlPredicate = leaseValues.length === 0
            ? { sql: "", values: [] }
            : { sql: `AND ${RUN_LEASE_EXISTS}`, values: leaseValues };

          const lowerSpec = spec.toLowerCase();
          const expected = raw.expected;

          const locked = (row: CharacterRow) => row.is_main === 1
            && (normalizedClass(row.class) !== className || row.spec.toLowerCase() !== lowerSpec || row.role !== input.role)
            ? tryD1(op, () => raidLock(db, input.now)) : Effect.succeed(false);

          if (expected !== undefined && expected !== "none") {
            const resolved = yield* tryD1(op, () => resolveTarget(db, actor.member_id, input.firstName, input.lastName, expected));

            if ("outcome" in resolved) return resolved;
            const existing = resolved.row;

            if (yield* locked(existing)) return { outcome: "locked" as const };
            const guard = targetPredicate("characters.", expected.id, expected, actor.member_id);

            const write = yield* tryD1(op, async () => stmt(db, `
        UPDATE characters SET class = ?, spec = ?, role = ?, archived_at = NULL, qm_changed_by = ?, qm_changed_at = ?, qm_change_seq = characters.qm_change_seq + 1
        WHERE ${guard.sql} ${leaseGuard.sql}
      `, [className, lowerSpec, input.role, actor.member_id, input.now, ...guard.values, ...leaseGuard.values]));

            const { result, leaseHeld } = yield* writeCharacter(db, write, actor.member_id, expected.id, op, leaseValues);

            if (result.meta.changes === 0) {
              if (!leaseHeld) return { outcome: "lease_lost" as const };

              return { outcome: yield* tryD1(op, () => diagnoseMissedTarget(db, actor, expected.id)) };
            }

            return mutationResult("updated", { ...existing, class: className, spec: lowerSpec, role: input.role });
          }

          const wanted = characterNameKey(input.firstName, input.lastName);
          const memberId = actor.member_id;
          const requireInactive = expected === "none";

          for (let attempt = 0; attempt < MAX_NO_ACTIVE_ATTEMPTS; attempt += 1) {
            const owned = yield* tryD1(op, () => readOwnedCharacters(db, memberId));
            const existing = owned.find(row => characterNameKey(row.first_name, row.last_name) === wanted);

            if (existing && existing.archived_at === null) {
              if (requireInactive) return { outcome: "stale" as const };

              if (yield* locked(existing)) return { outcome: "locked" as const };
            }

            const guard: SqlPredicate = requireInactive
              ? { sql: `AND ${NO_NEW_ACTIVE_SQL}`, values: [memberId, activeNameSnapshot(owned)] }
              : { sql: "", values: [] };

            const restore: SqlPredicate = requireInactive && existing
              ? { sql: "AND archived_at IS NOT NULL AND first_name = ? AND last_name = ?", values: [existing.first_name, existing.last_name] }
              : { sql: "", values: [] };

            const write = yield* tryD1(op, async () => existing
              ? stmt(db, `
            UPDATE characters SET class = ?, spec = ?, role = ?, archived_at = NULL, qm_changed_by = ?, qm_changed_at = ?, qm_change_seq = characters.qm_change_seq + 1
            WHERE id = ? AND member_id = ? AND ${ACTIVE_MEMBER_EXISTS}
              ${restore.sql} ${guard.sql} ${leaseGuard.sql}
          `, [className, lowerSpec, input.role, memberId, input.now, existing.id, memberId, memberId,
                ...restore.values, ...guard.values, ...leaseGuard.values])
              : stmt(db, `
            INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main, qm_changed_by, qm_changed_at)
            SELECT ?, ?, ?, ?, ?, ?, CASE WHEN NOT EXISTS (
              SELECT 1 FROM characters WHERE member_id = ? AND is_main = 1 AND archived_at IS NULL
            ) THEN 1 ELSE 0 END, ?, ?
            WHERE ${ACTIVE_MEMBER_EXISTS} ${guard.sql} ${leaseGuard.sql}
            ON CONFLICT (member_id, first_name, last_name) DO NOTHING
          `, [memberId, input.firstName, input.lastName, className, lowerSpec, input.role, memberId, memberId, input.now, memberId, ...guard.values, ...leaseGuard.values]));

            const { result, leaseHeld } = yield* writeCharacter(db, write, memberId, existing?.id ?? null, op, leaseValues);

            if (result.meta.changes > 0) {
              const row = yield* tryD1(op, () => readCharacterById(db, existing?.id ?? result.meta.last_row_id));

              return mutationResult(existing ? "updated" : "added", row);
            }

            if (!leaseHeld) return { outcome: "lease_lost" as const };

            if ((yield* tryD1(op, () => readMember(db, actor))) === null) return { outcome: "not_member" as const };

            if (!requireInactive) return { outcome: existing ? "unknown_character" as const : "duplicate" as const };
          }

          return { outcome: "stale" as const };
        }),

        characterSpecSet: (actor, input, observer) => Effect.gen(function* () {
          const op = "member-command.characterSpecSet";
          yield* checkActor(actor, op);

          const leaseValues = parseRunLease(input.call.requestId, input.runLease);

          if (leaseValues === null) return { outcome: "lease_lost" as const };

          if ((yield* tryD1(op, () => readMember(db, actor))) === null) return { outcome: "not_member" as const };

          const readOwn = async (): Promise<SpecSnapshot | null> => {
            const row = await readActiveCharacterById(db, actor.member_id, input.characterId);

            if (row === null) return null;

            return row.role === "dps" ? characterSnapshot(row, row.role) : toCharacter(row);
          };

          const readCall = async (): Promise<CharacterSpecResult | null> => {
            const saved = await stmt(db, "SELECT requester_id, arguments, result FROM character_spec_calls WHERE request_id = ? AND call_id = ?", [input.call.requestId, input.call.callId])
              .first<{ readonly requester_id: string; readonly arguments: string; readonly result: string }>();

            if (saved === null) return null;

            if (saved.requester_id !== actor.member_id || saved.arguments !== input.call.arguments) return { outcome: "call_mismatch" };

            return decodeStoredSpecResult(JSON.parse(saved.result));
          };

          const replay = yield* tryD1(op, readCall);

          if (replay !== null) return replay;

          const current = yield* tryD1(op, readOwn);

          if (current === null) return { outcome: "unknown_character" as const };
          const className = normalizedClass(current.className);

          if (!CHARACTER_CLASSES.some(value => value === className)) return { outcome: "invalid_class" as const, character: current };
          const spec = input.spec.trim().toLowerCase();

          if (!classSpecs(className).some(value => value === spec)) return { outcome: "invalid_spec" as const, character: current };
          const fixed = specRole(className, spec);
          const choice = SEAT_ROLES.find(value => value === input.role);

          if (input.role !== undefined && choice === undefined) return { outcome: "invalid_role" as const, character: current };

          if (fixed !== undefined && choice !== undefined && choice !== fixed) return { outcome: "invalid_role" as const, character: current };

          const role = fixed ?? choice;

          if (role === undefined) return { outcome: "needs_role" as const, character: current };

          if (fixed === undefined && role !== "tank" && role !== "melee") return { outcome: "invalid_role" as const, character: current };

          if (current.spec.toLowerCase() === spec && current.role === role) return { outcome: "unchanged" as const, character: current };

          if (current.isMain && (yield* tryD1(op, () => raidLock(db, input.now)))) return { outcome: "locked" as const, character: current };

          const version = yield* tryD1(op, () => characterVersion(current));

          if (version !== input.expectedVersion) return { outcome: "stale" as const, character: current };
          const after: CharacterRecord = { ...current, spec, role };
          const saved: CharacterSpecResult = { outcome: "updated", character: after, previous: { spec: current.spec, role: current.role } };
          const token = crypto.randomUUID();
          const call = [input.call.requestId, input.call.callId, token];
          const held = "EXISTS (SELECT 1 FROM character_spec_calls WHERE request_id = ? AND call_id = ? AND write_token = ?)";
          const leaseGuard = leaseValues.length === 0 ? "" : ` AND ${RUN_LEASE_EXISTS}`;
          const state = [current.id, actor.member_id, current.firstName, current.lastName, current.className, current.spec, current.role, current.isMain ? 1 : 0, current.level];

          const built = yield* tryD1(op, async () => {
            const statements: D1PreparedStatement[] = [
              stmt(db, `
        INSERT INTO character_spec_calls (request_id, call_id, requester_id, arguments, result, write_token, created_at)
        SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (
          SELECT 1 FROM characters AS c JOIN members AS m ON m.id = c.member_id
          WHERE c.id = ? AND c.member_id = ? AND c.archived_at IS NULL AND c.first_name = ? AND c.last_name = ? AND c.class = ? AND c.spec = ? AND c.role = ? AND c.is_main = ? AND c.level IS ?
            AND m.left_at IS NULL AND m.rank IN ('gm', 'officer', 'raider', 'founding', 'trial', 'reserve', 'member')
        )${leaseGuard}
      `, [input.call.requestId, input.call.callId, actor.member_id, input.call.arguments, JSON.stringify(saved), token, input.now, ...state, ...leaseValues]),
              stmt(db, `
        UPDATE characters SET spec = ?, role = ?, qm_changed_by = ?, qm_changed_at = ?, qm_change_seq = characters.qm_change_seq + 1
        WHERE id = ? AND member_id = ? AND archived_at IS NULL AND class = ? AND spec = ? AND role = ? AND ${held}
      `, [spec, role, actor.member_id, input.now, current.id, actor.member_id, current.className, current.spec, current.role, ...call]),
              stmt(db, `
        DELETE FROM member_discord_role_overrides
        WHERE member_id = ? AND ${held} AND EXISTS (SELECT 1 FROM characters WHERE id = ? AND member_id = ? AND is_main = 1 AND archived_at IS NULL)
      `, [actor.member_id, ...call, current.id, actor.member_id]),
            ];

            const leaseCheckIndex = leaseValues.length === 0 ? null : statements.length;

            if (leaseCheckIndex !== null) {
              statements.push(stmt(db, `SELECT ${RUN_LEASE_EXISTS} AS lease_held`, leaseValues));
            }

            return { statements, leaseCheckIndex };
          });

          const batchOutcome = yield* runBatch(db, built.statements, op, observer).pipe(
            Effect.map(results => ({ kind: "ok" as const, results })),
            Effect.catch(error => tryD1(op, readCall).pipe(
              Effect.flatMap(raced => raced !== null
                ? Effect.succeed({ kind: "raced" as const, raced })
                : Effect.fail(error)),
            )),
          );

          if (batchOutcome.kind === "raced") return batchOutcome.raced;
          const results = batchOutcome.results;

          if (results[0]?.meta.changes === 1) return saved;

          if (built.leaseCheckIndex !== null) {
            const leaseCheckRow = results[built.leaseCheckIndex]?.results?.[0];
            const heldRow = yield* tryD1(op, async () => decodeRunLeaseHeldRow(leaseCheckRow));

            if (heldRow.lease_held !== 1) return { outcome: "lease_lost" as const };
          }

          const raced = yield* tryD1(op, readCall);

          if (raced !== null) return raced;
          const latest = yield* tryD1(op, readOwn);

          if (latest === null) return { outcome: "unknown_character" as const };

          return latest.spec.toLowerCase() === spec && latest.role === role
            ? { outcome: "unchanged" as const, character: latest }
            : { outcome: "stale" as const, character: latest };
        }),

        characterRemove: (actor, input) => Effect.gen(function* () {
          const op = "member-command.characterRemove";
          yield* checkActor(actor, op);
          const member = yield* tryD1(op, () => readMember(db, actor));

          if (member === null) return { outcome: "not_member" as const };
          const resolved = yield* tryD1(op, () => resolveTarget(db, actor.member_id, input.firstName, input.lastName, input.expected));

          if ("outcome" in resolved) return resolved;
          const character = resolved.row;

          if (character.is_main === 1 && (yield* tryD1(op, () => raidLock(db, input.now)))) return mutationResult("locked", character);

          if (yield* tryD1(op, () => hasFutureSignup(db, actor.member_id, character.id, input.now))) return mutationResult("future_signup", character);
          const guardSub = targetPredicate("c.", character.id, input.expected, actor.member_id);
          const guardRow = targetPredicate("characters.", character.id, input.expected, actor.member_id);
          const noFutureSub = `NOT ${futureSignupSql("c.")}`;
          const noFutureRow = `NOT ${futureSignupSql("characters.")}`;

          const statements = yield* tryD1(op, async () => [
            stmt(db, `
          DELETE FROM member_discord_role_overrides
          WHERE member_id = ? AND EXISTS (SELECT 1 FROM characters AS c WHERE ${guardSub.sql} AND c.is_main = 1 AND ${noFutureSub})
        `, [actor.member_id, ...guardSub.values, input.now]),
            stmt(db, `
          DELETE FROM addon_seen_characters
          WHERE member_id = ? AND name_key = ? AND EXISTS (SELECT 1 FROM characters AS c WHERE ${guardSub.sql} AND ${noFutureSub})
        `, [actor.member_id, characterNameKey(character.first_name, character.last_name), ...guardSub.values, input.now]),
            stmt(db, `
          UPDATE characters SET archived_at = ?, is_main = 0, qm_changed_by = ?, qm_changed_at = ?, qm_change_seq = characters.qm_change_seq + 1
          WHERE ${guardRow.sql} AND ${noFutureRow}
        `, [input.now, actor.member_id, input.now, ...guardRow.values, input.now]),
          ]);

          const results = yield* runBatch(db, statements, op);

          if ((results[2]?.meta.changes ?? 0) === 0) {
            if ((yield* tryD1(op, () => readMember(db, actor))) === null) return { outcome: "not_member" as const };
            const latest = yield* tryD1(op, () => readActiveCharacterById(db, actor.member_id, character.id));

            if (latest === null) return { outcome: "unknown_character" as const };

            if (input.expected !== undefined && !matchesExpected(latest, input.expected)) return { outcome: "stale" as const };

            if (yield* tryD1(op, () => hasFutureSignup(db, actor.member_id, character.id, input.now))) return { outcome: "future_signup" as const };

            return { outcome: input.expected === undefined ? "unknown_character" as const : "stale" as const };
          }

          return mutationResult("removed", { ...character, is_main: 0 });
        }),

        characterMain: (actor, input) => Effect.gen(function* () {
          const op = "member-command.characterMain";
          yield* checkActor(actor, op);
          const member = yield* tryD1(op, () => readMember(db, actor));

          if (member === null) return { outcome: "not_member" as const };

          const previousMainId = input.previousMainId === undefined
            ? (yield* tryD1(op, () => stmt(db, "SELECT id FROM characters WHERE member_id = ? AND is_main = 1 AND archived_at IS NULL", [actor.member_id]).first<{ readonly id: number }>()))?.id ?? null
            : input.previousMainId;

          const resolved = yield* tryD1(op, () => resolveTarget(db, actor.member_id, input.firstName, input.lastName, input.expected));

          if ("outcome" in resolved) return resolved;
          const target = resolved.row;

          if (target.is_main !== 1 && (yield* tryD1(op, () => raidLock(db, input.now)))) return { outcome: "locked" as const };
          const guardSub = targetPredicate("c.", target.id, input.expected, actor.member_id);
          const guardRow = targetPredicate("characters.", target.id, input.expected, actor.member_id);
          const switching = previousMainId !== null && previousMainId !== target.id;

          const statements = yield* tryD1(op, async () => [
            stmt(db, `
          UPDATE characters SET is_main = 0, qm_changed_by = ?, qm_changed_at = ?, qm_change_seq = characters.qm_change_seq + 1
          WHERE member_id = ? AND archived_at IS NULL AND is_main = 1 AND id = ? AND id <> ?
            AND EXISTS (SELECT 1 FROM characters AS c WHERE ${guardSub.sql})
        `, [actor.member_id, input.now, actor.member_id, previousMainId, target.id, ...guardSub.values]),
            stmt(db, `
          UPDATE characters SET is_main = 1, qm_changed_by = ?, qm_changed_at = ?, qm_change_seq = characters.qm_change_seq + 1
          WHERE ${guardRow.sql}
            AND (? = 0 OR changes() = 1)
            AND (SELECT id FROM characters WHERE member_id = ? AND archived_at IS NULL AND is_main = 1) IS ?
        `, [actor.member_id, input.now, ...guardRow.values, switching ? 1 : 0, actor.member_id, switching ? null : previousMainId]),
            stmt(db, "DELETE FROM member_discord_role_overrides WHERE member_id = ? AND changes() = 1", [actor.member_id]),
          ]);

          const results = yield* runBatch(db, statements, op);

          if ((results[1]?.meta.changes ?? 0) === 0) {
            return { outcome: yield* tryD1(op, () => diagnoseMissedTarget(db, actor, target.id)) };
          }

          const finalRow = input.expected === undefined
            ? yield* tryD1(op, () => readCharacterById(db, target.id))
            : { ...target, is_main: 1 };

          return mutationResult("main_set", finalRow);
        }),

        characterList: actor => Effect.gen(function* () {
          const op = "member-command.characterList";
          yield* checkActor(actor, op);

          if ((yield* tryD1(op, () => readMember(db, actor))) === null) return null;

          return yield* readCharacters(actor.member_id, op);
        }),

        mainCharacter: actor => Effect.gen(function* () {
          const op = "member-command.mainCharacter";
          yield* checkActor(actor, op);

          const row = yield* tryD1(op, () => stmt(db, `
            SELECT id, first_name, last_name, class, spec, role, is_main, level
            FROM characters
            WHERE member_id = ? AND is_main = 1 AND archived_at IS NULL AND ${ACTIVE_MEMBER_EXISTS}
            ORDER BY id LIMIT 1
          `, [actor.member_id, actor.member_id]).first<CharacterRow>());

          return row === null ? null : toCharacter(row);
        }),

        profile: actor => Effect.gen(function* () {
          const op = "member-command.profile";
          yield* checkActor(actor, op);
          const member = yield* tryD1(op, () => readMember(db, actor));

          if (member === null) return null;

          return {
            rank: member.rank,
            duties: storedStrings(member.duties),
            timezone: member.timezone,
            surveyOptIn: member.survey_optout === 0,
            signupReminders: member.signup_reminders === 1,
          };
        }),

        setProfileSettings: (actor, input, observer) => Effect.gen(function* () {
          const op = "member-command.setProfileSettings";
          yield* checkActor(actor, op);

          if (input.timezone === undefined && input.surveyOptIn === undefined && input.signupReminders === undefined) {
            return yield* failStore(op, "At least one profile setting must be supplied");
          }

          if (input.timezone !== undefined && !isValidTimezone(input.timezone)) {
            return { outcome: "invalid_timezone" as const };
          }

          const assignments: string[] = [];
          const values: D1Value[] = [];

          if (input.timezone !== undefined) {
            assignments.push("timezone = ?");
            values.push(input.timezone);
          }

          if (input.surveyOptIn !== undefined) {
            assignments.push("survey_optin = ?", "survey_optout = ?");
            values.push(input.surveyOptIn ? 1 : 0, input.surveyOptIn ? 0 : 1);
          }

          if (input.signupReminders !== undefined) {
            assignments.push("signup_reminders = ?");
            values.push(input.signupReminders ? 1 : 0);
          }

          values.push(actor.member_id);

          const prepared = yield* tryD1(op, async () => stmt(db, `
        UPDATE members SET ${assignments.join(", ")}
        WHERE id = ? AND ${ACTIVE_MEMBER_PREDICATE}
        RETURNING timezone, survey_optout, signup_reminders
      `, values));

          const row = yield* tryD1(op, () => {
            observer?.onDispatch?.();

            return prepared.first<Pick<MemberRow, "timezone" | "survey_optout" | "signup_reminders">>();
          });

          if (row === null) return { outcome: "not_member" as const };
          const saved = yield* tryD1(op, async () => decodeSavedProfileSettingsRow(row));

          return {
            outcome: "saved" as const,
            timezone: saved.timezone,
            surveyOptIn: saved.survey_optout === 0,
            signupReminders: saved.signup_reminders === 1,
          };
        }),

        whoami: (actor, input) => Effect.gen(function* () {
          const op = "member-command.whoami";
          yield* checkActor(actor, op);
          const member = yield* tryD1(op, () => readMember(db, actor));

          if (member === null) return null;
          const characters = yield* readCharacters(actor.member_id, op);

          const raids = yield* tryD1(op, () => stmt(db, `
        SELECT COUNT(*) OVER () AS total, r.id AS "raidId", r.starts_at AS "startsAt", r.ends_at AS "endsAt", CASE WHEN r.title <> '' THEN r.title ELSE r.instance END AS instance,
               s.state, c.first_name || ' ' || c.last_name AS "characterName"
        FROM raids AS r
        LEFT JOIN signups AS s ON s.raid_id = r.id AND s.member_id = ?
        LEFT JOIN characters AS c ON c.id = s.character_id AND c.member_id = ? AND c.archived_at IS NULL
        WHERE r.starts_at > ? AND r.status <> 'cancelled' AND r.held_until IS NULL
        ORDER BY r.starts_at, r.id
        LIMIT 2
      `, [actor.member_id, actor.member_id, input.now]).all<RaidSignupSummary & { readonly total: number }>());

          const nextSignups = raids.results.map(({ total: _total, ...raid }) => ({ ...raid, characterName: raid.characterName ?? null }));
          const omittedSignups = (raids.results[0]?.total ?? 0) - nextSignups.length;
          const current = yield* readGuardedAbsences(db, actor.member_id, input.now, op);

          if (current === null) return null;

          return {
            rank: current.rank,
            duties: storedStrings(member.duties),
            timezone: member.timezone,
            surveyOptIn: member.survey_optout === 0,
            signupReminders: member.signup_reminders === 1,
            characters,
            nextSignups,
            omittedSignups,
            absences: current.list.absences,
            omittedAbsences: current.list.omittedCount,
          };
        }),

        awayCreate: (actor, input, observer) => Effect.gen(function* () {
          const op = "member-command.awayCreate";
          yield* checkActor(actor, op);
          const member = yield* tryD1(op, () => readMember(db, actor));

          if (member === null) return { outcome: "not_member" as const };

          if (!isRaidRank(member.rank)) return { outcome: "forbidden" as const };
          const fromDate = input.fromDate ?? null;
          const toDate = input.toDate ?? null;
          const reasonClass = input.reasonClass ?? null;
          const id = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
          const expiresAt = yield* tryD1(op, async () => actionExpiry(input.now));

          const prepared = yield* tryD1(op, async () => stmt(db, `
        INSERT INTO member_command_actions (id, actor_id, action, payload, created_at, expires_at)
        SELECT ?, ?, 'away', ?, ?, ?
        WHERE EXISTS (
          SELECT 1 FROM members
          WHERE id = ? AND left_at IS NULL AND rank IN (${RAID_RANK_SQL})
        )
      `, [id, actor.member_id, JSON.stringify({ fromDate, toDate, reasonClass }), input.now, expiresAt, actor.member_id]));

          const result = yield* tryD1(op, () => {
            observer?.onDispatch?.();

            return prepared.run();
          });

          if (result.meta.changes !== 1) return { outcome: "forbidden" as const };

          return { outcome: "created" as const, draft: { id, fromDate, toDate, reasonClass: validReason(reasonClass) ? reasonClass : null, expiresAt } };
        }),

        awayGet: (actor, input) => Effect.gen(function* () {
          const action = yield* awayAction(actor, input, "member-command.awayGet");

          if ("outcome" in action) return action.outcome === "already_confirmed" ? { outcome: "expired" as const } : action;
          const draft = normalizeDraft(action);

          return draft === null ? { outcome: "unknown" as const } : { outcome: "created" as const, draft };
        }),

        awayEdit: (actor, input, observer) => Effect.gen(function* () {
          const op = "member-command.awayEdit";
          const action = yield* awayAction(actor, input, op);

          if ("outcome" in action) return action.outcome === "already_confirmed" ? { outcome: "expired" as const } : action;

          if (!validDateRange(input.fromDate, input.toDate)) return { outcome: "invalid_dates" as const };

          if (!validReason(input.reasonClass)) return { outcome: "invalid_reason" as const };

          const nextId = input.renewId ? crypto.randomUUID().replaceAll("-", "").slice(0, 16) : input.id;

          const prepared = yield* tryD1(op, async () => stmt(db, `
        UPDATE member_command_actions SET payload = ?, revision = revision + 1, id = ?
        WHERE id = ? AND actor_id = ? AND action = 'away' AND revision = ? AND consumed_at IS NULL AND expires_at > ?
          AND EXISTS (SELECT 1 FROM members WHERE id = ? AND left_at IS NULL AND rank IN (${RAID_RANK_SQL}))
      `, [JSON.stringify({ fromDate: input.fromDate, toDate: input.toDate, reasonClass: input.reasonClass }), nextId, input.id, actor.member_id, action.revision, input.now, actor.member_id]));

          const result = yield* tryD1(op, () => {
            observer?.onDispatch?.();

            return prepared.run();
          });

          if (result.meta.changes !== 1) return { outcome: "expired" as const };

          return {
            outcome: "updated" as const,
            draft: { id: nextId, fromDate: input.fromDate, toDate: input.toDate, reasonClass: input.reasonClass, expiresAt: action.expires_at },
          };
        }),

        awayConfirm: (actor, input, observer) => Effect.gen(function* () {
          const op = "member-command.awayConfirm";
          const action = yield* awayAction(actor, input, op);

          if ("outcome" in action) return { ...action, withdrawnSignups: 0 };
          const draft = normalizeDraft(action);

          if (draft === null || draft.fromDate === null || draft.toDate === null || !validDateRange(draft.fromDate, draft.toDate) || !validReason(draft.reasonClass)) {
            return { outcome: "invalid_dates" as const, withdrawnSignups: 0 };
          }

          const fromDate = draft.fromDate;
          const toDate = draft.toDate;
          const reasonClass = draft.reasonClass;
          const from = localDateInstant(fromDate);
          const until = nextLocalDateInstant(toDate);
          const parsedNow = Date.parse(input.now);
          const wallNow = Date.now();
          const dueAt = Number.isFinite(parsedNow) ? Math.min(wallNow, parsedNow) : wallNow;
          const removalToken = crypto.randomUUID().replaceAll("-", "").slice(0, 20);
          const claim = input.calendarClaim;
          const claimValues: readonly D1Value[] = claim === undefined ? [] : [actor.member_id, claim.commandId, "away", claim.digest, claim.token, claim.claimedAt];
          const guard = claim === undefined ? "" : `AND EXISTS (SELECT 1 FROM addon_calendar_commands WHERE ${CALENDAR_CLAIM_WHERE})`;

          const writes = yield* tryD1(op, async () => {
            const built = [
              stmt(db, `
          UPDATE member_command_actions SET consumed_at = ?
          WHERE id = ? AND actor_id = ? AND action = 'away' AND revision = ? AND payload = ?
            AND consumed_at IS NULL AND expires_at > ?
            AND ${RAID_MEMBER_EXISTS}
            ${guard}
        `, [input.now, input.id, actor.member_id, action.revision, action.payload, input.now, actor.member_id, ...claimValues]),
              stmt(db, `
          INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at, action_id, removal_token)
          SELECT ?, ?, ?, ?, ?, a.id, ?
          FROM member_command_actions AS a
          WHERE changes() = 1
            AND a.id = ? AND a.actor_id = ? AND a.action = 'away' AND a.revision = ? AND a.payload = ?
            AND a.consumed_at = ? AND a.expires_at > ?
            AND ${RAID_MEMBER_EXISTS}
            AND NOT EXISTS (
              SELECT 1 FROM absences AS twin
              WHERE twin.member_id = a.actor_id AND twin.from_date = ? AND twin.to_date = ?
            )
        `, [
                actor.member_id, fromDate, toDate, reasonClass, input.now, removalToken,
                input.id, actor.member_id, action.revision, action.payload, input.now, input.now, actor.member_id,
                fromDate, toDate,
              ]),
              stmt(db, `
          UPDATE signups SET state = 'out', raid_group = NULL, updated_at = ?, roster_omitted_at = NULL
          WHERE changes() = 1
            AND member_id = ? AND state <> 'out'
            AND raid_id IN (
              SELECT id FROM raids
              WHERE julianday(starts_at) >= julianday(?) AND julianday(starts_at) < julianday(?) AND julianday(starts_at) > julianday(?) AND status <> 'cancelled'
            )
            AND ${RAID_MEMBER_EXISTS}
            AND EXISTS (
              SELECT 1 FROM absences AS current_absence
              WHERE current_absence.action_id = ? AND current_absence.member_id = ? AND current_absence.removal_token = ?
                AND current_absence.from_date = ? AND current_absence.to_date = ?
            )
          RETURNING raid_id
        `, [
                input.now, actor.member_id, from, until, input.now, actor.member_id,
                input.id, actor.member_id, removalToken, fromDate, toDate,
              ]),
              stmt(db, `
          SELECT
            (SELECT rank FROM members WHERE id = ? AND ${ACTIVE_MEMBER_PREDICATE}) AS rank,
            (SELECT CASE
              WHEN consumed_at IS NOT NULL THEN 'consumed'
              WHEN expires_at <= ? THEN 'expired'
              ELSE 'stale'
            END FROM member_command_actions WHERE id = ? AND actor_id = ? AND action = 'away') AS action_state,
            EXISTS (SELECT 1 FROM absences WHERE member_id = ? AND from_date = ? AND to_date = ?) AS has_twin
        `, [actor.member_id, input.now, input.id, actor.member_id, actor.member_id, fromDate, toDate]),
            ];

            if (claim !== undefined) {
              built.push(stmt(db, `
          UPDATE addon_calendar_commands SET outcome = 'applied', reason = '', message = ?, event_id = '', result = 'saved'
          WHERE ${CALENDAR_CLAIM_WHERE}
            AND EXISTS (SELECT 1 FROM absences WHERE member_id = ? AND action_id = ? AND removal_token = ?)
        `, [claim.message, ...claimValues, actor.member_id, input.id, removalToken]));
            }

            built.push(stmt(db, `
        INSERT OR IGNORE INTO away_log_intents (action_id, member_id, from_date, to_date, reason_class, created_at)
        SELECT a.action_id, a.member_id, a.from_date, a.to_date, a.reason_class, a.created_at
        FROM absences AS a
        WHERE a.member_id = ? AND a.action_id = ? AND a.removal_token = ?
          AND length(trim(a.action_id)) > 0
          AND NOT EXISTS (SELECT 1 FROM bot_log_events AS e WHERE e.key = 'away:' || a.action_id)
      `, [actor.member_id, input.id, removalToken]));

            built.push(stmt(db, `
        INSERT INTO raid_away_decisions (raid_id, member_id, decided_at)
        SELECT r.id, ?, ?
        FROM raids AS r
        WHERE r.event_id IS NOT NULL
          AND r.status <> 'cancelled'
          AND julianday(r.starts_at) >= julianday(?)
          AND julianday(r.starts_at) < julianday(?)
          AND julianday(r.starts_at) > julianday(?)
          AND EXISTS (
            SELECT 1 FROM absences AS a
            WHERE a.member_id = ? AND a.action_id = ? AND a.removal_token = ?
          )
        ON CONFLICT(raid_id, member_id) DO UPDATE SET
          decided_at = CASE
            WHEN julianday(excluded.decided_at) > julianday(raid_away_decisions.decided_at)
            THEN excluded.decided_at
            ELSE raid_away_decisions.decided_at
          END
      `, [actor.member_id, input.now, from, until, input.now, actor.member_id, input.id, removalToken]));

            built.push(stmt(db, `
        UPDATE event_index
        SET work_due_at = CASE WHEN work_due_at IS NULL OR work_due_at > ? THEN ? ELSE work_due_at END
        WHERE id IN (
          SELECT r.event_id FROM raids AS r
          WHERE r.event_id IS NOT NULL
            AND r.status <> 'cancelled'
            AND julianday(r.starts_at) >= julianday(?)
            AND julianday(r.starts_at) < julianday(?)
            AND julianday(r.starts_at) > julianday(?)
        )
        AND EXISTS (
          SELECT 1 FROM absences AS a
          WHERE a.action_id = ? AND a.member_id = ? AND a.removal_token = ?
        )
        RETURNING id
      `, [dueAt, dueAt, from, until, input.now, input.id, actor.member_id, removalToken]));

            return built;
          });

          const results = yield* runBatch(db, writes, op, observer);
          const actionResult = results[0];
          const insertResult = results[1];

          const consumed = actionResult?.meta.changes === 1;

          if (!consumed || insertResult === undefined || insertResult.meta.changes === 0) {
            const state = yield* tryD1(op, async () => decodeAwayConfirmStateRow(results[3]?.results?.[0]));
            const outcome = consumed ? (state.has_twin === 1 ? "already_confirmed" as const : "unknown" as const) : classifyUnconsumedAwayConfirm(state);

            return { outcome, withdrawnSignups: 0 };
          }

          if (claim !== undefined && results[4]?.meta.changes !== 1) {
            return yield* failStore(op, "Away filing did not settle its installer receipt");
          }

          const wakeRows = yield* tryD1(op, async () => decodeAwayAffectedEventRows(results[writes.length - 1]?.results ?? []));
          const affectedEventIds = [...new Set(wakeRows.map(row => row.id))];

          const absence = yield* tryD1(op, () => stmt(db, `
        SELECT id, removal_token, from_date, to_date, reason_class, created_at
        FROM absences WHERE action_id = ? AND member_id = ?
      `, [input.id, actor.member_id]).first<AbsenceRow>());

          const withdrawnSignups = results[2]?.results !== undefined ? results[2].results.length : (results[2]?.meta.changes ?? 0);
          const extra = affectedEventIds.length > 0 ? { affectedEventIds } : {};

          return absence === null
            ? { outcome: "confirmed" as const, withdrawnSignups, ...extra }
            : { outcome: "confirmed" as const, absence: toAbsence(absence), withdrawnSignups, ...extra };
        }),

        awayList: (actor, input) => Effect.gen(function* () {
          const op = "member-command.awayList";
          yield* checkActor(actor, op);

          if (actor.member_id.trim().length === 0) {
            return yield* failStore(op, "actor.member_id must not be empty");
          }

          const current = yield* readGuardedAbsences(db, actor.member_id, input.now, op, input.dates);

          return current?.list ?? null;
        }),

        awayRemove: (actor, input, observer) => Effect.gen(function* () {
          const op = "member-command.awayRemove";
          yield* checkActor(actor, op);
          const matchValues: readonly D1Value[] = [actor.member_id, input.removalToken, input.removalToken, actor.member_id];
          const claim = input.calendarClaim;

          if (claim === undefined) {
            const statements = yield* tryD1(op, async () => [
              stmt(db, `DELETE FROM absences WHERE ${AWAY_REMOVE_MATCH} AND ${RAID_MEMBER_EXISTS}`, matchValues),
              stmt(db, `SELECT (SELECT rank FROM members WHERE id = ? AND ${ACTIVE_MEMBER_PREDICATE}) AS rank`, [actor.member_id]),
            ]);

            const results = yield* runBatch(db, statements, op, observer);

            if (results[0]?.meta.changes === 1) return "removed" as const;
            const state = yield* tryD1(op, async () => decodeActiveRankRow(results[1]?.results?.[0]));

            return classifyMissedAwayRemove(state.rank);
          }

          const claimValues: readonly D1Value[] = [actor.member_id, claim.commandId, "away_remove", claim.digest, claim.token, claim.claimedAt];

          const statements = yield* tryD1(op, async () => [
            stmt(db, `
        DELETE FROM absences
        WHERE ${AWAY_REMOVE_MATCH} AND ${RAID_MEMBER_EXISTS}
          AND EXISTS (SELECT 1 FROM addon_calendar_commands WHERE ${CALENDAR_CLAIM_WHERE})
      `, [...matchValues, ...claimValues]),
            stmt(db, `
        UPDATE addon_calendar_commands
        SET outcome = 'applied', reason = '', message = ?, event_id = '', result = 'removed'
        WHERE ${CALENDAR_CLAIM_WHERE} AND changes() = 1
      `, [claim.message, ...claimValues]),
            stmt(db, `
        SELECT
          (SELECT rank FROM members WHERE id = ? AND ${ACTIVE_MEMBER_PREDICATE}) AS rank,
          EXISTS (SELECT 1 FROM addon_calendar_commands WHERE ${CALENDAR_CLAIM_WHERE}) AS claim_held
      `, [actor.member_id, ...claimValues]),
          ]);

          const results = yield* runBatch(db, statements, op, observer);

          if (results[0]?.meta.changes === 1) {
            if (results[1]?.meta.changes !== 1) {
              return yield* failStore(op, "Away removal committed without settling its calendar command receipt");
            }

            return "removed" as const;
          }

          const state = yield* tryD1(op, async () => decodeClaimedAwayRemoveRow(results[2]?.results?.[0]));

          if (state.claim_held !== 1) return "claim_lost" as const;

          return classifyMissedAwayRemove(state.rank);
        }),
      });
    }));
  }
}
