import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Option } from "effect";
import { parseBaselineText } from "../../../tools/oxlint/tiger/config.ts";
import { analyzeRepoSource, analyzeSource } from "../../../tools/architecture/analyzer.ts";
import { runArchitectureCheck, runCli } from "../../../tools/architecture/check.ts";
import { FENCE_RULE_IDS, type FenceRuleId, type FenceViolation, type SourceInput } from "../../../tools/architecture/model.ts";
import { evaluateFence } from "../../../tools/architecture/rules.ts";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

function checkSynthetic(sources: readonly SourceInput[], packageExports?: ReadonlyMap<string, string>): FenceViolation[] {
  const modules = sources.map(analyzeSource);

  return evaluateFence(modules, packageExports !== undefined ? { packageExports } : undefined);
}

function ruleLines(violations: readonly FenceViolation[]): string[] {
  return violations.map(item => `${item.rule} ${item.path}:${item.line}`);
}

it("checks capability code for type escapes and runtime imports", () => {
  const violations = checkSynthetic([{ path: "packages/capability/src/unsafe.ts", content: 'import { readFile } from "node:fs";\nexport const value: any = readFile!;' }]);

  assert.deepEqual(violations.map(item => item.rule).sort(), ["no-untracked-type-escape", "no-untracked-type-escape", "workspace-boundary"]);
});

it("analyzeRepoSource enforces SAFETY substantive reasons, Oxlint-ignored files, and JSX script bodies", () => {
  const placeholderSafety = evaluateFence([
    analyzeRepoSource({
      path: "apps/bot/src/placeholder-safety.ts",
      content: "// SAFETY: TODO\nexport const value = (1 as unknown) as string;\n",
    }),
  ]);

  assert.ok(
    placeholderSafety.some(item => item.rule === "no-untracked-type-escape"),
    `Expected placeholder SAFETY comment to fail, got: ${JSON.stringify(placeholderSafety)}`,
  );

  const singlePlaceholderSafety = evaluateFence([
    analyzeRepoSource({
      path: "apps/bot/src/single-placeholder-safety.ts",
      content: "// SAFETY: TODO\nexport const value = 1 as number;\n",
    }),
  ]);

  assert.ok(
    singlePlaceholderSafety.some(item => item.rule === "no-untracked-type-escape" && item.message.includes("SAFETY:")),
    `Expected single assertion with // SAFETY: TODO to fail, got: ${JSON.stringify(singlePlaceholderSafety)}`,
  );

  const oxlintIgnored = evaluateFence([
    analyzeRepoSource({
      path: "tools/oxlint/tiger/oxlint-plugin-p.ts",
      content: "// @ts-ignore\nexport const ignored = 1;\n",
    }),
  ]);

  assert.ok(
    oxlintIgnored.some(item => item.rule === "explicit-bypass-reason"),
    `Expected @ts-ignore in Oxlint-ignored file to fail, got: ${JSON.stringify(oxlintIgnored)}`,
  );

  const jsxScript = evaluateFence([
    analyzeRepoSource({
      path: "apps/site/src/components/InlineScript.tsx",
      content: "export const InlineScript = () => <script>const x: any = 1; const y = value!;</script>;\n",
    }),
  ]);

  const jsxTypeEscapes = jsxScript.filter(item => item.rule === "no-untracked-type-escape");
  assert.equal(jsxTypeEscapes.length, 2, `Expected both any and non-null in JSX <script> to fail, got: ${JSON.stringify(jsxScript)}`);
  assert.ok(jsxTypeEscapes.some(item => item.message.includes("any")));
  assert.ok(jsxTypeEscapes.some(item => item.message.includes("Non-null")));
});

it("tracks browser->tooling->server transitive imports", () => {
  const toolingBridgeViolations = checkSynthetic([
    {
      path: "apps/site/src/lib/server-db.ts",
      content: 'import { readFile } from "node:fs/promises";\nexport const read = readFile;\n',
    },
    {
      path: "tools/bridge/server-helper.ts",
      content: 'import { read } from "../../apps/site/src/lib/server-db.ts";\nexport const bridged = read;\n',
    },
    {
      path: "apps/site/src/scripts/client-via-tooling.ts",
      content: 'import { bridged } from "../../../../tools/bridge/server-helper.ts";\nexport const run = bridged;\n',
    },
  ]);

  assert.ok(
    toolingBridgeViolations.some(
      item =>
        item.rule === "site-client-server-boundary"
        && item.path === "apps/site/src/scripts/client-via-tooling.ts"
        && item.message.includes("tools/bridge/server-helper.ts"),
    ),
    `Expected browser->tooling->server boundary violation, got: ${JSON.stringify(toolingBridgeViolations)}`,
  );
});

it("extracts require calls on test modules", () => {
  const testRequireModule = analyzeSource({
    path: "apps/bot/test/require-extraction.test.ts",
    content: [
      'const fs = require("node:fs");',
      'const pathMod = module["\\x72equire"]("node:path");',
      "export const refs = [fs, pathMod];",
      "",
    ].join("\n"),
  });

  assert.deepEqual(
    testRequireModule.imports.map(item => item.specifier),
    ["node:fs", "node:path"],
    `Expected require imports on test module, got: ${JSON.stringify(testRequireModule.imports)}`,
  );
});

it("scans JSX script tags with whitespace after <", () => {
  const spacedJsxViolations = checkSynthetic([
    {
      path: "apps/site/src/components/server-leak.ts",
      content: 'import { readFile } from "node:fs/promises";\nexport const leak = readFile;\n',
    },
    {
      path: "apps/site/src/components/SpacedScript.tsx",
      content: [
        "export const SpacedScript = () => (",
        "  <>",
        "    < Script>const x: any = 1;</ Script>",
        "    <",
        '      script src="./server-leak.ts" />',
        "  </>",
        ");",
        "",
      ].join("\n"),
    },
  ]);

  assert.ok(
    spacedJsxViolations.some(
      item => item.rule === "no-untracked-type-escape" && item.path === "apps/site/src/components/SpacedScript.tsx",
    ),
    `Expected spaced < Script> type escape, got: ${JSON.stringify(spacedJsxViolations)}`,
  );
  assert.ok(
    spacedJsxViolations.some(
      item => item.rule === "site-client-server-boundary" && item.path === "apps/site/src/components/SpacedScript.tsx",
    ),
    `Expected newline-spaced <\\n script src=...> boundary violation, got: ${JSON.stringify(spacedJsxViolations)}`,
  );
});

it("rejects every architecture violation in the repository", () => {
  const result = runArchitectureCheck(REPO_ROOT);

  assert.deepEqual(result.violations, []);
  assert.ok(result.ok);
});

