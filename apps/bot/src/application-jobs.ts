import { hmacSha256Base64Url, hmacSha256VerifyBase64Url } from "@tiger/core/crypto";
import { classSpecs } from "@tiger/core/character-classes";
import { addMinutes } from "./stores/iso-millis.ts";
import { failureCode } from "./background-failures.ts";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { nonNegativeInt, positiveInt } from "@tiger/core/schema";
import { Snowflake } from "./capabilities/discord-id.ts";
import { isTerminalDiscordStatus, MAX_JOB_ATTEMPTS } from "@tiger/core/lifecycle/job";
import {
  ageInYears,
  applicationCopy,
  LEGACY_QUESTION_KEYS,
  applicantDecisionText,
  APPLICATION_AI_DAILY_LIMITS,
  characterName,
  MINIMUM_AGE,
  answerLabel,
  questionTitle,
  questions,
  summarizeApplication,
  acceptedRank,
  acceptanceSchema,
  type AssistantSummary,
  type QuestionKey,
  type HumanScores,
  humanScoresSchema,
  type ModelConfig,
} from "@tiger/core/application";
import { onboardingSteps } from "./guide.ts";
import { dutyLabel, rankLabel } from "./labels.ts";
import { logBotEvent, plainName } from "./bot-log.ts";
import { KNOWN_DUTIES } from "@tiger/core/duties";
import { runMemberRoleSync } from "./member-role-sync.ts";
import { guildsForeverMessage } from "./welcome.ts";
import {
  archiveApplication,
  canReviewApplication,
  clearCard,
  decideApplication,
  getApplication,
  hasHumanReview,
  isDueForPurge,
  listApplicationStaff,
  listAssignedThreadIds,
  listDiscordPostRefs,
  listDueApplications,
  listDueForPurge,
  listPendingJoinGrants,
  markAcceptedJoin,
  markUnclaimed,
  purgeApplication,
  saveApplicantAnswer,
  saveAssistantSummary,
  saveHumanReview,
  scheduleJoinCheck,
  setAcceptanceSpec,
  setApplicantDmStatus,
  setApplicantMentionStatus,
  setCard,
  setJoinState,
  setReviewThread,
  setThread,
} from "./domain/application.ts";
import type { ApplicationRecord } from "./stores/application-store.ts";
import {
  ApplicationJobStore,
  type AnswerNoticeRow,
  type OpenQuestionRow,
} from "./stores/application-job-store.ts";
import { ApplicationStore } from "./stores/application-store.ts";
import { BotLogStore } from "./stores/bot-log-store.ts";
import { D1Failed, tryD1Sync as trySync, tryD1 as tryExternal, failD1 as failCause, deferWork, type WaitUntilContext } from "./stores/d1.ts";
import {
  DEFAULT_JOB_STALE_AFTER_MS,
  JobsStore,
  type Actor,
  type CompleteJobInput,
  type JobClaimListener,
  type JobRecord,
} from "./stores/jobs-store.ts";
import { ModelUsageStore } from "./stores/model-usage-store.ts";
import { PostOnceStore } from "./stores/post-once-store.ts";
import { RoleStore } from "./stores/role-store.ts";

export type ApplicationJobServices =
  | ApplicationJobStore
  | ApplicationStore
  | BotLogStore
  | JobsStore
  | ModelUsageStore
  | PostOnceStore
  | RoleStore;

export type ApplicationComponentServices = ApplicationStore | JobsStore;

const external = <A>(operation: string, program: Effect.Effect<A, Error>): Effect.Effect<A, D1Failed> =>
  Effect.mapError(program, cause => new D1Failed({ operation, cause }));

function logApplicationJobFailure(operation: string, error: Error): void {
  console.warn(JSON.stringify({
    event: "application_job_recovery",
    operation,
    code: failureCode(error),
  }));
}

function recoverApplicationJob<A, E extends Error, R>(
  operation: string,
  program: Effect.Effect<A, E, R>,
): Effect.Effect<void, never, R> {
  return program.pipe(
    Effect.asVoid,
    Effect.catch(error => Effect.sync(() => { logApplicationJobFailure(operation, error); })),
  );
}

function recoverApplicationJobWith<A, E extends Error, R>(
  operation: string,
  fallback: () => A,
  program: Effect.Effect<A, E, R>,
): Effect.Effect<A, never, R> {
  return program.pipe(
    Effect.catch(error => Effect.sync(() => {
      logApplicationJobFailure(operation, error);

      return fallback();
    })),
  );
}

import { DiscordHttpError, discordHttpError, discordMessagesPath, isDefiniteRefusalStatus, patchOriginalResponse, postOnce, type DiscordEmbed, type DiscordFetch, type DiscordMessage, type DiscordMessagePageOptions, type DiscordMessagePayload, type DiscordMessageTransport } from "@tiger/core/discord";
import { discordHistoryReadable, jobLedger, sendDiscordRequest } from "./discord-rest.ts";
import { toError } from "@tiger/core/error";

const COMPONENT_PREFIX = "tiger-team:application";

const COMPONENT_DOMAIN = "tiger-team/application-component/v1";

const SYSTEM_ACTOR: Actor = { member_id: "application-jobs" };

const APPLICATION_ID_PATTERN = /^[1-9][0-9]*$/u;

const SNOWFLAKE_PATTERN = /^[0-9]{17,20}$/u;

const MAX_DISCORD_EMBED_DESCRIPTION = 3_200;

const MAX_SCORES_LENGTH = 40;

const MAX_ASK_LENGTH = 2_000;

function applicantName(application: Pick<ApplicationRecord, "answers" | "discord_username">): string {
  const character = characterName(application.answers.character ?? "");

  return character === null ? application.discord_username : `${character.first} ${character.last}`;
}

const SPEC_CHANGED = "The raid spec changed after you chose it. Start Accept again from the application card.";

const MAX_DECISION_REASON_LENGTH = 2_000;

const MAX_DECISION_MESSAGE_LENGTH = 2_000;

const MAX_REVIEW_REASON_LENGTH = 2_000;

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1_000;

const RECOVERABLE_ROOT_JOB_KINDS = [
  "apply_created",
  "summarize_application",
  "application_file",
  "application_ask",
  "apply_decided",
  "application_join_grant",
  "application_cleanup",
  "application_unclaimed",
  "application_refresh_card",
] as const;

const RECOVERABLE_CHILD_POST_KINDS = [
  "application_officer_note",
  "application_guilds_forever_dm",
] as const;

const APPLICATION_JOB_KINDS: ReadonlySet<string> = new Set([
  "application_rescore",
  "apply_created",
  "summarize_application",
  "application_file",
  "application_refresh_card",
  "application_join_grant",
  "application_ask",
  "apply_decided",
  "application_cleanup",
  "application_unclaimed",
  "application_card_part",
  "application_thread",
  "application_thread_post",
  "application_review_thread",
  "application_dm",
  "application_ask_notify",
  "application_answer_notify",
  "application_welcome_dm",
  "application_ask_post",
  "application_unclaimed_post",
  "application_decision_post",
  "application_officer_note",
  "application_file_post",
  "application_thread_actions",
  "application_officer_link",
  "application_guilds_forever_dm",
  "application_thread_closed",
  "application_accepted_setup",
  "application_thread_staff",
  "application_nudge",
]);

const nonEmptyText = Schema.String.check(Schema.isMinLength(1));

const componentUserSchema = Schema.Struct({ id: Snowflake });

const modalInputSchema = Schema.Struct({
  type: Schema.Literal(4),
  custom_id: nonEmptyText,
  value: Schema.String,
});

const modalRowSchema = Schema.Struct({
  type: Schema.Literal(1),
  components: Schema.Array(modalInputSchema),
});

const modalLabelSchema = Schema.Struct({
  type: Schema.Literal(18),
  component: Schema.Union([modalInputSchema, Schema.Struct({
    type: Schema.Literal(3),
    custom_id: nonEmptyText,
    values: Schema.Array(Schema.String),
  })]),
});

const applicationComponentDataSchema = Schema.Struct({
  custom_id: nonEmptyText,
  components: Schema.optional(Schema.Array(Schema.Union([modalRowSchema, modalLabelSchema]))),
});

const componentMessageSchema = Schema.Struct({
  flags: Schema.optional(Schema.Int),
  author: Schema.optional(Schema.Struct({ id: Snowflake })),
  embeds: Schema.optional(Schema.Array(Schema.Struct({
    title: Schema.optional(Schema.String),
    description: Schema.optional(Schema.String),
    fields: Schema.optional(Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String }))),
  }))),
});

const applicationComponentSchema = Schema.Struct({
  id: Snowflake,
  type: Schema.Literals([3, 5]),
  message: Schema.optional(componentMessageSchema),
  application_id: Snowflake,
  guild_id: Snowflake,
  channel_id: Snowflake,
  token: nonEmptyText,
  member: Schema.optional(Schema.Struct({ user: componentUserSchema })),
  user: Schema.optional(componentUserSchema),
  data: applicationComponentDataSchema,
});

export type ApplicationComponent = typeof applicationComponentSchema.Type;

export const decodeApplicationComponentOption = Schema.decodeUnknownOption(applicationComponentSchema);

export { applicationComponentSchema };

const applicationIdPayloadSchema = Schema.Struct({
  application_id: positiveInt,
});

const applicationAskPayloadSchema = Schema.Struct({
  ...applicationIdPayloadSchema.fields,
  message: nonEmptyText,
  asked_by: Schema.optional(Schema.String),
});

const applicationDecisionPayloadSchema = Schema.Struct({
  ...applicationIdPayloadSchema.fields,
  decision: Schema.Literals(["accepted", "declined"]),
  reason: Schema.optional(nonEmptyText),
  message: Schema.optional(nonEmptyText),
});

const applicationCardPayloadSchema = Schema.Struct({
  ...applicationIdPayloadSchema.fields,
  part: Schema.optional(nonNegativeInt),
});

type ApplicationIdPayload = typeof applicationIdPayloadSchema.Type;

type ApplicationAskPayload = typeof applicationAskPayloadSchema.Type;

type ApplicationDecisionPayload = typeof applicationDecisionPayloadSchema.Type;

type ApplicationCardPayload = typeof applicationCardPayloadSchema.Type;

type ApplicationJobPayload = ApplicationIdPayload | ApplicationAskPayload | ApplicationDecisionPayload | ApplicationCardPayload;

const discordApiObjectSchema = Schema.Struct({
  id: Schema.optional(Snowflake),
  channel_id: Schema.optional(Snowflake),
  author: Schema.optional(Schema.Struct({ id: nonEmptyText })),
  name: Schema.optional(Schema.String),
  content: Schema.optional(Schema.String),
  threads: Schema.optional(Schema.Array(Schema.Struct({
    id: Snowflake,
    parent_id: Schema.optional(Schema.NullOr(Snowflake)),
    name: Schema.optional(Schema.String),
  }))),
  embeds: Schema.optional(Schema.Array(Schema.Struct({
    footer: Schema.optional(Schema.Struct({ text: Schema.String })),
  }))),
}).check(Schema.makeFilter(value => !Array.isArray(value)));

type DiscordApiObject = typeof discordApiObjectSchema.Type;

const discordApiResponseSchema = Schema.Union([
  Schema.Array(discordApiObjectSchema),
  discordApiObjectSchema,
  Schema.Null,
]);

const decodeDiscordApiResponse = Schema.decodeUnknownSync(discordApiResponseSchema);

const decodeDiscordApiError = Schema.decodeUnknownOption(Schema.Struct({ code: Schema.Int }));

const decodeApplicationIdPayload = Schema.decodeUnknownSync(applicationIdPayloadSchema);

const decodeApplicationAskPayload = Schema.decodeUnknownSync(applicationAskPayloadSchema);

const decodeApplicationDecisionPayload = Schema.decodeUnknownSync(applicationDecisionPayloadSchema);

const decodeApplicationCardPayload = Schema.decodeUnknownSync(applicationCardPayloadSchema);

const decodeThreadMessages = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ id: Schema.String, author: Schema.Struct({ id: Schema.String }), content: Schema.optional(Schema.String) })));

const decodeDuties = Schema.decodeUnknownSync(Schema.Array(Schema.Literals(KNOWN_DUTIES)));

const isApiObject = (value: DiscordApiResponse): value is DiscordApiObject => value !== null && !Array.isArray(value);

type DiscordApiResponse = typeof discordApiResponseSchema.Type;

interface ThreadRequest {
  readonly name: string;
  readonly type: 12;
  readonly auto_archive_duration: 10080;
  readonly invitable: false;
}

interface DmChannelRequest {
  readonly recipient_id: string;
}

interface MessageThreadRequest {
  readonly name: string;
  readonly auto_archive_duration: 10080;
}

interface ThreadRenameRequest {
  readonly name: string;
}

type DiscordRequestBody = DiscordMessagePayload | ThreadRequest | MessageThreadRequest | ThreadRenameRequest | ThreadArchiveRequest | DmChannelRequest | undefined;

interface ThreadArchiveRequest {
  readonly archived: true;
}

export interface ApplicationJobEnv {
  readonly DISCORD_BOT_TOKEN: string;
  readonly DISCORD_APPLICATION_ID: string;
  readonly DISCORD_GUILD_ID: string;
  readonly DISCORD_APPLICATIONS_CHANNEL_ID: string;
  readonly DISCORD_APPLY_CHANNEL_ID: string;
  readonly DISCORD_TRIAL_ROLE_ID: string;
  readonly DISCORD_GM_ROLE_ID?: string;
  readonly DISCORD_RANK_ROLE_IDS?: string;
  readonly FOUNDING_ROSTER_OPEN?: string;
  readonly DISCORD_DUTY_ROLE_IDS?: string;
  readonly DISCORD_CLASS_ROLE_IDS?: string;
  readonly DISCORD_RAID_ROLE_IDS?: string;
  readonly DISCORD_PROFILE_CONTACT_ID?: string;
  readonly DISCORD_APPLICATION_ARCHIVE_CHANNEL_ID?: string;
  readonly FORM_SECRET: string;
  readonly modelConfig?: ModelConfig<ModelUsageStore>;
  readonly JOBS: {
    send(input: { readonly id: string }): Promise<void>;
  };
}

export interface ApplicationJob {
  readonly id: string;
  readonly kind: string;
  readonly payload: string;
  readonly attempts: number;
}

class DiscordRequestError extends Error {
  readonly status: number;
  readonly code: number | null;

  public constructor(status: number, code: number | null) {
    super("Discord request failed");
    this.name = "DiscordRequestError";
    this.status = status;
    this.code = code;
  }

  get isDmRefusal(): boolean {
    return this.code === 50007 || this.code === 50278;
  }
}

function isDiscordRefusal(error: Error): boolean {
  return (error instanceof DiscordRequestError || error instanceof DiscordHttpError)
    && isTerminalDiscordStatus(error.status, error.code);
}

type DiscordMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export type ApplicationAction = "ask" | "review" | "view" | "accept" | "accept_spec" | "decline" | "archive" | "join" | "retry";

interface VerifiedComponent {
  readonly action: ApplicationAction;
  readonly applicationId: number;
  readonly spec: string | null;
}

function nowIso(): string {
  return new Date().toISOString();
}

