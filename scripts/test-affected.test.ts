import assert from "node:assert/strict";
import { test } from "node:test";
import type { Repo } from "./repo.ts";
import { affectedTests, byWorkspace, changedPaths, coherencePlan, deletedPaths, needsAgentTypes, runnerOf, shouldRunWorkflowTests } from "./test-affected.ts";

const CORE_PACKAGE = JSON.stringify({
  name: "@tiger/core",
  exports: { "./discord": "./src/discord/index.ts", "./lifecycle/*": "./src/lifecycle/*.ts", "./raid-schedule": "./src/raid-schedule.ts" },
});

function repoWith(extra: Record<string, string>): Repo {
  const text = new Map(Object.entries({ "packages/core/package.json": CORE_PACKAGE, ...extra }));

  return { files: [...text.keys()], text };
}

test("a test that imports a changed file is selected", () => {
  const repo = repoWith({
    "apps/bot/src/rank.ts": "export const rank = 1;\n",
    "apps/bot/test/rank.test.ts": 'import { rank } from "../src/rank.ts";\n',
    "apps/bot/test/other.test.ts": "export {};\n",
  });

  assert.deepEqual(affectedTests(repo, ["apps/bot/src/rank.ts"]), ["apps/bot/test/rank.test.ts"]);
});

test("a test that reaches a changed file through other imports is selected", () => {
  const repo = repoWith({
    "apps/bot/src/rank.ts": "export const rank = 1;\n",
    "apps/bot/src/roster.ts": 'import { rank } from "./rank.ts";\n',
    "apps/bot/test/run-effect.ts": 'import "../src/roster.ts";\n',
    "apps/bot/test/core/roster.test.ts": 'import "../run-effect.ts";\n',
  });

  assert.deepEqual(affectedTests(repo, ["apps/bot/src/rank.ts"]), ["apps/bot/test/core/roster.test.ts"]);
});

test("workspace imports map through the package exports", () => {
  const repo = repoWith({
    "packages/core/src/raid-schedule.ts": "export {};\n",
    "packages/core/src/lifecycle/job.ts": "export {};\n",
    "apps/bot/test/schedule.test.ts": 'import "@tiger/core/raid-schedule";\n',
    "apps/bot/test/job.test.ts": 'import "@tiger/core/lifecycle/job";\n',
  });

  assert.deepEqual(affectedTests(repo, ["packages/core/src/raid-schedule.ts"]), ["apps/bot/test/schedule.test.ts"]);
  assert.deepEqual(affectedTests(repo, ["packages/core/src/lifecycle/job.ts"]), ["apps/bot/test/job.test.ts"]);
});

test("a changed test runs even when nothing imports it", () => {
  const repo = repoWith({ "apps/bot/test/alone.test.ts": "export {};\n" });

  assert.deepEqual(affectedTests(repo, ["apps/bot/test/alone.test.ts"]), ["apps/bot/test/alone.test.ts"]);
});

test("a deleted file still selects the tests that import it", () => {
  const repo = repoWith({ "apps/bot/test/gone.test.ts": 'import "../src/gone.ts";\n' });

  assert.deepEqual(affectedTests(repo, ["apps/bot/src/gone.ts"]), ["apps/bot/test/gone.test.ts"]);
});

test("a deleted file that is not source still selects the tests that read it", () => {
  const repo = repoWith({ "apps/bot/test/link-reader.test.ts": 'readFileSync("../../../docs/guide.md");\n' });

  assert.deepEqual(affectedTests(repo, ["docs/guide.md"]), ["apps/bot/test/link-reader.test.ts"]);
});

test("a deleted file inside a directory that a test reads still selects the test", () => {
  const repo = repoWith({ "apps/bot/test/core/data.test.ts": 'new URL("../../../../packages/core/migrations/", import.meta.url);\n' });

  assert.deepEqual(affectedTests(repo, ["packages/core/migrations/002_gone.sql"]), ["apps/bot/test/core/data.test.ts"]);
});

