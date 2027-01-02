import { TestDatabase, SyntheticFault, expectD1Failure } from "./store-fixture.ts";
import { assert, it, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { RequestStore } from "../../src/stores/request-store.ts";

const NOW = "2026-10-18T12:00:00.000Z";

const LEASE_END = "2099-01-01T00:00:00.000Z";

const LEASE = "2026-10-18T12:02:00.000Z";

const CHANNEL = "100000000000000003";

const USER = "100000000000000004";

const TestRequestStoreLayer = Layer.unwrap(
  Effect.map(TestDatabase, ({ counted }) => RequestStore.layer(counted)),
).pipe(Layer.provideMerge(TestDatabase.layer));

layer(TestRequestStoreLayer, { buildPerTest: true })("RequestStore", suite => {
  suite.effect("inserts, deduplicates, leases, updates, and reads requests and DM records", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* RequestStore;

      database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Alice', 'officer', ?)").run(USER, NOW);
      assert.strictEqual(yield* store.readActiveMemberRank(USER), "officer");
      assert.strictEqual(yield* store.readActiveMemberRank("missing"), null);

      yield* store.insertIncoming({
        messageId: "m1",
        requesterId: USER,
        requesterTag: "Alice",
        channelId: CHANNEL,
        requestText: "hello",
        createdAt: NOW,
        requestDay: "2026-10-18",
        referenceId: null,
      });

      yield* store.insertIncoming({
        messageId: "m1",
        requesterId: USER,
        requesterTag: "Alice",
        channelId: CHANNEL,
        requestText: "duplicate",
        createdAt: NOW,
        requestDay: "2026-10-18",
        referenceId: null,
      });

      const read = yield* store.readById("m1");

      assert.strictEqual(read?.request_text, "hello");
      assert.strictEqual(yield* store.claimLease("m1", LEASE, NOW), true);
      assert.strictEqual(yield* store.claimLease("m1", "2026-10-18T12:03:00.000Z", NOW), false);
      assert.strictEqual(yield* store.readLeaseUntil("m1"), LEASE);

      yield* store.saveAgentResult({
        messageId: "m1",
        state: "gated",
        reason: "answer",
        answerCard: null,
        conversationText: "answer text",
        replyId: null,
      });
      yield* store.saveReplyId("m1", "r1");
      assert.deepStrictEqual(yield* store.findByReplyId("r1"), { channel_id: CHANNEL, state: "gated", reason: "answer" });
      yield* store.saveReplyNote("m1", "r1", "redacted");
      assert.strictEqual((yield* store.readById("m1"))?.conversation_text, "redacted");
      yield* store.releaseLease("m1", LEASE);
      assert.strictEqual(yield* store.readLeaseUntil("m1"), null);

      yield* store.insertIncoming({
        messageId: "m2",
        requesterId: USER,
        requesterTag: "Alice",
        channelId: CHANNEL,
        requestText: "second",
        createdAt: NOW,
        requestDay: "2026-10-18",
        referenceId: null,
      });
      assert.strictEqual(yield* store.markFailed("m2", "received"), true);
      assert.strictEqual((yield* store.readById("m2"))?.state, "failed");

      yield* store.insertUndo({
        messageId: "u1",
        requesterId: USER,
        channelId: CHANNEL,
        createdAt: NOW,
        requestDay: "2026-10-18",
        replyId: "discord-admin:u1",
        undoReplyId: "r1",
        referenceId: "r1",
      });
      assert.strictEqual(yield* store.markRefused("u1", "discord_admin_reason:none"), true);
      assert.strictEqual((yield* store.readById("u1"))?.state, "refused");

      assert.strictEqual(yield* store.isDmChannel(CHANNEL), false);
      yield* store.markDmChannel(CHANNEL, USER, NOW);
      assert.strictEqual(yield* store.isDmChannel(CHANNEL), true);
      assert.strictEqual(yield* store.claimDmNotice(USER, NOW), true);
      assert.strictEqual(yield* store.claimDmNotice(USER, NOW), false);
    }));

  suite.effect("a failure or refusal does not replace a newer decision", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* RequestStore;

      for (const id of ["c1", "c2", "c3"]) {
        yield* store.insertIncoming({ messageId: id, requesterId: USER, requesterTag: "Alice", channelId: CHANNEL, requestText: "text", createdAt: NOW, requestDay: "2026-10-18", referenceId: null });
      }

      database.prepare("UPDATE bot_requests SET state = 'cancelled' WHERE message_id = 'c1'").run();
      database.prepare("UPDATE bot_requests SET reply_id = 'posted' WHERE message_id = 'c2'").run();
      assert.strictEqual(yield* store.markFailed("c1", "received"), false);
      assert.strictEqual(yield* store.markFailed("c2", "received"), false);
      assert.strictEqual((yield* store.readById("c1"))?.state, "cancelled");
      assert.strictEqual((yield* store.readById("c2"))?.state, "received");

      yield* store.saveAgentResult({ messageId: "c3", state: "gated", reason: "answer", answerCard: null, conversationText: "saved answer", replyId: null });
      assert.strictEqual(yield* store.markFailed("c3", "received"), false);
      assert.strictEqual(yield* store.markFailed("c3", "gated"), false);
      assert.deepStrictEqual([(yield* store.readById("c3"))?.state, (yield* store.readById("c3"))?.conversation_text], ["gated", "saved answer"]);

      yield* store.insertUndo({ messageId: "u2", requesterId: USER, channelId: CHANNEL, createdAt: NOW, requestDay: "2026-10-18", replyId: "discord-admin:u2", undoReplyId: "r1", referenceId: "r1" });
      database.prepare("UPDATE bot_requests SET state = 'cancelled' WHERE message_id = 'u2'").run();
      assert.strictEqual(yield* store.markRefused("u2", "discord_admin_reason:none"), false);
      assert.strictEqual((yield* store.readById("u2"))?.state, "cancelled");
    }));

  suite.effect("owns cancellation, refusal, completion, and recovery transitions for bot_requests", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* RequestStore;
      const gm = "100000000000000005";
      const future = "2026-10-18T12:15:00.000Z";

      database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'GM', 'gm', ?)").run(gm, NOW);

      yield* store.insertIncoming({
        messageId: "leased-cancel",
        requesterId: USER,
        requesterTag: "Alice",
        channelId: CHANNEL,
        requestText: "needs clarify",
        createdAt: NOW,
        requestDay: "2026-10-18",
        referenceId: null,
      });
      database.prepare("UPDATE bot_requests SET state = 'refused', reason = 'needs_clarification' WHERE message_id = 'leased-cancel'").run();
      assert.strictEqual(yield* store.claimLease("leased-cancel", LEASE, NOW), true);
      assert.strictEqual(yield* store.cancelRequest("leased-cancel", USER, NOW), false);
      yield* store.releaseLease("leased-cancel", LEASE);
      assert.strictEqual(yield* store.cancelRequest("leased-cancel", USER, NOW), true);
      assert.strictEqual((yield* store.readById("leased-cancel"))?.state, "cancelled");

      yield* store.insertUndo({
        messageId: "filed-cancel",
        requesterId: USER,
        channelId: CHANNEL,
        createdAt: NOW,
        requestDay: "2026-10-18",
        replyId: "discord-admin:filed-cancel",
        undoReplyId: "r1",
        referenceId: "r1",
      });
      database.prepare(`INSERT INTO discord_admin_requests (message_id, requester_id, channel_id, operation, created_at, expires_at, state)
        VALUES ('filed-cancel', ?, ?, '{}', ?, ?, 'pending')`).run(USER, CHANNEL, NOW, future);

      assert.strictEqual(yield* store.cancelRequest("filed-cancel", USER, NOW), true);
      assert.strictEqual((yield* store.readById("filed-cancel"))?.state, "cancelled");
      assert.strictEqual(database.prepare("SELECT state FROM discord_admin_requests WHERE message_id = 'filed-cancel'").get()?.["state"], "cancelled");
      assert.strictEqual(yield* store.markRefused("filed-cancel", "discord_admin_reason:late"), false);

      yield* store.markCancelEditDone("filed-cancel");
      assert.strictEqual(database.prepare("SELECT cancel_edit_done FROM bot_requests WHERE message_id = 'filed-cancel'").get()?.["cancel_edit_done"], 1);

      yield* store.insertUndo({
        messageId: "filed-refuse",
        requesterId: USER,
        channelId: CHANNEL,
        createdAt: NOW,
        requestDay: "2026-10-18",
        replyId: "discord-admin:filed-refuse",
        undoReplyId: "r2",
        referenceId: "r2",
      });
      database.prepare(`INSERT INTO discord_admin_requests (message_id, requester_id, channel_id, operation, created_at, expires_at, state)
        VALUES ('filed-refuse', ?, ?, '{}', ?, ?, 'pending')`).run(USER, CHANNEL, NOW, future);

      assert.strictEqual(yield* store.markRefused("filed-refuse", "discord_admin_reason:denied"), true);
      assert.strictEqual(yield* store.cancelRequest("filed-refuse", gm, NOW), false);

      yield* store.insertIncoming({
        messageId: "complete-1",
        requesterId: USER,
        requesterTag: "Alice",
        channelId: CHANNEL,
        requestText: "complete me",
        createdAt: NOW,
        requestDay: "2026-10-18",
        referenceId: null,
      });
      yield* store.saveAgentResult({
        messageId: "complete-1",
        state: "gated",
        reason: "answer",
        answerCard: "{\"kind\":\"card\"}",
        conversationText: "first answer",
        replyId: "reply-1",
      });
      yield* store.saveAgentResult({
        messageId: "complete-1",
        state: "capped",
        reason: "answer_limit",
        answerCard: null,
        conversationText: "second answer",
        replyId: "reply-2",
      });
      const completed = yield* store.readById("complete-1");
      assert.deepStrictEqual([completed?.state, completed?.reply_id, completed?.conversation_text], ["gated", "reply-1", "first answer"]);

      yield* store.insertIncoming({
        messageId: "recover-1",
        requesterId: USER,
        requesterTag: "Alice",
        channelId: CHANNEL,
        requestText: "recover me",
        createdAt: NOW,
        requestDay: "2026-10-18",
        referenceId: null,
      });
      yield* store.saveAgentResult({
        messageId: "recover-1",
        state: "gated",
        reason: "answer",
        answerCard: "{\"kind\":\"draft\"}",
        conversationText: "undelivered draft",
        replyId: null,
      });
      database.prepare("INSERT INTO bot_runs (run_id, owner, conversation_key, state, budget, loop, created_at, lease_owner, lease_until) VALUES (?, 'runner', 'c:u', 'running', '{}', 'agent', ?, 'worker', ?)").run("recover-1", NOW, LEASE_END);

      for (const [owner, now] of [["other-worker", NOW], ["worker", LEASE_END]] as const) {
        assert.strictEqual(yield* store.discardUndelivered("recover-1", owner, now), false);
        assert.strictEqual((yield* store.readById("recover-1"))?.conversation_text, "undelivered draft");
      }

      assert.strictEqual(yield* store.discardUndelivered("recover-1", "worker", NOW), true);
      const recovered = yield* store.readById("recover-1");
      assert.deepStrictEqual([recovered?.state, recovered?.reason, recovered?.conversation_text, recovered?.answer_card], ["failed", "run_failed", null, null]);

      yield* store.saveFailedReply("recover-1", "fail-reply-1");
      yield* store.saveFailedReply("recover-1", "fail-reply-2");
      assert.strictEqual((yield* store.readById("recover-1"))?.reply_id, "fail-reply-1");

      yield* store.insertIncoming({
        messageId: "recover-capped",
        requesterId: USER,
        requesterTag: "Alice",
        channelId: CHANNEL,
        requestText: "capped undelivered",
        createdAt: NOW,
        requestDay: "2026-10-18",
        referenceId: null,
      });
      yield* store.saveAgentResult({
        messageId: "recover-capped",
        state: "capped",
        reason: "answer_limit",
        answerCard: null,
        conversationText: "capped text",
        replyId: null,
      });
      database.prepare("INSERT INTO bot_runs (run_id, owner, conversation_key, state, budget, loop, created_at, lease_owner, lease_until) VALUES (?, 'runner', 'c:u', 'running', '{}', 'agent', ?, 'worker', ?)").run("recover-capped", NOW, LEASE_END);
      yield* store.discardUndelivered("recover-capped", "worker", NOW);
      const cappedRecovered = yield* store.readById("recover-capped");
      assert.deepStrictEqual([cappedRecovered?.state, cappedRecovered?.reason, cappedRecovered?.conversation_text], ["capped", "answer_limit", null]);
    }));
});

it.effect("maps synchronous prepare failures in RequestStore to D1Failed", () =>
  Effect.gen(function* () {
    const cause = new SyntheticFault({ stage: "prepare" });
    const failing = { prepare() { throw cause; } };

    const exit = yield* Effect.exit(
      Effect.flatMap(RequestStore, store => store.readById("m1")).pipe(
        Effect.provide(RequestStore.layer(failing)),
      ),
    );

    assert.strictEqual(expectD1Failure(exit, "request.readById").cause, cause);
  }));