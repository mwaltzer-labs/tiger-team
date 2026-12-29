import { isSeatRole, type SeatRole } from "@tiger/core/seat-board";
import { RAID_RANKS, RAID_RANK_SQL } from "./raid-ranks.ts";
import { validTimeZone } from "./time-zone.ts";
import { foldName, plainName } from "@tiger/core/name-fold";
import { Temporal } from "@js-temporal/polyfill";
import { crewOfRaidTitle } from "@tiger/core/crews";
import type { D1Database, D1PreparedStatement, D1Result, D1Value } from "@tiger/core/d1-types";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import { nonNegativeInt, positiveInt, strictFields } from "@tiger/core/schema";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { servingOfficerSql } from "./membership-store.ts";
import { D1Failed, tryD1 } from "./d1.ts";
import { guildLocalDateOrPrefix } from "./guild-date.ts";
import type { Actor } from "./jobs-store.ts";

const SIGNUP_STATES = ["in", "out", "late", "tentative", "reserve"] as const;

const ATTENDANCE_STATUSES = ["present", "late", "left_early", "no_show", "reserve_unused", "excused"] as const;

export const RAID_GROUPS = 8;

export const GROUP_SIZE = 5;

export type SetSignupGroupsOutcome =
  | { readonly outcome: "saved"; readonly updated: number }
  | { readonly outcome: "unchanged"; readonly updated: 0 }
  | { readonly outcome: "overflow"; readonly group: number; readonly count: number; readonly limit: number }
  | { readonly outcome: "stale" };

const decodeSignupGroupCheckRow = Schema.decodeUnknownSync(Schema.Struct({
  raid_ok: Schema.Finite,
  eligible_ok: Schema.Finite,
  overflow_group: Schema.NullOr(Schema.Finite),
  overflow_count: Schema.NullOr(Schema.Finite),
}));

export const ROSTER_PROPOSAL_CARD_JOB_PREFIX = "raid-command:roster-proposal:";

export const MAX_MEMBER_ATTENDANCE_LIMIT = 30;

export type RaidRole = SeatRole;

export type SignupState = typeof SIGNUP_STATES[number];

export type AttendanceStatus = typeof ATTENDANCE_STATUSES[number];

export type RaidStatus = "planned" | "live" | "done" | "cancelled";

export interface RaidCommandRecord {
  readonly id: number;
  readonly starts_at: string;
  readonly ends_at: string;
  readonly instance: string;
  readonly title: string;
  readonly size: number;
  readonly is_optional: number;
  readonly status: RaidStatus;
  readonly discord_msg: string | null;
  readonly discord_thread: string | null;
  readonly roster_discord_message: string | null;
  readonly cancel_reason: string | null;
  readonly cancelled_by: string | null;
  readonly cancelled_at: string | null;
  readonly event_id?: string | null | undefined;
  readonly signup_closes_at?: string | null | undefined;
}

export interface RaidRosterMember {
  readonly member_id: string;
  readonly display_name: string;
  readonly character_id: number;
  readonly character_name: string;
  readonly role: RaidRole;
  readonly state: SignupState;
  readonly seat_kind: "main" | "reserve" | "unselected";
  readonly absent: boolean;
  readonly updated_at: string;
}

export interface RaidSeatTarget {
  readonly role: RaidRole;
  readonly raid_seats: number;
  readonly reserve_seats: number;
}

export interface RaidRosterRecord {
  readonly raid: RaidCommandRecord;
  readonly members: readonly RaidRosterMember[];
  readonly targets: readonly RaidSeatTarget[];
  readonly gaps: Readonly<Record<RaidRole, number>>;
}

export interface RaidDefaultCandidate {
  readonly member_id: string;
  readonly display_name: string;
  readonly character_id: number;
  readonly character_name: string;
  readonly role: RaidRole;
  readonly seat_kind: "main" | "reserve";
}

export interface RaidProposalMember {
  readonly member_id: string;
  readonly display_name: string;
  readonly character_id: number;
  readonly character_name: string;
  readonly role: RaidRole;
  readonly seat_kind: "main" | "reserve";
  readonly seat_order: number;
  readonly raid_group?: number | null;
  readonly source: "signup" | "default";
}

export interface RaidRosterProposal {
  readonly named: boolean;
  readonly id: string;
  readonly raid_id: number;
  readonly created_by: string;
  readonly status: "draft" | "confirmed" | "superseded";
  readonly expires_at: string;
  readonly created_at: string;
  readonly confirmed_by: string | null;
  readonly confirmed_at: string | null;
  readonly discord_message: string | null;
  readonly members: readonly RaidProposalMember[];
}

export interface CreateRaidInput {
  readonly title: string;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly instance: string;
  readonly size: number;
  readonly isOptional: boolean;
  readonly now: string;
}

export type CreateRaidOutcome =
  | { readonly kind: "created"; readonly raid: RaidCommandRecord }
  | { readonly kind: "not_authorized" }
  | { readonly kind: "duplicate"; readonly raid: RaidCommandRecord | null }
  | { readonly kind: "invalid" };

export interface LegacySignupReceiptWrite {
  readonly operationId: string;
  readonly digest: string;
}

export interface SignupInput {
  readonly raidId: number;
  readonly characterId: number;
  readonly role: RaidRole;
  readonly state: Extract<SignupState, "in" | "reserve">;
  readonly now: string;
  readonly cutoffAt: string;
  readonly receipt?: LegacySignupReceiptWrite | undefined;
}

export type SignupOutcome =
  | "signed"
  | "withdrawn"
  | "not_authorized"
  | "no_character"
  | "role_mismatch"
  | "raid_missing"
  | "cancelled"
  | "past"
  | "closed"
  | "not_eligible";

export function seatNameLookup<T extends { readonly character_name: string }>(members: readonly T[]) {
  const byName = new Map<string, T[]>();

  for (const member of members) {
    const key = foldName(member.character_name);
    const list = byName.get(key);

    if (list === undefined) byName.set(key, [member]);
    else list.push(member);
  }

  return (name: string): readonly T[] => {
    const matches = byName.get(foldName(name)) ?? [];

    if (matches.length <= 1) return matches;
    const exactName = (value: string) => plainName(value).toLowerCase().replace(/\s+/gu, " ");
    const wanted = exactName(name);
    const exact = matches.filter(member => exactName(member.character_name) === wanted);

    return exact.length > 0 ? exact : matches;
  };
}

export interface NamedSeatInput {
  readonly character: string;
  readonly seat?: "main" | "reserve";
  readonly role?: RaidRole;
  readonly group?: number | null;
}

export type DraftSeatTuple = readonly [
  memberId: string,
  characterId: number,
  seatKind: "main" | "reserve",
  role: RaidRole,
  raidGroup: number | null,
  seatOrder: number,
];

export interface ExpectedDraftSnapshot {
  readonly id: string;
  readonly seats: readonly DraftSeatTuple[];
}

export interface BuildRosterInput {
  readonly proposalId: string;
  readonly raidId: number;
  readonly localDate: string;
  readonly now: string;
  readonly expiresAt: string;
  readonly seats?: readonly NamedSeatInput[];
  readonly editing?: RaidRosterProposal;
  readonly expectedDraft?: ExpectedDraftSnapshot | null;
  readonly cardChannelId?: string;
}

export type BuildRosterOutcome =
  | { readonly kind: "created"; readonly proposal: RaidRosterProposal }
  | { readonly kind: "existing"; readonly proposal: RaidRosterProposal }
  | { readonly kind: "not_authorized" }
  | { readonly kind: "missing" }
  | { readonly kind: "cancelled" }
  | { readonly kind: "past" }
  | { readonly kind: "invalid"; readonly reason?: string };

export interface CancelRaidInput {
  readonly raidId: number;
  readonly reason: string;
  readonly now: string;
}

export type CancelRaidOutcome =
  | "cancelled"
  | "already_cancelled"
  | "not_authorized"
  | "missing"
  | "past"
  | "not_cancellable";

export type RosterProposalCardIntentState = "pending" | "queued" | "skipped" | "failed";

export interface PendingRosterProposalCardIntent {
  readonly id: string;
  readonly raid_id: number;
  readonly created_by: string;
  readonly card_channel_id: string | null;
  readonly card_actor_id: string | null;
  readonly card_intent_attempts: number;
  readonly card_intent_updated_at: string | null;
  readonly revision: number;
}

export interface CreateActionInput {
  readonly id: string;
  readonly proposalId: string;
  readonly actorId: string;
  readonly action: "swap" | "confirm";
  readonly payload: string;
  readonly now: string;
  readonly expiresAt: string;
}

export type ActionOutcome = "created" | "existing" | "not_authorized" | "missing" | "expired";

export interface SwapProposalInput {
  readonly proposalId: string;
  readonly actionId: string;
  readonly mainMember: string;
  readonly reserveMember: string;
  readonly now: string;
  readonly cardChannelId?: string;
}

export type ProposalMutationOutcome =
  | "updated"
  | "not_authorized"
  | "missing"
  | "expired"
  | "invalid_selection"
  | "already_done"
  | "stale";

export interface ConfirmProposalInput {
  readonly proposalId: string;
  readonly actionId: string;
  readonly now: string;
}

export interface AttendanceInput {
  readonly raidId: number;
  readonly memberId: string;
  readonly status: AttendanceStatus;
  readonly minutes: number | null;
  readonly now: string;
}

export type AttendanceOutcome =
  | "recorded"
  | "not_authorized"
  | "missing_raid"
  | "cancelled"
  | "future"
  | "invalid_target"
  | "invalid_minutes"
  | "not_eligible";

export interface AttendanceRow {
  readonly source: "officer" | "addon";
  readonly signup: string | null;
  readonly member_id: string;
  readonly display_name: string;
  readonly character_id: number | null;
  readonly character_name: string | null;
  readonly status: AttendanceStatus;
  readonly minutes: number | null;
  readonly recorded_by: string;
  readonly recorded_at: string;
}

export interface MemberAttendanceRaid {
  readonly raid: number;
  readonly title: string;
  readonly starts_at: string;
  readonly status: string;
  readonly minutes: number | null;
}

export interface MemberAttendanceTotal {
  readonly status: string;
  readonly n: number;
}

export type MemberAttendanceRead =
  | { readonly status: "ok"; readonly raids: readonly MemberAttendanceRaid[]; readonly totals: readonly MemberAttendanceTotal[] }
  | { readonly status: "denied" };

export interface SignupGroup {
  readonly memberId: string;
  readonly group: number | null;
}

export class RaidStoreError extends Data.TaggedError("RaidStoreError")<{
  readonly reason: string;
}> {}

export class RaidStoreRangeError extends Data.TaggedError("RaidStoreRangeError")<{
  readonly reason: string;
}> {}

interface SignupCandidateRow {
  readonly member_id: string;
  readonly display_name: string;
  readonly character_id: number;
  readonly character_name: string;
  readonly role: string;
  readonly state: string;
  readonly updated_at: string;
  readonly absent: number;
  readonly assigned_role: string | null;
}

interface TargetRow {
  readonly role: string;
  readonly raid_seats: number;
  readonly reserve_seats: number;
}

interface ProposalRow {
  readonly id: string;
  readonly raid_id: number;
  readonly created_by: string;
  readonly status: string;
  readonly expires_at: string;
  readonly created_at: string;
  readonly confirmed_by: string | null;
  readonly confirmed_at: string | null;
  readonly discord_message: string | null;
}

interface ProposalMemberRow {
  readonly member_id: string;
  readonly display_name: string;
  readonly character_id: number;
  readonly character_name: string;
  readonly role: string;
  readonly seat_kind: string;
  readonly seat_order: number;
  readonly raid_group: number | null;
  readonly expected_state: string;
  readonly expected_updated_at: string;
}

interface PermissionRow {
  readonly ok: number;
}

interface ActionRow {
  readonly id: string;
  readonly actor_id: string;
  readonly proposal_id: string;
  readonly action: string;
  readonly payload: string;
  readonly expires_at: string;
  readonly consumed_at: string | null;
}

interface RosterProposalDeliveryState {
  readonly status: string;
  readonly expires_at: string;
  readonly raid_status: string;
  readonly raid_starts_at: string;
  readonly swaps: number;
}

const guardedMemberAttendanceRow = Schema.Struct({
  authorized: Schema.Literal(1),
  kind: Schema.NullOr(Schema.Literals(["total", "raid"])),
  raid: Schema.NullOr(Schema.Int),
  title: Schema.NullOr(Schema.String),
  starts_at: Schema.NullOr(Schema.String.check(Schema.isMinLength(1))),
  status: Schema.NullOr(Schema.String.check(Schema.isMinLength(1))),
  minutes: Schema.NullOr(nonNegativeInt),
  n: Schema.NullOr(positiveInt),
});

const decodeGuardedMemberAttendanceRow = Schema.decodeUnknownOption(guardedMemberAttendanceRow, strictFields);

interface RosterSignup extends RaidRosterMember {
  readonly assigned: boolean;
}

interface DefaultCandidateRow {
  readonly member_id: string;
  readonly display_name: string;
  readonly rank: string;
  readonly character_id: number;
  readonly character_name: string;
  readonly role: string;
}

interface ProposalSeat extends RaidProposalMember {
  readonly expected_state: string;
  readonly expected_updated_at: string;
}

interface NamedCharacterRow {
  readonly character_id: number;
  readonly member_id: string;
  readonly display_name: string;
  readonly character_name: string;
  readonly role: string;
  readonly rank: string;
}

interface RaidSignupRow {
  readonly member_id: string;
  readonly character_id: number | null;
  readonly state: string;
  readonly updated_at: string;
  readonly roster_omitted_at: string | null;
}

type NamedSeats = { readonly ok: true; readonly seats: readonly ProposalSeat[] } | { readonly ok: false; readonly reason: string };

const ROLE_MARK = "@role";

const NO_SIGNUP = "none";

const NAMED_PREFIX = "named:";

const MAX_NAMED_SEATS = 100;

export const ROSTER_CHANGED_REASON = "The roster changed since you read it. Read the latest roster and save again. Nothing was changed.";

const RAID_IS_OPTIONAL_SQL = "EXISTS (SELECT 1 FROM raids WHERE id = ? AND is_optional = 1)";

const SERVING_OFFICER_SQL = `EXISTS (SELECT 1 FROM members WHERE id = ? AND ${servingOfficerSql()})`;

const RAID_COLUMNS = `
  id, starts_at, ends_at, instance, COALESCE(title, '') AS title, size,
  is_optional, status, discord_msg, discord_thread, roster_discord_message,
  cancel_reason, cancelled_by, cancelled_at, event_id, signup_closes_at
`;