function applicationIdValue(value: string): number | null {
  if (!APPLICATION_ID_PATTERN.test(value)) {
    return null;
  }

  const parsed = Number(value);

  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function isSnowflake(value: string): boolean {
  return SNOWFLAKE_PATTERN.test(value);
}

function parseApplicationPayload<T>(payload: string, decode: (value: Schema.Json) => T): T {
  try {
    return decode(JSON.parse(payload));
  } catch {
    throw new Error("Invalid application job payload");
  }
}

const componentInput = (action: string, applicationId: string, spec: string | null): string =>
  [COMPONENT_DOMAIN, action, applicationId, ...(spec === null ? [] : [spec])].join("\u0000");

function assertFormSecret(secret: string): void {
  if (secret.length < 32) {
    throw new Error("FORM_SECRET must contain at least 32 characters.");
  }
}

export async function createApplicationComponentId(
  action: ApplicationAction,
  applicationId: number | string,
  secret: string,
  spec: string | null = null,
): Promise<string> {
  const id = String(applicationId);

  if (applicationIdValue(id) === null) {
    throw new Error("An application ID is required");
  }

  assertFormSecret(secret);
  const signature = await hmacSha256Base64Url(secret, componentInput(action, id, spec));

  return [COMPONENT_PREFIX, action, id, ...(spec === null ? [] : [spec]), signature].join(":");
}

async function verifyComponentId(
  value: string,
  secret: string,
): Promise<VerifiedComponent | null> {
  const pieces = value.split(":");

  if ((pieces.length !== 5 && pieces.length !== 6) || pieces[0] !== "tiger-team" || pieces[1] !== "application") {
    return null;
  }

  const actionValue = pieces[2];
  const applicationIdText = pieces[3];
  const spec = pieces.length === 6 ? pieces[4] ?? null : null;
  const suppliedSignature = pieces.at(-1);

  if (
    (actionValue !== "ask" && actionValue !== "review" && actionValue !== "view" && actionValue !== "accept" && actionValue !== "accept_spec" && actionValue !== "decline" && actionValue !== "archive" && actionValue !== "join" && actionValue !== "retry") ||
    applicationIdText === undefined ||
    suppliedSignature === undefined
  ) {
    return null;
  }

  const applicationId = applicationIdValue(applicationIdText);

  if (applicationId === null) return null;
  assertFormSecret(secret);

  if (!(await hmacSha256VerifyBase64Url(secret, componentInput(actionValue, applicationIdText, spec), suppliedSignature))) {
    return null;
  }

  return { action: actionValue, applicationId, spec };
}

function discordFetch<T>(
  env: ApplicationJobEnv,
  transport: DiscordFetch,
  method: DiscordMethod,
  path: string,
  body: DiscordRequestBody,
  consume: (response: Response) => Promise<T> | T,
): Effect.Effect<T, Error> {
  return sendDiscordRequest(env, transport, method, discordPath(path), body).pipe(
    Effect.flatMap(response => response.redirected || (response.status >= 300 && response.status < 400)
      ? Effect.fail(new Error("Discord request failed"))
      : Effect.tryPromise({ try: async () => consume(response), catch: toError })),
    Effect.mapError(error => error instanceof DiscordRequestError || error instanceof DiscordHttpError ? error : new Error("Discord request failed")),
  );
}

function discordPath(path: string): string {
  if (!path.startsWith("/") || path.includes("..") || /[\r\n]/u.test(path)) {
    throw new Error("Invalid Discord path");
  }

  return path;
}

function discordRequest(
  env: ApplicationJobEnv,
  path: string,
  method: DiscordMethod,
  body: DiscordRequestBody,
  transport: DiscordFetch,
): Effect.Effect<DiscordApiResponse, Error> {
  return discordFetch(env, transport, method, path, body, async (response): Promise<DiscordApiResponse> => {
    if (!response.ok) {
      let code: number | null = null;

      try {
        const parsed = decodeDiscordApiError(await response.json());

        if (Option.isSome(parsed)) code = parsed.value.code;
      } catch {
      }

      throw new DiscordRequestError(response.status, code);
    }

    if (response.status === 204) {
      return null;
    }

    try {
      return decodeDiscordApiResponse(await response.json());
    } catch {
      throw new Error("Discord request failed");
    }
  });

}

function responseId(value: DiscordApiResponse): string {
  if (!isApiObject(value) || value.id === undefined) {
    throw new Error("Discord response did not include an ID");
  }

  return value.id;
}

function messageFromDiscord(value: DiscordApiResponse): DiscordMessage {
  if (!isApiObject(value) || value.id === undefined) {
    throw new Error("Discord response did not include a message ID");
  }

  let message: DiscordMessage = { id: value.id };

  if (value.channel_id !== undefined) {
    message = { ...message, channel_id: value.channel_id };
  }

  if (value.author !== undefined) {
    message = { ...message, author: value.author };
  }

  if (value.content !== undefined) {
    message = { ...message, content: value.content };
  }

  if (value.embeds !== undefined) {
    const embeds: readonly DiscordEmbed[] = value.embeds.map((embed) => (
      embed.footer === undefined ? {} : { footer: embed.footer }
    ));

    message = { ...message, embeds };
  }

  return message;
}

function discordMessageTransport(env: ApplicationJobEnv, transport: DiscordFetch): DiscordMessageTransport {
  return {
    listMessages: (channelId: string, limit: number, options?: DiscordMessagePageOptions) =>
      Effect.flatMap(discordRequest(env, discordMessagesPath(channelId, limit, options), "GET", undefined, transport), value =>
        Effect.try({
          try: () => {
            if (value === null || isApiObject(value)) throw new Error("Discord response did not include messages");

            return value.map(messageFromDiscord);
          },
          catch: toError,
        })),
    createMessage: (channelId: string, payload: DiscordMessagePayload) =>
      Effect.flatMap(discordRequest(env, `/channels/${encodeURIComponent(channelId)}/messages`, "POST", payload, transport), value =>
        Effect.try({ try: () => messageFromDiscord(value), catch: toError })),
    isRefusal: error => error instanceof DiscordRequestError && isDefiniteRefusalStatus(error.status),
    verifyHistoryReadable: discordHistoryReadable(env, transport),
  };
}

function ensureJob(
  jobKey: string,
  kind: string,
  payload: ApplicationJobPayload,
  now: string,
): Effect.Effect<JobRecord, D1Failed, JobsStore> {
  return Effect.flatMap(JobsStore, store => store.create(SYSTEM_ACTOR, {
    id: globalThis.crypto.randomUUID(),
    job_key: jobKey,
    kind,
    payload: JSON.stringify(payload),
    now,
  })).pipe(Effect.map(result => result.job));
}

const REOPEN_BACKOFF_MINUTES = 60;

function enqueueRecoverableJob(env: ApplicationJobEnv, job: JobRecord, now: string): Effect.Effect<void, D1Failed, JobsStore> {
  return Effect.gen(function* () {
    if (job.state === "failed" && (job.attempts >= MAX_JOB_ATTEMPTS || job.error === "Job could not be delivered")) return;

    if (job.state !== "failed") {
      if (job.state === "created") yield* enqueueJob(env, job, now);

      return;
    }

    const jobs = yield* JobsStore;

    const reopened = yield* jobs.reopen(SYSTEM_ACTOR, {
      id: job.id,
      now,
      notBefore: addMinutes(now, -REOPEN_BACKOFF_MINUTES),
      keepAttempts: true,
    });

    if (reopened === null) return;

    yield* enqueueJob(env, reopened, now);
  });
}

function enqueueJob(env: ApplicationJobEnv, job: JobRecord, now: string): Effect.Effect<void, D1Failed, JobsStore> {
  return Effect.gen(function* () {
    if (job.state === "done" || job.state === "failed") {
      return;
    }

    const jobs = yield* JobsStore;
    const reserved = yield* jobs.reserveDispatch(SYSTEM_ACTOR, { id: job.id, now });

    if (reserved === null) {
      return;
    }

    yield* tryExternal("application-jobs.enqueue", () => env.JOBS.send({ id: reserved.id })).pipe(
      Effect.catch(() => recoverApplicationJob("enqueue_release_dispatch", jobs.releaseDispatch(SYSTEM_ACTOR, {
        id: reserved.id,
        attempt: reserved.lease,
        reserved_at: reserved.updated_at,
        updated_at: job.updated_at,
      }))),
    );
  });
}

function claimForWork(job: JobRecord, now: string, onClaim?: JobClaimListener): Effect.Effect<JobRecord | null, D1Failed, JobsStore> {
  if (job.state === "done" || job.state === "failed") {
    return Effect.succeed(null);
  }

  return Effect.flatMap(JobsStore, store => store.claim(SYSTEM_ACTOR, { id: job.id, now }, onClaim));
}

function failIfExhausted(job: JobRecord, now: string, error: string): Effect.Effect<void, never, JobsStore> {
  if (job.attempts < MAX_JOB_ATTEMPTS) return Effect.void;

  return recoverApplicationJob("fail_exhausted_job", Effect.flatMap(JobsStore, store => store.fail(SYSTEM_ACTOR, { id: job.id, attempt: job.lease, now, error })));
}

function claimBoundedJob(
  jobKey: string,
  kind: string,
  applicationId: number,
  now: string,
  failureError: string,
): Effect.Effect<JobRecord | null, D1Failed, JobsStore> {
  return Effect.gen(function* () {
    const job = yield* ensureJob(jobKey, kind, { application_id: applicationId }, now);
    const claimed = yield* claimForWork(job, now);

    if (claimed === null) return null;

    if (claimed.attempts > MAX_JOB_ATTEMPTS) {
      yield* Effect.flatMap(JobsStore, store => store.fail(SYSTEM_ACTOR, { id: claimed.id, attempt: claimed.lease, now, error: failureError }));

      return null;
    }

    return claimed;
  });
}

function requireFenced<A>(operation: string, value: A | null): Effect.Effect<A, D1Failed> {
  return value === null ? failCause(operation, new Error("Application job was fenced")) : Effect.succeed(value);
}

function beginPosting(job: JobRecord, now: string): Effect.Effect<JobRecord, D1Failed, JobsStore> {
  return Effect.flatMap(JobsStore, store => store.startPosting(SYSTEM_ACTOR, { id: job.id, now, attempt: job.lease }))
    .pipe(Effect.flatMap(started => requireFenced("application-jobs.beginPosting", started)));
}

function completeWork(job: JobRecord, now: string, resultRef?: string): Effect.Effect<void, D1Failed, JobsStore> {
  const input: CompleteJobInput = resultRef === undefined
    ? { id: job.id, now, attempt: job.lease }
    : { id: job.id, now, attempt: job.lease, result_ref: resultRef };

  return Effect.flatMap(JobsStore, store => store.complete(SYSTEM_ACTOR, input))
    .pipe(Effect.flatMap(completed => requireFenced("application-jobs.completeWork", completed)), Effect.asVoid);
}

function recordPosting(posting: JobRecord, now: string, result: string): Effect.Effect<void, D1Failed, JobsStore> {
  return Effect.flatMap(JobsStore, store => store.setPostingResult(SYSTEM_ACTOR, { id: posting.id, attempt: posting.lease, now, result_ref: result }))
    .pipe(Effect.flatMap(updated => requireFenced("application-jobs.recordPosting", updated)), Effect.asVoid);
}

function postClaimedMessage(
  env: ApplicationJobEnv,
  posting: JobRecord,
  channelId: string,
  message: DiscordMessagePayload,
  transport: DiscordFetch,
  now: string,
): Effect.Effect<string, D1Failed, JobsStore | PostOnceStore> {
  return Effect.mapError(postOnce(
    { jobId: posting.id, jobKey: posting.job_key, channelId, message },
    {
      ledger: jobLedger(SYSTEM_ACTOR, posting.id, posting.lease, () => now, "Application job was fenced"),
      transport: discordMessageTransport(env, transport),
      botUserId: env.DISCORD_APPLICATION_ID,
    },
  ), cause => new D1Failed({ operation: "application-jobs.postOnce", cause }));
}

interface ParsedReceipt<A> {
  readonly ref: string;
  readonly value: A;
}

const textReceipt = (ref: string | null | undefined): ParsedReceipt<string> | null =>
  ref == null ? null : { ref, value: ref };

const dmReceipt = (ref: string | null | undefined): ParsedReceipt<"sent" | "refused"> | null =>
  ref == null ? null : { ref, value: ref === "refused" ? "refused" : "sent" };

const boundedReceipt = (ref: string | null | undefined): ParsedReceipt<string | null> | null =>
  ref == null ? null : { ref, value: ref === "refused" ? null : ref };

type PostingOutcome<A> =
  | { readonly completed: true; readonly value: A }
  | { readonly completed: false; readonly ref: string; readonly value: A };

function runClaimedPosting<A, R>(
  claimed: JobRecord,
  now: string,
  parseReceipt: (ref: string | null | undefined) => ParsedReceipt<A> | null,
  execute: (posting: JobRecord) => Effect.Effect<PostingOutcome<A>, D1Failed, R>,
  record = false,
): Effect.Effect<A, D1Failed, JobsStore | R> {
  return Effect.gen(function* () {
    const posting = yield* beginPosting(claimed, now);
    const saved = parseReceipt(posting.result_ref);

    if (saved !== null) {
      yield* completeWork(posting, now, saved.ref);

      return saved.value;
    }

    const result = yield* execute(posting);

    if (result.completed) return result.value;

    if (record) yield* recordPosting(posting, now, result.ref);

    yield* completeWork(posting, now, result.ref);

    return result.value;
  });
}

function runPostedJob<A, R>(options: {
  readonly job: JobRecord;
  readonly now: string;
  readonly operation: string;
  readonly notOwned: string;
  readonly parseReceipt: (ref: string | null | undefined) => ParsedReceipt<A> | null;
  readonly execute: (posting: JobRecord) => Effect.Effect<ParsedReceipt<A>, D1Failed, R>;
  readonly record?: boolean;
}): Effect.Effect<A, D1Failed, JobsStore | R> {
  return Effect.gen(function* () {
    const claimed = yield* claimForWork(options.job, options.now);

    if (claimed === null) {
      const existing = yield* Effect.flatMap(JobsStore, store => store.get(SYSTEM_ACTOR, { id: options.job.id }));
      const done = existing?.state === "done" ? options.parseReceipt(existing.result_ref) : null;

      if (done !== null) return done.value;

      return yield* failCause(options.operation, new Error(options.notOwned));
    }

    return yield* runClaimedPosting(
      claimed,
      options.now,
      options.parseReceipt,
      posting => Effect.map(options.execute(posting), result => ({ completed: false as const, ...result })),
      options.record,
    );
  });
}

function postMessageJob(
  env: ApplicationJobEnv,
  job: JobRecord,
  channelId: string,
  message: DiscordMessagePayload,
  transport: DiscordFetch,
  now: string,
): Effect.Effect<string, D1Failed, JobsStore | PostOnceStore> {
  return runPostedJob({
    job,
    now,
    operation: "application-jobs.postMessageJob",
    notOwned: "Application job was not owned",
    parseReceipt: textReceipt,
    execute: posting => Effect.map(postClaimedMessage(env, posting, channelId, message, transport, now), ref => ({ ref, value: ref })),
  });
}

interface BoundedPostOptions {
  readonly jobKey: string;
  readonly kind: string;
  readonly applicationId: number;
  readonly now: string;
  readonly failureError: string;
  readonly failOnTerminal: boolean;
  readonly allowDmRefusal?: boolean;
  readonly send: (posting: JobRecord) => Effect.Effect<string, D1Failed, JobsStore | PostOnceStore>;
}

function postBoundedMessage(options: BoundedPostOptions): Effect.Effect<string | null, D1Failed, JobsStore | PostOnceStore> {
  return Effect.gen(function* () {
    const claimed = yield* claimBoundedJob(options.jobKey, options.kind, options.applicationId, options.now, options.failureError);

    if (claimed === null) return null;

    return yield* runClaimedPosting(claimed, options.now, boundedReceipt, posting => Effect.gen(function* () {
      const sent = yield* Effect.result(options.send(posting));

      if (Result.isSuccess(sent)) return { completed: false as const, ref: sent.success, value: sent.success };

      const error = sent.failure.cause;

      if (options.allowDmRefusal === true && error instanceof DiscordRequestError && error.isDmRefusal) {
        yield* recoverApplicationJob("record_dm_refusal", recordPosting(posting, options.now, "refused"));
        yield* recoverApplicationJob("complete_dm_refusal", completeWork(posting, options.now, "refused"));

        return { completed: true as const, value: null };
      }

      if (options.failOnTerminal && error instanceof Error && isDiscordRefusal(error)) {
        yield* recoverApplicationJob("fail_terminal_post", Effect.flatMap(JobsStore, store => store.fail(SYSTEM_ACTOR, {
          id: posting.id, attempt: posting.lease, now: options.now, error: options.failureError,
        })));
      } else {
        yield* failIfExhausted(posting, options.now, options.failureError);
      }

      return yield* Effect.fail(sent.failure);
    }));
  });
}

function savedThread(value: string | null | undefined) {
  if (value == null) return null;

  const separator = value.indexOf(":");
  const threadId = separator < 0 ? "" : value.slice(separator + 1);

  return isSnowflake(threadId) ? { id: threadId, ref: value } : null;
}

const threadReceipt = (ref: string | null | undefined): ParsedReceipt<string> | null => {
  const saved = savedThread(ref);

  return saved === null ? null : { ref: saved.ref, value: saved.id };
};

const DISCORD_EPOCH_MS = 1_420_070_400_000n;

function matchingPrivateThreads(
  value: Effect.Success<ReturnType<typeof discordRequest>>,
  parentChannelId: string,
  name: string,
  earliest: bigint,
  assigned: ReadonlySet<string>,
  requireParent: boolean,
): Effect.Effect<readonly string[], Error> {
  if (value === null || Array.isArray(value) || !("threads" in value) || value.threads === undefined) {
    return Effect.fail(new Error("Discord response did not include threads"));
  }

  return Effect.succeed(
    value.threads
      .filter(thread =>
        (!requireParent || thread.parent_id === parentChannelId) &&
        thread.name === name &&
        isSnowflake(thread.id) &&
        BigInt(thread.id) >= earliest &&
        !assigned.has(thread.id),
      )
      .map(thread => thread.id),
  );
}

function activeThreadId(
  env: ApplicationJobEnv,
  parentChannelId: string,
  name: string,
  createdAfter: string,
  assigned: ReadonlySet<string>,
  transport: DiscordFetch,
): Effect.Effect<string | null, Error> {
  if (env.DISCORD_GUILD_ID.trim().length === 0) {
    return Effect.fail(new Error("Discord guild ID is missing"));
  }

  const earliest = (BigInt(Date.parse(createdAfter)) - DISCORD_EPOCH_MS) << 22n;

  return Effect.gen(function* () {
    const active = yield* discordRequest(
      env,
      `/guilds/${encodeURIComponent(env.DISCORD_GUILD_ID)}/threads/active`,
      "GET",
      undefined,
      transport,
    );

    const activeMatches = yield* matchingPrivateThreads(active, parentChannelId, name, earliest, assigned, true);

    if (activeMatches.length > 1) return yield* Effect.fail(new Error("Ambiguous active thread lookup"));

    if (activeMatches.length === 1) return activeMatches[0] ?? null;

    const archived = yield* discordRequest(
      env,
      `/channels/${encodeURIComponent(parentChannelId)}/threads/archived/private`,
      "GET",
      undefined,
      transport,
    );

    const archivedMatches = yield* matchingPrivateThreads(archived, parentChannelId, name, earliest, assigned, false);

    if (archivedMatches.length > 1) return yield* Effect.fail(new Error("Ambiguous archived thread lookup"));

    return archivedMatches[0] ?? null;
  });
}

function messageThreadExists(
  env: ApplicationJobEnv,
  cardId: string,
  transport: DiscordFetch,
): Effect.Effect<string | null, Error> {
  return discordRequest(env, `/channels/${encodeURIComponent(cardId)}`, "GET", undefined, transport).pipe(
    Effect.flatMap(value => value !== null && !Array.isArray(value) && "id" in value && value.id === cardId
      ? Effect.succeed(cardId)
      : Effect.fail(new Error("Discord response did not include thread ID"))),
    Effect.catch(error => error instanceof DiscordRequestError && error.status === 404 ? Effect.succeed(null) : Effect.fail(error)),
  );
}

type ApplicationThread = { readonly kind: "private"; readonly applicationId: number } | { readonly kind: "review"; readonly cardId: string };

function createThreadResource(
  env: ApplicationJobEnv,
  job: JobRecord,
  target: ApplicationThread,
  name: string,
  transport: DiscordFetch,
  now: string,
): Effect.Effect<string, D1Failed, ApplicationStore | JobsStore> {
  const parent = target.kind === "private" ? env.DISCORD_APPLY_CHANNEL_ID : env.DISCORD_APPLICATIONS_CHANNEL_ID;

  return runPostedJob({
    job,
    now,
    operation: "application-jobs.createThread",
    notOwned: target.kind === "private" ? "Application thread job was not owned" : "Application review-thread job was not owned",
    parseReceipt: threadReceipt,
    record: true,
    execute: posting => Effect.gen(function* () {
      let threadId: string | null = null;

      if (posting.attempts > 1) {
        if (target.kind === "private") {
          const assigned = new Set(yield* listAssignedThreadIds(SYSTEM_ACTOR, { id: target.applicationId }));

          threadId = yield* external("application-jobs.activeThreadId", activeThreadId(env, parent, name, job.created_at, assigned, transport));
        } else {
          threadId = yield* external("application-jobs.messageThreadExists", messageThreadExists(env, target.cardId, transport));
        }
      }

      if (threadId === null) {
        const base = `/channels/${encodeURIComponent(parent)}`;
        const path = target.kind === "private" ? `${base}/threads` : `${base}/messages/${encodeURIComponent(target.cardId)}/threads`;

        const body = target.kind === "private"
          ? { name, type: 12 as const, auto_archive_duration: 10080 as const, invitable: false as const }
          : { name, auto_archive_duration: 10080 as const };

        const created = yield* external("application-jobs.createThread", discordRequest(env, path, "POST", body, transport));
        threadId = yield* trySync("application-jobs.responseId", () => responseId(created));
      }

      return { ref: `${parent}:${threadId}`, value: threadId };
    }),
  });
}

function addThreadMember(
  env: ApplicationJobEnv,
  threadId: string,
  userId: string,
  transport: DiscordFetch,
): Effect.Effect<void, Error> {
  return Effect.asVoid(discordRequest(
    env,
    `/channels/${encodeURIComponent(threadId)}/thread-members/${encodeURIComponent(userId)}`,
    "PUT",
    undefined,
    transport,
  ));
}

function addPrivateThreadMembers(
  env: ApplicationJobEnv,
  threadId: string,
  applicantId: string,
  transport: DiscordFetch,
): Effect.Effect<readonly string[], D1Failed, ApplicationStore> {
  return Effect.gen(function* () {
    const staffIds = yield* listApplicationStaff(SYSTEM_ACTOR);
    const memberIds = new Set<string>([applicantId, ...staffIds.filter(isSnowflake)]);

    for (const memberId of memberIds) {
      yield* external("application-jobs.addThreadMember", addThreadMember(env, threadId, memberId, transport));
    }

    return [...memberIds];
  });
}

function memberIsInGuild(env: ApplicationJobEnv, userId: string, transport: DiscordFetch): Effect.Effect<boolean, Error> {
  return discordFetch(
    env,
    transport,
    "GET",
    `/guilds/${encodeURIComponent(env.DISCORD_GUILD_ID)}/members/${encodeURIComponent(userId)}`,
    undefined,
    async (response) => {
      if (response.status === 404) {
        return false;
      }

      if (!response.ok) throw await discordHttpError(response);

      return true;
    },
  );
}

function openApplicationDm(env: ApplicationJobEnv, application: ApplicationRecord, transport: DiscordFetch) {
  return external("application-jobs.openDm",
    discordRequest(env, "/users/@me/channels", "POST", { recipient_id: application.discord_user_id }, transport))
    .pipe(Effect.flatMap(created => trySync("application-jobs.responseId", () => responseId(created))));
}

function sendApplicationDm(
  env: ApplicationJobEnv,
  application: ApplicationRecord,
  threadId: string | null,
  transport: DiscordFetch,
  now: string,
): Effect.Effect<"sent" | "refused", D1Failed, ApplicationStore | JobsStore | PostOnceStore> {
  return Effect.flatMap(
    ensureJob(
      `application:${application.id}:${threadId === null ? "welcome-dm" : "dm"}`,
      threadId === null ? "application_welcome_dm" : "application_dm",
      { application_id: application.id },
      now,
    ),
    job => runPostedJob({
      job,
      now,
      operation: threadId === null ? "application-jobs.sendWelcomeDm" : "application-jobs.sendApplicantDm",
      notOwned: threadId === null ? "Application welcome DM job was not owned" : "Application DM job was not owned",
      parseReceipt: dmReceipt,
      execute: posting => Effect.gen(function* () {
        const sent = yield* Effect.result(Effect.gen(function* () {
          const channel = yield* openApplicationDm(env, application, transport);

          return yield* postClaimedMessage(env, posting, channel, threadId === null ? decisionPayload(application, "accepted") : {
            content: `Your application thread: https://discord.com/channels/${env.DISCORD_GUILD_ID}/${threadId}`,
            allowed_mentions: { parse: [] },
          }, transport, now);
        }));

        if (Result.isFailure(sent)) {
          const error = sent.failure.cause;

          if (!(error instanceof DiscordRequestError && error.isDmRefusal)) {
            if (threadId !== null) yield* recoverApplicationJob("mark_applicant_dm_failed", setApplicantDmStatus(SYSTEM_ACTOR, { id: application.id, status: "failed" }));

            return yield* Effect.fail(sent.failure);
          }

          yield* recordPosting(posting, now, "refused");

          return { ref: "refused", value: "refused" as const };
        }

        return { ref: sent.success, value: "sent" as const };
      }),
    }),
  );
}

function choiceLabel(key: string, value: string): string {
  const question = questions.find((candidate) => candidate.key === key);

  return question === undefined ? value : answerLabel(question, value);
}

const TEAM_MOVES = { yes: "OK", prefer: "OK, prefers to stay with friends", no: "Must raid with certain people" } as const;

function teamMoves(answer: string | undefined): string {
  return answer === "yes" || answer === "prefer" || answer === "no" ? TEAM_MOVES[answer] : "Not asked";
}

const ANSWER_LABELS = {
  position: "Posting",
  posting: "Posting answer",
  history: "Raid story",
  followup: "Follow-up",
  age: "Age",
  timezone: "Time zone",
  schedule: "Schedule",
  availability: "Availability",
  teams: "Two teams",
  class: "Class",
  role: "Role",
  character: "Character",
  experience: "Experience",
  capability: "Role and prep",
  preparation: "Weekly prep",
  conduct: "Let a group down",
  loot: "Loot",
  teamwork: "Teamwork",
  feedback: "Feedback",
  source: "Found us",
} as const satisfies Record<QuestionKey, string>;

function answerText(application: ApplicationRecord): string[] {
  const lines: string[] = [];

  for (const question of questions) {
    const answer = application.answers[question.key] ?? "Not supplied";
    const displayAnswer = answerLabel(question, answer);
    const label = question.key === "followup" ? `Follow-up: ${questionTitle(question, application.followup)}` : ANSWER_LABELS[question.key];

    lines.push(`**Q${question.number} · ${label}**\n${displayAnswer}`);
  }

  for (const key of LEGACY_QUESTION_KEYS) {
    const answer = application.answers[key];

    if (answer !== undefined) lines.push(`**Earlier form · ${ANSWER_LABELS[key]}:** ${applicationCopy[`${key}.question`]}\n${answer}`);
  }

  return lines;
}

const MAX_MESSAGE_EMBEDS = 10;

const MAX_MESSAGE_EMBED_TEXT = 6_000;

const ANSWER_PIECE = 2_000;

function embedSize(embed: DiscordEmbed): number {
  return (embed.title?.length ?? 0) + (embed.description?.length ?? 0);
}

function pieces(line: string): string[] {
  const parts: string[] = [];

  for (let offset = 0; offset < line.length; offset += ANSWER_PIECE) parts.push(line.slice(offset, offset + ANSWER_PIECE));

  return parts;
}

function packAnswers(header: DiscordEmbed, lines: readonly string[]): DiscordEmbed[][] {
  let message: DiscordEmbed[] = [header];
  const messages = [message];
  let text = "";
  const used = () => message.reduce((total, embed) => total + embedSize(embed), 0);

  const close = () => {
    if (text !== "") message.push({ description: text });
    text = "";
  };

  for (const piece of lines.flatMap(pieces)) {
    const joined = text === "" ? piece : `${text}\n\n${piece}`;

    if (joined.length <= MAX_EMBED_DESCRIPTION_LENGTH && used() + joined.length <= MAX_MESSAGE_EMBED_TEXT) {
      text = joined;
      continue;
    }

    close();

    if (message.length >= MAX_MESSAGE_EMBEDS || used() + piece.length > MAX_MESSAGE_EMBED_TEXT) {
      message = [];
      messages.push(message);
    }

    text = piece;
  }

  close();

  return messages;
}

function statusLabel(application: ApplicationRecord): string {
  return Match.value(application.status).pipe(
    Match.when("awaiting_join", () => "Waiting for them to join the server"),
    Match.when("unclaimed", () => "Never joined (seven days)"),
    Match.when("accepted", () => `Accepted · ${acceptanceRoles(application).rank} setup running or done${filedText(application)}`),
    Match.when("declined", () => `${application.decision_message === null ? "Closed without a decision · the applicant wasn't told" : "Declined"}${filedText(application)}`),
    Match.orElse(() => application.waiting_since === null ? "Open" : `Open · waiting on the applicant since ${shortDate(application.waiting_since)}`),
  );
}

function filedText(application: ApplicationRecord): string {
  return application.archived_at === null ? "" : ` · archived ${shortDate(application.archived_at)}`;
}

const SHORT_DATE = new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", month: "short", day: "numeric" });

function shortDate(iso: string): string {
  return SHORT_DATE.format(new Date(iso));
}

function applicantNoticeText(application: ApplicationRecord): string {
  if (application.status === "accepted") {
    return application.joined_at === null
      ? `Not told in Discord yet: they have not joined the server. Saved rank: ${acceptanceRoles(application).rank}. Their roles and thread are waiting for them.`
      : `Told in their private thread. ${acceptedRoleText(application)}.`;
  }

  if (application.status === "declined") {
    return application.thread_id === null
      ? "Not told in Discord: they never joined the server. Their status page shows the decision."
      : "Told in their private thread.";
  }

  return "Not told anything yet: no decision recorded.";
}

function ageText(answer: string | undefined): string {
  if (answer === "yes" || answer === "18+") return `${MINIMUM_AGE} or older (earlier form)`;
  const age = answer === undefined ? null : ageInYears(answer);

  return age === null || age < MINIMUM_AGE ? "Needs a human check" : String(age);
}

function metadataText(application: ApplicationRecord): string {
  const age = ageText(application.answers.age);
  const timeZone = application.answers.timezone ?? "Not supplied";
  const schedule = application.answers.schedule === "both" ? "Eligible" : "Not both nights, check for Reserve";
  const teams = teamMoves(application.answers.teams);
  const role = application.answers.role === undefined ? "Not supplied" : choiceLabel("role", application.answers.role);
  const posting = application.answers.position === undefined ? "Not supplied" : choiceLabel("position", application.answers.position);
  const className = application.answers.class === undefined ? "Not supplied" : choiceLabel("class", application.answers.class);
  const thread = application.thread_id === null ? "Not ready" : `<#${application.thread_id}>`;

  const consent = application.consent_at === null
    ? "Consent: not recorded"
    : `Consent: yes, ${application.consent_at}`;

  const lootPolicyAgreement = application.loot_policy_agreed_at === null || application.loot_policy_version === null
    ? "Loot policy: agreement not recorded"
    : `Loot policy: agreed to v${application.loot_policy_version}, ${application.loot_policy_agreed_at}`;

  const addonAgreement = application.addon_agreed_at === null
    ? "Guild addon: not recorded"
    : `Guild addon: agreed, ${application.addon_agreed_at}`;

  return [
    `Application #${application.id} · ${application.discord_username} (${application.discord_user_id})`,
    `Posting: ${posting} · Class: ${className} · Role: ${role} · Character: ${application.answers.character ?? "Not supplied"}`,
    `Age: ${age} · Time zone: ${timeZone} · Schedule: ${schedule} · Team moves: ${teams}`,
    `Status: ${statusLabel(application)}`,
    consent,
    lootPolicyAgreement,
    addonAgreement,
    `Verified Discord identity: yes · Private thread: ${thread}`,
    `Reviews recorded: ${application.human_review_count}`,
    "Actions are in this card's thread.",
    applicantNoticeText(application),
    "You need your own review before Accept or Decline. Another officer's review unlocks the buttons, but it doesn't count as yours.",
    "Check region, faction, ruleset, real duties, and open spots yourself.",
  ].join("\n");
}

function actionRows(application: ApplicationRecord, buttons: readonly string[]): NonNullable<DiscordMessagePayload["components"]> {
  const closed = application.status === "accepted" || application.status === "declined";
  const awaitingFirstReview = application.human_review_count === 0;

  return [
    {
      type: 1,
      components: [
        { type: 2, style: 1, label: "Record review", custom_id: buttons[0], disabled: closed },
        { type: 2, style: 1, label: "View assistant draft", custom_id: buttons[1], disabled: closed },
        { type: 2, style: 1, label: "Ask", custom_id: buttons[2], disabled: closed },
        { type: 2, style: 2, label: "Join applicant thread", custom_id: buttons[6], disabled: closed || application.thread_id === null },
      ],
    },
    {
      type: 1,
      components: [
        { type: 2, style: 3, label: "Accept", custom_id: buttons[3], disabled: closed || awaitingFirstReview },
        { type: 2, style: 4, label: "Decline", custom_id: buttons[4], disabled: closed || awaitingFirstReview },
        { type: 2, style: 2, label: "Archive", custom_id: buttons[5], disabled: application.archived_at !== null },
      ],
    },
  ];
}

function cardParts(application: ApplicationRecord): readonly [DiscordMessagePayload, ...DiscordMessagePayload[]] {
  const header = {
    title: `Application #${application.id} · original answers`,
    description: metadataText(application),
  };

  const [firstEmbeds = [header], ...moreEmbeds] = packAnswers(header, answerText(application));

  const first: DiscordMessagePayload = {
    embeds: firstEmbeds,
    allowed_mentions: { parse: [] },
  };

  const remainder = moreEmbeds.map((embeds, index): DiscordMessagePayload => ({
    content: `Application #${application.id} · answers, part ${index + 2}`,
    embeds,
    allowed_mentions: { parse: [] },
  }));

  return [first, ...remainder];
}

function processCard(
  env: ApplicationJobEnv,
  application: ApplicationRecord,
  transport: DiscordFetch,
  now: string,
): Effect.Effect<void, D1Failed, ApplicationStore | JobsStore | PostOnceStore> {
  return Effect.gen(function* () {
    const [first, ...parts] = cardParts(application);

    const firstPartJob = yield* ensureJob(
      `application:${application.id}:card:0`,
      "application_card_part",
      { application_id: application.id, part: 0 },
      now,
    );

    const firstResultRef = yield* postMessageJob(
      env,
      firstPartJob,
      env.DISCORD_APPLICATIONS_CHANNEL_ID,
      first,
      transport,
      now,
    );

    const cardId = firstResultRef.split(":").at(-1) ?? "";

    if (!isSnowflake(cardId)) {
      return yield* failCause("application-jobs.processCard", new Error("Application card post did not return a message ID"));
    }

    if (application.card_id !== cardId) {
      yield* setCard(SYSTEM_ACTOR, { id: application.id, cardId });
    }

    const reviewThreadJob = yield* ensureJob(
      `application:${application.id}:review-thread`,
      "application_review_thread",
      { application_id: application.id },
      now,
    );

    const reviewThreadId = yield* createThreadResource(
      env,
      reviewThreadJob,
      { kind: "review", cardId },
      applicantName(application),
      transport,
      now,
    );

    if (application.review_thread_id !== reviewThreadId) {
      yield* setReviewThread(SYSTEM_ACTOR, {
        id: application.id,
        reviewThreadId,
      });
    }

    const withThreads = { ...application, card_id: cardId, review_thread_id: reviewThreadId };

    yield* postThreadActions(env, withThreads, transport, now).pipe(
      Effect.catch(() => Effect.sync(() => { console.warn(JSON.stringify({ event: "application_thread_actions", outcome: "post_failed", application_id: application.id })); })),
    );
    yield* postOfficerLink(env, withThreads, transport, now).pipe(
      Effect.catch(() => Effect.sync(() => { console.warn(JSON.stringify({ event: "application_officer_link", outcome: "post_failed", application_id: application.id })); })),
    );

    for (const [offset, part] of parts.entries()) {
      const index = offset + 1;

      const partJob = yield* ensureJob(
        `application:${application.id}:card:${index}`,
        "application_card_part",
        { application_id: application.id, part: index },
        now,
      );

      yield* postMessageJob(env, partJob, reviewThreadId, part, transport, now);
    }
  });
}

function refreshApplicationCard(
  env: ApplicationJobEnv,
  application: ApplicationRecord,
  transport: DiscordFetch,
): Effect.Effect<void, D1Failed, ApplicationJobStore> {
  return Effect.gen(function* () {
    const cardId = application.card_id;

    if (cardId === null) return;

    const first = cardParts(application)[0];

    yield* external("application-jobs.refreshCard", discordRequest(
      env,
      `/channels/${encodeURIComponent(env.DISCORD_APPLICATIONS_CHANNEL_ID)}/messages/${encodeURIComponent(cardId)}`,
      "PATCH",
      { ...first, components: [] },
      transport,
    ));
    yield* refreshThreadActions(env, application, transport);
  });
}

function threadActionsKey(applicationId: number): string {
  return `application:${applicationId}:thread-actions`;
}

async function threadActionsPayload(env: ApplicationJobEnv, application: ApplicationRecord): Promise<DiscordMessagePayload> {
  const buttons = await Promise.all([
    createApplicationComponentId("review", application.id, env.FORM_SECRET),
    createApplicationComponentId("view", application.id, env.FORM_SECRET),
    createApplicationComponentId("ask", application.id, env.FORM_SECRET),
    createApplicationComponentId("accept", application.id, env.FORM_SECRET),
    createApplicationComponentId("decline", application.id, env.FORM_SECRET),
    createApplicationComponentId("archive", application.id, env.FORM_SECRET),
    createApplicationComponentId("join", application.id, env.FORM_SECRET),
  ]);

  return {
    content: `**Officer actions · ${applicantName(application)}**\nReview, ask, and decide here.`,
    components: actionRows(application, buttons),
    allowed_mentions: { parse: [] },
  };
}

function postThreadActions(env: ApplicationJobEnv, application: ApplicationRecord, transport: DiscordFetch, now: string): Effect.Effect<void, D1Failed, JobsStore | PostOnceStore> {
  return Effect.gen(function* () {
    if (application.review_thread_id === null || application.archived_at !== null) return;
    const reviewThreadId = application.review_thread_id;
    const payload = yield* tryExternal("application-jobs.threadActionsPayload", () => threadActionsPayload(env, application));

    const posted = yield* postBoundedMessage({
      jobKey: threadActionsKey(application.id),
      kind: "application_thread_actions",
      applicationId: application.id,
      now,
      failureError: "Application thread actions failed",
      failOnTerminal: false,
      send: posting => postClaimedMessage(env, posting, reviewThreadId, payload, transport, now),
    });

    if (posted !== null) yield* pinThreadActions(env, posted, transport);
  });
}

function pinThreadActions(env: ApplicationJobEnv, ref: string, transport: DiscordFetch): Effect.Effect<void> {
  const [channel, message] = ref.split(":");

  if (channel === undefined || message === undefined) return Effect.void;

  return discordRequest(env, `/channels/${encodeURIComponent(channel)}/pins/${encodeURIComponent(message)}`, "PUT", undefined, transport).pipe(
    Effect.asVoid,
    Effect.catch(() => Effect.sync(() => {
      console.warn(JSON.stringify({ event: "application_thread_actions", outcome: "pin_failed" }));
    })),
  );
}

function postOfficerLink(env: ApplicationJobEnv, application: ApplicationRecord, transport: DiscordFetch, now: string): Effect.Effect<void, D1Failed, JobsStore | PostOnceStore> {
  if (application.thread_id === null || application.review_thread_id === null || application.archived_at !== null) return Effect.void;
  const threadId = application.thread_id;
  const reviewThreadId = application.review_thread_id;

  return postBoundedMessage({
    jobKey: `application:${application.id}:officer-link`,
    kind: "application_officer_link",
    applicationId: application.id,
    now,
    failureError: "Application officer link failed",
    failOnTerminal: false,
    send: posting => postClaimedMessage(env, posting, threadId, {
      content: `Officers: the buttons for this application are in <#${reviewThreadId}>.`,
      allowed_mentions: { parse: [] },
    }, transport, now),
  }).pipe(Effect.asVoid);
}

function threadActionsRef(applicationId: number): Effect.Effect<{ readonly channel: string; readonly message: string } | null, D1Failed, ApplicationJobStore> {
  return Effect.flatMap(ApplicationJobStore, store => store.readJobResultRef(threadActionsKey(applicationId))).pipe(
    Effect.map(resultRef => {
      const [channel, message] = resultRef?.split(":") ?? [];

      return channel === undefined || message === undefined ? null : { channel, message };
    }),
  );
}

function refreshThreadActions(env: ApplicationJobEnv, application: ApplicationRecord, transport: DiscordFetch): Effect.Effect<void, D1Failed, ApplicationJobStore> {
  return Effect.gen(function* () {
    const ref = yield* threadActionsRef(application.id);

    if (ref === null) return;
    const payload = yield* tryExternal("application-jobs.threadActionsPayload", () => threadActionsPayload(env, application));
    yield* external("application-jobs.refreshThreadActions",
      discordRequest(env, `/channels/${encodeURIComponent(ref.channel)}/messages/${encodeURIComponent(ref.message)}`, "PATCH", payload, transport));
  }).pipe(
    Effect.catch(failed => {
      console.warn(JSON.stringify({ event: "application_thread_actions", outcome: "refresh_failed", application_id: application.id }));
      const error = failed.cause;

      return error instanceof Error && isDiscordRefusal(error) ? Effect.void : Effect.fail(failed);
    }),
  );
}

function processThread(
  env: ApplicationJobEnv,
  application: ApplicationRecord,
  transport: DiscordFetch,
  now: string,
): Effect.Effect<void, D1Failed, ApplicationStore | JobsStore | PostOnceStore> {
  return Effect.gen(function* () {
    const threadJob = yield* ensureJob(
      `application:${application.id}:thread`,
      "application_thread",
      { application_id: application.id },
      now,
    );

    const threadId = yield* createThreadResource(
      env,
      threadJob,
      { kind: "private", applicationId: application.id },
      applicantName(application),
      transport,
      now,
    );

    if (application.thread_id !== threadId) {
      yield* setThread(SYSTEM_ACTOR, { id: application.id, threadId, now });
    }

    yield* addPrivateThreadMembers(env, threadId, application.discord_user_id, transport);

    const notificationJob = yield* ensureJob(
      `${threadJob.job_key}:post`,
      "application_thread_post",
      { application_id: application.id },
      now,
    );

    const notification: DiscordMessagePayload = {
      content: `<@${application.discord_user_id}>\nRecruitment will talk with you here. Keep anything about your application in this thread.`,
      embeds: [{
        title: "Your application thread",
        description: "Recruitment will talk with you here. Keep anything about your application in this thread.",
      }],
      allowed_mentions: { parse: [], users: [application.discord_user_id] },
    };

    const posted = yield* Effect.result(postMessageJob(env, notificationJob, threadId, notification, transport, now));

    if (Result.isFailure(posted)) {
      yield* recoverApplicationJob("mark_applicant_mention_failed", setApplicantMentionStatus(SYSTEM_ACTOR, { id: application.id, status: "failed" }));

      return yield* Effect.fail(posted.failure);
    }

    yield* setApplicantMentionStatus(SYSTEM_ACTOR, { id: application.id, status: "sent" });
  });
}

function processApplyCreated(
  env: ApplicationJobEnv,
  application: ApplicationRecord,
  transport: DiscordFetch,
  now: string,
): Effect.Effect<void, D1Failed, ApplicationStore | JobsStore | PostOnceStore> {
  return Effect.gen(function* () {
    const member = yield* external("application-jobs.memberIsInGuild", memberIsInGuild(env, application.discord_user_id, transport));

    if (member) {
      yield* setJoinState(SYSTEM_ACTOR, { id: application.id, status: "open", now });
      const refreshed = yield* getApplication(SYSTEM_ACTOR, { id: application.id });

      if (refreshed === null) {
        return;
      }

      yield* processThread(env, refreshed, transport, now);
    } else {
      yield* setJoinState(SYSTEM_ACTOR, { id: application.id, status: "awaiting_join", now });
    }

    const refreshed = yield* getApplication(SYSTEM_ACTOR, { id: application.id });

    if (refreshed === null || refreshed.status === "unclaimed") {
      return;
    }

    yield* processCard(env, refreshed, transport, now);

    const summaryJob = yield* ensureJob(
      `application:${application.id}:summary`,
      "summarize_application",
      { application_id: application.id },
      now,
    );

    yield* enqueueJob(env, summaryJob, now);

    if (member && refreshed.thread_id !== null) {
      const status = yield* sendApplicationDm(env, refreshed, refreshed.thread_id, transport, now);
      yield* setApplicantDmStatus(SYSTEM_ACTOR, { id: refreshed.id, status });
    }
  });
}

function summaryText(summary: AssistantSummary): string {
  const lines = [summary.summary];

  if (summary.strengths.length > 0) {
    lines.push("", "Strengths");

    for (const evidence of summary.strengths) {
      lines.push(`· Q${evidence.question} · ${evidence.kind} · ${evidence.text} · ${evidence.extract}`);
    }
  }

  if (summary.concerns.length > 0) {
    lines.push("", "Concerns");

    for (const evidence of summary.concerns) {
      lines.push(`· Q${evidence.question} · ${evidence.kind} · ${evidence.text} · ${evidence.extract}`);
    }
  }

  if (summary.questions.length > 0) {
    lines.push("", "Questions for an officer");

    for (const question of summary.questions) {
      lines.push(`· ${question}`);
    }
  }

  return lines.join("\n").slice(0, MAX_DISCORD_EMBED_DESCRIPTION);
}

function summaryResponse(application: ApplicationRecord, saved: boolean): Response {
  const lead = saved ? "Review saved. " : "";

  if (application.summary === null) {
    return ephemeral(`${lead}No assistant summary this time, so go by the original answers.`);
  }

  return Response.json({
    type: 4,
    data: {
      content: `${lead}Only you can see this draft.`,
      embeds: [{ title: "Draft by assistant", description: summaryText(application.summary) }],
      flags: 64,
      allowed_mentions: { parse: [] },
    },
  });
}

function processSummarize(
  env: ApplicationJobEnv,
  application: ApplicationRecord,
  now: string,
): Effect.Effect<void, D1Failed, ApplicationStore | JobsStore | ModelUsageStore> {
  return Effect.gen(function* () {
    let summary: AssistantSummary | null = null;
    const modelConfig = env.modelConfig;

    if (modelConfig !== undefined) {
      const reserved = yield* Effect.flatMap(JobsStore, store => store.reserveDailyAiCall(SYSTEM_ACTOR, {
        kind: "summarize_application",
        now,
        limit: APPLICATION_AI_DAILY_LIMITS.summary,
      })).pipe(Effect.catch(() => Effect.succeed(false)));

      if (reserved) {
        summary = yield* summarizeApplication(application.answers, application.followup, modelConfig);
      }
    }

    if (summary !== null || application.summary === null) {
      yield* saveAssistantSummary(SYSTEM_ACTOR, { id: application.id, summary });
    }
  });
}

function processAsk(
  env: ApplicationJobEnv,
  application: ApplicationRecord,
  parentJob: JobRecord,
  payload: ApplicationAskPayload,
  transport: DiscordFetch,
  now: string,
): Effect.Effect<void, D1Failed, ApplicationJobStore | JobsStore | PostOnceStore> {
  return Effect.gen(function* () {
    const askJobKey = `${parentJob.job_key}:post`;
    const isOpen = (application.status === "open" || application.status === "awaiting_join") && application.archived_at === null;

    if (!isOpen) {
      const existingReceipt = yield* Effect.flatMap(ApplicationJobStore, store => store.readJobResultRef(askJobKey));

      if (existingReceipt == null) return;
    }

    const threadId = application.thread_id;

    if (threadId === null) {
      return yield* failCause("application-jobs.processAsk", new Error("Application thread is not ready"));
    }

    const message = payload.message;
    const askedBy = payload.asked_by ?? "";

    yield* Effect.flatMap(ApplicationJobStore, store => store.insertQuestion({
      applicationId: application.id,
      jobKey: parentJob.job_key,
      askedBy,
      question: message,
      askedAt: now,
    }));
    const askJob = yield* ensureJob(askJobKey, "application_ask_post", { application_id: application.id }, now);

    const posted = yield* postMessageJob(
      env,
      askJob,
      threadId,
      addressedTo(application, {
        content: `Question from recruitment:\n${message}\n\nJust reply in this thread. We get pinged when you answer.`,
      }),
      transport,
      now,
    );

    yield* Effect.flatMap(ApplicationJobStore, store => store.setQuestionMessageId(posted.split(":").at(-1) ?? null, parentJob.job_key));

    yield* queueCardRefresh(env, application.id, `ask:${parentJob.id}`, now);

    yield* postQuestionNotice(env, application, `${parentJob.job_key}:notify`, message, transport, now);
  });
}

function postQuestionNotice(
  env: ApplicationJobEnv, application: ApplicationRecord, jobKey: string, message: string, transport: DiscordFetch, now: string,
): Effect.Effect<void, D1Failed, JobsStore | PostOnceStore> {
  const thread = application.review_thread_id;

  if (thread === null || application.archived_at !== null) return Effect.void;

  return postBoundedMessage({
    jobKey,
    kind: "application_ask_notify",
    applicationId: application.id,
    now,
    failureError: "Application question notice failed",
    failOnTerminal: true,
    send: posting => postClaimedMessage(env, posting, thread, {
      content: `Recruitment asked **${applicantName(application)}** a follow-up:\n${quoted(message)}\nYou'll get pinged here when they answer.`,
      allowed_mentions: { parse: [] },
    }, transport, now),
  }).pipe(Effect.asVoid);
}

function archiveNow(env: ApplicationJobEnv, application: ApplicationRecord, actor: string, reason: string | null, context: WaitUntilContext): Effect.Effect<Response, never, ApplicationStore | JobsStore> {
  return Effect.gen(function* () {
    const archived = yield* Effect.result(archiveApplication({ member_id: actor }, { id: application.id, reason, now: nowIso() }));

    if (Result.isFailure(archived)) {
      return ephemeral("The application service didn't answer. Try again in a minute.");
    }

    if (!archived.success) return ephemeral("This application is already archived.");

    yield* deferWork(context, recoverApplicationJob("queue_archive_file", Effect.gen(function* () {
      const file = yield* ensureJob(`application:${application.id}:file`, "application_file", { application_id: application.id }, nowIso());

      yield* enqueueJob(env, file, nowIso());
    })));

    const where = env.DISCORD_APPLICATION_ARCHIVE_CHANNEL_ID === undefined ? "" : ` The card moves to <#${env.DISCORD_APPLICATION_ARCHIVE_CHANNEL_ID}> and the officer thread closes.`;
    const closed = reason === null ? "" : " It's closed without a decision; the applicant isn't told and can apply again.";

    return ephemeral(`Archived.${closed}${where}`);
  });
}

function archiveThread(env: ApplicationJobEnv, threadId: string | null, transport: DiscordFetch): Effect.Effect<void, D1Failed> {
  if (threadId === null) return Effect.void;

  return external("application-jobs.archiveThread",
    discordRequest(env, `/channels/${encodeURIComponent(threadId)}`, "PATCH", { archived: true }, transport)).pipe(
    Effect.asVoid,
    Effect.catch(failed => failed.cause instanceof Error && isDiscordRefusal(failed.cause) ? Effect.void : Effect.fail(failed)),
  );
}

function processFile(env: ApplicationJobEnv, application: ApplicationRecord, transport: DiscordFetch, now: string): Effect.Effect<void, D1Failed, ApplicationJobStore | ApplicationStore | JobsStore | PostOnceStore> {
  return Effect.gen(function* () {
    const archiveChannel = env.DISCORD_APPLICATION_ARCHIVE_CHANNEL_ID;

    if (application.archived_at === null) return;

    if (archiveChannel === undefined || application.card_id === null) {
      yield* refreshApplicationCard(env, application, transport);

      return;
    }

    const [card] = cardParts(application);

    const thread = application.review_thread_id === null ? "" : `Officer thread: <#${application.review_thread_id}>`;
    const postJob = yield* ensureJob(`application:${application.id}:file-post`, "application_file_post", { application_id: application.id }, now);

    yield* postMessageJob(env, postJob, archiveChannel, { content: thread, embeds: card.embeds ?? [], allowed_mentions: { parse: [] } }, transport, now);

    const actions = yield* threadActionsRef(application.id);

    if (actions !== null) {
      yield* external("application-jobs.deleteDiscordResource",
        deleteDiscordResource(env, `/channels/${encodeURIComponent(actions.channel)}/messages/${encodeURIComponent(actions.message)}`, transport));
    }

    yield* archiveThread(env, application.review_thread_id, transport);
    yield* archiveThread(env, application.thread_id, transport);

    const refs = new Set((yield* listDiscordPostRefs(SYSTEM_ACTOR, { id: application.id }))
      .filter(entry => !THREAD_JOB_KINDS.has(entry.kind))
      .map(entry => entry.ref));

    refs.add(`${env.DISCORD_APPLICATIONS_CHANNEL_ID}:${application.card_id}`);

    for (const ref of refs) {
      const [channel, message] = ref.split(":");

      if (channel !== env.DISCORD_APPLICATIONS_CHANNEL_ID || message === undefined) continue;
      yield* external("application-jobs.deleteDiscordResource",
        deleteDiscordResource(env, `/channels/${encodeURIComponent(channel)}/messages/${encodeURIComponent(message)}`, transport));
    }

    yield* clearCard(SYSTEM_ACTOR, { id: application.id });
  });
}

function queueCardRefresh(env: ApplicationJobEnv, applicationId: number, reason: string, now: string): Effect.Effect<void, D1Failed, JobsStore> {
  return Effect.gen(function* () {
    const refresh = yield* ensureJob(`application:${applicationId}:card-refresh:${reason}`, "application_refresh_card", { application_id: applicationId }, now);

    yield* enqueueJob(env, refresh, now);
  });
}

const ANSWER_WINDOW_DAYS = 14;

const ANSWER_PAGE_LIMIT = 50;

const MAX_ANSWER_PAGES = 20;

const THREAD_JOB_KINDS = new Set(["application_thread", "application_review_thread"]);

const MAX_ANSWER_LENGTH = 1_500;

const MAX_DISCORD_CONTENT = 2_000;

function quoted(text: string): string {
  return text.split("\n").map(line => `> ${line}`).join("\n");
}

interface Team {
  readonly roles: readonly string[];
  readonly mentions: string;
}

function reviewers(env: ApplicationJobEnv): Team {
  const roles = [...new Set([env.DISCORD_GM_ROLE_ID, roleMap(env.DISCORD_DUTY_ROLE_IDS)["recruitment"]]
    .flatMap(role => role === undefined || role === "" || role === env.DISCORD_GUILD_ID ? [] : [role]))];

  return { roles, mentions: roles.map(role => `<@&${role}> `).join("") };
}

export function maintainApplicantAnswers(
  env: ApplicationJobEnv,
  transport: DiscordFetch,
  now: string,
): Effect.Effect<void, D1Failed, ApplicationJobStore | ApplicationStore | JobsStore | PostOnceStore> {
  return Effect.gen(function* () {
    const since = new Date(Date.parse(now) - ANSWER_WINDOW_DAYS * 86_400_000).toISOString();

    const open = yield* Effect.gen(function* () {
      const store = yield* ApplicationJobStore;
      const rows = yield* store.listOpenQuestions(since);

      if (rows.length > 0) {
        yield* store.markQuestionsChecked(now, JSON.stringify(rows.map(question => question.id)));
      }

      return rows;
    });

    const byApplication = new Map<number, OpenQuestionRow[]>();

    for (const question of open) {
      byApplication.set(question.application_id, [...(byApplication.get(question.application_id) ?? []), question]);
    }


    for (const questions of byApplication.values()) {
      const ordered = yield* trySync("application-jobs.sortQuestions", () =>
        [...questions].sort((left, right) => (BigInt(left.message_id) < BigInt(right.message_id) ? -1 : BigInt(left.message_id) > BigInt(right.message_id) ? 1 : left.id - right.id)));

      const first = ordered[0];

      if (first === undefined) continue;

      yield* recoverApplicationJob("maintain_applicant_answers", Effect.gen(function* () {
        const startAfter = first.last_scanned_message_id !== null && isSnowflake(first.last_scanned_message_id) && BigInt(first.last_scanned_message_id) > BigInt(first.message_id)
          ? first.last_scanned_message_id
          : first.message_id;

        const scanned = yield* recoverApplicationJobWith<{ readonly messages: readonly (ReturnType<typeof decodeThreadMessages>[number])[]; readonly lastAfter: string }, Error, never>(
          "fetch_applicant_thread_messages",
          () => ({ messages: [], lastAfter: startAfter }),
          Effect.gen(function* () {
            const collected: ReturnType<typeof decodeThreadMessages>[number][] = [];
            let after = startAfter;

            for (let pageIndex = 0; pageIndex < MAX_ANSWER_PAGES; pageIndex += 1) {
              const path = discordPath(`/channels/${encodeURIComponent(first.thread_id)}/messages?after=${encodeURIComponent(after)}&limit=${ANSWER_PAGE_LIMIT}`);
              const response = yield* sendDiscordRequest(env, transport, "GET", path);

              if (!response.ok) return { messages: [], lastAfter: startAfter };

              const page = yield* Effect.tryPromise({ try: async () => decodeThreadMessages(await response.json()), catch: toError });

              collected.push(...page);

              let highest = BigInt(after);

              for (const message of page) {
                const id = BigInt(message.id);

                if (id > highest) highest = id;
              }

              if (highest > BigInt(after)) after = highest.toString();

              if (page.length < ANSWER_PAGE_LIMIT) break;

              if (highest <= BigInt(startAfter)) break;
            }

            return { messages: collected, lastAfter: after };
          }),
        );

        const replies = yield* trySync("application-jobs.sortReplies", () =>
          scanned.messages.filter(message => message.author.id === first.discord_user_id).sort((left, right) => (BigInt(left.id) < BigInt(right.id) ? -1 : 1)));

        const latest = replies.at(-1);

        const answered = latest === undefined ? [] : yield* trySync("application-jobs.matchReplies", () =>
          ordered.filter(question => BigInt(question.message_id) < BigInt(latest.id)));

        const [oldest] = answered;

        if (oldest === undefined) {
          if (scanned.lastAfter !== startAfter) {
            const jobStore = yield* ApplicationJobStore;

            yield* jobStore.setQuestionScanCursor(scanned.lastAfter, JSON.stringify(ordered.map(question => question.id)));
          }

          if (!ordered.some(question => question.pending_notice !== null)) return;
          const application = yield* getApplication(SYSTEM_ACTOR, { id: first.application_id });

          if (application === null) return;

          for (const question of ordered) {
            if (question.pending_notice !== null) yield* postQuestionNotice(env, application, question.pending_notice, question.question, transport, now);
          }

          return;
        }

        const answer = replies.map(message => message.content?.trim() ?? "").filter(text => text !== "").join("\n").slice(0, MAX_ANSWER_LENGTH);

        const saved = yield* saveApplicantAnswer(SYSTEM_ACTOR, {
          id: first.application_id, questionIds: answered.map(question => question.id), answer, now,
        });

        if (saved) yield* queueCardRefresh(env, first.application_id, `answer:${oldest.id}`, now);
      }));
    }

    yield* deliverAnswerNotices(env, transport, now);
  });
}

const ANSWER_NOTICE_UNAVAILABLE = "Application answer notice unavailable";

const answerNoticePayloadSchema = Schema.Struct({
  application_id: positiveInt,
  questions: Schema.Array(positiveInt).check(Schema.isMinLength(1)),
});

const decodeAnswerNoticePayload = Schema.decodeUnknownOption(answerNoticePayloadSchema);

type AnswerNoticePayload = typeof answerNoticePayloadSchema.Type;

function parseAnswerNoticePayload(payload: string): AnswerNoticePayload | null {
  try {
    return Option.getOrNull(decodeAnswerNoticePayload(JSON.parse(payload)));
  } catch {
    return null;
  }
}

function listPendingAnswerNotices(
  now: string,
  windowCutoff: string,
): Effect.Effect<readonly JobRecord[], D1Failed, ApplicationJobStore> {
  return Effect.flatMap(ApplicationJobStore, store => store.listPendingAnswerNotices({
    now,
    staleAfterMs: DEFAULT_JOB_STALE_AFTER_MS,
    maxAttempts: MAX_JOB_ATTEMPTS,
    windowCutoff,
  }));
}

function deliverAnswerNotices(env: ApplicationJobEnv, transport: DiscordFetch, now: string): Effect.Effect<void, D1Failed, ApplicationJobStore | JobsStore | PostOnceStore> {
  return Effect.gen(function* () {
    const nowMs = Date.parse(now);
    const windowCutoff = new Date(nowMs - ANSWER_WINDOW_DAYS * 86_400_000).toISOString();
    const pending = yield* listPendingAnswerNotices(now, windowCutoff);
    let attempted = 0;

    for (const job of pending) {
      if (attempted >= 20) break;

      yield* recoverApplicationJob("deliver_answer_notice", Effect.gen(function* () {
        const jobs = yield* JobsStore;
        const failJob = () => jobs.fail(SYSTEM_ACTOR, { id: job.id, attempt: job.lease, now, error: ANSWER_NOTICE_UNAVAILABLE, stale_after_ms: DEFAULT_JOB_STALE_AFTER_MS });
        const payload = parseAnswerNoticePayload(job.payload);

        if (payload === null || job.attempts >= MAX_JOB_ATTEMPTS) {
          yield* failJob();

          return;
        }

        const answered: readonly AnswerNoticeRow[] = yield* Effect.flatMap(ApplicationJobStore, store => store.listAnsweredQuestions(payload.application_id, JSON.stringify(payload.questions)));

        const first = answered[0];

        if (first === undefined || first.thread_id === null) {
          yield* failJob();

          return;
        }

        if (first.review_thread_id === null) {
          const createdAt = Date.parse(job.created_at);

          if (
            first.status === "unclaimed"
            || first.archived_at !== null
            || !Number.isFinite(createdAt)
            || nowMs - createdAt >= ANSWER_WINDOW_DAYS * 86_400_000
          ) {
            yield* failJob();
          }

          return;
        }

        attempted += 1;

        const answer = first.answer ?? "";
        const team = reviewers(env);
        const name = applicantName({ answers: { character: first.character ?? "" }, discord_username: first.discord_username });
        const asked = answered.map(question => quoted(question.question)).join("\n\n");
        const body = answer === "" ? `Read it in their thread: <#${first.thread_id}>` : `**Answer:**\n${quoted(answer)}`;

        yield* postMessageJob(env, job, first.review_thread_id, {
          content: `${team.mentions}**${name}** answered.\n**${answered.length === 1 ? "Question" : "Questions"}:**\n${asked}\n${body}`.slice(0, MAX_DISCORD_CONTENT),
          allowed_mentions: { parse: [], roles: team.roles },
        }, transport, now);
      }));
    }
  });
}

function decisionText(application: ApplicationRecord, decision: ApplicationDecisionPayload["decision"]): string {
  if (decision === "declined") return applicantDecisionText(decision, application.decision_message);
  const { rank, duties } = acceptanceRoles(application);
  const duty = duties.length === 0 ? "" : `\nYour duty is ${duties.map(dutyLabel).join(", ")}.`;

  return applicantDecisionText(decision, application.decision_message, rank) + duty;
}

function deliverAcceptance(
  env: ApplicationJobEnv,
  application: ApplicationRecord,
  transport: DiscordFetch,
  now: string,
): Effect.Effect<void, D1Failed, ApplicationJobServices> {
  return Effect.gen(function* () {
    yield* grantAcceptedRoles(env, application, transport, now);
    yield* runMemberRoleSync(env, now, transport, application.discord_user_id);

    if (application.thread_id === null) {
      yield* processThread(env, application, transport, now);
    }

    const current = yield* getApplication(SYSTEM_ACTOR, { id: application.id });
    const threadId = current?.thread_id ?? application.thread_id;
    const dm = yield* sendApplicationDm(env, current ?? application, null, transport, now);

    if (dm === "sent") yield* sendGuildsForeverDm(env, current ?? application, transport, now);

    if (threadId !== null) {
      yield* postDecisionMessage(env, current ?? application, threadId, "accepted", transport, now, dm === "sent");
    }

    yield* markAcceptedJoin(SYSTEM_ACTOR, { id: application.id, now });
    const updated = current ?? application;
    yield* postOfficerNote(env, updated, "decision-done", decisionDoneNote(updated, dm === "sent"), transport, now);
  });
}

function acceptedRoleText(application: ApplicationRecord): string {
  const { rank, duties } = acceptanceRoles(application);
  const duty = duties.length === 0 ? "" : ` (${duties.map(dutyLabel).join(", ")})`;

  if (rank === "trial") return `has the Trial role${duty}`;

  return `is now ${Match.value(rank).pipe(
    Match.when("officer", () => "an Officer"),
    Match.when("founding", () => "a Founding Member"),
    Match.when("raider", () => "a Raider"),
    Match.when("reserve", () => "a Reserve"),
    Match.orElse(() => "a Member"),
  )}${duty}`;
}

function acceptanceRoles(application: ApplicationRecord) {
  if (application.acceptance === null) return acceptedRank(application.answers.position);

  return { rank: application.acceptance.rank, duties: application.acceptance.duty === null ? [] : [application.acceptance.duty] };
}

const decodeRoleMap = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.String));

