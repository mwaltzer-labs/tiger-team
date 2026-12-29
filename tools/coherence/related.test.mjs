import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { covers, owner, relatedChecks as realChecks, repo as realRepo } from "./related.mjs";

const trial = mkdtempSync(join(tmpdir(), "coherence-related-"));

after(() => rmSync(trial, { recursive: true, force: true }));

function write(path, text = "") {
  mkdirSync(dirname(join(trial, path)), { recursive: true });
  writeFileSync(join(trial, path), text);
}

write("coherence.config.json", JSON.stringify({ projects: ["addon", "apps/bot", "apps/site", "packages/core", "packages/ui"] }));

write("packages/core/package.json", JSON.stringify({ name: "@tiger/core", exports: { "./lifecycle/*": "./src/lifecycle/*.ts" } }));

write("packages/ui/package.json", JSON.stringify({ name: "@tiger/ui", exports: { ".": "./src/page.ts", "./cards": "./src/cards.ts" } }));

mkdirSync(join(trial, "tools/coherence"), { recursive: true });

copyFileSync(new URL("related.mjs", import.meta.url), join(trial, "tools/coherence/related.mjs"));

for (const path of [
  "apps/bot/src/raid-event-signup.ts",
  "apps/bot/test/raid-event-signup.test.ts",
  "apps/bot/test/raid-hold.test.ts",
  "addon/TigerQuartermaster/RaidTools.lua",
  "addon/test/raidtools.test.lua",
  "addon/test/client.test.lua",
  "addon/test/strategy.test.lua",
  "apps/bot/src/events-roster.ts",
  "apps/bot/src/events-domain.ts",
  "apps/bot/test/events.test.ts",
  "apps/bot/test/raid-events.test.ts",
  "apps/bot/src/other-thing.ts",
  "apps/site/src/lib/report.ts",
  "apps/site/src/lib/report.test.ts",
  "apps/site/src/pages/index.astro",
  "apps/site/src/lib/site-build.test.ts",
  "apps/bot/src/capabilities/auction.ts",
  "apps/bot/src/agent-catalog.ts",
  "apps/bot/test/agent-catalog.test.ts",
  "apps/bot/src/stores/sample-store.ts",
  "apps/bot/test/effect/sample-store.effect.test.ts",
  "apps/bot/src/stores/jobs-store.ts",
  "apps/bot/test/effect/jobs-store.effect.test.ts",
  "packages/core/src/data/d1-types.ts",
  "apps/bot/src/domain/sync-core.ts",
  "apps/bot/test/core/sync-core.test.ts",
  "apps/bot/src/helper-a.ts",
  "apps/bot/src/helper-b.ts",
  "packages/core/src/lifecycle/sample.ts",
  "packages/ui/src/cards.ts",
  "tools/architecture/rules.ts",
  ".github/scripts/ci_scope.py",
  ".github/scripts/test_ci_scope.py",
  "tools/qm-uploader/internal/sync.go",
  "tools/qm-uploader/internal/sync_test.go",
  "tools/qm-uploader/internal/other.go",
]) {
  write(path);
}

write(
  "apps/bot/test/focused-import.test.ts",
  'import "../src/stores/sample-store.ts";\n',
);

write(
  "apps/bot/test/wide-import.test.ts",
  'import "../src/stores/sample-store.ts";\nimport "../src/helper-a.ts";\nimport "../src/helper-b.ts";\n',
);

write(
  "apps/bot/test/core/lifecycle-sample.test.ts",
  'import "@tiger/core/lifecycle/sample";\n',
);

write(
  "apps/bot/test/ui-cards.test.ts",
  'import "@tiger/ui/cards";\n',
);

write(
  "apps/bot/test/events-domain-import.test.ts",
  'import "../src/events-domain.ts";\n',
);

write("apps/bot/src/late-source.ts");

write(
  "apps/bot/test/late-import.test.ts",
  `// ${"padding ".repeat(2_000)}\nawait import("../src/late-source.ts");\n`,
);

write("spec/lifecycle/job.tla.ts", "export const jobSpec = true;\n");

write(
  "apps/bot/test/core/lifecycle-job.test.ts",
  'import "../../../../spec/lifecycle/job.tla.ts";\n',
);

for (let n = 1; n <= 6; n += 1) {
  write(`apps/bot/test/d1-consumer-${n}.test.ts`, 'import "../../../packages/core/src/data/d1-types.ts";\n');
}

