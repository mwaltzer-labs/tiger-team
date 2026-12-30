import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const RUNNER = new URL("../../../verify/run.sh", import.meta.url);

const TEST_COUNTER = new URL("../../../.github/scripts/run-counted-node-test.mjs", import.meta.url);

const REPO = new URL("../../../", import.meta.url);

const roots: string[] = [];

after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function repo(...checks: unknown[]) {
  const root = mkdtempSync(join(tmpdir(), "verify-covered-"));

  roots.push(root);
  mkdirSync(join(root, "verify"));
  mkdirSync(join(root, ".github", "scripts"), { recursive: true });
  mkdirSync(join(root, "apps/bot/test"), { recursive: true });
  mkdirSync(join(root, "addon"));
  copyFileSync(RUNNER, join(root, "verify", "run.sh"));
  copyFileSync(TEST_COUNTER, join(root, ".github", "scripts", "run-counted-node-test.mjs"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { test: "node --test apps/bot/test/*.test.ts" } }));
  writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ include: ["apps/bot/**/*.ts"] }));
  writeFileSync(join(root, "apps/bot/test/other.test.ts"), 'import { test } from "node:test";\ntest("other", () => {});\n');
  writeFileSync(
    join(root, "addon/check.sh"),
    "run lua addon/test/store.test.lua\nrun lua addon/test/client.test.lua addon/TigerQuartermaster\n",
  );
  writeFileSync(join(root, "unique.check.mjs"), 'import { test } from "node:test";\ntest("unique", () => {});\n');
  writeFileSync(join(root, "verify", "alpha.verify.json"), JSON.stringify({ family: "alpha", checks }));

  return root;
}

function verify(root: string, ...args: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== "NODE_TEST_CONTEXT"));
  const done = spawnSync("bash", [join(root, "verify", "run.sh"), ...args], { encoding: "utf8", env });

  return { status: done.status, lines: done.stdout.split("\n").filter(Boolean), stderr: done.stderr };
}

const covered = ["npm", "run", "check:docs"];

const coveredTest = ["node", "--test", "apps/bot/test/other.test.ts"];

const unique = ["node", "--test", "unique.check.mjs"];

test("a check that another CI job runs is left out and a unique check is kept", () => {
  const result = verify(repo(covered, coveredTest, unique), "--dry-run", "--skip-covered");

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.lines, ["Covered: npm run check:docs", "Covered: node --test apps/bot/test/other.test.ts", "Check: node --test unique.check.mjs"]);
});

test("without the flag every check stays", () => {
  const result = verify(repo(covered, coveredTest, unique), "--dry-run");

  assert.deepEqual(result.lines, ["Check: npm run check:docs", "Check: node --test apps/bot/test/other.test.ts", "Check: node --test unique.check.mjs"]);
});

test("a test file that no CI job lists, or a check with its own environment, is kept", () => {
  const other = { argv: coveredTest, env: { LOOT_SIM_REQUIRE_LUA: "1" } };
  const result = verify(repo(["node", "--test", "apps/relay/other.test.ts"], other), "--dry-run", "--skip-covered");

  assert.deepEqual(result.lines, ["Check: node --test apps/relay/other.test.ts", "Check: LOOT_SIM_REQUIRE_LUA=1 node --test apps/bot/test/other.test.ts"]);
});

test("a covered check does not run, and a unique check that fails still fails the run", () => {
  const passing = verify(repo(covered, unique), "--skip-covered");

  assert.equal(passing.status, 0, passing.stderr);
  assert.deepEqual(passing.lines.filter((line) => line.startsWith("Covered:") || line.startsWith("Check:")), ["Covered: npm run check:docs", "Check: node --test unique.check.mjs"]);

  const failing = verify(repo(covered, ["node", "-e", "process.exit(3)"]), "--skip-covered");

  assert.equal(failing.status, 1);
  assert.match(failing.stderr, /exit status 3/u);
});

test("a filtered test that matches nothing still fails when the flag is set", () => {
  const result = verify(repo(["node", "--test", "--test-name-pattern=nothing matches this", "unique.check.mjs"]), "--skip-covered");

  assert.equal(result.status, 1);
  assert.match(result.stderr, /ran 0 passing tests/u);
});

test("a test file that does not exist is kept so the missing file still fails the run", () => {
  const result = verify(repo(["node", "--test", "apps/bot/test/missing.test.ts"]), "--dry-run", "--skip-covered");

  assert.deepEqual(result.lines, ["Check: node --test apps/bot/test/missing.test.ts"]);
});

test("a name filter is kept unless another CI job runs the same filter", () => {
  const result = verify(
    repo(
      ["node", "--test", "--test-name-pattern=other", "apps/bot/test/other.test.ts"],
      ["node", "--test", "--test-skip-pattern", "other", "apps/bot/test/other.test.ts"],
    ),
    "--dry-run",
    "--skip-covered",
  );

  assert.deepEqual(result.lines, [
    "Check: node --test --test-name-pattern=other apps/bot/test/other.test.ts",
    "Check: node --test --test-skip-pattern other apps/bot/test/other.test.ts",
  ]);
});

test("the addon checks are left out only when the CI addon job runs", () => {
  const checks = [["sh", "addon/check.sh"], ["lua", "addon/test/store.test.lua"]];
  const without = verify(repo(...checks), "--dry-run", "--skip-covered");
  const within = verify(repo(...checks), "--dry-run", "--skip-covered", "--addon-job");

  assert.deepEqual(without.lines, ["Check: sh addon/check.sh", "Check: lua addon/test/store.test.lua"]);
  assert.deepEqual(within.lines, ["Covered: sh addon/check.sh", "Covered: lua addon/test/store.test.lua"]);
});