function roleMap(json: string | undefined): Readonly<Record<string, string>> {
  if (json === undefined) return {};

  try {
    return Option.getOrElse(decodeRoleMap(JSON.parse(json)), () => ({}));
  } catch {
    return {};
  }
}

function grantAcceptedRoles(env: ApplicationJobEnv, application: ApplicationRecord, transport: DiscordFetch, now: string): Effect.Effect<void, D1Failed, ApplicationJobStore | BotLogStore> {
  return Effect.gen(function* () {
    const memberRoles = `/guilds/${encodeURIComponent(env.DISCORD_GUILD_ID)}/members/${encodeURIComponent(application.discord_user_id)}/roles`;
    const member = yield* Effect.flatMap(ApplicationJobStore, store => store.readMemberRoleInfo(application.discord_user_id));

    if (member !== null && member.left_at !== null) return yield* failCause("application-jobs.grantRoles", new Error("Accepted member is not active"));

    if (member === null && application.acceptance !== null) return yield* failCause("application-jobs.grantRoles", new Error("Accepted member is missing"));
    const saved = acceptanceRoles(application);
    const rank = member?.rank ?? saved.rank;
    const duties = member === null ? saved.duties : yield* trySync("application-jobs.decodeDuties", () => decodeDuties(JSON.parse(member.duties)));
    const ranks = roleMap(env.DISCORD_RANK_ROLE_IDS);
    const dutyRoles = roleMap(env.DISCORD_DUTY_ROLE_IDS);
    const rankRole = rank === "trial" ? env.DISCORD_TRIAL_ROLE_ID : ranks[rank];

    if (rankRole === undefined && member === null && application.acceptance === null) {
      yield* external("application-jobs.grantRole", discordRequest(env, `${memberRoles}/${encodeURIComponent(env.DISCORD_TRIAL_ROLE_ID)}`, "PUT", undefined, transport));

      return;
    }

    if (rankRole === undefined) return yield* failCause("application-jobs.grantRoles", new Error("Accepted rank has no Discord role mapping"));
    const wanted = new Set([rankRole]);

    if (member?.founding === 1) {
      const foundingRole = ranks["founding"];

      if (foundingRole === undefined) return yield* failCause("application-jobs.grantRoles", new Error("Founding Member has no Discord role mapping"));

      wanted.add(foundingRole);
    }

    for (const duty of duties) {
      const role = dutyRoles[duty];

      if (role === undefined) return yield* failCause("application-jobs.grantRoles", new Error("Accepted duty has no Discord role mapping"));
      wanted.add(role);
    }

    for (const role of new Set([env.DISCORD_TRIAL_ROLE_ID, ...Object.values(ranks), ...Object.values(dutyRoles)])) {
      if (!wanted.has(role)) yield* external("application-jobs.deleteRole", deleteDiscordResource(env, `${memberRoles}/${encodeURIComponent(role)}`, transport));
    }

    for (const role of wanted) {
      yield* external("application-jobs.grantRole", discordRequest(env, `${memberRoles}/${encodeURIComponent(role)}`, "PUT", undefined, transport));
    }

    yield* logBotEvent(`rank:application:${application.id}`, `Rank: ${plainName(application.discord_username)} is now ${rankLabel(rank)} (accepted application #${application.id}).`, now);
  });
}

