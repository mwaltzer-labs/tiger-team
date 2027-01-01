import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { nonNegativeInt, strictFields } from "@tiger/core/schema";
import type { D1Database, D1PreparedStatement, D1Result, D1Value } from "@tiger/core/d1-types";
import { batchRequiredError, d1BatchRows, d1Num, runCheckedD1BatchWith, runD1Batch, storeFail, tryD1Sync as syncD1, tryD1, type D1Failed } from "./d1.ts";

const decodeNumberArray = Schema.decodeUnknownSync(Schema.Array(Schema.Finite));

const decodeStringArray = Schema.decodeUnknownSync(Schema.Array(Schema.String));

const lootItemSchema = Schema.Struct({
  id: Schema.Finite,
  item_id: Schema.NullOr(Schema.Finite),
  name: Schema.String,
  quality: Schema.NullOr(Schema.Finite),
  status: Schema.Literals(["unreviewed", "ordinary", "prized"]),
  season_id: Schema.NullOr(Schema.Finite),
  first_raid_id: Schema.NullOr(Schema.Finite),
  first_boss: Schema.NullOr(Schema.String),
  first_seen_at: Schema.NullOr(Schema.String),
});

const decodeLootItems = Schema.decodeUnknownSync(Schema.Array(lootItemSchema));

const reviewReceiptSchema = Schema.Struct({
  changed: nonNegativeInt,
  missing: nonNegativeInt,
  revision: nonNegativeInt,
});

const seasonReceiptSchema = Schema.Struct({
  changed: nonNegativeInt,
  missing: nonNegativeInt,
  raidIds: Schema.Array(Schema.Int),
  closed: Schema.Boolean,
  revision: Schema.optionalKey(nonNegativeInt),
});

const decodeReviewReceipt = Schema.decodeUnknownSync(reviewReceiptSchema, strictFields);

const decodeSeasonReceipt = Schema.decodeUnknownSync(seasonReceiptSchema, strictFields);

export const LEGENDARY_QUALITY = 5;

export interface PrizedList {
  readonly ids: readonly number[];
  readonly names: readonly string[];
}

export interface ItemFacts {
  readonly itemId: number | null;
  readonly itemName: string;
  readonly quality?: number | null | undefined;
}

export function isPrizedItem(list: PrizedList, item: ItemFacts): boolean {
  if ((item.quality ?? 0) >= LEGENDARY_QUALITY) return true;

  if (item.itemId !== null && item.itemId > 0 && list.ids.includes(item.itemId)) return true;
  const needle = fold(item.itemName);

  return needle !== "" && list.names.some(name => fold(name) === needle);
}

export type ItemStatus = "unreviewed" | "ordinary" | "prized";

export interface LootItem {
  readonly id: number;
  readonly item_id: number | null;
  readonly name: string;
  readonly quality: number | null;
  readonly status: ItemStatus;
  readonly season_id: number | null;
  readonly first_raid_id: number | null;
  readonly first_boss: string | null;
  readonly first_seen_at: string | null;
}

export type ReviewReceipt = typeof reviewReceiptSchema.Type;

export type SeasonReceipt = typeof seasonReceiptSchema.Type;

export interface SeenItem {
  readonly itemId: number;
  readonly itemName: string;
  readonly quality: number | null;
  readonly boss: string;
  readonly at: number;
}

export type ItemSeasonEntry = { readonly item_id: number; readonly season_id: number } | { readonly name: string; readonly season_id: number };

export interface ItemRef {
  readonly itemId?: number | undefined;
  readonly name?: string | undefined;
}

export interface ItemReview {
  readonly ref: ItemRef;
  readonly status: ItemStatus;
  readonly onlyFrom?: ItemStatus | undefined;
}

export interface AmbiguousItem {
  readonly name: string;
  readonly itemIds: readonly number[];
}

export interface ReviewResult {
  readonly found: boolean;
  readonly listChanged: boolean;
}

export type ReviewItemsResult =
  | { readonly outcome: "ok"; readonly results: readonly ReviewResult[] }
  | { readonly outcome: "ambiguous"; readonly ambiguous: AmbiguousItem };

export type ReviewItemsOnceResult =
  | ({ readonly outcome: "ok"; readonly replayed: boolean } & ReviewReceipt)
  | { readonly outcome: "ambiguous"; readonly ambiguous: AmbiguousItem };

export interface SeasonMapping {
  readonly ref: ItemRef;
  readonly seasonId: number;
  readonly onlyUnset?: boolean | undefined;
}

export interface SeasonMapped {
  readonly changed: number;
  readonly missing: number;
  readonly raidIds: readonly number[];
}

export type MapItemSeasonsResult =
  | ({ readonly outcome: "ok" } & SeasonMapped)
  | { readonly outcome: "ambiguous"; readonly ambiguous: AmbiguousItem };

export type MapItemSeasonsOnceResult =
  | ({ readonly outcome: "ok"; readonly replayed: boolean } & SeasonReceipt)
  | { readonly outcome: "ambiguous"; readonly ambiguous: AmbiguousItem };