export function heldRaidVisible(column = "held_until"): string {
  return `(${column} IS NULL OR EXISTS (SELECT 1 FROM members AS viewer WHERE viewer.id = ? AND ${servingOfficerSql("viewer")}))`;
}

export function raidLeadSql(table = "members"): string {
  return `(${table}.rank = 'gm' OR (${table}.rank = 'officer' AND json_valid(${table}.duties) = 1
    AND EXISTS (SELECT 1 FROM json_each(${table}.duties) WHERE json_each.value = 'raid_lead')))`;
}

export function latestConfirmedProposalIdSql(raidIdExpr: string): string {
  return `SELECT id FROM raid_roster_proposals WHERE raid_id = ${raidIdExpr} AND status = 'confirmed' ORDER BY confirmed_at DESC, id DESC LIMIT 1`;
}

export const ASSIGNED_RAID_ROLE_SQL = `(
  SELECT pm.role FROM raid_roster_proposal_members pm
  JOIN raid_roster_proposals rp ON rp.id = pm.proposal_id
  JOIN raids r0 ON r0.id = rp.raid_id
  WHERE rp.id = (${latestConfirmedProposalIdSql("s.raid_id")})
    AND pm.member_id = s.member_id AND pm.character_id = s.character_id AND pm.expected_state LIKE '%${ROLE_MARK}'
    AND (rp.confirmed_at = s.updated_at OR (r0.event_id IS NOT NULL AND r0.is_optional = 0))
)`;

const BASE_STATE_SQL = `replace(CASE WHEN p.expected_state LIKE '${NAMED_PREFIX}%' THEN substr(p.expected_state, ${NAMED_PREFIX.length + 1}) ELSE p.expected_state END, '${ROLE_MARK}', '')`;

export function creditedAttendanceSql(attendance: string): string {
  return `EXISTS (SELECT 1 FROM raids AS credited WHERE credited.id = ${attendance}.raid_id AND credited.is_optional = 0)`;
}

export function canSignUpRank(rank: string, optional: boolean): boolean {
  return RAID_RANKS.has(rank) || (rank === "member" && optional);
}

export function signupRankSql(rank: string, optional: string): string {
  return `(${rank} IN (${RAID_RANK_SQL}) OR (${rank} = 'member' AND ${optional}))`;
}

const DEFAULT_MEMBER_SQL = `
  m.left_at IS NULL AND m.rank IN (${RAID_RANK_SQL})
  AND (? IS NULL OR m.crew = ?)
`;

const STALE_PROPOSAL_SQL = `(
  (SELECT COUNT(*) FROM raid_roster_proposal_members WHERE proposal_id = raid_roster_proposals.id AND seat_kind = 'main')
    > (SELECT size FROM raids WHERE id = raid_roster_proposals.raid_id)
  OR EXISTS (
    SELECT 1 FROM raid_roster_proposal_members AS p
    JOIN members AS pm ON pm.id = p.member_id
    LEFT JOIN signups AS s ON s.raid_id = p.raid_id AND s.member_id = p.member_id
    WHERE p.proposal_id = raid_roster_proposals.id AND (
      pm.left_at IS NOT NULL
      OR NOT ${signupRankSql("pm.rank", "EXISTS (SELECT 1 FROM raids AS o WHERE o.id = p.raid_id AND o.is_optional = 1)")}
      OR NOT EXISTS (SELECT 1 FROM characters AS c WHERE c.id = p.character_id AND c.member_id = p.member_id AND c.archived_at IS NULL AND (c.role = p.role OR p.expected_state LIKE '%${ROLE_MARK}'))
      OR EXISTS (SELECT 1 FROM absences AS a WHERE a.member_id = p.member_id AND a.from_date <= ? AND a.to_date >= ?)
      OR CASE WHEN ${BASE_STATE_SQL} = '${NO_SIGNUP}'
        THEN s.member_id IS NOT NULL
          OR NOT EXISTS (SELECT 1 FROM raids AS r WHERE r.id = p.raid_id AND r.is_optional = 0 AND r.status = 'planned')
          OR (p.expected_state NOT LIKE '${NAMED_PREFIX}%' AND NOT EXISTS (
              SELECT 1 FROM members AS m
              JOIN characters AS c ON c.id = p.character_id AND c.member_id = m.id AND c.is_main = 1 AND c.archived_at IS NULL
              WHERE m.id = p.member_id AND ${DEFAULT_MEMBER_SQL}
          ))
        ELSE s.character_id IS NULL OR s.character_id <> p.character_id OR s.state <> ${BASE_STATE_SQL} OR s.updated_at <> p.expected_updated_at
          OR (${BASE_STATE_SQL} = 'out' AND s.roster_omitted_at IS NOT s.updated_at)
      END
    )
  )
  OR EXISTS (
    SELECT 1 FROM signups AS fresh
    WHERE fresh.raid_id = raid_roster_proposals.raid_id
      AND (fresh.state IN ('in', 'late') OR (fresh.state IN ('reserve', 'tentative') AND EXISTS (
        SELECT 1 FROM raid_roster_proposal_members AS named WHERE named.proposal_id = raid_roster_proposals.id AND named.expected_state LIKE '${NAMED_PREFIX}%'
      )))
      AND fresh.updated_at > raid_roster_proposals.created_at
      AND fresh.member_id NOT IN (SELECT member_id FROM raid_roster_proposal_members WHERE proposal_id = raid_roster_proposals.id)
  )
)`;

const PLANNED_RAID_SNAPSHOT_SQL = `EXISTS (
  SELECT 1 FROM raids
  WHERE id = ? AND status = 'planned'
    AND starts_at = ? AND julianday(starts_at) > julianday(?)
    AND ends_at = ? AND instance = ? AND COALESCE(title, '') = ?
    AND size = ? AND is_optional = ?
)`;

function stmt(db: D1Database, query: string, values: readonly D1Value[] = []): D1PreparedStatement {
  return db.prepare(query).bind(...values);
}

function isSignupState(value: string): value is SignupState {
  return SIGNUP_STATES.some(state => state === value);
}

function isRaidStatus(value: string): value is RaidStatus {
  return value === "planned" || value === "live" || value === "done" || value === "cancelled";
}

export function isAttendanceStatus(value: string): value is AttendanceStatus {
  return ATTENDANCE_STATUSES.some(status => status === value);
}

function toRaid(row: RaidCommandRecord): RaidCommandRecord | null {
  if (!isRaidStatus(row.status)) return null;

  return row;
}

function toRole(value: string): RaidRole | null {
  return isSeatRole(value) ? value : null;
}

function toSignupState(value: string): SignupState | null {
  return isSignupState(value) ? value : null;
}

function toAttendanceStatus(value: string): AttendanceStatus | null {
  return isAttendanceStatus(value) ? value : null;
}

function namedState(state: string, assignedRole: boolean): string {
  return `${NAMED_PREFIX}${state}${assignedRole ? ROLE_MARK : ""}`;
}

function baseState(expectedState: string): string {
  const unnamed = expectedState.startsWith(NAMED_PREFIX) ? expectedState.slice(NAMED_PREFIX.length) : expectedState;

  return unnamed.endsWith(ROLE_MARK) ? unnamed.slice(0, -ROLE_MARK.length) : unnamed;
}

function staleValues(raid: RaidCommandRecord, localDate: string): D1Value[] {
  const crew = crewOfRaidTitle(raid.title);

  return [localDate, localDate, crew, crew];
}

export function isValidRaidInstant(value: string): boolean {
  try {
    Temporal.Instant.from(value);

    return true;
  } catch {
    return false;
  }
}

export function isValidCreateRaidInput(actor: Actor, input: CreateRaidInput): boolean {
  const starts = Date.parse(input.startsAt);
  const ends = Date.parse(input.endsAt);
  const now = Date.parse(input.now);

  return actor.member_id.length > 0 && input.title.trim().length > 0 && input.title.length <= 100
    && Number.isFinite(starts) && Number.isFinite(ends) && Number.isFinite(now)
    && starts > now && ends - starts === 2 * 60 * 60 * 1_000
    && (input.size === 10 || input.size === 20);
}

export function isValidSignupRoleAndState(input: SignupInput): boolean {
  return isSeatRole(input.role) && (input.state === "in" || input.state === "reserve");
}

function parseCardChannelId(value: string | undefined): { readonly ok: true; readonly channelId: string | null } | { readonly ok: false } {
  if (value === undefined) return { ok: true, channelId: null };
  const trimmed = value.trim();

  return trimmed.length > 0 && trimmed.length <= 100 ? { ok: true, channelId: trimmed } : { ok: false };
}

export function isValidBuildRosterInput(input: BuildRosterInput): boolean {
  const nowMs = Date.parse(input.now);

  return input.proposalId.length > 0 && input.proposalId.length <= 100 && Number.isFinite(nowMs) && parseCardChannelId(input.cardChannelId).ok;
}

export function retryCutoff(now: string, retryDelayMs: number): string | null {
  const nowMs = Date.parse(now);

  if (!Number.isFinite(nowMs) || !Number.isFinite(retryDelayMs) || retryDelayMs < 0) return null;

  return new Date(nowMs - retryDelayMs).toISOString();
}

export function consumedSwapCountSql(proposalRef: "p.id" | "raid_roster_proposals.id" | "?" = "raid_roster_proposals.id"): string {
  return `SELECT COUNT(*) AS n FROM raid_command_actions AS a WHERE a.proposal_id = ${proposalRef} AND a.action = 'swap' AND a.consumed_at IS NOT NULL`;
}

function compareDraftSeats(left: DraftSeatTuple, right: DraftSeatTuple): number {
  return left[0].localeCompare(right[0])
    || left[1] - right[1]
    || left[2].localeCompare(right[2])
    || left[3].localeCompare(right[3])
    || (left[4] ?? 0) - (right[4] ?? 0)
    || left[5] - right[5];
}

export function draftSnapshot(proposal: RaidRosterProposal): ExpectedDraftSnapshot {
  const seats: DraftSeatTuple[] = proposal.members.map(member => [
    member.member_id,
    member.character_id,
    member.seat_kind,
    member.role,
    member.raid_group ?? null,
    member.seat_order,
  ]);

  seats.sort(compareDraftSeats);

  return { id: proposal.id, seats };
}

function sameDraftSnapshot(proposal: RaidRosterProposal, expected: ExpectedDraftSnapshot): boolean {
  if (proposal.id !== expected.id || proposal.members.length !== expected.seats.length) return false;
  const current = draftSnapshot(proposal).seats;
  const sortedExpected = [...expected.seats].sort(compareDraftSeats);

  return current.every((seat, index) => {
    const other = sortedExpected[index];

    return other !== undefined
      && seat[0] === other[0]
      && seat[1] === other[1]
      && seat[2] === other[2]
      && seat[3] === other[3]
      && seat[4] === other[4]
      && seat[5] === other[5];
  });
}

function resolveMemberRef(members: readonly ProposalMemberRow[], reference: string): ProposalMemberRow | null {
  const trimmed = reference.trim().toLowerCase();
  const matches = members.filter(row => row.member_id === reference || row.display_name.toLowerCase() === trimmed || row.character_name.toLowerCase() === trimmed);
  const match = matches[0];

  return matches.length === 1 && match !== undefined ? match : null;
}

async function runStatements(db: D1Database, statements: readonly D1PreparedStatement[]): Promise<readonly D1Result[]> {
  if (db.batch !== undefined) return db.batch(statements);
  const results: D1Result[] = [];

  for (const item of statements) results.push(await item.run());

  return results;
}

export function localDateRange(date: Temporal.PlainDate, timeZone: string): { readonly from: string; readonly to: string } | null {
  try {
    const from = date.toZonedDateTime({ timeZone, plainTime: "00:00" }).toInstant();
    const to = date.add({ days: 1 }).toZonedDateTime({ timeZone, plainTime: "00:00" }).toInstant();

    return { from: from.toString(), to: to.toString() };
  } catch {
    return null;
  }
}

export function parseLocalDateRange(
  value: string,
  timeZone: string = GUILD_TIME_ZONE,
): { readonly from: string; readonly to: string } | null {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return null;

  try {
    return localDateRange(Temporal.PlainDate.from(value), timeZone);
  } catch {
    return null;
  }
}

function signupWindowFailure(
  raid: RaidCommandRecord | null,
  now: string,
  cutoffAt: string,
): "raid_missing" | "cancelled" | "past" | "closed" | null {
  if (raid === null) return "raid_missing";

  if (raid.status === "cancelled") return "cancelled";

  if (raid.status === "done" || Date.parse(raid.starts_at) <= Date.parse(now)) return "past";

  if (Date.parse(now) >= Date.parse(cutoffAt)) return "closed";

  return null;
}

export function signedForRole(members: readonly RaidRosterMember[], role: RaidRole): number {
  return members.filter(member => member.role === role && !member.absent && (member.state === "in" || member.state === "late")).length;
}

function signupSeat(member: RosterSignup, seatKind: "main" | "reserve"): ProposalSeat {
  return {
    member_id: member.member_id,
    display_name: member.display_name,
    character_id: member.character_id,
    character_name: member.character_name,
    role: member.role,
    seat_kind: seatKind,
    seat_order: 0,
    source: "signup",
    expected_state: member.assigned ? `${member.state}${ROLE_MARK}` : member.state,
    expected_updated_at: member.updated_at,
  };
}

function defaultSeat(candidate: RaidDefaultCandidate, seatKind: "main" | "reserve"): ProposalSeat {
  return {
    member_id: candidate.member_id,
    display_name: candidate.display_name,
    character_id: candidate.character_id,
    character_name: candidate.character_name,
    role: candidate.role,
    seat_kind: seatKind,
    seat_order: 0,
    source: "default",
    expected_state: NO_SIGNUP,
    expected_updated_at: "",
  };
}

function selectProposalMembers(signups: readonly RosterSignup[], defaults: readonly RaidDefaultCandidate[], targets: readonly RaidSeatTarget[], raid: RaidCommandRecord): ProposalSeat[] {
  const seats: ProposalSeat[] = [];

  for (const seatKind of ["main", "reserve"] as const) {
    const states: readonly SignupState[] = seatKind === "main" ? ["in", "late"] : ["reserve", "tentative"];

    for (const target of targets) {
      const limit = seatKind === "main" ? Math.min(target.raid_seats, Math.max(0, raid.size - seats.length)) : target.reserve_seats;

      const picks = [
        ...signups.flatMap(member => (member.role === target.role && !member.absent && states.includes(member.state) ? [signupSeat(member, seatKind)] : [])),
        ...defaults.flatMap(candidate => (candidate.role === target.role && candidate.seat_kind === seatKind ? [defaultSeat(candidate, seatKind)] : [])),
      ].slice(0, limit);

      picks.forEach((pick, order) => seats.push({ ...pick, seat_order: order }));
    }
  }

  if (!raid.is_optional) {
    const selected = new Set(seats.map(seat => seat.member_id));

    for (const member of signups) {
      if (!member.absent && !selected.has(member.member_id)) seats.push({ ...signupSeat(member, "reserve"), seat_order: seats.length });
    }
  }

  return seats;
}

