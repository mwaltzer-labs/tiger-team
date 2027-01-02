import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { Option, Predicate, Schema } from "effect";

export const DEFAULT_TIMEOUT_MS = 120_000;

export const MAX_DISTINCT_STATES = 100_000;

export const EXPECTED_MODELS = [
  "post-once.tla.ts",
  "job.tla.ts",
  "work-order.tla.ts",
  "event-delivery.tla.ts",
  "signup-obligation.tla.ts",
  "admin-operation.tla.ts",
] as const;

export interface ReadmeModelEntry {
  readonly floor: number;
  readonly rules: readonly string[];
}

const expectedInvariantSchema = Schema.Union([
  Schema.NonEmptyString,
  Schema.NonEmptyArray(Schema.NonEmptyString),
]);

const mutationSpec = Schema.Struct({
  name: Schema.String,
  model: Schema.String,
  targetFile: Schema.String,
  target: Schema.String,
  replacement: Schema.String,
  expectedInvariant: expectedInvariantSchema,
});

export type MutationSpec = typeof mutationSpec.Type;

export interface TlaRunOptions {
  readonly tlaCliPath: string;
  readonly timeoutMs: number;
  readonly cwd?: string | undefined;
}

export interface TlaRunResult {
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly elapsedMs: number;
  readonly output: string;
  readonly distinctStates: number | null;
  readonly callsNoLines: readonly string[];
  readonly skippedChecksLines: readonly string[];
}

export interface ModelCheckOutcome {
  readonly file: string;
  readonly minDistinctStates: number;
  readonly result: TlaRunResult;
  readonly failures: readonly string[];
}

export interface MutationCheckOutcome {
  readonly mutation: MutationSpec;
  readonly result: TlaRunResult;
  readonly failures: readonly string[];
}

export interface RunSuiteOptions {
  readonly repoRoot?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly skipMutations?: boolean | undefined;
  readonly modelFiles?: readonly string[] | undefined;
  readonly onModel?: ((outcome: ModelCheckOutcome) => void) | undefined;
  readonly onMutation?: ((outcome: MutationCheckOutcome) => void) | undefined;
}

export interface RunSuiteOutcome {
  readonly ok: boolean;
  readonly models: readonly ModelCheckOutcome[];
  readonly mutations: readonly MutationCheckOutcome[];
  readonly errors: readonly string[];
}

const decodeMutationsFile = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(mutationSpec)));

const DISTINCT_STATES_PATTERN = /^\d[\d,]*\s+states?\s+generated,\s+(?<count>\d[\d,]*)\s+distinct states?\s+found/u;

const CHECKS_SUMMARY_PATTERN = /tla-ts checks (?<called>\d+) of the (?<total>\d+) functions/u;

const README_ROW_PATTERN = /^\|\s*`(?<file>[a-z0-9-]+\.tla\.ts)`\s*\|\s*(?<rules>[^|]+)\|\s*(?<floor>\d[\d,]*)\s*\|/u;

const VIOLATED_INVARIANT_PATTERN = /^Error:\s+Invariant\s+(?<name>[A-Za-z_$][A-Za-z0-9_$]*)\s+is violated(?:\.| by the initial state:)$/u;

const BEHAVIOR_HEADER_PATTERN = /^Error:\s+The behavior up to this point is:$/u;

const INITIAL_VIOLATION_PATTERN = /^Error:\s+Invariant\s+[A-Za-z_$][A-Za-z0-9_$]*\s+is violated by the initial state:$/u;

const TRACE_STATE_HEADER_PATTERN = /^State\s+\d+:/u;

const STATE_ASSIGNMENT_PATTERN = /^(?:\/\\\s+)?[A-Za-z_$][A-Za-z0-9_$]*\s*=\s*\S/u;

function emptyRunResult(): TlaRunResult {
  return { exitCode: 1, timedOut: false, elapsedMs: 0, output: "", distinctStates: null, callsNoLines: [], skippedChecksLines: [] };
}

export function parseDistinctStates(output: string): number | null {
  let latest: number | null = null;

  for (const line of output.split("\n")) {
    const match = DISTINCT_STATES_PATTERN.exec(line.trim())?.groups?.count;

    if (match === undefined) continue;
    const parsed = Number.parseInt(match.replaceAll(",", ""), 10);

    if (Number.isFinite(parsed)) latest = parsed;
  }

  return latest;
}

