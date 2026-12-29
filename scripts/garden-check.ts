import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

type JsonLeaf = string | number | boolean | null;

type JsonEntry = JsonLeaf | readonly JsonEntry[] | { readonly [key: string]: JsonEntry };

export interface GardenCheckOutcome {
  readonly ok: boolean;
  readonly detail: string;
}

export interface GardenCheckResult extends GardenCheckOutcome {
  readonly id: string;
  readonly durationMs: number;
}

export interface GardenCheckSpec {
  readonly id: string;
  readonly run: (root: string) => GardenCheckOutcome | Promise<GardenCheckOutcome>;
}

export interface GardenReport {
  readonly ok: boolean;
  readonly results: readonly GardenCheckResult[];
  readonly totalMs: number;
}

type CommandCapture =
  | { readonly ok: true; readonly stdout: Buffer; readonly stderr: Buffer }
  | { readonly ok: false; readonly detail: string };

const DEFAULT_ROOT = fileURLToPath(new URL("../", import.meta.url));

const MAX_COMMAND_BUFFER = 32 * 1024 * 1024;

const MAX_REFERENCE_BUFFER = 16 * 1024 * 1024;

const BASELINE_PATH = "tools/oxlint/tiger/baseline.json";

const AGENT_TOOL_ACCESS_DOC = "docs/agent-tool-access.md";

const CHECK_DOCS_SCRIPT = "scripts/check-docs.ts";

const RESOLVED_SCRIPT = "tools/oxlint/tiger/resolved.ts";

const CAPABILITIES_SCRIPT = "tools/capabilities/capabilities.ts";

const INFRA_CONTRACT_SCRIPT = "tools/infra-contract/check.ts";

const ARCHITECTURE_SCRIPT = "tools/architecture/check.ts";

const PUBLIC_HYGIENE_SCRIPT = "scripts/public-hygiene.ts";

function isJsonRecord(value: JsonEntry | undefined): value is { readonly [key: string]: JsonEntry } {
  return value !== null && value !== undefined && Object.prototype.toString.call(value) === "[object Object]";
}

function captureCommand(
  root: string,
  command: string,
  args: readonly string[],
  maxBytes: number,
): Promise<CommandCapture> {
  return new Promise((finish) => {
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE ?? join(tmpdir(), "tiger-node-compile-cache"),
    };

    const child = spawn(command, args, {
      cwd: root,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const settle = (outcome: CommandCapture): void => {
      if (settled) return;
      settled = true;
      finish(outcome);
    };

    const appendChunk = (target: Buffer[], chunk: Buffer | string): void => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      totalBytes += buffer.length;

      if (totalBytes > maxBytes) {
        child.kill("SIGKILL");
        settle({
          ok: false,
          detail: `${command} ${args.join(" ")} exceeded ${String(maxBytes)} byte output limit`,
        });

        return;
      }

      target.push(buffer);
    };

    child.stdout.on("data", (chunk: Buffer | string) => {
      appendChunk(stdoutChunks, chunk);
    });

    child.stderr.on("data", (chunk: Buffer | string) => {
      appendChunk(stderrChunks, chunk);
    });

    child.on("error", (error: Error) => {
      settle({
        ok: false,
        detail: `${command} ${args.join(" ")} failed to start: ${error.message}`,
      });
    });

    child.on("close", (code, signal) => {
      if (settled) return;
      const stdout = Buffer.concat(stdoutChunks);
      const stderr = Buffer.concat(stderrChunks);

      if (code !== 0) {
        const parts: string[] = [];
        const stdoutTrimmed = stdout.toString("utf8").trim();
        const stderrTrimmed = stderr.toString("utf8").trim();

        if (stdoutTrimmed.length > 0) parts.push(stdoutTrimmed);

        if (stderrTrimmed.length > 0) parts.push(stderrTrimmed);

        const combined = parts.join("\n");

        if (combined.length > 0) {
          settle({ ok: false, detail: combined });

          return;
        }

        if (signal !== null) {
          settle({
            ok: false,
            detail: `${command} ${args.join(" ")} terminated by signal ${signal}`,
          });

          return;
        }

        settle({
          ok: false,
          detail: `${command} ${args.join(" ")} exited with status ${String(code)}`,
        });

        return;
      }

      settle({ ok: true, stdout, stderr });
    });
  });
}

