import { SyntheticFault, expectFailure, measureEffect } from "./store-fixture.ts";
import { assert, layer } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { D1Database, D1PreparedStatement } from "@tiger/core/d1-types";
import { countD1, openMigratedDatabase, type CountingD1 } from "../../../../packages/core/test/data-test-adapter.ts";
import { D1Failed } from "../../src/stores/d1.ts";
import { botStoresLayer } from "../../src/stores/layers.ts";
import { lootItems } from "../../src/domain/quartermaster.ts";
import { QmItemsStore } from "../../src/stores/qm-items-store.ts";

const NOW = "2026-09-10T12:00:00.000Z";

const LATER = "2026-09-11T12:00:00.000Z";

const AT = Date.parse("2026-09-18T17:30:00Z") / 1000;

class TestDatabase extends Context.Service<TestDatabase, {
  readonly database: ReturnType<typeof openMigratedDatabase>["database"];
  readonly d1: D1Database;
  readonly counted: CountingD1;
}>()("tiger/bot/test/QmItemsTestDatabase") {
  static readonly layer = Layer.effect(
    TestDatabase,
    Effect.acquireRelease(
      Effect.sync(() => {
        const { database, d1 } = openMigratedDatabase();
        database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('gm', 'gm', 'gm', '[]', '2026-01-01T00:00:00Z'), ('officer', 'officer', 'officer', '[\"loot\"]', '2026-01-01T00:00:00Z')").run();
        database.prepare("INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at, opening_order) VALUES (1, 'Season 1', 'open', 'seed-1', 'gm', '2026-09-01T00:00:00Z', '{\"ordinary\":[\"gm\",\"officer\"],\"prized\":[\"gm\",\"officer\"],\"offspec\":[\"gm\",\"officer\"]}')").run();
        database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status, season_id) VALUES (1, '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Synthetic', 10, 'done', 1)").run();
        database.prepare("INSERT INTO qm_items (name, status, first_seen_at, reviewed_by, reviewed_at) VALUES ('Crown', 'prized', '2026-09-01T00:00:00Z', 'gm', '2026-09-01T00:00:00Z')").run();

        return TestDatabase.of({ database, d1, counted: countD1(d1) });
      }),
      ({ database }) => Effect.sync(() => { database.close(); }),
    ),
  );
}

const TestStoresLayer = Layer.unwrap(
  Effect.map(TestDatabase, ({ counted }) => botStoresLayer({ DB: counted })),
).pipe(Layer.provideMerge(TestDatabase.layer));

