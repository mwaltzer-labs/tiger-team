import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import {
  DEFAULT_TIMEOUT_MS,
  EXPECTED_MODELS,
  checkModelInventory,
  expectedInvariantsOf,
  hasCounterexampleTrace,
  inPool,
  RUNS_ALONE,
  parseDistinctStates,
  parseMutationsJson,
  parseReadmeModels,
  parseViolatedInvariant,
  runSuite,
  runTlaModel,
  validateModelResult,
  validateMutationResult,
} from "./run.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

async function withTempWorkspace(run: (tempDir: string) => Promise<void>): Promise<void> {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "tiger-lifecycle-runner-test-"));

  try {
    await run(tempDir);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function seedTempRepo(root: string, modelFile: string, modelSource: string, floor: number, rules = "`ok`"): void {
  mkdirSync(path.join(root, "spec/lifecycle"), { recursive: true });
  mkdirSync(path.join(root, "packages/core/src/lifecycle"), { recursive: true });
  mkdirSync(path.join(root, "tools/lifecycle-models"), { recursive: true });
  symlinkSync(path.join(REPO_ROOT, "node_modules"), path.join(root, "node_modules"), "dir");
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "fixture", type: "module" }), "utf8");
  writeFileSync(path.join(root, "packages/core/package.json"), JSON.stringify({ name: "@tiger/core", type: "module" }), "utf8");
  writeFileSync(path.join(root, "spec/lifecycle", modelFile), modelSource, "utf8");
  writeFileSync(
    path.join(root, "spec/lifecycle/README.md"),
    `# Fixture\n\n| Model | Rules | State floor |\n| --- | --- | ---: |\n| \`${modelFile}\` | ${rules} | ${floor} |\n`,
    "utf8",
  );
}