function maintainAcceptedSetup(env: ApplicationJobEnv, transport: DiscordFetch, now: string): Effect.Effect<void, D1Failed, ApplicationJobStore | ApplicationStore | BotLogStore | JobsStore> {
  return Effect.gen(function* () {
    const rows = yield* Effect.flatMap(ApplicationJobStore, store => store.listPendingAcceptedSetup());

    for (const row of rows) {
      let claimed: JobRecord | null = null;

      yield* Effect.gen(function* () {
        const application = yield* getApplication(SYSTEM_ACTOR, { id: row.id });

        if (application === null) return;
        claimed = yield* claimBoundedJob(`application:${row.id}:accepted-setup`, "application_accepted_setup", row.id, now, "Application accepted setup failed");

        if (claimed === null) return;
        const { rank, duties } = acceptanceRoles(application);

        if (application.acceptance === null && rank === "officer") {
          yield* Effect.flatMap(ApplicationJobStore, store => store.promoteTrialToOfficer(JSON.stringify(duties), application.discord_user_id));
        }

        yield* grantAcceptedRoles(env, application, transport, now);
        yield* completeWork(yield* beginPosting(claimed, now), now);
      }).pipe(Effect.catch(() => claimed === null ? Effect.void : failIfExhausted(claimed, now, "Application accepted setup failed")));
    }
  });
}

