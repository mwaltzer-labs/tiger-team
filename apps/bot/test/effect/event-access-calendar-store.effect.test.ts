import { SyntheticFault, TestDatabase, TestStoresLayer, expectD1Failure, measureEffect } from "./store-fixture.ts";
import { assert, it, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type { D1Database } from "@tiger/core/d1-types";
import { EventAccessStore } from "../../src/stores/event-access-store.ts";
import { EventCalendarStore } from "../../src/stores/event-calendar-store.ts";

const NOW = "2026-11-02T18:00:00.000Z";

const FUTURE = "2026-11-02T19:00:00.000Z";

const PAST = "2026-11-02T17:00:00.000Z";

const MEMBER = "400000000000000001";

layer(TestStoresLayer, { buildPerTest: true })("EventAccessStore", suite => {
  suite.effect("manages sessions, oauth states, activity attempts, rate buckets, and roster launches", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* EventAccessStore;

      database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Member', 'officer', ?)").run(MEMBER, NOW);
      assert.strictEqual(yield* store.readActiveMemberRank(MEMBER), "officer");
      assert.strictEqual(yield* store.readActiveMemberRank("missing"), null);

      yield* store.createOAuthState("oauth-1", FUTURE);
      assert.strictEqual(yield* store.consumeOAuthState("oauth-1", NOW), true);
      assert.strictEqual(yield* store.consumeOAuthState("oauth-1", NOW), false);

      yield* store.createOAuthState("oauth-expired", PAST);
      assert.strictEqual(yield* store.consumeOAuthState("oauth-expired", NOW), false);

      yield* store.createSession("sess-1", MEMBER, FUTURE);
      assert.strictEqual(yield* store.readSessionMember("sess-1", NOW), MEMBER);
      yield* store.createSession("sess-expired", MEMBER, PAST);
      assert.strictEqual(yield* store.readSessionMember("sess-expired", NOW), null);

      yield* store.createActivityAttempt("att-expired", PAST);
      yield* store.createActivitySession("act-expired", MEMBER, PAST);
      database.prepare("INSERT INTO event_activity_rates (bucket_hash, requests, expires_at) VALUES ('old', 5, ?)").run(PAST);
      yield* store.pruneActivityExpired(NOW);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM event_activity_rates").get()?.["n"], 0);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM event_activity_attempts").get()?.["n"], 0);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM event_activity_sessions").get()?.["n"], 0);

      assert.strictEqual(yield* store.incrementActivityRate("bucket-1", FUTURE), 1);
      assert.strictEqual(yield* store.incrementActivityRate("bucket-1", FUTURE), 2);

      yield* store.createActivityAttempt("att-1", FUTURE);
      assert.strictEqual(yield* store.consumeActivityAttempt("att-1", NOW), true);
      assert.strictEqual(yield* store.consumeActivityAttempt("att-1", NOW), false);

      yield* store.createActivitySession("act-1", MEMBER, FUTURE);
      assert.deepStrictEqual(yield* store.readActivitySession("act-1", NOW), { member_id: MEMBER, expires_at: FUTURE });
      yield* store.deleteActivitySession("act-1");
      assert.strictEqual(yield* store.readActivitySession("act-1", NOW), null);

      database.prepare("INSERT INTO event_roster_launches (member_id, expires_at) VALUES (?, ?)").run(MEMBER, FUTURE);
      assert.strictEqual(yield* store.consumeRosterLaunch(MEMBER, NOW), true);
      assert.strictEqual(yield* store.consumeRosterLaunch(MEMBER, NOW), false);
    }));

  suite.effect("readSessionAccess joins session validity with active member status and rank in one query", () =>
    Effect.gen(function* () {
      const { database, counted } = yield* TestDatabase;
      const store = yield* EventAccessStore;
      const MISSING = "400000000000000099";

      database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Member', 'officer', ?)").run(MEMBER, NOW);
      yield* store.createSession("sess-active", MEMBER, FUTURE);
      yield* store.createSession("sess-missing", MISSING, FUTURE);
      yield* store.createSession("sess-expired", MEMBER, PAST);

      const active = yield* measureEffect(counted, store.readSessionAccess("sess-active", NOW));
      assert.deepStrictEqual(active.value, { memberId: MEMBER, activeMember: true, rank: "officer" });
      assert.deepStrictEqual(active.counts, { statements: 1, batches: 0 });

      database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, MEMBER);
      const departed = yield* measureEffect(counted, store.readSessionAccess("sess-active", NOW));
      assert.deepStrictEqual(departed.value, { memberId: MEMBER, activeMember: false, rank: null });
      assert.deepStrictEqual(departed.counts, { statements: 1, batches: 0 });

      const missingMember = yield* measureEffect(counted, store.readSessionAccess("sess-missing", NOW));
      assert.deepStrictEqual(missingMember.value, { memberId: MISSING, activeMember: false, rank: null });
      assert.deepStrictEqual(missingMember.counts, { statements: 1, batches: 0 });

      const expired = yield* measureEffect(counted, store.readSessionAccess("sess-expired", NOW));
      assert.strictEqual(expired.value, null);
      assert.deepStrictEqual(expired.counts, { statements: 1, batches: 0 });

      const unknown = yield* measureEffect(counted, store.readSessionAccess("sess-unknown", NOW));
      assert.strictEqual(unknown.value, null);
      assert.deepStrictEqual(unknown.counts, { statements: 1, batches: 0 });
    }));

  suite.effect("maps query failures to D1Failed", () =>
    Effect.gen(function* () {
      const cause = new SyntheticFault({ stage: "prepare" });
      const failingDb: D1Database = { prepare() { throw cause; } };

      const exit = yield* Effect.exit(
        Effect.flatMap(EventAccessStore, store => store.readActiveMemberRank(MEMBER)).pipe(
          Effect.provide(EventAccessStore.layer(failingDb)),
        ),
      );

      assert.strictEqual(expectD1Failure(exit, "event-access.readActiveMemberRank").cause, cause);
    }));
});