const plans = {
  "zeta-raid": [["sh", "-c", "touch ran-marker", "apps/bot/src/raid-event-signup.ts"]],
  "alpha-hold": [["node", "--test", "apps/bot/test/raid-hold.test.ts"]],
  "beta-addon": [["lua", "addon/test/client.test.lua"]],
  "delta-addon": [["lua", "addon/test/qa/run.lua", "addon/TigerQuartermaster"]],
  "gamma-addon": [["lua", "addon/test/raidtools.test.lua"]],
  architecture: [["npm", "run", "lint", "--", "tools/architecture"], ["node", "--test", "apps/bot/test/architecture-fence.test.ts"]],
  capabilities: [["node", "node_modules/typescript-compiler/bin/tsc", "--noEmit", "--project", "verify/tsconfig.capabilities.json"]],
  infra: [["python3", "-m", "unittest", "discover", "-s", ".github/scripts", "-p", "test_ci_scope.py"]],
  ...Object.fromEntries(Array.from({ length: 5 }, (_, n) => [`uploader-${n + 1}`, [["go", "test", "tools/qm-uploader"]]])),
  ...Object.fromEntries(Array.from({ length: 10 }, (_, n) => [`roster-${n + 1}`, [["node", "--test", "apps/bot/src/events-roster.ts"]]])),
};

for (const [name, checks] of Object.entries(plans)) write(`verify/${name}.verify.json`, JSON.stringify({ checks }));

write("verify/tsconfig.capabilities.json", JSON.stringify({ include: ["../apps/bot/src/capabilities/*.ts"], files: ["../apps/bot/src/agent-catalog.ts"] }));

write("verify/draft.verify.json", "{");

const { relatedChecks } = await import(join(trial, "tools/coherence/related.mjs"));

const lines = path => relatedChecks([path])?.split("\n").slice(1) ?? [];

test("same-name tests come first, then mapped and importing tests, then direct plans without folder-only noise", () => {
  assert.deepEqual(lines("apps/bot/src/raid-event-signup.ts"), [
    "apps/bot/test/raid-event-signup.test.ts",
    "apps/bot/test/raid-hold.test.ts",
    "verify/zeta-raid.verify.json",
    "verify/alpha-hold.verify.json",
  ]);

  assert.deepEqual(lines("addon/TigerQuartermaster/RaidTools.lua"), [
    "addon/test/raidtools.test.lua",
    "addon/test/client.test.lua",
    "addon/test/strategy.test.lua",
    "verify/gamma-addon.verify.json",
    "verify/beta-addon.verify.json",
  ]);

  assert.equal(existsSync(join(trial, "ran-marker")), false, "a plan command ran");
});

test("same-name lookup includes test/effect, test/core, sibling tests, Go, and Python tests", () => {
  assert.deepEqual(lines("apps/bot/src/stores/sample-store.ts"), [
    "apps/bot/test/effect/sample-store.effect.test.ts",
    "apps/bot/test/focused-import.test.ts",
    "apps/bot/test/wide-import.test.ts",
  ]);
  assert.deepEqual(lines("apps/bot/src/domain/sync-core.ts"), ["apps/bot/test/core/sync-core.test.ts"]);
  assert.deepEqual(lines("apps/site/src/lib/report.ts"), ["apps/site/src/lib/report.test.ts"]);
  assert.deepEqual(lines("apps/site/src/pages/index.astro"), ["apps/site/src/lib/site-build.test.ts"]);
  assert.deepEqual(lines("tools/qm-uploader/internal/sync.go"), ["tools/qm-uploader/internal/sync_test.go"]);
  assert.deepEqual(lines(".github/scripts/ci_scope.py"), [".github/scripts/test_ci_scope.py"]);
});

test("importing tests follow @tiger/core and @tiger/ui aliases", () => {
  assert.deepEqual(lines("packages/core/src/lifecycle/sample.ts"), ["apps/bot/test/core/lifecycle-sample.test.ts"]);
  assert.deepEqual(lines("packages/ui/src/cards.ts"), ["apps/bot/test/ui-cards.test.ts"]);
});

test("curated covers tests appear before importing tests", () => {
  assert.deepEqual(lines("apps/bot/src/events-domain.ts"), [
    "apps/bot/test/events.test.ts",
    "apps/bot/test/raid-events.test.ts",
    "apps/bot/test/events-domain-import.test.ts",
  ]);
});

test("multi-file edits place same-name tests from all paths before importing tests", () => {
  const found = relatedChecks(["packages/core/src/data/d1-types.ts", "apps/bot/src/stores/jobs-store.ts"])?.split("\n").slice(1) ?? [];

  assert.equal(found[0], "apps/bot/test/effect/jobs-store.effect.test.ts");
  assert.equal(found.filter(line => !line.startsWith("verify/") && !line.startsWith("And ")).length, 5);
});

