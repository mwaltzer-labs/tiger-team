import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { batchRequiredError, runD1BatchWith, tryD1, type D1Failed } from "./d1.ts";
import type { PostOnceFence } from "./post-once-store.ts";

export const patchbotLeaseFence = (token: string): PostOnceFence => ({
  existsSql: "SELECT 1 FROM patchbot_state WHERE id = 1 AND lease_token = ?",
  bindings: [token],
  errorMessage: "Patchbot lost its delivery lease",
});

export const PATCH_BATCH_REQUIRED_MESSAGE = "Patchbot requires D1 batch support";

export class PatchStoreBatchRequired extends Data.TaggedError("PatchStoreBatchRequired")<{
  readonly operation: string;
  readonly reason: string;
}> {
  override get message(): string {
    return this.reason;
  }
}

export interface PatchStoreItemInput {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly content: string;
  readonly url: string;
  readonly published_at: string;
}

export interface PendingPatchStoreItem extends PatchStoreItemInput {
  readonly created_at: string;
  readonly is_legacy: number;
  readonly legacy_updated_at: string | null;
}

export interface ClaimPatchPollLeaseInput {
  readonly slot: number;
  readonly token: string;
  readonly leaseUntil: number;
  readonly due: boolean;
  readonly nowMs: number;
}

const INSERT_WOWHEAD_ITEM_SQL = `
      INSERT INTO patchbot_items (id, title, summary, content, url, published_at, state, created_at)
      SELECT ?, ?, ?, ?, ?, ?, CASE WHEN initialized_at IS NULL OR ? <= initialized_at THEN 'skipped' ELSE 'pending' END, ?
      FROM patchbot_state WHERE id = 1
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        summary = excluded.summary,
        content = excluded.content
      WHERE patchbot_items.title != excluded.title
        OR patchbot_items.summary != excluded.summary
        OR patchbot_items.content != excluded.content
    `;

const BACKFILL_WOWHEAD_ITEMS_SQL = `
      UPDATE patchbot_items SET state = 'pending'
      WHERE id IN (
        SELECT id FROM patchbot_items WHERE state = 'skipped' AND id GLOB '[0-9]*'
        ORDER BY published_at DESC, id DESC LIMIT ?
      ) AND (SELECT backfilled_at FROM patchbot_state WHERE id = 1) IS NULL
    `;

const MARK_WOWHEAD_SUCCESS_SQL = `
      UPDATE patchbot_state
      SET initialized_at = COALESCE(initialized_at, ?), backfilled_at = COALESCE(backfilled_at, ?), last_success_at = ?
      WHERE id = 1
    `;

const INSERT_SOURCE_ITEM_SQL = `
      INSERT INTO patchbot_items (id, title, summary, content, url, published_at, state, created_at)
      SELECT ?, ?, ?, ?, ?, ?, CASE WHEN initialized_at IS NULL OR substr(?, 1, 10) < substr(initialized_at, 1, 10) THEN 'skipped' ELSE 'pending' END, ?
      FROM patchbot_sources WHERE source = ?
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        summary = excluded.summary,
        content = excluded.content
      WHERE patchbot_items.title != excluded.title
        OR patchbot_items.summary != excluded.summary
        OR patchbot_items.content != excluded.content
    `;

const MARK_SOURCE_SUCCESS_SQL = "UPDATE patchbot_sources SET initialized_at = COALESCE(initialized_at, ?), last_success_at = ? WHERE source = ?";

const READ_WOWHEAD_LAST_SUCCESS_SQL = "SELECT last_success_at FROM patchbot_state WHERE id = 1";

const READ_SOURCE_LAST_SUCCESS_SQL = "SELECT last_success_at FROM patchbot_sources WHERE source = ?";

const CLAIM_POLL_LEASE_SQL = `
    UPDATE patchbot_state SET last_poll_slot = ?, lease_token = ?, lease_until = ?
    WHERE id = 1 AND (last_poll_slot < ? OR ? = 1) AND lease_until <= ?
  `;

const RENEW_POLL_LEASE_SQL = "UPDATE patchbot_state SET lease_until = ? WHERE id = 1 AND lease_token = ?";

const LIST_PENDING_ITEMS_SQL = `
      SELECT p.id, p.title, p.summary, p.content, p.url, p.published_at, p.created_at,
        CASE WHEN EXISTS (
          SELECT 1 FROM post_once_attempts AS a WHERE a.job_key = 'patchbot:' || p.id AND a.origin = 'legacy'
        ) THEN 1 ELSE 0 END AS is_legacy,
        (SELECT MAX(a.updated_at) FROM post_once_attempts AS a WHERE a.job_key = 'patchbot:' || p.id AND a.origin = 'legacy') AS legacy_updated_at
      FROM patchbot_items AS p
      WHERE p.state = 'pending'
      ORDER BY is_legacy, legacy_updated_at, p.published_at, p.id
      LIMIT ?
    `;

const DEFER_LEGACY_ATTEMPT_SQL = `
        UPDATE post_once_attempts
        SET updated_at = ?
        WHERE job_key = ? AND origin = 'legacy'
          AND EXISTS (SELECT 1 FROM patchbot_state WHERE id = 1 AND lease_token = ?)
      `;

const READ_ITEM_RESULT_REF_SQL = "SELECT result_ref FROM patchbot_items WHERE id = ?";

