import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { currentSeason, proposeResult, raidEnrollees, seasonAccounts } from "./quartermaster.ts";
import { RAID_UPLOAD_SECONDS, withNewMembers, type ClaimChoice, type DropResult, type Enrollee, type LedgerRecord, type NewRecord, type Season } from "../stores/quartermaster-store.ts";
import { settlementSourceKey, type BenchRecountFacts } from "../stores/loot-records-store.ts";
import { raidSnapshot, type RaidSnapshot } from "./raid-snapshot.ts";
import { closedSeasonPrecursors, frozenPrecursorSeasons, legendaryCopyDecisions, legendaryRaidSnapshot, type FrozenPrecursorSeason } from "./legendary-reconciliation.ts";
import type { ChainSnapshot } from "./legendary-snapshot.ts";
import { legendaryEventMember, readLegendaryEvidence } from "./legendary-evidence.ts";
import { QUALITY_NAMES } from "./qm-items.ts";
import { isPrizedItem } from "../stores/qm-items-store.ts";
import { AddonSettlementStore, AddonSettlementStoreError, type AttendanceStateGuard, type SettlementAwardRowInput, type SettlementContradictionInput, type SettlementJobInput, type SettlementRaidRow, type SettlementStateRow } from "../stores/addon-settlement-store.ts";
import { D1Failed } from "../stores/d1.ts";
import type { LegendaryEvidenceStore } from "../stores/legendary-evidence-store.ts";
import type { LegendaryPositionsStore } from "../stores/legendary-positions-store.ts";
import type { LegendaryReconciliationStore } from "../stores/legendary-reconciliation-store.ts";
import type { LegendarySnapshotStore } from "../stores/legendary-snapshot-store.ts";
import { prizedListOf, QmItemsStore, type LootItem, type PrizedList } from "../stores/qm-items-store.ts";
import type { QuartermasterStore } from "../stores/quartermaster-store.ts";
import type { RaidSnapshotStore } from "../stores/raid-snapshot-store.ts";
import { compareCredit, credit, LEDGERS, QUALIFYING_RAIDS, ZERO, type Claim, type Ledger } from "@tiger/core/quartermaster";
import type { DiscordMessagePayload } from "@tiger/core/discord-message";
import {
  attendanceFromSnapshots,
  indexCharacters,
  assignedSlots,
  copyObservations,
  deliveryElsewhere,
  matchDelivery,
  reportedRecipient,
  sameItem,
  mergeEvidence,
  NOT_ELIGIBLE_REASON,
  OFFLINE_RAID_END_REASON,
  parseEventContent,
  savedBatchOrder,
  type AwardClaim,
  type AwardClaimant,
  type BenchTime,
  type CharacterIndex,
  type ClaimEntry,
  type GroupMember,
  type LockedClaims,
  type LootBatch,
  type Observation,
  type PublishedAssignment,
  type RaidEvidence,
  type StoredEvent,
} from "./addon-events.ts";
import { foldName, type CharacterRef } from "../stores/addon-wire.ts";

export const SETTLE_AFTER_END_SECONDS = 10 * 60;

export const SETTLE_QUIET_SECONDS = 5 * 60;

export const AWARD_WAIT_SECONDS = 6 * 3_600;

const OVERTIME_GRACE_SECONDS = 30 * 60;

const LEASE_SECONDS = 120;

const STATEMENT_BUDGET = 400;

const DUE_RAID_LIMIT = 20;

const LEDGER_READ_TRIES = 3;

const benchSnapshotSchema = Schema.Array(Schema.Tuple([Schema.String, Schema.Int, Schema.Int]));

const decodeBenchSnapshot = Schema.decodeUnknownSync(benchSnapshotSchema);

interface AttendanceWindow {
  readonly id: number;
  readonly start: number;
  readonly end: number;
}

interface AttendanceIndex extends CharacterIndex {
  readonly includingArchived: CharacterIndex;
}

interface AttendanceSource {
  readonly raid: AttendanceWindow;
  readonly evidence: RaidEvidence;
  readonly people: AttendanceIndex;
  readonly officer: string;
}

export type AwardOutcome = "delivered" | "unclaimed" | "conflict" | "undelivered" | "held";

export interface SettleChannels {
  readonly officers: string | null;
  readonly raid: string | null;
}

export interface SettleResult {
  readonly outcome: "busy" | "not_due" | "waiting" | "more" | "retry" | "settled";
  readonly jobIds: readonly string[];
}

export interface AwardView {
  readonly slot_key: string;
  readonly item_id: number;
  readonly name: string;
  readonly boss: string;
  readonly order: number;
  readonly winner: string | null;
  readonly ledger: Ledger | null;
  readonly state: "pending" | AwardOutcome;
  readonly given_to: string | null;
  readonly reported_to?: string;
  readonly assigned?: true;
  readonly assigned_in_raid?: boolean;
  readonly assigned_member_id?: string;
  readonly claimants: readonly AwardClaimant[];
  readonly passes: readonly string[];
}

interface SettledRow {
  readonly delivery_due_at: number | null;
  readonly slot_key: string;
  readonly state: AwardOutcome;
  readonly ord: number;
  readonly item_id: number;
  readonly item_name: string;
  readonly boss: string;
  readonly ledger: Ledger | null;
  readonly winner_name: string | null;
  readonly winner_member_id: string | null;
  readonly note: string | null;
  readonly kind: "claim" | "assigned";
}

const SLOTS_OF_ITEM = 2;

export const NO_ACCOUNT_REASON = "No account in the ledgers of the item's season.";

export const ALREADY_WON_REASON = "already won copy in batch";

const LEDGERS_MOVED = "The ledgers changed after the addon synced, and this contest does not match them. ";

const MARKED_PASS = "The loot master marked a pass.";

export interface ClaimLogEntry {
  readonly name: string;
  readonly claim: ClaimEntry["claim"];
  readonly source: ClaimEntry["source"];
  readonly at: number;
  readonly reason: string;
  readonly excluded: string | null;
}

interface WonCopy {
  readonly batchId: string;
  readonly itemId: number;
  readonly memberId: string;
  readonly claim: ClaimChoice;
}

const recordSchema = Schema.Struct({ num: Schema.String, den: Schema.String, turn: Schema.Finite });

const bookedSchema = looseStruct({
  ledger: Schema.NullOr(Schema.Literals(["ordinary", "prized", "offspec"])),
  winnerId: Schema.NullOr(Schema.String),
  entries: Schema.Array(looseStruct({ memberId: Schema.String, before: Schema.optional(recordSchema), after: Schema.optional(recordSchema) })),
});

const decodeBookedSync = Schema.decodeUnknownSync(bookedSchema);

const decodeBookedOption = Schema.decodeUnknownOption(bookedSchema);

type BookedResult = typeof bookedSchema.Type;

interface BookedAward {
  readonly slotKey: string;
  readonly order: number;
  readonly seasonId: number;
  readonly result: BookedResult;
}

function bookedFrom(slotKey: string, order: number, seasonId: number, result: DropResult): BookedAward {
  return { slotKey, order, seasonId, result: decodeBookedSync({ ...result }) };
}

type Books = Map<Ledger, Map<string, LedgerRecord>>;

function withoutBookings(books: ReadonlyMap<Ledger, ReadonlyMap<string, LedgerRecord>>, later: readonly BookedAward[]): Books {
  const view: Books = new Map([...books].map(([ledger, book]) => [ledger, new Map(book)]));

  for (const booking of later.toSorted((left, right) => right.order - left.order)) {
    const book = booking.result.ledger === null ? undefined : view.get(booking.result.ledger);

    for (const entry of booking.result.entries) {
      const now = book?.get(entry.memberId);
      const untouched = now !== undefined && entry.after !== undefined && now.turn === entry.after.turn && compareCredit(now.credit, credit(BigInt(entry.after.num), BigInt(entry.after.den))) === 0;

      if (entry.before !== undefined && entry.after !== undefined && untouched) book?.set(entry.memberId, { credit: credit(BigInt(entry.before.num), BigInt(entry.before.den)), turn: entry.before.turn });
    }
  }

  return view;
}

interface Provisional {
  readonly addonTurn: number;
  readonly liveTurn: number;
}

interface MovedBooking {
  readonly booking: BookedAward;
  readonly memberId: string;
  readonly turn: number;
  readonly result: BookedResult;
}

function movedBookings(books: ReadonlyMap<Ledger, ReadonlyMap<string, LedgerRecord>>, view: ReadonlyMap<Ledger, ReadonlyMap<string, LedgerRecord>>, ledger: Ledger, result: DropResult, later: readonly BookedAward[]): readonly MovedBooking[] {
  const moved: MovedBooking[] = [];
  let tail = Math.max(nextTurn(view.get(ledger) ?? new Map()) - 1, ...result.entries.map(entry => entry.after?.turn ?? 0));

  for (const booking of later.filter(other => other.result.ledger === ledger).toSorted((left, right) => left.order - right.order)) {
    const winner = booking.result.entries.find(entry => entry.memberId === booking.result.winnerId);

    if (winner?.before === undefined || winner.after === undefined || winner.before.turn === winner.after.turn) continue;

    if (books.get(ledger)?.get(winner.memberId)?.turn !== winner.after.turn) {
      tail = Math.max(tail, winner.after.turn);
      continue;
    }

    const turn = Math.max(tail + 1, winner.after.turn);

    tail = turn;

    if (turn !== winner.after.turn) {
      moved.push({ booking, memberId: winner.memberId, turn, result: { ...booking.result, entries: booking.result.entries.map(entry => (entry.memberId === winner.memberId && entry.after !== undefined ? { ...entry, after: { ...entry.after, turn } } : entry)) } });
    }
  }

  return moved;
}

interface ItemSeasons {
  readonly count: number;
  readonly ofItem: ReadonlyMap<number, number | null>;
}

interface Records {
  readonly raid: SettlementRaidRow;
  readonly row: SettlementStateRow;
  readonly evidenceRowid: number;
  readonly season: Season | null;
  readonly evidence: RaidEvidence;
  readonly settled: ReadonlyMap<string, SettledRow>;
  readonly roster: CharacterIndex;
  readonly everyone: AttendanceIndex;
  readonly names: ReadonlyMap<string, string>;
  readonly enrollees: readonly Enrollee[];
  readonly lateMembers: ReadonlySet<string>;
  readonly accounts: ReadonlyMap<Ledger, ReadonlyMap<string, LedgerRecord>>;
  readonly prized: PrizedList;
  readonly prizedVersion: string;
  readonly credited: ReadonlyMap<string, number>;
  readonly assigned: ReadonlyMap<string, PublishedAssignment>;
  readonly precursorSeasons: ReadonlyMap<number, FrozenPrecursorSeason>;
}

function startPeople(snapshot: RaidSnapshot) {
  const names = new Map(snapshot.members.map(member => [member.id, member.display_name]));

  for (const row of snapshot.characters) {
    if (row.is_main === 1 && names.has(row.member_id)) names.set(row.member_id, `${row.first_name} ${row.last_name}`);
  }

  return { roster: indexCharacters(snapshot.characters), names };
}

type Decision =
  | { readonly kind: "book"; readonly result: DropResult; readonly prized: boolean; readonly winnerCharacter: number; readonly batchId: string; readonly log: readonly ClaimLogEntry[]; readonly observation: Observation; readonly contradiction: WrongDelivery | null }
  | { readonly kind: "unclaimed"; readonly result: DropResult; readonly prized: boolean; readonly log: readonly ClaimLogEntry[] }
  | { readonly kind: "refuse"; readonly state: "conflict" | "undelivered"; readonly note: string; readonly log: readonly ClaimLogEntry[] | null; readonly wrongDelivery?: { readonly from: string; readonly to: string | null } }
  | { readonly kind: "wait"; readonly hold: Hold | null; readonly season?: true }
  | { readonly kind: "assign"; readonly memberId: string; readonly recipient: CharacterRef; readonly observation: Observation; readonly contradiction: WrongDelivery | null; readonly absentAtAward: boolean }
  | { readonly kind: "hold"; readonly memberId: string };

type Refuse = (note: string, state?: "conflict" | "undelivered") => Decision & { readonly kind: "refuse" };

interface WrongDelivery {
  readonly from: string;
  readonly to: string | null;
  readonly name: string;
}

interface Hold {
  readonly seasonId: number;
  readonly ledger: Ledger;
  readonly members: ReadonlySet<string>;
  readonly turns: 0 | 1;
  readonly early?: true;
}

function wrongDeliveryNote(item: string, winner: string | null, wrong: WrongDelivery): string {
  return `${item} was first given to ${winner ?? "the winner"}, as the rule picked. A later report says it went to ${wrong.name}. The award stays booked.`.slice(0, 500);
}

function manualRecordNote(item: string, winner: string | null): string {
  return `The addon gave ${item} to ${winner ?? "the winner"}, and a manual record of ${item} already exists, so the loot log keeps that record. Check it, then resolve this incident with /officer loot resolve.`.slice(0, 500);
}

function toUnix(iso: string): number {
  return Math.floor(Date.parse(iso) / 1000);
}

