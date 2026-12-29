import { compareText } from "@tiger/core/name-fold";
import { RAID_RANKS, RAID_RANK_SQL } from "./raid-ranks.ts";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";
import {
  addCredit,
  compareCredit,
  credit,
  CREDITED_MINUTES,
  creditText,
  drawOrder,
  LEDGERS,
  QUALIFYING_RAIDS,
  ZERO,
  type ClaimGroupName,
  type Credit,
  type Ledger,
} from "@tiger/core/quartermaster";
import { RAID_BEFORE_SECONDS } from "./addon-wire.ts";
import { attendanceCoverage } from "./attendance-spans.ts";
import type { D1Database, D1PreparedStatement, D1Row } from "@tiger/core/d1-types";
import type { Actor } from "./jobs-store.ts";
import { heldRaidVisible } from "./raid-store.ts";
import { characterName, gameNames, NO_CHARACTER } from "@tiger/core/game-name";
import { isPrizedItem, readPrizedList } from "./qm-items-store.ts";
import { D1Failed, d1BatchRows, d1Num, d1OptNum, d1OptText, d1Text, runCheckedD1BatchWith, tryD1, tryD1Sync } from "./d1.ts";

export class QuartermasterStoreError extends Data.TaggedError("QuartermasterStoreError")<{
  readonly code: "invalid_actor" | "invalid_now" | "batch_required" | "season_not_saved" | "invalid_standing_row";
  readonly reason: string;
}> {}

export const RAID_UPLOAD_SECONDS = 6 * 3_600;

export type ClaimChoice = ResultEntry["claim"];

const PENDING_AWARDS_SQL = `(
  (SELECT COUNT(*) FROM raids r WHERE r.is_optional = 0 AND r.status <> 'cancelled'
      AND NOT EXISTS (SELECT 1 FROM addon_raid_settlements s WHERE s.raid_id = r.id AND s.state = 'settled')
      AND ((r.season_id = ?1 AND julianday(r.starts_at) <= julianday(?2) AND julianday(?2) < julianday(r.ends_at, '+${RAID_UPLOAD_SECONDS} seconds'))
        OR ((r.season_id = ?1 OR r.season_id IS NULL) AND julianday(?2) >= julianday(r.starts_at, '-${RAID_BEFORE_SECONDS} seconds') AND julianday(?2) < julianday(r.starts_at)
          AND EXISTS (SELECT 1 FROM raid_loot_snapshots s WHERE s.raid_id = r.id
            AND json_type(s.payload, '$.legendary.chains') = 'array' AND json_array_length(s.payload, '$.legendary.chains') > 0))
        OR ((r.season_id = ?1 OR r.season_id IS NULL) AND EXISTS (SELECT 1 FROM addon_raid_settlements s WHERE s.raid_id = r.id AND s.state = 'collecting'
          AND EXISTS (SELECT 1 FROM addon_events e WHERE e.raid_id = r.id AND e.kind = 'award' AND e.valid = 1)))))
)`;

export interface Season {
  readonly id: number;
  readonly name: string;
  readonly seed: string;
  readonly started_at: string;
  readonly ledger_revision: number;
}

export interface SeasonRow {
  readonly id: number;
  readonly name: string;
  readonly status: "open" | "closed";
}

export interface SeasonStatusRow {
  readonly id: number;
  readonly status: "open" | "closed";
}

export type DropResult = typeof resultSchema.Type;

export type ResultEntry = DropResult["entries"][number];

export interface DropRecord {
  readonly id: number;
  readonly season_id: number;
  readonly raid_id: number;
  readonly boss: string;
  readonly item_name: string;
  readonly prized: boolean;
  readonly state: "delivered" | "unallocated";
  readonly result: DropResult | null;
  readonly winner_id: string | null;
}

export interface DropView {
  readonly drop: DropRecord;
  readonly raidTitle: string;
}

export interface Standing {
  readonly ledger: Ledger;
  readonly credit: Credit;
  readonly position: number;
  readonly members: number;
}

export interface MemberStanding {
  readonly season: Season;
  readonly qualified: boolean;
  readonly creditedRaids: number;
  readonly ledgers: readonly Standing[];
}

export type MemberStandingRead =
  | { readonly status: "ok"; readonly standing: MemberStanding | null }
  | { readonly status: "denied" };

export type CreditedRaidVisibility =
  | { readonly kind: "published" }
  | { readonly kind: "viewer"; readonly viewerId: string }
  | { readonly kind: "internal" };

export interface LedgerRecord {
  readonly credit: Credit;
  readonly turn: number;
}

export interface Enrollee {
  readonly memberId: string;
  readonly joinedAt: string;
}

export interface NewRecord {
  readonly ledger: Ledger;
  readonly memberId: string;
  readonly turn: number;
}

export interface LedgersWithNewMembers {
  readonly ledgers: Map<Ledger, Map<string, LedgerRecord>>;
  readonly added: readonly NewRecord[];
  readonly nextTurns: Readonly<Record<Ledger, number>>;
}

export interface StandingRow {
  readonly position: number;
  readonly memberId: string;
  readonly displayName: string;
  readonly name: string;
  readonly class: string | null;
  readonly credit: string;
  readonly creditDecimal: number;
  readonly turn: number;
  readonly wins: number;
  readonly qualified: boolean;
  readonly isNew: boolean;
}

export type LedgerStandings = Readonly<Record<Ledger, readonly StandingRow[]>>;

export interface AwardClaimant {
  readonly memberId: string;
  readonly name: string;
  readonly displayName?: string | undefined;
  readonly claim: ClaimChoice;
  readonly inGroup: boolean;
  readonly creditBefore: string | null;
  readonly turnBefore: number | null;
  readonly reason: string;
}

export type AwardKind = "need" | "offspec" | "prized" | "assigned" | "free";

export interface SeasonAward {
  readonly id: number;
  readonly at: string;
  readonly raidId: number;
  readonly raid: string;
  readonly raidDate: string;
  readonly boss: string;
  readonly itemId: number | null;
  readonly itemName: string;
  readonly quality: number | null;
  readonly winnerId: string | null;
  readonly winner: string;
  readonly winnerDisplayName?: string | undefined;
  readonly winnerClass: string | null;
  readonly kind: AwardKind;
  readonly ledger: Ledger | null;
  readonly group: ClaimGroupName | null;
  readonly claimantCount: number;
  readonly change: string | null;
  readonly changeDecimal: number | null;
  readonly reason: string;
  readonly claimants: readonly AwardClaimant[];
}

export interface AwardFilter {
  readonly seasonId?: number | undefined;
  readonly memberId?: string | undefined;
  readonly itemId?: number | undefined;
  readonly itemName?: string | undefined;
  readonly limit: number;
}

export interface AddonLedgerData {
  readonly season: Season | null;
  readonly standings: LedgerStandings;
  readonly awards: readonly SeasonAward[];
  readonly awardsTotal: number;
  readonly bossKills: readonly { readonly boss: string; readonly kills: number }[];
  readonly creditedCounts: ReadonlyMap<string, number>;
  readonly activeMemberIds: ReadonlySet<string>;
}

export type StartSeasonOutcome =
  | { readonly outcome: "ok"; readonly value: { readonly season: Season; readonly orders: ReadonlyMap<Ledger, readonly string[]>; readonly from: string | null } }
  | { readonly outcome: "not_gm" | "not_authorized" | "already_open" | "name_taken" | "waiting"; readonly detail?: string };

interface DropRow extends Omit<DropRecord, "prized" | "result"> {
  readonly prized: number;
  readonly result: string | null;
}

interface MemberRow {
  readonly rank: string;
  readonly duties: string;
  readonly left_at: string | null;
}

interface RaidCoverage {
  start: number;
  end: number;
  alone: boolean;
  spans: [number, number][];
}

interface CreditedRaidRow {
  readonly member_id: string;
  readonly raid_id: number;
  readonly start: number;
  readonly end: number;
  readonly minutes: number | null;
  readonly spans: string | null;
  readonly from_minute: number | null;
  readonly to_minute: number | null;
}

interface SeasonAccountRow {
  readonly ledger: string;
  readonly member_id: string;
  readonly credit_num: string;
  readonly credit_den: string;
  readonly turn: number;
}

interface ListedMember {
  readonly id: string;
  readonly display_name: string;
  readonly joined_at: string;
  readonly first_name: string | null;
  readonly last_name: string | null;
  readonly class: string | null;
}

interface RosterMember {
  readonly id: string;
  readonly joined_at: string;
}

interface ActiveLedgerEntry<M extends RosterMember = ListedMember> {
  readonly memberId: string;
  readonly person: M;
  readonly record: LedgerRecord;
}

interface ActiveLedgers<M extends RosterMember = ListedMember> {
  readonly byTurn: Readonly<Record<Ledger, readonly ActiveLedgerEntry<M>[]>>;
  readonly created: ReadonlySet<string>;
}