test("in this repository the flag leaves the events screenshots and the lifecycle family decides the rest", () => {
  const all = verify(REPO.pathname, "--dry-run");
  const skipped = verify(REPO.pathname, "--dry-run", "--skip-covered", "--addon-job", "--uploader-job");
  const kept = skipped.lines.filter((line) => line.startsWith("Check:"));
  const left = skipped.lines.filter((line) => line.startsWith("Covered:"));

  assert.equal(kept.length + left.length, all.lines.length);
  assert.ok(kept.includes("Check: bash apps/site/test/events/run.sh"));
  assert.ok(kept.includes("Check: node --test tools/conformance/test/vectors.test.ts"));
  assert.ok(left.some(line => line.startsWith("Covered: node --test ") && line.includes("apps/bot/test/cartridge-removal.test.ts")));
  assert.ok(left.includes("Covered: node tools/lifecycle-models/run.ts"));
  assert.ok(left.includes("Covered: sh tools/coherence/check.sh"));
  assert.ok(left.includes("Covered: npm run test:tear"));
  assert.ok(kept.length < all.lines.length / 4);
});

test("in this repository --skip-addon-scope and --skip-uploader-scope exclude addon/check.sh, Lua, and Go uploader checks while keeping site and bot checks", () => {
  const scoped = verify(REPO.pathname, "--dry-run", "--skip-covered", "--skip-addon-scope", "--skip-uploader-scope");

  assert.equal(scoped.status, 0, scoped.stderr);
  const kept = scoped.lines.filter(line => line.startsWith("Check:"));

  assert.ok(kept.includes("Check: bash apps/site/test/events/run.sh"));
  assert.ok(kept.includes("Check: node tools/architecture/check.ts"));
  assert.ok(kept.includes("Check: node tools/infra-contract/check.ts"));
  assert.ok(kept.includes("Check: node --test tools/conformance/test/vectors.test.ts"));
  assert.ok(kept.some(line => line.includes("actionlint")));

  for (const forbidden of ["addon/check.sh", "lua addon/test/", "luac -p addon/", "luacheck ", "go -C tools/qm-uploader", "go test -C tools/qm-uploader", "gofmt -l tools/qm-uploader"]) {
    assert.equal(kept.some(line => line.includes(forbidden)), false, `scoped verify unexpectedly kept ${forbidden}`);
  }
});

test("skip-addon-scope and skip-uploader-scope validate flag contracts and still fail on broken non-scoped checks", () => {
  const checks = [
    ["sh", "addon/check.sh"],
    ["lua", "addon/test/client.test.lua", "addon/TigerQuartermaster", "filter", "status refreshes"],
    ["go", "-C", "tools/qm-uploader", "test", "-run", "^TestExample$", "./..."],
    { argv: ["timeout", "600", "go", "-C", "tools/qm-uploader", "vet", "./..."], env: { GOOS: "windows", GOARCH: "amd64" } },
    ["node", "-e", "process.exit(4)"],
  ];

  const root = repo(...checks);

  const badCombos: readonly (readonly string[])[] = [
    ["--skip-covered", "--addon-job", "--skip-addon-scope"],
    ["--skip-covered", "--uploader-job", "--skip-uploader-scope"],
    ["--skip-addon-scope"],
    ["--skip-uploader-scope"],
  ];

  for (const flags of badCombos) {
    const invalid = verify(root, "--dry-run", ...flags);

    assert.equal(invalid.status, 2, `${flags.join(" ")}: ${invalid.stderr}`);
  }

  const dry = verify(root, "--dry-run", "--skip-covered", "--skip-addon-scope", "--skip-uploader-scope");

  assert.equal(dry.status, 0, dry.stderr);
  assert.deepEqual(dry.lines.filter(line => line.startsWith("Check:")), ["Check: node -e process.exit(4)"]);

  const failed = verify(root, "--skip-covered", "--skip-addon-scope", "--skip-uploader-scope");

  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /exit status 4/u);
});

test("in this repository the infra contract check follows a type generation check that the flag keeps", () => {
  const lines = verify(REPO.pathname, "--dry-run", "--skip-covered", "infra-contract").lines;
  const types = lines.indexOf("Check: npm run types --workspace @tiger/agent");

  assert.ok(types >= 0);
  assert.ok(types < lines.indexOf("Check: node tools/infra-contract/check.ts"));
});

test("filtered and coherence Lua checks are never skipped under --skip-covered --addon-job", () => {
  const checks = [
    ["lua", "addon/test/client.test.lua", "addon/TigerQuartermaster"],
    ["lua", "addon/test/client.test.lua", "addon/TigerQuartermaster", "filter", "status refreshes"],
    ["lua", "addon/test/client.test.lua", "addon/TigerQuartermaster", "--coherence", "Give checks"],
  ];

  const result = verify(repo(...checks), "--dry-run", "--skip-covered", "--addon-job");

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.lines, [
    "Covered: lua addon/test/client.test.lua addon/TigerQuartermaster",
    "Check: lua addon/test/client.test.lua addon/TigerQuartermaster filter status refreshes",
    "Check: lua addon/test/client.test.lua addon/TigerQuartermaster --coherence Give checks",
  ]);
});

test("scoped npm run lint targets must exist on disk to be marked covered", () => {
  const checks = [
    ["npm", "run", "lint"],
    ["npm", "run", "lint", "--", "apps/bot/test/other.test.ts"],
    ["npm", "run", "lint", "--", "--deny-warnings", "apps/bot/test/other.test.ts"],
    ["npm", "run", "lint", "--", "--deny-warnings=false", "apps/bot/test/other.test.ts"],
    ["npm", "run", "lint", "--", "apps/bot/test/missing.test.ts"],
    ["npm", "run", "lint", "--", "apps/bot/test/other.test.ts", "apps/bot/test/missing.test.ts"],
    ["npm", "run", "lint", "--", "--deny-warnings", "node_modules/pkg/index.js"],
    ["npm", "run", "lint", "--", ".ignored-dir/file.ts"],
  ];

  const root = repo(...checks);

  mkdirSync(join(root, "node_modules/pkg"), { recursive: true });
  writeFileSync(join(root, "node_modules/pkg/index.js"), "export const x = 1;\n");
  mkdirSync(join(root, ".ignored-dir"), { recursive: true });
  writeFileSync(join(root, ".ignored-dir/file.ts"), "export const y = 1;\n");
  writeFileSync(join(root, ".gitignore"), ".ignored-dir/\nnode_modules/\n");
  spawnSync("git", ["init", "-q"], { cwd: root });

  const result = verify(root, "--dry-run", "--skip-covered");

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.lines, [
    "Covered: npm run lint",
    "Covered: npm run lint -- apps/bot/test/other.test.ts",
    "Covered: npm run lint -- --deny-warnings apps/bot/test/other.test.ts",
    "Check: npm run lint -- --deny-warnings=false apps/bot/test/other.test.ts",
    "Check: npm run lint -- apps/bot/test/missing.test.ts",
    "Check: npm run lint -- apps/bot/test/other.test.ts apps/bot/test/missing.test.ts",
    "Check: npm run lint -- --deny-warnings node_modules/pkg/index.js",
    "Check: npm run lint -- .ignored-dir/file.ts",
  ]);
});