export interface MapItemSeasonsOnceInput {
  readonly memberId: string;
  readonly callKey: string;
  readonly now: string;
  readonly closed: boolean;
}

interface ItemReviewCall {
  readonly memberId: string;
  readonly kind: "review" | "season";
  readonly callKey: string;
}

interface ReviewGuard {
  readonly sql: string;
  readonly values: readonly D1Value[];
}

interface FoundItem {
  readonly id: number;
  readonly item_id: number | null;
  readonly status: ItemStatus;
  readonly season_id: number | null;
}

interface PlannedItemReviews {
  readonly expectedRevision: number;
  readonly listChanged: boolean;
  readonly results: readonly ReviewResult[];
  readonly statements: D1PreparedStatement[];
  readonly postGuard: ReviewGuard;
}

interface PlannedSeasonMappings {
  readonly changed: number;
  readonly missing: number;
  readonly itemIds: readonly number[];
  readonly statements: D1PreparedStatement[];
  readonly nameGuard: ReviewGuard;
}

class QmItemsStoreError extends Data.TaggedError("QmItemsStoreError")<{
  readonly operation: string;
  readonly reason: string;
}> {
  override get message(): string {
    return this.reason;
  }
}

const MAX_REVIEW_ATTEMPTS = 5;

const NO_RECEIPT_SQL = "NOT EXISTS (SELECT 1 FROM qm_item_review_calls WHERE member_id = ? AND kind = ? AND call_key = ?)";

const REVISION_SQL = "COALESCE((SELECT revision FROM qm_prized_revision WHERE id = 1), 0)";

const REVISION_MATCH_SQL = `${REVISION_SQL} = ?`;

const PRIZED_IDS_SQL = "(SELECT json_group_array(item_id) FROM (SELECT item_id FROM qm_items WHERE status = 'prized' AND item_id IS NOT NULL ORDER BY item_id))";

const PRIZED_NAMES_SQL = "(SELECT json_group_array(name) FROM (SELECT name FROM qm_items WHERE status = 'prized' AND item_id IS NULL ORDER BY name))";

const PRIZED_AS_OF_SQL = `SELECT revision, ids, names FROM (
  SELECT 0 AS is_current, revision_before AS revision, ids, names FROM qm_prized_log WHERE julianday(changed_at) > julianday(?)
  UNION ALL SELECT 1, ${REVISION_SQL}, ${PRIZED_IDS_SQL}, ${PRIZED_NAMES_SQL}
) ORDER BY is_current, revision LIMIT 1`;

const ITEM_COLUMNS = "id, item_id, name, quality, status, season_id, first_raid_id, first_boss, first_seen_at";

function fold(name: string): string {
  return name.trim().replace(/[A-Z]/gu, char => char.toLowerCase());
}

function sortedNames(names: readonly string[]): readonly string[] {
  return names.toSorted((left, right) => (fold(left) < fold(right) ? -1 : fold(left) > fold(right) ? 1 : 0));
}

export function prizedListOf(ids: readonly number[], names: readonly string[]): PrizedList {
  return { ids: [...new Set(ids)].toSorted((left, right) => left - right), names: sortedNames(names) };
}

const failStore = storeFail(input => new QmItemsStoreError(input));

const batchRequired = batchRequiredError(input => new QmItemsStoreError(input), "D1 batch is required for the loot items");

const JSON_EACH_CHUNK_SIZE = 500;

function revisionGuard(expectedRevision: number, call?: ItemReviewCall): ReviewGuard {
  if (call === undefined) return { sql: REVISION_MATCH_SQL, values: [expectedRevision] };

  return { sql: `${REVISION_MATCH_SQL} AND ${NO_RECEIPT_SQL}`, values: [expectedRevision, call.memberId, call.kind, call.callKey] };
}

function combineGuards(guards: readonly ReviewGuard[]): ReviewGuard {
  const parts: string[] = [];
  const values: D1Value[] = [];

  for (const guard of guards) {
    if (guard.sql === "") continue;
    parts.push(guard.sql);
    values.push(...guard.values);
  }

  return { sql: parts.join(" AND "), values };
}

function nameCountGuard(names: readonly string[], expected: 0 | 1): ReviewGuard {
  if (names.length === 0) return { sql: "", values: [] };

  return {
    sql: `NOT EXISTS (SELECT 1 FROM json_each(?) AS target WHERE (SELECT COUNT(*) FROM qm_items WHERE name = target.value) <> ${expected})`,
    values: [JSON.stringify(names)],
  };
}

function unseenInsertedGuard(names: readonly string[]): ReviewGuard {
  if (names.length === 0) return { sql: "", values: [] };

  return {
    sql: "NOT EXISTS (SELECT 1 FROM json_each(?) AS target WHERE (SELECT COUNT(*) FROM qm_items WHERE name = target.value) <> 1 OR NOT EXISTS (SELECT 1 FROM qm_items WHERE name = target.value AND item_id IS NULL))",
    values: [JSON.stringify(names)],
  };
}

