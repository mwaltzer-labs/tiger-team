import * as Effect from "effect/Effect";
import {
  addCredit,
  outsideReason,
  QUALIFYING_RAIDS,
  rankGroup,
  selectGroup,
  ZERO,
  type Claim,
  type ClaimGroupName,
  type Ledger,
} from "@tiger/core/quartermaster";
import { D1Failed } from "../stores/d1.ts";
import type { Actor } from "../stores/jobs-store.ts";
import { QmItemsStore, type AmbiguousItem, type ItemRef, type ItemReview, type ItemStatus, type LootItem, type ReviewReceipt, type SeasonMapping, type SeasonReceipt } from "../stores/qm-items-store.ts";
import {
  QuartermasterStore,
  QuartermasterStoreError,
  type AwardFilter,
  type CreditedRaidVisibility,
  type DropResult,
  type DropView,
  type Enrollee,
  type LedgerRecord,
  type LedgerStandings,
  type MemberStandingRead,
  type ResultEntry,
  type Season,
  type SeasonAward,
  type SeasonRow,
  type Standing,
  type StartSeasonOutcome,
} from "../stores/quartermaster-store.ts";

export interface ItemPreview {
  readonly itemName: string;
  readonly prized: boolean;
  readonly need: { readonly group: ClaimGroupName; readonly ledger: Ledger } | null;
  readonly standing: Standing | null;
}

export interface LedgerBook {
  readonly records: ReadonlyMap<string, LedgerRecord>;
  readonly nextTurn: number;
}

type Outcome<Value, Failure extends string> = { readonly outcome: "ok"; readonly value: Value } | { readonly outcome: Failure; readonly detail?: string };

export type MapItemSeasonOutcome =
  | { readonly outcome: "ok"; readonly value: { readonly changed: number; readonly missing: number; readonly raidIds: readonly number[] }; readonly revision?: number | undefined; readonly replayed?: false }
  | { readonly outcome: "ok"; readonly value: { readonly changed: number; readonly missing: number; readonly raidIds: readonly number[] }; readonly revision?: number | undefined; readonly replayed: true; readonly closed: boolean }
  | { readonly outcome: "ambiguous"; readonly ambiguous: AmbiguousItem }
  | { readonly outcome: "not_authorized" | "no_season"; readonly detail?: string };

export type ReviewLootItemsOutcome =
  | { readonly outcome: "ok"; readonly value: { readonly changed: number; readonly missing: number; readonly revision: number }; readonly replayed?: boolean }
  | { readonly outcome: "ambiguous"; readonly ambiguous: AmbiguousItem }
  | { readonly outcome: "not_authorized"; readonly detail?: string };

export type ReadReviewReceiptOutcome =
  | { readonly outcome: "ok"; readonly receipt: ReviewReceipt | null }
  | { readonly outcome: "not_authorized" };

export type CheckItemRefsOutcome =
  | { readonly outcome: "ok" }
  | { readonly outcome: "not_authorized" }
  | { readonly outcome: "ambiguous"; readonly ambiguous: AmbiguousItem };

export type SetPrizedOutcome =
  | Outcome<null, "not_authorized" | "not_found">
  | { readonly outcome: "ambiguous"; readonly ambiguous: AmbiguousItem };

export type QuartermasterOpening = { readonly season: string; readonly ledgers: Readonly<Record<Ledger, readonly string[]>> };

export type QuartermasterStores = QuartermasterStore | QmItemsStore;

const mapQuartermasterError = (error: D1Failed): D1Failed =>
  error.cause instanceof QuartermasterStoreError
    ? new D1Failed({ operation: error.operation, cause: new Error(error.cause.reason) })
    : error;

const withQuartermaster = <A>(
  run: (store: QuartermasterStore["Service"]) => Effect.Effect<A, D1Failed>,
): Effect.Effect<A, D1Failed, QuartermasterStore> =>
  Effect.flatMap(QuartermasterStore, run).pipe(Effect.mapError(mapQuartermasterError));

