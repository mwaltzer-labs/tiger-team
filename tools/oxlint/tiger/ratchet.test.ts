import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

import { Option, Schema } from "effect";

import rootConfig from "../../../oxlint.config.ts";
import {
  loadTigerOverrides,
  parseBaselineText,
  tigerBrowserServerFiles,
  tigerFeatureFiles,
  tigerGlobalRules,
  tigerRuntimeSourceFiles,
  tigerScopedRules,
  tigerScopeOverrides,
} from "./config.ts";
import { applyRenames, evaluateRatchet, findBaselineIncreases, parseRenames, runCli, serializeBaseline } from "./ratchet.ts";
import { findSuppressions } from "./check-suppressions.ts";

const repoRoot = path.resolve(import.meta.dirname, "../../..");

function runInWorker(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { name } });
    let passed = false;
    worker.once("message", () => { passed = true; });
    worker.once("error", reject);
    worker.once("exit", (code) => (code === 0 && passed ? resolve() : reject(new Error(`worker for "${name}" exited with ${code} before the test finished`))));
  });
}

const testNames: string[] = [];

function test(name: string, body: () => void | Promise<void>): void {
  if (isMainThread) {
    testNames.push(name);
  } else if (workerData?.name === name) {
    void Promise.resolve().then(body).then(() => parentPort?.postMessage("passed"));
  }
}

const oxlintBin = path.join(repoRoot, "node_modules/.bin/oxlint");

function plainOxlint(fixtureRoot: string, configPath: string) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.TIGER_RATCHET;

  return (target: string) =>
    spawnSync(oxlintBin, ["--disable-nested-config", "--config", configPath, target], { cwd: fixtureRoot, encoding: "utf8", env });
}

function writeFixtureConfig(
  fixtureRoot: string,
  baselinePath: string,
  extraRules = "",
  extraOverrides = "",
  includeAllGlobal = true,
  includeScopeOverrides = true,
): string {
  const configModule = path.join(repoRoot, "tools/oxlint/tiger/config.ts");
  const antiSlopModule = path.join(repoRoot, "tools/oxlint/anti-slop/index.ts");
  const tigerDir = path.join(repoRoot, "tools/oxlint/tiger");
  const configPath = path.join(fixtureRoot, "oxlint.config.ts");

  writeFileSync(
    configPath,
    [
      includeScopeOverrides
        ? `import { loadTigerOverrides, tigerGlobalRules, tigerJsPlugins } from ${JSON.stringify(configModule)};`
        : `import { tigerGlobalRules, tigerJsPlugins } from ${JSON.stringify(configModule)};`,
      `export default {`,
      `  jsPlugins: [`,
      `    { name: "anti-slop", specifier: ${JSON.stringify(antiSlopModule)} },`,
      `    ...tigerJsPlugins.map((plugin) => ({`,
      `      name: plugin.name,`,
      `      specifier: ${JSON.stringify(tigerDir)} + "/" + plugin.specifier.split("/").at(-1),`,
      `    })),`,
      `  ],`,
      `  rules: {`,
      `    "anti-slop/no-array-filter-map": "error",`,
      includeAllGlobal ? `    ...tigerGlobalRules,` : `    "tiger-patterns/no-module-level-mutable-state": "error",`,
      extraRules,
      `  },`,
      `  overrides: [`,
      includeScopeOverrides ? `    ...loadTigerOverrides(${JSON.stringify(baselinePath)}),` : "",
      extraOverrides,
      `  ],`,
      `};`,
      "",
    ].join("\n"),
  );

  return configPath;
}

test("evaluateRatchet detects regressions, stale entries, and unratcheted diagnostics", () => {
  const baseline = new Map<string, ReadonlyMap<string, number>>([
    ["no-comments/no-comments", new Map([["a.ts", 2], ["b.ts", 1]])],
  ]);

  const result = evaluateRatchet({
    diagnostics: [
      { code: "no-comments(no-comments)", message: "c1", severity: "error", filename: "a.ts", line: 1, column: 1 },
      { code: "no-comments(no-comments)", message: "c2", severity: "error", filename: "a.ts", line: 2, column: 1 },
      { code: "no-comments(no-comments)", message: "c3", severity: "error", filename: "a.ts", line: 3, column: 1 },
      { code: "no-comments(no-comments)", message: "c4", severity: "error", filename: "zero.ts", line: 1, column: 1 },
      { code: "anti-slop(no-array-filter-map)", message: "fm", severity: "error", filename: "a.ts", line: 4, column: 1 },
    ],
    baseline,
    ratchetedRules: new Set(["no-comments/no-comments"]),
    allRules: ["no-comments/no-comments"],
    scopedTargets: [],
    mode: "check",
  });

  assert.equal(result.unratcheted.length, 1);
  assert.deepEqual(result.regressions, [
    { rule: "no-comments/no-comments", file: "a.ts", expected: 2, actual: 3 },
    { rule: "no-comments/no-comments", file: "zero.ts", expected: 0, actual: 1 },
  ]);

  assert.deepEqual(result.improvements, [
    { rule: "no-comments/no-comments", file: "b.ts", expected: 1, actual: 0 },
  ]);

  assert.equal(
    serializeBaseline(new Map([["r", new Map([["z.ts", 1], ["a.ts", 2]])]])),
    '{\n  "version": 1,\n  "rules": {\n    "r": {\n      "a.ts": 2,\n      "z.ts": 1\n    }\n  }\n}\n',
  );
});

test("ratchet CLI records, blocks rises, lowers on --update, and isolates scopes", () => {
  const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), "tiger-ratchet-"));

  try {
    const srcDir = path.join(fixtureRoot, "apps/bot/src");
    mkdirSync(srcDir, { recursive: true });
    const legacy = path.join(srcDir, "legacy.ts");
    const clean = path.join(srcDir, "clean.ts");
    const baselinePath = path.join(fixtureRoot, "baseline.json");
    const configPath = writeFixtureConfig(fixtureRoot, baselinePath);
    const baseArgs = ["--root", fixtureRoot, "--config", configPath, "--baseline", baselinePath];

    writeFileSync(legacy, "// first\nexport const a = 1;\n\n// second\nexport const b = 2;\n");
    writeFileSync(clean, "export const ok = true;\n");

    const recorded = runCli(["--record", ...baseArgs], fixtureRoot);
    assert.equal(recorded.exitCode, 0, recorded.stderr);
    const initialBaseline = readFileSync(baselinePath, "utf8");
    assert.match(initialBaseline, /"apps\/bot\/src\/legacy\.ts": 2/);
    assert.doesNotMatch(initialBaseline, /clean\.ts/);

    const okRun = runCli(baseArgs, fixtureRoot);
    assert.equal(okRun.exitCode, 0, okRun.stderr);

    const directLegacy = spawnSync(oxlintBin, ["--config", configPath, "--deny-warnings", legacy], {
      cwd: fixtureRoot,
      encoding: "utf8",
    });

    assert.equal(directLegacy.status, 0, `${directLegacy.stdout}\n${directLegacy.stderr}`);

    writeFileSync(legacy, "// first\nexport const a = 1;\n\n// second\nexport const b = 2;\n\n// third\nexport const c = 3;\n");
    const rose = runCli(baseArgs, fixtureRoot);
    assert.equal(rose.exitCode, 1);
    assert.match(rose.stderr, /apps\/bot\/src\/legacy\.ts: 2 -> 3/);

    const direct = spawnSync(oxlintBin, ["--config", configPath, "--deny-warnings", legacy], {
      cwd: fixtureRoot,
      encoding: "utf8",
    });

    assert.equal(direct.status, 0);

    const scoped = runCli([...baseArgs, legacy], fixtureRoot);
    assert.equal(scoped.exitCode, 1);
    assert.match(scoped.stderr, /apps\/bot\/src\/legacy\.ts: 2 -> 3/);

    writeFileSync(legacy, "// first\nexport const a = 1;\n\n// second\nexport const b = 2;\n");
    writeFileSync(clean, "// new comment\nexport const ok = true;\n");
    const zeroToOne = runCli(baseArgs, fixtureRoot);
    assert.equal(zeroToOne.exitCode, 1);
    assert.match(zeroToOne.stderr, /apps\/bot\/src\/clean\.ts: 0 -> 1/);

    const directNewViolation = spawnSync(oxlintBin, ["--config", configPath, "--deny-warnings", clean], {
      cwd: fixtureRoot,
      encoding: "utf8",
    });

    assert.equal(directNewViolation.status, 1);

    writeFileSync(legacy, "// first\nexport const a = 1;\n");
    const mixedUpdate = runCli(["--update", ...baseArgs], fixtureRoot);
    assert.equal(mixedUpdate.exitCode, 1);
    assert.equal(readFileSync(baselinePath, "utf8"), initialBaseline);

    writeFileSync(clean, "export const ok = true;\n");
    const stale = runCli(baseArgs, fixtureRoot);
    assert.equal(stale.exitCode, 1);
    assert.match(stale.stderr, /apps\/bot\/src\/legacy\.ts: 2 -> 1/);
    assert.equal(readFileSync(baselinePath, "utf8"), initialBaseline);

    const lowered = runCli(["--update", ...baseArgs], fixtureRoot);
    assert.equal(lowered.exitCode, 0, lowered.stderr);
    assert.match(readFileSync(baselinePath, "utf8"), /"apps\/bot\/src\/legacy\.ts": 1/);

    writeFileSync(legacy, "export const a = 1;\n");
    const scopedClean = runCli([...baseArgs, clean], fixtureRoot);
    assert.equal(scopedClean.exitCode, 0, scopedClean.stderr);

    const loweredToZero = runCli(["--update", ...baseArgs, legacy], fixtureRoot);
    assert.equal(loweredToZero.exitCode, 0, loweredToZero.stderr);
    assert.doesNotMatch(readFileSync(baselinePath, "utf8"), /legacy\.ts/);

    writeFileSync(clean, "export const xs = [1].filter((n) => n > 0).map((n) => n);\n");
    const unratcheted = runCli(baseArgs, fixtureRoot);
    assert.equal(unratcheted.exitCode, 1);
    assert.match(unratcheted.stderr, /unratcheted diagnostic/);
  } finally {
    rmSync(fixtureRoot, { force: true, recursive: true });
  }
});

test("root oxlint.config.ts activates Tiger rules and rejects planted violations on a new file", () => {
  const canaryDir = mkdtempSync(path.join(repoRoot, "tools/oxlint/tiger/.canary-"));

  try {
    const dirty = path.join(canaryDir, "dirty.ts");
    const clean = path.join(canaryDir, "clean.ts");
    writeFileSync(
      dirty,
      [
        "import { Effect } from 'effect';",
        "",
        "// prose comment",
        "export const run = Effect.try(() => 1);",
        "",
      ].join("\n"),
    );

    writeFileSync(
      clean,
      [
        "import { Effect } from 'effect';",
        "",
        "export const run = Effect.try({ try: () => 1, catch: (cause) => cause });",
        "",
      ].join("\n"),
    );

    const dirtyDirect = spawnSync(oxlintBin, ["--deny-warnings", "--format", "json", dirty], {
      cwd: repoRoot,
      encoding: "utf8",
    });

    assert.equal(dirtyDirect.status, 1, dirtyDirect.stdout);
    assert.match(dirtyDirect.stdout, /no-comments\(no-comments\)/);
    assert.match(dirtyDirect.stdout, /tiger-patterns\(effect-try-needs-catch\)/);

    const dirtyRatchet = runCli([dirty], repoRoot);
    assert.equal(dirtyRatchet.exitCode, 1);
    assert.match(dirtyRatchet.stderr, /0 -> 1/);

    const cleanDirect = spawnSync(oxlintBin, ["--deny-warnings", clean], {
      cwd: repoRoot,
      encoding: "utf8",
    });

    assert.equal(cleanDirect.status, 0, `${cleanDirect.stdout}\n${cleanDirect.stderr}`);

    const cleanRatchet = runCli([clean], repoRoot);
    assert.equal(cleanRatchet.exitCode, 0, cleanRatchet.stderr);

    const printed = spawnSync(oxlintBin, ["--print-config"], {
      cwd: repoRoot,
      encoding: "utf8",
      env: { ...process.env, TIGER_RATCHET: "1" },
    });

    assert.equal(printed.status, 0, printed.stderr);

    for (const pluginName of [
      "effect-tests",
      "no-comments",
      "tiger-boundaries",
      "tiger-debt",
      "tiger-patterns",
      "tiger-d1",
      "tiger-lifecycle",
      "tiger-runtime",
      "tiger-schema",
      "anti-slop",
      "shadcn",
    ]) {
      assert.ok(printed.stdout.includes(`"name": "${pluginName}"`), `Missing plugin ${pluginName}`);
    }

    for (const rule of tigerScopedRules) {
      assert.ok(printed.stdout.includes(`"${rule}": "deny"`), `Missing scoped rule ${rule}`);
    }

    const rootRules = rootConfig.rules;
    assert.ok(rootRules !== undefined);
    const rootRuleMap = new Map(Object.entries(rootRules));

    for (const [rule, severity] of Object.entries(tigerGlobalRules)) {
      assert.equal(rootRuleMap.get(rule), severity, `Unexpected severity for ${rule}`);
    }

    assert.equal(rootRules["anti-slop/no-array-filter-map"], "error");
    assert.equal(rootRules["shadcn/no-raw-colors"], "error");
    assert.equal(rootRules["no-self-compare"], "error");
    assert.equal(rootRules["oxc/no-accumulating-spread"], "error");
  } finally {
    rmSync(canaryDir, { force: true, recursive: true });
  }
});