function isoAt(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

function isLedger(value: string | null): value is Ledger {
  return value === "ordinary" || value === "prized" || value === "offspec";
}

function isOutcome(value: string): value is AwardOutcome {
  return value === "delivered" || value === "unclaimed" || value === "conflict" || value === "undelivered" || value === "held";
}

function nextTurn(records: ReadonlyMap<string, LedgerRecord>): number {
  return Math.max(0, ...[...records.values()].map(record => record.turn)) + 1;
}

function officerPost(channel: string, note: string): string {
  const message: DiscordMessagePayload = { content: `Loot check: ${note}`.slice(0, 1_900), allowed_mentions: { parse: [] } };

  return JSON.stringify({ channel_id: channel, message });
}

function summaryLine(award: { readonly item_name: string; readonly boss: string; readonly winner_name: string | null; readonly state: AwardOutcome }): string {
  const where = award.boss === "" ? award.item_name : `${award.item_name} (${award.boss})`;

  const lines = {
    delivered: `${where}: ${award.winner_name ?? "the winner"}`,
    unclaimed: `${where}: nobody claimed it`,
    conflict: `${where}: an officer needs to check it`,
    undelivered: `${where}: not given in the game`,
    held: `${where}: held for ${award.winner_name ?? "the assigned member"}`,
  } satisfies Record<AwardOutcome, string>;

  return lines[award.state];
}

export function summaryMessage(title: string, awards: readonly { readonly item_name: string; readonly boss: string; readonly winner_name: string | null; readonly state: AwardOutcome }[]): DiscordMessagePayload {
  const open = awards.filter(award => award.state === "conflict" || award.state === "undelivered").length;

  const head = open === 0
    ? `Loot is done for **${title}**. Here is where everything went:`
    : `Loot is done for **${title}**, with ${open} item${open === 1 ? "" : "s"} for an officer to check:`;

  const lines: string[] = [];
  let length = head.length;

  for (const award of awards) {
    const line = summaryLine(award);

    if (length + line.length + 4 > 1_900) {
      lines.push("...and more. The officers have the full list.");
      break;
    }

    lines.push(`• ${line}`);
    length += line.length + 3;
  }

  return { content: [head, ...lines].join("\n"), allowed_mentions: { parse: [] } };
}

export function reviewNotice(title: string, items: readonly Pick<LootItem, "item_id" | "name" | "quality" | "first_boss">[], needsSeason: readonly Pick<LootItem, "item_id" | "name" | "quality" | "first_boss">[] = []): DiscordMessagePayload {
  const lines: string[] = [];
  let length = 0;

  function list(label: string, rows: readonly Pick<LootItem, "item_id" | "name" | "quality" | "first_boss">[]): void {
    if (rows.length === 0) return;
    lines.push(label);
    length += label.length + 1;

    for (const item of rows) {
      const quality = item.quality === null ? "" : `, ${QUALITY_NAMES.get(item.quality) ?? `quality ${item.quality}`}`;
      const line = `${item.name} (id ${item.item_id ?? "unknown"}${quality})${item.first_boss === null || item.first_boss === "" ? "" : `, ${item.first_boss}`}`;

      if (length + line.length + 4 > 1_400) {
        lines.push("...and more. Ask me to list the items.");
        length = Number.MAX_SAFE_INTEGER;
        break;
      }

      lines.push(`• ${line}`);
      length += line.length + 3;
    }
  }

  list(`**${items.length} to review.** They counted as ordinary tonight, except Legendary items.`, items);
  list(`**${needsSeason.length} need${needsSeason.length === 1 ? "s" : ""} a season.** Their awards wait until you map them.`, needsSeason);
  const head = `New drops from **${title}**.`;

  const tail = needsSeason.length === 0
    ? "Tell me which ones are prized and I mark the rest ordinary, or use the page: https://tigerteam.gg/officers/prized. A change counts from the next raid."
    : "Tell me the season of each one, or use the page: https://tigerteam.gg/officers/prized. A mapped item settles its held awards at once. A prized change counts from the next raid.";

  return { content: [head, ...lines, tail].join("\n"), allowed_mentions: { parse: [] } };
}

function sameCredit(text: string | undefined, record: { readonly num: string; readonly den: string } | undefined): boolean {
  if (text === undefined || record === undefined) return false;
  const [num = "", den = ""] = text.split("/");

  return compareCredit(credit(BigInt(num), BigInt(den)), credit(BigInt(record.num), BigInt(record.den))) === 0;
}

function recordText(record: { readonly num: string; readonly den: string; readonly turn: number } | undefined): string {
  return record === undefined ? "none" : `${record.num}/${record.den} turn ${record.turn}`;
}

function includedMembers(award: AwardClaim, roster: CharacterIndex) {
  return new Set(award.claimants.flatMap(claimant => claimant.included === true ? roster.resolve(claimant.name)?.memberId ?? [] : []));
}

function takesTurn(award: AwardClaim): 0 | 1 {
  const winner = award.claimants.find(claimant => claimant.name === award.winner);

  return winner !== undefined && winner.turn_before !== undefined && winner.turn_after !== undefined && winner.turn_before !== winner.turn_after ? 1 : 0;
}

function replayMismatch(roster: CharacterIndex, award: AwardClaim, result: DropResult, extra = 0, shifted = false, provisional: ReadonlyMap<string, Provisional> = new Map()): string | null {
  if (award.selectedGroup !== result.group) return `selected the ${result.group ?? "no"} group, and the addon selected the ${award.selectedGroup ?? "no"} group.`;

  if (award.contested !== result.contested) return `found the award ${result.contested ? "contested" : "not contested"}, and the addon did not.`;
  const included = award.claimants.filter(claimant => claimant.included === true);
  const inGroup = result.entries.filter(entry => entry.inGroup);

  if (included.length !== inGroup.length) return `has ${inGroup.length} claimant${inGroup.length === 1 ? "" : "s"} in the group, and the addon has ${included.length}.`;

  for (const entry of inGroup) {
    const claimant = included.find(candidate => roster.resolve(candidate.name)?.memberId === entry.memberId);

    if (claimant === undefined) return `has ${entry.name} in the group, and the addon does not.`;

    const takesNewTurn = (extra > 0 || shifted) && entry.memberId === result.winnerId && result.contested && entry.before?.turn !== entry.after?.turn;
    const lowest = shifted ? (claimant.turn_before ?? Number.MAX_SAFE_INTEGER) + 1 : entry.after?.turn ?? Number.MAX_SAFE_INTEGER;
    const seen = result.ledger === null ? undefined : provisional.get(`${result.ledger}:${entry.memberId}`);
    const seenBefore = seen !== undefined && claimant.turn_before === seen.addonTurn && entry.before?.turn === seen.liveTurn;
    const turnBefore = claimant.turn_before === entry.before?.turn || seenBefore;

    const turnAfter = takesNewTurn ? claimant.turn_after !== undefined && entry.after !== undefined && claimant.turn_after >= lowest && claimant.turn_after <= entry.after.turn + extra
      : claimant.turn_after === entry.after?.turn || (seen !== undefined && seenBefore && claimant.turn_after === seen.addonTurn && entry.after?.turn === entry.before?.turn);

    if (!sameCredit(claimant.credit_before, entry.before) || !turnBefore || !sameCredit(claimant.credit_after, entry.after) || !turnAfter) {
      return `gives ${entry.name} ${recordText(entry.before)} before and ${recordText(entry.after)} after, and the addon sent ${claimant.credit_before ?? "none"} turn ${claimant.turn_before ?? "none"} before and ${claimant.credit_after ?? "none"} turn ${claimant.turn_after ?? "none"} after.`;
    }
  }

  return null;
}

function affects(records: Pick<Records, "roster" | "prized" | "evidence">, slotKey: string, later: AwardClaim): boolean {
  if (later.ledger === null) return false;

  const entries = records.evidence.slotClaims.get(slotKey) ?? [];
  const item = records.evidence.batchOf.get(slotKey)?.items.find(candidate => candidate.slotKey === slotKey);
  const itemLedger: Ledger = item !== undefined && isPrizedItem(records.prized, item) ? "prized" : "ordinary";
  const claimed = entries.filter(entry => entry.claim !== "pass" && (entry.claim === "offspec" ? "offspec" : itemLedger) === later.ledger);
  const members = new Set(claimed.flatMap(entry => records.roster.resolve(entry.name)?.memberId ?? []));

  return later.claimants.some(claimant => claimant.included === true && members.has(records.roster.resolve(claimant.name)?.memberId ?? ""));
}

function wrongDeliveryOf(roster: CharacterIndex, winner: { readonly memberId: string }, contradictions: readonly Observation[]): WrongDelivery | null {
  const first = contradictions[0];

  return first === undefined ? null : { from: winner.memberId, to: roster.resolve(first.to)?.memberId ?? null, name: first.to };
}

function lateWrongDelivery(roster: CharacterIndex, award: Pick<AwardClaim, "itemId" | "itemName" | "slotKey">, saved: Pick<SettledRow, "state" | "winner_name" | "winner_member_id">, observations: readonly Observation[]): WrongDelivery | null {
  const winner = saved.state === "held" || saved.winner_name === null ? null : roster.resolve(saved.winner_name);

  if (winner !== null) {
    const wrong = deliveryElsewhere(award, observations, roster, winner.id);

    return wrong === null ? null : { from: winner.memberId, to: roster.resolve(wrong.to)?.memberId ?? null, name: wrong.to };
  }

  const member = saved.winner_member_id;

  if (member === null) return null;
  const wrong = copyObservations(award, observations).find(observation => roster.resolve(observation.to)?.memberId !== member);

  return wrong === undefined ? null : { from: member, to: roster.resolve(wrong.to)?.memberId ?? null, name: wrong.to };
}

const SAVED_AWARD = "saved:";

function savedAwards(records: Records): readonly AwardClaim[] {
  const season = records.season;
  const officer = records.evidence.rosterOfficer;

  if (season === null) return [];

  return [...records.settled.values()].flatMap((row): AwardClaim[] => {
    const current = records.evidence.awards.filter(award => award.slotKey === row.slot_key);

    if (current.some(award => sameItem(award, { itemId: row.item_id, itemName: row.item_name }))) return [];
    const base = { slotKey: row.slot_key, order: row.ord, seq: 0, eventId: `${SAVED_AWARD}${row.slot_key}`, installId: "", writer: false, memberId: officer ?? "", itemId: row.item_id, itemName: row.item_name, boss: row.boss, seasonId: season.id, ledgerRevision: 0, selectedGroup: null, contested: false, claimants: [], passes: [], winner: row.winner_name, group: [], claims: null, refusal: null };

    if (row.state === "held" && row.kind === "assigned" && row.winner_member_id !== null && row.delivery_due_at !== null && officer !== null) {
      return [{ ...base, assigned: { memberId: row.winner_member_id, inRaid: false }, at: row.delivery_due_at - AWARD_WAIT_SECONDS, ledger: null }];
    }

    return row.state === "delivered" ? [{ ...base, assigned: null, at: 0, ledger: row.ledger }] : [];
  });
}

function savedAssignment(records: Records, award: AwardClaim): PublishedAssignment | undefined {
  const row = records.settled.get(award.slotKey);

  if (!award.eventId.startsWith(SAVED_AWARD) || row === undefined || row.winner_member_id === null) return undefined;

  return { itemId: row.item_id, itemName: row.item_name, memberId: row.winner_member_id, member: records.names.get(row.winner_member_id) ?? row.winner_member_id };
}

function decideAssigned(records: Records, award: AwardClaim, assignment: PublishedAssignment | undefined, refuse: Refuse, expired: boolean): Decision {
  const item = award.itemName;
  const claimed = award.assigned;

  if (claimed === null) return refuse(`${item} is not an assigned award. Nothing was booked.`);

  if (assignment === undefined) return refuse(`The addon gave ${item} to an assigned member, but no published assignment of the raid start fits this copy. Nothing was booked.`);

  if (award.ledger !== null || award.selectedGroup !== null) return refuse(`${item} is an assigned Legendary, so it has no ledger and no claim group. Nothing was booked.`);

  if (claimed.memberId !== null && claimed.memberId !== assignment.memberId) return refuse(`The addon assigned ${item} to member ${claimed.memberId}, and the published assignment names ${assignment.member}. Nothing was booked.`);

  if (records.season === null || award.seasonId !== records.season.id) return refuse(`${item} was decided for another loot season, so nothing was booked.`);

  if (award.group === null) return refuse(`No group snapshot came before the award of ${item}, so the bot could not check it. Nothing was booked.`);
  const present = award.group.some(member => records.roster.resolve(member.name)?.memberId === assignment.memberId);

  if (present !== claimed.inRaid) return refuse(`The addon found ${assignment.member} ${claimed.inRaid ? "in" : "outside"} the raid group when ${item} dropped, and the bot found ${present ? "them in" : "them outside"} it. Nothing was booked.`);

  const winner = award.winner === null ? null : records.roster.resolve(award.winner);
  const named = winner !== null && winner.memberId === assignment.memberId ? winner : null;

  if (present && named === null) return refuse(`The addon gave ${item} to ${award.winner ?? "nobody"}, and the published assignment names ${assignment.member}. Nothing was booked.`);
  const inTime = records.evidence.observations.filter(observation => observation.at <= award.at + AWARD_WAIT_SECONDS);
  const delivery = matchDelivery(award, inTime, records.roster, present ? named : { memberId: assignment.memberId });

  return Match.value(delivery).pipe(
    Match.withReturnType<Decision>(),
    Match.discriminatorsExhaustive("kind")({
      elsewhere: current => ({ ...refuse(`${item} was given to ${current.to}, but it is assigned to ${assignment.member}. Nothing was booked.`), wrongDelivery: { from: assignment.memberId, to: records.roster.resolve(current.to)?.memberId ?? null } }),
      none: () => !present ? { kind: "hold", memberId: assignment.memberId } : expired ? refuse(`No delivery of ${item} to ${assignment.member} was seen within its time limit, so nothing was booked.`, "undelivered") : { kind: "wait", hold: null },
      seen: current => {
        const recipient = records.roster.resolve(current.observation.to);

        return recipient === null ? refuse(`${item} was given to ${current.observation.to}, who is not in the records of the raid start. Nothing was booked.`) : { kind: "assign", memberId: assignment.memberId, recipient, observation: current.observation, contradiction: wrongDeliveryOf(records.roster, { memberId: assignment.memberId }, current.contradictions), absentAtAward: !present };
      },
    }),
  );
}

interface CopyClaims {
  readonly claims: readonly Claim[];
  readonly log: readonly ClaimLogEntry[];
  readonly late: string | null;
}

function claimsOfCopy(records: Pick<Records, "roster" | "credited" | "everyone" | "lateMembers">, award: AwardClaim, locked: LockedClaims, group: readonly GroupMember[], batch: LootBatch, won: readonly WonCopy[], copyNumber: number, hasAccount: (memberId: string, claim: ClaimEntry["claim"]) => boolean): CopyClaims {
  const inGroup = new Set(group.flatMap(member => records.roster.resolve(member.name)?.id ?? []));
  const notEligible = new Set(award.claimants.flatMap(claimant => (claimant.included === false && claimant.reason === NOT_ELIGIBLE_REASON ? records.roster.resolve(claimant.name)?.memberId ?? [] : [])));
  const passing = new Set(award.passes.flatMap(name => records.roster.resolve(name)?.memberId ?? []));

  const offline = new Set(group.flatMap(member => (member.online ? [] : records.roster.resolve(member.name)?.memberId ?? [])));
  const offlineAtEnd = new Set(award.claimants.flatMap(claimant => (claimant.included === false && claimant.reason === OFFLINE_RAID_END_REASON ? records.roster.resolve(claimant.name)?.memberId ?? [] : [])).filter(memberId => offline.has(memberId)));

  const checked = [...locked.entries].sort((left, right) => left.at - right.at).map(entry => {
    const character = records.roster.resolve(entry.name);

    const refusalOf = (): string | null => {
      if (character === null) return "Not a raid-rank character in the guild records.";

      if (!character.main) return "Not the main character of the member.";

      if (!inGroup.has(character.id)) return "Not in the group of the decision.";

      if (notEligible.has(character.memberId)) return NOT_ELIGIBLE_REASON;

      if (offlineAtEnd.has(character.memberId)) return OFFLINE_RAID_END_REASON;

      return entry.claim !== "pass" && !hasAccount(character.memberId, entry.claim) ? NO_ACCOUNT_REASON : null;
    };

    const refusal = refusalOf();

    return { entry, memberId: refusal === null ? character?.memberId ?? null : null, refusal };
  });

  const latest = new Map(checked.flatMap((line, index) => (line.memberId === null ? [] : [[line.memberId, index] as const])));
  const log: ClaimLogEntry[] = [];
  const claims: Claim[] = [];

  for (const [index, { entry, memberId, refusal }] of checked.entries()) {
    const earlier = won.find(copy => copy.batchId === batch.eventId && copy.itemId === award.itemId && copy.memberId === memberId);
    const keepsCopy = locked.multiSlot && copyNumber <= SLOTS_OF_ITEM && entry.claim === "main" && earlier?.claim === "main";
    const pass = memberId !== null && passing.has(memberId) && entry.claim !== "pass";

    const exclusionOf = (): string | null => {
      if (latest.get(memberId ?? "") !== index) return "A later claim of the same member counts.";

      if (entry.claim !== "pass" && earlier !== undefined && !keepsCopy) return ALREADY_WON_REASON;

      return pass ? MARKED_PASS : null;
    };

    const excluded = refusal ?? exclusionOf();

    log.push({ name: entry.name, claim: entry.claim, source: entry.source, at: entry.at, reason: entry.reason, excluded });

    if (memberId !== null && (excluded === null || excluded === MARKED_PASS)) claims.push({ memberId, claim: pass ? "pass" : entry.claim, qualified: (records.credited.get(memberId) ?? 0) >= QUALIFYING_RAIDS });
  }

  const late = [...locked.entries].find(entry => entry.claim !== "pass" && (records.lateMembers.has(records.everyone.resolve(entry.name)?.memberId ?? "") || (entry.guest === true && records.roster.resolve(entry.name) !== null)));

  return { claims: claims.sort((left, right) => (left.memberId < right.memberId ? -1 : 1)), log, late: late?.name ?? null };
}

function uncheckedLog(award: AwardClaim): readonly ClaimLogEntry[] | null {
  return award.claims?.entries.map(entry => ({ name: entry.name, claim: entry.claim, source: entry.source, at: entry.at, reason: entry.reason, excluded: "Not checked: the award was refused." })) ?? null;
}

interface MissingPositions {
  readonly slots: readonly { readonly slotKey: string; readonly order: number; readonly itemId: number; readonly itemName: string; readonly boss: string; readonly at: number }[];
  readonly orders: readonly number[];
}

function missingPositions(evidence: RaidEvidence): MissingPositions {
  const writerAwards = evidence.awards.filter(award => award.writer);
  const decided = new Set(writerAwards.map(award => award.slotKey));
  const positioned = writerAwards.filter(award => award.assigned === null);
  const last = Math.max(0, ...positioned.map(award => award.order));
  const orders = new Set(positioned.map(award => award.order));
  const slots = new Map<string, MissingPositions["slots"][number]>();

  for (const batch of evidence.batches) {
    for (const item of batch.items) {
      if (!decided.has(item.slotKey) && !slots.has(item.slotKey)) slots.set(item.slotKey, { ...item, order: last + 1, boss: batch.boss, at: batch.at });
    }
  }

  return { slots: [...slots.values()], orders: Array.from({ length: last }, (_, index) => index + 1).filter(order => !orders.has(order)) };
}

function orderRefusals(evidence: RaidEvidence, prized: PrizedList, raidId: number, assignedSlotKeys: ReadonlySet<string>): ReadonlyMap<string, string> {
  const writerAwards = evidence.awards.filter(award => award.writer && award.assigned === null);
  const refusals = new Map<string, string>();

  for (const award of writerAwards) {
    const same = writerAwards.filter(other => other.order === award.order);

    if (same.length > 1) refusals.set(award.slotKey, `${same.map(other => other.itemName).join(" and ")} have the same position ${award.order} of the saved order. The bot cannot tell which one is right, so ${award.itemName} was not booked.`);
  }

  for (const batch of evidence.batches) {
    const own = batch.items.filter(item => evidence.batchOf.get(item.slotKey) === batch && !assignedSlotKeys.has(item.slotKey));
    const decided = writerAwards.filter(award => own.some(item => item.slotKey === award.slotKey)).sort((left, right) => left.order - right.order || (left.slotKey < right.slotKey ? -1 : 1));

    if (decided.length < 2) continue;
    const session = { raidId, ledgerRevision: Math.min(...decided.map(award => award.ledgerRevision)) };
    const expected = savedBatchOrder({ boss: batch.boss, items: own }, item => isPrizedItem(prized, item), session).filter(slot => decided.some(award => award.slotKey === slot));
    const where = batch.boss === "" ? "the same loot" : batch.boss;

    if (decided.every((award, index) => expected[index] === award.slotKey)) continue;

    for (const award of decided) {
      if (!refusals.has(award.slotKey)) refusals.set(award.slotKey, `The items from ${where} are not in the saved order: prized items come before ordinary items, then the shuffle of the saved seed (policy section 4), so ${award.itemName} was not booked.`);
    }
  }

  return refusals;
}

function refreshedPackage(evidence: RaidEvidence, award: AwardClaim, base: number | null, live: number): boolean {
  if (!award.writer || base === null || award.ledgerRevision > live) return false;

  if (award.ledgerRevision > base) return true;

  const window = evidence.batchOf.get(award.slotKey);

  return evidence.awards.some(other => other.writer && other.seasonId === award.seasonId && other.ledgerRevision >= base && other.ledgerRevision <= live && other.at >= award.at
    && (other.installId === award.installId || (window !== undefined && evidence.batchOf.get(other.slotKey) === window)));
}

function missingNote(title: string, missing: MissingPositions): string {
  const items = missing.slots.map(slot => (slot.boss === "" ? slot.itemName : `${slot.itemName} (${slot.boss})`));

  const parts = [
    items.length === 0 ? null : `the addon saw ${items.join(", ")} drop, but no decision for ${items.length === 1 ? "it" : "them"} came to the bot`,
    missing.orders.length === 0 ? null : `no decision came for position${missing.orders.length === 1 ? "" : "s"} ${missing.orders.join(", ")} of the saved order`,
  ].filter(part => part !== null);

  return `In ${title}, ${parts.join(", and ")}. Nothing was booked for ${missing.slots.length === 0 ? "those positions" : "those items"}. The later awards were checked from the last confirmed state. Check the missing loot and record it in Discord.`;
}

interface FallbackRound {
  readonly chainId: number;
  readonly attempt: number;
  readonly minTerm: number;
}

function activeFallbackRounds(
  evidence: Effect.Success<ReturnType<typeof readLegendaryEvidence>>,
  decisions: Effect.Success<ReturnType<typeof legendaryCopyDecisions>>,
  copyChainIds: ReadonlyMap<string, number>,
  rejected: ReadonlySet<string>,
): ReadonlyMap<string, FallbackRound> {
  const epochStarts = new Map<string, number[]>();

  for (const event of evidence.events) {
    const { content } = event;

    if (content?.kind !== "chain_start" || content.attempt !== 1 || rejected.has(event.id)) continue;
    const term = evidence.writerTerm(event);
    const decision = decisions.get(content.copy_key);

    if (term === 0 || decision?.route !== "fallback" || copyChainIds.get(content.copy_key) !== content.chain_id || !decision.slots.includes(content.slot_key)) continue;
    const starts = epochStarts.get(content.copy_key) ?? [];
    starts.push(term);
    epochStarts.set(content.copy_key, starts);
  }

  for (const starts of epochStarts.values()) starts.sort((left, right) => left - right);

  const minTermFor = (copy: string, term: number): number => {
    let earliest = 0;

    for (const start of epochStarts.get(copy) ?? []) {
      if (start <= term) earliest = start;
      else break;
    }

    return earliest;
  };

  const active = new Map<string, FallbackRound>();

  const record = (copy: string, chainId: number, term: number, attempt: number): void => {
    const minTerm = minTermFor(copy, term);
    const current = active.get(copy);

    if (current === undefined || minTerm > current.minTerm || (minTerm === current.minTerm && attempt > current.attempt)) {
      active.set(copy, { chainId, attempt, minTerm });
    }
  };

  for (const event of evidence.events) {
    const { content } = event;

    if (content === null || rejected.has(event.id)) continue;
    const term = evidence.writerTerm(event);

    if (term === 0) continue;

    if (content.kind === "handoff" && content.chain_status != null) {
      for (const row of content.chain_status.copies) {
        const decision = decisions.get(row.copy_key);
        const isFallbackOutcome = row.state === "unclaimed" || ((row.state === "awarded" || row.state === "delivered") && row.route === "fallback");

        if (decision?.route === "fallback" && copyChainIds.get(row.copy_key) === row.chain_id && isFallbackOutcome) {
          record(row.copy_key, row.chain_id, term, row.attempt);
        }
      }

      continue;
    }

    if (content.kind !== "award" || content.chain === true || content.assigned === true || (content.revision ?? 1) !== 1 || content.copy_key === undefined || content.attempt === undefined || content.chain_id === undefined) continue;
    const decision = decisions.get(content.copy_key);

    if (decision?.route !== "fallback" || copyChainIds.get(content.copy_key) !== content.chain_id || content.item_id !== decision.itemId || !decision.slots.includes(content.slot_key)) continue;
    record(content.copy_key, content.chain_id, term, content.attempt);
  }

  return active;
}

export type SettlementStores = AddonSettlementStore | QmItemsStore | QuartermasterStore | LegendaryPositionsStore | RaidSnapshotStore | LegendarySnapshotStore | LegendaryEvidenceStore | LegendaryReconciliationStore;

const mapSettlementError = (error: D1Failed): D1Failed =>
  error.cause instanceof AddonSettlementStoreError
    ? new D1Failed({ operation: error.operation, cause: new Error(error.cause.reason) })
    : error;

const runSettlement = <A>(
  run: (store: AddonSettlementStore["Service"]) => Effect.Effect<A, D1Failed>,
): Effect.Effect<A, D1Failed, AddonSettlementStore> =>
  Effect.flatMap(AddonSettlementStore, run).pipe(Effect.mapError(mapSettlementError));

function trustedRaidEvents(
  raidId: number, receivedWithin: number, knownChain: ChainSnapshot | null | undefined,
): Effect.Effect<{ readonly events: readonly StoredEvent[]; readonly precursorSeasons: ReadonlyMap<number, FrozenPrecursorSeason> }, D1Failed, AddonSettlementStore | LegendaryReconciliationStore | LegendaryEvidenceStore> {
  return Effect.gen(function* () {
    const chain = knownChain === undefined ? yield* legendaryRaidSnapshot(raidId) : knownChain ?? undefined;
    const ordinary = yield* ordinaryEvents(raidId, receivedWithin);

    if (chain === undefined) return { events: ordinary, precursorSeasons: new Map() };
    const decisions = yield* legendaryCopyDecisions(raidId);
    const evidence = yield* readLegendaryEvidence(raidId, chain);
    const precursorSeasons = frozenPrecursorSeasons(chain, evidence.events);
    const closedPrecursors = yield* closedSeasonPrecursors(raidId, chain, evidence.events);
    const precursor = new Set(chain.chains.flatMap(row => closedPrecursors.has(row.precursor_id) ? [] : [row.precursor_id]));
    const precursorSlots = new Set([...decisions.values()].flatMap(decision => closedPrecursors.has(decision.itemId) ? [] : decision.slots));
    const timestamp = evidence.raid.end + receivedWithin;
    const seenFallback = new Set<string>();
    const validatedAwards: { event: StoredEvent; award: Extract<StoredEvent["content"], { kind: "award" }> }[] = [];
    const hasFallback = [...decisions.values()].some(decision => decision.route === "fallback");
    const copyChainIds = new Map<string, number>();
    const rejectedWalkEvents = new Set<string>();

    if (hasFallback) {
      const { copyRows, incidentRows } = yield* runSettlement(store => store.readFallbackEvidence(raidId));

      for (const row of copyRows) copyChainIds.set(row.copy_key, row.chain_id);

      for (const row of incidentRows) rejectedWalkEvents.add(row.evidence);
    }

    const activeFallback = hasFallback ? activeFallbackRounds(evidence, decisions, copyChainIds, rejectedWalkEvents) : new Map<string, FallbackRound>();

    const normal = ordinary.flatMap((event): StoredEvent[] => {
      const { content } = event;

      if (content.kind === "roster") return [{ ...event, handoffRoster: evidence.handoffRosterIds.has(event.eventId) }];

      if (content.kind === "handoff") {
        const chainEvent = evidence.byID.get(event.eventId);

        return chainEvent !== undefined && evidence.writerTerm(chainEvent) > 0 ? [event] : [];
      }

      if (content.kind === "loot_seen") return [{ ...event, content: { ...content, items: content.items.filter(item => !precursor.has(item.item_id)) } }];

      if ("item_id" in content && content.item_id != null && precursor.has(content.item_id)) return [];

      if (content.kind === "given" && content.item_id == null && content.slot_key != null && precursorSlots.has(content.slot_key)) return [];

      return [event];
    });

    const fallback = evidence.events.flatMap((event): StoredEvent[] => {
      const { content } = event;

      if (content === null || event.receivedAt > timestamp) return [];
      const base = { eventId: event.id, installId: event.installId, seq: event.seq, at: event.at, memberId: event.memberId, trustedWriter: true };

      if (content.kind === "loot_seen" && evidence.writerTerm(event) > 0) {
        const originalSlots: Record<string, string> = {};

        const items = content.items.flatMap(item => {
          const copy = item.copy_key;

          if (!precursor.has(item.item_id) || copy === undefined || decisions.get(copy)?.route !== "fallback" || seenFallback.has(copy)) return [];
          seenFallback.add(copy);
          originalSlots[copy] = content.original_slots?.[item.slot_key] ?? item.slot_key;

          return [{ ...item, slot_key: copy }];
        });

        return items.length === 0 ? [] : [{ ...base, content: { ...content, items, original_slots: originalSlots } }];
      }

      if (!("copy_key" in content) || content.copy_key === undefined) return [];
      const slot_key = content.copy_key;
      const decision = decisions.get(slot_key);

      if (decision?.route !== "fallback") return [];

      if (content.kind === "given") {
        if (content.how === "manual_unclaimed") {
          const writer = evidence.report.writerStarts[evidence.activeTerm(event) - 1];

          if (!event.linkedOfficer || !event.hasPackage || writer?.installId !== event.installId ||
              (event.rseq != null && evidence.writerTerm(event) === 0) ||
              content.slot_key == null || (content.slot_key !== slot_key && !decision.slots.includes(content.slot_key))) return [];

          return [{ ...base, content: { ...content, slot_key } }];
        }

        if (decision.record.custody.includes(event.id) || !decision.record.receipts.some(row => row.id === event.id && row.authority === "writer")) return [];

        return [{ ...base, trustedDelivery: true, content: { ...content, slot_key } }];
      }

      const term = evidence.writerTerm(event);

      if (term === 0 || (content.kind !== "claims" && content.kind !== "award")) return [];
      const round = activeFallback.get(slot_key);

      if (round === undefined || rejectedWalkEvents.has(event.id) || content.chain_id !== round.chainId ||
          content.attempt !== round.attempt || term < round.minTerm || !decision.slots.includes(content.slot_key)) return [];

      const allowed = (name: string) => {
        const member = legendaryEventMember(event, name);

        return member !== undefined && decision.allowed.includes(member);
      };

      if (content.kind === "claims") return [{ ...base, content: { ...content, slot_key,
        entries: content.entries.filter(entry => entry.claim === "pass" || allowed(entry.name)) } }];

      if (content.chain !== true && content.assigned !== true) {
        const verified = { ...base, content: { ...content, slot_key, claimants: content.claimants.filter(entry => allowed(entry.name)) } };

        if ((content.revision ?? 1) === 1 && content.winner != null && legendaryEventMember(event, content.winner) === decision.winner) {
          validatedAwards.push({ event: verified, award: content });
        }

        return [verified];
      }

      return [];
    });

    if (evidence.report.gaps.some(gap => gap.lost)) {
      for (const { event, award } of validatedAwards) {
        const { copy_key, item_id, name, boss } = award;

        if (copy_key === undefined || seenFallback.has(copy_key)) continue;
        seenFallback.add(copy_key);
        fallback.push({ ...event, eventId: `inherited:${event.eventId}`, at: event.at - 1, content: {
          kind: "loot_seen", boss, items: [{ slot_key: copy_key, item_id, name }], original_slots: { [copy_key]: award.slot_key },
        } });
      }
    }

    return { events: [...normal, ...fallback], precursorSeasons };
  });
}

function trustedEvents(
  raidId: number, receivedWithin: number, knownChain: ChainSnapshot | null | undefined,
): Effect.Effect<readonly StoredEvent[], D1Failed, AddonSettlementStore | LegendaryReconciliationStore | LegendaryEvidenceStore> {
  return Effect.map(trustedRaidEvents(raidId, receivedWithin, knownChain), result => result.events);
}

function ordinaryEvents(raidId: number, receivedWithin: number): Effect.Effect<readonly StoredEvent[], D1Failed, AddonSettlementStore> {
  return Effect.gen(function* () {
    const rows = yield* runSettlement(store => store.readOrdinaryEvents(raidId, receivedWithin));
    const events: (StoredEvent & { readonly raidId: number })[] = [];

    for (const row of rows) {
      const content = parseEventContent(row.payload);

      if (content !== null) events.push({ raidStart: row.raid_start, eventId: row.event_id, installId: row.install_id, seq: row.seq, at: row.at, memberId: row.member_id, content, raidId: row.raid_id });
    }

    const slots = [...new Set(events.flatMap(event => (event.content.kind === "loot_seen" ? event.content.items.map(item => item.slot_key) : [])))];
    const holders = new Map<string, Set<number>>();

    if (slots.length > 0) {
      const held = yield* runSettlement(store => store.readSlotHolders(JSON.stringify(slots)));

      for (const row of held) holders.set(row.slot_key, (holders.get(row.slot_key) ?? new Set<number>()).add(row.raid_id));
    }

    const mine = (slotKey: string, windowRaid: number) => holders.get(slotKey)?.has(raidId) ?? (!holders.has(slotKey) && windowRaid === raidId);

    return events.map(({ raidId: storedRaid, ...event }) => (event.content.kind === "loot_seen" ? { ...event, content: { ...event.content, items: event.content.items.filter(item => mine(item.slot_key, storedRaid)) } } : event));
  });
}

function settledRows(raidId: number): Effect.Effect<ReadonlyMap<string, SettledRow>, D1Failed, AddonSettlementStore> {
  return Effect.map(runSettlement(store => store.readSettledAwards(raidId)), rows => {
    const settled = new Map<string, SettledRow>();

    for (const row of rows) {
      if (isOutcome(row.state)) settled.set(row.slot_key, { ...row, state: row.state, ledger: isLedger(row.ledger) ? row.ledger : null });
    }

    return settled;
  });
}

function bookedAwards(raidId: number): Effect.Effect<BookedAward[], D1Failed, AddonSettlementStore> {
  return Effect.map(runSettlement(store => store.readBookedAwards(raidId)), rows =>
    rows.flatMap(row => {
      const result = decodeBookedOption(JSON.parse(row.result));

      return Option.isSome(result) ? [{ slotKey: row.slot_key, order: row.ord, seasonId: row.season_id, result: result.value }] : [];
    }),
  );
}

function reported(slot: string, kind: "conflict" | "wrong_delivery"): Effect.Effect<boolean, D1Failed, AddonSettlementStore> {
  return runSettlement(store => store.hasReportedIncident(kind, settlementSourceKey(slot, kind), settlementSourceKey(slot)));
}

function lateReports(raidId: number, now: string, officers: string | null): Effect.Effect<readonly string[], D1Failed, SettlementStores> {
  return Effect.gen(function* () {
    if (yield* runSettlement(store => store.isOptionalRaid(raidId))) return [];
    const all = yield* settledRows(raidId);
    const settled = [...all.values()].filter(row => row.state === "delivered" || row.state === "held");
    const startsAt = yield* runSettlement(store => store.readRaidStart(raidId));
    const snapshot = startsAt === null ? null : yield* raidSnapshot({ id: raidId, startsAt }, now);

    if (snapshot === null) return [];
    const roster = startPeople(snapshot).roster;
    const people = yield* everyone();
    const evidence = mergeEvidence(yield* trustedEvents(raidId, Number.MAX_SAFE_INTEGER, undefined), people);
    const onTime = new Set(mergeEvidence(yield* trustedEvents(raidId, RAID_UPLOAD_SECONDS, undefined), people).awards.map(award => award.slotKey));
    const alerts: string[] = [];

    function report(incident: { readonly kind: "conflict" | "wrong_delivery"; readonly award: Pick<AwardClaim, "itemName" | "slotKey">; readonly fromMemberId: string | null; readonly toMemberId: string | null; readonly summary: string }): Effect.Effect<void, D1Failed, AddonSettlementStore> {
      return Effect.gen(function* () {
        if (yield* reported(incident.award.slotKey, incident.kind)) return;
        const alertId = `addon-late:raid-${raidId}:${incident.award.slotKey}`;

        yield* runSettlement(store => store.commitLateIncident({
          raidId,
          now,
          incident: {
            kind: incident.kind,
            itemName: incident.award.itemName,
            slotKey: incident.award.slotKey,
            fromMemberId: incident.fromMemberId,
            toMemberId: incident.toMemberId,
            summary: incident.summary,
          },
          alert: officers === null ? null : { id: alertId, payload: officerPost(officers, incident.summary) },
        }));

        if (officers !== null && (yield* runSettlement(store => store.hasJob(alertId)))) alerts.push(alertId);
      });
    }

    for (const award of evidence.awards) {
      if (onTime.has(award.slotKey) && !all.has(award.slotKey)) {
        yield* report({
          kind: "conflict", award, fromMemberId: null, toMemberId: null,
          summary: `${award.itemName} was reported on time, but the raid closed before the bot read it. It is not booked. Check it and record it with a loot incident.`,
        });
      }
    }

    for (const saved of settled) {
      const copy = { slotKey: saved.slot_key, itemId: saved.item_id, itemName: saved.item_name };
      let observations = evidence.observations;

      if (saved.state === "held") {
        const original = saved.delivery_due_at === null ? evidence.awards.find(award => award.slotKey === copy.slotKey && sameItem(award, copy)) : undefined;
        const deadline = saved.delivery_due_at ?? (original === undefined ? null : original.at + AWARD_WAIT_SECONDS);

        if (deadline === null) continue;
        observations = observations.filter(observation => observation.at <= deadline);
      }

      const wrong = lateWrongDelivery(roster, copy, saved, observations);

      if (wrong !== null) {
        yield* report({ kind: "wrong_delivery", award: copy, fromMemberId: wrong.from, toMemberId: wrong.to, summary: wrongDeliveryNote(copy.itemName, saved.winner_name, wrong) });
      }
    }

    return alerts;
  });
}

function everyone(start: number | null = null): Effect.Effect<AttendanceIndex, D1Failed, AddonSettlementStore> {
  return Effect.map(runSettlement(store => store.readCharacters(start)), rows => {
    const active = indexCharacters(rows.filter(row => row.archived_at === null));

    return {
      ...active,
      includingArchived: start === null ? active : indexCharacters(rows),
    };
  });
}

function rosterAt(raidId: number, now: string): Effect.Effect<CharacterIndex, D1Failed, SettlementStores> {
  return Effect.gen(function* () {
    const startsAt = yield* runSettlement(store => store.readRaidStart(raidId));
    const snapshot = startsAt === null ? null : yield* raidSnapshot({ id: raidId, startsAt }, now);

    if (snapshot !== null) return startPeople(snapshot).roster;

    return indexCharacters(yield* runSettlement(store => store.readRosterCharacters()));
  });
}

function lateMembersOf(snapshot: RaidSnapshot, startsAt: string): Effect.Effect<ReadonlySet<string>, D1Failed, AddonSettlementStore> {
  return Effect.map(runSettlement(store => store.readActiveRaidMembers()), rows => {
    const known = new Set(snapshot.members.map(member => member.id));

    return new Set(rows.filter(row => !known.has(row.id) || Date.parse(row.joined_at) > Date.parse(startsAt)).map(row => row.id));
  });
}

function readLedgers(): Effect.Effect<{ readonly season: Season | null; readonly accounts: ReadonlyMap<Ledger, ReadonlyMap<string, LedgerRecord>> } | null, D1Failed, QuartermasterStore> {
  return Effect.gen(function* () {
    for (let attempt = 0; attempt < LEDGER_READ_TRIES; attempt++) {
      const season = yield* currentSeason();
      const accounts = season === null ? new Map<Ledger, ReadonlyMap<string, LedgerRecord>>() : yield* seasonAccounts(season.id);
      const after = yield* currentSeason();

      if ((after?.id ?? null) === (season?.id ?? null) && (after?.ledger_revision ?? null) === (season?.ledger_revision ?? null)) return { season, accounts };
    }

    return null;
  });
}

function load(raidId: number, now: string): Effect.Effect<Records | null | "moved", D1Failed, SettlementStores> {
  return Effect.gen(function* () {
    const raid = yield* runSettlement(store => store.readRaid(raidId));
    const row = yield* runSettlement(store => store.readSettlementRow(raidId));

    if (raid === null || row === null) return null;
    const snapshot = yield* raidSnapshot({ id: raid.id, startsAt: raid.starts_at }, now);

    if (snapshot === null) return null;
    const people = yield* everyone(raid.start);
    const ledgers = yield* readLedgers();

    if (ledgers === null) return "moved" as const;
    const { season, accounts } = ledgers;

    const evidenceRowid = yield* runSettlement(store => store.readEvidenceMaxRowid(raidId));
    const { events, precursorSeasons } = yield* trustedRaidEvents(raidId, RAID_UPLOAD_SECONDS, snapshot.legendary ?? null);
    const evidence = mergeEvidence(events, people);

    return {
      raid, row, evidenceRowid, season, ...startPeople(snapshot), everyone: people,
      enrollees: snapshot.enrollees,
      lateMembers: yield* lateMembersOf(snapshot, raid.starts_at),
      evidence,
      settled: yield* settledRows(raidId),
      accounts,
      prized: prizedListOf([...snapshot.prized_ids, ...(snapshot.legendary?.chains.map(chain => chain.precursor_id) ?? [])], snapshot.prized),
      prizedVersion: snapshot.prized_version,
      credited: new Map(Object.entries(snapshot.credited)),
      assigned: assignedSlots(evidence.batches, snapshot.assignments.map(entry => ({ itemId: entry.item_id, itemName: entry.item_name, memberId: entry.member_id, member: entry.member }))),
      precursorSeasons,
    };
  });
}

function settledAttendance(raidId: number) {
  return Effect.gen(function* () {
    const raid = yield* runSettlement(store => store.readSettledAttendanceRaid(raidId));

    if (raid === null) return null;
    const people = yield* everyone(raid.start);
    const evidence = mergeEvidence(yield* trustedEvents(raidId, RAID_UPLOAD_SECONDS, undefined), people);

    return { raid, people, evidence, officer: evidence.rosterOfficer, generation: raid.upload_generation };
  });
}

function attendancePlan(raid: AttendanceWindow, evidence: RaidEvidence, people: AttendanceIndex, marks: readonly BenchTime[]) {
  const ids = new Set<number>();

  const drafts = attendanceFromSnapshots(evidence.snapshots, raid, {
    resolve(name) {
      const character = people.includingArchived.resolve(name);

      if (character === null) return null;
      ids.add(character.id);

      return people.resolve(name)?.id === character.id ? character : null;
    },
  }, marks);

  return { drafts, onlineIds: JSON.stringify([...ids]) };
}

function attendanceDrafts(raid: AttendanceWindow, evidence: RaidEvidence, people: AttendanceIndex) {
  return Effect.map(runSettlement(store => store.readBenchSnapshot(raid.id)), benchSnapshot => {
    const marks = decodeBenchSnapshot(JSON.parse(benchSnapshot)).map(([memberId, fromMinute, toMinute]) => ({ memberId, fromMinute, toMinute }));

    return { ...attendancePlan(raid, evidence, people, marks), marks, benchSnapshot };
  });
}

function commitAttendance(
  source: AttendanceSource,
  stateGuard: AttendanceStateGuard,
  now: string,
  lateGeneration: number | null = null,
): Effect.Effect<{ readonly committed: boolean; readonly benchSnapshot: string; readonly count: number }, D1Failed, AddonSettlementStore> {
  return Effect.gen(function* () {
    const { raid, evidence, people, officer } = source;
    const { drafts, onlineIds, benchSnapshot } = yield* attendanceDrafts(raid, evidence, people);
    const commit = crypto.randomUUID();

    const result = yield* runSettlement(store => store.commitAttendance({
      raidId: raid.id,
      commit,
      now,
      stateGuard,
      benchSnapshot,
      onlineIds,
      drafts,
      officer,
      lateGeneration,
    }));

    return { committed: result.committed, benchSnapshot, count: result.count };
  });
}

  function toAwardRow(award: Pick<AwardClaim, "slotKey" | "order" | "itemId" | "itemName" | "boss" | "at">, outcome: { readonly state: AwardOutcome; readonly winner: string | null; readonly winnerMember: string | null; readonly ledger: Ledger | null; readonly note: string | null; readonly revisionBefore: number | null; readonly seasonId: number | null; readonly log: readonly ClaimLogEntry[] | null; readonly kind?: "claim" | "assigned" }): SettlementAwardRowInput {
    const base: SettlementAwardRowInput = {
      slotKey: award.slotKey,
      order: award.order,
      itemId: award.itemId,
      itemName: award.itemName,
      boss: award.boss,
      state: outcome.state,
      winner: outcome.winner,
      winnerMember: outcome.winnerMember,
      ledger: outcome.ledger,
      note: outcome.note,
      revisionBefore: outcome.revisionBefore,
      seasonId: outcome.seasonId,
      claimsJson: outcome.log === null ? null : JSON.stringify(outcome.log),
      deliveryDueAt: outcome.state === "held" ? award.at + AWARD_WAIT_SECONDS : null,
    };

    return outcome.kind === undefined ? base : { ...base, kind: outcome.kind };
  }

  function toIncidentInput(award: Pick<AwardClaim, "slotKey" | "itemName">, incident: { readonly state: "conflict" | "undelivered"; readonly note: string; readonly wrongDelivery?: { readonly from: string; readonly to: string | null } | undefined }) {
    return {
      kind: incident.wrongDelivery === undefined ? incident.state : "wrong_delivery" as const,
      itemName: award.itemName,
      slotKey: award.slotKey,
      fromMemberId: incident.wrongDelivery?.from ?? null,
      toMemberId: incident.wrongDelivery?.to ?? null,
      summary: incident.note,
    };
  }

  function decide(records: Records, award: AwardClaim, ledgers: ReadonlyMap<Ledger, ReadonlyMap<string, LedgerRecord>>, won: readonly WonCopy[], holds: readonly Hold[], base: number | null, expired: boolean, seasons: ItemSeasons, shifted: boolean, provisional: ReadonlyMap<string, Provisional>, unbooked: readonly Hold[]): Decision {
    const batch = records.evidence.batchOf.get(award.slotKey);
    const item = award.itemName;
    const outsider = records.evidence.outsiderSlots.has(award.slotKey) ? " A PC that was not the raid's loot writer also sent events for this item. The bot did not use them." : "";
    let log = uncheckedLog(award);
    const refuse: Refuse = (note, state = "conflict") => ({ kind: "refuse", state, note: `${note}${outsider}`.slice(0, 500), log });

    if (award.refusal !== null) return refuse(`${award.refusal} Nothing was booked.`);

    const open = records.season !== null && award.seasonId === records.season.id;

    if (!open) return refuse(`${item} was decided for another loot season, and only the open season is live in a raid, so nothing was booked.`);

    const assignment = savedAssignment(records, award) ?? records.assigned.get(award.slotKey);

    if (award.assigned !== null) return decideAssigned(records, award, assignment, refuse, expired);

    if (assignment !== undefined) return refuse(`${item} fits the published assignment for ${assignment.member}, and the addon decided it by claims. Nothing was booked.`);

    const members = includedMembers(award, records.roster);

    if (seasons.count > 1) {
      const mapped = seasons.ofItem.get(award.itemId) ?? null;

      if (mapped === null) return { kind: "wait", season: true, hold: award.ledger === null ? null : { seasonId: award.seasonId, ledger: award.ledger, members, turns: takesTurn(award), early: true } };

      if (mapped !== award.seasonId) return refuse(`${item} belongs to loot season ${mapped}, and the addon decided it for season ${award.seasonId}. Only the open season is live in a raid, so nothing was booked.`);
    }

    const ahead = holds.filter(hold => hold.early === true && hold.seasonId === award.seasonId && hold.ledger === award.ledger);

    if (award.ledger !== null && ahead.some(hold => [...members].some(memberId => hold.members.has(memberId)))) {
      return { kind: "wait", season: true, hold: { seasonId: award.seasonId, ledger: award.ledger, members, turns: takesTurn(award), early: true } };
    }

    if (award.ledger !== null && holds.some(hold => hold.seasonId === award.seasonId && hold.ledger === award.ledger && [...members].some(memberId => hold.members.has(memberId)))) {
      return { kind: "wait", hold: { seasonId: award.seasonId, ledger: award.ledger, members, turns: takesTurn(award) } };
    }

    if (open && award.ledgerRevision !== base && !refreshedPackage(records.evidence, award, base, records.season.ledger_revision)) return refuse(`${item} was decided from other ledgers (revision ${award.ledgerRevision}, the night started at ${base ?? "none"}), so nothing was booked.`);

    if (award.group === null) return refuse(`No group snapshot came before the award of ${item}, so the bot could not check it. Nothing was booked.`);

    if (award.claims === null) return refuse(`No claims came for ${item} before its award, so the bot could not check it. Nothing was booked.`);

    if (award.claims.itemId !== award.itemId) return refuse(`The claims for this copy of ${item} are for another item, so nothing was booked.`);

    if (batch === undefined || batch.at > award.at) return refuse(`No loot window of the raid's writer listed this copy of ${item} before its award, so the bot could not check its batch. Nothing was booked.`);
    const winner = award.winner === null ? null : records.roster.resolve(award.winner);

    if (award.winner !== null && (winner === null || !winner.main)) return refuse(`${award.winner} is not the main character of a raider in the guild records, so ${item} was not booked.`);
    const copyNumber = 1 + records.evidence.awards.filter(other => other.writer && other.itemId === award.itemId && other.order < award.order && records.evidence.batchOf.get(other.slotKey) === batch).length;
    const prized = isPrizedItem(records.prized, { itemId: award.itemId, itemName: item, quality: batch.items.find(candidate => candidate.slotKey === award.slotKey)?.quality ?? null });
    const hasAccount = (memberId: string, claim: ClaimEntry["claim"]) => ledgers.get(claim === "offspec" ? "offspec" : prized ? "prized" : "ordinary")?.has(memberId) === true;
    const copy = claimsOfCopy(records, award, award.claims, award.group, batch, won, copyNumber, hasAccount);

    if (copy.late !== null) return refuse(`${copy.late} joined after the Data.lua download or got raid rank during the raid, and claimed ${item}. An officer fixes this award after the raid. Nothing was booked.`);

    log = copy.log;

    const result = proposeResult(prized, copy.claims, records.names, ledger => {
      const book = ledgers.get(ledger) ?? new Map<string, LedgerRecord>();

      return { records: book, nextTurn: nextTurn(book) };
    });

    if (result.winnerId !== (winner?.memberId ?? null) || (result.winnerId !== null && result.ledger !== award.ledger)) {
      const picked = result.winnerId === null ? "nobody" : `${records.names.get(result.winnerId) ?? result.winnerId} (${result.ledger ?? "no"} ledger)`;

      return refuse(`${shifted ? LEDGERS_MOVED : ""}The bot's replay of ${item} picked ${picked}, and the addon picked ${award.winner ?? "nobody"}${award.ledger === null ? "" : ` (${award.ledger} ledger)`}. Nothing was booked.`);
    }

    const shiftedAward = shifted || (records.season !== null && award.ledgerRevision < records.season.ledger_revision);
    const mismatch = replayMismatch(records.roster, award, result, [...holds, ...unbooked].filter(hold => hold.seasonId === award.seasonId && hold.ledger === result.ledger).reduce((sum, hold) => sum + hold.turns, 0), shiftedAward, provisional);

    if (mismatch !== null) return refuse(`${shiftedAward ? LEDGERS_MOVED : ""}The bot's replay of ${item} ${mismatch} Nothing was booked.`);

    if (result.winnerId === null || winner === null) return { kind: "unclaimed", result, prized, log: copy.log };

    const selected = new Set(result.entries.filter(entry => entry.inGroup).map(entry => entry.memberId));

    if (holds.some(hold => hold.seasonId === award.seasonId && hold.ledger === result.ledger && [...selected].some(memberId => hold.members.has(memberId)))) return { kind: "wait", hold: null };
    const inTime = records.evidence.observations.filter(observation => observation.at <= award.at + AWARD_WAIT_SECONDS);
    const delivery = matchDelivery(award, inTime, records.roster, winner);

    return Match.value(delivery).pipe(
      Match.withReturnType<Decision>(),
      Match.discriminatorsExhaustive("kind")({
        elsewhere: current => ({ ...refuse(`${item} was given to ${current.to}, but the rule picked ${award.winner}. Nothing was booked.`), wrongDelivery: { from: winner.memberId, to: records.roster.resolve(current.to)?.memberId ?? null } }),
        none: () => expired ? refuse(`No delivery of ${item} to ${award.winner} was seen within its time limit, so nothing was booked.`, "undelivered") : { kind: "wait", hold: result.ledger === null ? null : { seasonId: award.seasonId, ledger: result.ledger, members: selected, turns: result.contested ? 1 : 0 } },
        seen: current => ({ kind: "book", result, prized, winnerCharacter: winner.id, batchId: batch.eventId, log: copy.log, observation: current.observation, contradiction: wrongDeliveryOf(records.roster, winner, current.contradictions) }),
      }),
    );
  }

function reviewNoticeFor(title: string, raidId: number, evidence: RaidEvidence, held: ReadonlySet<number>): Effect.Effect<DiscordMessagePayload | null, D1Failed, QmItemsStore | AddonSettlementStore> {
  return Effect.gen(function* () {
    const items = yield* QmItemsStore;
    const unreviewed = yield* items.listItems("unreviewed", raidId);
    const seen = new Set(evidence.batches.flatMap(batch => batch.items.map(item => item.itemId)));
    const needsSeason = (yield* items.listItems("all")).filter(item => item.season_id === null && item.item_id !== null && (seen.has(item.item_id) || held.has(item.item_id)));
    const seasons = yield* runSettlement(store => store.countSeasons());
    const missing = seasons > 1 ? needsSeason : [];

    return unreviewed.length === 0 && missing.length === 0 ? null : reviewNotice(title, unreviewed, missing);
  });
}

function lootJobIds(interactionId: string): Effect.Effect<readonly string[], D1Failed, AddonSettlementStore> {
  const review = `gear-loot-review:${interactionId}`;

  return Effect.map(runSettlement(store => store.hasJob(review)), exists => (exists ? [review] : []));
}

function committed(slotKey: string, state: AwardOutcome | null = null): Effect.Effect<boolean, D1Failed, AddonSettlementStore> {
  return runSettlement(store => store.hasCommittedAward(slotKey, state));
}

function run(raidId: number, lease: string, now: string, channels: SettleChannels): Effect.Effect<SettleResult, D1Failed, SettlementStores> {
  return Effect.gen(function* () {
    if (yield* runSettlement(store => store.isOptionalRaid(raidId))) {
      const commit = crypto.randomUUID();
      const closed = yield* runSettlement(store => store.closeOptionalRaid(raidId, lease, commit, now));

      return { outcome: closed ? "settled" as const : "retry" as const, jobIds: [] };
    }

    const records = yield* load(raidId, now);
    const nowSeconds = toUnix(now);

    if (records === "moved") return { outcome: "retry" as const, jobIds: [] };

    if (records === null || !isDue(records.raid.end, records.row.last_upload, nowSeconds)) return { outcome: "not_due" as const, jobIds: [] };

    const { raid, season, evidence } = records;

    if (raid.is_optional === 1) return { outcome: "retry" as const, jobIds: [] };

    const cancelled = raid.status === "cancelled";

    if (!cancelled) {
      const items = yield* QmItemsStore;
      yield* items.recordSeenItems(raidId, evidence.batches.flatMap(batch => batch.items.map(item => ({ itemId: item.itemId, itemName: item.itemName, quality: item.quality, boss: batch.boss, at: batch.at }))), now);
    }

    const ofItem = new Map((yield* runSettlement(store => store.readItemSeasons())).map(row => [row.item_id, row.season_id]));

    for (const [itemId, mapping] of records.precursorSeasons) ofItem.set(itemId, mapping.season_id);

    const seasons: ItemSeasons = {
      count: yield* runSettlement(store => store.countSeasons()),
      ofItem,
    };

    const deadline = raid.end + RAID_UPLOAD_SECONDS;
    const pastDeadline = nowSeconds >= deadline;
    const generation = records.row.upload_generation;
    const jobIds: string[] = [];
    const outcomes = new Map<string, { readonly item_name: string; readonly boss: string; readonly winner_name: string | null; readonly state: AwardOutcome }>(records.settled);
    let spent = 0;

    let benchSnapshot: string | null = null;

    if (!cancelled && evidence.rosterOfficer !== null) {
      const synced = yield* commitAttendance(
        { raid, evidence, people: records.everyone, officer: evidence.rosterOfficer },
        { kind: "collecting", lease, generation },
        now,
      );

      spent += synced.count;

      if (!synced.committed) return { outcome: "retry" as const, jobIds };
      benchSnapshot = synced.benchSnapshot;
    }

    if (seasons.count > 1 && season !== null && (yield* runSettlement(store => store.hasEarlierWaitingAward(raid.id, season.id)))) return { outcome: "waiting" as const, jobIds };

    const fresh = withNewMembers(records.accounts, LEDGERS, records.enrollees, ZERO);
    const ledgers = fresh.ledgers;
    let enroll: readonly NewRecord[] = fresh.added;

    const won: WonCopy[] = [...records.settled.values()].flatMap(row => {
      const batch = evidence.batchOf.get(row.slot_key);

      return row.state === "delivered" && row.kind === "claim" && row.winner_member_id !== null && batch !== undefined ? [{ batchId: batch.eventId, itemId: row.item_id, memberId: row.winner_member_id, claim: row.ledger === "offspec" ? "offspec" as const : "main" as const }] : [];
    });

    const booked = yield* bookedAwards(raidId);

    const official = season?.ledger_revision ?? null;
    const deciding = evidence.awards.some(award => award.writer) ? evidence.awards.filter(award => award.writer) : evidence.awards;
    const base = records.row.base_revision ?? (deciding.some(award => award.ledgerRevision === official) ? official : deciding[0]?.ledgerRevision ?? null);
    const known = records.row.expected_revision ?? base;
    let expected = season?.ledger_revision ?? known;
    const shifted = records.row.ledgers_moved === 1 || (known !== null && season !== null && season.ledger_revision !== known);

    if (shifted && records.row.ledgers_moved === 0) yield* runSettlement(store => store.markLedgersMoved(raidId, lease));

    const provisionalFor = (award: AwardClaim): ReadonlyMap<string, Provisional> => {
      const turns = new Map<string, Provisional>();

      for (const booking of booked.filter(other => other.seasonId === award.seasonId && other.order < award.order).toSorted((left, right) => left.order - right.order)) {
        const earlier = evidence.awards.find(candidate => candidate.slotKey === booking.slotKey);
        const addonTurn = earlier === undefined || takesTurn(earlier) === 0 ? undefined : earlier.claimants.find(claimant => claimant.name === earlier.winner)?.turn_after;
        const liveTurn = booking.result.entries.find(entry => entry.memberId === booking.result.winnerId)?.after?.turn;

        if (booking.result.ledger !== null && booking.result.winnerId !== null && addonTurn !== undefined && liveTurn !== undefined) turns.set(`${booking.result.ledger}:${booking.result.winnerId}`, { addonTurn, liveTurn });
      }

      return turns;
    };

    const unbookedFor = (award: AwardClaim): readonly Hold[] => evidence.awards.filter(other => other.order < award.order && other.seasonId === award.seasonId && other.ledger !== null && takesTurn(other) === 1
      && (outcomes.get(other.slotKey)?.state === "conflict" || outcomes.get(other.slotKey)?.state === "undelivered"))
      .flatMap(other => (other.ledger === null ? [] : [{ seasonId: other.seasonId, ledger: other.ledger, members: new Set<string>(), turns: 1 as const }]));

    const holds: Hold[] = [];
    const seasonHeld = new Set<number>();
    let previousOrder = 0;

    function refuseAll(awards: readonly AwardClaim[], note: string, jobId: string): Effect.Effect<boolean, D1Failed, AddonSettlementStore> {
      return Effect.gen(function* () {
        const commit = crypto.randomUUID();

        spent += yield* runSettlement(store => store.commitRefuseAll({
          gate: { raidId, lease, commit, now, base, ledger: null, generation },
          awards: awards.map(award => toAwardRow(award, { state: "conflict", winner: award.winner, winnerMember: null, ledger: award.ledger, note, revisionBefore: null, seasonId: null, log: uncheckedLog(award) })),
          incidents: awards.map(award => toIncidentInput(award, { state: "conflict", note })),
          alert: channels.officers === null ? null : { id: jobId, payload: officerPost(channels.officers, note) },
        }));
        const first = awards[0];

        if (first === undefined || !(yield* committed(first.slotKey))) return false;

        for (const award of awards) outcomes.set(award.slotKey, { item_name: award.itemName, boss: award.boss, winner_name: award.winner, state: "conflict" });

        if (channels.officers !== null) jobIds.push(jobId);

        return true;
      });
    }

    const lateAlertId = (slotKey: string) => `addon-late:raid-${raidId}:${slotKey}`;

    function lateAlertJob(award: Pick<AwardClaim, "slotKey">, note: string): SettlementJobInput | null {
      return channels.officers === null ? null : { id: lateAlertId(award.slotKey), payload: officerPost(channels.officers, note) };
    }

    function toContradiction(award: AwardClaim, wrongDelivery: WrongDelivery): SettlementContradictionInput {
      const note = wrongDeliveryNote(award.itemName, award.winner, wrongDelivery);

      return {
        itemName: award.itemName,
        slotKey: award.slotKey,
        fromMemberId: wrongDelivery.from,
        toMemberId: wrongDelivery.to,
        note,
        alert: lateAlertJob(award, note),
      };
    }

    function handOverAlert(slotKey: string): Effect.Effect<void, D1Failed, AddonSettlementStore> {
      return Effect.gen(function* () {
        const id = lateAlertId(slotKey);

        if (channels.officers !== null && !jobIds.includes(id) && (yield* runSettlement(store => store.hasJob(id)))) jobIds.push(id);
      });
    }

    function lateIncident(known: Records, newest: AwardClaim): Effect.Effect<boolean, D1Failed, AddonSettlementStore> {
      return Effect.gen(function* () {
        const saved = known.settled.get(newest.slotKey);
        const award: AwardClaim = saved === undefined ? newest : { ...newest, itemId: saved.item_id, itemName: saved.item_name };
        const savedWinner = saved?.winner_name ?? null;
        const wrong = saved === undefined ? null : lateWrongDelivery(known.roster, award, saved, known.evidence.observations);

        if (wrong === null || (yield* reported(award.slotKey, "wrong_delivery"))) return true;
        const commit = crypto.randomUUID();
        const note = wrongDeliveryNote(award.itemName, savedWinner, wrong);

        yield* runSettlement(store => store.commitLateWrongDelivery({
          gate: { raidId, lease, commit, now, base, ledger: null },
          incident: toIncidentInput(award, { state: "conflict", note, wrongDelivery: wrong }),
          alert: lateAlertJob(award, note),
        }));
        spent += channels.officers === null ? 3 : 4;

        if (!(yield* reported(award.slotKey, "wrong_delivery"))) return false;

        yield* handOverAlert(award.slotKey);

        return true;
      });
    }

    const unsettled = evidence.awards.filter(award => !records.settled.has(award.slotKey));
    const nightSeason = evidence.awards.some(award => award.seasonId === season?.id) ? season?.id : evidence.awards.find(award => award.seasonId > 0)?.seasonId;

    const staleReason = () => {
      if (season === null) return "no loot season is open";

      if (raid.status === "cancelled") return "the raid was cancelled";

      return nightSeason !== undefined && nightSeason !== season.id ? "a new loot season started after the raid" : null;
    };

    const stale = staleReason();

    if (stale !== null && unsettled.length > 0) {
      const note = `${unsettled.length} award${unsettled.length === 1 ? "" : "s"} of ${raid.title} ${unsettled.length === 1 ? "was" : "were"} not booked because ${stale}. Check them and record them with a loot incident.`;

      if (!(yield* refuseAll(unsettled, note, `addon-conflict:raid-${raidId}`))) return { outcome: "retry" as const, jobIds };
    }

    const missing = missingPositions(evidence);
    const misordered = orderRefusals(evidence, records.prized, raidId, new Set(records.assigned.keys()));
    const unknownPositions = missing.orders.length > missing.slots.length || missing.slots.some(slot => !evidence.slotClaims.has(slot.slotKey));
    const holdFrom = Math.min(Number.MAX_SAFE_INTEGER, ...missing.slots.map(slot => slot.at));

    if (pastDeadline && (missing.slots.length > 0 || missing.orders.length > 0)) {
      const slots = missing.slots.filter(slot => !outcomes.has(slot.slotKey) && !evidence.awards.some(award => award.slotKey === slot.slotKey));
      const noteId = `addon-missing:raid-${raidId}`;
      const noted = channels.officers === null || (yield* runSettlement(store => store.hasJob(noteId)));

      if (slots.length > 0 || !noted) {
        const commit = crypto.randomUUID();
        const note = missingNote(raid.title, missing).slice(0, 500);

        yield* runSettlement(store => store.commitMissingPositions({
          gate: { raidId, lease, commit, now, base, ledger: null, generation },
          awards: slots.map(slot => toAwardRow(slot, { state: "conflict", winner: null, winnerMember: null, ledger: null, note, revisionBefore: null, seasonId: null, log: null })),
          incidents: slots.map(slot => toIncidentInput(slot, { state: "conflict", note })),
          alert: channels.officers === null || noted ? null : { id: noteId, payload: officerPost(channels.officers, note) },
        }));
        spent += 2 * slots.length + 3;
        const first = slots[0];

        const written = first === undefined ? yield* runSettlement(store => store.hasJob(noteId)) : yield* committed(first.slotKey);

        if (!written) return { outcome: "retry" as const, jobIds };

        for (const slot of slots) outcomes.set(slot.slotKey, { item_name: slot.itemName, boss: slot.boss, winner_name: null, state: "conflict" });

        if (!noted) jobIds.push(noteId);
      }
    }

    for (const award of [...savedAwards(records), ...evidence.awards]) {
      const assigned = award.assigned !== null;
      const gap = award.writer && !assigned && award.order > previousOrder + 1;

      if (award.writer && !assigned) previousOrder = Math.max(previousOrder, award.order);

      const held = outcomes.get(award.slotKey)?.state === "held" && award.assigned !== null;

      if (outcomes.has(award.slotKey) && !held) {
        if (records.settled.get(award.slotKey)?.state === "delivered" && !(yield* lateIncident(records, award))) return { outcome: "retry" as const, jobIds };
        continue;
      }

      if (spent >= STATEMENT_BUDGET) return { outcome: "more", jobIds };

      if (!assigned && (gap || award.at >= holdFrom) && !pastDeadline) {
        if (unknownPositions) return { outcome: "waiting", jobIds };

        if (missing.slots.some(slot => award.at >= slot.at && affects(records, slot.slotKey, award))) {
          if (award.ledger !== null) holds.push({ seasonId: award.seasonId, ledger: award.ledger, members: includedMembers(award, records.roster), turns: takesTurn(award) });
          continue;
        }
      }

      const outOfOrder = assigned ? undefined : misordered.get(award.slotKey);
      const later = booked.filter(other => other.seasonId === award.seasonId && other.order > award.order);
      const view = later.length === 0 ? ledgers : withoutBookings(ledgers, later);

      const decision: Decision = outOfOrder === undefined ? decide(records, award, view, won, holds, base, pastDeadline || nowSeconds >= award.at + AWARD_WAIT_SECONDS, seasons, shifted, provisionalFor(award), unbookedFor(award)) : { kind: "refuse", state: "conflict", note: outOfOrder, log: uncheckedLog(award) };

      if (decision.kind === "wait") {
        if (decision.hold !== null) holds.push(decision.hold);

        if (decision.season === true) {
          if (!ofItem.has(award.itemId) && !seasonHeld.has(award.itemId)) {
            const items = yield* QmItemsStore;
            yield* items.recordSeenItems(raidId, [{ itemId: award.itemId, itemName: award.itemName, quality: null, boss: award.boss, at: award.at }], now);
          }

          seasonHeld.add(award.itemId);
        }

        continue;
      }

      const wrongHeld = held && decision.kind === "refuse" && decision.wrongDelivery !== undefined;

      if (held && decision.kind !== "assign" && !wrongHeld) continue;

      const commit = crypto.randomUUID();

      if (decision.kind === "refuse") {
        const jobId = `addon-conflict:${award.slotKey}`;

        spent += yield* runSettlement(store => store.commitRefuseAward({
          gate: { raidId, lease, commit, now, base, ledger: season !== null && expected !== null ? { seasonId: season.id, expected } : null, generation },
          deleteHeldSlotKey: wrongHeld ? award.slotKey : null,
          award: toAwardRow(award, { state: decision.state, winner: award.winner, winnerMember: null, ledger: award.ledger, note: decision.note, revisionBefore: null, seasonId: null, log: decision.log, kind: assigned ? "assigned" : "claim" }),
          incident: toIncidentInput(award, decision),
          alert: channels.officers === null ? null : { id: jobId, payload: officerPost(channels.officers, decision.note) },
        }));

        if (!(yield* committed(award.slotKey, decision.state))) return { outcome: "retry" as const, jobIds };

        if (channels.officers !== null) jobIds.push(jobId);
        outcomes.set(award.slotKey, { item_name: award.itemName, boss: award.boss, winner_name: award.winner, state: decision.state });
        continue;
      }

      if (decision.kind === "hold" || decision.kind === "assign") {
        if (season === null) return { outcome: "retry" as const, jobIds };
        const assignee = records.names.get(decision.memberId) ?? decision.memberId;

        if (decision.kind === "hold") {
          const note = `${award.itemName} is held for ${assignee}, who was not in the raid group. It is not open for claims.`;

          spent += yield* runSettlement(store => store.commitHoldAward({
            gate: { raidId, lease, commit, now, base, ledger: null, generation },
            boss: award.boss,
            killedAt: isoAt(award.at),
            award: toAwardRow(award, { state: "held", winner: award.winner, winnerMember: decision.memberId, ledger: null, note, revisionBefore: null, seasonId: season.id, log: null, kind: "assigned" }),
          }));

          if (!(yield* committed(award.slotKey))) return { outcome: "retry" as const, jobIds };
          outcomes.set(award.slotKey, { item_name: award.itemName, boss: award.boss, winner_name: assignee, state: "held" });
          continue;
        }

        const revision = expected ?? season.ledger_revision;
        const delivered = { ...award, winner: decision.recipient.name };
        const result: DropResult = { group: null, ledger: null, contested: false, winnerId: decision.memberId, entries: [] };
        const provenance = JSON.stringify({ award_event: award.eventId, given_event: decision.observation.eventId, assigned: true, absent_at_award: decision.absentAtAward, prized_version: records.prizedVersion });
        const reason = `Quartermaster: published Legendary assignment for ${assignee}. No credit or turn changed. The addon saw the delivery.${decision.absentAtAward ? " The member was absent when the loot opened, and got the item after joining." : ""}`;

        const { statementCount, interactionId } = yield* runSettlement(store => store.commitAssignAward({
          gate: { raidId, lease, commit, now, base, ledger: null, generation },
          deleteHeldSlotKey: held ? award.slotKey : null,
          seasonId: season.id,
          boss: award.boss,
          itemName: award.itemName,
          itemId: award.itemId,
          slotKey: award.slotKey,
          actorMemberId: award.memberId,
          winnerMemberId: decision.memberId,
          winnerCharacterId: decision.recipient.id,
          openedAt: isoAt(award.at),
          resultJson: JSON.stringify(result),
          revision,
          provenanceJson: provenance,
          reason,
          contradiction: decision.contradiction === null ? null : toContradiction(delivered, decision.contradiction),
          manualSummary: manualRecordNote(delivered.itemName, delivered.winner),
          award: toAwardRow(award, { state: "delivered", winner: decision.recipient.name, winnerMember: decision.memberId, ledger: null, note: null, revisionBefore: revision, seasonId: season.id, log: null, kind: "assigned" }),
        }));

        spent += statementCount;

        if (!(yield* committed(award.slotKey, "delivered"))) return { outcome: "retry" as const, jobIds };
        jobIds.push(...yield* lootJobIds(interactionId));
        yield* handOverAlert(award.slotKey);
        outcomes.set(award.slotKey, { item_name: award.itemName, boss: award.boss, winner_name: decision.recipient.name, state: "delivered" });
        continue;
      }

      if (season === null || expected === null) return { outcome: "retry", jobIds };
      const result = decision.result;
      const provenance = JSON.stringify({ award_event: award.eventId, given_event: decision.kind === "book" ? decision.observation.eventId : null, claims_event: award.claims?.eventId ?? null, group: award.group, claims: decision.log, prized_version: records.prizedVersion });
      const winnerId = result.winnerId;
      const revisionBooked = expected;
      const moves = decision.kind === "book" && result.contested && result.ledger !== null && later.length > 0 ? movedBookings(ledgers, view, result.ledger, result, later) : [];
      const state: AwardOutcome = decision.kind === "book" ? "delivered" : "unclaimed";

      const booking = decision.kind === "book" && winnerId !== null && result.ledger !== null
        ? (() => {
          const changed = result.entries.filter(entry => entry.before !== undefined && entry.after !== undefined && (entry.before.num !== entry.after.num || entry.before.den !== entry.after.den || entry.before.turn !== entry.after.turn));
          const winnerEntry = result.entries.find(entry => entry.memberId === winnerId);
          const inGroup = result.entries.filter(entry => entry.inGroup).length;

          return {
            ledger: result.ledger,
            winnerId,
            winnerCharacterId: decision.winnerCharacter,
            reason: `Quartermaster: ${winnerEntry?.reason ?? "decided by the published rule."} ${result.group ?? ""} group, ${inGroup} claimant${inGroup === 1 ? "" : "s"}. The addon saw the delivery.`,
            enroll,
            changed: changed.map(entry => ({
              creditNum: entry.after?.num ?? "0",
              creditDen: entry.after?.den ?? "1",
              turn: entry.after?.turn ?? 0,
              memberId: entry.memberId,
            })),
            contradiction: decision.contradiction === null ? null : toContradiction(award, decision.contradiction),
            manualSummary: manualRecordNote(award.itemName, award.winner),
          };
        })()
        : null;

      const { statementCount, interactionId } = yield* runSettlement(store => store.commitBookOrUnclaimedAward({
        gate: { raidId, lease, commit, now, base, ledger: { seasonId: season.id, expected: revisionBooked }, generation },
        seasonId: season.id,
        boss: award.boss,
        itemName: award.itemName,
        itemId: award.itemId,
        slotKey: award.slotKey,
        prized: decision.prized,
        actorMemberId: award.memberId,
        openedAt: isoAt(award.at),
        resultJson: JSON.stringify(result),
        revisionBooked,
        provenanceJson: provenance,
        moves: moves.map(move => ({ turn: move.turn, ledger: move.result.ledger, memberId: move.memberId, slotKey: move.booking.slotKey, resultJson: JSON.stringify(move.result) })),
        booking,
        award: toAwardRow(award, { state, winner: award.winner, winnerMember: winnerId, ledger: result.ledger, note: null, revisionBefore: revisionBooked, seasonId: season.id, log: decision.log }),
      }));

      spent += statementCount + 3;

      const after = yield* runSettlement(store => store.readAfterAward(`gear-loot-review:${interactionId}`, raidId));

      if (!(yield* committed(award.slotKey)) || after === null || after.expected_revision === null) return { outcome: "retry" as const, jobIds };

      expected = after.expected_revision;

      if (after.reviewed === 1) jobIds.push(`gear-loot-review:${interactionId}`);
      yield* handOverAlert(award.slotKey);
      outcomes.set(award.slotKey, { item_name: award.itemName, boss: award.boss, winner_name: award.winner, state });

      if (decision.kind === "book" && result.ledger !== null) {
        const book = ledgers.get(result.ledger);

        enroll = [];

        for (const entry of result.entries) {
          if (entry.after !== undefined) book?.set(entry.memberId, { credit: credit(BigInt(entry.after.num), BigInt(entry.after.den)), turn: entry.after.turn });
        }

        for (const move of moves) {
          const record = book?.get(move.memberId);

          if (record !== undefined) book?.set(move.memberId, { ...record, turn: move.turn });
          booked.splice(booked.indexOf(move.booking), 1, { ...move.booking, result: move.result });
        }

        booked.push(bookedFrom(award.slotKey, award.order, award.seasonId, result));

        if (winnerId !== null) won.push({ batchId: decision.batchId, itemId: award.itemId, memberId: winnerId, claim: result.entries.find(entry => entry.memberId === winnerId)?.claim ?? "main" });
      }
    }

    const noticeId = `prized-review:raid-${raidId}`;

    if (seasonHeld.size > 0) {
      if (channels.officers !== null && !(yield* runSettlement(store => store.hasJob(noticeId)))) {
        const message = yield* reviewNoticeFor(raid.title, raidId, evidence, seasonHeld);

        if (message === null) return { outcome: "waiting" as const, jobIds };
        const commit = crypto.randomUUID();

        yield* runSettlement(store => store.commitReviewNotice({
          gate: { raidId, lease, commit, now, base, ledger: null },
          notice: { id: noticeId, payload: JSON.stringify({ channel_id: channels.officers, message }) },
        }));

        if (yield* runSettlement(store => store.hasJob(noticeId))) jobIds.push(noticeId);
      }

      return { outcome: "waiting" as const, jobIds };
    }

    if (!pastDeadline) {
      const inOvertime = evidence.snapshots.some(({ at, names }) =>
        at >= raid.end && nowSeconds < at + OVERTIME_GRACE_SECONDS && new Set(names.map(foldName)).size >= 2);

      if (inOvertime || !complete(raid.status, evidence, missing, outcomes)) return { outcome: "waiting" as const, jobIds };
    }

    if (stale === null && season !== null) {
      const fresh = yield* readLedgers();

      if (fresh === null || fresh.season?.id !== season.id) return { outcome: "retry" as const, jobIds };
      const joined = withNewMembers(fresh.accounts, LEDGERS, yield* raidEnrollees(isoAt(raid.end)), ZERO).added;

      if (joined.length > 0) {
        const entering = crypto.randomUUID();
        const revision = fresh.season.ledger_revision;

        yield* runSettlement(store => store.commitEnrollment({
          gate: { raidId, lease, commit: entering, now, base: base ?? revision, ledger: { seasonId: season.id, expected: revision } },
          seasonId: season.id,
          evidenceRowid: records.evidenceRowid,
          deadline,
          generation,
          joined,
        }));

        const entered = yield* runSettlement(store => store.countEnteredAccounts(JSON.stringify(joined.map(record => [record.ledger, record.memberId])), season.id));

        if (entered < joined.length) return { outcome: "retry" as const, jobIds };
      }
    }

    const commit = crypto.randomUUID();

    const summary = [...outcomes.entries()].map(([slotKey, outcome]) => ({ ...outcome, order: evidence.awards.find(award => award.slotKey === slotKey)?.order ?? records.settled.get(slotKey)?.ord ?? missing.slots.find(slot => slot.slotKey === slotKey)?.order ?? 0 }))
      .sort((left, right) => left.order - right.order);

    const channel = raid.discord_thread ?? channels.raid;
    const summaryId = `addon-loot-summary:${raidId}`;
    const summaryJob = summary.length === 0 || channel === null ? null : { id: summaryId, payload: JSON.stringify({ channel_id: channel, message: summaryMessage(raid.title, summary) }) };

    const reviewed = yield* reviewNoticeFor(raid.title, raidId, evidence, seasonHeld);
    const noticeJob = reviewed === null || channels.officers === null ? null : { id: noticeId, payload: JSON.stringify({ channel_id: channels.officers, message: reviewed }) };

    yield* runSettlement(store => store.closeSettledRaid({
      raidId,
      lease,
      commit,
      now,
      deadline,
      generation,
      outcomesCount: outcomes.size,
      evidenceRowid: records.evidenceRowid,
      cancelled,
      benchSnapshot,
      summaryJob,
      noticeJob,
    }));
    const done = yield* runSettlement(store => store.readSettlementStateOnly(raidId));

    if (done !== "settled") return { outcome: "retry" as const, jobIds };

    if (summaryJob !== null) jobIds.push(summaryId);

    if (noticeJob !== null) jobIds.push(noticeId);

    return { outcome: "settled" as const, jobIds };
  });
}

function planBenchRecount(raidId: number, memberId: string, now: string, marks: "current" | readonly BenchTime[]): Effect.Effect<BenchRecountFacts, D1Failed, AddonSettlementStore | LegendaryReconciliationStore | LegendaryEvidenceStore> {
  return Effect.gen(function* () {
    const loaded = yield* settledAttendance(raidId);

    if (loaded === null) return { kind: "unsettled" as const };
    const officer = loaded.officer;

    if (officer === null) return { kind: "no_officer" as const, uploadGeneration: loaded.generation };

    const { raid, evidence, people } = loaded;
    const planned = marks === "current" ? yield* attendanceDrafts(raid, evidence, people) : null;
    const { drafts, onlineIds } = planned ?? attendancePlan(raid, evidence, people, marks === "current" ? [] : marks);

    if (yield* runSettlement(store => store.hasProtectedAttendance(raidId, memberId, onlineIds))) {
      return { kind: "protected" as const, uploadGeneration: loaded.generation, onlineIds };
    }

    const draft = drafts.find(candidate => candidate.memberId === memberId);

    const benchMarkGuard = planned === null ? null : (() => {
      const mark = planned.marks.find(candidate => candidate.memberId === memberId);

      return mark === undefined ? "" : JSON.stringify([mark.fromMinute, mark.toMinute]);
    })();

    if (draft === undefined) {
      return { kind: "delete" as const, uploadGeneration: loaded.generation, onlineIds, benchMarkGuard };
    }

    return { kind: "upsert" as const, uploadGeneration: loaded.generation, onlineIds, benchMarkGuard, officer, now, draft };
  });
}

export function recountBench(raidId: number, memberId: string, now: string): Effect.Effect<boolean, D1Failed, AddonSettlementStore | LegendaryReconciliationStore | LegendaryEvidenceStore> {
  return Effect.gen(function* () {
    const facts = yield* planBenchRecount(raidId, memberId, now, "current");

    if (facts.kind === "unsettled" || facts.kind === "no_officer" || facts.kind === "protected") return false;

    return yield* runSettlement(store => store.commitBenchRecount(raidId, memberId, facts));
  }).pipe(Effect.mapError(mapSettlementError));
}

export function benchStampRecount(raidId: number, mark: BenchTime, now: string) {
  return planBenchRecount(raidId, mark.memberId, now, [mark]).pipe(Effect.mapError(mapSettlementError));
}

export function benchRemovalRecount(raidId: number, memberId: string, now: string): Effect.Effect<BenchRecountFacts, D1Failed, AddonSettlementStore | LegendaryReconciliationStore | LegendaryEvidenceStore> {
  return planBenchRecount(raidId, memberId, now, []).pipe(Effect.mapError(mapSettlementError));
}

export function dueRaids(now: string): Effect.Effect<readonly number[], D1Failed, AddonSettlementStore> {
  return runSettlement(store => store.dueRaids({
    deadlineSeconds: RAID_UPLOAD_SECONDS,
    settleAfterEndSeconds: SETTLE_AFTER_END_SECONDS,
    settleQuietSeconds: SETTLE_QUIET_SECONDS,
    now,
    nowSeconds: toUnix(now),
    limit: DUE_RAID_LIMIT,
  }));
}

export function settle(raidId: number, now: string, channels: SettleChannels): Effect.Effect<SettleResult, D1Failed, SettlementStores> {
  return Effect.gen(function* () {
    const lease = crypto.randomUUID();
    const taken = yield* runSettlement(store => store.claimLease(raidId, lease, isoAt(toUnix(now) + LEASE_SECONDS), now));

    if (!taken) {
      const current = yield* runSettlement(store => store.readSettlementState(raidId));
      let alerts: readonly string[] = [];

      if (current?.state === "settled") {
        alerts = yield* lateReports(raidId, now, channels.officers);
        const generation = current.upload_generation;
        const loaded = yield* settledAttendance(raidId);

        if (loaded === null || loaded.officer === null) {
          yield* runSettlement(store => store.advanceLateReadGeneration(raidId, generation));
        } else {
          yield* commitAttendance({ ...loaded, officer: loaded.officer }, { kind: "settled", generation }, now, generation);
        }
      }

      return { outcome: "busy" as const, jobIds: alerts };
    }

    return yield* Effect.uninterruptibleMask(restore =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(restore(run(raidId, lease, now, channels)));
        yield* runSettlement(store => store.releaseLease(raidId, lease));

        if (Exit.isSuccess(exit)) return exit.value;

        return yield* Effect.failCause(exit.cause);
      }),
    );
  }).pipe(Effect.mapError(mapSettlementError));
}