function logStatement(db: D1Database, now: string, guard?: ReviewGuard): D1PreparedStatement {
  if (guard === undefined) {
    return db.prepare(`INSERT INTO qm_prized_log (revision_before, changed_at, ids, names)
      SELECT ${REVISION_SQL}, ?, ${PRIZED_IDS_SQL}, ${PRIZED_NAMES_SQL}`).bind(now);
  }

  return db.prepare(`INSERT INTO qm_prized_log (revision_before, changed_at, ids, names)
    SELECT ${REVISION_SQL}, ?, ${PRIZED_IDS_SQL}, ${PRIZED_NAMES_SQL}
    WHERE ${guard.sql}`).bind(now, ...guard.values);
}

function bumpRevision(db: D1Database, now: string, guard?: ReviewGuard): D1PreparedStatement {
  if (guard === undefined) {
    return db.prepare("INSERT INTO qm_prized_revision (id, revision, changed_at) VALUES (1, 1, ?) ON CONFLICT (id) DO UPDATE SET revision = revision + 1, changed_at = excluded.changed_at").bind(now);
  }

  return db.prepare(`INSERT INTO qm_prized_revision (id, revision, changed_at)
    SELECT 1, 1, ? FROM (SELECT 1)
    WHERE ${guard.sql}
    ON CONFLICT (id) DO UPDATE SET revision = revision + 1, changed_at = excluded.changed_at`).bind(now, ...guard.values);
}

function runBatch(db: D1Database, operation: string, statements: readonly D1PreparedStatement[]): Effect.Effect<readonly D1Result[], D1Failed> {
  return statements.length === 0 ? Effect.succeed([]) : runD1Batch(db, operation, batchRequired, statements);
}

export function readPrizedList(db: D1Database, operation: string): Effect.Effect<PrizedList, D1Failed> {
  return tryD1(operation, async () => {
    const rows = await db.prepare("SELECT item_id, name FROM qm_items WHERE status = 'prized'").all<{ readonly item_id: number | null; readonly name: string }>();

    return prizedListOf(
      rows.results.flatMap(row => (row.item_id === null ? [] : [row.item_id])),
      rows.results.flatMap(row => (row.item_id === null ? [row.name] : [])),
    );
  });
}

function readPrizedRevision(db: D1Database, operation: string): Effect.Effect<number, D1Failed> {
  return tryD1(operation, async () =>
    (await db.prepare("SELECT revision FROM qm_prized_revision WHERE id = 1").first<{ readonly revision: number }>())?.revision ?? 0);
}

function readReviewReceiptRow(db: D1Database, operation: string, memberId: string, callKey: string): Effect.Effect<ReviewReceipt | null, D1Failed> {
  return tryD1(operation, async () => {
    const row = await db.prepare("SELECT result_json FROM qm_item_review_calls WHERE member_id = ? AND kind = 'review' AND call_key = ?")
      .bind(memberId, callKey).first<{ readonly result_json: string }>();

    return row === null ? null : decodeReviewReceipt(JSON.parse(row.result_json));
  });
}

function readSeasonReceiptRow(db: D1Database, operation: string, memberId: string, callKey: string): Effect.Effect<SeasonReceipt | null, D1Failed> {
  return tryD1(operation, async () => {
    const row = await db.prepare("SELECT result_json FROM qm_item_review_calls WHERE member_id = ? AND kind = 'season' AND call_key = ?")
      .bind(memberId, callKey).first<{ readonly result_json: string }>();

    return row === null ? null : decodeSeasonReceipt(JSON.parse(row.result_json));
  });
}

function ambiguousItemOf(name: string, rows: readonly FoundItem[]): AmbiguousItem {
  const itemIds = [...new Set(rows.flatMap(row => (row.item_id === null ? [] : [row.item_id])))].toSorted((left, right) => left - right);

  return { name, itemIds };
}

function findItems(db: D1Database, operation: string, ref: ItemRef): Effect.Effect<readonly FoundItem[], D1Failed> {
  if (ref.itemId !== undefined) {
    const itemId = ref.itemId;

    return tryD1(operation, async () =>
      (await db.prepare("SELECT id, item_id, status, season_id FROM qm_items WHERE item_id = ?").bind(itemId).all<FoundItem>()).results);
  }

  if (ref.name === undefined) return Effect.succeed([]);
  const name = ref.name.trim();

  return tryD1(operation, async () =>
    (await db.prepare("SELECT id, item_id, status, season_id FROM qm_items WHERE name = ? ORDER BY item_id, id").bind(name).all<FoundItem>()).results);
}

function findAmbiguousRef(db: D1Database, operation: string, refs: readonly ItemRef[]): Effect.Effect<AmbiguousItem | null, D1Failed> {
  return Effect.gen(function* () {
    for (const ref of refs) {
      if (ref.itemId !== undefined || ref.name === undefined) continue;
      const rows = yield* findItems(db, operation, ref);

      if (rows.length > 1) return ambiguousItemOf(ref.name.trim(), rows);
    }

    return null;
  });
}