const VerifySpecSchema = Schema.fromJsonString(
  Schema.Struct({
    checks: Schema.Array(Schema.Union([Schema.Array(Schema.String), Schema.Struct({ argv: Schema.Array(Schema.String) })])),
  }),
);

const decodeVerifySpec = Schema.decodeUnknownSync(VerifySpecSchema);

const shellOxlintPattern = /(?:^|[\s;&|(])oxlint(?:$|[\s;&|)])/u;

function runGitChecked(cwd: string, args: readonly string[]): string {
  const result = spawnSync("git", [...args], { cwd, encoding: "utf8" });

  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);

  return (result.stdout ?? "").trim();
}

interface GitFixture {
  readonly fixtureRoot: string;
  readonly legacy: string;
  readonly clean: string;
  readonly baselinePath: string;
  readonly configPath: string;
  readonly baseArgs: readonly string[];
}

function initGitFixture(): GitFixture {
  const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), "tiger-ratchet-git-"));
  const srcDir = path.join(fixtureRoot, "apps/bot/src");
  mkdirSync(srcDir, { recursive: true });
  const legacy = path.join(srcDir, "legacy.ts");
  const clean = path.join(srcDir, "clean.ts");
  const baselinePath = path.join(fixtureRoot, "baseline.json");
  const configPath = writeFixtureConfig(fixtureRoot, baselinePath);
  const baseArgs = ["--root", fixtureRoot, "--config", configPath, "--baseline", baselinePath];

  runGitChecked(fixtureRoot, ["init", "-b", "main"]);
  runGitChecked(fixtureRoot, ["config", "user.name", "Test User"]);
  runGitChecked(fixtureRoot, ["config", "user.email", "test@example.com"]);
  writeFileSync(legacy, "// first\nexport const a = 1;\n\n// second\nexport const b = 2;\n");
  writeFileSync(clean, "export const ok = true;\n");

  return { fixtureRoot, legacy, clean, baselinePath, configPath, baseArgs };
}

function isDirectOxlintCommand(command: readonly string[]): boolean {
  const head = command[0];

  if (head === undefined) {
    return false;
  }

  if (head === "oxlint" || head.endsWith("/oxlint")) {
    return true;
  }

  if (head === "npx" || head === "bunx") {
    const firstNonFlag = command.slice(1).find((token) => !token.startsWith("-"));

    return firstNonFlag === "oxlint";
  }

  if ((head === "npm" || head === "pnpm") && command[1] === "exec") {
    const firstNonFlag = command.slice(2).find((token) => !token.startsWith("-"));

    return firstNonFlag === "oxlint";
  }

  if (head === "pnpm" && command[1] === "oxlint") {
    return true;
  }

  if ((head === "sh" || head === "bash") && command.length >= 3) {
    const scriptIndex = command.indexOf("-c");

    if (scriptIndex !== -1) {
      const script = command[scriptIndex + 1] ?? "";

      return shellOxlintPattern.test(script);
    }
  }

  return false;
}

test("ratchet rejects baseline increase against origin/main when --base-ref is omitted", () => {
  const fixture = initGitFixture();

  try {
    const recorded = runCli(["--record", ...fixture.baseArgs], fixture.fixtureRoot);
    assert.equal(recorded.exitCode, 0, recorded.stderr);
    runGitChecked(fixture.fixtureRoot, ["add", "."]);
    runGitChecked(fixture.fixtureRoot, ["commit", "-m", "initial"]);
    const baseSha = runGitChecked(fixture.fixtureRoot, ["rev-parse", "HEAD"]);
    runGitChecked(fixture.fixtureRoot, ["update-ref", "refs/remotes/origin/main", baseSha]);
    runGitChecked(fixture.fixtureRoot, ["checkout", "-b", "feature"]);

    writeFileSync(
      fixture.legacy,
      "// first\nexport const a = 1;\n\n// second\nexport const b = 2;\n\n// third\nexport const c = 3;\n",
    );
    const reRecorded = runCli(["--record", ...fixture.baseArgs], fixture.fixtureRoot);
    assert.equal(reRecorded.exitCode, 0, reRecorded.stderr);

    const checked = runCli(fixture.baseArgs, fixture.fixtureRoot);
    assert.equal(checked.exitCode, 1, `expected rejection, got stdout=${checked.stdout} stderr=${checked.stderr}`);
    assert.match(checked.stderr, /baseline increased/i);
    assert.match(checked.stderr, /apps\/bot\/src\/legacy\.ts: 2 -> 3/);
  } finally {
    rmSync(fixture.fixtureRoot, { force: true, recursive: true });
  }
});

test("ratchet enforces merge-base baseline monotonicity with --base-ref and allows decreases", () => {
  const fixture = initGitFixture();

  try {
    const recorded = runCli(["--record", ...fixture.baseArgs], fixture.fixtureRoot);
    assert.equal(recorded.exitCode, 0, recorded.stderr);
    const initialBaseline = readFileSync(fixture.baselinePath, "utf8");
    runGitChecked(fixture.fixtureRoot, ["add", "."]);
    runGitChecked(fixture.fixtureRoot, ["commit", "-m", "initial"]);
    runGitChecked(fixture.fixtureRoot, ["checkout", "-b", "feature"]);

    const matched = runCli(["--base-ref", "main", ...fixture.baseArgs], fixture.fixtureRoot);
    assert.equal(matched.exitCode, 0, matched.stderr);

    const raisedWithViolation = initialBaseline.replace(
      '"apps/bot/src/legacy.ts": 2',
      '"apps/bot/src/legacy.ts": 3',
    );

    writeFileSync(
      fixture.legacy,
      "// first\nexport const a = 1;\n\n// second\nexport const b = 2;\n\n// third\nexport const c = 3;\n",
    );
    writeFileSync(fixture.baselinePath, raisedWithViolation);

    const directBlocked = runCli(["--base-ref", "main", ...fixture.baseArgs], fixture.fixtureRoot);
    assert.equal(directBlocked.exitCode, 1);
    assert.match(directBlocked.stderr, /baseline increased/i);
    assert.match(directBlocked.stderr, /apps\/bot\/src\/legacy\.ts: 2 -> 3/);

    writeFileSync(fixture.legacy, "// first\nexport const a = 1;\n\n// second\nexport const b = 2;\n");
    const paddedBlocked = runCli(["--base-ref", "main", ...fixture.baseArgs], fixture.fixtureRoot);
    assert.equal(paddedBlocked.exitCode, 1);
    assert.match(paddedBlocked.stderr, /baseline increased/i);
    assert.match(paddedBlocked.stderr, /apps\/bot\/src\/legacy\.ts: 2 -> 3/);

    const shiftedBaseline = serializeBaseline(
      new Map([
        [
          "no-comments/no-comments",
          new Map([
            ["apps/bot/src/legacy.ts", 1],
            ["apps/bot/src/clean.ts", 1],
          ]),
        ],
      ]),
    );

    writeFileSync(fixture.legacy, "// first\nexport const a = 1;\n");
    writeFileSync(fixture.clean, "// moved\nexport const ok = true;\n");
    writeFileSync(fixture.baselinePath, shiftedBaseline);
    const shiftedBlocked = runCli(["--base-ref", "main", ...fixture.baseArgs], fixture.fixtureRoot);
    assert.equal(shiftedBlocked.exitCode, 1);
    assert.match(shiftedBlocked.stderr, /apps\/bot\/src\/clean\.ts: 0 -> 1/);

    const scopedBlocked = runCli(["--base-ref", "main", ...fixture.baseArgs, fixture.legacy], fixture.fixtureRoot);
    assert.equal(scopedBlocked.exitCode, 1);
    assert.match(scopedBlocked.stderr, /apps\/bot\/src\/clean\.ts: 0 -> 1/);

    const unknownRuleBaseline = serializeBaseline(
      new Map([
        ["no-comments/no-comments", new Map([["apps/bot/src/legacy.ts", 1]])],
        ["fake/rule", new Map([["apps/bot/src/legacy.ts", 1]])],
      ]),
    );

    writeFileSync(fixture.clean, "export const ok = true;\n");
    writeFileSync(fixture.baselinePath, unknownRuleBaseline);
    const unknownRuleBlocked = runCli(["--base-ref", "main", ...fixture.baseArgs], fixture.fixtureRoot);
    assert.equal(unknownRuleBlocked.exitCode, 1);
    assert.match(unknownRuleBlocked.stderr, /fake\/rule apps\/bot\/src\/legacy\.ts: 0 -> 1/);

    const loweredBaseline = serializeBaseline(
      new Map([["no-comments/no-comments", new Map([["apps/bot/src/legacy.ts", 1]])]]),
    );

    writeFileSync(fixture.baselinePath, loweredBaseline);
    const loweredOk = runCli(["--base-ref", "main", ...fixture.baseArgs], fixture.fixtureRoot);
    assert.equal(loweredOk.exitCode, 0, loweredOk.stderr);

    writeFileSync(fixture.legacy, "export const a = 1;\n");
    const loweredToZero = runCli(["--update", "--base-ref", "main", ...fixture.baseArgs], fixture.fixtureRoot);
    assert.equal(loweredToZero.exitCode, 0, loweredToZero.stderr);
    assert.doesNotMatch(readFileSync(fixture.baselinePath, "utf8"), /legacy\.ts/);

    writeFileSync(
      fixture.legacy,
      "// first\nexport const a = 1;\n\n// second\nexport const b = 2;\n\n// third\nexport const c = 3;\n",
    );
    writeFileSync(fixture.baselinePath, raisedWithViolation);
    const updateStillAboveBase = runCli(["--update", "--base-ref", "main", ...fixture.baseArgs], fixture.fixtureRoot);
    assert.equal(updateStillAboveBase.exitCode, 1);
    assert.equal(readFileSync(fixture.baselinePath, "utf8"), raisedWithViolation);

    writeFileSync(fixture.legacy, "// first\nexport const a = 1;\n\n// second\nexport const b = 2;\n");
    const updateRepairsToBase = runCli(["--update", "--base-ref", "main", ...fixture.baseArgs], fixture.fixtureRoot);
    assert.equal(updateRepairsToBase.exitCode, 0, updateRepairsToBase.stderr);
    assert.match(readFileSync(fixture.baselinePath, "utf8"), /"apps\/bot\/src\/legacy\.ts": 2/);

    const recordWithBase = runCli(["--record", "--base-ref", "main", ...fixture.baseArgs], fixture.fixtureRoot);
    assert.equal(recordWithBase.exitCode, 2);

    writeFileSync(fixture.clean, "export const ok = true;\nexport const extra = 1;\n");
    runGitChecked(fixture.fixtureRoot, ["add", "apps/bot/src/clean.ts"]);
    runGitChecked(fixture.fixtureRoot, ["commit", "-m", "feature change"]);
    runGitChecked(fixture.fixtureRoot, ["checkout", "main"]);
    writeFileSync(fixture.legacy, "// first\nexport const a = 1;\n");
    writeFileSync(fixture.baselinePath, loweredBaseline);
    runGitChecked(fixture.fixtureRoot, ["add", "."]);
    runGitChecked(fixture.fixtureRoot, ["commit", "-m", "lower on main"]);
    runGitChecked(fixture.fixtureRoot, ["checkout", "feature"]);

    const comparedToMergeBase = runCli(["--base-ref", "main", ...fixture.baseArgs], fixture.fixtureRoot);
    assert.equal(comparedToMergeBase.exitCode, 0, comparedToMergeBase.stderr);
  } finally {
    rmSync(fixture.fixtureRoot, { force: true, recursive: true });
  }
});

