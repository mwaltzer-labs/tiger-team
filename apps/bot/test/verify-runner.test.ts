import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const RUNNER = new URL("../../../verify/run.sh", import.meta.url);

const TEST_COUNTER = new URL("../../../.github/scripts/run-counted-node-test.mjs", import.meta.url);

const REPO = new URL("../../../", import.meta.url);

type SpecFile = readonly [family: string, text: string];

type CheckSpec = string[] | { argv: string[]; env?: Record<string, string>; cwd?: string };

const spec = (family: string, ...checks: CheckSpec[]): SpecFile => [family, JSON.stringify({ family, checks })];

const check = (name: string) => ["node", "--test", `${name}.check.mjs`];

const build = ["node", "-e", "require('node:fs').appendFileSync('calls.log', 'build\\n')"];

const broken = ["node", "-e", "process.exit(3)"];

const roots: string[] = [];

after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function writeSpec(root: string, [family, text]: SpecFile) {
  writeFileSync(join(root, "verify", `${family}.verify.json`), text);
}

function repo(...files: SpecFile[]) {
  const root = mkdtempSync(join(tmpdir(), "verify-runner-"));
  roots.push(root);
  mkdirSync(join(root, "verify"));
  mkdirSync(join(root, ".github", "scripts"), { recursive: true });
  copyFileSync(RUNNER, join(root, "verify", "run.sh"));
  copyFileSync(TEST_COUNTER, join(root, ".github", "scripts", "run-counted-node-test.mjs"));

  for (const name of ["first", "second"]) {
    writeFileSync(
      join(root, `${name}.check.mjs`),
      `import { appendFileSync } from "node:fs";\nimport { test } from "node:test";\ntest("${name}", () => { appendFileSync("calls.log", "${name}\\n"); });\n`,
    );
  }

  for (const file of files) writeSpec(root, file);

  return root;
}

function cleanEnv(extraEnv: Record<string, string>) {
  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== "NODE_TEST_CONTEXT"));

  return { ...baseEnv, ...extraEnv };
}

function runWithEnv(root: string, extraEnv: Record<string, string>, ...args: string[]) {
  const result = spawnSync("bash", [join(root, "verify", "run.sh"), ...args], { encoding: "utf8", env: cleanEnv(extraEnv) });
  const log = join(root, "calls.log");
  const calls = existsSync(log) ? readFileSync(log, "utf8").split("\n").slice(0, -1) : [];

  return { status: result.status, stdout: result.stdout, stderr: result.stderr, calls };
}

function runAsync(root: string, ...args: string[]) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn("bash", [join(root, "verify", "run.sh"), ...args], { env: cleanEnv({}) });
    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

async function runPool<T>(items: T[], limit: number, work: (item: T, index: number) => Promise<void>) {
  const queue = items.entries();

  const workers = Array.from({ length: limit }, async () => {
    for (const [index, item] of queue) await work(item, index);
  });

  await Promise.all(workers);
}

function run(root: string, ...args: string[]) {
  return runWithEnv(root, {}, ...args);
}

const threeFamilies = () =>
  repo(spec("alpha", check("first"), check("second")), spec("beta", check("first"), build), spec("gamma", check("first"), build));

test("a focused run reuses a passed read-only check until a command that can change files runs", () => {
  const result = run(threeFamilies(), "alpha", "beta", "gamma");
  const markers = result.stdout.split("\n").filter((line) => line.startsWith("Check: ") || line.startsWith("Reuse: "));

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls.slice(0, 2).toSorted(), ["first", "second"]);
  assert.deepEqual(result.calls.slice(2), ["build", "first", "build"]);
  assert.deepEqual(markers, [
    "Check: node --test first.check.mjs",
    "Check: node --test second.check.mjs",
    "Reuse: node --test first.check.mjs",
    `Check: ${build.join(" ")}`,
    "Check: node --test first.check.mjs",
    `Check: ${build.join(" ")}`,
  ]);
});

test("a focused run runs only the named families, in the given order", () => {
  const result = run(threeFamilies(), "beta", "alpha", "beta");

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls.slice(0, 2), ["first", "build"]);
  assert.deepEqual(result.calls.slice(2).toSorted(), ["first", "second"]);

  const serial = run(threeFamilies(), "--jobs", "1", "alpha", "beta", "gamma");

  assert.equal(serial.status, 0, serial.stderr);
  assert.deepEqual(serial.calls, ["first", "second", "build", "first", "build"]);
});

test("a run without a family runs every check of every spec in file order", () => {
  const result = run(threeFamilies());

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, ["first", "second", "first", "build", "first", "build"]);
  assert.doesNotMatch(result.stdout, /^Reuse:/m);
});

test("a dry run prints the plan and runs nothing", () => {
  const result = run(threeFamilies(), "--dry-run", "alpha", "beta", "gamma");

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, []);
  assert.deepEqual(result.stdout.trim().split("\n"), [
    "Check: node --test first.check.mjs",
    "Check: node --test second.check.mjs",
    "Reuse: node --test first.check.mjs",
    `Check: ${build.join(" ")}`,
    "Check: node --test first.check.mjs",
    `Check: ${build.join(" ")}`,
  ]);
});

test("a check that can rewrite files prevents reuse", () => {
  for (const write of [["npm", "run", "lint", "--", "--fix"], ["node", "--test", "--test-update-snapshots"], ["npx", "oxlint", "--fix"]]) {
    const result = run(repo(spec("alpha", check("first"), write, check("first"))), "--dry-run", "alpha");

    assert.equal(result.status, 0);
    assert.doesNotMatch(result.stdout, /^Reuse:/m);
  }
});

test("a failed check stops the run and names its family and command", () => {
  const root = repo(spec("alpha", check("first")), spec("broken", broken, check("second")), spec("gamma", build));

  for (const args of [["alpha", "broken", "gamma"], []]) {
    const result = run(root, ...args);

    assert.equal(result.status, 1, `args: ${args.join(" ")}`);
    assert.deepEqual(result.calls, ["first"]);
    assert.match(result.stderr, /check failed in family broken with exit status 3: node -e process\.exit\(3\)/);

    rmSync(join(root, "calls.log"));
  }

  const missing = run(repo(spec("gone", ["no-such-program-for-verify-runner"])));

  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /check failed in family gone: no-such-program-for-verify-runner: No such file or directory/);
});