interface AwardRow {
  readonly id: number;
  readonly opened_at: string;
  readonly raid_id: number;
  readonly raid: string;
  readonly raid_date: string;
  readonly boss: string;
  readonly item_id: number | null;
  readonly item_name: string;
  readonly quality: number | null;
  readonly winner_id: string | null;
  readonly result: string | null;
  readonly assigned: number;
}

const DROP_COLUMNS = "id, season_id, raid_id, boss, item_name, prized, state, result, winner_id";

const CREDITED_ATTENDANCE_STATUS_SQL = "'present', 'late', 'left_early', 'reserve_unused'";

const NO_STANDINGS: LedgerStandings = { ordinary: [], prized: [], offspec: [] };

const EMPTY_LEDGER_DATA: AddonLedgerData = {
  season: null,
  standings: NO_STANDINGS,
  awards: [],
  awardsTotal: 0,
  bossKills: [],
  creditedCounts: new Map(),
  activeMemberIds: new Set(),
};

const LISTED_MEMBERS_SQL = `
  SELECT m.id, m.display_name, m.joined_at, c.first_name, c.last_name, c.class
  FROM members AS m
  LEFT JOIN characters AS c ON c.member_id = m.id AND c.is_main = 1 AND c.archived_at IS NULL
`;

const SEASON_AWARDS_FROM = `
  FROM qm_drops AS d
  INNER JOIN raids AS r ON r.id = d.raid_id AND r.held_until IS NULL AND r.is_optional = 0
  WHERE d.state = 'delivered' AND d.season_id = ?1 AND (?2 IS NULL OR d.winner_id = ?2) AND (?3 IS NULL OR d.item_id = ?3) AND (?4 IS NULL OR lower(d.item_name) = lower(?4))
`;

const recordSchema = Schema.Struct({ num: Schema.String, den: Schema.String, turn: Schema.Finite });

const resultSchema = Schema.Struct({
  group: Schema.NullOr(Schema.Literals(["main", "offspec", "qualified main", "recruit main", "qualified offspec", "recruit offspec"])),
  ledger: Schema.NullOr(Schema.Literals(LEDGERS)),
  contested: Schema.Boolean,
  winnerId: Schema.NullOr(Schema.String),
  entries: Schema.Array(Schema.Struct({
    memberId: Schema.String,
    name: Schema.String,
    claim: Schema.Literals(["main", "offspec", "pass"]),
    qualified: Schema.Boolean,
    inGroup: Schema.Boolean,
    reason: Schema.String,
    before: Schema.optional(recordSchema),
    after: Schema.optional(recordSchema),
  })),
});

const decodeResult = Schema.decodeUnknownOption(resultSchema);

const openingOrderSchema = Schema.Struct({ ordinary: Schema.Array(Schema.String), prized: Schema.Array(Schema.String), offspec: Schema.Array(Schema.String) });

const decodeOpeningOrder = Schema.decodeUnknownOption(openingOrderSchema);

const decodeSpans = Schema.decodeUnknownOption(Schema.Array(Schema.Tuple([Schema.Finite, Schema.Finite])));

const INTEGER_TEXT = /^-?\d+$/u;

const guardedMemberStandingRow = Schema.Struct({
  authorized: Schema.Literal(1),
  kind: Schema.NullOr(Schema.Literals(["season", "roster", "account", "attendance", "bench"])),
  season_id: Schema.NullOr(Schema.Int),
  season_name: Schema.NullOr(Schema.String),
  season_seed: Schema.NullOr(Schema.String),
  season_started_at: Schema.NullOr(Schema.String),
  season_ledger_revision: Schema.NullOr(Schema.Int),
  member_id: Schema.NullOr(Schema.String),
  joined_at: Schema.NullOr(Schema.String),
  ledger: Schema.NullOr(Schema.Literals(LEDGERS)),
  credit_num: Schema.NullOr(Schema.String.check(Schema.isPattern(INTEGER_TEXT))),
  credit_den: Schema.NullOr(Schema.String.check(Schema.isPattern(INTEGER_TEXT))),
  turn: Schema.NullOr(Schema.Int),
  raid_id: Schema.NullOr(Schema.Int),
  raid_start: Schema.NullOr(Schema.Int),
  raid_end: Schema.NullOr(Schema.Int),
  minutes: Schema.NullOr(Schema.Int),
  spans: Schema.NullOr(Schema.String),
  from_minute: Schema.NullOr(Schema.Int),
  to_minute: Schema.NullOr(Schema.Int),
});

const decodeGuardedMemberStandingRow = Schema.decodeUnknownOption(guardedMemberStandingRow, strictFields);

const EMPTY_STANDING_FIELDS = new Set<string>();

const SEASON_STANDING_FIELDS = new Set(["season_id", "season_name", "season_seed", "season_started_at", "season_ledger_revision"]);

const ROSTER_STANDING_FIELDS = new Set(["member_id", "joined_at"]);

const ACCOUNT_STANDING_FIELDS = new Set(["member_id", "ledger", "credit_num", "credit_den", "turn"]);

const ATTENDANCE_STANDING_FIELDS = new Set(["member_id", "raid_id", "raid_start", "raid_end", "minutes", "spans"]);

const BENCH_STANDING_FIELDS = new Set(["member_id", "raid_id", "raid_start", "raid_end", "from_minute", "to_minute"]);

const storeFailure = (
  operation: string,
  code: QuartermasterStoreError["code"],
  reason: string,
): D1Failed => new D1Failed({ operation, cause: new QuartermasterStoreError({ code, reason }) });

function parseResult(text: string): DropResult | null {
  try {
    const parsed = decodeResult(JSON.parse(text));

    return Option.isSome(parsed) ? parsed.value : null;
  } catch {
    return null;
  }
}

function toDrop(row: DropRow): DropRecord {
  return { ...row, prized: row.prized === 1, result: row.result === null ? null : parseResult(row.result) };
}

function storedCredit(num: string, den: string): Credit {
  return credit(BigInt(num), BigInt(den));
}

function hasDuty(row: MemberRow, duty: string): boolean {
  try {
    const duties: unknown = JSON.parse(row.duties);

    return Array.isArray(duties) && duties.includes(duty);
  } catch {
    return false;
  }
}

function inheritedOrder(book: ReadonlyMap<string, LedgerRecord>): readonly string[] {
  return [...book].sort(([leftId, left], [rightId, right]) => compareCredit(right.credit, left.credit) || left.turn - right.turn || (leftId < rightId ? -1 : leftId > rightId ? 1 : 0)).map(([memberId]) => memberId);
}

function openingOrderText(orders: ReadonlyMap<Ledger, readonly string[]>): string {
  return JSON.stringify(Object.fromEntries(LEDGERS.map(ledger => [ledger, orders.get(ledger) ?? []])));
}

function parseSpans(text: string | null): [number, number][] | null {
  try {
    const parsed = decodeSpans(JSON.parse(text ?? "null"));

    return Option.isSome(parsed) ? parsed.value.map(([start, end]): [number, number] => [start, end]) : null;
  } catch {
    return null;
  }
}

function creditedCommitments(raids: readonly RaidCoverage[], minimum: number): number {
  let count = 0;
  let reach = Number.NEGATIVE_INFINITY;

  for (const end of [...new Set(raids.map(raid => raid.end))].sort((left, right) => left - right)) {
    const open = raids.filter(raid => raid.start >= reach && raid.end <= end);

    const credited = open.some(pivot => {
      const together = open.filter(raid => raid.start <= pivot.start && pivot.start < raid.end);

      return together.some(raid => raid.alone) || attendanceCoverage(together.flatMap(raid => raid.spans)).seconds >= minimum;
    });

    if (credited) {
      count += 1;
      reach = end;
    }
  }

  return count;
}

function creditedRaidWindowSql(alias: string, beforeStart: string, beforeEnd: string): string {
  return `${alias}.status <> 'cancelled' AND ${alias}.is_optional = 0 AND ${alias}.starts_at < ${beforeStart} AND julianday(${alias}.ends_at) <= julianday(${beforeEnd})`;
}

function buildCreditedRaidCounts(rows: readonly CreditedRaidRow[]): ReadonlyMap<string, number> {
  const minimum = CREDITED_MINUTES * 60;
  const members = new Map<string, Map<number, RaidCoverage>>();

  for (const row of rows) {
    const raids = members.get(row.member_id) ?? new Map<number, RaidCoverage>();
    const raid = raids.get(row.raid_id) ?? { start: row.start, end: row.end, alone: false, spans: [] };

    if (row.from_minute !== null && row.to_minute !== null) {
      const from = row.start + Math.max(0, row.from_minute) * 60;
      const to = Math.min(row.end, row.start + Math.min(120, row.to_minute) * 60);

      if (to <= from) continue;
      raid.alone ||= to - from >= minimum;
      raid.spans.push([from, to]);
    } else {
      raid.alone ||= row.minutes === null || row.minutes >= CREDITED_MINUTES;
      raid.spans.push(...parseSpans(row.spans) ?? [[row.start, row.minutes === null ? row.end : Math.min(row.end, row.start + row.minutes * 60)]]);
    }

    raids.set(row.raid_id, raid);
    members.set(row.member_id, raids);
  }

  const counts = new Map<string, number>();

  for (const [member, raids] of members) {
    const count = creditedCommitments([...raids.values()], minimum);

    if (count > 0) counts.set(member, count);
  }

  return counts;
}

