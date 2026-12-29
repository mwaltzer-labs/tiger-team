import { ELIGIBLE_ASSIGNMENT_SIGNUP_STATES_SQL, eligibleAssignmentSql } from "./assignment-eligibility.ts";
import { RAID_RANK_SQL } from "./raid-ranks.ts";
import type { D1Database, D1PreparedStatement, D1Result } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { storedStrings } from "./stored-strings.ts";
import { assertActor } from "./actor.ts";
import { D1Failed, tryD1 } from "./d1.ts";
import {
  JOB_COLUMNS,
  decodeJobRecord,
  prepareClaimPreparationPostStatement,
  prepareCompletePreparationPostStatement,
  prepareDiscardPreparationPostStatement,
  prepareSelectJobInsertStatement,
  prepareUpdatePreparationPostStatement,
  type Actor,
  type JobRecord,
  type RawJobRow,
} from "./jobs-store.ts";
import { CHARACTER_NAME, SIGNUP_CHARACTER_JOIN } from "./prep-draft-store.ts";
import { heldRaidVisible } from "./raid-store.ts";

export const PREPARATION_POST_JOB_KIND = "preparation_post";

const ACTIVE_DOCUMENT_RANKS = "'gm', 'officer', 'raider', 'founding', 'trial', 'reserve', 'member'";

export type PreparationOutcome =
  | "ok"
  | "not_member"
  | "not_allowed"
  | "not_found"
  | "no_raid"
  | "no_plan"
  | "not_rostered"
  | "duplicate";

export interface PreparationBrief {
  readonly raid_id: number;
  readonly channel_id: string;
  readonly message_id: string;
  readonly brief_url: string;
  readonly doc_links: readonly string[];
  readonly created_at: string;
  readonly updated_at: string;
}

export interface PreparationBoss {
  readonly raid_id: number;
  readonly boss: string;
  readonly thread_id: string | null;
  readonly message_id: string | null;
  readonly role_text: string | null;
  readonly read_at: string | null;
}

export interface PreparationAssignInput {
  readonly raidId: number;
  readonly boss: string;
  readonly memberId: string;
  readonly roleText: string;
  readonly threadId: string | null;
  readonly interactionId: string;
  readonly jobId: string;
  readonly now: string;
}

export interface PreparationAssignment extends PreparationBoss {
  readonly member_id: string;
  readonly set_by: string | null;
  readonly set_at: string | null;
}

export interface KnowledgeDocument {
  readonly id: string;
  readonly title: string;
  readonly source: string;
  readonly audience: "public" | "members" | "officers";
  readonly body_r2_key: string;
  readonly version: number;
}

export interface ClaimPreparationPostInput {
  readonly key: string;
  readonly payload: string;
  readonly now: string;
  readonly leaseMs: number;
  readonly allowFailed?: boolean;
}

export type ClaimPreparationPostResult =
  | { readonly claimed: true; readonly job: JobRecord }
  | { readonly claimed: false; readonly job: JobRecord };

export interface UpdatePreparationPostInput {
  readonly id: string;
  readonly attempt: number;
  readonly fromState: "running" | "posting";
  readonly toState: "running" | "posting";
  readonly payload: string;
  readonly now: string;
}

export interface DiscardPreparationPostInput {
  readonly id: string;
  readonly attempt: number;
}

interface CommitPreparationPostInput {
  readonly jobId: string;
  readonly attempt: number;
  readonly raidId: number;
  readonly channelId: string;
  readonly messageId: string;
  readonly now: string;
}

export interface CommitPreparationBriefInput extends CommitPreparationPostInput {
  readonly briefUrl: string;
  readonly docLinksJson: string;
}

export interface CommitPreparationBossInput extends CommitPreparationPostInput {
  readonly boss: string;
  readonly threadId: string;
}

export interface StoredBriefRow {
  readonly channel_id: string;
  readonly message_id: string;
  readonly brief_url: string;
}

export interface StoredBossRow {
  readonly thread_id: string;
  readonly message_id: string;
}

export interface StoredBossDestinationRow extends StoredBossRow {
  readonly boss: string;
}

export interface StoredPostJobRow {
  readonly job_key: string;
  readonly state: string;
  readonly payload: string;
  readonly result_ref: string | null;
  readonly has_attempt: number;
}

export type RaidLifecycleState = "active" | "cancelled" | "missing";

export interface AssignedMemberNameRow {
  readonly display_name: string;
  readonly character_name: string | null;
}

export interface AssignmentMessageRow {
  readonly channel_id: string | null;
  readonly member_id: string;
  readonly display_name: string;
  readonly role_text: string | null;
  readonly thread_id: string | null;
  readonly message_id: string | null;
}

export interface BossAssignmentLineRow {
  readonly display_name: string;
  readonly character_name: string | null;
  readonly role_text: string;
}

export interface BossMessageDestinationRow {
  readonly channel_id: string | null;
  readonly thread_id: string;
  readonly message_id: string;
}

export interface PreparationAssignmentRefreshRow {
  readonly raid_id: number;
  readonly boss: string;
  readonly revision: number;
  readonly attempts: number;
}

export interface ClaimAssignmentRefreshInput {
  readonly raidId: number;
  readonly boss: string;
  readonly expectedRevision: number;
  readonly leaseToken: string;
  readonly leaseUntil: string;
  readonly now: string;
  readonly maxAttempts: number;
}