test("filtered go test -run checks are never skipped under --skip-covered and unfiltered go checks require --uploader-job", () => {
  const checks = [
    ["go", "-C", "tools/qm-uploader", "vet", "./..."],
    ["go", "-C", "tools/qm-uploader", "test", "./..."],
    ["go", "-C", "tools/qm-uploader", "test", "-run", "^TestExample$", "./..."],
    ["go", "-C", "tools/qm-uploader", "test", "-run=^TestExample$", "./internal/installer"],
    ["go", "test", "-C", "tools/qm-uploader", "-run", "^TestExample$", "./internal/installer"],
  ];

  const root = repo(...checks);
  const withoutFlag = verify(root, "--dry-run", "--skip-covered");

  assert.equal(withoutFlag.status, 0, withoutFlag.stderr);
  assert.ok(withoutFlag.lines.every(line => line.startsWith("Check:")), "without --uploader-job, verify must not assume build-uploader ran");

  const result = verify(root, "--dry-run", "--skip-covered", "--uploader-job");

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.lines, [
    "Covered: go -C tools/qm-uploader vet ./...",
    "Covered: go -C tools/qm-uploader test ./...",
    "Check: go -C tools/qm-uploader test -run ^TestExample$ ./...",
    "Check: go -C tools/qm-uploader test -run=^TestExample$ ./internal/installer",
    "Check: go test -C tools/qm-uploader -run ^TestExample$ ./internal/installer",
  ]);
});

test("go test -run checks fail when output contains [no tests to run] or testing: warning: no tests to run in serial and parallel runs", () => {
  const root = repo(
    ["go", "test", "-run", "^TestMatched$", "./..."],
    ["go", "test", "-run", "^TestMissing$", "./..."],
  );

  const binDir = join(root, "bin");

  mkdirSync(binDir, { recursive: true });
  writeFileSync(
    join(binDir, "go"),
    [
      "#!/bin/sh",
      'if [ "$1" = "env" ] && [ "$2" = "GOFLAGS" ]; then exit 0; fi',
      'case " $* " in',
      '  *" ^TestMissing$ "*) printf "ok  \\texample.com/pkg\\t0.001s [no tests to run]\\n" ;;',
      '  *" ^TestLocalWarn$ "*) printf "testing: warning: no tests to run\\nPASS\\nok  \\texample.com/pkg\\t0.001s\\n" ;;',
      '  *) printf "ok  \\texample.com/pkg\\t0.001s\\n" ;;',
      "esac",
      "exit 0",
    ].join("\n") + "\n",
  );
  chmodSync(join(binDir, "go"), 0o755);

  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== "NODE_TEST_CONTEXT"));
  const env = { ...baseEnv, PATH: `${binDir}:${process.env.PATH ?? ""}` };

  for (const jobs of ["1", "2"]) {
    const failed = spawnSync("bash", [join(root, "verify", "run.sh"), "--jobs", jobs, "alpha"], { encoding: "utf8", env });

    assert.equal(failed.status, 1, `jobs=${jobs}: ${failed.stdout}\n${failed.stderr}`);
    assert.match(failed.stderr, /\[no tests to run\]/u);
  }

  writeFileSync(
    join(root, "verify", "alpha.verify.json"),
    JSON.stringify({
      family: "alpha",
      checks: [
        ["go", "test", "-run", "^TestMatched$", "./..."],
        ["go", "test", "-v", "-run", "^TestLocalWarn$"],
      ],
    }),
  );

  for (const jobs of ["1", "2"]) {
    const localWarnFailed = spawnSync("bash", [join(root, "verify", "run.sh"), "--jobs", jobs, "alpha"], { encoding: "utf8", env });

    assert.equal(localWarnFailed.status, 1, `local warn jobs=${jobs}: ${localWarnFailed.stdout}\n${localWarnFailed.stderr}`);
    assert.match(localWarnFailed.stderr, /testing: warning: no tests to run/u);
  }

  writeFileSync(
    join(root, "verify", "alpha.verify.json"),
    JSON.stringify({ family: "alpha", checks: [["go", "test", "-run", "^TestMatched$", "./..."]] }),
  );
  const passed = spawnSync("bash", [join(root, "verify", "run.sh"), "--jobs", "1", "alpha"], { encoding: "utf8", env });

  assert.equal(passed.status, 0, passed.stderr);
});

