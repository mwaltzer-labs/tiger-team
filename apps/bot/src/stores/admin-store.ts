import type { D1Database, D1PreparedStatement } from "@tiger/core/d1-types";
import {
  ADMIN_REQUEST_NON_DELIVERY_STATES,
  ADMIN_REQUEST_SETTLED_LOG_STATES,
  adminRequestStates,
  adminSourcesSql,
  adminTargetSql,
} from "@tiger/core/lifecycle/admin-operation";
import { sqlStateList } from "@tiger/core/lifecycle/table";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { prepareAuditEntryStatement, type AuditEntry } from "./audit-outbox-store.ts";
import { tryD1, type D1Failed } from "./d1.ts";
import { heldWhere, prepareRequestFailureEffectStatements, type AuditGuard, type JournalWriter } from "./operation-journal-store.ts";
import { prepareInsertOfficerCommandRequestStatement, prepareSaveReplyIdStatement } from "./request-store.ts";

const REQUEST_CONFIRM_TARGET = adminTargetSql(adminRequestStates, "confirm");

const REQUEST_CONFIRM_SOURCE = adminSourcesSql(adminRequestStates, "confirm");

const REQUEST_INSERT_UNDO_TARGET = adminTargetSql(adminRequestStates, "insertUndo");

const REQUEST_INSERT_APPLYING_TARGET = adminTargetSql(adminRequestStates, "insertApplying");

const REQUEST_APPEND_TARGET = adminTargetSql(adminRequestStates, "append");

const REQUEST_APPEND_SOURCES = adminSourcesSql(adminRequestStates, "append");

const REQUEST_SETTLE_APPLIED_TARGET = adminTargetSql(adminRequestStates, "settleApplied");

const REQUEST_SETTLE_APPLIED_SOURCE = adminSourcesSql(adminRequestStates, "settleApplied");

const REQUEST_SETTLE_FAILED_TARGET = adminTargetSql(adminRequestStates, "settleFailed");

const REQUEST_SETTLE_FAILED_SOURCE = adminSourcesSql(adminRequestStates, "settleFailed");

const REQUEST_EXPIRE_TARGET = adminTargetSql(adminRequestStates, "expire");

const REQUEST_EXPIRE_SOURCE = adminSourcesSql(adminRequestStates, "expire");

const REQUEST_NON_DELIVERY_SQL = sqlStateList(ADMIN_REQUEST_NON_DELIVERY_STATES);

const REQUEST_SETTLED_LOG_SQL = sqlStateList(ADMIN_REQUEST_SETTLED_LOG_STATES);

const JOB_FAILED_SQL = sqlStateList(["failed"]);

export interface AdminRequestRow {
  readonly message_id: string;
  readonly requester_id: string;
  readonly channel_id: string;
  readonly operation: string;
  readonly state: string;
  readonly confirmed_by: string | null;
  readonly decided_at: string | null;
  readonly result: string | null;
  readonly reply_job_id: string | null;
  readonly undo_of: string | null;
  readonly completed_at: string | null;
  readonly log_job_id: string | null;
}

export interface DoneStepRow {
  readonly step: number;
  readonly resource_id: string | null;
}

export interface StartedStepRow {
  readonly step: number;
  readonly state: string;
  readonly resource_id: string | null;
}

export interface StepEffectSnapshotRow {
  readonly step: number;
  readonly action: number;
  readonly snapshot: string;
  readonly done: number;
}

export interface UndoOriginalRow {
  readonly requester_id: string;
  readonly completed_at: string | null;
  readonly undo_of: string | null;
}

export interface BotRequestReplyRow {
  readonly channel_id: string;
  readonly reply_id: string | null;
}

export interface LegacyAdminLogRow {
  readonly log_id: string | null;
  readonly log_updated_at: string | null;
  readonly post_id: string | null;
  readonly post_kind: string | null;
  readonly post_state: string | null;
  readonly post_result_ref: string | null;
}

export interface FailureSteps {
  readonly done: readonly number[];
  readonly confirmed: readonly number[];
  readonly unconfirmed: readonly number[];
}

