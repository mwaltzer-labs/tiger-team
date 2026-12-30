import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { DiscordFetch } from "@tiger/core/discord";
import { botRunBudget, type BotRunBudget } from "@tiger/core/pi-bot";
import { positiveInt } from "@tiger/core/schema";
import { guardDiscordFetch } from "./discord-guard.ts";
import { D1Failed } from "./stores/d1.ts";
import { JobsStore, type JobRecord } from "./stores/jobs-store.ts";
import {
  BOT_RUNNER_ACTOR,
  RUN_JOB_KIND,
  RUN_LEASE_MS,
  RunStore,
  runJobId,
  type RunJobSettlement,
  type RunRecord,
} from "./stores/run-store.ts";
import { LeaseLost } from "./capabilities/lease.ts";
import { JobRetryError } from "./job-retry.ts";

const decodeBotRunBudget = Schema.decodeUnknownOption(botRunBudget, { onExcessProperty: "error" });

const decodeModelRounds = Schema.decodeUnknownOption(botRunBudget.fields.modelRounds);

const decodeToolCalls = Schema.decodeUnknownOption(positiveInt);

const decodeElapsedMs = Schema.decodeUnknownOption(botRunBudget.fields.elapsedMs);

export const HEARTBEAT_MS = 10_000;

export const DEFAULT_RUN_BUDGET: BotRunBudget = { modelRounds: 160, elapsedMs: 840_000 };

export interface RunnerEnv {
  readonly JOBS?: { send(message: { id: string }, options?: { delaySeconds: number }): Promise<void> };
  readonly BOT_RUN_MODEL_ROUNDS?: string | undefined;
  readonly BOT_RUN_TOOL_CALLS?: string | undefined;
  readonly BOT_RUN_ELAPSED_MS?: string | undefined;
}

export function runBudget(env: Pick<RunnerEnv, "BOT_RUN_MODEL_ROUNDS" | "BOT_RUN_TOOL_CALLS" | "BOT_RUN_ELAPSED_MS">): BotRunBudget {
  const parseNumber = (value: string | undefined) => value === undefined || value.trim() === "" ? undefined : Number(value);
  const modelRounds = Option.getOrElse(decodeModelRounds(parseNumber(env.BOT_RUN_MODEL_ROUNDS)), () => DEFAULT_RUN_BUDGET.modelRounds);
  const toolCalls = Option.getOrUndefined(decodeToolCalls(parseNumber(env.BOT_RUN_TOOL_CALLS)));
  const elapsedMs = Option.getOrElse(decodeElapsedMs(parseNumber(env.BOT_RUN_ELAPSED_MS)), () => DEFAULT_RUN_BUDGET.elapsedMs);

  return { modelRounds, ...toolCalls !== undefined && { toolCalls }, elapsedMs };
}

export const pinRun = (
  env: RunnerEnv,
  input: { readonly id: string; readonly channel: string; readonly requester: string; readonly now: string },
): Effect.Effect<RunRecord, D1Failed, RunStore> =>
  Effect.gen(function* () {
    const budget = JSON.stringify(runBudget(env));
    const store = yield* RunStore;
    const row = yield* store.pinRun({ ...input, budget });

    if (row === null) {
      return yield* Effect.fail(new D1Failed({ operation: "run.pinRun", cause: new Error("The run record is missing.") }));
    }

    return row;
  });

export const queueRun = (
  env: RunnerEnv,
  runId: string,
  now: string,
): Effect.Effect<void, D1Failed, JobsStore> =>
  Effect.gen(function* () {
    const id = runJobId(runId);
    const jobs = yield* JobsStore;

    yield* jobs.create(BOT_RUNNER_ACTOR, { id, job_key: id, kind: RUN_JOB_KIND, payload: JSON.stringify({ message_id: runId }), now });

    if (env.JOBS !== undefined) {
      const queue = env.JOBS;

      yield* Effect.tryPromise({
        try: () => queue.send({ id }),
        catch: cause => new D1Failed({ operation: "run.queueSend", cause }),
      });
    }
  });

export async function deferRunDelivery(env: Pick<RunnerEnv, "JOBS">, jobId: string, leaseUntil: string, now: string): Promise<number> {
  const leaseLeftMs = Math.min(Date.parse(leaseUntil) - Date.parse(now), RUN_LEASE_MS);
  const delaySeconds = Math.max(10, Math.ceil(leaseLeftMs / 1_000) + 2);

  if (env.JOBS === undefined) throw new JobRetryError(delaySeconds, "The jobs queue is unavailable.");

  try {
    await env.JOBS.send({ id: jobId }, { delaySeconds });
  } catch {
    throw new JobRetryError(delaySeconds, "The queue did not accept the delayed delivery.");
  }

  return delaySeconds;
}

const guardRunTransport = <R>(
  transport: DiscordFetch<R>,
  operation: string,
  message: string,
  check: Effect.Effect<boolean, D1Failed, RunStore>,
): DiscordFetch<R | RunStore> =>
  guardDiscordFetch(transport, method =>
    method === "GET"
      ? Effect.void
      : Effect.flatMap(check, ok => ok ? Effect.void : Effect.fail(new D1Failed({ operation, cause: new LeaseLost(message) }))));

export const openRunTransport = <R>(runId: string, transport: DiscordFetch<R>): DiscordFetch<R | RunStore> =>
  guardRunTransport(transport, "run.openRunTransport", "The run is closed.", Effect.flatMap(RunStore, store => store.runOpen(runId, new Date().toISOString())));

export const leasedTransport = <R>(runId: string, owner: string, transport: DiscordFetch<R>): DiscordFetch<R | RunStore> =>
  guardRunTransport(transport, "run.leasedTransport", "The lease of the run was taken.", Effect.flatMap(RunStore, store => store.leaseHeld(runId, owner, new Date().toISOString())));

export const settleUndeliveredRunJob = (
  job: Pick<JobRecord, "id" | "lease">,
  now: string,
  error: string,
): Effect.Effect<RunJobSettlement, D1Failed, RunStore> =>
  Effect.flatMap(RunStore, store => store.settleUndeliveredRunJob(job, now, error));

export const saveProgress = (runId: string, owner: string, messageId: string, text: string): Effect.Effect<void, D1Failed, RunStore> =>
  Effect.flatMap(RunStore, store => store.saveProgress(runId, owner, messageId, text));

export function runBudgetOf(run: Pick<RunRecord, "budget">): BotRunBudget {
  try {
    const parsed = decodeBotRunBudget(JSON.parse(run.budget ?? "null"));

    return Option.isSome(parsed) ? parsed.value : DEFAULT_RUN_BUDGET;
  } catch {
    return DEFAULT_RUN_BUDGET;
  }
}