test("a wrong family, an option or a bad spec fails before any check runs", () => {
  const alpha = spec("alpha", check("first"));

  const cases: [files: SpecFile[], args: string[], error: RegExp][] = [
    [[alpha], ["alpha", "nope"], /unknown family nope/],
    [[alpha], ["--fast", "alpha"], /unknown option --fast/],
    [[alpha, spec("invalid", [""])], ["alpha", "invalid"], /invalid\.verify\.json needs/],
    [[alpha, spec("invalid", ["node", "bad\0arg"])], ["alpha", "invalid"], /invalid\.verify\.json needs/],
    [[alpha, spec("invalid", ["node", "bad\0arg"])], ["--dry-run"], /invalid\.verify\.json needs/],
    [[alpha, spec("empty")], ["alpha", "empty"], /empty\.verify\.json needs/],
    [[alpha, ["bad", "{"]], ["alpha", "bad"], /bad\.verify\.json is not valid JSON/],
    [[alpha, ["bad", "{"]], [], /bad\.verify\.json is not valid JSON/],
    [[alpha, ["odd", '{"family": "odd", "checks": [["node", 1]]}']], ["alpha", "odd"], /odd\.verify\.json needs/],
    [[alpha, ["other", '{"family": "alpha", "checks": [["true"]]}']], ["alpha", "other"], /other\.verify\.json needs "family": "other"/],
    [[], [], /no verify\/\*\.verify\.json specs/],
  ];

  for (const [files, args, error] of cases) {
    const result = run(repo(...files), ...args);

    assert.equal(result.status, 2, `args: ${args.join(" ")}`);
    assert.deepEqual(result.calls, []);
    assert.match(result.stderr, error);
  }
});

