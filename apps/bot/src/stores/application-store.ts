import { addMinutes } from "./iso-millis.ts";
import type { D1Database, D1PreparedStatement, D1Result, D1Value } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";
import { MAX_JOB_ATTEMPTS } from "@tiger/core/lifecycle/job";
import {
  answersSchema,
  assistantSummarySchema,
  acceptanceSchema,
  type Acceptance,
  storedAcceptanceSchema,
  type StoredAcceptance,
  humanScoresSchema,
  type Answers,
  type AssistantSummary,
  type HumanScores,
} from "@tiger/core/application";
import { tryD1, type D1Failed } from "./d1.ts";
import {
  prepareApplicationAnswerNotifyJobStatement,
  prepareApplicationConditionalJobStatement,
  prepareApplicationCreatedJobStatement,
  prepareApplicationRefreshCardJobStatement,
  prepareDeleteApplicationJobsStatement,
  type Actor,
  type OwnApplicationStatus,
} from "./jobs-store.ts";
import { classSpecs, specRole } from "@tiger/core/character-classes";

export class ApplicationStoreError extends Data.TaggedError("ApplicationStoreError")<{
  readonly message: string;
}> {}

export interface OAuthRevision {
  readonly revision: number;
}

export interface SubmitApplicationResult {
  readonly application: ApplicationRecord;
  readonly duplicate: boolean;
  readonly jobId: string | null;
}

export interface SaveApplicantAnswerInput {
  readonly id: number;
  readonly questionIds: readonly number[];
  readonly answer: string;
  readonly now: string;
}

export interface DiscordPostRef {
  readonly kind: string;
  readonly ref: string;
}

export interface ApplicationService {
  readonly getOwnApplicationStatus: (actor: Actor) => Effect.Effect<OwnApplicationStatus | null, D1Failed>;
  readonly readApplicantThreadId: (discordUserId: string) => Effect.Effect<string | null, D1Failed>;
  readonly createDraft: (actor: Actor, input: CreateDraftInput) => Effect.Effect<ApplicationDraft, D1Failed>;
  readonly getDraft: (actor: Actor, input: DraftTokenInput & AtTimeInput) => Effect.Effect<ApplicationDraft | null, D1Failed>;
  readonly saveDraft: (actor: Actor, input: SaveDraftInput) => Effect.Effect<ApplicationDraft | null, D1Failed>;
  readonly deleteDraft: (actor: Actor, input: DraftTokenInput) => Effect.Effect<void, D1Failed>;
  readonly beginOAuth: (actor: Actor, input: BeginOAuthInput) => Effect.Effect<boolean, D1Failed>;
  readonly consumeOAuth: (actor: Actor, input: ConsumeOAuthInput) => Effect.Effect<OAuthRevision | null, D1Failed>;
  readonly submitApplication: (actor: Actor, input: SubmitApplicationInput) => Effect.Effect<SubmitApplicationResult | null, D1Failed>;
  readonly consumeReceipt: (actor: Actor, input: ConsumeReceiptInput) => Effect.Effect<ApplicationRecord | null, D1Failed>;
  readonly saveApplicantAnswer: (actor: Actor, input: SaveApplicantAnswerInput) => Effect.Effect<boolean, D1Failed>;
  readonly getApplication: (actor: Actor, input: ApplicationIdInput) => Effect.Effect<ApplicationRecord | null, D1Failed>;
  readonly setJoinState: (actor: Actor, input: JoinStateInput) => Effect.Effect<void, D1Failed>;
  readonly setThread: (actor: Actor, input: ThreadInput) => Effect.Effect<void, D1Failed>;
  readonly setReviewThread: (actor: Actor, input: ReviewThreadInput) => Effect.Effect<void, D1Failed>;
  readonly setCard: (actor: Actor, input: CardInput) => Effect.Effect<void, D1Failed>;
  readonly setApplicantMentionStatus: (actor: Actor, input: ApplicantMentionStatusInput) => Effect.Effect<void, D1Failed>;
  readonly setApplicantDmStatus: (actor: Actor, input: ApplicantDmStatusInput) => Effect.Effect<void, D1Failed>;
  readonly saveAssistantSummary: (actor: Actor, input: AssistantSummaryInput) => Effect.Effect<void, D1Failed>;
  readonly archiveApplication: (actor: Actor, input: ArchiveInput) => Effect.Effect<boolean, D1Failed>;
  readonly clearCard: (actor: Actor, input: ApplicationIdInput) => Effect.Effect<void, D1Failed>;
  readonly saveHumanReview: (actor: Actor, input: HumanReviewInput) => Effect.Effect<void, D1Failed>;
  readonly hasHumanReview: (actor: Actor, input: ApplicationIdInput) => Effect.Effect<boolean, D1Failed>;
  readonly canReviewApplication: (actor: Actor, input?: ApplicationIdInput) => Effect.Effect<boolean, D1Failed>;
  readonly setAcceptanceSpec: (actor: Actor, input: ApplicationIdInput & { readonly spec: string }) => Effect.Effect<boolean, D1Failed>;
  readonly decideApplication: (actor: Actor, input: DecisionInput) => Effect.Effect<boolean, D1Failed>;
  readonly listDueApplications: (actor: Actor, input: AtTimeInput) => Effect.Effect<ApplicationRecord[], D1Failed>;
  readonly markUnclaimed: (actor: Actor, input: ApplicationIdInput & AtTimeInput) => Effect.Effect<boolean, D1Failed>;
  readonly listPendingJoinGrants: (actor: Actor, input: AtTimeInput) => Effect.Effect<ApplicationRecord[], D1Failed>;
  readonly scheduleJoinCheck: (actor: Actor, input: ApplicationIdInput & { readonly nextAt: string }) => Effect.Effect<void, D1Failed>;
  readonly markAcceptedJoin: (actor: Actor, input: ApplicationIdInput & AtTimeInput) => Effect.Effect<boolean, D1Failed>;
  readonly listDueForPurge: (actor: Actor, input: AtTimeInput) => Effect.Effect<ApplicationRecord[], D1Failed>;
  readonly isDueForPurge: (actor: Actor, input: ApplicationIdInput & AtTimeInput) => Effect.Effect<boolean, D1Failed>;
  readonly purgeApplication: (actor: Actor, input: ApplicationIdInput & AtTimeInput) => Effect.Effect<boolean, D1Failed>;
  readonly listDiscordPostRefs: (actor: Actor, input: ApplicationIdInput) => Effect.Effect<readonly DiscordPostRef[], D1Failed>;
  readonly listAssignedThreadIds: (actor: Actor, input: ApplicationIdInput) => Effect.Effect<readonly string[], D1Failed>;
  readonly listApplicationStaff: (actor: Actor) => Effect.Effect<readonly string[], D1Failed>;
}

const APPLICATION_STATUS_SQL = `
  SELECT id, status, created_at, decided_at, thread_id
  FROM applications
  WHERE discord_user_id = ?
  ORDER BY created_at DESC, id DESC
  LIMIT 1
`;

function statement(db: D1Database, query: string, values: readonly D1Value[] = []): D1PreparedStatement {
  return db.prepare(query).bind(...values);
}

export function assertApplicationActor(actor: Actor): void {
  if (actor.member_id.length === 0) throw new ApplicationStoreError({ message: "actor.member_id must not be empty" });
}