export function withNewMembers(accounts: ReadonlyMap<Ledger, ReadonlyMap<string, LedgerRecord>>, ledgers: readonly Ledger[], enrollees: readonly Enrollee[], zero: Credit): LedgersWithNewMembers {
  const result = new Map<Ledger, Map<string, LedgerRecord>>();
  const added: NewRecord[] = [];
  const nextTurns: Record<Ledger, number> = { ordinary: 1, prized: 1, offspec: 1 };

  const order = [...new Map(enrollees.map(enrollee => [enrollee.memberId, enrollee])).values()]
    .sort((left, right) => Date.parse(left.joinedAt) - Date.parse(right.joinedAt) || compareText(left.memberId, right.memberId));

  for (const ledger of ledgers) {
    const records = new Map(accounts.get(ledger) ?? []);
    let turn = Math.max(0, ...[...records.values()].map(record => record.turn)) + 1;

    for (const { memberId } of order) {
      if (records.has(memberId)) continue;
      records.set(memberId, { credit: zero, turn });
      added.push({ ledger, memberId, turn });
      turn += 1;
    }

    result.set(ledger, records);
    nextTurns[ledger] = turn;
  }

  return { ledgers: result, added, nextTurns };
}

function buildSeasonAccounts(rows: readonly SeasonAccountRow[]): ReadonlyMap<Ledger, ReadonlyMap<string, LedgerRecord>> {
  const accounts = new Map<Ledger, Map<string, LedgerRecord>>(LEDGERS.map(ledger => [ledger, new Map()]));

  for (const row of rows) {
    if (row.ledger === "ordinary" || row.ledger === "prized" || row.ledger === "offspec") accounts.get(row.ledger)?.set(row.member_id, { credit: storedCredit(row.credit_num, row.credit_den), turn: row.turn });
  }

  return accounts;
}

function linkedMainName(row: Pick<ListedMember, "first_name" | "last_name">): string | null {
  return characterName(`${row.first_name ?? ""} ${row.last_name ?? ""}`);
}

function memberNames(row: Pick<ListedMember, "display_name" | "first_name" | "last_name">) {
  return gameNames(row.display_name, linkedMainName(row));
}

function decimal(value: Credit): number {
  return Math.round(Number(value.num) / Number(value.den) * 100) / 100 + 0;
}

function buildActiveLedgers<M extends RosterMember>(
  memberRows: readonly M[],
  accounts: ReadonlyMap<Ledger, ReadonlyMap<string, LedgerRecord>>,
  status: string,
  now: string,
): ActiveLedgers<M> {
  const people = new Map(memberRows.map(row => [row.id, row]));
  const nowMs = Date.parse(now);

  const enrollees = status === "open"
    ? [...people.values()].flatMap(row => (Date.parse(row.joined_at) <= nowMs ? [{ memberId: row.id, joinedAt: row.joined_at }] : []))
    : [];

  const { ledgers, added } = withNewMembers(accounts, LEDGERS, enrollees, ZERO);
  const created = new Set(added.map(record => `${record.ledger} ${record.memberId}`));

  const sorted = (ledger: Ledger): readonly ActiveLedgerEntry<M>[] => [...ledgers.get(ledger) ?? []]
    .flatMap(([memberId, record]) => {
      const person = people.get(memberId);

      return person === undefined ? [] : [{ memberId, person, record }];
    })
    .toSorted((left, right) => left.record.turn - right.record.turn);

  return { byTurn: { ordinary: sorted("ordinary"), prized: sorted("prized"), offspec: sorted("offspec") }, created };
}

function standingFromLedger<M extends RosterMember>(active: ActiveLedgers<M>, ledger: Ledger, memberId: string): Standing | null {
  const byTurn = active.byTurn[ledger];
  const index = byTurn.findIndex(entry => entry.memberId === memberId);
  const entry = index === -1 ? undefined : byTurn[index];

  if (entry === undefined) return null;

  return { ledger, credit: entry.record.credit, position: index + 1, members: byTurn.length };
}

function hasNoUnexpectedStandingFields(row: typeof guardedMemberStandingRow.Type, allowed: ReadonlySet<string>): boolean {
  return Object.entries(row).every(([field, value]) => field === "authorized" || field === "kind" || allowed.has(field) || value === null);
}

type StandingRowResult =
  | { readonly kind: "ok"; readonly season?: Season }
  | { readonly kind: "error"; readonly reason: string };

function decodeStandingRows(
  actorId: string,
  rawRows: readonly (typeof guardedMemberStandingRow.Encoded)[],
  now: string,
): { readonly ok: true; readonly read: MemberStandingRead } | { readonly ok: false; readonly reason: string } {
  if (rawRows.length === 0) return { ok: true, read: { status: "denied" } };

  let season: Season | null = null;
  const roster: RosterMember[] = [];
  const accountRows: SeasonAccountRow[] = [];
  const creditedRows: CreditedRaidRow[] = [];
  const seenRoster = new Set<string>();
  const seenAccounts = new Set<string>();
  const seenAttendance = new Set<number>();
  const seenBench = new Set<number>();

  for (const raw of rawRows) {
    const parsed = decodeGuardedMemberStandingRow(raw);

    if (Option.isNone(parsed)) {
      return { ok: false, reason: "Member standing read returned an unverified row" };
    }

    const row = parsed.value;

    if (row.kind === null) {
      if (rawRows.length !== 1 || !hasNoUnexpectedStandingFields(row, EMPTY_STANDING_FIELDS)) {
        return { ok: false, reason: "Member standing read returned an incomplete sentinel row" };
      }

      return { ok: true, read: { status: "ok", standing: null } };
    }

    const outcome: StandingRowResult = Match.value(row.kind).pipe(
      Match.withReturnType<StandingRowResult>(),
      Match.literalsExhaustive({
        season: () => {
          if (
            !hasNoUnexpectedStandingFields(row, SEASON_STANDING_FIELDS)
            || row.season_id === null
            || row.season_name === null
            || row.season_seed === null
            || row.season_started_at === null
            || row.season_ledger_revision === null
          ) {
            return { kind: "error", reason: "Member standing read returned an incomplete season row" };
          }

          if (season !== null) {
            return { kind: "error", reason: "Member standing read returned multiple open seasons" };
          }

          return {
            kind: "ok",
            season: { id: row.season_id, name: row.season_name, seed: row.season_seed, started_at: row.season_started_at, ledger_revision: row.season_ledger_revision },
          };
        },
        roster: () => {
          if (!hasNoUnexpectedStandingFields(row, ROSTER_STANDING_FIELDS) || row.member_id === null || row.joined_at === null) {
            return { kind: "error", reason: "Member standing read returned an incomplete roster row" };
          }

          if (seenRoster.has(row.member_id)) {
            return { kind: "error", reason: "Member standing read returned a duplicate roster row" };
          }

          seenRoster.add(row.member_id);
          roster.push({ id: row.member_id, joined_at: row.joined_at });

          return { kind: "ok" };
        },
        account: () => {
          if (
            !hasNoUnexpectedStandingFields(row, ACCOUNT_STANDING_FIELDS)
            || row.member_id === null
            || row.ledger === null
            || row.credit_num === null
            || row.credit_den === null
            || row.turn === null
          ) {
            return { kind: "error", reason: "Member standing read returned an incomplete account row" };
          }

          const key = `${row.ledger}\0${row.member_id}`;

          if (seenAccounts.has(key)) {
            return { kind: "error", reason: "Member standing read returned a duplicate account row" };
          }

          seenAccounts.add(key);
          accountRows.push({ ledger: row.ledger, member_id: row.member_id, credit_num: row.credit_num, credit_den: row.credit_den, turn: row.turn });

          return { kind: "ok" };
        },
        attendance: () => {
          if (
            !hasNoUnexpectedStandingFields(row, ATTENDANCE_STANDING_FIELDS)
            || row.member_id === null
            || row.raid_id === null
            || row.raid_start === null
            || row.raid_end === null
          ) {
            return { kind: "error", reason: "Member standing read returned an incomplete attendance row" };
          }

          if (row.member_id !== actorId) {
            return { kind: "error", reason: "Member standing read returned an unrelated attendance row" };
          }

          if (seenAttendance.has(row.raid_id)) {
            return { kind: "error", reason: "Member standing read returned a duplicate attendance row" };
          }

          seenAttendance.add(row.raid_id);
          creditedRows.push({ member_id: row.member_id, raid_id: row.raid_id, start: row.raid_start, end: row.raid_end, minutes: row.minutes, spans: row.spans, from_minute: null, to_minute: null });

          return { kind: "ok" };
        },
        bench: () => {
          if (
            !hasNoUnexpectedStandingFields(row, BENCH_STANDING_FIELDS)
            || row.member_id === null
            || row.raid_id === null
            || row.raid_start === null
            || row.raid_end === null
            || row.from_minute === null
            || row.to_minute === null
            || row.from_minute < 0
            || row.to_minute <= row.from_minute
          ) {
            return { kind: "error", reason: "Member standing read returned an incomplete bench row" };
          }

          if (row.member_id !== actorId) {
            return { kind: "error", reason: "Member standing read returned an unrelated bench row" };
          }

          if (seenBench.has(row.raid_id)) {
            return { kind: "error", reason: "Member standing read returned a duplicate bench row" };
          }

          seenBench.add(row.raid_id);
          creditedRows.push({ member_id: row.member_id, raid_id: row.raid_id, start: row.raid_start, end: row.raid_end, minutes: null, spans: null, from_minute: row.from_minute, to_minute: row.to_minute });

          return { kind: "ok" };
        },
      }),
    );

    if (outcome.kind === "error") return { ok: false, reason: outcome.reason };

    if (outcome.kind === "ok" && outcome.season !== undefined) {
      season = outcome.season;
    }
  }

  if (season === null) {
    return { ok: false, reason: "Member standing read returned rows without an open season" };
  }

  const active = buildActiveLedgers(roster, buildSeasonAccounts(accountRows), "open", now);
  const count = buildCreditedRaidCounts(creditedRows).get(actorId) ?? 0;

  const ledgers = LEDGERS.flatMap(ledger => {
    const entry = standingFromLedger(active, ledger, actorId);

    return entry === null ? [] : [entry];
  });

  return { ok: true, read: { status: "ok", standing: { season, qualified: count >= QUALIFYING_RAIDS, creditedRaids: count, ledgers } } };
}

