import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { readRepo, type Repo } from "./repo.ts";

type Runner = "node" | "vitest" | "tear";

export type CoherencePlan =
  | { readonly mode: "none"; readonly runHooksTest: boolean; readonly runHelperTests: boolean }
  | { readonly mode: "projects"; readonly projects: readonly string[]; readonly runHooksTest: boolean; readonly runHelperTests: boolean }
  | { readonly mode: "full"; readonly runHooksTest: true; readonly runHelperTests: true };

const VITEST_TEST = /^(?:apps|packages)\/[^/]+\/test\/effect\/.+\.effect\.test\.ts$/u;

const TEAR_TEST = /^apps\/bot\/test\/tear\/[^/]+\.system\.ts$/u;

const NODE_TEST = /^(?:packages\/(?:core|ui)\/test|apps\/(?:bot|relay|agent)\/test|apps\/bot\/test\/core|apps\/site\/src\/lib|tools\/(?:oxlint\/tiger|oxlint\/anti-slop\/(?:rules|effect\/rules)|conformance\/test|lifecycle-models)|scripts)\/[^/]+\.test\.ts$/u;

const SOURCE_FILE = /\.(?:ts|tsx|mts|js|mjs)$/u;

const LITERAL = /(["'`])([^"'`\n\\$]+)\1/gu;

const IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*)(["'])([^"'\n]+)\1/gu;

const TEST_FILE = /(?:^|\/)test\/|\.test\.[cm]?[jt]s$/u;

const ROOTED = /^(?:apps|packages|tools|scripts|addon|docs|verify|spec|\.github)\//u;

const CATALOG_PATH = /^(?:apps\/bot\/src\/capabilities\/|apps\/bot\/src\/cartridges\/|apps\/bot\/skills\/|apps\/bot\/src\/(?:agent-definitions|cartridges)\.ts$)/u;

const CATALOG_PIN = /TOOLS_HASH|agentToolDefinitions/u;

const EVERYTHING_PATH = /^(?:package-lock\.json|tools\/vitest\.effect\.config\.ts)$/u;

const COHERENCE_FULL_PATH = /^(?:package-lock\.json|tools\/vitest\.effect\.config\.ts|coherence\.config\.json|tools\/coherence\/)/u;

const COHERENCE_HELPER_PATH = /^(?:verify\/[^/]+\.verify\.json$|verify\/tsconfig\.[^/]+\.json$|packages\/(?:core|ui)\/package\.json$)|(?:^|\/)coherence\.config\.json$/u;

const HOOK_PATH = /^(?:\.claude\/|\.codex\/|\.opencode\/|\.pi\/|\.agents\/|scripts\/install-hooks\.ts$)/u;

const WORKFLOW_PYTHON_PATH = /^(?:\.github\/|package\.json$|package-lock\.json$|addon\/check\.sh$|addon\/test\/[^/]+-roundtrip\.test\.sh$|verify\/run\.sh$|verify\/[^/]+\.verify\.json$|docs\/.+\.md$)/u;

const WORKFLOW_DOC_SCAN_SOURCE = /^(?:apps|packages|scripts|tools)\/.+\.ts$/u;

const WORKFLOW_DOC_SCAN_KIND = /(?:\.test\.|\.spec\.|^scripts\/|^tools\/)/u;

const WORKFLOW_DOC_REF = /docs\/[A-Za-z0-9._/-]+\.md/u;

const WORKSPACE = /^apps\/(?:agent|site)(?=\/)/u;

const SUITES = [
  { source: "apps/agent/", tests: "apps/agent/test/" },
  { source: "apps/site/", tests: "apps/site/src/lib/" },
] as const;

const ROOT_SCANNERS: ReadonlySet<string> = new Set(["apps/bot/test/architecture-fence.test.ts"]);

const TEAR_DIRECTORY = "apps/bot/test/tear/";

const AGENT_TYPES_TEST = "apps/bot/test/infra-contract.test.ts";

const COHERENCE_CLI = "tools/coherence/node_modules/@posthog/coherence/dist/cli.js";

const BATCH_SIZE = 40;

const BASE = "main@origin";

export function runnerOf(file: string): Runner | null {
  if (VITEST_TEST.test(file)) return "vitest";

  if (TEAR_TEST.test(file)) return "tear";

  return NODE_TEST.test(file) ? "node" : null;
}

function workspaceTargets(repo: Repo, specifier: string): string[] {
  const found: string[] = [];

  for (const [file, text] of repo.text) {
    if (!/^packages\/[^/]+\/package\.json$/u.test(file)) continue;
    const name = /"name":\s*"([^"]+)"/u.exec(text)?.[1];

    if (name === undefined || (specifier !== name && !specifier.startsWith(`${name}/`))) continue;
    found.push(file);
    const subpath = `.${specifier.slice(name.length)}`;

    for (const entry of text.matchAll(/"(\.[^"]*)":\s*"(\.\/[^"]+)"/gu)) {
      const [, key = "", target = ""] = entry;
      const star = key.indexOf("*");
      const matches = star === -1 ? key === subpath : subpath.startsWith(key.slice(0, star));

      if (!matches) continue;
      const filled = star === -1 ? target : target.replace("*", subpath.slice(star));

      found.push(posix.join(posix.dirname(file), filled));
    }
  }

  return found;
}

function pathsAt(known: ReadonlySet<string>, base: string, from: string): string[] {
  const clean = base.replace(/\/$/u, "");

  if (clean === "" || clean === ".") return ROOT_SCANNERS.has(from) ? [...known] : [];

  if (clean.startsWith("..")) return [];

  const files = [clean, `${clean}.ts`, `${clean}/index.ts`, clean.replace(/\.js$/u, ".ts")].filter((file) => known.has(file));

  if (files.length > 0) return files;

  return [...known].filter((file) => file.startsWith(`${clean}/`));
}

function targetsOf(repo: Repo, known: ReadonlySet<string>, from: string, literal: string): string[] {
  if (literal.startsWith("@tiger/")) return workspaceTargets(repo, literal);

  if (literal.startsWith(".")) {
    const beside = pathsAt(known, posix.join(posix.dirname(from), literal), from);

    return literal.startsWith("./") && ROOTED.test(literal.slice(2)) ? [...beside, ...pathsAt(known, posix.normalize(literal), from)] : beside;
  }

  return ROOTED.test(literal) ? pathsAt(known, posix.normalize(literal), from) : [];
}

export function importers(repo: Repo, changed: readonly string[] = []): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  const known = new Set([...repo.files, ...changed]);

  for (const [file, text] of repo.text) {
    if (!SOURCE_FILE.test(file)) continue;

    for (const match of text.matchAll(TEST_FILE.test(file) ? LITERAL : IMPORT)) {
      for (const target of targetsOf(repo, known, file, match[2] ?? "")) {
        if (target === file) continue;
        const dependents = result.get(target) ?? new Set<string>();

        dependents.add(file);
        result.set(target, dependents);
      }
    }
  }

  return result;
}