export function proposeResult(prized: boolean, claims: readonly Claim[], claimNames: ReadonlyMap<string, string>, book: (ledger: Ledger) => LedgerBook): DropResult {
  const nameOf = (memberId: string) => claimNames.get(memberId) ?? memberId;
  const group = selectGroup(prized, claims);

  if (group === null) {
    return { group: null, ledger: null, contested: false, winnerId: null, entries: claims.map(claim => ({ memberId: claim.memberId, name: nameOf(claim.memberId), claim: claim.claim, qualified: claim.qualified, inGroup: false, reason: "Passed." })) };
  }

  const { records, nextTurn: turn } = book(group.ledger);

  const ranked = rankGroup(group.memberIds.map(memberId => {
    const record = records.get(memberId);

    if (record === undefined) throw new Error("A claimant has no ledger record");

    return { memberId, credit: record.credit, turn: record.turn };
  }));

  if (ranked === null) throw new Error("The selected group is empty");
  const entries: ResultEntry[] = [];

  for (const standing of ranked.order) {
    const claim = claims.find(entry => entry.memberId === standing.memberId);
    const after = addCredit(standing.credit, ranked.changes.get(standing.memberId) ?? ZERO);
    const newTurn = ranked.contested && standing === ranked.winner ? turn : standing.turn;

    entries.push({
      memberId: standing.memberId,
      name: nameOf(standing.memberId),
      claim: claim?.claim ?? "main",
      qualified: claim?.qualified ?? false,
      inGroup: true,
      reason: ranked.reasons.get(standing.memberId) ?? "",
      before: { num: String(standing.credit.num), den: String(standing.credit.den), turn: standing.turn },
      after: { num: String(after.num), den: String(after.den), turn: newTurn },
    });
  }

  for (const claim of claims.filter(entry => !group.memberIds.includes(entry.memberId))) {
    entries.push({ memberId: claim.memberId, name: nameOf(claim.memberId), claim: claim.claim, qualified: claim.qualified, inGroup: false, reason: outsideReason(group.name, claim) });
  }

  return { group: group.name, ledger: group.ledger, contested: ranked.contested, winnerId: ranked.winner.memberId, entries };
}

export function canRunLoot(actor: Actor): Effect.Effect<boolean, D1Failed, QuartermasterStore> {
  return withQuartermaster(store => store.canRunLoot(actor));
}

export function currentSeason(): Effect.Effect<Season | null, D1Failed, QuartermasterStore> {
  return withQuartermaster(store => store.currentSeason());
}

export function creditedRaids(memberId: string, before: string, visibility: CreditedRaidVisibility): Effect.Effect<number, D1Failed, QuartermasterStore> {
  return Effect.map(creditedRaidCounts(before, memberId, visibility), counts => counts.get(memberId) ?? 0);
}

export function creditedRaidCounts(before: string, memberId: string | null, visibility: CreditedRaidVisibility): Effect.Effect<ReadonlyMap<string, number>, D1Failed, QuartermasterStore> {
  return withQuartermaster(store => store.creditedRaidCounts(before, memberId, visibility));
}

export function raidEnrollees(cutoff: string): Effect.Effect<readonly Enrollee[], D1Failed, QuartermasterStore> {
  return withQuartermaster(store => store.raidEnrollees(cutoff));
}

export function seasonAccounts(seasonId: number): Effect.Effect<ReadonlyMap<Ledger, ReadonlyMap<string, LedgerRecord>>, D1Failed, QuartermasterStore> {
  return withQuartermaster(store => store.seasonAccounts(seasonId));
}

export function readMemberStanding(actor: Actor, now: string): Effect.Effect<MemberStandingRead, D1Failed, QuartermasterStore> {
  if (actor.member_id.trim().length === 0) {
    return Effect.fail(new D1Failed({ operation: "quartermaster.readMemberStanding", cause: new Error("actor must be identified") }));
  }

  if (!Number.isFinite(Date.parse(now))) {
    return Effect.fail(new D1Failed({ operation: "quartermaster.readMemberStanding", cause: new Error("now must be an ISO timestamp") }));
  }

  return withQuartermaster(store => store.readMemberStanding(actor, now));
}

export function ledgerStandings(seasonId?: number, now: string = new Date().toISOString()): Effect.Effect<LedgerStandings, D1Failed, QuartermasterStore> {
  return withQuartermaster(store => store.ledgerStandings(seasonId, now));
}

export function prizedItemCount(): Effect.Effect<number, D1Failed, QuartermasterStore> {
  return withQuartermaster(store => store.prizedItemCount());
}

export function memberIdByName(name: string): Effect.Effect<string | null, D1Failed, QuartermasterStore> {
  return withQuartermaster(store => store.memberIdByName(name));
}

export function seasonAwardCount(): Effect.Effect<number, D1Failed, QuartermasterStore> {
  return withQuartermaster(store => store.seasonAwardCount());
}

