import type { DiscordFetch } from "@tiger/core/discord";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { Telemetry, noopTelemetry, type TelemetryService } from "@tiger/core/telemetry";
import { Snowflake } from "./capabilities/discord-id.ts";
import { failureCode, recoverEffectVoid } from "./background-failures.ts";
import { editProgressLine, failPersistentRequest, postProgressLine, runPersistentRequest, type RequestEnv } from "./bot-requests.ts";
import { progressAfterMs, progressReporter, withProgress } from "./bot-progress.ts";
import { withDiscordTyping } from "./discord-typing.ts";
import { JobRetryError } from "./job-retry.ts";
import { HEARTBEAT_MS, deferRunDelivery, leasedTransport, queueRun, runBudgetOf, saveProgress } from "./bot-run-state.ts";
import { LeaseLost } from "./capabilities/lease.ts";
import { RunLog, workerRunLog, writeRunEvent, type DeliveryOutcome, type RunEvent } from "./run-log.ts";
import { type BotOperation } from "./operation-layer.ts";
import { D1Failed } from "./stores/d1.ts";
import { storeFailure } from "./store-effects.ts";
import type { JobClaimListener, JobRecord } from "./stores/jobs-store.ts";
import { RunStore, type OpenRun, type RequestState, RUN_JOB_KIND, runJobId, type RunRecord } from "./stores/run-store.ts";

const decodeRunPayload = Schema.decodeUnknownSync(Schema.Struct({ message_id: Snowflake }));

const FAILURE_REPLY_MAX_AGE_MS = 60 * 60_000;

class QueueFailed extends Data.TaggedError("QueueFailed")<{ readonly cause: unknown }> {}

class WorkFailed extends Data.TaggedError("WorkFailed")<{ readonly cause: unknown }> {}

class RunLeaseLost extends Data.TaggedError("RunLeaseLost")<{ readonly step: "work" | "finish" }> {}

class RunRecordMissing extends Data.TaggedError("RunRecordMissing") {}

class RetryLater extends Data.TaggedError("RetryLater")<{ readonly reason: "request_busy" | "queue_refused"; readonly delaySeconds: number }> {}

type RunFailure = D1Failed | QueueFailed | WorkFailed | RunLeaseLost | RunRecordMissing | RetryLater;

interface RunAttempt {
  readonly run: RunRecord;
  readonly request: RequestState;
  readonly worker: string;
  readonly startedMs: number;
}

class RunQueue extends Context.Service<RunQueue, {
  readonly send: (runId: string, now: string) => Effect.Effect<void, QueueFailed>;
  readonly sendLater: (jobId: string, leaseUntil: string, now: string) => Effect.Effect<number, RetryLater | QueueFailed>;
}>()("tiger/bot/RunQueue") {}

class RunWork extends Context.Service<RunWork, {
  readonly answer: (attempt: RunAttempt) => Effect.Effect<"done" | "busy", RunLeaseLost | WorkFailed>;
  readonly failReply: (runId: string, claim: string, lastTry: boolean) => Effect.Effect<void, RunLeaseLost | WorkFailed>;
}>()("tiger/bot/RunWork") {}

type RunnerServices = RunQueue | RunWork | RunLog | Telemetry;

type RunServices = RunStore | RunnerServices;

interface Delivery {
  readonly outcome: Exclude<DeliveryOutcome, "retry" | "lease_lost">;
  readonly attempt?: number;
  readonly elapsed_ms?: number;
  readonly delay_seconds?: number;
}

function jobsQueue(env: RequestEnv, services: Context.Context<BotOperation>): RunQueue["Service"] {
  return RunQueue.of({
    send: (runId, now) => Effect.provideContext(queueRun(env, runId, now), services).pipe(
      Effect.catchCause(cause => Effect.fail(new QueueFailed({ cause: storeFailure(cause) }))),
    ),
    sendLater: (jobId, leaseUntil, now) => Effect.tryPromise({
      try: () => deferRunDelivery(env, jobId, leaseUntil, now),
      catch: cause => cause instanceof JobRetryError ? new RetryLater({ reason: "queue_refused", delaySeconds: cause.delaySeconds }) : new QueueFailed({ cause }),
    }),
  });
}