test("ratchet handles missing merge-base baseline explicitly and fails closed on git errors", () => {
  const fixture = initGitFixture();
  const outsideDir = mkdtempSync(path.join(os.tmpdir(), "tiger-outside-"));

  try {
    runGitChecked(fixture.fixtureRoot, ["add", "."]);
    runGitChecked(fixture.fixtureRoot, ["commit", "-m", "without baseline"]);
    runGitChecked(fixture.fixtureRoot, ["checkout", "-b", "introduce"]);

    const recorded = runCli(["--record", ...fixture.baseArgs], fixture.fixtureRoot);
    assert.equal(recorded.exitCode, 0, recorded.stderr);

    const firstIntro = runCli(["--base-ref", "main", ...fixture.baseArgs], fixture.fixtureRoot);
    assert.equal(firstIntro.exitCode, 0, firstIntro.stderr);
    assert.match(firstIntro.stdout, /first introduction/i);
    assert.match(firstIntro.stdout, /Ratchet ok:/);

    const firstIntroQuiet = runCli(["--quiet", "--base-ref", "main", ...fixture.baseArgs], fixture.fixtureRoot);
    assert.equal(firstIntroQuiet.exitCode, 0, firstIntroQuiet.stderr);
    assert.equal(firstIntroQuiet.stdout, "");

    writeFileSync(
      fixture.legacy,
      "// first\nexport const a = 1;\n\n// second\nexport const b = 2;\n\n// third\nexport const c = 3;\n",
    );
    const firstIntroRegression = runCli(["--base-ref", "main", ...fixture.baseArgs], fixture.fixtureRoot);
    assert.equal(firstIntroRegression.exitCode, 1);
    assert.match(firstIntroRegression.stderr, /2 -> 3/);
    writeFileSync(fixture.legacy, "// first\nexport const a = 1;\n\n// second\nexport const b = 2;\n");

    const missingRef = runCli(["--base-ref", "refs/heads/no-such-ref", ...fixture.baseArgs], fixture.fixtureRoot);
    assert.equal(missingRef.exitCode, 2);

    const flagRef = runCli(["--base-ref", "--all", ...fixture.baseArgs], fixture.fixtureRoot);
    assert.equal(flagRef.exitCode, 2);

    const outsideBaseline = path.join(outsideDir, "baseline.json");
    writeFileSync(outsideBaseline, readFileSync(fixture.baselinePath, "utf8"));

    const outsideResult = runCli(
      ["--base-ref", "main", "--root", fixture.fixtureRoot, "--config", fixture.configPath, "--baseline", outsideBaseline],
      fixture.fixtureRoot,
    );

    assert.equal(outsideResult.exitCode, 2);

    runGitChecked(fixture.fixtureRoot, ["checkout", "--orphan", "unrelated"]);
    runGitChecked(fixture.fixtureRoot, ["rm", "-rf", "."]);
    writeFileSync(path.join(fixture.fixtureRoot, "readme.txt"), "unrelated\n");
    runGitChecked(fixture.fixtureRoot, ["add", "readme.txt"]);
    runGitChecked(fixture.fixtureRoot, ["commit", "-m", "unrelated root"]);
    runGitChecked(fixture.fixtureRoot, ["checkout", "introduce"]);
    const unrelatedResult = runCli(["--base-ref", "unrelated", ...fixture.baseArgs], fixture.fixtureRoot);
    assert.equal(unrelatedResult.exitCode, 2);

    const validBaseline = readFileSync(fixture.baselinePath, "utf8");
    runGitChecked(fixture.fixtureRoot, ["checkout", "main"]);
    writeFileSync(fixture.baselinePath, "{not valid json\n");
    runGitChecked(fixture.fixtureRoot, ["add", "baseline.json"]);
    runGitChecked(fixture.fixtureRoot, ["commit", "-m", "corrupt baseline"]);
    runGitChecked(fixture.fixtureRoot, ["checkout", "-b", "from-corrupt"]);
    writeFileSync(fixture.baselinePath, validBaseline);
    const corruptBaseResult = runCli(["--base-ref", "main", ...fixture.baseArgs], fixture.fixtureRoot);
    assert.equal(corruptBaseResult.exitCode, 2);
  } finally {
    rmSync(fixture.fixtureRoot, { force: true, recursive: true });
    rmSync(outsideDir, { force: true, recursive: true });
  }
});

test("verify specs invoke the ratchet instead of direct oxlint", () => {
  const verifyDir = path.join(repoRoot, "verify");
  const directCalls: string[] = [];

  for (const entry of readdirSync(verifyDir).toSorted()) {
    if (!entry.endsWith(".verify.json")) {
      continue;
    }

    const spec = decodeVerifySpec(readFileSync(path.join(verifyDir, entry), "utf8"));

    for (const check of spec.checks) {
      const command = "argv" in check ? check.argv : check;

      if (isDirectOxlintCommand(command)) {
        directCalls.push(`${entry}: ${command.slice(0, 3).join(" ")}`);
      }
    }
  }

  assert.deepEqual(directCalls, []);
});

function extractWorkflowStepRun(jobBlock: string, stepName: string): string {
  const lines = jobBlock.split("\n");
  const headerIndex = lines.findIndex((line) => line.trim() === `- name: ${stepName}`);
  assert.notEqual(headerIndex, -1, `missing workflow step: ${stepName}`);
  let runIndex = -1;

  for (let index = headerIndex + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";

    if (/^\s*-\s+name:/u.test(line)) {
      break;
    }

    if (/^\s*run:\s*\|\s*$/u.test(line)) {
      runIndex = index;
      break;
    }
  }

  assert.notEqual(runIndex, -1, `missing run block for step: ${stepName}`);
  const runLine = lines[runIndex] ?? "";
  const runIndent = runLine.length - runLine.trimStart().length;
  const block: string[] = [];
  let contentIndent: number | undefined;

  for (let index = runIndex + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";

    if (line.trim() === "") {
      block.push("");
      continue;
    }

    const indent = line.length - line.trimStart().length;

    if (indent <= runIndent) {
      break;
    }

    contentIndent ??= indent;
    block.push(line.slice(contentIndent));
  }

  return `${block.join("\n").trimEnd()}\n`;
}

test("CI lint job fetches full history and fails on added suppressions even without a merge-base baseline", () => {
  const workflow = readFileSync(path.join(repoRoot, ".github/workflows/ci.yml"), "utf8");
  const lintStart = workflow.indexOf("\n  lint:\n");
  const typecheckStart = workflow.indexOf("\n  typecheck:\n");
  assert.notEqual(lintStart, -1);
  assert.notEqual(typecheckStart, -1);
  const lintJob = workflow.slice(lintStart, typecheckStart);
  assert.match(lintJob, /fetch-depth:\s*0/u);
  const stepScript = extractWorkflowStepRun(lintJob, "Lint and test CI path selection");

  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "tiger-ci-supp-"));

  try {
    const workDir = path.join(tempRoot, "repo");
    const binDir = path.join(tempRoot, "bin");
    const npmArgsFile = path.join(tempRoot, "npm-args.txt");
    const srcDir = path.join(workDir, "apps/bot/src");
    const tigerDir = path.join(workDir, "tools/oxlint/tiger");
    mkdirSync(srcDir, { recursive: true });
    mkdirSync(tigerDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    const antiSlopDir = path.join(workDir, "tools/oxlint/anti-slop/rules");
    mkdirSync(antiSlopDir, { recursive: true });

    symlinkSync(process.execPath, path.join(binDir, "node"));
    const npmStub = path.join(binDir, "npm");
    writeFileSync(npmStub, `#!/bin/sh\nprintf '%s\\n' "$*" > ${JSON.stringify(npmArgsFile)}\nexit 0\n`);
    chmodSync(npmStub, 0o755);
    const pythonStub = path.join(binDir, "python3");
    writeFileSync(pythonStub, "#!/bin/sh\nexit 0\n");
    chmodSync(pythonStub, 0o755);

    symlinkSync(
      path.join(repoRoot, "tools/oxlint/tiger/check-suppressions.ts"),
      path.join(tigerDir, "check-suppressions.ts"),
    );
    writeFileSync(path.join(tigerDir, "noop.test.ts"), 'import test from "node:test"; test("ok", () => {});\n');
    const antiSlopTest = path.join(antiSlopDir, "noop.test.ts");
    writeFileSync(antiSlopTest, 'import test from "node:test"; test("ok", () => {});\n');

    runGitChecked(workDir, ["init", "-b", "main"]);
    runGitChecked(workDir, ["config", "user.name", "Test User"]);
    runGitChecked(workDir, ["config", "user.email", "test@example.com"]);
    writeFileSync(path.join(srcDir, "a.ts"), "export const a = 1;\n");
    writeFileSync(path.join(workDir, "oxlint.config.ts"), 'export default {\n  ignorePatterns: [\n    "**/dist/**",\n  ],\n};\n');
    runGitChecked(workDir, ["add", "apps/bot/src/a.ts", "oxlint.config.ts"]);
    runGitChecked(workDir, ["commit", "-m", "base without baseline"]);
    const baseSha = runGitChecked(workDir, ["rev-parse", "HEAD"]);

    const runStep = (push = false, deployed = baseSha) => {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
        PR_BASE_SHA: push ? "" : baseSha,
        PUSH_BEFORE_SHA: push ? deployed : "",
        REQUEST_REF: "",
      };

      delete env.NODE_TEST_CONTEXT;

      return spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", stepScript], {
        cwd: workDir,
        encoding: "utf8",
        env,
      });
    };

    runGitChecked(workDir, ["checkout", "-b", "with-suppression", "main"]);
    writeFileSync(path.join(srcDir, "a.ts"), "// oxlint-disable-next-line no-console -- temp\nexport const a = 1;\n");
    runGitChecked(workDir, ["add", "apps/bot/src/a.ts"]);
    runGitChecked(workDir, ["commit", "-m", "add suppression"]);

    const failed = runStep();
    assert.notEqual(failed.status, 0, `expected non-zero exit when suppression is added without baseline: stdout=${failed.stdout} stderr=${failed.stderr}`);
    assert.match(failed.stdout, /apps\/bot\/src\/a\.ts/u);
    assert.equal(readFileSync(npmArgsFile, "utf8").trim(), `run lint -- --base-ref ${baseSha}`);

    const failedPush = runStep(true);
    assert.notEqual(failedPush.status, 0, `expected non-zero exit for a push after the last deployed commit: stdout=${failedPush.stdout} stderr=${failedPush.stderr}`);
    assert.match(failedPush.stdout, /apps\/bot\/src\/a\.ts/u);

    const headSha = runGitChecked(workDir, ["rev-parse", "HEAD"]);
    runGitChecked(workDir, ["update-ref", "refs/remotes/origin/main", headSha]);
    rmSync(npmArgsFile);
    runGitChecked(workDir, ["commit", "--allow-empty", "-m", "later push"]);
    const unknownDeployment = runStep(true, "");
    assert.notEqual(unknownDeployment.status, 0, `expected a suppression from an earlier push to fail without a deployed commit: stdout=${unknownDeployment.stdout}`);
    assert.match(unknownDeployment.stdout, /lint compares with the first commit/u);
    assert.match(unknownDeployment.stdout, /apps\/bot\/src\/a\.ts/u);
    assert.equal(readFileSync(npmArgsFile, "utf8").trim(), `run lint -- --base-ref ${baseSha}`);
    runGitChecked(workDir, ["reset", "--hard", headSha]);

    const selfCompare = spawnSync(process.execPath, [path.join(tigerDir, "check-suppressions.ts")], {
      cwd: workDir,
      encoding: "utf8",
    });

    assert.equal(selfCompare.status, 2, `stdout=${selfCompare.stdout} stderr=${selfCompare.stderr}`);
    assert.match(selfCompare.stdout, /already contains the head/u);

    const redeploy = runStep(true, headSha);
    assert.notEqual(redeploy.status, 0, `expected a re-run to compare the tip with its parent: stdout=${redeploy.stdout}`);
    assert.match(redeploy.stdout, /apps\/bot\/src\/a\.ts/u);
    assert.equal(readFileSync(npmArgsFile, "utf8").trim(), "run lint -- --base-ref HEAD^");

    runGitChecked(workDir, ["checkout", "-b", "vendored-only", "main"]);
    writeFileSync(
      path.join(tigerDir, "oxlint-plugin-boundaries.ts"),
      "// @effect-diagnostics nodeBuiltinImport:off -- vendored\nexport const plugin = 1;\n",
    );
    writeFileSync(
      path.join(workDir, "oxlint.config.ts"),
      [
        'import { tigerVendoredIgnorePatterns } from "./tools/oxlint/tiger/config.ts";',
        "export default {",
        "  ignorePatterns: [",
        "    ...tigerVendoredIgnorePatterns,",
        '    "**/dist/**",',
        "  ],",
        "};",
        "",
      ].join("\n"),
    );
    runGitChecked(workDir, ["add", "tools/oxlint/tiger/oxlint-plugin-boundaries.ts", "oxlint.config.ts"]);
    runGitChecked(workDir, ["commit", "-m", "vendored only"]);

    const passed = runStep();
    assert.equal(passed.status, 0, `expected exit 0 for vendored-only changes without baseline: stdout=${passed.stdout} stderr=${passed.stderr}`);

    const firstDeployment = runStep(true, "");
    assert.equal(firstDeployment.status, 0, `expected a clean push to pass without a deployed commit: stdout=${firstDeployment.stdout} stderr=${firstDeployment.stderr}`);

    writeFileSync(antiSlopTest, 'import test from "node:test"; test("broken", () => { throw new Error("planted"); });\n');
    const brokenRuleTest = runStep();
    assert.notEqual(brokenRuleTest.status, 0, `expected a failing anti-slop rule test to fail the step: stdout=${brokenRuleTest.stdout}`);
    assert.match(brokenRuleTest.stdout, /planted/u);
  } finally {
    rmSync(tempRoot, { force: true, recursive: true });
  }
});

