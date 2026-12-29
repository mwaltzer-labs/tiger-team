import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { positiveInt } from "@tiger/core/schema";
import { recoverEffectVoid } from "../../background-failures.ts";
import { commandReply, verifyCommandId, type CommandComponentInput, type CommandInput } from "../../command-context.ts";
import { claimOrRetry } from "../../job-retry.ts";
import type { BotOperation } from "../../operation-layer.ts";
import { tryD1, tryD1Sync, type D1Failed } from "../../stores/d1.ts";
import { JobsStore, type JobClaimListener, type JobRecord } from "../../stores/jobs-store.ts";
import { PullStore, type PullRef, type PullScope } from "../../stores/pull-store.ts";
import type { LogCommandContext } from "../../warcraftlogs-commands.ts";
import { WarcraftLogs, type WarcraftLogsStatus } from "./service.ts";

const DEFAULT_READ_MS = 90_000;

const LIVE_PULL_JOB_KIND = "live_pull_analysis";

const LIVE_PULL_ACTOR = { member_id: "live-pulls" } as const;

const LIVE_PULL_SCOPES = ["raid", "member"] as const satisfies readonly PullScope[];

const livePullPayloadSchema = Schema.Union([
  Schema.Struct({ report: Schema.String, fight: positiveInt, scope: Schema.Literals(LIVE_PULL_SCOPES) }),
  Schema.Struct({ night: positiveInt, scope: Schema.Literal("raid") }),
  Schema.Struct({ night: Schema.String.check(Schema.isMinLength(1)), scope: Schema.Literal("member") }),
]);

const decodeLivePullPayload = Schema.decodeUnknownSync(livePullPayloadSchema);

const DISABLED_MESSAGE = "Warcraft Logs is not set up for the bot yet.";

export const WARCRAFT_LOGS_OFF_STATUS: WarcraftLogsStatus = {
  configured: false,
};

function handleOffCommand(input: CommandInput): Response | null {
  if (input.name !== "wcl") return null;

  if (input.path[1] === "show") return commandReply(DISABLED_MESSAGE);

  if (input.path[1] === "link") return commandReply(`${DISABLED_MESSAGE} Nothing was changed.`);

  return commandReply("Pick raid log or officer raid log.");
}

function handleOffComponent(input: CommandComponentInput, ctx: LogCommandContext) {
  return Effect.map(
    tryD1("warcraftlogs-off.verifyCommandId", () => verifyCommandId(input.customId, ctx.env.FORM_SECRET)),
    verified => verified === null || verified.scope !== "wcl" ? null : commandReply(DISABLED_MESSAGE, []),
  );
}

function processOffLivePullJob(
  job: JobRecord,
  now = new Date().toISOString(),
  onClaim?: JobClaimListener,
): Effect.Effect<boolean, D1Failed, BotOperation> {
  if (job.kind !== LIVE_PULL_JOB_KIND) return Effect.succeed(false);

  return Effect.gen(function* () {
    const jobs = yield* JobsStore;
    const pulls = yield* PullStore;
    const working = yield* claimOrRetry(LIVE_PULL_ACTOR, { id: job.id, now, stale_after_ms: 15 * 60_000 }, onClaim);

    if (working === null) return true;

    const body = Effect.gen(function* () {
      const payload = yield* tryD1Sync("warcraftlogs-off.decodePayload", () => decodeLivePullPayload(JSON.parse(working.payload)));

      if ("night" in payload) {
        const ref: PullRef = payload.scope === "raid" ? { scope: "raid", id: payload.night } : { scope: "member", id: payload.night };
        const night = yield* pulls.readNight(ref);

        if (night !== null && (night.summary_state === "queued" || night.summary_state === "running")) {
          yield* pulls.skipNight(ref, now);
        }

        return;
      }

      const row = yield* pulls.readPull(payload.scope, payload.report, payload.fight);

      if (row === null || (row.state !== "queued" && row.state !== "running")) return;

      yield* pulls.skipPull(payload.scope, row.report_code, row.fight, "off", now, working);
    });

    return yield* body.pipe(
      Effect.flatMap(() => jobs.complete(LIVE_PULL_ACTOR, { id: working.id, attempt: working.lease, now })),
      Effect.as(true),
      Effect.catch(error => recoverEffectVoid("live_pulls_recovery", "retry_job", jobs.retry(LIVE_PULL_ACTOR, { id: working.id, attempt: working.lease, now })).pipe(
        Effect.andThen(Effect.fail(error)),
      )),
    );
  });
}

export const WarcraftLogsOff: Layer.Layer<WarcraftLogs> = Layer.succeed(
  WarcraftLogs,
  WarcraftLogs.of({
    readAddonCoachTrends: () => Effect.succeed([]),
    status: () => Effect.succeed(WARCRAFT_LOGS_OFF_STATUS),
    runtime: (_env, _transport, now, options = {}) => Effect.succeed({
      client: null,
      guildId: 0,
      nowMs: Date.parse(now),
      clock: options.clock ?? Date.now,
      readMs: options.readMs ?? DEFAULT_READ_MS,
      pinned: options.pinned,
    }),
    handleCommand: input => Effect.succeed(handleOffCommand(input)),
    handleComponent: (input, ctx) => handleOffComponent(input, ctx),
    discoverRaidReport: () => Effect.succeed({ status: "disabled" }),
    linkRaidReport: () => Effect.succeed({ outcome: "refused", message: `${DISABLED_MESSAGE} Nothing was changed.` }),
    livePullsEnabled: () => Effect.succeed(false),
    setLivePulls: () => Effect.succeed(false),
    runGoalChecks: () => Effect.void,
    runLivePullWatcher: () => Effect.void,
    runLivePullMinute: () => Effect.void,
    processLivePullJob: (job, _env, _transport, now, onClaim) => processOffLivePullJob(job, now, onClaim),
  }),
);