test("vitest checks with filter flags, unknown flags, or missing paths are never skipped under --skip-covered", () => {
  const prefix = ["node", "node_modules/vitest/vitest.mjs", "run", "--config", "tools/vitest.effect.config.ts"];

  const checks = [
    [...prefix, "apps/bot/test/effect/ok.effect.test.ts"],
    [...prefix, "-t", "never_matches", "apps/bot/test/effect/ok.effect.test.ts"],
    [...prefix, "-t=never_matches", "apps/bot/test/effect/ok.effect.test.ts"],
    [...prefix, "--testNamePattern", "never_matches", "apps/bot/test/effect/ok.effect.test.ts"],
    [...prefix, "--testNamePattern=never_matches", "apps/bot/test/effect/ok.effect.test.ts"],
    [...prefix, "--passWithNoTests", "apps/bot/test/effect/ok.effect.test.ts"],
    [...prefix, "--unknown-flag", "apps/bot/test/effect/ok.effect.test.ts"],
    [...prefix, "apps/bot/test/effect/missing.effect.test.ts"],
  ];

  const root = repo(...checks);

  mkdirSync(join(root, "tools"), { recursive: true });
  mkdirSync(join(root, "apps/bot/test/effect"), { recursive: true });
  writeFileSync(
    join(root, "tools/vitest.effect.config.ts"),
    'export default { test: { include: ["apps/*/test/effect/**/*.effect.test.ts"] } };\n',
  );
  writeFileSync(join(root, "apps/bot/test/effect/ok.effect.test.ts"), 'import { it } from "vitest";\nit("ok", () => {});\n');

  const result = verify(root, "--dry-run", "--skip-covered");

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.lines, [
    `Covered: ${prefix.join(" ")} apps/bot/test/effect/ok.effect.test.ts`,
    `Check: ${prefix.join(" ")} -t never_matches apps/bot/test/effect/ok.effect.test.ts`,
    `Check: ${prefix.join(" ")} -t=never_matches apps/bot/test/effect/ok.effect.test.ts`,
    `Check: ${prefix.join(" ")} --testNamePattern never_matches apps/bot/test/effect/ok.effect.test.ts`,
    `Check: ${prefix.join(" ")} --testNamePattern=never_matches apps/bot/test/effect/ok.effect.test.ts`,
    `Check: ${prefix.join(" ")} --passWithNoTests apps/bot/test/effect/ok.effect.test.ts`,
    `Check: ${prefix.join(" ")} --unknown-flag apps/bot/test/effect/ok.effect.test.ts`,
    `Check: ${prefix.join(" ")} apps/bot/test/effect/missing.effect.test.ts`,
  ]);
});

test("vitest checks fail when zero tests pass across run forms, it.skip, and reporter or outputFile options", () => {
  const vitestBin = join(fileURLToPath(REPO), "node_modules/vitest/vitest.mjs");
  const root = repo();

  writeFileSync(join(root, "vitest.config.mjs"), 'export default { test: { environment: "node", reporters: ["verbose"] } };\n');
  writeFileSync(
    join(root, "passing.test.ts"),
    'import { it, expect } from "vitest";\nit("runs one", () => { expect(1 + 1).toBe(2); });\n',
  );
  writeFileSync(
    join(root, "all-skipped.test.ts"),
    'import { it } from "vitest";\nit.skip("only skipped", () => {});\n',
  );

  const zeroPassChecks: [string, string[]][] = [
    ["unmatched testNamePattern", ["node", vitestBin, "run", "--config", "vitest.config.mjs", "--testNamePattern=never_matches", "passing.test.ts"]],
    ["it.skip with run first", ["node", vitestBin, "run", "--config", "vitest.config.mjs", "all-skipped.test.ts"]],
    ["it.skip with --run flag", ["node", vitestBin, "--run", "--config", "vitest.config.mjs", "all-skipped.test.ts"]],
    ["it.skip with reordered run", ["node", vitestBin, "--config", "vitest.config.mjs", "run", "all-skipped.test.ts"]],
    ["it.skip with --reporter=json --outputFile", ["node", vitestBin, "run", "--config", "vitest.config.mjs", "--reporter=json", "--outputFile=skip-bare.json", "all-skipped.test.ts"]],
    ["it.skip with --reporter=json --outputFile.json", ["node", vitestBin, "run", "--config", "vitest.config.mjs", "--reporter=json", "--outputFile.json=skip-dot.json", "all-skipped.test.ts"]],
    ["it.skip with --reporter=tap --outputFile", ["node", vitestBin, "run", "--config", "vitest.config.mjs", "--reporter=tap", "--outputFile=skip.tap", "all-skipped.test.ts"]],
    ["it.skip with --reporter=json only", ["node", vitestBin, "run", "--config", "vitest.config.mjs", "--reporter=json", "all-skipped.test.ts"]],
  ];

  for (const [label, command] of zeroPassChecks) {
    writeFileSync(
      join(root, "verify/alpha.verify.json"),
      JSON.stringify({ family: "alpha", checks: [command] }),
    );
    const failed = verify(root, "alpha");

    assert.equal(failed.status, 1, `${label}: ${failed.lines.join("\n")}\n${failed.stderr}`);
    assert.match(failed.stderr, /vitest ran 0 passing tests/u, `${label}: ${failed.stderr}`);
  }

  const passingChecks: [string, string[]][] = [
    ["default run", ["node", vitestBin, "run", "--config", "vitest.config.mjs", "passing.test.ts"]],
    ["--run flag", ["node", vitestBin, "--run", "--config", "vitest.config.mjs", "passing.test.ts"]],
    ["reordered run", ["node", vitestBin, "--config", "vitest.config.mjs", "run", "passing.test.ts"]],
    ["--reporter=json --outputFile", ["node", vitestBin, "run", "--config", "vitest.config.mjs", "--reporter=json", "--outputFile=pass-bare.json", "passing.test.ts"]],
    ["--reporter=json --outputFile.json", ["node", vitestBin, "run", "--config", "vitest.config.mjs", "--reporter=json", "--outputFile.json=pass-dot.json", "passing.test.ts"]],
    ["--reporter=tap --outputFile", ["node", vitestBin, "run", "--config", "vitest.config.mjs", "--reporter=tap", "--outputFile=pass.tap", "passing.test.ts"]],
    ["--reporter=json only", ["node", vitestBin, "run", "--config", "vitest.config.mjs", "--reporter=json", "passing.test.ts"]],
  ];

  for (const [label, command] of passingChecks) {
    writeFileSync(
      join(root, "verify/alpha.verify.json"),
      JSON.stringify({ family: "alpha", checks: [command] }),
    );
    const passed = verify(root, "alpha");

    assert.equal(passed.status, 0, `${label}: ${passed.lines.join("\n")}\n${passed.stderr}`);
  }

  mkdirSync(join(root, "sub"), { recursive: true });
  writeFileSync(
    join(root, "sub/vitest.config.mjs"),
    `export default { root: ${JSON.stringify(join(root, "sub"))}, test: { environment: "node", reporters: ["verbose"] } };\n`,
  );
  writeFileSync(
    join(root, "sub/all-skipped.test.ts"),
    'import { it } from "vitest";\nit.skip("only skipped in sub", () => {});\n',
  );
  writeFileSync(join(root, "stale-report.json"), JSON.stringify({ numPassedTests: 1, numPendingTests: 0, numTodoTests: 0 }));
  writeFileSync(
    join(root, "verify/alpha.verify.json"),
    JSON.stringify({
      family: "alpha",
      checks: [["node", vitestBin, "run", "--config", "sub/vitest.config.mjs", "--reporter=json", "--outputFile=stale-report.json", "all-skipped.test.ts"]],
    }),
  );
  const staleMasked = verify(root, "alpha");

  assert.equal(staleMasked.status, 1, `stale report in cwd: ${staleMasked.lines.join("\n")}\n${staleMasked.stderr}`);
  assert.match(staleMasked.stderr, /vitest ran 0 passing tests/u);

  mkdirSync(join(root, "node_modules/.bin"), { recursive: true });
  symlinkSync(join(fileURLToPath(REPO), "node_modules/.bin/vitest"), join(root, "node_modules/.bin/vitest"));
  const repoBin = join(fileURLToPath(REPO), "node_modules/.bin");
  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== "NODE_TEST_CONTEXT"));
  const vitestEnv = { ...baseEnv, PATH: `${repoBin}:${process.env.PATH ?? ""}` };

  const wrappedVitestZero: [string, string[]][] = [
    ["npx --no-install vitest", ["npx", "--no-install", "vitest", "run", "--config", "vitest.config.mjs", "all-skipped.test.ts"]],
    ["npm exec -- vitest", ["npm", "exec", "--", "vitest", "run", "--config", "vitest.config.mjs", "all-skipped.test.ts"]],
  ];

  for (const [label, command] of wrappedVitestZero) {
    writeFileSync(
      join(root, "verify/alpha.verify.json"),
      JSON.stringify({ family: "alpha", checks: [command] }),
    );
    const failed = spawnSync("bash", [join(root, "verify", "run.sh"), "alpha"], { encoding: "utf8", env: vitestEnv });

    assert.equal(failed.status, 1, `${label}: ${failed.stdout}\n${failed.stderr}`);
    assert.match(failed.stderr, /vitest ran 0 passing tests/u, `${label}: ${failed.stderr}`);
  }

  const wrappedVitestPass: [string, string[]][] = [
    ["npx --no-install vitest pass", ["npx", "--no-install", "vitest", "run", "--config", "vitest.config.mjs", "passing.test.ts"]],
    ["npm exec -- vitest pass", ["npm", "exec", "--", "vitest", "run", "--config", "vitest.config.mjs", "passing.test.ts"]],
  ];

  for (const [label, command] of wrappedVitestPass) {
    writeFileSync(
      join(root, "verify/alpha.verify.json"),
      JSON.stringify({ family: "alpha", checks: [command] }),
    );
    const passed = spawnSync("bash", [join(root, "verify", "run.sh"), "alpha"], { encoding: "utf8", env: vitestEnv });

    assert.equal(passed.status, 0, `${label}: ${passed.stdout}\n${passed.stderr}`);
  }
});