function planItemReviews(
  db: D1Database,
  operation: string,
  reviews: readonly ItemReview[],
  reviewer: string,
  now: string,
  call?: ItemReviewCall,
): Effect.Effect<({ readonly outcome: "ok" } & PlannedItemReviews) | { readonly outcome: "ambiguous"; readonly ambiguous: AmbiguousItem }, D1Failed> {
  return Effect.gen(function* () {
    const expectedRevision = yield* readPrizedRevision(db, operation);
    const results: ReviewResult[] = [];
    const pendingUpdates: Array<{ readonly id: number; readonly status: ItemStatus; readonly onlyFrom: ItemStatus | undefined }> = [];
    const unseen = new Map<string, { readonly name: string; status: ItemStatus }>();
    const existingNames = new Map<string, string>();
    const missingNames = new Map<string, string>();
    const touched = new Set<number>();
    let listChanged = false;

    for (const { ref, status, onlyFrom } of reviews) {
      const rows = yield* findItems(db, operation, ref);

      if (rows.length > 1 && ref.name !== undefined) {
        return { outcome: "ambiguous" as const, ambiguous: ambiguousItemOf(ref.name.trim(), rows) };
      }

      if (rows.length === 0) {
        const folded = ref.name === undefined ? undefined : fold(ref.name);
        const pending = folded === undefined ? undefined : unseen.get(folded);

        if (ref.itemId === undefined && ref.name !== undefined && folded !== undefined && !missingNames.has(folded)) {
          missingNames.set(folded, ref.name.trim());
        }

        if (pending !== undefined) {
          pending.status = status;
          results.push({ found: true, listChanged: false });
        } else if (status === "prized" && ref.itemId === undefined && ref.name !== undefined && folded !== undefined) {
          unseen.set(folded, { name: ref.name.trim(), status });
          results.push({ found: true, listChanged: true });
        } else {
          results.push({ found: false, listChanged: false });
        }

        continue;
      }

      if (ref.itemId === undefined && ref.name !== undefined) {
        const folded = fold(ref.name);

        if (!existingNames.has(folded)) existingNames.set(folded, ref.name.trim());
      }

      const open = rows.filter(row => onlyFrom === undefined || row.status === onlyFrom);
      const changes = open.some(row => (row.status === "prized") !== (status === "prized"));

      for (const row of open) {
        if (row.status === status && !touched.has(row.id)) continue;
        touched.add(row.id);
        pendingUpdates.push({ id: row.id, status, onlyFrom });
      }

      listChanged ||= changes;
      results.push({ found: true, listChanged: changes });
    }

    const unseenInserted: string[] = [];

    for (const [folded, item] of unseen.entries()) {
      if (item.status !== "prized") continue;
      missingNames.delete(folded);
      unseenInserted.push(item.name);
      listChanged = true;
    }

    const baseGuard = combineGuards([
      revisionGuard(expectedRevision, call),
      nameCountGuard([...existingNames.values()], 1),
      nameCountGuard([...missingNames.values()], 0),
    ]);

    const preInsertGuard = combineGuards([baseGuard, nameCountGuard(unseenInserted, 0)]);
    const postGuard = combineGuards([baseGuard, unseenInsertedGuard(unseenInserted)]);
    const statements: D1PreparedStatement[] = [];

    for (const update of pendingUpdates) {
      statements.push(yield* syncD1(operation, () =>
        db.prepare(`UPDATE qm_items SET status = ?, reviewed_by = ?, reviewed_at = ? WHERE id = ? AND status <> ? AND status = COALESCE(?, status) AND ${preInsertGuard.sql}`)
          .bind(update.status, reviewer, now, update.id, update.status, update.onlyFrom ?? null, ...preInsertGuard.values)));
    }

    for (let index = 0; index < unseenInserted.length; index += 1) {
      const name = unseenInserted[index];

      if (name === undefined) continue;

      const insertGuard = combineGuards([
        baseGuard,
        unseenInsertedGuard(unseenInserted.slice(0, index)),
        nameCountGuard(unseenInserted.slice(index), 0),
      ]);

      statements.push(yield* syncD1(operation, () =>
        db.prepare(`INSERT INTO qm_items (name, status, first_seen_at, reviewed_by, reviewed_at) SELECT ?, 'prized', ?, ?, ? WHERE ${insertGuard.sql}`)
          .bind(name, now, reviewer, now, ...insertGuard.values)));
    }

    if (listChanged) {
      statements.unshift(yield* syncD1(operation, () => logStatement(db, now, preInsertGuard)));
      statements.push(yield* syncD1(operation, () => bumpRevision(db, now, postGuard)));
    }

    return { outcome: "ok" as const, expectedRevision, listChanged, results, statements, postGuard };
  });
}