function decisionDoneNote(application: ApplicationRecord, dmSent: boolean): string {
  return dmSent
    ? `Done: **${applicantName(application)}** ${acceptedRoleText(application)} and got their next steps by DM.`
    : `Done: **${applicantName(application)}** ${acceptedRoleText(application)}. Their DMs are closed, so the next steps are in their thread.`;
}

function decisionWaitingNote(application: ApplicationRecord): string {
  return `**${applicantName(application)}** has not joined the server yet. Saved rank: ${acceptanceRoles(application).rank}. The bot applies the selected roles and sends their next steps when they join.`;
}

function declinedDoneNote(application: ApplicationRecord): string {
  return application.thread_id !== null
    ? `Done: your message is in **${applicantName(application)}**'s thread.`
    : `**${applicantName(application)}** has no thread, so they weren't told in Discord. Their status page shows the decision.`;
}

function staleQuestionNote(application: ApplicationRecord, askedAt: string): string {
  return `**${applicantName(application)}** hasn't answered since ${shortDate(askedAt)}. Use **Archive** on the card to close it, or ask again.`;
}

type OfficerNoteResolution =
  | { readonly kind: "send"; readonly key: string; readonly content: string }
  | { readonly kind: "superseded" }
  | { readonly kind: "unavailable" };

function resolveOfficerNote(
  application: ApplicationRecord,
  jobKey: string,
): Effect.Effect<OfficerNoteResolution, D1Failed, ApplicationJobStore> {
  return Effect.gen(function* () {
    const prefix = `application:${application.id}:`;

    if (!jobKey.startsWith(prefix)) return { kind: "unavailable" as const };

    const key = jobKey.slice(prefix.length);

    if (key === "decision-done") {
      if (application.status === "accepted") {
        const welcomeRef = yield* Effect.flatMap(ApplicationJobStore, store => store.readJobResultRef(`application:${application.id}:welcome-dm`));

        const dmSent = welcomeRef !== null && welcomeRef !== undefined && welcomeRef !== "refused";

        return { kind: "send" as const, key, content: decisionDoneNote(application, dmSent) };
      }

      if (application.status === "declined") return { kind: "send" as const, key, content: declinedDoneNote(application) };

      return { kind: "unavailable" as const };
    }

    if (key === "decision-waiting") {
      if (application.status !== "accepted" || application.joined_at !== null) return { kind: "superseded" as const };

      return { kind: "send" as const, key, content: decisionWaitingNote(application) };
    }

    if (key.startsWith("stale:")) {
      if (application.status !== "open" && application.status !== "awaiting_join") return { kind: "superseded" as const };

      const questionId = applicationIdValue(key.slice("stale:".length));

      if (questionId === null) return { kind: "unavailable" as const };

      const question = yield* Effect.flatMap(ApplicationJobStore, store => store.readQuestionTiming(questionId, application.id));

      if (question === null) return { kind: "unavailable" as const };

      if (question.answered_at !== null) return { kind: "superseded" as const };

      return { kind: "send" as const, key, content: staleQuestionNote(application, question.asked_at) };
    }

    return { kind: "unavailable" as const };
  });
}