test("ratchet ignores nested oxlint configs that disable a ratcheted rule", () => {
  const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), "tiger-nested-"));

  try {
    const srcDir = path.join(fixtureRoot, "apps/bot/src");
    mkdirSync(srcDir, { recursive: true });
    const file = path.join(srcDir, "clean.ts");
    const baselinePath = path.join(fixtureRoot, "baseline.json");
    writeFixtureConfig(fixtureRoot, baselinePath);
    writeFileSync(file, "export const ok = true;\n");

    const recorded = runCli(["--record", "--root", fixtureRoot, "--baseline", baselinePath], fixtureRoot);
    assert.equal(recorded.exitCode, 0, recorded.stderr);

    writeFileSync(
      path.join(srcDir, ".oxlintrc.json"),
      JSON.stringify({ rules: {} }, null, 2),
    );
    writeFileSync(file, "// hidden by nested config\nexport const ok = true;\n");

    const checked = runCli(["--root", fixtureRoot, "--baseline", baselinePath], fixtureRoot);
    assert.equal(checked.exitCode, 1, `expected exit 1, got ${checked.exitCode}: stdout=${checked.stdout} stderr=${checked.stderr}`);
    assert.match(checked.stderr, /apps\/bot\/src\/clean\.ts: 0 -> 1/);
  } finally {
    rmSync(fixtureRoot, { force: true, recursive: true });
  }
});

test("ratchet starts new files at zero for tiger-d1/no-d1-outside-store and allows stores", () => {
  const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), "tiger-d1-"));

  try {
    const srcDir = path.join(fixtureRoot, "apps/bot/src");
    const storesDir = path.join(srcDir, "stores");
    mkdirSync(storesDir, { recursive: true });
    const legacy = path.join(srcDir, "legacy.ts");
    const added = path.join(srcDir, "foo.ts");
    const store = path.join(storesDir, "tick-store.ts");
    const baselinePath = path.join(fixtureRoot, "baseline.json");
    const configPath = writeFixtureConfig(fixtureRoot, baselinePath);
    const baseArgs = ["--root", fixtureRoot, "--config", configPath, "--baseline", baselinePath];

    writeFileSync(legacy, "export const read = (db: D1Database) => db.prepare('ok');\n");
    writeFileSync(store, "export const read = (env: { DB: D1Database }) => env.DB.prepare('ok');\n");

    const recorded = runCli(["--record", ...baseArgs], fixtureRoot);
    assert.equal(recorded.exitCode, 0, recorded.stderr);
    const baseline = readFileSync(baselinePath, "utf8");
    assert.match(baseline, /"tiger-d1\/no-d1-outside-store"/);
    assert.match(baseline, /"apps\/bot\/src\/legacy\.ts": 1/);
    assert.doesNotMatch(baseline, /tick-store\.ts/);

    const ok = runCli(baseArgs, fixtureRoot);
    assert.equal(ok.exitCode, 0, ok.stderr);

    writeFileSync(added, "export const read = (env: { DB: D1Database }) => env.DB.prepare('ok');\n");
    const newFile = runCli(baseArgs, fixtureRoot);
    assert.equal(newFile.exitCode, 1, `expected exit 1 for new D1 file, got ${newFile.exitCode}`);
    assert.match(newFile.stderr, /tiger-d1\/no-d1-outside-store apps\/bot\/src\/foo\.ts: 0 -> 1/);

    rmSync(added);
    writeFileSync(
      legacy,
      "export const read = (db: D1Database) => [db.prepare('ok'), db.prepare('no')];\n",
    );
    const increased = runCli(baseArgs, fixtureRoot);
    assert.equal(increased.exitCode, 1, `expected exit 1 for increased D1 file, got ${increased.exitCode}`);
    assert.match(increased.stderr, /tiger-d1\/no-d1-outside-store apps\/bot\/src\/legacy\.ts: 1 -> 2/);
  } finally {
    rmSync(fixtureRoot, { force: true, recursive: true });
  }
});

test("ratchet counts newly introduced rules against merge-base source with --base-ref", () => {
  const fixture = initGitFixture();

  try {
    writeFileSync(
      fixture.legacy,
      "// first\nexport const read = (db: D1Database) => db.prepare('ok');\n",
    );

    const baseRecorded = runCli(["--record", ...fixture.baseArgs], fixture.fixtureRoot);
    assert.equal(baseRecorded.exitCode, 0, baseRecorded.stderr);
    const parsedBase = parseBaselineText(readFileSync(fixture.baselinePath, "utf8"));
    assert.ok(Option.isSome(parsedBase));
    const baseWithoutD1 = new Map(parsedBase.value);
    baseWithoutD1.delete("tiger-d1/no-d1-outside-store");
    writeFileSync(fixture.baselinePath, serializeBaseline(baseWithoutD1));

    runGitChecked(fixture.fixtureRoot, ["add", "."]);
    runGitChecked(fixture.fixtureRoot, ["commit", "-m", "base without d1 rule"]);
    runGitChecked(fixture.fixtureRoot, ["checkout", "-b", "feature"]);

    const headRecorded = runCli(["--record", ...fixture.baseArgs], fixture.fixtureRoot);
    assert.equal(headRecorded.exitCode, 0, headRecorded.stderr);

    const unchanged = runCli(["--base-ref", "main", ...fixture.baseArgs], fixture.fixtureRoot);
    assert.equal(unchanged.exitCode, 0, unchanged.stderr);

    writeFileSync(
      fixture.legacy,
      "// first\nexport const read = (db: D1Database) => [db.prepare('ok'), db.prepare('no')];\n",
    );
    assert.equal(runCli(["--record", ...fixture.baseArgs], fixture.fixtureRoot).exitCode, 0);
    const increasedD1 = runCli(["--base-ref", "main", ...fixture.baseArgs], fixture.fixtureRoot);
    assert.equal(increasedD1.exitCode, 1, increasedD1.stdout);
    assert.match(increasedD1.stderr, /baseline increased/i);
    assert.match(increasedD1.stderr, /tiger-d1\/no-d1-outside-store apps\/bot\/src\/legacy\.ts: 1 -> 2/);

    writeFileSync(
      fixture.legacy,
      "// first\nexport const read = (db: D1Database) => db.prepare('ok');\n",
    );
    writeFileSync(fixture.clean, "export const extra = (db: D1Database) => db.prepare('ok');\n");
    assert.equal(runCli(["--record", ...fixture.baseArgs], fixture.fixtureRoot).exitCode, 0);
    const newFileD1 = runCli(["--base-ref", "main", ...fixture.baseArgs], fixture.fixtureRoot);
    assert.equal(newFileD1.exitCode, 1, newFileD1.stdout);
    assert.match(newFileD1.stderr, /tiger-d1\/no-d1-outside-store apps\/bot\/src\/clean\.ts: 0 -> 1/);

    writeFileSync(fixture.clean, "export const ok = true;\n");
    writeFileSync(
      fixture.legacy,
      "// first\nexport const read = (db: D1Database) => db.prepare('ok');\n\n// second\nexport const extra = 1;\n",
    );
    assert.equal(runCli(["--record", ...fixture.baseArgs], fixture.fixtureRoot).exitCode, 0);
    const increasedExisting = runCli(["--base-ref", "main", ...fixture.baseArgs], fixture.fixtureRoot);
    assert.equal(increasedExisting.exitCode, 1, increasedExisting.stdout);
    assert.match(increasedExisting.stderr, /no-comments\/no-comments apps\/bot\/src\/legacy\.ts: 1 -> 2/);

    runGitChecked(fixture.fixtureRoot, ["checkout", "main"]);
    const baseWithEmptyD1 = new Map(baseWithoutD1);
    baseWithEmptyD1.set("tiger-d1/no-d1-outside-store", new Map());
    writeFileSync(fixture.baselinePath, serializeBaseline(baseWithEmptyD1));
    runGitChecked(fixture.fixtureRoot, ["add", "baseline.json"]);
    runGitChecked(fixture.fixtureRoot, ["commit", "-m", "base with empty d1 rule"]);
    runGitChecked(fixture.fixtureRoot, ["checkout", "-b", "from-empty"]);
    assert.equal(runCli(["--record", ...fixture.baseArgs], fixture.fixtureRoot).exitCode, 0);
    const fromEmptyBlocked = runCli(["--base-ref", "main", ...fixture.baseArgs], fixture.fixtureRoot);
    assert.equal(fromEmptyBlocked.exitCode, 1, fromEmptyBlocked.stdout);
    assert.match(fromEmptyBlocked.stderr, /tiger-d1\/no-d1-outside-store apps\/bot\/src\/legacy\.ts: 0 -> 1/);
  } finally {
    rmSync(fixture.fixtureRoot, { force: true, recursive: true });
  }
});

test("ratchet fails when the root oxlint config disables or omits a ratcheted rule", () => {
  const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), "tiger-root-cfg-"));

  try {
    const srcDir = path.join(fixtureRoot, "apps/bot/src");
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(path.join(srcDir, "clean.ts"), "export const ok = true;\n");
    const baselinePath = path.join(fixtureRoot, "baseline.json");
    const configPath = writeFixtureConfig(fixtureRoot, baselinePath);
    const baseArgs = ["--root", fixtureRoot, "--config", configPath, "--baseline", baselinePath];

    const recorded = runCli(["--record", ...baseArgs], fixtureRoot);
    assert.equal(recorded.exitCode, 0, recorded.stderr);

    const cases: readonly { readonly label: string; readonly extraRules: string; readonly extraOverrides: string; readonly includeAllGlobal: boolean }[] = [
      { label: "string off", extraRules: `    "no-comments/no-comments": "off",`, extraOverrides: "", includeAllGlobal: true },
      { label: "tuple allow", extraRules: `    "no-comments/no-comments": ["allow"],`, extraOverrides: "", includeAllGlobal: true },
      { label: "numeric 0", extraRules: `    "no-comments/no-comments": 0,`, extraOverrides: "", includeAllGlobal: true },
      { label: "string warn", extraRules: `    "no-comments/no-comments": "warn",`, extraOverrides: "", includeAllGlobal: true },
      { label: "tuple warn", extraRules: `    "no-comments/no-comments": ["warn"],`, extraOverrides: "", includeAllGlobal: true },
      { label: "numeric 1", extraRules: `    "no-comments/no-comments": 1,`, extraOverrides: "", includeAllGlobal: true },
      { label: "override off", extraRules: "", extraOverrides: `    { files: ["apps/**"], rules: { "no-comments/no-comments": "off" } },`, includeAllGlobal: true },
      { label: "override warn", extraRules: "", extraOverrides: `    { files: ["apps/**"], rules: { "no-comments/no-comments": "warn" } },`, includeAllGlobal: true },
      { label: "scoped override off", extraRules: "", extraOverrides: `    { files: ["apps/**"], rules: { "tiger-boundaries/no-browser-server-imports": "off" } },`, includeAllGlobal: true },
      { label: "omitted global rule", extraRules: "", extraOverrides: "", includeAllGlobal: false },
    ];

    for (const entry of cases) {
      writeFixtureConfig(fixtureRoot, baselinePath, entry.extraRules, entry.extraOverrides, entry.includeAllGlobal);
      const checked = runCli(baseArgs, fixtureRoot);
      assert.equal(checked.exitCode, 2, `${entry.label}: expected exit 2, got ${checked.exitCode}: stdout=${checked.stdout} stderr=${checked.stderr}`);
      assert.match(checked.stderr, /ratcheted rule/i, `${entry.label}: ${checked.stderr}`);

      const rec = runCli(["--record", ...baseArgs], fixtureRoot);
      assert.equal(rec.exitCode, 2, `${entry.label} (--record): expected exit 2, got ${rec.exitCode}`);
    }
  } finally {
    rmSync(fixtureRoot, { force: true, recursive: true });
  }
});