describe("workspace-boundary rule", () => {
  it("fails on relative imports that cross workspace roots and disallowed package dependencies", () => {
    const violations = checkSynthetic([
      {
        path: "apps/relay/src/relay-bad.ts",
        content: `import { signRequestHook } from "../../../packages/core/src/request-hooks.ts";\nexport const x = signRequestHook;`,
      },
      {
        path: "packages/core/src/bad-core.ts",
        content: `import { readFile } from "node:fs/promises";\nimport fs from "fs";\nimport { renderPage } from "@tiger/ui";\nexport const y = [readFile, fs, renderPage];`,
      },
      {
        path: "apps/agent/src/bad-agent.ts",
        content: `import { something } from "@tiger/bot";\nimport { join } from "node:path";\nexport const z = [something, join];`,
      },
      {
        path: "apps/site/src/lib/bad-site.ts",
        content: `import * as Sentry from "@sentry/cloudflare";\nexport const s = Sentry;`,
      },
    ]);

    const boundary = violations.filter(item => item.rule === "workspace-boundary");

    assert.equal(boundary.length, 7);
    assert.ok(boundary.some(item => item.path === "apps/relay/src/relay-bad.ts"));
    assert.ok(boundary.some(item => item.path === "packages/core/src/bad-core.ts" && item.message.includes("node:fs/promises")));
    assert.ok(boundary.some(item => item.path === "packages/core/src/bad-core.ts" && item.message.includes("`fs`")));
    assert.ok(boundary.some(item => item.path === "packages/core/src/bad-core.ts" && item.message.includes("@tiger/ui")));
    assert.ok(boundary.some(item => item.path === "apps/agent/src/bad-agent.ts" && item.message.includes("@tiger/bot")));
    assert.ok(boundary.some(item => item.path === "apps/agent/src/bad-agent.ts" && item.message.includes("node:path")));
    assert.ok(boundary.some(item => item.path === "apps/site/src/lib/bad-site.ts" && item.message.includes("@sentry/cloudflare")));
  });

  it("passes valid workspace package exports", () => {
    const violations = checkSynthetic([
      {
        path: "apps/bot/src/good.ts",
        content: `import { raidForDate } from "@tiger/core/raid-schedule";\nimport { renderCard } from "@tiger/ui/discord-cards";\nexport const ok = [raidForDate, renderCard];`,
      },
      {
        path: "apps/relay/src/good.ts",
        content: `import { readFile } from "node:fs/promises";\nimport { signRequestHook } from "@tiger/core/request-hooks";\nexport const ok = [readFile, signRequestHook];`,
      },
    ]);

    assert.deepEqual(violations, []);
  });

  it("enforces boundaries on backtick dynamic import and require specifiers", () => {
    const violations = checkSynthetic([
      {
        path: "apps/bot/src/index.ts",
        content: `export interface Env { readonly GUILD: string; }`,
      },
      {
        path: "packages/core/src/bad-dynamic.ts",
        content: "export const load = () => [import(`node:fs/promises`), require(`@tiger/ui`)];",
      },
      {
        path: "apps/relay/src/bad-dynamic.ts",
        content: "export const load = () => require(`../../../packages/core/src/request-hooks.ts`);",
      },
      {
        path: "apps/bot/src/bad-dynamic.ts",
        content: "export const load = () => import(`./index.ts`);",
      },
      {
        path: "packages/core/src/bad-paren-require.ts",
        content: "export const load = () => [(require)(`node:fs`), ((require))(`@tiger/ui`)];",
      },
      {
        path: "apps/bot/src/bad-paren-import.ts",
        content: "export const load = () => import((`./index.ts`));",
      },
    ]);

    assert.deepEqual(ruleLines(violations), [
      "bot-entrypoint-isolation apps/bot/src/bad-dynamic.ts:1",
      "bot-entrypoint-isolation apps/bot/src/bad-paren-import.ts:1",
      "workspace-boundary apps/relay/src/bad-dynamic.ts:1",
      "workspace-boundary packages/core/src/bad-dynamic.ts:1",
      "workspace-boundary packages/core/src/bad-dynamic.ts:1",
      "workspace-boundary packages/core/src/bad-paren-require.ts:1",
      "workspace-boundary packages/core/src/bad-paren-require.ts:1",
    ]);
  });

  it("enforces boundaries through type-wrapped dynamic calls, import-equals, and createRequire", () => {
    const violations = checkSynthetic([
      {
        path: "packages/core/src/wrapped-specifiers.ts",
        content: [
          `export const a = () => import("node:fs" as const);`,
          `export const b = () => require("node:fs" as const);`,
          `export const c = () => (require satisfies (specifier: string) => unknown)("@tiger/ui");`,
          `export const d = () => (require as (specifier: string) => unknown)("@tiger/ui" satisfies string);`,
          `export const e = () => (require!)("node:path"!);`,
        ].join("\n"),
      },
      {
        path: "packages/core/src/import-equals.ts",
        content: `import fs = require("node:fs");\nexport const read = fs;`,
      },
      {
        path: "apps/relay/src/create-require-aliased.ts",
        content: [
          `import { createRequire as cr } from "node:module";`,
          `const load = cr(import.meta.url);`,
          `export const leaked = load("@tiger/bot");`,
        ].join("\n"),
      },
      {
        path: "apps/relay/src/create-require-namespace.ts",
        content: [
          `import * as mod from "module";`,
          `const load = mod.createRequire(import.meta.url);`,
          `export const leakedA = load("@tiger/bot" as const);`,
          `export const leakedB = mod.createRequire(import.meta.url)("cloudflare:workers");`,
        ].join("\n"),
      },
      {
        path: "apps/relay/src/create-require-direct.ts",
        content: [
          `import { createRequire } from "node:module";`,
          `export const leaked = createRequire(import.meta.url)("@tiger/bot");`,
        ].join("\n"),
      },
      {
        path: "apps/relay/src/create-require-default-named.ts",
        content: [
          `import { default as m } from "node:module";`,
          `const load = m.createRequire(import.meta.url);`,
          `export const leaked = load("@tiger/bot");`,
        ].join("\n"),
      },
      {
        path: "apps/relay/src/create-require-destructure-assign.ts",
        content: [
          `import * as m from "node:module";`,
          `let cr: typeof m.createRequire;`,
          `({ createRequire: cr } = m);`,
          `const load = cr(import.meta.url);`,
          `export const leaked = load("@tiger/bot");`,
        ].join("\n"),
      },
      {
        path: "apps/relay/src/create-require-shadowed.ts",
        content: [
          `import { createRequire } from "node:module";`,
          `const load = createRequire(import.meta.url);`,
          `export function safe(load: (name: string) => string) {`,
          `  return load("@tiger/bot");`,
          `}`,
          `export const keep = load;`,
        ].join("\n"),
      },
    ]);

    const boundaryLines = ruleLines(violations.filter(item => item.rule === "workspace-boundary"));

    assert.deepEqual(boundaryLines, [
      "workspace-boundary apps/relay/src/create-require-aliased.ts:3",
      "workspace-boundary apps/relay/src/create-require-default-named.ts:3",
      "workspace-boundary apps/relay/src/create-require-destructure-assign.ts:5",
      "workspace-boundary apps/relay/src/create-require-direct.ts:2",
      "workspace-boundary apps/relay/src/create-require-namespace.ts:3",
      "workspace-boundary apps/relay/src/create-require-namespace.ts:4",
      "workspace-boundary packages/core/src/import-equals.ts:1",
      "workspace-boundary packages/core/src/wrapped-specifiers.ts:1",
      "workspace-boundary packages/core/src/wrapped-specifiers.ts:2",
      "workspace-boundary packages/core/src/wrapped-specifiers.ts:3",
      "workspace-boundary packages/core/src/wrapped-specifiers.ts:4",
      "workspace-boundary packages/core/src/wrapped-specifiers.ts:5",
    ]);
  });

  it("tracks ambient declare require/module, named Module import, .default propagation, and parameter defaults", () => {
    const violations = checkSynthetic([
      {
        path: "apps/relay/src/ambient-declare-require.ts",
        content: [
          `declare const require: (id: string) => unknown;`,
          `export const leaked = require("@tiger/bot");`,
        ].join("\n"),
      },
      {
        path: "apps/relay/src/ambient-declare-module.ts",
        content: [
          `declare const module: { require: (id: string) => unknown };`,
          `export const leaked = module.require("@tiger/bot");`,
        ].join("\n"),
      },
      {
        path: "apps/relay/src/named-module-import.ts",
        content: [
          `import { Module } from "node:module";`,
          `const load = Module.createRequire(import.meta.url);`,
          `export const leaked = load("@tiger/bot");`,
        ].join("\n"),
      },
      {
        path: "apps/relay/src/default-destructure-import.ts",
        content: [
          `export async function run() {`,
          `  const { default: m } = await import("node:module");`,
          `  return m.createRequire(import.meta.url)("@tiger/bot");`,
          `}`,
        ].join("\n"),
      },
      {
        path: "apps/relay/src/default-member-chain.ts",
        content: [
          `import * as ns from "node:module";`,
          `export const leaked = ns.default.createRequire(import.meta.url)("@tiger/bot");`,
        ].join("\n"),
      },
      {
        path: "apps/relay/src/param-default-create-require.ts",
        content: [
          `import { createRequire } from "node:module";`,
          `export function load(req = createRequire(import.meta.url)) {`,
          `  return req("@tiger/bot");`,
          `}`,
        ].join("\n"),
      },
    ]);

    const boundaryLines = ruleLines(violations.filter(item => item.rule === "workspace-boundary"));

    assert.deepEqual(boundaryLines, [
      "workspace-boundary apps/relay/src/ambient-declare-module.ts:2",
      "workspace-boundary apps/relay/src/ambient-declare-require.ts:2",
      "workspace-boundary apps/relay/src/default-destructure-import.ts:3",
      "workspace-boundary apps/relay/src/default-member-chain.ts:2",
      "workspace-boundary apps/relay/src/named-module-import.ts:3",
      "workspace-boundary apps/relay/src/param-default-create-require.ts:3",
    ]);
  });
});

describe("core-domain-transport-boundary rule", () => {
  it("fails when core domain, data, Discord transport, and Sentry adapters cross boundaries", () => {
    const violations = checkSynthetic([
      {
        path: "packages/core/src/domain-bad.ts",
        content: `import { createMembersData } from "./data/members.ts";\nimport { verifyDiscordSignature } from "./discord/signature.ts";\nimport * as Sentry from "@sentry/cloudflare";\nexport const bad = [createMembersData, verifyDiscordSignature, Sentry];`,
      },
      {
        path: "packages/core/src/data/data-bad.ts",
        content: `import type { DiscordMessage } from "../discord/types.ts";\nexport type M = DiscordMessage;`,
      },
      {
        path: "packages/core/src/discord/discord-bad.ts",
        content: `import type { D1Database } from "../data/index.ts";\nexport type DB = D1Database;`,
      },
    ]);

    const domainViolations = violations.filter(item => item.rule === "core-domain-transport-boundary");

    assert.equal(domainViolations.length, 5);
    assert.ok(domainViolations.some(item => item.path === "packages/core/src/domain-bad.ts" && item.message.includes("persistence")));
    assert.ok(domainViolations.some(item => item.path === "packages/core/src/domain-bad.ts" && item.message.includes("transport")));
    assert.ok(domainViolations.some(item => item.path === "packages/core/src/domain-bad.ts" && item.message.includes("@sentry/cloudflare")));
    assert.ok(domainViolations.some(item => item.path === "packages/core/src/data/data-bad.ts"));
    assert.ok(domainViolations.some(item => item.path === "packages/core/src/discord/discord-bad.ts"));
  });

  it("fails when a core data module imports Discord transport through the package alias", () => {
    const violations = checkSynthetic(
      [
        { path: "packages/core/src/discord/index.ts", content: "export const gateway = () => 1;" },
        {
          path: "packages/core/src/data/store-bad.ts",
          content: `import { gateway } from "@tiger/core/discord";\nexport const bad = gateway;`,
        },
      ],
      new Map([["@tiger/core/discord", "packages/core/src/discord/index.ts"]]),
    );

    const found = violations.filter(item => item.rule === "core-domain-transport-boundary");

    assert.equal(found.length, 1);
    assert.equal(found[0]?.path, "packages/core/src/data/store-bad.ts");
    assert.match(found[0]?.message ?? "", /must not import core transport module/u);
  });

  it("allows type-only data contracts in core domain and Sentry inside sentry-sink and telemetry", () => {
    const violations = checkSynthetic([
      {
        path: "packages/core/src/domain-good.ts",
        content: `import type { D1Database } from "./data/index.ts";\nimport { foldName } from "./name-fold.ts";\nexport type Reader = (db: D1Database, name: string) => string;\nexport const normalize = foldName;`,
      },
      {
        path: "packages/core/src/sentry-sink.ts",
        content: `import * as Sentry from "@sentry/cloudflare";\nexport const sink = Sentry;`,
      },
      {
        path: "packages/core/src/data/good-data.ts",
        content: `import { foldName } from "../name-fold.ts";\nexport const norm = foldName;`,
      },
    ]);

    assert.deepEqual(violations, []);
  });

  it("resolves the core self alias like a relative import", () => {
    const violations = checkSynthetic([
      { path: "packages/core/src/data/index.ts", content: "export const reserve = () => 1;\nexport interface Actor { readonly member_id: string; }" },
      { path: "packages/core/src/discord/index.ts", content: "export const gateway = () => 1;" },
      {
        path: "packages/core/src/domain.ts",
        content: [
          `import { reserve } from "@tiger/core/data";`,
          `import type { Actor } from "@tiger/core/data";`,
          `import { gateway } from "@tiger/core/discord";`,
          `export const use = (actor: Actor) => [reserve, gateway, actor];`,
        ].join("\n"),
      },
      { path: "packages/core/src/loop-a.ts", content: `import { b } from "@tiger/core/loop-b";\nexport const a = () => b();` },
      { path: "packages/core/src/loop-b.ts", content: `import { a } from "./loop-a.ts";\nexport const b = () => a();` },
    ], new Map([
      ["@tiger/core/data", "packages/core/src/data/index.ts"],
      ["@tiger/core/discord", "packages/core/src/discord/index.ts"],
      ["@tiger/core/loop-b", "packages/core/src/loop-b.ts"],
    ]));

    assert.deepEqual(ruleLines(violations), [
      "core-domain-transport-boundary packages/core/src/domain.ts:1",
      "core-domain-transport-boundary packages/core/src/domain.ts:3",
      "no-value-import-cycle packages/core/src/loop-a.ts:1",
      "no-value-import-cycle packages/core/src/loop-b.ts:1",
    ]);
  });

  it("isolates core-lifecycle to xstate/fsm, effect/Schema, and sibling lifecycle modules while allowing authorized callers", () => {
    const exportsMap = new Map([
      ["@tiger/core/lifecycle/*", "packages/core/src/lifecycle/*.ts"],
      ["@tiger/core/discord", "packages/core/src/discord/index.ts"],
    ]);

    const good = checkSynthetic([
      { path: "packages/core/src/lifecycle/table.ts", content: "export const next = () => null;" },
      {
        path: "packages/core/src/lifecycle/sample.ts",
        content: [
          `import { createFSM } from "xstate/fsm";`,
          `import * as Schema from "effect/Schema";`,
          `import { next } from "./table.ts";`,
          `export const state = [createFSM, Schema, next];`,
        ].join("\n"),
      },
      { path: "packages/core/src/discord/post-once.ts", content: `import { state } from "@tiger/core/lifecycle/sample";\nexport const run = state;` },
      { path: "apps/bot/src/stores/jobs-store.ts", content: `import { state } from "@tiger/core/lifecycle/sample";\nexport const store = state;` },
      { path: "apps/bot/src/domain/work-orders.ts", content: `import { state } from "@tiger/core/lifecycle/sample";\nexport const domain = state;` },
      { path: "apps/bot/src/events-object.ts", content: `import { state } from "@tiger/core/lifecycle/sample";\nexport const obj = state;` },
      { path: "apps/bot/src/index.ts", content: `import { state } from "@tiger/core/lifecycle/sample";\nexport const entry = state;` },
    ], exportsMap);

    assert.deepEqual(good, []);

    const bad = checkSynthetic([
      { path: "packages/core/src/name-fold.ts", content: "export const foldName = (v: string) => v;" },
      { path: "packages/core/src/data/d1-types.ts", content: "export interface D1Database {}" },
      { path: "packages/core/src/discord/index.ts", content: "export const send = () => 1;" },
      {
        path: "packages/core/src/lifecycle/bad.ts",
        content: [
          `import { createActor } from "xstate";`,
          `import * as Effect from "effect/Effect";`,
          `import { foldName } from "../name-fold.ts";`,
          `import type { D1Database } from "../data/d1-types.ts";`,
          `import { send } from "@tiger/core/discord";`,
          `export const leaked = [createActor, Effect, foldName, send];`,
          `export type DB = D1Database;`,
        ].join("\n"),
      },
    ], exportsMap);

    assert.deepEqual(ruleLines(bad), [
      "core-domain-transport-boundary packages/core/src/lifecycle/bad.ts:1",
      "core-domain-transport-boundary packages/core/src/lifecycle/bad.ts:2",
      "core-domain-transport-boundary packages/core/src/lifecycle/bad.ts:3",
      "core-domain-transport-boundary packages/core/src/lifecycle/bad.ts:4",
      "core-domain-transport-boundary packages/core/src/lifecycle/bad.ts:5",
    ]);
  });

  it("allows @xstate/effect only in lifecycle/actors and keeps tables from importing it", () => {
    const violations = checkSynthetic([
      {
        path: "packages/core/src/lifecycle/actors/sample.ts",
        content: `import { setupEffect } from "@xstate/effect";\nimport * as Effect from "effect";\nimport { next } from "../table.ts";\nexport const actor = [setupEffect, Effect, next];`,
      },
      { path: "packages/core/src/lifecycle/table.ts", content: "export const next = () => null;" },
      { path: "packages/core/src/lifecycle/direct.ts", content: `import { setupEffect } from "@xstate/effect";\nexport const run = setupEffect;` },
      { path: "packages/core/src/lifecycle/indirect.ts", content: `import { actor } from "./actors/sample.ts";\nexport const run = actor;` },
    ]);

    assert.deepEqual(ruleLines(violations), [
      "core-domain-transport-boundary packages/core/src/lifecycle/direct.ts:1",
      "core-domain-transport-boundary packages/core/src/lifecycle/indirect.ts:1",
    ]);
  });
});