test("go checks with non-CI flags, -skip, bare paths, missing dirs, or non-test dirs are never skipped under --skip-covered", () => {
  const checks = [
    ["go", "-C", "tools/qm-uploader", "vet", "./..."],
    ["go", "-C", "tools/qm-uploader", "test", "./..."],
    ["go", "-C", "tools/qm-uploader", "vet", "./internal/ok"],
    ["go", "-C", "tools/qm-uploader", "test", "./internal/ok"],
    ["go", "-C", "tools/qm-uploader", "test", "-count=1", "./internal/ok"],
    ["go", "-C", "tools/qm-uploader", "vet", "internal/ok"],
    ["go", "-C", "tools/qm-uploader", "test", "internal/ok"],
    ["go", "-C", "tools/qm-uploader", "vet", "./internal/fixture"],
    ["go", "-C", "tools/qm-uploader", "test", "./internal/fixture"],
    ["go", "-C", "tools/qm-uploader", "test", "./internal/benchonly"],
    ["go", "-C", "tools/qm-uploader", "test", "./internal/testmainonly"],
    ["go", "-C", "tools/qm-uploader", "test", "./internal/exampleonly"],
    ["go", "-C", "tools/qm-uploader", "test", "./internal/fuzzok"],
    ["go", "-C", "tools/qm-uploader", "test", "./internal/empty"],
    ["go", "-C", "tools/qm-uploader", "vet", "./internal/missing"],
    ["go", "-C", "tools/qm-uploader", "test", "./internal/missing"],
    ["go", "-C", "tools/qm-uploader", "test", "-tags=extra", "./..."],
    ["go", "-C", "tools/qm-uploader", "test", "-race", "./..."],
    ["go", "-C", "tools/qm-uploader", "test", "-c", "./..."],
    ["go", "-C", "tools/qm-uploader", "test", "-skip", ".", "./..."],
    ["go", "-C", "tools/qm-uploader", "test", "--skip=.", "./..."],
    ["go", "-C", "tools/qm-uploader", "test", "-test.skip", ".", "./..."],
    ["go", "-C", "tools/qm-uploader", "test", "--test.skip=.", "./..."],
  ];

  const root = repo(...checks);

  mkdirSync(join(root, "tools/qm-uploader/internal/ok"), { recursive: true });
  writeFileSync(
    join(root, "tools/qm-uploader/internal/ok/ok_test.go"),
    'package ok\nimport "testing"\nfunc TestOk(t *testing.T) {}\n',
  );
  mkdirSync(join(root, "tools/qm-uploader/internal/fixture"), { recursive: true });
  writeFileSync(
    join(root, "tools/qm-uploader/internal/fixture/fixture_test.go"),
    "package fixture\nfunc helper() {}\n",
  );
  mkdirSync(join(root, "tools/qm-uploader/internal/benchonly"), { recursive: true });
  writeFileSync(
    join(root, "tools/qm-uploader/internal/benchonly/bench_test.go"),
    'package benchonly\nimport "testing"\nfunc BenchmarkOnly(b *testing.B) {}\n',
  );
  mkdirSync(join(root, "tools/qm-uploader/internal/testmainonly"), { recursive: true });
  writeFileSync(
    join(root, "tools/qm-uploader/internal/testmainonly/main_test.go"),
    'package testmainonly\nimport "testing"\nfunc TestMain(m *testing.M) {}\n',
  );
  mkdirSync(join(root, "tools/qm-uploader/internal/exampleonly"), { recursive: true });
  writeFileSync(
    join(root, "tools/qm-uploader/internal/exampleonly/example_test.go"),
    "package exampleonly\nfunc ExampleOnly() {}\n",
  );
  mkdirSync(join(root, "tools/qm-uploader/internal/fuzzok"), { recursive: true });
  writeFileSync(
    join(root, "tools/qm-uploader/internal/fuzzok/fuzz_test.go"),
    'package fuzzok\nimport "testing"\nfunc FuzzOk(f *testing.F) {}\n',
  );
  mkdirSync(join(root, "tools/qm-uploader/internal/empty"), { recursive: true });
  writeFileSync(join(root, "tools/qm-uploader/internal/empty/empty.go"), "package empty\n");

  const result = verify(root, "--dry-run", "--skip-covered", "--uploader-job");

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.lines, [
    "Covered: go -C tools/qm-uploader vet ./...",
    "Covered: go -C tools/qm-uploader test ./...",
    "Covered: go -C tools/qm-uploader vet ./internal/ok",
    "Covered: go -C tools/qm-uploader test ./internal/ok",
    "Covered: go -C tools/qm-uploader test -count=1 ./internal/ok",
    "Covered: go -C tools/qm-uploader vet ./internal/fixture",
    "Covered: go -C tools/qm-uploader test ./internal/fuzzok",
    "Check: go -C tools/qm-uploader vet internal/ok",
    "Check: go -C tools/qm-uploader test internal/ok",
    "Check: go -C tools/qm-uploader test ./internal/fixture",
    "Check: go -C tools/qm-uploader test ./internal/benchonly",
    "Check: go -C tools/qm-uploader test ./internal/testmainonly",
    "Check: go -C tools/qm-uploader test ./internal/exampleonly",
    "Check: go -C tools/qm-uploader test ./internal/empty",
    "Check: go -C tools/qm-uploader vet ./internal/missing",
    "Check: go -C tools/qm-uploader test ./internal/missing",
    "Check: go -C tools/qm-uploader test -tags=extra ./...",
    "Check: go -C tools/qm-uploader test -race ./...",
    "Check: go -C tools/qm-uploader test -c ./...",
    "Check: go -C tools/qm-uploader test -skip . ./...",
    "Check: go -C tools/qm-uploader test --skip=. ./...",
    "Check: go -C tools/qm-uploader test -test.skip . ./...",
    "Check: go -C tools/qm-uploader test --test.skip=. ./...",
  ]);
});

