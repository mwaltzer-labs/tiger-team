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

test("pre-filtering matches static titles, template titles, and falls back on dynamic or describe blocks", () => {
  const staticFile = 'test("keeps order on retry", () => {});\n';

  assert.equal(fileMatchesFilter(staticFile, "keeps order on retry"), true);
  assert.equal(fileMatchesFilter(staticFile, "unrelated rule"), false);

  const templateFile = 'it.effect(`Discord keeps the deadline while reading a stalled ${status} body`, () => {});\n';

  assert.equal(fileMatchesFilter(templateFile, "Discord keeps the deadline while reading a stalled 429 body"), true);
  assert.equal(fileMatchesFilter(templateFile, "unrelated rule"), false);

  const dynamicFile = "const title = makeTitle();\ntest(title, () => {});\n";

  assert.equal(fileMatchesFilter(dynamicFile, "anything"), true);

  const describeFile = 'describe("suite", () => { test("case", () => {}); });\n';

  assert.equal(fileMatchesFilter(describeFile, "suite case"), true);
});

test("bad twin: a missing filter fails closed with an empty report and leaves no temp directory", () => {
  const nodeFile = write("pass.test.mjs", 'import { test } from "node:test";\ntest("existing rule", () => {});\n');
  const outFile = path.join(trial, "missing.json");
  const beforeTmp = new Set(readdirSync(tmpdir()).filter(name => name.startsWith("coherence-test-json-")));

  const run = spawnSync(process.execPath, [script, outFile, "missing rule title", "--node", nodeFile], { cwd: trial, env: cleanEnv, encoding: "utf8" });

  const afterTmp = readdirSync(tmpdir()).filter(name => name.startsWith("coherence-test-json-") && !beforeTmp.has(name));

  assert.notEqual(run.status, 0, "missing filter must fail closed");
  assert.match(run.stderr, /no test files matched filter/u);
  assert.equal(existsSync(outFile), true);
  assert.deepEqual(JSON.parse(readFileSync(outFile, "utf8")), { testResults: [] });
  assert.deepEqual(afterTmp, []);
});

test("bad twin: a failing matched test fails closed and removes its temp directory", () => {
  const nodeFile = write("fail.test.mjs", 'import assert from "node:assert/strict";\nimport { test } from "node:test";\ntest("broken rule", () => { assert.fail("boom"); });\n');
  const outFile = path.join(trial, "failed.json");
  const beforeTmp = new Set(readdirSync(tmpdir()).filter(name => name.startsWith("coherence-test-json-")));

  const run = spawnSync(process.execPath, [script, outFile, "broken rule", "--node", nodeFile], { cwd: trial, env: cleanEnv, encoding: "utf8" });

  const afterTmp = readdirSync(tmpdir()).filter(name => name.startsWith("coherence-test-json-") && !beforeTmp.has(name));

  assert.notEqual(run.status, 0, "failing test must exit non-zero");
  assert.deepEqual(afterTmp, []);
});

test("good twin: a node-only filter passes without spawning vitest for unmatched effect files", () => {
  const nodeFile = write("only-node.test.mjs", 'import { test } from "node:test";\ntest("node rule passes", () => {});\n');
  const brokenEffect = write("unmatched.effect.test.mjs", 'throw new Error("vitest must not run this file");\nit("other effect rule", () => {});\n');
  const outFile = path.join(trial, "good.json");

  assert.deepEqual(selectMatchingFiles([nodeFile, brokenEffect], trial, "node rule passes"), [nodeFile]);

  const run = spawnSync(
    process.execPath,
    [script, outFile, "node rule passes", "--node", nodeFile, "--effect", brokenEffect],
    { cwd: trial, env: cleanEnv, encoding: "utf8" },
  );

  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(readFileSync(outFile, "utf8"));
  const assertions = report.testResults.flatMap(file => file.assertionResults ?? []);

  assert.equal(assertions.length, 1);
  assert.equal(assertions[0].title, "node rule passes");
  assert.equal(assertions[0].status, "passed");
});
