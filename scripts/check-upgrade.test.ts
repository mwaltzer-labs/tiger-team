import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  formatUpgradeCanaryReport,
  runSeamCommand,
  runUpgradeCanary,
  UPGRADE_SEAMS,
  type UpgradeSeamSpec,
} from "./check-upgrade.ts";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));

test("good twin passes when all seams exit 0 and preserves input ordering despite LPT scheduling", async () => {
  const seams: readonly UpgradeSeamSpec[] = [
    {
      id: "fast-first",
      description: "Fast synthetic seam listed first",
      steps: [{ command: "node", args: ["-e", "process.stdout.write('fast-ok')"] }],
      requiredPaths: [],
      estimatedMs: 50,
    },
    {
      id: "slow-second",
      description: "Slow synthetic seam scheduled first by LPT",
      steps: [{ command: "node", args: ["-e", "process.stdout.write('slow-ok')"] }],
      requiredPaths: [],
      estimatedMs: 5_000,
    },
    {
      id: "multi-step-third",
      description: "Two-step synthetic seam",
      steps: [
        { command: "node", args: ["-e", "process.stdout.write('step-1')"] },
        { command: "node", args: ["-e", "process.stdout.write('step-2')"] },
      ],
      requiredPaths: [],
      estimatedMs: 500,
    },
  ];

  const report = await runUpgradeCanary({ root: REPO_ROOT, seams, concurrency: 2 });

  assert.equal(report.ok, true);
  assert.equal(report.concurrency, 2);
  assert.deepEqual(
    report.results.map((item) => item.id),
    ["fast-first", "slow-second", "multi-step-third"],
  );

  for (const item of report.results) {
    assert.equal(item.ok, true);
    assert.equal(item.exitCode, 0);
  }

  const formatted = formatUpgradeCanaryReport(report);

  assert.match(formatted, /\[PASS\] fast-first/u);
  assert.match(formatted, /check:upgrade ok \(3\/3 seams passed/u);
});

test("failing-seam bad twin exits 1, includes diagnostic tail, and completes sibling seams", async () => {
  const seams: readonly UpgradeSeamSpec[] = [
    {
      id: "sibling-before",
      description: "Passing sibling before failure",
      steps: [{ command: "node", args: ["-e", "process.exit(0)"] }],
      requiredPaths: [],
      estimatedMs: 100,
    },
    {
      id: "failing-seam",
      description: "Failing synthetic seam",
      steps: [{ command: "node", args: ["-e", "console.error('seam-regression-sentinel'); process.exit(1)"] }],
      requiredPaths: [],
      estimatedMs: 2_000,
    },
    {
      id: "sibling-after",
      description: "Passing sibling after failure",
      steps: [{ command: "node", args: ["-e", "process.exit(0)"] }],
      requiredPaths: [],
      estimatedMs: 50,
    },
  ];

  const report = await runUpgradeCanary({ root: REPO_ROOT, seams, concurrency: 2 });

  assert.equal(report.ok, false);
  assert.equal(report.results.length, 3);
  assert.equal(report.results[0]?.ok, true);
  assert.equal(report.results[0]?.exitCode, 0);
  assert.equal(report.results[1]?.ok, false);
  assert.equal(report.results[1]?.exitCode, 1);
  assert.match(report.results[1]?.output ?? "", /seam-regression-sentinel/u);
  assert.equal(report.results[2]?.ok, true);
  assert.equal(report.results[2]?.exitCode, 0);

  const formatted = formatUpgradeCanaryReport(report);

  assert.match(formatted, /\[FAIL\] failing-seam/u);
  assert.match(formatted, /seam-regression-sentinel/u);
  assert.match(formatted, /check:upgrade failed \(2\/3 seams passed/u);
});

test("timeout bad twin terminates hung seam with exit code 124 promptly", async () => {
  const seams: readonly UpgradeSeamSpec[] = [
    {
      id: "hung-seam",
      description: "Seam that never exits",
      steps: [{ command: "node", args: ["-e", "setInterval(() => {}, 1000)"] }],
      requiredPaths: [],
      estimatedMs: 1_000,
    },
  ];

  const started = performance.now();
  const report = await runUpgradeCanary({ root: REPO_ROOT, seams, concurrency: 1, timeoutMs: 150 });
  const elapsedMs = performance.now() - started;

  assert.equal(report.ok, false);
  assert.equal(report.results[0]?.ok, false);
  assert.equal(report.results[0]?.exitCode, 124);
  assert.ok(elapsedMs < 2_000, `expected timeout to settle in <2000ms, got ${Math.round(elapsedMs)}ms`);
});

test("timeout bad twin kills SIGTERM-ignoring descendants with independent stdio before resolving", async () => {
  const workDir = mkdtempSync(join(os.tmpdir(), "check-upgrade-descendant-"));
  const pidFile = join(workDir, "descendant.pid");
  let descendantPid: number | null = null;

  const isPidAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);

      return true;
    } catch {
      return false;
    }
  };

  try {
    const descendantCode = [
      'const fs = require("node:fs");',
      'process.on("SIGTERM", () => {});',
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      "setInterval(() => {}, 1000);",
    ].join(" ");

    const parentScript = [
      'const { spawn } = require("node:child_process");',
      `spawn(process.execPath, ["-e", ${JSON.stringify(descendantCode)}], { stdio: "ignore" });`,
      "setInterval(() => {}, 1000);",
    ].join(" ");

    const seam: UpgradeSeamSpec = {
      id: "sigterm-ignoring-descendant",
      description: "Parent exits on SIGTERM while descendant ignores SIGTERM with stdio ignore",
      steps: [{ command: "node", args: ["-e", parentScript] }],
      requiredPaths: [],
      estimatedMs: 1_000,
    };

    const result = await runSeamCommand(REPO_ROOT, seam, 400);

    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 124);
    assert.equal(existsSync(pidFile), true, "expected descendant pid file to be written before timeout");

    descendantPid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
    assert.equal(Number.isInteger(descendantPid) && descendantPid > 0, true);
    assert.equal(
      isPidAlive(descendantPid),
      false,
      `descendant pid ${descendantPid} was still alive after runSeamCommand resolved with exit 124`,
    );
  } finally {
    if (descendantPid !== null && isPidAlive(descendantPid)) {
      try {
        process.kill(descendantPid, "SIGKILL");
      } catch {
        descendantPid = null;
      }
    }

    rmSync(workDir, { recursive: true, force: true });
  }
});

