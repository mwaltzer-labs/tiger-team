import { spawn } from "node:child_process";
import os from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

export interface UpgradeSeamStep {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
}

export interface UpgradeSeamSpec {
  readonly id: string;
  readonly description: string;
  readonly steps: readonly UpgradeSeamStep[];
  readonly requiredPaths: readonly string[];
  readonly estimatedMs: number;
}

export interface UpgradeSeamResult {
  readonly id: string;
  readonly description: string;
  readonly ok: boolean;
  readonly exitCode: number;
  readonly durationMs: number;
  readonly output: string;
}

export interface UpgradeCanaryReport {
  readonly ok: boolean;
  readonly concurrency: number;
  readonly totalMs: number;
  readonly results: readonly UpgradeSeamResult[];
}

export interface UpgradeCanaryOptions {
  readonly root?: string;
  readonly seams?: readonly UpgradeSeamSpec[];
  readonly concurrency?: number;
  readonly timeoutMs?: number;
  readonly runner?: typeof runSeamCommand;
}

const DEFAULT_ROOT = fileURLToPath(new URL("../", import.meta.url));

const DEFAULT_TIMEOUT_MS = 45_000;

const COHERENCE_ENV = {
  COHERENCE_TELEMETRY: "0",
  COHERENCE_NO_UPDATE_CHECK: "1",
  COHERENCE_NO_WARM_UP: "1",
  DO_NOT_TRACK: "1",
} as const;

