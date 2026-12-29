import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  formatUpgradeCanaryReport,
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

test("inventory contract verifies all 14 upgrade seams reference existing files", () => {
  assert.equal(UPGRADE_SEAMS.length, 14);

  const ids = new Set<string>();

  for (const seam of UPGRADE_SEAMS) {
    assert.equal(ids.has(seam.id), false, `duplicate seam id: ${seam.id}`);
    ids.add(seam.id);
    assert.ok(seam.steps.length > 0, `seam ${seam.id} must define at least one step`);
    assert.ok(seam.requiredPaths.length > 0, `seam ${seam.id} must list requiredPaths`);

    for (const relPath of seam.requiredPaths) {
      assert.equal(
        existsSync(join(REPO_ROOT, relPath)),
        true,
        `seam ${seam.id} references missing path ${relPath}`,
      );
    }
  }
});