test("a rename counts as a change to both the old and the new path", () => {
  const summary = [
    "M apps/bot/src/a.ts",
    "R {packages/core/test => apps/bot/test/core}/addon-claims.test.ts",
    "R apps/bot/src/{old.ts => new.ts}",
    "R {docs/a.md => docs/b/a.md}",
    "R src/{ => sub}/f.ts",
    "D docs/gone.md",
    "",
  ].join("\n");

  assert.deepEqual(changedPaths(summary), [
    "apps/bot/src/a.ts",
    "packages/core/test/addon-claims.test.ts",
    "apps/bot/test/core/addon-claims.test.ts",
    "apps/bot/src/old.ts",
    "apps/bot/src/new.ts",
    "docs/a.md",
    "docs/b/a.md",
    "src/f.ts",
    "src/sub/f.ts",
    "docs/gone.md",
  ]);
});

test("a test that reads a directory depends on every file in it", () => {
  const repo = repoWith({
    "packages/core/migrations/001_a.sql": "select 1;\n",
    "apps/bot/test/core/data.test.ts": 'new URL("../../../../packages/core/migrations/", import.meta.url);\n',
    "apps/bot/test/core/other.test.ts": "export {};\n",
  });

  assert.deepEqual(affectedTests(repo, ["packages/core/migrations/001_a.sql"]), ["apps/bot/test/core/data.test.ts"]);
});

test("the architecture fence scans the repository root, so any change selects it", () => {
  const repo = repoWith({
    "apps/bot/src/any.ts": "export {};\n",
    "apps/bot/test/architecture-fence.test.ts": 'new URL("../../../", import.meta.url);\n',
  });

  assert.deepEqual(affectedTests(repo, ["apps/bot/src/any.ts"]), ["apps/bot/test/architecture-fence.test.ts"]);
});

test("a test that only uses the repository root as a base path is not selected by every change", () => {
  const repo = repoWith({
    "apps/bot/src/any.ts": "export {};\n",
    "apps/bot/test/runner.test.ts": 'const root = new URL("../../../", import.meta.url);\nconst same = ".";\n',
  });

  assert.deepEqual(affectedTests(repo, ["apps/bot/src/any.ts"]), []);
});

test("a path in a source file that is not a test creates no dependency", () => {
  const repo = repoWith({
    "apps/bot/src/rank.ts": "export {};\n",
    "tools/architecture/rules.ts": 'export const LISTED = "apps/bot/src/rank.ts";\n',
    "apps/bot/test/fence.test.ts": 'import "../../../tools/architecture/rules.ts";\n',
  });

  assert.deepEqual(affectedTests(repo, ["apps/bot/src/rank.ts"]), []);
});

test("a change to the tool catalog runs every test that pins the catalog", () => {
  const repo = repoWith({
    "apps/bot/src/capabilities/away.ts": "export {};\n",
    "apps/bot/test/pin.test.ts": "const MEMBER_TOOLS_HASH = 'x';\n",
    "apps/bot/test/other.test.ts": "export {};\n",
  });

  assert.deepEqual(affectedTests(repo, ["apps/bot/src/capabilities/away.ts"]), ["apps/bot/test/pin.test.ts"]);
  assert.deepEqual(affectedTests(repo, ["apps/bot/skills/loot.md"]), ["apps/bot/test/pin.test.ts"]);
  assert.deepEqual(affectedTests(repo, ["apps/bot/src/other.ts"]), []);
});

test("a change in the agent worker runs the whole agent suite", () => {
  const repo = repoWith({
    "apps/agent/src/worker.ts": "export {};\n",
    "apps/agent/test/bot-run.test.ts": "export {};\n",
    "apps/agent/test/worker.test.ts": "export {};\n",
    "apps/bot/test/other.test.ts": "export {};\n",
  });

  assert.deepEqual(affectedTests(repo, ["apps/agent/src/worker.ts"]), ["apps/agent/test/bot-run.test.ts", "apps/agent/test/worker.test.ts"]);
  assert.deepEqual(affectedTests(repo, ["apps/agent/test/worker.test.ts"]), ["apps/agent/test/worker.test.ts"]);
});