const MARK_ITEM_POSTED_SQL = "UPDATE patchbot_items SET result_ref = ?, state = 'posted' WHERE id = ?";

const RELEASE_POLL_LEASE_SQL = "UPDATE patchbot_state SET lease_token = NULL, lease_until = 0, last_poll_slot = CASE WHEN ? = 1 THEN ? ELSE last_poll_slot END WHERE id = 1 AND lease_token = ?";

const batchRequired = batchRequiredError(input => new PatchStoreBatchRequired(input), PATCH_BATCH_REQUIRED_MESSAGE);

export class PatchStore extends Context.Service<PatchStore, {
  readonly saveWowhead: (items: readonly PatchStoreItemInput[], backfillLimit: number, now: string) => Effect.Effect<void, D1Failed>;
  readonly saveSource: (source: string, items: readonly PatchStoreItemInput[], now: string) => Effect.Effect<void, D1Failed>;
  readonly readLastSuccess: (source: string) => Effect.Effect<string | null, D1Failed>;
  readonly claimPollLease: (input: ClaimPatchPollLeaseInput) => Effect.Effect<boolean, D1Failed>;
  readonly renewPollLease: (leaseUntil: number, token: string) => Effect.Effect<boolean, D1Failed>;
  readonly listPendingItems: (limit: number) => Effect.Effect<readonly PendingPatchStoreItem[], D1Failed>;
  readonly deferLegacyAttempt: (updatedAt: string, jobKey: string, token: string) => Effect.Effect<void, D1Failed>;
  readonly readItemResultRef: (id: string) => Effect.Effect<string | null, D1Failed>;
  readonly markItemPosted: (id: string, ref: string) => Effect.Effect<void, D1Failed>;
  readonly releasePollLease: (rewind: boolean, previousSlot: number, token: string) => Effect.Effect<void, D1Failed>;
}>()("tiger/bot/PatchStore") {
  static layer(db: D1Database): Layer.Layer<PatchStore> {
    return Layer.succeed(PatchStore, PatchStore.of({
      saveWowhead: (items, backfillLimit, now) => Effect.asVoid(runD1BatchWith(
        db,
        "patch.saveWowhead",
        batchRequired,
        () => [
          ...items.map(item => db.prepare(INSERT_WOWHEAD_ITEM_SQL)
            .bind(item.id, item.title, item.summary, item.content, item.url, item.published_at, item.published_at, now)),
          db.prepare(BACKFILL_WOWHEAD_ITEMS_SQL).bind(backfillLimit),
          db.prepare(MARK_WOWHEAD_SUCCESS_SQL).bind(now, now, now),
        ],
      )),

      saveSource: (source, items, now) => Effect.asVoid(runD1BatchWith(
        db,
        "patch.saveSource",
        batchRequired,
        () => [
          ...items.map(item => db.prepare(INSERT_SOURCE_ITEM_SQL)
            .bind(item.id, item.title, item.summary, item.content, item.url, item.published_at, item.published_at, now, source)),
          db.prepare(MARK_SOURCE_SUCCESS_SQL).bind(now, now, source),
        ],
      )),

      readLastSuccess: source => tryD1("patch.readLastSuccess", async () => {
        const row = source === "wowhead"
          ? await db.prepare(READ_WOWHEAD_LAST_SUCCESS_SQL).first<{ readonly last_success_at: string | null }>()
          : await db.prepare(READ_SOURCE_LAST_SUCCESS_SQL).bind(source).first<{ readonly last_success_at: string | null }>();

        return row?.last_success_at ?? null;
      }),

      claimPollLease: input => tryD1("patch.claimPollLease", async () => {
        const result = await db.prepare(CLAIM_POLL_LEASE_SQL)
          .bind(input.slot, input.token, input.leaseUntil, input.slot, input.due ? 1 : 0, input.nowMs).run();

        return result.meta.changes === 1;
      }),

      renewPollLease: (leaseUntil, token) => tryD1("patch.renewPollLease", async () => {
        const result = await db.prepare(RENEW_POLL_LEASE_SQL).bind(leaseUntil, token).run();

        return result.meta.changes === 1;
      }),

      listPendingItems: limit => tryD1("patch.listPendingItems", async () => {
        const rows = await db.prepare(LIST_PENDING_ITEMS_SQL).bind(limit).all<PendingPatchStoreItem>();

        return rows.results;
      }),

      deferLegacyAttempt: (updatedAt, jobKey, token) => Effect.asVoid(tryD1("patch.deferLegacyAttempt", () =>
        db.prepare(DEFER_LEGACY_ATTEMPT_SQL).bind(updatedAt, jobKey, token).run())),

      readItemResultRef: id => tryD1("patch.readItemResultRef", async () => {
        const row = await db.prepare(READ_ITEM_RESULT_REF_SQL).bind(id).first<{ readonly result_ref: string | null }>();

        return row?.result_ref ?? null;
      }),

      markItemPosted: (id, ref) => Effect.asVoid(tryD1("patch.markItemPosted", () =>
        db.prepare(MARK_ITEM_POSTED_SQL).bind(ref, id).run())),

      releasePollLease: (rewind, previousSlot, token) => Effect.asVoid(tryD1("patch.releasePollLease", () =>
        db.prepare(RELEASE_POLL_LEASE_SQL).bind(rewind ? 1 : 0, previousSlot, token).run())),
    }));
  }
}