export function dueAt(raidId: number): Effect.Effect<number | null, D1Failed, AddonSettlementStore> {
  return Effect.map(runSettlement(store => store.dueAt(raidId)), row => (row === null ? null : dueTime(row.end, row.last_upload)));
}

export function awards(raidId: number, now: string, known?: CharacterIndex, knownChain?: ChainSnapshot | null): Effect.Effect<readonly AwardView[], D1Failed, SettlementStores> {
  return Effect.gen(function* () {
    if ((yield* runSettlement(store => store.readIsOptional(raidId))) === 1) return [];
    const roster = known ?? (yield* rosterAt(raidId, now));
    const events = yield* trustedEvents(raidId, RAID_UPLOAD_SECONDS, knownChain);
    const people = yield* everyone();
    const evidence = mergeEvidence(events, people);
    const settled = yield* settledRows(raidId);
    const closed = yield* runSettlement(store => store.isSettled(raidId));
    const views = new Map<string, AwardView>();

    for (const award of evidence.awards) {
      const delivery = matchDelivery(award, evidence.observations, roster, award.winner === null ? null : roster.resolve(award.winner));

      const observed = delivery.kind === "elsewhere" ? delivery.to
        : award.winner === null && award.writer && award.refusal === null
          ? evidence.observations.find(entry => entry.slotKey === award.slotKey && sameItem(entry, award))?.to
          : undefined;

      const view: AwardView = withReported({
        slot_key: award.slotKey, item_id: award.itemId, name: award.itemName, boss: award.boss, order: award.order, winner: award.winner, ledger: award.ledger,
        state: "pending", given_to: delivery.kind === "seen" ? delivery.observation.to : observed ?? null, claimants: award.claimants, passes: award.passes,
      }, reportedRecipient(award, evidence.tradeReports, roster));

      views.set(award.slotKey, award.assigned === null ? view : withAssigned(view, award.assigned.inRaid, award.assigned.memberId));
    }

    for (const row of settled.values()) {
      const seen = views.get(row.slot_key);
      const live = seen !== undefined && sameItem({ itemId: seen.item_id, itemName: seen.name }, { itemId: row.item_id, itemName: row.item_name }) ? seen : undefined;

      const view: AwardView = withReported({
        slot_key: row.slot_key, item_id: row.item_id, name: row.item_name, boss: row.boss, order: row.ord, winner: row.winner_name, ledger: row.ledger, state: row.state === "held" ? "pending" : row.state,
        given_to: live?.given_to ?? null, claimants: live?.claimants ?? [], passes: live?.passes ?? [],
      }, row.state === "unclaimed" ? live?.reported_to : undefined);

      views.set(row.slot_key, row.kind === "assigned" ? withAssigned(view, row.state !== "held", row.winner_member_id) : view);
    }

    return [...views.values()].filter(view => !closed || settled.has(view.slot_key)).sort((left, right) => left.order - right.order || (left.slot_key < right.slot_key ? -1 : 1));
  }).pipe(Effect.mapError(mapSettlementError));
}