function reachedFiles(repo: Repo, changed: readonly string[], tests: readonly string[]): Set<string> {
  const reached = new Set(changed);
  const queue = [...changed];
  const by = importers(repo, changed);

  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    for (const importer of by.get(file) ?? []) {
      if (reached.has(importer)) continue;
      reached.add(importer);
      queue.push(importer);
    }
  }

  if (changed.some((file) => CATALOG_PATH.test(file))) {
    for (const test of tests) if (CATALOG_PIN.test(repo.text.get(test) ?? "")) reached.add(test);
  }

  if ([...reached].some((file) => file.startsWith(TEAR_DIRECTORY) && runnerOf(file) === null)) {
    for (const test of tests) if (runnerOf(test) === "tear") reached.add(test);
  }

  for (const suite of SUITES) {
    if (![...reached].some((file) => file.startsWith(suite.source) && !TEST_FILE.test(file))) continue;

    for (const test of tests) if (test.startsWith(suite.tests)) reached.add(test);
  }

  return reached;
}

export function affectedTests(repo: Repo, changed: readonly string[]): string[] {
  if (changed.length === 0) return [];

  const tests = repo.files.filter((file) => runnerOf(file) !== null);

  if (changed.some((file) => EVERYTHING_PATH.test(file))) return tests;
  const reached = reachedFiles(repo, changed, tests);

  return tests.filter((file) => reached.has(file)).sort();
}

export function shouldRunWorkflowTests(
  changed: readonly string[],
  full = false,
  repo?: Repo,
  deleted?: ReadonlySet<string>,
  diffTouchesDocRef = false,
): boolean {
  if (full || diffTouchesDocRef || changed.some((file) => WORKFLOW_PYTHON_PATH.test(file))) return true;

  return changed.some((file) => {
    if (!WORKFLOW_DOC_SCAN_SOURCE.test(file) || !WORKFLOW_DOC_SCAN_KIND.test(file)) return false;

    if (deleted?.has(file)) return true;

    return WORKFLOW_DOC_REF.test(repo?.text.get(file) ?? "");
  });
}