export const UPGRADE_SEAMS: readonly UpgradeSeamSpec[] = [
  {
    id: "coherence-hooks",
    description: "@posthog/coherence + antigravity lifecycle hook + spec schema check",
    steps: [
      { command: "sh", args: ["tools/coherence/hooks.test.sh"], env: COHERENCE_ENV },
      {
        command: "node",
        args: ["tools/coherence/node_modules/@posthog/coherence/dist/cli.js", "spec", "--check"],
        env: COHERENCE_ENV,
      },
    ],
    requiredPaths: [
      "tools/coherence/hooks.test.sh",
      "tools/coherence/package.json",
    ],
    estimatedMs: 7_000,
  },
  {
    id: "pi-durable-agent",
    description: "@earendil-works/pi-* + agents + wrangler + miniflare + QuickJS Wasm + PI_SCHEMA_ID",
    steps: [
      { command: "node", args: ["apps/agent/scripts/agent-types.ts"] },
      { command: "node", args: ["scripts/build-output.ts"], cwd: "apps/agent" },
      { command: "node", args: ["--test", "test/pi-release.test.ts", "test/worker.test.ts"], cwd: "apps/agent" },
    ],
    requiredPaths: [
      "apps/agent/scripts/agent-types.ts",
      "apps/agent/scripts/build-output.ts",
      "apps/agent/test/pi-release.test.ts",
      "apps/agent/test/worker.test.ts",
    ],
    estimatedMs: 6_600,
  },
  {
    id: "lua-addon-roundtrip",
    description: "Lua 5.1 + luacheck + Lua/Go/Worker/Sentry diagnostics roundtrip",
    steps: [
      { command: "luacheck", args: ["--no-cache", "--config", ".luacheckrc", "addon/TigerQuartermaster"] },
      { command: "sh", args: ["addon/test/diagnostics-roundtrip.test.sh"] },
    ],
    requiredPaths: [
      ".luacheckrc",
      "addon/TigerQuartermaster",
      "addon/test/diagnostics-roundtrip.test.sh",
    ],
    estimatedMs: 6_200,
  },
  {
    id: "tear-bun",
    description: "@anomaly/tear + @anomaly/tear-cloudflare + Bun + Durable Object MBT",
    steps: [
      {
        command: "node_modules/.bin/tear",
        args: ["test", "apps/bot/test/tear/signup-order.system.ts", "--runs", "2", "--schedule", "random", "--time", "15s"],
      },
    ],
    requiredPaths: [
      "apps/bot/test/tear/signup-order.system.ts",
    ],
    estimatedMs: 6_000,
  },
  {
    id: "astro-site",
    description: "Astro 7 + sharp + svgo/css-select + TS 6 + Temporal + Discord Activity transport",
    steps: [
      {
        command: "node",
        args: [
          "--test",
          "apps/site/src/lib/site-build.test.ts",
          "apps/site/src/lib/raid-band.test.ts",
          "apps/site/src/lib/activity-transport.test.ts",
        ],
      },
    ],
    requiredPaths: [
      "apps/site/src/lib/site-build.test.ts",
      "apps/site/src/lib/raid-band.test.ts",
      "apps/site/src/lib/activity-transport.test.ts",
    ],
    estimatedMs: 5_200,
  },
  {
    id: "worker-miniflare-d1",
    description: "Bot Worker + Miniflare (workerd) + D1 + @effect/sql-d1 + esbuild",
    steps: [{ command: "node", args: ["--test", "apps/bot/test/events-assets.test.ts"] }],
    requiredPaths: ["apps/bot/test/events-assets.test.ts"],
    estimatedMs: 2_700,
  },
  {
    id: "sentry-xml-parsers",
    description: "@sentry/cloudflare debug IDs + rolldown + sentry CLI + fast-xml-parser + entities",
    steps: [
      {
        command: "node",
        args: ["--test", "apps/bot/test/sentry-debug-id.test.ts", "apps/bot/test/patchbot-sources.test.ts"],
      },
    ],
    requiredPaths: [
      "apps/bot/test/sentry-debug-id.test.ts",
      "apps/bot/test/patchbot-sources.test.ts",
    ],
    estimatedMs: 2_500,
  },
  {
    id: "oxlint-resolved",
    description: "oxlint + @oxlint/plugins + @shadcn/lint + custom plugins + resolved config snapshot",
    steps: [
      { command: "node", args: ["tools/oxlint/tiger/ratchet.ts", "--deny-warnings", "packages/core/src/schema.ts"] },
      { command: "node", args: ["tools/oxlint/tiger/resolved.ts"] },
      { command: "node", args: ["--test", "tools/oxlint/anti-slop/rules/max-ternary-depth.test.ts"] },
    ],
    requiredPaths: [
      "tools/oxlint/tiger/ratchet.ts",
      "packages/core/src/schema.ts",
      "tools/oxlint/tiger/resolved.ts",
      "tools/oxlint/anti-slop/rules/max-ternary-depth.test.ts",
    ],
    estimatedMs: 2_100,
  },
  {
    id: "effect-tsgo",
    description: "Effect + @effect/tsgo (tsrs) + @effect/language-service tsconfig plugin",
    steps: [{ command: "node", args: ["--test", "apps/bot/test/effect-diagnostics.test.ts"] }],
    requiredPaths: ["apps/bot/test/effect-diagnostics.test.ts"],
    estimatedMs: 1_900,
  },
  {
    id: "tla-lifecycle",
    description: "tla (0.0.21) + @typescript/typescript6 invariant violation check",
    steps: [
      {
        command: "node",
        args: [
          ".github/scripts/run-counted-node-test.mjs",
          "--test-name-pattern=fails on a model whose invariant breaks",
          "tools/lifecycle-models/run.test.ts",
        ],
      },
    ],
    requiredPaths: [
      ".github/scripts/run-counted-node-test.mjs",
      "tools/lifecycle-models/run.test.ts",
    ],
    estimatedMs: 1_300,
  },
  {
    id: "go-uploader",
    description: "Go uploader vet and unit tests",
    steps: [
      { command: "go", args: ["-C", "tools/qm-uploader", "vet", "./..."] },
      { command: "go", args: ["-C", "tools/qm-uploader", "test", "."] },
    ],
    requiredPaths: ["tools/qm-uploader/go.mod"],
    estimatedMs: 1_000,
  },
  {
    id: "xstate-effect-vitest",
    description: "Effect v4 + @effect/vitest + Vitest 5 + XState v6 + @xstate/effect",
    steps: [
      {
        command: "node",
        args: [
          "node_modules/vitest/vitest.mjs",
          "run",
          "--config",
          "tools/vitest.effect.config.ts",
          "apps/bot/test/effect/lifecycle-effect-actor.effect.test.ts",
        ],
      },
    ],
    requiredPaths: [
      "tools/vitest.effect.config.ts",
      "apps/bot/test/effect/lifecycle-effect-actor.effect.test.ts",
    ],
    estimatedMs: 600,
  },
  {
    id: "alchemy-stack",
    description: "Alchemy 2 + @alchemy.run/cloudflare + @alchemy.run/test removal policy",
    steps: [{ command: "node", args: ["--test", "apps/bot/test/protect-production.test.ts"] }],
    requiredPaths: ["apps/bot/test/protect-production.test.ts"],
    estimatedMs: 550,
  },
  {
    id: "spock-z3",
    description: "spock-cli + Z3 SMT solver inductive proof (spec/ReminderCancel.spock)",
    steps: [
      { command: "node_modules/.bin/spock", args: ["fmt", "--check", "spec"] },
      { command: "node_modules/.bin/spock", args: ["prove", "spec", "--model", "safe", "--no-cache"] },
    ],
    requiredPaths: [
      "spec/ReminderCancel.spock",
    ],
    estimatedMs: 360,
  },
];