function buildStandings(
  active: ActiveLedgers<ListedMember>,
  counts: ReadonlyMap<string, number>,
  wins: ReadonlyMap<string, number>,
): LedgerStandings {
  const read = (ledger: Ledger): StandingRow[] => {
    const byTurn = active.byTurn[ledger];
    const turnByMember = new Map(byTurn.map((entry, index) => [entry.memberId, index + 1]));

    const rows = byTurn.toSorted((left, right) => compareCredit(right.record.credit, left.record.credit) || left.record.turn - right.record.turn).map(({ memberId, person, record }) => ({
      position: 0,
      memberId,
      displayName: person.display_name,
      name: memberNames(person).name,
      class: person.class,
      credit: creditText(record.credit),
      creditDecimal: decimal(record.credit),
      turn: turnByMember.get(memberId) ?? 0,
      wins: wins.get(`${ledger} ${memberId}`) ?? 0,
      qualified: (counts.get(memberId) ?? 0) >= QUALIFYING_RAIDS,
      isNew: active.created.has(`${ledger} ${memberId}`),
    }));

    const ordered = ledger === "prized" ? [...rows.filter(row => row.qualified), ...rows.filter(row => !row.qualified)] : rows;

    return ordered.map((row, index) => ({ ...row, position: index + 1 }));
  };

  return { ordinary: read("ordinary"), prized: read("prized"), offspec: read("offspec") };
}

function buildSeasonAwards(rows: readonly AwardRow[], people: ReadonlyMap<string, ListedMember>): readonly SeasonAward[] {
  const nameOf = (memberId: string | null) => (memberId === null ? null : people.get(memberId) ?? null);

  return rows.map(row => {
    const result = row.result === null ? null : parseResult(row.result);
    const winnerEntry = result?.entries.find(entry => entry.memberId === row.winner_id);
    const winner = nameOf(row.winner_id);
    const winnerNames = winner === null ? null : memberNames(winner);

    const moved = result?.contested === true && winnerEntry?.before !== undefined && winnerEntry.after !== undefined
      ? addCredit(storedCredit(winnerEntry.after.num, winnerEntry.after.den), credit(-BigInt(winnerEntry.before.num), BigInt(winnerEntry.before.den)))
      : null;

    const kindOf = (): AwardKind => {
      if (row.assigned === 1) return "assigned";

      if (result?.ledger === "ordinary") return "need";

      if (result?.ledger === "prized") return "prized";

      return result?.ledger === "offspec" ? "offspec" : "free";
    };

    const kind = kindOf();

    return {
      id: row.id,
      at: row.opened_at,
      raidId: row.raid_id,
      raid: row.raid,
      raidDate: row.raid_date,
      boss: row.boss,
      itemId: row.item_id,
      itemName: row.item_name,
      quality: row.quality,
      winnerId: row.winner_id,
      winner: row.winner_id === null ? "" : winnerNames?.name ?? NO_CHARACTER,
      winnerDisplayName: winnerNames?.discord,
      winnerClass: winner?.class ?? null,
      kind,
      ledger: result?.ledger ?? null,
      group: result?.group ?? null,
      claimantCount: result?.entries.filter(entry => entry.inGroup).length ?? 0,
      change: moved === null ? null : creditText(moved),
      changeDecimal: moved === null ? null : decimal(moved),
      reason: winnerEntry?.reason ?? "",
      claimants: (result?.entries ?? []).map(entry => {
        const person = nameOf(entry.memberId);
        const names = person === null ? null : memberNames(person);

        return {
          memberId: entry.memberId,
          name: names?.name ?? NO_CHARACTER,
          displayName: names?.discord,
          claim: entry.claim,
          inGroup: entry.inGroup,
          creditBefore: entry.before === undefined ? null : creditText(storedCredit(entry.before.num, entry.before.den)),
          turnBefore: entry.before?.turn ?? null,
          reason: entry.reason,
        };
      }),
    };
  });
}

function readListedMemberRow(row: D1Row): ListedMember & { readonly rank: string; readonly left_at: string | null } {
  return {
    id: d1Text(row, "id"),
    display_name: d1Text(row, "display_name"),
    joined_at: d1Text(row, "joined_at"),
    rank: d1Text(row, "rank"),
    left_at: d1OptText(row, "left_at"),
    first_name: d1OptText(row, "first_name"),
    last_name: d1OptText(row, "last_name"),
    class: d1OptText(row, "class"),
  };
}