describe("import type nodes", () => {
  it("count as type-only references in every rule", () => {
    const featureSource = { path: "apps/bot/src/feature.ts", content: `export type FeatureEnv = import("./index.ts").Env;` };

    assert.deepEqual(analyzeSource(featureSource).imports, [
      { specifier: "./index.ts", kind: "import", typeOnly: true, names: ["Env"], browser: false, line: 1 },
    ]);

    const violations = checkSynthetic([
      { path: "apps/bot/src/index.ts", content: "export interface Env { readonly GUILD: string; }" },
      featureSource,
      { path: "apps/relay/src/claims.ts", content: `export type Claims = import("../../../packages/core/src/run-token.ts").RunClaims;` },
      { path: "packages/core/src/domain.ts", content: `export type Message = import("./discord/types.ts").Message;\nexport type Member = import("./data/index.ts").Actor;` },
      { path: "apps/bot/src/loop-a.ts", content: `import { b } from "./loop-b.ts";\nexport interface A { readonly value: number; }\nexport const a = () => b();` },
      { path: "apps/bot/src/loop-b.ts", content: `export const b = (): import("./loop-a.ts").A => ({ value: 1 });` },
      { path: "apps/site/src/scripts/client.ts", content: `export type Row = import("../lib/server.ts").Row;` },
      { path: "apps/site/src/lib/server.ts", content: `import { readFile } from "node:fs/promises";\nexport interface Row { readonly id: string; }\nexport const read = () => readFile("x");` },
    ]);

    assert.deepEqual(ruleLines(violations), [
      "bot-entrypoint-isolation apps/bot/src/feature.ts:1",
      "core-domain-transport-boundary packages/core/src/domain.ts:1",
      "workspace-boundary apps/relay/src/claims.ts:1",
    ]);
  });
});