const ApplicationStatus = Schema.Literals(["open", "awaiting_join", "unclaimed", "accepted", "declined"]);

export type ApplicationStatus = typeof ApplicationStatus.Type;

const FollowupSource = Schema.Literals(["generated", "fallback"]);

export type FollowupSource = typeof FollowupSource.Type;

const ApplicantMentionStatus = Schema.Literals(["sent", "failed"]);

export type ApplicantMentionStatus = typeof ApplicantMentionStatus.Type;

const ApplicantDmStatus = Schema.Literals(["sent", "refused", "failed"]);

export type ApplicantDmStatus = typeof ApplicantDmStatus.Type;

export interface ApplicationDraft {
  readonly token: string;
  readonly answers: Answers;
  readonly followup: string | null;
  readonly followup_source: FollowupSource | null;
  readonly history_rev: number;
  readonly revision: number;
  readonly posting_version: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly expires_at: string;
  readonly consent_at: string | null;
  readonly loot_policy_agreed_at: string | null;
  readonly loot_policy_version: string | null;
  readonly addon_agreed_at: string | null;
}

export interface ApplicationRecord {
  readonly id: number;
  readonly human_review_count: number;
  readonly discord_user_id: string;
  readonly discord_username: string;
  readonly answers: Answers;
  readonly followup: string;
  readonly followup_source: FollowupSource;
  readonly posting_version: string;
  readonly status: ApplicationStatus;
  readonly created_at: string;
  readonly consent_at: string | null;
  readonly loot_policy_agreed_at: string | null;
  readonly loot_policy_version: string | null;
  readonly addon_agreed_at: string | null;
  readonly decided_at: string | null;
  readonly decision_message: string | null;
  readonly acceptance: StoredAcceptance | null;
  readonly acceptance_founding: boolean | null;
  readonly acceptance_spec: string | null;
  readonly thread_id: string | null;
  readonly review_thread_id: string | null;
  readonly card_id: string | null;
  readonly applicant_mention_status: ApplicantMentionStatus | null;
  readonly applicant_dm_status: ApplicantDmStatus | null;
  readonly summary: AssistantSummary | null;
  readonly archived_at: string | null;
  readonly waiting_since: string | null;
  readonly joined_at: string | null;
}

export interface ReviewThreadInput extends ApplicationIdInput {
  readonly reviewThreadId: string;
}

export interface ApplicantMentionStatusInput extends ApplicationIdInput {
  readonly status: ApplicantMentionStatus;
}

export interface ApplicantDmStatusInput extends ApplicationIdInput {
  readonly status: ApplicantDmStatus;
}

export interface CreateDraftInput {
  readonly token: string;
  readonly now: string;
  readonly postingVersion: string;
}

export interface DraftTokenInput {
  readonly token: string;
}

export interface SaveDraftInput {
  readonly draft: ApplicationDraft;
  readonly expectedRevision: number;
  readonly now: string;
}

export interface BeginOAuthInput {
  readonly stateHash: string;
  readonly token: string;
  readonly revision: number;
  readonly now: string;
  readonly consent: true;
  readonly lootPolicyAgreement: true;
  readonly lootPolicyVersion: string;
  readonly addonAgreement: true;
}

export interface ConsumeOAuthInput {
  readonly stateHash: string;
  readonly token: string;
  readonly now: string;
}

export interface SubmitApplicationInput {
  readonly token: string;
  readonly revision: number;
  readonly discordUserId: string;
  readonly discordUsername: string;
  readonly receiptToken: string;
  readonly now: string;
}

export interface ConsumeReceiptInput {
  readonly token: string;
  readonly now: string;
}

export interface ApplicationIdInput {
  readonly id: number;
}

export interface JoinStateInput extends ApplicationIdInput {
  readonly status: "open" | "awaiting_join" | "unclaimed";
  readonly now: string;
}

export interface ThreadInput extends ApplicationIdInput {
  readonly threadId: string;
  readonly now: string;
}

export interface CardInput extends ApplicationIdInput {
  readonly cardId: string;
}

export interface AssistantSummaryInput extends ApplicationIdInput {
  readonly summary: AssistantSummary | null;
}

export interface ArchiveInput extends ApplicationIdInput {
  readonly reason: string | null;
  readonly now: string;
}

export interface HumanReviewInput extends ApplicationIdInput {
  readonly scores: HumanScores;
  readonly reason: string;
  readonly now: string;
}

export interface DecisionInput extends ApplicationIdInput {
  readonly decision: "accepted" | "declined";
  readonly reason: string;
  readonly message: string;
  readonly now: string;
  readonly acceptance?: Acceptance;
  readonly founding?: boolean;
  readonly spec?: string | null;
}

export interface AtTimeInput {
  readonly now: string;
}

type DraftRow = Omit<ApplicationDraft, "answers" | "followup_source"> & {
  readonly answers: string;
  readonly followup_source: string | null;
};

type ApplicationRow = Omit<ApplicationRecord,
  "answers" | "followup_source" | "status" | "acceptance" | "acceptance_founding" | "applicant_mention_status" | "applicant_dm_status" | "summary"
> & {
  readonly answers: string;
  readonly followup_source: string;
  readonly status: string;
  readonly acceptance_rank: string | null;
  readonly acceptance_duty: string | null;
  readonly acceptance_founding: number | null;
  readonly applicant_mention_status: string | null;
  readonly applicant_dm_status: string | null;
  readonly summary: string | null;
};

type ReviewerRow = {
  readonly allowed: number;
};

const APPLICATION_COLUMNS = `
  id, (
    SELECT COUNT(*)
    FROM application_human_reviews AS review
    WHERE review.application_id = applications.id
  ) AS human_review_count,
  discord_user_id, discord_username, answers, followup,
  followup_source, posting_version, status, created_at, consent_at,
  loot_policy_agreed_at, loot_policy_version, addon_agreed_at, decided_at, decision_message, COALESCE(accepted_rank_v2, accepted_rank, acceptance_rank) AS acceptance_rank, acceptance_duty, acceptance_founding, thread_id,
  acceptance_spec, review_thread_id, card_id, applicant_mention_status, applicant_dm_status,
  summary, archived_at, (
    SELECT MIN(question.asked_at)
    FROM application_questions AS question
    WHERE question.application_id = applications.id AND question.answered_at IS NULL
  ) AS waiting_since, joined_at
`;

const REVIEWER_ACCESS = `reviewer.left_at IS NULL
    AND (
      reviewer.rank = 'gm'
      OR (
        reviewer.rank = 'officer'
        AND json_valid(reviewer.duties) = 1
        AND EXISTS (
          SELECT 1
          FROM json_each(reviewer.duties) AS duty
          WHERE duty.type = 'text' AND duty.value = 'recruitment'
        )
      )
    )`;

const ACTIVE_REVIEWER = `SELECT 1 FROM members AS reviewer WHERE reviewer.id = ? AND ${REVIEWER_ACCESS}`;

const REVIEWER_PREDICATE = `EXISTS (${ACTIVE_REVIEWER})`;

const ACTIVE_APPLICATION_STATUSES = "('open', 'awaiting_join', 'unclaimed')";