function completeRecoveredResult(job: JobRecord, now: string, resultRef?: string): Effect.Effect<void, D1Failed, JobsStore> {
  return Effect.gen(function* () {
    const claimed = yield* claimForWork(job, now);

    if (claimed !== null) yield* completeWork(claimed, now, resultRef);
  });
}

function maintainPendingChildPosts(env: ApplicationJobEnv, transport: DiscordFetch, now: string): Effect.Effect<void, D1Failed, ApplicationJobStore | ApplicationStore | JobsStore | PostOnceStore> {
  return Effect.gen(function* () {
    const recoverable = yield* Effect.flatMap(JobsStore, store => store.listRecoverable(SYSTEM_ACTOR, {
      kinds: RECOVERABLE_CHILD_POST_KINDS,
      now,
    }));

    for (const job of recoverable.slice(0, 20)) {
      const failureError = job.kind === "application_guilds_forever_dm"
        ? "Application Guilds Forever DM failed"
        : "Application officer note failed";

      yield* recoverApplicationJob("maintain_pending_child_post", Effect.gen(function* () {
        const jobs = yield* JobsStore;
        const failJob = () => jobs.fail(SYSTEM_ACTOR, { id: job.id, attempt: job.lease, now, error: failureError, stale_after_ms: DEFAULT_JOB_STALE_AFTER_MS });

        if (job.result_ref !== null) {
          yield* completeRecoveredResult(job, now, job.result_ref);

          return;
        }

        if (job.attempts >= MAX_JOB_ATTEMPTS) {
          yield* failJob();

          return;
        }

        const parsed = yield* Effect.result(trySync("application-jobs.payload", () => parseApplicationPayload(job.payload, decodeApplicationIdPayload).application_id));

        if (Result.isFailure(parsed)) {
          yield* failJob();

          return;
        }

        const application = yield* getApplication(SYSTEM_ACTOR, { id: parsed.success });

        if (application === null) {
          yield* failJob();

          return;
        }

        if (job.kind === "application_guilds_forever_dm") {
          if (env.DISCORD_PROFILE_CONTACT_ID === undefined) {
            yield* failJob();

            return;
          }

          yield* sendGuildsForeverDm(env, application, transport, now);

          return;
        }

        if (application.review_thread_id === null) {
          yield* failJob();

          return;
        }

        const resolved = yield* resolveOfficerNote(application, job.job_key);

        if (resolved.kind === "superseded") {
          yield* completeRecoveredResult(job, now);

          return;
        }

        if (resolved.kind === "unavailable") {
          yield* failJob();

          return;
        }

        yield* postOfficerNote(env, application, resolved.key, resolved.content, transport, now);
      }));
    }
  });
}

function postOfficerNote(env: ApplicationJobEnv, application: ApplicationRecord, key: string, content: string, transport: DiscordFetch, now: string): Effect.Effect<void, never, JobsStore | PostOnceStore> {
  if (application.review_thread_id === null) return Effect.void;
  const reviewThreadId = application.review_thread_id;

  return postBoundedMessage({
    jobKey: `application:${application.id}:${key}`,
    kind: "application_officer_note",
    applicationId: application.id,
    now,
    failureError: "Application officer note failed",
    failOnTerminal: true,
    send: posting => postClaimedMessage(env, posting, reviewThreadId, { content, allowed_mentions: { parse: [] } }, transport, now),
  }).pipe(
    Effect.asVoid,
    Effect.catch(() => Effect.sync(() => { console.warn(JSON.stringify({ event: "application_officer_note", outcome: "failed", key })); })),
  );
}

function sendGuildsForeverDm(env: ApplicationJobEnv, application: ApplicationRecord, transport: DiscordFetch, now: string): Effect.Effect<void, never, JobsStore | PostOnceStore> {
  const contact = env.DISCORD_PROFILE_CONTACT_ID;

  if (contact === undefined) return Effect.void;

  return postBoundedMessage({
    jobKey: `application:${application.id}:guilds-forever-dm`,
    kind: "application_guilds_forever_dm",
    applicationId: application.id,
    now,
    failureError: "Application Guilds Forever DM failed",
    failOnTerminal: true,
    allowDmRefusal: true,
    send: posting => Effect.gen(function* () {
      const channel = yield* openApplicationDm(env, application, transport);

      return yield* postClaimedMessage(env, posting, channel, guildsForeverMessage(contact), transport, now);
    }),
  }).pipe(
    Effect.asVoid,
    Effect.catch(() => Effect.sync(() => { console.warn(JSON.stringify({ event: "application_guilds_forever_dm", outcome: "failed", application_id: application.id })); })),
  );
}

function postDecisionMessage(
  env: ApplicationJobEnv,
  application: ApplicationRecord,
  threadId: string,
  decision: ApplicationDecisionPayload["decision"],
  transport: DiscordFetch,
  now: string,
  stepsInDm = false,
): Effect.Effect<void, D1Failed, JobsStore | PostOnceStore> {
  return Effect.gen(function* () {
    const decisionJob = yield* ensureJob(
      `application:${application.id}:decision-message`,
      "application_decision_post",
      { application_id: application.id, decision },
      now,
    );

    yield* postMessageJob(
      env,
      decisionJob,
      threadId,
      addressedTo(application, stepsInDm
        ? { content: `${decisionText(application, decision)}\n\nYour next steps are in a DM from **Tiger Team**. Use the bot there.`, allowed_mentions: { parse: [] } }
        : decisionPayload(application, decision)),
      transport,
      now,
    );
  });
}

function addressedTo(application: ApplicationRecord, payload: DiscordMessagePayload): DiscordMessagePayload {
  const mention = `<@${application.discord_user_id}>`;
  const content = `${mention} ${payload.content ?? ""}`;
  const allowed_mentions = { parse: [], users: [application.discord_user_id] };

  if (content.length <= 1_900) return { ...payload, content, allowed_mentions };

  return { ...payload, content: mention, embeds: [{ description: payload.content ?? "" }, ...payload.embeds ?? []], allowed_mentions };
}

function decisionPayload(application: ApplicationRecord, decision: ApplicationDecisionPayload["decision"]): DiscordMessagePayload {
  const content = decisionText(application, decision);

  if (decision !== "accepted") return { content, allowed_mentions: { parse: [] } };

  const steps = onboardingSteps({
    character: application.answers.character,
    className: application.answers.class === undefined ? undefined : choiceLabel("class", application.answers.class),
    role: application.answers.role,
    spec: application.acceptance_spec,
  });

  return { content, embeds: [{ title: "Next steps in Discord", description: steps }], allowed_mentions: { parse: [] } };
}

function processDecision(
  env: ApplicationJobEnv,
  application: ApplicationRecord,
  payload: ApplicationDecisionPayload,
  transport: DiscordFetch,
  now: string,
): Effect.Effect<void, D1Failed, ApplicationJobServices> {
  return Effect.gen(function* () {
    const decision = payload.decision;

    if (decision === "accepted") {
      if (yield* external("application-jobs.memberIsInGuild", memberIsInGuild(env, application.discord_user_id, transport))) {
        yield* deliverAcceptance(env, application, transport, now);
      } else {
        yield* scheduleJoinCheck(SYSTEM_ACTOR, {
          id: application.id,
          nextAt: addMinutes(now, JOIN_CHECK_MINUTES),
        });
        yield* postOfficerNote(env, application, "decision-waiting", decisionWaitingNote(application), transport, now);
      }
    } else {
      if (application.thread_id !== null) yield* postDecisionMessage(env, application, application.thread_id, decision, transport, now);
      yield* postOfficerNote(env, application, "decision-done", declinedDoneNote(application), transport, now);
    }

    yield* refreshDecisionCard(env, application.id, transport);
  });
}

function refreshDecisionCard(env: ApplicationJobEnv, id: number, transport: DiscordFetch): Effect.Effect<void, D1Failed, ApplicationJobStore | ApplicationStore> {
  return Effect.gen(function* () {
    const current = yield* getApplication(SYSTEM_ACTOR, { id });

    if (current !== null) yield* refreshApplicationCard(env, current, transport);
  });
}

const JOIN_CHECK_MINUTES = 30;

function maintainPendingJoins(env: ApplicationJobEnv, transport: DiscordFetch, now: string): Effect.Effect<void, D1Failed, ApplicationStore | JobsStore> {
  return Effect.gen(function* () {
    const pending = yield* listPendingJoinGrants(SYSTEM_ACTOR, { now });

    for (const application of pending) {
      yield* recoverApplicationJob("maintain_pending_join", Effect.gen(function* () {
        if (!(yield* external("application-jobs.memberIsInGuild", memberIsInGuild(env, application.discord_user_id, transport)))) {
          yield* scheduleJoinCheck(SYSTEM_ACTOR, {
            id: application.id,
            nextAt: addMinutes(now, JOIN_CHECK_MINUTES),
          });

          return;
        }

        const job = yield* ensureJob(
          `application:${application.id}:join-grant`,
          "application_join_grant",
          { application_id: application.id },
          now,
        );

        yield* enqueueRecoverableJob(env, job, now);
      }));
    }
  });
}

function processCleanup(
  env: ApplicationJobEnv,
  application: ApplicationRecord,
  transport: DiscordFetch,
  now: string,
): Effect.Effect<void, D1Failed, ApplicationStore> {
  return Effect.gen(function* () {
    if (!(yield* isDueForPurge(SYSTEM_ACTOR, { id: application.id, now }))) return;

    const postRefs = yield* listDiscordPostRefs(SYSTEM_ACTOR, { id: application.id });
    const threadIds = new Set<string>();
    const messageRefs = new Set<string>();

    if (application.thread_id !== null) threadIds.add(application.thread_id);

    if (application.review_thread_id !== null) threadIds.add(application.review_thread_id);

    if (application.card_id !== null) messageRefs.add(`${env.DISCORD_APPLICATIONS_CHANNEL_ID}:${application.card_id}`);

    for (const entry of postRefs) {
      if (THREAD_JOB_KINDS.has(entry.kind)) {
        const saved = savedThread(entry.ref);

        if (saved !== null) threadIds.add(saved.id);
      } else {
        messageRefs.add(entry.ref);
      }
    }

    for (const threadId of threadIds) {
      yield* external("application-jobs.deleteDiscordResource", deleteDiscordResource(
        env,
        `/channels/${encodeURIComponent(threadId)}`,
        transport,
      ));
    }

    for (const ref of messageRefs) {
      const separator = ref.indexOf(":");
      const channelId = separator < 0 ? "" : ref.slice(0, separator);
      const messageId = separator < 0 ? "" : ref.slice(separator + 1);

      const isCardStarter =
        application.card_id === messageId &&
        channelId === env.DISCORD_APPLICATIONS_CHANNEL_ID;

      if (
        !isSnowflake(channelId) ||
        !isSnowflake(messageId) ||
        (threadIds.has(messageId) && !isCardStarter)
      ) {
        continue;
      }

      yield* external("application-jobs.deleteDiscordResource", deleteDiscordResource(
        env,
        `/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}`,
        transport,
      ));
    }

    if (!(yield* purgeApplication(SYSTEM_ACTOR, { id: application.id, now }))) {
      return yield* failCause("application-jobs.processCleanup", new Error("Application retention changed during cleanup"));
    }
  });
}

function processJobKind(
  env: ApplicationJobEnv,
  job: JobRecord,
  transport: DiscordFetch,
  now: string,
): Effect.Effect<void, D1Failed, ApplicationJobServices> {
  return Effect.gen(function* () {
    if (job.kind === "application_rescore") return;

    const applicationId = (yield* trySync("application-jobs.payload", () => parseApplicationPayload(job.payload, decodeApplicationIdPayload))).application_id;
    const application = yield* getApplication(SYSTEM_ACTOR, { id: applicationId });

    if (application === null) {
      return;
    }

    yield* Match.value(job.kind).pipe(
      Match.when("apply_created", () => processApplyCreated(env, application, transport, now)),
      Match.when("summarize_application", () => processSummarize(env, application, now)),
      Match.when("application_file", () => processFile(env, application, transport, now)),
      Match.when("application_refresh_card", () => refreshApplicationCard(env, application, transport)),
      Match.when("application_join_grant", () => Effect.gen(function* () {
        if (application.status !== "accepted") {
          return;
        }

        yield* deliverAcceptance(env, application, transport, now);
        yield* refreshDecisionCard(env, application.id, transport);
      })),
      Match.when("application_ask", () => Effect.flatMap(
        trySync("application-jobs.payload", () => parseApplicationPayload(job.payload, decodeApplicationAskPayload)),
        payload => processAsk(env, application, job, payload, transport, now),
      )),
      Match.when("apply_decided", () => Effect.flatMap(
        trySync("application-jobs.payload", () => parseApplicationPayload(job.payload, decodeApplicationDecisionPayload)),
        payload => processDecision(env, application, payload, transport, now),
      )),
      Match.when("application_cleanup", () => processCleanup(env, application, transport, now)),
      Match.when("application_unclaimed", () => processUnclaimedNotice(env, job, application, transport, now)),
      Match.when("application_card_part", () => trySync("application-jobs.payload", () => parseApplicationPayload(job.payload, decodeApplicationCardPayload)).pipe(Effect.asVoid)),
      Match.orElse(kind => {
        if (
          kind === "application_thread" ||
          kind === "application_thread_post" ||
          kind === "application_review_thread" ||
          kind === "application_dm" ||
          kind === "application_ask_notify" ||
          kind === "application_answer_notify" ||
          kind === "application_welcome_dm" ||
          kind === "application_ask_post" ||
          kind === "application_unclaimed_post" ||
          kind === "application_decision_post" ||
          kind === "application_officer_note" ||
          kind === "application_file_post" ||
          kind === "application_thread_actions" ||
          kind === "application_officer_link" ||
          kind === "application_guilds_forever_dm" ||
          kind === "application_thread_closed" ||
          kind === "application_accepted_setup" ||
          kind === "application_thread_staff" ||
          kind === "application_nudge"
        ) {
          return Effect.void;
        }

        return failCause("application-jobs.processJobKind", new Error("Unknown application job"));
      }),
    );
  });
}

export function processApplicationJob(
  jobInput: ApplicationJob,
  env: ApplicationJobEnv,
  transport: DiscordFetch,
  onClaim?: JobClaimListener,
): Effect.Effect<boolean, D1Failed, ApplicationJobServices> {
  if (!APPLICATION_JOB_KINDS.has(jobInput.kind)) {
    return Effect.succeed(false);
  }

  return Effect.gen(function* () {
    const now = nowIso();
    const jobs = yield* JobsStore;
    const existing = yield* jobs.get(SYSTEM_ACTOR, { id: jobInput.id });

    if (existing === null) {
      return true;
    }

    if (existing.state === "done") {
      return true;
    }

    if (existing.state === "failed") {
      return yield* failCause("application-jobs.process", new Error("Application job failed"));
    }

    const claimed = yield* claimForWork(existing, now, onClaim);

    if (claimed === null) {
      return true;
    }

    if (claimed.attempts > MAX_JOB_ATTEMPTS) {
      yield* recoverApplicationJob("fail_exhausted_application_job", jobs.fail(SYSTEM_ACTOR, {
        id: claimed.id,
        now,
        attempt: claimed.lease,
        error: "Application job failed",
      }));

      return yield* failCause("application-jobs.process", new Error("Application job failed"));
    }

    let working: JobRecord | null = null;

    const outcome = yield* Effect.result(Effect.gen(function* () {
      const started = yield* beginPosting(claimed, now);
      working = started;
      yield* processJobKind(env, started, transport, now);

      if (started.kind === "application_cleanup" && (yield* jobs.get(SYSTEM_ACTOR, { id: started.id })) === null) {
        return;
      }

      yield* completeWork(started, now);
    }));

    if (Result.isFailure(outcome)) {
      if (working !== null) {
        const failedJob: JobRecord = working;

        if (failedJob.attempts >= MAX_JOB_ATTEMPTS) {
          const marked = yield* Effect.result(jobs.fail(SYSTEM_ACTOR, {
            id: failedJob.id,
            now,
            attempt: failedJob.lease,
            error: "Application job failed",
          }));

          if (Result.isFailure(marked)) {
            return yield* failCause("application-jobs.process", new Error("Application job failed"));
          }
        }
      }

      const error = outcome.failure.cause;

      return yield* failCause(
        "application-jobs.process",
        error instanceof DiscordRequestError || error instanceof DiscordHttpError ? error : new Error("Application job failed"),
      );
    }

    return true;
  });
}

function applicationJoinJob(
  env: ApplicationJobEnv,
  application: ApplicationRecord,
  now: string,
): Effect.Effect<void, D1Failed, JobsStore> {
  return Effect.gen(function* () {
    const job = yield* ensureJob(
      `application:${application.id}:join`,
      "apply_created",
      { application_id: application.id },
      now,
    );

    yield* enqueueJob(env, job, now);
  });
}

export function prepareCheckApplicantJoined(
  env: ApplicationJobEnv,
  application: ApplicationRecord,
  transport: DiscordFetch,
  now: string,
): Effect.Effect<void, D1Failed, JobsStore> {
  if (application.status !== "awaiting_join" || application.thread_id !== null) return Effect.void;

  return Effect.flatMap(
    external("application-jobs.memberIsInGuild", memberIsInGuild(env, application.discord_user_id, transport)),
    joined => joined ? applicationJoinJob(env, application, now) : Effect.void,
  );
}

