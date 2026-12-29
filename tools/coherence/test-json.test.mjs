import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { fileMatchesFilter, selectMatchingFiles } from "./test-json.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

const script = path.join(here, "test-json.mjs");

const trial = mkdtempSync(path.join(tmpdir(), "coherence-test-json-spec-"));

const cleanEnv = { ...process.env };

delete cleanEnv.NODE_TEST_CONTEXT;

after(() => rmSync(trial, { force: true, recursive: true }));

function write(name, content) {
  const full = path.join(trial, name);

  writeFileSync(full, content);

  return full;
}

function withPrivateTmpDir(fn) {
  const privateTmp = mkdtempSync(path.join(trial, "tmp-"));
  const env = { ...cleanEnv, TMPDIR: privateTmp, TMP: privateTmp, TEMP: privateTmp };

  try {
    return fn(privateTmp, env);
  } finally {
    rmSync(privateTmp, { force: true, recursive: true });
  }
}

test("pre-filtering skips only proven static non-matching files and keeps dynamic, concatenated, helper, template, and describe files", () => {
  const staticFile = 'import { test } from "node:test";\ntest("keeps order on retry", () => {});\n';

  assert.equal(fileMatchesFilter(staticFile, "keeps order on retry"), true);
  assert.equal(fileMatchesFilter(staticFile, "unrelated rule"), false);

  const concatFile = 'import { test } from "node:test";\ntest("Gateway drops other guild chat, " + "and never sends a bot or webhook message", () => {});\n';

  assert.equal(fileMatchesFilter(concatFile, "Gateway drops other guild chat, and never sends a bot or webhook message"), true);
  assert.equal(fileMatchesFilter(concatFile, "unrelated rule"), true);

  const templateFile = 'it.effect(`Discord keeps the deadline while reading a stalled ${status} body`, () => {});\n';

  assert.equal(fileMatchesFilter(templateFile, "Discord keeps the deadline while reading a stalled 429 body"), true);
  assert.equal(fileMatchesFilter(templateFile, "unrelated rule"), true);

  const dynamicFile = "const title = makeTitle();\ntest(title, () => {});\n";

  assert.equal(fileMatchesFilter(dynamicFile, "anything"), true);

  const helperCallFile = 'import { registerSuite } from "./helper.mjs";\nregisterSuite();\n';

  assert.equal(fileMatchesFilter(helperCallFile, "anything"), true);

  const describeFile = 'describe("suite", () => { test("case", () => {}); });\n';

  assert.equal(fileMatchesFilter(describeFile, "suite case"), true);
});

test("bad twin: a concatenated duplicate title that fails is never skipped", () => {
  const ruleTitle = "Gateway drops other guild chat, and never sends a bot or webhook message";

  const passingLiteral = write(
    "relay-pass.test.mjs",
    `import { test } from "node:test";\ntest(${JSON.stringify(ruleTitle)}, () => {});\n`,
  );

  const failingConcat = write(
    "relay-concat-fail.test.mjs",
    'import assert from "node:assert/strict";\nimport { test } from "node:test";\ntest("Gateway drops other guild chat, " + "and never sends a bot or webhook message", () => { assert.fail("concat failure"); });\n',
  );

  const unrelatedStatic = write(
    "relay-unrelated.test.mjs",
    'import { test } from "node:test";\ntest("unrelated static rule", () => {});\n',
  );

  assert.deepEqual(
    selectMatchingFiles([passingLiteral, failingConcat, unrelatedStatic], trial, ruleTitle),
    [passingLiteral, failingConcat],
  );

  const outFile = path.join(trial, "concat-dup.json");

  withPrivateTmpDir((privateTmp, env) => {
    const run = spawnSync(
      process.execPath,
      [script, outFile, ruleTitle, "--node", passingLiteral, failingConcat, unrelatedStatic],
      { cwd: trial, env, encoding: "utf8" },
    );

    assert.notEqual(run.status, 0, "failing concatenated duplicate must fail closed");
    const report = JSON.parse(readFileSync(outFile, "utf8"));
    const assertions = report.testResults.flatMap(file => file.assertionResults ?? []);

    assert.equal(assertions.length, 2);
    assert.equal(assertions.some(item => item.status === "failed"), true);
    assert.deepEqual(readdirSync(privateTmp).filter(name => name.startsWith("coherence-test-json-")), []);
  });
});

