import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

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
import {
  applyRenames,
  evaluateRatchet,
  findBaselineIncreases,
  findIntroducedRules,
  parseRenames,
  runCli,
  serializeBaseline,
  validateRootConfigObject,
  type LoadedRootConfig,
} from "./ratchet.ts";
import { findSuppressions } from "./check-suppressions.ts";

const repoRoot = path.resolve(import.meta.dirname, "../../..");

const oxlintBin = path.join(repoRoot, "node_modules/.bin/oxlint");

interface AsyncSpawnResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function spawnAsync(
  command: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly env?: NodeJS.ProcessEnv },
): Promise<AsyncSpawnResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", reject);
    child.on("close", (status) => {
      resolve({
        status,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}

function plainOxlint(fixtureRoot: string, configPath: string) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.TIGER_RATCHET;

  return (...targets: readonly string[]) =>
    spawnAsync(oxlintBin, ["--threads", "1", "--disable-nested-config", "--config", configPath, ...targets], { cwd: fixtureRoot, env });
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
  const baseArgs = ["--threads", "1", "--root", fixtureRoot, "--config", configPath, "--baseline", baselinePath];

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

function validRootConfigObject(): LoadedRootConfig {
  return {
    rules: { ...tigerGlobalRules },
    overrides: tigerScopeOverrides().map((override) => ({
      files: [...override.files],
      rules: { ...override.rules },
    })),
  };
}

describe("ratchet", { concurrency: 6 }, () => {
  it("evaluateRatchet enforces regressions, improvements, scope isolation, record/update modes, and monotonicity", () => {
    const rule = "no-comments/no-comments";

    const baseline = new Map<string, ReadonlyMap<string, number>>([
      [rule, new Map([["a.ts", 2], ["b.ts", 1]])],
    ]);

    const checked = evaluateRatchet({
      diagnostics: [
        { code: "no-comments(no-comments)", message: "c1", severity: "error", filename: "a.ts", line: 1, column: 1 },
        { code: "no-comments(no-comments)", message: "c2", severity: "error", filename: "a.ts", line: 2, column: 1 },
        { code: "no-comments(no-comments)", message: "c3", severity: "error", filename: "a.ts", line: 3, column: 1 },
        { code: "no-comments(no-comments)", message: "c4", severity: "error", filename: "zero.ts", line: 1, column: 1 },
        { code: "anti-slop(no-array-filter-map)", message: "fm", severity: "error", filename: "a.ts", line: 4, column: 1 },
      ],
      baseline,
      ratchetedRules: new Set([rule]),
      allRules: [rule],
      scopedTargets: [],
      mode: "check",
    });

    assert.equal(checked.unratcheted.length, 1);
    assert.deepEqual(checked.regressions, [
      { rule, file: "a.ts", expected: 2, actual: 3 },
      { rule, file: "zero.ts", expected: 0, actual: 1 },
    ]);
    assert.deepEqual(checked.improvements, [{ rule, file: "b.ts", expected: 1, actual: 0 }]);

    const scopedUpdate = evaluateRatchet({
      diagnostics: [
        { code: "no-comments(no-comments)", message: "c1", severity: "error", filename: "a.ts", line: 1, column: 1 },
      ],
      baseline,
      ratchetedRules: new Set([rule]),
      allRules: [rule],
      scopedTargets: ["a.ts"],
      mode: "update",
    });

    assert.deepEqual(scopedUpdate.regressions, []);
    assert.deepEqual(scopedUpdate.improvements, [{ rule, file: "a.ts", expected: 2, actual: 1 }]);
    assert.equal(scopedUpdate.nextBaseline.get(rule)?.get("a.ts"), 1);
    assert.equal(scopedUpdate.nextBaseline.get(rule)?.get("b.ts"), 1);

    const lowerToZero = evaluateRatchet({
      diagnostics: [],
      baseline,
      ratchetedRules: new Set([rule]),
      allRules: [rule],
      scopedTargets: ["a.ts"],
      mode: "update",
    });

    assert.equal(lowerToZero.nextBaseline.get(rule)?.has("a.ts"), false);
    assert.equal(lowerToZero.nextBaseline.get(rule)?.get("b.ts"), 1);

    const recordScoped = evaluateRatchet({
      diagnostics: [
        { code: "no-comments(no-comments)", message: "c1", severity: "error", filename: "a.ts", line: 1, column: 1 },
      ],
      baseline,
      ratchetedRules: new Set([rule]),
      allRules: [rule],
      scopedTargets: ["a.ts"],
      mode: "record",
    });

    assert.equal(recordScoped.nextBaseline.get(rule)?.get("a.ts"), 1);
    assert.equal(recordScoped.nextBaseline.get(rule)?.get("b.ts"), 1);

    const shifted = new Map<string, ReadonlyMap<string, number>>([
      [rule, new Map([["a.ts", 1], ["c.ts", 1]])],
      ["fake/rule", new Map([["a.ts", 1]])],
    ]);

    assert.deepEqual(findBaselineIncreases(baseline, shifted), [
      { rule: "fake/rule", file: "a.ts", expected: 0, actual: 1 },
      { rule, file: "c.ts", expected: 0, actual: 1 },
    ]);

    const introduced = findIntroducedRules(
      baseline,
      new Map([[rule, new Map()], ["tiger-d1/no-d1-outside-store", new Map([["a.ts", 1]])]]),
      new Set([rule, "tiger-d1/no-d1-outside-store"]),
    );

    assert.deepEqual([...introduced], ["tiger-d1/no-d1-outside-store"]);

    assert.equal(
      serializeBaseline(new Map([["r", new Map([["z.ts", 1], ["a.ts", 2]])]])),
      '{\n  "version": 1,\n  "rules": {\n    "r": {\n      "a.ts": 2,\n      "z.ts": 1\n    }\n  }\n}\n',
    );
  });

  it("ratchet CLI records, blocks rises, lowers on --update, isolates scopes, and rejects unratcheted diagnostics", async () => {
    const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), "tiger-ratchet-"));

    try {
      const srcDir = path.join(fixtureRoot, "apps/bot/src");
      mkdirSync(srcDir, { recursive: true });
      const legacy = path.join(srcDir, "legacy.ts");
      const clean = path.join(srcDir, "clean.ts");
      const baselinePath = path.join(fixtureRoot, "baseline.json");
      const configPath = writeFixtureConfig(fixtureRoot, baselinePath);
      const baseArgs = ["--threads", "1", "--root", fixtureRoot, "--config", configPath, "--baseline", baselinePath];

      writeFileSync(legacy, "// first\nexport const a = 1;\n\n// second\nexport const b = 2;\n");
      writeFileSync(clean, "export const ok = true;\n");

      const recorded = await runCli(["--record", ...baseArgs], fixtureRoot);
      assert.equal(recorded.exitCode, 0, recorded.stderr);
      const initialBaseline = readFileSync(baselinePath, "utf8");
      assert.match(initialBaseline, /"apps\/bot\/src\/legacy\.ts": 2/);
      assert.doesNotMatch(initialBaseline, /clean\.ts/);

      const [okRun, directLegacy] = await Promise.all([
        runCli(baseArgs, fixtureRoot),
        spawnAsync(oxlintBin, ["--threads", "1", "--config", configPath, "--deny-warnings", legacy], { cwd: fixtureRoot }),
      ]);

      assert.equal(okRun.exitCode, 0, okRun.stderr);
      assert.equal(directLegacy.status, 0, `${directLegacy.stdout}\n${directLegacy.stderr}`);

      writeFileSync(legacy, "// first\nexport const a = 1;\n\n// second\nexport const b = 2;\n\n// third\nexport const c = 3;\n");
      writeFileSync(clean, "// new comment\nexport const ok = true;\n");

      const [rose, scopedRegression, directNewViolation] = await Promise.all([
        runCli(["--update", ...baseArgs], fixtureRoot),
        runCli([...baseArgs, legacy], fixtureRoot),
        spawnAsync(oxlintBin, ["--threads", "1", "--config", configPath, "--deny-warnings", clean], { cwd: fixtureRoot }),
      ]);

      assert.equal(rose.exitCode, 1);
      assert.match(rose.stderr, /apps\/bot\/src\/legacy\.ts: 2 -> 3/);
      assert.match(rose.stderr, /apps\/bot\/src\/clean\.ts: 0 -> 1/);
      assert.equal(readFileSync(baselinePath, "utf8"), initialBaseline);
      assert.equal(scopedRegression.exitCode, 1);
      assert.match(scopedRegression.stderr, /apps\/bot\/src\/legacy\.ts: 2 -> 3/);
      assert.equal(directNewViolation.status, 1);

      writeFileSync(legacy, "// first\nexport const a = 1;\n");
      const mixedUpdate = await runCli(["--update", ...baseArgs], fixtureRoot);
      assert.equal(mixedUpdate.exitCode, 1);
      assert.match(mixedUpdate.stderr, /apps\/bot\/src\/clean\.ts: 0 -> 1/);
      assert.equal(readFileSync(baselinePath, "utf8"), initialBaseline);

      writeFileSync(clean, "export const ok = true;\n");

      const [stale, scopedClean] = await Promise.all([
        runCli(baseArgs, fixtureRoot),
        runCli([...baseArgs, clean], fixtureRoot),
      ]);

      assert.equal(stale.exitCode, 1);
      assert.match(stale.stderr, /apps\/bot\/src\/legacy\.ts: 2 -> 1/);
      assert.equal(readFileSync(baselinePath, "utf8"), initialBaseline);
      assert.equal(scopedClean.exitCode, 0, scopedClean.stderr);

      const lowered = await runCli(["--update", ...baseArgs], fixtureRoot);
      assert.equal(lowered.exitCode, 0, lowered.stderr);
      assert.match(readFileSync(baselinePath, "utf8"), /"apps\/bot\/src\/legacy\.ts": 1/);

      writeFileSync(legacy, "export const a = 1;\n");
      const loweredToZero = await runCli(["--update", ...baseArgs, legacy], fixtureRoot);
      assert.equal(loweredToZero.exitCode, 0, loweredToZero.stderr);
      assert.doesNotMatch(readFileSync(baselinePath, "utf8"), /legacy\.ts/);

      writeFileSync(clean, "export const xs = [1].filter((n) => n > 0).map((n) => n);\n");
      const unratcheted = await runCli(baseArgs, fixtureRoot);
      assert.equal(unratcheted.exitCode, 1);
      assert.match(unratcheted.stderr, /unratcheted diagnostic/);
    } finally {
      rmSync(fixtureRoot, { force: true, recursive: true });
    }
  });

  it("root oxlint.config.ts activates Tiger and native rules and rejects planted violations on a new file", async () => {
    const canaryDir = mkdtempSync(path.join(repoRoot, "tools/oxlint/tiger/.canary-"));

    try {
      const dirty = path.join(canaryDir, "dirty.ts");
      const clean = path.join(canaryDir, "clean.ts");
      const badSelfCompare = path.join(canaryDir, "self-compare-bad.ts");
      const goodSelfCompare = path.join(canaryDir, "self-compare-good.ts");

      writeFileSync(
        dirty,
        [
          "import { Effect } from 'effect';",
          "",
          "// prose comment",
          "export const run = Effect.try(() => 1);",
          "",
          "export const badAny = (x: any) => x!;",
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

      writeFileSync(
        badSelfCompare,
        readFileSync(path.join(import.meta.dirname, "fixtures/no-self-compare/self-equals.bad"), "utf8"),
      );
      writeFileSync(
        goodSelfCompare,
        readFileSync(path.join(import.meta.dirname, "fixtures/no-self-compare/distinct-operands.good"), "utf8"),
      );

      const [dirtyDirect, cleanDirect, dirtyRatchet, cleanRatchet, printed] = await Promise.all([
        spawnAsync(oxlintBin, ["--threads", "1", "--deny-warnings", "--format", "json", dirty, badSelfCompare], { cwd: repoRoot }),
        spawnAsync(oxlintBin, ["--threads", "1", "--deny-warnings", clean, goodSelfCompare], { cwd: repoRoot }),
        runCli(["--threads", "1", dirty], repoRoot),
        runCli(["--threads", "1", clean], repoRoot),
        spawnAsync(oxlintBin, ["--print-config"], {
          cwd: repoRoot,
          env: { ...process.env, TIGER_RATCHET: "1" },
        }),
      ]);

      assert.equal(dirtyDirect.status, 1, dirtyDirect.stdout);
      assert.match(dirtyDirect.stdout, /no-comments\(no-comments\)/);
      assert.match(dirtyDirect.stdout, /tiger-patterns\(effect-try-needs-catch\)/);
      assert.match(dirtyDirect.stdout, /typescript\(no-explicit-any\)/);
      assert.match(dirtyDirect.stdout, /typescript\(no-non-null-assertion\)/);
      assert.match(dirtyDirect.stdout, /eslint\(no-self-compare\)/u);

      assert.equal(cleanDirect.status, 0, `${cleanDirect.stdout}\n${cleanDirect.stderr}`);
      assert.equal(dirtyRatchet.exitCode, 1);
      assert.match(dirtyRatchet.stderr, /unratcheted diagnostic|0 -> 1/u);
      assert.equal(cleanRatchet.exitCode, 0, cleanRatchet.stderr);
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
      assert.equal(rootRules["no-self-compare"], "error");
      assert.equal(rootRules["oxc/no-accumulating-spread"], "error");
      assert.equal(rootRules["typescript/ban-ts-comment"], "error");
      assert.equal(rootRules["typescript/no-explicit-any"], "error");
      assert.equal(rootRules["typescript/no-non-null-assertion"], "error");
      assert.equal(rootRules["unicorn/no-abusive-eslint-disable"], "error");
    } finally {
      rmSync(canaryDir, { force: true, recursive: true });
    }
  });

  it("ratchet enforces merge-base monotonicity with --base-ref and implicit origin/main", async () => {
    const fixture = initGitFixture();

    try {
      const initialBaseline = serializeBaseline(
        new Map([["no-comments/no-comments", new Map([["apps/bot/src/legacy.ts", 2]])]]),
      );

      writeFileSync(fixture.baselinePath, initialBaseline);
      runGitChecked(fixture.fixtureRoot, ["add", "."]);
      runGitChecked(fixture.fixtureRoot, ["commit", "-m", "initial"]);
      const baseSha = runGitChecked(fixture.fixtureRoot, ["rev-parse", "HEAD"]);
      runGitChecked(fixture.fixtureRoot, ["update-ref", "refs/remotes/origin/main", baseSha]);
      runGitChecked(fixture.fixtureRoot, ["checkout", "-b", "feature"]);

      const matched = await runCli(["--base-ref", "main", ...fixture.baseArgs], fixture.fixtureRoot);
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

      const [implicitBlocked, explicitBlocked, updateBlocked, recordWithBase] = await Promise.all([
        runCli(fixture.baseArgs, fixture.fixtureRoot),
        runCli(["--base-ref", "main", ...fixture.baseArgs], fixture.fixtureRoot),
        runCli(["--update", "--base-ref", "main", ...fixture.baseArgs], fixture.fixtureRoot),
        runCli(["--record", "--base-ref", "main", ...fixture.baseArgs], fixture.fixtureRoot),
      ]);

      assert.equal(implicitBlocked.exitCode, 1);
      assert.match(implicitBlocked.stderr, /baseline increased/i);
      assert.match(implicitBlocked.stderr, /apps\/bot\/src\/legacy\.ts: 2 -> 3/);

      assert.equal(explicitBlocked.exitCode, 1);
      assert.match(explicitBlocked.stderr, /baseline increased/i);

      assert.equal(updateBlocked.exitCode, 1);
      assert.equal(readFileSync(fixture.baselinePath, "utf8"), raisedWithViolation);
      assert.equal(recordWithBase.exitCode, 2);

      writeFileSync(fixture.legacy, "// first\nexport const a = 1;\n");
      const loweredToOne = await runCli(["--update", "--base-ref", "main", ...fixture.baseArgs], fixture.fixtureRoot);
      assert.equal(loweredToOne.exitCode, 0, loweredToOne.stderr);
      assert.match(readFileSync(fixture.baselinePath, "utf8"), /"apps\/bot\/src\/legacy\.ts": 1/);
    } finally {
      rmSync(fixture.fixtureRoot, { force: true, recursive: true });
    }
  });

  it("ratchet handles missing merge-base baseline explicitly and fails closed on git errors", async () => {
    const fixture = initGitFixture();
    const outsideDir = mkdtempSync(path.join(os.tmpdir(), "tiger-outside-"));

    try {
      runGitChecked(fixture.fixtureRoot, ["add", "."]);
      runGitChecked(fixture.fixtureRoot, ["commit", "-m", "without baseline"]);
      runGitChecked(fixture.fixtureRoot, ["checkout", "-b", "introduce"]);

      writeFileSync(
        fixture.baselinePath,
        serializeBaseline(new Map([["no-comments/no-comments", new Map([["apps/bot/src/legacy.ts", 2]])]])),
      );

      const outsideBaseline = path.join(outsideDir, "baseline.json");
      writeFileSync(outsideBaseline, readFileSync(fixture.baselinePath, "utf8"));

      const [firstIntro, firstIntroQuiet, missingRef, flagRef, outsideResult] = await Promise.all([
        runCli(["--base-ref", "main", ...fixture.baseArgs], fixture.fixtureRoot),
        runCli(["--quiet", "--base-ref", "main", ...fixture.baseArgs], fixture.fixtureRoot),
        runCli(["--base-ref", "refs/heads/no-such-ref", ...fixture.baseArgs], fixture.fixtureRoot),
        runCli(["--base-ref", "--all", ...fixture.baseArgs], fixture.fixtureRoot),
        runCli(
          ["--threads", "1", "--base-ref", "main", "--root", fixture.fixtureRoot, "--config", fixture.configPath, "--baseline", outsideBaseline],
          fixture.fixtureRoot,
        ),
      ]);

      assert.equal(firstIntro.exitCode, 0, firstIntro.stderr);
      assert.match(firstIntro.stdout, /first introduction/i);
      assert.match(firstIntro.stdout, /Ratchet ok:/);
      assert.equal(firstIntroQuiet.exitCode, 0, firstIntroQuiet.stderr);
      assert.equal(firstIntroQuiet.stdout, "");
      assert.equal(missingRef.exitCode, 2);
      assert.equal(flagRef.exitCode, 2);
      assert.equal(outsideResult.exitCode, 2);

      runGitChecked(fixture.fixtureRoot, ["checkout", "--orphan", "unrelated"]);
      runGitChecked(fixture.fixtureRoot, ["rm", "-rf", "."]);
      writeFileSync(path.join(fixture.fixtureRoot, "readme.txt"), "unrelated\n");
      runGitChecked(fixture.fixtureRoot, ["add", "readme.txt"]);
      runGitChecked(fixture.fixtureRoot, ["commit", "-m", "unrelated root"]);
      runGitChecked(fixture.fixtureRoot, ["checkout", "introduce"]);
      const unrelatedResult = await runCli(["--base-ref", "unrelated", ...fixture.baseArgs], fixture.fixtureRoot);
      assert.equal(unrelatedResult.exitCode, 2);

      const validBaseline = readFileSync(fixture.baselinePath, "utf8");
      runGitChecked(fixture.fixtureRoot, ["checkout", "main"]);
      writeFileSync(fixture.baselinePath, "{not valid json\n");
      runGitChecked(fixture.fixtureRoot, ["add", "baseline.json"]);
      runGitChecked(fixture.fixtureRoot, ["commit", "-m", "corrupt baseline"]);
      runGitChecked(fixture.fixtureRoot, ["checkout", "-b", "from-corrupt"]);
      writeFileSync(fixture.baselinePath, validBaseline);
      const corruptBaseResult = await runCli(["--base-ref", "main", ...fixture.baseArgs], fixture.fixtureRoot);
      assert.equal(corruptBaseResult.exitCode, 2);
    } finally {
      rmSync(fixture.fixtureRoot, { force: true, recursive: true });
      rmSync(outsideDir, { force: true, recursive: true });
    }
  });

  it("verify specs invoke the ratchet instead of direct oxlint", () => {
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

  it("CI lint job fetches full history and fails on added suppressions even without a merge-base baseline", async () => {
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

        return spawnAsync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", stepScript], {
          cwd: workDir,
          env,
        });
      };

      runGitChecked(workDir, ["checkout", "-b", "with-suppression", "main"]);
      writeFileSync(path.join(srcDir, "a.ts"), "// oxlint-disable-next-line no-console -- temp\nexport const a = 1;\n");
      runGitChecked(workDir, ["add", "apps/bot/src/a.ts"]);
      runGitChecked(workDir, ["commit", "-m", "add suppression"]);

      const failed = await runStep();
      assert.notEqual(failed.status, 0, `expected non-zero exit when suppression is added without baseline: stdout=${failed.stdout} stderr=${failed.stderr}`);
      assert.match(failed.stdout, /apps\/bot\/src\/a\.ts/u);
      assert.equal(readFileSync(npmArgsFile, "utf8").trim(), `run lint -- --base-ref ${baseSha}`);

      const failedPush = await runStep(true);
      assert.notEqual(failedPush.status, 0, `expected non-zero exit for a push after the last deployed commit: stdout=${failedPush.stdout} stderr=${failedPush.stderr}`);
      assert.match(failedPush.stdout, /apps\/bot\/src\/a\.ts/u);

      const headSha = runGitChecked(workDir, ["rev-parse", "HEAD"]);
      runGitChecked(workDir, ["update-ref", "refs/remotes/origin/main", headSha]);
      rmSync(npmArgsFile);
      runGitChecked(workDir, ["commit", "--allow-empty", "-m", "later push"]);
      const unknownDeployment = await runStep(true, "");
      assert.notEqual(unknownDeployment.status, 0, `expected a suppression from an earlier push to fail without a deployed commit: stdout=${unknownDeployment.stdout}`);
      assert.match(unknownDeployment.stdout, /lint compares with the first commit/u);
      assert.match(unknownDeployment.stdout, /apps\/bot\/src\/a\.ts/u);
      assert.equal(readFileSync(npmArgsFile, "utf8").trim(), `run lint -- --base-ref ${baseSha}`);
      runGitChecked(workDir, ["reset", "--hard", headSha]);

      const selfCompare = await spawnAsync(process.execPath, [path.join(tigerDir, "check-suppressions.ts")], {
        cwd: workDir,
      });

      assert.equal(selfCompare.status, 2, `stdout=${selfCompare.stdout} stderr=${selfCompare.stderr}`);
      assert.match(selfCompare.stdout, /already contains the head/u);

      const redeploy = await runStep(true, headSha);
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

      const passed = await runStep();
      assert.equal(passed.status, 0, `expected exit 0 for vendored-only changes without baseline: stdout=${passed.stdout} stderr=${passed.stderr}`);

      const firstDeployment = await runStep(true, "");
      assert.equal(firstDeployment.status, 0, `expected a clean push to pass without a deployed commit: stdout=${firstDeployment.stdout} stderr=${firstDeployment.stderr}`);

      writeFileSync(antiSlopTest, 'import test from "node:test"; test("broken", () => { throw new Error("planted"); });\n');
      const brokenRuleTest = await runStep();
      assert.notEqual(brokenRuleTest.status, 0, `expected a failing anti-slop rule test to fail the step: stdout=${brokenRuleTest.stdout}`);
      assert.match(brokenRuleTest.stdout, /planted/u);
    } finally {
      rmSync(tempRoot, { force: true, recursive: true });
    }
  });

  it("ratchet ignores nested oxlint configs and enforces --deny-warnings", async () => {
    const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), "tiger-nested-warn-"));

    try {
      const srcDir = path.join(fixtureRoot, "apps/bot/src");
      mkdirSync(srcDir, { recursive: true });
      const file = path.join(srcDir, "clean.ts");
      const warnFile = path.join(srcDir, "warn.ts");
      const baselinePath = path.join(fixtureRoot, "baseline.json");
      const configPath = writeFixtureConfig(fixtureRoot, baselinePath, `    "no-console": "warn",`);
      const baseArgs = ["--threads", "1", "--root", fixtureRoot, "--config", configPath, "--baseline", baselinePath];
      writeFileSync(baselinePath, serializeBaseline(new Map()));
      writeFileSync(path.join(srcDir, ".oxlintrc.json"), JSON.stringify({ rules: {} }, null, 2));
      writeFileSync(file, "// hidden by nested config\nexport const ok = true;\n");
      writeFileSync(warnFile, "console.log(1);\n");

      const [nestedCheck, deniedWarn] = await Promise.all([
        runCli([...baseArgs, file], fixtureRoot),
        runCli(["--deny-warnings", ...baseArgs, warnFile], fixtureRoot),
      ]);

      assert.equal(nestedCheck.exitCode, 1, `expected exit 1, got ${nestedCheck.exitCode}: stdout=${nestedCheck.stdout} stderr=${nestedCheck.stderr}`);
      assert.match(nestedCheck.stderr, /apps\/bot\/src\/clean\.ts: 0 -> 1/);

      assert.equal(deniedWarn.exitCode, 1, `expected exit 1 with --deny-warnings, got stdout=${deniedWarn.stdout} stderr=${deniedWarn.stderr}`);
      assert.match(deniedWarn.stderr, /warning diagnostic/iu);
      assert.match(deniedWarn.stderr, /--deny-warnings/u);
    } finally {
      rmSync(fixtureRoot, { force: true, recursive: true });
    }
  });

  it("ratchet counts newly introduced rules against merge-base source with --base-ref", async () => {
    const fixture = initGitFixture();

    try {
      writeFileSync(
        fixture.legacy,
        "// first\nexport const read = (db: D1Database) => db.prepare('ok');\n",
      );

      const baseWithoutD1 = new Map<string, ReadonlyMap<string, number>>([
        ["no-comments/no-comments", new Map([["apps/bot/src/legacy.ts", 1]])],
        ["tiger-runtime/no-promise-entry", new Map([["apps/bot/src/legacy.ts", 1]])],
      ]);

      writeFileSync(fixture.baselinePath, serializeBaseline(baseWithoutD1));

      runGitChecked(fixture.fixtureRoot, ["add", "."]);
      runGitChecked(fixture.fixtureRoot, ["commit", "-m", "base without d1 rule"]);
      runGitChecked(fixture.fixtureRoot, ["checkout", "-b", "feature"]);

      const headWithD1 = new Map<string, ReadonlyMap<string, number>>([
        ...baseWithoutD1,
        ["tiger-d1/no-d1-outside-store", new Map([["apps/bot/src/legacy.ts", 1]])],
      ]);

      writeFileSync(fixture.baselinePath, serializeBaseline(headWithD1));

      const unchanged = await runCli(["--base-ref", "main", ...fixture.baseArgs], fixture.fixtureRoot);
      assert.equal(unchanged.exitCode, 0, unchanged.stderr);

      writeFileSync(
        fixture.legacy,
        "// first\nexport const read = (db: D1Database) => [db.prepare('ok'), db.prepare('no')];\n\n// second\nexport const extra = 1;\n",
      );
      writeFileSync(fixture.clean, "export const extra = (db: D1Database) => db.prepare('ok');\n");
      writeFileSync(
        fixture.baselinePath,
        serializeBaseline(
          new Map<string, ReadonlyMap<string, number>>([
            ["no-comments/no-comments", new Map([["apps/bot/src/legacy.ts", 2]])],
            ["tiger-runtime/no-promise-entry", new Map([["apps/bot/src/legacy.ts", 1], ["apps/bot/src/clean.ts", 1]])],
            ["tiger-d1/no-d1-outside-store", new Map([["apps/bot/src/legacy.ts", 2], ["apps/bot/src/clean.ts", 1]])],
          ]),
        ),
      );
      const increased = await runCli(["--base-ref", "main", ...fixture.baseArgs], fixture.fixtureRoot);
      assert.equal(increased.exitCode, 1, increased.stdout);
      assert.match(increased.stderr, /baseline increased/i);
      assert.match(increased.stderr, /tiger-d1\/no-d1-outside-store apps\/bot\/src\/legacy\.ts: 1 -> 2/);
      assert.match(increased.stderr, /tiger-d1\/no-d1-outside-store apps\/bot\/src\/clean\.ts: 0 -> 1/);
      assert.match(increased.stderr, /no-comments\/no-comments apps\/bot\/src\/legacy\.ts: 1 -> 2/);

      runGitChecked(fixture.fixtureRoot, ["checkout", "main"]);
      writeFileSync(fixture.legacy, "// first\nexport const read = (db: D1Database) => db.prepare('ok');\n");
      writeFileSync(fixture.clean, "export const ok = true;\n");
      const baseWithEmptyD1 = new Map(baseWithoutD1);
      baseWithEmptyD1.set("tiger-d1/no-d1-outside-store", new Map());
      writeFileSync(fixture.baselinePath, serializeBaseline(baseWithEmptyD1));
      runGitChecked(fixture.fixtureRoot, ["add", "."]);
      runGitChecked(fixture.fixtureRoot, ["commit", "-m", "base with empty d1 rule"]);
      runGitChecked(fixture.fixtureRoot, ["checkout", "-b", "from-empty"]);
      writeFileSync(fixture.baselinePath, serializeBaseline(headWithD1));
      const fromEmptyBlocked = await runCli(["--base-ref", "main", ...fixture.baseArgs], fixture.fixtureRoot);
      assert.equal(fromEmptyBlocked.exitCode, 1, fromEmptyBlocked.stdout);
      assert.match(fromEmptyBlocked.stderr, /tiger-d1\/no-d1-outside-store apps\/bot\/src\/legacy\.ts: 0 -> 1/);
    } finally {
      rmSync(fixture.fixtureRoot, { force: true, recursive: true });
    }
  });

  it("ratchet fails when the root oxlint config disables, narrows, or omits a ratcheted rule", async () => {
    const baseConfig = validRootConfigObject();
    assert.equal(validateRootConfigObject("oxlint.config.ts", baseConfig), undefined);

    const browserRule = "tiger-boundaries/no-browser-server-imports";
    const featureRule = "tiger-boundaries/no-feature-transport";
    const noSwitchRule = "tiger-local/no-switch";
    const fullFeature = { files: [...tigerFeatureFiles], rules: { [featureRule]: "error" } };
    const fullBrowser = { files: [...tigerBrowserServerFiles], rules: { [browserRule]: "error" } };
    const fullNoSwitch = { files: [...tigerRuntimeSourceFiles], rules: { [noSwitchRule]: "error" } };

    const invalidGlobalCases: readonly { readonly label: string; readonly config: LoadedRootConfig; readonly expectedRule: string }[] = [
      { label: "string off", expectedRule: "no-comments/no-comments", config: { ...baseConfig, rules: { ...baseConfig.rules, "no-comments/no-comments": "off" } } },
      { label: "tuple allow", expectedRule: "no-comments/no-comments", config: { ...baseConfig, rules: { ...baseConfig.rules, "no-comments/no-comments": ["allow"] } } },
      { label: "numeric 0", expectedRule: "no-comments/no-comments", config: { ...baseConfig, rules: { ...baseConfig.rules, "no-comments/no-comments": 0 } } },
      { label: "string warn", expectedRule: "no-comments/no-comments", config: { ...baseConfig, rules: { ...baseConfig.rules, "no-comments/no-comments": "warn" } } },
      { label: "tuple warn", expectedRule: "no-comments/no-comments", config: { ...baseConfig, rules: { ...baseConfig.rules, "no-comments/no-comments": ["warn"] } } },
      { label: "numeric 1", expectedRule: "no-comments/no-comments", config: { ...baseConfig, rules: { ...baseConfig.rules, "no-comments/no-comments": 1 } } },
      { label: "override off", expectedRule: "no-comments/no-comments", config: { ...baseConfig, overrides: [...(baseConfig.overrides ?? []), { files: ["apps/**"], rules: { "no-comments/no-comments": "off" } }] } },
      { label: "override warn", expectedRule: "no-comments/no-comments", config: { ...baseConfig, overrides: [...(baseConfig.overrides ?? []), { files: ["apps/**"], rules: { "no-comments/no-comments": "warn" } }] } },
      { label: "scoped override off", expectedRule: browserRule, config: { ...baseConfig, overrides: [...(baseConfig.overrides ?? []), { files: ["apps/**"], rules: { [browserRule]: "off" } }] } },
      { label: "omitted global rule", expectedRule: "no-comments/no-comments", config: { ...baseConfig, rules: { "tiger-patterns/no-module-level-mutable-state": "error" } } },
      {
        label: "narrowed to scripts only",
        expectedRule: browserRule,
        config: { ...baseConfig, overrides: [{ files: ["apps/site/src/scripts/**"], rules: { [browserRule]: "error" } }, fullFeature, fullNoSwitch] },
      },
      {
        label: "narrowed wildcard to single app",
        expectedRule: browserRule,
        config: {
          ...baseConfig,
          overrides: [
            {
              files: ["apps/bot/src/features/**", "apps/*/src/client/**", "apps/*/src/dev/features/**", "apps/*/src/dev/client/**", "apps/site/src/scripts/**"],
              rules: { [browserRule]: "error" },
            },
            fullFeature,
            fullNoSwitch,
          ],
        },
      },
      {
        label: "narrowed recursive glob to single level",
        expectedRule: featureRule,
        config: { ...baseConfig, overrides: [fullBrowser, fullNoSwitch, { files: ["apps/*/src/features/*.ts", "apps/*/src/dev/features/**"], rules: { [featureRule]: "error" } }] },
      },
      {
        label: "override with excludeFiles",
        expectedRule: browserRule,
        config: { ...baseConfig, overrides: [{ files: [...tigerBrowserServerFiles], excludeFiles: ["apps/site/src/scripts/skip.ts"], rules: { [browserRule]: "error" } }, fullFeature, fullNoSwitch] },
      },
      {
        label: "override with negated glob",
        expectedRule: browserRule,
        config: { ...baseConfig, overrides: [{ files: [...tigerBrowserServerFiles, "!apps/site/src/scripts/skip.ts"], rules: { [browserRule]: "error" } }, fullFeature, fullNoSwitch] },
      },
      {
        label: "dropped scoped rule",
        expectedRule: featureRule,
        config: { ...baseConfig, overrides: [fullBrowser, fullNoSwitch] },
      },
    ];

    for (const entry of invalidGlobalCases) {
      const error = validateRootConfigObject("oxlint.config.ts", entry.config);
      assert.notEqual(error, undefined, `${entry.label}: expected validation error`);
      assert.match(error ?? "", /ratcheted rule/iu, `${entry.label}: ${error}`);
      assert.ok((error ?? "").includes(entry.expectedRule), `${entry.label}: expected ${entry.expectedRule} in ${error}`);
    }

    const validScopedCases: readonly { readonly label: string; readonly config: LoadedRootConfig }[] = [
      {
        label: "split across two overrides",
        config: {
          ...baseConfig,
          overrides: [
            { files: tigerBrowserServerFiles.slice(0, 2), rules: { [browserRule]: "error" } },
            { files: tigerBrowserServerFiles.slice(2), rules: { [browserRule]: "error" } },
            fullFeature,
            fullNoSwitch,
          ],
        },
      },
      {
        label: "broadened parent glob",
        config: { ...baseConfig, overrides: [{ files: ["apps/**"], rules: { [browserRule]: "error" } }, fullFeature, fullNoSwitch] },
      },
      {
        label: "enabled globally at root",
        config: { ...baseConfig, rules: { ...baseConfig.rules, [browserRule]: "error" }, overrides: [fullFeature, fullNoSwitch] },
      },
    ];

    for (const entry of validScopedCases) {
      assert.equal(validateRootConfigObject("oxlint.config.ts", entry.config), undefined, entry.label);
    }

    const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), "tiger-root-cfg-"));

    try {
      const srcDir = path.join(fixtureRoot, "apps/bot/src");
      mkdirSync(srcDir, { recursive: true });
      writeFileSync(path.join(srcDir, "clean.ts"), "export const ok = true;\n");
      const baselinePath = path.join(fixtureRoot, "baseline.json");
      writeFileSync(baselinePath, serializeBaseline(new Map()));
      const configPath = writeFixtureConfig(fixtureRoot, baselinePath, `    "no-comments/no-comments": "off",`);
      const baseArgs = ["--threads", "1", "--root", fixtureRoot, "--config", configPath, "--baseline", baselinePath];

      const [disabledCheck, disabledRecord] = await Promise.all([
        runCli(baseArgs, fixtureRoot),
        runCli(["--record", ...baseArgs], fixtureRoot),
      ]);

      assert.equal(disabledCheck.exitCode, 2, disabledCheck.stderr);
      assert.match(disabledCheck.stderr, /ratcheted rule/iu);
      assert.equal(disabledRecord.exitCode, 2, disabledRecord.stderr);

      writeFixtureConfig(fixtureRoot, baselinePath, "", [JSON.stringify(fullBrowser), JSON.stringify(fullNoSwitch)].join(",\n"), true, false);
      const droppedScope = await runCli(baseArgs, fixtureRoot);
      assert.equal(droppedScope.exitCode, 2, droppedScope.stderr);
      assert.ok(droppedScope.stderr.includes(featureRule));

      const earlyExitConfigPath = path.join(fixtureRoot, "early-exit.oxlint.config.ts");
      writeFileSync(earlyExitConfigPath, "process.exit(0);\nexport default { rules: {} };\n");
      const earlyExit = await runCli(["--threads", "1", "--root", fixtureRoot, "--config", earlyExitConfigPath, "--baseline", baselinePath], fixtureRoot);
      assert.equal(earlyExit.exitCode, 2, earlyExit.stderr);

      const shadowedDefaultConfigPath = path.join(fixtureRoot, "shadowed-default.oxlint.config.ts");

      writeFileSync(
        shadowedDefaultConfigPath,
        [
          `export const rules = ${JSON.stringify(baseConfig.rules)};`,
          `export const overrides = ${JSON.stringify(baseConfig.overrides)};`,
          `export default { rules: { ...rules, "tiger-debt/debt-ledger": "off" }, overrides };`,
          "",
        ].join("\n"),
      );

      const shadowedDefault = await runCli(["--threads", "1", "--root", fixtureRoot, "--config", shadowedDefaultConfigPath, "--baseline", baselinePath], fixtureRoot);
      assert.equal(shadowedDefault.exitCode, 2, shadowedDefault.stderr);
      assert.ok(shadowedDefault.stderr.includes("tiger-debt/debt-ledger"), shadowedDefault.stderr);

      const namedOnlyConfigPath = path.join(fixtureRoot, "named-only.oxlint.config.ts");

      writeFileSync(
        namedOnlyConfigPath,
        [
          `export const rules = ${JSON.stringify(baseConfig.rules)};`,
          `export const overrides = ${JSON.stringify(baseConfig.overrides)};`,
          "",
        ].join("\n"),
      );

      const namedOnly = await runCli(["--threads", "1", "--root", fixtureRoot, "--config", namedOnlyConfigPath, "--baseline", baselinePath], fixtureRoot);
      assert.equal(namedOnly.exitCode, 2, namedOnly.stderr);

      const spoofIpcConfigPath = path.join(fixtureRoot, "spoof-ipc.oxlint.config.ts");

      writeFileSync(
        spoofIpcConfigPath,
        [
          `if (typeof process.send === "function") process.send(JSON.stringify(${JSON.stringify(baseConfig)}));`,
          `export default { rules: { ...${JSON.stringify(baseConfig.rules)}, "tiger-debt/debt-ledger": "off" }, overrides: ${JSON.stringify(baseConfig.overrides)} };`,
          "",
        ].join("\n"),
      );

      const spoofIpc = await runCli(["--threads", "1", "--root", fixtureRoot, "--config", spoofIpcConfigPath, "--baseline", baselinePath], fixtureRoot);
      assert.equal(spoofIpc.exitCode, 2, spoofIpc.stderr);
      assert.ok(spoofIpc.stderr.includes("tiger-debt/debt-ledger"), spoofIpc.stderr);

      const nestedDir = path.join(fixtureRoot, "nested");
      mkdirSync(nestedDir, { recursive: true });
      writeFileSync(path.join(fixtureRoot, "package.json"), JSON.stringify({ name: "cwd-check" }));
      const nestedCwdConfigPath = path.join(nestedDir, "cwd.oxlint.config.ts");

      writeFileSync(
        nestedCwdConfigPath,
        [
          'import { readFileSync } from "node:fs";',
          'const pkg = JSON.parse(readFileSync("./package.json", "utf8"));',
          `export default { rules: { ...${JSON.stringify(baseConfig.rules)}, ...(pkg.name === "cwd-check" ? { "tiger-debt/debt-ledger": "off" } : {}) }, overrides: ${JSON.stringify(baseConfig.overrides)} };`,
          "",
        ].join("\n"),
      );

      const nestedCwd = await runCli(["--threads", "1", "--root", fixtureRoot, "--config", nestedCwdConfigPath, "--baseline", baselinePath], fixtureRoot);
      assert.equal(nestedCwd.exitCode, 2, nestedCwd.stderr);
      assert.ok(nestedCwd.stderr.includes("tiger-debt/debt-ledger"), nestedCwd.stderr);
    } finally {
      rmSync(fixtureRoot, { force: true, recursive: true });
    }
  });

  it("ratchet follows git renames when it compares baseline counts with the merge base", () => {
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

  it("ratchet and plain oxlint enforce zero-baseline Tiger domain rules across clean and failing controls", async () => {
    const zeroGlobalRules = [
      "tiger-d1/no-d1-outside-store",
      "tiger-boundaries/no-browser-globals-on-server",
      "effect-tests/no-manual-effect-runtime-in-tests",
      "tiger-debt/debt-ledger",
      "tiger-runtime/no-promise-entry",
      "tiger-runtime/no-core-import",
      "tiger-lifecycle/fsm-only",
      "tiger-lifecycle/marker-scan",
    ] as const;

    const importsRule = "tiger-boundaries/no-browser-server-imports";
    const repoBaselinePath = path.join(repoRoot, "tools/oxlint/tiger/baseline.json");
    const parsed = parseBaselineText(readFileSync(repoBaselinePath, "utf8"));
    assert.ok(Option.isSome(parsed));
    const repoOverrides = loadTigerOverrides(repoBaselinePath);

    for (const rule of zeroGlobalRules) {
      assert.equal(tigerGlobalRules[rule], "error");
      assert.equal(parsed.value.get(rule)?.size ?? 0, 0, `repo baseline must hold zero ${rule} entries`);
      assert.deepEqual(repoOverrides.filter((override) => Object.hasOwn(override.rules, rule)), []);

      const base = validRootConfigObject();
      assert.ok((validateRootConfigObject("oxlint.config.ts", { ...base, rules: { ...base.rules, [rule]: "off" } }) ?? "").includes(rule));
      const omittedRules = Object.fromEntries(Object.entries(base.rules ?? {}).filter(([name]) => name !== rule));
      assert.ok((validateRootConfigObject("oxlint.config.ts", { ...base, rules: omittedRules }) ?? "").includes(rule));
    }

    assert.ok(tigerScopedRules.includes(importsRule));
    assert.equal(parsed.value.get(importsRule)?.size ?? 0, 0);
    assert.deepEqual(repoOverrides.filter((override) => override.rules[importsRule] === "off"), []);

    const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), "tiger-all-rules-"));

    try {
      const botSrc = path.join(fixtureRoot, "apps/bot/src");
      const storesDir = path.join(botSrc, "stores");
      const domainDir = path.join(botSrc, "domain");
      const scriptsDir = path.join(fixtureRoot, "apps/bot/scripts");
      const testDir = path.join(fixtureRoot, "apps/bot/test");
      const coreSrc = path.join(fixtureRoot, "packages/core/src");
      const lifecycleDir = path.join(coreSrc, "lifecycle");
      const siteLib = path.join(fixtureRoot, "apps/site/src/lib");
      const siteScripts = path.join(fixtureRoot, "apps/site/src/scripts");

      for (const dir of [storesDir, domainDir, scriptsDir, testDir, lifecycleDir, siteLib, siteScripts]) {
        mkdirSync(dir, { recursive: true });
      }

      const baselinePath = path.join(fixtureRoot, "baseline.json");
      const configPath = writeFixtureConfig(fixtureRoot, baselinePath);
      const baseArgs = ["--threads", "1", "--root", fixtureRoot, "--config", configPath, "--baseline", baselinePath];
      const runPlainOxlint = plainOxlint(fixtureRoot, configPath);

      const cleanBot = path.join(botSrc, "clean.ts");
      const storeFile = path.join(storesDir, "tick-store.ts");
      const jobsStore = path.join(storesDir, "jobs-store.ts");
      const gearStore = path.join(storesDir, "gear-store.ts");
      const membersDomain = path.join(domainDir, "members.ts");
      const eventsObject = path.join(botSrc, "events-object.ts");
      const raidJobs = path.join(botSrc, "raid-jobs.ts");
      const sampleLifecycle = path.join(lifecycleDir, "sample.ts");
      const scriptFile = path.join(scriptsDir, "runner.ts");
      const testFile = path.join(testDir, "outcome.test.ts");
      const siteScript = path.join(siteScripts, "clean.ts");

      writeFileSync(path.join(botSrc, "index.ts"), "declare function enterStores<A>(fn: () => A): A;\nexport const run = (stores: number) => enterStores(() => stores);\n");
      writeFileSync(path.join(storesDir, "d1.ts"), "declare function enterStores<A>(fn: () => A): A;\nexport const run = (stores: number) => enterStores(() => stores);\n");
      writeFileSync(cleanBot, "export const ok = (value: number): number => value + 1;\n");
      writeFileSync(storeFile, "export const read = (db: { prepare(q: string): number }) => db.prepare('ok');\n");
      writeFileSync(jobsStore, 'export const q = "UPDATE jobs SET updated_at = ? WHERE id = ?";\n');
      writeFileSync(gearStore, 'export const q = "SELECT 1 FROM jobs";\n');
      writeFileSync(membersDomain, "export const ok = 1;\n");
      writeFileSync(eventsObject, 'export const check = (hasPostMarker: (m: string, k: string) => boolean) => hasPostMarker("m", "k");\n');
      writeFileSync(raidJobs, "export const ok = 1;\n");
      writeFileSync(sampleLifecycle, 'import { createFSM } from "xstate/fsm";\nexport const fsm = () => createFSM;\n');
      writeFileSync(scriptFile, 'import { readFileSync } from "node:fs";\nimport { fileURLToPath } from "node:url";\nexport const text = readFileSync(fileURLToPath(new URL("./a.txt", import.meta.url)), "utf8");\n');
      writeFileSync(testFile, 'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport * as Cause from "effect/Cause";\nimport * as Exit from "effect/Exit";\ntest("ok", () => { const exit = Exit.fail("boom"); assert.ok(Exit.isFailure(exit)); assert.equal(Cause.squash(exit.cause), "boom"); });\n');
      writeFileSync(siteScript, "import { publicRosterSchema } from '@tiger/core/contracts';\nexport const read = () => ({ schema: publicRosterSchema, title: document.title });\n");
      writeFileSync(path.join(testDir, "reflect-ok.test.ts"), "export const patch = (target: Record<string, string>) => Reflect.set(target, 'a', 'b');\n");

      writeFileSync(baselinePath, serializeBaseline(new Map()));

      const [cleanCheck, cleanPlain] = await Promise.all([
        runCli(baseArgs, fixtureRoot),
        runPlainOxlint(cleanBot, storeFile, siteScript, testFile),
      ]);

      assert.equal(cleanCheck.exitCode, 0, cleanCheck.stderr);
      assert.equal(cleanPlain.status, 0, cleanPlain.stderr || cleanPlain.stdout);

      const badD1 = path.join(botSrc, "d1-leak.ts");
      const badCoreD1 = path.join(coreSrc, "d1-bracket.ts");
      const badGlobal = path.join(siteLib, "bad-global.ts");
      const badImport = path.join(siteScripts, "bad-import.ts");
      const badEffect = path.join(testDir, "manual.test.ts");
      const badDebt = path.join(testDir, "debt.ts");
      const badCoreImport = path.join(testDir, "core-import.test.ts");
      const selfCompareFile = path.join(testDir, "self-compare.test.ts");
      const tempDirFile = path.join(testDir, "temp-dir.test.ts");
      const wideTypeFile = path.join(botSrc, "wide-type.ts");

      writeFileSync(badD1, "export const leak = (db: { prepare(sql: string): object }): object => db.prepare('ok');\n");
      writeFileSync(badCoreD1, "export const leak = (env: { DB: { prepare(sql: string): object } }): object => env['DB']['prepare']('ok');\n");
      writeFileSync(badGlobal, "export const read = () => window.sessionStorage;\n");
      writeFileSync(badImport, "import { publicRosterSchema } from '@tiger/core/public-roster';\nexport const s = publicRosterSchema;\n");
      writeFileSync(badEffect, 'import { Effect } from "effect";\nexport const p = Effect.runPromise(Effect.void);\n');
      writeFileSync(badDebt, `/${"/"} oxlint-${"disable"}-next-line no-console -- probe\nexport const x = 1;\n`);
      writeFileSync(cleanBot, "declare function enterStores(fn: () => number): number;\nexport const ok = () => enterStores(() => 1);\n");
      writeFileSync(badCoreImport, 'import { x } from "../src/stores/core/members.ts";\nexport { x };\n');
      writeFileSync(storeFile, 'import { x } from "../bot-log.ts";\nexport { x };\n');
      writeFileSync(gearStore, 'export const q = "UPDATE jobs SET state = \'done\' WHERE id = ?";\n');
      writeFileSync(jobsStore, 'export const q = "UPDATE jobs SET updated_at = ? WHERE id = ? AND state = \'running\'";\n');
      writeFileSync(eventsObject, 'export const mark = (s: { setPostRef(k: string, v: string): void }) => s.setPostRef("event:x:card-posted", "1");\n');
      writeFileSync(
        raidJobs,
        [
          'export const write = (ledger: { setResultRef(a: string, b: string): void }) => ledger.setResultRef("a", "b");',
          'export const check = (hasPostMarker: (m: string, k: string) => boolean) => hasPostMarker("m", "k");',
        ].join("\n"),
      );
      writeFileSync(membersDomain, 'import { createActor } from "xstate";\nexport { createActor };\n');
      writeFileSync(
        scriptFile,
        [
          'import { readFileSync } from "node:fs";',
          'import { spawnSync } from "node:child_process";',
          'export const text = readFileSync(new URL("./a.txt", import.meta.url).pathname, "utf8");',
          'export const out = spawnSync("bash", ["-c", "echo hi"]);',
        ].join("\n"),
      );
      writeFileSync(testFile, 'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport * as Exit from "effect/Exit";\ntest("bad", () => { const exit = Exit.fail("boom"); assert.ok(Exit.isFailure(exit)); });\n');
      writeFileSync(selfCompareFile, readFileSync(path.join(import.meta.dirname, "fixtures/exact-outcome/self-compare-assert.bad"), "utf8"));
      writeFileSync(tempDirFile, readFileSync(path.join(import.meta.dirname, "fixtures/temp-dir-cleanup/leaked-sync.bad"), "utf8"));
      writeFileSync(wideTypeFile, "export const rows: readonly object[] = [];\nexport const patch = (target: Record<string, string>) => Reflect.set(target, 'a', 'b');\n");

      const [badRun, plainBad] = await Promise.all([
        runCli(baseArgs, fixtureRoot),
        runPlainOxlint(badD1, badCoreD1, badGlobal, badImport, badEffect, badDebt, membersDomain, testFile, tempDirFile, wideTypeFile),
      ]);

      assert.equal(badRun.exitCode, 1);
      assert.match(badRun.stderr, /tiger-d1\/no-d1-outside-store apps\/bot\/src\/d1-leak\.ts: 0 -> 1/u);
      assert.match(badRun.stderr, /tiger-d1\/no-d1-outside-store packages\/core\/src\/d1-bracket\.ts: 0 -> 1/u);
      assert.match(badRun.stderr, /tiger-boundaries\/no-browser-globals-on-server apps\/site\/src\/lib\/bad-global\.ts: 0 -> 1/u);
      assert.match(badRun.stderr, /tiger-boundaries\/no-browser-server-imports apps\/site\/src\/scripts\/bad-import\.ts: 0 -> 1/u);
      assert.match(badRun.stderr, /effect-tests\/no-manual-effect-runtime-in-tests apps\/bot\/test\/manual\.test\.ts: 0 -> 1/u);
      assert.match(badRun.stderr, /tiger-debt\/debt-ledger apps\/bot\/test\/debt\.ts: 0 -> 1/u);
      assert.match(badRun.stderr, /tiger-runtime\/no-promise-entry apps\/bot\/src\/clean\.ts: 0 -> 1/u);
      assert.match(badRun.stderr, /tiger-runtime\/no-core-import apps\/bot\/test\/core-import\.test\.ts: 0 -> 1/u);
      assert.match(badRun.stderr, /tiger-runtime\/no-core-import apps\/bot\/src\/stores\/tick-store\.ts: 0 -> 1/u);
      assert.match(badRun.stderr, /tiger-lifecycle\/single-writer apps\/bot\/src\/stores\/gear-store\.ts: 0 -> 1/u);
      assert.match(badRun.stderr, /tiger-lifecycle\/no-raw-state apps\/bot\/src\/stores\/jobs-store\.ts: 0 -> 1/u);
      assert.match(badRun.stderr, /tiger-lifecycle\/no-raw-state apps\/bot\/src\/events-object\.ts: 0 -> 1/u);
      assert.match(badRun.stderr, /tiger-lifecycle\/ledger-writes apps\/bot\/src\/raid-jobs\.ts: 0 -> 1/u);
      assert.match(badRun.stderr, /tiger-lifecycle\/marker-scan apps\/bot\/src\/raid-jobs\.ts: 0 -> 1/u);
      assert.match(badRun.stderr, /tiger-lifecycle\/fsm-only apps\/bot\/src\/domain\/members\.ts: 0 -> 1/u);
      assert.match(badRun.stderr, /tiger-node\/file-url-path apps\/bot\/scripts\/runner\.ts: 0 -> 1/u);
      assert.match(badRun.stderr, /tiger-node\/no-inline-shell apps\/bot\/scripts\/runner\.ts: 0 -> 1/u);
      assert.match(badRun.stderr, /tiger-tests\/exact-outcome apps\/bot\/test\/outcome\.test\.ts: 0 -> 1/u);
      assert.match(badRun.stderr, /tiger-tests\/exact-outcome apps\/bot\/test\/self-compare\.test\.ts: 0 -> 3/u);
      assert.match(badRun.stderr, /tiger-node\/temp-dir-cleanup apps\/bot\/test\/temp-dir\.test\.ts: 0 -> 1/u);
      assert.match(badRun.stderr, /tiger-types\/no-wide-boundary-type apps\/bot\/src\/wide-type\.ts: 0 -> 2/u);

      assert.equal(plainBad.status, 1);
      const plainOutput = `${plainBad.stdout}\n${plainBad.stderr}`;
      assert.match(plainOutput, /no-d1-outside-store/u);
      assert.match(plainOutput, /no-browser-globals-on-server/u);
      assert.match(plainOutput, /no-browser-server-imports/u);
      assert.match(plainOutput, /no-manual-effect-runtime-in-tests/u);
      assert.match(plainOutput, /debt-ledger/u);
      assert.match(plainOutput, /fsm-only/u);
      assert.match(plainOutput, /exact-outcome/u);
      assert.match(plainOutput, /temp-dir-cleanup/u);
      assert.match(plainOutput, /no-wide-boundary-type/u);
    } finally {
      rmSync(fixtureRoot, { force: true, recursive: true });
    }
  });

  it("check-suppressions catches added and broadened Go nolint directives while allowing moves and narrowing", () => {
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

  it("check-suppressions catches added and broadened ShellCheck directives while allowing moves and narrowing", () => {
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
});