export function findCallsNoLines(output: string): readonly string[] {
  return output.split("\n").map(line => line.trim()).filter(line => line.includes("tla-ts calls no"));
}

export function findSkippedChecksLines(output: string): readonly string[] {
  return output.split("\n").map(line => line.trim()).filter(line => {
    const match = CHECKS_SUMMARY_PATTERN.exec(line)?.groups;

    return match?.called !== undefined && match.total !== undefined
      && Number.parseInt(match.called, 10) < Number.parseInt(match.total, 10);
  });
}

export function parseReadmeModels(markdown: string): ReadonlyMap<string, ReadmeModelEntry> {
  const entries = new Map<string, ReadmeModelEntry>();

  for (const line of markdown.split("\n")) {
    const match = README_ROW_PATTERN.exec(line.trim())?.groups;

    if (match?.file === undefined || match.rules === undefined || match.floor === undefined) continue;
    const floor = Number.parseInt(match.floor.replaceAll(",", ""), 10);
    const rules = [...match.rules.matchAll(/`([A-Za-z_$][A-Za-z0-9_$]*)`/gu)].flatMap(item => item[1] === undefined ? [] : [item[1]]);

    if (Number.isInteger(floor) && floor > 0) entries.set(match.file, { floor, rules });
  }

  return entries;
}

export function findMissingExportedRules(modelSource: string, rules: readonly string[]): readonly string[] {
  const exported = new Set(
    [...modelSource.matchAll(/^\s*export\s+(?:const|let|var|function)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/gmu)]
      .flatMap(item => item[1] === undefined ? [] : [item[1]]),
  );

  return rules.filter(rule => !exported.has(rule));
}

export function parseMutationsJson(raw: string): readonly MutationSpec[] | null {
  const decoded = decodeMutationsFile(raw);

  return Option.isSome(decoded) ? decoded.value : null;
}

export function expectedInvariantsOf(expectedInvariant: MutationSpec["expectedInvariant"]): readonly string[] {
  return Predicate.isString(expectedInvariant) ? [expectedInvariant] : expectedInvariant;
}

export function parseViolatedInvariant(output: string): string | null {
  for (const line of output.split("\n")) {
    const name = VIOLATED_INVARIANT_PATTERN.exec(line.trim())?.groups?.name;

    if (name !== undefined) return name;
  }

  return null;
}

export function hasCounterexampleTrace(output: string, invariantName?: string): boolean {
  const lines = output.split("\n").map(line => line.trim());
  let mode: "seekingViolation" | "seekingTrace" | "inBehaviorHeader" | "inStateBlock" | "inInitialState" = "seekingViolation";

  for (const line of lines) {
    const violated = VIOLATED_INVARIANT_PATTERN.exec(line)?.groups?.name;

    if (violated !== undefined) {
      if (invariantName === undefined || violated === invariantName) {
        mode = INITIAL_VIOLATION_PATTERN.test(line) ? "inInitialState" : "seekingTrace";
      } else {
        mode = "seekingViolation";
      }

      continue;
    }

    if (mode === "seekingViolation") {
      continue;
    }

    if (mode === "inInitialState") {
      if (line.length === 0 || line.startsWith("Finished in ")) {
        mode = "seekingViolation";
        continue;
      }

      if (STATE_ASSIGNMENT_PATTERN.test(line)) {
        return true;
      }

      continue;
    }

    if (mode === "seekingTrace") {
      if (BEHAVIOR_HEADER_PATTERN.test(line)) {
        mode = "inBehaviorHeader";
      } else if (line.startsWith("Finished in ")) {
        mode = "seekingViolation";
      }

      continue;
    }

    if (mode === "inBehaviorHeader") {
      if (TRACE_STATE_HEADER_PATTERN.test(line)) {
        mode = "inStateBlock";
      } else if (line.startsWith("Finished in ")) {
        mode = "seekingViolation";
      }

      continue;
    }

    if (TRACE_STATE_HEADER_PATTERN.test(line)) {
      continue;
    }

    if (line.length === 0) {
      mode = "inBehaviorHeader";
      continue;
    }

    if (line.startsWith("Finished in ")) {
      mode = "seekingViolation";
      continue;
    }

    if (STATE_ASSIGNMENT_PATTERN.test(line)) {
      return true;
    }
  }

  return false;
}