test("bad twin: a test registered via an imported helper is never skipped and fails when the helper test fails", () => {
  write(
    "register-helper.mjs",
    'import assert from "node:assert/strict";\nimport { test } from "node:test";\nexport function registerRule() { test("helper registered rule", () => { assert.fail("helper failed"); }); }\n',
  );

  const callerFile = write(
    "helper-caller.test.mjs",
    'import { registerRule } from "./register-helper.mjs";\nregisterRule();\n',
  );

  write(
    "import-side-effect-helper.mjs",
    'import assert from "node:assert/strict";\nimport { test } from "node:test";\nexport const token = 1;\ntest("import side effect rule", () => { assert.fail("side effect failed"); });\n',
  );

  const importerFile = write(
    "helper-importer.test.mjs",
    'import { test } from "node:test";\nimport { token } from "./import-side-effect-helper.mjs";\ntest("unrelated local rule", () => { void token; });\n',
  );

  assert.deepEqual(selectMatchingFiles([callerFile], trial, "helper registered rule"), [callerFile]);
  assert.deepEqual(selectMatchingFiles([importerFile], trial, "import side effect rule"), [importerFile]);

  withPrivateTmpDir((privateTmp, env) => {
    const callerOut = path.join(trial, "helper-caller.json");

    const callerRun = spawnSync(
      process.execPath,
      [script, callerOut, "helper registered rule", "--node", callerFile],
      { cwd: trial, env, encoding: "utf8" },
    );

    assert.notEqual(callerRun.status, 0, "failing imported helper call must fail closed");

    const importerOut = path.join(trial, "helper-importer.json");

    const importerRun = spawnSync(
      process.execPath,
      [script, importerOut, "import side effect rule", "--node", importerFile],
      { cwd: trial, env, encoding: "utf8" },
    );

    assert.notEqual(importerRun.status, 0, "failing test registered by imported module must fail closed");
    assert.deepEqual(readdirSync(privateTmp).filter(name => name.startsWith("coherence-test-json-")), []);
  });
});

test("bad twin: a missing filter fails closed with an empty report and leaves no temp directory", () => {
  const nodeFile = write("pass.test.mjs", 'import { test } from "node:test";\ntest("existing rule", () => {});\n');
  const outFile = path.join(trial, "missing.json");

  withPrivateTmpDir((privateTmp, env) => {
    const run = spawnSync(process.execPath, [script, outFile, "missing rule title", "--node", nodeFile], { cwd: trial, env, encoding: "utf8" });

    assert.notEqual(run.status, 0, "missing filter must fail closed");
    assert.match(run.stderr, /no test files matched filter/u);
    assert.equal(existsSync(outFile), true);
    assert.deepEqual(JSON.parse(readFileSync(outFile, "utf8")), { testResults: [] });
    assert.deepEqual(readdirSync(privateTmp).filter(name => name.startsWith("coherence-test-json-")), []);
  });
});

test("bad twin: a failing matched test fails closed and removes its temp directory", () => {
  const nodeFile = write("fail.test.mjs", 'import assert from "node:assert/strict";\nimport { test } from "node:test";\ntest("broken rule", () => { assert.fail("boom"); });\n');
  const outFile = path.join(trial, "failed.json");

  withPrivateTmpDir((privateTmp, env) => {
    const run = spawnSync(process.execPath, [script, outFile, "broken rule", "--node", nodeFile], { cwd: trial, env, encoding: "utf8" });

    assert.notEqual(run.status, 0, "failing test must exit non-zero");
    assert.deepEqual(readdirSync(privateTmp).filter(name => name.startsWith("coherence-test-json-")), []);
  });
});

test("good twin: a node-only filter passes without spawning vitest for unmatched effect files", () => {
  const nodeFile = write("only-node.test.mjs", 'import { test } from "node:test";\ntest("node rule passes", () => {});\n');
  const brokenEffect = write("unmatched.effect.test.mjs", 'throw new Error("vitest must not run this file");\nit("other effect rule", () => {});\n');
  const outFile = path.join(trial, "good.json");

  assert.deepEqual(selectMatchingFiles([nodeFile, brokenEffect], trial, "node rule passes"), [nodeFile]);

  withPrivateTmpDir((privateTmp, env) => {
    const run = spawnSync(
      process.execPath,
      [script, outFile, "node rule passes", "--node", nodeFile, "--effect", brokenEffect],
      { cwd: trial, env, encoding: "utf8" },
    );

    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(readFileSync(outFile, "utf8"));
    const assertions = report.testResults.flatMap(file => file.assertionResults ?? []);

    assert.equal(assertions.length, 1);
    assert.equal(assertions[0].title, "node rule passes");
    assert.equal(assertions[0].status, "passed");
    assert.deepEqual(readdirSync(privateTmp).filter(name => name.startsWith("coherence-test-json-")), []);
  });
});