function processUnclaimedNotice(
  env: ApplicationJobEnv,
  job: JobRecord,
  application: ApplicationRecord,
  transport: DiscordFetch,
  now: string,
): Effect.Effect<void, D1Failed, JobsStore | PostOnceStore> {
  return Effect.gen(function* () {
    const noticeJob = yield* ensureJob(
      `${job.job_key}:post`,
      "application_unclaimed_post",
      { application_id: application.id },
      now,
    );

    yield* postMessageJob(
      env,
      noticeJob,
      env.DISCORD_APPLICATIONS_CHANNEL_ID,
      {
        embeds: [{
          title: `Application #${application.id} · unclaimed`,
          description: "They didn't join the server within seven days, so the application lapsed. Their status page says so.",
        }],
        allowed_mentions: { parse: [] },
      },
      transport,
      now,
    );
  });
}

function maintainDueApplications(
  env: ApplicationJobEnv,
  transport: DiscordFetch,
  now: string,
): Effect.Effect<void, D1Failed, ApplicationStore | JobsStore> {
  return Effect.gen(function* () {
    const due = yield* listDueApplications(SYSTEM_ACTOR, { now });

    for (const application of due) {
      yield* recoverApplicationJob("maintain_due_application", Effect.gen(function* () {
        if (application.status !== "awaiting_join") {
          return;
        }

        const joined = yield* external("application-jobs.memberIsInGuild", memberIsInGuild(env, application.discord_user_id, transport));

        if (joined) {
          yield* applicationJoinJob(env, application, now);

          return;
        }

        if (Date.parse(now) - Date.parse(application.created_at) < SEVEN_DAYS_MS) {
          return;
        }

        const marked = yield* markUnclaimed(SYSTEM_ACTOR, { id: application.id, now });

        if (marked) {
          const root = yield* Effect.flatMap(JobsStore, store => store.get(SYSTEM_ACTOR, { id: `application-unclaimed:${application.id}` }));

          if (root !== null) {
            yield* enqueueJob(env, root, now);
          }
        }
      }));
    }
  });
}

function maintainDuePurge(env: ApplicationJobEnv, now: string): Effect.Effect<void, D1Failed, ApplicationStore | JobsStore> {
  return Effect.gen(function* () {
    const due = yield* listDueForPurge(SYSTEM_ACTOR, { now });

    for (const application of due) {
      yield* recoverApplicationJob("maintain_due_purge", Effect.gen(function* () {
        const job = yield* ensureJob(
          `application:${application.id}:cleanup:${application.status}`,
          "application_cleanup",
          { application_id: application.id },
          now,
        );

        yield* enqueueRecoverableJob(env, job, now);
      }));
    }
  });
}

function maintainThreadNames(env: ApplicationJobEnv, transport: DiscordFetch, now: string): Effect.Effect<void, D1Failed, ApplicationJobStore | JobsStore> {
  return Effect.gen(function* () {
    const unnamed = yield* Effect.flatMap(ApplicationJobStore, store => store.listUnnamedThreads());

    for (const row of unnamed) {
      let claimed: JobRecord | null = null;

      yield* Effect.gen(function* () {
        claimed = yield* claimBoundedJob(`application:${row.id}:thread-names`, "application_thread_names", row.id, now, "Application thread rename failed");

        if (claimed === null) return;

        const name = applicantName({ answers: { character: row.character ?? "" }, discord_username: row.discord_username });
        let hadTransientFailure = false;

        for (const threadId of [row.thread_id, row.review_thread_id]) {
          if (threadId === null) continue;

          yield* external("application-jobs.renameThread",
            discordRequest(env, `/channels/${encodeURIComponent(threadId)}`, "PATCH", { name }, transport)).pipe(
            Effect.asVoid,
            Effect.catch(failed => {
              if (!(failed.cause instanceof Error && isDiscordRefusal(failed.cause))) hadTransientFailure = true;

              return Effect.void;
            }),
          );
        }

        if (hadTransientFailure) {
          yield* failIfExhausted(claimed, now, "Application thread rename failed");
        } else {
          yield* completeWork(claimed, now);
        }
      }).pipe(Effect.catch(() => claimed === null ? Effect.void : failIfExhausted(claimed, now, "Application thread rename failed")));
    }
  });
}

function maintainThreadActions(env: ApplicationJobEnv, transport: DiscordFetch, now: string): Effect.Effect<void, D1Failed, ApplicationJobStore | ApplicationStore | BotLogStore | JobsStore | PostOnceStore> {
  return Effect.gen(function* () {
    const pending = yield* Effect.flatMap(ApplicationJobStore, store => store.listPendingThreadActions());

    for (const row of pending) {
      yield* recoverApplicationJob("maintain_thread_actions", Effect.gen(function* () {
        const application = yield* getApplication(SYSTEM_ACTOR, { id: row.id });

        if (application !== null) yield* postThreadActions(env, application, transport, now);
      }));
    }

    yield* maintainThreadExtras(env, transport, now);
    yield* maintainFiledApplicantThreads(env, transport, now);
    yield* maintainAcceptedSetup(env, transport, now);
    yield* maintainThreadStaff(env, transport, now);
  });
}

function maintainThreadStaff(env: ApplicationJobEnv, transport: DiscordFetch, now: string): Effect.Effect<void, D1Failed, ApplicationJobStore | ApplicationStore | JobsStore> {
  return Effect.gen(function* () {
    const pending = yield* Effect.flatMap(ApplicationJobStore, store => store.listPendingThreadStaff());

    for (const row of pending) {
      let claimed: JobRecord | null = null;

      yield* Effect.gen(function* () {
        const application = yield* getApplication(SYSTEM_ACTOR, { id: row.id });

        if (application?.thread_id === null || application === null) return;
        claimed = yield* claimBoundedJob(`application:${row.id}:thread-staff`, "application_thread_staff", row.id, now, "Application thread staff failed");

        if (claimed === null) return;
        yield* addPrivateThreadMembers(env, application.thread_id, application.discord_user_id, transport);
        yield* completeWork(yield* beginPosting(claimed, now), now);
      }).pipe(Effect.catch(() => claimed === null ? Effect.void : failIfExhausted(claimed, now, "Application thread staff failed")));
    }
  });
}

function maintainFiledApplicantThreads(env: ApplicationJobEnv, transport: DiscordFetch, now: string): Effect.Effect<void, D1Failed, ApplicationJobStore | ApplicationStore | JobsStore> {
  return Effect.gen(function* () {
    const pending = yield* Effect.flatMap(ApplicationJobStore, store => store.listPendingFiledApplicantThreads());

    for (const row of pending) {
      let claimed: JobRecord | null = null;

      yield* Effect.gen(function* () {
        const application = yield* getApplication(SYSTEM_ACTOR, { id: row.id });

        if (application === null) return;
        claimed = yield* claimBoundedJob(`application:${row.id}:applicant-thread-closed`, "application_thread_closed", row.id, now, "Application applicant thread archive failed");

        if (claimed === null) return;

        yield* archiveThread(env, application.thread_id, transport);
        yield* completeWork(yield* beginPosting(claimed, now), now);
      }).pipe(Effect.catch(() => claimed === null ? Effect.void : failIfExhausted(claimed, now, "Application applicant thread archive failed")));
    }
  });
}

function maintainThreadExtras(env: ApplicationJobEnv, transport: DiscordFetch, now: string): Effect.Effect<void, D1Failed, ApplicationJobStore | ApplicationStore | JobsStore | PostOnceStore> {
  return Effect.gen(function* () {
    const pending = yield* Effect.flatMap(ApplicationJobStore, store => store.listPendingThreadExtras());

    for (const row of pending) {
      yield* recoverApplicationJob("maintain_thread_extras", Effect.gen(function* () {
        const application = yield* getApplication(SYSTEM_ACTOR, { id: row.id });

        if (application === null) return;
        const actions = yield* threadActionsRef(application.id);

        if (actions !== null) yield* pinThreadActions(env, `${actions.channel}:${actions.message}`, transport);
        yield* postOfficerLink(env, application, transport, now);
      }));
    }
  });
}

const CARD_LAYOUT = "no-scores";

function maintainArchiveButtons(env: ApplicationJobEnv, now: string): Effect.Effect<void, D1Failed, ApplicationJobStore | JobsStore> {
  return Effect.gen(function* () {
    const pending = yield* Effect.flatMap(ApplicationJobStore, store => store.listPendingArchiveButtons(CARD_LAYOUT));

    for (const row of pending) {
      yield* recoverApplicationJob("maintain_archive_button", queueCardRefresh(env, row.id, `layout:${CARD_LAYOUT}`, now));
    }
  });
}

function sweepRecoverableJobs(env: ApplicationJobEnv, now: string): Effect.Effect<void, D1Failed, JobsStore> {
  return Effect.gen(function* () {
    const recoverable = yield* Effect.flatMap(JobsStore, store => store.listRecoverable(SYSTEM_ACTOR, {
      now,
      kinds: RECOVERABLE_ROOT_JOB_KINDS,
    }));

    for (const job of recoverable) {
      yield* recoverApplicationJob("sweep_recoverable_job", enqueueJob(env, job, now));
    }
  });
}

export function runApplicationMaintenance(
  env: ApplicationJobEnv,
  transport: DiscordFetch,
  now = nowIso(),
): Effect.Effect<void, D1Failed, ApplicationJobStore | ApplicationStore | BotLogStore | JobsStore | PostOnceStore> {
  return Effect.gen(function* () {
    yield* maintainDueApplications(env, transport, now);
    yield* maintainPendingJoins(env, transport, now);
    yield* maintainDuePurge(env, now);
    yield* maintainReviewReminders(env, transport, now);
    yield* maintainWaitingReminders(env, transport, now);
    yield* maintainApplicantAnswers(env, transport, now);
    yield* maintainThreadNames(env, transport, now);
    yield* maintainArchiveButtons(env, now);
    yield* maintainThreadActions(env, transport, now);
    yield* maintainPendingChildPosts(env, transport, now);
    yield* sweepRecoverableJobs(env, now);
  });
}

const APPLICANT_NUDGE_DAYS = 3;

const STALE_DAYS = 7;

function maintainWaitingReminders(env: ApplicationJobEnv, transport: DiscordFetch, now: string): Effect.Effect<void, D1Failed, ApplicationJobStore | ApplicationStore | JobsStore | PostOnceStore> {
  return Effect.gen(function* () {
    const daysAgo = (days: number) => new Date(Date.parse(now) - days * 86_400_000).toISOString();
    const reminders = yield* Effect.flatMap(ApplicationJobStore, store => store.listWaitingReminders(daysAgo(APPLICANT_NUDGE_DAYS), daysAgo(STALE_DAYS)));

    for (const row of reminders) {
      yield* recoverApplicationJob("maintain_waiting_reminder", Effect.gen(function* () {
        const application = yield* getApplication(SYSTEM_ACTOR, { id: row.id });

        if (application?.thread_id === null || application === null) return;

        if (row.asked_at <= daysAgo(STALE_DAYS)) {
          yield* postOfficerNote(env, application, `stale:${row.question_id}`, staleQuestionNote(application, row.asked_at), transport, now);
        }

        const threadId = application.thread_id;
        yield* postBoundedMessage({
          jobKey: `application:${row.id}:nudge:${row.question_id}`,
          kind: "application_nudge",
          applicationId: row.id,
          now,
          failureError: "Application reminder failed",
          failOnTerminal: true,
          send: posting => postClaimedMessage(env, posting, threadId, {
            content: `<@${application.discord_user_id}> Reminder: we asked you a question here on ${shortDate(row.asked_at)}. Just reply in this thread when you can.`,
            allowed_mentions: { users: [application.discord_user_id] },
          }, transport, now),
        });
      }));
    }
  });
}

const REVIEW_REMINDER_DAYS = 3;

function maintainReviewReminders(env: ApplicationJobEnv, transport: DiscordFetch, now: string): Effect.Effect<void, D1Failed, ApplicationJobStore | JobsStore | PostOnceStore> {
  return Effect.gen(function* () {
    const cutoff = new Date(Date.parse(now) - REVIEW_REMINDER_DAYS * 86_400_000).toISOString();
    const reminders = yield* Effect.flatMap(ApplicationJobStore, store => store.listReviewReminders(cutoff));

    for (const row of reminders) {
      yield* recoverApplicationJob("maintain_review_reminder", postBoundedMessage({
        jobKey: `application:${row.id}:review-reminder`,
        kind: "application_review_reminder",
        applicationId: row.id,
        now,
        failureError: "Application review reminder failed",
        failOnTerminal: false,
        send: posting => postClaimedMessage(env, posting, row.review_thread_id, {
          content: `Heads up: application #${row.id} has sat for ${REVIEW_REMINDER_DAYS} days with no review. We tell applicants we usually reply within a few days.`,
          allowed_mentions: { parse: [] },
        }, transport, now),
      }));
    }
  });
}

function interactionUser(payload: ApplicationComponent): string | null {
  return payload.member?.user.id ?? payload.user?.id ?? null;
}

function modalValues(payload: ApplicationComponent): Map<string, string> | null {
  const rows = payload.data.components;

  if (rows === undefined) {
    return null;
  }

  const result = new Map<string, string>();

  for (const row of rows) {
    const components = row.type === 1 ? row.components : [row.component];

    for (const component of components) {
      if (result.has(component.custom_id)) {
        return null;
      }

      if (component.type === 3 && component.values.length !== 1) return null;
      result.set(component.custom_id, component.type === 4 ? component.value : component.values[0] ?? "");
    }
  }

  return result;
}

function deleteDiscordResource(
  env: ApplicationJobEnv,
  path: string,
  transport: DiscordFetch,
): Effect.Effect<void, Error> {
  return discordFetch(
    env,
    transport,
    "DELETE",
    path,
    undefined,
    (response) => {
      if (!response.ok && response.status !== 404) {
        throw new Error("Discord deletion failed");
      }
    },
  ).pipe(Effect.mapError((cause) => new Error("Discord deletion failed", { cause })));
}

function exactModalValues(values: Map<string, string> | null, expected: readonly string[]): Map<string, string> | null {
  if (values === null || values.size !== expected.length || expected.some((key) => !values.has(key))) {
    return null;
  }

  return values;
}

function boundedText(value: string, maximum: number): string | null {
  const trimmed = value.trim();

  return trimmed.length === 0 || trimmed.length > maximum ? null : trimmed;
}

const TYPED_SCORE = /^(?:[12](?:\.\d{1,2})?|3(?:\.0{1,2})?)$/u;

export function parseHumanScores(value: string): HumanScores | null {
  const runs = value.match(/\d+(?:\.\d+)?/gu) ?? [];
  const values = runs.length === 1 && /^\d{5}$/u.test(runs[0] ?? "") ? [...(runs[0] ?? "")] : runs;

  if (values.length !== 5 || !values.every((entry) => TYPED_SCORE.test(entry))) {
    return null;
  }

  const [role, judgment, reliability, conduct, fit] = values.map(Number);

  return Option.getOrNull(decodeHumanScores({ role, judgment, reliability, conduct, fit }));
}

const decodeHumanScores = Schema.decodeUnknownOption(humanScoresSchema);

const decodeAcceptance = Schema.decodeUnknownOption(acceptanceSchema);

function ephemeral(content: string): Response {
  return Response.json({
    type: 4,
    data: { content, flags: 64, allowed_mentions: { parse: [] } },
  });
}

interface ModalField {
  readonly id: string;
  readonly label: string;
  readonly maximum: number;
  readonly paragraph?: boolean;
  readonly placeholder?: string;
  readonly value?: string;
}

const RETRY_EMBED_TITLE = "Review not saved";

const RETRY_SCORES_FIELD = "Scores";

const MAX_EMBED_DESCRIPTION_LENGTH = 4096;

const EPHEMERAL_FLAG = 64;

interface KeptReview {
  readonly scores: string;
  readonly reason: string;
}

async function keepReviewResponse(env: ApplicationJobEnv, applicationId: number, problem: string, kept: KeptReview): Promise<Response> {
  const retryId = await createApplicationComponentId("retry", applicationId, env.FORM_SECRET);

  return Response.json({
    type: 4,
    data: {
      content: problem,
      embeds: [{
        title: RETRY_EMBED_TITLE,
        description: kept.reason.slice(0, MAX_REVIEW_REASON_LENGTH),
        fields: [{ name: RETRY_SCORES_FIELD, value: kept.scores.slice(0, MAX_SCORES_LENGTH) || "\u2014" }],
        footer: { text: "Only you can see this. Hit Retry review to fix it." },
      }],
      components: [{ type: 1, components: [{ type: 2, style: 1, label: "Retry review", custom_id: retryId }] }],
      flags: EPHEMERAL_FLAG,
      allowed_mentions: { parse: [] },
    },
  });
}

function keptReview(input: ApplicationComponent, env: ApplicationJobEnv): KeptReview | null {
  const message = input.message;

  if (message === undefined) return null;

  if (((message.flags ?? 0) & EPHEMERAL_FLAG) !== EPHEMERAL_FLAG) return null;

  if (message.author?.id !== env.DISCORD_APPLICATION_ID) return null;

  const embed = message.embeds?.[0];

  if (embed?.title !== RETRY_EMBED_TITLE) return null;

  const scores = embed.fields?.find((field) => field.name === RETRY_SCORES_FIELD)?.value;

  if (scores === undefined) return null;

  const reason = embed.description ?? "";

  if (scores.length > MAX_SCORES_LENGTH) return null;

  if (reason.length > MAX_REVIEW_REASON_LENGTH) return null;

  return { scores, reason };
}

export const reviewModalFields: readonly ModalField[] = [
  {
    id: "scores",
    label: "Scores role/judgment/reliability/conduct/fit",
    maximum: MAX_SCORES_LENGTH,
    placeholder: "Five scores from 1 to 3, decimals allowed, in that order. For example: 3 2.5 3 1 2",
  },
  {
    id: "reason",
    label: "Rationale",
    maximum: MAX_REVIEW_REASON_LENGTH,
    paragraph: true,
    placeholder: "Why these scores? Name what you saw in the answers.",
  },
];

function refusal(action: string, outcome: string, message: string): Response {
  console.warn(JSON.stringify({ event: "application_component", action, outcome }));

  return ephemeral(message);
}

const MAX_MODAL_PLACEHOLDER_LENGTH = 100;