test("a change that reaches the agent worker runs the whole agent suite", () => {
  const repo = repoWith({
    "packages/core/src/raid-schedule.ts": "export {};\n",
    "apps/agent/src/worker.ts": 'import "@tiger/core/raid-schedule";\n',
    "apps/agent/test/bot-run.test.ts": "export {};\n",
  });

  assert.deepEqual(affectedTests(repo, ["packages/core/src/raid-schedule.ts"]), ["apps/agent/test/bot-run.test.ts"]);
});

test("a change anywhere in the site runs every site library test", () => {
  const repo = repoWith({
    "apps/site/src/pages/index.astro": "<html></html>\n",
    "apps/site/src/lib/copy.ts": "export {};\n",
    "apps/site/src/lib/live-roster.test.ts": "export {};\n",
    "apps/site/src/lib/other.test.ts": "export {};\n",
    "apps/bot/test/other.test.ts": "export {};\n",
  });

  assert.deepEqual(affectedTests(repo, ["apps/site/src/pages/index.astro"]), ["apps/site/src/lib/live-roster.test.ts", "apps/site/src/lib/other.test.ts"]);
  assert.deepEqual(affectedTests(repo, ["apps/site/src/lib/other.test.ts"]), ["apps/site/src/lib/other.test.ts"]);
});

test("a change to a package manifest runs every test that imports the package", () => {
  const repo = repoWith({
    "apps/bot/test/schedule.test.ts": 'import "@tiger/core/raid-schedule";\n',
    "apps/bot/test/plain.test.ts": "export {};\n",
  });

  assert.deepEqual(affectedTests(repo, ["packages/core/package.json"]), ["apps/bot/test/schedule.test.ts"]);
});

test("a change that a Tear system test imports selects it", () => {
  const repo = repoWith({
    "apps/bot/src/loot.ts": "export {};\n",
    "apps/bot/test/tear/loot-board.system.ts": 'import "../../src/loot.ts";\n',
  });

  assert.deepEqual(affectedTests(repo, ["apps/bot/src/loot.ts"]), ["apps/bot/test/tear/loot-board.system.ts"]);
  assert.deepEqual(affectedTests(repo, ["apps/bot/test/tear/loot-board.system.ts"]), ["apps/bot/test/tear/loot-board.system.ts"]);
});

test("a change to the Tear worker, its config or its imports selects every Tear system test", () => {
  const repo = repoWith({
    "apps/bot/src/signup.ts": "export {};\n",
    "apps/bot/test/tear/worker.ts": 'import "../../src/signup.ts";\n',
    "apps/bot/test/tear/wrangler.toml": 'main = "worker.ts"\n',
    "apps/bot/test/tear/a.system.ts": "export {};\n",
    "apps/bot/test/tear/b.system.ts": "export {};\n",
  });

  const both = ["apps/bot/test/tear/a.system.ts", "apps/bot/test/tear/b.system.ts"];

  assert.deepEqual(affectedTests(repo, ["apps/bot/src/signup.ts"]), both);
  assert.deepEqual(affectedTests(repo, ["apps/bot/test/tear/worker.ts"]), both);
  assert.deepEqual(affectedTests(repo, ["apps/bot/test/tear/wrangler.toml"]), both);
  assert.deepEqual(affectedTests(repo, ["apps/bot/test/tear/a.system.ts"]), ["apps/bot/test/tear/a.system.ts"]);
});

test("agent and site tests run in their own workspace with relative paths", () => {
  const groups = byWorkspace(["apps/bot/test/a.test.ts", "apps/agent/test/b.test.ts", "apps/agent/test/c.test.ts", "apps/site/src/lib/d.test.ts"]);

  assert.deepEqual([...groups], [
    ["", ["apps/bot/test/a.test.ts"]],
    ["apps/agent", ["test/b.test.ts", "test/c.test.ts"]],
    ["apps/site", ["src/lib/d.test.ts"]],
  ]);
});