export function checkModelInventory(
  specDir: string,
  expectedModels: readonly string[] = EXPECTED_MODELS,
): readonly string[] {
  const errors: string[] = [];
  const expectedSet = new Set(expectedModels);

  const actualFiles = existsSync(specDir)
    ? readdirSync(specDir).filter(file => file.endsWith(".tla.ts")).toSorted((left, right) => left.localeCompare(right))
    : [];

  const actualSet = new Set(actualFiles);

  for (const file of actualFiles) {
    if (!expectedSet.has(file)) {
      errors.push(`unregistered model file in spec/lifecycle: ${file}`);
    }
  }

  for (const file of expectedModels) {
    if (!actualSet.has(file)) {
      errors.push(`registered model file missing from spec/lifecycle: ${file}`);
    }
  }

  return errors;
}

const CORES_PER_MODEL = 2;

export const RUNS_ALONE: ReadonlySet<string> = new Set(["job.tla.ts", "job-retryBound"]);

export function runTlaModel(modelPath: string, options: TlaRunOptions): Promise<TlaRunResult> {
  const started = performance.now();

  return new Promise(resolve => {
    const child = execFile(process.execPath, [options.tlaCliPath, modelPath, "-noGenerateSpecTE", "-workers", String(CORES_PER_MODEL)], {
      cwd: options.cwd ?? path.dirname(modelPath),
      encoding: "utf8",
      timeout: options.timeoutMs,
      maxBuffer: 64 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      const elapsedMs = Math.round(performance.now() - started);
      const output = [stdout, stderr].filter(part => part.length > 0).join("\n");
      const timedOut = error?.killed === true && error.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";

      resolve({
        exitCode: timedOut ? 124 : error === null ? 0 : child.exitCode || 1,
        timedOut,
        elapsedMs,
        output,
        distinctStates: parseDistinctStates(output),
        callsNoLines: findCallsNoLines(output),
        skippedChecksLines: findSkippedChecksLines(output),
      });
    });
  });
}

export async function inPool<Item, Result>(
  items: readonly Item[],
  work: (item: Item) => Promise<Result>,
  runsAlone: (item: Item) => boolean = () => false,
  lanes = Math.max(1, Math.floor(os.availableParallelism() / CORES_PER_MODEL)),
): Promise<readonly Result[]> {
  const results = new Map<number, Result>();
  const shared: (readonly [number, Item])[] = [];

  for (const [index, item] of items.entries()) {
    if (runsAlone(item)) results.set(index, await work(item));
    else shared.push([index, item]);
  }

  const queue = shared.values();

  const worker = async (): Promise<void> => {
    for (const [index, item] of queue) results.set(index, await work(item));
  };

  await Promise.all(Array.from({ length: lanes }, worker));

  return [...results].sort(([left], [right]) => left - right).map(([, result]) => result);
}

function validateCommon(result: TlaRunResult, timeoutMs: number): string[] {
  const failures: string[] = [];

  if (result.timedOut || result.elapsedMs > timeoutMs) {
    failures.push(`timed out after ${result.elapsedMs} ms (limit ${timeoutMs} ms)`);
  }

  if (result.callsNoLines.length > 0) failures.push(`skipped exports: ${result.callsNoLines.join("; ")}`);

  if (result.skippedChecksLines.length > 0) {
    failures.push(`incomplete export coverage: ${result.skippedChecksLines.join("; ")}`);
  }

  return failures;
}

export function validateModelResult(result: TlaRunResult, minDistinctStates: number, timeoutMs: number): readonly string[] {
  const failures = validateCommon(result, timeoutMs);

  if (result.exitCode !== 0) failures.push(`expected exit 0, got ${result.exitCode}`);

  if (result.distinctStates === null) {
    failures.push("distinct state count missing from tla-ts output");
  } else if (result.distinctStates < minDistinctStates) {
    failures.push(`distinct state count ${result.distinctStates} is below floor ${minDistinctStates}`);
  } else if (result.distinctStates >= MAX_DISTINCT_STATES) {
    failures.push(`distinct state count ${result.distinctStates} reached or exceeded limit ${MAX_DISTINCT_STATES}`);
  }

  return failures;
}