function modalResponse(customId: string, title: string, fields: readonly ModalField[], acceptanceDuty?: string | null, founding = false): Response {
  const choices = acceptanceDuty === undefined ? [] : [
    { type: 18, label: "Rank", component: { type: 3, custom_id: "rank", min_values: 1, max_values: 1, required: true,
      options: ["raider", "trial", "reserve", "member", "officer"].map(value => ({ value, label: value[0]?.toUpperCase() + value.slice(1), default: value === (founding ? "raider" : "trial") })) } },
    { type: 18, label: "Officer duty", component: { type: 3, custom_id: "duty", min_values: 1, max_values: 1, required: true,
      options: [{ value: "none", label: "None", default: acceptanceDuty === null },
        ...KNOWN_DUTIES.map(value => ({ value, label: dutyLabel(value), default: value === acceptanceDuty }))] } },
    { type: 18, label: "Founding Member", component: { type: 3, custom_id: "founding", min_values: 1, max_values: 1, required: true,
      options: [{ value: "yes", label: "Yes", default: founding }, { value: "no", label: "No", default: !founding }] } },
  ];

  return Response.json({
    type: 9,
    data: {
      custom_id: customId,
      title,
      components: [...choices, ...fields.map((field) => {
        const base = {
          type: 4,
          custom_id: field.id,
          style: field.paragraph === true ? 2 : 1,
          label: acceptanceDuty === undefined ? field.label : undefined,
          required: true,
          max_length: field.maximum,
        };

        const withPlaceholder = field.placeholder === undefined
          ? base
          : { ...base, placeholder: field.placeholder.slice(0, MAX_MODAL_PLACEHOLDER_LENGTH) };

        const component = field.value === undefined ? withPlaceholder : { ...withPlaceholder, value: field.value.slice(0, field.maximum) };

        return acceptanceDuty === undefined ? { type: 1, components: [component] } : { type: 18, label: field.label, component };
      })],
    },
  });
}

function deferred(): Response {
  return Response.json({ type: 5, data: { flags: 64 } });
}

function patchDeferred(
  env: ApplicationJobEnv,
  token: string,
  content: string,
  transport: DiscordFetch,
): Effect.Effect<void> {
  return recoverApplicationJob("patch_deferred_response", patchOriginalResponse({
    applicationId: env.DISCORD_APPLICATION_ID,
    token,
    payload: { content, allowed_mentions: { parse: [] } },
    transport,
  }));
}

type ApplicationAccess =
  | { readonly ok: true; readonly application: ApplicationRecord }
  | { readonly ok: false; readonly reason: "forbidden" | "closed" | "self" };

function authorizedApplication(
  actor: string,
  applicationId: number,
  action: ApplicationAction,
): Effect.Effect<ApplicationAccess, D1Failed, ApplicationStore> {
  return Effect.gen(function* () {
    const allowed = yield* canReviewApplication({ member_id: actor }, { id: applicationId });

    if (!allowed) {
      const own = yield* getApplication(SYSTEM_ACTOR, { id: applicationId });

      return { ok: false as const, reason: own?.discord_user_id === actor ? "self" as const : "forbidden" as const };
    }

    const application = yield* getApplication(SYSTEM_ACTOR, { id: applicationId });

    const workable = action === "archive"
      ? application !== null && application.archived_at === null
      : application !== null && (application.status === "open" || application.status === "awaiting_join" || application.status === "unclaimed");

    if (application === null || !workable) {
      return { ok: false as const, reason: "closed" as const };
    }

    return { ok: true as const, application };
  });
}

function handleVerifiedApplicationComponent(
  input: ApplicationComponent,
  env: ApplicationJobEnv,
  context: WaitUntilContext,
  transport: DiscordFetch,
  actor: string,
  signed: VerifiedComponent,
  customId: string,
): Effect.Effect<Response | null, D1Failed, ApplicationComponentServices> {
  return Effect.gen(function* () {
    const accessResult = yield* Effect.result(authorizedApplication(actor, signed.applicationId, signed.action));

    if (Result.isFailure(accessResult)) {
      return ephemeral("The application service didn't answer. Try again in a minute.");
    }

    const access = accessResult.success;

    if (!access.ok) {
      if (access.reason === "self") {
        return refusal(signed.action, "self", "You can't review or decide your own application. Another officer has to, whatever your rank.");
      }

      return refusal(signed.action, access.reason, access.reason === "forbidden"
        ? "Only the GM or an officer with the recruitment duty can review applications. Ask the GM for the duty."
        : "This application is already decided, so it can't be reviewed anymore.");
    }

    const application = access.application;
    const channelId = input.channel_id;

    if (
      channelId !== env.DISCORD_APPLICATIONS_CHANNEL_ID &&
      channelId !== application.review_thread_id
    ) {
      return refusal(signed.action, "wrong_channel", "That button or form isn't valid anymore.");
    }

    if (input.type !== 3 && signed.action === "retry") {
      return ephemeral("That button or form isn't valid anymore.");
    }

    if (input.type === 3) {
      if (signed.action === "retry") {
        const kept = keptReview(input, env);

        if (kept === null) {
          return ephemeral("Start the review again from the application card.");
        }

        const prefilled = reviewModalFields.map((field) => (
          field.id === "scores" ? { ...field, value: kept.scores } : { ...field, value: kept.reason }
        ));

        const reviewId = yield* tryExternal("application-jobs.signComponent", () => createApplicationComponentId("review", application.id, env.FORM_SECRET));

        return modalResponse(reviewId, "Record your review", prefilled);
      }

      if (signed.action === "ask") {
        if (application.thread_id === null) {
          return ephemeral("They haven't joined the server yet, so there's no thread to ask in. Try again once they join.");
        }

        return modalResponse(customId, "Ask the applicant", [{
          id: "message",
          label: "Question for the applicant",
          maximum: MAX_ASK_LENGTH,
          paragraph: true,
          placeholder: "Sent to the applicant in their private thread.",
        }]);
      }

      if (signed.action === "view") return summaryResponse(application, false);

      if (signed.action === "join") {
        const threadId = application.thread_id;

        if (threadId === null) return ephemeral("They don't have a thread yet. They get one when they join the server.");

        const added = yield* Effect.result(external("application-jobs.addThreadMember", addThreadMember(env, threadId, actor, transport)));

        if (Result.isFailure(added)) {
          return ephemeral("Discord didn't let the bot add you. Try again in a minute.");
        }

        return ephemeral(`Added you to <#${threadId}>. You'll see the applicant's messages there; leave the thread any time to stop.`);
      }

      if (signed.action === "archive" && application.status !== "open" && application.status !== "awaiting_join") {
        return yield* archiveNow(env, application, actor, null, context);
      }

      if (signed.action === "archive") {
        return modalResponse(customId, "Archive application", [{
          id: "reason",
          label: "Officer reason",
          maximum: MAX_DECISION_REASON_LENGTH,
          paragraph: true,
          placeholder: "Why it's closed without a decision. The applicant isn't told; they can apply again.",
        }]);
      }

      if (signed.action === "review") {
        return modalResponse(customId, "Record your review", [
          ...reviewModalFields,
        ]);
      }

      const hasReviewResult = yield* Effect.result(hasHumanReview({ member_id: actor }, { id: application.id }));

      if (Result.isFailure(hasReviewResult)) {
        return ephemeral("The application service didn't answer. Try again in a minute.");
      }

      if (!hasReviewResult.success) {
        return ephemeral("Record your review before you decide.");
      }

      let modalId = customId;

      if (signed.action === "accept" || signed.action === "accept_spec") {
        if (signed.spec !== null && signed.spec !== application.acceptance_spec) return ephemeral(SPEC_CHANGED);
        const specs = classSpecs(application.answers.class?.trim().toLowerCase() ?? "");

        if (specs.length > 1 && !specs.includes(application.acceptance_spec ?? "")) {
          const specId = yield* tryExternal("application-jobs.signComponent", () => createApplicationComponentId("accept_spec", application.id, env.FORM_SECRET));

          return Response.json({ type: 9, data: {
            custom_id: specId,
            title: "Accept: choose the raid spec",
            components: [{ type: 18, label: "Spec", component: { type: 3, custom_id: "spec", required: true, min_values: 1, max_values: 1,
              options: specs.map(value => ({ value, label: value.replace(/\b\w/gu, letter => letter.toUpperCase()), default: false })) } }],
          } });
        }

        modalId = yield* tryExternal("application-jobs.signComponent", () => createApplicationComponentId("accept", application.id, env.FORM_SECRET, application.acceptance_spec));
      }

      return modalResponse(modalId, signed.action === "accept" ? "Accept application" : "Decline application", [
        {
          id: "reason",
          label: "Officer reason",
          maximum: MAX_DECISION_REASON_LENGTH,
          paragraph: true,
          placeholder: "Goes on the record. Officers see it, the applicant doesn't.",
        },
        {
          id: "message",
          label: "Message for the applicant",
          maximum: MAX_DECISION_MESSAGE_LENGTH,
          paragraph: true,
          placeholder: "Sent to the applicant exactly as written.",
        },
      ], signed.action === "accept" ? acceptedRank(application.answers.position).duties[0] ?? null : undefined, env.FOUNDING_ROSTER_OPEN === "true");
    }

    if (signed.action === "view") {
      return ephemeral("That button or form isn't valid anymore.");
    }

    const values = modalValues(input);

    if (signed.action === "accept_spec") {
      const spec = exactModalValues(values, ["spec"])?.get("spec");

      if (spec === undefined || !classSpecs(application.answers.class?.trim().toLowerCase() ?? "").includes(spec)) return ephemeral("Choose a spec for this class.");

      if (!(yield* setAcceptanceSpec({ member_id: actor }, { id: application.id, spec }))) return ephemeral("The spec could not be saved. Start again from the application card.");

      const continueId = yield* tryExternal("application-jobs.signComponent", () => createApplicationComponentId("accept", application.id, env.FORM_SECRET, spec));

      return Response.json({ type: 4, data: { flags: 64, content: "Spec saved. Continue to choose the rank and duty and complete acceptance.",
        components: [{ type: 1, components: [{ type: 2, style: 1, label: "Continue acceptance", custom_id: continueId }] }],
        allowed_mentions: { parse: [] },
      } });
    }

    if (signed.action === "review") {
      const fields = exactModalValues(values, ["scores", "reason"]);

      if (fields === null) {
        return refusal("review", "missing_fields", "Enter five scores and your reasoning.");
      }

      const typedScores = fields.get("scores") ?? "";
      const typedReason = fields.get("reason") ?? "";
      const scores = parseHumanScores(typedScores);

      if (scores === null) {
        console.warn(JSON.stringify({ event: "application_component", action: "review", outcome: "invalid_scores" }));

        return yield* tryExternal("application-jobs.keepReview", () => keepReviewResponse(env, application.id, "Enter five scores from 1 to 3, in this order: role, judgment, reliability, conduct, fit. Decimals are fine, with a point: for example 3 2.5 3 1 2.", { scores: typedScores, reason: typedReason }));
      }

      const reason = boundedText(typedReason, MAX_REVIEW_REASON_LENGTH);

      if (reason === null) {
        console.warn(JSON.stringify({ event: "application_component", action: "review", outcome: "missing_reason" }));

        return yield* tryExternal("application-jobs.keepReview", () => keepReviewResponse(env, application.id, "Add your reasoning for the review.", { scores: typedScores, reason: typedReason }));
      }

      const savedReview = yield* Effect.result(saveHumanReview({ member_id: actor }, { id: application.id, scores, reason, now: nowIso() }));

      if (Result.isFailure(savedReview)) {
        const error = savedReview.failure.cause;
        console.error(JSON.stringify({ event: "application_component", action: "review", outcome: "save_failed", error: failureCode(error) }));

        return yield* tryExternal("application-jobs.keepReview", () => keepReviewResponse(env, application.id, "The application service didn't answer. Your entry is saved below.", { scores: typedScores, reason: typedReason }));
      }

      const reviewed = yield* Effect.result(getApplication(SYSTEM_ACTOR, { id: application.id }));

      if (Result.isFailure(reviewed)) {
        return ephemeral("The application service didn't answer. Try again in a minute.");
      }

      const refreshed = reviewed.success ?? application;
      yield* deferWork(context, recoverApplicationJob("queue_review_card_refresh", queueCardRefresh(env, refreshed.id, String(refreshed.human_review_count), nowIso())));

      return summaryResponse(refreshed, true);
    }

    if (signed.action === "ask") {
      const fields = exactModalValues(values, ["message"]);
      const message = fields === null ? null : boundedText(fields.get("message") ?? "", MAX_ASK_LENGTH);

      if (message === null) {
        return ephemeral("Enter a question for the applicant.");
      }

      const jobKey = `application:${application.id}:ask:${input.id}`;
      const jobPayload = { application_id: application.id, message, asked_by: actor };
      yield* deferWork(context, Effect.gen(function* () {
        const job = yield* ensureJob(jobKey, "application_ask", jobPayload, nowIso());
        yield* enqueueJob(env, job, nowIso());
        yield* patchDeferred(env, input.token, "Question queued. It'll post in their thread shortly.", transport);
      }).pipe(Effect.catch(() =>
        patchDeferred(env, input.token, "Couldn't queue the question. Try again.", transport),
      )));

      return deferred();
    }

    if (signed.action === "archive") {
      const archiveFields = exactModalValues(values, ["reason"]);
      const archiveReason = archiveFields === null ? null : boundedText(archiveFields.get("reason") ?? "", MAX_DECISION_REASON_LENGTH);

      if (archiveReason === null) return ephemeral("Enter the officer reason.");

      return yield* archiveNow(env, application, actor, archiveReason, context);
    }

    const fields = exactModalValues(values, signed.action === "accept" ? ["rank", "duty", "reason", "message", ...(values?.has("founding") ? ["founding"] : [])] : ["reason", "message"]);
    const reason = fields === null ? null : boundedText(fields.get("reason") ?? "", MAX_DECISION_REASON_LENGTH);
    const message = fields === null ? null : boundedText(fields.get("message") ?? "", MAX_DECISION_MESSAGE_LENGTH);

    if (reason === null || message === null) {
      return ephemeral("Fill in both the officer reason and the message for the applicant.");
    }

    const decision = signed.action === "accept" ? "accepted" : "declined";
    const specs = classSpecs(application.answers.class?.trim().toLowerCase() ?? "");

    if (decision === "accepted" && specs.length > 1 && !specs.includes(application.acceptance_spec ?? "")) return ephemeral("Choose the raid spec first. Start Accept again from the application card.");

    if (decision === "accepted" && specs.length > 1 && signed.spec !== application.acceptance_spec) return ephemeral(SPEC_CHANGED);
    const acceptance = decodeAcceptance({ rank: fields?.get("rank"), duty: fields?.get("duty") === "none" ? null : fields?.get("duty") });

    if (decision === "accepted" && Option.isNone(acceptance)) return ephemeral("Choose Raider, Trial, Reserve, Member, or Officer and one duty or None.");
    const foundingChoice = fields?.get("founding");

    if (decision === "accepted" && foundingChoice !== undefined && foundingChoice !== "yes" && foundingChoice !== "no") return ephemeral("Choose Yes or No for Founding Member.");
    const founding = foundingChoice === undefined ? env.FOUNDING_ROSTER_OPEN === "true" : foundingChoice === "yes";

    const decided = yield* Effect.result(decideApplication(
      { member_id: actor },
      decision === "accepted" && Option.isSome(acceptance)
        ? { id: application.id, decision, reason, message, now: nowIso(), acceptance: acceptance.value, founding, spec: signed.spec }
        : { id: application.id, decision, reason, message, now: nowIso() },
    ));

    if (Result.isFailure(decided)) {
      return ephemeral("The application service didn't answer. Try again in a minute.");
    }

    if (!decided.success) {
      return ephemeral(signed.spec === null ? "This application is already decided." : "This application is already decided, or its raid spec changed. Check the application card.");
    }

    const decisionPayload = { application_id: application.id, decision } as const;
    const jobKey = `apply_decided:${application.id}`;
    yield* deferWork(context, Effect.gen(function* () {
      const job = yield* ensureJob(jobKey, "apply_decided", decisionPayload, nowIso());
      yield* enqueueJob(env, job, nowIso());
      yield* patchDeferred(env, input.token, decision === "accepted"
        ? `Accepted. Selected rank: ${Option.isSome(acceptance) ? acceptance.value.rank : "trial"}. Selected duty: ${Option.isSome(acceptance) && acceptance.value.duty !== null ? dutyLabel(acceptance.value.duty) : "None"}. The bot applies the selected roles and sends their next steps. It reports completion in the officer thread.`
        : "Declined. The bot now posts your message in their thread. It says in the officer thread when that's done.", transport);
    }).pipe(Effect.catch(() =>
      patchDeferred(env, input.token, "Decision saved. The bot is slow to queue the follow-up; it retries on its own and says in the officer thread when it's done.", transport),
    )));

    return deferred();
  });
}

export async function prepareApplicationComponent(
  input: ApplicationComponent,
  env: ApplicationJobEnv,
  context: WaitUntilContext,
  transport: DiscordFetch,
): Promise<Effect.Effect<Response | null, D1Failed, ApplicationComponentServices>> {
  if (input.application_id !== env.DISCORD_APPLICATION_ID || input.guild_id !== env.DISCORD_GUILD_ID) {
    return Effect.succeed(ephemeral("That button or form isn't valid anymore."));
  }

  const actor = interactionUser(input);
  const customId = input.data.custom_id;
  let signed: VerifiedComponent | null = null;

  if (actor !== null) {
    try {
      signed = await verifyComponentId(customId, env.FORM_SECRET);
    } catch {
      signed = null;
    }
  }

  if (actor === null || signed === null) {
    return Effect.succeed(ephemeral("That button or form isn't valid anymore."));
  }

  return handleVerifiedApplicationComponent(input, env, context, transport, actor, signed, customId);
}