test("a node --test check fails when zero tests pass", async () => {
  const root = repo();

  mkdirSync(join(root, "sub"));
  writeFileSync(
    join(root, "cases.test.mjs"),
    [
      'import { describe, test } from "node:test";',
      'test("real case", () => {});',
      'test.skip("skipped case", () => {});',
      'test.todo("todo case");',
      'describe("empty suite", () => {});',
      'describe("filled suite", () => { test("nested case", () => {}); });',
    ].join("\n") + "\n",
  );
  writeFileSync(join(root, "empty.test.mjs"), "");
  writeFileSync(join(root, "no-tests.mjs"), "export const x = 1;\n");
  writeFileSync(
    join(root, "all-skipped.test.mjs"),
    [
      'import { test } from "node:test";',
      'test.skip("skipped flag", () => {});',
      'test("skipped option", { skip: true }, () => {});',
      'test("skipped ctx", t => { t.skip("skip"); });',
    ].join("\n") + "\n",
  );
  writeFileSync(join(root, "describe-skipped.test.mjs"), 'import { describe, test } from "node:test";\ndescribe.skip("s", () => { test("a", () => {}); });\n');
  writeFileSync(join(root, "all-todo.test.mjs"), 'import { test } from "node:test";\ntest.todo("later");\n');
  writeFileSync(join(root, "one.test.mjs"), 'import { test } from "node:test";\ntest("ok", () => {});\n');
  writeFileSync(join(root, "sub", "empty.test.mjs"), "");
  writeFileSync(
    join(root, "sub", "env.test.mjs"),
    [
      'import assert from "node:assert/strict";',
      'import { test } from "node:test";',
      'test("env and cwd", () => { assert.equal(process.env.VERIFY_FLAG, "1"); assert.equal(process.cwd().endsWith("/sub"), true); });',
    ].join("\n") + "\n",
  );
  writeFileSync(join(root, "preload.cjs"), "");
  writeFileSync(join(root, "script.mjs"), 'if (process.argv.slice(2).join(" ") !== "--test --test-name-pattern=nope") process.exit(2);\n');

  const zeroMatchCases: [label: string, command: CheckSpec][] = [
    ["misspelled space form", ["node", "--test", "--test-name-pattern", "does not exist", "cases.test.mjs"]],
    ["misspelled equals form", ["node", "--test", "--test-name-pattern=does not exist", "cases.test.mjs"]],
    ["pattern equals before --test", ["node", "--test-name-pattern=does not exist", "--test", "cases.test.mjs"]],
    ["pattern space before --test", ["node", "--test-name-pattern", "does not exist", "--test", "cases.test.mjs"]],
    ["underscore pattern before --test", ["node", "--test_name_pattern=does not exist", "--test", "cases.test.mjs"]],
    ["reporter before --test", ["node", "--test-reporter", "tap", "--test-name-pattern=does not exist", "--test", "cases.test.mjs"]],
    ["require flag before --test", ["node", "-r", "./preload.cjs", "--test-name-pattern=does not exist", "--test", "cases.test.mjs"]],
    ["double dash before file", ["node", "--test-name-pattern=does not exist", "--test", "--", "cases.test.mjs"]],
    ["test-only before --test", ["node", "--test-only", "--test", "cases.test.mjs"]],
    ["file without test calls", ["node", "--test", "--test-name-pattern=anything", "no-tests.mjs"]],
    ["file without test calls and no filter", ["node", "--test", "no-tests.mjs"]],
    ["empty file", ["node", "--test", "empty.test.mjs"]],
    ["all-skipped file", ["node", "--test", "all-skipped.test.mjs"]],
    ["skipped describe file", ["node", "--test", "describe-skipped.test.mjs"]],
    ["all-todo file", ["node", "--test", "all-todo.test.mjs"]],
    ["empty shard", ["node", "--test", "--test-shard=2/2", "one.test.mjs"]],
    ["unmatched glob", ["node", "--test", "missing-*.test.mjs"]],
    ["only skipped test", ["node", "--test", "--test-name-pattern=skipped case", "cases.test.mjs"]],
    ["only todo test", ["node", "--test", "--test-name-pattern=todo case", "cases.test.mjs"]],
    ["only empty suite", ["node", "--test", "--test-name-pattern=empty suite", "cases.test.mjs"]],
    ["skip pattern excludes all", ["node", "--test", "--test-skip-pattern=.", "cases.test.mjs"]],
    ["test-only with no .only", ["node", "--test", "--test-only", "cases.test.mjs"]],
    ["isolation none mismatch", ["node", "--test", "--test-isolation=none", "--test-name-pattern=nope", "cases.test.mjs"]],
    ["custom reporter mismatch", ["node", "--test", "--test-reporter=tap", "--test-name-pattern=nope", "cases.test.mjs"]],
    ["structured env mismatch", { argv: ["node", "--test", "--test-name-pattern=nope", "cases.test.mjs"], env: { VERIFY_FLAG: "1" } }],
    ["structured cwd empty file", { argv: ["node", "--test", "empty.test.mjs"], cwd: "sub" }],
  ];

  await runPool(zeroMatchCases, 6, async ([label, command], index) => {
    const family = `zero${index}`;
    writeSpec(root, spec(family, command));
    const result = await runAsync(root, family);

    assert.equal(result.status, 1, `${label}: expected exit 1, got ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.match(result.stderr, new RegExp(`check failed in family ${family}: .*0 passing tests`, "u"), `${label}: ${result.stderr}`);
  });

  const passingCases: [label: string, command: CheckSpec][] = [
    ["unfiltered file with tests", ["node", "--test", "one.test.mjs"]],
    ["non-empty shard", ["node", "--test", "--test-shard=1/2", "one.test.mjs"]],
    ["structured env and cwd", { argv: ["node", "--test", "env.test.mjs"], env: { VERIFY_FLAG: "1" }, cwd: "sub" }],
    ["matching space form", ["node", "--test", "--test-name-pattern", "real case", "cases.test.mjs"]],
    ["matching equals form", ["node", "--test", "--test-name-pattern=real case", "cases.test.mjs"]],
    ["matching pattern equals before --test", ["node", "--test-name-pattern=real case", "--test", "cases.test.mjs"]],
    ["matching pattern space before --test", ["node", "--test-name-pattern", "real case", "--test", "cases.test.mjs"]],
    ["matching reporter space before --test", ["node", "--test-reporter", "tap", "--test-name-pattern=real case", "--test", "cases.test.mjs"]],
    ["matching require flag before --test", ["node", "-r", "./preload.cjs", "--test-name-pattern=real case", "--test", "cases.test.mjs"]],
    ["matching double dash before file", ["node", "--test-name-pattern=real case", "--test", "--", "cases.test.mjs"]],
    ["script args with --test stay untouched", ["node", "script.mjs", "--test", "--test-name-pattern=nope"]],
    ["flag after test file is ignored by node", ["node", "--test", "cases.test.mjs", "--test-name-pattern=nope"]],
    ["matching suite with test", ["node", "--test", "--test-name-pattern=filled suite", "cases.test.mjs"]],
    ["multi-file with one match", ["node", "--test", "--test-name-pattern=real case", "no-tests.mjs", "cases.test.mjs"]],
    ["isolation none match", ["node", "--test", "--test-isolation=none", "--test-name-pattern=real case", "cases.test.mjs"]],
    ["custom reporter match", ["node", "--test", "--test-reporter=tap", "--test-name-pattern=real case", "cases.test.mjs"]],
  ];

  await runPool(passingCases, 6, async ([label, command], index) => {
    const family = `match${index}`;
    writeSpec(root, spec(family, command));
    const result = await runAsync(root, family);

    assert.equal(result.status, 0, `${label}: expected exit 0, got ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  });
});

test("structured checks validate env and cwd and separate reuse keys", () => {
  const alpha = spec("alpha", check("first"));

  const badChecks = [
    "{}",
    '{"argv": []}',
    '{"argv": ["true"], "extra": 1}',
    '{"argv": ["true"], "env": {"BAD": 1}}',
    '{"argv": ["true"], "env": {"A=B": "1"}}',
    '{"argv": ["true"], "env": {"": "1"}}',
    '{"argv": ["true"], "env": {"A": "x\\u0000y"}}',
    '{"argv": ["true"], "cwd": ""}',
    '{"argv": ["true"], "cwd": "a\\u0000b"}',
  ];

  for (const raw of badChecks) {
    const result = run(repo(alpha, ["bad", `{"family": "bad", "checks": [${raw}]}`]), "alpha", "bad");

    assert.equal(result.status, 2, `${raw}: expected exit 2, got ${result.status}`);
    assert.deepEqual(result.calls, []);
    assert.match(result.stderr, /bad\.verify\.json needs/u);
  }

  const reused = run(
    repo(
      spec(
        "alpha",
        { argv: ["node", "--test", "first.check.mjs"], cwd: "." },
        { argv: ["node", "--test", "first.check.mjs"], cwd: "." },
        check("first"),
        { argv: ["node", "--test", "first.check.mjs"], env: { A: "1" } },
        { argv: ["node", "--test", "first.check.mjs"], env: { A: "1" } },
      ),
    ),
    "--dry-run",
    "alpha",
  );

  assert.equal(reused.status, 0, reused.stderr);
  assert.deepEqual(reused.stdout.trim().split("\n"), [
    "Check: (.) node --test first.check.mjs",
    "Reuse: (.) node --test first.check.mjs",
    "Check: node --test first.check.mjs",
    "Check: A=1 node --test first.check.mjs",
    "Reuse: A=1 node --test first.check.mjs",
  ]);
});

test("specs cannot hide node --test behind env, shell, or npm wrappers", () => {
  const alpha = spec("alpha", check("first"));
  const root = repo(alpha);

  mkdirSync(join(root, "apps", "agent"), { recursive: true });
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({
      name: "root",
      workspaces: ["apps/*"],
      scripts: {
        test: "node --test a.test.mjs",
        "test:loot": "LOOT=1 node --test b.test.mjs",
        "test:tear": "tear test x",
        "test:go": "go -C tools/qm-uploader test ./...",
        "test:vitest": "vitest run",
        build: "echo build",
      },
    }),
  );
  writeFileSync(
    join(root, "apps", "agent", "package.json"),
    JSON.stringify({ name: "@tiger/agent", scripts: { test: "npm run build && node --test test/*.test.ts", build: "echo build" } }),
  );

  const wrapped: CheckSpec[] = [
    ["env", "VERIFY_FLAG=1", "node", "--test", "--test-name-pattern=nope", "first.check.mjs"],
    { argv: ["env", "VERIFY_FLAG=1", "node", "--test", "first.check.mjs"] },
    ["bash", "-c", "cd apps/agent && node --test test/a.test.ts"],
    ["sh", "-ec", "node --test first.check.mjs"],
    ["npm", "test"],
    ["npm", "test", "--workspace", "@tiger/agent"],
    ["npm", "run", "test"],
    ["npm", "run", "test:loot"],
  ];

  for (const checkItem of wrapped) {
    writeSpec(root, spec("wrap", checkItem));
    const result = run(root, "alpha", "wrap");

    assert.equal(result.status, 2, `${JSON.stringify(checkItem)}: expected exit 2, got ${result.status}\nstderr:\n${result.stderr}`);
    assert.deepEqual(result.calls, []);
    assert.match(result.stderr, /wrap\.verify\.json.*node --test/u);
  }

  const wrappedGoAndVitest: [CheckSpec, RegExp][] = [
    [["env", "go", "test", "./..."], /go test/u],
    [["env", "FOO=1", "go", "-C", "tools/qm-uploader", "test", "./..."], /go test/u],
    [["env", "FOO=1", "go", "--C", "tools/qm-uploader", "test", "./..."], /go test/u],
    [["sh", "-c", "cd tools/qm-uploader && go test ./..."], /go test/u],
    [["bash", "-c", "go test ./..."], /go test/u],
    [["npm", "run", "test:go"], /go test/u],
    [["env", "FOO=1", "vitest", "run", "a.test.ts"], /vitest/u],
    [["bash", "-c", "vitest run a.test.ts"], /vitest/u],
    [["npx", "-c", "vitest run a.test.ts"], /vitest/u],
    [["npm", "exec", "vitest", "run", "a.test.ts"], /vitest/u],
    [["npm", "run", "test:vitest"], /vitest/u],
  ];

  for (const [checkItem, pattern] of wrappedGoAndVitest) {
    writeSpec(root, spec("wrap", checkItem));
    const result = run(root, "alpha", "wrap");

    assert.equal(result.status, 2, `${JSON.stringify(checkItem)}: expected exit 2, got ${result.status}\nstderr:\n${result.stderr}`);
    assert.deepEqual(result.calls, []);
    assert.match(result.stderr, pattern);
  }

  rmSync(join(root, "verify", "wrap.verify.json"));

  const allowed: CheckSpec[] = [
    ["npm", "run", "test:tear"],
    ["npm", "run", "build", "--workspace", "@tiger/agent"],
    ["go", "-C", "tools/qm-uploader", "test", "./..."],
    ["npx", "--no-install", "vitest", "run", "a.test.ts"],
    ["npm", "exec", "--", "vitest", "run", "a.test.ts"],
    ["node", "script.mjs", "--test"],
  ];

  writeSpec(root, spec("ok", ...allowed));
  const ok = run(root, "--dry-run", "ok");

  assert.equal(ok.status, 0, ok.stderr);

  const repoDryRun = spawnSync("bash", ["verify/run.sh", "--dry-run"], { cwd: REPO, encoding: "utf8" });

  assert.equal(repoDryRun.status, 0, repoDryRun.stderr);
});