test("a lockfile change runs every test", () => {
  const repo = repoWith({
    "apps/bot/test/a.test.ts": "export {};\n",
    "apps/bot/test/effect/b.effect.test.ts": "export {};\n",
  });

  assert.deepEqual(affectedTests(repo, ["package-lock.json"]), ["apps/bot/test/a.test.ts", "apps/bot/test/effect/b.effect.test.ts"]);
  assert.deepEqual(affectedTests(repo, ["tools/vitest.effect.config.ts"]), ["apps/bot/test/a.test.ts", "apps/bot/test/effect/b.effect.test.ts"]);
});

test("each test file goes to the runner that CI uses", () => {
  assert.equal(runnerOf("apps/bot/test/a.test.ts"), "node");
  assert.equal(runnerOf("apps/bot/test/core/a.test.ts"), "node");
  assert.equal(runnerOf("packages/ui/test/a.test.ts"), "node");
  assert.equal(runnerOf("apps/site/src/lib/a.test.ts"), "node");
  assert.equal(runnerOf("apps/bot/test/tear/a.system.ts"), "tear");
  assert.equal(runnerOf("apps/bot/test/tear/worker.ts"), null);
  assert.equal(runnerOf("apps/bot/test/effect/a.effect.test.ts"), "vitest");
  assert.equal(runnerOf("packages/core/test/effect/a.effect.test.ts"), "vitest");
  assert.equal(runnerOf("apps/bot/test/core/sim/a.test.ts"), null);
  assert.equal(runnerOf("apps/bot/test/helper.ts"), null);
});

test("a test that starts Node from the repository root with a root-relative import is selected", () => {
  const repo = repoWith({
    "apps/bot/test/offline-imports.ts": "export {};\n",
    "apps/bot/test/sandbox.test.ts": 'const SANDBOX = ["--import", "./apps/bot/test/offline-imports.ts"];\n',
  });

  assert.deepEqual(affectedTests(repo, ["apps/bot/test/offline-imports.ts"]), ["apps/bot/test/sandbox.test.ts"]);
});

test("the agent Worker types are generated only for the infra contract test", () => {
  assert.equal(needsAgentTypes(["apps/bot/test/other.test.ts", "apps/bot/test/infra-contract.test.ts"]), true);
  assert.equal(needsAgentTypes(["apps/bot/test/other.test.ts"]), false);
});

const COHERENCE_PROJECTS = ["addon", "apps/agent", "apps/bot", "apps/relay", "apps/site", "packages/core", "packages/ui", "tools/qm-uploader"] as const;

test("zero changed files skips Python workflow tests and Coherence runs cleanly", () => {
  const repo = repoWith({
    "apps/bot/src/rank.ts": "export const rank = 1;\n",
    "apps/bot/test/rank.test.ts": 'import { rank } from "../src/rank.ts";\n',
  });

  assert.equal(shouldRunWorkflowTests([]), false);
  assert.deepEqual(coherencePlan(repo, [], COHERENCE_PROJECTS), { mode: "none", runHooksTest: false, runHelperTests: false });
  assert.equal(shouldRunWorkflowTests([], true), true);
  assert.deepEqual(coherencePlan(repo, [], COHERENCE_PROJECTS, true), { mode: "full", runHooksTest: true, runHelperTests: true });
});

test("changing workflow inputs runs Python workflow tests while unrelated changes skip them", () => {
  const repo = repoWith({
    "apps/bot/src/rank.ts": "export const rank = 1;\n",
    "apps/bot/test/rank.test.ts": 'import { rank } from "../src/rank.ts";\n',
    "apps/bot/test/doc-check.test.ts": 'readFileSync("docs/agent-tool-access.md", "utf8");\n',
  });

  for (const workflowInput of [
    ".github/scripts/ci_scope.py",
    ".github/workflows/ci.yml",
    "package.json",
    "package-lock.json",
    "addon/check.sh",
    "addon/test/legendary-vectors-roundtrip.test.sh",
    "verify/run.sh",
    "verify/lifecycle-models.verify.json",
    "docs/recovery.md",
  ]) {
    assert.equal(shouldRunWorkflowTests([workflowInput], false, repo), true, workflowInput);
  }

  assert.equal(shouldRunWorkflowTests(["apps/bot/test/doc-check.test.ts"], false, repo), true);
  assert.equal(shouldRunWorkflowTests(["apps/bot/src/rank.ts"], false, repo), false);
  assert.equal(shouldRunWorkflowTests(["apps/bot/test/rank.test.ts"], false, repo), false);
  assert.equal(shouldRunWorkflowTests(["README.md"], false, repo), false);
});