describe("lifecycle model runner", () => {
  it("parses rules and state-count floors from spec/lifecycle/README.md markdown tables", () => {
    const parsed = parseReadmeModels([
      "| Model | Rules | State floor |",
      "| --- | --- | ---: |",
      "| `job.tla.ts` | `oneLiveLease`, `retryBound` | 1,250 |",
      "| `work-order.tla.ts` | `oneCrafter` | 20 |",
    ].join("\n"));

    assert.deepEqual(parsed.get("job.tla.ts"), { floor: 1250, rules: ["oneLiveLease", "retryBound"] });
    assert.deepEqual(parsed.get("work-order.tla.ts"), { floor: 20, rules: ["oneCrafter"] });
    assert.equal(parsed.get("missing.tla.ts"), undefined);
  });

  it("reads the final distinct state count and ignores intermediate TLC Progress lines", () => {
    const tlcOutput = [
      "Progress(13) at 2026-12-19 09:25:57: 2,218 states generated (2,218 s/min), 524 distinct states found (524 ds/min), 88 states left on queue.",
      "Model checking completed. No error has been found.",
      "11365 states generated, 2138 distinct states found, 0 states left on queue.",
    ].join("\n");

    assert.equal(parseDistinctStates(tlcOutput), 2138);
    assert.equal(parseDistinctStates("Progress(5): 100 states generated (100 s/min), 50 distinct states found (50 ds/min), 10 states left on queue."), null);
  });

  it("fails on a model whose invariant breaks (exit 12)", async () => {
    await withTempWorkspace(async root => {
      seedTempRepo(
        root,
        "broken.tla.ts",
        "let count: 0 | 1 | 2 | 3 = 0;\nexport const increment = (): void => { if (count === 0) count = 1; else if (count === 1) count = 2; else if (count === 2) count = 3; };\nexport const small = (): boolean => count < 3;\n",
        2,
        "`small`",
      );

      const outcome = await runSuite({ repoRoot: root, skipMutations: true, modelFiles: ["broken.tla.ts"] });
      assert.equal(outcome.ok, false);
      assert.equal(outcome.models[0]?.result.exitCode, 12);
      assert.equal(outcome.models[0]?.failures.some(item => item.includes("expected exit 0, got 12")), true);
    });
  });

  it("fails on a model that skips an exported function even when tla-ts exits 0", async () => {
    await withTempWorkspace(async root => {
      seedTempRepo(
        root,
        "skipped.tla.ts",
        "let count: 0 | 1 = 0;\nexport const tick = (): void => { if (count === 0) count = 1; };\nexport const ignoredAsync = async (): Promise<void> => { await Promise.resolve(); };\nexport const ok = (): boolean => count === 0 || count === 1;\n",
        2,
      );

      const outcome = await runSuite({ repoRoot: root, skipMutations: true, modelFiles: ["skipped.tla.ts"] });
      assert.equal(outcome.ok, false);
      assert.equal(outcome.models[0]?.result.exitCode, 0);
      assert.equal((outcome.models[0]?.result.callsNoLines.length ?? 0) > 0, true);
      assert.equal((outcome.models[0]?.result.skippedChecksLines.length ?? 0) > 0, true);
      assert.equal(outcome.models[0]?.failures.some(item => item.includes("skipped exports")), true);
      assert.equal(outcome.models[0]?.failures.some(item => item.includes("incomplete export coverage")), true);
    });
  });

  it("reports a stuck checker as a timeout and a missing file as a failure", async () => {
    await withTempWorkspace(async root => {
      const stuck = path.join(root, "stuck.mjs");
      writeFileSync(stuck, "setInterval(() => {}, 1000);\n");

      const late = await runTlaModel(stuck, { tlaCliPath: stuck, timeoutMs: 300 });
      assert.equal(late.timedOut, true);
      assert.equal(late.exitCode, 124);

      const missing = await runTlaModel(stuck, { tlaCliPath: path.join(root, "missing.mjs"), timeoutMs: 10_000 });
      assert.equal(missing.timedOut, false);
      assert.notEqual(missing.exitCode, 0);
    });
  });

  it("runs every item once and keeps the order", async () => {
    const items = Array.from({ length: 50 }, (_, index) => index);
    const seen: number[] = [];

    const results = await inPool(items, async item => {
      await delay((50 - item) % 7);
      seen.push(item);

      return item * 2;
    });

    assert.deepEqual(results, items.map(item => item * 2));
    assert.deepEqual(seen.sort((left, right) => left - right), items);
  });

  it("never runs another item beside an item that runs alone", async () => {
    const active = new Set<number>();
    const besideAlone: number[] = [];
    let mostActive = 0;
    const items = Array.from({ length: 12 }, (_, index) => index);
    const runsAlone = (item: number): boolean => item % 5 === 1;

    const results = await inPool(items, async item => {
      active.add(item);
      mostActive = Math.max(mostActive, active.size);

      if (active.size > 1 && [...active].some(runsAlone)) besideAlone.push(item);
      await delay(5);
      active.delete(item);

      return item;
    }, runsAlone, 2);

    assert.deepEqual(besideAlone, []);
    assert.equal(mostActive, 2, "the other items share the lanes");
    assert.deepEqual(results, items);
  });

  it("names only known models and mutations as checks that run alone", () => {
    const mutations = parseMutationsJson(readFileSync(path.join(REPO_ROOT, "tools/lifecycle-models/mutations.json"), "utf8")) ?? [];
    const known = new Set<string>([...EXPECTED_MODELS, ...mutations.map(mutation => mutation.name)]);

    assert.deepEqual([...RUNS_ALONE].filter(name => !known.has(name)), []);
  });

  it("fails when distinct state count drops below the README floor", () => {
    const failures = validateModelResult(
      { exitCode: 0, timedOut: false, elapsedMs: 50, output: "", distinctStates: 2, callsNoLines: [], skippedChecksLines: [] },
      10,
      DEFAULT_TIMEOUT_MS,
    );

    assert.equal(failures.some(item => item.includes("below floor 10")), true);
  });

  it("fails when a rule named in the README table is not exported by its model", async () => {
    await withTempWorkspace(async root => {
      seedTempRepo(
        root,
        "missing-rule.tla.ts",
        "let count: 0 | 1 = 0;\nexport const tick = (): void => { if (count === 0) count = 1; };\nexport const ok = (): boolean => count === 0 || count === 1;\n",
        2,
        "`ok`, `ghostRule`",
      );

      const outcome = await runSuite({ repoRoot: root, skipMutations: true, modelFiles: ["missing-rule.tla.ts"] });
      assert.equal(outcome.ok, false);
      assert.equal(outcome.models[0]?.failures.some(item => item.includes("ghostRule")), true);
    });
  });

  it("requires expectedInvariant in mutations.json and validates all committed mutations", () => {
    const missingField = parseMutationsJson(JSON.stringify([
      { name: "m1", model: "job.tla.ts", targetFile: "x.ts", target: "a", replacement: "b" },
    ]));

    assert.equal(missingField, null);

    const emptyField = parseMutationsJson(JSON.stringify([
      { name: "m1", model: "job.tla.ts", targetFile: "x.ts", target: "a", replacement: "b", expectedInvariant: "" },
    ]));

    assert.equal(emptyField, null);

    const emptyList = parseMutationsJson(JSON.stringify([
      { name: "m1", model: "job.tla.ts", targetFile: "x.ts", target: "a", replacement: "b", expectedInvariant: [] },
    ]));

    assert.equal(emptyList, null);

    const committed = parseMutationsJson(readFileSync(path.join(REPO_ROOT, "tools/lifecycle-models/mutations.json"), "utf8"));
    assert.ok(committed !== null && committed.length > 0);
    const readmeModels = parseReadmeModels(readFileSync(path.join(REPO_ROOT, "spec/lifecycle/README.md"), "utf8"));

    for (const mutation of committed) {
      const expected = expectedInvariantsOf(mutation.expectedInvariant);
      const rules = readmeModels.get(mutation.model)?.rules ?? [];

      assert.ok(expected.length > 0, `${mutation.name} must name an expected invariant`);

      for (const invariant of expected) {
        assert.ok(rules.includes(invariant), `${mutation.name} expectedInvariant ${invariant} must exist in ${mutation.model}`);
      }
    }
  });

  it("parses violated invariants and nonempty counterexample traces and rejects mismatched exit 12", () => {
    const multiStepTrace = [
      "Error: Invariant oneLiveLease is violated.",
      "Error: The behavior up to this point is:",
      "State 1: <Initial predicate>",
      "state = \"created\"",
      "",
      "State 2: <claim line 10, col 1 of module ProgramCode>",
      "state = \"running\"",
    ].join("\n");

    const initialStateTrace = [
      "Error: Invariant initBad is violated by the initial state:",
      "x = 0",
      "",
      "Finished in 00s at (2026-12-27 08:01:38)",
    ].join("\n");

    const missingTrace = "Error: Invariant oneLiveLease is violated.\nFinished in 00s";
    const emptyBehaviorTrace = "Error: Invariant oneLiveLease is violated.\nError: The behavior up to this point is:\nFinished in 00s";
    const emptyStateBlockTrace = "Error: Invariant oneLiveLease is violated.\nError: The behavior up to this point is:\nState 1:\n";
    const emptyStateHeaderTrace = "Error: Invariant oneLiveLease is violated.\nError: The behavior up to this point is:\nState 1: <Initial predicate>\n\nFinished in 00s";

    const traceBeforeViolation = [
      "Error: The behavior up to this point is:",
      "State 1: <Initial predicate>",
      "state = \"created\"",
      "",
      "Error: Invariant oneLiveLease is violated.",
      "Finished in 00s",
    ].join("\n");

    const emptyInitialTrace = "Error: Invariant initBad is violated by the initial state:\n\nFinished in 00s";

    const missingAssignmentValueTrace = [
      "Error: Invariant oneLiveLease is violated.",
      "Error: The behavior up to this point is:",
      "State 1: <Initial predicate>",
      "/\\ x =",
      "Finished in 00s",
    ].join("\n");

    const traceAfterFinished = [
      "Error: Invariant oneLiveLease is violated.",
      "Finished in 00s",
      "Error: The behavior up to this point is:",
      "State 1: <Initial predicate>",
      "/\\ lease = 1",
    ].join("\n");

    assert.equal(parseViolatedInvariant(multiStepTrace), "oneLiveLease");
    assert.equal(parseViolatedInvariant(initialStateTrace), "initBad");
    assert.equal(parseViolatedInvariant("Model checking completed. No error has been found."), null);

    assert.equal(hasCounterexampleTrace(multiStepTrace), true);
    assert.equal(hasCounterexampleTrace(initialStateTrace), true);
    assert.equal(hasCounterexampleTrace(missingTrace), false);
    assert.equal(hasCounterexampleTrace(emptyBehaviorTrace), false);
    assert.equal(hasCounterexampleTrace(emptyStateBlockTrace), false);
    assert.equal(hasCounterexampleTrace(emptyStateHeaderTrace), false);
    assert.equal(hasCounterexampleTrace(traceBeforeViolation), false);
    assert.equal(hasCounterexampleTrace(emptyInitialTrace), false);
    assert.equal(hasCounterexampleTrace(missingAssignmentValueTrace), false);
    assert.equal(hasCounterexampleTrace(traceAfterFinished), false);

    const makeResult = (output: string, exitCode = 12) => ({
      exitCode,
      timedOut: false,
      elapsedMs: 50,
      output,
      distinctStates: 4,
      callsNoLines: [],
      skippedChecksLines: [],
    });

    assert.deepEqual(validateMutationResult(makeResult(multiStepTrace), "oneLiveLease", DEFAULT_TIMEOUT_MS), []);
    assert.deepEqual(validateMutationResult(makeResult(multiStepTrace), ["retryBound", "oneLiveLease"], DEFAULT_TIMEOUT_MS), []);
    assert.deepEqual(validateMutationResult(makeResult(initialStateTrace), "initBad", DEFAULT_TIMEOUT_MS), []);

    const wrongInvariant = validateMutationResult(makeResult(multiStepTrace), "retryBound", DEFAULT_TIMEOUT_MS);
    assert.equal(wrongInvariant.some(item => item.includes("expected invariant retryBound, got oneLiveLease")), true);

    const noInvariant = validateMutationResult(makeResult("Error: syntax error"), "oneLiveLease", DEFAULT_TIMEOUT_MS);
    assert.equal(noInvariant.some(item => item.includes("violated invariant")), true);

    const noTrace = validateMutationResult(makeResult(missingTrace), "oneLiveLease", DEFAULT_TIMEOUT_MS);
    assert.equal(noTrace.some(item => item.includes("counterexample trace")), true);

    const emptyStateFailure = validateMutationResult(makeResult(emptyStateBlockTrace), "oneLiveLease", DEFAULT_TIMEOUT_MS);
    assert.equal(emptyStateFailure.some(item => item.includes("counterexample trace")), true);

    const reversedTraceFailure = validateMutationResult(makeResult(traceBeforeViolation), "oneLiveLease", DEFAULT_TIMEOUT_MS);
    assert.equal(reversedTraceFailure.some(item => item.includes("counterexample trace")), true);
  });

  it("rejects unknown model names in mutations.json during the default suite run", async () => {
    await withTempWorkspace(async root => {
      seedTempRepo(
        root,
        "post-once.tla.ts",
        "let x: 0 | 1 = 0;\nexport const tick = (): void => { x = 1; };\nexport const ok = (): boolean => x === 0 || x === 1;\n",
        1,
      );
      writeFileSync(
        path.join(root, "tools/lifecycle-models/mutations.json"),
        JSON.stringify([
          {
            name: "ghost-mutation",
            model: "unknown-model.tla.ts",
            targetFile: "packages/core/src/lifecycle/post-once.ts",
            target: "a",
            replacement: "b",
            expectedInvariant: "ok",
          },
        ]),
        "utf8",
      );

      const outcome = await runSuite({ repoRoot: root });
      assert.equal(outcome.ok, false);
      assert.equal(outcome.errors.some(item => item.includes("unknown-model.tla.ts")), true);
    });
  });

  it("checks spec/lifecycle model files against EXPECTED_MODELS in both directions", async () => {
    assert.deepEqual(checkModelInventory(path.join(REPO_ROOT, "spec/lifecycle"), EXPECTED_MODELS), []);

    await withTempWorkspace(async root => {
      const specDir = path.join(root, "spec/lifecycle");
      mkdirSync(specDir, { recursive: true });
      writeFileSync(path.join(specDir, "alpha.tla.ts"), "export const ok = (): boolean => true;\n", "utf8");
      writeFileSync(path.join(specDir, "unregistered.tla.ts"), "export const ok = (): boolean => true;\n", "utf8");
      writeFileSync(path.join(specDir, "README.md"), "# Fixture\n", "utf8");

      const errors = checkModelInventory(specDir, ["alpha.tla.ts", "missing.tla.ts"]);
      assert.equal(errors.some(item => item.includes("unregistered.tla.ts")), true);
      assert.equal(errors.some(item => item.includes("missing.tla.ts")), true);
    });

    await withTempWorkspace(async root => {
      seedTempRepo(
        root,
        "extra.tla.ts",
        "let x: 0 | 1 = 0;\nexport const tick = (): void => { x = 1; };\nexport const ok = (): boolean => x === 0 || x === 1;\n",
        1,
      );

      const outcome = await runSuite({ repoRoot: root, skipMutations: true });
      assert.equal(outcome.ok, false);
      assert.equal(outcome.errors.some(item => item.includes("extra.tla.ts")), true);
      assert.equal(outcome.errors.some(item => item.includes("post-once.tla.ts")), true);
    });
  });
});