export interface ApprovePlanInput {
  readonly messageId: string;
  readonly requesterId: string;
  readonly channelId: string;
  readonly operation: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}

export interface InsertUndoRequestInput extends ApprovePlanInput {
  readonly undoOf: string;
}

export interface CompleteStepInput {
  readonly messageId: string;
  readonly step: number;
  readonly resource: string | null;
  readonly entry: AuditEntry | null;
  readonly now: string;
  readonly writer?: JournalWriter | undefined;
}

export interface SettleAppliedInput {
  readonly messageId: string;
  readonly result: string;
  readonly now: string;
  readonly entries: readonly AuditEntry[];
  readonly writer?: JournalWriter | undefined;
}

export interface SettleFailedInput {
  readonly messageId: string;
  readonly result: string;
  readonly now: string;
  readonly writer?: JournalWriter | undefined;
  readonly entries: readonly AuditEntry[];
  readonly markFailures: boolean;
}

export interface CompleteUndoStepInput {
  readonly messageId: string;
  readonly step: number;
  readonly line: string;
  readonly entry: AuditEntry;
  readonly now: string;
  readonly writer: JournalWriter;
}

export interface InsertOfficerCommandRequestInput {
  readonly messageId: string;
  readonly actorId: string;
  readonly channelId: string;
  readonly text: string;
  readonly now: string;
  readonly requestDay: string;
  readonly replyId: string;
}

export type BatchMutationResult = "completed" | "not_applied" | "batch_required";

export interface InsertApplyingRequestInput {
  readonly messageId: string;
  readonly channelId: string;
  readonly operation: string;
  readonly now: string;
  readonly expiresAt: string;
  readonly requesterId: string;
}

export interface InsertApplyingUndoRequestInput extends InsertApplyingRequestInput {
  readonly changeId: string;
}

export interface SettleCallRequestInput {
  readonly messageId: string;
  readonly state: "applied" | "failed";
  readonly result: string;
  readonly now: string;
  readonly writer: JournalWriter;
}

export function prepareInsertApplyingRequestStatement(
  db: D1Database,
  input: InsertApplyingRequestInput,
): D1PreparedStatement {
  return db.prepare(`INSERT OR IGNORE INTO discord_admin_requests (message_id, requester_id, channel_id, operation, created_at, expires_at, state, confirmed_by, decided_at)
      SELECT ?, id, ?, ?, ?, ?, ${REQUEST_INSERT_APPLYING_TARGET}, id, ? FROM members WHERE id = ? AND left_at IS NULL AND rank IN ('gm', 'officer')`)
    .bind(input.messageId, input.channelId, input.operation, input.now, input.expiresAt, input.now, input.requesterId);
}

export function prepareAppendRequestOperationStatement(
  db: D1Database,
  messageId: string,
  operation: string,
): D1PreparedStatement {
  return db.prepare(`UPDATE discord_admin_requests SET operation = ?, state = ${REQUEST_APPEND_TARGET} WHERE message_id = ? AND state IN (${REQUEST_APPEND_SOURCES}) AND undo_of IS NULL`)
    .bind(operation, messageId);
}

export function prepareSettleCallRequestStatement(
  db: D1Database,
  input: SettleCallRequestInput,
): D1PreparedStatement {
  const held = heldWhere(input.writer);
  const source = input.state === "applied" ? REQUEST_SETTLE_APPLIED_SOURCE : REQUEST_SETTLE_FAILED_SOURCE;

  return db.prepare(`UPDATE discord_admin_requests SET state = ?, result = ?, completed_at = ? WHERE message_id = ? AND state = ${source} AND undo_of IS NULL AND ${held.sql}`)
    .bind(input.state, input.result, input.now, input.messageId, ...held.binds);
}