describe("site-client-server-boundary rule", () => {
  it("treats modules that hold a D1 or AI binding as server code and keeps pure shapes browser-safe", () => {
    const names = ["text-model", "decision-model", "application", "inline-db", "ai-caller", "shapes"];

    const sources = [
      { path: "packages/core/src/data/d1-types.ts", content: "export interface D1Database { prepare(sql: string): unknown; }\nexport interface Actor { readonly member_id: string; }" },
      { path: "packages/core/src/text-model.ts", content: `import type { D1Database } from "./data/d1-types.ts";\nexport const runTextModel = (db: D1Database) => db.prepare("SELECT 1");` },
      { path: "packages/core/src/decision-model.ts", content: `import { runTextModel } from "./text-model.ts";\nexport const runDecisionModel = runTextModel;` },
      { path: "packages/core/src/application.ts", content: `export interface ApplicationAi { run(model: string): Promise<object>; }\nexport const ask = (ai: ApplicationAi) => ai.run("model");` },
      { path: "packages/core/src/inline-db.ts", content: `export const count = (db: import("./data/d1-types.ts").D1Database) => db.prepare("SELECT 1");` },
      { path: "packages/core/src/ai-caller.ts", content: `import type { ApplicationAi } from "@tiger/core/application";\nexport const call = (ai: ApplicationAi) => ai.run("model");` },
      { path: "packages/core/src/shapes.ts", content: `import type { Actor } from "@tiger/core/d1-types";\nexport const actorId = (actor: Actor) => actor.member_id;` },
      { path: "apps/site/src/scripts/client.ts", content: names.map(name => `import "@tiger/core/${name}";`).join("\n") },
    ];

    const exportsMap = new Map([
      ["@tiger/core/d1-types", "packages/core/src/data/d1-types.ts"],
      ...names.map(name => [`@tiger/core/${name}`, `packages/core/src/${name}.ts`] as const),
    ]);

    const findings = checkSynthetic(sources, exportsMap).filter(item => item.rule === "site-client-server-boundary");

    assert.deepEqual(findings.map(item => item.line), [1, 2, 3, 4, 5]);
  });

  it("follows runtime relays through UI package exports and UI relative imports", () => {
    const sources = [
      { path: "packages/core/src/discord/index.ts", content: "export const gateway = () => 1;\nexport interface Gateway { readonly id: string; }" },
      { path: "packages/ui/src/send.ts", content: `import { gateway } from "@tiger/core/discord";\nexport const send = gateway;` },
      { path: "packages/ui/src/relay.ts", content: `import { send } from "./send.ts";\nexport const relay = send;` },
      { path: "packages/ui/src/page.ts", content: `export { send } from "./send.ts";` },
      { path: "packages/ui/src/types.ts", content: `export type { Gateway } from "@tiger/core/discord";\nexport const label = "safe";` },
      {
        path: "apps/site/src/scripts/client.ts",
        content: `import { relay } from "@tiger/ui/relay";\nimport { send } from "@tiger/ui";\nimport { label } from "@tiger/ui/types";\nexport const all = [relay, send, label];`,
      },
    ];

    const exportsMap = new Map([
      ["@tiger/core/discord", "packages/core/src/discord/index.ts"],
      ["@tiger/ui", "packages/ui/src/page.ts"],
      ["@tiger/ui/relay", "packages/ui/src/relay.ts"],
      ["@tiger/ui/types", "packages/ui/src/types.ts"],
    ]);

    const findings = checkSynthetic(sources, exportsMap).filter(item => item.rule === "site-client-server-boundary");

    assert.deepEqual(findings.map(item => item.line), [1, 2]);
    assert.match(findings[0]?.message ?? "", /packages\/ui\/src\/relay\.ts -> packages\/ui\/src\/send\.ts -> packages\/core\/src\/discord\/index\.ts/u);
  });

  it("checks bundled Astro script blocks as browser code apart from the frontmatter", () => {
    const page = [
      "---",
      `import { load } from "../lib/server-db.ts";`,
      "const rows = await load();",
      "---",
      `<!-- <script>import "../lib/server-db.ts";</script> -->`,
      `<style>.note::after { content: "<script>"; }</style>`,
      `<p title="<script>" data-count={rows.filter(row => row > "<script>").length}>Rows</p>`,
      `<script type="application/json" set:html={JSON.stringify(rows)}></script>`,
      `<script is:inline>import "../lib/server-db.ts";</script>`,
      "<script>",
      `  // import "../lib/server-db.ts";`,
      `  import { pure } from "../lib/pure.ts";`,
      `  import { load } from "../lib/server-db.ts";`,
      `  const label = "<script>";`,
      `  const first = document.querySelector("p")!;`,
      "  console.log(pure, load, label, first);",
      "</script>",
      `<script src="../lib/server-db.ts"></script>`,
    ].join("\n");

    const violations = checkSynthetic([
      { path: "apps/site/src/pages/loot.astro", content: page },
      { path: "apps/site/src/lib/server-db.ts", content: `import { readFile } from "node:fs/promises";\nexport const load = () => readFile("rows", "utf8");` },
      { path: "apps/site/src/lib/pure.ts", content: "export const pure = 1;" },
    ]);

    assert.deepEqual(ruleLines(violations), [
      "no-untracked-type-escape apps/site/src/pages/loot.astro:15",
      "site-client-server-boundary apps/site/src/pages/loot.astro:9",
      "site-client-server-boundary apps/site/src/pages/loot.astro:13",
      "site-client-server-boundary apps/site/src/pages/loot.astro:18",
    ]);
  });

  it("analyzes Astro module/inline scripts and template/attribute expressions for imports, bypasses, and type escapes", () => {
    const page = [
      "---",
      "const ok = 1;",
      "---",
      `<!-- {/* @ts-ignore */ (ok as any)} -->`,
      `<div title={ok as any}>{/* @ts-ignore */ (ok as any)}</div>`,
      `<script type="module">`,
      `// @ts-ignore`,
      `import "cloudflare:workers";`,
      `const x = 1 as any;`,
      `</script>`,
      `<script type="application/json">{"notJs": true}</script>`,
    ].join("\n");

    const violations = checkSynthetic([
      { path: "apps/site/src/pages/markup-fence.astro", content: page },
    ]);

    assert.deepEqual(ruleLines(violations), [
      "explicit-bypass-reason apps/site/src/pages/markup-fence.astro:5",
      "explicit-bypass-reason apps/site/src/pages/markup-fence.astro:7",
      "no-untracked-type-escape apps/site/src/pages/markup-fence.astro:5",
      "no-untracked-type-escape apps/site/src/pages/markup-fence.astro:5",
      "no-untracked-type-escape apps/site/src/pages/markup-fence.astro:5",
      "no-untracked-type-escape apps/site/src/pages/markup-fence.astro:5",
      "no-untracked-type-escape apps/site/src/pages/markup-fence.astro:9",
      "no-untracked-type-escape apps/site/src/pages/markup-fence.astro:9",
      "site-client-server-boundary apps/site/src/pages/markup-fence.astro:8",
      "workspace-boundary apps/site/src/pages/markup-fence.astro:8",
    ]);
  });

  it("handles regex braces, title/textarea expressions, and JSX-embedded script tags in Astro markup", () => {
    const page = [
      "---",
      "const ok = 1;",
      "---",
      `<div title={/[}]/.test("}") ? (`,
      `// @ts-ignore`,
      `import("cloudflare:workers")`,
      `) : null}></div>`,
      `<title>{/* @ts-ignore */ (ok as any)}</title>`,
      `<textarea>{ok as any}</textarea>`,
      `{true && <script is:inline>import("cloudflare:workers")</script>}`,
    ].join("\n");

    const violations = checkSynthetic([
      { path: "apps/site/src/pages/astro-edge.astro", content: page },
    ]);

    assert.deepEqual(ruleLines(violations), [
      "explicit-bypass-reason apps/site/src/pages/astro-edge.astro:5",
      "explicit-bypass-reason apps/site/src/pages/astro-edge.astro:8",
      "no-untracked-type-escape apps/site/src/pages/astro-edge.astro:8",
      "no-untracked-type-escape apps/site/src/pages/astro-edge.astro:8",
      "no-untracked-type-escape apps/site/src/pages/astro-edge.astro:9",
      "no-untracked-type-escape apps/site/src/pages/astro-edge.astro:9",
      "site-client-server-boundary apps/site/src/pages/astro-edge.astro:10",
      "workspace-boundary apps/site/src/pages/astro-edge.astro:6",
      "workspace-boundary apps/site/src/pages/astro-edge.astro:10",
    ]);
  });

  it("handles regex after control-flow parens and backtick template attributes in Astro markup", () => {
    const page = [
      "---",
      "const ok = 1;",
      "---",
      `{(() => { if (true) /}}/.test("}}"); return (`,
      `// @ts-ignore`,
      `import("cloudflare:workers")`,
      `); })()}`,
      `{(() => { while (false) /}}/.test("}}"); return ok as any; })()}`,
      `{(() => { for (; false;) /}}/.test("}}"); return ok as any; })()}`,
      `<div data-x=\`prefix \${/* @ts-ignore */ (ok as any)} \${import("cloudflare:workers")}\`></div>`,
      `<div data-div={(10 + 2) / 2}>{ok}</div>`,
    ].join("\n");

    const violations = checkSynthetic([
      { path: "apps/site/src/pages/astro-regex-backtick.astro", content: page },
    ]);

    assert.deepEqual(ruleLines(violations), [
      "explicit-bypass-reason apps/site/src/pages/astro-regex-backtick.astro:5",
      "explicit-bypass-reason apps/site/src/pages/astro-regex-backtick.astro:10",
      "no-untracked-type-escape apps/site/src/pages/astro-regex-backtick.astro:8",
      "no-untracked-type-escape apps/site/src/pages/astro-regex-backtick.astro:8",
      "no-untracked-type-escape apps/site/src/pages/astro-regex-backtick.astro:9",
      "no-untracked-type-escape apps/site/src/pages/astro-regex-backtick.astro:9",
      "no-untracked-type-escape apps/site/src/pages/astro-regex-backtick.astro:10",
      "no-untracked-type-escape apps/site/src/pages/astro-regex-backtick.astro:10",
      "workspace-boundary apps/site/src/pages/astro-regex-backtick.astro:6",
      "workspace-boundary apps/site/src/pages/astro-regex-backtick.astro:10",
    ]);
  });

  it("handles regex after block close braces without misparsing object literal division in Astro markup", () => {
    const page = [
      "---",
      "const ok = 1;",
      "---",
      `{(() => { if (ok) { void ok; } /}}/.test("}}"); // @ts-ignore`,
      `return (import("cloudflare:workers") as any); })()}`,
      `{(() => { try { void ok; } catch { void ok; } /}}/.test("}}"); return ok as any; })()}`,
      `{(() => { switch (ok) { default: break; } /}}/.test("}}"); return ok as any; })()}`,
      `<div data-div={({ a: 1 } / 2)} title="a/b">{ok as any}</div>`,
      `{(() => { function f(): number | void {} /}}/.test("}}"); return ok as any; })()}`,
      `{(() => { class C { m() {} } /}}/.test("}}"); return ok as any; })()}`,
    ].join("\n");

    const classExprPage = `{class {m(){}} / 2} <div title="a/b"> { /* @ts-ignore */ import("cloudflare:workers") as any}</div>`;

    const violations = checkSynthetic([
      { path: "apps/site/src/pages/astro-block-close-regex.astro", content: page },
      { path: "apps/site/src/pages/astro-class-expr.astro", content: classExprPage },
    ]);

    assert.deepEqual(ruleLines(violations), [
      "explicit-bypass-reason apps/site/src/pages/astro-block-close-regex.astro:4",
      "explicit-bypass-reason apps/site/src/pages/astro-class-expr.astro:1",
      "no-untracked-type-escape apps/site/src/pages/astro-block-close-regex.astro:5",
      "no-untracked-type-escape apps/site/src/pages/astro-block-close-regex.astro:5",
      "no-untracked-type-escape apps/site/src/pages/astro-block-close-regex.astro:6",
      "no-untracked-type-escape apps/site/src/pages/astro-block-close-regex.astro:6",
      "no-untracked-type-escape apps/site/src/pages/astro-block-close-regex.astro:7",
      "no-untracked-type-escape apps/site/src/pages/astro-block-close-regex.astro:7",
      "no-untracked-type-escape apps/site/src/pages/astro-block-close-regex.astro:8",
      "no-untracked-type-escape apps/site/src/pages/astro-block-close-regex.astro:8",
      "no-untracked-type-escape apps/site/src/pages/astro-block-close-regex.astro:9",
      "no-untracked-type-escape apps/site/src/pages/astro-block-close-regex.astro:9",
      "no-untracked-type-escape apps/site/src/pages/astro-block-close-regex.astro:10",
      "no-untracked-type-escape apps/site/src/pages/astro-block-close-regex.astro:10",
      "no-untracked-type-escape apps/site/src/pages/astro-class-expr.astro:1",
      "no-untracked-type-escape apps/site/src/pages/astro-class-expr.astro:1",
      "workspace-boundary apps/site/src/pages/astro-block-close-regex.astro:5",
      "workspace-boundary apps/site/src/pages/astro-class-expr.astro:1",
    ]);
  });

  it("follows runtime cycles to the server but ignores type imports", () => {
    const sources = [
      { path: "packages/core/src/a.ts", content: 'import "./b.ts"; import "./data/d1-types.ts";' },
      { path: "packages/core/src/b.ts", content: 'import "./a.ts";' },
      { path: "packages/core/src/data/d1-types.ts", content: "export interface DB {}" },
      { path: "packages/core/src/safe.ts", content: 'import type { DB } from "./data/d1-types.ts"; export const label = "safe";' },
      { path: "apps/site/src/scripts/use.ts", content: 'import "@tiger/core/b"; import "@tiger/core/safe";' },
    ];

    const exportsMap = new Map([["@tiger/core/b", "packages/core/src/b.ts"], ["@tiger/core/safe", "packages/core/src/safe.ts"]]);
    const findings = checkSynthetic(sources, exportsMap).filter(item => item.rule === "site-client-server-boundary");

    assert.equal(findings.length, 1);
    assert.match(findings[0]?.message ?? "", /use\.ts -> packages\/core\/src\/b\.ts -> packages\/core\/src\/a\.ts -> packages\/core\/src\/data\/d1-types\.ts/u);
  });

  it("fails on direct and transitive server imports reachable from browser scripts", () => {
    const coreExports = new Map<string, string>([
      ["@tiger/core/members-data", "packages/core/src/data/members.ts"],
    ]);

    const violations = checkSynthetic(
      [
        {
          path: "packages/core/src/data/d1-types.ts",
          content: `export interface D1Database { prepare(sql: string): unknown; }`,
        },
        {
          path: "packages/core/src/data/members.ts",
          content: `import type { D1Database } from "./d1-types.ts";\nexport const load = (db: D1Database) => db;`,
        },
        {
          path: "apps/site/src/lib/server-copy.ts",
          content: `import { readFile } from "node:fs/promises";\nexport const readCopy = () => readFile("x", "utf8");`,
        },
        {
          path: "apps/site/src/lib/server-db.ts",
          content: `import { load } from "@tiger/core/members-data";\nexport const loadMembers = load;`,
        },
        {
          path: "apps/site/src/scripts/bad-client.ts",
          content: [
            `import { readCopy } from "../lib/server-copy.ts";`,
            `import { loadMembers } from "../lib/server-db.ts";`,
            `import { onRequest } from "../middleware.ts";`,
            `export const all = [readCopy, loadMembers, onRequest];`,
          ].join("\n"),
        },
      ],
      coreExports,
    );

    const siteViolations = violations.filter(item => item.rule === "site-client-server-boundary");

    assert.deepEqual(siteViolations.map(item => item.message), [
      "Browser code reaches server-only code: apps/site/src/scripts/bad-client.ts -> apps/site/src/lib/server-copy.ts -> node:fs/promises.",
      "Browser code reaches server-only code: apps/site/src/scripts/bad-client.ts -> apps/site/src/lib/server-db.ts -> packages/core/src/data/members.ts -> packages/core/src/data/d1-types.ts -> a D1 or AI binding type.",
      "Browser code reaches server-only code: apps/site/src/scripts/bad-client.ts -> apps/site/src/middleware.ts -> the site-server layer.",
    ]);
  });

  it("allows browser scripts to import pure client helpers and browser-safe core exports", () => {
    const coreExports = new Map<string, string>([
      ["@tiger/core/crews", "packages/core/src/data/crews.ts"],
    ]);

    const violations = checkSynthetic(
      [
        {
          path: "packages/core/src/data/crews.ts",
          content: `export const CREWS = ["onyx", "amber"] as const;`,
        },
        {
          path: "apps/site/src/lib/pure-view.ts",
          content: `import { CREWS } from "@tiger/core/crews";\nexport const labels = CREWS;`,
        },
        {
          path: "apps/site/src/scripts/good-client.ts",
          content: `import { labels } from "../lib/pure-view.ts";\nexport const count = labels.length;`,
        },
      ],
      coreExports,
    );

    assert.deepEqual(violations, []);
  });
});