export function seasonAwards(filter: AwardFilter): Effect.Effect<readonly SeasonAward[], D1Failed, QuartermasterStore> {
  return withQuartermaster(store => store.seasonAwards(filter));
}

export function startSeason(actor: Actor, input: { readonly name: string; readonly seed: string; readonly now: string }): Effect.Effect<StartSeasonOutcome, D1Failed, QuartermasterStore> {
  return withQuartermaster(store => store.startSeason(actor, input));
}

export function openingOrder(seasonName?: string): Effect.Effect<QuartermasterOpening | null, D1Failed, QuartermasterStore> {
  return withQuartermaster(store => store.openingOrder(seasonName));
}

export function seasons(): Effect.Effect<readonly SeasonRow[], D1Failed, QuartermasterStore> {
  return withQuartermaster(store => store.seasons());
}

export function pendingSeasonAwards(now: string): Effect.Effect<number, D1Failed, QuartermasterStore> {
  return withQuartermaster(store => store.pendingSeasonAwards(now));
}

export function lastAward(itemName: string): Effect.Effect<DropView | null, D1Failed, QuartermasterStore> {
  return withQuartermaster(store => store.lastAward(itemName));
}

const replayedSeason = ({ changed, missing, raidIds, closed, revision }: SeasonReceipt) => (
  revision === undefined
    ? { outcome: "ok" as const, value: { changed, missing, raidIds }, replayed: true as const, closed }
    : { outcome: "ok" as const, value: { changed, missing, raidIds }, revision, replayed: true as const, closed }
);

const savedSeason = ({ changed, missing, raidIds, revision }: { readonly changed: number; readonly missing: number; readonly raidIds: readonly number[]; readonly revision?: number | undefined }) => (
  revision === undefined
    ? { outcome: "ok" as const, value: { changed, missing, raidIds } }
    : { outcome: "ok" as const, value: { changed, missing, raidIds }, revision }
);

export function readReviewReceipt(
  actor: Actor,
  callKey: string,
): Effect.Effect<ReadReviewReceiptOutcome, D1Failed, QuartermasterStores> {
  return Effect.gen(function* () {
    const items = yield* QmItemsStore;

    if (!(yield* canRunLoot(actor))) return { outcome: "not_authorized" as const };

    return { outcome: "ok" as const, receipt: yield* items.readReviewReceipt(actor.member_id, callKey) };
  });
}

export function findAmbiguousItem(refs: readonly ItemRef[]): Effect.Effect<AmbiguousItem | null, D1Failed, QmItemsStore> {
  return Effect.flatMap(QmItemsStore, items => items.findAmbiguousItem(refs));
}

export function prizedRevision(): Effect.Effect<number, D1Failed, QmItemsStore> {
  return Effect.flatMap(QmItemsStore, items => items.prizedRevision());
}

export function checkSeasonItemRefs(
  actor: Actor,
  refs: readonly ItemRef[],
  callKey?: string,
): Effect.Effect<CheckItemRefsOutcome, D1Failed, QuartermasterStores> {
  return Effect.gen(function* () {
    const items = yield* QmItemsStore;

    if (!(yield* canRunLoot(actor))) return { outcome: "not_authorized" as const };

    if (callKey !== undefined && (yield* items.readSeasonReceipt(actor.member_id, callKey)) !== null) {
      return { outcome: "ok" as const };
    }

    const ambiguous = yield* items.findAmbiguousItem(refs);

    return ambiguous === null ? { outcome: "ok" as const } : { outcome: "ambiguous" as const, ambiguous };
  });
}