layer(TestStoresLayer, { buildPerTest: true })("EventCalendarStore", suite => {
  suite.effect("manages calendar states, connections, sync leases, and personal feed", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* EventCalendarStore;

      database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Member', 'raider', ?)").run(MEMBER, NOW);
      database.prepare("INSERT INTO event_index (id, channel_id, starts_at, status, created_at) VALUES ('abcdef0123456789', '300000000000000001', ?, 'published', ?)").run(FUTURE, NOW);

      yield* store.createState("st-1", MEMBER, "br-1", "se-1", "sealed-verifier", FUTURE);
      assert.strictEqual(yield* store.consumeState("st-1", MEMBER, "wrong", "se-1", NOW), null);
      assert.strictEqual(yield* store.consumeState("st-1", MEMBER, "br-1", "se-1", NOW), "sealed-verifier");
      assert.strictEqual(yield* store.consumeState("st-1", MEMBER, "br-1", "se-1", NOW), null);

      assert.strictEqual(yield* store.upsertConnectionFromState(MEMBER, "conn-1", "sealed-creds", FUTURE, NOW, "st-1"), true);
      yield* store.deleteState("st-1");
      assert.strictEqual(yield* store.upsertConnectionFromState(MEMBER, "conn-2", "sealed-creds", FUTURE, NOW, "st-1"), false);

      const saved = yield* store.readConnection(MEMBER);
      assert.strictEqual(saved?.connection_id, "conn-1");
      assert.strictEqual(saved?.state, "active");

      assert.strictEqual(yield* store.updateConnectionTokens("sealed-2", FUTURE, MEMBER, "conn-1"), true);
      yield* store.updateAutoCalendar("cal-1", MEMBER, "conn-1");
      assert.strictEqual((yield* store.readConnection(MEMBER))?.auto_calendar_id, "cal-1");

      yield* store.ensureSyncRow(MEMBER, "cal-1", "abcdef0123456789", "goog-1");
      assert.strictEqual(yield* store.claimSyncLease("lease-1", FUTURE, MEMBER, "cal-1", "abcdef0123456789", NOW), true);
      assert.strictEqual(yield* store.claimSyncLease("lease-2", FUTURE, MEMBER, "cal-1", "abcdef0123456789", NOW), false);
      yield* store.updateSyncVersion(2, "https://calendar.google.com/event?eid=1", MEMBER, "cal-1", "abcdef0123456789", "lease-1");
      yield* store.releaseSyncLease(MEMBER, "cal-1", "abcdef0123456789", "lease-1");
      const mapping = yield* store.readSyncRow(MEMBER, "cal-1", "abcdef0123456789");
      assert.strictEqual(mapping.event_version, 2);

      yield* store.resetMemberSyncVersions(MEMBER);
      assert.strictEqual((yield* store.readSyncRow(MEMBER, "cal-1", "abcdef0123456789")).event_version, 0);

      assert.deepStrictEqual(yield* store.listAutoSyncCandidates(NOW), [{ id: "abcdef0123456789" }]);

      yield* store.markConnectionRevoking(MEMBER, "conn-1");
      assert.strictEqual((yield* store.readConnection(MEMBER))?.state, "revoking");
      yield* store.deleteRevokingConnection(MEMBER, "conn-1");
      assert.strictEqual(yield* store.readConnection(MEMBER), null);

      database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status) VALUES (1, '2026-11-10T02:00:00.000Z', '2026-11-10T05:00:00.000Z', 'MC', 'MC', 40, 0, 'planned')").run();
      const feed = yield* store.readPersonalFeed(MEMBER, NOW);
      assert.strictEqual(feed?.raids.length, 1);
      assert.strictEqual(yield* store.readPersonalFeed("missing", NOW), null);
    }));

  suite.effect("fails with D1Failed on database error or malformed row", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* EventCalendarStore;
      database.prepare("INSERT INTO event_calendar_connections (member_id, connection_id, credentials, expires_at, state, connected_at) VALUES (?, 'c1', 'x', ?, 'active', ?)").run(MEMBER, FUTURE, NOW);
      database.exec("PRAGMA ignore_check_constraints = ON");
      database.prepare("UPDATE event_calendar_connections SET state = 'broken' WHERE member_id = ?").run(MEMBER);
      database.exec("PRAGMA ignore_check_constraints = OFF");

      const decodeExit = yield* Effect.exit(store.readConnection(MEMBER));
      expectD1Failure(decodeExit, "event-calendar.readConnection");
    }));
});

it.effect("event calendar store rejects sync prepare errors", () =>
  Effect.gen(function* () {
    const cause = new SyntheticFault({ stage: "prepare" });

    const exit = yield* Effect.exit(
      Effect.flatMap(EventCalendarStore, store => store.readPersonalFeed(MEMBER, NOW)).pipe(
        Effect.provide(EventCalendarStore.layer({ prepare() { throw cause; } })),
      ),
    );

    assert.strictEqual(expectD1Failure(exit, "event-calendar.readPersonalFeed").cause, cause);
  }));