export function validateMutationResult(
  result: TlaRunResult,
  expectedInvariant: MutationSpec["expectedInvariant"],
  timeoutMs: number,
): readonly string[] {
  const failures = validateCommon(result, timeoutMs);

  if (result.exitCode !== 12) failures.push(`expected exit 12, got ${result.exitCode}`);

  const expected = expectedInvariantsOf(expectedInvariant);
  const violated = parseViolatedInvariant(result.output);

  if (violated === null) {
    failures.push("violated invariant name missing from tla-ts output");
  } else if (!expected.includes(violated)) {
    failures.push(`expected invariant ${expected.join(" or ")}, got ${violated}`);
  }

  if (!hasCounterexampleTrace(result.output, violated ?? undefined)) {
    failures.push("nonempty counterexample trace missing from tla-ts output");
  }

  return failures;
}

export async function runMutationInTempDir(
  repoRoot: string,
  tlaCliPath: string,
  mutation: MutationSpec,
  timeoutMs: number,
): Promise<MutationCheckOutcome> {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "tiger-lifecycle-mutation-"));

  try {
    const specDest = path.join(tempRoot, "spec/lifecycle");
    cpSync(path.join(repoRoot, "packages/core/src/lifecycle"), path.join(tempRoot, "packages/core/src/lifecycle"), { recursive: true });
    cpSync(path.join(repoRoot, "spec/lifecycle"), specDest, { recursive: true });
    cpSync(path.join(repoRoot, "package.json"), path.join(tempRoot, "package.json"));
    cpSync(path.join(repoRoot, "packages/core/package.json"), path.join(tempRoot, "packages/core/package.json"));
    symlinkSync(path.join(repoRoot, "node_modules"), path.join(tempRoot, "node_modules"), "dir");

    const targetPath = path.join(tempRoot, mutation.targetFile);

    if (!existsSync(targetPath)) {
      return { mutation, result: emptyRunResult(), failures: [`target file not found: ${mutation.targetFile}`] };
    }

    const original = readFileSync(targetPath, "utf8");

    if (!original.includes(mutation.target)) {
      return { mutation, result: emptyRunResult(), failures: [`target snippet not found in ${mutation.targetFile}`] };
    }

    writeFileSync(targetPath, original.replace(mutation.target, mutation.replacement), "utf8");
    const result = await runTlaModel(path.join(specDest, mutation.model), { tlaCliPath, timeoutMs, cwd: tempRoot });

    return { mutation, result, failures: validateMutationResult(result, mutation.expectedInvariant, timeoutMs) };
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

export async function runSuite(options: RunSuiteOptions = {}): Promise<RunSuiteOutcome> {
  const repoRoot = options.repoRoot ?? path.resolve(import.meta.dirname, "../..");
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const tlaCliPath = path.join(repoRoot, "node_modules/tla/dist/cli.js");
  const specDir = path.join(repoRoot, "spec/lifecycle");
  const readmePath = path.join(specDir, "README.md");
  const mutationsPath = path.join(repoRoot, "tools/lifecycle-models/mutations.json");
  const errors: string[] = [];

  if (!existsSync(tlaCliPath)) return { ok: false, models: [], mutations: [], errors: [`tla CLI not found at ${tlaCliPath}`] };

  if (!existsSync(readmePath)) return { ok: false, models: [], mutations: [], errors: [`lifecycle README not found at ${readmePath}`] };

  const readmeModels = parseReadmeModels(readFileSync(readmePath, "utf8"));

  if (options.modelFiles === undefined) {
    errors.push(...checkModelInventory(specDir, EXPECTED_MODELS));
  }

  const selectedModels = options.modelFiles ?? [...EXPECTED_MODELS];
  const checks: { readonly file: string; readonly run: () => Promise<ModelCheckOutcome> }[] = [];

  for (const file of selectedModels) {
    const meta = readmeModels.get(file);

    if (meta === undefined) {
      errors.push(`missing state-count floor for ${file} in spec/lifecycle/README.md`);
      continue;
    }

    const modelPath = path.join(specDir, file);

    if (!existsSync(modelPath)) {
      errors.push(`model file not found: ${file}`);
      continue;
    }

    const missingRules = findMissingExportedRules(readFileSync(modelPath, "utf8"), meta.rules);

    if (meta.rules.length === 0 || missingRules.length > 0) {
      const ruleFailures = meta.rules.length === 0
        ? [`no rules listed for ${file} in spec/lifecycle/README.md`]
        : [`missing exported rules: ${missingRules.join(", ")}`];

      const entry: ModelCheckOutcome = { file, minDistinctStates: meta.floor, result: emptyRunResult(), failures: ruleFailures };
      checks.push({ file, run: async () => entry });
      continue;
    }

    checks.push({ file, run: async () => {
      const result = await runTlaModel(modelPath, { tlaCliPath, timeoutMs, cwd: repoRoot });

      return { file, minDistinctStates: meta.floor, result, failures: validateModelResult(result, meta.floor, timeoutMs) };
    } });
  }

  const models = await inPool(checks, async check => {
    const entry = await check.run();
    options.onModel?.(entry);

    return entry;
  }, check => RUNS_ALONE.has(check.file));

  let mutations: readonly MutationCheckOutcome[] = [];

  if (options.skipMutations !== true) {
    if (!existsSync(mutationsPath)) {
      errors.push(`mutations file not found at ${mutationsPath}`);
    } else {
      const parsed = parseMutationsJson(readFileSync(mutationsPath, "utf8"));

      if (parsed === null || parsed.length === 0) {
        errors.push(`invalid or empty mutations JSON at ${mutationsPath}`);
      } else {
        if (options.modelFiles === undefined) {
          const expectedModelSet = new Set<string>(EXPECTED_MODELS);

          for (const mutation of parsed) {
            if (!expectedModelSet.has(mutation.model)) {
              errors.push(`mutations.json references unknown model ${mutation.model} in ${mutation.name}`);
            }
          }
        }

        const coveredModels = new Set(parsed.map(item => item.model));

        for (const file of selectedModels) {
          if (!coveredModels.has(file)) errors.push(`mutations.json has no mutation for ${file}`);
        }

        const selectedMutations = parsed.filter(mutation => selectedModels.includes(mutation.model));

        for (const mutation of selectedMutations) {
          const modelRules = readmeModels.get(mutation.model)?.rules;

          if (modelRules !== undefined) {
            for (const invariant of expectedInvariantsOf(mutation.expectedInvariant)) {
              if (!modelRules.includes(invariant)) {
                errors.push(`mutation ${mutation.name} expects unknown invariant ${invariant} for ${mutation.model}`);
              }
            }
          }
        }

        mutations = await inPool(selectedMutations, async mutation => {
          const entry = await runMutationInTempDir(repoRoot, tlaCliPath, mutation, timeoutMs);
          options.onMutation?.(entry);

          return entry;
        }, mutation => RUNS_ALONE.has(mutation.name));
      }
    }
  }

  const ok = errors.length === 0 && models.every(item => item.failures.length === 0) && mutations.every(item => item.failures.length === 0);

  return { ok, models, mutations, errors };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const skipMutations = args.includes("--models-only");
  const modelArgs = args.filter(arg => !arg.startsWith("-"));
  const fmtSec = (ms: number): string => `${(ms / 1000).toFixed(2)}s`;

  const outcome = await runSuite({
    skipMutations,
    modelFiles: modelArgs.length > 0 ? modelArgs : undefined,
    onModel: model => {
      const states = model.result.distinctStates === null ? "unknown" : String(model.result.distinctStates);
      process.stdout.write(`[model] ${model.failures.length === 0 ? "PASS" : "FAIL"} ${model.file}: ${states} distinct states (floor ${model.minDistinctStates}), ${fmtSec(model.result.elapsedMs)}\n`);

      for (const failure of model.failures) process.stderr.write(`  ${model.file}: ${failure}\n`);
    },
    onMutation: item => {
      process.stdout.write(`[mutation] ${item.failures.length === 0 ? "PASS" : "FAIL"} ${item.mutation.name} (${item.mutation.model}): exit ${item.result.exitCode}, ${fmtSec(item.result.elapsedMs)}\n`);

      for (const failure of item.failures) process.stderr.write(`  ${item.mutation.name}: ${failure}\n`);
    },
  });

  for (const error of outcome.errors) process.stderr.write(`[error] ${error}\n`);

  if (!outcome.ok) process.exitCode = 1;
}