export async function runCommandCheck(
  root: string,
  command: string,
  args: readonly string[],
): Promise<GardenCheckOutcome> {
  const captured = await captureCommand(root, command, args, MAX_COMMAND_BUFFER);

  if (!captured.ok) return captured;

  const parts: string[] = [];
  const stdoutTrimmed = captured.stdout.toString("utf8").trim();
  const stderrTrimmed = captured.stderr.toString("utf8").trim();

  if (stdoutTrimmed.length > 0) parts.push(stdoutTrimmed);

  if (stderrTrimmed.length > 0) parts.push(stderrTrimmed);

  const lines = parts.join("\n").split("\n").filter((line) => line.trim().length > 0);

  return {
    ok: true,
    detail: lines.at(-1) ?? "ok",
  };
}

async function checkInfraContract(
  root: string,
  prebuiltAgentTypes?: GardenCheckOutcome,
): Promise<GardenCheckOutcome> {
  const types = prebuiltAgentTypes ?? await runCommandCheck(root, "npm", ["run", "types", "--workspace", "@tiger/agent"]);

  if (!types.ok) {
    return {
      ok: false,
      detail: `Failed to generate agent Worker types before infra-contract check:\n${types.detail}`,
    };
  }

  return runCommandCheck(root, process.execPath, [join(root, INFRA_CONTRACT_SCRIPT)]);
}