function planSeasonMappings(
  db: D1Database,
  operation: string,
  mappings: readonly SeasonMapping[],
  call?: ItemReviewCall,
): Effect.Effect<({ readonly outcome: "ok" } & PlannedSeasonMappings) | { readonly outcome: "ambiguous"; readonly ambiguous: AmbiguousItem }, D1Failed> {
  return Effect.gen(function* () {
    const pendingUpdates: Array<{ readonly id: number; readonly seasonId: number; readonly onlyUnset: boolean }> = [];
    const itemIds = new Set<number>();
    const existingNames = new Map<string, string>();
    const missingNames = new Map<string, string>();
    const touched = new Set<number>();
    let missing = 0;
    let changed = 0;

    for (const { ref, seasonId, onlyUnset } of mappings) {
      const rows = yield* findItems(db, operation, ref);

      if (rows.length > 1 && ref.name !== undefined) {
        return { outcome: "ambiguous" as const, ambiguous: ambiguousItemOf(ref.name.trim(), rows) };
      }

      if (rows.length === 0) {
        missing += 1;

        if (ref.itemId === undefined && ref.name !== undefined) {
          const folded = fold(ref.name);

          if (!missingNames.has(folded)) missingNames.set(folded, ref.name.trim());
        }

        continue;
      }

      if (ref.itemId === undefined && ref.name !== undefined) {
        const folded = fold(ref.name);

        if (!existingNames.has(folded)) existingNames.set(folded, ref.name.trim());
      }

      changed += 1;

      for (const row of rows) {
        if (onlyUnset === true && row.season_id !== null) continue;

        if (row.item_id !== null) itemIds.add(row.item_id);

        if (row.season_id === seasonId && !touched.has(row.id)) continue;
        touched.add(row.id);
        pendingUpdates.push({ id: row.id, seasonId, onlyUnset: onlyUnset === true });
      }
    }

    const nameGuard = combineGuards([
      nameCountGuard([...existingNames.values()], 1),
      nameCountGuard([...missingNames.values()], 0),
    ]);

    const updateGuard = call === undefined
      ? nameGuard
      : combineGuards([{ sql: NO_RECEIPT_SQL, values: [call.memberId, call.kind, call.callKey] }, nameGuard]);

    const guardSuffix = updateGuard.sql === "" ? "" : ` AND ${updateGuard.sql}`;
    const statements: D1PreparedStatement[] = [];

    for (const update of pendingUpdates) {
      statements.push(yield* syncD1(operation, () =>
        db.prepare(`UPDATE qm_items SET season_id = ? WHERE id = ? AND season_id IS NOT ? AND (? = 0 OR season_id IS NULL)${guardSuffix}`)
          .bind(update.seasonId, update.id, update.seasonId, update.onlyUnset ? 1 : 0, ...updateGuard.values)));
    }

    return { outcome: "ok" as const, changed, missing, itemIds: [...itemIds], statements, nameGuard };
  });
}

function raidsWaitingFor(db: D1Database, operation: string, itemIds: readonly number[]): Effect.Effect<readonly number[], D1Failed> {
  const uniqueIds = [...new Set(itemIds)];

  if (uniqueIds.length === 0) return Effect.succeed([]);

  return Effect.gen(function* () {
    const raids = new Set<number>();

    for (let offset = 0; offset < uniqueIds.length; offset += JSON_EACH_CHUNK_SIZE) {
      const chunk = uniqueIds.slice(offset, offset + JSON_EACH_CHUNK_SIZE);

      const rows = yield* tryD1(operation, () =>
        db.prepare(`SELECT DISTINCT e.raid_id AS raid_id FROM addon_events e JOIN addon_raid_settlements s ON s.raid_id = e.raid_id
      WHERE s.state = 'collecting' AND e.kind = 'award' AND e.valid = 1 AND json_extract(e.payload, '$.item_id') IN (SELECT value FROM json_each(?))`)
          .bind(JSON.stringify(chunk)).all<{ readonly raid_id: number }>());

      for (const row of rows.results) raids.add(row.raid_id);
    }

    return [...raids].toSorted((left, right) => left - right);
  });
}

function buildListItemsStatement(db: D1Database, filter: ItemStatus | "all", raidId?: number): D1PreparedStatement {
  const predicates: string[] = [];
  const values: D1Value[] = [];

  if (filter !== "all") {
    predicates.push("status = ?");
    values.push(filter);
  }

  if (raidId !== undefined) {
    predicates.push("first_raid_id = ?");
    values.push(raidId);
  }

  const where = predicates.length === 0 ? "" : `WHERE ${predicates.join(" AND ")}`;

  return db.prepare(`SELECT ${ITEM_COLUMNS} FROM qm_items ${where} ORDER BY first_seen_at, id`).bind(...values);
}