test("go test checks guard -o, -c=false, -skip, -json, and empty packages while allowing mixed passing runs", () => {
  const root = repo();
  const binDir = join(root, "bin");

  mkdirSync(binDir, { recursive: true });
  writeFileSync(
    join(binDir, "go"),
    [
      "#!/bin/sh",
      'if [ "$1" = "env" ] && [ "$2" = "GOFLAGS" ]; then exit 0; fi',
      'case " $* " in',
      '  *" -json ./one ./empty "*) printf \'%s\\n\' \'{"Action":"pass","Package":"example.com/one","Test":"TestB"}\' \'{"Action":"output","Package":"example.com/empty","Output":"?   \\texample.com/empty\\t[no test files]\\n"}\' \'{"Action":"skip","Package":"example.com/empty"}\' ;;',
      '  *" -json ./empty "*) printf \'%s\\n\' \'{"Action":"output","Package":"example.com/empty","Output":"?   \\texample.com/empty\\t[no test files]\\n"}\' \'{"Action":"skip","Package":"example.com/empty"}\' ;;',
      '  *" -json -skip . "*) printf \'%s\\n\' \'{"Action":"output","Package":"example.com/one","Output":"ok  \\texample.com/one\\t0.001s [no tests to run]\\n"}\' \'{"Action":"pass","Package":"example.com/one"}\' ;;',
      '  *" -run -list ./one "*) printf "ok  \\texample.com/one\\t0.001s\\n" ;;',
      '  *" -test.run -test.list "*) printf "ok  \\texample.com/one\\t0.001s\\n" ;;',
      '  *" -run -args ./one "*) printf "ok  \\texample.com/one\\t0.001s\\n" ;;',
      '  *" -args extra -test.list=. "*) printf "ok  \\texample.com/pkg\\t0.001s\\n" ;;',
    '  *" -list "*|*" --list="*|*" -test.list "*|*" -test.list="*|*" --test.list="*) printf "TestA\\nok  \\texample.com/pkg\\t0.001s\\n" ;;',
    '  *" -run -c ./one "*) printf "ok  \\texample.com/one\\t0.001s [no tests to run]\\n" ;;',
      '  *" -run -json ./one "*) printf "ok  \\texample.com/one\\t0.001s\\n" ;;',
      '  *" -skip TestA ./one ./two "*) printf "ok  \\texample.com/one\\t0.001s [no tests to run]\\nok  \\texample.com/two\\t0.002s\\n" ;;',
      '  *" -c "*|*" -c=true "*) ;;',
      '  *" -o "*|*" -c=false "*) printf "ok  \\texample.com/one\\t0.001s [no tests to run]\\n" ;;',
      '  *" ./internal/empty "*) printf "?   \\texample.com/empty\\t[no test files]\\n" ;;',
      '  *" -skip "*|*" --skip="*|*" -test.skip "*|*" --test.skip="*) printf "ok  \\texample.com/pkg\\t0.001s [no tests to run]\\n" ;;',
      '  *) printf "ok  \\texample.com/pkg\\t0.001s\\n?   \\texample.com/empty\\t[no test files]\\n" ;;',
      "esac",
      "exit 0",
    ].join("\n") + "\n",
  );
  chmodSync(join(binDir, "go"), 0o755);

  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== "NODE_TEST_CONTEXT"));
  const env = { ...baseEnv, PATH: `${binDir}:${process.env.PATH ?? ""}` };

  const failingChecks: [string, string[], RegExp][] = [
    ["unfiltered empty pkg", ["go", "test", "./internal/empty"], /\[no test files\]/u],
    ["filtered empty pkg", ["go", "test", "-run", "^TestX$", "./internal/empty"], /\[no test files\]/u],
    ["-o executes tests", ["go", "test", "-o", "one.bin", "-run", "^Missing$", "./one"], /\[no tests to run\]/u],
    ["-c=false executes tests", ["go", "test", "-c=false", "-run", "^Missing$", "./one"], /\[no tests to run\]/u],
    ["-run value -c is not compile-only", ["go", "test", "-run", "-c", "./one"], /\[no tests to run\]/u],
    ["-skip space", ["go", "test", "-skip", ".", "./..."], /\[no tests to run\]/u],
    ["--skip=", ["go", "test", "--skip=.", "./..."], /\[no tests to run\]/u],
    ["-test.skip space", ["go", "test", "-test.skip", ".", "./..."], /\[no tests to run\]/u],
    ["--test.skip=", ["go", "test", "--test.skip=.", "./..."], /\[no tests to run\]/u],
    ["-json empty pkg", ["go", "test", "-json", "./empty"], /\[no test files\]/u],
    ["-json all skipped", ["go", "test", "-json", "-skip", ".", "./one"], /\[no tests to run\]/u],
    ["--C empty pkg", ["go", "--C", "tools/qm-uploader", "test", "./internal/empty"], /\[no test files\]/u],
    ["--C= empty pkg", ["go", "--C=tools/qm-uploader", "test", "./internal/empty"], /\[no test files\]/u],
    ["test --C empty pkg", ["go", "test", "--C", "tools/qm-uploader", "./internal/empty"], /\[no test files\]/u],
    ["-list space", ["go", "test", "-list", ".", "./..."], /lists tests without/u],
    ["--list=", ["go", "test", "--list=.", "./..."], /lists tests without/u],
    ["-test.list space", ["go", "test", "-test.list", ".", "./..."], /lists tests without/u],
    ["--test.list=", ["go", "test", "--test.list=.", "./..."], /lists tests without/u],
    ["-args -test.list=", ["go", "-C", "pkg", "test", ".", "-args", "-test.list=."], /go test -list lists tests without executing them/u],
    ["--args -test.list space", ["go", "test", ".", "--args", "-test.list", "."], /go test -list lists tests without executing them/u],
    ["-args -o -test.list=", ["go", "test", ".", "-args", "-o", "-test.list=."], /go test -list lists tests without executing them/u],
    ["-args -C -test.list=", ["go", "test", ".", "-args", "-C", "-test.list=."], /go test -list lists tests without executing them/u],
    ["-args -test.list= before positional extra -test.list=", ["go", "test", ".", "-args", "-test.list=.", "extra", "-test.list="], /go test -list lists tests without executing them/u],
  ];

  for (const [label, checkCmd, pattern] of failingChecks) {
    writeFileSync(
      join(root, "verify/alpha.verify.json"),
      JSON.stringify({ family: "alpha", checks: [["go", "test", "./..."], checkCmd] }),
    );

    for (const jobs of ["1", "2"]) {
      const failed = spawnSync("bash", [join(root, "verify", "run.sh"), "--jobs", jobs, "alpha"], { encoding: "utf8", env });

      assert.equal(failed.status, 1, `${label} jobs=${jobs}: ${failed.stdout}\n${failed.stderr}`);
      assert.match(failed.stderr, pattern, `${label} jobs=${jobs}: ${failed.stderr}`);
    }
  }

  const passingChecks: [string, string[]][] = [
    ["mixed ./...", ["go", "test", "./..."]],
    ["mixed -skip with passing pkg", ["go", "test", "-skip", "TestA", "./one", "./two"]],
    ["-run value -json is not json mode", ["go", "test", "-run", "-json", "./one"]],
    ["-run value -list is not list mode", ["go", "test", "-run", "-list", "./one"]],
    ["-args -test.run value -test.list is not list mode", ["go", "test", ".", "-args", "-test.run", "-test.list"]],
    ["-run value -args is not args delimiter", ["go", "test", "-run", "-args", "./one"]],
    ["-args positional extra stops -test.list= flag parsing", ["go", "test", ".", "-args", "extra", "-test.list=."]],
    ["mixed -json with passing pkg", ["go", "test", "-json", "./one", "./empty"]],
    ["compile-only -c", ["go", "test", "-c", "-run", "^Missing$", "./one"]],
    ["compile-only -c=true", ["go", "test", "-c=true", "-run", "^Missing$", "./one"]],
  ];

  const checks = passingChecks.map(([, command]) => command);
  writeFileSync(join(root, "verify/alpha.verify.json"), JSON.stringify({ family: "alpha", checks }));
  const passed = spawnSync("bash", [join(root, "verify", "run.sh"), "--jobs", "1", "alpha"], { encoding: "utf8", env });

  assert.equal(passed.status, 0, `${passed.stdout}\n${passed.stderr}`);
  assert.deepEqual(passed.stdout.split("\n").filter(line => line.startsWith("Check:")), checks.map(command => `Check: ${command.join(" ")}`));
});