const PURGE_PREDICATE = `(
  (status = 'unclaimed' AND unclaimed_at IS NOT NULL AND julianday(unclaimed_at) <= julianday(?))
  OR (status IN ('accepted', 'declined') AND decided_at IS NOT NULL AND julianday(decided_at) <= julianday(?))
)`;

export function assertText(value: string, name: string): void {
  if (value.length === 0) {
    throw new ApplicationStoreError({ message: `${name} must not be empty` });
  }
}

export function normalizeApplicationTime(value: string): string {
  assertText(value, "now");
  const timestamp = Date.parse(value);

  if (!Number.isFinite(timestamp)) {
    throw new ApplicationStoreError({ message: "now must be an ISO timestamp" });
  }

  return new Date(timestamp).toISOString();
}

export function validateBeginOAuth(actor: Actor, input: BeginOAuthInput): string {
  assertApplicationActor(actor);
  assertText(input.stateHash, "stateHash");
  assertText(input.token, "token");
  const now = normalizeApplicationTime(input.now);

  if (!Number.isInteger(input.revision) || input.revision < 0) {
    throw new ApplicationStoreError({ message: "revision must be a non-negative integer" });
  }

  if (input.consent !== true || input.lootPolicyAgreement !== true || input.addonAgreement !== true) {
    throw new ApplicationStoreError({ message: "consent, lootPolicyAgreement and addonAgreement must be true" });
  }

  assertText(input.lootPolicyVersion, "lootPolicyVersion");

  return now;
}

export function validateSubmitApplication(actor: Actor, input: SubmitApplicationInput): string {
  assertApplicationActor(actor);
  assertText(input.token, "token");
  assertText(input.discordUserId, "discordUserId");
  assertText(input.discordUsername, "discordUsername");
  assertText(input.receiptToken, "receiptToken");
  const now = normalizeApplicationTime(input.now);

  if (!Number.isInteger(input.revision) || input.revision < 0) {
    throw new ApplicationStoreError({ message: "revision must be a non-negative integer" });
  }

  return now;
}

function addDays(value: string, days: number): string {
  return addMinutes(value, days * 24 * 60);
}

const decodeAnswers = Schema.decodeUnknownOption(answersSchema, strictFields);

const decodeAssistantSummary = Schema.decodeUnknownOption(assistantSummarySchema);

const decodeStoredAcceptance = Schema.decodeUnknownSync(storedAcceptanceSchema);

export const decodeAcceptance = Schema.decodeUnknownSync(acceptanceSchema);

const decodeHumanScores = Schema.decodeUnknownOption(humanScoresSchema, strictFields);

function parseAnswers(value: string): Answers | null {
  try {
    const parsed: unknown = JSON.parse(value);
    const result = decodeAnswers(parsed);

    return Option.isSome(result) ? result.value : null;
  } catch {
    return null;
  }
}

const isFollowupSource = Schema.is(FollowupSource);

const isApplicationStatus = Schema.is(ApplicationStatus);

export const isApplicantMentionStatus = Schema.is(ApplicantMentionStatus);

export const isApplicantDmStatus = Schema.is(ApplicantDmStatus);

function parseSummary(value: string | null): AssistantSummary | null {
  if (value === null) {
    return null;
  }

  try {
    const parsed: unknown = JSON.parse(value);
    const result = decodeAssistantSummary(parsed);

    return Option.isSome(result) && result.value.summary !== "" ? result.value : null;
  } catch {
    return null;
  }
}

function toDraft(row: DraftRow): ApplicationDraft | null {
  const answers = parseAnswers(row.answers);
  const followup_source = isFollowupSource(row.followup_source) ? row.followup_source : null;

  const sourceMatchesFollowup =
    row.followup === null
      ? followup_source === null
      : followup_source !== null;

  if (answers === null || !sourceMatchesFollowup) {
    return null;
  }

  return { ...row, answers, followup_source };
}

function toApplication(row: ApplicationRow): ApplicationRecord | null {
  const answers = parseAnswers(row.answers);
  const followup_source = isFollowupSource(row.followup_source) ? row.followup_source : null;
  const status = isApplicationStatus(row.status) ? row.status : null;
  const acceptance = row.acceptance_rank === null ? null : decodeStoredAcceptance({ rank: row.acceptance_rank, duty: row.acceptance_duty });

  if (answers === null || followup_source === null || status === null) {
    return null;
  }

  return {
    id: row.id,
    human_review_count: row.human_review_count,
    discord_user_id: row.discord_user_id,
    discord_username: row.discord_username,
    answers,
    followup: row.followup,
    followup_source,
    posting_version: row.posting_version,
    status,
    created_at: row.created_at,
    consent_at: row.consent_at,
    loot_policy_agreed_at: row.loot_policy_agreed_at,
    loot_policy_version: row.loot_policy_version,
    addon_agreed_at: row.addon_agreed_at,
    decided_at: row.decided_at,
    decision_message: row.decision_message,
    acceptance,
    acceptance_founding: row.acceptance_founding === null ? null : row.acceptance_founding === 1,
    acceptance_spec: row.acceptance_spec,
    thread_id: row.thread_id,
    review_thread_id: row.review_thread_id,
    card_id: row.card_id,
    applicant_mention_status: isApplicantMentionStatus(row.applicant_mention_status) ? row.applicant_mention_status : null,
    applicant_dm_status: isApplicantDmStatus(row.applicant_dm_status) ? row.applicant_dm_status : null,
    summary: parseSummary(row.summary),
    archived_at: row.archived_at,
    waiting_since: row.waiting_since,
    joined_at: row.joined_at,
  };
}

async function runBatch(
  db: D1Database,
  statements: D1PreparedStatement[],
): Promise<readonly D1Result[]> {
  if (db.batch === undefined) {
    throw new ApplicationStoreError({ message: "D1 batch support is required for application writes" });
  }

  return db.batch(statements);
}

const DRAFT_COLUMNS = `
  token, answers, followup, followup_source, history_rev,
  revision, posting_version, created_at, updated_at, expires_at,
  consent_at, loot_policy_agreed_at, loot_policy_version, addon_agreed_at
`;

async function readDraft(
  db: D1Database,
  token: string,
  now: string,
): Promise<ApplicationDraft | null> {
  const row = await statement(
    db,
    `
      SELECT ${DRAFT_COLUMNS}
      FROM application_drafts
      WHERE token = ?
        AND julianday(expires_at) > julianday(?)
    `,
    [token, now],
  ).first<DraftRow>();

  return row === null ? null : toDraft(row);
}

async function readApplication(
  db: D1Database,
  id: number,
): Promise<ApplicationRecord | null> {
  const row = await statement(
    db,
    `SELECT ${APPLICATION_COLUMNS} FROM applications WHERE id = ?`,
    [id],
  ).first<ApplicationRow>();

  return row === null ? null : toApplication(row);
}

async function readApplications(
  db: D1Database,
  query: string,
  values: D1Value[],
): Promise<ApplicationRecord[]> {
  const rows = await statement(db, query, values).all<ApplicationRow>();
  const applications: ApplicationRecord[] = [];

  for (const row of rows.results) {
    const application = toApplication(row);

    if (application !== null) {
      applications.push(application);
    }
  }

  return applications;
}