export class QmItemsStore extends Context.Service<QmItemsStore, {
  readonly prizedList: () => Effect.Effect<PrizedList, D1Failed>;
  readonly prizedRevision: () => Effect.Effect<number, D1Failed>;
  readonly prizedListAsOf: (at: string) => Effect.Effect<{ readonly list: PrizedList; readonly revision: number }, D1Failed>;
  readonly readReviewReceipt: (memberId: string, callKey: string) => Effect.Effect<ReviewReceipt | null, D1Failed>;
  readonly readSeasonReceipt: (memberId: string, callKey: string) => Effect.Effect<SeasonReceipt | null, D1Failed>;
  readonly findAmbiguousItem: (refs: readonly ItemRef[]) => Effect.Effect<AmbiguousItem | null, D1Failed>;
  readonly recordSeenItems: (raidId: number, seen: readonly SeenItem[], now: string) => Effect.Effect<number, D1Failed>;
  readonly listItems: (filter: ItemStatus | "all", raidId?: number | undefined) => Effect.Effect<readonly LootItem[], D1Failed>;
  readonly listItemsWithRevision: (filter: ItemStatus | "all", raidId?: number | undefined) => Effect.Effect<{ readonly revision: number; readonly items: readonly LootItem[] }, D1Failed>;
  readonly itemSeasonEntries: () => Effect.Effect<readonly ItemSeasonEntry[], D1Failed>;
  readonly reviewItems: (reviews: readonly ItemReview[], reviewer: string, now: string) => Effect.Effect<ReviewItemsResult, D1Failed>;
  readonly reviewItemsOnce: (reviews: readonly ItemReview[], reviewer: string, now: string, callKey: string) => Effect.Effect<ReviewItemsOnceResult, D1Failed>;
  readonly mapItemSeasons: (mappings: readonly SeasonMapping[]) => Effect.Effect<MapItemSeasonsResult, D1Failed>;
  readonly mapItemSeasonsOnce: (mappings: readonly SeasonMapping[], input: MapItemSeasonsOnceInput) => Effect.Effect<MapItemSeasonsOnceResult, D1Failed>;
}>()("tiger/bot/QmItemsStore") {
  static layer(db: D1Database): Layer.Layer<QmItemsStore> {
    return Layer.succeed(QmItemsStore, QmItemsStore.of({
      prizedList: () => readPrizedList(db, "qm-items.prizedList"),
      prizedRevision: () => readPrizedRevision(db, "qm-items.prizedRevision"),
      prizedListAsOf: at => Effect.gen(function* () {
        const operation = "qm-items.prizedListAsOf";

        const frozen = yield* tryD1(operation, () =>
          db.prepare(PRIZED_AS_OF_SQL).bind(at).first<{ readonly revision: number; readonly ids: string; readonly names: string }>());

        if (frozen === null) return yield* failStore(operation, "The prized list read gave no row");

        return yield* syncD1(operation, () => ({
          list: prizedListOf(decodeNumberArray(JSON.parse(frozen.ids)), decodeStringArray(JSON.parse(frozen.names))),
          revision: frozen.revision,
        }));
      }),
      readReviewReceipt: (memberId, callKey) => readReviewReceiptRow(db, "qm-items.readReviewReceipt", memberId, callKey),
      readSeasonReceipt: (memberId, callKey) => readSeasonReceiptRow(db, "qm-items.readSeasonReceipt", memberId, callKey),
      findAmbiguousItem: refs => findAmbiguousRef(db, "qm-items.findAmbiguousItem", refs),
      recordSeenItems: (raidId, seen, now) => {
        if (seen.length === 0) return Effect.succeed(0);

        return Effect.gen(function* () {
          const operation = "qm-items.recordSeenItems";
          const first = new Map<number, SeenItem>();

          for (const item of seen.toSorted((left, right) => left.at - right.at)) {
            if (!first.has(item.itemId)) first.set(item.itemId, item);
          }

          const itemIds = [...first.keys()];
          const existingIds = new Set<number>();

          for (let offset = 0; offset < itemIds.length; offset += JSON_EACH_CHUNK_SIZE) {
            const chunk = itemIds.slice(offset, offset + JSON_EACH_CHUNK_SIZE);

            const rows = yield* tryD1(operation, () =>
              db.prepare("SELECT item_id FROM qm_items WHERE item_id IN (SELECT value FROM json_each(?))")
                .bind(JSON.stringify(chunk)).all<{ readonly item_id: number }>());

            for (const row of rows.results) existingIds.add(row.item_id);
          }

          const candidateNamesByFold = new Map<string, string>();

          for (const item of first.values()) {
            if (existingIds.has(item.itemId)) continue;
            const trimmed = item.itemName.trim();
            const folded = fold(trimmed);

            if (!candidateNamesByFold.has(folded)) candidateNamesByFold.set(folded, trimmed);
          }

          const candidateNames = [...candidateNamesByFold.values()];

          const namedByFold = new Map<string, ItemStatus>();

          for (let offset = 0; offset < candidateNames.length; offset += JSON_EACH_CHUNK_SIZE) {
            const chunk = candidateNames.slice(offset, offset + JSON_EACH_CHUNK_SIZE);

            const rows = yield* tryD1(operation, () =>
              db.prepare("SELECT name, status FROM qm_items WHERE item_id IS NULL AND name IN (SELECT value FROM json_each(?))")
                .bind(JSON.stringify(chunk)).all<{ readonly name: string; readonly status: ItemStatus }>());

            for (const row of rows.results) {
              const folded = fold(row.name);

              if (!namedByFold.has(folded)) namedByFold.set(folded, row.status);
            }
          }

          const statements: D1PreparedStatement[] = [];
          let added = 0;
          let changedList = false;
          const attached = new Set<string>();

          for (const item of first.values()) {
            if (existingIds.has(item.itemId)) {
              statements.push(yield* syncD1(operation, () =>
                db.prepare("UPDATE qm_items SET quality = ? WHERE item_id = ? AND quality IS NULL").bind(item.quality, item.itemId)));
              continue;
            }

            const foldedName = fold(item.itemName);
            const namedStatus = namedByFold.get(foldedName);

            if (namedStatus !== undefined && !attached.has(foldedName)) {
              attached.add(foldedName);
              statements.push(yield* syncD1(operation, () =>
                db.prepare("UPDATE qm_items SET item_id = ?, quality = ?, season_id = COALESCE(season_id, CASE WHEN (SELECT COUNT(*) FROM qm_seasons) = 1 THEN (SELECT id FROM qm_seasons) END) WHERE item_id IS NULL AND name = ?")
                  .bind(item.itemId, item.quality, item.itemName.trim())));
              changedList ||= namedStatus === "prized";
              continue;
            }

            added += 1;
            statements.push(yield* syncD1(operation, () =>
              db.prepare(`INSERT INTO qm_items (item_id, name, quality, status, season_id, first_raid_id, first_boss, first_seen_at)
      SELECT ?, ?, ?, 'unreviewed', CASE WHEN (SELECT COUNT(*) FROM qm_seasons) = 1 THEN (SELECT id FROM qm_seasons) END, ?, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM qm_items WHERE item_id = ?)`).bind(
                item.itemId,
                item.itemName.trim(),
                item.quality,
                raidId,
                item.boss,
                DateTime.formatIso(DateTime.makeUnsafe(item.at * 1000)),
                item.itemId,
              )));
          }

          if (changedList) {
            statements.unshift(yield* syncD1(operation, () => logStatement(db, now)));
            statements.push(yield* syncD1(operation, () => bumpRevision(db, now)));
          }

          yield* runBatch(db, operation, statements);

          return added;
        });
      },
      listItems: (filter, raidId) => tryD1("qm-items.listItems", async () => {
        const rows = await buildListItemsStatement(db, filter, raidId).all<LootItem>();

        return rows.results;
      }),
      listItemsWithRevision: (filter, raidId) => {
        const operation = "qm-items.listItemsWithRevision";

        if (db.batch === undefined) return Effect.fail(batchRequired(operation));

        return Effect.flatMap(
          runCheckedD1BatchWith(db, operation, () => [
            db.prepare("SELECT revision FROM qm_prized_revision WHERE id = 1"),
            buildListItemsStatement(db, filter, raidId),
          ]),
          ([revisionRes, itemsRes]) => syncD1(operation, () => {
            const revisionRow = d1BatchRows(revisionRes)[0];

            return {
              revision: revisionRow === undefined ? 0 : d1Num(revisionRow, "revision"),
              items: decodeLootItems(d1BatchRows(itemsRes)),
            };
          }),
        );
      },
      itemSeasonEntries: () => tryD1("qm-items.itemSeasonEntries", async () => {
        const ids = (await db.prepare("SELECT item_id, season_id FROM qm_items WHERE item_id IS NOT NULL AND season_id IS NOT NULL ORDER BY item_id").all<{ readonly item_id: number; readonly season_id: number }>()).results;
        const names = (await db.prepare("SELECT name, season_id FROM qm_items WHERE item_id IS NULL AND season_id IS NOT NULL ORDER BY name").all<{ readonly name: string; readonly season_id: number }>()).results;

        return [...ids, ...names];
      }),
      reviewItems: (reviews, reviewer, now) => Effect.gen(function* () {
        const operation = "qm-items.reviewItems";

        for (let attempt = 0; attempt < MAX_REVIEW_ATTEMPTS; attempt += 1) {
          const planned = yield* planItemReviews(db, operation, reviews, reviewer, now);

          if (planned.outcome === "ambiguous") return planned;
          const { listChanged, results, statements, postGuard } = planned;

          if (statements.length === 0) return { outcome: "ok" as const, results };

          if (listChanged) {
            const outcomes = yield* runBatch(db, operation, statements);

            if (outcomes.at(-1)?.meta.changes === 1) return { outcome: "ok" as const, results };
            continue;
          }

          statements.push(yield* syncD1(operation, () =>
            db.prepare(`SELECT 1 AS matched WHERE ${postGuard.sql}`).bind(...postGuard.values)));
          const outcomes = yield* runBatch(db, operation, statements);

          if ((outcomes.at(-1)?.results?.length ?? 0) === 1) return { outcome: "ok" as const, results };
        }

        return yield* failStore(operation, "Prized loot list changed while saving review");
      }),
      reviewItemsOnce: (reviews, reviewer, now, callKey) => Effect.gen(function* () {
        const operation = "qm-items.reviewItemsOnce";
        const call: ItemReviewCall = { memberId: reviewer, kind: "review", callKey };

        for (let attempt = 0; attempt < MAX_REVIEW_ATTEMPTS; attempt += 1) {
          const existing = yield* readReviewReceiptRow(db, operation, reviewer, callKey);

          if (existing !== null) return { outcome: "ok" as const, ...existing, replayed: true };

          const planned = yield* planItemReviews(db, operation, reviews, reviewer, now, call);

          if (planned.outcome === "ambiguous") return planned;
          const { expectedRevision, listChanged, results, statements, postGuard } = planned;
          const changed = results.filter(result => result.found).length;
          const missing = results.length - changed;

          statements.push(yield* syncD1(operation, () => (listChanged
            ? db.prepare(`INSERT OR IGNORE INTO qm_item_review_calls (member_id, kind, call_key, result_json, created_at)
          SELECT ?, 'review', ?, json_object('changed', ?, 'missing', ?, 'revision', COALESCE((SELECT revision FROM qm_prized_revision WHERE id = 1), 0)), ?
          WHERE changes() = 1`).bind(reviewer, callKey, changed, missing, now)
            : db.prepare(`INSERT OR IGNORE INTO qm_item_review_calls (member_id, kind, call_key, result_json, created_at)
          SELECT ?, 'review', ?, json_object('changed', ?, 'missing', ?, 'revision', ?), ?
          WHERE ${postGuard.sql}`).bind(reviewer, callKey, changed, missing, expectedRevision, now, ...postGuard.values))));

          const outcomes = yield* runBatch(db, operation, statements);
          const saved = outcomes.at(-1)?.meta.changes === 1;
          const receipt = yield* readReviewReceiptRow(db, operation, reviewer, callKey);

          if (saved) {
            if (receipt === null) return yield* failStore(operation, "Loot item review receipt was not saved");

            return { outcome: "ok" as const, ...receipt, replayed: false };
          }

          if (receipt !== null) return { outcome: "ok" as const, ...receipt, replayed: true };
        }

        return yield* failStore(operation, "Prized loot list changed while saving review");
      }),
      mapItemSeasons: mappings => Effect.gen(function* () {
        const operation = "qm-items.mapItemSeasons";

        for (let attempt = 0; attempt < MAX_REVIEW_ATTEMPTS; attempt += 1) {
          const planned = yield* planSeasonMappings(db, operation, mappings);

          if (planned.outcome === "ambiguous") return planned;
          const { changed, missing, itemIds, statements, nameGuard } = planned;

          if (statements.length === 0) {
            return { outcome: "ok" as const, changed, missing, raidIds: yield* raidsWaitingFor(db, operation, itemIds) };
          }

          if (nameGuard.sql !== "") {
            statements.push(yield* syncD1(operation, () =>
              db.prepare(`SELECT 1 AS matched WHERE ${nameGuard.sql}`).bind(...nameGuard.values)));
            const outcomes = yield* runBatch(db, operation, statements);

            if ((outcomes.at(-1)?.results?.length ?? 0) !== 1) continue;
          } else {
            yield* runBatch(db, operation, statements);
          }

          return { outcome: "ok" as const, changed, missing, raidIds: yield* raidsWaitingFor(db, operation, itemIds) };
        }

        return yield* failStore(operation, "Loot items changed while mapping season");
      }),
      mapItemSeasonsOnce: (mappings, input) => Effect.gen(function* () {
        const operation = "qm-items.mapItemSeasonsOnce";
        const call: ItemReviewCall = { memberId: input.memberId, kind: "season", callKey: input.callKey };

        for (let attempt = 0; attempt < MAX_REVIEW_ATTEMPTS; attempt += 1) {
          const existing = yield* readSeasonReceiptRow(db, operation, input.memberId, input.callKey);

          if (existing !== null) return { outcome: "ok" as const, ...existing, replayed: true };

          const planned = yield* planSeasonMappings(db, operation, mappings, call);

          if (planned.outcome === "ambiguous") return planned;
          const { changed, missing, itemIds, statements, nameGuard } = planned;
          const raidIds = yield* raidsWaitingFor(db, operation, itemIds);
          const closedJson = input.closed ? "true" : "false";
          const whereClause = nameGuard.sql === "" ? "" : ` WHERE ${nameGuard.sql}`;

          statements.push(yield* syncD1(operation, () =>
            db.prepare(`INSERT OR IGNORE INTO qm_item_review_calls (member_id, kind, call_key, result_json, created_at)
    SELECT ?, 'season', ?, json_object('changed', ?, 'missing', ?, 'raidIds', json(?), 'closed', json(?), 'revision', ${REVISION_SQL}), ?${whereClause}`)
              .bind(input.memberId, input.callKey, changed, missing, JSON.stringify(raidIds), closedJson, input.now, ...nameGuard.values)));

          const outcomes = yield* runBatch(db, operation, statements);
          const saved = outcomes.at(-1)?.meta.changes === 1;
          const stored = yield* readSeasonReceiptRow(db, operation, input.memberId, input.callKey);

          if (saved) {
            if (stored === null) return yield* failStore(operation, "Loot item season receipt was not saved");

            return { outcome: "ok" as const, ...stored, replayed: false };
          }

          if (stored !== null) return { outcome: "ok" as const, ...stored, replayed: true };
        }

        return yield* failStore(operation, "Loot items changed while mapping season");
      }),
    }));
  }
}