it("keeps raw JSON, generated call IDs and console output out of domain handlers", () => {
  const path = "apps/bot/src/capabilities/sample.ts";

  const content = `const payload = JSON.parse(raw);
const id = crypto.randomUUID();
console.warn(payload);
JSON["parse"](raw);
crypto['randomUUID']();
console["info"](payload);
globalThis.JSON.parse(raw);
globalThis.crypto.randomUUID();
globalThis.console.warn(payload);
globalThis["JSON"]["parse"](raw);
other.JSON.parse(raw);
const hint = "JSON.parse(raw)";
return parser.parse(input);`;

  assert.deepEqual(ruleLines(checkSynthetic([{ path, content }])), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(line => `capability-layer-boundary ${path}:${line}`));
  assert.deepEqual(checkSynthetic([{ path: "apps/bot/src/sample.ts", content }]), []);
  assert.deepEqual(checkSynthetic([{ path: "apps/bot/src/capabilities/tool-call.ts", content: "JSON.parse(raw); crypto.randomUUID();" }]), []);
});

it("rejects inline and shared JSON parameter objects in capabilities", () => {
  const path = "apps/bot/src/capabilities/search.ts";

  const content = `const field = { type: "string" };
const shared = { "type": "object", properties: { field } };
const tool = { parameters: {
  type: "object", properties
} };
const generated = { parameters: modelParameters(input) };
const example = '{ "type": "object", "properties": {} }';`;

  assert.deepEqual(ruleLines(checkSynthetic([{ path, content }])), [
    `capability-layer-boundary ${path}:2`,
    `capability-layer-boundary ${path}:3`,
  ]);
  assert.deepEqual(checkSynthetic([{ path: "apps/bot/test/search.test.ts", content }]), []);
});

describe("bot-entrypoint-isolation and capability-layer-boundary rules", () => {
  it("keeps agent tool construction in the capability layer", () => {
    const content = `const tool = { definition, run: async args => args };
const second = { "run"() {}, "definition": spec };
const trace = { type: "function", function: { name, arguments: text } };
const description = { ...tool, definition: next };`;

    const violations = checkSynthetic([
      { path: "apps/bot/src/feature.ts", content },
      { path: "apps/bot/src/capabilities/action.ts", content },
      { path: "apps/bot/test/fixture.ts", content },
    ]);

    assert.deepEqual(ruleLines(violations), [
      "capability-layer-boundary apps/bot/src/feature.ts:1",
      "capability-layer-boundary apps/bot/src/feature.ts:2",
    ]);
  });

  it("fails when bot feature modules import Worker entrypoints", () => {
    const violations = checkSynthetic([
      {
        path: "apps/bot/src/index.ts",
        content: `export interface Env { readonly GUILD: string; }`,
      },
      {
        path: "apps/bot/src/feature-bad.ts",
        content: `import type { Env } from "./index.ts";\nexport type LocalEnv = Env;`,
      },
      {
        path: "apps/bot/src/main.ts",
        content: `import type { Env } from "./index.ts";\nexport type WorkerEnv = Env;`,
      },
    ]);

    const entrypoint = violations.filter(item => item.rule === "bot-entrypoint-isolation");

    assert.equal(entrypoint.length, 1);
    assert.equal(entrypoint[0]?.path, "apps/bot/src/feature-bad.ts");
  });

  it("keeps bot adapters out of capability imports, including type references", () => {
    const violations = checkSynthetic([
      { path: "apps/bot/src/capabilities/price.ts", content: [
        'import type { Row } from "../auction-snapshot.ts";',
        'export { recipe } from "../game-lookup.ts";',
        'type Access = import("../agent-tool-registry.ts").ToolAccess;',
      ].join("\n") },
      { path: "apps/bot/src/auction-snapshot.ts", content: "export type Row = string;" },
      { path: "apps/bot/src/game-lookup.ts", content: "export const recipe = 1;" },
      { path: "apps/bot/src/agent-tool-registry.ts", content: "export type ToolAccess = string;" },
    ]);

    assert.deepEqual(ruleLines(violations), [
      "capability-layer-boundary apps/bot/src/capabilities/price.ts:1",
      "capability-layer-boundary apps/bot/src/capabilities/price.ts:2",
    ]);
  });

  it("lets capabilities use domain programs but not store services or other bot modules", () => {
    const violations = checkSynthetic([
      { path: "apps/bot/src/capabilities/standing.ts", content: [
        'import { LootStore } from "../stores/loot-store.ts";',
        'import { standing } from "../domain/standing.ts";',
        'import { reply } from "../standing-reply.ts";',
      ].join("\n") },
      { path: "apps/bot/src/stores/loot-store.ts", content: "export const LootStore = 1;" },
      { path: "apps/bot/src/domain/standing.ts", content: "export const standing = 1;" },
      { path: "apps/bot/src/standing-reply.ts", content: "export const reply = 1;" },
    ]);

    assert.deepEqual(ruleLines(violations), [
      "capability-layer-boundary apps/bot/src/capabilities/standing.ts:1",
      "capability-layer-boundary apps/bot/src/capabilities/standing.ts:3",
    ]);
  });

  it("lets capabilities import store types and constants but not store services", () => {
    const violations = checkSynthetic([
      { path: "apps/bot/src/capabilities/limits.ts", content: [
        'import { MAX_ROWS, type Row } from "../stores/row-store.ts";',
        'import { RowStore } from "../stores/row-store.ts";',
        'export const all: Row[] = [String(MAX_ROWS), String(RowStore)];',
      ].join("\n") },
      { path: "apps/bot/src/stores/row-store.ts", content: "export const MAX_ROWS = 1; export type Row = string; export const RowStore = 1;" },
    ]);

    assert.deepEqual(ruleLines(violations), ["capability-layer-boundary apps/bot/src/capabilities/limits.ts:2"]);
  });

  it("refuses capability imports of store SQL, layers, fences and the store plumbing modules", () => {
    const violations = checkSynthetic([
      { path: "apps/bot/src/capabilities/raid.ts", content: [
        'import { ACTIVE_RAID_SQL } from "../stores/raid-store.ts";',
        'import { RaidLayer } from "../stores/raid-store.ts";',
        'import { raidStatements } from "../stores/raid-store.ts";',
        'import { Raid } from "../stores/d1.ts";',
        'import { Pool } from "../stores/layers.ts";',
        'import { MAX_RAIDS } from "../stores/raid-store.ts";',
        'export const all = [ACTIVE_RAID_SQL, RaidLayer, raidStatements, Raid, Pool, MAX_RAIDS];',
      ].join("\n") },
      { path: "apps/bot/src/stores/raid-store.ts", content: "export const ACTIVE_RAID_SQL = 1; export const RaidLayer = 1; export const raidStatements = 1; export const MAX_RAIDS = 1;" },
      { path: "apps/bot/src/stores/d1.ts", content: "export const Raid = 1;" },
      { path: "apps/bot/src/stores/layers.ts", content: "export const Pool = 1;" },
    ]);

    assert.deepEqual(ruleLines(violations), [
      "capability-layer-boundary apps/bot/src/capabilities/raid.ts:1",
      "capability-layer-boundary apps/bot/src/capabilities/raid.ts:2",
      "capability-layer-boundary apps/bot/src/capabilities/raid.ts:3",
      "capability-layer-boundary apps/bot/src/capabilities/raid.ts:4",
      "capability-layer-boundary apps/bot/src/capabilities/raid.ts:5",
    ]);
  });

  it("keeps the offline definitions separate from the runtime toolbox and from capability inputs", () => {
    const violations = checkSynthetic([
      { path: "apps/bot/src/agent-definitions.ts", content: 'import { toolbox } from "./agent-tools.ts";' },
      { path: "apps/bot/src/capabilities/input.ts", content: 'import type { Catalog } from "../agent-definitions.ts";' },
    ]);

    assert.deepEqual(violations.map(item => item.rule), ["capability-layer-boundary", "capability-layer-boundary"]);
  });

  it("enforces independence for apps/bot/src/capabilities and agent-tool-registry while permitting Effect services", () => {
    const badViolations = checkSynthetic([
      {
        path: "apps/bot/src/capabilities/bad-cap.ts",
        content: [
          `import { DurableObject } from "cloudflare:workers";`,
          `import { toolbox } from "../agent-tools.ts";`,
          `import { handleRaidCommand } from "../raid-commands.ts";`,
          `export const leaked = [DurableObject, toolbox, handleRaidCommand];`,
        ].join("\n"),
      },
      {
        path: "apps/bot/src/agent-tool-registry.ts",
        content: [
          `import { handleAgentTool } from "./agent-tools-api.ts";`,
          `import { discordFetchWithRetry } from "@tiger/core/discord";`,
          `export const leaked = [handleAgentTool, discordFetchWithRetry];`,
        ].join("\n"),
      },
    ]);

    const capViolations = badViolations.filter(item => item.rule === "capability-layer-boundary");

    assert.equal(capViolations.length, 5);

    const goodViolations = checkSynthetic([
      {
        path: "apps/bot/src/capabilities/shared.ts",
        content: `import { Effect } from "effect";\nexport const ready = Effect.succeed("ok");`,
      },
      {
        path: "apps/bot/src/capabilities/raids.ts",
        content: [
          `import { Effect } from "effect";`,
          `import { raidForDate } from "@tiger/core/raid-schedule";`,
          `import type { D1Database } from "@tiger/core/data";`,
          `import { ready } from "./shared.ts";`,
          `export const raidCapability = { ready, raidForDate, acceptsDb: (db: D1Database) => Effect.succeed(db) };`,
        ].join("\n"),
      },
      {
        path: "apps/bot/src/agent-tool-registry.ts",
        content: [
          `import { raidCapability } from "./capabilities/raids.ts";`,
          `export const REGISTRY = { raid_schedule: raidCapability };`,
        ].join("\n"),
      },
      {
        path: "apps/bot/src/agent-catalog.ts",
        content: [
          `import { raidCapability } from "./capabilities/raids.ts";`,
          `import { REGISTRY } from "./agent-tool-registry.ts";`,
          `export const CATALOG = { raidCapability, REGISTRY };`,
        ].join("\n"),
      },
    ]);

    assert.deepEqual(goodViolations, []);
  });

  it("classifies declarative cartridge modules separately from runtime cartridge adapters", () => {
    const exportsMap = new Map([
      ["@tiger/core/data", "packages/core/src/data/index.ts"],
      ["@tiger/core/discord", "packages/core/src/discord/index.ts"],
    ]);

    const bad = checkSynthetic([
      { path: "packages/core/src/data/index.ts", content: "export interface D1Database {}" },
      { path: "packages/core/src/discord/index.ts", content: "export const send = () => 1;" },
      { path: "apps/bot/src/agent-tools.ts", content: "export const toolbox = () => [];" },
      { path: "apps/bot/src/stores/sample-store.ts", content: "export const SampleStore = 1;\nexport type SampleRow = string;" },
      { path: "apps/bot/src/stores/member-key-store.ts", content: "export const runMemberWrites = () => 1;" },
      { path: "apps/bot/src/stores/craft-store.ts", content: "export const CRAFT_LIMIT = 10;" },
      { path: "apps/bot/src/cartridges/sample/runtime.ts", content: 'import { toolbox } from "../../agent-tools.ts";\nimport { DurableObject } from "cloudflare:workers";\nexport const rt = [toolbox, DurableObject];' },
      {
        path: "apps/bot/src/cartridges/sample/definition.ts",
        content: [
          'import type { D1Database } from "@tiger/core/data";',
          'import { send } from "@tiger/core/discord";',
          'import { SampleStore } from "../../stores/sample-store.ts";',
          'import { rt } from "./runtime.ts";',
          'import { runMemberWrites } from "../../stores/member-key-store.ts";',
          'import "../../stores/craft-store.ts";',
          'export const bad = [send, SampleStore, rt, runMemberWrites];',
          'export type DB = D1Database;',
        ].join("\n"),
      },
      {
        path: "apps/bot/src/cartridges.ts",
        content: 'import { rt } from "./cartridges/sample/runtime.ts";\nexport const CARTRIDGES = [rt];',
      },
      {
        path: "apps/bot/src/cartridges/types.ts",
        content: 'import { SampleStore } from "../stores/sample-store.ts";\nexport const leaked = SampleStore;',
      },
    ], exportsMap);

    assert.deepEqual(ruleLines(bad), [
      "capability-layer-boundary apps/bot/src/cartridges.ts:1",
      "capability-layer-boundary apps/bot/src/cartridges/sample/definition.ts:1",
      "capability-layer-boundary apps/bot/src/cartridges/sample/definition.ts:2",
      "capability-layer-boundary apps/bot/src/cartridges/sample/definition.ts:3",
      "capability-layer-boundary apps/bot/src/cartridges/sample/definition.ts:4",
      "capability-layer-boundary apps/bot/src/cartridges/sample/definition.ts:5",
      "capability-layer-boundary apps/bot/src/cartridges/sample/definition.ts:6",
      "capability-layer-boundary apps/bot/src/cartridges/sample/runtime.ts:1",
      "capability-layer-boundary apps/bot/src/cartridges/sample/runtime.ts:2",
      "capability-layer-boundary apps/bot/src/cartridges/types.ts:1",
    ]);

    const good = checkSynthetic([
      { path: "apps/bot/src/stores/sample-store.ts", content: "export const SampleStore = 1;\nexport type SampleRow = string;" },
      { path: "apps/bot/src/cartridges/types.ts", content: "export interface Cartridge { readonly id: string; }" },
      {
        path: "apps/bot/src/cartridges/sample/definition.ts",
        content: 'import type { SampleRow } from "../../stores/sample-store.ts";\nimport type { Cartridge } from "../types.ts";\nexport type Row = SampleRow;\nexport const def: Cartridge = { id: "sample" };',
      },
      {
        path: "apps/bot/src/cartridges/sample/runtime.ts",
        content: 'import { SampleStore } from "../../stores/sample-store.ts";\nimport { def } from "./definition.ts";\nexport const runtime = { def, SampleStore };',
      },
      {
        path: "apps/bot/src/cartridges.ts",
        content: 'import { def } from "./cartridges/sample/definition.ts";\nexport const BOT_CARTRIDGES = [def];',
      },
      {
        path: "apps/bot/src/cartridges-runtime.ts",
        content: 'import { BOT_CARTRIDGES } from "./cartridges.ts";\nimport { runtime } from "./cartridges/sample/runtime.ts";\nexport const RUNTIMES = [BOT_CARTRIDGES, runtime];',
      },
    ], exportsMap);

    assert.deepEqual(good, []);
  });
});