export function prepareInsertApplyingUndoRequestStatement(
  db: D1Database,
  input: InsertApplyingUndoRequestInput,
): D1PreparedStatement {
  return db.prepare(`INSERT OR IGNORE INTO discord_admin_requests (message_id, requester_id, channel_id, operation, created_at, expires_at, state, confirmed_by, decided_at, undo_of)
      SELECT ?, id, ?, ?, ?, ?, ${REQUEST_INSERT_APPLYING_TARGET}, id, ?, ? FROM members WHERE id = ? AND left_at IS NULL AND rank IN ('gm', 'officer')`)
    .bind(input.messageId, input.channelId, input.operation, input.now, input.expiresAt, input.now, input.changeId, input.requesterId);
}

const settledGuard = (message: string, state: "applied" | "failed", completedAt: string): AuditGuard => ({
  sql: "EXISTS (SELECT 1 FROM discord_admin_requests WHERE message_id = ? AND state = ? AND completed_at = ?)",
  binds: [message, state, completedAt],
});

const finishedGuard = (messageId: string, step: number, writer: JournalWriter | undefined): AuditGuard => {
  if (writer === undefined) {
    return {
      sql: "EXISTS (SELECT 1 FROM discord_admin_effects WHERE message_id = ? AND step = ? AND done = 1) AND NOT EXISTS (SELECT 1 FROM discord_admin_effects WHERE message_id = ? AND step = ? AND done = 0)",
      binds: [messageId, step, messageId, step],
    };
  }

  const held = heldWhere(writer);

  return {
    sql: `EXISTS (SELECT 1 FROM discord_admin_effects WHERE message_id = ? AND step = ? AND done = 1) AND NOT EXISTS (SELECT 1 FROM discord_admin_effects WHERE message_id = ? AND step = ? AND done = 0) AND ${held.sql}`,
    binds: [messageId, step, messageId, step, ...held.binds],
  };
};