async function canReview(
  db: D1Database,
  actorId: string,
  applicationId: number | null,
): Promise<boolean> {
  const row = await statement(
    db,
    `
      SELECT EXISTS (
        ${ACTIVE_REVIEWER}
          AND (
            ? IS NULL
            OR EXISTS (
              SELECT 1
              FROM applications
              WHERE id = ? AND discord_user_id <> reviewer.id
            )
          )
      ) AS allowed
    `,
    [actorId, applicationId, applicationId],
  ).first<ReviewerRow>();

  return row?.allowed === 1;
}

async function hasRecordedHumanReview(
  db: D1Database,
  applicationId: number,
  officerId: string,
): Promise<boolean> {
  const row = await statement(
    db,
    `
      SELECT EXISTS (
        SELECT 1
        FROM application_human_reviews
        WHERE application_id = ? AND officer_id = ?
      ) AS reviewed
    `,
    [applicationId, officerId],
  ).first<{ readonly reviewed: number }>();

  return row?.reviewed === 1;
}

export function validateHumanScores(scores: HumanScores): void {
  if (Option.isNone(decodeHumanScores(scores))) {
    throw new ApplicationStoreError({ message: "human scores must be from 1 to 3 with at most two decimals" });
  }
}

function createApplicationService(db: D1Database): ApplicationService {
  return {
    getOwnApplicationStatus: actor => tryD1("application.getOwnApplicationStatus", async () => {
      assertApplicationActor(actor);

      return db
        .prepare(APPLICATION_STATUS_SQL)
        .bind(actor.member_id)
        .first<OwnApplicationStatus>();
    }),
    readApplicantThreadId: discordUserId => tryD1("application.readApplicantThreadId", async () => {
      const row = await db
        .prepare("SELECT thread_id FROM applications WHERE discord_user_id = ? AND thread_id IS NOT NULL ORDER BY created_at DESC LIMIT 1")
        .bind(discordUserId)
        .first<{ readonly thread_id: string }>();

      return row?.thread_id ?? null;
    }),
    createDraft: (actor, input) => tryD1("application.createDraft", async () => {
      assertApplicationActor(actor);
      assertText(input.token, "token");
      assertText(input.postingVersion, "postingVersion");
      const now = normalizeApplicationTime(input.now);
      const expiresAt = addMinutes(now, 90);

      const row = await statement(
        db,
        `
          INSERT INTO application_drafts (
            token, answers, followup, followup_source, history_rev,
            revision, posting_version, created_at, updated_at, expires_at
          ) VALUES (?, '{}', NULL, NULL, 0, 0, ?, ?, ?, ?)
          RETURNING ${DRAFT_COLUMNS}
        `,
        [input.token, input.postingVersion, now, now, expiresAt],
      ).first<DraftRow>();

      const draft = row === null ? null : toDraft(row);

      if (draft === null) {
        throw new ApplicationStoreError({ message: "application draft insert did not return a row" });
      }

      return draft;
    }),

    getDraft: (actor, input) => tryD1("application.getDraft", async () => {
      assertApplicationActor(actor);
      assertText(input.token, "token");
      const now = normalizeApplicationTime(input.now);

      return readDraft(db, input.token, now);
    }),

    saveDraft: (actor, input) => tryD1("application.saveDraft", async () => {
      assertApplicationActor(actor);
      assertText(input.draft.token, "token");
      const now = normalizeApplicationTime(input.now);

      if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 0) {
        throw new ApplicationStoreError({ message: "expectedRevision must be a non-negative integer" });
      }

      if (input.draft.revision !== input.expectedRevision) {
        return null;
      }

      if (
        (input.draft.followup === null) !==
        (input.draft.followup_source === null)
      ) {
        return null;
      }

      const row = await statement(
        db,
        `
          UPDATE application_drafts
          SET answers = ?, followup = ?, followup_source = ?,
              history_rev = ?, revision = revision + 1,
              updated_at = ?, expires_at = ?, consent_at = NULL,
              loot_policy_agreed_at = NULL, loot_policy_version = NULL, addon_agreed_at = NULL
          WHERE token = ?
            AND revision = ?
            AND julianday(expires_at) > julianday(?)
          RETURNING ${DRAFT_COLUMNS}
        `,
        [
          JSON.stringify(input.draft.answers),
          input.draft.followup,
          input.draft.followup_source,
          input.draft.history_rev,
          now,
          addMinutes(now, 90),
          input.draft.token,
          input.expectedRevision,
          now,
        ],
      ).first<DraftRow>();

      return row === null ? null : toDraft(row);
    }),

    deleteDraft: (actor, input) => tryD1("application.deleteDraft", async () => {
      assertApplicationActor(actor);
      assertText(input.token, "token");
      await statement(db, "DELETE FROM application_drafts WHERE token = ?", [input.token]).run();
    }),

    beginOAuth: (actor, input) => tryD1("application.beginOAuth", async () => {
      const now = validateBeginOAuth(actor, input);

      const results = await runBatch(db, [
        statement(
          db,
          `
            UPDATE application_drafts
            SET consent_at = ?, loot_policy_agreed_at = ?, loot_policy_version = ?, addon_agreed_at = ?, expires_at = ?
            WHERE token = ?
              AND revision = ?
              AND julianday(expires_at) > julianday(?)
          `,
          [now, now, input.lootPolicyVersion, now, addDays(now, 1), input.token, input.revision, now],
        ),
        statement(
          db,
          `
            UPDATE application_oauth_states AS state
            SET consumed_at = ?
            WHERE state.token = ?
              AND state.consumed_at IS NULL
              AND EXISTS (
                SELECT 1
                FROM application_drafts AS draft
                WHERE draft.token = state.token
                  AND draft.revision = ?
                  AND draft.consent_at IS NOT NULL
                  AND draft.loot_policy_agreed_at IS NOT NULL
                  AND draft.loot_policy_version IS NOT NULL
                  AND julianday(draft.expires_at) > julianday(?)
              )
          `,
          [now, input.token, input.revision, now],
        ),
        statement(
          db,
          `
            INSERT INTO application_oauth_states (
              state_hash, token, revision, created_at, expires_at
            )
            SELECT ?, draft.token, draft.revision, ?, ?
            FROM application_drafts AS draft
            WHERE draft.token = ?
              AND draft.revision = ?
              AND draft.consent_at IS NOT NULL
              AND draft.loot_policy_agreed_at IS NOT NULL
              AND draft.loot_policy_version IS NOT NULL
              AND julianday(draft.expires_at) > julianday(?)
          `,
          [
            input.stateHash,
            now,
            addMinutes(now, 10),
            input.token,
            input.revision,
            now,
          ],
        ),
      ]);

      return results[2]?.meta.changes === 1;
    }),

    consumeOAuth: (actor, input) => tryD1("application.consumeOAuth", async () => {
      assertApplicationActor(actor);
      assertText(input.stateHash, "stateHash");
      assertText(input.token, "token");
      const now = normalizeApplicationTime(input.now);

      const result = await statement(
        db,
        `
          UPDATE application_oauth_states AS state
          SET consumed_at = ?
          WHERE state.state_hash = ?
            AND state.token = ?
            AND state.consumed_at IS NULL
            AND julianday(state.expires_at) > julianday(?)
            AND EXISTS (
              SELECT 1
              FROM application_drafts AS draft
              WHERE draft.token = state.token
                AND draft.revision = state.revision
                AND draft.consent_at IS NOT NULL
                AND draft.loot_policy_agreed_at IS NOT NULL
                AND draft.loot_policy_version IS NOT NULL
                AND julianday(draft.expires_at) > julianday(?)
            )
        `,
        [now, input.stateHash, input.token, now, now],
      ).run();

      if (result.meta.changes !== 1) {
        return null;
      }

      const row = await statement(
        db,
        "SELECT revision FROM application_oauth_states WHERE state_hash = ?",
        [input.stateHash],
      ).first<{ readonly revision: number }>();

      return row === null ? null : { revision: row.revision };
    }),

    submitApplication: (actor, input) => tryD1("application.submitApplication", async () => {
      const now = validateSubmitApplication(actor, input);

      const expiresAt = addMinutes(now, 10);

      const reviewedDraft = `
        token = ?
        AND revision = ?
        AND consent_at IS NOT NULL
        AND loot_policy_agreed_at IS NOT NULL
        AND loot_policy_version IS NOT NULL
        AND julianday(expires_at) > julianday(?)
        AND followup IS NOT NULL
        AND followup_source IN ('generated', 'fallback')
      `;

      const results = await runBatch(db, [
        statement(
          db,
          `
            INSERT OR IGNORE INTO applications (
              discord_user_id, discord_username, answers, followup,
              followup_source, posting_version, status, created_at, consent_at,
              loot_policy_agreed_at, loot_policy_version, addon_agreed_at, started_at
            )
            SELECT ?, ?, draft.answers, draft.followup,
                   draft.followup_source, draft.posting_version, 'open', ?,
                   draft.consent_at, draft.loot_policy_agreed_at,
                   draft.loot_policy_version, draft.addon_agreed_at, draft.created_at
            FROM application_drafts AS draft
            WHERE ${reviewedDraft}
              AND NOT EXISTS (
                SELECT 1
                FROM applications AS existing
                WHERE existing.discord_user_id = ?
                  AND existing.status IN ${ACTIVE_APPLICATION_STATUSES}
              )
          `,
          [
            input.discordUserId,
            input.discordUsername,
            now,
            input.token,
            input.revision,
            now,
            input.discordUserId,
          ],
        ),
        prepareApplicationCreatedJobStatement(db, now),
        statement(
          db,
          `
            WITH reviewed AS (
              SELECT consent_at, loot_policy_agreed_at, loot_policy_version, addon_agreed_at
              FROM application_drafts
              WHERE ${reviewedDraft}
            )
            UPDATE applications
            SET (consent_at, loot_policy_agreed_at, loot_policy_version, addon_agreed_at) = (
              SELECT consent_at, loot_policy_agreed_at, loot_policy_version, addon_agreed_at
              FROM reviewed
            )
            WHERE id = (
              SELECT id
              FROM applications
              WHERE discord_user_id = ?
                AND status IN ${ACTIVE_APPLICATION_STATUSES}
              ORDER BY created_at DESC, id DESC
              LIMIT 1
            )
              AND EXISTS (SELECT 1 FROM reviewed)
          `,
          [input.token, input.revision, now, input.discordUserId],
        ),
        statement(
          db,
          `
            DELETE FROM application_drafts
            WHERE ${reviewedDraft}
              AND EXISTS (
                SELECT 1
                FROM applications AS existing
                WHERE existing.discord_user_id = ?
                  AND existing.status IN ${ACTIVE_APPLICATION_STATUSES}
              )
          `,
          [input.token, input.revision, now, input.discordUserId],
        ),
        statement(
          db,
          `
            INSERT INTO application_receipts (
              token, application_id, created_at, expires_at
            )
            SELECT ?, application.id, ?, ?
            FROM applications AS application
            WHERE application.discord_user_id = ?
              AND application.status IN ${ACTIVE_APPLICATION_STATUSES}
              AND changes() = 1
            ORDER BY application.created_at DESC, application.id DESC
            LIMIT 1
          `,
          [input.receiptToken, now, expiresAt, input.discordUserId],
        ),
      ]);

      if (
        results[2]?.meta.changes !== 1
        || (results[3]?.meta.changes ?? 0) < 1
        || results[4]?.meta.changes !== 1
      ) {
        return null;
      }

      const receipt = await statement(
        db,
        "SELECT application_id FROM application_receipts WHERE token = ?",
        [input.receiptToken],
      ).first<{ readonly application_id: number }>();

      if (receipt === null) {
        return null;
      }

      const application = await readApplication(db, receipt.application_id);

      if (application === null) {
        return null;
      }

      let jobId: string | null = null;

      if (results[0]?.meta.changes === 1) {
        const job = await statement(
          db,
          "SELECT id FROM jobs WHERE job_key = ?",
          [`apply_created:${application.id}:${now}`],
        ).first<{ readonly id: string }>();

        jobId = job?.id ?? null;
      }

      return {
        application,
        duplicate: results[0]?.meta.changes !== 1,
        jobId,
      };
    }),

    consumeReceipt: (actor, input) => tryD1("application.consumeReceipt", async () => {
      assertApplicationActor(actor);
      assertText(input.token, "token");
      const now = normalizeApplicationTime(input.now);

      const result = await statement(
        db,
        `
          UPDATE application_receipts
          SET consumed_at = ?
          WHERE token = ?
            AND consumed_at IS NULL
            AND julianday(expires_at) > julianday(?)
        `,
        [now, input.token, now],
      ).run();

      if (result.meta.changes !== 1) {
        return null;
      }

      const receipt = await statement(
        db,
        "SELECT application_id FROM application_receipts WHERE token = ?",
        [input.token],
      ).first<{ readonly application_id: number }>();

      return receipt === null ? null : readApplication(db, receipt.application_id);
    }),

    saveApplicantAnswer: (actor, input) => tryD1("application.saveApplicantAnswer", async () => {
      assertApplicationActor(actor);
      const first = input.questionIds[0];

      if (first === undefined) return false;
      const now = normalizeApplicationTime(input.now);
      const ids = JSON.stringify(input.questionIds);
      const key = `application:${input.id}:answer:${first}`;

      const save = statement(db, `
        UPDATE application_questions SET answer = ?, answered_at = ?
        WHERE application_id = ? AND id IN (SELECT value FROM json_each(?)) AND answered_at IS NULL
          AND (SELECT count(*) FROM application_questions
               WHERE application_id = ? AND id IN (SELECT value FROM json_each(?)) AND answered_at IS NULL) = ?
      `, [input.answer === "" ? null : input.answer, now, input.id, ids, input.id, ids, input.questionIds.length]);

      const notice = prepareApplicationAnswerNotifyJobStatement(db, {
        key,
        questionIdsJson: ids,
        now,
        applicationId: input.id,
      });

      const [saved] = await runBatch(db, [save, notice]);

      return saved?.meta.changes === input.questionIds.length;
    }),

    getApplication: (actor, input) => tryD1("application.getApplication", async () => {
      assertApplicationActor(actor);

      if (!Number.isInteger(input.id) || input.id < 1) {
        throw new ApplicationStoreError({ message: "id must be a positive integer" });
      }

      return readApplication(db, input.id);
    }),

    setJoinState: (actor, input) => tryD1("application.setJoinState", async () => {
      assertApplicationActor(actor);
      const now = normalizeApplicationTime(input.now);

      if (!Number.isInteger(input.id) || input.id < 1) {
        throw new ApplicationStoreError({ message: "id must be a positive integer" });
      }

      if (input.status === "open") {
        await statement(
          db,
          `
            UPDATE applications
            SET status = 'open', joined_at = COALESCE(joined_at, ?),
                next_join_check_at = NULL, join_deadline_at = NULL
            WHERE id = ? AND status IN ('open', 'awaiting_join')
          `,
          [now, input.id],
        ).run();

        return;
      }

      if (input.status === "awaiting_join") {
        const current = await statement(
          db,
          "SELECT created_at FROM applications WHERE id = ?",
          [input.id],
        ).first<{ readonly created_at: string }>();

        if (current === null) {
          return;
        }

        await statement(
          db,
          `
            UPDATE applications
            SET status = 'awaiting_join', joined_at = NULL,
                next_join_check_at = ?,
                join_deadline_at = COALESCE(join_deadline_at, ?),
                unclaimed_at = NULL
            WHERE id = ? AND status IN ('open', 'awaiting_join')
          `,
          [now, addDays(current.created_at, 7), input.id],
        ).run();

        return;
      }

      await statement(
        db,
        `
          UPDATE applications
          SET status = 'unclaimed', unclaimed_at = COALESCE(unclaimed_at, ?),
              next_join_check_at = NULL
          WHERE id = ? AND status = 'awaiting_join'
            AND join_deadline_at IS NOT NULL
            AND julianday(join_deadline_at) <= julianday(?)
        `,
        [now, input.id, now],
      ).run();
    }),

    setThread: (actor, input) => tryD1("application.setThread", async () => {
      assertApplicationActor(actor);
      assertText(input.threadId, "threadId");
      normalizeApplicationTime(input.now);
      await statement(
        db,
        "UPDATE applications SET thread_id = ? WHERE id = ?",
        [input.threadId, input.id],
      ).run();
    }),

    setReviewThread: (actor, input) => tryD1("application.setReviewThread", async () => {
      assertApplicationActor(actor);
      assertText(input.reviewThreadId, "reviewThreadId");
      await statement(
        db,
        "UPDATE applications SET review_thread_id = ? WHERE id = ?",
        [input.reviewThreadId, input.id],
      ).run();
    }),

    setApplicantMentionStatus: (actor, input) => tryD1("application.setApplicantMentionStatus", async () => {
      assertApplicationActor(actor);

      if (!isApplicantMentionStatus(input.status)) {
        throw new ApplicationStoreError({ message: "invalid applicant mention status" });
      }

      await statement(
        db,
        `
          UPDATE applications
          SET applicant_mention_status = CASE
            WHEN ? = 'failed' AND applicant_mention_status = 'sent'
            THEN applicant_mention_status
            ELSE ?
          END
          WHERE id = ?
        `,
        [input.status, input.status, input.id],
      ).run();
    }),

    setApplicantDmStatus: (actor, input) => tryD1("application.setApplicantDmStatus", async () => {
      assertApplicationActor(actor);

      if (!isApplicantDmStatus(input.status)) {
        throw new ApplicationStoreError({ message: "invalid applicant DM status" });
      }

      await statement(
        db,
        `
          UPDATE applications
          SET applicant_dm_status = CASE
            WHEN ? = 'failed' AND applicant_dm_status IN ('sent', 'refused')
            THEN applicant_dm_status
            ELSE ?
          END
          WHERE id = ?
        `,
        [input.status, input.status, input.id],
      ).run();
    }),

    setCard: (actor, input) => tryD1("application.setCard", async () => {
      assertApplicationActor(actor);
      assertText(input.cardId, "cardId");
      await statement(
        db,
        "UPDATE applications SET card_id = ? WHERE id = ?",
        [input.cardId, input.id],
      ).run();
    }),

    listDiscordPostRefs: (actor, input) => tryD1("application.listDiscordPostRefs", async () => {
      assertApplicationActor(actor);

      if (!Number.isInteger(input.id) || input.id < 1) {
        throw new ApplicationStoreError({ message: "id must be a positive integer" });
      }

      const prefix = `application:${input.id}:`;
      const unclaimedPrefix = `application_unclaimed:${input.id}:`;

      const rows = await statement(
        db,
        `
          SELECT kind, result_ref
          FROM jobs
          WHERE result_ref IS NOT NULL
            AND (
              job_key LIKE ?
              OR job_key LIKE ?
              OR job_key IN (?, ?, ?, ?)
            )
          ORDER BY created_at ASC, id ASC
        `,
        [
          `${prefix}%`,
          `${unclaimedPrefix}%`,
          `apply_created:${input.id}`,
          `apply_decided:${input.id}`,
          `summarize_application:${input.id}`,
          `application_unclaimed:${input.id}`,
        ],
      ).all<{ readonly kind: string; readonly result_ref: string }>();

      return rows.results.map(row => ({ kind: row.kind, ref: row.result_ref }));
    }),

    listAssignedThreadIds: (actor, input) => tryD1("application.listAssignedThreadIds", async () => {
      assertApplicationActor(actor);

      if (!Number.isInteger(input.id) || input.id < 1) {
        throw new ApplicationStoreError({ message: "id must be a positive integer" });
      }

      const rows = (await statement(
        db,
        "SELECT thread_id FROM applications WHERE thread_id IS NOT NULL AND id <> ?",
        [input.id],
      ).all<{ readonly thread_id: string }>()).results;

      return rows.map(row => row.thread_id);
    }),

    listApplicationStaff: (actor) => tryD1("application.listApplicationStaff", async () => {
      assertApplicationActor(actor);

      const rows = await statement(
        db,
        `
          SELECT id FROM members AS reviewer
          WHERE ${REVIEWER_ACCESS}
          ORDER BY id ASC
        `,
      ).all<{ readonly id: string }>();

      const staff: string[] = [];

      for (const row of rows.results) {
        staff.push(row.id);
      }

      return staff;
    }),

    saveAssistantSummary: (actor, input) => tryD1("application.saveAssistantSummary", async () => {
      assertApplicationActor(actor);
      await statement(
        db,
        "UPDATE applications SET summary = ? WHERE id = ?",
        [input.summary === null ? null : JSON.stringify(input.summary), input.id],
      ).run();
    }),

    archiveApplication: (actor, input) => tryD1("application.archiveApplication", async () => {
      assertApplicationActor(actor);

      if (input.reason !== null) assertText(input.reason, "reason");
      const now = normalizeApplicationTime(input.now);

      const results = await runBatch(db, [
        statement(
          db,
          `
            UPDATE applications
            SET status = 'declined', decided_at = ?, decision_reason = ?, decision_message = NULL, decision_by = ?
            WHERE id = ? AND ? IS NOT NULL
              AND status IN ('open', 'awaiting_join')
              AND ${REVIEWER_PREDICATE}
              AND applications.discord_user_id <> ?
          `,
          [now, input.reason, actor.member_id, input.id, input.reason, actor.member_id, actor.member_id],
        ),
        statement(
          db,
          `
            UPDATE applications SET archived_at = ?
            WHERE id = ? AND archived_at IS NULL
              AND status NOT IN ('open', 'awaiting_join')
              AND ${REVIEWER_PREDICATE}
              AND applications.discord_user_id <> ?
          `,
          [now, input.id, actor.member_id, actor.member_id],
        ),
        prepareApplicationConditionalJobStatement(db, {
          id: crypto.randomUUID(),
          jobKey: `application:${input.id}:file`,
          kind: "application_file",
          payload: JSON.stringify({ application_id: input.id }),
          now,
        }),
      ]);

      return (results[1]?.meta.changes ?? 0) > 0;
    }),

    clearCard: (actor, input) => tryD1("application.clearCard", async () => {
      assertApplicationActor(actor);
      await statement(db, "UPDATE applications SET card_id = NULL WHERE id = ?", [input.id]).run();
    }),

    canReviewApplication: (actor, input) => tryD1("application.canReviewApplication", async () => {
      assertApplicationActor(actor);
      const applicationId = input === undefined ? null : input.id;

      if (applicationId !== null && (!Number.isInteger(applicationId) || applicationId < 1)) {
        throw new ApplicationStoreError({ message: "id must be a positive integer" });
      }

      return canReview(db, actor.member_id, applicationId);
    }),

    saveHumanReview: (actor, input) => tryD1("application.saveHumanReview", async () => {
      assertApplicationActor(actor);
      validateHumanScores(input.scores);
      assertText(input.reason, "reason");
      const now = normalizeApplicationTime(input.now);

      const results = await runBatch(db, [statement(
        db,
        `
          INSERT INTO application_human_reviews (
            application_id, officer_id, scores, reason, reviewed_at
          )
          SELECT application.id, ?, ?, ?, ?
          FROM applications AS application
          WHERE application.id = ?
            AND application.status IN ${ACTIVE_APPLICATION_STATUSES}
            AND ${REVIEWER_PREDICATE}
            AND application.discord_user_id <> ?
          ON CONFLICT(application_id, officer_id) DO UPDATE SET
            scores = excluded.scores,
            reason = excluded.reason,
            reviewed_at = excluded.reviewed_at
        `,
        [
          actor.member_id,
          JSON.stringify(input.scores),
          input.reason,
          now,
          input.id,
          actor.member_id,
          actor.member_id,
        ],
      ), prepareApplicationRefreshCardJobStatement(db, {
        id: crypto.randomUUID(),
        now,
        applicationId: input.id,
      })]);

      if (results[0]?.meta.changes !== 1) {
        throw new ApplicationStoreError({ message: "actor is not authorized to review this application" });
      }
    }),
    hasHumanReview: (actor, input) => tryD1("application.hasHumanReview", async () => {
      assertApplicationActor(actor);

      if (!await canReview(db, actor.member_id, input.id)) {
        return false;
      }

      return hasRecordedHumanReview(db, input.id, actor.member_id);
    }),

    setAcceptanceSpec: (actor, input) => tryD1("application.setAcceptanceSpec", async () => {
      assertApplicationActor(actor);

      const application = await readApplication(db, input.id);

      if (application === null) return false;
      const className = application.answers.class?.trim().toLowerCase() ?? "";
      const spec = input.spec.trim().toLowerCase();

      if (!classSpecs(className).includes(spec)) return false;
      const role = specRole(className, spec) ?? application.answers.role ?? "";

      const result = await db.prepare(`UPDATE applications SET acceptance_spec = ?, answers = json_set(answers, '$.role', ?)
        WHERE id = ? AND status IN ${ACTIVE_APPLICATION_STATUSES} AND archived_at IS NULL
          AND json_extract(answers, '$.class') = ? AND discord_user_id <> ? AND ${REVIEWER_PREDICATE}
          AND EXISTS (SELECT 1 FROM application_human_reviews WHERE application_id = applications.id AND officer_id = ?)`)
        .bind(spec, role, input.id, application.answers.class ?? "", actor.member_id, actor.member_id, actor.member_id).run();

      return result.meta.changes === 1;
    }),
    decideApplication: (actor, input) => tryD1("application.decideApplication", async () => {
      assertApplicationActor(actor);
      assertText(input.reason, "reason");
      assertText(input.message, "message");
      const now = normalizeApplicationTime(input.now);
      const acceptance = input.decision === "accepted" ? decodeAcceptance(input.acceptance ?? { rank: input.founding === true ? "raider" : "trial", duty: null }) : null;

      const messagePayload = JSON.stringify({
        application_id: input.id,
        decision: input.decision,
        reason: input.reason,
        message: input.message,
      });

      const results = await runBatch(db, [
        statement(
          db,
          `
            UPDATE applications
            SET status = ?, decided_at = ?, decision_reason = ?,
                decision_message = ?, decision_by = ?, acceptance_rank = ?, accepted_rank = ?, accepted_rank_v2 = ?, acceptance_duty = ?, acceptance_founding = ?
            WHERE id = ?
              AND status IN ${ACTIVE_APPLICATION_STATUSES}
              AND (? IS NULL OR acceptance_spec = ?)
              AND EXISTS (
                SELECT 1
                FROM application_human_reviews AS review
                WHERE review.application_id = applications.id
                  AND review.officer_id = ?
              )
              AND ${REVIEWER_PREDICATE}
              AND applications.discord_user_id <> ?
              AND NOT EXISTS (
                SELECT 1 FROM jobs AS cleanup
                WHERE cleanup.kind = 'application_cleanup'
                  AND cleanup.state IN ('running', 'posting', 'failed')
                  AND json_extract(
                    CASE WHEN json_valid(cleanup.payload) THEN cleanup.payload END,
                    '$.application_id'
                  ) = applications.id
              )
          `,
          [
            input.decision,
            now,
            input.reason,
            input.message,
            actor.member_id,
            acceptance !== null && ["trial", "member", "officer"].includes(acceptance.rank) ? acceptance.rank : null,
            acceptance !== null && ["trial", "member", "officer"].includes(acceptance.rank) ? acceptance.rank : null,
            acceptance?.rank ?? null,
            acceptance?.duty ?? null,
            acceptance === null ? null : Number(input.founding ?? false),
            input.id,
            input.spec ?? null,
            input.spec ?? null,
            actor.member_id,
            actor.member_id,
            actor.member_id,
          ],
        ),
        ...(acceptance === null ? [] : [
          statement(
            db,
            `
              INSERT INTO members (id, display_name, rank, duties, joined_at, rank_set_by, rank_set_at, founding)
              SELECT discord_user_id, discord_username, COALESCE(accepted_rank_v2, accepted_rank, acceptance_rank),
                CASE WHEN acceptance_duty IS NULL THEN '[]' ELSE json_array(acceptance_duty) END, ?, decision_by, decided_at, acceptance_founding
              FROM applications
              WHERE id = ? AND status = 'accepted' AND changes() = 1
              ON CONFLICT(id) DO UPDATE SET
                display_name = excluded.display_name,
                -- Acceptance can set Officer and duties. The GM is never changed.
                founding = excluded.founding,
                rank = CASE WHEN rank = 'gm' THEN rank ELSE excluded.rank END,
                duties = CASE WHEN rank = 'gm' THEN duties ELSE excluded.duties END,
                joined_at = CASE WHEN left_at IS NULL THEN joined_at ELSE excluded.joined_at END,
                rank_set_by = CASE WHEN rank = 'gm' THEN rank_set_by ELSE excluded.rank_set_by END,
                rank_set_at = CASE WHEN rank = 'gm' THEN rank_set_at ELSE excluded.rank_set_at END,
                left_at = NULL
            `,
            [now, input.id],
          ),
        ]),
        prepareApplicationConditionalJobStatement(db, {
          id: `apply-decided:${input.id}`,
          jobKey: `apply_decided:${input.id}`,
          kind: "apply_decided",
          payload: messagePayload,
          now,
        }),
        statement(
          db,
          `
            INSERT OR IGNORE INTO characters (member_id, first_name, last_name, class, spec, role, is_main, qm_changed_by, qm_changed_at)
            SELECT discord_user_id,
              substr(name, 1, instr(name, ' ') - 1),
              trim(substr(name, instr(name, ' ') + 1)),
              class, COALESCE(spec, ''), role, 1, decided_by, decided_at
            FROM (
              SELECT discord_user_id, trim(json_extract(answers, '$.character')) AS name,
                json_extract(answers, '$.class') AS class, json_extract(answers, '$.role') AS role, acceptance_spec AS spec, decision_by AS decided_by, decided_at
              FROM applications
              WHERE id = ? AND status = 'accepted'
            ) AS accepted
            WHERE instr(name, ' ') > 1
              AND role IN ('tank', 'healer', 'melee', 'ranged')
              AND class IS NOT NULL
              AND NOT EXISTS (
                SELECT 1 FROM characters AS c
                WHERE c.member_id = accepted.discord_user_id AND c.is_main = 1 AND c.archived_at IS NULL
              )
          `,
          [input.id],
        ),
      ]);

      return results[0]?.meta.changes === 1;
    }),

    listDueApplications: (actor, input) => tryD1("application.listDueApplications", async () => {
      assertApplicationActor(actor);
      const now = normalizeApplicationTime(input.now);

      return readApplications(
        db,
        `
          SELECT ${APPLICATION_COLUMNS}
          FROM applications
          WHERE status = 'awaiting_join'
            AND (next_join_check_at IS NULL OR julianday(next_join_check_at) <= julianday(?))
          ORDER BY created_at ASC, id ASC
        `,
        [now],
      );
    }),

    listPendingJoinGrants: (actor, input) => tryD1("application.listPendingJoinGrants", async () => {
      assertApplicationActor(actor);
      const now = normalizeApplicationTime(input.now);

      return readApplications(
        db,
        `
          SELECT ${APPLICATION_COLUMNS}
          FROM applications
          WHERE status = 'accepted'
            AND joined_at IS NULL
            AND (next_join_check_at IS NULL OR julianday(next_join_check_at) <= julianday(?))
            AND NOT EXISTS (
              SELECT 1 FROM jobs WHERE job_key = 'application:' || applications.id || ':join-grant'
                AND state = 'failed' AND (attempts >= ? OR error = 'Job could not be delivered')
            )
          ORDER BY decided_at ASC, id ASC
        `,
        [now, MAX_JOB_ATTEMPTS],
      );
    }),

    scheduleJoinCheck: (actor, input) => tryD1("application.scheduleJoinCheck", async () => {
      assertApplicationActor(actor);
      const nextAt = normalizeApplicationTime(input.nextAt);

      if (!Number.isInteger(input.id) || input.id < 1) {
        throw new ApplicationStoreError({ message: "id must be a positive integer" });
      }

      await statement(
        db,
        `
          UPDATE applications
          SET next_join_check_at = ?
          WHERE id = ? AND status = 'accepted' AND joined_at IS NULL
        `,
        [nextAt, input.id],
      ).run();
    }),

    markAcceptedJoin: (actor, input) => tryD1("application.markAcceptedJoin", async () => {
      assertApplicationActor(actor);
      const now = normalizeApplicationTime(input.now);

      const result = await statement(
        db,
        `
          UPDATE applications
          SET joined_at = COALESCE(joined_at, ?), next_join_check_at = NULL
          WHERE id = ? AND status = 'accepted' AND joined_at IS NULL
        `,
        [now, input.id],
      ).run();

      return result.meta.changes > 0;
    }),

    markUnclaimed: (actor, input) => tryD1("application.markUnclaimed", async () => {
      assertApplicationActor(actor);
      const now = normalizeApplicationTime(input.now);

      const results = await runBatch(db, [
        statement(
          db,
          `
            UPDATE applications
            SET status = 'unclaimed', unclaimed_at = COALESCE(unclaimed_at, ?),
                next_join_check_at = NULL
            WHERE id = ? AND status = 'awaiting_join'
              AND join_deadline_at IS NOT NULL
              AND julianday(join_deadline_at) <= julianday(?)
          `,
          [now, input.id, now],
        ),
        prepareApplicationConditionalJobStatement(db, {
          id: `application-unclaimed:${input.id}`,
          jobKey: `application_unclaimed:${input.id}`,
          kind: "application_unclaimed",
          payload: JSON.stringify({ application_id: input.id }),
          now,
        }),
      ]);

      return results[0]?.meta.changes === 1;
    }),

    listDueForPurge: (actor, input) => tryD1("application.listDueForPurge", async () => {
      assertApplicationActor(actor);
      const now = normalizeApplicationTime(input.now);
      const unclaimedCutoff = addDays(now, -30);
      const decidedCutoff = addDays(now, -90);

      return readApplications(
        db,
        `
          SELECT ${APPLICATION_COLUMNS}
          FROM applications
          WHERE ${PURGE_PREDICATE}
          ORDER BY COALESCE(unclaimed_at, decided_at) ASC, id ASC
        `,
        [unclaimedCutoff, decidedCutoff],
      );
    }),

    isDueForPurge: (actor, input) => tryD1("application.isDueForPurge", async () => {
      assertApplicationActor(actor);

      const now = normalizeApplicationTime(input.now);

      const row = await statement(
        db,
        `SELECT id FROM applications WHERE id = ? AND ${PURGE_PREDICATE}`,
        [input.id, addDays(now, -30), addDays(now, -90)],
      ).first<{ readonly id: number }>();

      return row !== null;
    }),

    purgeApplication: (actor, input) => tryD1("application.purgeApplication", async () => {
      assertApplicationActor(actor);
      const now = normalizeApplicationTime(input.now);
      const due = [input.id, addDays(now, -30), addDays(now, -90)];

      const [, purged] = await runBatch(db, [
        statement(
          db,
          `DELETE FROM application_questions
           WHERE application_id = (SELECT id FROM applications WHERE id = ? AND ${PURGE_PREDICATE})`,
          due,
        ),
        statement(db, `DELETE FROM applications WHERE id = ? AND ${PURGE_PREDICATE}`, due),
        prepareDeleteApplicationJobsStatement(db, input.id),
      ]);

      return (purged?.meta.changes ?? 0) > 0;
    }),
  };
}

export class ApplicationStore extends Context.Service<ApplicationStore, ApplicationService>()("tiger/bot/ApplicationStore") {
  static layer(db: D1Database): Layer.Layer<ApplicationStore> {
    return Layer.succeed(ApplicationStore, ApplicationStore.of(createApplicationService(db)));
  }
}