const work = <A>(program: Effect.Effect<A, D1Failed, BotOperation>, services: Context.Context<BotOperation>): Effect.Effect<A, RunLeaseLost | WorkFailed> =>
  Effect.provideContext(program, services).pipe(
    Effect.catchCause(cause => {
      const failure = storeFailure(cause);

      return Effect.fail(failure instanceof LeaseLost ? new RunLeaseLost({ step: "work" }) : new WorkFailed({ cause: failure }));
    }),
  );

function feedback(env: RequestEnv, transport: DiscordFetch<BotOperation>, attempt: RunAttempt) {
  const { run, request } = attempt;
  const target = { id: run.run_id, channel: request.channel_id, requester: request.requester_id, owner: attempt.worker };
  const note = (event: RunEvent) => writeRunEvent(run.run_id, event);
  let failing = false;

  const observed = <A, E, R>(outcome: "posted" | "edited", step: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    step.pipe(
      Effect.tap(() => Effect.sync(() => {
        failing = false;
        note({ event: "bot_run_progress", outcome });
      })),
      Effect.tapCause(cause => Effect.sync(() => {
        if (!failing) note({ event: "bot_run_progress", outcome: "failed", error: failureCode(storeFailure(cause)) });
        failing = true;
      })),
    );

  const reporter = progressReporter<D1Failed, BotOperation>({
    currentLine: Effect.flatMap(RunStore, store => store.readToolNow(run.run_id)),
    post: text => observed("posted", postProgressLine(env, transport, target, text)),
    edit: (messageId, text) => observed("edited", editProgressLine(env, transport, target, messageId, text)),
    save: (messageId, text) => saveProgress(run.run_id, attempt.worker, messageId, text),
  }, { startedMs: attempt.startedMs, afterMs: progressAfterMs(env.BOT_PROGRESS_AFTER_MS), messageId: run.progress_id, text: run.progress_text, delivered: request.reply_id !== null });

  return <A, E, R>(answer: Effect.Effect<A, E, R>) => withDiscordTyping(env, transport, request.channel_id, withProgress(reporter, answer));
}

function requestWork(env: RequestEnv, transport: DiscordFetch, services: Context.Context<BotOperation>): RunWork["Service"] {
  return RunWork.of({
    answer: attempt => work(Effect.gen(function* () {
      const fenced = leasedTransport(attempt.run.run_id, attempt.worker, transport);

      return yield* runPersistentRequest(env, fenced, attempt.run.run_id, { start: attempt.startedMs, budget: runBudgetOf(attempt.run), owner: attempt.worker, around: feedback(env, fenced, attempt) });
    }), services),
    failReply: (runId, claim, lastTry) => work(Effect.gen(function* () {
      const fenced = leasedTransport(runId, claim, transport);

      return yield* failPersistentRequest(env, fenced, runId, claim, lastTry);
    }), services),
  });
}

function runnerServices(env: RequestEnv, transport: DiscordFetch, services: Context.Context<BotOperation>, report: TelemetryService): Layer.Layer<RunnerServices> {
  return Layer.mergeAll(
    Layer.succeed(RunQueue, jobsQueue(env, services)),
    Layer.succeed(RunWork, requestWork(env, transport, services)),
    Layer.succeed(RunLog, workerRunLog),
    Layer.succeed(Telemetry, report),
  );
}

function codeOf(failure: RunFailure): string {
  return Match.value(failure).pipe(
    Match.tag("D1Failed", "QueueFailed", "WorkFailed", current => failureCode(current.cause)),
    Match.tagsExhaustive({
      RunLeaseLost: () => "lease_lost",
      RunRecordMissing: () => "record_missing",
      RetryLater: current => current.reason,
    }),
  );
}

function deliveryEvent(exit: Exit.Exit<Delivery, RunFailure>): RunEvent {
  if (Exit.isSuccess(exit)) return { event: "bot_run_delivery", ...exit.value };
  const found = Cause.findErrorOption(exit.cause);

  if (Option.isNone(found)) return { event: "bot_run_delivery", outcome: "retry", reason: Cause.hasInterruptsOnly(exit.cause) ? "interrupted" : "defect" };
  const failure = found.value;

  return Match.value(failure).pipe(
    Match.tagsExhaustive({
      RunLeaseLost: current => ({ event: "bot_run_delivery" as const, outcome: "lease_lost" as const, step: current.step }),
      RetryLater: current => ({ event: "bot_run_delivery" as const, outcome: "retry" as const, reason: current.reason, delay_seconds: current.delaySeconds }),
      RunRecordMissing: () => ({ event: "bot_run_delivery" as const, outcome: "retry" as const, reason: "record_missing" as const }),
      D1Failed: current => ({ event: "bot_run_delivery" as const, outcome: "retry" as const, reason: "store_failed" as const, error: codeOf(current) }),
      QueueFailed: current => ({ event: "bot_run_delivery" as const, outcome: "retry" as const, reason: "queue_failed" as const, error: codeOf(current) }),
      WorkFailed: current => ({ event: "bot_run_delivery" as const, outcome: "retry" as const, reason: "work_failed" as const, error: codeOf(current) }),
    }),
  );
}

function keepsJob(exit: Exit.Exit<Delivery, RunFailure>): boolean {
  return Exit.isSuccess(exit) || Option.exists(Cause.findErrorOption(exit.cause), Predicate.isTagged("RetryLater"));
}

const secondsUntil = (until: string, now: string) => Math.max(10, Math.ceil((Date.parse(until) - Date.parse(now)) / 1_000) + 1);

const wakeNext = Effect.fnUntraced(function* (run: RunRecord, now: string) {
  const store = yield* RunStore;
  const queue = yield* RunQueue;
  const log = yield* RunLog;

  yield* store.nextRun(run).pipe(
    Effect.flatMap(next => next === null ? Effect.void : queue.send(next, now)),
    Effect.catch(failure => log.emit(run.run_id, { event: "bot_run_wake_failed", error: codeOf(failure) })),
  );
});

const closeJob = Effect.fnUntraced(function* (jobId: string, now: string, onClaim?: JobClaimListener) {
  const store = yield* RunStore;
  const claimed = yield* store.claimJob(jobId, now, onClaim);

  if (claimed !== null) yield* store.completeJob(jobId, claimed.lease, now);
});

const holdLease = Effect.fnUntraced(function* (runId: string, worker: string) {
  const store = yield* RunStore;
  const log = yield* RunLog;

  const beat = Effect.flatMap(Clock.currentTimeMillis, nowMs => store.renewLease(runId, worker, nowMs)).pipe(
    Effect.catchTag("D1Failed", failure => log.emit(runId, { event: "bot_run_heartbeat", outcome: "failed", error: codeOf(failure) }).pipe(Effect.as(true))),
  );

  yield* Effect.forkScoped(Effect.sleep(HEARTBEAT_MS).pipe(
    Effect.andThen(beat),
    Effect.repeat({ while: held => held }),
    Effect.andThen(log.emit(runId, { event: "bot_run_heartbeat", outcome: "lost" })),
  ));
});

const answerRun = Effect.fnUntraced(function* (jobId: string, attempt: number, lease: number, run: RunRecord | null, request: RequestState | null, worker: string, now: string) {
  const store = yield* RunStore;
  const work = yield* RunWork;
  const log = yield* RunLog;
  const report = yield* Telemetry;

  if (run === null || request === null) return yield* new RunRecordMissing();
  const startedMs = run.started_ms ?? Date.parse(now);

  const sinceStart = Math.max(0, Date.parse(now) - startedMs);
  const attemptStart = yield* Clock.currentTimeMillis;

  yield* log.emit(run.run_id, { event: "bot_run_attempt", attempt, since_start_ms: sinceStart });
  yield* Effect.scoped(Effect.gen(function* () {
    yield* holdLease(run.run_id, worker);
    const outcome = yield* work.answer({ run, request, worker, startedMs });

    if (outcome === "busy") return yield* new RetryLater({ reason: "request_busy", delaySeconds: 30 });

    if (!(yield* store.finishRun(run.run_id, worker, new Date(yield* Clock.currentTimeMillis).toISOString()))) return yield* new RunLeaseLost({ step: "finish" });
  }));
  yield* store.completeJob(jobId, lease, new Date().toISOString());
  yield* wakeNext(run, now);
  const elapsed = sinceStart + Math.max(0, (yield* Clock.currentTimeMillis) - attemptStart);

  yield* Effect.sync(() => report.event("bot_run_done", { duration_ms: elapsed, attempts: attempt }));

  return { outcome: "done", attempt, elapsed_ms: elapsed } satisfies Delivery;
});

const attemptRun = Effect.fnUntraced(function* (jobId: string, runId: string, worker: string, now: string, onClaim?: JobClaimListener) {
  const store = yield* RunStore;

  yield* Effect.addFinalizer(() => recoverEffectVoid("bot_runner_recovery", "release_lease", store.releaseLease(runId, worker)));
  const run = yield* store.readRun(runId);
  const request = yield* store.readRequest(runId);

  if (request?.lease_until != null && request.lease_until > now) {
    return yield* new RetryLater({ reason: "request_busy", delaySeconds: secondsUntil(request.lease_until, now) });
  }

  const working = yield* store.claimJob(jobId, now, onClaim);

  if (working === null) return { outcome: "closed" } satisfies Delivery;

  return yield* answerRun(jobId, working.attempts, working.lease, run, request, worker, now).pipe(
    Effect.onExit(exit => keepsJob(exit) ? Effect.void : recoverEffectVoid("bot_runner_recovery", "retry_job", store.retryJob(jobId, working.lease, now))),
  );
});

const leaseRun = Effect.fnUntraced(function* (job: JobRecord, runId: string, now: string, onClaim?: JobClaimListener) {
  const store = yield* RunStore;
  const queue = yield* RunQueue;
  const worker = crypto.randomUUID();
  const lease = yield* store.takeLease(runId, worker, Date.parse(now));

  return yield* Match.value(lease).pipe(
    Match.discriminatorsExhaustive("status")({
      taken: () => Effect.scoped(attemptRun(job.id, runId, worker, now, onClaim)),
      busy: current => queue.sendLater(job.id, current.until, now).pipe(
        Effect.map((delay_seconds): Delivery => ({ outcome: "busy", delay_seconds })),
      ),
      gone: () => closeJob(job.id, now, onClaim).pipe(Effect.as({ outcome: "gone" } satisfies Delivery)),
      blocked: () => Effect.succeed({ outcome: "blocked" } satisfies Delivery),
    }),
  );
});

const deliverRun = Effect.fnUntraced(function* (job: JobRecord, runId: string, now: string, onClaim?: JobClaimListener) {
  const log = yield* RunLog;

  yield* leaseRun(job, runId, now, onClaim).pipe(
    Effect.onExit(exit => log.emit(runId, deliveryEvent(exit))),
    Effect.catchTag("RunLeaseLost", () => Effect.void),
  );
});

const failRun = Effect.fnUntraced(function* (job: Pick<JobRecord, "id"> & { readonly finished_at?: string | null }, runId: string, now: string) {
  const store = yield* RunStore;
  const work = yield* RunWork;
  const log = yield* RunLog;
  const report = yield* Telemetry;
  const claim = crypto.randomUUID();

  if (!(yield* store.claimFailure(runId, claim, yield* Clock.currentTimeMillis))) return yield* log.emit(runId, { event: "bot_run_failure_reply", outcome: "skipped" });

  const ended = Effect.gen(function* () {
    yield* Effect.addFinalizer(() => recoverEffectVoid("bot_runner_recovery", "release_failure_lease", store.releaseLease(runId, claim)));
    const run = yield* store.readRun(runId);

    if (run === null) return yield* new RunRecordMissing();
    const expired = Date.parse(now) - Date.parse(job.finished_at ?? now) >= FAILURE_REPLY_MAX_AGE_MS;

    const abandoned = yield* Effect.scoped(Effect.gen(function* () {
      yield* holdLease(runId, claim);

      const failure = yield* work.failReply(runId, claim, expired).pipe(
        Effect.as(null),
        Effect.catchTag("WorkFailed", failed => expired ? Effect.succeed(codeOf(failed)) : Effect.fail(failed)),
      );

      if (!(yield* store.finishRun(runId, claim, new Date(yield* Clock.currentTimeMillis).toISOString()))) return yield* new RunLeaseLost({ step: "finish" });

      return failure;
    }));

    if (abandoned !== null) yield* Effect.sync(() => report.failure("agent-run", "failure reply", "reply_abandoned"));
    yield* wakeNext(run, now);

    return abandoned;
  });

  yield* Effect.scoped(ended).pipe(
    Effect.onExit(exit => log.emit(runId, failureReplyEvent(exit))),
    Effect.catchTag("RunLeaseLost", () => Effect.void),
  );
});

function failureReplyEvent(exit: Exit.Exit<string | null, RunFailure>): RunEvent {
  if (Exit.isSuccess(exit)) return exit.value === null ? { event: "bot_run_failure_reply", outcome: "sent" } : { event: "bot_run_failure_reply", outcome: "abandoned", error: exit.value };
  const failure = Cause.findErrorOption(exit.cause);

  if (Option.isSome(failure) && Predicate.isTagged(failure.value, "RunLeaseLost")) return { event: "bot_run_failure_reply", outcome: "lease_lost" };

  return { event: "bot_run_failure_reply", outcome: "retry", error: Option.isSome(failure) ? codeOf(failure.value) : "defect" };
}

const repairRuns = Effect.fnUntraced(function* (now: string) {
  const store = yield* RunStore;
  const queue = yield* RunQueue;
  const log = yield* RunLog;
  const oldest = new Map<string, OpenRun>();

  for (const row of yield* store.openRuns(now)) if (!oldest.has(row.conversation_key)) oldest.set(row.conversation_key, row);

  const repair = Effect.fnUntraced(function* (runId: string) {
    const job = yield* store.readJob(runJobId(runId));

    if (job?.state === "failed") return yield* failRun(job, runId, now);

    if (job?.state === "done") yield* store.reopenDoneJob(runId, now);
    yield* queue.send(runId, now);

    yield* log.emit(runId, { event: "bot_run_repair", outcome: job?.state === "done" ? "reopened" : "requeued" });
  });

  yield* Effect.forEach(oldest.values(), ({ run_id: runId }) => repair(runId).pipe(
    Effect.catch(failure => log.emit(runId, { event: "bot_run_repair", outcome: "failed", error: codeOf(failure) })),
  ), { discard: true });
});

function mapRunFailure(failure: RunFailure): Effect.Effect<void, D1Failed> {
  return Match.value(failure).pipe(
    Match.tagsExhaustive({
      RunLeaseLost: () => Effect.void,
      RetryLater: current => Effect.fail(new D1Failed({
        operation: "bot-runner.retry",
        cause: new JobRetryError(current.delaySeconds, current.reason === "request_busy" ? "A worker still holds the request" : "The queue did not accept the delayed delivery."),
      })),
      RunRecordMissing: () => Effect.fail(new D1Failed({ operation: "bot-runner.missing", cause: new Error("The run record is missing") })),
      D1Failed: current => Effect.fail(current),
      QueueFailed: current => Effect.fail(new D1Failed({ operation: "bot-runner.queue", cause: current.cause })),
      WorkFailed: current => Effect.fail(new D1Failed({ operation: "bot-runner.work", cause: current.cause })),
    }),
  );
}

function runProgram<A>(
  env: RequestEnv,
  transport: DiscordFetch,
  program: Effect.Effect<A, RunFailure, RunServices>,
  report: TelemetryService = noopTelemetry,
): Effect.Effect<void, D1Failed, BotOperation> {
  return Effect.flatMap(Effect.context<BotOperation>(), services =>
    Effect.provide(program, runnerServices(env, transport, services, report)).pipe(
      Effect.asVoid,
      Effect.catch(mapRunFailure),
    ),
  );
}

const parseRunId = (job: Pick<JobRecord, "payload">): Effect.Effect<string, D1Failed> =>
  Effect.try({ try: () => decodeRunPayload(JSON.parse(job.payload)).message_id, catch: cause => new D1Failed({ operation: "bot-runner.payload", cause }) });

export function processBotRunJob(job: JobRecord, env: RequestEnv, transport: DiscordFetch, now = new Date().toISOString(), onClaim?: JobClaimListener, report?: TelemetryService): Effect.Effect<boolean, D1Failed, BotOperation> {
  if (job.kind !== RUN_JOB_KIND) return Effect.succeed(false);

  return Effect.flatMap(parseRunId(job), id => runProgram(env, transport, deliverRun(job, id, now, onClaim), report)).pipe(Effect.as(true));
}

export function failBotRun(env: RequestEnv, transport: DiscordFetch, job: Pick<JobRecord, "id" | "kind" | "payload"> & { readonly finished_at?: string | null }, now = new Date().toISOString(), report?: TelemetryService): Effect.Effect<void, D1Failed, BotOperation> {
  if (job.kind !== RUN_JOB_KIND) return Effect.void;

  return Effect.flatMap(parseRunId(job), id => runProgram(env, transport, failRun(job, id, now), report));
}

export function runBotRunMaintenance(env: RequestEnv, transport: DiscordFetch, now = new Date().toISOString(), report?: TelemetryService): Effect.Effect<void, D1Failed, BotOperation> {
  if (!env.JOBS) return Effect.void;

  return runProgram(env, transport, repairRuns(now), report);
}
