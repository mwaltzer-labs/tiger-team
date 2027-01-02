import { READ_ACTIVE_MEMBER_RANK_SQL } from "./raid-ranks.ts";
import type { D1Database, D1PreparedStatement } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { tryD1, type D1Failed } from "./d1.ts";

export interface RequestRecord {
  readonly message_id: string;
  readonly channel_id: string;
  readonly requester_id: string;
  readonly requester_tag: string;
  readonly request_text: string;
  readonly created_at: string;
  readonly state: string;
  readonly reason: string | null;
  readonly reply_id: string | null;
  readonly conversation_text: string | null;
  readonly answer_card: string | null;
  readonly reference_id: string | null;
}

export interface ReferencedReply {
  readonly channel_id: string;
  readonly state: string;
  readonly reason: string | null;
}

export interface IncomingRequestInput {
  readonly messageId: string;
  readonly requesterId: string;
  readonly requesterTag: string;
  readonly channelId: string;
  readonly requestText: string;
  readonly createdAt: string;
  readonly requestDay: string;
  readonly referenceId: string | null;
}

export interface AgentRequestResultInput {
  readonly messageId: string;
  readonly state: "capped" | "gated";
  readonly reason: "answer_limit" | "answer";
  readonly answerCard: string | null;
  readonly conversationText: string;
  readonly replyId: string | null;
}

export interface UndoRequestInput {
  readonly messageId: string;
  readonly requesterId: string;
  readonly channelId: string;
  readonly createdAt: string;
  readonly requestDay: string;
  readonly replyId: string;
  readonly undoReplyId: string;
  readonly referenceId: string;
}

export interface OfficerCommandRequestInput {
  readonly messageId: string;
  readonly actorId: string;
  readonly channelId: string;
  readonly text: string;
  readonly now: string;
  readonly requestDay: string;
  readonly replyId: string;
}

const SAVE_REPLY_NOTE_SQL = "UPDATE bot_requests SET reply_id = ?, conversation_text = ?, answer_card = NULL WHERE message_id = ?";

const SAVE_REPLY_ID_SQL = "UPDATE bot_requests SET reply_id = ? WHERE message_id = ?";

const SAVE_FAILED_REPLY_SQL = "UPDATE bot_requests SET reply_id = ?, conversation_text = NULL, answer_card = NULL WHERE message_id = ? AND reply_id IS NULL";

const DISCARD_UNDELIVERED_SQL = `UPDATE bot_requests SET conversation_text = NULL, answer_card = NULL,
    state = CASE WHEN state IN ('failed', 'refused', 'capped') THEN state ELSE 'failed' END,
    reason = CASE WHEN state IN ('failed', 'refused', 'capped') THEN reason ELSE 'run_failed' END
    WHERE message_id = ? AND reply_id IS NULL
      AND EXISTS (SELECT 1 FROM bot_runs WHERE run_id = bot_requests.message_id AND lease_owner = ? AND state = 'running' AND lease_until > ?)`;

const FIND_BY_REPLY_ID_SQL = "SELECT channel_id, state, reason FROM bot_requests WHERE reply_id = ?";

const INSERT_INCOMING_SQL = `INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, reference_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(message_id) DO NOTHING`;

const CLAIM_LEASE_SQL = `UPDATE bot_requests SET lease_until = ? WHERE message_id = ?
    AND (reply_id IS NULL OR EXISTS (SELECT 1 FROM bot_effects WHERE request_id = bot_requests.message_id AND kind IN ('react', 'gif') AND status IN ('pending', 'sending')))
    AND (lease_until IS NULL OR lease_until <= ?)`;

const READ_LEASE_UNTIL_SQL = "SELECT lease_until FROM bot_requests WHERE message_id = ?";

const READ_BY_ID_SQL = "SELECT * FROM bot_requests WHERE message_id = ?";

