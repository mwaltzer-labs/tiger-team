#!/usr/bin/env sh
# Run the Coherence rules for guild actions and Quartermaster reports. The check fails when
# a rule in rules.txt is missing, extra, repeated, failed, skipped or not run, so an empty run cannot pass.
set -eu
cd "$(dirname "$0")/../.."

cli=tools/coherence/node_modules/@posthog/coherence/dist/cli.js
if [ ! -f "$cli" ]; then
    echo "Run npm run setup" >&2
    exit 1
fi

export COHERENCE_TELEMETRY=0 COHERENCE_NO_UPDATE_CHECK=1 COHERENCE_NO_WARM_UP=1 DO_NOT_TRACK=1
report=$(mktemp)
COHERENCE_LUA_CACHE=$(mktemp -d)
export COHERENCE_LUA_CACHE
trap 'rm -rf "$report" "$COHERENCE_LUA_CACHE"' EXIT

if [ "${1:-}" = "--helpers" ]; then
    shift
    if [ "$#" -ne 0 ]; then
        echo "usage: sh tools/coherence/check.sh [--helpers | --projects <project>...]" >&2
        exit 2
    fi
    node --test tools/coherence/related.test.mjs tools/coherence/verdicts.test.mjs tools/coherence/perf.test.mjs
    exit 0
fi

if [ "${1:-}" = "--projects" ]; then
    shift
    if [ "$#" -eq 0 ]; then
        echo "usage: sh tools/coherence/check.sh [--helpers | --projects <project>...]" >&2
        exit 2
    fi
    validated_projects=$(node --input-type=module -e '
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
const repoRoot = process.cwd();
const parsed = JSON.parse(readFileSync(path.join(repoRoot, "coherence.config.json"), "utf8"));
const registered = new Set(
  Array.isArray(parsed.projects)
    ? parsed.projects.map(entry => path.posix.normalize(String(entry)).replace(/\/$/u, ""))
    : [],
);
const resolved = [];
const seen = new Set();
for (const raw of process.argv.slice(1)) {
  if (!raw) {
    console.error("Unknown Coherence project: (empty)");
    process.exit(2);
  }
  const rel = path.relative(repoRoot, path.resolve(repoRoot, raw)).split(path.sep).join("/");
  const normalized = path.posix.normalize(rel).replace(/\/$/u, "");
  const full = path.join(repoRoot, normalized);
  if (!registered.has(normalized) || !existsSync(full) || !statSync(full).isDirectory()) {
    console.error(`Unknown Coherence project: ${raw} (not registered in coherence.config.json)`);
    process.exit(2);
  }
  if (!seen.has(normalized)) {
    seen.add(normalized);
    resolved.push(normalized);
  }
}
process.stdout.write(`${resolved.join("\n")}\n`);
' "$@")
    set --
    while IFS= read -r project; do
        [ -n "$project" ] || continue
        set -- "$@" "$project"
    done <<EOF
$validated_projects
EOF
    abs_cli="$PWD/$cli"
    status=0
    projects_dir=$(mktemp -d)
    trap 'rm -rf "$report" "$COHERENCE_LUA_CACHE" "$projects_dir"' EXIT
    node --input-type=module -e '
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";

const [absCli, projectsDir, ...selected] = process.argv.slice(1);
const concurrency = Math.min(4, selected.length);

function runChild(cwd, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", chunk => stdout.push(chunk));
    child.stderr.on("data", chunk => stderr.push(chunk));
    child.on("error", error => resolve({ status: 1, stdout: Buffer.alloc(0), stderr: Buffer.from(error.message + "\n") }));
    child.on("close", code => resolve({ status: code ?? 1, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) }));
  });
}

const outcomes = new Array(selected.length);
let nextIndex = 0;

async function worker() {
  while (nextIndex < selected.length) {
    const idx = nextIndex;
    nextIndex += 1;
    const project = selected[idx];
    const spec = await runChild(project, [absCli, "spec", "--check"]);
    const run = await runChild(project, [absCli, "run", "--no-server", "--fail-on-not-run", "--json"]);
    writeFileSync(path.join(projectsDir, `${idx + 1}.json`), run.stdout);
    outcomes[idx] = { spec, run };
  }
}

await Promise.all(Array.from({ length: concurrency }, worker));

let firstFailure = 0;
for (const item of outcomes) {
  if (item.spec.stdout.length > 0) process.stdout.write(item.spec.stdout);
  if (item.spec.stderr.length > 0) process.stderr.write(item.spec.stderr);
  if (item.run.stderr.length > 0) process.stderr.write(item.run.stderr);
  if (firstFailure === 0 && item.spec.status !== 0) firstFailure = item.spec.status;
  if (firstFailure === 0 && item.run.status !== 0) firstFailure = item.run.status;
}
process.exitCode = firstFailure;
' "$abs_cli" "$projects_dir" "$@" || {
        rc=$?
        if [ "$status" = 0 ]; then status=$rc; fi
    }
    node --input-type=module -e '
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { problems } from "./tools/coherence/verdicts.mjs";
const [projectsDir, reportPath, rulesPath, ...selected] = process.argv.slice(1);
const selectedSet = new Set(selected);
const report = [];
for (let i = 0; i < selected.length; i += 1) {
  const project = selected[i];
  const jsonFile = path.join(projectsDir, `${i + 1}.json`);
  if (!existsSync(jsonFile)) {
    report.push({ project });
    continue;
  }
  try {
    report.push({ project, ...JSON.parse(readFileSync(jsonFile, "utf8")) });
  } catch {
    report.push({ project });
  }
}
writeFileSync(reportPath, JSON.stringify(report, null, 2));
const expected = readFileSync(rulesPath, "utf8").split("\n").filter(line => line && selected.some(project => line.startsWith(`${project}: `)));
for (const entry of report) {
  for (const rule of entry.invariants ?? []) console.log(`${entry.project}: ${rule.name} (${rule.form}): ${rule.verdict}`);
}
const found = problems(report, expected).filter(problem => selectedSet.has("apps/bot") || !problem.startsWith("QA scope failed"));
for (const problem of found) console.error(problem);
process.exitCode = found.length ? 1 : 0;
' "$projects_dir" "$report" tools/coherence/rules.txt "$@" || {
        rc=$?
        if [ "$status" = 0 ]; then status=$rc; fi
    }
    if [ "$status" != 0 ]; then
        echo "Coherence scoped run failed (exit $status)." >&2
        exit "$status"
    fi
    exit 0
fi

if [ "$#" -ne 0 ]; then
    echo "usage: sh tools/coherence/check.sh [--helpers | --projects <project>...]" >&2
    exit 2
fi

node --test tools/coherence/related.test.mjs tools/coherence/verdicts.test.mjs tools/coherence/perf.test.mjs
sh tools/coherence/hooks.test.sh
node "$cli" spec --check
status=0
node "$cli" run --no-server --fail-on-not-run --json >"$report" || status=$?
node tools/coherence/verdicts.mjs "$report" tools/coherence/rules.txt
if [ "$status" != 0 ]; then
    echo "Coherence run failed (exit $status)." >&2
    exit "$status"
fi