test("ratchet fails when the root oxlint config narrows or drops a scoped ratcheted rule", () => {
  const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), "tiger-scope-cfg-"));

  try {
    const srcDir = path.join(fixtureRoot, "apps/bot/src");
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(path.join(srcDir, "clean.ts"), "export const ok = true;\n");
    const baselinePath = path.join(fixtureRoot, "baseline.json");
    const configPath = writeFixtureConfig(fixtureRoot, baselinePath);
    const baseArgs = ["--root", fixtureRoot, "--config", configPath, "--baseline", baselinePath];

    const recorded = runCli(["--record", ...baseArgs], fixtureRoot);
    assert.equal(recorded.exitCode, 0, recorded.stderr);

    const browserRule = "tiger-boundaries/no-browser-server-imports";
    const featureRule = "tiger-boundaries/no-feature-transport";
    const noSwitchRule = "tiger-local/no-switch";
    const fullFeature = JSON.stringify({ files: [...tigerFeatureFiles], rules: { [featureRule]: "error" } });
    const fullBrowser = JSON.stringify({ files: [...tigerBrowserServerFiles], rules: { [browserRule]: "error" } });
    const fullNoSwitch = JSON.stringify({ files: [...tigerRuntimeSourceFiles], rules: { [noSwitchRule]: "error" } });

    const invalidCases: readonly { readonly label: string; readonly rule: string; readonly overrides: string }[] = [
      {
        label: "narrowed to scripts only",
        rule: browserRule,
        overrides: [JSON.stringify({ files: ["apps/site/src/scripts/**"], rules: { [browserRule]: "error" } }), fullFeature, fullNoSwitch].join(",\n"),
      },
      {
        label: "narrowed wildcard to single app",
        rule: browserRule,
        overrides: [
          JSON.stringify({
            files: [
              "apps/bot/src/features/**",
              "apps/*/src/client/**",
              "apps/*/src/dev/features/**",
              "apps/*/src/dev/client/**",
              "apps/site/src/scripts/**",
            ],
            rules: { [browserRule]: "error" },
          }),
          fullFeature,
          fullNoSwitch,
        ].join(",\n"),
      },
      {
        label: "narrowed recursive glob to single level",
        rule: featureRule,
        overrides: [
          fullBrowser,
          fullNoSwitch,
          JSON.stringify({ files: ["apps/*/src/features/*.ts", "apps/*/src/dev/features/**"], rules: { [featureRule]: "error" } }),
        ].join(",\n"),
      },
      {
        label: "override with excludeFiles",
        rule: browserRule,
        overrides: [
          JSON.stringify({
            files: [...tigerBrowserServerFiles],
            excludeFiles: ["apps/site/src/scripts/skip.ts"],
            rules: { [browserRule]: "error" },
          }),
          fullFeature,
          fullNoSwitch,
        ].join(",\n"),
      },
      {
        label: "override with negated glob",
        rule: browserRule,
        overrides: [
          JSON.stringify({
            files: [...tigerBrowserServerFiles, "!apps/site/src/scripts/skip.ts"],
            rules: { [browserRule]: "error" },
          }),
          fullFeature,
          fullNoSwitch,
        ].join(",\n"),
      },
      {
        label: "dropped scoped rule",
        rule: featureRule,
        overrides: [fullBrowser, fullNoSwitch].join(",\n"),
      },
    ];

    for (const entry of invalidCases) {
      writeFixtureConfig(fixtureRoot, baselinePath, "", entry.overrides, true, false);
      const checked = runCli(baseArgs, fixtureRoot);
      assert.equal(checked.exitCode, 2, `${entry.label}: expected exit 2, got ${checked.exitCode}: stdout=${checked.stdout} stderr=${checked.stderr}`);
      assert.match(checked.stderr, /ratcheted rule/iu, `${entry.label}: ${checked.stderr}`);
      assert.ok(checked.stderr.includes(entry.rule), `${entry.label}: expected ${entry.rule} in stderr: ${checked.stderr}`);

      const rec = runCli(["--record", ...baseArgs], fixtureRoot);
      assert.equal(rec.exitCode, 2, `${entry.label} (--record): expected exit 2, got ${rec.exitCode}`);
    }

    const validCases: readonly { readonly label: string; readonly extraRules: string; readonly overrides: string }[] = [
      {
        label: "split across two overrides",
        extraRules: "",
        overrides: [
          JSON.stringify({ files: tigerBrowserServerFiles.slice(0, 2), rules: { [browserRule]: "error" } }),
          JSON.stringify({ files: tigerBrowserServerFiles.slice(2), rules: { [browserRule]: "error" } }),
          fullFeature,
          fullNoSwitch,
        ].join(",\n"),
      },
      {
        label: "broadened parent glob",
        extraRules: "",
        overrides: [
          JSON.stringify({ files: ["apps/**"], rules: { [browserRule]: "error" } }),
          fullFeature,
          fullNoSwitch,
        ].join(",\n"),
      },
      {
        label: "enabled globally at root",
        extraRules: `    ${JSON.stringify(browserRule)}: "error",`,
        overrides: [fullFeature, fullNoSwitch].join(",\n"),
      },
    ];

    for (const entry of validCases) {
      writeFixtureConfig(fixtureRoot, baselinePath, entry.extraRules, entry.overrides, true, false);
      const checked = runCli(baseArgs, fixtureRoot);
      assert.equal(checked.exitCode, 0, `${entry.label}: expected exit 0, got ${checked.exitCode}: stdout=${checked.stdout} stderr=${checked.stderr}`);
    }
  } finally {
    rmSync(fixtureRoot, { force: true, recursive: true });
  }
});

test("ratchet follows git renames when it compares baseline counts with the merge base", () => {
  const rule = "tiger-d1/no-d1-outside-store";
  const renames = parseRenames("R100\0packages/core/src/data/old.ts\0apps/bot/src/stores/core/old.ts\0R087\0a.ts\0b.ts\0");

  assert.deepEqual([...renames], [["packages/core/src/data/old.ts", "apps/bot/src/stores/core/old.ts"], ["a.ts", "b.ts"]]);

  const base = applyRenames(new Map([[rule, new Map([["packages/core/src/data/old.ts", 3], ["kept.ts", 1]])]]), renames);
  const candidate = (file: string, count: number) => new Map([[rule, new Map([[file, count], ["kept.ts", 1]])]]);

  assert.deepEqual(findBaselineIncreases(base, candidate("apps/bot/src/stores/core/old.ts", 3)), []);

  assert.deepEqual(findBaselineIncreases(base, candidate("apps/bot/src/stores/core/old.ts", 4)), [
    { rule, file: "apps/bot/src/stores/core/old.ts", expected: 3, actual: 4 },
  ]);

  assert.deepEqual(findBaselineIncreases(base, candidate("apps/bot/src/stores/core/new.ts", 2)), [
    { rule, file: "apps/bot/src/stores/core/new.ts", expected: 0, actual: 2 },
  ]);
});

test("tiger-d1/no-d1-outside-store is a zero-baseline global error enforced by plain oxlint and root config validation", () => {
  const rule = "tiger-d1/no-d1-outside-store";
  assert.equal(tigerGlobalRules[rule], "error");

  const repoBaselinePath = path.join(repoRoot, "tools/oxlint/tiger/baseline.json");
  const parsed = parseBaselineText(readFileSync(repoBaselinePath, "utf8"));
  assert.ok(Option.isSome(parsed));
  assert.equal(parsed.value.get(rule)?.size ?? 0, 0, "repo baseline must hold zero tiger-d1 entries");

  const repoOverrides = loadTigerOverrides(repoBaselinePath);
  const d1Overrides = repoOverrides.filter((override) => Object.hasOwn(override.rules, rule));
  assert.deepEqual(d1Overrides, [], "plain oxlint must emit no disable override for tiger-d1");

  const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), "tiger-d1-global-"));

  try {
    const srcDir = path.join(fixtureRoot, "apps/bot/src");
    const storesDir = path.join(srcDir, "stores");
    const corePkgDir = path.join(fixtureRoot, "packages/core/src");
    mkdirSync(storesDir, { recursive: true });
    mkdirSync(corePkgDir, { recursive: true });
    const baselinePath = path.join(fixtureRoot, "baseline.json");
    writeFileSync(baselinePath, serializeBaseline(new Map([[rule, new Map()]])));
    const configPath = writeFixtureConfig(fixtureRoot, baselinePath);
    const cleanFile = path.join(srcDir, "clean.ts");
    const storeFile = path.join(storesDir, "stage-store.ts");
    writeFileSync(cleanFile, "export const ok = (value: number): number => value + 1;\n");
    writeFileSync(storeFile, "export const run = (db: { prepare(sql: string): object }): object => db.prepare('ok');\n");

    const runPlainOxlint = plainOxlint(fixtureRoot, configPath);
    const cleanRun = runPlainOxlint(cleanFile);
    assert.equal(cleanRun.status, 0, cleanRun.stderr || cleanRun.stdout);
    const storeRun = runPlainOxlint(storeFile);
    assert.equal(storeRun.status, 0, storeRun.stderr || storeRun.stdout);

    const badFile = path.join(srcDir, "leak.ts");
    writeFileSync(badFile, "export const leak = (db: { prepare(sql: string): object }): object => db.prepare('ok');\n");
    const badRun = runPlainOxlint(badFile);
    assert.equal(badRun.status, 1, `expected plain oxlint failure for ${badFile}`);
    assert.match(`${badRun.stdout}\n${badRun.stderr}`, /no-d1-outside-store/u);

    const badBracketFile = path.join(corePkgDir, "leak.ts");
    writeFileSync(badBracketFile, "export const leak = (env: { DB: { prepare(sql: string): object } }): object => env['DB']['prepare']('ok');\n");
    const badBracketRun = runPlainOxlint(badBracketFile);
    assert.equal(badBracketRun.status, 1, `expected plain oxlint failure for ${badBracketFile}`);
    assert.match(`${badBracketRun.stdout}\n${badBracketRun.stderr}`, /no-d1-outside-store/u);

    rmSync(badFile);
    rmSync(badBracketFile);

    const disabledConfig = writeFixtureConfig(fixtureRoot, baselinePath, `    ${JSON.stringify(rule)}: "off",`);
    const disabled = runCli(["--root", fixtureRoot, "--config", disabledConfig, "--baseline", baselinePath], fixtureRoot);
    assert.equal(disabled.exitCode, 2, disabled.stdout);
    assert.match(disabled.stderr, /tiger-d1\/no-d1-outside-store/u);

    const omittedRules = Object.entries(tigerGlobalRules)
      .filter(([name]) => name !== rule)
      .map(([name, level]) => `    ${JSON.stringify(name)}: ${JSON.stringify(level)},`)
      .join("\n");

    const omittedConfig = writeFixtureConfig(fixtureRoot, baselinePath, omittedRules, "", false);
    const omitted = runCli(["--root", fixtureRoot, "--config", omittedConfig, "--baseline", baselinePath], fixtureRoot);
    assert.equal(omitted.exitCode, 2, omitted.stdout);
    assert.match(omitted.stderr, /tiger-d1\/no-d1-outside-store/u);
  } finally {
    rmSync(fixtureRoot, { force: true, recursive: true });
  }
});

test("site browser boundary rules have zero baseline and fail plain oxlint on new violations", () => {
  const globalsRule = "tiger-boundaries/no-browser-globals-on-server";
  const importsRule = "tiger-boundaries/no-browser-server-imports";

  assert.equal(tigerGlobalRules[globalsRule], "error");
  assert.ok(tigerScopedRules.includes(importsRule));
  assert.equal(
    tigerScopeOverrides().find((override) => Object.hasOwn(override.rules, importsRule))?.rules[importsRule],
    "error",
  );

  const repoBaselinePath = path.join(repoRoot, "tools/oxlint/tiger/baseline.json");
  const parsed = parseBaselineText(readFileSync(repoBaselinePath, "utf8"));
  assert.ok(Option.isSome(parsed));
  assert.equal(parsed.value.get(globalsRule)?.size ?? 0, 0, "repo baseline must hold zero no-browser-globals-on-server entries");
  assert.equal(parsed.value.get(importsRule)?.size ?? 0, 0, "repo baseline must hold zero no-browser-server-imports entries");

  const repoOverrides = loadTigerOverrides(repoBaselinePath);
  assert.deepEqual(
    repoOverrides.filter((override) => override.rules[globalsRule] === "off"),
    [],
    "plain oxlint must emit no disable override for no-browser-globals-on-server",
  );
  assert.deepEqual(
    repoOverrides.filter((override) => override.rules[importsRule] === "off"),
    [],
    "plain oxlint must emit no disable override for no-browser-server-imports",
  );

  const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), "tiger-site-boundaries-"));

  try {
    const libDir = path.join(fixtureRoot, "apps/site/src/lib");
    const scriptsDir = path.join(fixtureRoot, "apps/site/src/scripts");
    mkdirSync(libDir, { recursive: true });
    mkdirSync(scriptsDir, { recursive: true });

    const baselinePath = path.join(fixtureRoot, "baseline.json");
    writeFileSync(
      baselinePath,
      serializeBaseline(
        new Map([
          [globalsRule, new Map()],
          [importsRule, new Map()],
        ]),
      ),
    );
    const configPath = writeFixtureConfig(fixtureRoot, baselinePath);

    const runPlainOxlint = plainOxlint(fixtureRoot, configPath);
    const cleanScript = path.join(scriptsDir, "clean.ts");
    writeFileSync(
      cleanScript,
      "import { publicRosterSchema } from '@tiger/core/contracts';\nexport const read = () => ({ schema: publicRosterSchema, title: document.title });\n",
    );
    const cleanScriptRun = runPlainOxlint(cleanScript);
    assert.equal(cleanScriptRun.status, 0, cleanScriptRun.stderr || cleanScriptRun.stdout);

    const badGlobal = path.join(libDir, "bad-global.ts");
    writeFileSync(badGlobal, "export const read = () => window.sessionStorage;\n");
    const badGlobalRun = runPlainOxlint(badGlobal);
    assert.equal(badGlobalRun.status, 1, `expected plain oxlint failure for ${badGlobal}`);
    assert.match(`${badGlobalRun.stdout}\n${badGlobalRun.stderr}`, /no-browser-globals-on-server/u);

    const badImport = path.join(scriptsDir, "bad-import.ts");
    writeFileSync(badImport, "import { publicRosterSchema } from '@tiger/core/public-roster';\nexport const s = publicRosterSchema;\n");
    const badImportRun = runPlainOxlint(badImport);
    assert.equal(badImportRun.status, 1, `expected plain oxlint failure for ${badImport}`);
    assert.match(`${badImportRun.stdout}\n${badImportRun.stderr}`, /no-browser-server-imports/u);
  } finally {
    rmSync(fixtureRoot, { force: true, recursive: true });
  }
});