const SAVE_AGENT_RESULT_SQL = "UPDATE bot_requests SET state = ?, reason = ?, answer_card = ?, conversation_text = ?, reply_id = ? WHERE message_id = ? AND conversation_text IS NULL AND reply_id IS NULL";

const RELEASE_LEASE_SQL = "UPDATE bot_requests SET lease_until = NULL WHERE message_id = ? AND lease_until = ?";

const MARK_FAILED_SQL = "UPDATE bot_requests SET state = 'failed', reason = 'run_failed' WHERE message_id = ? AND state = ? AND reply_id IS NULL AND conversation_text IS NULL";

const INSERT_UNDO_SQL = `INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason, reply_id, undo_reply_id, reference_id)
    VALUES (?, ?, 'undo button', ?, 'undo', ?, ?, 'filed', 'discord_admin', ?, ?, ?) ON CONFLICT(message_id) DO NOTHING`;

const MARK_REFUSED_SQL = "UPDATE bot_requests SET state = 'refused', reason = ? WHERE message_id = ? AND state = 'filed'";

const MARK_CANCEL_EDIT_DONE_SQL = "UPDATE bot_requests SET cancel_edit_done = 1 WHERE message_id = ? AND state = 'cancelled'";

const CANCEL_REQUEST_SQL = `UPDATE bot_requests SET state = 'cancelled', cancelled_by = ?, cancelled_at = ?
      WHERE message_id = ?
      AND (lease_until IS NULL OR lease_until <= ?)
      AND NOT EXISTS (SELECT 1 FROM bot_requests AS revision WHERE revision.revision_of = bot_requests.message_id)
      AND ((state = 'refused' AND reason IN ('needs_clarification', 'followup_limit'))
        OR (state = 'failed' AND reason = 'gate_unavailable')
        OR (state = 'filed' AND reason = 'discord_admin' AND EXISTS
          (SELECT 1 FROM discord_admin_requests WHERE message_id = bot_requests.message_id AND state = 'pending' AND expires_at > ?)))
      AND (requester_id = ? OR EXISTS (SELECT 1 FROM members WHERE id = ? AND left_at IS NULL AND rank = 'gm'))`;

const INSERT_OFFICER_COMMAND_SQL = `INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, followup_round, state, reason, reply_id)
    VALUES (?, ?, 'officer command', ?, ?, ?, ?, 0, 'filed', 'discord_admin', ?) ON CONFLICT(message_id) DO NOTHING`;

const ADOPT_FORWARD_REFERENCE_SQL = "UPDATE bot_requests SET reference_id = ? WHERE message_id = ? AND requester_id = ? AND reference_id IS NULL";

export function prepareSaveReplyIdStatement(
  db: D1Database,
  messageId: string,
  replyId: string,
): D1PreparedStatement {
  return db.prepare(SAVE_REPLY_ID_SQL).bind(replyId, messageId);
}

export function prepareInsertOfficerCommandRequestStatement(
  db: D1Database,
  input: OfficerCommandRequestInput,
): D1PreparedStatement {
  return db.prepare(INSERT_OFFICER_COMMAND_SQL)
    .bind(input.messageId, input.actorId, input.channelId, input.text, input.now, input.requestDay, input.replyId);
}

export function prepareAdoptForwardReferenceStatement(
  db: D1Database,
  referenceId: string,
  messageId: string,
  requesterId: string,
): D1PreparedStatement {
  return db.prepare(ADOPT_FORWARD_REFERENCE_SQL).bind(referenceId, messageId, requesterId);
}

export function prepareMarkCancelEditDoneStatement(
  db: D1Database,
  messageId: string,
): D1PreparedStatement {
  return db.prepare(MARK_CANCEL_EDIT_DONE_SQL).bind(messageId);
}

export function prepareCancelRequestStatement(
  db: D1Database,
  id: string,
  actor: string,
  now: string,
): D1PreparedStatement {
  return db.prepare(CANCEL_REQUEST_SQL).bind(actor, now, id, now, now, actor, actor);
}