test("proven read-only commands keep reuse and mutating or unknown commands clear it", () => {
  const readOnly = [
    ["npm", "run", "lint"],
    ["npm", "run", "check:docs"],
    ["npm", "run", "check:public-hygiene"],
    ["npm", "run", "check:resolved"],
    ["node", "tools/architecture/check.ts"],
    ["node", "tools/architecture/check.ts", "--json"],
    ["node", "tools/infra-contract/check.ts"],
    ["node", "scripts/build-loot-guide.ts", "--check"],
    ["luacheck", "--no-cache", "--config", ".luacheckrc", "addon/TigerQuartermaster"],
    ["bash", "-euo", "pipefail", "-c", "git ls-files -z '*.sh' | xargs -0 shellcheck --severity=error"],
    ["sh", "-c", 'test -z "$(gofmt -l tools/qm-uploader/internal tools/qm-uploader/cmd)"'],
    ["shellcheck", "scripts/safe-worktree-cleanup.sh"],
    ["lua", "addon/test/client.test.lua"],
    ["lua", "addon/test/client.test.lua", "addon/TigerQuartermaster"],
    ["lua", "addon/test/client.test.lua", "addon/TigerQuartermaster", "filter", "status"],
    ["lua", "addon/test/client.test.lua", "addon/TigerQuartermaster", "--coherence", "Give"],
    ["lua", "addon/test/manifest.test.lua", "addon/TigerQuartermaster"],
    ["lua", "addon/test/qa/run.lua", "--perf-only", "--perf-runs", "5"],
    ["sh", "addon/test/qa-mutations.sh"],
    ["sh", "addon/test/qa-controls.sh"],
    ["sh", "addon/check.sh"],
    ["sh", "-n", "apps/relay/stage.sh"],
    ["bash", "verify/run.sh", "--dry-run"],
    ["go", "-C", "tools/qm-uploader", "test", "-count=1", "./internal/lua"],
    ["go", "-C", "tools/qm-uploader", "vet", "./..."],
    ["node", "--test", "--experimental-strip-types", "second.check.mjs"],
    ["timeout", "600", "nix", "develop", ".#addon", "--command", "sh", "addon/test/package.test.sh"],
    ["nix", "develop", ".#addon", "-c", "lua", "addon/test/store.test.lua"],
  ];

  const barriers = [
    ["lua", "addon/test/client.test.lua", "addon/TigerQuartermaster", "write-craft-fixture", "out.lua"],
    ["lua", "addon/test/other.test.lua", "addon/TigerQuartermaster"],
    ["node", "scripts/build-loot-guide.ts"],
    ["npm", "run", "build", "--workspace", "@tiger/agent"],
    ["npm", "run", "typecheck", "--workspace", "@tiger/agent"],
    ["npm", "run", "typecheck", "--workspace", "@tiger/site"],
    ["npm", "run", "build:site"],
    ["sh", "tools/coherence/check.sh"],
    ["npm", "run", "test:tear"],
    ["npm", "run", "check:specs"],
    ["go", "-C", "tools/qm-uploader", "test", "-c", "./..."],
    ["go", "-C", "tools/qm-uploader", "test", "-o", "out", "./..."],
    ["go", "test", "-c=true", "./..."],
    ["go", "test", "-o=out", "./..."],
    ["timeout", "600", "nix", "develop", ".#addon", "--command", "node", "-e", "1"],
  ];

  const commands = [...readOnly, ...barriers];
  const checks = commands.flatMap(command => [check("first"), command, check("first"), build]);
  const result = run(repo(spec("alpha", ...checks)), "--dry-run", "alpha");

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split("\n"), commands.flatMap(command => [
    "Check: node --test first.check.mjs",
    `Check: ${command.join(" ")}`,
    `${readOnly.includes(command) ? "Reuse" : "Check"}: node --test first.check.mjs`,
    `Check: ${build.join(" ")}`,
  ]));

  const clientAndTimeout = run(
    repo(
      spec(
        "alpha",
        ["timeout", "600", "nix", "develop", ".#addon", "--command", "lua", "addon/test/client.test.lua"],
        ["lua", "addon/test/client.test.lua", "addon/TigerQuartermaster"],
        ["timeout", "900", "lua", "addon/test/client.test.lua", "addon/TigerQuartermaster"],
        ["timeout", "30", "lua", "addon/test/client.test.lua", "addon/TigerQuartermaster"],
      ),
    ),
    "--dry-run",
    "alpha",
  );

  assert.equal(clientAndTimeout.status, 0, clientAndTimeout.stderr);
  assert.deepEqual(clientAndTimeout.stdout.trim().split("\n"), [
    "Check: timeout 600 nix develop .#addon --command lua addon/test/client.test.lua",
    "Reuse: lua addon/test/client.test.lua addon/TigerQuartermaster",
    "Reuse: timeout 900 lua addon/test/client.test.lua addon/TigerQuartermaster",
    "Check: timeout 30 lua addon/test/client.test.lua addon/TigerQuartermaster",
  ]);
});