interface StepOutcome {
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly output: string;
}

function isProcessGroupAlive(pid: number | undefined): boolean {
  if (pid === undefined) return false;

  try {
    process.kill(-pid, 0);

    return true;
  } catch {
    return false;
  }
}

async function waitForProcessGroupExit(pid: number | undefined, maxWaitMs: number): Promise<boolean> {
  const deadline = performance.now() + maxWaitMs;

  while (isProcessGroupAlive(pid)) {
    if (performance.now() >= deadline) return false;

    await new Promise<void>((resolveWait) => {
      setTimeout(resolveWait, 15);
    });
  }

  return true;
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;

  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      return;
    }
  }
}

function runSingleStep(
  root: string,
  step: UpgradeSeamStep,
  timeoutMs: number,
): Promise<StepOutcome> {
  const executable = step.command === "node" ? process.execPath : step.command;
  const cwd = step.cwd === undefined ? root : join(root, step.cwd);
  const baseEnv: Record<string, string | undefined> = {};

  for (const [key, value] of Object.entries(process.env)) {
    if (key !== "NODE_TEST_CONTEXT") {
      baseEnv[key] = value;
    }
  }

  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    CI: "true",
    WRANGLER_HIDE_BANNER: "true",
    NODE_COMPILE_CACHE: process.env["NODE_COMPILE_CACHE"] ?? join(os.tmpdir(), "tiger-check-upgrade-cache"),
    ...step.env,
  };

  return new Promise((resolveStep) => {
    const child = spawn(executable, [...step.args], {
      cwd,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const chunks: string[] = [];
    let timedOut = false;
    let settled = false;
    let killEscalation: NodeJS.Timeout | undefined;

    const finish = (outcome: StepOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      if (killEscalation !== undefined) {
        clearTimeout(killEscalation);
      }

      resolveStep(outcome);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(child.pid, "SIGTERM");
      killEscalation = setTimeout(() => {
        killProcessGroup(child.pid, "SIGKILL");
      }, 250);
      killEscalation.unref();
    }, Math.max(1, timeoutMs));

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => chunks.push(chunk));
    child.stderr.on("data", (chunk: string) => chunks.push(chunk));

    child.on("error", (error: Error) => {
      chunks.push(error.message);
      finish({ exitCode: 1, timedOut: false, output: chunks.join("").trim() });
    });

    child.on("close", (code: number | null) => {
      if (!timedOut) {
        finish({
          exitCode: code ?? 1,
          timedOut: false,
          output: chunks.join("").trim(),
        });

        return;
      }

      void (async () => {
        if (!(await waitForProcessGroupExit(child.pid, 150))) {
          killProcessGroup(child.pid, "SIGKILL");
          await waitForProcessGroupExit(child.pid, 1_000);
        }

        finish({
          exitCode: 124,
          timedOut: true,
          output: chunks.join("").trim(),
        });
      })();
    });
  });
}