export class AdminStore extends Context.Service<AdminStore, {
  readonly supportsBatch: boolean;
  readonly approvePlan: (input: ApprovePlanInput) => Effect.Effect<void, D1Failed>;
  readonly isActiveOfficer: (id: string) => Effect.Effect<boolean, D1Failed>;
  readonly requestExists: (messageId: string) => Effect.Effect<boolean, D1Failed>;
  readonly readRequestByReply: (replyId: string, channelId: string) => Effect.Effect<AdminRequestRow | null, D1Failed>;
  readonly insertUndoRequest: (input: InsertUndoRequestInput) => Effect.Effect<boolean, D1Failed>;
  readonly readBotRequestReplyId: (messageId: string) => Effect.Effect<string | null, D1Failed>;
  readonly readBotRequestChannelAndReply: (messageId: string) => Effect.Effect<BotRequestReplyRow | null, D1Failed>;
  readonly setBotRequestReplyId: (messageId: string, replyId: string) => Effect.Effect<void, D1Failed>;
  readonly acquireLock: (token: string, leaseUntilMs: number, nowMs: number) => Effect.Effect<boolean, D1Failed>;
  readonly renewOfficerLock: (token: string, requesterId: string, leaseUntilMs: number, nowMs: number) => Effect.Effect<boolean, D1Failed>;
  readonly lockOwned: (token: string, nowMs: number) => Effect.Effect<boolean, D1Failed>;
  readonly releaseLock: (token: string) => Effect.Effect<void, D1Failed>;
  readonly insertOfficerCommandRequest: (input: InsertOfficerCommandRequestInput) => Effect.Effect<void, D1Failed>;
  readonly readRequest: (messageId: string) => Effect.Effect<AdminRequestRow | null, D1Failed>;
  readonly readUndoOriginal: (messageId: string | null) => Effect.Effect<UndoOriginalRow | null, D1Failed>;
  readonly readStepState: (messageId: string, step: number) => Effect.Effect<string | null, D1Failed>;
  readonly isAgentStep: (messageId: string, step: number) => Effect.Effect<boolean, D1Failed>;
  readonly listDoneSteps: (messageId: string) => Effect.Effect<readonly DoneStepRow[], D1Failed>;
  readonly listStartedSteps: (messageId: string | null) => Effect.Effect<readonly StartedStepRow[], D1Failed>;
  readonly listStepEffects: (messageId: string | null, step: number) => Effect.Effect<readonly StepEffectSnapshotRow[], D1Failed>;
  readonly readDoneStepResult: (messageId: string, step: number) => Effect.Effect<{ readonly result: string | null } | null, D1Failed>;
  readonly insertStepRunning: (messageId: string, step: number) => Effect.Effect<void, D1Failed>;
  readonly deleteStep: (messageId: string, step: number) => Effect.Effect<void, D1Failed>;
  readonly completeStep: (input: CompleteStepInput) => Effect.Effect<BatchMutationResult, D1Failed>;
  readonly completeUndoStep: (input: CompleteUndoStepInput) => Effect.Effect<BatchMutationResult, D1Failed>;
  readonly settleApplied: (input: SettleAppliedInput) => Effect.Effect<BatchMutationResult, D1Failed>;
  readonly settleFailed: (input: SettleFailedInput) => Effect.Effect<BatchMutationResult, D1Failed>;
  readonly hasAnyUndoneEffect: (messageId: string) => Effect.Effect<boolean, D1Failed>;
  readonly listDoneEffectSnapshots: (messageId: string) => Effect.Effect<readonly string[], D1Failed>;
  readonly jobExists: (id: string) => Effect.Effect<boolean, D1Failed>;
  readonly setReplyJobId: (messageId: string, key: string) => Effect.Effect<void, D1Failed>;
  readonly setLogJobId: (messageId: string, key: string) => Effect.Effect<void, D1Failed>;
  readonly readFailureSteps: (messageId: string) => Effect.Effect<FailureSteps, D1Failed>;
  readonly listEndedUndoControlIds: (original: string | null, before: string) => Effect.Effect<readonly string[], D1Failed>;
  readonly expirePendingRequests: (now: string) => Effect.Effect<void, D1Failed>;
  readonly listPendingDeliveryRequests: (logChannelId: string | null) => Effect.Effect<readonly AdminRequestRow[], D1Failed>;
  readonly listLegacyAdminLogRecovery: () => Effect.Effect<readonly LegacyAdminLogRow[], D1Failed>;
  readonly hasAuditOutboxRow: (requestId: string) => Effect.Effect<boolean, D1Failed>;
}>()("tiger/bot/AdminStore") {
  static layer(db: D1Database): Layer.Layer<AdminStore> {
    return Layer.succeed(AdminStore, AdminStore.of({
      supportsBatch: db.batch !== undefined,
      approvePlan: input => tryD1("admin.approvePlan", async () => {
        await db.prepare(`INSERT OR IGNORE INTO discord_admin_requests (message_id, requester_id, channel_id, operation, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?)`).bind(input.messageId, input.requesterId, input.channelId, input.operation, input.createdAt, input.expiresAt).run();

        await db.prepare(`UPDATE discord_admin_requests SET state = ${REQUEST_CONFIRM_TARGET}, confirmed_by = requester_id, decided_at = ?
    WHERE message_id = ? AND state = ${REQUEST_CONFIRM_SOURCE}
    AND EXISTS (SELECT 1 FROM members WHERE id = requester_id AND left_at IS NULL AND rank IN ('gm', 'officer'))`).bind(input.createdAt, input.messageId).run();
      }),
      isActiveOfficer: id => tryD1("admin.isActiveOfficer", async () =>
        await db.prepare("SELECT id FROM members WHERE id = ? AND left_at IS NULL AND rank IN ('gm', 'officer')").bind(id).first() !== null),
      requestExists: messageId => tryD1("admin.requestExists", async () =>
        await db.prepare("SELECT message_id FROM discord_admin_requests WHERE message_id = ?").bind(messageId).first() !== null),
      readRequestByReply: (replyId, channelId) => tryD1("admin.readRequestByReply", () =>
        db.prepare("SELECT a.* FROM discord_admin_requests a JOIN bot_requests b ON b.message_id = a.message_id WHERE b.reply_id = ? AND a.channel_id = ?").bind(replyId, channelId).first<AdminRequestRow>()),
      insertUndoRequest: input => tryD1("admin.insertUndoRequest", async () => {
        const inserted = await db.prepare(`INSERT OR IGNORE INTO discord_admin_requests (message_id, requester_id, channel_id, operation, created_at, expires_at, state, confirmed_by, decided_at, undo_of)
    VALUES (?, ?, ?, ?, ?, ?, ${REQUEST_INSERT_UNDO_TARGET}, ?, ?, ?)`).bind(input.messageId, input.requesterId, input.channelId, input.operation, input.createdAt, input.expiresAt, input.requesterId, input.createdAt, input.undoOf).run();

        return inserted.meta.changes === 1;
      }),
      readBotRequestReplyId: messageId => tryD1("admin.readBotRequestReplyId", async () =>
        (await db.prepare("SELECT reply_id FROM bot_requests WHERE message_id = ?").bind(messageId).first<{ readonly reply_id: string | null }>())?.reply_id ?? null),
      readBotRequestChannelAndReply: messageId => tryD1("admin.readBotRequestChannelAndReply", () =>
        db.prepare("SELECT channel_id, reply_id FROM bot_requests WHERE message_id = ?").bind(messageId).first<BotRequestReplyRow>()),
      setBotRequestReplyId: (messageId, replyId) => Effect.asVoid(tryD1("admin.setBotRequestReplyId", () =>
        prepareSaveReplyIdStatement(db, messageId, replyId).run())),
      acquireLock: (token, leaseUntilMs, nowMs) => tryD1("admin.acquireLock", async () =>
        (await db.prepare("UPDATE discord_admin_lock SET token = ?, lease_until = ? WHERE id = 1 AND lease_until <= ?").bind(token, leaseUntilMs, nowMs).run()).meta.changes === 1),
      renewOfficerLock: (token, requesterId, leaseUntilMs, nowMs) => tryD1("admin.renewOfficerLock", async () =>
        (await db.prepare(`UPDATE discord_admin_lock SET lease_until = ? WHERE id = 1 AND token = ? AND lease_until > ?
      AND EXISTS (SELECT 1 FROM members WHERE id = ? AND left_at IS NULL AND rank IN ('gm', 'officer'))`).bind(leaseUntilMs, token, nowMs, requesterId).run()).meta.changes === 1),
      lockOwned: (token, nowMs) => tryD1("admin.lockOwned", async () =>
        await db.prepare("SELECT 1 FROM discord_admin_lock WHERE id = 1 AND token = ? AND lease_until > ?").bind(token, nowMs).first() !== null),
      releaseLock: token => Effect.asVoid(tryD1("admin.releaseLock", () =>
        db.prepare("UPDATE discord_admin_lock SET token = NULL, lease_until = 0 WHERE id = 1 AND token = ?").bind(token).run())),
      insertOfficerCommandRequest: input => Effect.asVoid(tryD1("admin.insertOfficerCommandRequest", () =>
        prepareInsertOfficerCommandRequestStatement(db, input).run())),
      readRequest: messageId => tryD1("admin.readRequest", () =>
        db.prepare("SELECT * FROM discord_admin_requests WHERE message_id = ?").bind(messageId).first<AdminRequestRow>()),
      readUndoOriginal: messageId => tryD1("admin.readUndoOriginal", () =>
        db.prepare("SELECT requester_id, completed_at, undo_of FROM discord_admin_requests WHERE message_id = ?").bind(messageId).first<UndoOriginalRow>()),
      readStepState: (messageId, step) => tryD1("admin.readStepState", async () =>
        (await db.prepare("SELECT state FROM discord_admin_steps WHERE message_id = ? AND step = ?").bind(messageId, step).first<{ readonly state: string }>())?.state ?? null),
      isAgentStep: (messageId, step) => tryD1("admin.isAgentStep", async () =>
        await db.prepare("SELECT 1 FROM agent_admin_calls WHERE request_id = ?1 AND first_step <= ?2 AND first_step + steps > ?2").bind(messageId, step).first() !== null),
      listDoneSteps: messageId => tryD1("admin.listDoneSteps", async () =>
        (await db.prepare("SELECT step, resource_id FROM discord_admin_steps WHERE message_id = ? AND state = 'done'").bind(messageId).all<DoneStepRow>()).results),
      listStartedSteps: messageId => tryD1("admin.listStartedSteps", async () =>
        (await db.prepare("SELECT step, state, resource_id FROM discord_admin_steps WHERE message_id = ?").bind(messageId).all<StartedStepRow>()).results),
      listStepEffects: (messageId, step) => tryD1("admin.listStepEffects", async () =>
        (await db.prepare("SELECT step, action, snapshot, done FROM discord_admin_effects WHERE message_id = ? AND step = ? ORDER BY action").bind(messageId, step).all<StepEffectSnapshotRow>()).results),
      readDoneStepResult: (messageId, step) => tryD1("admin.readDoneStepResult", () =>
        db.prepare("SELECT result FROM discord_admin_steps WHERE message_id = ? AND step = ? AND state = 'done'").bind(messageId, step).first<{ readonly result: string | null }>()),
      insertStepRunning: (messageId, step) => Effect.asVoid(tryD1("admin.insertStepRunning", () =>
        db.prepare("INSERT OR IGNORE INTO discord_admin_steps (message_id, step, state) VALUES (?, ?, 'running')").bind(messageId, step).run())),
      deleteStep: (messageId, step) => Effect.asVoid(tryD1("admin.deleteStep", () =>
        db.prepare("DELETE FROM discord_admin_steps WHERE message_id = ? AND step = ?").bind(messageId, step).run())),
      completeStep: input => {
        if (db.batch === undefined) return Effect.succeed("batch_required");
        const batch = db.batch.bind(db);

        return tryD1("admin.completeStep", async () => {
          const finished = finishedGuard(input.messageId, input.step, input.writer);
          const marker = db.prepare(`UPDATE discord_admin_steps SET state = 'done', resource_id = ? WHERE message_id = ? AND step = ? AND ${finished.sql}`).bind(input.resource, input.messageId, input.step, ...finished.binds);
          const statements = input.entry === null ? [marker] : [marker, prepareAuditEntryStatement(db, input.entry, input.now, finished)];
          const results = await batch(statements);

          return results[0]?.meta.changes === 1 ? "completed" : "not_applied";
        });
      },
      completeUndoStep: input => {
        if (db.batch === undefined) return Effect.succeed("batch_required");
        const batch = db.batch.bind(db);

        return tryD1("admin.completeUndoStep", async () => {
          const held = heldWhere(input.writer);

          const marked = await batch([
            db.prepare(`INSERT INTO discord_admin_steps (message_id, step, state, result) SELECT ?, ?, 'done', ? WHERE ${held.sql}`).bind(input.messageId, input.step, input.line, ...held.binds),
            prepareAuditEntryStatement(db, input.entry, input.now, held),
          ]);

          return marked[0]?.meta.changes === 1 ? "completed" : "not_applied";
        });
      },
      settleApplied: input => {
        if (db.batch === undefined) return Effect.succeed("batch_required");
        const batch = db.batch.bind(db);

        return tryD1("admin.settleApplied", async () => {
          const settled = settledGuard(input.messageId, "applied", input.now);

          if (input.writer === undefined) {
            const update = db.prepare(`UPDATE discord_admin_requests SET state = ${REQUEST_SETTLE_APPLIED_TARGET}, result = ?, completed_at = ? WHERE message_id = ? AND state = ${REQUEST_SETTLE_APPLIED_SOURCE}`)
              .bind(input.result, input.now, input.messageId);

            const results = await batch([update, ...input.entries.map(entry => prepareAuditEntryStatement(db, entry, input.now, settled))]);

            return results[0]?.meta.changes === 1 ? "completed" : "not_applied";
          }

          const held = heldWhere(input.writer);
          const guard: AuditGuard = { sql: `${settled.sql} AND ${held.sql}`, binds: [...settled.binds, ...held.binds] };
          const update = db.prepare(`UPDATE discord_admin_requests SET state = ${REQUEST_SETTLE_APPLIED_TARGET}, result = ?, completed_at = ? WHERE message_id = ? AND state = ${REQUEST_SETTLE_APPLIED_SOURCE} AND ${held.sql}`).bind(input.result, input.now, input.messageId, ...held.binds);
          const results = await batch([update, ...input.entries.map(entry => prepareAuditEntryStatement(db, entry, input.now, guard))]);

          return results[0]?.meta.changes === 1 ? "completed" : "not_applied";
        });
      },
      settleFailed: input => {
        if (db.batch === undefined) return Effect.succeed("batch_required");
        const batch = db.batch.bind(db);

        return tryD1("admin.settleFailed", async () => {
          const held: AuditGuard = input.writer === undefined ? { sql: "1", binds: [] } : heldWhere(input.writer);
          const settled = settledGuard(input.messageId, "failed", input.now);
          const guard: AuditGuard = { sql: `${settled.sql} AND ${held.sql}`, binds: [...settled.binds, ...held.binds] };

          const update = db.prepare(`UPDATE discord_admin_requests SET state = ${REQUEST_SETTLE_FAILED_TARGET}, result = ?, completed_at = ? WHERE message_id = ? AND state = ${REQUEST_SETTLE_FAILED_SOURCE} AND ${held.sql}`)
            .bind(input.result, input.now, input.messageId, ...held.binds);

          const entryStatements = input.entries.map(entry => prepareAuditEntryStatement(db, entry, input.now, guard));
          const failureStatements = input.markFailures ? prepareRequestFailureEffectStatements(db, input.messageId, input.now, guard) : [];
          const results = await batch([update, ...entryStatements, ...failureStatements]);

          return results[0]?.meta.changes === 1 ? "completed" : "not_applied";
        });
      },
      hasAnyUndoneEffect: messageId => tryD1("admin.hasAnyUndoneEffect", async () =>
        await db.prepare("SELECT 1 FROM discord_admin_undo_effects WHERE message_id = ? AND state = 'done' LIMIT 1").bind(messageId).first() !== null),
      listDoneEffectSnapshots: messageId => tryD1("admin.listDoneEffectSnapshots", async () =>
        (await db.prepare("SELECT snapshot FROM discord_admin_effects WHERE message_id = ? AND done = 1").bind(messageId).all<{ readonly snapshot: string }>()).results.map(row => row.snapshot)),
      jobExists: id => tryD1("admin.jobExists", async () =>
        await db.prepare("SELECT 1 FROM jobs WHERE id = ?").bind(id).first() !== null),
      setReplyJobId: (messageId, key) => Effect.asVoid(tryD1("admin.setReplyJobId", () =>
        db.prepare("UPDATE discord_admin_requests SET reply_job_id = ? WHERE message_id = ?").bind(key, messageId).run())),
      setLogJobId: (messageId, key) => Effect.asVoid(tryD1("admin.setLogJobId", () =>
        db.prepare("UPDATE discord_admin_requests SET log_job_id = ? WHERE message_id = ?").bind(key, messageId).run())),
      readFailureSteps: messageId => tryD1("admin.readFailureSteps", async () => {
        const readSteps = async (sql: string) =>
          (await db.prepare(sql).bind(messageId).all<{ readonly step: number }>()).results.map(row => row.step);

        const done = await readSteps("SELECT step FROM discord_admin_steps WHERE message_id = ? AND state = 'done'");

        const confirmed = await readSteps(`SELECT step FROM discord_admin_effects WHERE message_id = ?1 AND done = 1
    UNION SELECT step FROM discord_admin_undo_effects WHERE message_id = ?1 AND state = 'done'`);

        const unconfirmed = await readSteps(`SELECT step FROM discord_admin_effects WHERE message_id = ?1 AND done = 0
    UNION SELECT step FROM discord_admin_undo_effects WHERE message_id = ?1 AND state = 'running'`);

        return { done, confirmed, unconfirmed };
      }),
      listEndedUndoControlIds: (original, before) => tryD1("admin.listEndedUndoControlIds", async () =>
        (await db.prepare(`SELECT a.message_id FROM discord_admin_requests a WHERE a.state = ${REQUEST_SETTLE_APPLIED_TARGET} AND a.undo_of IS NULL
    AND (? IS NULL OR a.message_id = ?) AND EXISTS (SELECT 1 FROM discord_admin_effects e WHERE e.message_id = a.message_id AND e.done = 1 AND json_extract(e.snapshot, '$.kind') <> 'irreversible')
    AND (a.completed_at <= ? OR NOT EXISTS (
      SELECT 1 FROM discord_admin_effects e WHERE e.message_id = a.message_id AND e.done = 1 AND json_extract(e.snapshot, '$.kind') <> 'irreversible'
      AND NOT EXISTS (SELECT 1 FROM discord_admin_undo_effects u JOIN discord_admin_requests r ON r.message_id = u.message_id
        WHERE r.undo_of = a.message_id AND r.state = ${REQUEST_SETTLE_APPLIED_TARGET} AND u.step = e.step AND u.action = e.action AND u.state = 'done')))
    AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.id = 'discord-admin-controls:' || a.message_id AND j.state IN ('done', 'failed')) LIMIT 50`)
          .bind(original, original, before).all<{ readonly message_id: string }>()).results.map(row => row.message_id)),
      expirePendingRequests: now => Effect.asVoid(tryD1("admin.expirePendingRequests", () =>
        db.prepare(`UPDATE discord_admin_requests SET state = ${REQUEST_EXPIRE_TARGET}, result = 'Expired after 24 hours.', decided_at = ? WHERE state = ${REQUEST_EXPIRE_SOURCE} AND expires_at <= ?`).bind(now, now).run())),
      listPendingDeliveryRequests: logChannelId => tryD1("admin.listPendingDeliveryRequests", async () =>
        (await db.prepare(`SELECT * FROM discord_admin_requests WHERE state NOT IN (${REQUEST_NON_DELIVERY_SQL}) AND (reply_job_id IS NULL
    OR (? IS NOT NULL AND log_job_id IS NULL AND completed_at IS NOT NULL AND state IN (${REQUEST_SETTLED_LOG_SQL})))`).bind(logChannelId).all<AdminRequestRow>()).results),
      listLegacyAdminLogRecovery: () => tryD1("admin.listLegacyAdminLogRecovery", async () =>
        (await db.prepare(`SELECT
    l.id AS log_id,
    l.updated_at AS log_updated_at,
    p.id AS post_id,
    p.kind AS post_kind,
    p.state AS post_state,
    p.result_ref AS post_result_ref
    FROM discord_admin_requests r
    LEFT JOIN jobs l ON l.id = COALESCE(r.log_job_id, 'discord-admin-log:' || r.message_id)
    LEFT JOIN jobs p ON p.id = COALESCE(r.log_job_id, 'discord-admin-log:' || r.message_id) || ':post'
    WHERE r.state IN (${REQUEST_SETTLED_LOG_SQL})
      AND r.completed_at IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM audit_outbox a WHERE a.request_id = r.message_id)
      AND (
        (p.id IS NOT NULL AND p.kind = 'raid_command_post' AND p.state = ${JOB_FAILED_SQL} AND (p.result_ref IS NULL OR length(p.result_ref) = 0))
        OR (p.id IS NULL AND l.id IS NOT NULL AND l.state IN ('created', 'enqueued', 'running', 'posting'))
      )
    ORDER BY r.completed_at, r.message_id
    LIMIT 50`).all<LegacyAdminLogRow>()).results),
      hasAuditOutboxRow: requestId => tryD1("admin.hasAuditOutboxRow", async () =>
        await db.prepare("SELECT 1 AS present FROM audit_outbox WHERE request_id = ? LIMIT 1").bind(requestId).first() !== null),
    }));
  }
}