export interface ClaimOrQueueAssignmentRefreshInput {
  readonly raidId: number;
  readonly boss: string;
  readonly leaseToken: string;
  readonly leaseUntil: string;
  readonly now: string;
}

export interface ClaimOrQueueAssignmentRefreshResult {
  readonly claimed: boolean;
  readonly revision: number;
}

export interface RecordAssignmentRefreshFailureInput {
  readonly raidId: number;
  readonly boss: string;
  readonly expectedRevision: number;
  readonly leaseToken: string;
  readonly nextAttemptAt: string;
  readonly error: string;
  readonly now: string;
  readonly exhaustAttempts?: number;
}

export class PreparationStoreError extends Data.TaggedError("PreparationStoreError")<{
  readonly operation: string;
  readonly code: "batch_required" | "missing_transaction_results" | "empty_post_key" | "invalid_post_lease" | "missing_post_claim";
  readonly reason: string;
}> {
  override get message(): string {
    return this.reason;
  }
}

interface BriefRow {
  readonly raid_id: number;
  readonly channel_id: string;
  readonly message_id: string;
  readonly brief_url: string;
  readonly doc_links: string;
  readonly created_at: string;
  readonly updated_at: string;
}

interface BossRow {
  readonly raid_id: number;
  readonly boss: string;
  readonly thread_id: string | null;
  readonly message_id: string | null;
  readonly role_text: string | null;
  readonly read_at: string | null;
}

interface AssignmentRow extends BossRow {
  readonly member_id: string;
  readonly set_by: string | null;
  readonly set_at: string | null;
}

const decodeClaimRow = Schema.decodeUnknownOption(Schema.Struct({
  revision: Schema.Number,
  lease_token: Schema.NullOr(Schema.String),
}));

function rowBrief(row: BriefRow): PreparationBrief {
  return { ...row, doc_links: storedStrings(row.doc_links) };
}

function memberExists(db: D1Database, actorId: string, ranks: string): Promise<{ readonly ok: number } | null> {
  return db.prepare(`SELECT 1 AS ok FROM members WHERE id = ? AND left_at IS NULL AND rank IN (${ranks})`).bind(actorId).first<{ readonly ok: number }>();
}

function bossExists(db: D1Database, raidId: number, boss: string): Promise<{ readonly ok: number } | null> {
  return db.prepare("SELECT 1 AS ok FROM raid_bosses WHERE raid_id = ? AND boss = ?").bind(raidId, boss).first<{ readonly ok: number }>();
}

function runStatements(
  operation: string,
  db: D1Database,
  statements: readonly D1PreparedStatement[],
): Promise<readonly D1Result[]> {
  if (db.batch === undefined) {
    return Promise.reject(new PreparationStoreError({
      operation,
      code: "batch_required",
      reason: "D1 batch is required for preparation writes",
    }));
  }

  return db.batch(statements);
}

const POST_GUARD = `
  WHERE EXISTS (SELECT 1 FROM raids WHERE id = ?)
    AND EXISTS (
      SELECT 1 FROM jobs
      WHERE id = ? AND kind = '${PREPARATION_POST_JOB_KIND}' AND state IN ('running', 'posting') AND attempt_base + attempts = ?
    )
`;

async function commitPost(db: D1Database, operation: string, input: CommitPreparationPostInput, insert: D1PreparedStatement) {
  const complete = prepareCompletePreparationPostStatement(db, {
    kind: PREPARATION_POST_JOB_KIND,
    jobId: input.jobId,
    attempt: input.attempt,
    resultRef: `${input.channelId}:${input.messageId}`,
    now: input.now,
  });

  const results = await runStatements(operation, db, [insert, complete]);

  return results[1]?.meta.changes === 1;
}

interface AddonDuty {
  readonly class: string | null;
  readonly raid_id: number;
  readonly boss: string;
  readonly role_text: string | null;
  readonly read_at: string | null;
}