export async function runSeamCommand(
  root: string,
  spec: UpgradeSeamSpec,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<UpgradeSeamResult> {
  const started = performance.now();
  const outputs: string[] = [];

  for (const step of spec.steps) {
    const remainingMs = Math.max(1, Math.round(timeoutMs - (performance.now() - started)));
    const outcome = await runSingleStep(root, step, remainingMs);

    if (outcome.output.length > 0) {
      outputs.push(outcome.output);
    }

    if (outcome.timedOut || outcome.exitCode !== 0) {
      return {
        id: spec.id,
        description: spec.description,
        ok: false,
        exitCode: outcome.timedOut ? 124 : outcome.exitCode,
        durationMs: Math.round(performance.now() - started),
        output: outputs.join("\n").trim(),
      };
    }
  }

  return {
    id: spec.id,
    description: spec.description,
    ok: true,
    exitCode: 0,
    durationMs: Math.round(performance.now() - started),
    output: outputs.join("\n").trim(),
  };
}

export async function runUpgradeCanary(options: UpgradeCanaryOptions = {}): Promise<UpgradeCanaryReport> {
  const root = options.root ?? DEFAULT_ROOT;
  const requestedSeams = options.seams ?? UPGRADE_SEAMS;
  const scheduled = [...requestedSeams].toSorted((left, right) => right.estimatedMs - left.estimatedMs);
  const defaultConcurrency = Math.min(4, os.availableParallelism());
  const concurrency = Math.max(1, Math.min(options.concurrency ?? defaultConcurrency, scheduled.length || 1));
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const runner = options.runner ?? runSeamCommand;
  const started = performance.now();
  const byId = new Map<string, UpgradeSeamResult>();
  const queue = scheduled.entries();

  const worker = async (): Promise<void> => {
    for (const [, spec] of queue) {
      byId.set(spec.id, await runner(root, spec, timeoutMs));
    }
  };

  await Promise.all(Array.from({ length: concurrency }, worker));

  const orderedResults = requestedSeams.flatMap((spec) => {
    const found = byId.get(spec.id);

    return found === undefined ? [] : [found];
  });

  return {
    ok: orderedResults.every((item) => item.ok),
    concurrency,
    totalMs: Math.round(performance.now() - started),
    results: orderedResults,
  };
}

export function formatUpgradeCanaryReport(report: UpgradeCanaryReport): string {
  const lines: string[] = [];

  for (const item of report.results) {
    lines.push(`[${item.ok ? "PASS" : "FAIL"}] ${item.id} (${item.durationMs}ms): ${item.description}`);

    if (!item.ok && item.output.length > 0) {
      for (const line of item.output.split("\n").slice(-20)) {
        lines.push(`  ${line}`);
      }
    }
  }

  const passed = report.results.filter((item) => item.ok).length;
  const verb = report.ok ? "ok" : "failed";

  lines.push(
    `check:upgrade ${verb} (${passed}/${report.results.length} seams passed in ${report.totalMs}ms, concurrency=${report.concurrency})`,
  );

  return `${lines.join("\n")}\n`;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const jsonMode = process.argv.includes("--json");
  const report = await runUpgradeCanary();
  const text = jsonMode ? `${JSON.stringify(report, null, 2)}\n` : formatUpgradeCanaryReport(report);

  if (report.ok) {
    process.stdout.write(text);
  } else {
    process.stderr.write(text);
    process.exitCode = 1;
  }
}