test("full lint does not skip scoped lint, while exact scoped repeats reuse until a barrier", () => {
  const root = repo();
  const binDir = join(root, "bin");
  const oxlintBin = join(root, "node_modules", ".bin", "oxlint");

  mkdirSync(binDir, { recursive: true });
  mkdirSync(join(root, "node_modules", ".bin"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, ".wrangler"), { recursive: true });
  writeFileSync(join(root, ".gitignore"), ".wrangler/\n");
  writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(root, ".wrangler", "bad.ts"), "export const bad = 1;\n");
  writeFileSync(join(root, "oxlint.config.ts"), "export default {};\n");
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "tmp", scripts: { lint: "node tools/oxlint/tiger/ratchet.ts" } }));
  writeFileSync(oxlintBin, "#!/bin/sh\nprintf '%s\\n' '{\"ignorePatterns\":[]}'\n");
  chmodSync(oxlintBin, 0o755);
  writeFileSync(
    join(binDir, "npm"),
    [
      "#!/bin/sh",
      `printf 'npm %s\\n' "$*" >> ${JSON.stringify(join(root, "calls.log"))}`,
      'case " $* " in *" .wrangler/bad.ts "*) exit 1 ;; esac',
      "exit 0",
    ].join("\n") + "\n",
  );
  chmodSync(join(binDir, "npm"), 0o755);

  const env = { PATH: `${binDir}:${process.env.PATH ?? ""}` };

  const scopedCases = [
    ["npm", "run", "lint", "--", "src/a.ts"],
    ["npm", "run", "lint", "--", "--deny-warnings", "src/a.ts"],
    ["npm", "run", "lint", "--", "src"],
  ];

  for (const scoped of scopedCases) {
    writeSpec(root, spec("lint", ["npm", "run", "lint"], scoped));
    rmSync(join(root, "calls.log"), { force: true });
    const result = runWithEnv(root, env, "lint");

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.calls.toSorted(), ["npm run lint", scoped.join(" ")].toSorted(), `expected rerun for ${JSON.stringify(scoped)}`);
  }

  writeSpec(root, spec("lint", ["npm", "run", "lint"], ["npm", "run", "lint", "--", "src/a.ts", ".wrangler/bad.ts"]));
  rmSync(join(root, "calls.log"), { force: true });
  const ignoredFail = runWithEnv(root, env, "lint");

  assert.equal(ignoredFail.status, 1, ignoredFail.stderr);
  assert.deepEqual(ignoredFail.calls.toSorted(), ["npm run lint", "npm run lint -- src/a.ts .wrangler/bad.ts"].toSorted());
  assert.match(ignoredFail.stderr, /check failed in family lint with exit status 1: npm run lint -- src\/a\.ts \.wrangler\/bad\.ts/u);

  const lint = ["npm", "run", "lint"];
  const fileLint = [...lint, "--", "src/a.ts"];
  writeSpec(root, spec("lint", lint, lint, fileLint, fileLint, build, fileLint));
  rmSync(join(root, "calls.log"), { force: true });
  const exactRepeat = runWithEnv(root, env, "--jobs", "1", "lint");

  assert.equal(exactRepeat.status, 0, exactRepeat.stderr);
  assert.deepEqual(exactRepeat.calls, ["npm run lint", "npm run lint -- src/a.ts", "build", "npm run lint -- src/a.ts"]);
});