test("effect-tests/no-manual-effect-runtime-in-tests and tiger-debt/debt-ledger are zero-baseline global errors enforced by plain oxlint and root config validation", () => {
  const promotedRules = [
    "effect-tests/no-manual-effect-runtime-in-tests",
    "tiger-debt/debt-ledger",
  ] as const;

  const repoBaselinePath = path.join(repoRoot, "tools/oxlint/tiger/baseline.json");
  const parsed = parseBaselineText(readFileSync(repoBaselinePath, "utf8"));
  assert.ok(Option.isSome(parsed));
  const repoOverrides = loadTigerOverrides(repoBaselinePath);

  for (const rule of promotedRules) {
    assert.equal(tigerGlobalRules[rule], "error");
    assert.equal(parsed.value.get(rule)?.size ?? 0, 0, `repo baseline must hold zero ${rule} entries`);
    const ruleOverrides = repoOverrides.filter((override) => Object.hasOwn(override.rules, rule));
    assert.deepEqual(ruleOverrides, [], `plain oxlint must emit no disable override for ${rule}`);
  }

  const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), "tiger-w1-global-"));

  try {
    const testDir = path.join(fixtureRoot, "apps/bot/test");
    mkdirSync(testDir, { recursive: true });
    const baselinePath = path.join(fixtureRoot, "baseline.json");
    writeFileSync(baselinePath, serializeBaseline(new Map(promotedRules.map((rule) => [rule, new Map()]))));
    const configPath = writeFixtureConfig(fixtureRoot, baselinePath);
    const cleanFile = path.join(testDir, "clean.test.ts");
    writeFileSync(cleanFile, "export const value = 1;\n");

    const runPlainOxlint = plainOxlint(fixtureRoot, configPath);
    const cleanRun = runPlainOxlint(cleanFile);
    assert.equal(cleanRun.status, 0, cleanRun.stderr || cleanRun.stdout);

    const badEffectFile = path.join(testDir, "manual.test.ts");
    writeFileSync(badEffectFile, "import { Effect } from \"effect\";\nexport const p = Effect.runPromise(Effect.void);\n");
    const badEffectRun = runPlainOxlint(badEffectFile);
    assert.equal(badEffectRun.status, 1, `expected plain oxlint failure for ${badEffectFile}`);
    assert.match(`${badEffectRun.stdout}\n${badEffectRun.stderr}`, /no-manual-effect-runtime-in-tests/u);

    const badDebtFile = path.join(testDir, "debt.ts");
    const directive = `/${"/"} oxlint-${"disable"}-next-line no-console -- probe\nexport const x = 1;\n`;
    writeFileSync(badDebtFile, directive);
    const badDebtRun = runPlainOxlint(badDebtFile);
    assert.equal(badDebtRun.status, 1, `expected plain oxlint failure for ${badDebtFile}`);
    assert.match(`${badDebtRun.stdout}\n${badDebtRun.stderr}`, /debt-ledger/u);

    rmSync(badEffectFile);
    rmSync(badDebtFile);

    for (const rule of promotedRules) {
      const disabledConfig = writeFixtureConfig(fixtureRoot, baselinePath, `    ${JSON.stringify(rule)}: "off",`);
      const disabled = runCli(["--root", fixtureRoot, "--config", disabledConfig, "--baseline", baselinePath], fixtureRoot);
      assert.equal(disabled.exitCode, 2, disabled.stdout);
      assert.match(disabled.stderr, new RegExp(rule.replace("/", "\\/"), "u"));

      const omittedRules = Object.entries(tigerGlobalRules)
        .filter(([name]) => name !== rule)
        .map(([name, level]) => `    ${JSON.stringify(name)}: ${JSON.stringify(level)},`)
        .join("\n");

      const omittedConfig = writeFixtureConfig(fixtureRoot, baselinePath, omittedRules, "", false);
      const omitted = runCli(["--root", fixtureRoot, "--config", omittedConfig, "--baseline", baselinePath], fixtureRoot);
      assert.equal(omitted.exitCode, 2, omitted.stdout);
      assert.match(omitted.stderr, new RegExp(rule.replace("/", "\\/"), "u"));
    }
  } finally {
    rmSync(fixtureRoot, { force: true, recursive: true });
  }
});

test("ratchet tracks tiger-runtime/no-promise-entry and tiger-runtime/no-core-import and blocks increases", () => {
  const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), "tiger-runtime-"));

  try {
    const srcDir = path.join(fixtureRoot, "apps/bot/src");
    const storesDir = path.join(srcDir, "stores");
    const testDir = path.join(fixtureRoot, "apps/bot/test");
    mkdirSync(storesDir, { recursive: true });
    mkdirSync(testDir, { recursive: true });

    const baselinePath = path.join(fixtureRoot, "baseline.json");
    const configPath = writeFixtureConfig(fixtureRoot, baselinePath);
    const baseArgs = ["--root", fixtureRoot, "--config", configPath, "--baseline", baselinePath];

    writeFileSync(
      path.join(srcDir, "index.ts"),
      "declare function enterStores<A>(fn: () => A): A;\nexport const run = (stores: number) => enterStores(() => stores);\n",
    );
    writeFileSync(
      path.join(storesDir, "d1.ts"),
      "declare function enterStores<A>(fn: () => A): A;\nexport const run = (stores: number) => enterStores(() => stores);\n",
    );
    const storeFile = path.join(storesDir, "tick-store.ts");
    writeFileSync(storeFile, "export const read = (db: { prepare(q: string): number }) => db.prepare('ok');\n");
    const cleanFile = path.join(srcDir, "clean.ts");
    writeFileSync(cleanFile, "export const ok = (value: number): number => value + 1;\n");
    const legacyFile = path.join(srcDir, "legacy.ts");
    writeFileSync(legacyFile, "declare function enterStores(fn: () => number): number;\nexport const run = () => enterStores(() => 1);\n");
    const cleanTest = path.join(testDir, "clean.test.ts");
    writeFileSync(cleanTest, "export const ok = true;\n");

    const recorded = runCli(["--record", ...baseArgs], fixtureRoot);
    assert.equal(recorded.exitCode, 0, recorded.stderr);
    const baseline = readFileSync(baselinePath, "utf8");
    assert.match(baseline, /"tiger-runtime\/no-promise-entry"/);
    assert.match(baseline, /"tiger-runtime\/no-core-import"/);
    assert.match(baseline, /"apps\/bot\/src\/legacy\.ts": 1/);
    assert.doesNotMatch(baseline, /index\.ts/);
    assert.doesNotMatch(baseline, /d1\.ts/);
    assert.doesNotMatch(baseline, /clean\.ts/);

    assert.equal(runCli(baseArgs, fixtureRoot).exitCode, 0);

    writeFileSync(cleanFile, "declare function enterStores(fn: () => number): number;\nexport const ok = () => enterStores(() => 1);\n");
    const callRise = runCli(baseArgs, fixtureRoot);
    assert.equal(callRise.exitCode, 1);
    assert.match(callRise.stderr, /tiger-runtime\/no-promise-entry apps\/bot\/src\/clean\.ts: 0 -> 1/);

    writeFileSync(cleanFile, "export const ok = (value: number): number => value + 1;\n");
    writeFileSync(cleanTest, 'import { x } from "../src/stores/core/members.ts";\nexport { x };\n');
    const coreRise = runCli(baseArgs, fixtureRoot);
    assert.equal(coreRise.exitCode, 1);
    assert.match(coreRise.stderr, /tiger-runtime\/no-core-import apps\/bot\/test\/clean\.test\.ts: 0 -> 1/);

    writeFileSync(cleanTest, "export const ok = true;\n");
    writeFileSync(storeFile, 'import { x } from "../bot-log.ts";\nexport { x };\n');
    const escapeRise = runCli(baseArgs, fixtureRoot);
    assert.equal(escapeRise.exitCode, 1);
    assert.match(escapeRise.stderr, /tiger-runtime\/no-core-import apps\/bot\/src\/stores\/tick-store\.ts: 0 -> 1/);

    const repoBaselinePath = path.join(repoRoot, "tools/oxlint/tiger/baseline.json");
    const parsedRepo = parseBaselineText(readFileSync(repoBaselinePath, "utf8"));
    assert.ok(Option.isSome(parsedRepo));
    const repoOverrides = loadTigerOverrides(repoBaselinePath);

    for (const rule of ["tiger-runtime/no-promise-entry", "tiger-runtime/no-core-import"] as const) {
      assert.equal(tigerGlobalRules[rule], "error");
      assert.equal(parsedRepo.value.get(rule)?.size ?? 0, 0, `repo baseline must hold zero ${rule} entries`);
      assert.deepEqual(repoOverrides.filter((override) => Object.hasOwn(override.rules, rule)), []);
    }
  } finally {
    rmSync(fixtureRoot, { force: true, recursive: true });
  }
});