export class QuartermasterStore extends Context.Service<QuartermasterStore, {
  readonly canRunLoot: (actor: Actor) => Effect.Effect<boolean, D1Failed>;
  readonly currentSeason: () => Effect.Effect<Season | null, D1Failed>;
  readonly creditedRaidCounts: (before: string, memberId: string | null, visibility: CreditedRaidVisibility) => Effect.Effect<ReadonlyMap<string, number>, D1Failed>;
  readonly raidEnrollees: (cutoff: string) => Effect.Effect<readonly Enrollee[], D1Failed>;
  readonly seasonAccounts: (seasonId: number) => Effect.Effect<ReadonlyMap<Ledger, ReadonlyMap<string, LedgerRecord>>, D1Failed>;
  readonly startSeason: (actor: Actor, input: { readonly name: string; readonly seed: string; readonly now: string }) => Effect.Effect<StartSeasonOutcome, D1Failed>;
  readonly openingOrder: (seasonName?: string) => Effect.Effect<{ readonly season: string; readonly ledgers: Readonly<Record<Ledger, readonly string[]>> } | null, D1Failed>;
  readonly seasons: () => Effect.Effect<readonly SeasonRow[], D1Failed>;
  readonly pendingSeasonAwards: (now: string) => Effect.Effect<number, D1Failed>;
  readonly seasonByName: (name: string) => Effect.Effect<SeasonStatusRow | null, D1Failed>;
  readonly isPrized: (itemName: string) => Effect.Effect<boolean, D1Failed>;
  readonly ledgerStanding: (seasonId: number, ledger: Ledger, memberId: string, now: string) => Effect.Effect<Standing | null, D1Failed>;
  readonly lastAward: (itemName: string) => Effect.Effect<DropView | null, D1Failed>;
  readonly readMemberStanding: (actor: Actor, now: string, excludeHeld?: boolean) => Effect.Effect<MemberStandingRead, D1Failed>;
  readonly ledgerStandings: (seasonId: number | undefined, now: string) => Effect.Effect<LedgerStandings, D1Failed>;
  readonly addonLedgerData: (now: string, awardsLimit: number) => Effect.Effect<AddonLedgerData, D1Failed>;
  readonly prizedItemCount: () => Effect.Effect<number, D1Failed>;
  readonly memberIdByName: (name: string) => Effect.Effect<string | null, D1Failed>;
  readonly seasonBossKills: () => Effect.Effect<readonly { boss: string; kills: number }[], D1Failed>;
  readonly seasonAwardCount: () => Effect.Effect<number, D1Failed>;
  readonly seasonAwards: (filter: AwardFilter) => Effect.Effect<readonly SeasonAward[], D1Failed>;
}>()("tiger/bot/QuartermasterStore") {
  static layer(db: D1Database): Layer.Layer<QuartermasterStore> {
    const readMember = (id: string) =>
      tryD1("quartermaster.readMember", () =>
        db.prepare("SELECT rank, duties, left_at FROM members WHERE id = ?").bind(id).first<MemberRow>());

    const canRunLoot = (actor: Actor) =>
      Effect.map(readMember(actor.member_id), row =>
        row !== null && row.left_at === null && (row.rank === "gm" || (row.rank === "officer" && hasDuty(row, "loot"))));

    const currentSeason = () =>
      tryD1("quartermaster.currentSeason", () =>
        db.prepare("SELECT id, name, seed, started_at, ledger_revision FROM qm_seasons WHERE status = 'open'").first<Season>());

    const creditedRaidCounts = (before: string, memberId: string | null, visibility: CreditedRaidVisibility) =>
      tryD1("quartermaster.creditedRaidCounts", async () => {
        const viewerId = visibility.kind === "viewer" ? visibility.viewerId : null;
        const includeHeld = visibility.kind === "internal" ? 1 : 0;

        const rows = await db.prepare(`
    WITH eligible_raids AS (
      SELECT r.id, r.starts_at, r.ends_at FROM raids AS r
      WHERE (${heldRaidVisible("r.held_until")} OR ?4 = 1) AND ${creditedRaidWindowSql("r", "?2", "?2")}
    )
    SELECT a.member_id, a.raid_id, CAST(strftime('%s', r.starts_at) AS INTEGER) AS start, CAST(strftime('%s', r.ends_at) AS INTEGER) AS "end", a.minutes, a.spans, NULL AS from_minute, NULL AS to_minute
    FROM attendance AS a INNER JOIN eligible_raids AS r ON r.id = a.raid_id
    WHERE a.status IN (${CREDITED_ATTENDANCE_STATUS_SQL})
      AND (?3 IS NULL OR a.member_id = ?3)
    UNION ALL
    SELECT b.member_id, b.raid_id, CAST(strftime('%s', r.starts_at) AS INTEGER), CAST(strftime('%s', r.ends_at) AS INTEGER), NULL, NULL, b.from_minute, b.to_minute
    FROM raid_bench_marks AS b INNER JOIN eligible_raids AS r ON r.id = b.raid_id
    WHERE (?3 IS NULL OR b.member_id = ?3)
  `).bind(viewerId, before, memberId, includeHeld).all<CreditedRaidRow>();

        return buildCreditedRaidCounts(rows.results);
      });

    const raidEnrollees = (cutoff: string) =>
      tryD1("quartermaster.raidEnrollees", async () => {
        const rows = await db.prepare(`SELECT id, joined_at FROM members WHERE left_at IS NULL AND rank IN (${RAID_RANK_SQL})`).all<{ readonly id: string; readonly joined_at: string }>();
        const limit = Date.parse(cutoff);

        return rows.results.filter(row => Date.parse(row.joined_at) <= limit).map(row => ({ memberId: row.id, joinedAt: row.joined_at }));
      });

    const seasonAccounts = (seasonId: number) =>
      tryD1("quartermaster.seasonAccounts", async () => {
        const rows = await db.prepare("SELECT ledger, member_id, credit_num, credit_den, turn FROM qm_accounts WHERE season_id = ?").bind(seasonId)
          .all<SeasonAccountRow>();

        return buildSeasonAccounts(rows.results);
      });

    const pendingSeasonAwards = (now: string) =>
      Effect.gen(function* () {
        const open = yield* currentSeason();

        if (open === null) return 0;

        const row = yield* tryD1("quartermaster.pendingSeasonAwards", () =>
          db.prepare(`SELECT ${PENDING_AWARDS_SQL} AS n`).bind(open.id, now).first<{ readonly n: number }>());

        return row?.n ?? 0;
      });

    const loadActiveLedgers = (seasonId: number, status: string, now: string) =>
      Effect.map(
        Effect.all([
          tryD1("quartermaster.loadActiveLedgers.members", () =>
            db.prepare(`${LISTED_MEMBERS_SQL} WHERE m.left_at IS NULL AND m.rank IN (${RAID_RANK_SQL})`).all<ListedMember>()),
          seasonAccounts(seasonId),
        ], { concurrency: "unbounded" }),
        ([memberRows, accounts]) => buildActiveLedgers(memberRows.results, accounts, status, now),
      );

    const addAccounts = (rows: D1PreparedStatement[], ledger: Ledger, order: readonly string[], name: string) => {
      for (const [index, memberId] of order.entries()) rows.push(db.prepare("INSERT INTO qm_accounts (season_id, ledger, member_id, turn) SELECT id, ?, ?, ? FROM qm_seasons WHERE name = ? AND status = 'open' AND opening_order IS NULL").bind(ledger, memberId, index + 1, name));
    };

    const saveOpening = (orders: ReadonlyMap<Ledger, readonly string[]>, name: string) =>
      db.prepare("UPDATE qm_seasons SET opening_order = ? WHERE name = ? AND status = 'open' AND opening_order IS NULL").bind(openingOrderText(orders), name);

    const drawFirstSeason = (actor: Actor, input: { readonly name: string; readonly seed: string; readonly now: string }) =>
      Effect.gen(function* () {
        const caller = yield* readMember(actor.member_id);

        if (caller?.rank !== "gm") return { outcome: "not_gm" as const };

        const roster = yield* tryD1("quartermaster.drawFirstSeason.roster", () =>
          db.prepare(`SELECT id FROM members WHERE left_at IS NULL AND rank IN (${RAID_RANK_SQL}) ORDER BY id`).all<{ readonly id: string }>());

        const orders = new Map<Ledger, readonly string[]>();
        const memberIds = roster.results.map(row => row.id);

        const statements = yield* tryD1("quartermaster.drawFirstSeason.prepare", async () => {
          const built: D1PreparedStatement[] = [
            db.prepare("INSERT INTO qm_seasons (name, status, seed, started_by, started_at) SELECT ?, 'open', ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM qm_seasons WHERE status = 'open')").bind(input.name, input.seed, actor.member_id, input.now),
            db.prepare("UPDATE raids SET season_id = (SELECT id FROM qm_seasons WHERE name = ? AND status = 'open' AND opening_order IS NULL) WHERE season_id IS NULL AND EXISTS (SELECT 1 FROM qm_seasons WHERE name = ? AND status = 'open' AND opening_order IS NULL)").bind(input.name, input.name),
          ];

          for (const ledger of LEDGERS) {
            const order = await drawOrder(input.seed, ledger, memberIds);

            orders.set(ledger, order);

            addAccounts(built, ledger, order, input.name);
          }

          built.push(saveOpening(orders, input.name));

          return built;
        });

        const batch = db.batch;

        if (batch === undefined) {
          return yield* Effect.fail(storeFailure("quartermaster.drawFirstSeason", "batch_required", "D1 batch is required for the season draw"));
        }

        const [opened] = yield* tryD1("quartermaster.drawFirstSeason.batch", () => batch.call(db, statements));

        if (opened?.meta.changes !== 1) return { outcome: "already_open" as const };
        const season = yield* currentSeason();

        if (season === null) {
          return yield* Effect.fail(storeFailure("quartermaster.drawFirstSeason", "season_not_saved", "The season was not saved"));
        }

        return { outcome: "ok" as const, value: { season, orders, from: null } };
      });

    return Layer.succeed(QuartermasterStore, QuartermasterStore.of({
      canRunLoot,
      currentSeason,
      creditedRaidCounts,
      raidEnrollees,
      seasonAccounts,
      startSeason: (actor, input) => Effect.gen(function* () {
        const open = yield* currentSeason();

        if (open === null) return yield* drawFirstSeason(actor, input);

        if (!(yield* canRunLoot(actor))) return { outcome: "not_authorized" as const };
        const name = input.name.trim();

        if (open.name === name) return { outcome: "already_open" as const };

        const existing = yield* tryD1("quartermaster.startSeason.checkName", () =>
          db.prepare("SELECT 1 AS ok FROM qm_seasons WHERE name = ?").bind(name).first());

        if (existing !== null) return { outcome: "name_taken" as const };

        if ((yield* pendingSeasonAwards(input.now)) > 0) return { outcome: "waiting" as const };
        const closing = yield* seasonAccounts(open.id);
        const inherited = new Map<Ledger, readonly string[]>(LEDGERS.map(ledger => [ledger, inheritedOrder(closing.get(ledger) ?? new Map())]));
        const waiting = new Map<Ledger, ReadonlyMap<string, LedgerRecord>>(LEDGERS.map(ledger => [ledger, new Map((inherited.get(ledger) ?? []).map((memberId, index) => [memberId, { credit: ZERO, turn: index + 1 }]))]));
        const enrollees = yield* raidEnrollees(input.now);
        const joined = withNewMembers(waiting, LEDGERS, enrollees, ZERO).added;
        const orders = new Map<Ledger, readonly string[]>(LEDGERS.map(ledger => [ledger, [...inherited.get(ledger) ?? [], ...joined.filter(record => record.ledger === ledger).map(record => record.memberId)]]));

        const added = yield* tryD1("quartermaster.startSeason.prepare", async () => {
          const statements = [
            db.prepare(`UPDATE qm_seasons SET status = 'closed' WHERE id = ?1 AND status = 'open' AND ledger_revision = ?3 AND ${PENDING_AWARDS_SQL} = 0`).bind(open.id, input.now, open.ledger_revision),
            db.prepare("INSERT INTO qm_seasons (name, status, seed, started_by, started_at) SELECT ?, 'open', ?, ?, ? WHERE changes() = 1").bind(name, open.seed, actor.member_id, input.now),
          ];

          for (const [ledger, order] of orders) addAccounts(statements, ledger, order, name);

          statements.push(db.prepare("UPDATE raids SET season_id = (SELECT id FROM qm_seasons WHERE name = ? AND status = 'open') WHERE season_id = ? AND julianday(starts_at) > julianday(?) AND EXISTS (SELECT 1 FROM qm_seasons WHERE name = ? AND status = 'open' AND opening_order IS NULL)").bind(name, open.id, input.now, name));
          statements.push(saveOpening(orders, name));

          return statements;
        });

        const batch = db.batch;

        if (batch === undefined) {
          return yield* Effect.fail(storeFailure("quartermaster.startSeason", "batch_required", "D1 batch is required for the season change"));
        }

        const [closed] = yield* tryD1("quartermaster.startSeason.batch", () => batch.call(db, added));
        const season = yield* currentSeason();

        if (season?.id === open.id) return { outcome: "waiting" as const };

        if (closed?.meta.changes !== 1 || season === null || season.name !== name) return { outcome: "already_open" as const };

        return { outcome: "ok" as const, value: { season, orders, from: open.name } };
      }),
      openingOrder: seasonName => tryD1("quartermaster.openingOrder", async () => {
        const row = seasonName === undefined
          ? await db.prepare("SELECT name, opening_order FROM qm_seasons WHERE status = 'open'").first<{ readonly name: string; readonly opening_order: string | null }>()
          : await db.prepare("SELECT name, opening_order FROM qm_seasons WHERE name = ?").bind(seasonName).first<{ readonly name: string; readonly opening_order: string | null }>();

        if (row?.opening_order === null || row === null) return null;
        const parsed = decodeOpeningOrder(JSON.parse(row.opening_order));

        if (Option.isNone(parsed)) return null;
        const names = new Map((await db.prepare("SELECT id, display_name FROM members WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify([...new Set(Object.values(parsed.value).flat())])).all<{ readonly id: string; readonly display_name: string }>()).results.map(member => [member.id, member.display_name]));

        const named = (ids: readonly string[]) => ids.map(id => names.get(id) ?? id);

        return { season: row.name, ledgers: { ordinary: named(parsed.value.ordinary), prized: named(parsed.value.prized), offspec: named(parsed.value.offspec) } };
      }),
      seasons: () => tryD1("quartermaster.seasons", async () =>
        (await db.prepare("SELECT id, name, status FROM qm_seasons ORDER BY id").all<SeasonRow>()).results),
      pendingSeasonAwards,
      seasonByName: name => tryD1("quartermaster.seasonByName", () =>
        db.prepare("SELECT id, status FROM qm_seasons WHERE name = ?").bind(name.trim()).first<SeasonStatusRow>()),
      isPrized: itemName => Effect.gen(function* () {
        const trimmed = itemName.trim();

        if (trimmed === "") return false;

        const [list, rows] = yield* Effect.all([
          readPrizedList(db, "quartermaster.isPrized.list"),
          tryD1("quartermaster.isPrized", async () =>
            (await db.prepare("SELECT item_id, name, quality FROM qm_items WHERE name = ?").bind(trimmed).all<{ readonly item_id: number | null; readonly name: string; readonly quality: number | null }>()).results),
        ], { concurrency: "unbounded" });

        if (rows.length === 0) return isPrizedItem(list, { itemId: null, itemName: trimmed, quality: null });

        return rows.some(row => isPrizedItem(list, { itemId: row.item_id, itemName: row.name, quality: row.quality }));
      }),
      ledgerStanding: (seasonId, ledger, memberId, now) =>
        Effect.map(loadActiveLedgers(seasonId, "open", now), active => standingFromLedger(active, ledger, memberId)),
      lastAward: itemName => Effect.gen(function* () {
        const row = yield* tryD1("quartermaster.lastAward", () =>
          db.prepare(`SELECT ${DROP_COLUMNS} FROM qm_drops WHERE item_name = ? COLLATE NOCASE AND state IN ('delivered', 'unallocated') ORDER BY closed_at DESC, id DESC LIMIT 1`).bind(itemName.trim()).first<DropRow>());

        if (row === null) return null;
        const drop = toDrop(row);

        const raid = yield* tryD1("quartermaster.lastAward.raid", () =>
          db.prepare("SELECT CASE WHEN title <> '' THEN title ELSE instance END AS title FROM raids WHERE id = ?").bind(drop.raid_id).first<{ readonly title: string }>());

        return { drop, raidTitle: raid?.title ?? "Raid" };
      }),
      readMemberStanding: (actor, now, excludeHeld = false) => Effect.gen(function* () {
        if (actor.member_id.trim().length === 0) {
          return yield* Effect.fail(storeFailure("quartermaster.readMemberStanding", "invalid_actor", "actor must be identified"));
        }

        if (!Number.isFinite(Date.parse(now))) {
          return yield* Effect.fail(storeFailure("quartermaster.readMemberStanding", "invalid_now", "now must be an ISO timestamp"));
        }

        const rows = yield* tryD1("quartermaster.readMemberStanding", () => db.prepare(`
    WITH caller AS (
      SELECT 1 AS ok
      FROM members
      WHERE id = ? AND left_at IS NULL
    ),
    open_season AS (
      SELECT s.id, s.name, s.seed, s.started_at, s.ledger_revision
      FROM caller
      CROSS JOIN qm_seasons AS s
      WHERE s.status = 'open'
    ),
    eligible_raids AS (
      SELECT r.id, CAST(strftime('%s', r.starts_at) AS INTEGER) AS start, CAST(strftime('%s', r.ends_at) AS INTEGER) AS "end"
      FROM open_season
      CROSS JOIN raids AS r
      WHERE (${heldRaidVisible("r.held_until")}) AND (? = 0 OR r.held_until IS NULL)
        AND ${creditedRaidWindowSql("r", "?", "?")}
    ),
    entries AS (
      SELECT
        'season' AS kind,
        s.id AS season_id,
        s.name AS season_name,
        s.seed AS season_seed,
        s.started_at AS season_started_at,
        s.ledger_revision AS season_ledger_revision,
        NULL AS member_id,
        NULL AS joined_at,
        NULL AS ledger,
        NULL AS credit_num,
        NULL AS credit_den,
        NULL AS turn,
        NULL AS raid_id,
        NULL AS raid_start,
        NULL AS raid_end,
        NULL AS minutes,
        NULL AS spans,
        NULL AS from_minute,
        NULL AS to_minute
      FROM open_season AS s
      UNION ALL
      SELECT
        'roster' AS kind,
        NULL, NULL, NULL, NULL, NULL,
        m.id,
        m.joined_at,
        NULL, NULL, NULL, NULL,
        NULL, NULL, NULL, NULL, NULL, NULL, NULL
      FROM open_season
      CROSS JOIN members AS m
      WHERE m.left_at IS NULL
        AND m.rank IN (${RAID_RANK_SQL})
      UNION ALL
      SELECT
        'account' AS kind,
        NULL, NULL, NULL, NULL, NULL,
        a.member_id,
        NULL,
        a.ledger,
        a.credit_num,
        a.credit_den,
        a.turn,
        NULL, NULL, NULL, NULL, NULL, NULL, NULL
      FROM open_season AS s
      INNER JOIN qm_accounts AS a ON a.season_id = s.id
      UNION ALL
      SELECT
        'attendance' AS kind,
        NULL, NULL, NULL, NULL, NULL,
        a.member_id,
        NULL,
        NULL, NULL, NULL, NULL,
        a.raid_id,
        r.start,
        r."end",
        a.minutes,
        a.spans,
        NULL, NULL
      FROM open_season
      CROSS JOIN attendance AS a
      INNER JOIN eligible_raids AS r ON r.id = a.raid_id
      WHERE a.status IN (${CREDITED_ATTENDANCE_STATUS_SQL})
        AND a.member_id = ?
      UNION ALL
      SELECT
        'bench' AS kind,
        NULL, NULL, NULL, NULL, NULL,
        b.member_id,
        NULL,
        NULL, NULL, NULL, NULL,
        b.raid_id,
        r.start,
        r."end",
        NULL, NULL,
        b.from_minute,
        b.to_minute
      FROM open_season
      CROSS JOIN raid_bench_marks AS b
      INNER JOIN eligible_raids AS r ON r.id = b.raid_id
      WHERE b.member_id = ?
    )
    SELECT caller.ok AS authorized, e.*
    FROM caller
    LEFT JOIN entries AS e ON 1 = 1
  `).bind(actor.member_id, actor.member_id, excludeHeld ? 1 : 0, now, now, actor.member_id, actor.member_id).all<typeof guardedMemberStandingRow.Encoded>());

        const decoded = decodeStandingRows(actor.member_id, rows.results, now);

        if (!decoded.ok) {
          return yield* Effect.fail(storeFailure("quartermaster.readMemberStanding", "invalid_standing_row", decoded.reason));
        }

        return decoded.read;
      }),
      ledgerStandings: (seasonId, now) => Effect.gen(function* () {
        const season = yield* tryD1("quartermaster.ledgerStandings.season", () =>
          db.prepare(seasonId === undefined ? "SELECT id, status FROM qm_seasons WHERE status = 'open'" : "SELECT id, status FROM qm_seasons WHERE id = ?")
            .bind(...seasonId === undefined ? [] : [seasonId]).first<{ readonly id: number; readonly status: string }>());

        if (season === null) return NO_STANDINGS;
        const active = yield* loadActiveLedgers(season.id, season.status, now);
        const counts = yield* creditedRaidCounts(now, null, { kind: "published" });

        const winsRows = yield* tryD1("quartermaster.ledgerStandings.wins", () => db.prepare(`
    SELECT json_extract(d.result, '$.ledger') AS ledger, d.winner_id AS member_id, COUNT(*) AS n
    FROM qm_drops AS d INNER JOIN raids AS r ON r.id = d.raid_id AND r.held_until IS NULL AND r.is_optional = 0
    WHERE d.season_id = ? AND d.state = 'delivered' AND json_extract(d.result, '$.contested') = 1 AND d.winner_id IS NOT NULL
    GROUP BY 1, 2
  `).bind(season.id).all<{ readonly ledger: string; readonly member_id: string; readonly n: number }>());

        const wins = new Map(winsRows.results.map(row => [`${row.ledger} ${row.member_id}`, row.n]));

        return buildStandings(active, counts, wins);
      }),
      addonLedgerData: (now, awardsLimit) => Effect.gen(function* () {
        const limit = Math.max(0, Math.floor(awardsLimit));

        if (db.batch !== undefined) {
          const [seasonRes, membersRes, accountsRes, creditedRes, winsRes, awardsRes, totalRes, killsRes] = yield* runCheckedD1BatchWith(
            db,
            "quartermaster.addonLedgerData",
            () => [
              db.prepare("SELECT id, name, seed, started_at, ledger_revision FROM qm_seasons WHERE status = 'open'"),
              db.prepare(`
                SELECT m.id, m.display_name, m.joined_at, m.rank, m.left_at, c.first_name, c.last_name, c.class
                FROM members AS m
                LEFT JOIN characters AS c ON c.member_id = m.id AND c.is_main = 1 AND c.archived_at IS NULL
              `),
              db.prepare("SELECT ledger, member_id, credit_num, credit_den, turn FROM qm_accounts WHERE season_id = (SELECT id FROM qm_seasons WHERE status = 'open')"),
              db.prepare(`
                WITH eligible_raids AS (
                  SELECT r.id, r.starts_at, r.ends_at FROM raids AS r
                  WHERE r.held_until IS NULL AND ${creditedRaidWindowSql("r", "?1", "?1")}
                )
                SELECT a.member_id, a.raid_id, CAST(strftime('%s', r.starts_at) AS INTEGER) AS start, CAST(strftime('%s', r.ends_at) AS INTEGER) AS "end", a.minutes, a.spans, NULL AS from_minute, NULL AS to_minute
                FROM attendance AS a INNER JOIN eligible_raids AS r ON r.id = a.raid_id
                WHERE a.status IN (${CREDITED_ATTENDANCE_STATUS_SQL})
                UNION ALL
                SELECT b.member_id, b.raid_id, CAST(strftime('%s', r.starts_at) AS INTEGER), CAST(strftime('%s', r.ends_at) AS INTEGER), NULL, NULL, b.from_minute, b.to_minute
                FROM raid_bench_marks AS b INNER JOIN eligible_raids AS r ON r.id = b.raid_id
              `).bind(now),
              db.prepare(`
                SELECT json_extract(d.result, '$.ledger') AS ledger, d.winner_id AS member_id, COUNT(*) AS n
                FROM qm_drops AS d INNER JOIN raids AS r ON r.id = d.raid_id AND r.held_until IS NULL AND r.is_optional = 0
                WHERE d.season_id = (SELECT id FROM qm_seasons WHERE status = 'open') AND d.state = 'delivered' AND json_extract(d.result, '$.contested') = 1 AND d.winner_id IS NOT NULL
                GROUP BY 1, 2
              `),
              db.prepare(`
                SELECT d.id, d.opened_at, d.raid_id, CASE WHEN r.title <> '' THEN r.title ELSE r.instance END AS raid, r.starts_at AS raid_date, d.boss, d.item_id, d.item_name,
                  (SELECT i.quality FROM qm_items AS i WHERE i.item_id = d.item_id) AS quality, d.winner_id, d.result,
                  EXISTS (SELECT 1 FROM addon_awards AS a WHERE a.drop_id = d.id AND a.kind = 'assigned') AS assigned
                FROM qm_drops AS d
                INNER JOIN raids AS r ON r.id = d.raid_id AND r.held_until IS NULL AND r.is_optional = 0
                WHERE d.state = 'delivered' AND d.season_id = (SELECT id FROM qm_seasons WHERE status = 'open')
                ORDER BY d.opened_at DESC, d.id DESC
                LIMIT ?
              `).bind(limit),
              db.prepare(`
                SELECT COUNT(*) AS n
                FROM qm_drops AS d
                INNER JOIN raids AS r ON r.id = d.raid_id AND r.held_until IS NULL AND r.is_optional = 0
                WHERE d.state = 'delivered' AND d.season_id = (SELECT id FROM qm_seasons WHERE status = 'open')
              `),
              db.prepare(`
                SELECT b.boss, COUNT(DISTINCT r.id) AS kills FROM raid_bosses b
                JOIN raids r ON r.id = b.raid_id
                JOIN addon_raid_settlements s ON s.raid_id = r.id AND s.state = 'settled'
                JOIN qm_seasons q ON q.status = 'open' AND r.season_id = q.id
                WHERE b.status = 'killed' AND r.held_until IS NULL AND r.is_optional = 0 AND r.status <> 'cancelled'
                GROUP BY b.boss COLLATE NOCASE ORDER BY b.boss
              `),
            ],
          );

          return yield* tryD1Sync("quartermaster.addonLedgerData", () => {
            const seasonRow = d1BatchRows(seasonRes)[0];

            const season: Season | null = seasonRow === undefined ? null : {
              id: d1Num(seasonRow, "id"),
              name: d1Text(seasonRow, "name"),
              seed: d1Text(seasonRow, "seed"),
              started_at: d1Text(seasonRow, "started_at"),
              ledger_revision: d1Num(seasonRow, "ledger_revision"),
            };

            if (season === null) return EMPTY_LEDGER_DATA;

            const allMembers = d1BatchRows(membersRes).map(readListedMemberRow);
            const activeMemberIds = new Set<string>();
            const raidMembers: ListedMember[] = [];
            const people = new Map<string, ListedMember>();

            for (const person of allMembers) {
              people.set(person.id, person);

              if (person.left_at === null) {
                activeMemberIds.add(person.id);

                if (RAID_RANKS.has(person.rank)) raidMembers.push(person);
              }
            }

            const accounts = buildSeasonAccounts(d1BatchRows(accountsRes).map(row => ({
              ledger: d1Text(row, "ledger"),
              member_id: d1Text(row, "member_id"),
              credit_num: d1Text(row, "credit_num"),
              credit_den: d1Text(row, "credit_den"),
              turn: d1Num(row, "turn"),
            })));

            const creditedCounts = buildCreditedRaidCounts(d1BatchRows(creditedRes).map(row => ({
              member_id: d1Text(row, "member_id"),
              raid_id: d1Num(row, "raid_id"),
              start: d1Num(row, "start"),
              end: d1Num(row, "end"),
              minutes: d1OptNum(row, "minutes"),
              spans: d1OptText(row, "spans"),
              from_minute: d1OptNum(row, "from_minute"),
              to_minute: d1OptNum(row, "to_minute"),
            })));

            const wins = new Map<string, number>();

            for (const row of d1BatchRows(winsRes)) {
              const ledger = d1OptText(row, "ledger");

              if (ledger !== null) wins.set(`${ledger} ${d1Text(row, "member_id")}`, d1Num(row, "n"));
            }

            const active = buildActiveLedgers(raidMembers, accounts, "open", now);
            const standings = buildStandings(active, creditedCounts, wins);

            const awardRows: AwardRow[] = d1BatchRows(awardsRes).map(row => ({
              id: d1Num(row, "id"),
              opened_at: d1Text(row, "opened_at"),
              raid_id: d1Num(row, "raid_id"),
              raid: d1Text(row, "raid"),
              raid_date: d1Text(row, "raid_date"),
              boss: d1Text(row, "boss"),
              item_id: d1OptNum(row, "item_id"),
              item_name: d1Text(row, "item_name"),
              quality: d1OptNum(row, "quality"),
              winner_id: d1OptText(row, "winner_id"),
              result: d1OptText(row, "result"),
              assigned: d1Num(row, "assigned"),
            }));

            const totalRow = d1BatchRows(totalRes)[0];
            const awardsTotal = totalRow === undefined ? 0 : d1Num(totalRow, "n");

            const bossKills = d1BatchRows(killsRes).map(row => ({
              boss: d1Text(row, "boss"),
              kills: d1Num(row, "kills"),
            }));

            return { season, standings, awards: buildSeasonAwards(awardRows, people), awardsTotal, bossKills, creditedCounts, activeMemberIds };
          });
        }

        const season = yield* currentSeason();

        if (season === null) return EMPTY_LEDGER_DATA;

        const [active, creditedCounts, winsRows, awardRows, totalRow, peopleRows, killsRows] = yield* Effect.all([
          loadActiveLedgers(season.id, "open", now),
          creditedRaidCounts(now, null, { kind: "published" }),
          tryD1("quartermaster.addonLedgerData.wins", () => db.prepare(`
            SELECT json_extract(d.result, '$.ledger') AS ledger, d.winner_id AS member_id, COUNT(*) AS n
            FROM qm_drops AS d INNER JOIN raids AS r ON r.id = d.raid_id AND r.held_until IS NULL AND r.is_optional = 0
            WHERE d.season_id = ? AND d.state = 'delivered' AND json_extract(d.result, '$.contested') = 1 AND d.winner_id IS NOT NULL
            GROUP BY 1, 2
          `).bind(season.id).all<{ readonly ledger: string; readonly member_id: string; readonly n: number }>()),
          tryD1("quartermaster.addonLedgerData.awards", () => db.prepare(`
            SELECT d.id, d.opened_at, d.raid_id, CASE WHEN r.title <> '' THEN r.title ELSE r.instance END AS raid, r.starts_at AS raid_date, d.boss, d.item_id, d.item_name,
              (SELECT i.quality FROM qm_items AS i WHERE i.item_id = d.item_id) AS quality, d.winner_id, d.result,
              EXISTS (SELECT 1 FROM addon_awards AS a WHERE a.drop_id = d.id AND a.kind = 'assigned') AS assigned
            ${SEASON_AWARDS_FROM}
            ORDER BY d.opened_at DESC, d.id DESC
            LIMIT ?5
          `).bind(season.id, null, null, null, limit).all<AwardRow>()),
          tryD1("quartermaster.addonLedgerData.count", () =>
            db.prepare(`SELECT COUNT(*) AS n ${SEASON_AWARDS_FROM}`).bind(season.id, null, null, null).first<{ readonly n: number }>()),
          tryD1("quartermaster.addonLedgerData.members", () =>
            db.prepare("SELECT m.id, m.display_name, m.joined_at, m.left_at, c.first_name, c.last_name, c.class FROM members AS m LEFT JOIN characters AS c ON c.member_id = m.id AND c.is_main = 1 AND c.archived_at IS NULL")
              .all<ListedMember & { readonly left_at: string | null }>()),
          tryD1("quartermaster.addonLedgerData.kills", () => db.prepare(`
            SELECT b.boss, COUNT(DISTINCT r.id) AS kills FROM raid_bosses b
            JOIN raids r ON r.id = b.raid_id
            JOIN addon_raid_settlements s ON s.raid_id = r.id AND s.state = 'settled'
            JOIN qm_seasons q ON q.status = 'open' AND r.season_id = q.id
            WHERE b.status = 'killed' AND r.held_until IS NULL AND r.is_optional = 0 AND r.status <> 'cancelled'
            GROUP BY b.boss COLLATE NOCASE ORDER BY b.boss
          `).all<{ readonly boss: string; readonly kills: number }>()),
        ], { concurrency: "unbounded" });

        const wins = new Map(winsRows.results.map(row => [`${row.ledger} ${row.member_id}`, row.n]));
        const people = new Map(peopleRows.results.map(row => [row.id, row]));
        const activeMemberIds = new Set<string>();

        for (const row of peopleRows.results) {
          if (row.left_at === null) activeMemberIds.add(row.id);
        }

        return {
          season,
          standings: buildStandings(active, creditedCounts, wins),
          awards: buildSeasonAwards(awardRows.results, people),
          awardsTotal: totalRow?.n ?? 0,
          bossKills: killsRows.results,
          creditedCounts,
          activeMemberIds,
        };
      }),
      prizedItemCount: () => tryD1("quartermaster.prizedItemCount", async () =>
        (await db.prepare("SELECT COUNT(*) AS n FROM qm_items WHERE status = 'prized'").first<{ readonly n: number }>())?.n ?? 0),
      memberIdByName: name => tryD1("quartermaster.memberIdByName", async () => {
        const asked = name.trim().toLowerCase();

        if (asked === NO_CHARACTER) return null;

        const people = (await db.prepare(`${LISTED_MEMBERS_SQL} WHERE m.left_at IS NULL OR m.id = ?`).bind(name).all<ListedMember>()).results;

        if (people.some(row => row.id === name)) return name;

        const matches = people.filter(row => {
          const linked = linkedMainName(row);

          return (linked !== null && linked.toLowerCase() === asked) || row.display_name.toLowerCase() === asked;
        });

        return matches.length === 1 ? matches[0]?.id ?? null : null;
      }),
      seasonBossKills: () => tryD1("quartermaster.seasonBossKills", async () =>
        (await db.prepare(`SELECT b.boss, COUNT(DISTINCT r.id) AS kills FROM raid_bosses b
          JOIN raids r ON r.id = b.raid_id
          JOIN addon_raid_settlements s ON s.raid_id = r.id AND s.state = 'settled'
          JOIN qm_seasons q ON q.status = 'open' AND r.season_id = q.id
          WHERE b.status = 'killed' AND r.held_until IS NULL AND r.is_optional = 0 AND r.status <> 'cancelled'
          GROUP BY b.boss COLLATE NOCASE ORDER BY b.boss`).all<{ boss: string; kills: number }>()).results),
      seasonAwardCount: () => Effect.gen(function* () {
        const season = yield* currentSeason();

        if (season === null) return 0;

        const row = yield* tryD1("quartermaster.seasonAwardCount", () =>
          db.prepare(`SELECT COUNT(*) AS n ${SEASON_AWARDS_FROM}`).bind(season.id, null, null, null).first<{ readonly n: number }>());

        return row?.n ?? 0;
      }),
      seasonAwards: filter => Effect.gen(function* () {
        const season = filter.seasonId ?? (yield* currentSeason())?.id;

        if (season === undefined) return [];

        const rows = yield* tryD1("quartermaster.seasonAwards", () => db.prepare(`
    SELECT d.id, d.opened_at, d.raid_id, CASE WHEN r.title <> '' THEN r.title ELSE r.instance END AS raid, r.starts_at AS raid_date, d.boss, d.item_id, d.item_name,
      (SELECT i.quality FROM qm_items AS i WHERE i.item_id = d.item_id) AS quality, d.winner_id, d.result,
      EXISTS (SELECT 1 FROM addon_awards AS a WHERE a.drop_id = d.id AND a.kind = 'assigned') AS assigned
    ${SEASON_AWARDS_FROM}
    ORDER BY d.opened_at DESC, d.id DESC
    LIMIT ?5
  `).bind(season, filter.memberId ?? null, filter.itemId ?? null, filter.itemName?.trim() || null, Math.max(0, Math.floor(filter.limit))).all<AwardRow>());

        const peopleRows = yield* tryD1("quartermaster.seasonAwards.members", () =>
          db.prepare(LISTED_MEMBERS_SQL).all<ListedMember>());

        const people = new Map(peopleRows.results.map(row => [row.id, row]));

        return buildSeasonAwards(rows.results, people);
      }),
    }));
  }
}