test("changing tools/coherence, helper inputs, or hook files runs the required Coherence checks", () => {
  const repo = repoWith({
    "apps/relay/src/main.ts": "export const ok = true;\n",
    "addon/coherence.config.json": '{"tests":[]}\n',
    "verify/lifecycle-models.verify.json": '{"checks":[]}\n',
  });

  assert.deepEqual(coherencePlan(repo, ["tools/coherence/advice.mjs"], COHERENCE_PROJECTS), { mode: "full", runHooksTest: true, runHelperTests: true });
  assert.deepEqual(coherencePlan(repo, ["coherence.config.json"], COHERENCE_PROJECTS), { mode: "full", runHooksTest: true, runHelperTests: true });
  assert.deepEqual(coherencePlan(repo, ["package-lock.json"], COHERENCE_PROJECTS), { mode: "full", runHooksTest: true, runHelperTests: true });

  assert.deepEqual(coherencePlan(repo, ["verify/lifecycle-models.verify.json"], COHERENCE_PROJECTS), {
    mode: "none",
    runHooksTest: false,
    runHelperTests: true,
  });

  assert.deepEqual(coherencePlan(repo, ["verify/tsconfig.lifecycle-models.json"], COHERENCE_PROJECTS), {
    mode: "none",
    runHooksTest: false,
    runHelperTests: true,
  });

  assert.deepEqual(coherencePlan(repo, ["addon/coherence.config.json"], COHERENCE_PROJECTS), {
    mode: "projects",
    projects: ["addon"],
    runHooksTest: false,
    runHelperTests: true,
  });

  assert.deepEqual(coherencePlan(repo, ["packages/core/package.json"], COHERENCE_PROJECTS), {
    mode: "projects",
    projects: ["packages/core"],
    runHooksTest: false,
    runHelperTests: true,
  });

  for (const hookFile of [
    ".claude/settings.json",
    ".codex/hooks.json",
    ".opencode/plugins/coherence.ts",
    ".pi/extensions/coherence.ts",
    ".agents/hooks.json",
    "scripts/install-hooks.ts",
  ]) {
    assert.deepEqual(coherencePlan(repo, [hookFile], COHERENCE_PROJECTS), { mode: "none", runHooksTest: true, runHelperTests: false });
  }

  assert.deepEqual(coherencePlan(repo, [".claude/settings.json", "apps/relay/src/main.ts"], COHERENCE_PROJECTS), {
    mode: "projects",
    projects: ["apps/relay"],
    runHooksTest: true,
    runHelperTests: false,
  });
});