test("folder plans appear only when no test or direct plan matches, and stop at three plans", () => {
  assert.deepEqual(lines("tools/architecture/rules.ts"), ["verify/architecture.verify.json"]);
  assert.deepEqual(lines("apps/bot/src/capabilities/auction.ts"), ["verify/capabilities.verify.json"]);
  assert.deepEqual(lines("apps/bot/src/agent-catalog.ts"), ["apps/bot/test/agent-catalog.test.ts", "verify/capabilities.verify.json"]);
  assert.deepEqual(lines("tools/qm-uploader/internal/other.go"), [
    "verify/uploader-1.verify.json",
    "verify/uploader-2.verify.json",
    "verify/uploader-3.verify.json",
    "And 2 more.",
  ]);
});

test("the list stops at five tests and three plans and counts the rest, and an unrelated file gets nothing", () => {
  assert.deepEqual(lines("apps/bot/src/events-roster.ts"), [
    "apps/bot/test/events.test.ts",
    "apps/bot/test/raid-events.test.ts",
    "verify/roster-1.verify.json",
    "verify/roster-10.verify.json",
    "verify/roster-2.verify.json",
    "And 7 more.",
  ]);

  assert.equal(relatedChecks(["apps/bot/src/other-thing.ts"]), undefined);
});

test("command form prints the same advice list for given paths", () => {
  const stdout = execFileSync(
    process.execPath,
    [join(trial, "tools/coherence/related.mjs"), "apps/bot/src/stores/sample-store.ts"],
    { cwd: trial, encoding: "utf8" },
  ).trimEnd();

  assert.equal(stdout, relatedChecks(["apps/bot/src/stores/sample-store.ts"]));
});

test("every curated mapping names a file in this checkout and tests that exist", () => {
  const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { cwd: realRepo, encoding: "utf8" }).split("\n");

  for (const [source, tests] of covers) {
    assert.ok(files.some(file => source.test(file)), `${source} matches no file. Update the row after a move or delete it.`);

    for (const path of tests) assert.ok(existsSync(join(realRepo, path)), `${path} for ${source} does not exist`);
  }
});

test("a lifecycle edit names its table test", () => {
  const found = realChecks(["packages/core/src/lifecycle/table.ts"])?.split("\n").slice(1) ?? [];

  assert.equal(found[0], "apps/bot/test/core/lifecycle-table.test.ts");
  assert.ok(found.includes("verify/lifecycle-models.verify.json"));
});

test("advice for a real edit across projects names the addon API test", () => {
  const advice = realChecks(["apps/bot/src/addon-api.ts", "apps/bot/src/domain/addon-settlement.ts", "addon/TigerQuartermaster/UI.lua", "tools/coherence/hook.mjs"]);

  assert.match(advice, /apps\/bot\/test\/addon-api\.test\.ts/u);
});

test("each file or pattern in a verification TypeScript project matches a source file", () => {
  const cwd = join(realRepo, "verify");

  for (const file of globSync("tsconfig.*.json", { cwd })) {
    const config = JSON.parse(readFileSync(join(cwd, file), "utf8"));

    for (const path of [...(config.files ?? []), ...(config.include ?? [])]) {
      assert.ok(existsSync(join(cwd, path)) || globSync(path, { cwd }).length > 0, `${file} has no match for ${path}`);
    }
  }
});

test("a test finds a source that it imports after its first 8 KiB", () => {
  assert.deepEqual(lines("apps/bot/src/late-source.ts"), ["apps/bot/test/late-import.test.ts"]);
});

test("lifecycle and capability tool edits belong to a project and name their plans", () => {
  assert.equal(owner("tools/lifecycle-models/run.ts"), "tools/lifecycle-models");
  assert.equal(owner("tools/capabilities/capabilities.ts"), "tools/capabilities");
  assert.match(realChecks(["tools/lifecycle-models/run.ts"]), /verify\/lifecycle-models\.verify\.json/u);
  assert.match(realChecks(["tools/capabilities/capabilities.ts"]), /verify\/capability-tools\.verify\.json/u);
});

test("verify spec sources globs match real files and preserve capability plan links", () => {
  const cwd = join(realRepo, "verify");

  for (const file of globSync("*.verify.json", { cwd })) {
    const spec = JSON.parse(readFileSync(join(cwd, file), "utf8"));

    for (const source of spec.sources ?? []) {
      assert.ok(existsSync(join(realRepo, source)) || globSync(source, { cwd: realRepo }).length > 0, `${file} has no match for source ${source}`);
    }
  }

  assert.match(realChecks(["apps/bot/src/capabilities/officer-dms.ts"]), /verify\/auction-capabilities\.verify\.json/u);
  assert.match(realChecks(["apps/bot/src/capabilities/event-create.ts"]), /verify\/auction-capabilities\.verify\.json/u);
});

test("importing tests discover source files under spec/", () => {
  assert.deepEqual(lines("spec/lifecycle/job.tla.ts"), ["apps/bot/test/core/lifecycle-job.test.ts"]);
});