test("ratchet enforces tiger-lifecycle rules and keeps zero-baseline lifecycle rules unbaselined", () => {
  const repoBaselinePath = path.join(repoRoot, "tools/oxlint/tiger/baseline.json");
  const parsedRepo = parseBaselineText(readFileSync(repoBaselinePath, "utf8"));
  assert.ok(Option.isSome(parsedRepo));
  const repoOverrides = loadTigerOverrides(repoBaselinePath);

  for (const rule of ["tiger-lifecycle/fsm-only", "tiger-lifecycle/marker-scan"] as const) {
    assert.equal(tigerGlobalRules[rule], "error");
    assert.equal(parsedRepo.value.get(rule)?.size ?? 0, 0, `repo baseline must hold zero ${rule} entries`);
    assert.deepEqual(
      repoOverrides.filter((override) => Object.hasOwn(override.rules, rule)),
      [],
      `plain oxlint must emit no disable override for ${rule}`,
    );
  }

  const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), "tiger-lifecycle-"));

  try {
    const storesDir = path.join(fixtureRoot, "apps/bot/src/stores");
    const domainDir = path.join(fixtureRoot, "apps/bot/src/domain");
    const lifecycleDir = path.join(fixtureRoot, "packages/core/src/lifecycle");
    const discordDir = path.join(fixtureRoot, "packages/core/src/discord");
    mkdirSync(storesDir, { recursive: true });
    mkdirSync(domainDir, { recursive: true });
    mkdirSync(lifecycleDir, { recursive: true });
    mkdirSync(discordDir, { recursive: true });

    const baselinePath = path.join(fixtureRoot, "baseline.json");
    const configPath = writeFixtureConfig(fixtureRoot, baselinePath);
    const baseArgs = ["--root", fixtureRoot, "--config", configPath, "--baseline", baselinePath];

    const jobsStore = path.join(storesDir, "jobs-store.ts");
    const gearStore = path.join(storesDir, "gear-store.ts");
    const membersDomain = path.join(domainDir, "members.ts");
    const eventsObject = path.join(fixtureRoot, "apps/bot/src/events-object.ts");
    const raidJobs = path.join(fixtureRoot, "apps/bot/src/raid-jobs.ts");
    const sampleLifecycle = path.join(lifecycleDir, "sample.ts");

    writeFileSync(jobsStore, 'export const q = "UPDATE jobs SET updated_at = ? WHERE id = ?";\n');
    writeFileSync(gearStore, 'export const q = "SELECT 1 FROM jobs";\n');
    writeFileSync(membersDomain, "export const ok = 1;\n");
    writeFileSync(eventsObject, 'export const check = (hasPostMarker: (m: string, k: string) => boolean) => hasPostMarker("m", "k");\n');
    writeFileSync(raidJobs, "export const ok = 1;\n");
    writeFileSync(sampleLifecycle, 'import { createFSM } from "xstate/fsm";\nexport { createFSM };\n');

    const recorded = runCli(["--record", ...baseArgs], fixtureRoot);
    assert.equal(recorded.exitCode, 0, recorded.stderr);
    assert.equal(runCli(baseArgs, fixtureRoot).exitCode, 0);

    writeFileSync(gearStore, 'export const q = "UPDATE jobs SET state = \'done\' WHERE id = ?";\n');
    const foreignWrite = runCli(baseArgs, fixtureRoot);
    assert.equal(foreignWrite.exitCode, 1);
    assert.match(foreignWrite.stderr, /tiger-lifecycle\/single-writer apps\/bot\/src\/stores\/gear-store\.ts: 0 -> 1/);

    writeFileSync(gearStore, 'export const q = "SELECT 1 FROM jobs";\n');
    writeFileSync(jobsStore, 'export const q = "UPDATE jobs SET updated_at = ? WHERE id = ? AND state = \'running\'";\n');
    const rawSql = runCli(baseArgs, fixtureRoot);
    assert.equal(rawSql.exitCode, 1);
    assert.match(rawSql.stderr, /tiger-lifecycle\/no-raw-state apps\/bot\/src\/stores\/jobs-store\.ts: 0 -> 1/);

    writeFileSync(jobsStore, 'export const q = "UPDATE jobs SET updated_at = ? WHERE id = ?";\n');
    writeFileSync(eventsObject, 'export const mark = (s: { setPostRef(k: string, v: string): void }) => s.setPostRef("event:x:card-posted", "1");\n');
    const rawCard = runCli(baseArgs, fixtureRoot);
    assert.equal(rawCard.exitCode, 1);
    assert.match(rawCard.stderr, /tiger-lifecycle\/no-raw-state apps\/bot\/src\/events-object\.ts: 0 -> 1/);

    writeFileSync(eventsObject, 'export const check = (hasPostMarker: (m: string, k: string) => boolean) => hasPostMarker("m", "k");\n');
    writeFileSync(raidJobs, 'export const write = (ledger: { setResultRef(a: string, b: string): void }) => ledger.setResultRef("a", "b");\n');
    const directLedger = runCli(baseArgs, fixtureRoot);
    assert.equal(directLedger.exitCode, 1);
    assert.match(directLedger.stderr, /tiger-lifecycle\/ledger-writes apps\/bot\/src\/raid-jobs\.ts: 0 -> 1/);

    writeFileSync(raidJobs, 'export const check = (hasPostMarker: (m: string, k: string) => boolean) => hasPostMarker("m", "k");\n');
    const customScan = runCli(baseArgs, fixtureRoot);
    assert.equal(customScan.exitCode, 1);
    assert.match(customScan.stderr, /tiger-lifecycle\/marker-scan apps\/bot\/src\/raid-jobs\.ts: 0 -> 1/);

    writeFileSync(raidJobs, "export const ok = 1;\n");
    writeFileSync(membersDomain, 'import { createActor } from "xstate";\nexport { createActor };\n');
    const badXstate = runCli(baseArgs, fixtureRoot);
    assert.equal(badXstate.exitCode, 1);
    assert.match(badXstate.stderr, /tiger-lifecycle\/fsm-only apps\/bot\/src\/domain\/members\.ts: 0 -> 1/);

    const plainBad = plainOxlint(fixtureRoot, configPath)(membersDomain);

    assert.equal(plainBad.status, 1);
    assert.match(`${plainBad.stdout}\n${plainBad.stderr}`, /fsm-only/u);
  } finally {
    rmSync(fixtureRoot, { force: true, recursive: true });
  }
});

test("ratchet enforces zero violations against a pre-rename merge-base baseline", () => {
  const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), "tiger-ratchet-legacy-base-"));

  try {
    const srcDir = path.join(fixtureRoot, "apps/bot/src");
    const legacyDir = path.join(fixtureRoot, "tools/oxlint/ratstack");
    const tigerDir = path.join(fixtureRoot, "tools/oxlint/tiger");
    mkdirSync(srcDir, { recursive: true });
    mkdirSync(legacyDir, { recursive: true });

    const cleanFile = path.join(srcDir, "clean.ts");
    const legacyBaselinePath = path.join(legacyDir, "baseline.json");
    const tigerBaselinePath = path.join(tigerDir, "baseline.json");
    const configPath = writeFixtureConfig(fixtureRoot, tigerBaselinePath);

    writeFileSync(cleanFile, "export const ok = true;\n");
    writeFileSync(
      legacyBaselinePath,
      `${JSON.stringify({ version: 1, rules: { "rat-stack-patterns/no-module-level-mutable-state": {} } }, null, 2)}\n`,
    );

    runGitChecked(fixtureRoot, ["init", "-b", "main"]);
    runGitChecked(fixtureRoot, ["config", "user.name", "Test User"]);
    runGitChecked(fixtureRoot, ["config", "user.email", "test@example.com"]);
    runGitChecked(fixtureRoot, ["add", "."]);
    runGitChecked(fixtureRoot, ["commit", "-m", "pre-rename base"]);
    runGitChecked(fixtureRoot, ["update-ref", "refs/remotes/origin/main", "HEAD"]);

    mkdirSync(tigerDir, { recursive: true });
    rmSync(legacyBaselinePath);
    const recorded = runCli(["--record", "--root", fixtureRoot, "--config", configPath, "--baseline", tigerBaselinePath], fixtureRoot);
    assert.equal(recorded.exitCode, 0, recorded.stderr);

    const cleanCheck = runCli(["--root", fixtureRoot, "--config", configPath, "--baseline", tigerBaselinePath, "--base-ref", "origin/main"], fixtureRoot);
    assert.equal(cleanCheck.exitCode, 0, cleanCheck.stderr);
    assert.doesNotMatch(cleanCheck.stdout, /no baseline at merge base/u);

    writeFileSync(cleanFile, "let mutableCount = 0;\nexport const next = () => ++mutableCount;\n");
    const raised = runCli(["--record", "--root", fixtureRoot, "--config", configPath, "--baseline", tigerBaselinePath], fixtureRoot);
    assert.equal(raised.exitCode, 0, raised.stderr);

    const failedCheck = runCli(["--root", fixtureRoot, "--config", configPath, "--baseline", tigerBaselinePath, "--base-ref", "origin/main"], fixtureRoot);
    assert.equal(failedCheck.exitCode, 1, failedCheck.stderr);
    assert.match(failedCheck.stderr, /baseline increased above merge base/u);
    assert.match(failedCheck.stderr, /tiger-patterns\/no-module-level-mutable-state apps\/bot\/src\/clean\.ts: 0 -> 1/u);
  } finally {
    rmSync(fixtureRoot, { force: true, recursive: true });
  }
});

test("ratchet enforces tiger-node and tiger-tests anti-slop rules with zero baseline entries", () => {
  const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), "tiger-ratchet-node-tests-"));

  try {
    const scriptsDir = path.join(fixtureRoot, "apps/bot/scripts");
    const testDir = path.join(fixtureRoot, "apps/bot/test");
    mkdirSync(scriptsDir, { recursive: true });
    mkdirSync(testDir, { recursive: true });

    const baselinePath = path.join(fixtureRoot, "baseline.json");
    const configPath = writeFixtureConfig(fixtureRoot, baselinePath);
    const scriptFile = path.join(scriptsDir, "runner.ts");
    const testFile = path.join(testDir, "outcome.test.ts");

    writeFileSync(scriptFile, 'import { readFileSync } from "node:fs";\nimport { fileURLToPath } from "node:url";\nexport const text = readFileSync(fileURLToPath(new URL("./a.txt", import.meta.url)), "utf8");\n');
    writeFileSync(testFile, 'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport * as Cause from "effect/Cause";\nimport * as Exit from "effect/Exit";\ntest("ok", () => { const exit = Exit.fail("boom"); assert.ok(Exit.isFailure(exit)); assert.equal(Cause.squash(exit.cause), "boom"); });\n');

    const baseArgs = ["--root", fixtureRoot, "--config", configPath, "--baseline", baselinePath];
    const recorded = runCli(["--record", ...baseArgs], fixtureRoot);
    assert.equal(recorded.exitCode, 0, recorded.stderr);
    assert.equal(runCli(baseArgs, fixtureRoot).exitCode, 0);

    writeFileSync(scriptFile, 'import { readFileSync } from "node:fs";\nexport const text = readFileSync(new URL("./a.txt", import.meta.url).pathname, "utf8");\n');
    const badFileUrl = runCli(baseArgs, fixtureRoot);
    assert.equal(badFileUrl.exitCode, 1);
    assert.match(badFileUrl.stderr, /tiger-node\/file-url-path apps\/bot\/scripts\/runner\.ts: 0 -> 1/u);

    writeFileSync(scriptFile, 'import { spawnSync } from "node:child_process";\nexport const out = spawnSync("bash", ["-c", "echo hi"]);\n');
    const badShell = runCli(baseArgs, fixtureRoot);
    assert.equal(badShell.exitCode, 1);
    assert.match(badShell.stderr, /tiger-node\/no-inline-shell apps\/bot\/scripts\/runner\.ts: 0 -> 1/u);

    writeFileSync(scriptFile, "export const ok = 1;\n");
    writeFileSync(testFile, 'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport * as Exit from "effect/Exit";\ntest("bad", () => { const exit = Exit.fail("boom"); assert.ok(Exit.isFailure(exit)); });\n');
    const badOutcome = runCli(baseArgs, fixtureRoot);
    assert.equal(badOutcome.exitCode, 1);
    assert.match(badOutcome.stderr, /tiger-tests\/exact-outcome apps\/bot\/test\/outcome\.test\.ts: 0 -> 1/u);

    const plainBad = plainOxlint(fixtureRoot, configPath)(testFile);
    assert.equal(plainBad.status, 1);
    assert.match(`${plainBad.stdout}\n${plainBad.stderr}`, /exact-outcome/u);

    writeFileSync(
      testFile,
      readFileSync(path.join(import.meta.dirname, "fixtures/exact-outcome/self-compare-assert.bad"), "utf8"),
    );
    const badSelfCompare = runCli(baseArgs, fixtureRoot);
    assert.equal(badSelfCompare.exitCode, 1);
    assert.match(badSelfCompare.stderr, /tiger-tests\/exact-outcome apps\/bot\/test\/outcome\.test\.ts: 0 -> 3/u);

    writeFileSync(
      testFile,
      readFileSync(path.join(import.meta.dirname, "fixtures/temp-dir-cleanup/leaked-sync.bad"), "utf8"),
    );
    const badTempDir = runCli(baseArgs, fixtureRoot);
    assert.equal(badTempDir.exitCode, 1);
    assert.match(badTempDir.stderr, /tiger-node\/temp-dir-cleanup apps\/bot\/test\/outcome\.test\.ts: 0 -> 1/u);

    const plainBadTempDir = plainOxlint(fixtureRoot, configPath)(testFile);
    assert.equal(plainBadTempDir.status, 1);
    assert.match(`${plainBadTempDir.stdout}\n${plainBadTempDir.stderr}`, /temp-dir-cleanup/u);
  } finally {
    rmSync(fixtureRoot, { force: true, recursive: true });
  }
});

test("root oxlint.config.ts enforces built-in no-self-compare via fixtures", () => {
  const canaryDir = mkdtempSync(path.join(repoRoot, "tools/oxlint/tiger/.canary-self-compare-"));

  try {
    const badFile = path.join(canaryDir, "bad.ts");
    const goodFile = path.join(canaryDir, "good.ts");

    writeFileSync(
      badFile,
      readFileSync(path.join(import.meta.dirname, "fixtures/no-self-compare/self-equals.bad"), "utf8"),
    );
    writeFileSync(
      goodFile,
      readFileSync(path.join(import.meta.dirname, "fixtures/no-self-compare/distinct-operands.good"), "utf8"),
    );

    const badDirect = spawnSync(oxlintBin, ["--deny-warnings", "--format", "json", badFile], {
      cwd: repoRoot,
      encoding: "utf8",
    });

    assert.equal(badDirect.status, 1, badDirect.stdout);
    assert.match(badDirect.stdout, /eslint\(no-self-compare\)/u);

    const goodDirect = spawnSync(oxlintBin, ["--deny-warnings", goodFile], {
      cwd: repoRoot,
      encoding: "utf8",
    });

    assert.equal(goodDirect.status, 0, `${goodDirect.stdout}\n${goodDirect.stderr}`);
  } finally {
    rmSync(canaryDir, { force: true, recursive: true });
  }
});