function configReferencesReached(repo: Repo, project: string, reached: ReadonlySet<string>): boolean {
  const configText = repo.text.get(`${project}/coherence.config.json`);

  if (configText === undefined) return false;

  for (const match of configText.matchAll(/"([^"\n]+)"/gu)) {
    const raw = match[1] ?? "";

    if (!raw.includes("/") && !raw.includes(".")) continue;
    const fromProject = posix.normalize(posix.join(project, raw));
    const fromRoot = posix.normalize(raw);

    if (reached.has(fromProject) || reached.has(fromRoot)) return true;
  }

  return false;
}

export function coherencePlan(
  repo: Repo,
  changed: readonly string[],
  projects: readonly string[],
  full = false,
  deleted?: ReadonlySet<string>,
): CoherencePlan {
  if (full || changed.some((file) => COHERENCE_FULL_PATH.test(file))) {
    return { mode: "full", runHooksTest: true, runHelperTests: true };
  }

  const runHooksTest = changed.some((file) => HOOK_PATH.test(file));

  const runHelperTests =
    (deleted !== undefined && deleted.size > 0) ||
    changed.some((file) => COHERENCE_HELPER_PATH.test(file));

  if (changed.length === 0) return { mode: "none", runHooksTest: false, runHelperTests: false };

  const tests = repo.files.filter((file) => runnerOf(file) !== null);
  const reached = reachedFiles(repo, changed, tests);
  const selected = new Set<string>();

  for (const project of projects) {
    const prefix = `${project}/`;

    for (const file of reached) {
      if (file === project || file.startsWith(prefix)) {
        selected.add(project);
        break;
      }
    }

    if (!selected.has(project) && configReferencesReached(repo, project, reached)) {
      selected.add(project);
    }
  }

  if (selected.size === 0) return { mode: "none", runHooksTest, runHelperTests };

  return { mode: "projects", projects: [...selected].sort(), runHooksTest, runHelperTests };
}

function readCoherenceProjects(root: string): string[] {
  const configPath = join(root, "coherence.config.json");

  if (!existsSync(configPath)) return [];

  try {
    const parsed: { projects?: readonly string[] } = JSON.parse(readFileSync(configPath, "utf8"));

    return Array.isArray(parsed.projects) ? [...parsed.projects] : [];
  } catch {
    return [];
  }
}

function batches(files: readonly string[]): string[][] {
  const result: string[][] = [];

  for (let start = 0; start < files.length; start += BATCH_SIZE) result.push(files.slice(start, start + BATCH_SIZE));

  return result;
}