test("python unittest discover checks under --skip-covered require explicit -p test_*.py matching files on disk and no -k", () => {
  const base = ["python3", "-m", "unittest", "discover", "-s", ".github/scripts"];

  const checks = [
    base,
    [...base, "-p", "test_*.py"],
    [...base, "-p", "test_existing.py"],
    [...base, "-p", "test_ci_*.py"],
    [...base, "-p", "test_missing.py"],
    [...base, "-p", "custom.py"],
    [...base, "-p", "*.py"],
    [...base, "-k", "never_matches"],
    [...base, "-p", "test_*.py", "-k", "never_matches"],
  ];

  const root = repo(...checks);

  mkdirSync(join(root, ".github/scripts"), { recursive: true });

  const emptyDirDry = verify(root, "--dry-run", "--skip-covered");

  assert.equal(emptyDirDry.status, 0, emptyDirDry.stderr);
  assert.ok(
    emptyDirDry.lines.every((line) => line.startsWith("Check:")),
    `empty .github/scripts should never be marked Covered: ${emptyDirDry.lines.join("\n")}`,
  );

  writeFileSync(
    join(root, ".github/scripts/test_existing.py"),
    'import unittest\nclass T(unittest.TestCase):\n    def test_ok(self): pass\n',
  );
  writeFileSync(
    join(root, ".github/scripts/test_ci_scope.py"),
    'import unittest\nclass T(unittest.TestCase):\n    def test_ok(self): pass\n',
  );
  writeFileSync(join(root, ".github/scripts/custom.py"), "x = 1\n");

  const dry = verify(root, "--dry-run", "--skip-covered");

  assert.equal(dry.status, 0, dry.stderr);
  assert.deepEqual(dry.lines, [
    `Covered: ${base.join(" ")} -p test_*.py`,
    `Covered: ${base.join(" ")} -p test_existing.py`,
    `Covered: ${base.join(" ")} -p test_ci_*.py`,
    `Check: ${base.join(" ")}`,
    `Check: ${base.join(" ")} -p test_missing.py`,
    `Check: ${base.join(" ")} -p custom.py`,
    `Check: ${base.join(" ")} -p *.py`,
    `Check: ${base.join(" ")} -k never_matches`,
    `Check: ${base.join(" ")} -p test_*.py -k never_matches`,
  ]);

  writeFileSync(
    join(root, "verify/alpha.verify.json"),
    JSON.stringify({ family: "alpha", checks: [[...base, "-p", "test_missing.py"]] }),
  );
  const missingRun = verify(root, "--skip-covered");

  assert.equal(missingRun.status, 1);
  assert.match(missingRun.stderr, /exit status 5/u);

  writeFileSync(
    join(root, "verify/alpha.verify.json"),
    JSON.stringify({ family: "alpha", checks: [[...base, "-p", "test_*.py", "-k", "never_matches"]] }),
  );
  const filteredRun = verify(root, "--skip-covered");

  assert.equal(filteredRun.status, 1);
  assert.match(filteredRun.stderr, /exit status 5/u);
});