describe("no-value-import-cycle rule", () => {
  it("fails on runtime value-import cycles and ignores type-only back-edges", () => {
    const cyclic = checkSynthetic([
      { path: "apps/bot/src/cycle-a.ts", content: `import { b } from "./cycle-b.ts";\nexport const a = () => b();` },
      { path: "apps/bot/src/cycle-b.ts", content: `import { a } from "./cycle-a.ts";\nexport const b = () => a();` },
    ]);

    const cycleViolations = cyclic.filter(item => item.rule === "no-value-import-cycle");

    assert.equal(cycleViolations.length, 2);

    const typeOnlyCycle = checkSynthetic([
      { path: "apps/bot/src/type-a.ts", content: `import { makeB } from "./type-b.ts";\nexport interface A { readonly value: number; }\nexport const run = () => makeB();` },
      { path: "apps/bot/src/type-b.ts", content: `import type { A } from "./type-a.ts";\nexport const makeB = (): A => ({ value: 1 });` },
    ]);

    assert.deepEqual(typeOnlyCycle, []);
  });
});

describe("explicit-bypass-reason and no-untracked-type-escape rules", () => {
  it("rejects blanket suppressions and unreasoned bypasses while ignoring directives inside string literals", () => {
    const bad = checkSynthetic([
      {
        path: "apps/bot/src/bypasses.ts",
        content: [
          `// @ts-ignore legacy mismatch`,
          `export const a = 1;`,
          `// @ts-expect-error todo`,
          `export const b = 2;`,
          `/* oxlint-disable */`,
          `export const c = 3;`,
          `// oxlint-disable-next-line`,
          `export const d = 4;`,
          `// eslint-disable-next-line no-control-regex`,
          `export const e = 5;`,
        ].join("\n"),
      },
    ]);

    const bypassViolations = bad.filter(item => item.rule === "explicit-bypass-reason");

    assert.equal(bypassViolations.length, 5);

    const good = checkSynthetic([
      {
        path: "apps/bot/src/valid-bypasses.ts",
        content: [
          `// @ts-expect-error -- Intentional type mismatch fixture for boundary parser test`,
          `export const a = 1;`,
          `// oxlint-disable-next-line no-control-regex -- Strip ASCII control bytes from untrusted logs`,
          `export const pattern = /[\\u0000-\\u001f]/u;`,
          `// Lua serializer must branch on primitive runtime values from decoded JSON.`,
          `// oxlint-disable-next-line anti-slop/no-runtime-typeof`,
          `export const literalText = "// @ts-ignore\\n/* oxlint-disable */\\n// eslint-disable-next-line";`,
        ].join("\n"),
      },
    ]);

    assert.deepEqual(good, []);
  });

  it("flags production type escapes and recognizes SAFETY comments after regex literals", () => {
    const bad = checkSynthetic([
      {
        path: "apps/bot/src/escapes.ts",
        content: [
          `export function bad(input: any) {`,
          `  const forced = input!;`,
          `  const doubleCast = (forced as string) as number;`,
          `  // SAFETY: todo`,
          `  const weakCast = doubleCast as bigint;`,
          `  return weakCast;`,
          `}`,
        ].join("\n"),
      },
      {
        path: "apps/site/src/pages/escapes.astro",
        content: `---\nconst list: readonly string[] = [];\nconst first = list[0]!;\n---\n<p>{first}</p>`,
      },
    ]);

    const escapeViolations = bad.filter(item => item.rule === "no-untracked-type-escape");

    assert.equal(escapeViolations.length, 5);

    const good = checkSynthetic([
      {
        path: "apps/bot/src/safe-cast.ts",
        content: [
          `export const REGEX_WITH_QUOTES = /["']/gu;`,
          `export function safe(raw: readonly string[]) {`,
          `  // SAFETY: The checked table always provides at least one non-empty entry.`,
          `  const tuple = raw as readonly [string, ...string[]];`,
          `  return { tuple, kind: "ok" as const };`,
          `}`,
        ].join("\n"),
      },
    ]);

    assert.deepEqual(good, []);
  });

  it("flags a non-null assertion in a test file and leaves its cast and tooling files alone", () => {
    const bad = checkSynthetic([
      { path: "apps/bot/test/forced.test.ts", content: `export const first = (rows: readonly string[]) => rows[0]!.length;` },
      { path: "apps/site/src/lib/forced.test.ts", content: `export const first = (rows: readonly string[]) => rows[0]!.length;` },
      { path: "tools/sample/forced.ts", content: `export const first = (rows: readonly string[]) => rows[0]!.length;` },
      { path: "apps/bot/test/cast.test.ts", content: `export const cast = (value: unknown) => value as string;` },
      { path: "apps/bot/test/text.test.ts", content: "export const fixture = 'export const read = (v: string | undefined) => v!;';" },
    ]);

    assert.deepEqual(bad.filter(item => item.rule === "no-untracked-type-escape").map(item => item.path), ["apps/bot/test/forced.test.ts", "apps/site/src/lib/forced.test.ts"]);
  });

  it("skips hashbangs when scanning comments and catches hex-escaped require keys", () => {
    const bad = checkSynthetic([
      {
        path: "tools/oxlint/tiger/oxlint-plugin-shebang.ts",
        content: [
          "#!/usr/bin/env node --title=tools/*",
          "// @ts-nocheck",
          "export const value = 1;",
        ].join("\n"),
      },
      {
        path: "apps/bot/src/shebang-safety.ts",
        content: [
          "#!/usr/bin/env node // SAFETY: real reason",
          "export const cast = (input: unknown) => input as string;",
        ].join("\n"),
      },
      {
        path: "packages/core/src/escaped-require.ts",
        content: 'export const load = () => module["\\x72equire"]("@tiger/bot");',
      },
      {
        path: "apps/relay/src/escaped-create-require.ts",
        content: [
          'import * as nodeModule from "node:module";',
          'export const load = () => nodeModule["\\x63reateRequire"](import.meta.url)("../../bot/src/index.ts");',
        ].join("\n"),
      },
    ]);

    assert.ok(bad.some(item => item.rule === "explicit-bypass-reason" && item.path === "tools/oxlint/tiger/oxlint-plugin-shebang.ts"));
    assert.ok(bad.some(item => item.rule === "no-untracked-type-escape" && item.path === "apps/bot/src/shebang-safety.ts"));
    assert.ok(bad.some(item => item.rule === "workspace-boundary" && item.path === "packages/core/src/escaped-require.ts"));
    assert.ok(bad.some(item => item.rule === "workspace-boundary" && item.path === "apps/relay/src/escaped-create-require.ts"));
  });
});