test("refuses to start when UPDATE_RELEASE_SUM, GOFLAGS, or go env GOFLAGS is set, and keeps go -c/-o serial", () => {
  const root = repo(spec("alpha", check("first")));

  const envCases: [label: string, env: Record<string, string>, pattern: RegExp][] = [
    ["UPDATE_RELEASE_SUM value", { UPDATE_RELEASE_SUM: "unreleased" }, /UPDATE_RELEASE_SUM/u],
    ["UPDATE_RELEASE_SUM empty", { UPDATE_RELEASE_SUM: "" }, /UPDATE_RELEASE_SUM/u],
    ["GOFLAGS -c", { GOFLAGS: "-c" }, /GOFLAGS/u],
    ["GOFLAGS empty", { GOFLAGS: "" }, /GOFLAGS/u],
  ];

  for (const [label, extraEnv, pattern] of envCases) {
    const result = runWithEnv(root, extraEnv, "alpha");

    assert.equal(result.status, 2, `${label}: expected exit 2, got ${result.status}\nstderr:\n${result.stderr}`);
    assert.deepEqual(result.calls, []);
    assert.match(result.stderr, pattern);
  }

  const badGoEnv = join(root, "bad-go.env");

  writeFileSync(badGoEnv, "GOFLAGS=-c\n");
  const fromGoEnv = runWithEnv(root, { GOENV: badGoEnv }, "alpha");

  assert.equal(fromGoEnv.status, 2, `GOENV GOFLAGS=-c: expected exit 2, got ${fromGoEnv.status}\nstderr:\n${fromGoEnv.stderr}`);
  assert.deepEqual(fromGoEnv.calls, []);
  assert.match(fromGoEnv.stderr, /go env GOFLAGS/u);
  assert.match(fromGoEnv.stderr, /-c/u);

  const emptyGoEnv = join(root, "empty-go.env");

  writeFileSync(emptyGoEnv, "\n");
  const cleanGoEnv = runWithEnv(root, { GOENV: emptyGoEnv }, "--dry-run", "alpha");

  assert.equal(cleanGoEnv.status, 0, cleanGoEnv.stderr);

  const brokenGoBin = join(root, "broken-go-bin");

  mkdirSync(brokenGoBin, { recursive: true });
  writeFileSync(join(brokenGoBin, "go"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(brokenGoBin, "go"), 0o755);
  const failedGoEnv = runWithEnv(root, { PATH: `${brokenGoBin}:${process.env.PATH ?? ""}` }, "alpha");

  assert.equal(failedGoEnv.status, 2, `broken go env: expected exit 2, got ${failedGoEnv.status}\nstderr:\n${failedGoEnv.stderr}`);
  assert.deepEqual(failedGoEnv.calls, []);
  assert.match(failedGoEnv.stderr, /go env GOFLAGS/u);

  const checkEnvCases: [label: string, env: Record<string, string>, pattern: RegExp][] = [
    ["check UPDATE_RELEASE_SUM", { UPDATE_RELEASE_SUM: "unreleased" }, /UPDATE_RELEASE_SUM/u],
    ["check GOFLAGS", { GOFLAGS: "-c" }, /GOFLAGS/u],
    ["check GOENV", { GOENV: badGoEnv }, /GOENV/u],
  ];

  for (const [label, checkEnv, pattern] of checkEnvCases) {
    writeSpec(root, spec("badenv", { argv: ["go", "test", "./..."], env: checkEnv }));
    const result = run(root, "alpha", "badenv");

    assert.equal(result.status, 2, `${label}: expected exit 2, got ${result.status}\nstderr:\n${result.stderr}`);
    assert.deepEqual(result.calls, []);
    assert.match(result.stderr, pattern);
  }

  rmSync(join(root, "verify", "badenv.verify.json"));

  const stubGoBin = join(root, "stub-go-bin");

  mkdirSync(stubGoBin, { recursive: true });
  writeFileSync(
    join(stubGoBin, "go"),
    [
      "#!/bin/sh",
      'if [ "$1" = "env" ] && [ "$2" = "GOFLAGS" ]; then exit 0; fi',
      `printf 'go-start\\n' >> ${JSON.stringify(join(root, "calls.log"))}`,
      "sleep 0.15",
      `printf 'go-end\\n' >> ${JSON.stringify(join(root, "calls.log"))}`,
      "exit 0",
    ].join("\n") + "\n",
  );
  chmodSync(join(stubGoBin, "go"), 0o755);
  writeFileSync(
    join(root, "slow-first.check.mjs"),
    'import { appendFileSync } from "node:fs";\nimport { test } from "node:test";\ntest("slow", async () => { await new Promise((r) => setTimeout(r, 150)); appendFileSync("calls.log", "first\\n"); });\n',
  );

  for (const goCmd of [["go", "test", "-c", "./..."], ["go", "test", "-o", "out", "./..."]]) {
    writeSpec(root, spec("gobatch", check("slow-first"), goCmd, check("second")));
    rmSync(join(root, "calls.log"), { force: true });
    const serialGo = runWithEnv(root, { PATH: `${stubGoBin}:${process.env.PATH ?? ""}` }, "--jobs", "2", "gobatch");

    assert.equal(serialGo.status, 0, `${goCmd.join(" ")}: ${serialGo.stderr}`);
    assert.deepEqual(serialGo.calls, ["first", "go-start", "go-end", "second"], `expected serial barrier for ${goCmd.join(" ")}`);
  }
});

test("parallel read-only runs prove overlap, keep output order, and print first failure stdout and stderr", () => {
  const root = repo();

  const waitHelper = [
    'import { existsSync, writeFileSync } from "node:fs";',
    "const [mine, theirs, label, delayMs, outText, errText, exitCode] = process.argv.slice(2);",
    'writeFileSync(mine, "1");',
    "const deadline = Date.now() + 4000;",
    "while (!existsSync(theirs)) {",
    "  if (Date.now() > deadline) { process.stderr.write(`timed out waiting for ${label}\\n`); process.exit(2); }",
    "  await new Promise((r) => setTimeout(r, 20));",
    "}",
    "if (Number(delayMs) > 0) await new Promise((r) => setTimeout(r, Number(delayMs)));",
    "process.stdout.write(`${outText}\\n`);",
    "process.stderr.write(`${errText}\\n`);",
    "process.exit(Number(exitCode));",
  ].join("\n") + "\n";

  const addonTestDir = join(root, "addon", "test");

  mkdirSync(addonTestDir, { recursive: true });
  writeFileSync(join(root, "meet.mjs"), waitHelper);

  const scriptCases: [name: string, args: string][] = [
    ["peer-a", "a.started b.started peer-b 120 STDOUT_PEER_A STDERR_PEER_A 0"],
    ["peer-b", "b.started a.started peer-a 0 STDOUT_PEER_B STDERR_PEER_B 0"],
    ["slow-fail", "fail-a.started fail-b.started fast-fail 120 FIRST_FAIL_STDOUT FIRST_FAIL_STDERR 1"],
    ["fast-fail", "fail-b.started fail-a.started slow-fail 0 SECOND_FAIL_STDOUT SECOND_FAIL_STDERR 1"],
  ];

  for (const [name, scriptArgs] of scriptCases) {
    writeFileSync(join(addonTestDir, `${name}.test.sh`), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} meet.mjs ${scriptArgs}\n`);
  }

  writeSpec(root, spec("order", ["sh", "addon/test/peer-a.test.sh"], ["sh", "addon/test/peer-b.test.sh"]));
  const ordered = run(root, "--jobs", "2", "order");
  const markers = ordered.stdout.split("\n").filter((line) => line.startsWith("Check: "));

  assert.equal(ordered.status, 0, ordered.stderr);
  assert.deepEqual(markers, ["Check: sh addon/test/peer-a.test.sh", "Check: sh addon/test/peer-b.test.sh"]);
  assert.ok(ordered.stdout.includes("STDOUT_PEER_A"), ordered.stdout);
  assert.ok(ordered.stdout.indexOf("STDOUT_PEER_A") < ordered.stdout.indexOf("STDOUT_PEER_B"), ordered.stdout);
  assert.ok(ordered.stderr.includes("STDERR_PEER_A"), ordered.stderr);
  assert.ok(ordered.stderr.indexOf("STDERR_PEER_A") < ordered.stderr.indexOf("STDERR_PEER_B"), ordered.stderr);

  writeSpec(root, spec("first", ["sh", "addon/test/slow-fail.test.sh"]));
  writeSpec(root, spec("second", ["sh", "addon/test/fast-fail.test.sh"]));
  const failed = run(root, "--jobs=2", "first", "second");
  const failMarkers = failed.stdout.split("\n").filter((line) => line.startsWith("Check: "));

  assert.equal(failed.status, 1);
  assert.deepEqual(failMarkers, ["Check: sh addon/test/slow-fail.test.sh"]);
  assert.match(failed.stdout, /FIRST_FAIL_STDOUT/u);
  assert.match(failed.stderr, /FIRST_FAIL_STDERR/u);
  assert.doesNotMatch(failed.stdout, /SECOND_FAIL_STDOUT/u);
  assert.doesNotMatch(failed.stderr, /SECOND_FAIL_STDERR/u);
  assert.match(failed.stderr, /check failed in family first with exit status 1: sh addon\/test\/slow-fail\.test\.sh/u);

  for (const badJobs of [["--jobs", "0", "order"], ["--jobs=-1", "order"], ["--jobs", "abc", "order"], ["--jobs"]]) {
    const bad = run(root, ...badJobs);

    assert.equal(bad.status, 2, `${badJobs.join(" ")}: expected exit 2`);
    assert.match(bad.stderr, /--jobs requires a positive integer/u);
  }
});

function signalPid(pid: number, signal: 0 | "SIGKILL") {
  try {
    process.kill(pid, signal);

    return true;
  } catch {
    return false;
  }
}

function readPidFile(path: string) {
  if (!existsSync(path)) return null;

  const text = readFileSync(path, "utf8").trim();

  if (!/^\d+$/u.test(text)) return null;

  const pid = Number(text);

  return pid > 0 ? pid : null;
}

async function waitForPidFiles(paths: string[], timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const pids: number[] = [];

    for (const path of paths) {
      const pid = readPidFile(path);

      if (pid !== null) pids.push(pid);
    }

    if (pids.length === paths.length) return pids;

    await new Promise((r) => setTimeout(r, 25));
  }

  throw new Error(`timed out waiting for pid files: ${paths.join(", ")}`);
}

test("SIGTERM and SIGINT stop parallel children and grandchildren and exit non-zero", async () => {
  const signals: [sig: NodeJS.Signals, expectedCode: number][] = [
    ["SIGTERM", 143],
    ["SIGINT", 130],
  ];

  for (const [sig, expectedCode] of signals) {
    const root = repo();

    writeFileSync(
      join(root, "hold.mjs"),
      'import { writeFileSync } from "node:fs";\nwriteFileSync(process.argv[2], String(process.pid));\nsetInterval(() => {}, 60000);\n',
    );

    for (const id of ["1", "2"]) {
      writeFileSync(
        join(root, `hold-${id}.test.mjs`),
        [
          'import { spawn } from "node:child_process";',
          'import { writeFileSync } from "node:fs";',
          'import { test } from "node:test";',
          `test("hold ${id}", async () => {`,
          `  const grand = spawn(process.execPath, ["hold.mjs", "gc${id}.pid"], { stdio: "ignore" });`,
          `  writeFileSync("p${id}.pid", String(process.ppid));`,
          `  writeFileSync("c${id}.pid", String(process.pid));`,
          "  await new Promise(() => {});",
          "  grand.kill();",
          "});",
        ].join("\n") + "\n",
      );
    }

    writeSpec(root, spec("sig", ["node", "--test", "hold-1.test.mjs"], ["node", "--test", "hold-2.test.mjs"]));

    const pidFiles = ["p1.pid", "c1.pid", "gc1.pid", "p2.pid", "c2.pid", "gc2.pid"].map((name) => join(root, name));

    const child = spawn("bash", [join(root, "verify", "run.sh"), "--jobs", "2", "sig"], {
      detached: true,
      env: cleanEnv({}),
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stderr = "";
    const watchedPids: number[] = [];

    child.stdout.resume();
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once("exit", (code, signal) => {
        resolve({ code, signal });
      });
    });

    try {
      const pids = await waitForPidFiles(pidFiles, 8000);

      watchedPids.push(...pids);
      child.kill(sig);

      const outcome = await Promise.race([
        exited,
        new Promise<null>((resolve) => {
          setTimeout(() => {
            resolve(null);
          }, 8000);
        }),
      ]);

      assert.notEqual(outcome, null, `${sig}: runner did not exit in time\nstderr:\n${stderr}`);

      const deadline = Date.now() + 3000;

      while (Date.now() < deadline && watchedPids.some((pid) => signalPid(pid, 0))) {
        await new Promise((r) => setTimeout(r, 50));
      }

      const survivors = watchedPids.filter((pid) => signalPid(pid, 0));

      assert.deepEqual(survivors, [], `${sig}: surviving child pids ${survivors.join(", ")}`);
      assert.equal(outcome?.code, expectedCode, `${sig}: expected exit ${expectedCode}, got code=${outcome?.code} signal=${outcome?.signal}\nstderr:\n${stderr}`);
    } finally {
      if (child.pid !== undefined) signalPid(-child.pid, "SIGKILL");

      for (const pid of watchedPids) {
        signalPid(-pid, "SIGKILL");
        signalPid(pid, "SIGKILL");
      }
    }
  }
});

test("manifests reject duplicate JSON object keys while allowing sibling keys and repeated words in strings", () => {
  const alpha = spec("alpha", check("first"));

  const duplicateCases: readonly [label: string, raw: string, keyPattern: RegExp][] = [
    [
      "duplicate top-level key",
      '{"family": "dup", "checks": [["true"]], "checks": [["false"]]}',
      /duplicate JSON key 'checks'/u,
    ],
    [
      "duplicate nested key",
      '{"family": "dup", "checks": [{"argv": ["true"], "env": {"A": "1", "A": "2"}}]}',
      /duplicate JSON key 'A'/u,
    ],
    [
      "unicode-escaped duplicate key",
      '{"family": "dup", "name": "first", "\\u006eame": "second", "checks": [["true"]]}',
      /duplicate JSON key 'name'/u,
    ],
  ];

  for (const [label, raw, keyPattern] of duplicateCases) {
    const result = run(repo(alpha, ["dup", raw]), "--dry-run", "dup");

    assert.equal(result.status, 2, `${label}: expected exit 2, got ${result.status}\nstderr:\n${result.stderr}`);
    assert.deepEqual(result.calls, []);
    assert.match(result.stderr, /dup\.verify\.json is not valid JSON/u, label);
    assert.match(result.stderr, keyPattern, label);
  }

  const validRaw =
    '{"family": "clean", "scope": "checks checks family family", "checks": [{"argv": ["node", "--test", "first.check.mjs"], "env": {"A": "1"}}, {"argv": ["node", "--test", "second.check.mjs"], "env": {"A": "2"}}]}';

  const valid = run(repo(["clean", validRaw]), "--dry-run", "clean");

  assert.equal(valid.status, 0, valid.stderr);
});

test("shared counted node test runner passes on matching tests, fails on zero matches, and rejects incomplete count JSON", () => {
  const root = repo();
  const counterScript = join(root, ".github", "scripts", "run-counted-node-test.mjs");

  const passRun = spawnSync(
    process.execPath,
    [counterScript, "--test-name-pattern=first", join(root, "first.check.mjs")],
    { cwd: root, encoding: "utf8", env: cleanEnv({}) },
  );

  assert.equal(passRun.status, 0, passRun.stdout + passRun.stderr);

  const zeroRun = spawnSync(
    process.execPath,
    [counterScript, "--test-name-pattern=never_matches_anything", join(root, "first.check.mjs")],
    { cwd: root, encoding: "utf8", env: cleanEnv({}) },
  );

  assert.equal(zeroRun.status, 1, zeroRun.stdout + zeroRun.stderr);
  assert.match(zeroRun.stderr, /matched zero passing tests/u);

  const summaryCheck = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      [
        'import assert from "node:assert/strict";',
        `import { validateCountSummary } from ${JSON.stringify(TEST_COUNTER.href)};`,
        "for (const raw of [",
        '  \'{"sawSummary":true}\',',
        '  \'{"sawSummary":true,"passed":0,"skipped":0,"todo":0}\',',
        '  \'{"sawSummary":true,"passed":1.5,"skipped":0,"todo":0}\',',
        '  \'{"sawSummary":true,"passed":"1","skipped":0,"todo":0}\',',
        '  \'{"sawSummary":false,"passed":1,"skipped":0,"todo":0}\',',
        '  \'{"sawSummary":"true","passed":1,"skipped":0,"todo":0}\',',
        '  \'{"sawSummary":true,"passed":1,"skipped":-1,"todo":0}\',',
        '  "not-json",',
        '  "[]",',
        '  "null",',
        "]) {",
        "  assert.equal(validateCountSummary(raw).ok, false, `expected ${raw} to fail closed`);",
        "}",
        'assert.equal(validateCountSummary(\'{"sawSummary":true,"passed":1,"skipped":0,"todo":0}\').ok, true);',
      ].join("\n"),
    ],
    { cwd: root, encoding: "utf8", env: cleanEnv({}) },
  );

  assert.equal(summaryCheck.status, 0, summaryCheck.stdout + summaryCheck.stderr);
});

test("node --test pattern spellings reuse canonically and agent types invalidates only affected checks", () => {
  const root = repo(
    spec(
      "alpha",
      ["actionlint", "-config-file", ".github/actionlint.yaml", ".github/workflows/ci.yml"],
      ["node", "tools/infra-contract/check.ts"],
      ["node", "--test", "--test-name-pattern", "first", "first.check.mjs"],
      ["node", "--test", "--test-name-pattern=first", "first.check.mjs"],
      ["node", "--test", "--test_name_pattern", "first", "first.check.mjs"],
      ["node", "--test", "--test-name-pattern", "second", "first.check.mjs"],
      ["node", "--test", "--test-name-pattern=schema", "apps/bot/test/core/data.test.ts"],
      ["npm", "run", "types", "--workspace", "@tiger/agent"],
      ["node", "tools/infra-contract/check.ts"],
      ["node", "--test", "--test-name-pattern=first", "first.check.mjs"],
      ["actionlint", "-config-file", ".github/actionlint.yaml", ".github/workflows/ci.yml"],
      ["node", "--test", "--test-name-pattern", "schema", "apps/bot/test/core/data.test.ts"],
    ),
  );

  const result = run(root, "--dry-run", "alpha");

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split("\n"), [
    "Check: actionlint -config-file .github/actionlint.yaml .github/workflows/ci.yml",
    "Check: node tools/infra-contract/check.ts",
    "Check: node --test --test-name-pattern first first.check.mjs",
    "Reuse: node --test --test-name-pattern=first first.check.mjs",
    "Reuse: node --test --test_name_pattern first first.check.mjs",
    "Check: node --test --test-name-pattern second first.check.mjs",
    "Check: node --test --test-name-pattern=schema apps/bot/test/core/data.test.ts",
    "Check: npm run types --workspace @tiger/agent",
    "Check: node tools/infra-contract/check.ts",
    "Check: node --test --test-name-pattern=first first.check.mjs",
    "Reuse: actionlint -config-file .github/actionlint.yaml .github/workflows/ci.yml",
    "Reuse: node --test --test-name-pattern schema apps/bot/test/core/data.test.ts",
  ]);
});

test("node --test pattern flags do not reuse space-separated dash-prefixed values rejected by Node", () => {
  const root = repo();

  writeFileSync(
    join(root, "dash.check.mjs"),
    [
      'import { appendFileSync } from "node:fs";',
      'import { test } from "node:test";',
      'test("--foo", () => { appendFileSync("calls.log", "dash-foo\\n"); });',
      'test("other", () => { appendFileSync("calls.log", "other\\n"); });',
      "",
    ].join("\n"),
  );

  writeSpec(
    root,
    spec(
      "dash",
      ["node", "--test", "--test-name-pattern=--foo", "dash.check.mjs"],
      ["node", "--test", "--test-name-pattern", "--foo", "dash.check.mjs"],
    ),
  );

  const dryRun = run(root, "--dry-run", "dash");

  assert.equal(dryRun.status, 0, dryRun.stderr);
  assert.deepEqual(dryRun.stdout.trim().split("\n"), [
    "Check: node --test --test-name-pattern=--foo dash.check.mjs",
    "Check: node --test --test-name-pattern --foo dash.check.mjs",
  ]);

  const executed = run(root, "dash");

  assert.equal(executed.status, 1, `expected exit 1, got ${executed.status}\nstdout:\n${executed.stdout}\nstderr:\n${executed.stderr}`);
  assert.deepEqual(executed.calls, ["dash-foo"]);
  assert.doesNotMatch(executed.stdout, /^Reuse:/mu);
  assert.match(executed.stderr, /check failed in family dash with exit status 9:/u);

  writeSpec(
    root,
    spec(
      "dashskip",
      ["node", "--test", "--test-skip-pattern=--foo", "dash.check.mjs"],
      ["node", "--test", "--test-skip-pattern", "--foo", "dash.check.mjs"],
    ),
  );

  const skipDryRun = run(root, "--dry-run", "dashskip");

  assert.equal(skipDryRun.status, 0, skipDryRun.stderr);
  assert.deepEqual(skipDryRun.stdout.trim().split("\n"), [
    "Check: node --test --test-skip-pattern=--foo dash.check.mjs",
    "Check: node --test --test-skip-pattern --foo dash.check.mjs",
  ]);
});