test("changing a tracked source file selects only its affected Coherence projects and importing tests", () => {
  const repo = repoWith({
    "packages/core/coherence.config.json": JSON.stringify({
      testJson: ["node", "../../tools/coherence/test-json.mjs", "{out}", "{filter}", "--node", "../../apps/bot/test/core/discord-post-once.test.ts"],
    }),
    "packages/core/src/raid-schedule.ts": "export {};\n",
    "apps/bot/test/schedule.test.ts": 'import "@tiger/core/raid-schedule";\n',
    "apps/bot/test/core/discord-post-once.test.ts": "export {};\n",
    "apps/relay/src/main.ts": "export {};\n",
    "apps/relay/test/gateway.test.ts": 'import "../src/main.ts";\n',
  });

  assert.deepEqual(affectedTests(repo, ["apps/relay/src/main.ts"]), ["apps/relay/test/gateway.test.ts"]);
  assert.deepEqual(coherencePlan(repo, ["apps/relay/src/main.ts"], COHERENCE_PROJECTS), {
    mode: "projects",
    projects: ["apps/relay"],
    runHooksTest: false,
    runHelperTests: false,
  });

  assert.deepEqual(affectedTests(repo, ["packages/core/src/raid-schedule.ts"]), ["apps/bot/test/schedule.test.ts"]);
  assert.deepEqual(coherencePlan(repo, ["packages/core/src/raid-schedule.ts"], COHERENCE_PROJECTS), {
    mode: "projects",
    projects: ["apps/bot", "packages/core"],
    runHooksTest: false,
    runHelperTests: false,
  });

  assert.deepEqual(coherencePlan(repo, ["apps/bot/test/core/discord-post-once.test.ts"], COHERENCE_PROJECTS), {
    mode: "projects",
    projects: ["apps/bot", "packages/core"],
    runHooksTest: false,
    runHelperTests: false,
  });

  assert.deepEqual(coherencePlan(repo, ["docs/recovery.md"], COHERENCE_PROJECTS), {
    mode: "none",
    runHooksTest: false,
    runHelperTests: false,
  });
});

test("deleting files or removing doc references triggers Coherence helper and workflow tests", () => {
  const repo = repoWith({
    "apps/bot/src/rank.ts": "export const rank = 1;\n",
    "scripts/garden-check.test.ts": "export const ok = true;\n",
  });

  assert.deepEqual(
    [...deletedPaths("D apps/bot/test/raid-hold.test.ts\nR apps/bot/test/{old => new}.test.ts\nM apps/bot/src/rank.ts\n")],
    ["apps/bot/test/raid-hold.test.ts", "apps/bot/test/old.test.ts"],
  );

  assert.deepEqual(
    coherencePlan(repo, ["apps/bot/test/raid-hold.test.ts"], COHERENCE_PROJECTS, false, new Set(["apps/bot/test/raid-hold.test.ts"])),
    {
      mode: "projects",
      projects: ["apps/bot"],
      runHooksTest: false,
      runHelperTests: true,
    },
  );

  assert.equal(
    shouldRunWorkflowTests(["scripts/garden-check.test.ts"], false, repo, new Set(["scripts/garden-check.test.ts"])),
    true,
  );
  assert.equal(
    shouldRunWorkflowTests(["scripts/garden-check.test.ts"], false, repo, new Set(), true),
    true,
  );
  assert.equal(
    shouldRunWorkflowTests(["scripts/garden-check.test.ts"], false, repo, new Set(), false),
    false,
  );
});

test("mutating repo.text and repo.files in place between calls immediately discovers newly importing tests", () => {
  const text = new Map<string, string>(
    Object.entries({
      "packages/core/package.json": CORE_PACKAGE,
      "apps/bot/src/rank.ts": "export const rank = 1;\n",
      "apps/bot/test/other.test.ts": "export {};\n",
    }),
  );

  const files = [...text.keys()];
  const repo: Repo = { files, text };

  assert.deepEqual(affectedTests(repo, ["apps/bot/src/rank.ts"]), []);
  assert.deepEqual(coherencePlan(repo, ["apps/bot/src/rank.ts"], COHERENCE_PROJECTS), {
    mode: "projects",
    projects: ["apps/bot"],
    runHooksTest: false,
    runHelperTests: false,
  });

  text.set("apps/bot/test/other.test.ts", 'import "../src/rank.ts";\n');
  text.set("apps/relay/test/uses-rank.test.ts", 'import "../../bot/src/rank.ts";\n');
  files.push("apps/relay/test/uses-rank.test.ts");

  assert.deepEqual(affectedTests(repo, ["apps/bot/src/rank.ts"]), [
    "apps/bot/test/other.test.ts",
    "apps/relay/test/uses-rank.test.ts",
  ]);
  assert.deepEqual(coherencePlan(repo, ["apps/bot/src/rank.ts"], COHERENCE_PROJECTS), {
    mode: "projects",
    projects: ["apps/bot", "apps/relay"],
    runHooksTest: false,
    runHelperTests: false,
  });
});