export function checkZeroDebtBaseline(root: string): GardenCheckOutcome {
  const baselineFile = join(root, BASELINE_PATH);

  if (!existsSync(baselineFile)) {
    return {
      ok: false,
      detail: `Missing lint baseline at ${BASELINE_PATH}. Fix: restore ${BASELINE_PATH} with all rules at 0.`,
    };
  }

  let parsed: JsonEntry;

  try {
    parsed = JSON.parse(readFileSync(baselineFile, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    return {
      ok: false,
      detail: `Invalid JSON in ${BASELINE_PATH} (${message}). Fix: repair ${BASELINE_PATH} with all rules at 0.`,
    };
  }

  if (!isJsonRecord(parsed) || parsed.version !== 1 || !isJsonRecord(parsed.rules)) {
    return {
      ok: false,
      detail: `Malformed ${BASELINE_PATH} (expected version 1 and rules object). Fix: restore the valid zero-debt baseline structure.`,
    };
  }

  const ruleEntries = Object.entries(parsed.rules);
  const violations: string[] = [];

  for (const [rule, fileMap] of ruleEntries) {
    if (!isJsonRecord(fileMap)) {
      violations.push(`${rule}: expected file map, got ${String(fileMap)}`);
      continue;
    }

    for (const [file, count] of Object.entries(fileMap)) {
      if (!Number.isInteger(count) || count !== 0) {
        violations.push(`${rule} -> ${file}: ${String(count)}`);
      }
    }
  }

  if (violations.length > 0) {
    const suffix = violations.length === 1 ? "entry" : "entries";

    return {
      ok: false,
      detail: [
        `Non-zero baseline debt in ${BASELINE_PATH} (${violations.length} ${suffix}):`,
        ...violations.map((item) => `  - ${item}`),
        `Fix: resolve the underlying lint violations and keep every rule in ${BASELINE_PATH} at 0.`,
      ].join("\n"),
    };
  }

  return {
    ok: true,
    detail: `baseline ok (${ruleEntries.length} rules at 0)`,
  };
}

export async function checkAgentToolAccessFreshness(
  root: string,
  expectedOutput?: Buffer,
): Promise<GardenCheckOutcome> {
  const docFile = join(root, AGENT_TOOL_ACCESS_DOC);

  if (!existsSync(docFile)) {
    return {
      ok: false,
      detail: `Missing ${AGENT_TOOL_ACCESS_DOC}. Fix: run \`node ${CAPABILITIES_SCRIPT} reference > ${AGENT_TOOL_ACCESS_DOC}\`.`,
    };
  }

  let generated: Buffer;

  if (expectedOutput !== undefined) {
    generated = expectedOutput;
  } else {
    const captured = await captureCommand(
      root,
      process.execPath,
      [join(root, CAPABILITIES_SCRIPT), "reference"],
      MAX_REFERENCE_BUFFER,
    );

    if (!captured.ok) return captured;

    generated = captured.stdout;
  }

  const committed = readFileSync(docFile);

  if (Buffer.compare(committed, generated) !== 0) {
    return {
      ok: false,
      detail: `${AGENT_TOOL_ACCESS_DOC} is out of date. Fix: run \`node ${CAPABILITIES_SCRIPT} reference > ${AGENT_TOOL_ACCESS_DOC}\`.`,
    };
  }

  return {
    ok: true,
    detail: `${AGENT_TOOL_ACCESS_DOC} matches capabilities reference`,
  };
}

export const DEFAULT_GARDEN_CHECKS: readonly GardenCheckSpec[] = [
  {
    id: "check:docs",
    run: (root) => runCommandCheck(root, process.execPath, [join(root, CHECK_DOCS_SCRIPT)]),
  },
  {
    id: "check:resolved",
    run: (root) => runCommandCheck(root, process.execPath, [join(root, RESOLVED_SCRIPT)]),
  },
  {
    id: "infra-contract",
    run: (root) => checkInfraContract(root),
  },
  {
    id: "architecture",
    run: (root) => runCommandCheck(root, process.execPath, [join(root, ARCHITECTURE_SCRIPT)]),
  },
  {
    id: "baseline-zero-debt",
    run: checkZeroDebtBaseline,
  },
  {
    id: "agent-tool-access-freshness",
    run: (root) => checkAgentToolAccessFreshness(root),
  },
  {
    id: "public-hygiene",
    run: (root) => runCommandCheck(root, process.execPath, [join(root, PUBLIC_HYGIENE_SCRIPT)]),
  },
];

function gardenConcurrencyLimit(): number {
  const limit = process.env.CI === "true" ? 2 : 3;

  return Math.max(1, Math.min(limit, availableParallelism()));
}

export async function runGardenChecks(
  root: string = DEFAULT_ROOT,
  checks: readonly GardenCheckSpec[] = DEFAULT_GARDEN_CHECKS,
): Promise<GardenReport> {
  const started = performance.now();
  let effectiveChecks = checks;

  if (checks === DEFAULT_GARDEN_CHECKS) {
    const agentTypes = await runCommandCheck(root, "npm", ["run", "types", "--workspace", "@tiger/agent"]);
    effectiveChecks = checks.map((check) =>
      check.id === "infra-contract"
        ? { id: check.id, run: (targetRoot) => checkInfraContract(targetRoot, agentTypes) }
        : check);
  }

  const resultsByIndex = new Map<number, GardenCheckResult>();
  const workerCount = Math.min(effectiveChecks.length, gardenConcurrencyLimit());
  let nextIndex = 0;

  const runWorker = async (): Promise<void> => {
    while (nextIndex < effectiveChecks.length) {
      const index = nextIndex;
      nextIndex += 1;
      const check = effectiveChecks[index];

      if (check === undefined) continue;

      const checkStarted = performance.now();
      const outcome = await check.run(root);
      const durationMs = Math.round(performance.now() - checkStarted);

      resultsByIndex.set(index, {
        id: check.id,
        ok: outcome.ok,
        durationMs,
        detail: outcome.detail,
      });
    }
  };

  await Promise.all(Array.from({ length: workerCount }, runWorker));

  const results: GardenCheckResult[] = [];

  for (let index = 0; index < effectiveChecks.length; index += 1) {
    const entry = resultsByIndex.get(index);

    if (entry !== undefined) results.push(entry);
  }

  const totalMs = Math.round(performance.now() - started);

  return {
    ok: results.every((item) => item.ok),
    results,
    totalMs,
  };
}

export function formatGardenReport(report: GardenReport): string {
  const lines: string[] = [];

  for (const item of report.results) {
    if (item.ok) {
      lines.push(`[PASS] ${item.id} (${item.durationMs}ms): ${item.detail}`);
    } else {
      lines.push(`[FAIL] ${item.id} (${item.durationMs}ms)`);

      for (const detailLine of item.detail.split("\n")) {
        lines.push(`  ${detailLine}`);
      }
    }
  }

  const passed = report.results.filter((item) => item.ok).length;
  const total = report.results.length;

  if (report.ok) {
    lines.push(`garden:check ok (${passed}/${total} checks passed in ${report.totalMs}ms)`);
  } else {
    lines.push(`garden:check failed (${total - passed}/${total} checks failed in ${report.totalMs}ms)`);
  }

  return `${lines.join("\n")}\n`;
}

export async function runCli(
  root: string = DEFAULT_ROOT,
  checks: readonly GardenCheckSpec[] = DEFAULT_GARDEN_CHECKS,
): Promise<number> {
  const report = await runGardenChecks(root, checks);
  const output = formatGardenReport(report);

  if (report.ok) {
    process.stdout.write(output);

    return 0;
  }

  process.stderr.write(output);

  return 1;
}

const isEntryPoint =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntryPoint) {
  process.exitCode = await runCli();
}