function shown(name: string): string {
  const text = name.trim().replace(/\s+/gu, " ");

  return `"${text.length > 40 ? `${text.slice(0, 40)}...` : text}"`;
}

function sameSeats(proposal: RaidRosterProposal, seats: readonly ProposalSeat[]): boolean {
  const key = (seat: RaidProposalMember): string => `${seat.member_id}:${seat.character_id}:${seat.seat_kind}:${seat.role}:${seat.raid_group ?? ""}`;
  const wanted = new Set(seats.map(key));

  return proposal.members.length === wanted.size && proposal.members.every(member => wanted.has(key(member)));
}

function seatsSameMembers(proposal: RaidRosterProposal, seats: readonly ProposalSeat[]): boolean {
  const key = (seat: RaidProposalMember): string => `${seat.member_id}:${seat.character_id}`;
  const fresh = new Set(seats.map(key));

  return proposal.members.length === fresh.size && proposal.members.every(member => fresh.has(key(member)));
}

function plannedRaidSnapshotValues(raid: RaidCommandRecord, now: string): readonly D1Value[] {
  return [raid.id, raid.starts_at, now, raid.ends_at, raid.instance, raid.title, raid.size, raid.is_optional];
}

function unavailableRaidOutcome(raid: RaidCommandRecord, nowMs: number): { readonly kind: "cancelled" | "past" } | null {
  if (raid.status === "cancelled") return { kind: "cancelled" };
  const startsAtMs = Date.parse(raid.starts_at);

  if (raid.status !== "planned" || !Number.isFinite(startsAtMs) || startsAtMs <= nowMs) return { kind: "past" };

  return null;
}

function sameRaidSnapshot(expected: RaidCommandRecord, current: RaidCommandRecord): boolean {
  return current.status === expected.status
    && current.starts_at === expected.starts_at
    && current.ends_at === expected.ends_at
    && current.instance === expected.instance
    && current.title === expected.title
    && current.size === expected.size
    && current.is_optional === expected.is_optional;
}

