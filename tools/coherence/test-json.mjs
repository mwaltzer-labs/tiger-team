import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const [outPath, filter, ...rest] = process.argv.slice(2);

if (outPath === undefined || filter === undefined) {
  process.stderr.write("usage: test-json.mjs <out> <filter> --node <files...> --effect <files...>\n");
  process.exit(2);
}

const nodeFiles = [];

const effectFiles = [];

let target = null;

for (const arg of rest) {
  if (arg === "--node") {
    target = nodeFiles;
    continue;
  }

  if (arg === "--effect") {
    target = effectFiles;
    continue;
  }

  if (target === null) {
    process.stderr.write(`unexpected argument before --node or --effect: ${arg}\n`);
    process.exit(2);
  }

  target.push(arg);
}

const repoRoot = path.resolve(import.meta.dirname, "../..");

if (nodeFiles.length === 0 && effectFiles.length === 0) {
  process.stderr.write("no test files provided to test-json.mjs\n");
  process.exit(2);
}

for (const [kind, files, cwd] of [["node", nodeFiles, process.cwd()], ["effect", effectFiles, repoRoot]]) {
  for (const file of files) {
    if (!existsSync(path.resolve(cwd, file))) {
      process.stderr.write(`missing ${kind} test file: ${file}\n`);
      process.exit(1);
    }
  }
}

const reporter = path.join(repoRoot, "tools/coherence/node_modules/@posthog/coherence/dist/enforcement/node-test-reporter.js");

const vitestBin = path.join(repoRoot, "node_modules/vitest/vitest.mjs");

const vitestConfig = path.join(repoRoot, "tools/vitest.effect.config.ts");

const workDir = mkdtempSync(path.join(tmpdir(), "coherence-test-json-"));

try {
  const testResults = [];
  let status = 0;

  function collect(output, args, cwd) {
    const run = spawnSync(process.execPath, args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

    if (run.stderr) process.stderr.write(run.stderr);

    if (run.error) throw run.error;

    if (run.status !== 0 && status === 0) status = run.status ?? 1;

    if (existsSync(output)) {
      const parsed = JSON.parse(readFileSync(output, "utf8"));

      if (Array.isArray(parsed.testResults)) testResults.push(...parsed.testResults);
    }
  }

  if (nodeFiles.length > 0) {
    const nodeOut = path.join(workDir, "node.json");
    collect(nodeOut, [
      "--test",
      `--test-reporter=${reporter}`,
      `--test-reporter-destination=${nodeOut}`,
      `--test-name-pattern=${filter}`,
      ...nodeFiles,
    ], process.cwd());
  }

  if (effectFiles.length > 0) {
    const effectOut = path.join(workDir, "effect.json");
    collect(effectOut, [
      vitestBin,
      "run",
      "--config",
      vitestConfig,
      "--reporter=json",
      `--outputFile=${effectOut}`,
      `--testNamePattern=${filter}`,
      ...effectFiles,
    ], repoRoot);
  }

  writeFileSync(outPath, `${JSON.stringify({ testResults }, null, 2)}\n`);
  process.exitCode = status;
} finally {
  rmSync(workDir, { force: true, recursive: true });
}