test("ratchet enforces tiger-types/no-wide-boundary-type with zero baseline entries", () => {
  const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), "tiger-ratchet-boundary-types-"));

  try {
    const srcDir = path.join(fixtureRoot, "apps/bot/src");
    const testDir = path.join(fixtureRoot, "apps/bot/test");
    mkdirSync(srcDir, { recursive: true });
    mkdirSync(testDir, { recursive: true });

    const baselinePath = path.join(fixtureRoot, "baseline.json");
    const configPath = writeFixtureConfig(fixtureRoot, baselinePath);
    const runtimeFile = path.join(srcDir, "sample.ts");
    const testFile = path.join(testDir, "sample.test.ts");

    writeFileSync(runtimeFile, "export interface Row { readonly id: string }\nexport const rows: readonly Row[] = [];\n");
    writeFileSync(testFile, "export const patch = (target: Record<string, string>) => Reflect.set(target, 'a', 'b');\n");

    const baseArgs = ["--root", fixtureRoot, "--config", configPath, "--baseline", baselinePath];
    const recorded = runCli(["--record", ...baseArgs], fixtureRoot);
    assert.equal(recorded.exitCode, 0, recorded.stderr);
    assert.equal(runCli(baseArgs, fixtureRoot).exitCode, 0);

    writeFileSync(runtimeFile, "export const rows: readonly object[] = [];\n");
    const badWideArray = runCli(baseArgs, fixtureRoot);
    assert.equal(badWideArray.exitCode, 1);
    assert.match(badWideArray.stderr, /tiger-types\/no-wide-boundary-type apps\/bot\/src\/sample\.ts: 0 -> 1/u);

    writeFileSync(runtimeFile, "export const patch = (target: Record<string, string>) => Reflect.set(target, 'a', 'b');\n");
    const badReflect = runCli(baseArgs, fixtureRoot);
    assert.equal(badReflect.exitCode, 1);
    assert.match(badReflect.stderr, /tiger-types\/no-wide-boundary-type apps\/bot\/src\/sample\.ts: 0 -> 1/u);

    const plainBad = plainOxlint(fixtureRoot, configPath)(runtimeFile);
    assert.equal(plainBad.status, 1);
    assert.match(`${plainBad.stdout}\n${plainBad.stderr}`, /no-wide-boundary-type/u);
  } finally {
    rmSync(fixtureRoot, { force: true, recursive: true });
  }
});

test("check-suppressions catches added and broadened Go nolint directives while allowing moves and narrowing", () => {
  const addedDiff = [
    "diff --git a/tools/qm-uploader/main.go b/tools/qm-uploader/main.go",
    "--- a/tools/qm-uploader/main.go",
    "+++ b/tools/qm-uploader/main.go",
    "@@ -10,0 +11,2 @@",
    "+foo() //nolint:errcheck // temporary",
    "+// nolint",
  ].join("\n");

  const added = findSuppressions(addedDiff);
  assert.equal(added.length, 2);
  assert.equal(added[0]?.kind, "added");
  assert.equal(added[0]?.file, "tools/qm-uploader/main.go");
  assert.equal(added[0]?.line, 11);
  assert.equal(added[0]?.reason, "temporary");
  assert.equal(added[1]?.kind, "added");
  assert.equal(added[1]?.line, 12);

  const broadenedRuleDiff = [
    "diff --git a/tools/qm-uploader/main.go b/tools/qm-uploader/main.go",
    "--- a/tools/qm-uploader/main.go",
    "+++ b/tools/qm-uploader/main.go",
    "@@ -10,1 +10,1 @@",
    "-foo() //nolint:errcheck",
    "+foo() //nolint:errcheck,gosec",
  ].join("\n");

  const broadenedRule = findSuppressions(broadenedRuleDiff);
  assert.equal(broadenedRule.length, 1);
  assert.equal(broadenedRule[0]?.kind, "broadened");

  const broadenedBlanketDiff = [
    "diff --git a/tools/qm-uploader/main.go b/tools/qm-uploader/main.go",
    "--- a/tools/qm-uploader/main.go",
    "+++ b/tools/qm-uploader/main.go",
    "@@ -10,1 +10,1 @@",
    "-//nolint:errcheck",
    "+//nolint:all",
  ].join("\n");

  const broadenedBlanket = findSuppressions(broadenedBlanketDiff);
  assert.equal(broadenedBlanket.length, 1);
  assert.equal(broadenedBlanket[0]?.kind, "broadened");

  const movedDiff = [
    "diff --git a/tools/qm-uploader/main.go b/tools/qm-uploader/main.go",
    "--- a/tools/qm-uploader/main.go",
    "+++ b/tools/qm-uploader/main.go",
    "@@ -5,1 +5,0 @@",
    "-//nolint:errcheck // why",
    "@@ -20,0 +19,1 @@",
    "+// nolint:errcheck // why",
  ].join("\n");

  assert.deepEqual(findSuppressions(movedDiff), []);

  const narrowedDiff = [
    "diff --git a/tools/qm-uploader/main.go b/tools/qm-uploader/main.go",
    "--- a/tools/qm-uploader/main.go",
    "+++ b/tools/qm-uploader/main.go",
    "@@ -10,2 +10,2 @@",
    "-//nolint:errcheck,gosec",
    "+//nolint:errcheck",
    "-//nolint",
    "+//nolint:gosec",
  ].join("\n");

  assert.deepEqual(findSuppressions(narrowedDiff), []);

  const stringLiteralDiff = [
    "diff --git a/tools/qm-uploader/main.go b/tools/qm-uploader/main.go",
    "--- a/tools/qm-uploader/main.go",
    "+++ b/tools/qm-uploader/main.go",
    "@@ -10,0 +11,2 @@",
    '+msg := "//nolint:errcheck"',
    "+//nolintlint is not a suppression",
  ].join("\n");

  assert.deepEqual(findSuppressions(stringLiteralDiff), []);

  const apostropheInStringDiff = [
    "diff --git a/tools/qm-uploader/main.go b/tools/qm-uploader/main.go",
    "--- a/tools/qm-uploader/main.go",
    "+++ b/tools/qm-uploader/main.go",
    "@@ -10,0 +11,1 @@",
    '+fmt.Println("don\'t") //nolint:errcheck',
  ].join("\n");

  const apostropheFindings = findSuppressions(apostropheInStringDiff);
  assert.equal(apostropheFindings.length, 1);
  assert.equal(apostropheFindings[0]?.kind, "added");
  assert.equal(apostropheFindings[0]?.directive, "nolint:errcheck");

  const multilineRawStringDiff = [
    "diff --git a/tools/qm-uploader/main.go b/tools/qm-uploader/main.go",
    "--- a/tools/qm-uploader/main.go",
    "+++ b/tools/qm-uploader/main.go",
    "@@ -10,0 +11,3 @@",
    "+const doc = `",
    "+//nolint:all",
    "+`",
  ].join("\n");

  assert.deepEqual(findSuppressions(multilineRawStringDiff), []);

  const reorderedNarrowedDiff = [
    "diff --git a/tools/qm-uploader/main.go b/tools/qm-uploader/main.go",
    "--- a/tools/qm-uploader/main.go",
    "+++ b/tools/qm-uploader/main.go",
    "@@ -10,2 +10,2 @@",
    "-//nolint:errcheck,gosec",
    "-//nolint:revive,staticcheck",
    "+//nolint:revive",
    "+//nolint:errcheck",
  ].join("\n");

  assert.deepEqual(findSuppressions(reorderedNarrowedDiff), []);
});

test("check-suppressions catches added and broadened ShellCheck directives while allowing moves and narrowing", () => {
  const addedDiff = [
    "diff --git a/addon/check.sh b/addon/check.sh",
    "--- a/addon/check.sh",
    "+++ b/addon/check.sh",
    "@@ -3,0 +4,2 @@",
    "+# shellcheck disable=SC2086 -- word splitting",
    "+#shellcheck source=./lib.sh disable=SC1091",
  ].join("\n");

  const added = findSuppressions(addedDiff);
  assert.equal(added.length, 2);
  assert.equal(added[0]?.kind, "added");
  assert.equal(added[0]?.file, "addon/check.sh");
  assert.equal(added[0]?.line, 4);
  assert.equal(added[0]?.reason, "word splitting");
  assert.equal(added[1]?.kind, "added");
  assert.equal(added[1]?.line, 5);

  const broadenedCodeDiff = [
    "diff --git a/addon/check.sh b/addon/check.sh",
    "--- a/addon/check.sh",
    "+++ b/addon/check.sh",
    "@@ -4,1 +4,1 @@",
    "-# shellcheck disable=SC2086",
    "+# shellcheck disable=SC2086,SC2046",
  ].join("\n");

  const broadenedCode = findSuppressions(broadenedCodeDiff);
  assert.equal(broadenedCode.length, 1);
  assert.equal(broadenedCode[0]?.kind, "broadened");

  const broadenedAllDiff = [
    "diff --git a/addon/check.sh b/addon/check.sh",
    "--- a/addon/check.sh",
    "+++ b/addon/check.sh",
    "@@ -4,1 +4,1 @@",
    "-# shellcheck disable=SC2086",
    "+# shellcheck disable=all",
  ].join("\n");

  const broadenedAll = findSuppressions(broadenedAllDiff);
  assert.equal(broadenedAll.length, 1);
  assert.equal(broadenedAll[0]?.kind, "broadened");

  const movedDiff = [
    "diff --git a/addon/check.sh b/addon/check.sh",
    "--- a/addon/check.sh",
    "+++ b/addon/check.sh",
    "@@ -4,1 +4,0 @@",
    "-# shellcheck disable=SC2086",
    "@@ -12,0 +11,1 @@",
    "+# shellcheck disable=SC2086",
  ].join("\n");

  assert.deepEqual(findSuppressions(movedDiff), []);

  const narrowedDiff = [
    "diff --git a/addon/check.sh b/addon/check.sh",
    "--- a/addon/check.sh",
    "+++ b/addon/check.sh",
    "@@ -4,2 +4,2 @@",
    "-# shellcheck disable=SC2086,SC2046",
    "+# shellcheck disable=SC2086",
    "-# shellcheck disable=all",
    "+# shellcheck disable=SC2086",
  ].join("\n");

  assert.deepEqual(findSuppressions(narrowedDiff), []);

  const nonSuppressionDiff = [
    "diff --git a/addon/check.sh b/addon/check.sh",
    "--- a/addon/check.sh",
    "+++ b/addon/check.sh",
    "@@ -2,0 +3,2 @@",
    "+# shellcheck shell=bash",
    '+echo "# shellcheck disable=SC2086"',
  ].join("\n");

  assert.deepEqual(findSuppressions(nonSuppressionDiff), []);

  const crossHunkMoveAndNarrowDiff = [
    "diff --git a/addon/check.sh b/addon/check.sh",
    "--- a/addon/check.sh",
    "+++ b/addon/check.sh",
    "@@ -4,1 +4,0 @@",
    "-# shellcheck disable=SC2086,SC2046",
    "@@ -20,0 +19,1 @@",
    "+# shellcheck disable=SC2086",
  ].join("\n");

  assert.deepEqual(findSuppressions(crossHunkMoveAndNarrowDiff), []);

  const extensionlessScriptDiff = [
    "diff --git a/scripts/deploy-tool b/scripts/deploy-tool",
    "--- /dev/null",
    "+++ b/scripts/deploy-tool",
    "@@ -0,0 +1,3 @@",
    "+#!/usr/bin/env bash",
    "+# shellcheck disable=SC2086",
    "+echo $1",
  ].join("\n");

  const extensionlessFindings = findSuppressions(extensionlessScriptDiff);
  assert.equal(extensionlessFindings.length, 1);
  assert.equal(extensionlessFindings[0]?.kind, "added");
  assert.equal(extensionlessFindings[0]?.file, "scripts/deploy-tool");
  assert.equal(extensionlessFindings[0]?.line, 2);
});

test("ratchet enforces --deny-warnings when a warning diagnostic is emitted on target files", () => {
  const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), "tiger-deny-warn-"));

  try {
    const srcDir = path.join(fixtureRoot, "apps/bot/src");
    mkdirSync(srcDir, { recursive: true });
    const target = path.join(srcDir, "warn.ts");
    const baselinePath = path.join(fixtureRoot, "baseline.json");
    const configPath = writeFixtureConfig(fixtureRoot, baselinePath, `    "no-console": "warn",`);
    const baseArgs = ["--root", fixtureRoot, "--config", configPath, "--baseline", baselinePath];

    writeFileSync(target, "export const ok = 1;\n");
    const recorded = runCli(["--record", ...baseArgs], fixtureRoot);
    assert.equal(recorded.exitCode, 0, recorded.stderr);

    writeFileSync(target, "console.log(1);\n");
    const denied = runCli(["--deny-warnings", ...baseArgs, target], fixtureRoot);
    assert.equal(denied.exitCode, 1, `expected exit 1 with --deny-warnings, got stdout=${denied.stdout} stderr=${denied.stderr}`);
    assert.match(denied.stderr, /warning diagnostic/iu);
    assert.match(denied.stderr, /--deny-warnings/u);
  } finally {
    rmSync(fixtureRoot, { force: true, recursive: true });
  }
});

if (isMainThread) {
  describe("ratchet", { concurrency: 6 }, () => {
    for (const name of testNames) {
      it(name, () => runInWorker(name));
    }
  });
}
