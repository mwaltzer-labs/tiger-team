import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkAgentToolAccessFreshness,
  checkZeroDebtBaseline,
  DEFAULT_GARDEN_CHECKS,
  formatGardenReport,
  runCli,
  runCommandCheck,
  runGardenChecks,
} from "./garden-check.ts";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));

const HAS_NODE_MODULES = existsSync(join(REPO_ROOT, "node_modules"));

async function withTempDir(run: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "tiger-garden-check-"));

  try {
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function writeBaseline(dir: string, content: string): void {
  const baselineDir = join(dir, "tools/oxlint/tiger");

  mkdirSync(baselineDir, { recursive: true });
  writeFileSync(join(baselineDir, "baseline.json"), content, "utf8");
}

test("checkZeroDebtBaseline passes when every rule has empty entries or zero counts", async () => {
  await withTempDir((dir) => {
    writeBaseline(
      dir,
      JSON.stringify({
        version: 1,
        rules: {
          "no-comments/no-comments": {},
          "tiger-d1/no-d1-outside-store": { "apps/bot/src/example.ts": 0 },
        },
      }),
    );

    const outcome = checkZeroDebtBaseline(dir);

    assert.equal(outcome.ok, true, outcome.detail);
    assert.match(outcome.detail, /2 rules at 0/u);
  });
});

test("checkZeroDebtBaseline fails when any rule carries a non-zero count", async () => {
  await withTempDir((dir) => {
    writeBaseline(
      dir,
      JSON.stringify({
        version: 1,
        rules: {
          "no-comments/no-comments": {},
          "tiger-d1/no-d1-outside-store": { "apps/bot/src/leak.ts": 2 },
        },
      }),
    );

    const outcome = checkZeroDebtBaseline(dir);

    assert.equal(outcome.ok, false);
    assert.match(outcome.detail, /tiger-d1\/no-d1-outside-store -> apps\/bot\/src\/leak\.ts: 2/u);
    assert.match(outcome.detail, /Fix:/u);
  });
});

test("checkZeroDebtBaseline fails on malformed JSON or missing baseline file", async () => {
  await withTempDir((dir) => {
    const missing = checkZeroDebtBaseline(dir);

    assert.equal(missing.ok, false);
    assert.match(missing.detail, /Missing lint baseline/u);

    writeBaseline(dir, "{not valid json");
    const invalid = checkZeroDebtBaseline(dir);

    assert.equal(invalid.ok, false);
    assert.match(invalid.detail, /Invalid JSON/u);
  });
});

test("checkAgentToolAccessFreshness passes when byte-identical and fails on drift", async () => {
  await withTempDir(async (dir) => {
    const docsDir = join(dir, "docs");

    mkdirSync(docsDir, { recursive: true });
    writeFileSync(join(docsDir, "agent-tool-access.md"), "# Table\n| a | b |\n", "utf8");

    const clean = await checkAgentToolAccessFreshness(dir, Buffer.from("# Table\n| a | b |\n", "utf8"));

    assert.equal(clean.ok, true, clean.detail);

    const stale = await checkAgentToolAccessFreshness(dir, Buffer.from("# Table\n| a | c |\n", "utf8"));

    assert.equal(stale.ok, false);
    assert.match(stale.detail, /out of date/u);
    assert.match(stale.detail, /Fix:/u);
  });
});

test("runGardenChecks runs every check and reports clear per-check status when a check fails", async () => {
  const report = await runGardenChecks(REPO_ROOT, [
    { id: "alpha", run: () => ({ ok: true, detail: "alpha clean" }) },
    { id: "beta", run: () => ({ ok: false, detail: "beta drifted" }) },
    { id: "gamma", run: () => ({ ok: true, detail: "gamma clean" }) },
  ]);

  assert.equal(report.ok, false);
  assert.deepEqual(
    report.results.map((item) => ({ id: item.id, ok: item.ok })),
    [
      { id: "alpha", ok: true },
      { id: "beta", ok: false },
      { id: "gamma", ok: true },
    ],
  );

  const formatted = formatGardenReport(report);

  assert.match(formatted, /\[PASS\] alpha/u);
  assert.match(formatted, /\[FAIL\] beta/u);
  assert.match(formatted, /beta drifted/u);
  assert.match(formatted, /\[PASS\] gamma/u);
  assert.match(formatted, /1\/3 checks failed/u);
});

test("runGardenChecks executes independent checks concurrently while preserving report order", async () => {
  let releaseFirst: (() => void) | undefined;
  let secondStarted = false;

  const firstCanFinish = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  const report = await runGardenChecks(REPO_ROOT, [
    {
      id: "first",
      run: async () => {
        const raced = await Promise.race([
          firstCanFinish.then(() => "concurrent"),
          new Promise<string>((resolve) => {
            setTimeout(() => resolve("timed-out"), 1_000);
          }),
        ]);

        return raced === "concurrent"
          ? { ok: true, detail: "unblocked by second check" }
          : { ok: false, detail: "checks executed sequentially instead of concurrently" };
      },
    },
    {
      id: "second",
      run: () => {
        secondStarted = true;
        releaseFirst?.();

        return { ok: true, detail: "signaled first check" };
      },
    },
  ]);

  assert.equal(secondStarted, true);
  assert.equal(report.ok, true, formatGardenReport(report));
  assert.deepEqual(
    report.results.map((item) => item.id),
    ["first", "second"],
  );
});

test("runCommandCheck reports passing and failing child commands cleanly without aborting siblings", async () => {
  await withTempDir(async (dir) => {
    const missingBinary = join(dir, "definitely-missing-command");

    const report = await runGardenChecks(dir, [
      {
        id: "passing-cmd",
        run: (root) => runCommandCheck(root, process.execPath, ["-e", "console.log('line-1'); console.log('child-ok')"]),
      },
      {
        id: "failing-cmd",
        run: (root) => runCommandCheck(root, process.execPath, ["-e", "console.error('bad-twin-failure'); process.exit(1)"]),
      },
      {
        id: "missing-bin",
        run: (root) => runCommandCheck(root, missingBinary, ["--version"]),
      },
    ]);

    assert.equal(report.ok, false);
    assert.deepEqual(
      report.results.map((item) => ({ id: item.id, ok: item.ok })),
      [
        { id: "passing-cmd", ok: true },
        { id: "failing-cmd", ok: false },
        { id: "missing-bin", ok: false },
      ],
    );
    assert.equal(report.results[0]?.detail, "child-ok");
    assert.match(report.results[1]?.detail ?? "", /bad-twin-failure/u);
    assert.match(report.results[2]?.detail ?? "", /failed to start:/u);

    const exitCode = await runCli(dir, [
      { id: "bad-twin", run: (root) => runCommandCheck(root, process.execPath, ["-e", "process.exit(1)"]) },
    ]);

    assert.equal(exitCode, 1);
  });
});

test("DEFAULT_GARDEN_CHECKS includes all seven structural hygiene audits", () => {
  assert.deepEqual(
    DEFAULT_GARDEN_CHECKS.map((item) => item.id),
    [
      "check:docs",
      "check:resolved",
      "infra-contract",
      "architecture",
      "baseline-zero-debt",
      "agent-tool-access-freshness",
      "public-hygiene",
    ],
  );
});

test("live repository baseline is zero-debt and docs/garden.md references maintenance workflow", () => {
  const baseline = checkZeroDebtBaseline(REPO_ROOT);

  assert.equal(baseline.ok, true, baseline.detail);

  const playbook = readFileSync(join(REPO_ROOT, "docs/garden.md"), "utf8");

  assert.match(playbook, /npm run garden:check/u);
  assert.match(playbook, /\.github\/workflows\/maintenance\.yml/u);
});

test("garden:check passes on the live repository", { skip: !HAS_NODE_MODULES }, () => {
  const run = spawnSync(process.execPath, [join(REPO_ROOT, "scripts/garden-check.ts")], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });

  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /garden:check ok \(7\/7 checks passed/u);
});