export function mapItemSeason(
  actor: Actor,
  input: { readonly refs: readonly ItemRef[]; readonly season: string; readonly now: string; readonly callKey?: string | undefined; readonly onlyUnset?: boolean },
): Effect.Effect<MapItemSeasonOutcome, D1Failed, QuartermasterStores> {
  return Effect.gen(function* () {
    const items = yield* QmItemsStore;

    if (!(yield* canRunLoot(actor))) return { outcome: "not_authorized" as const };

    if (input.callKey !== undefined) {
      const existing = yield* items.readSeasonReceipt(actor.member_id, input.callKey);

      if (existing !== null) return replayedSeason(existing);
    }

    if (input.refs.length === 0) {
      if (input.callKey !== undefined) {
        const done = yield* items.mapItemSeasonsOnce([], { memberId: actor.member_id, callKey: input.callKey, now: input.now, closed: false });

        if (done.outcome === "ambiguous") return done;

        if (done.replayed) return replayedSeason(done);

        return savedSeason(done);
      }

      return { outcome: "ok" as const, value: { changed: 0, missing: 0, raidIds: [] } };
    }

    const season = yield* withQuartermaster(store => store.seasonByName(input.season));

    if (season === null) return { outcome: "no_season" as const };
    const mappings: readonly SeasonMapping[] = input.refs.map(ref => ({ ref, seasonId: season.id, onlyUnset: input.onlyUnset }));

    if (input.callKey === undefined) {
      const mapped = yield* items.mapItemSeasons(mappings);

      if (mapped.outcome === "ambiguous") return mapped;

      return { outcome: "ok" as const, value: { changed: mapped.changed, missing: mapped.missing, raidIds: mapped.raidIds } };
    }

    const done = yield* items.mapItemSeasonsOnce(mappings, { memberId: actor.member_id, callKey: input.callKey, now: input.now, closed: season.status === "closed" });

    if (done.outcome === "ambiguous") return done;

    if (done.replayed) return replayedSeason(done);

    return savedSeason(done);
  });
}

export function setPrized(
  actor: Actor,
  input: { readonly itemName: string; readonly prized: boolean; readonly now: string; readonly callKey?: string | undefined },
): Effect.Effect<SetPrizedOutcome, D1Failed, QuartermasterStores> {
  return Effect.gen(function* () {
    const items = yield* QmItemsStore;

    if (!(yield* canRunLoot(actor))) return { outcome: "not_authorized" as const };
    const reviews = [{ ref: { name: input.itemName }, status: input.prized ? "prized" as const : "ordinary" as const }];

    if (input.callKey !== undefined) {
      const done = yield* items.reviewItemsOnce(reviews, actor.member_id, input.now, input.callKey);

      if (done.outcome === "ambiguous") return done;

      return done.changed > 0 ? { outcome: "ok" as const, value: null } : { outcome: "not_found" as const };
    }

    const done = yield* items.reviewItems(reviews, actor.member_id, input.now);

    if (done.outcome === "ambiguous") return done;

    return done.results[0]?.found === true ? { outcome: "ok" as const, value: null } : { outcome: "not_found" as const };
  });
}

export function lootItems(filter: ItemStatus | "all", raidId?: number): Effect.Effect<{ readonly revision: number; readonly items: readonly LootItem[] }, D1Failed, QmItemsStore> {
  return Effect.flatMap(QmItemsStore, items => items.listItemsWithRevision(filter, raidId));
}

export function reviewLootItems(
  actor: Actor,
  reviews: readonly ItemReview[],
  now: string,
  callKey?: string,
): Effect.Effect<ReviewLootItemsOutcome, D1Failed, QuartermasterStores> {
  return Effect.gen(function* () {
    const items = yield* QmItemsStore;

    if (!(yield* canRunLoot(actor))) return { outcome: "not_authorized" as const };

    if (callKey !== undefined) {
      const done = yield* items.reviewItemsOnce(reviews, actor.member_id, now, callKey);

      if (done.outcome === "ambiguous") return done;

      const value = { changed: done.changed, missing: done.missing, revision: done.revision };

      return done.replayed ? { outcome: "ok" as const, value, replayed: true } : { outcome: "ok" as const, value };
    }

    const done = yield* items.reviewItems(reviews, actor.member_id, now);

    if (done.outcome === "ambiguous") return done;
    const found = done.results.filter(result => result.found).length;

    return { outcome: "ok" as const, value: { changed: found, missing: done.results.length - found, revision: yield* items.prizedRevision() } };
  });
}

export function preview(memberId: string, itemName: string, now: string): Effect.Effect<ItemPreview, D1Failed, QuartermasterStore> {
  return withQuartermaster(store => Effect.gen(function* () {
    const prized = yield* store.isPrized(itemName);
    const season = yield* store.currentSeason();

    if (season === null) return { itemName, prized, need: null, standing: null };
    const counts = yield* store.creditedRaidCounts(now, memberId, { kind: "viewer", viewerId: memberId });
    const qualified = (counts.get(memberId) ?? 0) >= QUALIFYING_RAIDS;
    const group = selectGroup(prized, [{ memberId, claim: "main", qualified }]);

    if (group === null) return { itemName, prized, need: null, standing: null };

    return { itemName, prized, need: { group: group.name, ledger: group.ledger }, standing: yield* store.ledgerStanding(season.id, group.ledger, memberId, now) };
  }));
}