export function changedPaths(summary: string): string[] {
  const paths: string[] = [];

  for (const line of summary.split("\n")) {
    if (line === "") continue;
    const entry = line.slice(2);
    const moved = /^(.*)\{(.*) => (.*)\}(.*)$/u.exec(entry);

    if (moved === null) {
      paths.push(entry);
      continue;
    }

    const [, head = "", from = "", to = "", tail = ""] = moved;

    for (const part of [from, to]) paths.push(`${head}${part}${tail}`.replace(/\/{2,}/gu, "/").replace(/^\//u, ""));
  }

  return paths;
}

export function deletedPaths(summary: string): Set<string> {
  const removed = new Set<string>();

  for (const line of summary.split("\n")) {
    if (line === "") continue;
    const status = line[0];
    const entry = line.slice(2);

    if (status === "D") {
      removed.add(entry);
      continue;
    }

    if (status !== "R") continue;
    const moved = /^(.*)\{(.*) => (.*)\}(.*)$/u.exec(entry);

    if (moved === null) continue;
    const [, head = "", from = "", , tail = ""] = moved;

    removed.add(`${head}${from}${tail}`.replace(/\/{2,}/gu, "/").replace(/^\//u, ""));
  }

  return removed;
}

function diffSummary(root: string, base: string): string {
  return execFileSync("jj", ["--no-pager", "diff", "--summary", "-r", `${base}..@`], { cwd: root, encoding: "utf8" });
}

function diffTouchesWorkflowDocRef(root: string, base: string, files: readonly string[]): boolean {
  if (files.length === 0) return false;

  const result = spawnSync("jj", ["--no-pager", "diff", "--git", "-r", `${base}..@`, "--", ...files], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });

  if (result.status !== 0) return true;

  return WORKFLOW_DOC_REF.test(result.stdout ?? "");
}

function run(cwd: string, label: string, command: readonly string[]): boolean {
  const [program = "", ...args] = command;

  console.log(`\n== ${label}`);

  return spawnSync(program, args, { cwd, stdio: "inherit" }).status === 0;
}

export function needsAgentTypes(files: readonly string[]): boolean {
  return files.includes(AGENT_TYPES_TEST);
}

export function byWorkspace(files: readonly string[]): Map<string, string[]> {
  const groups = new Map<string, string[]>();

  for (const file of files) {
    const workspace = WORKSPACE.exec(file)?.[0] ?? "";

    groups.set(workspace, [...(groups.get(workspace) ?? []), workspace === "" ? file : file.slice(workspace.length + 1)]);
  }

  return groups;
}

function main(argv: readonly string[]): number {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const baseAt = argv.indexOf("--base");
  const base = baseAt === -1 ? BASE : (argv[baseAt + 1] ?? BASE);
  const full = argv.includes("--full");
  const summary = diffSummary(root, base);
  const changed = changedPaths(summary);
  const deleted = deletedPaths(summary);

  const repo: Repo = changed.length === 0
    ? { files: [], text: new Map() }
    : readRepo(root, file => SOURCE_FILE.test(file) || /^packages\/[^/]+\/package\.json$/u.test(file) || /(?:^|\/)coherence\.config\.json$/u.test(file));

  const chosen = affectedTests(repo, changed);
  const projects = readCoherenceProjects(root);
  const coherence = coherencePlan(repo, changed, projects, full, deleted);
  const alreadyRunsWorkflow = shouldRunWorkflowTests(changed, full, repo, deleted);

  const docScanCandidates = alreadyRunsWorkflow
    ? []
    : changed.filter((file) => WORKFLOW_DOC_SCAN_SOURCE.test(file) && WORKFLOW_DOC_SCAN_KIND.test(file) && !deleted.has(file));

  const runWorkflowTests = alreadyRunsWorkflow || diffTouchesWorkflowDocRef(root, base, docScanCandidates);
  const vitest = chosen.filter((file) => runnerOf(file) === "vitest");

  console.log(`${changed.length} files changed since ${base}. ${chosen.length} affected test files:`);

  for (const file of chosen) console.log(`  ${runnerOf(file)} ${file}`);

  if (argv.includes("--list")) return 0;
  const failed: string[] = [];
  const workers = String(Math.min(4, availableParallelism()));

  if (!existsSync(join(root, COHERENCE_CLI))) {
    console.error("\nCoherence is not installed. Run npm run setup inside nix develop, then run this command again.");
    failed.push("coherence (not installed)");
  } else if (coherence.mode === "full") {
    if (!run(root, "coherence", ["npm", "run", "check:coherence"])) failed.push("coherence");
  } else {
    if (coherence.runHelperTests && !run(root, "coherence helpers", ["sh", "tools/coherence/check.sh", "--helpers"])) failed.push("coherence helpers");

    if (coherence.runHooksTest && !run(root, "coherence hooks", ["sh", "tools/coherence/hooks.test.sh"])) failed.push("coherence hooks");

    if (coherence.mode === "projects" && !run(root, `coherence (${coherence.projects.join(", ")})`, ["sh", "tools/coherence/check.sh", "--projects", ...coherence.projects])) {
      failed.push("coherence");
    }
  }

  if (runWorkflowTests && !run(root, "workflow scripts", ["python3", "-m", "unittest", "discover", "-s", ".github/scripts", "-p", "test_*.py"])) failed.push("workflow scripts");

  if (needsAgentTypes(chosen) && !run(root, "agent types", ["npm", "run", "types", "--workspace", "@tiger/agent"])) failed.push("agent types");

  for (const [workspace, files] of byWorkspace(chosen.filter((file) => runnerOf(file) === "node"))) {
    const cwd = join(root, workspace);

    if (workspace === "apps/agent" && !run(root, "agent build", ["npm", "run", "build", "--workspace", "@tiger/agent"])) failed.push("agent build");

    for (const [index, batch] of batches(files).entries()) {
      if (!run(cwd, `node --test ${workspace || "root"} batch ${index + 1}`, [process.execPath, "--test", `--test-concurrency=${workers}`, ...batch])) failed.push(`node ${workspace || "root"} batch ${index + 1}`);
    }
  }

  for (const [index, files] of batches(vitest).entries()) {
    if (!run(root, `vitest batch ${index + 1}`, [process.execPath, "node_modules/vitest/vitest.mjs", "run", "--config", "tools/vitest.effect.config.ts", `--maxWorkers=${workers}`, ...files])) failed.push(`vitest batch ${index + 1}`);
  }

  if (chosen.some((file) => runnerOf(file) === "tear") && !run(root, "tear", ["npm", "run", "test:tear"])) failed.push("tear");

  if (failed.length > 0) console.error(`\nFailed: ${failed.join(", ")}`);
  else console.log("\nAll affected tests passed.");

  return failed.length === 0 ? 0 : 1;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