test("tla-lifecycle seam uses counted node test runner and fails closed on non-matching pattern", async () => {
  const tlaSeam = UPGRADE_SEAMS.find((seam) => seam.id === "tla-lifecycle");

  assert.notEqual(tlaSeam, undefined);
  assert.equal(tlaSeam?.steps[0]?.command, "node");
  assert.equal(tlaSeam?.steps[0]?.args[0], ".github/scripts/run-counted-node-test.mjs");

  const workDir = mkdtempSync(join(os.tmpdir(), "check-upgrade-counted-"));

  try {
    const sampleTest = join(workDir, "sample.test.mjs");

    writeFileSync(sampleTest, 'import { test } from "node:test";\ntest("existing case", () => {});\n');

    const zeroMatch: UpgradeSeamSpec = {
      id: "zero-match-counted",
      description: "Non-matching test-name-pattern must fail closed",
      steps: [
        {
          command: "node",
          args: [".github/scripts/run-counted-node-test.mjs", "--test-name-pattern=does_not_exist", sampleTest],
        },
      ],
      requiredPaths: [],
      estimatedMs: 500,
    };

    const result = await runSeamCommand(REPO_ROOT, zeroMatch, 10_000);

    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 1);
    assert.match(result.output, /matched zero passing tests/u);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("inventory contract verifies all 14 upgrade seams reference only existing repo-tracked paths", () => {
  assert.equal(UPGRADE_SEAMS.length, 14);

  const ids = new Set<string>();

  for (const seam of UPGRADE_SEAMS) {
    assert.equal(ids.has(seam.id), false, `duplicate seam id: ${seam.id}`);
    ids.add(seam.id);
    assert.ok(seam.steps.length > 0, `seam ${seam.id} must define at least one step`);
    assert.ok(seam.requiredPaths.length > 0, `seam ${seam.id} must list requiredPaths`);

    for (const relPath of seam.requiredPaths) {
      assert.equal(
        relPath.startsWith("node_modules/") || relPath.includes("/node_modules/"),
        false,
        `seam ${seam.id} requiredPath must not depend on node_modules: ${relPath}`,
      );
      assert.equal(
        existsSync(join(REPO_ROOT, relPath)),
        true,
        `seam ${seam.id} references missing path ${relPath}`,
      );
    }
  }
});