function makeRaidService(db: D1Database) {
  const readRaid = (raidId: number): Effect.Effect<RaidCommandRecord | null, D1Failed> =>
    tryD1("raid.readRaid", async () => {
      const row = await db.prepare(`SELECT ${RAID_COLUMNS} FROM raids WHERE id = ?`).bind(raidId).first<RaidCommandRecord>();

      return row === null ? null : toRaid(row);
    });

  const readProposal = (proposalId: string): Effect.Effect<RaidRosterProposal | null, D1Failed> =>
    tryD1("raid.readProposal", async () => {
      const row = await db.prepare(`
        SELECT id, raid_id, created_by, status, expires_at, created_at, confirmed_by,
               NULLIF(confirmed_at, '') AS confirmed_at, discord_message
        FROM raid_roster_proposals WHERE id = ?
      `).bind(proposalId).first<ProposalRow>();

      if (row === null || (row.status !== "draft" && row.status !== "confirmed" && row.status !== "superseded")) return null;

      const members = await db.prepare(`
        SELECT p.member_id, m.display_name, p.character_id,
               c.first_name || ' ' || c.last_name AS character_name,
               p.role, p.seat_kind, p.seat_order, p.raid_group, p.expected_state, p.expected_updated_at
        FROM raid_roster_proposal_members AS p
        JOIN members AS m ON m.id = p.member_id
        JOIN characters AS c ON c.id = p.character_id AND c.member_id = p.member_id
        WHERE p.proposal_id = ?
        ORDER BY p.seat_kind, p.role, p.seat_order, p.member_id
      `).bind(proposalId).all<ProposalMemberRow>();

      const parsedMembers: RaidProposalMember[] = [];

      for (const member of members.results) {
        const role = toRole(member.role);

        if (role === null || (member.seat_kind !== "main" && member.seat_kind !== "reserve")) return null;

        const seat: RaidProposalMember = {
          member_id: member.member_id,
          display_name: member.display_name,
          character_id: member.character_id,
          character_name: member.character_name,
          role,
          seat_kind: member.seat_kind,
          seat_order: member.seat_order,
          source: baseState(member.expected_state) === NO_SIGNUP ? "default" : "signup",
        };

        parsedMembers.push(member.raid_group === null ? seat : { ...seat, raid_group: member.raid_group });
      }

      return {
        id: row.id,
        raid_id: row.raid_id,
        created_by: row.created_by,
        status: row.status,
        expires_at: row.expires_at,
        created_at: row.created_at,
        confirmed_by: row.confirmed_by,
        confirmed_at: row.confirmed_at,
        discord_message: row.discord_message,
        named: members.results.some(member => member.expected_state.startsWith(NAMED_PREFIX)),
        members: parsedMembers,
      };
    });

  const activeMember = (actorId: string): Effect.Effect<boolean, D1Failed> =>
    tryD1("raid.activeMember", async () => {
      const row = await db.prepare("SELECT 1 AS ok FROM members WHERE id = ? AND left_at IS NULL").bind(actorId).first<PermissionRow>();

      return row?.ok === 1;
    });

  const canSignUp = (actorId: string, raidId: number): Effect.Effect<boolean, D1Failed> =>
    tryD1("raid.canSignUp", async () => {
      const row = await db.prepare(`
        SELECT 1 AS ok FROM members
        WHERE id = ? AND left_at IS NULL AND ${signupRankSql("rank", RAID_IS_OPTIONAL_SQL)}
      `).bind(actorId, raidId).first<PermissionRow>();

      return row?.ok === 1;
    });

  const canCreateOrCancel = (actorId: string): Effect.Effect<boolean, D1Failed> =>
    tryD1("raid.canCreateOrCancel", async () => {
      const row = await db.prepare(`
        SELECT 1 AS ok FROM members WHERE id = ? AND ${servingOfficerSql()}
      `).bind(actorId).first<PermissionRow>();

      return row?.ok === 1;
    });

  const canOfficer = (actorId: string): Effect.Effect<boolean, D1Failed> =>
    tryD1("raid.canOfficer", async () => {
      const row = await db.prepare(`
        SELECT 1 AS ok FROM members
        WHERE id = ? AND left_at IS NULL AND ${raidLeadSql()}
      `).bind(actorId).first<PermissionRow>();

      return row?.ok === 1;
    });

  const readAction = (actionId: string): Effect.Effect<ActionRow | null, D1Failed> =>
    tryD1("raid.readAction", () =>
      db.prepare("SELECT id, actor_id, proposal_id, action, payload, expires_at, consumed_at FROM raid_command_actions WHERE id = ?").bind(actionId).first<ActionRow>(),
    );

  const raidsBetween = (from: string, to: string, includeCancelled: boolean, viewer: string): Effect.Effect<readonly RaidCommandRecord[], D1Failed> =>
    tryD1("raid.raidsBetween", async () => {
      const cancelled = includeCancelled ? "" : " AND status <> 'cancelled'";

      const rows = await db.prepare(`
        SELECT ${RAID_COLUMNS} FROM raids
        WHERE julianday(starts_at) >= julianday(?) AND julianday(starts_at) < julianday(?)${cancelled} AND ${heldRaidVisible()}
        ORDER BY julianday(starts_at), id
      `).bind(from, to, viewer).all<RaidCommandRecord>();

      const raids: RaidCommandRecord[] = [];

      for (const row of rows.results) {
        const raid = toRaid(row);

        if (raid !== null) raids.push(raid);
      }

      return raids;
    });

  const nextByDay = (now: Temporal.Instant, timeZone: string, dayOfWeek: number): Effect.Effect<RaidCommandRecord | null, D1Failed> =>
    Effect.gen(function* () {
      const local = now.toZonedDateTimeISO(timeZone).toPlainDate();

      for (let offset = 0; offset <= 14; offset += 1) {
        const date = local.add({ days: offset });

        if (date.dayOfWeek !== dayOfWeek) continue;
        const range = localDateRange(date, timeZone);

        if (range === null) continue;
        const raids = yield* raidsBetween(range.from, range.to, false, "");

        for (const raid of raids) {
          if (Date.parse(raid.starts_at) > now.epochMilliseconds) return raid;
        }
      }

      return null;
    });

  const readRosterSignups = (raidId: number, localDate: string, seatableOnly = false): Effect.Effect<readonly RosterSignup[], D1Failed> =>
    tryD1("raid.readRosterSignups", async () => {
      const rows = await db.prepare(`
        SELECT s.member_id, m.display_name, s.character_id,
               c.first_name || ' ' || c.last_name AS character_name,
               c.role,
               ${ASSIGNED_RAID_ROLE_SQL} AS assigned_role,
               s.state, s.updated_at,
               CASE WHEN EXISTS (
                 SELECT 1 FROM absences AS a
                 WHERE a.member_id = s.member_id AND a.from_date <= ? AND a.to_date >= ?
               ) THEN 1 ELSE 0 END AS absent
        FROM signups AS s
        JOIN members AS m ON m.id = s.member_id AND m.left_at IS NULL
        JOIN characters AS c ON c.id = s.character_id AND c.member_id = s.member_id AND c.archived_at IS NULL
        WHERE s.raid_id = ? AND s.state <> 'out'
          ${seatableOnly ? `AND ${signupRankSql("m.rank", RAID_IS_OPTIONAL_SQL)}` : ""}
        ORDER BY CASE s.state WHEN 'in' THEN 0 WHEN 'late' THEN 1 WHEN 'reserve' THEN 2 ELSE 3 END,
                 c.role, m.display_name, s.member_id
      `).bind(localDate, localDate, raidId, ...(seatableOnly ? [raidId] : [])).all<SignupCandidateRow>();

      const members: RosterSignup[] = [];

      for (const row of rows.results) {
        const role = toRole(row.assigned_role ?? row.role);
        const state = toSignupState(row.state);

        if (role === null || state === null) continue;
        members.push({
          assigned: row.assigned_role !== null,
          member_id: row.member_id,
          display_name: row.display_name,
          character_id: row.character_id,
          character_name: row.character_name,
          role,
          state,
          seat_kind: "unselected",
          absent: row.absent === 1,
          updated_at: row.updated_at,
        });
      }

      return members;
    });

  const readTargets = (): Effect.Effect<readonly RaidSeatTarget[], D1Failed> =>
    tryD1("raid.readTargets", async () => {
      const rows = await db.prepare("SELECT role, raid_seats, reserve_seats FROM seat_targets ORDER BY CASE role WHEN 'tank' THEN 0 WHEN 'healer' THEN 1 WHEN 'melee' THEN 2 ELSE 3 END").all<TargetRow>();
      const targets: RaidSeatTarget[] = [];

      for (const row of rows.results) {
        const role = toRole(row.role);

        if (role !== null) targets.push({ role, raid_seats: row.raid_seats, reserve_seats: row.reserve_seats });
      }

      return targets;
    });

  const readDefaultCandidates = (raid: RaidCommandRecord, localDate: string): Effect.Effect<readonly RaidDefaultCandidate[], D1Failed> => {
    if (raid.is_optional !== 0 || raid.status !== "planned") return Effect.succeed([]);

    return tryD1("raid.readDefaultCandidates", async () => {
      const crew = crewOfRaidTitle(raid.title);

      const rows = await db.prepare(`
        SELECT m.id AS member_id, m.display_name, m.rank, c.id AS character_id,
               c.first_name || ' ' || c.last_name AS character_name, c.role
        FROM members AS m
        JOIN characters AS c ON c.member_id = m.id AND c.is_main = 1 AND c.archived_at IS NULL
        WHERE ${DEFAULT_MEMBER_SQL}
          AND NOT EXISTS (
            SELECT 1 FROM signups AS s WHERE s.raid_id = ? AND s.member_id = m.id
          )
          AND NOT EXISTS (SELECT 1 FROM absences AS a WHERE a.member_id = m.id AND a.from_date <= ? AND a.to_date >= ?)
        ORDER BY CASE m.rank WHEN 'trial' THEN 1 ELSE 0 END, m.display_name, m.id
      `).bind(crew, crew, raid.id, localDate, localDate).all<DefaultCandidateRow>();

      const candidates: RaidDefaultCandidate[] = [];

      for (const row of rows.results) {
        const role = toRole(row.role);

        if (role === null) continue;
        candidates.push({
          member_id: row.member_id,
          display_name: row.display_name,
          character_id: row.character_id,
          character_name: row.character_name,
          role,
          seat_kind: row.rank === "reserve" ? "reserve" : "main",
        });
      }

      return candidates;
    });
  };

  const defaultSeats = (raid: RaidCommandRecord, localDate: string): Effect.Effect<ProposalSeat[], D1Failed> =>
    Effect.all([
      readRosterSignups(raid.id, localDate, true),
      readDefaultCandidates(raid, localDate),
      readTargets(),
    ], { concurrency: "unbounded" }).pipe(
      Effect.map(([members, defaults, targets]) => selectProposalMembers(members, defaults, targets, raid)),
    );

  const resolveNamedSeats = (raid: RaidCommandRecord, localDate: string, requested: readonly NamedSeatInput[]): Effect.Effect<NamedSeats, D1Failed> => {
    if (requested.length === 0) return Effect.succeed({ ok: false, reason: "Name at least one character to seat." });

    if (requested.length > MAX_NAMED_SEATS) return Effect.succeed({ ok: false, reason: `Name at most ${MAX_NAMED_SEATS} seats.` });

    return tryD1("raid.resolveNamedSeats", async () => {
      const [characters, signupRows, away] = await Promise.all([
        db.prepare(`
          SELECT c.id AS character_id, c.member_id, m.display_name, c.first_name || ' ' || c.last_name AS character_name, c.role, m.rank
          FROM characters AS c
          JOIN members AS m ON m.id = c.member_id AND m.left_at IS NULL
          WHERE c.archived_at IS NULL
        `).all<NamedCharacterRow>(),
        db.prepare("SELECT member_id, character_id, state, updated_at, roster_omitted_at FROM signups WHERE raid_id = ?").bind(raid.id).all<RaidSignupRow>(),
        db.prepare("SELECT DISTINCT member_id FROM absences WHERE from_date <= ? AND to_date >= ?").bind(localDate, localDate).all<{ readonly member_id: string }>(),
      ]);

      const byName = seatNameLookup(characters.results);
      const signups = new Map(signupRows.results.map(row => [row.member_id, row]));
      const awayMembers = new Set(away.results.map(row => row.member_id));
      const problems: string[] = [];
      const unknown: string[] = [];
      const taken = new Set<string>();
      const seats: ProposalSeat[] = [];
      const orders = new Map<string, number>();
      const maxGroup = Math.min(RAID_GROUPS, Math.ceil(raid.size / GROUP_SIZE));

      for (const entry of requested) {
        const matches = byName(entry.character);
        const row = matches.length === 1 ? matches[0] : undefined;
        const label = shown(entry.character);
        const seatKind = entry.seat ?? "main";
        const group = entry.group ?? null;

        if (row === undefined) {
          unknown.push(matches.length > 1 ? `${label} (more than one character has this name)` : label);
          continue;
        }

        if (seatKind !== "main" && seatKind !== "reserve") problems.push(`${label} has an unknown seat. Use main or reserve.`);
        else if (entry.role !== undefined && !isSeatRole(entry.role)) problems.push(`${label} has an unknown role. Use tank, healer, melee or ranged.`);
        else if (group !== null && seatKind === "reserve") problems.push(`${row.character_name} is a reserve, and a reserve has no group.`);
        else if (group !== null && (!Number.isInteger(group) || group < 1 || group > maxGroup)) problems.push(`${row.character_name} has group ${String(group)}. This raid has groups 1 to ${maxGroup}.`);
        else if (taken.has(row.member_id)) problems.push(`${row.character_name} has more than one seat in the list.`);
        else if (!canSignUpRank(row.rank, raid.is_optional !== 0)) problems.push(`${row.character_name} is not on a raid rank.`);
        else if (awayMembers.has(row.member_id)) problems.push(`${row.character_name} is away on the raid day.`);
        else {
          const signup = signups.get(row.member_id);
          const role = toRole(entry.role ?? row.role);

          if (role === null) problems.push(`${label} has no raid role.`);
          else if (signup?.state === "out" && signup.roster_omitted_at !== signup.updated_at) problems.push(`${row.character_name} signed out.`);
          else if (signup !== undefined && signup.character_id !== row.character_id) problems.push(`${row.character_name} signed up with another character.`);
          else if (signup === undefined && raid.is_optional !== 0) problems.push(`${row.character_name} has not signed up for this optional raid.`);
          else if (signup !== undefined && toSignupState(signup.state) === null) problems.push(`${row.character_name} has an unreadable signup.`);
          else {
            const order = orders.get(`${seatKind}:${role}`) ?? 0;

            orders.set(`${seatKind}:${role}`, order + 1);
            taken.add(row.member_id);
            seats.push({
              member_id: row.member_id,
              display_name: row.display_name,
              character_id: row.character_id,
              character_name: row.character_name,
              role,
              seat_kind: seatKind,
              seat_order: order,
              raid_group: group,
              source: signup === undefined ? "default" : "signup",
              expected_state: namedState(signup?.state ?? NO_SIGNUP, role !== row.role),
              expected_updated_at: signup?.updated_at ?? "",
            });
          }
        }
      }

      if (unknown.length > 0) problems.unshift(`No active character is named ${unknown.slice(0, 8).join(", ")}${unknown.length > 8 ? ", and more" : ""}.`);
      const mains = seats.filter(seat => seat.seat_kind === "main").length;

      if (problems.length === 0 && mains > raid.size) problems.push(`${mains} main seats do not fit a raid of ${raid.size}.`);

      if (problems.length === 0 && seats.some(seat => (seat.raid_group ?? null) !== null)) {
        const sizes = new Map<number, number>();
        const ungrouped = seats.filter(seat => seat.seat_kind === "main" && (seat.raid_group ?? null) === null);

        for (const seat of seats) if (seat.raid_group !== null && seat.raid_group !== undefined) sizes.set(seat.raid_group, (sizes.get(seat.raid_group) ?? 0) + 1);

        if (ungrouped.length > 0) problems.push(`Every main needs a group. ${ungrouped.slice(0, 8).map(seat => seat.character_name).join(", ")} has none.`);

        for (const [group, count] of sizes) if (count > GROUP_SIZE) problems.push(`Group ${group} has ${count} mains. A group holds ${GROUP_SIZE}.`);
      }

      return problems.length === 0 ? { ok: true, seats } : { ok: false, reason: problems.slice(0, 8).join(" ") };
    });
  };

  const draftIsStale = (proposalId: string, raid: RaidCommandRecord, localDate: string): Effect.Effect<boolean, D1Failed> =>
    tryD1("raid.draftIsStale", async () => {
      const row = await db.prepare(`SELECT 1 AS stale FROM raid_roster_proposals WHERE id = ? AND ${STALE_PROPOSAL_SQL}`).bind(proposalId, ...staleValues(raid, localDate)).first();

      return row !== null;
    });

  const ensurePendingCardIntent = (proposalId: string, channelId: string, actorId: string, now: string): Effect.Effect<void, D1Failed> =>
    tryD1("raid.ensurePendingCardIntent", async () => {
      await db.prepare(`
        UPDATE raid_roster_proposals
        SET card_channel_id = ?,
            card_actor_id = ?,
            card_intent_state = 'pending',
            card_intent_attempts = 0,
            card_intent_updated_at = ?
        WHERE id = ?
          AND status = 'draft'
          AND julianday(expires_at) > julianday(?)
          AND card_intent_state IS NULL
          AND ${SERVING_OFFICER_SQL}
          AND NOT EXISTS (SELECT 1 FROM jobs WHERE id = ?)
          AND (${consumedSwapCountSql("raid_roster_proposals.id")}) = 0
      `).bind(channelId, actorId, now, proposalId, now, actorId, `${ROSTER_PROPOSAL_CARD_JOB_PREFIX}${proposalId}`).run();
    });

  return {
    raidIsHeld: (raidId: number): Effect.Effect<boolean, D1Failed> =>
      tryD1("raid.raidIsHeld", async () => await db.prepare("SELECT 1 AS held FROM raids WHERE id = ? AND held_until IS NOT NULL").bind(raidId).first() !== null),

    readRaid,

    raidsBetween,

    readLatestStartedRaids: (now: string): Effect.Effect<readonly RaidCommandRecord[], D1Failed> =>
      tryD1("raid.readLatestStartedRaids", async () => {
        const rows = await db.prepare(`
          WITH eligible AS (
            SELECT *
            FROM raids
            WHERE status <> 'cancelled'
              AND held_until IS NULL
              AND julianday(starts_at) <= julianday(?1)
          )
          SELECT ${RAID_COLUMNS}
          FROM eligible
          WHERE julianday(starts_at) = (
            SELECT MAX(julianday(starts_at)) FROM eligible
          )
          ORDER BY id
        `).bind(now).all<RaidCommandRecord>();

        const raids: RaidCommandRecord[] = [];

        for (const row of rows.results) {
          const raid = toRaid(row);

          if (raid !== null) raids.push(raid);
        }

        return raids;
      }),

    readNextUpcomingRaids: (now: string): Effect.Effect<readonly RaidCommandRecord[], D1Failed> =>
      tryD1("raid.readNextUpcomingRaids", async () => {
        const rows = await db.prepare(`
          WITH eligible AS (
            SELECT *
            FROM raids
            WHERE status = 'planned'
              AND held_until IS NULL
              AND julianday(starts_at) > julianday(?1)
          )
          SELECT ${RAID_COLUMNS}
          FROM eligible
          WHERE julianday(starts_at) = (
            SELECT MIN(julianday(starts_at)) FROM eligible
          )
          ORDER BY id
        `).bind(now).all<RaidCommandRecord>();

        const raids: RaidCommandRecord[] = [];

        for (const row of rows.results) {
          const raid = toRaid(row);

          if (raid !== null) raids.push(raid);
        }

        return raids;
      }),

    resolveCommandRaids: (
      selector: string | undefined,
      now: string,
      timeZone: string = GUILD_TIME_ZONE,
      viewer = "",
    ): Effect.Effect<readonly RaidCommandRecord[], D1Failed> =>
      Effect.gen(function* () {
        if (!validTimeZone(timeZone)) return [];
        let instant: Temporal.Instant;

        try {
          instant = Temporal.Instant.from(now);
        } catch {
          return [];
        }

        const normalized = selector?.trim().toLowerCase() ?? "next";

        if (/^\d+$/u.test(normalized)) {
          return yield* tryD1("raid.resolveCommandRaids.id", async () => {
            const row = await db.prepare(`SELECT ${RAID_COLUMNS} FROM raids WHERE id = ? AND ${heldRaidVisible()}`).bind(Number(normalized), viewer).first<RaidCommandRecord>();
            const raid = row === null ? null : toRaid(row);

            return raid === null ? [] : [raid];
          });
        }

        const dateRange = parseLocalDateRange(normalized, timeZone);

        if (dateRange !== null) {
          return yield* raidsBetween(dateRange.from, dateRange.to, true, viewer);
        }

        if (normalized === "both") {
          const [wednesday, sunday] = yield* Effect.all([
            nextByDay(instant, timeZone, 3),
            nextByDay(instant, timeZone, 7),
          ], { concurrency: "unbounded" });

          return [wednesday, sunday].filter((raid): raid is RaidCommandRecord => raid !== null).sort((a, b) => a.starts_at.localeCompare(b.starts_at));
        }

        if (normalized === "wed" || normalized === "wednesday") {
          const raid = yield* nextByDay(instant, timeZone, 3);

          return raid === null ? [] : [raid];
        }

        if (normalized === "sun" || normalized === "sunday") {
          const raid = yield* nextByDay(instant, timeZone, 7);

          return raid === null ? [] : [raid];
        }

        if (normalized !== "next") return [];

        return yield* tryD1("raid.resolveCommandRaids.next", async () => {
          const rows = await db.prepare(`
            SELECT ${RAID_COLUMNS} FROM raids
            WHERE status <> 'cancelled' AND starts_at > ? AND ${heldRaidVisible()}
            ORDER BY starts_at, id LIMIT 1
          `).bind(now, "").all<RaidCommandRecord>();

          const raid = rows.results[0];

          if (raid === undefined) return [];
          const parsed = toRaid(raid);

          return parsed === null ? [] : [parsed];
        });
      }),

    createRaid: (actor: Actor, input: CreateRaidInput): Effect.Effect<CreateRaidOutcome, D1Failed> =>
      Effect.gen(function* () {
        if (!isValidCreateRaidInput(actor, input)) return { kind: "invalid" };

        if (!(yield* canCreateOrCancel(actor.member_id))) return { kind: "not_authorized" };

        const result = yield* tryD1("raid.createRaid.insert", () =>
          db.prepare(`
            INSERT OR IGNORE INTO raids (starts_at, ends_at, instance, title, size, is_optional, status, season_id)
            SELECT ?, ?, ?, ?, ?, ?, 'planned', (SELECT id FROM qm_seasons WHERE status = 'open')
            WHERE ${SERVING_OFFICER_SQL}
          `).bind(input.startsAt, input.endsAt, input.instance, input.title.trim(), input.size, input.isOptional ? 1 : 0, actor.member_id).run(),
        );

        if (result.meta.changes !== 1) {
          const raid = yield* tryD1("raid.createRaid.existing", async () => {
            const existing = await db.prepare(`SELECT ${RAID_COLUMNS} FROM raids WHERE starts_at = ?`).bind(input.startsAt).first<RaidCommandRecord>();

            return existing === null ? null : toRaid(existing);
          });

          return { kind: "duplicate", raid };
        }

        const raid = yield* readRaid(result.meta.last_row_id);

        if (raid === null) return { kind: "invalid" };

        if (!input.isOptional) {
          const crew = crewOfRaidTitle(raid.title);
          const day = guildLocalDateOrPrefix(raid.starts_at);

          yield* tryD1("raid.createRaid.defaultSignups", () =>
            db.prepare(`
              INSERT OR IGNORE INTO signups (raid_id, member_id, character_id, state, updated_at)
              SELECT ?, m.id, c.id, CASE WHEN m.rank = 'reserve' THEN 'reserve' ELSE 'in' END, ?
              FROM members m JOIN characters c ON c.member_id = m.id AND c.is_main = 1 AND c.archived_at IS NULL
              WHERE ${DEFAULT_MEMBER_SQL} AND c.role IN ('tank', 'healer', 'melee', 'ranged')
                AND NOT EXISTS (SELECT 1 FROM absences a WHERE a.member_id = m.id AND a.from_date <= ? AND a.to_date >= ?)
                AND EXISTS (SELECT 1 FROM raids WHERE id = ? AND status = 'planned' AND is_optional = 0)
            `).bind(raid.id, input.now, crew, crew, day, day, raid.id).run(),
          );

          yield* tryD1("raid.createRaid.defaultResponses", () =>
            db.prepare(`
              INSERT OR IGNORE INTO raid_member_responses (raid_id, member_id, state, decision_seq, source, updated_at)
              SELECT s.raid_id, s.member_id, 'pending', NULL, 'roster', ?
              FROM signups AS s
              WHERE s.raid_id = ?
            `).bind(input.now, raid.id).run(),
          );
        }

        return { kind: "created", raid };
      }),

    signup: (actor: Actor, input: SignupInput): Effect.Effect<SignupOutcome, D1Failed> =>
      Effect.gen(function* () {
        if (!isValidSignupRoleAndState(input)) return "role_mismatch";

        if (!(yield* canSignUp(actor.member_id, input.raidId))) return "not_authorized";
        const raid = yield* readRaid(input.raidId);
        const windowFailure = signupWindowFailure(raid, input.now, input.cutoffAt);

        if (windowFailure !== null) return windowFailure;

        const character = yield* tryD1("raid.signup.character", () =>
          db.prepare(`
            SELECT 1 AS ok FROM characters
            WHERE id = ? AND member_id = ? AND archived_at IS NULL AND role = ?
          `).bind(input.characterId, actor.member_id, input.role).first<PermissionRow>(),
        );

        if (character === null) {
          const owned = yield* tryD1("raid.signup.ownedCharacter", () =>
            db.prepare("SELECT 1 AS ok FROM characters WHERE id = ? AND member_id = ? AND archived_at IS NULL").bind(input.characterId, actor.member_id).first<PermissionRow>(),
          );

          return owned === null ? "no_character" : "role_mismatch";
        }

        const receipt = input.receipt;

        const statements: D1PreparedStatement[] = [
          stmt(db, `
            INSERT INTO signups (raid_id, member_id, character_id, state, updated_at)
            SELECT ?, ?, ?, ?, ?
            WHERE EXISTS (
              SELECT 1 FROM members WHERE id = ? AND left_at IS NULL
                AND ${signupRankSql("rank", RAID_IS_OPTIONAL_SQL)}
            )
              AND EXISTS (
                SELECT 1 FROM raids WHERE id = ? AND status NOT IN ('cancelled', 'done')
                  AND starts_at > ? AND ? < ?
              )
              AND EXISTS (
                SELECT 1 FROM characters WHERE id = ? AND member_id = ? AND archived_at IS NULL AND role = ?
              )
              AND NOT EXISTS (
                SELECT 1 FROM raid_member_responses
                WHERE raid_id = ? AND member_id = ? AND state <> 'pending' AND julianday(updated_at) > julianday(?)
              )
              ${receipt === undefined ? "" : "AND NOT EXISTS (SELECT 1 FROM legacy_raid_signup_receipts WHERE raid_id = ? AND member_id = ? AND operation_id = ?)"}
            ON CONFLICT(raid_id, member_id) DO UPDATE SET
              character_id = excluded.character_id,
              state = excluded.state,
              updated_at = excluded.updated_at,
              roster_omitted_at = NULL,
              raid_group = CASE
                WHEN excluded.state IN ('in', 'late') AND signups.state IN ('in', 'late') THEN signups.raid_group
                ELSE NULL
              END
          `, [
            input.raidId, actor.member_id, input.characterId, input.state, input.now,
            actor.member_id, input.raidId, input.raidId, input.now, input.now, input.cutoffAt,
            input.characterId, actor.member_id, input.role,
            input.raidId, actor.member_id, input.now,
            ...(receipt === undefined ? [] : [input.raidId, actor.member_id, receipt.operationId]),
          ]),
          stmt(db, `
            INSERT INTO raid_member_responses (raid_id, member_id, state, decision_seq, source, updated_at)
            SELECT ?, ?, 'confirmed', NULL, 'signup', ?
            WHERE changes() > 0
            ON CONFLICT(raid_id, member_id) DO UPDATE SET
              state = 'confirmed',
              source = 'signup',
              updated_at = excluded.updated_at
            WHERE raid_member_responses.state = 'pending'
              OR julianday(excluded.updated_at) >= julianday(raid_member_responses.updated_at)
          `, [input.raidId, actor.member_id, input.now]),
        ];

        if (receipt !== undefined) {
          statements.push(stmt(db, `
            INSERT INTO legacy_raid_signup_receipts (raid_id, member_id, operation_id, digest, outcome, placement, created_at)
            SELECT r.id, m.id, ?, ?, 'signed', 'confirmed', ?
            FROM raids AS r
            JOIN members AS m ON m.id = ?
            WHERE r.id = ? AND changes() > 0
          `, [receipt.operationId, receipt.digest, input.now, actor.member_id, input.raidId]));
        }

        const results = yield* tryD1("raid.signup.batch", () => runStatements(db, statements));

        return (results[0]?.meta.changes ?? 0) > 0 ? "signed" : "closed";
      }),

    withdrawSignup: (actor: Actor, raidId: number, now: string, cutoffAt: string, receipt?: LegacySignupReceiptWrite): Effect.Effect<SignupOutcome, D1Failed> =>
      Effect.gen(function* () {
        if (!(yield* activeMember(actor.member_id))) return "not_authorized";
        const raid = yield* readRaid(raidId);
        const windowFailure = signupWindowFailure(raid, now, cutoffAt);

        if (windowFailure !== null) return windowFailure;

        const statements: D1PreparedStatement[] = [
          stmt(db, `
            UPDATE signups SET state = 'out', raid_group = NULL, updated_at = ?, roster_omitted_at = NULL
            WHERE raid_id = ? AND member_id = ?
              AND EXISTS (SELECT 1 FROM members WHERE id = ? AND left_at IS NULL)
              AND EXISTS (SELECT 1 FROM raids WHERE id = ? AND status NOT IN ('cancelled', 'done') AND starts_at > ?)
              AND NOT EXISTS (
                SELECT 1 FROM raid_member_responses
                WHERE raid_id = ? AND member_id = ? AND state <> 'pending' AND julianday(updated_at) > julianday(?)
              )
              ${receipt === undefined ? "" : "AND NOT EXISTS (SELECT 1 FROM legacy_raid_signup_receipts WHERE raid_id = ? AND member_id = ? AND operation_id = ?)"}
          `, [
            now, raidId, actor.member_id, actor.member_id, raidId, now,
            raidId, actor.member_id, now,
            ...(receipt === undefined ? [] : [raidId, actor.member_id, receipt.operationId]),
          ]),
          stmt(db, `
            INSERT INTO raid_member_responses (raid_id, member_id, state, decision_seq, source, updated_at)
            SELECT ?, ?, 'away', NULL, 'withdraw', ?
            WHERE changes() > 0
            ON CONFLICT(raid_id, member_id) DO UPDATE SET
              state = 'away',
              source = 'withdraw',
              updated_at = excluded.updated_at
            WHERE raid_member_responses.state = 'pending'
              OR julianday(excluded.updated_at) >= julianday(raid_member_responses.updated_at)
          `, [raidId, actor.member_id, now]),
        ];

        if (receipt !== undefined) {
          statements.push(stmt(db, `
            INSERT INTO legacy_raid_signup_receipts (raid_id, member_id, operation_id, digest, outcome, placement, created_at)
            SELECT r.id, m.id, ?, ?, 'withdrawn', NULL, ?
            FROM raids AS r
            JOIN members AS m ON m.id = ?
            WHERE r.id = ? AND changes() > 0
          `, [receipt.operationId, receipt.digest, now, actor.member_id, raidId]));
        }

        const results = yield* tryD1("raid.withdrawSignup.batch", () => runStatements(db, statements));

        return (results[0]?.meta.changes ?? 0) > 0 ? "withdrawn" : "no_character";
      }),

    declineRaid: (actor: Actor, raidId: number, now: string, cutoffAt: string, receipt?: LegacySignupReceiptWrite): Effect.Effect<SignupOutcome, D1Failed> =>
      Effect.gen(function* () {
        if (!(yield* canSignUp(actor.member_id, raidId))) return "not_authorized";
        const raid = yield* readRaid(raidId);
        const windowFailure = signupWindowFailure(raid, now, cutoffAt);

        if (windowFailure !== null) return windowFailure;

        const statements: D1PreparedStatement[] = [
          stmt(db, `
            INSERT OR IGNORE INTO signups (raid_id, member_id, character_id, state, updated_at)
            SELECT ?, ?, NULL, 'out', ?
            WHERE NOT EXISTS (
              SELECT 1 FROM raid_member_responses
              WHERE raid_id = ? AND member_id = ? AND state <> 'pending' AND julianday(updated_at) > julianday(?)
            )
              ${receipt === undefined ? "" : "AND NOT EXISTS (SELECT 1 FROM legacy_raid_signup_receipts WHERE raid_id = ? AND member_id = ? AND operation_id = ?)"}
          `, [raidId, actor.member_id, now, raidId, actor.member_id, now, ...(receipt === undefined ? [] : [raidId, actor.member_id, receipt.operationId])]),
          stmt(db, `
            INSERT INTO raid_member_responses (raid_id, member_id, state, decision_seq, source, updated_at)
            SELECT ?, ?, 'away', NULL, 'decline', ?
            WHERE NOT EXISTS (
              SELECT 1 FROM raid_member_responses
              WHERE raid_id = ? AND member_id = ? AND state <> 'pending' AND julianday(updated_at) > julianday(?)
            )
              ${receipt === undefined ? "" : "AND NOT EXISTS (SELECT 1 FROM legacy_raid_signup_receipts WHERE raid_id = ? AND member_id = ? AND operation_id = ?)"}
            ON CONFLICT(raid_id, member_id) DO UPDATE SET
              state = 'away',
              source = 'decline',
              updated_at = excluded.updated_at
            WHERE raid_member_responses.state = 'pending'
              OR julianday(excluded.updated_at) >= julianday(raid_member_responses.updated_at)
          `, [raidId, actor.member_id, now, raidId, actor.member_id, now, ...(receipt === undefined ? [] : [raidId, actor.member_id, receipt.operationId])]),
        ];

        if (receipt !== undefined) {
          statements.push(stmt(db, `
            INSERT INTO legacy_raid_signup_receipts (raid_id, member_id, operation_id, digest, outcome, placement, created_at)
            SELECT r.id, m.id, ?, ?, 'withdrawn', NULL, ?
            FROM raids AS r
            JOIN members AS m ON m.id = ?
            WHERE r.id = ? AND changes() > 0
          `, [receipt.operationId, receipt.digest, now, actor.member_id, raidId]));
        }

        const results = yield* tryD1("raid.declineRaid.batch", () => runStatements(db, statements));

        return (results[1]?.meta.changes ?? 0) > 0 ? "withdrawn" : "closed";
      }),

    readRoster: (actor: Actor, raidId: number, localDate: string): Effect.Effect<RaidRosterRecord | null, D1Failed> =>
      Effect.gen(function* () {
        if (!(yield* canSignUp(actor.member_id, raidId))) return null;
        const raid = yield* readRaid(raidId);

        if (raid === null) return null;

        const [signups, targets] = yield* Effect.all([
          readRosterSignups(raidId, localDate),
          readTargets(),
        ], { concurrency: "unbounded" });

        const members = signups.map((entry): RaidRosterMember => ({
          member_id: entry.member_id,
          display_name: entry.display_name,
          character_id: entry.character_id,
          character_name: entry.character_name,
          role: entry.role,
          state: entry.state,
          seat_kind: entry.seat_kind,
          absent: entry.absent,
          updated_at: entry.updated_at,
        }));

        const gaps: Record<RaidRole, number> = { tank: 0, healer: 0, melee: 0, ranged: 0 };

        for (const target of targets) {
          const count = signedForRole(members, target.role);
          gaps[target.role] = Math.max(0, target.raid_seats - count);
        }

        return { raid, members, targets, gaps };
      }),

    readDefaultCandidates,

    readDefaultRosterCandidates: (actor: Actor, raidId: number, localDate: string): Effect.Effect<readonly RaidDefaultCandidate[] | null, D1Failed> =>
      Effect.gen(function* () {
        if (!(yield* canCreateOrCancel(actor.member_id))) return null;
        const raid = yield* readRaid(raidId);

        return raid === null ? null : yield* readDefaultCandidates(raid, localDate);
      }),

    buildRosterProposal: (actor: Actor, input: BuildRosterInput): Effect.Effect<BuildRosterOutcome, D1Failed> =>
      Effect.gen(function* () {
        const nowMs = Date.parse(input.now);
        const parsedChannel = parseCardChannelId(input.cardChannelId);

        if (input.proposalId.length === 0 || input.proposalId.length > 100 || !Number.isFinite(nowMs) || !parsedChannel.ok) return { kind: "invalid" };
        const cardChannelId = parsedChannel.channelId;

        if (!(yield* canCreateOrCancel(actor.member_id))) return { kind: "not_authorized" };
        const raid = yield* readRaid(input.raidId);

        if (raid === null) return { kind: "missing" };
        const unavailable = unavailableRaidOutcome(raid, nowMs);

        if (unavailable !== null) return unavailable;

        const existingRow = yield* tryD1("raid.buildRosterProposal.existing", () =>
          db.prepare("SELECT id FROM raid_roster_proposals WHERE raid_id = ? AND status = 'draft' AND expires_at > ? ORDER BY created_at DESC LIMIT 1").bind(input.raidId, input.now).first<{ readonly id: string }>(),
        );

        const named = input.seats === undefined ? null : yield* resolveNamedSeats(raid, input.localDate, input.seats);

        if (named !== null && !named.ok) return { kind: "invalid", reason: named.reason };

        if (named !== null && input.editing?.named === false) {
          const left = yield* tryD1("raid.buildRosterProposal.left", () =>
            db.prepare(`SELECT COALESCE(c.first_name || ' ' || c.last_name, m.display_name) AS name FROM signups s JOIN members m ON m.id = s.member_id AND m.left_at IS NULL
              LEFT JOIN characters c ON c.id = s.character_id WHERE s.raid_id = ? AND s.state IN ('reserve', 'tentative')
              AND s.member_id NOT IN (SELECT value FROM json_each(?)) ORDER BY m.display_name, m.id LIMIT 5`)
              .bind(raid.id, JSON.stringify(named.seats.map(seat => seat.member_id))).all<{ readonly name: string }>(),
          );

          if (left.results.length > 0) return { kind: "invalid", reason: `Confirm would mark these signups out. Send the full list first. Nothing changed. ${left.results.map(row => row.name).join(", ")}` };
        }

        const namedRetry = (): Effect.Effect<BuildRosterOutcome | null, D1Failed> =>
          Effect.gen(function* () {
            if (named === null || !named.ok) return null;
            const reused = yield* readProposal(input.proposalId);

            if (reused === null) return null;

            const live = reused.raid_id === raid.id && reused.status === "draft" && Date.parse(reused.expires_at) > nowMs
              && reused.named && sameSeats(reused, named.seats) && !(yield* draftIsStale(reused.id, raid, input.localDate));

            if (live && cardChannelId !== null) yield* ensurePendingCardIntent(reused.id, cardChannelId, actor.member_id, input.now);

            return live ? { kind: "existing", proposal: reused } : { kind: "invalid", reason: "This roster request cannot be used again. Send the list as a new request." };
          });

        const reused = yield* namedRetry();

        if (reused !== null) return reused;

        const expectedDraft = input.expectedDraft;

        if (expectedDraft !== undefined && (existingRow?.id ?? null) !== (expectedDraft?.id ?? null)) return { kind: "invalid", reason: ROSTER_CHANGED_REASON };
        const proposalMembers = named === null ? yield* defaultSeats(raid, input.localDate) : named.seats;

        if (existingRow !== null) {
          const existing = yield* readProposal(existingRow.id);

          if (existing === null) return { kind: "invalid" };

          if (expectedDraft !== undefined && expectedDraft !== null && !sameDraftSnapshot(existing, expectedDraft)) {
            return { kind: "invalid", reason: ROSTER_CHANGED_REASON };
          }

          if (!(yield* draftIsStale(existing.id, raid, input.localDate))) {
            const keep = named === null ? existing.named || seatsSameMembers(existing, proposalMembers) : existing.named && sameSeats(existing, named.seats);

            if (keep) {
              if (cardChannelId !== null) yield* ensurePendingCardIntent(existing.id, cardChannelId, actor.member_id, input.now);

              return { kind: "existing", proposal: existing };
            }
          }
        }

        const batch = db.batch;

        if (batch === undefined) {
          return yield* Effect.fail(new D1Failed({
            operation: "raid.buildRosterProposal",
            cause: new RaidStoreError({ reason: "D1 batch support is required for roster proposal writes." }),
          }));
        }

        const editing = input.editing;
        const expected = editing?.members.map(member => [member.member_id, member.seat_kind]);
        const guarded = expectedDraft !== undefined;
        const retire = editing !== undefined || (expectedDraft !== undefined && expectedDraft !== null);
        const expectedSeats = expectedDraft?.seats ?? [];

        const guardValues: readonly D1Value[] = [actor.member_id, ...plannedRaidSnapshotValues(raid, input.now)];

        const built: readonly D1Result[] = yield* tryD1("raid.buildRosterProposal.batch", () => {
          const build: D1PreparedStatement[] = [
            stmt(db, `
              UPDATE raid_roster_proposals
              SET status = 'superseded',
                  card_intent_state = CASE WHEN card_intent_state = 'pending' THEN 'skipped' ELSE card_intent_state END,
                  card_intent_updated_at = CASE WHEN card_intent_state = 'pending' THEN ? ELSE card_intent_updated_at END
              WHERE raid_id = ? AND status = 'draft'
                AND NOT EXISTS (SELECT 1 FROM raid_roster_proposals WHERE id = ?)
                AND ${SERVING_OFFICER_SQL}
                AND ${PLANNED_RAID_SNAPSHOT_SQL}
                AND (? IS NULL OR (id = ? AND expires_at > ? AND NOT EXISTS (
                  SELECT member_id, seat_kind FROM raid_roster_proposal_members WHERE proposal_id = raid_roster_proposals.id
                  EXCEPT SELECT value ->> 0, value ->> 1 FROM json_each(?)
                )))
                AND (? = 0 OR (? IS NULL AND expires_at <= ?) OR (
                  id = ?
                  AND expires_at > ?
                  AND (SELECT COUNT(*) FROM raid_roster_proposal_members WHERE proposal_id = raid_roster_proposals.id) = ?
                  AND NOT EXISTS (
                    SELECT member_id, character_id, seat_kind, role, raid_group, seat_order
                    FROM raid_roster_proposal_members
                    WHERE proposal_id = raid_roster_proposals.id
                    EXCEPT
                    SELECT value ->> 0, value ->> 1, value ->> 2, value ->> 3, value ->> 4, value ->> 5
                    FROM json_each(?)
                  )
                ))
            `, [
              input.now,
              input.raidId,
              input.proposalId,
              ...guardValues,
              editing?.id ?? null,
              editing?.id ?? null,
              input.now,
              JSON.stringify(expected ?? []),
              guarded ? 1 : 0,
              expectedDraft?.id ?? null,
              input.now,
              expectedDraft?.id ?? null,
              input.now,
              expectedSeats.length,
              JSON.stringify(expectedSeats),
            ]),
            stmt(db, `
              INSERT INTO raid_roster_proposals (
                id, raid_id, created_by, status, expires_at, created_at,
                card_channel_id, card_actor_id, card_intent_state, card_intent_updated_at
              )
              SELECT ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?
              WHERE ${SERVING_OFFICER_SQL}
                AND ${PLANNED_RAID_SNAPSHOT_SQL}
                AND (? = 0 OR changes() = 1)
                AND NOT EXISTS (SELECT 1 FROM raid_roster_proposals WHERE id = ? OR (raid_id = ? AND status = 'draft'))
            `, [
              input.proposalId,
              input.raidId,
              actor.member_id,
              input.expiresAt,
              input.now,
              cardChannelId,
              cardChannelId === null ? null : actor.member_id,
              cardChannelId === null ? null : "pending",
              cardChannelId === null ? null : input.now,
              ...guardValues,
              retire ? 1 : 0,
              input.proposalId,
              input.raidId,
            ]),
          ];

          for (const member of proposalMembers) {
            build.push(stmt(db, `
              INSERT INTO raid_roster_proposal_members
                (proposal_id, raid_id, member_id, character_id, role, seat_kind, seat_order, raid_group, expected_state, expected_updated_at)
              SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
              WHERE EXISTS (SELECT 1 FROM raid_roster_proposals WHERE id = ? AND status = 'draft') AND changes() = 1
            `, [input.proposalId, input.raidId, member.member_id, member.character_id, member.role, member.seat_kind, member.seat_order, member.raid_group ?? null, member.expected_state, member.expected_updated_at, input.proposalId]));
          }

          return batch.call(db, build);
        });

        if (built[1]?.meta.changes !== 1) {
          if (!(yield* canCreateOrCancel(actor.member_id))) return { kind: "not_authorized" };
          const currentRaid = yield* readRaid(input.raidId);

          if (currentRaid === null) return { kind: "missing" };
          const currentUnavailable = unavailableRaidOutcome(currentRaid, nowMs);

          if (currentUnavailable !== null) return currentUnavailable;

          if (!sameRaidSnapshot(raid, currentRaid)) return { kind: "invalid", reason: ROSTER_CHANGED_REASON };

          const concurrent = yield* namedRetry();

          if (concurrent !== null) return concurrent;

          if (editing) return { kind: "invalid", reason: "The proposal changed. Read the latest roster before you edit it." };

          return { kind: "invalid", reason: ROSTER_CHANGED_REASON };
        }

        const proposal = yield* readProposal(input.proposalId);

        return proposal === null ? { kind: "invalid" } : { kind: "created", proposal };
      }),

    createProposalAction: (actor: Actor, input: CreateActionInput): Effect.Effect<ActionOutcome, D1Failed> =>
      Effect.gen(function* () {
        if (input.id.length === 0 || input.id.length > 100) return "expired";

        const proposal = yield* tryD1("raid.createProposalAction.proposal", () =>
          db.prepare("SELECT id, created_by, status, expires_at FROM raid_roster_proposals WHERE id = ?").bind(input.proposalId).first<{ readonly id: string; readonly created_by: string; readonly status: string; readonly expires_at: string }>(),
        );

        if (proposal === null) return "missing";

        if (input.actorId !== actor.member_id || proposal.status !== "draft" || !(yield* canCreateOrCancel(actor.member_id))) return "not_authorized";

        if (Date.parse(input.now) >= Date.parse(proposal.expires_at) || Date.parse(input.now) >= Date.parse(input.expiresAt)) return "expired";

        const result = yield* tryD1("raid.createProposalAction.insert", () =>
          db.prepare(`
            INSERT OR IGNORE INTO raid_command_actions
              (id, actor_id, proposal_id, action, payload, created_at, expires_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `).bind(input.id, actor.member_id, input.proposalId, input.action, input.payload, input.now, input.expiresAt).run(),
        );

        return result.meta.changes === 1 ? "created" : "existing";
      }),

    swapRosterProposal: (actor: Actor, input: SwapProposalInput): Effect.Effect<ProposalMutationOutcome, D1Failed> =>
      Effect.gen(function* () {
        const action = yield* readAction(input.actionId);

        if (action === null || action.proposal_id !== input.proposalId || action.action !== "swap" || !(yield* canCreateOrCancel(actor.member_id))) return "not_authorized";

        const nowMs = Date.parse(input.now);
        const parsedChannel = parseCardChannelId(input.cardChannelId);

        if (!parsedChannel.ok || !Number.isFinite(nowMs)) return "invalid_selection";

        if (action.consumed_at !== null) return "already_done";

        if (nowMs >= Date.parse(action.expires_at)) return "expired";

        const proposal = yield* tryD1("raid.swapRosterProposal.proposal", () =>
          db.prepare("SELECT id, status, expires_at FROM raid_roster_proposals WHERE id = ?").bind(input.proposalId).first<{ readonly id: string; readonly status: string; readonly expires_at: string }>(),
        );

        if (proposal === null) return "missing";

        if (proposal.status !== "draft") return "already_done";

        if (nowMs >= Date.parse(proposal.expires_at)) return "expired";

        const rows = yield* tryD1("raid.swapRosterProposal.members", () =>
          db.prepare(`
            SELECT p.member_id, m.display_name, p.character_id,
                   c.first_name || ' ' || c.last_name AS character_name,
                   p.role, p.seat_kind, p.seat_order, p.raid_group
            FROM raid_roster_proposal_members AS p
            JOIN members AS m ON m.id = p.member_id
            JOIN characters AS c ON c.id = p.character_id AND c.member_id = p.member_id
            WHERE p.proposal_id = ?
          `).bind(input.proposalId).all<ProposalMemberRow>(),
        );

        const main = resolveMemberRef(rows.results, input.mainMember);
        const reserve = resolveMemberRef(rows.results, input.reserveMember);

        if (main === null || reserve === null || main.member_id === reserve.member_id || main.seat_kind !== "main" || reserve.seat_kind !== "reserve" || main.role !== reserve.role) return "invalid_selection";

        const cardChannelId = parsedChannel.channelId;

        if (cardChannelId !== null && db.batch === undefined) {
          return yield* Effect.fail(new D1Failed({
            operation: "raid.swapRosterProposal",
            cause: new RaidStoreError({ reason: "D1 batch support is required for roster proposal writes." }),
          }));
        }

        const results = yield* tryD1("raid.swapRosterProposal.batch", () => {
          const intentStatement = cardChannelId === null
            ? stmt(db, `
                UPDATE raid_roster_proposals
                SET card_intent_state = 'skipped',
                    card_intent_updated_at = ?
                WHERE id = ? AND card_intent_state = 'pending' AND changes() > 0
              `, [input.now, input.proposalId])
            : stmt(db, `
                UPDATE raid_roster_proposals
                SET card_channel_id = ?,
                    card_actor_id = ?,
                    card_intent_state = 'pending',
                    card_intent_attempts = 0,
                    card_intent_updated_at = ?
                WHERE id = ? AND changes() > 0
              `, [cardChannelId, actor.member_id, input.now, input.proposalId]);

          return runStatements(db, [
            stmt(db, `
              UPDATE raid_roster_proposal_members
              SET seat_kind = CASE WHEN member_id = ? THEN 'reserve' ELSE 'main' END,
                  seat_order = CASE WHEN member_id = ? THEN ? ELSE ? END,
                  raid_group = CASE WHEN member_id = ? THEN NULL ELSE ? END
              WHERE proposal_id = ? AND member_id IN (?, ?)
                AND EXISTS (SELECT 1 FROM raid_roster_proposal_members WHERE proposal_id = ? AND member_id = ? AND seat_kind = 'main' AND raid_group IS ?)
                AND EXISTS (SELECT 1 FROM raid_roster_proposals WHERE id = ? AND status = 'draft' AND expires_at > ?)
                AND EXISTS (
                  SELECT 1 FROM raid_command_actions
                  WHERE id = ? AND ${SERVING_OFFICER_SQL} AND action = 'swap' AND consumed_at IS NULL AND expires_at > ?
                )
            `, [main.member_id, main.member_id, reserve.seat_order, main.seat_order, main.member_id, main.raid_group, input.proposalId, main.member_id, reserve.member_id, input.proposalId, main.member_id, main.raid_group, input.proposalId, input.now, input.actionId, actor.member_id, input.now]),
            stmt(db, "UPDATE raid_command_actions SET consumed_at = ? WHERE proposal_id = ? AND consumed_at IS NULL AND changes() = 2", [input.now, input.proposalId]),
            intentStatement,
          ]);
        });

        return results[0]?.meta.changes === 2
          && (results[1]?.meta.changes ?? 0) > 0
          && (cardChannelId === null || results[2]?.meta.changes === 1)
          ? "updated"
          : "already_done";
      }),

    confirmRosterProposal: (actor: Actor, input: ConfirmProposalInput): Effect.Effect<ProposalMutationOutcome, D1Failed> =>
      Effect.gen(function* () {
        const action = yield* readAction(input.actionId);

        if (action === null || action.proposal_id !== input.proposalId || action.action !== "confirm" || !(yield* canCreateOrCancel(actor.member_id))) return "not_authorized";

        if (action.consumed_at !== null) return "already_done";

        if (Date.parse(input.now) >= Date.parse(action.expires_at)) return "expired";

        const proposal = yield* tryD1("raid.confirmRosterProposal.proposal", () =>
          db.prepare("SELECT id, raid_id, status, expires_at FROM raid_roster_proposals WHERE id = ?").bind(input.proposalId).first<{ readonly id: string; readonly raid_id: number; readonly status: string; readonly expires_at: string }>(),
        );

        if (proposal === null) return "missing";

        if (proposal.status === "superseded") return "expired";

        if (proposal.status !== "draft") return "already_done";

        if (Date.parse(input.now) >= Date.parse(proposal.expires_at)) return "expired";
        const raid = yield* readRaid(proposal.raid_id);

        if (raid === null) return "missing";

        const members = yield* tryD1("raid.confirmRosterProposal.members", () =>
          db.prepare("SELECT member_id, character_id, seat_kind, raid_group, expected_state, expected_updated_at FROM raid_roster_proposal_members WHERE proposal_id = ? ORDER BY member_id").bind(input.proposalId).all<{ readonly member_id: string; readonly character_id: number; readonly seat_kind: string; readonly raid_group: number | null; readonly expected_state: string; readonly expected_updated_at: string }>(),
        );

        const results = yield* tryD1("raid.confirmRosterProposal.batch", () => {
          const statements: D1PreparedStatement[] = [stmt(db, `
            UPDATE raid_roster_proposals
            SET status = 'confirmed',
                confirmed_by = ?,
                confirmed_at = ?,
                card_intent_state = CASE WHEN card_intent_state = 'pending' THEN 'skipped' ELSE card_intent_state END,
                card_intent_updated_at = CASE WHEN card_intent_state = 'pending' THEN ? ELSE card_intent_updated_at END
            WHERE id = ? AND status = 'draft' AND expires_at > ?
              AND EXISTS (SELECT 1 FROM raids WHERE raids.id = raid_roster_proposals.raid_id AND raids.status = 'planned' AND julianday(raids.starts_at) > julianday(?))
              AND NOT ${STALE_PROPOSAL_SQL}
              AND ${SERVING_OFFICER_SQL}
              AND EXISTS (SELECT 1 FROM raid_command_actions WHERE id = ? AND proposal_id = raid_roster_proposals.id AND action = 'confirm' AND consumed_at IS NULL AND expires_at > ?)
          `, [actor.member_id, input.now, input.now, input.proposalId, input.now, input.now, ...staleValues(raid, guildLocalDateOrPrefix(raid.starts_at)), actor.member_id, input.actionId, input.now])];

          const confirmedHere = "EXISTS (SELECT 1 FROM raid_roster_proposals WHERE id = ? AND status = 'confirmed' AND confirmed_by = ? AND confirmed_at = ?)";
          const confirmedValues = [input.proposalId, actor.member_id, input.now];
          const named = members.results.some(member => member.expected_state.startsWith(NAMED_PREFIX));
          const grouped = members.results.some(member => member.raid_group !== null);

          if (grouped) {
            statements.push(stmt(db, `
              UPDATE signups SET raid_group = NULL
              WHERE raid_id = ? AND raid_group IS NOT NULL
                AND member_id NOT IN (SELECT member_id FROM raid_roster_proposal_members WHERE proposal_id = ?)
                AND ${confirmedHere}
            `, [proposal.raid_id, input.proposalId, ...confirmedValues]));
          }

          statements.push(stmt(db, `
            UPDATE signups SET state = 'out', raid_group = NULL, updated_at = ?, roster_omitted_at = ?
            WHERE raid_id = ? AND (state IN ('in', 'late') OR (? = 1 AND state IN ('reserve', 'tentative')))
              AND member_id NOT IN (SELECT member_id FROM raid_roster_proposal_members WHERE proposal_id = ?)
              AND updated_at <= (SELECT created_at FROM raid_roster_proposals WHERE id = ?)
              AND ${confirmedHere}
          `, [input.now, input.now, proposal.raid_id, named ? 1 : 0, input.proposalId, input.proposalId, ...confirmedValues]));

          for (const member of members.results) {
            if (member.seat_kind !== "main" && member.seat_kind !== "reserve") continue;
            const expected = baseState(member.expected_state);
            const state = member.seat_kind === "reserve" ? "reserve" : expected === "late" ? "late" : "in";

            if (expected === NO_SIGNUP) {
              statements.push(stmt(db, `
                INSERT OR IGNORE INTO signups (raid_id, member_id, character_id, state, updated_at, raid_group)
                SELECT ?, ?, ?, ?, ?, ? WHERE ${confirmedHere}
              `, [proposal.raid_id, member.member_id, member.character_id, state, input.now, member.raid_group, ...confirmedValues]));
            } else {
              statements.push(stmt(db, `
                UPDATE signups SET state = ?, updated_at = ?, roster_omitted_at = NULL${grouped ? ", raid_group = ?" : ", raid_group = CASE WHEN ? IN ('in', 'late') AND state IN ('in', 'late') THEN raid_group ELSE NULL END"}
                WHERE raid_id = ? AND member_id = ? AND character_id = ? AND state = ? AND updated_at = ?
                  AND ${confirmedHere}
              `, [state, input.now, ...grouped ? [member.raid_group] : [state], proposal.raid_id, member.member_id, member.character_id, expected, member.expected_updated_at, ...confirmedValues]));
            }

            statements.push(stmt(db, `
              INSERT OR IGNORE INTO raid_member_responses (raid_id, member_id, state, decision_seq, source, updated_at)
              SELECT ?, ?, 'pending', NULL, 'roster', ? WHERE ${confirmedHere}
            `, [proposal.raid_id, member.member_id, input.now, ...confirmedValues]));
          }

          statements.push(stmt(db, `
            UPDATE raid_command_actions SET consumed_at = ?
            WHERE id = ? AND proposal_id = ? AND consumed_at IS NULL AND ${confirmedHere}
          `, [input.now, input.actionId, input.proposalId, ...confirmedValues]));

          return runStatements(db, statements);
        });

        if (results[0]?.meta.changes === 1) return "updated";

        const current = yield* tryD1("raid.confirmRosterProposal.current", () =>
          db.prepare("SELECT status FROM raid_roster_proposals WHERE id = ?").bind(input.proposalId).first<{ readonly status: string }>(),
        );

        if (current?.status === "confirmed") return "already_done";

        return current?.status === "superseded" ? "expired" : "stale";
      }),

    recordAttendance: (actor: Actor, input: AttendanceInput): Effect.Effect<AttendanceOutcome, D1Failed> =>
      Effect.gen(function* () {
        if (!isAttendanceStatus(input.status)) return "invalid_minutes";
        const raid = yield* readRaid(input.raidId);

        if (raid === null) return "missing_raid";

        if (raid.status === "cancelled") return "cancelled";

        if (Date.parse(raid.starts_at) > Date.parse(input.now)) return "future";

        if (input.minutes !== null && (!Number.isSafeInteger(input.minutes) || input.minutes < 0 || input.minutes > 120)) return "invalid_minutes";

        if ((input.status === "present" && input.minutes !== null && input.minutes !== 120)
          || ((input.status === "no_show" || input.status === "reserve_unused" || input.status === "excused") && input.minutes !== null)
          || ((input.status === "late" || input.status === "left_early") && (input.minutes === null || input.minutes < 1 || input.minutes >= 120))) return "invalid_minutes";
        const minutes = input.status === "present" && input.minutes === null ? 120 : input.minutes;

        const saved = yield* tryD1("raid.recordAttendance.upsert", () =>
          db.prepare(`
            INSERT INTO attendance (raid_id, member_id, character_id, status, minutes, recorded_by, recorded_at)
            SELECT ?, s.member_id, s.character_id, ?, ?, ?, ?
            FROM signups AS s
            JOIN members AS target ON target.id = s.member_id AND target.left_at IS NULL
            JOIN characters AS c ON c.id = s.character_id AND c.member_id = s.member_id AND c.archived_at IS NULL
            WHERE s.raid_id = ? AND s.member_id = ? AND s.state IN ('in', 'late', 'reserve')
              AND EXISTS (SELECT 1 FROM raids WHERE raids.id = s.raid_id AND raids.status <> 'cancelled' AND raids.starts_at <= ?)
              AND EXISTS (
                SELECT 1 FROM members AS recorder
                WHERE recorder.id = ? AND recorder.left_at IS NULL
                  AND ${raidLeadSql("recorder")}
              )
            ON CONFLICT(raid_id, member_id) DO UPDATE SET
              character_id = excluded.character_id, status = excluded.status, minutes = excluded.minutes,
              recorded_by = excluded.recorded_by, recorded_at = excluded.recorded_at, source = 'officer', spans = NULL
            RETURNING raid_id
          `).bind(input.raidId, input.status, minutes, actor.member_id, input.now, input.raidId, input.memberId, input.now, actor.member_id).first<{ readonly raid_id: number }>(),
        );

        if (saved !== null) return "recorded";
        const authorized = yield* canOfficer(actor.member_id);

        return authorized ? "invalid_target" : "not_authorized";
      }),

    readAttendance: (actor: Actor, raidId: number): Effect.Effect<readonly AttendanceRow[] | null, D1Failed> =>
      Effect.gen(function* () {
        if (!(yield* canOfficer(actor.member_id))) return null;

        const rows = yield* tryD1("raid.readAttendance.query", () =>
          db.prepare(`
            SELECT a.member_id, m.display_name, a.character_id,
                   CASE WHEN c.id IS NULL THEN NULL ELSE c.first_name || ' ' || c.last_name END AS character_name,
                   a.status, a.minutes, a.recorded_by, a.recorded_at, a.source, s.state AS signup
            FROM attendance AS a
            JOIN members AS m ON m.id = a.member_id
            LEFT JOIN characters AS c ON c.id = a.character_id AND c.member_id = a.member_id
            LEFT JOIN signups AS s ON s.raid_id = a.raid_id AND s.member_id = a.member_id
            WHERE a.raid_id = ? ORDER BY m.display_name, a.member_id
          `).bind(raidId).all<Omit<AttendanceRow, "status"> & { readonly status: string }>(),
        );

        const output: AttendanceRow[] = [];

        for (const row of rows.results) {
          const status = toAttendanceStatus(row.status);

          if (status !== null) output.push({ ...row, status });
        }

        return output;
      }),

    addonAttendance: (actor: Actor) => tryD1("raid.addonAttendance", async () =>
      (await db.prepare(`WITH records AS (
          SELECT raid_id FROM attendance WHERE member_id = ?1
          UNION SELECT raid_id FROM raid_bench_marks WHERE member_id = ?1
        )
        SELECT r.id AS raid, COALESCE(NULLIF(r.title, ''), r.instance) AS title, r.starts_at,
          COALESCE(a.status, 'bench') AS status, a.minutes, COALESCE(b.to_minute - b.from_minute, 0) AS bench_minutes
        FROM records JOIN raids r ON r.id = records.raid_id
        JOIN members m ON m.id = ?1 AND m.left_at IS NULL
        LEFT JOIN attendance a ON a.raid_id = r.id AND a.member_id = m.id
        LEFT JOIN raid_bench_marks b ON b.raid_id = r.id AND b.member_id = m.id
        WHERE r.is_optional = 0 AND r.status <> 'cancelled' AND r.held_until IS NULL
        ORDER BY r.starts_at DESC, r.id DESC LIMIT 10`).bind(actor.member_id)
        .all<MemberAttendanceRaid & { readonly bench_minutes: number }>()).results),

    readMemberAttendance: (actor: Actor, limit: number): Effect.Effect<MemberAttendanceRead, D1Failed> =>
      Effect.gen(function* () {
        const fail = (reason: string): Effect.Effect<never, D1Failed> =>
          Effect.fail(new D1Failed({ operation: "raid.readMemberAttendance", cause: new RaidStoreError({ reason }) }));

        if (actor.member_id.trim().length === 0) return yield* fail("actor must be identified");

        if (!Number.isInteger(limit) || limit < 1 || limit > MAX_MEMBER_ATTENDANCE_LIMIT) {
          return yield* fail(`limit must be an integer between 1 and ${MAX_MEMBER_ATTENDANCE_LIMIT}`);
        }

        const rows = yield* tryD1("raid.readMemberAttendance.query", () =>
          db.prepare(`
            WITH caller AS (
              SELECT 1 AS ok
              FROM members
              WHERE id = ? AND left_at IS NULL
            ),
            totals AS (
              SELECT 'total' AS kind, NULL AS raid, NULL AS title, NULL AS starts_at, a.status AS status, NULL AS minutes, COUNT(*) AS n
              FROM attendance a
              WHERE a.member_id = ?
                AND ${creditedAttendanceSql("a")}
                AND EXISTS (SELECT 1 FROM caller)
              GROUP BY a.status
            ),
            recent AS (
              SELECT 'raid' AS kind, r.id AS raid, CASE WHEN r.title <> '' THEN r.title ELSE r.instance END AS title, r.starts_at AS starts_at, a.status AS status, a.minutes AS minutes, NULL AS n
              FROM attendance a JOIN raids r ON r.id = a.raid_id
              WHERE a.member_id = ?
                AND r.is_optional = 0
                AND EXISTS (SELECT 1 FROM caller)
              ORDER BY r.starts_at DESC, r.id DESC
              LIMIT ?
            )
            SELECT
              1 AS authorized,
              entry.kind,
              entry.raid,
              entry.title,
              entry.starts_at,
              entry.status,
              entry.minutes,
              entry.n
            FROM caller
            LEFT JOIN (
              SELECT kind, raid, title, starts_at, status, minutes, n FROM totals
              UNION ALL
              SELECT kind, raid, title, starts_at, status, minutes, n FROM recent
            ) AS entry ON 1 = 1
            ORDER BY
              CASE entry.kind WHEN 'total' THEN 0 WHEN 'raid' THEN 1 ELSE 2 END,
              CASE WHEN entry.kind = 'total' THEN entry.status END ASC,
              entry.starts_at DESC,
              entry.raid DESC
          `).bind(actor.member_id, actor.member_id, actor.member_id, limit).all<typeof guardedMemberAttendanceRow.Encoded>(),
        );

        if (rows.results.length === 0) return { status: "denied" };

        const totals: MemberAttendanceTotal[] = [];
        const raids: MemberAttendanceRaid[] = [];
        const totalCounts = new Map<string, number>();
        const raidStatusCounts = new Map<string, number>();
        const seenRaids = new Set<number>();
        let recorded = 0;

        for (const raw of rows.results) {
          const parsed = decodeGuardedMemberAttendanceRow(raw);

          if (Option.isNone(parsed)) return yield* fail("Member attendance read returned an unverified row");
          const row = parsed.value;

          if (row.kind === null) {
            if (
              rows.results.length !== 1
              || row.raid !== null
              || row.title !== null
              || row.starts_at !== null
              || row.status !== null
              || row.minutes !== null
              || row.n !== null
            ) {
              return yield* fail("Member attendance read returned an incomplete sentinel row");
            }

            return { status: "ok", raids: [], totals: [] };
          }

          if (row.kind === "total") {
            if (row.status === null || row.n === null || row.raid !== null || row.title !== null || row.starts_at !== null || row.minutes !== null) {
              return yield* fail("Member attendance read returned an incomplete total row");
            }

            if (totalCounts.has(row.status)) return yield* fail("Member attendance read returned a duplicate status total");
            totalCounts.set(row.status, row.n);
            totals.push({ status: row.status, n: row.n });
            recorded += row.n;
            continue;
          }

          if (row.raid === null || row.title === null || row.starts_at === null || row.status === null || row.n !== null) {
            return yield* fail("Member attendance read returned an incomplete raid row");
          }

          if (seenRaids.has(row.raid)) return yield* fail("Member attendance read returned a duplicate raid row");
          seenRaids.add(row.raid);
          raidStatusCounts.set(row.status, (raidStatusCounts.get(row.status) ?? 0) + 1);
          raids.push({ raid: row.raid, title: row.title, starts_at: row.starts_at, status: row.status, minutes: row.minutes });
        }

        if (raids.length !== Math.min(limit, recorded)) {
          return yield* fail("Member attendance read returned inconsistent totals and raids");
        }

        for (const [status, count] of raidStatusCounts) {
          if (count > (totalCounts.get(status) ?? 0)) {
            return yield* fail("Member attendance read returned a raid status missing from totals");
          }
        }

        return { status: "ok", raids, totals };
      }),

    resolveCommandRaidContext: (channelId: string | null, now: string): Effect.Effect<RaidCommandRecord | null, D1Failed> =>
      Effect.gen(function* () {
        if (channelId !== null && channelId.length > 0) {
          const linked = yield* tryD1("raid.resolveCommandRaidContext.linked", () =>
            db.prepare(`
              SELECT ${RAID_COLUMNS} FROM raids
              WHERE (discord_msg = ? OR discord_thread = ?) AND status <> 'cancelled'
              ORDER BY id DESC LIMIT 1
            `).bind(channelId, channelId).first<RaidCommandRecord>(),
          );

          if (linked !== null) return toRaid(linked);
        }

        const active = yield* tryD1("raid.resolveCommandRaidContext.active", () =>
          db.prepare(`
            SELECT ${RAID_COLUMNS} FROM raids
            WHERE starts_at <= ? AND ends_at > ? AND status IN ('planned', 'live')
            ORDER BY starts_at, id
          `).bind(now, now).all<RaidCommandRecord>(),
        );

        const raids: RaidCommandRecord[] = [];

        for (const row of active.results) {
          const raid = toRaid(row);

          if (raid !== null) raids.push(raid);
        }

        return raids.length === 1 ? raids[0] ?? null : null;
      }),

    cancelRaid: (actor: Actor, input: CancelRaidInput): Effect.Effect<CancelRaidOutcome, D1Failed> =>
      Effect.gen(function* () {
        if (input.reason.trim().length === 0 || input.reason.length > 500) return "not_cancellable";

        if (!(yield* canCreateOrCancel(actor.member_id))) return "not_authorized";
        const raid = yield* readRaid(input.raidId);

        if (raid === null) return "missing";

        if (raid.status === "cancelled") return "already_cancelled";

        if (raid.status !== "planned") return "not_cancellable";

        if (Date.parse(raid.starts_at) <= Date.parse(input.now)) return "past";

        const result = yield* tryD1("raid.cancelRaid.update", () =>
          db.prepare(`
            UPDATE raids SET status = 'cancelled', cancel_reason = ?, cancelled_by = ?, cancelled_at = ?
            WHERE id = ? AND status = 'planned' AND starts_at > ?
              AND ${SERVING_OFFICER_SQL}
          `).bind(input.reason.trim(), actor.member_id, input.now, input.raidId, input.now, actor.member_id).run(),
        );

        return result.meta.changes === 1 ? "cancelled" : "already_cancelled";
      }),

    isRosterProposalCardCurrent: (proposalId: string, revision: number, now: string): Effect.Effect<boolean, D1Failed> => {
      const nowMs = Date.parse(now);

      if (proposalId.length === 0 || !Number.isSafeInteger(revision) || revision < 0 || !Number.isFinite(nowMs)) return Effect.succeed(false);

      return tryD1("raid.isRosterProposalCardCurrent", async () => {
        const row = await db.prepare(`
          SELECT p.status,
                 p.expires_at,
                 r.status AS raid_status,
                 r.starts_at AS raid_starts_at,
                 (${consumedSwapCountSql("p.id")}) AS swaps
          FROM raid_roster_proposals AS p
          JOIN raids AS r ON r.id = p.raid_id
          WHERE p.id = ?
        `).bind(proposalId).first<RosterProposalDeliveryState>();

        if (row === null) return false;
        const expiresAtMs = Date.parse(row.expires_at);
        const startsAtMs = Date.parse(row.raid_starts_at);

        return row.status === "draft"
          && row.raid_status === "planned"
          && Number.isFinite(expiresAtMs) && expiresAtMs > nowMs
          && Number.isFinite(startsAtMs) && startsAtMs > nowMs
          && row.swaps === revision;
      });
    },

    listPendingRosterProposalCardIntents: (now: string, limit: number, retryDelayMs: number): Effect.Effect<readonly PendingRosterProposalCardIntent[], D1Failed> => {
      const cutoff = retryCutoff(now, retryDelayMs);

      if (cutoff === null || !Number.isInteger(limit) || limit <= 0) return Effect.succeed([]);

      return tryD1("raid.listPendingRosterProposalCardIntents", async () => {
        const rows = await db.prepare(`
          SELECT p.id, p.raid_id, p.created_by, p.card_channel_id, p.card_actor_id,
                 p.card_intent_attempts, p.card_intent_updated_at,
                 (${consumedSwapCountSql("p.id")}) AS revision
          FROM raid_roster_proposals AS p
          WHERE p.card_intent_state = 'pending'
            AND (
              p.card_intent_attempts = 0
              OR p.card_intent_updated_at IS NULL
              OR julianday(p.card_intent_updated_at) <= julianday(?)
            )
          ORDER BY COALESCE(p.card_intent_updated_at, p.created_at) ASC, p.created_at ASC, p.id ASC
          LIMIT ?
        `).bind(cutoff, limit).all<PendingRosterProposalCardIntent>();

        return rows.results;
      });
    },

    claimRosterProposalCardIntent: (
      proposalId: string,
      expectedAttempts: number,
      maxAttempts: number,
      now: string,
      retryDelayMs: number,
      expectedRevision = 0,
    ): Effect.Effect<boolean, D1Failed> => {
      const cutoff = retryCutoff(now, retryDelayMs);

      if (proposalId.length === 0 || cutoff === null
        || !Number.isInteger(expectedAttempts) || expectedAttempts < 0
        || !Number.isInteger(maxAttempts) || expectedAttempts >= maxAttempts
        || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) return Effect.succeed(false);

      return tryD1("raid.claimRosterProposalCardIntent", async () => {
        const result = await db.prepare(`
          UPDATE raid_roster_proposals
          SET card_intent_attempts = card_intent_attempts + 1,
              card_intent_updated_at = ?
          WHERE id = ?
            AND card_intent_state = 'pending'
            AND card_intent_attempts = ?
            AND card_intent_attempts < ?
            AND (${consumedSwapCountSql("raid_roster_proposals.id")}) = ?
            AND (
              card_intent_attempts = 0
              OR card_intent_updated_at IS NULL
              OR julianday(card_intent_updated_at) <= julianday(?)
            )
        `).bind(now, proposalId, expectedAttempts, maxAttempts, expectedRevision, cutoff).run();

        return result.meta.changes === 1;
      });
    },

    setRosterProposalCardIntentState: (
      proposalId: string,
      state: Exclude<RosterProposalCardIntentState, "pending">,
      now: string,
      expectedAttempts?: number,
      expectedRevision = 0,
    ): Effect.Effect<boolean, D1Failed> => {
      if (proposalId.length === 0 || !Number.isFinite(Date.parse(now))
        || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) return Effect.succeed(false);

      return tryD1("raid.setRosterProposalCardIntentState", async () => {
        const predicate = state === "queued"
          ? "card_intent_state IN ('pending', 'failed')"
          : state === "failed" && expectedAttempts !== undefined
            ? "card_intent_state = 'pending' AND card_intent_attempts = ?"
            : "card_intent_state = 'pending'";

        const values: D1Value[] = state === "failed" && expectedAttempts !== undefined
          ? [state, now, proposalId, expectedAttempts, expectedRevision]
          : [state, now, proposalId, expectedRevision];

        const result = await db.prepare(`
          UPDATE raid_roster_proposals
          SET card_intent_state = ?, card_intent_updated_at = ?
          WHERE id = ?
            AND ${predicate}
            AND (${consumedSwapCountSql("raid_roster_proposals.id")}) = ?
        `).bind(...values).run();

        return result.meta.changes === 1;
      });
    },

    readRosterProposal: readProposal,

    readConfirmedProposalId: (raidId: number): Effect.Effect<string | null, D1Failed> =>
      tryD1("raid.readConfirmedProposalId", async () => {
        const row = await db.prepare(latestConfirmedProposalIdSql("?")).bind(raidId).first<{ readonly id: string }>();

        return row?.id ?? null;
      }),

    proposalAction: (
      actionId: string,
    ): Effect.Effect<{ readonly proposalId: string; readonly actorId: string; readonly action: "swap" | "confirm"; readonly consumed: boolean } | null, D1Failed> =>
      Effect.map(readAction(actionId), row => {
        if (row === null || (row.action !== "swap" && row.action !== "confirm")) return null;

        return { proposalId: row.proposal_id, actorId: row.actor_id, action: row.action, consumed: row.consumed_at !== null };
      }),

    setSignupGroups: (raidId: number, assignments: readonly SignupGroup[], now?: string): Effect.Effect<SetSignupGroupsOutcome, D1Failed> => {
      const seen = new Set<string>();

      for (const entry of assignments) {
        if (entry.group !== null && (!Number.isInteger(entry.group) || entry.group < 1 || entry.group > RAID_GROUPS)) {
          return Effect.fail(new D1Failed({
            operation: "raid.setSignupGroups",
            cause: new RaidStoreRangeError({ reason: `A raid group is 1 to ${RAID_GROUPS}, or null.` }),
          }));
        }

        if (seen.has(entry.memberId)) {
          return Effect.fail(new D1Failed({
            operation: "raid.setSignupGroups",
            cause: new RaidStoreRangeError({ reason: "Name each member once." }),
          }));
        }

        seen.add(entry.memberId);
      }

      if (assignments.length === 0) return Effect.succeed({ outcome: "unchanged", updated: 0 });

      const batch = db.batch;

      if (batch === undefined) {
        return Effect.fail(new D1Failed({
          operation: "raid.setSignupGroups",
          cause: new RaidStoreError({ reason: "D1 batch support is required for signup group writes." }),
        }));
      }

      const payload = JSON.stringify(assignments.map(entry => ({ memberId: entry.memberId, group: entry.group })));

      return tryD1("raid.setSignupGroups.batch", async () => {
        const results = await batch.call(db, [
          stmt(db, `
            WITH requested AS (
              SELECT
                json_extract(value, '$.memberId') AS member_id,
                json_extract(value, '$.group') AS new_group
              FROM json_each(?1)
            ),
            raid_ok AS (
              SELECT EXISTS (SELECT 1 FROM raids WHERE id = ?2 AND status = 'planned') AS ok
            ),
            eligible_ok AS (
              SELECT NOT EXISTS (
                SELECT 1 FROM requested AS req
                WHERE NOT EXISTS (
                  SELECT 1 FROM signups AS s
                  JOIN members AS m ON m.id = s.member_id AND m.left_at IS NULL
                  WHERE s.raid_id = ?2
                    AND s.member_id = req.member_id
                    AND s.state IN ('in', 'late')
                )
              ) AS ok
            ),
            resulting AS (
              SELECT
                CASE WHEN q.member_id IS NULL THEN e.raid_group ELSE q.new_group END AS raid_group
              FROM signups AS e
              JOIN members AS m ON m.id = e.member_id AND m.left_at IS NULL
              LEFT JOIN requested AS q ON q.member_id = e.member_id
              WHERE e.raid_id = ?2 AND e.state IN ('in', 'late')
            ),
            overflow AS (
              SELECT raid_group, COUNT(*) AS member_count
              FROM resulting
              WHERE raid_group IS NOT NULL
              GROUP BY raid_group
              HAVING COUNT(*) > ?3
              ORDER BY raid_group ASC
              LIMIT 1
            )
            SELECT
              (SELECT ok FROM raid_ok) AS raid_ok,
              (SELECT ok FROM eligible_ok) AS eligible_ok,
              (SELECT raid_group FROM overflow) AS overflow_group,
              (SELECT member_count FROM overflow) AS overflow_count
          `, [payload, raidId, GROUP_SIZE]),
          stmt(db, `
            UPDATE signups
            SET raid_group = (
              SELECT json_extract(value, '$.group')
              FROM json_each(?1)
              WHERE json_extract(value, '$.memberId') = signups.member_id
            )
            WHERE raid_id = ?2
              AND member_id IN (SELECT json_extract(value, '$.memberId') FROM json_each(?1))
              AND raid_group IS NOT (
                SELECT json_extract(value, '$.group')
                FROM json_each(?1)
                WHERE json_extract(value, '$.memberId') = signups.member_id
              )
              AND EXISTS (SELECT 1 FROM raids WHERE id = ?2 AND status = 'planned')
              AND NOT EXISTS (
                SELECT 1 FROM json_each(?1) AS req
                WHERE NOT EXISTS (
                  SELECT 1 FROM signups AS s
                  JOIN members AS m ON m.id = s.member_id AND m.left_at IS NULL
                  WHERE s.raid_id = ?2
                    AND s.member_id = json_extract(req.value, '$.memberId')
                    AND s.state IN ('in', 'late')
                )
              )
              AND NOT EXISTS (
                SELECT 1
                FROM (
                  SELECT
                    CASE WHEN q.member_id IS NULL THEN e.raid_group ELSE q.new_group END AS raid_group
                  FROM signups AS e
                  JOIN members AS m ON m.id = e.member_id AND m.left_at IS NULL
                  LEFT JOIN (
                    SELECT
                      json_extract(value, '$.memberId') AS member_id,
                      json_extract(value, '$.group') AS new_group
                    FROM json_each(?1)
                  ) AS q ON q.member_id = e.member_id
                  WHERE e.raid_id = ?2 AND e.state IN ('in', 'late')
                ) AS resulting
                WHERE raid_group IS NOT NULL
                GROUP BY raid_group
                HAVING COUNT(*) > ?3
              )
          `, [payload, raidId, GROUP_SIZE]),
          stmt(db, `
            UPDATE raid_roster_proposals
            SET status = 'superseded',
                card_intent_state = CASE WHEN card_intent_state = 'pending' THEN 'skipped' ELSE card_intent_state END,
                card_intent_updated_at = CASE WHEN card_intent_state = 'pending' THEN COALESCE(?1, card_intent_updated_at) ELSE card_intent_updated_at END
            WHERE raid_id = ?2
              AND status = 'draft'
              AND changes() > 0
              AND EXISTS (
                SELECT 1 FROM raid_roster_proposal_members AS pm
                WHERE pm.proposal_id = raid_roster_proposals.id AND pm.raid_group IS NOT NULL
              )
          `, [now ?? null, raidId]),
        ]);

        const checkRow = results[0]?.results?.[0];

        if (checkRow === undefined) return { outcome: "stale" };
        const check = decodeSignupGroupCheckRow(checkRow);

        if (check.raid_ok !== 1 || check.eligible_ok !== 1) return { outcome: "stale" };

        if (check.overflow_group !== null && check.overflow_count !== null) {
          return { outcome: "overflow", group: check.overflow_group, count: check.overflow_count, limit: GROUP_SIZE };
        }

        const updated = results[1]?.meta.changes ?? 0;

        return updated === 0 ? { outcome: "unchanged", updated: 0 } : { outcome: "saved", updated };
      });
    },
  };
}

export type RaidService = ReturnType<typeof makeRaidService>;

export class RaidStore extends Context.Service<RaidStore, RaidService>()("tiger/bot/RaidStore") {
  static layer(db: D1Database): Layer.Layer<RaidStore> {
    return Layer.succeed(RaidStore, RaidStore.of(makeRaidService(db)));
  }
}