layer(TestStoresLayer, { buildPerTest: true })("QmItemsStore", suite => {
  suite.effect("runs item reads, sightings, reviews, replay after edit, and season mapping", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* QmItemsStore;

      const initialList = yield* store.prizedList();

      assert.deepStrictEqual(initialList, { ids: [], names: ["Crown"] });

      const initialRev = yield* store.prizedRevision();

      assert.strictEqual(initialRev, 0);

      const latest = yield* store.prizedListAsOf(NOW);

      assert.deepStrictEqual(latest, { list: { ids: [], names: ["Crown"] }, revision: 0 });

      const seen = yield* store.recordSeenItems(1, [
        { itemId: 7001, itemName: "Crown", quality: 4, boss: "One", at: AT },
        { itemId: 5001, itemName: "Shield", quality: null, boss: "One", at: AT },
      ], NOW);

      assert.strictEqual(seen, 1);

      const backfill = yield* store.recordSeenItems(1, [
        { itemId: 5001, itemName: "Shield", quality: 4, boss: "One", at: AT },
      ], NOW);

      assert.strictEqual(backfill, 0);

      const listed = yield* store.listItems("unreviewed", 1);

      assert.strictEqual(listed.length, 1);
      assert.strictEqual(listed[0]?.first_seen_at, "2026-09-18T17:30:00.000Z");

      const entries = yield* store.itemSeasonEntries();

      assert.deepStrictEqual(entries, [
        { item_id: 5001, season_id: 1 },
        { item_id: 7001, season_id: 1 },
      ]);

      const ordinary = yield* store.reviewItems([{ ref: { itemId: 5001 }, status: "ordinary" }], "officer", NOW);

      assert.deepStrictEqual(ordinary, { outcome: "ok", results: [{ found: true, listChanged: false }] });

      const firstOnce = yield* store.reviewItemsOnce([{ ref: { itemId: 5001 }, status: "prized" }], "officer", LATER, "rev-1");

      assert.deepStrictEqual(firstOnce, { outcome: "ok", changed: 1, missing: 0, revision: 2, replayed: false });

      const prized = yield* store.reviewItems([{ ref: { itemId: 5001 }, status: "ordinary" }], "gm", "2026-09-12T12:00:00.000Z");

      assert.deepStrictEqual(prized, { outcome: "ok", results: [{ found: true, listChanged: true }] });

      const replayAfterEdit = yield* store.reviewItemsOnce([{ ref: { itemId: 5001 }, status: "prized" }], "officer", "2026-09-13T12:00:00.000Z", "rev-1");

      assert.deepStrictEqual(replayAfterEdit, { outcome: "ok", changed: 1, missing: 0, revision: 2, replayed: true });
      assert.deepStrictEqual(yield* store.prizedList(), { ids: [7001], names: [] });

      const historical = yield* store.prizedListAsOf("2026-09-11T18:00:00.000Z");

      assert.deepStrictEqual(historical, { list: { ids: [5001, 7001], names: [] }, revision: 2 });

      const logCountBeforeEmpty = Number(database.prepare("SELECT COUNT(*) AS n FROM qm_prized_log").get()?.["n"]);
      const emptyOnce = yield* store.reviewItemsOnce([], "officer", LATER, "rev-empty");

      assert.deepStrictEqual(emptyOnce, { outcome: "ok", changed: 0, missing: 0, revision: 3, replayed: false });
      assert.strictEqual(yield* store.prizedRevision(), 3);
      assert.strictEqual(Number(database.prepare("SELECT COUNT(*) AS n FROM qm_prized_log").get()?.["n"]), logCountBeforeEmpty);
      assert.deepStrictEqual(yield* store.readReviewReceipt("officer", "rev-empty"), { changed: 0, missing: 0, revision: 3 });

      const emptyReplay = yield* store.reviewItemsOnce([{ ref: { itemId: 5001 }, status: "prized" }], "officer", "2026-09-13T12:00:00.000Z", "rev-empty");

      assert.deepStrictEqual(emptyReplay, { outcome: "ok", changed: 0, missing: 0, revision: 3, replayed: true });
      assert.strictEqual(database.prepare("SELECT status FROM qm_items WHERE item_id = 5001").get()?.["status"], "ordinary");

      const savedReviewReceipt = yield* store.readReviewReceipt("officer", "rev-1");

      assert.deepStrictEqual(savedReviewReceipt, { changed: 1, missing: 0, revision: 2 });

      database.prepare("UPDATE qm_seasons SET status = 'closed' WHERE id = 1").run();
      database.prepare("INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at) VALUES (2, 'Season 2', 'open', 'seed-2', 'gm', '2026-09-12T00:00:00Z')").run();

      const mapped = yield* store.mapItemSeasons([{ ref: { itemId: 5001 }, seasonId: 2 }]);

      assert.deepStrictEqual(mapped, { outcome: "ok", changed: 1, missing: 0, raidIds: [] });

      const mappedOnce = yield* store.mapItemSeasonsOnce([{ ref: { itemId: 5001 }, seasonId: 1 }], { memberId: "officer", callKey: "season-1", now: LATER, closed: true });

      assert.deepStrictEqual(mappedOnce, { outcome: "ok", changed: 1, missing: 0, raidIds: [], closed: true, revision: 3, replayed: false });

      const mappedReplay = yield* store.mapItemSeasonsOnce([{ ref: { itemId: 5001 }, seasonId: 2 }], { memberId: "officer", callKey: "season-1", now: LATER, closed: false });

      assert.deepStrictEqual(mappedReplay, { outcome: "ok", changed: 1, missing: 0, raidIds: [], closed: true, revision: 3, replayed: true });

      const seasonReceipt = yield* store.readSeasonReceipt("officer", "season-1");

      assert.deepStrictEqual(seasonReceipt, { changed: 1, missing: 0, raidIds: [], closed: true, revision: 3 });
    }));

  suite.effect("refuses ambiguous names before writing and replays saved receipts even after another variant appears", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* QmItemsStore;

      database.prepare("UPDATE qm_seasons SET status = 'closed' WHERE id = 1").run();
      database.prepare("INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at) VALUES (2, 'Season 2', 'open', 'seed-2', 'gm', '2026-09-12T00:00:00Z')").run();
      database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (8002, 'Crown', 4, 'unreviewed', NULL)").run();
      database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (8005, 'Twin Band', 4, 'unreviewed', NULL), (8003, 'Twin Band', 4, 'ordinary', NULL)").run();

      assert.deepStrictEqual(yield* store.findAmbiguousItem([{ name: "Crown" }]), { name: "Crown", itemIds: [8002] });
      assert.deepStrictEqual(yield* store.findAmbiguousItem([{ name: "Twin Band" }]), { name: "Twin Band", itemIds: [8003, 8005] });
      assert.strictEqual(yield* store.findAmbiguousItem([{ itemId: 8003 }]), null);

      const ambigReview = yield* store.reviewItems([
        { ref: { itemId: 8003 }, status: "prized" },
        { ref: { name: "Crown" }, status: "ordinary" },
      ], "officer", NOW);

      assert.deepStrictEqual(ambigReview, { outcome: "ambiguous", ambiguous: { name: "Crown", itemIds: [8002] } });
      assert.strictEqual(database.prepare("SELECT status FROM qm_items WHERE item_id = 8003").get()?.["status"], "ordinary");

      const ambigOnce = yield* store.reviewItemsOnce([{ ref: { name: "Twin Band" }, status: "prized" }], "officer", NOW, "ambig-rev");

      assert.deepStrictEqual(ambigOnce, { outcome: "ambiguous", ambiguous: { name: "Twin Band", itemIds: [8003, 8005] } });
      assert.strictEqual(yield* store.readReviewReceipt("officer", "ambig-rev"), null);

      const ambigMap = yield* store.mapItemSeasons([
        { ref: { itemId: 8003 }, seasonId: 2 },
        { ref: { name: "Twin Band" }, seasonId: 2 },
      ]);

      assert.deepStrictEqual(ambigMap, { outcome: "ambiguous", ambiguous: { name: "Twin Band", itemIds: [8003, 8005] } });
      assert.strictEqual(database.prepare("SELECT season_id FROM qm_items WHERE item_id = 8003").get()?.["season_id"], null);

      const ambigMapOnce = yield* store.mapItemSeasonsOnce([{ ref: { name: "Twin Band" }, seasonId: 2 }], { memberId: "officer", callKey: "ambig-season", now: NOW, closed: false });

      assert.deepStrictEqual(ambigMapOnce, { outcome: "ambiguous", ambiguous: { name: "Twin Band", itemIds: [8003, 8005] } });
      assert.strictEqual(yield* store.readSeasonReceipt("officer", "ambig-season"), null);

      database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (8010, 'Solo Ring', 4, 'unreviewed', NULL)").run();
      const reviewBefore = yield* store.reviewItemsOnce([{ ref: { name: "Solo Ring" }, status: "prized" }], "officer", NOW, "solo-rev");
      const seasonBefore = yield* store.mapItemSeasonsOnce([{ ref: { name: "Solo Ring" }, seasonId: 2 }], { memberId: "officer", callKey: "solo-season", now: NOW, closed: false });

      assert.deepStrictEqual(reviewBefore, { outcome: "ok", changed: 1, missing: 0, revision: 1, replayed: false });
      assert.deepStrictEqual(seasonBefore, { outcome: "ok", changed: 1, missing: 0, raidIds: [], closed: false, revision: 1, replayed: false });

      database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (8011, 'Solo Ring', 4, 'unreviewed', NULL)").run();
      yield* store.reviewItems([{ ref: { itemId: 8003 }, status: "prized" }], "officer", LATER);
      assert.strictEqual(yield* store.prizedRevision(), 2);

      const reviewReplay = yield* store.reviewItemsOnce([{ ref: { name: "Solo Ring" }, status: "prized" }], "officer", LATER, "solo-rev");
      const seasonReplay = yield* store.mapItemSeasonsOnce([{ ref: { name: "Solo Ring" }, seasonId: 2 }], { memberId: "officer", callKey: "solo-season", now: LATER, closed: false });

      assert.deepStrictEqual(reviewReplay, { outcome: "ok", changed: 1, missing: 0, revision: 1, replayed: true });
      assert.deepStrictEqual(seasonReplay, { outcome: "ok", changed: 1, missing: 0, raidIds: [], closed: false, revision: 1, replayed: true });
      assert.strictEqual(database.prepare("SELECT status FROM qm_items WHERE item_id = 8011").get()?.["status"], "unreviewed");
      assert.strictEqual(database.prepare("SELECT season_id FROM qm_items WHERE item_id = 8011").get()?.["season_id"], null);
    }));

  suite.effect("rolls back recordSeenItems and reviewItems batches on D1 abort", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* QmItemsStore;

      database.exec(`CREATE TRIGGER fail_prized_revision_bump BEFORE UPDATE ON qm_prized_revision
        BEGIN SELECT RAISE(ABORT, 'Synthetic revision bump abort'); END`);

      const seenExit = yield* Effect.exit(store.recordSeenItems(1, [
        { itemId: 7001, itemName: "Crown", quality: 4, boss: "One", at: AT },
        { itemId: 5001, itemName: "Shield", quality: 4, boss: "One", at: AT },
      ], NOW));

      const seenErr = expectFailure(seenExit);

      assert.ok(seenErr instanceof D1Failed);
      assert.strictEqual(seenErr.operation, "qm-items.recordSeenItems");
      assert.deepStrictEqual(yield* store.prizedList(), { ids: [], names: ["Crown"] });
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM qm_items").get()?.["n"], 1);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM qm_prized_log").get()?.["n"], 0);

      const reviewExit = yield* Effect.exit(store.reviewItems([{ ref: { name: "Idol" }, status: "prized" }], "officer", NOW));
      const reviewErr = expectFailure(reviewExit);

      assert.ok(reviewErr instanceof D1Failed);
      assert.strictEqual(reviewErr.operation, "qm-items.reviewItems");
      assert.deepStrictEqual(yield* store.prizedList(), { ids: [], names: ["Crown"] });
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM qm_prized_log").get()?.["n"], 0);
    }));

  suite.effect("rolls back reviewItemsOnce, mapItemSeasons, and mapItemSeasonsOnce batches on D1 abort", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* QmItemsStore;

      yield* store.recordSeenItems(1, [
        { itemId: 5001, itemName: "Shield", quality: 4, boss: "One", at: AT },
        { itemId: 5002, itemName: "Ring", quality: 4, boss: "One", at: AT },
      ], NOW);

      database.exec(`CREATE TRIGGER fail_receipt_insert BEFORE INSERT ON qm_item_review_calls
        BEGIN SELECT RAISE(ABORT, 'Synthetic receipt insert abort'); END`);

      const reviewOnceExit = yield* Effect.exit(store.reviewItemsOnce([{ ref: { itemId: 5001 }, status: "prized" }], "officer", NOW, "abort-rev"));
      const reviewOnceErr = expectFailure(reviewOnceExit);

      assert.ok(reviewOnceErr instanceof D1Failed);
      assert.strictEqual(reviewOnceErr.operation, "qm-items.reviewItemsOnce");
      assert.strictEqual(yield* store.prizedRevision(), 0);
      assert.strictEqual(database.prepare("SELECT status FROM qm_items WHERE item_id = 5001").get()?.["status"], "unreviewed");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM qm_item_review_calls").get()?.["n"], 0);

      database.prepare("UPDATE qm_seasons SET status = 'closed' WHERE id = 1").run();
      database.prepare("INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at) VALUES (2, 'Season 2', 'open', 'seed-2', 'gm', '2026-09-12T00:00:00Z')").run();

      const mapOnceExit = yield* Effect.exit(store.mapItemSeasonsOnce([{ ref: { itemId: 5001 }, seasonId: 2 }], { memberId: "officer", callKey: "abort-season", now: NOW, closed: false }));
      const mapOnceErr = expectFailure(mapOnceExit);

      assert.ok(mapOnceErr instanceof D1Failed);
      assert.strictEqual(mapOnceErr.operation, "qm-items.mapItemSeasonsOnce");
      assert.strictEqual(database.prepare("SELECT season_id FROM qm_items WHERE item_id = 5001").get()?.["season_id"], 1);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM qm_item_review_calls").get()?.["n"], 0);

      database.exec(`CREATE TRIGGER fail_second_item_season BEFORE UPDATE ON qm_items
        WHEN NEW.item_id = 5002
        BEGIN SELECT RAISE(ABORT, 'Synthetic second item abort'); END`);

      const mapExit = yield* Effect.exit(store.mapItemSeasons([
        { ref: { itemId: 5001 }, seasonId: 2 },
        { ref: { itemId: 5002 }, seasonId: 2 },
      ]));

      const mapErr = expectFailure(mapExit);

      assert.ok(mapErr instanceof D1Failed);
      assert.strictEqual(mapErr.operation, "qm-items.mapItemSeasons");
      assert.strictEqual(database.prepare("SELECT season_id FROM qm_items WHERE item_id = 5001").get()?.["season_id"], 1);
      assert.strictEqual(database.prepare("SELECT season_id FROM qm_items WHERE item_id = 5002").get()?.["season_id"], 1);
    }));

  suite.effect("rejects missing batch support for non-empty batches, allows empty batches, and maps sync/async D1 faults", () =>
    Effect.gen(function* () {
      const { database, d1 } = yield* TestDatabase;
      const noBatchDb: D1Database = { prepare: query => d1.prepare(query) };
      const noBatchLayer = QmItemsStore.layer(noBatchDb);

      assert.strictEqual(yield* Effect.flatMap(QmItemsStore, store => store.recordSeenItems(1, [], NOW)).pipe(Effect.provide(noBatchLayer)), 0);

      const noBatchExit = yield* Effect.exit(
        Effect.flatMap(QmItemsStore, store => store.reviewItems([{ ref: { name: "Idol" }, status: "prized" }], "officer", NOW)).pipe(Effect.provide(noBatchLayer)),
      );

      const noBatchErr = expectFailure(noBatchExit);

      assert.ok(noBatchErr instanceof D1Failed);
      assert.strictEqual(noBatchErr.operation, "qm-items.reviewItems");
      assert.ok(noBatchErr.cause instanceof Error);
      assert.strictEqual(noBatchErr.cause.message, "D1 batch is required for the loot items");

      const syncCause = new SyntheticFault({ stage: "prepare" });
      const syncDb: D1Database = { prepare() { throw syncCause; } };

      const syncExit = yield* Effect.exit(
        Effect.flatMap(QmItemsStore, store => store.prizedList()).pipe(Effect.provide(QmItemsStore.layer(syncDb))),
      );

      const syncErr = expectFailure(syncExit);

      assert.ok(syncErr instanceof D1Failed);
      assert.strictEqual(syncErr.operation, "qm-items.prizedList");
      assert.strictEqual(syncErr.cause, syncCause);

      const asyncCause = new SyntheticFault({ stage: "all" });

      const asyncDb: D1Database = {
        prepare(query) {
          let inner = d1.prepare(query);

          return {
            bind(...values) {
              inner = inner.bind(...values);

              return this;
            },
            run: () => inner.run(),
            first: <T extends object>() => inner.first<T>(),
            all: () => Promise.reject(asyncCause),
          };
        },
      };

      const asyncExit = yield* Effect.exit(
        Effect.flatMap(QmItemsStore, store => store.listItems("all")).pipe(Effect.provide(QmItemsStore.layer(asyncDb))),
      );

      const asyncErr = expectFailure(asyncExit);

      assert.ok(asyncErr instanceof D1Failed);
      assert.strictEqual(asyncErr.operation, "qm-items.listItems");
      assert.strictEqual(asyncErr.cause, asyncCause);

      const conflictingDb: D1Database = {
        prepare: query => d1.prepare(query),
        batch: async (statements: readonly D1PreparedStatement[]) => {
          database.prepare("UPDATE qm_prized_revision SET revision = revision + 1 WHERE id = 1").run();

          if (d1.batch === undefined) assert.fail("Expected batch support.");

          return d1.batch(statements);
        },
      };

      const conflictExit = yield* Effect.exit(
        Effect.flatMap(QmItemsStore, store => store.reviewItems([{ ref: { name: "Idol" }, status: "prized" }], "officer", NOW)).pipe(Effect.provide(QmItemsStore.layer(conflictingDb))),
      );

      const conflictErr = expectFailure(conflictExit);

      assert.ok(conflictErr instanceof D1Failed);
      assert.strictEqual(conflictErr.operation, "qm-items.reviewItems");
      assert.ok(conflictErr.cause instanceof Error);
      assert.strictEqual(conflictErr.cause.message, "Prized loot list changed while saving review");
    }));

  suite.effect("batches recordSeenItems and raidsWaitingFor queries with json_each instead of per-item loops", () =>
    Effect.gen(function* () {
      const { database, counted } = yield* TestDatabase;
      const store = yield* QmItemsStore;

      const batchSeen = Array.from({ length: 25 }, (_, index) => ({
        itemId: 9001 + index,
        itemName: index === 0 ? "crown" : `Batch Drop ${index}`,
        quality: 4,
        boss: "One",
        at: AT + index,
      }));

      const seenRun = yield* measureEffect(counted, store.recordSeenItems(1, batchSeen, NOW));
      assert.strictEqual(seenRun.value, 24);
      assert.strictEqual(seenRun.counts.batches, 1);
      assert.strictEqual(seenRun.counts.statements, 29, "2 batched json_each lookup SELECTs + 27 statements inside 1 batch (instead of 50 per-item SELECTs)");

      database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at) VALUES ('dev-1', 'officer', 'hash-1', 'Main', ?)").run(NOW);
      database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status, season_id) VALUES (2, '2026-09-19T17:00:00Z', '2026-09-19T19:00:00Z', 'Synthetic 2', 10, 'done', 1)").run();
      database.prepare("INSERT INTO addon_raid_settlements (raid_id, state, last_upload_at, updated_at) VALUES (1, 'collecting', ?, ?), (2, 'collecting', ?, ?)").run(NOW, NOW, NOW, NOW);
      database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, raid_id, received_at) VALUES ('ev-1', 'dev-1', 'inst-1', 1, 'award', ?, '{\"item_id\":9005}', 1, 2, ?), ('ev-2', 'dev-1', 'inst-1', 2, 'award', ?, '{\"item_id\":9010}', 1, 1, ?)").run(AT, NOW, AT, NOW);

      const mappings = Array.from({ length: 15 }, (_, index) => ({
        ref: { itemId: 9002 + index },
        seasonId: 1,
      }));

      const mapped = yield* measureEffect(counted, store.mapItemSeasons(mappings));
      assert.deepStrictEqual(mapped.value, { outcome: "ok", changed: 15, missing: 0, raidIds: [1, 2] });
      assert.strictEqual(mapped.counts.statements, 16, "15 item lookups + 1 batched raidsWaitingFor SELECT instead of 30 statements");
    }));

  suite.effect("recordSeenItems uses SQLite ASCII NOCASE folding so non-ASCII case variants like Épée and épée do not collide", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* QmItemsStore;

      database.prepare("INSERT INTO qm_items (name, status, first_seen_at, reviewed_by, reviewed_at) VALUES ('Épée', 'prized', '2026-09-01T00:00:00Z', 'gm', '2026-09-01T00:00:00Z')").run();

      const added = yield* store.recordSeenItems(1, [
        { itemId: 100, itemName: "épée", quality: 4, boss: "One", at: AT },
        { itemId: 101, itemName: "Épée", quality: 4, boss: "One", at: AT + 1 },
      ], NOW);

      assert.strictEqual(added, 1);

      const lowerRow = database.prepare("SELECT item_id, name, status FROM qm_items WHERE item_id = 100").get();
      assert.deepStrictEqual(lowerRow === undefined ? null : { ...lowerRow }, { item_id: 100, name: "épée", status: "unreviewed" });

      const prizedRow = database.prepare("SELECT item_id, name, status FROM qm_items WHERE item_id = 101").get();
      assert.deepStrictEqual(prizedRow === undefined ? null : { ...prizedRow }, { item_id: 101, name: "Épée", status: "prized" });

      const unattached = database.prepare("SELECT COUNT(*) AS n FROM qm_items WHERE item_id IS NULL AND name = 'Épée'").get();
      assert.strictEqual(unattached?.["n"], 0);

      const prized = yield* store.prizedList();
      assert.strictEqual(prized.ids.includes(101), true);
      assert.strictEqual(prized.names.includes("Épée"), false);
    }));

  suite.effect("listItemsWithRevision and lootItems read revision and items atomically in one checked D1 batch", () =>
    Effect.gen(function* () {
      const { d1, counted } = yield* TestDatabase;
      const store = yield* QmItemsStore;

      yield* store.recordSeenItems(1, [
        { itemId: 6001, itemName: "Unreviewed Blade", quality: 4, boss: "One", at: AT },
        { itemId: 6002, itemName: "Ordinary Ring", quality: 4, boss: "One", at: AT + 1 },
      ], NOW);
      yield* store.reviewItems([{ ref: { itemId: 6002 }, status: "ordinary" }], "officer", NOW);
      yield* store.reviewItems([{ ref: { itemId: 6001 }, status: "prized" }], "officer", LATER);

      const all = yield* measureEffect(counted, lootItems("all"));
      assert.deepStrictEqual(all.counts, { statements: 2, batches: 1 });
      assert.strictEqual(all.value.revision, 1);
      assert.deepStrictEqual(all.value.items.map(item => item.name), ["Crown", "Unreviewed Blade", "Ordinary Ring"]);

      const prized = yield* measureEffect(counted, store.listItemsWithRevision("prized", 1));
      assert.deepStrictEqual(prized.counts, { statements: 2, batches: 1 });
      assert.strictEqual(prized.value.revision, 1);
      assert.deepStrictEqual(prized.value.items.map(item => item.item_id), [6001]);

      const noBatchDb: D1Database = { prepare: query => d1.prepare(query) };

      const noBatchExit = yield* Effect.exit(
        lootItems("all").pipe(Effect.provide(QmItemsStore.layer(noBatchDb))),
      );

      const noBatchErr = expectFailure(noBatchExit);
      assert.ok(noBatchErr instanceof D1Failed);
      assert.strictEqual(noBatchErr.operation, "qm-items.listItemsWithRevision");
    }));
});
