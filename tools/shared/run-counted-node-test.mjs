import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export default async function* countNodeTestEvents(source) {
  let passed = 0;
  let skipped = 0;
  let todo = 0;
  let sawSummary = false;

  for await (const event of source) {
    if (event.type === "test:summary") {
      sawSummary = true;
      continue;
    }

    if (event.type !== "test:pass") continue;
    const data = event.data;

    if (data.details?.type !== "test") continue;

    if (!data.entryFile && data.file !== undefined && path.resolve(data.name) === path.resolve(data.file)) continue;

    if (data.todo !== undefined && data.todo !== false) todo += 1;
    else if (data.skip !== undefined && data.skip !== false) skipped += 1;
    else passed += 1;
  }

  yield JSON.stringify({ passed, skipped, todo, sawSummary });
}

function runFilteredTests(args) {
  const workDir = mkdtempSync(path.join(tmpdir(), "counted-node-test-"));
  const countPath = path.join(workDir, "count.json");

  try {
    const run = spawnSync(
      process.execPath,
      [
        "--test",
        "--test-reporter=spec",
        "--test-reporter-destination=stdout",
        `--test-reporter=${import.meta.url}`,
        `--test-reporter-destination=${countPath}`,
        ...args,
      ],
      { stdio: "inherit" },
    );

    if (run.error) throw run.error;

    if (run.status !== 0) return run.status ?? 1;

    if (!existsSync(countPath)) {
      process.stderr.write("Counted node --test run did not produce a test summary.\n");

      return 1;
    }

    const summary = JSON.parse(readFileSync(countPath, "utf8"));

    if (!summary.sawSummary || summary.passed < 1) {
      process.stderr.write(
        `Counted node --test matched zero passing tests (passed=${summary.passed}, skipped=${summary.skipped}, todo=${summary.todo}).\n`,
      );

      return 1;
    }

    return 0;
  } finally {
    rmSync(workDir, { force: true, recursive: true });
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cliArgs = process.argv.slice(2);

  if (cliArgs.length === 0) {
    process.stderr.write("usage: run-counted-node-test.mjs <node --test args...>\n");
    process.exitCode = 2;
  } else {
    process.exitCode = runFilteredTests(cliArgs);
  }
}