export function notes(raidId: number): Effect.Effect<readonly string[], D1Failed, AddonSettlementStore> {
  return runSettlement(store => store.readNotes(raidId));
}

function withReported(view: AwardView, reported: string | null | undefined): AwardView {
  return reported === null || reported === undefined ? view : { ...view, reported_to: reported };
}

function withAssigned(view: AwardView, inRaid: boolean, memberId: string | null): AwardView {
  const assigned = { ...view, assigned: true as const, assigned_in_raid: inRaid };

  return memberId === null ? assigned : { ...assigned, assigned_member_id: memberId };
}

function dueTime(end: number, lastUpload: number): number {
  return Math.min(end + RAID_UPLOAD_SECONDS, Math.max(end + SETTLE_AFTER_END_SECONDS, lastUpload + SETTLE_QUIET_SECONDS));
}

function isDue(end: number, lastUpload: number, now: number): boolean {
  return now >= dueTime(end, lastUpload);
}

function complete(status: string, evidence: RaidEvidence, missing: MissingPositions, outcomes: ReadonlyMap<string, { readonly state: AwardOutcome }>): boolean {
  const final = (award: AwardClaim) => {
    const state = outcomes.get(award.slotKey)?.state;

    return state !== undefined && state !== "held";
  };

  return status !== "cancelled" && evidence.awards.some(award => award.writer) && missing.slots.length === 0 && missing.orders.length === 0 && evidence.awards.every(final)
    && [...outcomes.values()].every(outcome => outcome.state !== "held");
}