test("anti-slop test globs and npm run typecheck:effect are skipped when covered and kept when narrowed or missing", () => {
  const checks = [
    ["npm", "run", "typecheck"],
    ["npm", "run", "typecheck:effect"],
    { argv: ["npm", "run", "typecheck:effect"], env: { EXTRA: "1" } },
    ["npm", "run", "typecheck:effect", "--", "--extra"],
    ["node", "node_modules/typescript-compiler/bin/tsc", "--noEmit", "-p", "packages/core/tsconfig.build.json"],
    ["node", "node_modules/typescript-compiler/bin/tsc", "--noEmit", "--project", "verify/tsconfig.custom.json"],
    ["node", "--test", "tools/oxlint/anti-slop/**/*.test.ts"],
    ["node", "--test", "tools/oxlint/anti-slop/rules/max-ternary-depth.test.ts"],
    ["node", "--test", "--test-name-pattern=never_matches", "tools/oxlint/anti-slop/rules/max-ternary-depth.test.ts"],
    ["node", "--test", "tools/oxlint/anti-slop/rules/missing.test.ts"],
    ["sh", "addon/test/gear-roundtrip.test.sh"],
  ];

  const root = repo(...checks);

  mkdirSync(join(root, "tools/oxlint/anti-slop/rules"), { recursive: true });
  writeFileSync(
    join(root, "tools/oxlint/anti-slop/rules/max-ternary-depth.test.ts"),
    'import { test } from "node:test";\ntest("depth", () => {});\n',
  );
  writeFileSync(
    join(root, "verify/tsconfig.custom.json"),
    JSON.stringify({ extends: "../tsconfig.json", include: ["../apps/bot/test/other.test.ts"] }),
  );

  const result = verify(root, "--dry-run", "--skip-covered");

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.lines, [
    "Covered: npm run typecheck",
    "Covered: npm run typecheck:effect",
    "Covered: node node_modules/typescript-compiler/bin/tsc --noEmit -p packages/core/tsconfig.build.json",
    "Covered: node --test tools/oxlint/anti-slop/**/*.test.ts",
    "Covered: node --test tools/oxlint/anti-slop/rules/max-ternary-depth.test.ts",
    "Covered: sh addon/test/gear-roundtrip.test.sh",
    "Check: EXTRA=1 npm run typecheck:effect",
    "Check: npm run typecheck:effect -- --extra",
    "Check: node node_modules/typescript-compiler/bin/tsc --noEmit --project verify/tsconfig.custom.json",
    "Check: node --test --test-name-pattern=never_matches tools/oxlint/anti-slop/rules/max-ternary-depth.test.ts",
    "Check: node --test tools/oxlint/anti-slop/rules/missing.test.ts",
  ]);
});