const IS_DM_CHANNEL_SQL = "SELECT 1 FROM dm_channels WHERE channel_id = ?";

const MARK_DM_CHANNEL_SQL = "INSERT OR IGNORE INTO dm_channels (channel_id, user_id, created_at) VALUES (?, ?, ?)";

const CLAIM_DM_NOTICE_SQL = "INSERT OR IGNORE INTO dm_notices (user_id, sent_at) VALUES (?, ?)";

export class RequestStore extends Context.Service<RequestStore, {
  readonly saveReplyNote: (messageId: string, replyId: string, note: string) => Effect.Effect<void, D1Failed>;
  readonly saveReplyId: (messageId: string, replyId: string) => Effect.Effect<void, D1Failed>;
  readonly saveFailedReply: (messageId: string, replyId: string) => Effect.Effect<void, D1Failed>;
  readonly discardUndelivered: (messageId: string, owner: string, now: string) => Effect.Effect<boolean, D1Failed>;
  readonly findByReplyId: (replyId: string) => Effect.Effect<ReferencedReply | null, D1Failed>;
  readonly insertIncoming: (input: IncomingRequestInput) => Effect.Effect<void, D1Failed>;
  readonly claimLease: (messageId: string, leaseUntil: string, now: string) => Effect.Effect<boolean, D1Failed>;
  readonly readLeaseUntil: (messageId: string) => Effect.Effect<string | null, D1Failed>;
  readonly readById: (messageId: string) => Effect.Effect<RequestRecord | null, D1Failed>;
  readonly saveAgentResult: (input: AgentRequestResultInput) => Effect.Effect<void, D1Failed>;
  readonly releaseLease: (messageId: string, leaseUntil: string) => Effect.Effect<void, D1Failed>;
  readonly markFailed: (messageId: string, expectedState: string) => Effect.Effect<boolean, D1Failed>;
  readonly readActiveMemberRank: (memberId: string) => Effect.Effect<string | null, D1Failed>;
  readonly insertUndo: (input: UndoRequestInput) => Effect.Effect<void, D1Failed>;
  readonly markRefused: (messageId: string, reason: string) => Effect.Effect<boolean, D1Failed>;
  readonly cancelRequest: (id: string, actor: string, now: string) => Effect.Effect<boolean, D1Failed>;
  readonly markCancelEditDone: (messageId: string) => Effect.Effect<void, D1Failed>;
  readonly isDmChannel: (channelId: string) => Effect.Effect<boolean, D1Failed>;
  readonly markDmChannel: (channelId: string, userId: string, now: string) => Effect.Effect<void, D1Failed>;
  readonly releaseDmNotice: (userId: string, now: string) => Effect.Effect<void, D1Failed>;
  readonly claimDmNotice: (userId: string, now: string) => Effect.Effect<boolean, D1Failed>;
}>()("tiger/bot/RequestStore") {
  static layer(db: D1Database): Layer.Layer<RequestStore> {
    return Layer.succeed(RequestStore, RequestStore.of({
      saveReplyNote: (messageId, replyId, note) => Effect.asVoid(tryD1("request.saveReplyNote", () =>
        db.prepare(SAVE_REPLY_NOTE_SQL).bind(replyId, note, messageId).run())),

      saveReplyId: (messageId, replyId) => Effect.asVoid(tryD1("request.saveReplyId", () =>
        prepareSaveReplyIdStatement(db, messageId, replyId).run())),

      saveFailedReply: (messageId, replyId) => Effect.asVoid(tryD1("request.saveFailedReply", () =>
        db.prepare(SAVE_FAILED_REPLY_SQL).bind(replyId, messageId).run())),

      discardUndelivered: (messageId, owner, now) => tryD1("request.discardUndelivered", async () =>
        (await db.prepare(DISCARD_UNDELIVERED_SQL).bind(messageId, owner, now).run()).meta.changes !== 0),

      findByReplyId: replyId => tryD1("request.findByReplyId", () =>
        db.prepare(FIND_BY_REPLY_ID_SQL).bind(replyId).first<ReferencedReply>()),

      insertIncoming: input => Effect.asVoid(tryD1("request.insertIncoming", () =>
        db.prepare(INSERT_INCOMING_SQL)
          .bind(input.messageId, input.requesterId, input.requesterTag, input.channelId, input.requestText, input.createdAt, input.requestDay, input.referenceId)
          .run())),

      claimLease: (messageId, leaseUntil, now) => tryD1("request.claimLease", async () =>
        (await db.prepare(CLAIM_LEASE_SQL).bind(leaseUntil, messageId, now).run()).meta.changes !== 0),

      readLeaseUntil: messageId => tryD1("request.readLeaseUntil", async () =>
        (await db.prepare(READ_LEASE_UNTIL_SQL).bind(messageId).first<{ readonly lease_until: string | null }>())?.lease_until ?? null),

      readById: messageId => tryD1("request.readById", () =>
        db.prepare(READ_BY_ID_SQL).bind(messageId).first<RequestRecord>()),

      saveAgentResult: input => Effect.asVoid(tryD1("request.saveAgentResult", () =>
        db.prepare(SAVE_AGENT_RESULT_SQL)
          .bind(input.state, input.reason, input.answerCard, input.conversationText, input.replyId, input.messageId)
          .run())),

      releaseLease: (messageId, leaseUntil) => Effect.asVoid(tryD1("request.releaseLease", () =>
        db.prepare(RELEASE_LEASE_SQL).bind(messageId, leaseUntil).run())),

      markFailed: (messageId, expectedState) => tryD1("request.markFailed", async () =>
        (await db.prepare(MARK_FAILED_SQL).bind(messageId, expectedState).run()).meta.changes === 1),

      readActiveMemberRank: memberId => tryD1("request.readActiveMemberRank", async () =>
        (await db.prepare(READ_ACTIVE_MEMBER_RANK_SQL).bind(memberId).first<{ readonly rank: string }>())?.rank ?? null),

      insertUndo: input => Effect.asVoid(tryD1("request.insertUndo", () =>
        db.prepare(INSERT_UNDO_SQL)
          .bind(input.messageId, input.requesterId, input.channelId, input.createdAt, input.requestDay, input.replyId, input.undoReplyId, input.referenceId)
          .run())),

      markRefused: (messageId, reason) => tryD1("request.markRefused", async () =>
        (await db.prepare(MARK_REFUSED_SQL).bind(reason, messageId).run()).meta.changes === 1),

      cancelRequest: (id, actor, now) => tryD1("request.cancelRequest", async () =>
        (await prepareCancelRequestStatement(db, id, actor, now).run()).meta.changes !== 0),

      markCancelEditDone: messageId => Effect.asVoid(tryD1("request.markCancelEditDone", () =>
        prepareMarkCancelEditDoneStatement(db, messageId).run())),

      isDmChannel: channelId => tryD1("request.isDmChannel", async () =>
        await db.prepare(IS_DM_CHANNEL_SQL).bind(channelId).first() !== null),

      markDmChannel: (channelId, userId, now) => Effect.asVoid(tryD1("request.markDmChannel", () =>
        db.prepare(MARK_DM_CHANNEL_SQL).bind(channelId, userId, now).run())),

      releaseDmNotice: (userId, now) => Effect.asVoid(tryD1("request.releaseDmNotice", () =>
        db.prepare("DELETE FROM dm_notices WHERE user_id = ? AND sent_at = ?").bind(userId, now).run())),

      claimDmNotice: (userId, now) => tryD1("request.claimDmNotice", async () =>
        (await db.prepare(CLAIM_DM_NOTICE_SQL).bind(userId, now).run()).meta.changes === 1),
    }));
  }
}