describe("architecture CLI", () => {
  it("follows a JavaScript browser entry through an extensionless import to a server module", () => {
    const root = mkdtempSync(join(tmpdir(), "site-js-"));

    try {
      const site = join(root, "apps/site/src");
      mkdirSync(join(site, "scripts"), { recursive: true });
      mkdirSync(join(site, "lib"));
      writeFileSync(join(site, "page.astro"), '<script src="./scripts/client.js"></script>');
      writeFileSync(join(site, "scripts/client.js"), 'import "../lib/report";');
      writeFileSync(join(site, "lib/report.mjs"), 'import "node:fs";');
      const result = runArchitectureCheck(root);

      assert.ok(result.violations.some(v => v.rule === "site-client-server-boundary" && v.path.endsWith("client.js")));
      writeFileSync(join(site, "lib/report.mjs"), "export const title = 'Report';");
      assert.equal(runCli(root, []).exitCode, 0);

      writeFileSync(join(site, "page.astro"), "---\n// @ts-ignore\nconst x: any = 1;\n---\n<div>{x}</div>");
      const astroViolations = runArchitectureCheck(root).violations;
      assert.ok(astroViolations.some(v => v.rule === "explicit-bypass-reason" && v.path.endsWith("page.astro")));
      assert.ok(astroViolations.some(v => v.rule === "no-untracked-type-escape" && v.path.endsWith("page.astro")));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("requires a site import to have a matching workspace dependency", () => {
    const root = mkdtempSync(join(tmpdir(), "site-import-"));

    try {
      mkdirSync(join(root, "apps/site/src"), { recursive: true });
      const manifest = join(root, "apps/site/package.json");
      writeFileSync(join(root, "apps/site/src/page.ts"), 'import "@tiger/ui";');
      writeFileSync(manifest, "{}");
      assert.equal(runCli(root, []).exitCode, 1);
      writeFileSync(manifest, JSON.stringify({ dependencies: { "@tiger/ui": "*" } }));
      assert.equal(runCli(root, []).exitCode, 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("scans all source roots and rejects a violation even with an old exception file", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "tiger-arch-cli-"));

    try {
      assert.equal(runCli(tempRoot, []).exitCode, 1, "an empty tree is not a valid scan");
      mkdirSync(join(tempRoot, "apps/bot/src/capabilities"), { recursive: true });
      mkdirSync(join(tempRoot, "tools/architecture"), { recursive: true });
      writeFileSync(
        join(tempRoot, "tools/architecture/debt-baseline.json"),
        JSON.stringify({ version: 1, entries: [{
          rule: "capability-layer-boundary",
          path: "apps/bot/src/capabilities/bad.ts",
          count: 1,
          reason: "Old exception for a Worker import in a capability.",
        }] }),
      );
      writeFileSync(
        join(tempRoot, "apps/bot/src/capabilities/clean.ts"),
        `export const ok = 1;\n`,
      );

      for (const dir of ["packages/core/src", "scripts", "tools/architecture", "tools/capabilities", "tools/infra-contract"]) {
        mkdirSync(join(tempRoot, dir), { recursive: true });
        writeFileSync(join(tempRoot, dir, "fixture.ts"), "export const ok = true;\n");
      }

      const passRun = runCli(tempRoot, ["--json"]);

      assert.equal(passRun.exitCode, 0);
      assert.match(passRun.stdout, /"modulesScanned": 6\b/u);

      writeFileSync(
        join(tempRoot, "apps/bot/src/capabilities/bad.ts"),
        `import { DurableObject } from "cloudflare:workers";\nexport const leak = DurableObject;\n`,
      );

      const failRun = runCli(tempRoot, []);

      assert.equal(failRun.exitCode, 1);
      assert.ok(failRun.stderr.includes("capability-layer-boundary"));

      const badFlag = runCli(tempRoot, ["--baseline", "tools/architecture/debt-baseline.json"]);

      assert.equal(badFlag.exitCode, 2);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("keeps the public SQL builder removed, tiger-d1 at zero, and stores isolated from capabilities and site scripts", () => {
    const writesSource = readFileSync(join(REPO_ROOT, "apps/bot/src/stores/actor.ts"), "utf8");
    assert.equal(/\bexport\s+(?:async\s+)?function\s+statement\b/u.test(writesSource), false);
    assert.equal(/\.prepare\b/u.test(writesSource), false);

    const baselineText = readFileSync(join(REPO_ROOT, "tools/oxlint/tiger/baseline.json"), "utf8");
    const baseline = parseBaselineText(baselineText);
    assert.ok(Option.isSome(baseline));
    assert.equal(baseline.value.get("tiger-d1/no-d1-outside-store")?.size ?? 0, 0);

    const violations = checkSynthetic([
      { path: "apps/bot/src/stores/stage-store.ts", content: "export const StageStore = {};" },
      { path: "apps/bot/src/capabilities/bad-stage.ts", content: 'import { StageStore } from "../stores/stage-store.ts"; export const s = StageStore;' },
      { path: "apps/site/src/scripts/bad-stage.ts", content: 'import { StageStore } from "../../../bot/src/stores/stage-store.ts"; export const s = StageStore;' },
    ]);

    assert.ok(violations.some(item => item.rule === "capability-layer-boundary" && item.path === "apps/bot/src/capabilities/bad-stage.ts"));
    assert.ok(violations.some(item => item.rule === "workspace-boundary" && item.path === "apps/site/src/scripts/bad-stage.ts"));
  });

  it("validates declared workspace package exports and rejects missing targets, escapes, and duplicate JSON keys", () => {
    const root = mkdtempSync(join(tmpdir(), "tiger-manifest-"));

    try {
      mkdirSync(join(root, "packages/core/src/lifecycle"), { recursive: true });
      mkdirSync(join(root, "packages/ui/src"), { recursive: true });
      writeFileSync(join(root, "packages/core/src/good.ts"), "export const ok = 1;\n");
      writeFileSync(join(root, "packages/core/src/lifecycle/sample.ts"), "export const state = 1;\n");
      writeFileSync(join(root, "packages/ui/src/secret.ts"), "export const secret = 1;\n");

      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({ name: "fixture-root", private: true }, null, 2),
      );
      writeFileSync(
        join(root, "tsconfig.json"),
        JSON.stringify({ compilerOptions: { strict: true } }, null, 2),
      );
      writeFileSync(
        join(root, "packages/core/package.json"),
        JSON.stringify({
          name: "@tiger/core",
          exports: {
            "./good": "./src/good.ts",
            "./lifecycle/*": "./src/lifecycle/*.ts",
          },
        }, null, 2),
      );

      const valid = runArchitectureCheck(root);
      assert.equal(valid.ok, true);
      assert.deepEqual(valid.violations, []);

      writeFileSync(
        join(root, "packages/core/package.json"),
        JSON.stringify({
          name: "@tiger/core",
          exports: {
            "./good": "./src/good.ts",
            "./missing": "./src/does-not-exist.ts",
          },
        }, null, 2),
      );

      const missingTarget = runArchitectureCheck(root);
      assert.equal(missingTarget.ok, false);
      assert.ok(
        missingTarget.violations.some(
          v => v.rule === "manifest-integrity" && v.path === "packages/core/package.json" && v.message.includes("./missing"),
        ),
      );

      writeFileSync(
        join(root, "packages/core/package.json"),
        JSON.stringify({
          name: "@tiger/core",
          exports: {
            "./escape": "../ui/src/secret.ts",
          },
        }, null, 2),
      );

      const escapedTarget = runArchitectureCheck(root);
      assert.equal(escapedTarget.ok, false);
      assert.ok(
        escapedTarget.violations.some(
          v => v.rule === "manifest-integrity" && v.path === "packages/core/package.json" && v.message.includes("./escape"),
        ),
      );

      writeFileSync(
        join(root, "packages/core/package.json"),
        '{\n  "name": "@tiger/core",\n  "exports": {\n    "./good": "./src/good.ts",\n    "./good": "./src/good.ts"\n  }\n}\n',
      );

      const duplicateExportKey = runArchitectureCheck(root);
      assert.equal(duplicateExportKey.ok, false);
      assert.ok(
        duplicateExportKey.violations.some(
          v => v.rule === "manifest-integrity" && v.path === "packages/core/package.json" && v.message.includes("duplicate JSON key"),
        ),
      );

      writeFileSync(
        join(root, "packages/core/package.json"),
        JSON.stringify({ name: "@tiger/core", exports: { "./good": "./src/good.ts" } }, null, 2),
      );
      writeFileSync(
        join(root, "tsconfig.json"),
        '{\n  "compilerOptions": {\n    "strict": true,\n    "strict": false\n  }\n}\n',
      );

      const duplicateTsConfigKey = runArchitectureCheck(root);
      assert.equal(duplicateTsConfigKey.ok, false);
      assert.ok(
        duplicateTsConfigKey.violations.some(
          v => v.rule === "manifest-integrity" && v.path === "tsconfig.json" && v.message.includes("duplicate JSON key"),
        ),
      );

      writeFileSync(
        join(root, "tsconfig.json"),
        '{\n  // line comment\n  "compilerOptions": {\n    /* block comment */\n    "strict": true,\n  }\n}\n',
      );

      const commentedTsConfig = runArchitectureCheck(root);
      assert.equal(commentedTsConfig.ok, true);
      assert.deepEqual(commentedTsConfig.violations, []);

      writeFileSync(
        join(root, "tsconfig.json"),
        '{\n  // line comment\n  "compilerOptions": {\n    "strict": true,\n    /* duplicate */\n    "strict": false\n  }\n}\n',
      );

      const commentedDuplicateTsConfig = runArchitectureCheck(root);
      assert.equal(commentedDuplicateTsConfig.ok, false);
      assert.ok(
        commentedDuplicateTsConfig.violations.some(
          v => v.rule === "manifest-integrity" && v.path === "tsconfig.json" && v.message.includes("duplicate JSON key"),
        ),
      );

      writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true } }, null, 2));
      writeFileSync(
        join(root, "tsconfig-ci.json"),
        '{\n  "compilerOptions": {\n    "noEmit": true,\n    "noEmit": false\n  }\n}\n',
      );

      const hyphenTsConfig = runArchitectureCheck(root);
      assert.equal(hyphenTsConfig.ok, false);
      assert.ok(
        hyphenTsConfig.violations.some(
          v => v.rule === "manifest-integrity" && v.path === "tsconfig-ci.json" && v.message.includes("duplicate JSON key"),
        ),
      );
      rmSync(join(root, "tsconfig-ci.json"));

      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({ name: "fixture-root", private: true, workspaces: ["packages/*"] }, null, 2),
      );
      mkdirSync(join(root, "packages/new/src"), { recursive: true });
      writeFileSync(join(root, "packages/new/src/index.ts"), "export const fresh = 1;\n");
      writeFileSync(
        join(root, "packages/new/package.json"),
        JSON.stringify({
          name: "@tiger/new",
          exports: {
            "./missing": "./src/absent.ts",
          },
        }, null, 2),
      );

      const dynamicWorkspaceMissing = runArchitectureCheck(root);
      assert.equal(dynamicWorkspaceMissing.ok, false);
      assert.ok(
        dynamicWorkspaceMissing.violations.some(
          v => v.rule === "manifest-integrity" && v.path === "packages/new/package.json" && v.message.includes("./missing"),
        ),
      );

      mkdirSync(join(root, "packages/new/src/nested"), { recursive: true });
      writeFileSync(join(root, "packages/new/src/nested/item.ts"), "export const item = 1;\n");
      writeFileSync(
        join(root, "packages/new/package.json"),
        JSON.stringify({
          name: "@tiger/new",
          exports: {
            ".": {
              types: "./src/index.ts",
              import: "./src/index.ts",
            },
            "./multi/*/*": "./src/*/*.ts",
          },
        }, null, 2),
      );

      const conditionalAndMultiWildcardValid = runArchitectureCheck(root);
      assert.equal(conditionalAndMultiWildcardValid.ok, true);
      assert.deepEqual(conditionalAndMultiWildcardValid.violations, []);

      writeFileSync(
        join(root, "packages/new/package.json"),
        JSON.stringify({
          name: "@tiger/new",
          exports: {
            ".": {
              import: "./src/index.ts",
              types: "./src/missing.d.ts",
            },
          },
        }, null, 2),
      );

      const conditionalMissing = runArchitectureCheck(root);
      assert.equal(conditionalMissing.ok, false);
      assert.ok(
        conditionalMissing.violations.some(
          v => v.rule === "manifest-integrity" && v.path === "packages/new/package.json" && v.message.includes("./src/missing.d.ts"),
        ),
      );

      symlinkSync(join(root, "packages/ui/src/secret.ts"), join(root, "packages/new/src/link.ts"));
      writeFileSync(
        join(root, "packages/new/package.json"),
        JSON.stringify({
          name: "@tiger/new",
          exports: {
            "./link": "./src/link.ts",
          },
        }, null, 2),
      );

      const symlinkEscape = runArchitectureCheck(root);
      assert.equal(symlinkEscape.ok, false);
      assert.ok(
        symlinkEscape.violations.some(
          v => v.rule === "manifest-integrity" && v.path === "packages/new/package.json" && v.message.includes("./link"),
        ),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

interface ArchitectureRuleProof {
  readonly bad: readonly SourceInput[];
  readonly good: readonly SourceInput[];
  readonly packageExports?: ReadonlyMap<string, string>;
  readonly check?: (sources: readonly SourceInput[]) => readonly FenceViolation[];
}

function checkTempRepository(sources: readonly SourceInput[]): readonly FenceViolation[] {
  const dir = mkdtempSync(join(tmpdir(), "tiger-arch-proof-"));

  try {
    for (const file of sources) {
      const fullPath = join(dir, file.path);
      mkdirSync(join(fullPath, ".."), { recursive: true });
      writeFileSync(fullPath, file.content, "utf8");
    }

    return runArchitectureCheck(dir).violations;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const architectureRuleProofs: Readonly<Record<FenceRuleId, ArchitectureRuleProof>> = {
  "workspace-boundary": {
    bad: [
      {
        path: "packages/core/src/bad-runtime.ts",
        content: 'import { readFile } from "node:fs/promises";\nexport const load = readFile;',
      },
    ],
    good: [
      {
        path: "packages/core/src/good-domain.ts",
        content: 'import * as Effect from "effect/Effect";\nexport const ready = Effect.succeed("ok");',
      },
    ],
  },
  "core-domain-transport-boundary": {
    bad: [
      {
        path: "packages/core/src/domain-bad.ts",
        content: 'import { verifyDiscordSignature } from "./discord/signature.ts";\nexport const check = verifyDiscordSignature;',
      },
    ],
    good: [
      {
        path: "packages/core/src/domain-good.ts",
        content: 'import { foldName } from "./name-fold.ts";\nexport const normalize = foldName;',
      },
    ],
  },
  "site-client-server-boundary": {
    bad: [
      {
        path: "apps/site/src/lib/server-reader.ts",
        content: 'import { readFile } from "node:fs/promises";\nexport const load = () => readFile("rows", "utf8");',
      },
      {
        path: "apps/site/src/scripts/client-bad.ts",
        content: 'import { load } from "../lib/server-reader.ts";\nexport const run = load;',
      },
    ],
    good: [
      {
        path: "apps/site/src/lib/pure-format.ts",
        content: 'export const formatLabel = (name: string) => name.trim();',
      },
      {
        path: "apps/site/src/scripts/client-good.ts",
        content: 'import { formatLabel } from "../lib/pure-format.ts";\nexport const run = formatLabel;',
      },
    ],
  },
  "bot-entrypoint-isolation": {
    bad: [
      {
        path: "apps/bot/src/index.ts",
        content: "export interface Env { readonly GUILD: string; }",
      },
      {
        path: "apps/bot/src/feature-bad.ts",
        content: 'import type { Env } from "./index.ts";\nexport type LocalEnv = Env;',
      },
    ],
    good: [
      {
        path: "apps/bot/src/index.ts",
        content: "export interface Env { readonly GUILD: string; }",
      },
      {
        path: "apps/bot/src/main.ts",
        content: 'import type { Env } from "./index.ts";\nexport type WorkerEnv = Env;',
      },
    ],
  },
  "capability-layer-boundary": {
    bad: [
      {
        path: "apps/bot/src/capabilities/bad-cap.ts",
        content: 'import { DurableObject } from "cloudflare:workers";\nexport const leaked = DurableObject;',
      },
    ],
    good: [
      {
        path: "apps/bot/src/capabilities/good-cap.ts",
        content: 'import * as Effect from "effect/Effect";\nexport const ready = Effect.succeed("ok");',
      },
    ],
  },
  "no-value-import-cycle": {
    bad: [
      {
        path: "apps/bot/src/cycle-a.ts",
        content: 'import { b } from "./cycle-b.ts";\nexport const a = () => b();',
      },
      {
        path: "apps/bot/src/cycle-b.ts",
        content: 'import { a } from "./cycle-a.ts";\nexport const b = () => a();',
      },
    ],
    good: [
      {
        path: "apps/bot/src/acyclic-a.ts",
        content: 'import { makeB } from "./acyclic-b.ts";\nexport interface A { readonly id: string; }\nexport const a = () => makeB();',
      },
      {
        path: "apps/bot/src/acyclic-b.ts",
        content: 'import type { A } from "./acyclic-a.ts";\nexport const makeB = (): A => ({ id: "ok" });',
      },
    ],
  },
  "explicit-bypass-reason": {
    bad: [
      {
        path: "apps/bot/src/bad-bypass.ts",
        content: "// @ts-ignore legacy mismatch\nexport const value = 1;",
      },
    ],
    good: [
      {
        path: "apps/bot/src/good-bypass.ts",
        content: "// @ts-expect-error -- Intentional type mismatch for boundary parser check\nexport const value = 1;",
      },
    ],
  },
  "no-untracked-type-escape": {
    bad: [
      {
        path: "apps/bot/src/bad-escape.ts",
        content: "export function read(input: any) { return input; }",
      },
    ],
    good: [
      {
        path: "apps/bot/src/good-escape.ts",
        content: "export function read(input: string) { return input.trim(); }",
      },
    ],
  },
  "manifest-integrity": {
    bad: [
      {
        path: "package.json",
        content: '{"name":"proof","name":"duplicate"}',
      },
    ],
    good: [
      {
        path: "package.json",
        content: '{"name":"proof","private":true}',
      },
    ],
    check: checkTempRepository,
  },
};

function verifyArchitectureProofInventory(proofs: Readonly<Record<string, ArchitectureRuleProof>>): void {
  const expected = [...FENCE_RULE_IDS].toSorted((left, right) => left.localeCompare(right));
  const actual = Object.keys(proofs).toSorted((left, right) => left.localeCompare(right));
  assert.deepEqual(actual, expected, "Architecture rule proofs must cover every FenceRuleId");

  for (const rule of FENCE_RULE_IDS) {
    const proof = proofs[rule];
    assert.ok(proof !== undefined, `Missing architecture proof for ${rule}`);

    const runCheck = proof.check ?? ((files: readonly SourceInput[]) => checkSynthetic(files, proof.packageExports));
    const badViolations = runCheck(proof.bad);
    assert.ok(
      badViolations.some((violation) => violation.rule === rule),
      `Expected failing proof for ${rule} to trigger ${rule}, got [${badViolations.map((v) => v.rule).join(", ")}]`,
    );

    const goodViolations = runCheck(proof.good);
    assert.deepEqual(
      goodViolations,
      [],
      `Expected passing twin for ${rule} to produce 0 violations, got [${goodViolations.map((v) => v.rule).join(", ")}]`,
    );
  }
}

describe("architecture rule proof inventory", () => {
  it("proves every FenceRuleId with a failing case and a clean passing twin", () => {
    verifyArchitectureProofInventory(architectureRuleProofs);
  });

  it("fails the inventory check when an architecture rule drops its proof", () => {
    const incomplete = Object.fromEntries(
      Object.entries(architectureRuleProofs).filter(([rule]) => rule !== "no-value-import-cycle"),
    );

    assert.throws(() => verifyArchitectureProofInventory(incomplete), /Architecture rule proofs must cover every FenceRuleId/u);
  });
});