export class PreparationStore extends Context.Service<PreparationStore, {
  readonly addonDuties: (member: string, now: string) => Effect.Effect<readonly AddonDuty[], D1Failed>;
  readonly canPrepare: (actor: Actor) => Effect.Effect<boolean, D1Failed>;
  readonly getBrief: (actor: Actor, raidId: number) => Effect.Effect<PreparationBrief | null, D1Failed>;
  readonly getBoss: (actor: Actor, raidId: number, boss: string, viewer?: string) => Effect.Effect<PreparationBoss | null, D1Failed>;
  readonly findBossForThread: (actor: Actor, threadId: string) => Effect.Effect<{ readonly raid_id: number; readonly boss: string; readonly thread_id: string } | null, D1Failed>;
  readonly findOwnBoss: (actor: Actor, boss: string, now: string, viewer?: string) => Effect.Effect<{ readonly raid_id: number; readonly boss: string; readonly thread_id: string | null } | null, D1Failed>;
  readonly listAssignments: (actor: Actor, raidId: number, boss: string) => Effect.Effect<readonly PreparationAssignment[], D1Failed>;
  readonly assign: (actor: Actor, input: PreparationAssignInput) => Effect.Effect<PreparationOutcome, D1Failed>;
  readonly markReady: (actor: Actor, raidId: number, boss: string, now: string, viewer?: string) => Effect.Effect<PreparationOutcome, D1Failed>;
  readonly listKnowledgeDocuments: (actor: Actor) => Effect.Effect<readonly KnowledgeDocument[], D1Failed>;
  readonly claimPost: (actor: Actor, input: ClaimPreparationPostInput) => Effect.Effect<ClaimPreparationPostResult, D1Failed>;
  readonly updatePostState: (actor: Actor, input: UpdatePreparationPostInput) => Effect.Effect<JobRecord | null, D1Failed>;
  readonly discardPost: (actor: Actor, input: DiscardPreparationPostInput) => Effect.Effect<boolean, D1Failed>;
  readonly commitBriefPost: (actor: Actor, input: CommitPreparationBriefInput) => Effect.Effect<boolean, D1Failed>;
  readonly commitBossPost: (actor: Actor, input: CommitPreparationBossInput) => Effect.Effect<boolean, D1Failed>;
  readonly purgeExpired: (now: string) => Effect.Effect<void, D1Failed>;
  readonly readStoredBrief: (raidId: number) => Effect.Effect<StoredBriefRow | null, D1Failed>;
  readonly readStoredBoss: (raidId: number, boss: string) => Effect.Effect<StoredBossRow | null, D1Failed>;
  readonly readRaidLifecycle: (raidId: number) => Effect.Effect<RaidLifecycleState, D1Failed>;
  readonly listPostJobsForRaid: (briefKey: string, bossPrefix: string) => Effect.Effect<readonly StoredPostJobRow[], D1Failed>;
  readonly listStoredBosses: (raidId: number) => Effect.Effect<readonly StoredBossDestinationRow[], D1Failed>;
  readonly isOfficer: (actorId: string) => Effect.Effect<boolean, D1Failed>;
  readonly readAssignedMemberName: (raidId: number, memberId: string) => Effect.Effect<AssignedMemberNameRow | null, D1Failed>;
  readonly readAssignmentMessage: (raidId: number, boss: string, memberId: string) => Effect.Effect<AssignmentMessageRow | null, D1Failed>;
  readonly readBossMessageDestination: (raidId: number, boss: string) => Effect.Effect<BossMessageDestinationRow | null, D1Failed>;
  readonly listBossAssignmentMessages: (raidId: number, boss: string) => Effect.Effect<readonly BossAssignmentLineRow[], D1Failed>;
  readonly listDueAssignmentRefreshes: (now: string, limit: number, maxAttempts: number) => Effect.Effect<readonly PreparationAssignmentRefreshRow[], D1Failed>;
  readonly claimAssignmentRefresh: (input: ClaimAssignmentRefreshInput) => Effect.Effect<boolean, D1Failed>;
  readonly claimOrQueueAssignmentRefresh: (input: ClaimOrQueueAssignmentRefreshInput) => Effect.Effect<ClaimOrQueueAssignmentRefreshResult, D1Failed>;
  readonly completeAssignmentRefresh: (raidId: number, boss: string, expectedRevision: number, leaseToken: string, now?: string) => Effect.Effect<boolean, D1Failed>;
  readonly recordAssignmentRefreshFailure: (input: RecordAssignmentRefreshFailureInput) => Effect.Effect<boolean, D1Failed>;
}>()("tiger/bot/PreparationStore") {
  static layer(db: D1Database): Layer.Layer<PreparationStore> {
    return Layer.succeed(PreparationStore, PreparationStore.of({
      addonDuties: (member, now) => tryD1("preparation.addonDuties", async () =>
        (await db.prepare(`SELECT a.raid_id, a.boss, a.role_text, a.read_at, c.class FROM assignments a
          JOIN signups s ON s.raid_id = a.raid_id AND s.member_id = a.member_id
          LEFT JOIN characters c ON c.member_id = a.member_id AND c.archived_at IS NULL
            AND (c.id = s.character_id OR (s.character_id IS NULL AND c.is_main = 1))
          JOIN raids r ON r.id = a.raid_id AND r.status <> 'cancelled' AND ${heldRaidVisible("r.held_until")}
          WHERE a.member_id = ? AND r.ends_at >= ? AND ${eligibleAssignmentSql("a")}
          ORDER BY r.starts_at, a.raid_id, a.boss`).bind(member, member, now).all<AddonDuty>()).results),
      canPrepare: actor => tryD1("preparation.canPrepare", async () => {
        assertActor(actor);

        return (await memberExists(db, actor.member_id, RAID_RANK_SQL)) !== null;
      }),

      findBossForThread: (actor, threadId) => tryD1("preparation.findBossForThread", async () => {
        assertActor(actor);

        if ((await memberExists(db, actor.member_id, RAID_RANK_SQL)) === null) return null;

        return db.prepare(`
        SELECT pt.raid_id, pt.boss, pt.thread_id
        FROM prep_boss_threads AS pt
        JOIN raids AS r ON r.id = pt.raid_id AND r.status <> 'cancelled'
        WHERE pt.thread_id = ?
        ORDER BY r.starts_at DESC, pt.raid_id DESC
        LIMIT 1
      `).bind(threadId).first<{ readonly raid_id: number; readonly boss: string; readonly thread_id: string }>();
      }),

      findOwnBoss: (actor, boss, now, viewer = "") => tryD1("preparation.findOwnBoss", async () => {
        assertActor(actor);

        if ((await memberExists(db, actor.member_id, RAID_RANK_SQL)) === null) return null;

        return db.prepare(`
        SELECT a.raid_id, a.boss, COALESCE(pt.thread_id, a.thread_id) AS thread_id
        FROM assignments AS a
        JOIN raids AS r ON r.id = a.raid_id AND r.status <> 'cancelled' AND ${heldRaidVisible("r.held_until")}
        LEFT JOIN prep_boss_threads AS pt ON pt.raid_id = a.raid_id AND pt.boss = a.boss
        WHERE a.member_id = ? AND a.boss = ? AND r.ends_at >= ?
          AND ${eligibleAssignmentSql("a")}
        ORDER BY r.starts_at ASC, a.raid_id ASC
        LIMIT 1
      `).bind(viewer, actor.member_id, boss, now).first<{ readonly raid_id: number; readonly boss: string; readonly thread_id: string | null }>();
      }),

      getBrief: (actor, raidId) => tryD1("preparation.getBrief", async () => {
        assertActor(actor);

        if ((await memberExists(db, actor.member_id, RAID_RANK_SQL)) === null) return null;

        const row = await db.prepare(`
        SELECT raid_id, channel_id, message_id, brief_url, doc_links, created_at, updated_at
        FROM prep_briefs
        WHERE raid_id = ?
          AND EXISTS (SELECT 1 FROM raids WHERE id = prep_briefs.raid_id AND status <> 'cancelled')
      `).bind(raidId).first<BriefRow>();

        return row === null ? null : rowBrief(row);
      }),

      getBoss: (actor, raidId, boss, viewer = "") => tryD1("preparation.getBoss", async () => {
        assertActor(actor);

        if ((await memberExists(db, actor.member_id, RAID_RANK_SQL)) === null) return null;

        return db.prepare(`
        SELECT rb.raid_id, rb.boss,
               COALESCE(pt.thread_id, a.thread_id) AS thread_id,
               pt.message_id, a.role_text, a.read_at
        FROM raid_bosses AS rb
        LEFT JOIN prep_boss_threads AS pt ON pt.raid_id = rb.raid_id AND pt.boss = rb.boss
        LEFT JOIN assignments AS a
          ON a.raid_id = rb.raid_id
         AND a.boss = rb.boss
         AND a.member_id = ?
         AND ${eligibleAssignmentSql("a")}
        JOIN raids AS r ON r.id = rb.raid_id AND r.status <> 'cancelled' AND ${heldRaidVisible("r.held_until")}
        WHERE rb.raid_id = ? AND rb.boss = ?
      `).bind(actor.member_id, viewer, raidId, boss).first<BossRow>();
      }),

      listAssignments: (actor, raidId, boss) => tryD1("preparation.listAssignments", async () => {
        assertActor(actor);

        if ((await memberExists(db, actor.member_id, RAID_RANK_SQL)) === null) return [];

        const rows = await db.prepare(`
        SELECT a.raid_id, a.boss, a.member_id, a.thread_id, a.role_text, a.read_at, a.set_by, a.set_at
        FROM assignments AS a
        WHERE a.raid_id = ? AND a.boss = ?
          AND ${eligibleAssignmentSql("a")}
        ORDER BY a.member_id
      `).bind(raidId, boss).all<AssignmentRow>();

        return rows.results.map(row => ({ ...row, message_id: null }));
      }),

      assign: (actor, input) => tryD1("preparation.assign", async () => {
        assertActor(actor);

        if (input.boss.trim() === "" || input.roleText.trim() === "" || input.interactionId.length === 0 || input.jobId.length === 0) return "not_found";

        if (input.roleText.length > 500) return "not_found";

        const existing = await db.prepare("SELECT 1 AS ok FROM preparation_assignment_actions WHERE actor_id = ? AND (interaction_id = ? OR job_id = ?)").bind(actor.member_id, input.interactionId, input.jobId).first<{ readonly ok: number }>();

        if (existing !== null) return "duplicate";

        const actionStatement = db.prepare(`
        INSERT INTO preparation_assignment_actions (interaction_id, actor_id, raid_id, boss, member_id, role_text, thread_id, job_id, created_at)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE EXISTS (
          SELECT 1 FROM members
          WHERE id = ? AND left_at IS NULL
            AND (rank = 'gm' OR (rank = 'officer' AND json_valid(duties) = 1
              AND EXISTS (SELECT 1 FROM json_each(duties) WHERE value = 'raid_lead')))
        )
        AND EXISTS (SELECT 1 FROM raids WHERE id = ? AND status <> 'cancelled')
        AND EXISTS (SELECT 1 FROM raid_bosses WHERE raid_id = ? AND boss = ?)
        AND EXISTS (SELECT 1 FROM members WHERE id = ? AND left_at IS NULL AND rank IN (${RAID_RANK_SQL}))
        AND EXISTS (SELECT 1 FROM signups WHERE raid_id = ? AND member_id = ? AND state IN (${ELIGIBLE_ASSIGNMENT_SIGNUP_STATES_SQL}))
        ON CONFLICT(interaction_id) DO NOTHING
      `).bind(
          input.interactionId, actor.member_id, input.raidId, input.boss, input.memberId, input.roleText.trim(), input.threadId, input.jobId, input.now,
          actor.member_id, input.raidId, input.raidId, input.boss, input.memberId, input.raidId, input.memberId,
        );

        const jobStatement = prepareSelectJobInsertStatement(db, {
          ignore: false,
          id: input.jobId,
          jobKey: `preparation:assignment:${input.jobId}`,
          kind: "preparation_assignment",
          payload: JSON.stringify({ raid_id: input.raidId, boss: input.boss, member_id: input.memberId }),
          now: input.now,
          whereSql: "EXISTS (SELECT 1 FROM preparation_assignment_actions WHERE interaction_id = ? AND actor_id = ? AND job_id = ?)",
          whereValues: [input.interactionId, actor.member_id, input.jobId],
        });

        const assignmentStatement = db.prepare(`
        INSERT INTO assignments (raid_id, boss, member_id, role_text, thread_id, set_by, set_at)
        SELECT ?, ?, ?, ?, ?, ?, ?
        WHERE EXISTS (
          SELECT 1 FROM preparation_assignment_actions
          WHERE interaction_id = ? AND actor_id = ? AND job_id = ?
        )
        ON CONFLICT(raid_id, boss, member_id) DO UPDATE SET
          read_at = CASE WHEN assignments.role_text = excluded.role_text THEN assignments.read_at END,
          role_text = excluded.role_text,
          thread_id = COALESCE(excluded.thread_id, assignments.thread_id),
          set_by = excluded.set_by,
          set_at = excluded.set_at
      `).bind(
          input.raidId, input.boss, input.memberId, input.roleText.trim(), input.threadId, actor.member_id, input.now,
          input.interactionId, actor.member_id, input.jobId,
        );

        const results = await runStatements("preparation.assign", db, [actionStatement, jobStatement, assignmentStatement]);

        const actionResult = results[0];
        const jobResult = results[1];
        const assignmentResult = results[2];

        if (jobResult === undefined || actionResult === undefined || assignmentResult === undefined) {
          return Promise.reject(new PreparationStoreError({
            operation: "preparation.assign",
            code: "missing_transaction_results",
            reason: "Assignment transaction did not return results",
          }));
        }

        if (jobResult.meta.changes === 1 && actionResult.meta.changes === 1 && assignmentResult.meta.changes === 1) return "ok";

        const mayAssign = await db.prepare(`
        SELECT 1 AS ok FROM members
        WHERE id = ? AND left_at IS NULL
          AND (rank = 'gm' OR (rank = 'officer' AND json_valid(duties) = 1
            AND EXISTS (SELECT 1 FROM json_each(duties) WHERE value = 'raid_lead')))
      `).bind(actor.member_id).first<{ readonly ok: number }>();

        if (mayAssign === null) return "not_allowed";

        if ((await db.prepare("SELECT 1 AS ok FROM raids WHERE id = ? AND status <> 'cancelled'").bind(input.raidId).first<{ readonly ok: number }>()) === null) return "no_raid";

        if ((await bossExists(db, input.raidId, input.boss)) === null) return "not_found";

        if ((await db.prepare(`SELECT 1 AS ok FROM members WHERE id = ? AND left_at IS NULL AND rank IN (${RAID_RANK_SQL})`).bind(input.memberId).first<{ readonly ok: number }>()) === null) return "not_member";

        return "not_rostered";
      }),

      markReady: (actor, raidId, boss, now, viewer = "") => tryD1("preparation.markReady", async () => {
        assertActor(actor);

        const result = await db.prepare(`
        UPDATE assignments
        SET read_at = ?
        WHERE raid_id = ? AND boss = ? AND member_id = ?
          AND read_at IS NULL
          AND EXISTS (
            SELECT 1 FROM raids AS r
            WHERE r.id = assignments.raid_id AND r.status <> 'cancelled' AND ${heldRaidVisible("r.held_until")}
          )
          AND ${eligibleAssignmentSql("assignments")}
      `).bind(now, raidId, boss, actor.member_id, viewer).run();

        if (result.meta.changes === 1) return "ok";

        if ((await memberExists(db, actor.member_id, RAID_RANK_SQL)) === null) return "not_member";

        if ((await db.prepare(`SELECT 1 AS ok FROM raids WHERE id = ? AND status <> 'cancelled' AND ${heldRaidVisible()}`).bind(raidId, viewer).first<{ readonly ok: number }>()) === null) return "no_raid";

        if ((await bossExists(db, raidId, boss)) === null) return "not_found";

        const existing = await db.prepare(`
        SELECT a.read_at FROM assignments AS a
        WHERE a.raid_id = ? AND a.boss = ? AND a.member_id = ?
          AND ${eligibleAssignmentSql("a")}
      `).bind(raidId, boss, actor.member_id).first<{ readonly read_at: string | null }>();

        if (existing !== null && existing.read_at !== null) return "duplicate";

        return "no_plan";
      }),

      listKnowledgeDocuments: actor => tryD1("preparation.listKnowledgeDocuments", async () => {
        assertActor(actor);

        if ((await memberExists(db, actor.member_id, ACTIVE_DOCUMENT_RANKS)) === null) return [];

        const rows = await db.prepare(`
        SELECT id, title, source, audience, body_r2_key, version
        FROM kb_docs
        WHERE audience = 'public'
           OR audience = 'members'
           OR (audience = 'officers' AND EXISTS (
             SELECT 1 FROM members WHERE id = ? AND left_at IS NULL AND rank IN ('gm', 'officer')
           ))
        ORDER BY title, id
      `).bind(actor.member_id).all<Omit<KnowledgeDocument, "audience"> & { readonly audience: string }>();

        const documents: KnowledgeDocument[] = [];

        for (const row of rows.results) {
          if (row.audience !== "public" && row.audience !== "members" && row.audience !== "officers") continue;
          documents.push({ ...row, audience: row.audience });
        }

        return documents;
      }),

      claimPost: (actor, input) => tryD1("preparation.claimPost", async () => {
        assertActor(actor);

        if (input.key.length === 0) {
          return Promise.reject(new PreparationStoreError({
            operation: "preparation.claimPost",
            code: "empty_post_key",
            reason: "Preparation post key must not be empty",
          }));
        }

        if (!Number.isFinite(input.leaseMs) || input.leaseMs <= 0) {
          return Promise.reject(new PreparationStoreError({
            operation: "preparation.claimPost",
            code: "invalid_post_lease",
            reason: "Preparation post lease must be positive",
          }));
        }

        const allowFailed = input.allowFailed === true ? 1 : 0;

        const claimed = await prepareClaimPreparationPostStatement(db, {
          kind: PREPARATION_POST_JOB_KIND,
          key: input.key,
          payload: input.payload,
          now: input.now,
          leaseMs: input.leaseMs,
          allowFailed,
        }).first<RawJobRow>();

        if (claimed !== null) return { claimed: true, job: decodeJobRecord(claimed) };

        const existing = await db.prepare(`SELECT ${JOB_COLUMNS} FROM jobs WHERE job_key = ?`).bind(input.key).first<RawJobRow>();

        if (existing === null) {
          return Promise.reject(new PreparationStoreError({
            operation: "preparation.claimPost",
            code: "missing_post_claim",
            reason: "Preparation post claim did not return a row",
          }));
        }

        return { claimed: false, job: decodeJobRecord(existing) };
      }),

      updatePostState: (actor, input) => tryD1("preparation.updatePostState", async () => {
        assertActor(actor);

        const updated = await prepareUpdatePreparationPostStatement(db, {
          kind: PREPARATION_POST_JOB_KIND,
          id: input.id,
          attempt: input.attempt,
          fromState: input.fromState,
          toState: input.toState,
          payload: input.payload,
          now: input.now,
        }).first<RawJobRow>();

        return updated === null ? null : decodeJobRecord(updated);
      }),

      discardPost: (actor, input) => tryD1("preparation.discardPost", async () => {
        assertActor(actor);

        const result = await prepareDiscardPreparationPostStatement(db, {
          kind: PREPARATION_POST_JOB_KIND,
          id: input.id,
          attempt: input.attempt,
        }).run();

        return result.meta.changes === 1;
      }),

      commitBriefPost: (actor, input) => tryD1("preparation.commitBriefPost", () => {
        assertActor(actor);

        const insertStatement = db.prepare(`
        INSERT OR IGNORE INTO prep_briefs (raid_id, channel_id, message_id, brief_url, doc_links, created_at, updated_at)
        SELECT ?, ?, ?, ?, ?, ?, ?
        ${POST_GUARD}
      `).bind(
          input.raidId, input.channelId, input.messageId, input.briefUrl, input.docLinksJson, input.now, input.now,
          input.raidId, input.jobId, input.attempt,
        );

        return commitPost(db, "preparation.commitBriefPost", input, insertStatement);
      }),

      commitBossPost: (actor, input) => tryD1("preparation.commitBossPost", () => {
        assertActor(actor);

        const insertStatement = db.prepare(`
        INSERT OR IGNORE INTO prep_boss_threads (raid_id, boss, thread_id, message_id, created_at, updated_at)
        SELECT ?, ?, ?, ?, ?, ?
        ${POST_GUARD}
      `).bind(
          input.raidId, input.boss, input.threadId, input.messageId, input.now, input.now,
          input.raidId, input.jobId, input.attempt,
        );

        return commitPost(db, "preparation.commitBossPost", input, insertStatement);
      }),

      purgeExpired: now => tryD1("preparation.purgeExpired", async () => {
        await db.prepare("DELETE FROM notes WHERE expires_at <= ?").bind(now).run();
        await db.prepare("DELETE FROM preparation_actions WHERE expires_at <= ?").bind(now).run();
      }),

      readStoredBrief: raidId => tryD1("preparation.readStoredBrief", () => (
        db.prepare("SELECT channel_id, message_id, brief_url FROM prep_briefs WHERE raid_id = ?").bind(raidId).first<StoredBriefRow>()
      )),

      readStoredBoss: (raidId, boss) => tryD1("preparation.readStoredBoss", () => (
        db.prepare("SELECT thread_id, message_id FROM prep_boss_threads WHERE raid_id = ? AND boss = ?").bind(raidId, boss).first<StoredBossRow>()
      )),

      readRaidLifecycle: raidId => tryD1("preparation.readRaidLifecycle", async () => {
        const row = await db.prepare("SELECT status FROM raids WHERE id = ?").bind(raidId).first<{ readonly status: string }>();

        if (row === null) return "missing";

        return row.status === "cancelled" ? "cancelled" : "active";
      }),

      listPostJobsForRaid: (briefKey, bossPrefix) => tryD1("preparation.listPostJobsForRaid", async () => (
        (await db.prepare(`
    SELECT job_key, state, payload, result_ref,
           EXISTS (SELECT 1 FROM post_once_attempts WHERE job_key = jobs.job_key AND origin = 'attempt') AS has_attempt
    FROM jobs
    WHERE kind = '${PREPARATION_POST_JOB_KIND}'
      AND (job_key = ? OR substr(job_key, 1, ?) = ?)
    ORDER BY job_key
  `).bind(briefKey, bossPrefix.length, bossPrefix).all<StoredPostJobRow>()).results
      )),

      listStoredBosses: raidId => tryD1("preparation.listStoredBosses", async () => (
        (await db.prepare("SELECT boss, thread_id, message_id FROM prep_boss_threads WHERE raid_id = ? ORDER BY boss")
          .bind(raidId)
          .all<StoredBossDestinationRow>()).results
      )),

      isOfficer: actorId => tryD1("preparation.isOfficer", async () => (
        await db.prepare("SELECT 1 AS ok FROM members WHERE id = ? AND left_at IS NULL AND (rank = 'gm' OR rank = 'officer')").bind(actorId).first<{ readonly ok: number }>() !== null
      )),

      readAssignedMemberName: (raidId, memberId) => tryD1("preparation.readAssignedMemberName", () => (
        db.prepare(`SELECT m.display_name, ${CHARACTER_NAME} AS character_name FROM members AS m
    LEFT JOIN signups AS s ON s.raid_id = ? AND s.member_id = m.id ${SIGNUP_CHARACTER_JOIN}
    WHERE m.id = ?`).bind(raidId, memberId).first<AssignedMemberNameRow>()
      )),

      readAssignmentMessage: (raidId, boss, memberId) => tryD1("preparation.readAssignmentMessage", () => (
        db.prepare(`
    SELECT a.member_id, m.display_name, a.role_text, COALESCE(pt.thread_id, a.thread_id) AS thread_id,
           pt.message_id, brief.channel_id
    FROM assignments AS a
    JOIN members AS m ON m.id = a.member_id
    LEFT JOIN prep_briefs AS brief ON brief.raid_id = a.raid_id
    LEFT JOIN prep_boss_threads AS pt ON pt.raid_id = a.raid_id AND pt.boss = a.boss
    WHERE a.raid_id = ? AND a.boss = ? AND a.member_id = ?
      AND ${eligibleAssignmentSql("a", { requireDutyText: true })}
  `).bind(raidId, boss, memberId).first<AssignmentMessageRow>()
      )),

      readBossMessageDestination: (raidId, boss) => tryD1("preparation.readBossMessageDestination", () => (
        db.prepare(`
    SELECT brief.channel_id, pt.thread_id, pt.message_id
    FROM prep_boss_threads AS pt
    JOIN raids AS r ON r.id = pt.raid_id AND r.status <> 'cancelled'
    LEFT JOIN prep_briefs AS brief ON brief.raid_id = pt.raid_id
    WHERE pt.raid_id = ? AND pt.boss = ?
  `).bind(raidId, boss).first<BossMessageDestinationRow>()
      )),

      listBossAssignmentMessages: (raidId, boss) => tryD1("preparation.listBossAssignmentMessages", async () => (
        (await db.prepare(`
    SELECT m.display_name,
           COALESCE(
             (
               SELECT c.first_name || ' ' || c.last_name
               FROM characters AS c
               WHERE c.id = s.character_id AND c.member_id = m.id AND c.archived_at IS NULL
               LIMIT 1
             ),
             (
               SELECT c.first_name || ' ' || c.last_name
               FROM characters AS c
               WHERE c.member_id = m.id AND c.is_main = 1 AND c.archived_at IS NULL
               ORDER BY c.id ASC
               LIMIT 1
             )
           ) AS character_name,
           a.role_text
    FROM assignments AS a
    JOIN members AS m ON m.id = a.member_id
    JOIN signups AS s ON s.raid_id = a.raid_id AND s.member_id = a.member_id
    WHERE a.raid_id = ? AND a.boss = ?
      AND ${eligibleAssignmentSql("a", { requireDutyText: true })}
    ORDER BY m.display_name, m.id
  `).bind(raidId, boss).all<BossAssignmentLineRow>()).results
      )),

      listDueAssignmentRefreshes: (now, limit, maxAttempts) => tryD1("preparation.listDueAssignmentRefreshes", async () => (
        (await db.prepare(`
    SELECT raid_id, boss, revision, attempts
    FROM preparation_assignment_refreshes
    WHERE attempts < ?
      AND (next_attempt_at IS NULL OR julianday(next_attempt_at) <= julianday(?))
      AND (lease_until IS NULL OR julianday(lease_until) <= julianday(?))
    ORDER BY COALESCE(next_attempt_at, updated_at) ASC, raid_id ASC, boss ASC
    LIMIT ?
  `).bind(maxAttempts, now, now, limit).all<PreparationAssignmentRefreshRow>()).results
      )),

      claimAssignmentRefresh: input => tryD1("preparation.claimAssignmentRefresh", async () => (
        (await db.prepare(`
    UPDATE preparation_assignment_refreshes
    SET lease_token = ?, lease_until = ?
    WHERE raid_id = ? AND boss = ? AND revision = ?
      AND attempts < ?
      AND (next_attempt_at IS NULL OR julianday(next_attempt_at) <= julianday(?))
      AND (lease_until IS NULL OR julianday(lease_until) <= julianday(?))
  `).bind(input.leaseToken, input.leaseUntil, input.raidId, input.boss, input.expectedRevision, input.maxAttempts, input.now, input.now).run()).meta.changes === 1
      )),

      claimOrQueueAssignmentRefresh: input => tryD1("preparation.claimOrQueueAssignmentRefresh", async () => {
        const results = await runStatements("preparation.claimOrQueueAssignmentRefresh", db, [
          db.prepare(`
      INSERT INTO preparation_assignment_refreshes (
        raid_id, boss, revision, attempts, next_attempt_at, last_error, updated_at, lease_token, lease_until
      )
      VALUES (?, ?, 1, 0, NULL, NULL, ?, ?, ?)
      ON CONFLICT(raid_id, boss) DO UPDATE SET
        revision = revision + 1,
        attempts = 0,
        next_attempt_at = NULL,
        last_error = NULL,
        updated_at = excluded.updated_at,
        lease_token = CASE
          WHEN lease_until IS NULL OR julianday(lease_until) <= julianday(excluded.updated_at) THEN excluded.lease_token
          ELSE lease_token
        END,
        lease_until = CASE
          WHEN lease_until IS NULL OR julianday(lease_until) <= julianday(excluded.updated_at) THEN excluded.lease_until
          ELSE lease_until
        END
    `).bind(input.raidId, input.boss, input.now, input.leaseToken, input.leaseUntil),
          db.prepare(`
      SELECT revision, lease_token
      FROM preparation_assignment_refreshes
      WHERE raid_id = ? AND boss = ?
    `).bind(input.raidId, input.boss),
        ]);

        const rows = results[1]?.results;
        const first = Array.isArray(rows) ? rows[0] : undefined;
        const decoded = decodeClaimRow(first);
        const revision = Option.isSome(decoded) ? decoded.value.revision : 1;
        const leaseToken = Option.isSome(decoded) ? decoded.value.lease_token : null;

        return { claimed: leaseToken === input.leaseToken, revision };
      }),

      completeAssignmentRefresh: (raidId, boss, expectedRevision, leaseToken, now = new Date().toISOString()) => tryD1("preparation.completeAssignmentRefresh", async () => {
        const results = await runStatements("preparation.completeAssignmentRefresh", db, [
          db.prepare(`
      DELETE FROM preparation_assignment_refreshes
      WHERE raid_id = ? AND boss = ? AND revision = ? AND lease_token = ?
    `).bind(raidId, boss, expectedRevision, leaseToken),
          db.prepare(`
      UPDATE preparation_assignment_refreshes
      SET lease_token = NULL, lease_until = NULL
      WHERE raid_id = ? AND boss = ? AND lease_token = ?
    `).bind(raidId, boss, leaseToken),
        ]);

        const deleted = results[0]?.meta.changes === 1;
        const released = results[1]?.meta.changes === 1;

        if (!deleted && !released) {
          await db.prepare(`
      INSERT INTO preparation_assignment_refreshes (
        raid_id, boss, revision, attempts, next_attempt_at, last_error, updated_at, lease_token, lease_until
      )
      VALUES (?, ?, 1, 0, NULL, NULL, ?, NULL, NULL)
      ON CONFLICT(raid_id, boss) DO UPDATE SET
        revision = revision + 1,
        attempts = 0,
        next_attempt_at = NULL,
        last_error = NULL,
        updated_at = excluded.updated_at
    `).bind(raidId, boss, now).run();
        }

        return deleted;
      }),

      recordAssignmentRefreshFailure: input => tryD1("preparation.recordAssignmentRefreshFailure", async () => {
        const update = input.exhaustAttempts === undefined
          ? db.prepare(`
      UPDATE preparation_assignment_refreshes
      SET attempts = attempts + 1,
          next_attempt_at = ?,
          last_error = ?,
          updated_at = ?,
          lease_token = NULL,
          lease_until = NULL
      WHERE raid_id = ? AND boss = ? AND revision = ? AND lease_token = ?
    `).bind(input.nextAttemptAt, input.error, input.now, input.raidId, input.boss, input.expectedRevision, input.leaseToken)
          : db.prepare(`
      UPDATE preparation_assignment_refreshes
      SET attempts = ?,
          next_attempt_at = ?,
          last_error = ?,
          updated_at = ?,
          lease_token = NULL,
          lease_until = NULL
      WHERE raid_id = ? AND boss = ? AND revision = ? AND lease_token = ?
    `).bind(input.exhaustAttempts, input.nextAttemptAt, input.error, input.now, input.raidId, input.boss, input.expectedRevision, input.leaseToken);

        const results = await runStatements("preparation.recordAssignmentRefreshFailure", db, [
          update,
          db.prepare(`
      UPDATE preparation_assignment_refreshes
      SET lease_token = NULL, lease_until = NULL
      WHERE raid_id = ? AND boss = ? AND lease_token = ?
    `).bind(input.raidId, input.boss, input.leaseToken),
        ]);

        return results[0]?.meta.changes === 1;
      }),
    }));
  }
}

export const withPrep = <A>(
  run: (store: typeof PreparationStore.Service) => Effect.Effect<A, D1Failed>,
): Effect.Effect<A, D1Failed, PreparationStore> =>
  Effect.flatMap(PreparationStore, run).pipe(
    Effect.mapError(error => error.cause instanceof PreparationStoreError
      ? new D1Failed({ operation: error.operation, cause: new Error(error.cause.reason) })
      : error),
  );
