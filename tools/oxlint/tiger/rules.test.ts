import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { Option, Schema } from "effect";
import { RuleTester } from "oxlint/plugins-dev";
import xstateEffectPlugin from "@xstate/effect/oxlint";

import boundaryTypesPlugin from "./boundary-types.ts";
import { findSuppressions } from "./check-suppressions.ts";
import {
  normalizeRepoFile,
  normalizeRuleCode,
  tigerAllRules,
  tigerGlobalRules,
  tigerJsPlugins,
  tigerScopedRuleFiles,
  tigerScopeOverrides,
} from "./config.ts";
import d1BoundaryPlugin from "./d1-boundary.ts";
import discordRestBoundaryPlugin from "./discord-rest-boundary.ts";
import effectRecoveryPlugin from "./effect-recovery.ts";
import errorOutputPlugin from "./error-output.ts";
import lifecycleStatePlugin from "./lifecycle-state.ts";
import localNoSwitchPlugin from "./local-no-switch.ts";
import nodeBoundariesPlugin from "./node-boundaries.ts";
import noZodPlugin from "./no-zod.ts";
import boundariesPlugin from "./oxlint-plugin-boundaries.ts";
import debtPlugin from "./oxlint-plugin-debt-ledger.ts";
import effectTestsPlugin from "./oxlint-plugin-effect-tests.ts";
import noCommentsPlugin from "./oxlint-plugin-no-comments.ts";
import patternsPlugin from "./oxlint-plugin-patterns.ts";
import promiseEntryPlugin from "./promise-entry.ts";
import { hasDynamicImportCandidate } from "./rule-helpers.ts";
import testOutcomesPlugin from "./test-outcomes.ts";

const repoRoot = path.resolve(import.meta.dirname, "../../..");

const tester = new RuleTester({
  languageOptions: { parserOptions: { lang: "ts" } },
});

const testedRules = new Set<string>();

function repoFile(relative: string): string {
  return path.join(repoRoot, relative);
}

function readFixture(rule: string, name: string): string {
  return readFileSync(path.join(import.meta.dirname, "fixtures", rule, name), "utf8");
}

function getRule(
  plugin: { readonly rules: Record<string, Parameters<RuleTester["run"]>[1]> },
  name: string,
): Parameters<RuleTester["run"]>[1] {
  const rule = plugin.rules[name];
  assert.ok(rule !== undefined, `Missing rule ${name}`);

  return rule;
}

function registerRule(fullName: string): string {
  testedRules.add(fullName);

  return fullName;
}

test("effect-tests plugin catches manual runtimes only in test files", () => {
  tester.run(
    registerRule("effect-tests/no-manual-effect-runtime-in-tests"),
    getRule(effectTestsPlugin, "no-manual-effect-runtime-in-tests"),
    {
      valid: [
        {
          code: "import { Effect } from 'effect'; Effect.runPromise(Effect.void);",
          filename: repoFile("apps/bot/src/runtime.ts"),
        },
        {
          code: "it.effect('works', () => Effect.void);",
          filename: repoFile("apps/bot/test/sample.test.ts"),
        },
        {
          code: "import { it } from '@effect/vitest'; import * as E from 'effect/Effect'; it.effect('works', () => E.void);",
          filename: repoFile("apps/bot/test/sample.test.ts"),
        },
        {
          code: "import { runPromise } from './harness.ts'; const { runSync } = harness; runPromise(runSync);",
          filename: repoFile("apps/bot/test/sample.test.ts"),
        },
        {
          code: "import type { runPromise } from 'effect/Effect'; export type Run = typeof runPromise;",
          filename: repoFile("apps/bot/test/sample.test.ts"),
        },
        ...[
          "const Effect = makeFake(); Effect.runPromise(program);",
          "let ManagedRuntime: Fake; ManagedRuntime.make(layer);",
          "const harness = (Effect: Fake) => Effect.runSync(program);",
          "import { Effect } from './fake.ts'; Effect.runPromise(program);",
          "import * as ManagedRuntime from './fake.ts'; ManagedRuntime.make(layer);",
          "import Effect from './fake.ts'; const { runPromise } = Effect;",
          "const { Effect } = harness; Effect.runPromise(program);",
          "import { Effect } from 'effect'; const runPromise = 'map'; Effect[runPromise](1);",
          "import { Effect } from 'effect'; const runPromise = 'map'; const { [runPromise]: fn } = Effect; fn(1);",
          "import { Effect } from 'effect'; const run = 'map'; Effect[`${run}Promise`](1);",
          "const runtime = 'effect/Effect'; const E = await import(runtime); E.runPromise(program);",
          "let E: Fake; E = makeFake(); E.runPromise(program);",
        ].map((code) => ({
          code,
          filename: repoFile("apps/bot/test/sample.test.ts"),
        })),
      ],
      invalid: [
        {
          code: "import { Effect } from 'effect'; Effect.runPromise(Effect.void);",
          filename: repoFile("apps/bot/test/sample.test.ts"),
          errors: [{ messageId: "manualRunner" }],
        },
        {
          code: "import { ManagedRuntime } from 'effect'; ManagedRuntime.make(layer);",
          filename: repoFile("apps/bot/test/sample.spec.ts"),
          errors: [{ messageId: "manualRunner" }],
        },
        ...[
          "import { runPromise as rp } from 'effect/Effect'; rp(program);",
          "import { make as runtime } from 'effect/ManagedRuntime'; runtime(layer);",
          "import * as E from 'effect/Effect'; E.runPromise(program);",
          "import { Effect as E } from 'effect'; E.runSync(program);",
          "import * as Fx from 'effect'; Fx.Effect.runFork(program);",
          "import { Effect } from 'effect'; const E = Effect; E.runPromise(program);",
          "import { Effect } from 'effect'; const { runPromise: rp } = Effect; rp(program);",
          "import { Effect } from 'effect'; const run = Effect['runPromise']; run(program);",
          "import { Effect } from 'effect'; program.pipe(Effect.runPromise);",
          "import { ManagedRuntime as MR } from 'effect'; MR.make(layer);",
          "const { Effect: E } = await import('effect'); E.runPromise(program);",
          "const { runPromise } = await import('effect/Effect'); runPromise(program);",
          "import { Effect } from 'effect'; Effect[`runPromise`](program);",
          "import { Effect } from 'effect'; const { [`runPromise`]: run } = Effect; run(program);",
          "const E = await import(`effect/Effect`); E.runPromise(program);",
          "import * as Fx from 'effect'; const { Effect: { runPromise } } = Fx; runPromise(program);",
          "import * as Fx from 'effect'; const { Effect: E = fallback } = Fx; E.runPromise(program);",
          "import * as Fx from 'effect'; const { Effect: { runPromise } = fallback } = Fx; runPromise(program);",
          "import { Effect } from 'effect'; (Effect as Fake).runPromise(program);",
          "import { Effect } from 'effect'; Effect!.runPromise(program);",
          "import { Effect } from 'effect'; (Effect satisfies Fake).runPromise(program);",
          "import { Effect } from 'effect'; (<Fake>Effect).runPromise(program);",
          "import * as Fx from 'effect'; (Fx?.Effect).runPromise(program);",
          "import { Effect } from 'effect'; const E = Effect as Fake; E.runPromise(program);",
          "import { Effect } from 'effect'; let E; E = Effect; E.runPromise(program);",
          "import { Effect } from 'effect'; let run; ({ runPromise: run } = Effect); run(program);",
          "import { Effect } from 'effect'; let runPromise; ({ runPromise } = Effect);",
          "import * as Fx from 'effect'; let E; ({ Effect: E } = Fx); E.runPromise(program);",
        ].map((code) => ({
          code,
          filename: repoFile("apps/bot/test/sample.test.ts"),
          errors: [{ messageId: "manualRunner" }],
        })),
      ],
    },
  );
});

test("no-comments plugin catches prose comments and unreasoned directives", () => {
  tester.run(
    registerRule("no-comments/no-comments"),
    getRule(noCommentsPlugin, "no-comments"),
    {
      valid: [
        {
          code: "// SAFETY: verified non-empty by caller\nexport const x = 1;\n",
          filename: repoFile("apps/bot/src/clean.ts"),
        },
        {
          code: "// oxlint-disable-next-line no-console -- CLI entry prints output\nconsole.log(1);\n",
          filename: repoFile("apps/bot/src/clean.ts"),
        },
      ],
      invalid: [
        {
          code: "// Explain the helper\nexport const x = 1;\n",
          filename: repoFile("apps/bot/src/dirty.ts"),
          output: "export const x = 1;\n",
          errors: [{ messageId: "comment" }],
        },
      ],
    },
  );

  const effectDiagnosticsNextLine = ["@", "effect-diagnostics-next-line"].join("");

  tester.run(
    registerRule("no-comments/directive-reason"),
    getRule(noCommentsPlugin, "directive-reason"),
    {
      valid: [
        {
          code: "// oxlint-disable-next-line no-console -- Prints report\nconsole.log(1);\n",
          filename: repoFile("apps/bot/src/clean.ts"),
        },
        {
          code: `// ${effectDiagnosticsNextLine} floatingEffect:off -- Test trigger\nexport const x = 1;\n`,
          filename: repoFile("apps/bot/src/clean.ts"),
        },
      ],
      invalid: [
        {
          code: "// oxlint-disable-next-line no-console\nconsole.log(1);\n",
          filename: repoFile("apps/bot/src/dirty.ts"),
          errors: [{ messageId: "reason" }],
        },
        {
          code: `// ${effectDiagnosticsNextLine} floatingEffect:off\nexport const x = 1;\n`,
          filename: repoFile("apps/bot/src/dirty.ts"),
          errors: [{ messageId: "effectReason" }],
        },
      ],
    },
  );
});

test("tiger-debt plugin reports suppression directives", () => {
  tester.run(
    registerRule("tiger-debt/debt-ledger"),
    getRule(debtPlugin, "debt-ledger"),
    {
      valid: [
        {
          code: "export const value = 42;\n",
          filename: repoFile("apps/bot/src/clean.ts"),
        },
      ],
      invalid: [
        {
          code: "// oxlint-disable-next-line no-console -- Debug boundary\nconsole.log(1);\n",
          filename: repoFile("apps/bot/src/dirty.ts"),
          errors: [
            {
              message: JSON.stringify({
                directive: "oxlint-disable-next-line no-console",
                kind: "oxlint",
                reason: "Debug boundary",
              }),
            },
          ],
        },
        {
          code: "// @ts-expect-error -- Type probe\nexport const bad: number = 'x';\n",
          filename: repoFile("apps/bot/src/dirty.ts"),
          errors: [
            {
              message: JSON.stringify({
                directive: "@ts-expect-error",
                kind: "typescript",
                reason: "Type probe",
              }),
            },
          ],
        },
        {
          code: "export const x = 1; /*\n eslint-disable-line no-console -- Multiline bypass\n*/\n",
          filename: repoFile("apps/bot/src/dirty.ts"),
          errors: [
            {
              message: JSON.stringify({
                directive: "eslint-disable-line no-console",
                kind: "oxlint",
                reason: "Multiline bypass",
              }),
            },
          ],
        },
        {
          code: "// eslint-disable-next-line no-console -- Single line eslint\nconsole.log(1);\n",
          filename: repoFile("apps/bot/src/dirty.ts"),
          errors: [
            {
              message: JSON.stringify({
                directive: "eslint-disable-next-line no-console",
                kind: "oxlint",
                reason: "Single line eslint",
              }),
            },
          ],
        },
        {
          code: "/* eslint-disable no-alert,\n no-console -- test */\nconsole.log(1);\n",
          filename: repoFile("apps/bot/src/dirty.ts"),
          errors: [
            {
              message: JSON.stringify({
                directive: "eslint-disable no-alert, no-console",
                kind: "oxlint",
                reason: "test",
              }),
            },
          ],
        },
      ],
    },
  );
});

test("tiger-boundaries plugin enforces all ported boundary rules", () => {
  tester.run(
    registerRule("tiger-boundaries/no-browser-globals-on-server"),
    getRule(boundariesPlugin, "no-browser-globals-on-server"),
    {
      valid: [
        {
          code: "export const title = document.title;",
          filename: repoFile("apps/site/src/scripts/client.ts"),
        },
        {
          code: "export const read = (document: { title: string }) => document.title;",
          filename: repoFile("apps/bot/src/server.ts"),
        },
      ],
      invalid: [
        {
          code: "export const title = document.title;",
          filename: repoFile("apps/bot/src/server.ts"),
          errors: [{ messageId: "browserGlobal" }],
        },
      ],
    },
  );

  tester.run(
    registerRule("tiger-boundaries/no-browser-server-imports"),
    getRule(boundariesPlugin, "no-browser-server-imports"),
    {
      valid: [
        {
          code: "import { readFileSync } from 'node:fs'; export const r = readFileSync;",
          filename: repoFile("apps/bot/src/server.ts"),
        },
        {
          code: "import { x } from '@tiger/core/contracts'; export const v = x;",
          filename: repoFile("apps/site/src/scripts/client.ts"),
        },
      ],
      invalid: [
        {
          code: "import { readFileSync } from 'node:fs'; export const r = readFileSync;",
          filename: repoFile("apps/site/src/scripts/client.ts"),
          errors: [{ messageId: "serverImport" }],
        },
        {
          code: "import { x } from '@tiger/core/data'; export const v = x;",
          filename: repoFile("apps/web/src/client/view.ts"),
          errors: [{ messageId: "capabilityImport" }],
        },
      ],
    },
  );

  tester.run(
    registerRule("tiger-boundaries/no-core-adapters"),
    getRule(boundariesPlugin, "no-core-adapters"),
    {
      valid: [
        {
          code: "import { Effect } from 'effect'; export const e = Effect.void;",
          filename: repoFile("packages/core/src/domain.ts"),
        },
        {
          code: "import { z } from 'zod'; export const s = z.string();",
          filename: repoFile("apps/bot/src/adapter.ts"),
        },
        {
          code: "const module = { require: (specifier: string) => specifier }; export const r = module.require('node:fs');",
          filename: repoFile("packages/core/src/domain.ts"),
        },
      ],
      invalid: [
        {
          code: "import { z } from 'zod'; export const s = z.string();",
          filename: repoFile("packages/core/src/domain.ts"),
          errors: [{ messageId: "coreAdapter" }],
        },
        {
          code: "declare const module: NodeModule; export const fs = module.require('node:fs');",
          filename: repoFile("packages/core/src/domain.ts"),
          errors: [{ messageId: "coreAdapter" }],
        },
        {
          code: "type module = string; export const fs = module.require('node:fs');",
          filename: repoFile("packages/core/src/domain.ts"),
          errors: [{ messageId: "coreAdapter" }],
        },
      ],
    },
  );

  tester.run(
    registerRule("tiger-boundaries/no-cross-layer-imports"),
    getRule(boundariesPlugin, "no-cross-layer-imports"),
    {
      valid: [
        {
          code: "import { x } from '@tiger/core/data'; export const v = x;",
          filename: repoFile("apps/bot/src/handler.ts"),
        },
        {
          code: "import { x } from './helper.ts'; export const v = x;",
          filename: repoFile("packages/core/src/domain.ts"),
        },
        ...[
          "apps/bot/scripts/plan-production.ts",
          "apps/bot/test/stage.e2e.ts",
          "apps/agent/test/stack.test.ts",
          "tools/infra-contract/check.ts",
        ].map((file) => ({
          code: "import Stack from '../alchemy.run.ts'; export const load = () => import('../alchemy.run.ts');",
          filename: repoFile(file),
        })),
        ...[
          ["apps/bot/alchemy.run.ts", "import Agent from '../agent/alchemy.run.ts'; export const v = Agent;"],
          ["apps/agent/alchemy.run.ts", "import Bot from '../bot/alchemy.run.ts'; export const v = Bot;"],
          ["apps/bot/vitest.config.ts", "import Stack from './alchemy.run.ts'; export const v = Stack;"],
          ["apps/relay/test/relay.test.ts", "import Stack from '../../bot/alchemy.run.ts'; export const v = Stack;"],
        ].map(([file = "", code = ""]) => ({ code, filename: repoFile(file) })),
      ],
      invalid: [
        {
          code: "import { x } from '@tiger/bot/index'; export const v = x;",
          filename: repoFile("packages/core/src/domain.ts"),
          errors: [{ messageId: "packageApp" }],
        },
        {
          code: "import { x } from '@tiger/core/data'; export const v = x;",
          filename: repoFile("packages/capability/src/contract.ts"),
          errors: [{ messageId: "capabilityDomain" }],
        },
        {
          code: "import { x } from '@tiger/infra/stack'; export const v = x;",
          filename: repoFile("apps/bot/src/handler.ts"),
          errors: [{ messageId: "infraOwner" }],
        },
        ...[
          ["apps/bot/src/handler.ts", "import Stack from '../alchemy.run.ts'; export const v = Stack;"],
          ["apps/bot/src/handler.ts", "export const load = () => import('../alchemy.run.ts');"],
          ["apps/bot/src/stores/store.ts", "export { default } from '../../alchemy.run';"],
          ["apps/bot/production-secrets.ts", "import Stack from './alchemy.run.ts'; export const v = Stack;"],
          ["apps/agent/src/worker.ts", "import Stack from '../alchemy.run.ts'; export const v = Stack;"],
          ["apps/agent/src/worker.ts", "export const load = () => import(`../alchemy.run.js`);"],
          ["apps/agent/src/worker.ts", "import Stack from '@tiger/bot/alchemy.run.ts'; export const v = Stack;"],
          ["apps/relay/src/main.ts", "import Stack from '../../bot/alchemy.run.ts'; export const v = Stack;"],
          ["apps/site/src/pages/index.ts", "import Stack from '@tiger/agent/alchemy.run.ts'; export const v = Stack;"],
          ["apps/bot/src/vite.config.ts", "import Stack from '../alchemy.run.ts'; export const v = Stack;"],
          ["apps/bot/src/handler.ts", "import Stack from '../alchemy.run.ts?raw'; export const v = Stack;"],
          ["apps/bot/src/handler.ts", "import Stack from '../alchemy.run.ts#stack'; export const v = Stack;"],
          ["apps/bot/src/handler.ts", "export const load = () => import('../alchemy.run?from=/..');"],
        ].map(([file = "", code = ""]) => ({
          code,
          filename: repoFile(file),
          errors: [{ messageId: "stackImport" }],
        })),
      ],
    },
  );

  tester.run(
    registerRule("tiger-boundaries/no-devtools-in-production"),
    getRule(boundariesPlugin, "no-devtools-in-production"),
    {
      valid: [
        {
          code: "import { x } from '@tiger/devtools'; export const v = x;",
          filename: repoFile("apps/bot/src/dev/entry.ts"),
        },
        {
          code: "import { x } from '@tiger/devtools'; export const v = x;",
          filename: repoFile("apps/bot/test/dev.test.ts"),
        },
      ],
      invalid: [
        {
          code: "import { x } from '@tiger/devtools'; export const v = x;",
          filename: repoFile("apps/bot/src/index.ts"),
          errors: [{ messageId: "devtools" }],
        },
      ],
    },
  );

  tester.run(
    registerRule("tiger-boundaries/no-feature-transport"),
    getRule(boundariesPlugin, "no-feature-transport"),
    {
      valid: [
        {
          code: "export const load = () => fetch('/api');",
          filename: repoFile("apps/web/src/client/api.ts"),
        },
        {
          code: "export const label = 'ok';",
          filename: repoFile("apps/web/src/features/home.ts"),
        },
        {
          code: "export const load = () => fetch('/api');",
          filename: repoFile("apps/site/src/client/api.ts"),
        },
      ],
      invalid: [
        {
          code: "export const load = () => fetch('/api');",
          filename: repoFile("apps/web/src/features/home.ts"),
          errors: [{ messageId: "featureTransport" }],
        },
        {
          code: "export const load = () => fetch('/api');",
          filename: repoFile("apps/site/src/scripts/client.ts"),
          errors: [{ messageId: "featureTransport" }],
        },
        {
          code: "export const load = (connect) => connect(fetch);",
          filename: repoFile("apps/site/src/scripts/client.ts"),
          errors: [{ messageId: "featureTransport" }],
        },
      ],
    },
  );

  tester.run(
    registerRule("tiger-boundaries/no-hand-rolled-surface"),
    getRule(boundariesPlugin, "no-hand-rolled-surface"),
    {
      valid: [
        {
          code: "import { Rpc } from 'effect/unstable/rpc'; export const r = Rpc.make('ping');",
          filename: repoFile("packages/capability/src/to-rpc.ts"),
        },
        {
          code: "export const r = model.registerTool('ping');",
          filename: repoFile("packages/capability/src/to-web-mcp.ts"),
        },
      ],
      invalid: [
        {
          code: "import { Rpc } from 'effect/unstable/rpc'; export const r = Rpc.make('ping');",
          filename: repoFile("apps/bot/src/rpc.ts"),
          errors: [{ messageId: "handRolled" }],
        },
        {
          code: "export const r = model.registerTool('ping');",
          filename: repoFile("apps/site/src/scripts/client.ts"),
          errors: [{ messageId: "webMcp" }],
        },
        {
          code: "export async function load() { const { Rpc } = await import // comment\n('effect/unstable/rpc'); return Rpc.make('ping'); }",
          filename: repoFile("apps/bot/src/rpc-dynamic-comment.ts"),
          errors: [{ messageId: "handRolled" }],
        },
      ],
    },
  );
});

test("no-feature-transport covers site scripts and leaves site client modules free", () => {
  const scope = tigerScopedRuleFiles["tiger-boundaries/no-feature-transport"];
  const covers = (file: string) => scope.some((pattern) => path.posix.matchesGlob(file, pattern));

  assert.equal(covers("apps/site/src/scripts/events-site.ts"), true);
  assert.equal(covers("apps/site/src/client/events.ts"), false);
});

test("tiger-patterns plugin enforces all ported pattern rules", () => {
  tester.run(
    registerRule("tiger-patterns/acquire-release-constructs-in-acquire-body"),
    getRule(patternsPlugin, "acquire-release-constructs-in-acquire-body"),
    {
      valid: [
        {
          code: "import { Effect } from 'effect'; Effect.acquireRelease(Effect.sync(() => openHandle()), () => Effect.void);",
          filename: repoFile("apps/bot/src/pool.ts"),
        },
      ],
      invalid: [
        {
          code: "import { Effect } from 'effect'; const handle = openHandle(); Effect.acquireRelease(Effect.succeed(handle), () => Effect.void);",
          filename: repoFile("apps/bot/src/pool.ts"),
          errors: [{ messageId: "eagerAcquire" }],
        },
        {
          code: "export async function load() { const { Effect } = await import // comment\n('effect'); const handle = openHandle(); return Effect.acquireRelease(Effect.succeed(handle), () => Effect.void); }",
          filename: repoFile("apps/bot/src/pool-dynamic-comment.ts"),
          errors: [{ messageId: "eagerAcquire" }],
        },
      ],
    },
  );

  tester.run(
    registerRule("tiger-patterns/contract-binding-matches-name"),
    getRule(patternsPlugin, "contract-binding-matches-name"),
    {
      valid: [
        {
          code: "import { defineContract } from '@tiger/capability/contract'; export const searchRaidContract = defineContract('search_raid', {});",
          filename: repoFile("apps/bot/src/capabilities/search.ts"),
        },
        {
          code: "import { defineContract } from './contract.ts'; export const searchRaidContract = defineContract({ name: 'search_raid' });",
          filename: repoFile("apps/bot/src/capabilities/search.ts"),
        },
      ],
      invalid: [
        {
          code: "import { defineContract } from '@tiger/capability/contract'; export const wrongName = defineContract('search_raid', {});",
          filename: repoFile("apps/bot/src/capabilities/search.ts"),
          errors: [{ messageId: "binding" }],
        },
        {
          code: "import { defineContract } from './contract.ts'; export const wrongName = defineContract({ name: 'search_raid' });",
          filename: repoFile("apps/bot/src/capabilities/search.ts"),
          errors: [{ messageId: "binding" }],
        },
      ],
    },
  );

  tester.run(
    registerRule("tiger-patterns/effect-try-needs-catch"),
    getRule(patternsPlugin, "effect-try-needs-catch"),
    {
      valid: [
        {
          code: "import { Effect } from 'effect'; Effect.try({ try: () => 1, catch: (cause) => cause });",
          filename: repoFile("apps/bot/src/parse.ts"),
        },
      ],
      invalid: [
        {
          code: "import { Effect } from 'effect'; Effect.try(() => 1);",
          filename: repoFile("apps/bot/src/parse.ts"),
          errors: [{ messageId: "catch" }],
        },
        {
          code: "export async function load() { const { Effect } = await import // comment\n('effect'); return Effect.try(() => 1); }",
          filename: repoFile("apps/bot/src/parse-dynamic-comment.ts"),
          errors: [{ messageId: "catch" }],
        },
      ],
    },
  );

  tester.run(
    registerRule("tiger-patterns/effect-ui-view-boundaries"),
    getRule(patternsPlugin, "effect-ui-view-boundaries"),
    {
      valid: [
        {
          code: "export const list = (items: { id: string }[]) => items.map((item) => h.li(item.id).key(item.id));",
          filename: repoFile("apps/web/src/features/list.ts"),
        },
        {
          code: "export const list = (items: { id: string }[]) => items.map((item) => h.li.key(item.id).children(item.id));",
          filename: repoFile("apps/site/src/scripts/events-ui.ts"),
        },
        {
          code: "export const rows = (items: { id: string }[]) => items.map((item) => h.tr.key(item.id).children(item.id));",
          filename: repoFile("apps/site/src/client/table.ts"),
        },
        {
          code: "export const btn = h.button('x').attr('aria-label', 'Go');",
          filename: repoFile("apps/site/src/features/controls.ts"),
        },
        {
          code: "export const list = (items: { id: string }[]) => items.map((item) => h.li(item.id));",
          filename: repoFile("apps/site/src/lib/list.ts"),
        },
      ],
      invalid: [
        {
          code: "export const list = (items: { id: string }[]) => items.map((item) => h.li(item.id));",
          filename: repoFile("apps/web/src/features/list.ts"),
          errors: [{ messageId: "missingKey" }],
        },
        {
          code: "export const list = (items: { id: string }[]) => items.map((item, idx) => h.li(item.id).key(idx));",
          filename: repoFile("apps/web/src/features/list.ts"),
          errors: [{ messageId: "position" }],
        },
        {
          code: "export const btn = h.button('x').attr('onclick', 'go()');",
          filename: repoFile("apps/web/src/features/list.ts"),
          errors: [{ messageId: "event" }],
        },
        {
          code: "export const list = (items: { id: string }[]) => items.map((item) => h.li(item.id));",
          filename: repoFile("apps/site/src/scripts/events-ui.ts"),
          errors: [{ messageId: "missingKey" }],
        },
        {
          code: "export const rows = (items: { id: string }[]) => items.map((item, idx) => h.tr.key(idx).children(item.id));",
          filename: repoFile("apps/site/src/client/table.ts"),
          errors: [{ messageId: "position" }],
        },
        {
          code: "export const btn = h.button('x').attr('onclick', 'go()');",
          filename: repoFile("apps/site/src/features/controls.ts"),
          errors: [{ messageId: "event" }],
        },
      ],
    },
  );

  tester.run(
    "xstate-effect/no-inline-effect",
    getRule(xstateEffectPlugin, "no-inline-effect"),
    {
      valid: [
        {
          code: "enq(args.actions.notify, { id: 1 }); enq.spawn(args.actors.worker);",
          filename: repoFile("packages/core/src/lifecycle/actors/sample.ts"),
        },
      ],
      invalid: [
        {
          code: "enq(() => Effect.succeed(1));",
          filename: repoFile("packages/core/src/lifecycle/actors/sample.ts"),
          errors: [{ messageId: "inlineAction" }],
        },
        {
          code: "enq.spawn(createEffectLogic(() => Effect.succeed(1)));",
          filename: repoFile("packages/core/src/lifecycle/actors/sample.ts"),
          errors: [{ messageId: "inlineSpawn" }],
        },
      ],
    },
  );

  tester.run(
    registerRule("tiger-patterns/flag-removal-date"),
    getRule(patternsPlugin, "flag-removal-date"),
    {
      valid: [
        {
          code: "import { defineFlag } from '@tiger/flags'; defineFlag('x', false, { removeBy: '2027-01-15' });",
          filename: repoFile("apps/bot/src/flags.ts"),
        },
      ],
      invalid: [
        {
          code: "import { defineFlag } from '@tiger/flags'; defineFlag('x', false, {});",
          filename: repoFile("apps/bot/src/flags.ts"),
          errors: [{ messageId: "removeBy" }],
        },
      ],
    },
  );

  tester.run(
    registerRule("tiger-patterns/hoist-schema-compile"),
    getRule(patternsPlugin, "hoist-schema-compile"),
    {
      valid: [
        {
          code: "import { Schema } from 'effect'; const Body = Schema.Struct({ id: Schema.String }); const decode = Schema.decodeUnknownSync(Body); export const run = (x: unknown) => decode(x);",
          filename: repoFile("apps/bot/src/decode.ts"),
        },
      ],
      invalid: [
        {
          code: "import { Schema } from 'effect'; export const run = (x: unknown) => Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(x);",
          filename: repoFile("apps/bot/src/decode.ts"),
          errors: [{ messageId: "literal" }],
        },
      ],
    },
  );

  tester.run(
    registerRule("tiger-patterns/no-hand-rolled-hex"),
    getRule(patternsPlugin, "no-hand-rolled-hex"),
    {
      valid: [
        {
          code: "export const encode = (bytes: Uint8Array) => Hex.encode(bytes);",
          filename: repoFile("apps/bot/src/hex.ts"),
        },
        {
          code: "export const encode = (bytes: number[]) => bytes.map((b) => b.toString(16).padStart(8, '0')).join('');",
          filename: repoFile("apps/bot/src/hex.ts"),
        },
        {
          code: "export const encode = (n: number) => n.toString(16).padStart(2, '0');",
          filename: repoFile("apps/bot/src/hex.ts"),
        },
        {
          code: "export const encode = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');",
          filename: repoFile("apps/bot/test/hex.test.ts"),
        },
      ],
      invalid: [
        {
          code: "export const encode = (bytes: number[]) => bytes.map((b) => b.toString(16).padStart(2, '0')).join('');",
          filename: repoFile("apps/bot/src/hex.ts"),
          errors: [{ messageId: "hex" }],
        },
        {
          code: "export const encode = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');",
          filename: repoFile("apps/bot/src/hex.ts"),
          errors: [{ messageId: "hex" }],
        },
        {
          code: "export const encode = (bytes: Uint8Array) => Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');",
          filename: repoFile("apps/bot/src/hex.ts"),
          errors: [{ messageId: "hex" }],
        },
        {
          code: "export const encode = (bytes: Uint8Array) => { let out = ''; for (let i = 0; i < bytes.length; i++) out += bytes[i]!.toString(16).padStart(2, '0'); return out; };",
          filename: repoFile("apps/bot/src/hex.ts"),
          errors: [{ messageId: "hex" }],
        },
      ],
    },
  );

  tester.run(
    registerRule("tiger-patterns/no-module-level-mutable-state"),
    getRule(patternsPlugin, "no-module-level-mutable-state"),
    {
      valid: [
        {
          code: "export const count = 0;",
          filename: repoFile("apps/bot/src/state.ts"),
        },
        {
          code: "const labels = new Map<string, string>([['a', 'b']]); export const getLabel = (key: string) => labels.get(key);",
          filename: repoFile("apps/bot/src/state.ts"),
        },
        {
          code: "const items = ['a', 'b'] as const; export const has = (value: string) => items.includes(value);",
          filename: repoFile("apps/bot/src/state.ts"),
        },
        {
          code: "export const make = () => { const cache = new Map<string, number>(); return (k: string, v: number) => cache.set(k, v); };",
          filename: repoFile("apps/bot/src/state.ts"),
        },
        {
          code: "let count = 0; export const inc = () => ++count;",
          filename: repoFile("apps/bot/test/state.test.ts"),
        },
        {
          code: "const cache = new Map<string, number>(); export const put = (k: string, v: number) => cache.set(k, v);",
          filename: repoFile("apps/bot/test/state.test.ts"),
        },
      ],
      invalid: [
        {
          code: "let count = 0; export const inc = () => ++count;",
          filename: repoFile("apps/bot/src/state.ts"),
          errors: [{ messageId: "moduleState" }],
        },
        {
          code: "const holder: { current: number | undefined } = { current: undefined }; export const set = (n: number) => { holder.current = n; };",
          filename: repoFile("apps/bot/src/state.ts"),
          errors: [{ messageId: "moduleContainer" }],
        },
        {
          code: "const items: string[] = []; export const add = (s: string) => items.push(s);",
          filename: repoFile("apps/bot/src/state.ts"),
          errors: [{ messageId: "moduleContainer" }],
        },
        {
          code: "const cache = new Map<string, number>(); export const put = (k: string, v: number) => cache.set(k, v);",
          filename: repoFile("apps/bot/src/state.ts"),
          errors: [{ messageId: "moduleContainer" }],
        },
        {
          code: "const seen = new Set<string>(); export const mark = (k: string) => seen.add(k);",
          filename: repoFile("apps/bot/src/state.ts"),
          errors: [{ messageId: "moduleContainer" }],
        },
        {
          code: "const record: Record<string, number> = {}; export const del = (k: string) => { delete record[k]; };",
          filename: repoFile("apps/bot/src/state.ts"),
          errors: [{ messageId: "moduleContainer" }],
        },
        {
          code: "const cache = new WeakMap<object, number>(); export const put = (k: object, v: number) => cache.set(k, v);",
          filename: repoFile("apps/bot/src/state.ts"),
          errors: [{ messageId: "moduleContainer" }],
        },
      ],
    },
  );

  tester.run(
    registerRule("tiger-patterns/no-shared-pending-cache"),
    getRule(patternsPlugin, "no-shared-pending-cache"),
    {
      valid: [
        {
          code: "import { Effect } from 'effect'; export const fetch = () => Effect.cached(Effect.succeed(1));",
          filename: repoFile("apps/bot/src/cache.ts"),
        },
      ],
      invalid: [
        {
          code: "import { Effect } from 'effect'; export const cached = Effect.cached(Effect.succeed(1));",
          filename: repoFile("apps/bot/src/cache.ts"),
          errors: [{ messageId: "pendingCache" }],
        },
      ],
    },
  );

  tester.run(
    registerRule("tiger-patterns/no-sleep-in-loop"),
    getRule(patternsPlugin, "no-sleep-in-loop"),
    {
      valid: [
        {
          code: "import { Effect } from 'effect'; export const wait = Effect.gen(function* () { yield* Effect.sleep('1 second'); });",
          filename: repoFile("apps/bot/src/poll.ts"),
        },
        {
          code: "export const fact = (n: number): number => n <= 1 ? 1 : n * fact(n - 1);",
          filename: repoFile("apps/bot/src/poll.ts"),
        },
        {
          code: "import { Effect, Schedule } from 'effect'; export const poll = (eff: Effect.Effect<void>) => Effect.repeat(eff, Schedule.spaced('1 second'));",
          filename: repoFile("apps/bot/src/poll.ts"),
        },
      ],
      invalid: [
        {
          code: "import { Effect } from 'effect'; export const poll = Effect.gen(function* () { while (true) { yield* Effect.sleep('1 second'); } });",
          filename: repoFile("apps/bot/src/poll.ts"),
          errors: [{ messageId: "machine" }],
        },
        {
          code: "import { Effect } from 'effect'; const retry = (n: number): Effect.Effect<void> => Effect.gen(function* () { if (n <= 0) return; yield* Effect.sleep('1 second'); return yield* retry(n - 1); }); export { retry };",
          filename: repoFile("apps/bot/src/poll.ts"),
          errors: [{ messageId: "recursive" }],
        },
        {
          code: "import { Effect } from 'effect'; function wait(): Effect.Effect<void> { return Effect.sleep(100).pipe(Effect.flatMap(() => wait())); } export { wait };",
          filename: repoFile("apps/bot/src/poll.ts"),
          errors: [{ messageId: "recursive" }],
        },
        {
          code: "import { Effect } from 'effect'; const step = Effect.fnUntraced(function* (n: number): Effect.fn.Return<void> { if (n <= 0) return; yield* Effect.sleep(10); return yield* step(n - 1); }); export { step };",
          filename: repoFile("apps/bot/src/poll.ts"),
          errors: [{ messageId: "recursive" }],
        },
      ],
    },
  );

  tester.run(
    registerRule("tiger-patterns/retain-needs-stage-policy"),
    getRule(patternsPlugin, "retain-needs-stage-policy"),
    {
      valid: [
        {
          code: "import { retain } from 'alchemy/RemovalPolicy'; export const p = retain(true);",
          filename: repoFile("apps/bot/alchemy.run.ts"),
        },
      ],
      invalid: [
        {
          code: "import { retain } from 'alchemy/RemovalPolicy'; export const p = retain();",
          filename: repoFile("apps/bot/alchemy.run.ts"),
          errors: [{ messageId: "policy" }],
        },
      ],
    },
  );

  tester.run(
    registerRule("tiger-patterns/shared-waiters"),
    getRule(patternsPlugin, "shared-waiters"),
    {
      valid: [
        {
          code: "import { Ref } from 'effect'; export const make = () => Ref.make(0);",
          filename: repoFile("apps/bot/src/waiter.ts"),
        },
        {
          code: "import { DurableObject } from 'cloudflare:workers'; import { Ref } from 'effect'; export class MyDo extends DurableObject { count = Ref.make(0); }",
          filename: repoFile("apps/bot/src/waiter.ts"),
        },
      ],
      invalid: [
        {
          code: "import { Ref } from 'effect'; export const count = Ref.make(0);",
          filename: repoFile("apps/bot/src/waiter.ts"),
          errors: [{ messageId: "sharedWaiter" }],
        },
      ],
    },
  );

  tester.run(
    registerRule("tiger-patterns/tagged-error-no-message-only"),
    getRule(patternsPlugin, "tagged-error-no-message-only"),
    {
      valid: [
        {
          code: "import { Schema } from 'effect'; export class Missing extends Schema.TaggedError<Missing>()('Missing', { id: Schema.String }) {}",
          filename: repoFile("apps/bot/src/errors.ts"),
        },
        {
          code: "import { Schema } from 'effect'; export class Fixed extends Schema.TaggedError<Fixed>()('Fixed', { message: Schema.Literal('locked') }) {}",
          filename: repoFile("apps/bot/src/errors.ts"),
        },
      ],
      invalid: [
        {
          code: "import { Schema } from 'effect'; export class Opaque extends Schema.TaggedError<Opaque>()('Opaque', { message: Schema.String }) {}",
          filename: repoFile("apps/bot/src/errors.ts"),
          errors: [{ messageId: "messageOnly" }],
        },
      ],
    },
  );

  tester.run(
    registerRule("tiger-patterns/watch-effect-actors"),
    getRule(patternsPlugin, "watch-effect-actors"),
    {
      valid: [
        {
          code: "import { createEffectActor } from '@xstate/effect'; import { watchActor } from '@tiger/capability/actor-watch'; const actor = createEffectActor(m); watchActor('m', actor);",
          filename: repoFile("apps/bot/src/actor.ts"),
        },
      ],
      invalid: [
        {
          code: "import { createEffectActor } from '@xstate/effect'; const actor = createEffectActor(m); export const a = actor;",
          filename: repoFile("apps/bot/src/actor.ts"),
          errors: [{ messageId: "unwatched" }],
        },
      ],
    },
  );
});

test("tiger-local plugin bans switch statements in non-test runtime source", () => {
  tester.run(
    registerRule("tiger-local/no-switch"),
    getRule(localNoSwitchPlugin, "no-switch"),
    {
      valid: [
        {
          code: "const labels = { a: 1, b: 2 } as const satisfies Record<'a' | 'b', number>; export const value = labels.a;",
          filename: repoFile("packages/core/src/clean.ts"),
        },
        {
          code: "export function pick(x: string) { switch (x) { case 'a': return 1; default: return 0; } }",
          filename: repoFile("apps/site/src/lib/sample.test.ts"),
        },
        {
          code: "export function pick(x: string) { switch (x) { case 'a': return 1; default: return 0; } }",
          filename: repoFile("apps/bot/src/test/helper.ts"),
        },
      ],
      invalid: [
        {
          code: "export function pick(x: string) { switch (x) { case 'a': return 1; default: return 0; } }",
          filename: repoFile("apps/bot/src/dirty.ts"),
          errors: [{ messageId: "noSwitch" }],
        },
        {
          code: "export function pick(x: string) { switch (x) { case 'a': return 1; default: return 0; } }",
          filename: repoFile("packages/core/src/dirty.ts"),
          errors: [{ messageId: "noSwitch" }],
        },
      ],
    },
  );
});

test("tiger-d1 allows D1 operations inside apps/bot/src/stores and out-of-scope files", () => {
  tester.run(
    registerRule("tiger-d1/no-d1-outside-store"),
    getRule(d1BoundaryPlugin, "no-d1-outside-store"),
    {
      valid: [
        {
          code: "export const read = (db: D1Database) => db.prepare('ok').first();",
          filename: repoFile("apps/bot/src/stores/tick-store.ts"),
        },
        {
          code: "export const run = (env: { DB: D1Database }) => env.DB.batch([env.DB.prepare('ok')]);",
          filename: repoFile("apps/bot/src/stores/nested/tick-store.ts"),
        },
        {
          code: "import { statement } from './core/writes.ts'; export const q = (db: D1Database) => statement(db, 'ok');",
          filename: repoFile("apps/bot/src/stores/tick-store.ts"),
        },
        {
          code: "export const clean = (value: number) => value + 1;",
          filename: repoFile("apps/bot/src/foo.ts"),
        },
        {
          code: "export const read = (db: D1Database) => db.prepare('ok');",
          filename: repoFile("apps/bot/test/foo.test.ts"),
        },
        {
          code: "export const read = (db: D1Database) => db.prepare('ok');",
          filename: repoFile("packages/core/test/helper.ts"),
        },
        {
          code: "export const read = (db: D1Database) => db.prepare('ok');",
          filename: repoFile("apps/site/src/lib/events-app-contract.test.ts"),
        },
        {
          code: "export const read = (db: D1Database) => db.prepare('ok');",
          filename: repoFile("apps/bot/scripts/migrate.ts"),
        },
        {
          code: "export const read = (db: D1Database) => db.prepare('ok');",
          filename: repoFile("tools/check.ts"),
        },
        {
          code: "export const read = (db: D1Database) => db.prepare('ok');",
          filename: repoFile("scripts/run.ts"),
        },
      ],
      invalid: [
        {
          code: "export const read = (env: { DB: D1Database }) => env.DB.prepare('ok');",
          filename: repoFile("apps/bot/src/stores-other/foo.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
      ],
    },
  );
});

test("tiger-d1 rejects prepare, batch, exec, and withSession outside stores", () => {
  tester.run(
    "tiger-d1/no-d1-outside-store",
    getRule(d1BoundaryPlugin, "no-d1-outside-store"),
    {
      valid: [],
      invalid: [
        {
          code: "export const read = (env: { DB: D1Database }) => env.DB.prepare('ok');",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export const read = (db: D1Database) => db.prepare('ok');",
          filename: repoFile("packages/core/src/data/foo.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export const run = (db: D1Database, list: D1PreparedStatement[]) => db.batch(list);",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export const run = (db: D1Database, list: D1PreparedStatement[]) => db.batch?.(list);",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export const run = (env: { DB: D1Database }) => env.DB.exec('PRAGMA user_version');",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export const run = (env: { DB: D1Database }) => env.DB.withSession('first-primary');",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export const run = (ctx: { env: { DB: D1Database } }) => ctx.env.DB.prepare('ok');",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export class Obj { deps!: { env: { DB: D1Database } }; run() { return this.deps.env.DB.prepare('ok'); } }",
          filename: repoFile("apps/bot/src/discord-standby.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export const run = (rt: { db: D1Database }) => rt.db.prepare('ok');",
          filename: repoFile("apps/bot/src/warcraftlogs-reads.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
      ],
    },
  );
});

test("tiger-d1 ignores Durable Object SQLite, regex exec, and non-D1 prepare by receiver shape", () => {
  tester.run(
    "tiger-d1/no-d1-outside-store",
    getRule(d1BoundaryPlugin, "no-d1-outside-store"),
    {
      valid: [
        {
          code: "export const run = (ctx: { storage: { sql: { exec(q: string): unknown } } }) => ctx.storage.sql.exec('ok');",
          filename: repoFile("apps/bot/src/events-object.ts"),
        },
        {
          code: "export class Standby { deps!: { storage: { sql: { exec(q: string): unknown } } }; run() { return this.deps.storage.sql.exec('ok'); } }",
          filename: repoFile("apps/bot/src/discord-standby.ts"),
        },
        {
          code: "export class Store { sql!: { exec(q: string): unknown }; run() { return this.sql.exec('ok'); } }",
          filename: repoFile("apps/bot/src/events-store.ts"),
        },
        {
          code: "export const run = (adapter: { sql: { exec(q: string): unknown } }) => adapter.sql.exec('ok');",
          filename: repoFile("apps/bot/src/events-signup-owner.ts"),
        },
        {
          code: "export const run = (sql: { exec(q: string): unknown }) => sql.exec('ok');",
          filename: repoFile("apps/bot/src/events-signup-owner.ts"),
        },
        {
          code: "export const run = (ctx: { storage: { sql: { exec(q: string): unknown } } }) => { const db = ctx.storage.sql; return db.exec('ok'); };",
          filename: repoFile("apps/bot/src/events-object.ts"),
        },
        {
          code: "export const run = (ctx: { storage: { sql: { exec(q: string): unknown } } }) => { const { sql: db } = ctx.storage; return db.exec('ok'); };",
          filename: repoFile("apps/bot/src/events-object.ts"),
        },
        {
          code: "export const run = (db: SqlStorage) => db.exec('ok');",
          filename: repoFile("apps/bot/src/events-object.ts"),
        },
        {
          code: "export const run = (owner: { prepare(input: { mode: string }): unknown }) => owner.prepare({ mode: 'run' });",
          filename: repoFile("apps/bot/src/capabilities/event-edit.ts"),
        },
        {
          code: "const TOKEN = /^abc$/u; export const run = (text: string) => [TOKEN.exec(text), /^xyz$/u.exec(text), new RegExp('z').exec(text)];",
          filename: repoFile("apps/bot/src/calendar.ts"),
        },
        {
          code: "export const run = (text: string) => { const db = /^abc$/u; return db.exec(text); };",
          filename: repoFile("apps/bot/src/calendar.ts"),
        },
        {
          code: "function statement(text: string) { return text; } export const run = () => statement('ok');",
          filename: repoFile("apps/bot/src/foo.ts"),
        },
      ],
      invalid: [],
    },
  );
});

test("tiger-d1 flags aliased D1 bindings and raw SQL statement helpers", () => {
  tester.run(
    "tiger-d1/no-d1-outside-store",
    getRule(d1BoundaryPlugin, "no-d1-outside-store"),
    {
      valid: [],
      invalid: [
        {
          code: "export const run = (env: { DB: D1Database }) => { const db = env.DB; return db.prepare('ok'); };",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export const run = (env: { DB: D1Database }) => { const conn = env.DB; return conn.prepare('ok'); };",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export const run = (env: { DB: D1Database }) => { const first = env.DB; const second = first; return second.exec('ok'); };",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export const run = (env: { DB: D1Database }) => { const { DB: conn } = env; return conn.batch([]); };",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export const run = ({ DB: conn }: { DB: D1Database }) => conn.prepare('ok');",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export const run = (conn: D1Database) => conn.prepare('ok');",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export const run = (env: { DB: D1Database }) => { const sql = env.DB; return sql.exec('ok'); };",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export const run = (env: { DB: D1Database }) => { const session = env.DB.withSession('first-primary'); return session.prepare('ok'); };",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }, { messageId: "d1Operation" }],
        },
        {
          code: "export const run = (db: D1Database) => db['prepare']('ok');",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export const run = (env: { DB: D1Database }) => env['DB'].prepare('ok');",
          filename: repoFile("apps/bot/src/index.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export const run = (env: { DB: D1Database }) => env[`DB`][`batch`]([]);",
          filename: repoFile("apps/bot/src/e2e-stage.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export const run = (db: D1Database) => db.prepare('ok');",
          filename: repoFile("packages/core/src/sample.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export const run = (env: { DB: D1Database }) => env.DB.prepare('ok');",
          filename: repoFile("apps/site/src/lib/sample.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
      ],
    },
  );
});

test("tiger-d1 accepts clean migrated entrypoints and StageStore while rejecting raw D1 in them", () => {
  tester.run(
    "tiger-d1/no-d1-outside-store",
    getRule(d1BoundaryPlugin, "no-d1-outside-store"),
    {
      valid: [
        {
          code: "export const runBatch = (db: { prepare(sql: string): object; batch(list: object[]): Promise<unknown[]> }) => db.batch([db.prepare('ok')]);",
          filename: repoFile("apps/bot/src/stores/stage-store.ts"),
        },
        {
          code: "export const handle = (env: { DB: D1Database }, run: (db: D1Database) => Promise<void>) => run(env.DB);",
          filename: repoFile("apps/bot/src/e2e-stage.ts"),
        },
        {
          code: "export const rank = (env: { DB: D1Database }, read: (db: D1Database, id: string) => Promise<string | null>) => read(env.DB, '1');",
          filename: repoFile("apps/bot/src/index.ts"),
        },
      ],
      invalid: [
        {
          code: "export const rank = (env: { DB: D1Database }) => env.DB.prepare('SELECT display_name FROM members WHERE id = ?');",
          filename: repoFile("apps/bot/src/index.ts"),
          errors: [{ messageId: "d1Operation" }, { messageId: "sqlLiteral" }],
        },
        {
          code: "export const run = (env: { DB: { batch(list: object[]): Promise<unknown[]> } }) => env.DB.batch([]);",
          filename: repoFile("apps/bot/src/e2e-stage.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
      ],
    },
  );
});

test("tiger-d1 flags D1 method aliases, destructuring, dump, and prepared statement execution", () => {
  tester.run(
    "tiger-d1/no-d1-outside-store",
    getRule(d1BoundaryPlugin, "no-d1-outside-store"),
    {
      valid: [
        {
          code: "export const run = (db: D1Database, stmt: D1PreparedStatement) => { const batch = db.batch?.bind(db); return [batch, stmt.run()]; };",
          filename: repoFile("apps/bot/src/stores/tick-store.ts"),
        },
        {
          code: "export const run = (ctx: { storage: { sql: { exec(q: string): unknown } } }) => { const e = ctx.storage.sql.exec; const { exec } = ctx.storage.sql; return [e, exec]; };",
          filename: repoFile("apps/bot/src/events-object.ts"),
        },
        {
          code: "export const run = (db: SqlStorage) => { const { exec } = db; return [db.exec.bind(db), exec]; };",
          filename: repoFile("apps/bot/src/events-object.ts"),
        },
        {
          code: "export const run = (re: RegExp) => { const { exec } = re; return [re.exec.bind(re), /^a$/u.exec, exec]; };",
          filename: repoFile("apps/bot/src/calendar.ts"),
        },
        {
          code: "export const run = (owner: { prepare(): unknown }) => { const { prepare } = owner; return [owner.prepare.bind(owner), prepare]; };",
          filename: repoFile("apps/bot/src/capabilities/event-edit.ts"),
        },
        {
          code: "export const run = (stmt: { run(): void; all(): void; first(): void; raw(): void }) => [stmt.run(), stmt.all(), stmt.first(), stmt.raw()];",
          filename: repoFile("apps/bot/src/foo.ts"),
        },
        {
          code: "export const run = (stmt: D1PreparedStatement) => stmt.bind(1);",
          filename: repoFile("apps/bot/src/foo.ts"),
        },
        {
          code: "export const run = (items: readonly { run(): void }[]) => { for (const item of items) item.run(); };",
          filename: repoFile("apps/bot/src/foo.ts"),
        },
        {
          code: "export type Handler = ({ batch }: D1Database) => void;",
          filename: repoFile("apps/bot/src/foo.ts"),
        },
      ],
      invalid: [
        {
          code: "export const run = (db: D1Database) => { const batch = db.batch.bind(db); return batch([]); };",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export const run = (db: D1Database) => { const batch = db.batch?.bind(db); return batch?.([]); };",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export const run = (db: D1Database) => { const batch = db.batch; return batch.call(db, []); };",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export const run = (db: D1Database) => db.batch.call(db, []);",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export const run = (db: D1Database) => [db.prepare, db.exec, db.dump];",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }, { messageId: "d1Operation" }, { messageId: "d1Operation" }],
        },
        {
          code: "export const run = (db: D1Database) => db.dump();",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export const run = (db: D1Database) => { const { batch } = db; return batch; };",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export const run = (env: { DB: D1Database }, fallback: unknown) => { const { prepare: prep = fallback, exec, dump } = env.DB; return [prep, exec, dump]; };",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }, { messageId: "d1Operation" }, { messageId: "d1Operation" }],
        },
        {
          code: "export const run = (env: { DB: D1Database }) => { const { DB: { batch } } = env; return batch; };",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export const run = ({ batch }: D1Database) => batch([]);",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export const run = (env: { DB: D1Database }) => { const conn = env.DB; const { batch } = conn; return batch; };",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export const run = (stmt: D1PreparedStatement) => stmt.run();",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export const run = (stmt: D1PreparedStatement) => stmt.all();",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export const run = (stmt: D1PreparedStatement) => stmt.first<{ id: number }>();",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export const run = (stmt: D1PreparedStatement) => stmt.raw();",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export const run = (stmt: D1PreparedStatement | undefined) => stmt?.run();",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export const run = (stmt: D1PreparedStatement) => stmt.bind(1).run();",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export const run = (stmt: D1PreparedStatement) => { const alias = stmt; return alias.run(); };",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export const run = (getStmt: () => D1PreparedStatement) => { const stmt: D1PreparedStatement = getStmt(); return stmt.all(); };",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export const run = (db: D1Database) => { const stmt = db.prepare('ok'); return stmt.run(); };",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }, { messageId: "d1Operation" }],
        },
        {
          code: "export const run = (db: D1Database) => { const stmt = db.prepare('ok').bind(1); return stmt.all(); };",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }, { messageId: "d1Operation" }],
        },
        {
          code: "export const run = (db: D1Database) => db.prepare('ok').bind(1).all();",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export const run = async (statements: readonly D1PreparedStatement[]) => { for (const s of statements) await s.run(); };",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export const run = async (db: D1Database) => { const list = [db.prepare('ok').bind(1)]; for (const s of list) await s.run(); };",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }, { messageId: "d1Operation" }],
        },
        {
          code: "export const run = (stmt: D1PreparedStatement) => { const exec = stmt.run.bind(stmt); return exec(); };",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
        {
          code: "export const run = (stmt: D1PreparedStatement) => { const { run: exec } = stmt; return exec; };",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1Operation" }],
        },
      ],
    },
  );
});

test("tiger-discord rejects direct Discord REST calls outside the Discord transport modules", () => {
  tester.run(
    registerRule("tiger-discord/no-direct-rest"),
    getRule(discordRestBoundaryPlugin, "no-direct-rest"),
    {
      valid: [
        {
          code: 'export const send = (transport: unknown) => discordFetchWithRetry(transport, "https://discord.com/api/v10/channels/1", {});',
          filename: repoFile("apps/bot/src/sample.ts"),
        },
        {
          code: 'export const load = () => fetch("https://example.com/api/v1/items");',
          filename: repoFile("apps/bot/src/sample.ts"),
        },
        {
          code: 'export const load = (transport: typeof fetch) => transport("https://discord.com/api/v10/channels/1");',
          filename: repoFile("apps/bot/src/discord-rest.ts"),
        },
        {
          code: 'export const load = (transport: typeof fetch) => transport("https://discord.com/api/v10/channels/1");',
          filename: repoFile("apps/bot/src/discord-admin-http.ts"),
        },
        {
          code: 'export const load = (transport: typeof fetch) => transport("https://discord.com/api/v10/channels/1");',
          filename: repoFile("packages/core/src/discord/client.ts"),
        },
        {
          code: 'export const token = (transport: typeof fetch) => transport("https://discord.com/api/v10/oauth2/token", { method: "POST" });',
          filename: repoFile("apps/bot/src/events-access.ts"),
        },
        {
          code: 'export const me = (transport: typeof fetch) => transport(`https://discord.com/api/v10/users/@me`);',
          filename: repoFile("apps/bot/src/application.ts"),
        },
        {
          code: 'export const gateway = () => fetch("https://discord.com/api/v10/gateway/bot");',
          filename: repoFile("apps/relay/src/main.ts"),
        },
        {
          code: 'export const is = (url: string) => url.startsWith(DISCORD_API);',
          filename: repoFile("apps/bot/src/sample.ts"),
        },
        {
          code: 'export const load = () => fetch("https://discord.com/api/v10/gateway/bot");',
          filename: repoFile("apps/bot/test/sample.test.ts"),
        },
        {
          code: 'export const load = () => fetch("https://discord.com/api/v10/gateway/bot");',
          filename: repoFile("scripts/sample.ts"),
        },
        {
          code: 'export const a = () => { const url = "https://discord.com/api/v10/channels/1"; return url.length; }; export const b = (url: string) => fetch(url);',
          filename: repoFile("apps/bot/src/sample.ts"),
        },
        {
          code: 'export const me = (transport: typeof fetch) => { const url = "https://discord.com/api/v10/users/@me" as const; return transport(url, { method: "GET" }); };',
          filename: repoFile("apps/bot/src/application.ts"),
        },
      ],
      invalid: [
        {
          code: 'export const me = (transport: typeof fetch) => transport("https://discord.com/api/v10/users/@me", { method: "PATCH" });',
          filename: repoFile("apps/bot/src/application.ts"),
          errors: [{ messageId: "directRest" }],
        },
        {
          code: 'export const token = (transport: typeof fetch) => transport("https://discord.com/api/v10/oauth2/token");',
          filename: repoFile("apps/bot/src/events-access.ts"),
          errors: [{ messageId: "directRest" }],
        },
        {
          code: 'import { DISCORD_API as api } from "./discord-rest.ts"; export const load = (transport: typeof fetch) => transport(`${api}/channels/1`);',
          filename: repoFile("apps/bot/src/sample.ts"),
          errors: [{ messageId: "directRest" }],
        },
        {
          code: 'export const load = (transport: typeof fetch) => transport(url); const url = "https://discord.com/api/v10/channels/1";',
          filename: repoFile("apps/bot/src/sample.ts"),
          errors: [{ messageId: "directRest" }],
        },
        {
          code: 'const url = "https://discord.com/api/v10/channels/1" as const; export const load = (transport: typeof fetch) => transport(url);',
          filename: repoFile("apps/bot/src/sample.ts"),
          errors: [{ messageId: "directRest" }],
        },
        {
          code: 'export const load = () => fetch("https://discord.com/api/v10/channels/1");',
          filename: repoFile("apps/bot/src/sample.ts"),
          errors: [{ messageId: "directRest" }],
        },
        {
          code: "export const load = (transport: typeof fetch, id: string) => transport(`https://discord.com/api/v10/channels/${id}/typing`, { method: \"POST\" });",
          filename: repoFile("apps/bot/src/sample.ts"),
          errors: [{ messageId: "directRest" }],
        },
        {
          code: "export const load = (transport: typeof fetch, id: string) => transport(`${DISCORD_API}/channels/${id}`);",
          filename: repoFile("apps/bot/src/sample.ts"),
          errors: [{ messageId: "directRest" }],
        },
        {
          code: 'export const load = (path: string) => globalThis.fetch("https://discord.com/api/v10" + path);',
          filename: repoFile("packages/core/src/sample.ts"),
          errors: [{ messageId: "directRest" }],
        },
        {
          code: 'export const load = (http: typeof fetch) => http("https://discord.com/api/v10/channels/1");',
          filename: repoFile("apps/bot/src/sample.ts"),
          errors: [{ messageId: "directRest" }],
        },
        {
          code: "export const load = (fetcher: typeof fetch, id: string) => fetcher(`https://discord.com/api/v10/channels/${id}`, { method: \"PUT\" });",
          filename: repoFile("apps/bot/src/sample.ts"),
          errors: [{ messageId: "directRest" }],
        },
        {
          code: "export const load = (deps: { readonly send: typeof fetch }, id: string) => deps.send(`${DISCORD_API}/guilds/${id}/roles`);",
          filename: repoFile("apps/bot/src/sample.ts"),
          errors: [{ messageId: "directRest" }],
        },
        {
          code: 'export const load = (transport: typeof fetch, path: string) => transport(DISCORD_API + path);',
          filename: repoFile("apps/bot/src/sample.ts"),
          errors: [{ messageId: "directRest" }],
        },
        {
          code: 'const base = "https://discord.com/api/v10"; export const load = (transport: typeof fetch, id: string) => transport(`${base}/guilds/${id}/roles`);',
          filename: repoFile("apps/bot/src/sample.ts"),
          errors: [{ messageId: "directRest" }],
        },
        {
          code: 'export const load = (transport: typeof fetch) => { const url = "https://discord.com/api/v10/channels/1"; return transport(url); };',
          filename: repoFile("apps/bot/src/sample.ts"),
          errors: [{ messageId: "directRest" }],
        },
        {
          code: 'const API = "https://discord.com/api/v10"; const root = API; export const load = (transport: typeof fetch, path: string) => transport(root + path);',
          filename: repoFile("apps/bot/src/sample.ts"),
          errors: [{ messageId: "directRest" }],
        },
        {
          code: 'export const write = (transport: typeof fetch) => transport("https://discord.com/api/v10/channels/1/messages", { method: "POST" });',
          filename: repoFile("apps/bot/src/events-access.ts"),
          errors: [{ messageId: "directRest" }],
        },
        {
          code: 'export const write = (transport: typeof fetch, id: string) => transport(`https://discord.com/api/v10/guilds/${id}/roles`);',
          filename: repoFile("apps/bot/src/application.ts"),
          errors: [{ messageId: "directRest" }],
        },
        {
          code: 'export const token = (transport: typeof fetch) => transport("https://discord.com/api/v10/oauth2/token");',
          filename: repoFile("apps/relay/src/main.ts"),
          errors: [{ messageId: "directRest" }],
        },
      ],
    },
  );
});

test("tiger-discord refuses the Discord API origin outside its shared definition", () => {
  tester.run(
    registerRule("tiger-discord/no-origin-literal"),
    getRule(discordRestBoundaryPlugin, "no-origin-literal"),
    {
      valid: [
        {
          code: "export const url = (id: string) => `${DISCORD_API}/channels/${id}`;",
          filename: repoFile("apps/bot/src/sample.ts"),
        },
        {
          code: 'export const DISCORD_API = "https://discord.com/api/v10";',
          filename: repoFile("apps/bot/src/discord-rest.ts"),
        },
        {
          code: 'export const gateway = () => fetch("https://discord.com/api/v10/gateway/bot");',
          filename: repoFile("apps/relay/src/main.ts"),
        },
        {
          code: 'export const url = "https://discord.com/api/v10/channels/1";',
          filename: repoFile("apps/bot/test/sample.test.ts"),
        },
      ],
      invalid: [
        {
          code: "export const url = (id: string) => `https://discord.com/api/v10/channels/${id}`;",
          filename: repoFile("apps/bot/src/sample.ts"),
          errors: [{ messageId: "originLiteral" }],
        },
        {
          code: 'export const origin = "https://discord.com/api/v10";',
          filename: repoFile("apps/bot/src/command-registration.ts"),
          errors: [{ messageId: "originLiteral" }],
        },
        {
          code: "export const url = (id: string) => `https://discord.com/api/v10/channels/${id}`;",
          filename: repoFile("apps/bot/src/bot-requests.ts"),
          errors: [{ messageId: "originLiteral" }],
        },
      ],
    },
  );
});

test("tiger-schema rejects zod imports in apps, packages, and tools and allows them outside those roots", () => {
  tester.run(
    registerRule("tiger-schema/no-zod"),
    getRule(noZodPlugin, "no-zod"),
    {
      valid: [
        {
          code: 'import * as Schema from "effect/Schema"; export const s = Schema.String;',
          filename: repoFile("packages/core/src/sample.ts"),
        },
        {
          code: 'import { z } from "zod"; export const s = z.string();',
          filename: repoFile("scripts/sample.ts"),
        },
        {
          code: 'import { z } from "zod"; export const s = z.string();',
          filename: repoFile("sample.ts"),
        },
        {
          code: 'import { x } from "zodiac"; export { x };',
          filename: repoFile("packages/core/test/sample.test.ts"),
        },
        {
          code: "export const load = () => import(`zodiac`);",
          filename: repoFile("apps/bot/src/sample.ts"),
        },
        {
          code: "export const load = (sub: string) => import(`zod/${sub}`);",
          filename: repoFile("packages/core/src/sample.ts"),
        },
        {
          code: 'import { createRequire } from "node:module"; const load = createRequire(import.meta.url); export const mod = load("zodiac");',
          filename: repoFile("tools/sample.ts"),
        },
        {
          code: 'import { createRequire } from "node:module"; const load = createRequire(import.meta.url); export function safe(load: (name: string) => string) { return load("zod"); } export const keep = load;',
          filename: repoFile("tools/shadowed-param.ts"),
        },
        {
          code: 'import { createRequire } from "node:module"; const load = createRequire(import.meta.url); export function safe() { const load = (name: string) => name; return load("zod"); } export const keep = load;',
          filename: repoFile("tools/shadowed-local.ts"),
        },
      ],
      invalid: [
        {
          code: 'import { z } from "zod"; export const s = z.string();',
          filename: repoFile("packages/core/src/sample.ts"),
          errors: [{ messageId: "zodImport" }],
        },
        {
          code: 'import { z } from "zod"; export const s = z.string();',
          filename: repoFile("apps/bot/src/sample.ts"),
          errors: [{ messageId: "zodImport" }],
        },
        {
          code: 'import { z } from "zod"; export const s = z.string();',
          filename: repoFile("tools/infra-contract/sample.ts"),
          errors: [{ messageId: "zodImport" }],
        },
        {
          code: 'import { z } from "zod"; export const s = z.string();',
          filename: repoFile("packages/ui/src/sample.js"),
          errors: [{ messageId: "zodImport" }],
        },
        {
          code: 'import type { z } from "zod/mini"; export type T = z.infer<never>;',
          filename: repoFile("packages/core/test/sample.test.ts"),
          errors: [{ messageId: "zodImport" }],
        },
        {
          code: 'export { z } from "zod";',
          filename: repoFile("packages/core/src/reexport.ts"),
          errors: [{ messageId: "zodImport" }],
        },
        {
          code: 'export * from "zod/v4";',
          filename: repoFile("apps/site/src/reexport-all.ts"),
          errors: [{ messageId: "zodImport" }],
        },
        {
          code: 'export const load = () => import("zod");',
          filename: repoFile("apps/bot/src/dynamic.ts"),
          errors: [{ messageId: "zodImport" }],
        },
        {
          code: "export const load = () => import(`zod`);",
          filename: repoFile("apps/bot/src/dynamic-template.mjs"),
          errors: [{ messageId: "zodImport" }],
        },
        {
          code: "export const load = () => import(`zod/mini`);",
          filename: repoFile("packages/core/src/dynamic-template-sub.ts"),
          errors: [{ messageId: "zodImport" }],
        },
        {
          code: 'const mod = require("zod"); module.exports = mod;',
          filename: repoFile("apps/bot/src/cjs.cjs"),
          errors: [{ messageId: "zodImport" }],
        },
        {
          code: "export const mod = require(`zod`);",
          filename: repoFile("tools/sample.js"),
          errors: [{ messageId: "zodImport" }],
        },
        {
          code: "export const mod = require(`zod/v4`);",
          filename: repoFile("packages/core/test/cjs-template-sub.test.ts"),
          errors: [{ messageId: "zodImport" }],
        },
        {
          code: 'export type ZodNs = import("zod").ZodType;',
          filename: repoFile("tools/type-import.ts"),
          errors: [{ messageId: "zodImport" }],
        },
        {
          code: 'export const load = () => import("zod" as const);',
          filename: repoFile("apps/bot/src/wrapped-import.ts"),
          errors: [{ messageId: "zodImport" }],
        },
        {
          code: 'export const load = () => require("zod" as const);',
          filename: repoFile("apps/bot/src/wrapped-require.ts"),
          errors: [{ messageId: "zodImport" }],
        },
        {
          code: 'export const load = () => (require satisfies (specifier: string) => number)("zod");',
          filename: repoFile("apps/bot/src/satisfies-require.ts"),
          errors: [{ messageId: "zodImport" }],
        },
        {
          code: 'import z = require("zod"); export const s = z;',
          filename: repoFile("apps/bot/src/import-equals.ts"),
          errors: [{ messageId: "zodImport" }],
        },
        {
          code: 'import { createRequire } from "node:module"; const load = createRequire(import.meta.url); export const z = load("zod");',
          filename: repoFile("apps/bot/src/create-require.ts"),
          errors: [{ messageId: "zodImport" }],
        },
        {
          code: 'import { createRequire as cr } from "node:module"; const load = cr(import.meta.url); export const z = load("zod" as const);',
          filename: repoFile("apps/bot/src/create-require-alias.ts"),
          errors: [{ messageId: "zodImport" }],
        },
        {
          code: 'import * as mod from "module"; const load = mod.createRequire(import.meta.url); export const z = load("zod/v4");',
          filename: repoFile("apps/bot/src/create-require-ns.ts"),
          errors: [{ messageId: "zodImport" }],
        },
        {
          code: 'import { createRequire } from "node:module"; export const z = createRequire(import.meta.url)("zod");',
          filename: repoFile("apps/bot/src/create-require-direct.ts"),
          errors: [{ messageId: "zodImport" }],
        },
        {
          code: 'import { default as m } from "node:module"; const load = m.createRequire(import.meta.url); export const z = load("zod");',
          filename: repoFile("apps/bot/src/create-require-default-named.ts"),
          errors: [{ messageId: "zodImport" }],
        },
        {
          code: 'import * as m from "node:module"; let cr: typeof m.createRequire; ({ createRequire: cr } = m); const load = cr(import.meta.url); export const z = load("zod");',
          filename: repoFile("apps/bot/src/create-require-destructure-assign.ts"),
          errors: [{ messageId: "zodImport" }],
        },
        {
          code: 'import m from "module"; let createRequire: typeof m.createRequire; ({ createRequire } = m); export const z = createRequire(import.meta.url)("zod");',
          filename: repoFile("apps/bot/src/create-require-shorthand-assign.ts"),
          errors: [{ messageId: "zodImport" }],
        },
        {
          code: 'declare const require: (id: string) => unknown; export const z = require("zod");',
          filename: repoFile("apps/bot/src/ambient-declare-require.ts"),
          errors: [{ messageId: "zodImport" }],
        },
        {
          code: 'declare const module: { require: (id: string) => unknown }; export const z = module.require("zod");',
          filename: repoFile("apps/bot/src/ambient-declare-module.ts"),
          errors: [{ messageId: "zodImport" }],
        },
        {
          code: 'import { Module } from "node:module"; const load = Module.createRequire(import.meta.url); export const z = load("zod");',
          filename: repoFile("apps/bot/src/named-module-import.ts"),
          errors: [{ messageId: "zodImport" }],
        },
        {
          code: 'export async function run() { const { default: m } = await import("node:module"); return m.createRequire(import.meta.url)("zod"); }',
          filename: repoFile("apps/bot/src/default-destructure-import.ts"),
          errors: [{ messageId: "zodImport" }],
        },
        {
          code: 'import * as ns from "node:module"; export const z = ns.default.createRequire(import.meta.url)("zod");',
          filename: repoFile("apps/bot/src/default-member-chain.ts"),
          errors: [{ messageId: "zodImport" }],
        },
        {
          code: 'import { createRequire } from "node:module"; export function load(req = createRequire(import.meta.url)) { return req("zod"); }',
          filename: repoFile("apps/bot/src/param-default-create-require.ts"),
          errors: [{ messageId: "zodImport" }],
        },
        {
          code: 'export const z = module["\\x72equire"]("zod");',
          filename: repoFile("apps/bot/src/hex-escape-require.ts"),
          errors: [{ messageId: "zodImport" }],
        },
        {
          code: ['export const z = module["req\\', 'uire"]("zod");'].join("\n"),
          filename: repoFile("apps/bot/src/line-continuation-require.ts"),
          errors: [{ messageId: "zodImport" }],
        },
      ],
    },
  );
});

test("tiger-runtime/no-promise-entry enforces runtime entry, type, parameter, and D1Database rules", () => {
  const allowedEntries = [
    "apps/bot/src/index.ts",
    "apps/bot/src/events-object.ts",
    "apps/bot/src/discord-standby.ts",
    "apps/bot/src/prep-draft-workflow.ts",
    "apps/bot/src/e2e-stage.ts",
    "apps/bot/test/run-effect.ts",
    "apps/bot/test/store-runtime-tracker.ts",
  ];

  const effectRunMethods = [
    "runCallback",
    "runCallbackWith",
    "runFork",
    "runForkWith",
    "runPromise",
    "runPromiseExit",
    "runPromiseExitWith",
    "runPromiseWith",
    "runSync",
    "runSyncExit",
    "runSyncExitWith",
    "runSyncWith",
  ];

  const fullEntrySnippet =
    "export type Env = { db: D1Database; stores?: EntryRun<never>; getStores?: () => EntryRun<never> }; " +
    "export const go = (stores: EntryRun<never>, getStores: () => EntryRun<never>, db: D1Database) => " +
    "[enterStores(l, undefined, f), entryRuntime.open(l), ManagedRuntime.make(l), Effect.runPromise(e), getStores, db];";

  tester.run(
    registerRule("tiger-runtime/no-promise-entry"),
    getRule(promiseEntryPlugin, "no-promise-entry"),
    {
      valid: [
        {
          code: 'import * as Effect from "effect/Effect"; import * as layers from "../stores/layers.ts"; import { D1Failed as Failed } from "../stores/d1.ts"; const { succeed } = Effect; export const go = () => [succeed(1), layers, Failed];',
          filename: repoFile("apps/bot/src/domain/example.ts"),
        },
        {
          code: 'import * as X from "effect"; export const ok = [X.Effect.succeed(1), X.Option.none()];',
          filename: repoFile("apps/bot/src/domain/example.ts"),
        },
        {
          code: "export const ok = (runner: { run: (x: number) => number }) => runner.run(1);",
          filename: repoFile("apps/bot/src/domain/example.ts"),
        },
        {
          code: "export const ok = (promise: Promise<number>) => { const runPromise = promise; return runPromise; };",
          filename: repoFile("apps/bot/test/sample.test.ts"),
        },
        {
          code: 'import { runPromise } from "./local.ts"; export const go = (localObj: { runPromise: unknown }) => { const { runPromise: rp } = localObj; return [runPromise, rp]; };',
          filename: repoFile("apps/bot/src/domain/example.ts"),
        },
        {
          code: 'import { D1Failed, type EntryRun } from "../stores/d1.ts"; import type { D1Database } from "@tiger/core/d1-types"; export const ok = D1Failed;',
          filename: repoFile("apps/bot/src/domain/example.ts"),
        },
        {
          code: "export const go = (nested: { Effect: { runPromise: unknown } }) => nested.Effect.runPromise;",
          filename: repoFile("apps/bot/src/domain/example.ts"),
        },
        {
          code: 'import type { D1Database as Db } from "@tiger/core/d1-types"; export const read = (db: Db) => db;',
          filename: repoFile("apps/bot/src/stores/tick-store.ts"),
        },
        {
          code: 'import type { EntryRun as Handle } from "../src/stores/d1.ts"; import type { D1Database as Db } from "@tiger/core/d1-types"; export type Row = [Handle<never>, Db];',
          filename: repoFile("apps/bot/test/sample.test.ts"),
        },
        {
          code: 'import * as d1 from "./stores/d1.ts"; import { enterStores as scoped, type EntryRun as Handle } from "./stores/d1.ts"; export const go = (p: { pipe: (fn: unknown) => unknown }, h: Handle<never>) => [d1.enterStores, scoped, p.pipe(Effect.runPromise), ManagedRuntime.make, entryRuntime.open, h];',
          filename: repoFile("apps/bot/src/index.ts"),
        },
        {
          code: 'import * as d1 from "../src/stores/d1.ts"; import { enterStores as scoped } from "../src/stores/d1.ts"; export const go = () => [d1.enterStores, scoped, entryRuntime.open];',
          filename: repoFile("apps/bot/test/run-effect.ts"),
        },
        {
          code: "export const read = (db: D1Database) => db.prepare('SELECT 1');",
          filename: repoFile("apps/bot/src/stores/tick-store.ts"),
        },
        {
          code: fullEntrySnippet,
          filename: repoFile("apps/bot/src/stores/d1.ts"),
        },
        ...allowedEntries.map((entry) => ({
          code: fullEntrySnippet,
          filename: repoFile(entry),
        })),
        {
          code: "export type Opts = { stores?: EntryRun<never>; getStores?: () => EntryRun<never>; db: D1Database }; export const go = (stores: EntryRun<never>, getStores: () => EntryRun<never>, db: D1Database) => [stores, getStores, db];",
          filename: repoFile("apps/bot/test/sample.test.ts"),
        },
        {
          code: fullEntrySnippet,
          filename: repoFile("packages/core/src/sample.ts"),
        },
        {
          code: fullEntrySnippet,
          filename: repoFile("apps/site/src/sample.ts"),
        },
        {
          code: fullEntrySnippet,
          filename: repoFile("tools/sample.ts"),
        },
        {
          code: fullEntrySnippet,
          filename: repoFile("scripts/sample.ts"),
        },
      ],
      invalid: [
        {
          code: "export const go = () => enterStores(l, undefined, f);",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "runtimeCall" }],
        },
        {
          code: 'import { enterStores as enterStores } from "../stores/d1.ts"; export const ok = 1;',
          filename: repoFile("apps/bot/src/domain/example.ts"),
          errors: [{ messageId: "runtimeCall" }],
        },
        {
          code: 'import { enterStores, entryRuntime } from "../stores/d1.ts"; export const ok = 1;',
          filename: repoFile("apps/bot/src/domain/example.ts"),
          errors: [{ messageId: "runtimeCall" }, { messageId: "runtimeCall" }],
        },
        {
          code: 'import { enterStores, entryRuntime } from "../stores/d1.ts"; const d1 = { enterStores, entryRuntime }; export { d1 };',
          filename: repoFile("apps/bot/src/domain/example.ts"),
          errors: [{ messageId: "runtimeCall" }, { messageId: "runtimeCall" }],
        },
        {
          code: 'export { enterStores, entryRuntime as open } from "../stores/d1.ts";',
          filename: repoFile("apps/bot/src/domain/example.ts"),
          errors: [{ messageId: "runtimeCall" }, { messageId: "runtimeCall" }],
        },
        {
          code: 'export * from "../stores/d1.ts";',
          filename: repoFile("apps/bot/src/domain/example.ts"),
          errors: [{ messageId: "runtimeNamespaceImport" }],
        },
        {
          code: 'export const go = async (e: unknown) => { const d1 = await import("../stores/d1.ts"); return d1; };',
          filename: repoFile("apps/bot/src/domain/example.ts"),
          errors: [{ messageId: "runtimeNamespaceImport" }],
        },
        {
          code: 'import { runPromise, runSync, runFork } from "effect/Effect"; export { runPromise, runSync, runFork };',
          filename: repoFile("apps/bot/src/domain/example.ts"),
          errors: [{ messageId: "runtimeCall" }, { messageId: "runtimeCall" }, { messageId: "runtimeCall" }],
        },
        {
          code: 'import { runPromise as rp } from "effect"; export { rp };',
          filename: repoFile("apps/bot/src/domain/example.ts"),
          errors: [{ messageId: "runtimeCall" }],
        },
        {
          code: 'import * as Effect from "effect/Effect"; const { runPromise, runSync: rs } = Effect; export { runPromise, rs };',
          filename: repoFile("apps/bot/src/domain/example.ts"),
          errors: [{ messageId: "runtimeCall" }, { messageId: "runtimeCall" }],
        },
        {
          code: 'import { Effect } from "effect"; const { runFork } = Effect; export { runFork };',
          filename: repoFile("apps/bot/src/domain/example.ts"),
          errors: [{ messageId: "runtimeCall" }],
        },
        {
          code: 'import * as E from "effect/Effect"; export const go = (e: unknown) => E.runPromise(e);',
          filename: repoFile("apps/bot/src/domain/example.ts"),
          errors: [{ messageId: "runtimeCall" }],
        },
        {
          code: 'import * as E from "effect/Effect"; const { runPromise } = E; export { runPromise };',
          filename: repoFile("apps/bot/src/domain/example.ts"),
          errors: [{ messageId: "runtimeCall" }],
        },
        {
          code: 'import { make } from "effect/ManagedRuntime"; export { make };',
          filename: repoFile("apps/bot/src/domain/example.ts"),
          errors: [{ messageId: "runtimeCall" }],
        },
        {
          code: 'import * as MR from "effect/ManagedRuntime"; const { make } = MR; export { make };',
          filename: repoFile("apps/bot/src/domain/example.ts"),
          errors: [{ messageId: "runtimeCall" }],
        },
        {
          code: 'export const go = async () => { const { runPromise } = await import("effect/Effect"); return runPromise; };',
          filename: repoFile("apps/bot/src/domain/example.ts"),
          errors: [{ messageId: "runtimeCall" }],
        },
        {
          code: 'import * as X from "effect"; export const go = (e: unknown) => [X.runPromise(e), X.runSync(e), X.runFork(e)];',
          filename: repoFile("apps/bot/src/domain/example.ts"),
          errors: [{ messageId: "runtimeCall" }, { messageId: "runtimeCall" }, { messageId: "runtimeCall" }],
        },
        {
          code: 'import * as X from "effect"; export const go = (e: unknown) => [X.Effect.runPromise(e), X.Effect.runSync(e), X.Effect.runFork(e)];',
          filename: repoFile("apps/bot/src/domain/example.ts"),
          errors: [{ messageId: "runtimeCall" }, { messageId: "runtimeCall" }, { messageId: "runtimeCall" }],
        },
        {
          code: 'import * as X from "effect"; export const go = (l: unknown) => X.ManagedRuntime.make(l);',
          filename: repoFile("apps/bot/src/domain/example.ts"),
          errors: [{ messageId: "runtimeCall" }],
        },
        {
          code: 'import * as X from "effect"; const { runPromise, runSync: rs } = X; export { runPromise, rs };',
          filename: repoFile("apps/bot/src/domain/example.ts"),
          errors: [{ messageId: "runtimeCall" }, { messageId: "runtimeCall" }],
        },
        {
          code: 'import * as X from "effect"; const { Effect: E, ManagedRuntime: MR } = X; export const go = (e: unknown, l: unknown) => [E.runPromise(e), MR.make(l)];',
          filename: repoFile("apps/bot/src/domain/example.ts"),
          errors: [{ messageId: "runtimeCall" }, { messageId: "runtimeCall" }],
        },
        {
          code: 'import * as X from "effect"; const { runFork } = X.Effect; export { runFork };',
          filename: repoFile("apps/bot/src/domain/example.ts"),
          errors: [{ messageId: "runtimeCall" }],
        },
        {
          code: "export const go = (rt: { runPromise: (e: unknown) => unknown; runPromiseExit: (e: unknown) => unknown; runSync: (e: unknown) => unknown; runSyncExit: (e: unknown) => unknown; runFork: (e: unknown) => unknown; runCallback: (e: unknown) => unknown }, e: unknown) => [rt.runPromise(e), rt.runPromiseExit(e), rt.runSync(e), rt.runSyncExit(e), rt.runFork(e), rt.runCallback(e)];",
          filename: repoFile("apps/bot/src/domain/example.ts"),
          errors: [
            { messageId: "runtimeCall" },
            { messageId: "runtimeCall" },
            { messageId: "runtimeCall" },
            { messageId: "runtimeCall" },
            { messageId: "runtimeCall" },
            { messageId: "runtimeCall" },
          ],
        },
        {
          code: "export const go = (rt: { runPromise: (e: unknown) => unknown }, e: unknown) => rt.runPromise(e);",
          filename: repoFile("apps/bot/test/sample.test.ts"),
          errors: [{ messageId: "runtimeCall" }],
        },
        {
          code: "export const go = (getRt: () => { runSync: (e: unknown) => unknown }, e: unknown) => getRt().runSync(e);",
          filename: repoFile("apps/bot/src/domain/example.ts"),
          errors: [{ messageId: "runtimeCall" }],
        },
        {
          code: "export const go = () => entryRuntime.open(l);",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "runtimeCall" }],
        },
        {
          code: "export const go = () => ManagedRuntime.make(l);",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "runtimeCall" }],
        },
        ...effectRunMethods.map((method) => ({
          code: `export const go = () => Effect.${method}(e);`,
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "runtimeCall" }],
        })),
        ...effectRunMethods.map((method) => ({
          code: `export const go = () => program.pipe(Effect.${method});`,
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "runtimeCall" }],
        })),
        {
          code: "export const go = () => programs.map(Effect.runSync);",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "runtimeCall" }],
        },
        {
          code: "export const make = ManagedRuntime.make;",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "runtimeCall" }],
        },
        {
          code: "export const open = entryRuntime.open;",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "runtimeCall" }],
        },
        {
          code: 'export const run = Effect["runPromise"];',
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "runtimeCall" }],
        },
        {
          code: "export const go = () => (Effect.runPromise)(e);",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "runtimeCall" }],
        },
        {
          code: "export const go = () => (Effect.runPromise as (x: unknown) => unknown)(e);",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "runtimeCall" }],
        },
        {
          code: "export const go = () => [program.pipe(Effect.runPromise), ManagedRuntime.make, entryRuntime.open];",
          filename: repoFile("apps/bot/test/foo.test.ts"),
          errors: [
            { messageId: "runtimeCall" },
            { messageId: "runtimeCall" },
            { messageId: "runtimeCall" },
          ],
        },
        {
          code: 'import { enterStores as scoped, entryRuntime as rt } from "../stores/d1.ts"; export const go = [scoped, rt];',
          filename: repoFile("apps/bot/src/domain/foo.ts"),
          errors: [{ messageId: "runtimeAliasedImport" }, { messageId: "runtimeAliasedImport" }],
        },
        {
          code: 'import { type EntryRun as Handle } from "../stores/d1.ts"; export type H = Handle<never>;',
          filename: repoFile("apps/bot/src/domain/foo.ts"),
          errors: [{ messageId: "runtimeAliasedImport" }],
        },
        {
          code: 'import type { EntryRun as Handle } from "../stores/d1.ts"; export type H = Handle<never>;',
          filename: repoFile("apps/bot/src/domain/foo.ts"),
          errors: [{ messageId: "runtimeAliasedImport" }],
        },
        {
          code: 'import { "enterStores" as scoped } from "../stores/d1.ts"; export const go = scoped;',
          filename: repoFile("apps/bot/src/domain/foo.ts"),
          errors: [{ messageId: "runtimeAliasedImport" }],
        },
        {
          code: 'import type { D1Database as Db } from "@tiger/core/d1-types"; export type D = Db;',
          filename: repoFile("apps/bot/src/stores/nested/foo.ts"),
          errors: [{ messageId: "runtimeAliasedImport" }],
        },
        {
          code: 'import { enterStores as scoped } from "../src/stores/d1.ts"; export const go = () => scoped(l, f);',
          filename: repoFile("apps/bot/test/foo.test.ts"),
          errors: [{ messageId: "runtimeAliasedImport" }],
        },
        {
          code: 'import * as d1 from "../stores/d1.ts"; export const go = () => d1.enterStores(l, f);',
          filename: repoFile("apps/bot/src/domain/foo.ts"),
          errors: [{ messageId: "runtimeNamespaceImport" }],
        },
        {
          code: 'import * as d1 from "../stores/d1"; export const go = () => d1.enterStores(l);',
          filename: repoFile("apps/bot/src/domain/foo.ts"),
          errors: [{ messageId: "runtimeNamespaceImport" }],
        },
        {
          code: 'import * as d1 from "../src/stores/d1.ts"; export const go = () => d1.enterStores(l, f);',
          filename: repoFile("apps/bot/test/foo.test.ts"),
          errors: [{ messageId: "runtimeNamespaceImport" }],
        },
        {
          code: "export const go = () => [enterStores(l, f), enterStores(l), entryRuntime.open(l), ManagedRuntime.make(l), Effect.runPromise(e)];",
          filename: repoFile("apps/bot/test/foo.test.ts"),
          errors: [
            { messageId: "runtimeCall" },
            { messageId: "runtimeCall" },
            { messageId: "runtimeCall" },
            { messageId: "runtimeCall" },
            { messageId: "runtimeCall" },
          ],
        },
        {
          code: "export type A = EntryRun<never>; export type C = d1.EntryRun<never>;",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "runtimeType" }, { messageId: "runtimeType" }],
        },
        {
          code: "export function a(stores?: number) { return stores; }",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "runtimeParameter" }],
        },
        {
          code: "export const b = (getStores: () => number) => getStores();",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "runtimeParameter" }],
        },
        {
          code: "export const c = (stores = 1) => stores;",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "runtimeParameter" }],
        },
        {
          code: "export const d = ({ stores, getStores: read }: Opts) => [stores, read];",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "runtimeParameter" }, { messageId: "runtimeParameter" }],
        },
        {
          code: "export const e = (...stores: number[]) => stores;",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "runtimeParameter" }],
        },
        {
          code: "export type Fn = (stores: number, getStores: () => number) => void;",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "runtimeParameter" }, { messageId: "runtimeParameter" }],
        },
        {
          code: "export interface Opts { stores?: number; getStores?: () => number; }",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "runtimeParameter" }, { messageId: "runtimeParameter" }],
        },
        {
          code: "export const probe = (stores?: EntryRun<never>) => stores;",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "runtimeParameter" }, { messageId: "runtimeType" }],
        },
        {
          code: "export type Db = D1Database;",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "d1DatabaseType" }],
        },
        {
          code: "export type Db = D1Database;",
          filename: repoFile("apps/bot/src/stores/core/foo.ts"),
          errors: [{ messageId: "d1DatabaseType" }],
        },
        {
          code: "export type Db = D1Database;",
          filename: repoFile("apps/bot/src/stores/nested/foo.ts"),
          errors: [{ messageId: "d1DatabaseType" }],
        },
      ],
    },
  );
});

test("tiger-runtime/no-core-import blocks imports into stores/core and relative escapes from stores", () => {
  tester.run(
    registerRule("tiger-runtime/no-core-import"),
    getRule(promiseEntryPlugin, "no-core-import"),
    {
      valid: [
        {
          code: 'import type { D1Database } from "@tiger/core/d1-types"; export type T = D1Database;',
          filename: repoFile("apps/bot/src/foo.ts"),
        },
        {
          code: 'import type { D1Database } from "@tiger/core/d1-types"; import { D1Failed } from "./d1.ts"; export { D1Failed }; export type T = D1Database;',
          filename: repoFile("apps/bot/src/stores/tick-store.ts"),
        },
        {
          code: 'import { x } from "./stores/core-helper.ts"; export { x };',
          filename: repoFile("apps/bot/src/foo.ts"),
        },
        {
          code: 'import { D1Failed } from "./stores/core/../d1.ts"; export { D1Failed };',
          filename: repoFile("apps/bot/src/foo.ts"),
        },
        {
          code: 'export const u = new URL("./helper.ts", import.meta.url);',
          filename: repoFile("apps/bot/src/foo.ts"),
        },
        {
          code: "export const parse = (request: Request) => new URL(request.url);",
          filename: repoFile("apps/bot/src/foo.ts"),
        },
        {
          code: 'export const endpoint = (origin: URL) => new URL("/api/items", origin);',
          filename: repoFile("apps/bot/src/foo.ts"),
        },
        {
          code: 'export const u = new URL("./d1.ts", import.meta.url);',
          filename: repoFile("apps/bot/src/stores/tick-store.ts"),
        },
        {
          code: 'export const resolved = import.meta.resolve("effect/package.json");',
          filename: repoFile("apps/bot/src/foo.ts"),
        },
        {
          code: 'export const resolved = import.meta.resolve("./d1.ts");',
          filename: repoFile("apps/bot/src/stores/tick-store.ts"),
        },
        {
          code: 'export const stub = (mock: { module: (s: string, f: () => object) => void }) => mock.module("../src/member-roles.ts", () => ({}));',
          filename: repoFile("apps/bot/test/foo.test.ts"),
        },
        {
          code: 'export const load = () => import(new URL("../../apps/agent/alchemy.run.ts", import.meta.url).href);',
          filename: repoFile("tools/infra-contract/check.ts"),
        },
        {
          code: "export const read = (file: string) => new URL(`../src/capabilities/${file}`, import.meta.url);",
          filename: repoFile("apps/bot/test/foo.test.ts"),
        },
        {
          code: 'import { x } from "./apps/bot/src/stores/core/members.ts"; export { x };',
          filename: repoFile("root.ts"),
        },
      ],
      invalid: [
        {
          code: "export const load = (name: string) => import(`./stores/core/${name}`);",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "dynamicSpecifier" }],
        },
        {
          code: "export const load = (target: string) => import(target);",
          filename: repoFile("apps/bot/src/stores/tick-store.ts"),
          errors: [{ messageId: "dynamicSpecifier" }],
        },
        {
          code: 'export const u = new URL("./stores/core/members.ts", import.meta.url);',
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "coreImport" }],
        },
        {
          code: 'export const u = new URL("stores/core/members.ts", import.meta.url);',
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "coreImport" }],
        },
        {
          code: 'export const u = new URL("../src/stores/core/members.ts", import.meta.url);',
          filename: repoFile("apps/bot/test/foo.test.ts"),
          errors: [{ messageId: "coreImport" }],
        },
        {
          code: 'export const u = new URL("../bot-log.ts", import.meta.url);',
          filename: repoFile("apps/bot/src/stores/tick-store.ts"),
          errors: [{ messageId: "storeEscape" }],
        },
        {
          code: "export const u = (target: string) => new URL(target, import.meta.url);",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "dynamicSpecifier" }],
        },
        {
          code: "export const u = (target: string) => new URL(target, import.meta.url);",
          filename: repoFile("apps/bot/src/stores/tick-store.ts"),
          errors: [{ messageId: "dynamicSpecifier" }],
        },
        {
          code: 'export const stub = (mock: { module: (s: string, f: () => object) => void }) => mock.module("./stores/core/members.ts", () => ({}));',
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "coreImport" }],
        },
        {
          code: 'export const stub = (mock: { module: (s: string, f: () => object) => void }) => mock.module("../src/stores/core/members.ts", () => ({}));',
          filename: repoFile("apps/bot/test/foo.test.ts"),
          errors: [{ messageId: "coreImport" }],
        },
        {
          code: 'export const stub = (mock: { module: (s: string, f: () => object) => void }) => mock.module("../bot-log.ts", () => ({}));',
          filename: repoFile("apps/bot/src/stores/tick-store.ts"),
          errors: [{ messageId: "storeEscape" }],
        },
        {
          code: "export const stub = (mock: { module: (s: string, f: () => object) => void }, target: string) => mock.module(target, () => ({}));",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "dynamicSpecifier" }],
        },
        {
          code: "export const stub = (mock: { module: (s: string, f: () => object) => void }, target: string) => mock.module(target, () => ({}));",
          filename: repoFile("apps/bot/test/foo.test.ts"),
          errors: [{ messageId: "dynamicSpecifier" }],
        },
        {
          code: 'export const resolved = import.meta.resolve("./stores/core/members.ts");',
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "coreImport" }],
        },
        {
          code: 'export const resolved = import.meta.resolve("../bot-log.ts");',
          filename: repoFile("apps/bot/src/stores/tick-store.ts"),
          errors: [{ messageId: "storeEscape" }],
        },
        {
          code: "export const resolved = (target: string) => import.meta.resolve(target);",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "dynamicSpecifier" }],
        },
        {
          code: "export const mod = (target: string) => require(target);",
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "dynamicSpecifier" }],
        },
        {
          code: 'import { x } from "./stores/core/members.ts"; export { x };',
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "coreImport" }],
        },
        {
          code: 'import type { JobRecord } from "../src/stores/core/index.ts"; export type T = JobRecord;',
          filename: repoFile("apps/bot/test/foo.test.ts"),
          errors: [{ messageId: "coreImport" }],
        },
        {
          code: 'export { x } from "./stores/core/members.ts";',
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "coreImport" }],
        },
        {
          code: 'export * from "./stores/core/members.ts";',
          filename: repoFile("apps/bot/src/foo.ts"),
          errors: [{ messageId: "coreImport" }],
        },
        {
          code: 'export const load = () => import("../apps/bot/src/stores/core/members.ts");',
          filename: repoFile("scripts/tool.ts"),
          errors: [{ messageId: "coreImport" }],
        },
        {
          code: "export const load = () => import(`../apps/bot/src/stores/core/members.ts`);",
          filename: repoFile("tools/tool.ts"),
          errors: [{ messageId: "coreImport" }],
        },
        {
          code: 'export type T = import("../../../apps/bot/src/stores/core/index.ts").JobRecord;',
          filename: repoFile("packages/core/src/sample.ts"),
          errors: [{ messageId: "coreImport" }],
        },
        {
          code: 'const m = require("../src/stores/core/members.ts"); module.exports = m;',
          filename: repoFile("apps/bot/test/cjs.cjs"),
          errors: [{ messageId: "coreImport" }],
        },
        {
          code: 'import { x } from "../src/stores/core"; export { x };',
          filename: repoFile("apps/bot/test/foo.test.ts"),
          errors: [{ messageId: "coreImport" }],
        },
        {
          code: 'import { x } from "./other.ts"; export { x };',
          filename: repoFile("apps/bot/src/stores/core/a.ts"),
          errors: [{ messageId: "coreImport" }],
        },
        {
          code: 'import { x } from "./core/writes.ts"; export { x };',
          filename: repoFile("apps/bot/src/stores/tick-store.ts"),
          errors: [{ messageId: "coreImport" }],
        },
        {
          code: 'import { x } from "../bot-log.ts"; export { x };',
          filename: repoFile("apps/bot/src/stores/tick-store.ts"),
          errors: [{ messageId: "storeEscape" }],
        },
        {
          code: 'import type { T } from "../capabilities/foo.ts"; export type U = T;',
          filename: repoFile("apps/bot/src/stores/tick-store.ts"),
          errors: [{ messageId: "storeEscape" }],
        },
        {
          code: 'export * from "../bot-log.ts";',
          filename: repoFile("apps/bot/src/stores/tick-store.ts"),
          errors: [{ messageId: "storeEscape" }],
        },
        {
          code: 'export const load = () => import("../bot-log.ts");',
          filename: repoFile("apps/bot/src/stores/tick-store.ts"),
          errors: [{ messageId: "storeEscape" }],
        },
        {
          code: 'export type T = import("../bot-log.ts").Log;',
          filename: repoFile("apps/bot/src/stores/tick-store.ts"),
          errors: [{ messageId: "storeEscape" }],
        },
        {
          code: 'const m = require("../bot-log.ts"); module.exports = m;',
          filename: repoFile("apps/bot/src/stores/tick-store.cjs"),
          errors: [{ messageId: "storeEscape" }],
        },
        {
          code: 'import { x } from ".."; export { x };',
          filename: repoFile("apps/bot/src/stores/tick-store.ts"),
          errors: [{ messageId: "storeEscape" }],
        },
        {
          code: 'import { x } from "../stores-other/x.ts"; export { x };',
          filename: repoFile("apps/bot/src/stores/tick-store.ts"),
          errors: [{ messageId: "storeEscape" }],
        },
        {
          code: 'import { x } from "./core/../../bot-log.ts"; export { x };',
          filename: repoFile("apps/bot/src/stores/tick-store.ts"),
          errors: [{ messageId: "storeEscape" }],
        },
      ],
    },
  );
});

test("tiger-lifecycle/single-writer blocks writes to registered lifecycle tables outside their owner files", () => {
  tester.run(
    registerRule("tiger-lifecycle/single-writer"),
    getRule(lifecycleStatePlugin, "single-writer"),
    {
      valid: [
        {
          code: 'export const q = "UPDATE jobs SET updated_at = ? WHERE id = ?";',
          filename: repoFile("apps/bot/src/stores/jobs-store.ts"),
        },
        {
          code: 'export const q = "UPDATE guild_work_orders SET updated_at = ? WHERE id = ?";',
          filename: repoFile("apps/bot/src/stores/work-order-store.ts"),
        },
        {
          code: 'export const q = "UPDATE event_deletion SET state = ? WHERE id = 1";',
          filename: repoFile("apps/bot/src/events-store.ts"),
        },
        {
          code: 'export const q = "DELETE FROM event_signup_obligations WHERE decision_seq = ?";',
          filename: repoFile("apps/bot/src/events-signup-owner.ts"),
        },
        {
          code: 'export const q = "UPDATE discord_admin_effects SET updated_at = ? WHERE message_id = ?";',
          filename: repoFile("apps/bot/src/stores/operation-journal-store.ts"),
        },
        {
          code: 'export const q = "UPDATE discord_admin_requests SET result = ? WHERE message_id = ?";',
          filename: repoFile("apps/bot/src/stores/admin-store.ts"),
        },
        {
          code: 'export const q = "UPDATE bot_requests SET state = \'cancelled\' WHERE message_id = ?";',
          filename: repoFile("apps/bot/src/stores/request-store.ts"),
        },
        {
          code: 'export const q = "UPDATE applications SET status = \'open\' WHERE id = ?";',
          filename: repoFile("apps/bot/src/stores/application-store.ts"),
        },
        {
          code: 'export const q = \'UPDATE "applications" SET status = ? WHERE id = ?\';',
          filename: repoFile("apps/bot/src/stores/application-store.ts"),
        },
        {
          code: 'export const q = "DELETE FROM bot_effects WHERE reserved_at < ?";',
          filename: repoFile("apps/bot/src/stores/effect-store.ts"),
        },
        {
          code: 'export const q = "UPDATE applications_archive SET status = ? WHERE id = ?";',
          filename: repoFile("apps/bot/src/stores/jobs-store.ts"),
        },
        {
          code: 'export const q = "SELECT status FROM main.bot_effects WHERE reserved_at < ?";',
          filename: repoFile("apps/bot/src/stores/bot-history-store.ts"),
        },
        {
          code: 'export const q = "SELECT state FROM discord_admin_effects WHERE message_id = ?";',
          filename: repoFile("apps/bot/src/stores/audit-outbox-store.ts"),
        },
        {
          code: 'export const q = "SELECT requester_id, state FROM bot_requests WHERE message_id = ?";',
          filename: repoFile("apps/bot/src/stores/request-cancel-store.ts"),
        },
        {
          code: 'export const q = "SELECT status FROM applications WHERE id = ?";',
          filename: repoFile("apps/bot/src/stores/jobs-store.ts"),
        },
        {
          code: 'export const q = "SELECT kind FROM bot_effects WHERE request_id = ?";',
          filename: repoFile("apps/bot/src/stores/agent-request-store.ts"),
        },
        {
          code: 'export const q = "SELECT id FROM jobs WHERE id = ?";',
          filename: repoFile("apps/bot/src/stores/gear-store.ts"),
        },
        {
          code: 'export const q = "UPDATE jobs SET state = \'done\' WHERE id = ?";',
          filename: repoFile("apps/bot/test/jobs.test.ts"),
        },
      ],
      invalid: [
        {
          code: 'export const q = "UPDATE jobs SET state = \'done\' WHERE id = ?";',
          filename: repoFile("apps/bot/src/stores/gear-store.ts"),
          errors: [{ messageId: "foreignTableWrite" }],
        },
        {
          code: 'export const q = `INSERT OR IGNORE INTO jobs (id) VALUES (${col})`;',
          filename: repoFile("apps/bot/src/stores/application-store.ts"),
          errors: [{ messageId: "foreignTableWrite" }],
        },
        {
          code: 'export const q = "DELETE FROM jobs WHERE id = ?";',
          filename: repoFile("apps/bot/src/stores/preparation-store.ts"),
          errors: [{ messageId: "foreignTableWrite" }],
        },
        {
          code: 'export const q = "UPDATE guild_work_orders SET updated_at = ? WHERE id = ?";',
          filename: repoFile("apps/bot/src/stores/jobs-store.ts"),
          errors: [{ messageId: "foreignTableWrite" }],
        },
        {
          code: 'export const q = "INSERT OR IGNORE INTO event_deletion (id, state) VALUES (1, ?)";',
          filename: repoFile("apps/bot/src/events-object.ts"),
          errors: [{ messageId: "foreignTableWrite" }],
        },
        {
          code: 'export const q = "DELETE FROM event_signup_obligations";',
          filename: repoFile("apps/bot/src/events-store.ts"),
          errors: [{ messageId: "foreignTableWrite" }],
        },
        {
          code: 'export const q = "UPDATE discord_admin_effects SET state = \'applied\' WHERE message_id = ?";',
          filename: repoFile("apps/bot/src/stores/admin-plan-store.ts"),
          errors: [{ messageId: "foreignTableWrite" }],
        },
        {
          code: 'export const q = "INSERT INTO discord_admin_effects (message_id, step, action, snapshot, state) VALUES (?, 0, 0, ?, ?)";',
          filename: repoFile("apps/bot/src/stores/discord-admin-snapshot-store.ts"),
          errors: [{ messageId: "foreignTableWrite" }],
        },
        {
          code: 'export const q = "UPDATE discord_admin_requests SET state = \'applying\' WHERE message_id = ?";',
          filename: repoFile("apps/bot/src/stores/admin-call-store.ts"),
          errors: [{ messageId: "foreignTableWrite" }],
        },
        {
          code: 'export const q = "UPDATE bot_requests SET state = \'cancelled\' WHERE message_id = ?";',
          filename: repoFile("apps/bot/src/stores/request-cancel-store.ts"),
          errors: [{ messageId: "foreignTableWrite" }],
        },
        {
          code: 'export const q = "INSERT INTO bot_requests (message_id) VALUES (?)";',
          filename: repoFile("apps/bot/src/stores/admin-store.ts"),
          errors: [{ messageId: "foreignTableWrite" }],
        },
        {
          code: 'export const q = "UPDATE applications SET status = \'unclaimed\' WHERE id = ?";',
          filename: repoFile("apps/bot/src/stores/jobs-store.ts"),
          errors: [{ messageId: "foreignTableWrite" }],
        },
        {
          code: 'export const q = "DELETE FROM applications WHERE id = ?";',
          filename: repoFile("apps/bot/src/stores/bot-history-store.ts"),
          errors: [{ messageId: "foreignTableWrite" }],
        },
        {
          code: 'export const q = "UPDATE bot_effects SET status = \'uncertain\' WHERE request_id = ?";',
          filename: repoFile("apps/bot/src/stores/request-store.ts"),
          errors: [{ messageId: "foreignTableWrite" }],
        },
        {
          code: 'export const q = "DELETE FROM bot_effects WHERE reserved_at < ?";',
          filename: repoFile("apps/bot/src/stores/bot-history-store.ts"),
          errors: [{ messageId: "foreignTableWrite" }],
        },
        {
          code: 'export const q = \'UPDATE "applications" SET status = ? WHERE id = ?\';',
          filename: repoFile("apps/bot/src/stores/jobs-store.ts"),
          errors: [{ messageId: "foreignTableWrite" }],
        },
        {
          code: 'export const q = "UPDATE `bot_requests` SET state = ? WHERE message_id = ?";',
          filename: repoFile("apps/bot/src/stores/request-cancel-store.ts"),
          errors: [{ messageId: "foreignTableWrite" }],
        },
        {
          code: 'export const q = "DELETE FROM [bot_effects] WHERE reserved_at < ?";',
          filename: repoFile("apps/bot/src/stores/bot-history-store.ts"),
          errors: [{ messageId: "foreignTableWrite" }],
        },
        {
          code: 'export const q = "UPDATE OR IGNORE bot_requests SET state = ? WHERE message_id = ?";',
          filename: repoFile("apps/bot/src/stores/request-cancel-store.ts"),
          errors: [{ messageId: "foreignTableWrite" }],
        },
        {
          code: 'export const q = "UPDATE OR REPLACE applications SET status = ? WHERE id = ?";',
          filename: repoFile("apps/bot/src/stores/jobs-store.ts"),
          errors: [{ messageId: "foreignTableWrite" }],
        },
        {
          code: 'export const q = "DELETE FROM main.bot_effects WHERE reserved_at < ?";',
          filename: repoFile("apps/bot/src/stores/bot-history-store.ts"),
          errors: [{ messageId: "foreignTableWrite" }],
        },
        {
          code: 'export const q = \'UPDATE temp."applications" SET status = ? WHERE id = ?\';',
          filename: repoFile("apps/bot/src/stores/jobs-store.ts"),
          errors: [{ messageId: "foreignTableWrite" }],
        },
        {
          code: 'export const q = "REPLACE INTO applications (id, status) VALUES (?, ?)";',
          filename: repoFile("apps/bot/src/stores/jobs-store.ts"),
          errors: [{ messageId: "foreignTableWrite" }],
        },
        {
          code: 'export const q = "REPLACE INTO main.bot_requests (message_id) VALUES (?)";',
          filename: repoFile("apps/bot/src/stores/admin-store.ts"),
          errors: [{ messageId: "foreignTableWrite" }],
        },
      ],
    },
  );
});

test("tiger-lifecycle/no-raw-state blocks hardcoded SQL states in owner files and card flag keys outside lifecycle modules", () => {
  tester.run(
    registerRule("tiger-lifecycle/no-raw-state"),
    getRule(lifecycleStatePlugin, "no-raw-state"),
    {
      valid: [
        {
          code: 'export const q = `UPDATE jobs SET state = ${target} WHERE state IN (${sources})`;',
          filename: repoFile("apps/bot/src/stores/jobs-store.ts"),
        },
        {
          code: 'export const q = `UPDATE discord_admin_effects SET state = ${target} WHERE state IN (${sources})`;',
          filename: repoFile("apps/bot/src/stores/operation-journal-store.ts"),
        },
        {
          code: 'export const q = `UPDATE discord_admin_requests SET state = ${target} WHERE state = ${source}`;',
          filename: repoFile("apps/bot/src/stores/admin-store.ts"),
        },
        {
          code: 'export const ddl = "CREATE TABLE IF NOT EXISTS event_deletion (id INTEGER PRIMARY KEY, state TEXT NOT NULL CHECK (state IN (\'pending\', \'complete\')))";',
          filename: repoFile("apps/bot/src/events-store.ts"),
        },
        {
          code: 'export const ddl = "CREATE INDEX IF NOT EXISTS event_signup_obligations_pending ON event_signup_obligations (status) WHERE status = \'pending\'";',
          filename: repoFile("apps/bot/src/events-signup-owner.ts"),
        },
        {
          code: 'export const ddl = "CREATE UNIQUE INDEX IF NOT EXISTS jobs_open_key ON jobs (job_key) WHERE state = \'created\'";',
          filename: repoFile("apps/bot/src/stores/jobs-store.ts"),
        },
        {
          code: 'export const q = (state: string) => `INSERT INTO jobs (id, state) VALUES (?, ${state})`;',
          filename: repoFile("apps/bot/src/stores/jobs-store.ts"),
        },
        {
          code: 'export const q = (state: string) => `INSERT INTO guild_work_orders (id, state) SELECT ?, ${state} WHERE 1`;',
          filename: repoFile("apps/bot/src/stores/work-order-store.ts"),
        },
        {
          code: 'export const q = "INSERT INTO other_table (id, state) VALUES (?, \'created\')";',
          filename: repoFile("apps/bot/src/stores/jobs-store.ts"),
        },
        {
          code: 'export const q = "UPDATE jobs SET attempts = CASE WHEN ? THEN attempts ELSE 0 END WHERE id = ?";',
          filename: repoFile("apps/bot/src/stores/jobs-store.ts"),
        },
        {
          code: 'export const q = "SELECT 1 FROM other WHERE state = \'running\'";',
          filename: repoFile("apps/bot/src/stores/other-store.ts"),
        },
        {
          code: 'export const keys = ["card-attempt", "card-nonce", "card-unconfirmed", "card-posted"] as const;',
          filename: repoFile("packages/core/src/lifecycle/event-delivery.ts"),
        },
        {
          code: 'export const key = `event:${id}:card`;',
          filename: repoFile("apps/bot/src/events-store.ts"),
        },
        {
          code: 'export const key = "event:x:card-posted";',
          filename: repoFile("apps/bot/test/events.test.ts"),
        },
      ],
      invalid: [
        {
          code: 'export const q = "UPDATE jobs SET updated_at = ? WHERE id = ? AND state = \'running\'";',
          filename: repoFile("apps/bot/src/stores/jobs-store.ts"),
          errors: [{ messageId: "rawSqlState" }],
        },
        {
          code: 'export const q = `UPDATE jobs SET state = \'done\' WHERE id = ? AND state IN (\'running\', \'posting\')`;',
          filename: repoFile("apps/bot/src/stores/jobs-store.ts"),
          errors: [{ messageId: "rawSqlState" }, { messageId: "rawSqlState" }],
        },
        {
          code: 'export const q = "SELECT id FROM guild_work_orders o WHERE o.state IN (\'open\', \'claimed\')";',
          filename: repoFile("apps/bot/src/stores/work-order-store.ts"),
          errors: [{ messageId: "rawSqlState" }],
        },
        {
          code: 'export const q = "UPDATE event_deletion SET state = \'complete\' WHERE id = 1";',
          filename: repoFile("apps/bot/src/events-store.ts"),
          errors: [{ messageId: "rawSqlState" }],
        },
        {
          code: 'export const q = "UPDATE event_signup_obligations SET status = \'discharged\' WHERE status = \'pending\'";',
          filename: repoFile("apps/bot/src/events-signup-owner.ts"),
          errors: [{ messageId: "rawSqlState" }, { messageId: "rawSqlState" }],
        },
        {
          code: 'export const q = "INSERT OR IGNORE INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES (?, ?, ?, ?, \'created\', 0, ?, ?)";',
          filename: repoFile("apps/bot/src/stores/jobs-store.ts"),
          errors: [{ messageId: "rawSqlState" }],
        },
        {
          code: 'export const q = "INSERT INTO jobs (id, kind, state) VALUES (?, \'ai_budget\', \'done\') ON CONFLICT(id) DO UPDATE SET state = \'done\'";',
          filename: repoFile("apps/bot/src/stores/jobs-store.ts"),
          errors: [{ messageId: "rawSqlState" }, { messageId: "rawSqlState" }],
        },
        {
          code: 'export const q = "INSERT INTO guild_work_orders (id, state) SELECT ?, \'open\' WHERE 1 ON CONFLICT (request_key) DO NOTHING";',
          filename: repoFile("apps/bot/src/stores/work-order-store.ts"),
          errors: [{ messageId: "rawSqlState" }],
        },
        {
          code: 'export const q = "INSERT OR IGNORE INTO event_deletion (id, state) VALUES (1, \'pending\')";',
          filename: repoFile("apps/bot/src/events-store.ts"),
          errors: [{ messageId: "rawSqlState" }],
        },
        {
          code: 'export const q = "INSERT INTO event_signup_obligations (decision_seq, kind, status) VALUES (?, \'raid_withdrawal\', \'pending\')";',
          filename: repoFile("apps/bot/src/events-signup-owner.ts"),
          errors: [{ messageId: "rawSqlState" }],
        },
        {
          code: 'export const q = "UPDATE discord_admin_effects SET updated_at = ? WHERE message_id = ? AND state = \'sending\'";',
          filename: repoFile("apps/bot/src/stores/operation-journal-store.ts"),
          errors: [{ messageId: "rawSqlState" }],
        },
        {
          code: 'export const q = "INSERT INTO discord_admin_effects (message_id, step, action, snapshot, state) SELECT ?, ?, ?, ?, \'prepared\' WHERE 1";',
          filename: repoFile("apps/bot/src/stores/operation-journal-store.ts"),
          errors: [{ messageId: "rawSqlState" }],
        },
        {
          code: 'export const q = "UPDATE discord_admin_requests SET state = \'applying\' WHERE message_id = ? AND state = \'pending\'";',
          filename: repoFile("apps/bot/src/stores/admin-store.ts"),
          errors: [{ messageId: "rawSqlState" }, { messageId: "rawSqlState" }],
        },
        {
          code: 'export const q = "INSERT OR IGNORE INTO discord_admin_requests (message_id, state) VALUES (?, \'applying\')";',
          filename: repoFile("apps/bot/src/stores/admin-store.ts"),
          errors: [{ messageId: "rawSqlState" }],
        },
        {
          code: 'export const q = "UPDATE jobs SET state = CASE WHEN attempts >= 6 THEN \'failed\' ELSE \'created\' END WHERE id = ?";',
          filename: repoFile("apps/bot/src/stores/jobs-store.ts"),
          errors: [{ messageId: "rawSqlState" }, { messageId: "rawSqlState" }],
        },
        {
          code: 'export const q = "UPDATE jobs SET updated_at = ?, state = CASE WHEN state = \'running\' THEN \'done\' ELSE \'failed\' END WHERE id = ?";',
          filename: repoFile("apps/bot/src/stores/jobs-store.ts"),
          errors: [{ messageId: "rawSqlState" }, { messageId: "rawSqlState" }, { messageId: "rawSqlState" }],
        },
        {
          code: 'export const mark = (store: { setPostRef(k: string, v: string): void }) => store.setPostRef("event:x:card-posted", "1");',
          filename: repoFile("apps/bot/src/events-object.ts"),
          errors: [{ messageId: "rawCardFlagKey" }],
        },
        {
          code: 'export const read = (id: string) => [`event:${id}:card-attempt`, `event:${id}:card-nonce`, `event:${id}:card-unconfirmed`];',
          filename: repoFile("apps/bot/src/events-store.ts"),
          errors: [{ messageId: "rawCardFlagKey" }, { messageId: "rawCardFlagKey" }, { messageId: "rawCardFlagKey" }],
        },
      ],
    },
  );
});

test("tiger-lifecycle/ledger-writes blocks direct post-once ledger writes outside post-once.ts", () => {
  tester.run(
    registerRule("tiger-lifecycle/ledger-writes"),
    getRule(lifecycleStatePlugin, "ledger-writes"),
    {
      valid: [
        {
          code: 'export const run = (ledger: { setResultRef(a: string, b: string): void; beginAttempt(a: string): void; updateAttempt(a: string): void; clearAttempt(a: string): void }) => { ledger.setResultRef("a", "b"); ledger.beginAttempt("a"); ledger.updateAttempt("a"); ledger.clearAttempt("a"); };',
          filename: repoFile("packages/core/src/discord/post-once.ts"),
        },
        {
          code: 'export const run = (store: { beginAttempt(a: string): void }) => store.beginAttempt("a");',
          filename: repoFile("apps/bot/src/discord-rest.ts"),
        },
        {
          code: 'export const run = (ports: { ledger: { readResultRef(a: string): string | null } }) => ports.ledger.readResultRef("a");',
          filename: repoFile("apps/bot/src/raid-commands.ts"),
        },
        {
          code: 'export const run = (ledger: { setResultRef(a: string, b: string): void }) => ledger.setResultRef("a", "b");',
          filename: repoFile("apps/bot/test/post-once.test.ts"),
        },
      ],
      invalid: [
        {
          code: 'export const run = (ledger: { setResultRef(a: string, b: string): void }) => ledger.setResultRef("a", "b");',
          filename: repoFile("apps/bot/src/raid-jobs.ts"),
          errors: [{ messageId: "ledgerWrite" }],
        },
        {
          code: 'export const run = (ports: { ledger: { setResultRef(a: string, b: string): void } }) => ports.ledger.setResultRef("a", "b");',
          filename: repoFile("apps/bot/src/raid-commands.ts"),
          errors: [{ messageId: "ledgerWrite" }],
        },
        {
          code: 'export const run = (deps: { ledger: { beginAttempt(a: string): void; updateAttempt(a: string): void; clearAttempt(a: string): void } }) => { deps.ledger.beginAttempt("a"); deps.ledger.updateAttempt("a"); deps.ledger["clearAttempt"]("a"); };',
          filename: repoFile("apps/bot/src/events-object.ts"),
          errors: [{ messageId: "ledgerWrite" }, { messageId: "ledgerWrite" }, { messageId: "ledgerWrite" }],
        },
      ],
    },
  );
});

test("tiger-lifecycle/marker-scan blocks hasPostMarker calls outside post-once.ts and permitted files", () => {
  tester.run(
    registerRule("tiger-lifecycle/marker-scan"),
    getRule(lifecycleStatePlugin, "marker-scan"),
    {
      valid: [
        {
          code: 'export const check = (hasPostMarker: (m: string, k: string) => boolean) => hasPostMarker("m", "k");',
          filename: repoFile("packages/core/src/discord/post-once.ts"),
        },
        {
          code: 'import { hasPostMarker } from "@tiger/core/discord"; export const check = (message: { id: string }, marker: string) => hasPostMarker(message, marker);',
          filename: repoFile("apps/bot/src/events-object.ts"),
        },
        {
          code: 'import { hasPostMarker } from "@tiger/core/discord"; export const check = (message: { id: string }, marker: string) => hasPostMarker(message, marker);',
          filename: repoFile("apps/bot/test/channel-posts.test.ts"),
        },
        {
          code: 'export { hasPostMarker } from "./post-once.ts";',
          filename: repoFile("packages/core/src/discord/index.ts"),
        },
      ],
      invalid: [
        {
          code: 'import { hasPostMarker } from "@tiger/core/discord"; export const check = (message: { id: string }, marker: string) => hasPostMarker(message, marker);',
          filename: repoFile("apps/bot/src/channel-posts.ts"),
          errors: [{ messageId: "markerScan" }],
        },
        {
          code: 'import { hasPostMarker } from "@tiger/core/discord"; export const check = (message: { id: string }, marker: string) => hasPostMarker(message, marker);',
          filename: repoFile("apps/bot/src/survey-forum.ts"),
          errors: [{ messageId: "markerScan" }],
        },
        {
          code: 'import { hasPostMarker } from "@tiger/core/discord"; export const check = (message: { id: string }, marker: string) => hasPostMarker(message, marker);',
          filename: repoFile("apps/bot/src/profession-forum.ts"),
          errors: [{ messageId: "markerScan" }],
        },
        {
          code: 'import { hasPostMarker as checkMarker } from "@tiger/core/discord"; export const check = (message: { id: string }, marker: string) => checkMarker(message, marker);',
          filename: repoFile("apps/bot/src/preparation-commands.ts"),
          errors: [{ messageId: "markerScan" }],
        },
        {
          code: 'import * as discord from "@tiger/core/discord"; export const check = (message: { id: string }, marker: string) => discord.hasPostMarker(message, marker);',
          filename: repoFile("apps/bot/src/raid-commands.ts"),
          errors: [{ messageId: "markerScan" }],
        },
        {
          code: 'import * as discord from "./post-once.ts"; const { hasPostMarker: checkMarker } = discord; export const check = (message: { id: string }, marker: string) => checkMarker(message, marker);',
          filename: repoFile("packages/core/src/discord/extra.ts"),
          errors: [{ messageId: "markerScan" }],
        },
      ],
    },
  );
});

test("tiger-lifecycle/fsm-only allows only xstate/fsm inside packages/core/src/lifecycle/", () => {
  tester.run(
    registerRule("tiger-lifecycle/fsm-only"),
    getRule(lifecycleStatePlugin, "fsm-only"),
    {
      valid: [
        {
          code: 'import { createFSM } from "xstate/fsm"; export { createFSM };',
          filename: repoFile("packages/core/src/lifecycle/job.ts"),
        },
        {
          code: 'import { createFSM } from "xstate/fsm"; export { createFSM };',
          filename: repoFile("apps/bot/test/core/lifecycle-table.test.ts"),
        },
        {
          code: 'import { setupEffect } from "@xstate/effect"; export { setupEffect };',
          filename: repoFile("packages/core/src/lifecycle/actors/sample.ts"),
        },
      ],
      invalid: [
        {
          code: 'import { createActor } from "xstate"; export { createActor };',
          filename: repoFile("apps/bot/src/domain/members.ts"),
          errors: [{ messageId: "disallowedXstate" }],
        },
        {
          code: 'import { fromPromise } from "xstate/actors"; export { fromPromise };',
          filename: repoFile("packages/core/src/lifecycle/job.ts"),
          errors: [{ messageId: "disallowedXstate" }],
        },
        {
          code: 'import { durable } from "xstate/durable"; export { durable };',
          filename: repoFile("apps/bot/src/index.ts"),
          errors: [{ messageId: "disallowedXstate" }],
        },
        {
          code: 'import { restoreActor } from "xstate/persist"; export { restoreActor };',
          filename: repoFile("packages/core/src/lifecycle/job.ts"),
          errors: [{ messageId: "disallowedXstate" }],
        },
        {
          code: 'import { createEffectActor } from "@xstate/effect"; export { createEffectActor };',
          filename: repoFile("apps/bot/src/index.ts"),
          errors: [{ messageId: "disallowedXstate" }],
        },
        {
          code: 'import { setupEffect } from "@xstate/effect"; export { setupEffect };',
          filename: repoFile("packages/core/src/lifecycle/job.ts"),
          errors: [{ messageId: "disallowedXstate" }],
        },
        {
          code: 'import { createEffectAtom } from "@xstate/effect/atom"; export { createEffectAtom };',
          filename: repoFile("packages/core/src/lifecycle/actors/sample.ts"),
          errors: [{ messageId: "disallowedXstate" }],
        },
        {
          code: 'import { createActor } from "xstate"; export { createActor };',
          filename: repoFile("packages/core/src/lifecycle/actors/sample.ts"),
          errors: [{ messageId: "disallowedXstate" }],
        },
        {
          code: 'import { createFSM } from "xstate/fsm"; export { createFSM };',
          filename: repoFile("apps/bot/src/domain/members.ts"),
          errors: [{ messageId: "fsmOutsideLifecycle" }],
        },
        {
          code: 'export const load = () => import(`xstate/fsm`);',
          filename: repoFile("packages/core/src/discord/post-once.ts"),
          errors: [{ messageId: "fsmOutsideLifecycle" }],
        },
        {
          code: 'export type Actor = import("xstate").AnyActorRef;',
          filename: repoFile("apps/bot/src/index.ts"),
          errors: [{ messageId: "disallowedXstate" }],
        },
      ],
    },
  );
});

const removedRunner = ["store", "Promise", "Runner"].join("");

test("tiger-runtime/no-promise-entry refuses the removed store runner and helpers", () => {
  tester.run(
    registerRule("tiger-runtime/no-promise-entry"),
    getRule(promiseEntryPlugin, "no-promise-entry"),
    {
      valid: [
        {
          code: "export const runStore = 1; export function runner() { return runStore; }",
          filename: repoFile("apps/bot/src/sample.ts"),
        },
        {
          code: "const runStore = service.run; export const value = runStore(1);",
          filename: repoFile("apps/bot/src/sample.ts"),
        },
      ],
      invalid: [
        {
          code: `export function ${removedRunner}() { return 1; }`,
          filename: repoFile("apps/bot/src/sample.ts"),
          errors: [{ messageId: "removedHelper" }],
        },
        {
          code: `export const ${removedRunner} = () => 1;`,
          filename: repoFile("apps/bot/src/stores/d1.ts"),
          errors: [{ messageId: "removedHelper" }],
        },
        {
          code: `import { ${removedRunner} } from "./discord-guard.ts"; export const run = ${removedRunner};`,
          filename: repoFile("apps/bot/src/sample.ts"),
          errors: [{ messageId: "removedHelper" }],
        },
        {
          code: `export class ${removedRunner[0]?.toUpperCase()}${removedRunner.slice(1)} {} export const withStores = 1;`,
          filename: repoFile("apps/bot/test/sample.test.ts"),
          errors: [{ messageId: "removedHelper" }, { messageId: "removedHelper" }],
        },
        {
          code: `export type ${removedRunner[0]?.toUpperCase()}${removedRunner.slice(1)} = () => void;`,
          filename: repoFile("apps/bot/src/sample.ts"),
          errors: [{ messageId: "removedHelper" }],
        },
        {
          code: `import ${removedRunner} from "./discord-guard.ts"; export const run = ${removedRunner};`,
          filename: repoFile("apps/bot/src/sample.ts"),
          errors: [{ messageId: "removedHelper" }],
        },
        {
          code: "export function runStore() { return 1; }",
          filename: repoFile("apps/bot/src/sample.ts"),
          errors: [{ messageId: "removedHelper" }],
        },
        {
          code: "export const runStoreExit = () => 1;",
          filename: repoFile("apps/bot/src/sample.ts"),
          errors: [{ messageId: "removedHelper" }],
        },
      ],
    },
  );
});

test("tiger-runtime/no-promise-entry refuses store layers outside stores", () => {
  tester.run(
    registerRule("tiger-runtime/no-promise-entry"),
    getRule(promiseEntryPlugin, "no-promise-entry"),
    {
      valid: [
        {
          code: 'import { WclApi } from "./warcraftlogs-service.ts"; export const layer = WclApi.layer(1);',
          filename: repoFile("apps/bot/src/warcraftlogs-client.ts"),
        },
        {
          code: "export const layer = (db: unknown) => SettingsStore.layer(db);",
          filename: repoFile("apps/bot/src/stores/settings-store.ts"),
        },
        {
          code: "export const layer = (db: unknown) => SettingsStore.layer(db);",
          filename: repoFile("apps/bot/test/sample.test.ts"),
        },
      ],
      invalid: [
        {
          code: "export const layer = (db: unknown) => SettingsStore.layer(db);",
          filename: repoFile("apps/bot/src/forever-news-run.ts"),
          errors: [{ messageId: "storeLayer" }],
        },
        {
          code: 'import { SettingsStore as Settings } from "./stores/settings-store.ts"; export const layer = (db: unknown) => Settings.layer(db);',
          filename: repoFile("apps/bot/src/forever-news-run.ts"),
          errors: [{ messageId: "storeLayer" }],
        },
      ],
    },
  );
});

test("tiger-runtime/no-reexport refuses re-exports outside the package entry files", () => {
  tester.run(
    registerRule("tiger-runtime/no-reexport"),
    getRule(promiseEntryPlugin, "no-reexport"),
    {
      valid: [
        {
          code: 'import { a } from "./a.ts"; export const b = wrap(a); export const c = [a]; export default wrap(a);',
          filename: repoFile("apps/bot/src/domain/example.ts"),
        },
        {
          code: 'import { Schema } from "effect"; import { a } from "./a.ts"; export const b = Schema.Array(a);',
          filename: repoFile("apps/bot/src/domain/example.ts"),
        },
        {
          code: 'export { a } from "./a.ts"; export * from "./b.ts";',
          filename: repoFile("packages/core/src/discord/index.ts"),
        },
        {
          code: 'export { a } from "./a.ts";',
          filename: repoFile("packages/core/src/data/contracts.ts"),
        },
        {
          code: 'export { a } from "./a.ts";',
          filename: repoFile("tools/sample/src/index.ts"),
        },
        {
          code: 'import fake from "./api.ts"; export default fake;',
          filename: repoFile("apps/bot/test/fake-discord/worker.ts"),
        },
      ],
      invalid: [
        {
          code: 'import { a } from "./a.ts"; export { a }; export const b = a;',
          filename: repoFile("apps/bot/test/fake-discord/worker.ts"),
          errors: [{ messageId: "reexport" }, { messageId: "reexport" }],
        },
        {
          code: 'export { a } from "./a.ts";',
          filename: repoFile("apps/bot/src/domain/example.ts"),
          errors: [{ messageId: "reexport" }],
        },
        {
          code: 'export type { A } from "../stores/a.ts";',
          filename: repoFile("apps/bot/src/domain/example.ts"),
          errors: [{ messageId: "reexport" }],
        },
        {
          code: 'export * from "./a.ts";',
          filename: repoFile("packages/ui/src/page.ts"),
          errors: [{ messageId: "reexport" }],
        },
        {
          code: 'import { a, type B } from "./a.ts"; export { a, type B }; export const c = 1;',
          filename: repoFile("apps/bot/src/example.ts"),
          errors: [{ messageId: "reexport" }, { messageId: "reexport" }],
        },
        {
          code: 'import * as ns from "./a.ts"; export { ns };',
          filename: repoFile("apps/bot/test/sample.test.ts"),
          errors: [{ messageId: "reexport" }],
        },
        {
          code: 'export { a } from "./a.ts";',
          filename: repoFile("packages/core/src/discord/post-once.ts"),
          errors: [{ messageId: "reexport" }],
        },
        {
          code: 'import { a } from "./a.ts"; export const b = a;',
          filename: repoFile("apps/bot/src/domain/example.ts"),
          errors: [{ messageId: "reexport" }],
        },
        {
          code: 'import { a } from "./a.ts"; export const b: readonly string[] = a as readonly string[];',
          filename: repoFile("apps/bot/src/domain/example.ts"),
          errors: [{ messageId: "reexport" }],
        },
        {
          code: 'import { a } from "./a.ts"; export default a;',
          filename: repoFile("apps/bot/test/sample.test.ts"),
          errors: [{ messageId: "reexport" }],
        },
        {
          code: 'import { a } from "./a.ts"; const b = a; export { b };',
          filename: repoFile("apps/bot/src/domain/example.ts"),
          errors: [{ messageId: "reexport" }],
        },
      ],
    },
  );
});

test("tiger-d1/no-d1-outside-store refuses fence SQL and SQL statements outside the stores", () => {
  tester.run(
    registerRule("tiger-d1/no-d1-outside-store"),
    getRule(d1BoundaryPlugin, "no-d1-outside-store"),
    {
      valid: [
        {
          code: 'export const fence = { existsSql: "SELECT 1 FROM jobs WHERE id = ?" };',
          filename: repoFile("apps/bot/src/stores/jobs-store.ts"),
        },
        {
          code: 'export const read = (sql: (text: string) => unknown) => sql("SELECT value FROM standby_meta");',
          filename: repoFile("apps/bot/src/discord-standby.ts"),
        },
        {
          code: 'export const read = (sql: (text: string) => unknown) => sql(`DELETE FROM events WHERE id = ${1}`);',
          filename: repoFile("apps/bot/src/events-store.ts"),
        },
        {
          code: 'export const method = "DELETE"; export const note = "Select a member"; export const status = "UPDATE"; export const pick = "Select one character from your list."; export const hint = "Select one from the list.";',
          filename: repoFile("apps/bot/src/crew.ts"),
        },
        {
          code: 'export const fence = { existsSql: "SELECT 1" };',
          filename: repoFile("apps/bot/test/sample.test.ts"),
        },
      ],
      invalid: [
        {
          code: 'export const fence = { existsSql: "SELECT 1 FROM jobs WHERE id = ?", bindings: [] };',
          filename: repoFile("apps/bot/src/raid-jobs.ts"),
          errors: [{ messageId: "sqlFence" }, { messageId: "sqlLiteral" }],
        },
        {
          code: "export const fence = { existsSql: guard, bindings: [] };",
          filename: repoFile("apps/bot/src/raid-jobs.ts"),
          errors: [{ messageId: "sqlFence" }],
        },
        {
          code: 'export const read = (sql: (text: string) => unknown) => sql("SELECT 1 FROM jobs");',
          filename: repoFile("apps/bot/src/reminders.ts"),
          errors: [{ messageId: "sqlLiteral" }],
        },
        {
          code: "export const read = (sql: (text: string) => unknown) => sql(`INSERT INTO jobs VALUES (${1})`);",
          filename: repoFile("apps/bot/src/reminders.ts"),
          errors: [{ messageId: "sqlLiteral" }],
        },
        {
          code: 'export const read = (sql: (text: string) => unknown) => [sql("UPDATE jobs SET a = 1"), sql("DELETE FROM jobs")];',
          filename: repoFile("packages/core/src/sample.ts"),
          errors: [{ messageId: "sqlLiteral" }, { messageId: "sqlLiteral" }],
        },
        {
          code: 'export const read = (sql: (text: string) => unknown) => sql("select value from standby_meta");',
          filename: repoFile("apps/bot/src/reminders.ts"),
          errors: [{ messageId: "sqlLiteral" }],
        },
        {
          code: 'export const read = (sql: (text: string) => unknown) => sql("select id as member from users");',
          filename: repoFile("apps/bot/src/reminders.ts"),
          errors: [{ messageId: "sqlLiteral" }],
        },
        {
          code: 'export const read = (sql: (text: string) => unknown) => sql("select 1;");',
          filename: repoFile("apps/bot/src/reminders.ts"),
          errors: [{ messageId: "sqlLiteral" }],
        },
        {
          code: 'export const read = (sql: (text: string) => unknown) => sql("insert or ignore into jobs values (1)");',
          filename: repoFile("apps/bot/src/reminders.ts"),
          errors: [{ messageId: "sqlLiteral" }],
        },
        {
          code: 'export const read = (sql: (text: string) => unknown) => [sql("Select 1"), sql("insert into jobs values (1)"), sql("delete From jobs")];',
          filename: repoFile("apps/bot/src/reminders.ts"),
          errors: [{ messageId: "sqlLiteral" }, { messageId: "sqlLiteral" }, { messageId: "sqlLiteral" }],
        },
        {
          code: 'export const fence = { ["existsSql"]: guard, bindings: [] };',
          filename: repoFile("apps/bot/src/raid-jobs.ts"),
          errors: [{ messageId: "sqlFence" }],
        },
      ],
    },
  );
});

test("tiger-node plugin enforces file-url-path and no-inline-shell via fixtures", () => {
  tester.run(
    registerRule("tiger-node/file-url-path"),
    getRule(nodeBoundariesPlugin, "file-url-path"),
    {
      valid: [
        {
          code: readFixture("file-url-path", "file-url-to-path.good"),
          filename: repoFile("apps/bot/scripts/sample.ts"),
        },
        {
          code: readFixture("file-url-path", "request-url-pathname.good"),
          filename: repoFile("apps/bot/src/routes.ts"),
        },
        {
          code: readFixture("file-url-path", "direct-url-object.good"),
          filename: repoFile("apps/bot/test/sample.test.ts"),
        },
        {
          code: 'import { writeFileSync } from "node:fs";\nwriteFileSync("url.txt", new URL("./a b", import.meta.url).pathname);',
          filename: repoFile("apps/bot/scripts/write.ts"),
        },
      ],
      invalid: [
        {
          code: readFixture("file-url-path", "direct-fs.bad"),
          filename: repoFile("apps/bot/scripts/sample.ts"),
          errors: [{ messageId: "fileUrlPathname" }],
        },
        {
          code: readFixture("file-url-path", "const-binding-and-join.bad"),
          filename: repoFile("apps/bot/test/sample.test.ts"),
          errors: [{ messageId: "fileUrlPathname" }],
        },
        {
          code: readFixture("file-url-path", "nullish-default-dirname.bad"),
          filename: repoFile("apps/bot/scripts/export.ts"),
          errors: [{ messageId: "fileUrlPathname" }],
        },
        {
          code: readFixture("file-url-path", "template-and-child-process.bad"),
          filename: repoFile("apps/bot/test/corpus.test.ts"),
          errors: [{ messageId: "fileUrlPathname" }, { messageId: "fileUrlPathname" }],
        },
      ],
    },
  );

  tester.run(
    registerRule("tiger-node/no-inline-shell"),
    getRule(nodeBoundariesPlugin, "no-inline-shell"),
    {
      valid: [
        {
          code: readFixture("no-inline-shell", "loaded-workflow-script.good"),
          filename: repoFile("apps/bot/test/workflow.test.ts"),
        },
        {
          code: readFixture("no-inline-shell", "hook-command-property.good"),
          filename: repoFile("packages/core/test/hook.test.ts"),
        },
        {
          code: readFixture("no-inline-shell", "script-file-arg.good"),
          filename: repoFile("apps/bot/test/runner.test.ts"),
        },
        {
          code: 'import { spawnSync } from "node:child_process";\nspawnSync("bash", ["./build.sh", "-c", "release"]);',
          filename: repoFile("apps/bot/test/runner.test.ts"),
        },
      ],
      invalid: [
        {
          code: readFixture("no-inline-shell", "literal-bash.bad"),
          filename: repoFile("apps/bot/test/shell.test.ts"),
          errors: [{ messageId: "inlineShell" }],
        },
        {
          code: readFixture("no-inline-shell", "aliased-template.bad"),
          filename: repoFile("apps/bot/scripts/shell.ts"),
          errors: [{ messageId: "inlineShell" }],
        },
        {
          code: readFixture("no-inline-shell", "namespace-const-concat.bad"),
          filename: repoFile("apps/bot/test/shell.test.ts"),
          errors: [{ messageId: "inlineShell" }],
        },
      ],
    },
  );

  tester.run(
    registerRule("tiger-node/temp-dir-cleanup"),
    getRule(nodeBoundariesPlugin, "temp-dir-cleanup"),
    {
      valid: [
        {
          code: readFixture("temp-dir-cleanup", "finally-rm.good"),
          filename: repoFile("apps/bot/test/temp-finally.test.ts"),
        },
        {
          code: readFixture("temp-dir-cleanup", "test-after-hook.good"),
          filename: repoFile("apps/bot/test/temp-after.test.ts"),
        },
        {
          code: readFixture("temp-dir-cleanup", "after-each-hook.good"),
          filename: repoFile("apps/bot/test/temp-after-each.test.ts"),
        },
        {
          code: readFixture("temp-dir-cleanup", "shared-fixture-helper.good"),
          filename: repoFile("apps/bot/test/temp-helper.test.ts"),
        },
        {
          code: 'import { mkdtempSync, rmSync } from "node:fs";\nimport { tmpdir } from "node:os";\nimport { join } from "node:path";\nimport { test } from "vitest";\ntest("onTestFinished member", (t) => {\n  const dir = mkdtempSync(join(tmpdir(), "tiger-vitest-"));\n  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));\n});',
          filename: repoFile("apps/bot/test/temp-vitest.test.ts"),
        },
        {
          code: 'import fs from "node:fs";\nimport { tmpdir } from "node:os";\nimport { join } from "node:path";\nimport { test } from "node:test";\ntest("fs.promises cleanup", async () => {\n  const dir = await fs.promises.mkdtemp(join(tmpdir(), "tiger-fsp-"));\n  try {\n    void dir;\n  } finally {\n    await fs.promises.rm(dir, { recursive: true, force: true });\n  }\n});',
          filename: repoFile("apps/bot/test/temp-fsp.test.ts"),
        },
        {
          code: readFixture("temp-dir-cleanup", "leaked-sync.bad"),
          filename: repoFile("apps/bot/scripts/not-a-test.ts"),
        },
      ],
      invalid: [
        {
          code: readFixture("temp-dir-cleanup", "leaked-sync.bad"),
          filename: repoFile("apps/bot/test/temp-leak.test.ts"),
          errors: [{ messageId: "missingTempDirCleanup" }],
        },
        {
          code: readFixture("temp-dir-cleanup", "leaked-async-unprotected.bad"),
          filename: repoFile("apps/bot/test/temp-unprotected.test.ts"),
          errors: [{ messageId: "missingTempDirCleanup" }],
        },
        {
          code: readFixture("temp-dir-cleanup", "late-finally.bad"),
          filename: repoFile("apps/bot/test/temp-late-finally.test.ts"),
          errors: [{ messageId: "missingTempDirCleanup" }],
        },
        {
          code: readFixture("temp-dir-cleanup", "uncalled-finally-fn.bad"),
          filename: repoFile("apps/bot/test/temp-uncalled-finally.test.ts"),
          errors: [{ messageId: "missingTempDirCleanup" }],
        },
        {
          code: readFixture("temp-dir-cleanup", "sibling-and-fs-promises.bad"),
          filename: repoFile("apps/bot/test/temp-sibling-promises.test.ts"),
          errors: [
            { messageId: "missingTempDirCleanup" },
            { messageId: "missingTempDirCleanup" },
          ],
        },
      ],
    },
  );
});

test("tiger-tests plugin enforces exact-outcome in test files via fixtures", () => {
  tester.run(
    registerRule("tiger-tests/exact-outcome"),
    getRule(testOutcomesPlugin, "exact-outcome"),
    {
      valid: [
        {
          code: readFixture("exact-outcome", "cause-squash.good"),
          filename: repoFile("apps/bot/test/sample.test.ts"),
        },
        {
          code: readFixture("exact-outcome", "find-error-option.good"),
          filename: repoFile("apps/bot/test/sample.effect.test.ts"),
        },
        {
          code: readFixture("exact-outcome", "independent-expected.good"),
          filename: repoFile("apps/bot/test/sample.test.ts"),
        },
        {
          code: 'import assert from "node:assert/strict";\nimport { test } from "node:test";\ntest("explicit fail", () => {\n  assert.ok(false, "unreachable");\n});',
          filename: repoFile("apps/bot/test/sample.test.ts"),
        },
        {
          code: 'import assert from "node:assert/strict";\nimport { test } from "node:test";\nclass Counter {\n  i = 0;\n  get state() {\n    return ++this.i;\n  }\n}\ntest("class getter self comparison", () => {\n  const row = new Counter();\n  assert.notEqual(row.state, row.state);\n});',
          filename: repoFile("apps/bot/test/sample.test.ts"),
        },
        {
          code: 'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport * as Cause from "effect/Cause";\nimport * as Exit from "effect/Exit";\ntest("destructured cause", () => {\n  const result = Exit.fail("boom");\n  assert.ok(Exit.isFailure(result));\n  const { cause } = result;\n  assert.equal(Cause.squash(cause), "boom");\n});',
          filename: repoFile("apps/bot/test/sample.test.ts"),
        },
        {
          code: readFixture("exact-outcome", "assert-bare.bad"),
          filename: repoFile("apps/bot/src/not-a-test.ts"),
        },
        {
          code: readFixture("exact-outcome", "self-compare-assert.bad"),
          filename: repoFile("apps/bot/src/not-a-test.ts"),
        },
      ],
      invalid: [
        {
          code: readFixture("exact-outcome", "assert-bare.bad"),
          filename: repoFile("apps/bot/test/sample.test.ts"),
          errors: [{ messageId: "bareFailureCheck" }],
        },
        {
          code: readFixture("exact-outcome", "expect-bare-gen.bad"),
          filename: repoFile("apps/bot/test/sample.effect.test.ts"),
          errors: [{ messageId: "bareFailureCheck" }],
        },
        {
          code: readFixture("exact-outcome", "shadowed-binding.bad"),
          filename: repoFile("apps/bot/test/sample.spec.ts"),
          errors: [{ messageId: "bareFailureCheck" }],
        },
        {
          code: readFixture("exact-outcome", "self-compare-assert.bad"),
          filename: repoFile("apps/bot/test/sample.test.ts"),
          errors: [
            { messageId: "selfCompareAssertion" },
            { messageId: "selfCompareAssertion" },
            { messageId: "selfCompareAssertion" },
          ],
        },
        {
          code: readFixture("exact-outcome", "self-compare-expect.bad"),
          filename: repoFile("apps/bot/test/sample.spec.ts"),
          errors: [
            { messageId: "selfCompareAssertion" },
            { messageId: "selfCompareAssertion" },
            { messageId: "selfCompareAssertion" },
          ],
        },
        {
          code: readFixture("exact-outcome", "member-and-truthy-literal.bad"),
          filename: repoFile("apps/bot/test/sample.test.ts"),
          errors: [
            { messageId: "selfCompareAssertion" },
            { messageId: "selfCompareAssertion" },
            { messageId: "selfCompareAssertion" },
            { messageId: "selfCompareAssertion" },
            { messageId: "tautologicalAssertion" },
            { messageId: "tautologicalAssertion" },
            { messageId: "tautologicalAssertion" },
            { messageId: "selfCompareAssertion" },
            { messageId: "selfCompareAssertion" },
          ],
        },
      ],
    },
  );
});

test("tiger-types plugin enforces no-wide-boundary-type in runtime source via fixtures", () => {
  tester.run(
    registerRule("tiger-types/no-wide-boundary-type"),
    getRule(boundaryTypesPlugin, "no-wide-boundary-type"),
    {
      valid: [
        {
          code: readFixture("no-wide-boundary-type", "readonly-row-array.good"),
          filename: repoFile("packages/core/src/data/d1-types.ts"),
        },
        {
          code: readFixture("no-wide-boundary-type", "discord-row-union.good"),
          filename: repoFile("apps/bot/src/command-context.ts"),
        },
        {
          code: readFixture("no-wide-boundary-type", "generic-row-array.good"),
          filename: repoFile("packages/core/src/data/d1-types.ts"),
        },
        {
          code: readFixture("no-wide-boundary-type", "concrete-schema.good"),
          filename: repoFile("apps/bot/src/health-check.ts"),
        },
        {
          code: readFixture("no-wide-boundary-type", "stage-result.good"),
          filename: repoFile("apps/bot/src/stores/stage-store.ts"),
        },
        {
          code: readFixture("no-wide-boundary-type", "generic-schema-type.good"),
          filename: repoFile("packages/core/src/schema.ts"),
        },
        {
          code: readFixture("no-wide-boundary-type", "typed-property-write.good"),
          filename: repoFile("apps/bot/src/events.ts"),
        },
        {
          code: readFixture("no-wide-boundary-type", "shadowed-reflect.good"),
          filename: repoFile("apps/bot/src/events.ts"),
        },
        {
          code: readFixture("no-wide-boundary-type", "weak-set.good"),
          filename: repoFile("apps/bot/src/events.ts"),
        },
        {
          code: readFixture("no-wide-boundary-type", "schema-decoder.good"),
          filename: repoFile("apps/bot/src/forwarded.ts"),
        },
        {
          code: readFixture("no-wide-boundary-type", "schema-indexed-type.good"),
          filename: repoFile("apps/bot/src/events-domain.ts"),
        },
        {
          code: "type A = B; type B = A; export type Rows = A[];",
          filename: repoFile("apps/bot/src/cycle.ts"),
        },
        {
          code: "type Loop = readonly Loop[]; export const empty: Loop = [];",
          filename: repoFile("apps/bot/src/cycle.ts"),
        },
        {
          code: "type Array<T> = { readonly items: readonly T[] }; export type Ok = Array<object>;",
          filename: repoFile("apps/bot/src/shadow-array.ts"),
        },
        {
          code: "const Reflect = { set(target: Record<string, number>, key: string, value: number) { target[key] = value; } }; export const run = (t: Record<string, number>) => Reflect.set(t, 'a', 1);",
          filename: repoFile("apps/bot/src/shadow-reflect.ts"),
        },
        {
          code: "const Schema = { Unknown: { Type: 1 } }; export type Local = typeof Schema.Unknown.Type;",
          filename: repoFile("apps/bot/src/shadow-schema.ts"),
        },
        {
          code: readFixture("no-wide-boundary-type", "reflect-set.bad"),
          filename: repoFile("apps/bot/test/addon-calendar-route.test.ts"),
        },
        {
          code: readFixture("no-wide-boundary-type", "reflect-set.bad"),
          filename: repoFile("apps/bot/test/startup-imports.test.ts"),
        },
        {
          code: readFixture("no-wide-boundary-type", "readonly-object-array.bad"),
          filename: repoFile("apps/site/src/lib/data-report.test.ts"),
        },
        {
          code: readFixture("no-wide-boundary-type", "readonly-object-array.bad"),
          filename: repoFile("apps/bot/src/sample.spec.ts"),
        },
        {
          code: readFixture("no-wide-boundary-type", "readonly-object-array.bad"),
          filename: repoFile("apps/bot/src/fixtures/sample.ts"),
        },
        {
          code: readFixture("no-wide-boundary-type", "readonly-object-array.bad"),
          filename: repoFile("apps/bot/src/sample.test-helper.ts"),
        },
        {
          code: readFixture("no-wide-boundary-type", "readonly-object-array.bad"),
          filename: repoFile("apps/bot/src/generated.d.ts"),
        },
        {
          code: readFixture("no-wide-boundary-type", "readonly-object-array.bad"),
          filename: repoFile("apps/bot/src/test-helpers.ts"),
        },
        {
          code: readFixture("no-wide-boundary-type", "readonly-object-array.bad"),
          filename: repoFile("apps/bot/src/__fixtures__/sample.ts"),
        },
        {
          code: "export default class Array<T> { value?: T; } export type Wrapped = Array<object>;",
          filename: repoFile("apps/bot/src/events.ts"),
        },
        {
          code: "type Item = object; export type Element<T> = T extends ReadonlyArray<infer Item> ? Item[] : never;",
          filename: repoFile("apps/bot/src/events.ts"),
        },
        {
          code: readFixture("no-wide-boundary-type", "readonly-object-array.bad"),
          filename: repoFile("apps/bot/scripts/tool.ts"),
        },
      ],
      invalid: [
        {
          code: readFixture("no-wide-boundary-type", "readonly-object-array.bad"),
          filename: repoFile("packages/core/src/data/d1-types.ts"),
          errors: [{ messageId: "wideObjectArray" }],
        },
        {
          code: readFixture("no-wide-boundary-type", "mutable-object-array.bad"),
          filename: repoFile("apps/bot/src/warcraftlogs-commands.ts"),
          errors: [{ messageId: "wideObjectArray" }],
        },
        {
          code: readFixture("no-wide-boundary-type", "generic-array-object.bad"),
          filename: repoFile("apps/bot/src/events.ts"),
          errors: [{ messageId: "wideObjectArray" }],
        },
        {
          code: readFixture("no-wide-boundary-type", "readonly-array-object.bad"),
          filename: repoFile("apps/bot/src/events.ts"),
          errors: [{ messageId: "wideObjectArray" }],
        },
        {
          code: readFixture("no-wide-boundary-type", "nested-promise-array.bad"),
          filename: repoFile("apps/bot/src/e2e-stage.ts"),
          errors: [{ messageId: "wideObjectArray" }],
        },
        {
          code: readFixture("no-wide-boundary-type", "aliased-object-array.bad"),
          filename: repoFile("apps/bot/src/command-context.ts"),
          errors: [{ messageId: "wideObjectArray" }],
        },
        {
          code: readFixture("no-wide-boundary-type", "reflect-set.bad"),
          filename: repoFile("apps/bot/src/events.ts"),
          errors: [{ messageId: "reflectSet" }],
        },
        {
          code: readFixture("no-wide-boundary-type", "computed-reflect-set.bad"),
          filename: repoFile("apps/bot/src/events.ts"),
          errors: [{ messageId: "reflectSet" }],
        },
        {
          code: readFixture("no-wide-boundary-type", "aliased-reflect-set.bad"),
          filename: repoFile("apps/bot/src/events.ts"),
          errors: [{ messageId: "reflectSet" }],
        },
        {
          code: readFixture("no-wide-boundary-type", "schema-unknown-type.bad"),
          filename: repoFile("apps/bot/src/events.ts"),
          errors: [{ messageId: "wideSchemaType" }],
        },
        {
          code: readFixture("no-wide-boundary-type", "schema-any-index.bad"),
          filename: repoFile("apps/bot/src/events.ts"),
          errors: [{ messageId: "wideSchemaType" }],
        },
        {
          code: "export function pair(a: object[], b: readonly object[]): void { void a; void b; }",
          filename: repoFile("apps/bot/src/command-context.ts"),
          errors: [{ messageId: "wideObjectArray" }, { messageId: "wideObjectArray" }],
        },
        {
          code: "export type Nested = readonly (object[] | undefined)[] | ReadonlyArray<(object)>;",
          filename: repoFile("apps/bot/src/stores/stage-store.ts"),
          errors: [{ messageId: "wideObjectArray" }, { messageId: "wideObjectArray" }],
        },
        {
          code: "type DirectWide = readonly object[]; export type RealiasedWide = DirectWide; export const use = (rows: RealiasedWide): RealiasedWide => rows;",
          filename: repoFile("apps/bot/src/events.ts"),
          errors: [{ messageId: "wideObjectArray" }, { messageId: "wideObjectArray" }],
        },
        {
          code: "const { set: setField } = globalThis.Reflect; export const put = (target: Record<string, string>) => setField(target, 'a', 'b');",
          filename: repoFile("apps/bot/src/events.ts"),
          errors: [{ messageId: "reflectSet" }],
        },
        {
          code: 'import * as S from "effect/Schema"; export type ObjType = typeof S.Object.Type; export type ObjIdx = (typeof S.Object)["Type"];',
          filename: repoFile("packages/core/src/schema.ts"),
          errors: [{ messageId: "wideSchemaType" }, { messageId: "wideSchemaType" }],
        },
        {
          code: "export type NullableRows = (object | null)[]; export type OptionalRows = Array<object | undefined>;",
          filename: repoFile("apps/bot/src/events.ts"),
          errors: [{ messageId: "wideObjectArray" }, { messageId: "wideObjectArray" }],
        },
        {
          code: "type Rows<T> = readonly T[]; export type R = Rows<object>; export const read = (rows: Rows<object>) => rows;",
          filename: repoFile("apps/bot/src/events.ts"),
          errors: [{ messageId: "wideObjectArray" }, { messageId: "wideObjectArray" }],
        },
        {
          code: "type Reflect = { x: string }; export const put = (target: Record<string, number>) => Reflect.set(target, 'a', 1);",
          filename: repoFile("apps/bot/src/events.ts"),
          errors: [{ messageId: "reflectSet" }],
        },
        {
          code: 'import * as E from "effect"; const { Schema } = E; export type X = typeof Schema.Unknown.Type;',
          filename: repoFile("apps/bot/src/events.ts"),
          errors: [{ messageId: "wideSchemaType" }],
        },
      ],
    },
  );
});

test("tiger-output plugin enforces no-foreign-error-output via fixtures and edge cases", () => {
  tester.run(
    registerRule("tiger-output/no-foreign-error-output"),
    getRule(errorOutputPlugin, "no-foreign-error-output"),
    {
      valid: [
        {
          code: readFixture("no-foreign-error-output", "console-fixed.good"),
          filename: repoFile("apps/bot/src/sample.ts"),
        },
        {
          code: readFixture("no-foreign-error-output", "json-failure-code.good"),
          filename: repoFile("apps/bot/src/sample.ts"),
        },
        {
          code: readFixture("no-foreign-error-output", "numeric-status.good"),
          filename: repoFile("apps/bot/src/sample.ts"),
        },
        {
          code: readFixture("no-foreign-error-output", "classified-message.good"),
          filename: repoFile("packages/core/src/text-model.ts"),
        },
        {
          code: readFixture("no-foreign-error-output", "internal-comparison.good"),
          filename: repoFile("apps/bot/src/sample.ts"),
        },
        {
          code: readFixture("no-foreign-error-output", "fixed-reply.good"),
          filename: repoFile("apps/bot/src/sample.ts"),
        },
        {
          code: readFixture("no-foreign-error-output", "safe-local-alias.good"),
          filename: repoFile("apps/bot/src/sample.ts"),
        },
        {
          code: readFixture("no-foreign-error-output", "computed-safe-console.good"),
          filename: repoFile("apps/bot/src/sample.ts"),
        },
        {
          code: readFixture("no-foreign-error-output", "typed-refusal.good"),
          filename: repoFile("apps/bot/src/officer-discord.ts"),
        },
        {
          code: readFixture("no-foreign-error-output", "preserve-cause.good"),
          filename: repoFile("apps/bot/src/sample.ts"),
        },
        {
          code: readFixture("no-foreign-error-output", "error-class-string.good"),
          filename: repoFile("apps/bot/src/react-tools.ts"),
        },
        {
          code: readFixture("no-foreign-error-output", "shadowed-binding.good"),
          filename: repoFile("apps/bot/src/sample.ts"),
        },
        {
          code: readFixture("no-foreign-error-output", "console-raw.bad"),
          filename: repoFile("apps/bot/test/sample.test.ts"),
        },
        {
          code: readFixture("no-foreign-error-output", "console-raw.bad"),
          filename: repoFile("apps/bot/src/sample.test.ts"),
        },
        {
          code: readFixture("no-foreign-error-output", "console-raw.bad"),
          filename: repoFile("apps/bot/src/sample.spec.ts"),
        },
        {
          code: readFixture("no-foreign-error-output", "console-raw.bad"),
          filename: repoFile("apps/bot/src/test-helpers/sample.ts"),
        },
        {
          code: readFixture("no-foreign-error-output", "console-raw.bad"),
          filename: repoFile("apps/bot/src/fixtures/sample.ts"),
        },
        {
          code: "export declare function logError(error: Error): void;\n",
          filename: repoFile("apps/bot/src/generated.d.ts"),
        },
        {
          code: readFixture("no-foreign-error-output", "console-raw.bad"),
          filename: repoFile("apps/bot/src/node_modules/pkg/index.ts"),
        },
        {
          code: readFixture("no-foreign-error-output", "console-raw.bad"),
          filename: repoFile("apps/bot/src/test-helpers.ts"),
        },
        {
          code: readFixture("no-foreign-error-output", "console-raw.bad"),
          filename: repoFile("tools/scripts/sample.ts"),
        },
      ],
      invalid: [
        {
          code: readFixture("no-foreign-error-output", "console-raw.bad"),
          filename: repoFile("apps/bot/src/sample.ts"),
          errors: [{ messageId: "foreignErrorOutput" }],
        },
        {
          code: readFixture("no-foreign-error-output", "json-message.bad"),
          filename: repoFile("apps/bot/src/sample.ts"),
          errors: [{ messageId: "foreignErrorOutput" }],
        },
        {
          code: readFixture("no-foreign-error-output", "nested-cause.bad"),
          filename: repoFile("apps/bot/src/sample.ts"),
          errors: [{ messageId: "foreignErrorOutput" }],
        },
        {
          code: readFixture("no-foreign-error-output", "string-error.bad"),
          filename: repoFile("apps/bot/src/sample.ts"),
          errors: [{ messageId: "foreignErrorOutput" }],
        },
        {
          code: readFixture("no-foreign-error-output", "truncated-message.bad"),
          filename: repoFile("apps/bot/src/sample.ts"),
          errors: [{ messageId: "foreignErrorOutput" }],
        },
        {
          code: readFixture("no-foreign-error-output", "template-message.bad"),
          filename: repoFile("apps/bot/src/sample.ts"),
          errors: [{ messageId: "foreignErrorOutput" }],
        },
        {
          code: readFixture("no-foreign-error-output", "local-alias.bad"),
          filename: repoFile("apps/bot/src/sample.ts"),
          errors: [{ messageId: "foreignErrorOutput" }],
        },
        {
          code: readFixture("no-foreign-error-output", "computed-console.bad"),
          filename: repoFile("apps/bot/src/sample.ts"),
          errors: [{ messageId: "foreignErrorOutput" }],
        },
        {
          code: readFixture("no-foreign-error-output", "discord-reply.bad"),
          filename: repoFile("apps/bot/src/sample.ts"),
          errors: [{ messageId: "foreignErrorOutput" }],
        },
        {
          code: readFixture("no-foreign-error-output", "promise-rejection.bad"),
          filename: repoFile("apps/bot/src/sample.ts"),
          errors: [{ messageId: "foreignErrorOutput" }],
        },
        {
          code: readFixture("no-foreign-error-output", "json-shorthand.bad"),
          filename: repoFile("apps/bot/src/sample.ts"),
          errors: [{ messageId: "foreignErrorOutput" }],
        },
        {
          code: readFixture("no-foreign-error-output", "conditional-branch.bad"),
          filename: repoFile("apps/bot/src/sample.ts"),
          errors: [{ messageId: "foreignErrorOutput" }],
        },
        {
          code: readFixture("no-foreign-error-output", "console-raw.bad"),
          filename: repoFile("apps/agent/scripts/deploy.ts"),
          errors: [{ messageId: "foreignErrorOutput" }],
        },
        {
          code: readFixture("no-foreign-error-output", "console-raw.bad"),
          filename: repoFile("packages/core/scripts/check.ts"),
          errors: [{ messageId: "foreignErrorOutput" }],
        },
        {
          code: 'declare function run(): void;\ntry { run(); } catch (err) {\n  const inner = () => {\n    console.error(JSON.stringify({ detail: (err as Error | null)?.message ?? "none" }));\n  };\n  inner();\n}\n',
          filename: repoFile("apps/bot/src/nested.ts"),
          errors: [{ messageId: "foreignErrorOutput" }],
        },
        {
          code: 'export function logComputed(error: Error): void {\n  console["warn"](JSON.stringify({ detail: error["message"] }));\n}\n',
          filename: repoFile("packages/core/src/computed.ts"),
          errors: [{ messageId: "foreignErrorOutput" }],
        },
        {
          code: 'export function format(error: Error): string {\n  return JSON.stringify({ error: error.message });\n}\n',
          filename: repoFile("apps/bot/src/format.ts"),
          errors: [{ messageId: "foreignErrorOutput" }],
        },
        {
          code: 'declare class AdminPlanError extends Error {}\ndeclare function reply(text: string): void;\nexport function handle(error: unknown): void {\n  if (error instanceof AdminPlanError || error instanceof TypeError) reply(error.message);\n}\n',
          filename: repoFile("apps/bot/src/handle.ts"),
          errors: [{ messageId: "foreignErrorOutput" }],
        },
        {
          code: 'declare class NetworkReadError extends Error {}\ndeclare function reply(text: string): void;\nexport function handle(error: unknown): void {\n  if (error instanceof NetworkReadError) reply(error.message);\n}\n',
          filename: repoFile("apps/bot/src/handle.ts"),
          errors: [{ messageId: "foreignErrorOutput" }],
        },
        {
          code: 'export function traceAndDir(flag: boolean, error: Error): void {\n  console.trace(error);\n  console.dir(error);\n  (flag ? console.warn : console.error)(error);\n}\n',
          filename: repoFile("apps/bot/src/trace.ts"),
          errors: [{ messageId: "foreignErrorOutput" }, { messageId: "foreignErrorOutput" }, { messageId: "foreignErrorOutput" }],
        },
        {
          code: 'export function destructured(p: Promise<void>, error: Error): Promise<void> {\n  const { message } = error;\n  console.error(message);\n  return p.catch(({ message: detail }: Error) => { console.error(detail); });\n}\n',
          filename: repoFile("apps/bot/src/destructured.ts"),
          errors: [{ messageId: "foreignErrorOutput" }, { messageId: "foreignErrorOutput" }],
        },
      ],
    },
  );
});

test("tiger-effect plugin enforces no-silent-effect-recovery via fixtures and edge cases", () => {
  tester.run(
    registerRule("tiger-effect/no-silent-effect-recovery"),
    getRule(effectRecoveryPlugin, "no-silent-effect-recovery"),
    {
      valid: [
        ...[
          "as-void.good",
          "safe-log-void.good",
          "preserve-cause.good",
          "typed-recovery.good",
          "catch-tag.good",
          "specific-http-status.good",
          "rethrow-unmatched.good",
          "safe-log-array.good",
          "typed-refusal.good",
          "interrupt-preserved.good",
          "reported-defect.good",
          "retry-operation.good",
          "meaningful-fallback.good",
          "cleanup-action.good",
          "shadowed-effect.good",
          "unrelated-catch.good",
          "ordinary-empty-success.good",
        ].map((name) => ({
          code: readFixture("no-silent-effect-recovery", name),
          filename: repoFile("apps/bot/src/handler.ts"),
        })),
        {
          code: readFixture("no-silent-effect-recovery", "pipe-ignore.bad"),
          filename: repoFile("apps/bot/test/handler.test.ts"),
        },
        {
          code: readFixture("no-silent-effect-recovery", "pipe-ignore.bad"),
          filename: repoFile("apps/bot/src/handler.test.ts"),
        },
        {
          code: readFixture("no-silent-effect-recovery", "pipe-ignore.bad"),
          filename: repoFile("apps/bot/src/handler.spec.ts"),
        },
        {
          code: readFixture("no-silent-effect-recovery", "pipe-ignore.bad"),
          filename: repoFile("apps/bot/src/fixtures/handler.ts"),
        },
        {
          code: readFixture("no-silent-effect-recovery", "pipe-ignore.bad"),
          filename: repoFile("apps/bot/src/test-helpers.ts"),
        },
        {
          code: "import * as Effect from 'effect/Effect'; export declare const run: typeof Effect.ignore;",
          filename: repoFile("apps/bot/src/types.d.ts"),
        },
        {
          code: readFixture("no-silent-effect-recovery", "pipe-ignore.bad"),
          filename: repoFile("packages/core/node_modules/pkg/src/index.ts"),
        },
        {
          code: readFixture("no-silent-effect-recovery", "pipe-ignore.bad"),
          filename: repoFile("tools/scripts/run.ts"),
        },
        {
          code: "import * as Effect from 'effect/Effect'; export const run = (w: Effect.Effect<Map<string, number>, Error>) => w.pipe(Effect.catch(() => Effect.succeed(new Map())));",
          filename: repoFile("packages/core/src/map.ts"),
        },
        {
          code: "import * as Effect from 'effect/Effect'; export const run = (w: Effect.Effect<void, Error>) => w.pipe(Effect.catch(() => Effect.succeed(void console.warn('safe_code'))));",
          filename: repoFile("apps/bot/src/void-call.ts"),
        },
      ],
      invalid: [
        ...[
          ["pipe-ignore.bad", "silentIgnore"],
          ["direct-ignore.bad", "silentIgnore"],
          ["ignore-cause.bad", "silentIgnore"],
          ["ignore-log-false.bad", "silentIgnore"],
          ["catch-void.bad", "silentCatch"],
          ["catch-null.bad", "silentCatch"],
          ["catch-undefined.bad", "silentCatch"],
          ["catch-empty-array.bad", "silentCatch"],
          ["catch-empty-object.bad", "silentCatch"],
          ["catch-cause-data-first.bad", "silentCatch"],
          ["catch-defect.bad", "silentCatch"],
          ["catch-all.bad", "silentCatch"],
          ["typed-succeed.bad", "silentCatch"],
          ["block-return.bad", "silentCatch"],
          ["aliased-effect.bad", "silentIgnore"],
          ["named-import.bad", "silentIgnore"],
          ["unused-error.bad", "silentCatch"],
        ].map(([name = "", messageId = ""]) => ({
          code: readFixture("no-silent-effect-recovery", name),
          filename: repoFile("apps/bot/src/handler.ts"),
          errors: [{ messageId }],
        })),
        {
          code: "import * as Effect from 'effect/Effect'; export const run = (w: Effect.Effect<void, Error>) => w.pipe(Effect.ignore());",
          filename: repoFile("apps/bot/src/pipe-call.ts"),
          errors: [{ messageId: "silentIgnore" }],
        },
        {
          code: "import * as Effect from 'effect/Effect'; export const run = (w: Effect.Effect<void, Error>) => w.pipe(Effect.asVoid, Effect.ignore, Effect.tap(() => Effect.void));",
          filename: repoFile("apps/bot/src/nested-pipe.ts"),
          errors: [{ messageId: "silentIgnore" }],
        },
        {
          code: "import { Effect, pipe } from 'effect'; export const run = (w: Effect.Effect<void, Error>) => pipe(w, Effect.ignore({ log: false }));",
          filename: repoFile("packages/core/src/fn-pipe.ts"),
          errors: [{ messageId: "silentIgnore" }],
        },
        {
          code: "import { catchAll, succeed, type Effect } from 'effect/Effect'; export const run = (w: Effect<string[], Error>) => w.pipe(catchAll(() => succeed<string[]>([])));",
          filename: repoFile("packages/core/src/named.ts"),
          errors: [{ messageId: "silentCatch" }],
        },
        {
          code: "import * as Effect from 'effect/Effect'; export const run = (w: Effect.Effect<void, Error>) => w.pipe(Effect['ignore']);",
          filename: repoFile("apps/bot/src/computed.ts"),
          errors: [{ messageId: "silentIgnore" }],
        },
        {
          code: "import * as Effect from 'effect/Effect'; export const run = (w: Effect.Effect<void, Error>) => w.pipe(Effect['catch'](() => Effect['void']));",
          filename: repoFile("apps/bot/src/computed-catch.ts"),
          errors: [{ messageId: "silentCatch" }],
        },
        {
          code: "import * as Effect from 'effect/Effect'; const swallow = () => Effect.succeed([] as readonly string[]); export const run = (w: Effect.Effect<readonly string[], Error>) => w.pipe(Effect.catch(swallow));",
          filename: repoFile("apps/bot/src/const-callback.ts"),
          errors: [{ messageId: "silentCatch" }],
        },
        {
          code: "import * as Effect from 'effect/Effect'; export const run = (w: Effect.Effect<void, Error>) => Effect.catchAllCause(w, function () { return (Effect.void as Effect.Effect<void>); });",
          filename: repoFile("apps/bot/src/fn-expr.ts"),
          errors: [{ messageId: "silentCatch" }],
        },
        {
          code: "import * as Effect from 'effect/Effect'; export const run = (w: Effect.Effect<void, Error>) => w.pipe(Effect.catch((err) => { void err; return Effect.void; }));",
          filename: repoFile("apps/bot/src/void-err-block.ts"),
          errors: [{ messageId: "silentCatch" }],
        },
        {
          code: "import * as Effect from 'effect/Effect'; export const run = (w: Effect.Effect<string[], Error>) => w.pipe(Effect.catch(() => { const empty = Effect.succeed([]); return empty; }));",
          filename: repoFile("apps/bot/src/block-const-return.ts"),
          errors: [{ messageId: "silentCatch" }],
        },
        {
          code: "import * as Effect from 'effect/Effect'; const empty = Effect.succeed(null); export const run = (w: Effect.Effect<string | null, Error>) => w.pipe(Effect.catch(() => empty));",
          filename: repoFile("apps/bot/src/outer-const-return.ts"),
          errors: [{ messageId: "silentCatch" }],
        },
        {
          code: "export async function load(w: unknown) { const Effect = await import // comment\n('effect/Effect'); return Effect.catchAllCause(w, () => Effect.void); }",
          filename: repoFile("apps/bot/src/dynamic-comment-recovery.ts"),
          errors: [{ messageId: "silentCatch" }],
        },
      ],
    },
  );
});

test("tiger-effect plugin enforces no-io-in-effect-promise via fixtures and edge cases", () => {
  tester.run(
    registerRule("tiger-effect/no-io-in-effect-promise"),
    getRule(effectRecoveryPlugin, "no-io-in-effect-promise"),
    {
      valid: [
        ...[
          "try-promise-fetch.good",
          "try-promise-json.good",
          "try-promise-kv.good",
          "try-promise-import.good",
          "crypto-digest.good",
          "pure-hash-helper.good",
          "in-memory-map-set.good",
          "headers-get.good",
          "shadowed-effect.good",
          "object-in-memory-collections.good",
          "returned-closure.good",
          "destructured-in-memory-collection.good",
        ].map((name) => ({
          code: readFixture("no-io-in-effect-promise", name),
          filename: repoFile("apps/bot/src/handler.ts"),
        })),
        {
          code: readFixture("no-io-in-effect-promise", "fetch-call.bad"),
          filename: repoFile("apps/bot/test/handler.test.ts"),
        },
        {
          code: readFixture("no-io-in-effect-promise", "fetch-call.bad"),
          filename: repoFile("apps/bot/src/handler.test.ts"),
        },
        {
          code: readFixture("no-io-in-effect-promise", "fetch-call.bad"),
          filename: repoFile("apps/bot/src/handler.spec.ts"),
        },
        {
          code: readFixture("no-io-in-effect-promise", "fetch-call.bad"),
          filename: repoFile("apps/bot/src/fixtures/handler.ts"),
        },
        {
          code: readFixture("no-io-in-effect-promise", "fetch-call.bad"),
          filename: repoFile("apps/bot/src/test-helpers.ts"),
        },
        {
          code: readFixture("no-io-in-effect-promise", "fetch-call.bad"),
          filename: repoFile("tools/scripts/run.ts"),
        },
        {
          code: "import * as Effect from 'effect/Effect'; export const run = (key: string) => Effect.promise(async () => { const store = new Map<string, number>(); store.delete(key); return store.get(key) ?? 0; });",
          filename: repoFile("apps/bot/src/memory-map.ts"),
        },
        {
          code: "import * as Effect from 'effect/Effect'; export const run = (store: ReadonlyMap<string, string>, key: string) => Effect.promise(async () => store.get(key));",
          filename: repoFile("apps/bot/src/typed-map.ts"),
        },
        {
          code: "import * as Effect from 'effect/Effect'; export const run = (url: URL) => Effect.promise(async () => url.searchParams.get('id'));",
          filename: repoFile("apps/bot/src/search-params.ts"),
        },
        {
          code: "import * as Effect from 'effect/Effect'; export const run = (c: { json(body: object): Response }) => Effect.promise(async () => c.json({ ok: true }));",
          filename: repoFile("apps/bot/src/response-builder.ts"),
        },
        {
          code: "import * as Effect from 'effect/Effect'; export const run = (state: { readonly store: Map<string, string>; readonly queue: Set<string>; readonly client: Headers }, key: string) => Effect.promise(async () => { state.queue.delete(key); return state.store.get(key) ?? state.client.get(key); });",
          filename: repoFile("apps/bot/src/typed-object-collections.ts"),
        },
        {
          code: "import * as Effect from 'effect/Effect'; export const run = (url: string) => Effect.promise(async () => { return () => fetch(url); });",
          filename: repoFile("apps/bot/src/returned-block-closure.ts"),
        },
        {
          code: "import * as Effect from 'effect/Effect'; export const run = (url: string) => Effect.promise(async () => ({ load: () => fetch(url) }));",
          filename: repoFile("apps/bot/src/returned-object-closure.ts"),
        },
        {
          code: "import * as Effect from 'effect/Effect'; export const run = (url: string) => Effect.promise(async () => { const load = () => fetch(url); return load; });",
          filename: repoFile("apps/bot/src/uninvoked-local-closure.ts"),
        },
        {
          code: "import * as Effect from 'effect/Effect'; export const run = (state: { readonly store: Map<string, string> }, key: string) => { const { store: localStore } = state; return Effect.promise(async () => localStore.get(key)); };",
          filename: repoFile("apps/bot/src/destructured-typed-map.ts"),
        },
      ],
      invalid: [
        ...[
          "fetch-call.bad",
          "response-json.bad",
          "response-text.bad",
          "response-bytes-chain.bad",
          "kv-get.bad",
          "r2-put.bad",
          "queue-send.bad",
          "dynamic-import.bad",
          "decompression-stream.bad",
          "transport-call.bad",
          "aliased-fetch.bad",
          "local-helper-call.bad",
          "destructured-global-fetch.bad",
          "then-direct-fetch.bad",
        ].map((name) => ({
          code: readFixture("no-io-in-effect-promise", name),
          filename: repoFile("apps/bot/src/handler.ts"),
          errors: [{ messageId: "ioInEffectPromise" }],
        })),
        {
          code: "import * as Effect from 'effect/Effect'; export const run = (response: Response) => Effect.promise(() => response.bytes());",
          filename: repoFile("packages/core/src/bytes.ts"),
          errors: [{ messageId: "ioInEffectPromise" }],
        },
        {
          code: "import * as Effect from 'effect/Effect'; export const run = (response: Response) => Effect.promise(() => response.blob());",
          filename: repoFile("packages/core/src/blob.ts"),
          errors: [{ messageId: "ioInEffectPromise" }],
        },
        {
          code: "import * as Effect from 'effect/Effect'; export const run = (response: Response) => Effect.promise(() => response.json().catch(() => null));",
          filename: repoFile("apps/bot/src/catch-json.ts"),
          errors: [{ messageId: "ioInEffectPromise" }],
        },
        {
          code: "import * as Effect from 'effect/Effect'; export const run = (r2: R2Bucket, key: string) => Effect.promise(() => r2.delete(key));",
          filename: repoFile("apps/bot/src/r2-delete.ts"),
          errors: [{ messageId: "ioInEffectPromise" }],
        },
        {
          code: "import * as Effect from 'effect/Effect'; export const run = (r2: R2Bucket) => Effect.promise(() => r2.list());",
          filename: repoFile("apps/bot/src/r2-list.ts"),
          errors: [{ messageId: "ioInEffectPromise" }],
        },
        {
          code: "import * as Effect from 'effect/Effect'; export const run = (r2: R2Bucket, key: string) => Effect.promise(() => r2.head(key));",
          filename: repoFile("apps/bot/src/r2-head.ts"),
          errors: [{ messageId: "ioInEffectPromise" }],
        },
        {
          code: "import * as Effect from 'effect/Effect'; export const run = (env: { readonly JOBS: { sendBatch(items: readonly object[]): Promise<void> } }) => Effect.promise(() => env.JOBS.sendBatch([]));",
          filename: repoFile("apps/bot/src/send-batch.ts"),
          errors: [{ messageId: "ioInEffectPromise" }],
        },
        {
          code: "import * as Effect from 'effect/Effect'; export const run = (env: { readonly STORAGE: { get(k: string): Promise<string | null> } }) => { const storeRef = env.STORAGE; return Effect.promise(() => storeRef.get('a')); };",
          filename: repoFile("apps/bot/src/aliased-env.ts"),
          errors: [{ messageId: "ioInEffectPromise" }],
        },
        {
          code: "import * as Effect from 'effect/Effect'; export const run = (stream: ReadableStream<Uint8Array>) => Effect.promise(async () => stream.pipeThrough(new CompressionStream('gzip')));",
          filename: repoFile("apps/bot/src/compress.ts"),
          errors: [{ messageId: "ioInEffectPromise" }],
        },
        {
          code: "import { promise } from 'effect/Effect'; const load = () => fetch('https://example.com'); export const run = () => promise(load);",
          filename: repoFile("apps/bot/src/const-loader.ts"),
          errors: [{ messageId: "ioInEffectPromise" }],
        },
        {
          code: "import * as Effect from 'effect/Effect'; export const run = (stub: { fetch(req: Request): Promise<Response> }, req: Request) => Effect.promise(() => stub.fetch(req));",
          filename: repoFile("apps/bot/src/stub-fetch.ts"),
          errors: [{ messageId: "ioInEffectPromise" }],
        },
        {
          code: "import * as Effect from 'effect/Effect'; const req = globalThis.fetch; export const run = (url: string) => Effect.promise(() => req(url));",
          filename: repoFile("apps/bot/src/aliased-global-fetch.ts"),
          errors: [{ messageId: "ioInEffectPromise" }],
        },
        {
          code: "import * as Effect from 'effect/Effect'; function loadJson(response: Response) { return response.json(); } export const run = (response: Response) => Effect.promise(() => loadJson(response));",
          filename: repoFile("apps/bot/src/function-decl-helper.ts"),
          errors: [{ messageId: "ioInEffectPromise" }],
        },
        {
          code: "import * as Effect from 'effect/Effect'; export const run = (urls: readonly string[]) => Effect.promise(() => Promise.all(urls.map(async (url) => fetch(url))));",
          filename: repoFile("apps/bot/src/map-fetch.ts"),
          errors: [{ messageId: "ioInEffectPromise" }],
        },
        {
          code: "import * as Effect from 'effect/Effect'; export const run = (url: string) => Effect.promise(() => (() => fetch(url))());",
          filename: repoFile("apps/bot/src/iife-fetch.ts"),
          errors: [{ messageId: "ioInEffectPromise" }],
        },
        {
          code: "import * as Effect from 'effect/Effect'; const request = fetch; export const run = (p: Promise<string>) => Effect.promise(() => p.then(request));",
          filename: repoFile("apps/bot/src/then-aliased-fetch.ts"),
          errors: [{ messageId: "ioInEffectPromise" }],
        },
        {
          code: "import * as Effect from 'effect/Effect'; export const run = (urls: readonly string[]) => Effect.promise(() => Promise.all(urls.map(fetch)));",
          filename: repoFile("apps/bot/src/map-direct-fetch.ts"),
          errors: [{ messageId: "ioInEffectPromise" }],
        },
      ],
    },
  );
});

test("tiger-schema plugin enforces no-untyped-json-parse via fixtures and edge cases", () => {
  tester.run(
    registerRule("tiger-schema/no-untyped-json-parse"),
    getRule(noZodPlugin, "no-untyped-json-parse"),
    {
      valid: [
        ...[
          "schema-decode-unknown.good",
          "schema-from-json-string.good",
          "unknown-variable.good",
          "as-unknown.good",
          "unknown-return.good",
          "shadowed-json.good",
        ].map((name) => ({
          code: readFixture("no-untyped-json-parse", name),
          filename: repoFile("apps/bot/src/parser.ts"),
        })),
        {
          code: readFixture("no-untyped-json-parse", "as-assertion.bad"),
          filename: repoFile("apps/bot/test/parser.test.ts"),
        },
        {
          code: readFixture("no-untyped-json-parse", "as-assertion.bad"),
          filename: repoFile("apps/bot/src/parser.test.ts"),
        },
        {
          code: readFixture("no-untyped-json-parse", "as-assertion.bad"),
          filename: repoFile("apps/bot/src/parser.spec.ts"),
        },
        {
          code: readFixture("no-untyped-json-parse", "as-assertion.bad"),
          filename: repoFile("apps/bot/src/fixtures/parser.ts"),
        },
        {
          code: readFixture("no-untyped-json-parse", "as-assertion.bad"),
          filename: repoFile("tools/scripts/parser.ts"),
        },
        {
          code: "export async function parseAsync(raw: string): Promise<unknown> { return JSON.parse(raw); }",
          filename: repoFile("packages/core/src/parser.ts"),
        },
        {
          code: "export function parseViaIife(raw: string, decode: (v: unknown) => number) { return decode((() => { try { return JSON.parse(raw); } catch { return null; } })()); }",
          filename: repoFile("apps/bot/src/iife.ts"),
        },
        {
          code: "export function assignUnknown(raw: string): unknown { let parsed: unknown; parsed = JSON.parse(raw); return parsed; }",
          filename: repoFile("apps/bot/src/assign-unknown.ts"),
        },
        {
          code: "export function fallbackUnknown(raw: string): unknown { const value: unknown = JSON.parse(raw) ?? null; return value; }",
          filename: repoFile("apps/bot/src/fallback-unknown.ts"),
        },
        {
          code: "export function paramUnknown(raw: string, value: unknown): unknown { value ??= JSON.parse(raw); return value; }",
          filename: repoFile("apps/bot/src/param-unknown.ts"),
        },
        {
          code: "function acceptUnknown(value: unknown) { return value; } export const read = (raw: string) => acceptUnknown(JSON.parse(raw));",
          filename: repoFile("apps/bot/src/accept-unknown.ts"),
        },
        {
          code: "class Store { private write<T>(key: string, value: T): void { void key; void value; } save(raw: string) { this.write('k', JSON.parse(raw)); } } export { Store };",
          filename: repoFile("apps/bot/src/write-generic.ts"),
        },
        {
          code: "export const read = (raw: string, parseStored: (v: unknown) => number) => parseStored(JSON.parse(raw));",
          filename: repoFile("apps/bot/src/parse-stored.ts"),
        },
        {
          code: "export const read = (raw: string, schema: { parse: (v: unknown) => number }) => schema.parse(JSON.parse(raw));",
          filename: repoFile("apps/bot/src/schema-parse.ts"),
        },
        {
          code: 'import * as Schema from "effect/Schema"; const decodeSnap = (v: Schema.Json) => v; export const read = (raw: string) => decodeSnap(JSON.parse(raw));',
          filename: repoFile("apps/bot/src/schema-json-local.ts"),
        },
        {
          code: "export const read = (raw: string, holder: { v: unknown }) => { holder.v = JSON.parse(raw) as unknown; };",
          filename: repoFile("apps/bot/src/member-assign-unknown.ts"),
        },
        {
          code: "export async function read(raw: string): Promise<unknown> { return await JSON.parse(raw); }",
          filename: repoFile("apps/bot/src/await-return-unknown.ts"),
        },
        {
          code: "export function read(raw: string) { const box = { data: JSON.parse(raw) as unknown }; return box; }",
          filename: repoFile("apps/bot/src/unannotated-box-unknown.ts"),
        },
        {
          code: "export function read(raw: string, cfg: unknown = JSON.parse(raw)) { return cfg; }",
          filename: repoFile("apps/bot/src/default-param-unknown.ts"),
        },
        {
          code: "export function read(raw: string, bag: { cfg?: unknown }) { const { cfg = JSON.parse(raw) as unknown } = bag; return cfg; }",
          filename: repoFile("apps/bot/src/destructure-default-unknown.ts"),
        },
        {
          code: 'export class Box { readonly cfg: unknown = JSON.parse("{}"); }',
          filename: repoFile("apps/bot/src/class-field-unknown.ts"),
        },
        {
          code: 'export class Box { readonly cfg = JSON.parse("{}") as unknown; }',
          filename: repoFile("apps/bot/src/class-field-as-unknown.ts"),
        },
        {
          code: "export function read(raw: string) { let id: unknown; ({ id } = JSON.parse(raw)); return id; }",
          filename: repoFile("apps/bot/src/object-destructure-assign-unknown.ts"),
        },
        {
          code: "export function read(raw: string) { let id: unknown; [id] = JSON.parse(raw); return id; }",
          filename: repoFile("apps/bot/src/array-destructure-assign-unknown.ts"),
        },
        {
          code: "export function read(raw: string, bag: { id?: unknown }) { let id: unknown; ({ id = JSON.parse(raw) } = bag); return id; }",
          filename: repoFile("apps/bot/src/destructure-assign-default-unknown.ts"),
        },
        {
          code: 'export class Box { accessor value: unknown = JSON.parse("{}"); }',
          filename: repoFile("apps/bot/src/accessor-property-unknown.ts"),
        },
      ],
      invalid: [
        {
          code: readFixture("no-untyped-json-parse", "as-assertion.bad"),
          filename: repoFile("apps/bot/src/parser.ts"),
          errors: [{ messageId: "typeAssertion" }],
        },
        {
          code: readFixture("no-untyped-json-parse", "as-any.bad"),
          filename: repoFile("apps/bot/src/parser.ts"),
          errors: [{ messageId: "typeAssertion" }],
        },
        {
          code: readFixture("no-untyped-json-parse", "angle-bracket-assertion.bad"),
          filename: repoFile("apps/bot/src/parser.ts"),
          errors: [{ messageId: "typeAssertion" }],
        },
        {
          code: readFixture("no-untyped-json-parse", "typed-const.bad"),
          filename: repoFile("apps/bot/src/parser.ts"),
          errors: [{ messageId: "typedVariable" }],
        },
        {
          code: readFixture("no-untyped-json-parse", "typed-let-assignment.bad"),
          filename: repoFile("apps/bot/src/parser.ts"),
          errors: [{ messageId: "typedVariable" }],
        },
        {
          code: readFixture("no-untyped-json-parse", "typed-return.bad"),
          filename: repoFile("apps/bot/src/parser.ts"),
          errors: [{ messageId: "typedReturn" }],
        },
        {
          code: readFixture("no-untyped-json-parse", "typed-arrow-return.bad"),
          filename: repoFile("apps/bot/src/parser.ts"),
          errors: [{ messageId: "typedReturn" }],
        },
        {
          code: readFixture("no-untyped-json-parse", "aliased-parse.bad"),
          filename: repoFile("apps/bot/src/parser.ts"),
          errors: [{ messageId: "typeAssertion" }],
        },
        {
          code: readFixture("no-untyped-json-parse", "logical-fallback.bad"),
          filename: repoFile("apps/bot/src/parser.ts"),
          errors: [{ messageId: "typedVariable" }],
        },
        {
          code: readFixture("no-untyped-json-parse", "satisfies-unknown-typed.bad"),
          filename: repoFile("apps/bot/src/parser.ts"),
          errors: [{ messageId: "typedVariable" }],
        },
        {
          code: readFixture("no-untyped-json-parse", "chained-as-unknown.bad"),
          filename: repoFile("apps/bot/src/parser.ts"),
          errors: [{ messageId: "typeAssertion" }],
        },
        {
          code: readFixture("no-untyped-json-parse", "aliased-json-object.bad"),
          filename: repoFile("apps/bot/src/parser.ts"),
          errors: [{ messageId: "typedVariable" }],
        },
        {
          code: readFixture("no-untyped-json-parse", "logical-assignment.bad"),
          filename: repoFile("apps/bot/src/parser.ts"),
          errors: [{ messageId: "typedVariable" }],
        },
        {
          code: readFixture("no-untyped-json-parse", "typed-param-assignment.bad"),
          filename: repoFile("apps/bot/src/parser.ts"),
          errors: [{ messageId: "typedVariable" }],
        },
        {
          code: "interface Foo { id: string } export const read = (raw: string, init: Foo | null) => { let v: Foo | null = init; v ||= JSON.parse(raw); return v; };",
          filename: repoFile("apps/bot/src/logical-or-assign.ts"),
          errors: [{ messageId: "typedVariable" }],
        },
        {
          code: "interface Foo { id: string } export const read = (raw: string, init: Foo | null) => { let v: Foo | null = init; v &&= JSON.parse(raw); return v; };",
          filename: repoFile("apps/bot/src/logical-and-assign.ts"),
          errors: [{ messageId: "typedVariable" }],
        },
        {
          code: "interface Foo { id: string } export const read = (raw: string, fb: Foo) => { const v: Foo = JSON.parse(raw) || fb; return v; };",
          filename: repoFile("apps/bot/src/logical-or.ts"),
          errors: [{ messageId: "typedVariable" }],
        },
        {
          code: "interface Foo { id: string } export const read = (raw: string, fb: Foo): Foo => JSON.parse(raw) ?? fb;",
          filename: repoFile("apps/bot/src/logical-return.ts"),
          errors: [{ messageId: "typedReturn" }],
        },
        {
          code: "interface Foo { id: string } export const read = (raw: string): Foo => JSON.parse(raw) satisfies unknown;",
          filename: repoFile("apps/bot/src/satisfies-unknown-return.ts"),
          errors: [{ messageId: "typedReturn" }],
        },
        {
          code: "const J = globalThis.JSON; export const read = (raw: string) => J.parse(raw) as { id: string };",
          filename: repoFile("apps/bot/src/aliased-global-json.ts"),
          errors: [{ messageId: "typeAssertion" }],
        },
        {
          code: "export const read = (raw: string) => JSON['parse'](raw) as { id: string };",
          filename: repoFile("packages/core/src/computed.ts"),
          errors: [{ messageId: "typeAssertion" }],
        },
        {
          code: "export const read = (raw: string) => (globalThis.JSON.parse(raw)) satisfies { id: string };",
          filename: repoFile("packages/core/src/satisfies.ts"),
          errors: [{ messageId: "typeAssertion" }],
        },
        {
          code: "export const read = (raw: string) => { const { id }: { id: string } = JSON.parse(raw); return id; };",
          filename: repoFile("apps/bot/src/destructure.ts"),
          errors: [{ messageId: "typedVariable" }],
        },
        {
          code: "export async function parseAsync(raw: string): Promise<{ id: string }> { return JSON.parse(raw); }",
          filename: repoFile("packages/core/src/async-return.ts"),
          errors: [{ messageId: "typedReturn" }],
        },
        {
          code: "const { parse } = JSON; export const read = (raw: string): { id: string } => parse(raw);",
          filename: repoFile("apps/bot/src/destructured-parse.ts"),
          errors: [{ messageId: "typedReturn" }],
        },
        {
          code: "interface Payload { id: string } export function read(rawText: string): Payload { const parsed = JSON.parse(rawText); return parsed; }",
          filename: repoFile("apps/bot/src/unannotated-return.ts"),
          errors: [{ messageId: "typedVariable" }, { messageId: "typedReturn" }],
        },
        {
          code: "interface Payload { id: string } declare function acceptPayload(p: Payload): void; export function read(rawText: string) { acceptPayload(JSON.parse(rawText)); }",
          filename: repoFile("apps/bot/src/call-arg.ts"),
          errors: [{ messageId: "untypedCallArg" }],
        },
        {
          code: "interface Box { item: { id: string } } export function read(rawText: string) { const box: Box = { item: JSON.parse(rawText) }; return box; }",
          filename: repoFile("apps/bot/src/object-prop.ts"),
          errors: [{ messageId: "typedVariable" }],
        },
        {
          code: "interface Item { id: string } export function read(rawText: string) { const items: Item[] = [JSON.parse(rawText)]; return items; }",
          filename: repoFile("apps/bot/src/array-elem.ts"),
          errors: [{ messageId: "typedVariable" }],
        },
        {
          code: "interface Box { item: { id: string } } export function read(rawText: string): Box { return { item: JSON.parse(rawText) }; }",
          filename: repoFile("apps/bot/src/object-return.ts"),
          errors: [{ messageId: "typedReturn" }],
        },
        {
          code: "interface Payload { id: string } declare function acceptPayload(p: Payload): void; export function read(rawText: string) { const parsed = JSON.parse(rawText); acceptPayload(parsed); }",
          filename: repoFile("apps/bot/src/binding-call-arg.ts"),
          errors: [{ messageId: "typedVariable" }, { messageId: "untypedCallArg" }],
        },
        {
          code: "function parseFoo(v: string): string { return v; } export const read = (raw: string): string => parseFoo(JSON.parse(raw));",
          filename: repoFile("apps/bot/src/spoof-parse-fn.ts"),
          errors: [{ messageId: "untypedCallArg" }],
        },
        {
          code: "const decodeFoo = (v: { id: string }) => v.id; export const read = (raw: string) => decodeFoo(JSON.parse(raw));",
          filename: repoFile("apps/bot/src/spoof-decode-arrow.ts"),
          errors: [{ messageId: "untypedCallArg" }],
        },
        {
          code: "export const read = (raw: string, parseFoo: (v: string) => string) => parseFoo(JSON.parse(raw));",
          filename: repoFile("apps/bot/src/spoof-parse-param.ts"),
          errors: [{ messageId: "untypedCallArg" }],
        },
        {
          code: "declare function submit(input: { id: string }): void; export const read = (raw: string) => submit({ id: JSON.parse(raw) });",
          filename: repoFile("apps/bot/src/call-arg-object.ts"),
          errors: [{ messageId: "untypedCallArg" }],
        },
        {
          code: "declare function submit(input: string[]): void; export const read = (raw: string) => submit([JSON.parse(raw)]);",
          filename: repoFile("apps/bot/src/call-arg-array.ts"),
          errors: [{ messageId: "untypedCallArg" }],
        },
        {
          code: 'import * as Option from "effect/Option"; interface Box { id: string } export const read = (raw: string): Option.Option<Box> => Option.some({ id: JSON.parse(raw) });',
          filename: repoFile("apps/bot/src/option-some-typed.ts"),
          errors: [{ messageId: "typedReturn" }],
        },
        {
          code: "export function read(raw: string) { const box = { data: JSON.parse(raw) }; return box; }",
          filename: repoFile("apps/bot/src/unannotated-object-container.ts"),
          errors: [{ messageId: "typedVariable" }],
        },
        {
          code: "export function read(raw: string) { const items = [JSON.parse(raw)]; return items; }",
          filename: repoFile("apps/bot/src/unannotated-array-container.ts"),
          errors: [{ messageId: "typedVariable" }],
        },
        {
          code: "declare function submit(...args: string[]): void; export const read = (raw: string) => submit(...JSON.parse(raw));",
          filename: repoFile("apps/bot/src/spread-call-arg.ts"),
          errors: [{ messageId: "untypedCallArg" }],
        },
        {
          code: "declare function submit(...args: string[]): void; export const read = (raw: string) => submit(...[JSON.parse(raw)]);",
          filename: repoFile("apps/bot/src/spread-array-call-arg.ts"),
          errors: [{ messageId: "untypedCallArg" }],
        },
        {
          code: "declare class Holder { constructor(v: { id: string }); } export const read = (raw: string) => new Holder(JSON.parse(raw));",
          filename: repoFile("apps/bot/src/new-expr-arg.ts"),
          errors: [{ messageId: "untypedCallArg" }],
        },
        {
          code: "declare class Holder { constructor(...v: string[]); } export const read = (raw: string) => new Holder(...JSON.parse(raw));",
          filename: repoFile("apps/bot/src/new-expr-spread-arg.ts"),
          errors: [{ messageId: "untypedCallArg" }],
        },
        {
          code: "export const read = (raw: string, holder: { v: { id: string } }) => { holder.v = JSON.parse(raw); };",
          filename: repoFile("apps/bot/src/member-assign-parse.ts"),
          errors: [{ messageId: "typedVariable" }],
        },
        {
          code: "export async function read(raw: string) { const parsed = await JSON.parse(raw); return parsed; }",
          filename: repoFile("apps/bot/src/await-parse-var.ts"),
          errors: [{ messageId: "typedVariable" }],
        },
        {
          code: "export async function read(raw: string): Promise<{ id: string }> { return await JSON.parse(raw); }",
          filename: repoFile("apps/bot/src/await-parse-return.ts"),
          errors: [{ messageId: "typedReturn" }],
        },
        {
          code: "export function read(raw: string) { const id: string = JSON.parse(raw).id; return id; }",
          filename: repoFile("apps/bot/src/member-projection.ts"),
          errors: [{ messageId: "typedVariable" }],
        },
        {
          code: 'export function read(raw: string) { const id: string = JSON.parse(raw)["id"]; return id; }',
          filename: repoFile("apps/bot/src/index-projection.ts"),
          errors: [{ messageId: "typedVariable" }],
        },
        {
          code: "export function read(raw: string) { const id: string | undefined = JSON.parse(raw)?.id; return id; }",
          filename: repoFile("apps/bot/src/optional-member-projection.ts"),
          errors: [{ messageId: "typedVariable" }],
        },
        {
          code: 'export function read(raw: string) { let id: string = ""; ({ id } = JSON.parse(raw)); return id; }',
          filename: repoFile("apps/bot/src/object-destructure-assign.ts"),
          errors: [{ messageId: "typedVariable" }],
        },
        {
          code: "export function read(raw: string) { let n: number = 0; [n] = JSON.parse(raw); return n; }",
          filename: repoFile("apps/bot/src/array-destructure-assign.ts"),
          errors: [{ messageId: "typedVariable" }],
        },
        {
          code: "export function read(raw: string, cfg: { id: string } = JSON.parse(raw)) { return cfg; }",
          filename: repoFile("apps/bot/src/param-default-parse.ts"),
          errors: [{ messageId: "typedVariable" }],
        },
        {
          code: "export function read(raw: string, bag: { cfg?: { id: string } }) { const { cfg = JSON.parse(raw) } = bag; return cfg; }",
          filename: repoFile("apps/bot/src/destructure-default-parse.ts"),
          errors: [{ messageId: "typedVariable" }],
        },
        {
          code: 'export class Box { readonly cfg: { id: string } = JSON.parse("{}"); }',
          filename: repoFile("apps/bot/src/class-field-parse.ts"),
          errors: [{ messageId: "typedVariable" }],
        },
        {
          code: "export function read(raw: string) { const x: string = JSON.parse(raw).pop().id; return x; }",
          filename: repoFile("apps/bot/src/chained-call-projection.ts"),
          errors: [{ messageId: "typedVariable" }],
        },
        {
          code: "export function read(raw: string) { return JSON.parse(raw).slice()[0] as string; }",
          filename: repoFile("apps/bot/src/chained-call-assert.ts"),
          errors: [{ messageId: "typeAssertion" }],
        },
        {
          code: 'export function read(raw: string, bag: { id?: string }) { let id: string = ""; ({ id = JSON.parse(raw) } = bag); return id; }',
          filename: repoFile("apps/bot/src/destructure-assign-default-typed.ts"),
          errors: [{ messageId: "typedVariable" }],
        },
        {
          code: 'export class Box { accessor value: number = JSON.parse("{}"); }',
          filename: repoFile("apps/bot/src/accessor-property-parse.ts"),
          errors: [{ messageId: "typedVariable" }],
        },
      ],
    },
  );
});

test("every configured Tiger rule has a RuleTester test", () => {
  const actual = [...testedRules].toSorted((left, right) => left.localeCompare(right));
  assert.deepEqual(actual, [...tigerAllRules]);
});

interface FixtureTargetSpec {
  readonly dir: string;
  readonly stagePath: (stem: string) => string;
}

const tigerRuleFixtureTargets = {
  "effect-tests/no-manual-effect-runtime-in-tests": {
    dir: "no-manual-effect-runtime-in-tests",
    stagePath: (stem) => `apps/bot/test/case-manual-runtime-${stem}.test.ts`,
  },
  "no-comments/directive-reason": {
    dir: "directive-reason",
    stagePath: (stem) => `apps/bot/src/case-directive-reason-${stem}.ts`,
  },
  "no-comments/no-comments": {
    dir: "no-comments",
    stagePath: (stem) => `apps/bot/src/case-no-comments-${stem}.ts`,
  },
  "tiger-boundaries/no-browser-globals-on-server": {
    dir: "no-browser-globals-on-server",
    stagePath: (stem) => `apps/bot/src/case-browser-globals-${stem}.ts`,
  },
  "tiger-boundaries/no-browser-server-imports": {
    dir: "no-browser-server-imports",
    stagePath: (stem) => `apps/site/src/scripts/case-browser-server-${stem}.ts`,
  },
  "tiger-boundaries/no-core-adapters": {
    dir: "no-core-adapters",
    stagePath: (stem) => `packages/core/src/case-core-adapters-${stem}.ts`,
  },
  "tiger-boundaries/no-cross-layer-imports": {
    dir: "no-cross-layer-imports",
    stagePath: (stem) => `apps/bot/src/case-cross-layer-${stem}.ts`,
  },
  "tiger-boundaries/no-devtools-in-production": {
    dir: "no-devtools-in-production",
    stagePath: (stem) => `apps/bot/src/case-devtools-${stem}.ts`,
  },
  "tiger-boundaries/no-feature-transport": {
    dir: "no-feature-transport",
    stagePath: (stem) => `apps/site/src/scripts/case-feature-transport-${stem}.ts`,
  },
  "tiger-boundaries/no-hand-rolled-surface": {
    dir: "no-hand-rolled-surface",
    stagePath: (stem) => `apps/bot/src/case-hand-rolled-surface-${stem}.ts`,
  },
  "tiger-d1/no-d1-outside-store": {
    dir: "no-d1-outside-store",
    stagePath: (stem) => `apps/bot/src/case-d1-outside-store-${stem}.ts`,
  },
  "tiger-debt/debt-ledger": {
    dir: "debt-ledger",
    stagePath: (stem) => `apps/bot/src/case-debt-ledger-${stem}.ts`,
  },
  "tiger-discord/no-direct-rest": {
    dir: "no-direct-rest",
    stagePath: (stem) => `apps/bot/src/case-direct-rest-${stem}.ts`,
  },
  "tiger-discord/no-origin-literal": {
    dir: "no-origin-literal",
    stagePath: (stem) => `apps/bot/src/case-origin-literal-${stem}.ts`,
  },
  "tiger-effect/no-io-in-effect-promise": {
    dir: "no-io-in-effect-promise",
    stagePath: (stem) => `apps/bot/src/case-io-effect-promise-${stem}.ts`,
  },
  "tiger-effect/no-silent-effect-recovery": {
    dir: "no-silent-effect-recovery",
    stagePath: (stem) => `apps/bot/src/case-silent-recovery-${stem}.ts`,
  },
  "tiger-lifecycle/fsm-only": {
    dir: "fsm-only",
    stagePath: (stem) => `packages/core/src/lifecycle/case-fsm-only-${stem}.ts`,
  },
  "tiger-lifecycle/ledger-writes": {
    dir: "ledger-writes",
    stagePath: (stem) => `apps/bot/src/case-ledger-writes-${stem}.ts`,
  },
  "tiger-lifecycle/marker-scan": {
    dir: "marker-scan",
    stagePath: (stem) => `apps/bot/src/case-marker-scan-${stem}.ts`,
  },
  "tiger-lifecycle/no-raw-state": {
    dir: "no-raw-state",
    stagePath: () => "apps/bot/src/stores/jobs-store.ts",
  },
  "tiger-lifecycle/single-writer": {
    dir: "single-writer",
    stagePath: (stem) => `apps/bot/src/stores/case-single-writer-${stem}.ts`,
  },
  "tiger-local/no-switch": {
    dir: "no-switch",
    stagePath: (stem) => `packages/core/src/case-no-switch-${stem}.ts`,
  },
  "tiger-node/file-url-path": {
    dir: "file-url-path",
    stagePath: (stem) => `apps/bot/src/case-file-url-path-${stem}.ts`,
  },
  "tiger-node/no-inline-shell": {
    dir: "no-inline-shell",
    stagePath: (stem) => `apps/bot/src/case-no-inline-shell-${stem}.ts`,
  },
  "tiger-node/temp-dir-cleanup": {
    dir: "temp-dir-cleanup",
    stagePath: (stem) => `apps/bot/test/case-temp-dir-cleanup-${stem}.test.ts`,
  },
  "tiger-output/no-foreign-error-output": {
    dir: "no-foreign-error-output",
    stagePath: (stem) => `apps/bot/src/case-foreign-error-${stem}.ts`,
  },
  "tiger-patterns/acquire-release-constructs-in-acquire-body": {
    dir: "acquire-release-constructs-in-acquire-body",
    stagePath: (stem) => `apps/bot/src/case-acquire-release-${stem}.ts`,
  },
  "tiger-patterns/contract-binding-matches-name": {
    dir: "contract-binding-matches-name",
    stagePath: (stem) => `apps/bot/src/capabilities/case-contract-binding-${stem}.ts`,
  },
  "tiger-patterns/effect-try-needs-catch": {
    dir: "effect-try-needs-catch",
    stagePath: (stem) => `apps/bot/src/case-effect-try-${stem}.ts`,
  },
  "tiger-patterns/effect-ui-view-boundaries": {
    dir: "effect-ui-view-boundaries",
    stagePath: (stem) => `apps/site/src/scripts/case-ui-view-${stem}.ts`,
  },
  "tiger-patterns/flag-removal-date": {
    dir: "flag-removal-date",
    stagePath: (stem) => `apps/bot/src/case-flag-removal-${stem}.ts`,
  },
  "tiger-patterns/hoist-schema-compile": {
    dir: "hoist-schema-compile",
    stagePath: (stem) => `apps/bot/src/case-hoist-schema-${stem}.ts`,
  },
  "tiger-patterns/no-hand-rolled-hex": {
    dir: "no-hand-rolled-hex",
    stagePath: (stem) => `apps/bot/src/case-hand-rolled-hex-${stem}.ts`,
  },
  "tiger-patterns/no-module-level-mutable-state": {
    dir: "no-module-level-mutable-state",
    stagePath: (stem) => `apps/bot/src/case-module-state-${stem}.ts`,
  },
  "tiger-patterns/no-shared-pending-cache": {
    dir: "no-shared-pending-cache",
    stagePath: (stem) => `apps/bot/src/case-shared-pending-cache-${stem}.ts`,
  },
  "tiger-patterns/no-sleep-in-loop": {
    dir: "no-sleep-in-loop",
    stagePath: (stem) => `apps/bot/src/case-sleep-in-loop-${stem}.ts`,
  },
  "tiger-patterns/retain-needs-stage-policy": {
    dir: "retain-needs-stage-policy",
    stagePath: () => "apps/bot/alchemy.run.ts",
  },
  "tiger-patterns/shared-waiters": {
    dir: "shared-waiters",
    stagePath: (stem) => `apps/bot/src/case-shared-waiters-${stem}.ts`,
  },
  "tiger-patterns/tagged-error-no-message-only": {
    dir: "tagged-error-no-message-only",
    stagePath: (stem) => `apps/bot/src/case-tagged-error-${stem}.ts`,
  },
  "tiger-patterns/watch-effect-actors": {
    dir: "watch-effect-actors",
    stagePath: (stem) => `apps/bot/src/case-watch-actors-${stem}.ts`,
  },
  "tiger-runtime/no-core-import": {
    dir: "no-core-import",
    stagePath: (stem) => `apps/bot/src/case-no-core-import-${stem}.ts`,
  },
  "tiger-runtime/no-promise-entry": {
    dir: "no-promise-entry",
    stagePath: (stem) => `apps/bot/src/domain/case-no-promise-entry-${stem}.ts`,
  },
  "tiger-runtime/no-reexport": {
    dir: "no-reexport",
    stagePath: (stem) => `apps/bot/src/domain/case-no-reexport-${stem}.ts`,
  },
  "tiger-schema/no-untyped-json-parse": {
    dir: "no-untyped-json-parse",
    stagePath: (stem) => `packages/core/src/case-untyped-json-parse-${stem}.ts`,
  },
  "tiger-schema/no-zod": {
    dir: "no-zod",
    stagePath: (stem) => `packages/core/src/case-no-zod-${stem}.ts`,
  },
  "tiger-tests/exact-outcome": {
    dir: "exact-outcome",
    stagePath: (stem) => `apps/bot/test/case-exact-outcome-${stem}.test.ts`,
  },
  "tiger-types/no-wide-boundary-type": {
    dir: "no-wide-boundary-type",
    stagePath: (stem) => `apps/bot/src/case-wide-boundary-${stem}.ts`,
  },
} as const satisfies Readonly<Record<string, FixtureTargetSpec>>;

const fixtureTargetsByRule = new Map<string, FixtureTargetSpec>(Object.entries(tigerRuleFixtureTargets));

interface RuleFixtureEntry {
  readonly rule: string;
  readonly dir: string;
  readonly badFiles: readonly string[];
  readonly goodFiles: readonly string[];
}

function collectFixtureInventory(fixturesRoot: string): readonly RuleFixtureEntry[] {
  const configuredTargets = Object.keys(tigerRuleFixtureTargets).toSorted((left, right) => left.localeCompare(right));
  assert.deepEqual(configuredTargets, [...tigerAllRules], "Fixture target map must cover every rule in tigerAllRules");

  const entries: RuleFixtureEntry[] = [];

  for (const rule of tigerAllRules) {
    const target = fixtureTargetsByRule.get(rule);
    assert.ok(target !== undefined, `Missing fixture target mapping for ${rule}`);

    const ruleDir = path.join(fixturesRoot, target.dir);
    assert.ok(existsSync(ruleDir), `Missing fixture directory for ${rule}: ${ruleDir}`);

    const files = readdirSync(ruleDir).toSorted((left, right) => left.localeCompare(right));
    const badFiles = files.filter((file) => file.endsWith(".bad"));
    const goodFiles = files.filter((file) => file.endsWith(".good"));

    assert.ok(badFiles.length > 0, `Rule ${rule} must have at least one .bad fixture in ${target.dir}`);
    assert.ok(goodFiles.length > 0, `Rule ${rule} must have at least one .good passing twin in ${target.dir}`);

    for (const goodFile of goodFiles) {
      assertSubstantiveGoodFixture(
        `${target.dir}/${goodFile}`,
        readFileSync(path.join(ruleDir, goodFile), "utf8"),
      );
    }

    entries.push({ rule, dir: target.dir, badFiles, goodFiles });
  }

  return entries;
}

const OxlintJsonReportSchema = Schema.fromJsonString(
  Schema.Struct({
    diagnostics: Schema.Array(
      Schema.Struct({
        code: Schema.optionalKey(Schema.NullOr(Schema.String)),
        filename: Schema.String,
      }),
    ),
  }),
);

const decodeOxlintJsonReport = Schema.decodeUnknownOption(OxlintJsonReportSchema);

const emptyGoodBoilerplatePattern = /^(?:export\s+)?\{\s*\}\s*;?$/u;

function assertSubstantiveGoodFixture(fixturePath: string, content: string): void {
  const trimmed = content.trim();
  assert.ok(trimmed.length > 0, `Passing fixture ${fixturePath} must not be empty`);
  assert.equal(
    emptyGoodBoilerplatePattern.test(trimmed),
    false,
    `Passing fixture ${fixturePath} must not be empty boilerplate`,
  );
}

interface StagedFixtureCase {
  readonly rule: string;
  readonly fixtureFile: string;
  readonly stagedPath: string;
  readonly content: string;
}

function partitionCollisionFreeBatches(cases: readonly StagedFixtureCase[]): readonly (readonly StagedFixtureCase[])[] {
  const batches: StagedFixtureCase[][] = [];
  const usedPaths: Set<string>[] = [];

  for (const item of cases) {
    let placed = false;

    for (let index = 0; index < batches.length; index += 1) {
      const seen = usedPaths[index];

      if (seen !== undefined && !seen.has(item.stagedPath)) {
        seen.add(item.stagedPath);
        batches[index]?.push(item);
        placed = true;
        break;
      }
    }

    if (!placed) {
      batches.push([item]);
      usedPaths.push(new Set([item.stagedPath]));
    }
  }

  return batches;
}

function runOxlintBatch(cases: readonly StagedFixtureCase[]): ReadonlyMap<string, ReadonlySet<string>> {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "tiger-rule-proofs-"));

  try {
    const sourceTigerDir = path.join(repoRoot, "tools/oxlint/tiger");
    const stagedTigerDir = path.join(tempRoot, "tools/oxlint/tiger");
    mkdirSync(stagedTigerDir, { recursive: true });
    symlinkSync(path.join(repoRoot, "node_modules"), path.join(tempRoot, "node_modules"));

    for (const file of readdirSync(sourceTigerDir)) {
      if (file.endsWith(".ts") && !file.endsWith(".test.ts")) {
        copyFileSync(path.join(sourceTigerDir, file), path.join(stagedTigerDir, file));
      }
    }

    const configPath = path.join(tempRoot, "oxlint.config.ts");

    writeFileSync(
      configPath,
      [
        `export default {`,
        `  jsPlugins: ${JSON.stringify(
          tigerJsPlugins.map((plugin) => ({
            name: plugin.name,
            specifier: `./tools/oxlint/tiger/${plugin.specifier.split("/").at(-1) ?? ""}`,
          })),
        )},`,
        `  rules: ${JSON.stringify(tigerGlobalRules)},`,
        `  overrides: ${JSON.stringify(tigerScopeOverrides())},`,
        `};`,
        "",
      ].join("\n"),
    );

    const targets: string[] = [];

    for (const item of cases) {
      const fullTarget = path.join(tempRoot, item.stagedPath);
      mkdirSync(path.dirname(fullTarget), { recursive: true });
      writeFileSync(fullTarget, item.content);
      targets.push(item.stagedPath);
    }

    const oxlintBin = path.join(repoRoot, "node_modules/.bin/oxlint");

    const result = spawnSync(
      oxlintBin,
      ["--disable-nested-config", "--config", configPath, "--format", "json", ...targets],
      { cwd: tempRoot, encoding: "utf8" },
    );

    assert.equal(result.error, undefined, `oxlint execution failed: ${String(result.error)}`);

    const decoded = decodeOxlintJsonReport(result.stdout);
    assert.ok(Option.isSome(decoded), `Failed to parse oxlint JSON output: ${result.stderr}`);

    const rulesByFile = new Map<string, Set<string>>();

    for (const diag of decoded.value.diagnostics) {
      if (diag.code === undefined || diag.code === null) {
        continue;
      }

      const normalizedFile = normalizeRepoFile(tempRoot, diag.filename);
      const existing = rulesByFile.get(normalizedFile) ?? new Set<string>();
      existing.add(normalizeRuleCode(diag.code));
      rulesByFile.set(normalizedFile, existing);
    }

    return rulesByFile;
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

test("every configured Tiger rule has .bad and .good fixtures proved by oxlint", () => {
  const fixturesRoot = path.join(import.meta.dirname, "fixtures");
  const inventory = collectFixtureInventory(fixturesRoot);

  assert.equal(inventory.length, tigerAllRules.length);

  const badCases: StagedFixtureCase[] = [];
  const goodCases: StagedFixtureCase[] = [];

  for (const entry of inventory) {
    const target = fixtureTargetsByRule.get(entry.rule);
    assert.ok(target !== undefined, `Missing target for ${entry.rule}`);

    for (const file of entry.badFiles) {
      const stem = file.slice(0, -".bad".length);
      badCases.push({
        rule: entry.rule,
        fixtureFile: `${entry.dir}/${file}`,
        stagedPath: target.stagePath(stem),
        content: readFixture(entry.dir, file),
      });
    }

    for (const file of entry.goodFiles) {
      const stem = file.slice(0, -".good".length);
      goodCases.push({
        rule: entry.rule,
        fixtureFile: `${entry.dir}/${file}`,
        stagedPath: target.stagePath(stem),
        content: readFixture(entry.dir, file),
      });
    }
  }

  for (const batch of partitionCollisionFreeBatches(badCases)) {
    const badDiagnostics = runOxlintBatch(batch);

    for (const item of batch) {
      const reported = badDiagnostics.get(item.stagedPath) ?? new Set<string>();
      assert.ok(
        reported.has(item.rule),
        `Expected .bad fixture ${item.fixtureFile} (staged at ${item.stagedPath}) to trigger ${item.rule}, got [${[...reported].join(", ")}]`,
      );
    }
  }

  for (const batch of partitionCollisionFreeBatches(goodCases)) {
    const goodDiagnostics = runOxlintBatch(batch);

    for (const item of batch) {
      const reported = goodDiagnostics.get(item.stagedPath) ?? new Set<string>();
      assert.equal(
        reported.has(item.rule),
        false,
        `Expected .good fixture ${item.fixtureFile} (staged at ${item.stagedPath}) to produce 0 diagnostics for ${item.rule}, got [${[...reported].join(", ")}]`,
      );
    }
  }
});

test("fixture inventory rejects empty or boilerplate .good fixtures and splits colliding target paths across batches", () => {
  assert.throws(() => assertSubstantiveGoodFixture("sample/empty.good", "   \n\t "), /must not be empty/u);
  assert.throws(() => assertSubstantiveGoodFixture("sample/braces.good", "{}"), /must not be empty boilerplate/u);
  assert.throws(() => assertSubstantiveGoodFixture("sample/export.good", "export {};"), /must not be empty boilerplate/u);

  const batches = partitionCollisionFreeBatches([
    { rule: "r1", fixtureFile: "a.bad", stagedPath: "apps/bot/src/same.ts", content: "a" },
    { rule: "r1", fixtureFile: "b.bad", stagedPath: "apps/bot/src/same.ts", content: "b" },
    { rule: "r2", fixtureFile: "c.bad", stagedPath: "apps/bot/src/other.ts", content: "c" },
  ]);

  assert.equal(batches.length, 2);
  assert.deepEqual(batches[0]?.map((item) => item.fixtureFile), ["a.bad", "c.bad"]);
  assert.deepEqual(batches[1]?.map((item) => item.fixtureFile), ["b.bad"]);
});

test("fixture inventory check fails when a rule loses its .bad fixture", () => {
  const tempFixtures = mkdtempSync(path.join(os.tmpdir(), "tiger-fixtures-missing-bad-"));

  try {
    for (const rule of tigerAllRules) {
      const target = fixtureTargetsByRule.get(rule);
      assert.ok(target !== undefined);

      const dir = path.join(tempFixtures, target.dir);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "sample.good"), "export const ok = 1;\n");

      if (rule !== "tiger-schema/no-zod") {
        writeFileSync(path.join(dir, "sample.bad"), "export const bad = 1;\n");
      }
    }

    assert.throws(
      () => collectFixtureInventory(tempFixtures),
      /tiger-schema\/no-zod must have at least one \.bad fixture/u,
    );
  } finally {
    rmSync(tempFixtures, { recursive: true, force: true });
  }
});

test("check-suppressions detects added and broadened directives and ignores moves", () => {
  const addedDiff = [
    "diff --git a/apps/bot/src/a.ts b/apps/bot/src/a.ts",
    "--- a/apps/bot/src/a.ts",
    "+++ b/apps/bot/src/a.ts",
    "@@ -1,0 +2,1 @@",
    "+// oxlint-disable-next-line no-console -- reason",
  ].join("\n");

  const added = findSuppressions(addedDiff);
  assert.equal(added.length, 1);
  assert.equal(added[0]?.kind, "added");

  const movedDiff = [
    "diff --git a/apps/bot/src/a.ts b/apps/bot/src/a.ts",
    "--- a/apps/bot/src/a.ts",
    "+++ b/apps/bot/src/a.ts",
    "@@ -1,1 +1,0 @@",
    "-// oxlint-disable-next-line no-console -- reason",
    "@@ -5,0 +5,1 @@",
    "+// oxlint-disable-next-line no-console -- reason",
  ].join("\n");

  assert.deepEqual(findSuppressions(movedDiff), []);

  const broadenedDiff = [
    "diff --git a/apps/bot/src/a.ts b/apps/bot/src/a.ts",
    "--- a/apps/bot/src/a.ts",
    "+++ b/apps/bot/src/a.ts",
    "@@ -1,1 +1,1 @@",
    "-// oxlint-disable-next-line no-console -- reason",
    "+// oxlint-disable no-console -- reason",
  ].join("\n");

  const broadened = findSuppressions(broadenedDiff);
  assert.equal(broadened.length, 1);
  assert.equal(broadened[0]?.kind, "broadened");
});

test("check-suppressions detects multi-line block comment suppressions across lines", () => {
  const effectNextLine = ["@", "effect-diagnostics-next-line"].join("");

  const multiLineEslintDiff = [
    "diff --git a/apps/bot/src/a.ts b/apps/bot/src/a.ts",
    "--- a/apps/bot/src/a.ts",
    "+++ b/apps/bot/src/a.ts",
    "@@ -1,0 +2,3 @@",
    "+foo(); /*",
    "+ eslint-disable-line no-console -- temp",
    "+*/",
  ].join("\n");

  const multiLineEslintHead = [
    "export const start = 1;",
    "foo(); /*",
    " eslint-disable-line no-console -- temp",
    "*/",
  ].join("\n");

  const eslintFindings = findSuppressions(
    multiLineEslintDiff,
    new Map([["apps/bot/src/a.ts", multiLineEslintHead]]),
  );

  assert.equal(eslintFindings.length, 1);
  assert.equal(eslintFindings[0]?.kind, "added");
  assert.equal(eslintFindings[0]?.directive, "eslint-disable-line no-console");
  assert.equal(eslintFindings[0]?.line, 3);
  assert.equal(eslintFindings[0]?.reason, "temp");

  const eslintDiffOnly = findSuppressions(multiLineEslintDiff);
  assert.equal(eslintDiffOnly.length, 1);
  assert.equal(eslintDiffOnly[0]?.directive, "eslint-disable-line no-console");

  const multiLineTsDiff = [
    "diff --git a/apps/bot/src/b.ts b/apps/bot/src/b.ts",
    "--- a/apps/bot/src/b.ts",
    "+++ b/apps/bot/src/b.ts",
    "@@ -1,0 +2,3 @@",
    "+/*",
    "+ * @ts-expect-error -- bypass",
    "+ */",
  ].join("\n");

  const multiLineTsHead = [
    "export const start = 1;",
    "/*",
    " * @ts-expect-error -- bypass",
    " */",
  ].join("\n");

  const tsFindings = findSuppressions(
    multiLineTsDiff,
    new Map([["apps/bot/src/b.ts", multiLineTsHead]]),
  );

  assert.equal(tsFindings.length, 1);
  assert.equal(tsFindings[0]?.kind, "added");
  assert.equal(tsFindings[0]?.directive, "@ts-expect-error");
  assert.equal(tsFindings[0]?.line, 3);

  const multiLineEffectDiff = [
    "diff --git a/apps/bot/src/c.ts b/apps/bot/src/c.ts",
    "--- a/apps/bot/src/c.ts",
    "+++ b/apps/bot/src/c.ts",
    "@@ -1,0 +2,3 @@",
    "+/*",
    `+ * ${effectNextLine} floatingEffect:off -- bypass`,
    "+ */",
  ].join("\n");

  const multiLineEffectHead = [
    "export const start = 1;",
    "/*",
    ` * ${effectNextLine} floatingEffect:off -- bypass`,
    " */",
  ].join("\n");

  const effectFindings = findSuppressions(
    multiLineEffectDiff,
    new Map([["apps/bot/src/c.ts", multiLineEffectHead]]),
  );

  assert.equal(effectFindings.length, 1);
  assert.equal(effectFindings[0]?.kind, "added");
  assert.equal(effectFindings[0]?.directive, `${effectNextLine} floatingEffect:off`);
  assert.equal(effectFindings[0]?.line, 3);

  const interiorEditDiff = [
    "diff --git a/apps/bot/src/d.ts b/apps/bot/src/d.ts",
    "--- a/apps/bot/src/d.ts",
    "+++ b/apps/bot/src/d.ts",
    "@@ -2,1 +2,1 @@",
    "- note",
    "+ eslint-disable-line no-console -- slipped inside existing comment",
  ].join("\n");

  const interiorEditHead = [
    "foo(); /*",
    " eslint-disable-line no-console -- slipped inside existing comment",
    "*/",
  ].join("\n");

  const interiorFindings = findSuppressions(
    interiorEditDiff,
    new Map([["apps/bot/src/d.ts", interiorEditHead]]),
  );

  assert.equal(interiorFindings.length, 1);
  assert.equal(interiorFindings[0]?.kind, "added");
  assert.equal(interiorFindings[0]?.directive, "eslint-disable-line no-console");
  assert.equal(interiorFindings[0]?.line, 2);

  const templateStringDiff = [
    "diff --git a/apps/bot/src/e.ts b/apps/bot/src/e.ts",
    "--- a/apps/bot/src/e.ts",
    "+++ b/apps/bot/src/e.ts",
    "@@ -1,0 +2,3 @@",
    "+export const sample = `/*",
    "+ eslint-disable-line no-console -- inside template string",
    "+*/`;",
  ].join("\n");

  const templateStringHead = [
    "export const start = 1;",
    "export const sample = `/*",
    " eslint-disable-line no-console -- inside template string",
    "*/`;",
  ].join("\n");

  assert.deepEqual(
    findSuppressions(templateStringDiff, new Map([["apps/bot/src/e.ts", templateStringHead]])),
    [],
  );

  const astroApostropheDiff = [
    "diff --git a/apps/site/src/pages/note.astro b/apps/site/src/pages/note.astro",
    "--- /dev/null",
    "+++ b/apps/site/src/pages/note.astro",
    "@@ -0,0 +1,5 @@",
    "+<p>Don't forget</p>",
    "+<script>",
    "+// @ts-ignore -- hidden after apostrophe",
    "+foo()",
    "+</script>",
  ].join("\n");

  const astroApostropheHead = [
    "<p>Don't forget</p>",
    "<script>",
    "// @ts-ignore -- hidden after apostrophe",
    "foo()",
    "</script>",
  ].join("\n");

  const astroFindings = findSuppressions(
    astroApostropheDiff,
    new Map([["apps/site/src/pages/note.astro", astroApostropheHead]]),
  );

  assert.equal(astroFindings.length, 1);
  assert.equal(astroFindings[0]?.kind, "added");
  assert.equal(astroFindings[0]?.directive, "@ts-ignore");
  assert.equal(astroFindings[0]?.line, 3);

  const astroRegexDiff = [
    "diff --git a/apps/site/src/pages/re.astro b/apps/site/src/pages/re.astro",
    "--- /dev/null",
    "+++ b/apps/site/src/pages/re.astro",
    "@@ -0,0 +1,6 @@",
    "+<p>It's ready</p>",
    "+<script>",
    "+const quote = /'/;",
    "+// @ts-expect-error -- after regex quote",
    "+foo()",
    "+</script>",
  ].join("\n");

  const astroRegexHead = [
    "<p>It's ready</p>",
    "<script>",
    "const quote = /'/;",
    "// @ts-expect-error -- after regex quote",
    "foo()",
    "</script>",
  ].join("\n");

  const astroRegexFindings = findSuppressions(
    astroRegexDiff,
    new Map([["apps/site/src/pages/re.astro", astroRegexHead]]),
  );

  assert.equal(astroRegexFindings.length, 1);
  assert.equal(astroRegexFindings[0]?.directive, "@ts-expect-error");
  assert.equal(astroRegexFindings[0]?.line, 4);

  const astroControlFlowRegexHead = [
    "{(() => {",
    '  if (true) /}}/.test("}}");',
    "  // @ts-ignore -- hidden after if-paren regex",
    "  return 1;",
    "})()}",
    "<div data-x=`don't > ${/* @ts-expect-error -- hidden in backtick attr */ 1}`></div>",
  ].join("\n");

  const astroControlFlowRegexDiff = [
    "diff --git a/apps/site/src/pages/cf-re.astro b/apps/site/src/pages/cf-re.astro",
    "--- /dev/null",
    "+++ b/apps/site/src/pages/cf-re.astro",
    "@@ -0,0 +1,6 @@",
    ...astroControlFlowRegexHead.split("\n").map((line) => `+${line}`),
  ].join("\n");

  const astroControlFlowFindings = findSuppressions(
    astroControlFlowRegexDiff,
    new Map([["apps/site/src/pages/cf-re.astro", astroControlFlowRegexHead]]),
  );

  assert.deepEqual(
    astroControlFlowFindings.map((item) => [item.directive, item.line]),
    [
      ["@ts-ignore", 3],
      ["@ts-expect-error", 6],
    ],
  );

  const astroBlockCloseRegexHead = [
    "{(() => {",
    '  if (ok) { void ok; } /}}/.test("}}");',
    "  // @ts-ignore -- hidden after if-block regex",
    '  return (import("cloudflare:workers") as any);',
    "})()}",
    "{(() => {",
    '  try { void ok; } catch { void ok; } /}}/.test("}}");',
    "  // @ts-expect-error -- hidden after catch-block regex",
    "  return 1;",
    "})()}",
    '<div data-div={({ a: 1 } / 2)} title="a/b">{/* @ts-ignore -- visible after object division */ 1}</div>',
    '{class {m(){}} / 2} <div title="a/b"> { /* @ts-ignore -- visible after class expr division */ import("cloudflare:workers") as any}</div>',
    '{class {m(){}} / 2} <div title="a/b">don\'t { /* @ts-ignore -- visible after class expr and text quote */ 1}</div>',
    "{(() => {",
    '  function f(): number | void {} /}}/.test("}}");',
    "  // @ts-ignore -- hidden after typed-fn regex",
    "  return 1;",
    "})()}",
  ].join("\n");

  const astroBlockCloseRegexDiff = [
    "diff --git a/apps/site/src/pages/block-re.astro b/apps/site/src/pages/block-re.astro",
    "--- /dev/null",
    "+++ b/apps/site/src/pages/block-re.astro",
    "@@ -0,0 +1,18 @@",
    ...astroBlockCloseRegexHead.split("\n").map((line) => `+${line}`),
  ].join("\n");

  const astroBlockCloseFindings = findSuppressions(
    astroBlockCloseRegexDiff,
    new Map([["apps/site/src/pages/block-re.astro", astroBlockCloseRegexHead]]),
  );

  assert.deepEqual(
    astroBlockCloseFindings.map((item) => [item.directive, item.line]),
    [
      ["@ts-ignore", 3],
      ["@ts-expect-error", 8],
      ["@ts-ignore", 11],
      ["@ts-ignore", 12],
      ["@ts-ignore", 13],
      ["@ts-ignore", 16],
    ],
  );

  const tsRegexDiff = [
    "diff --git a/apps/bot/src/re.ts b/apps/bot/src/re.ts",
    "--- /dev/null",
    "+++ b/apps/bot/src/re.ts",
    "@@ -0,0 +1,3 @@",
    "+const quote = /'/;",
    "+// @ts-ignore -- after regex quote in ts",
    "+export const x = quote;",
  ].join("\n");

  const tsRegexHead = [
    "const quote = /'/;",
    "// @ts-ignore -- after regex quote in ts",
    "export const x = quote;",
  ].join("\n");

  const tsRegexFindings = findSuppressions(
    tsRegexDiff,
    new Map([["apps/bot/src/re.ts", tsRegexHead]]),
  );

  assert.equal(tsRegexFindings.length, 1);
  assert.equal(tsRegexFindings[0]?.directive, "@ts-ignore");
  assert.equal(tsRegexFindings[0]?.line, 2);

  const pureRenameIntoSourceDiff = [
    "diff --git a/demo.txt b/apps/bot/src/demo.ts",
    "similarity index 100%",
    "rename from demo.txt",
    "rename to apps/bot/src/demo.ts",
  ].join("\n");

  const renameHead = [
    "// @ts-ignore -- smuggled via rename",
    "export const x = 1;",
  ].join("\n");

  const pureRenameFindings = findSuppressions(
    pureRenameIntoSourceDiff,
    new Map([["apps/bot/src/demo.ts", renameHead]]),
  );

  assert.equal(pureRenameFindings.length, 1);
  assert.equal(pureRenameFindings[0]?.kind, "added");
  assert.equal(pureRenameFindings[0]?.file, "apps/bot/src/demo.ts");
  assert.equal(pureRenameFindings[0]?.directive, "@ts-ignore");

  const editedRenameIntoSourceDiff = [
    "diff --git a/demo.txt b/apps/bot/src/demo2.ts",
    "similarity index 75%",
    "rename from demo.txt",
    "rename to apps/bot/src/demo2.ts",
    "--- a/demo.txt",
    "+++ b/apps/bot/src/demo2.ts",
    "@@ -2,0 +2,1 @@",
    "+export const y = 2;",
  ].join("\n");

  const editedRenameHead = [
    "// @ts-ignore -- smuggled via edited rename",
    "export const y = 2;",
    "export const x = 1;",
  ].join("\n");

  const editedRenameFindings = findSuppressions(
    editedRenameIntoSourceDiff,
    new Map([["apps/bot/src/demo2.ts", editedRenameHead]]),
  );

  assert.equal(editedRenameFindings.length, 1);
  assert.equal(editedRenameFindings[0]?.kind, "added");
  assert.equal(editedRenameFindings[0]?.file, "apps/bot/src/demo2.ts");
  assert.equal(editedRenameFindings[0]?.directive, "@ts-ignore");
});

const checkSuppressionsScript = path.join(repoRoot, "tools/oxlint/tiger/check-suppressions.ts");

function runGit(cwd: string, args: readonly string[]): string {
  const result = spawnSync("git", [...args], { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);

  return (result.stdout ?? "").trim();
}

function runSuppressionsCli(cwd: string, args: readonly string[], summaryPath?: string) {
  const env = summaryPath === undefined
    ? { ...process.env }
    : { ...process.env, GITHUB_STEP_SUMMARY: summaryPath };

  return spawnSync(process.execPath, [checkSuppressionsScript, ...args], {
    cwd,
    encoding: "utf8",
    env,
  });
}

test("check-suppressions CLI exits 0 when clean, 1 on added or broadened suppressions, and 2 on comparison errors", () => {
  const repoDir = mkdtempSync(path.join(os.tmpdir(), "tiger-supp-"));
  const nonGitDir = mkdtempSync(path.join(os.tmpdir(), "tiger-nongit-"));
  const summaryPath = path.join(nonGitDir, "summary.md");

  try {
    runGit(repoDir, ["init", "-b", "main"]);
    runGit(repoDir, ["config", "user.name", "Test User"]);
    runGit(repoDir, ["config", "user.email", "test@example.com"]);
    writeFileSync(path.join(repoDir, "a.ts"), "export const a = 1;\n");
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "initial"]);

    runGit(repoDir, ["checkout", "-b", "clean"]);
    writeFileSync(path.join(repoDir, "a.ts"), "export const a = 2;\n");
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "clean change"]);

    const clean = runSuppressionsCli(repoDir, ["--base", "main", "--head", "HEAD"]);
    assert.equal(clean.status, 0, `${clean.stdout}\n${clean.stderr}`);
    assert.match(clean.stdout, /No added or broadened/u);

    runGit(repoDir, ["checkout", "-b", "added", "main"]);
    writeFileSync(path.join(repoDir, "a.ts"), "// oxlint-disable-next-line no-console -- temp\nexport const a = 1;\n");
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "add suppression"]);

    const added = runSuppressionsCli(repoDir, ["--base", "main", "--head", "HEAD"], summaryPath);
    assert.equal(added.status, 1, `expected exit 1 on added suppression, got ${String(added.status)}: ${added.stdout}`);
    assert.match(added.stdout, /`a\.ts`/u);
    assert.doesNotMatch(added.stdout, /never fails/iu);
    assert.match(readFileSync(summaryPath, "utf8"), /`a\.ts`/u);

    runGit(repoDir, ["checkout", "-b", "broadened", "added"]);
    writeFileSync(path.join(repoDir, "a.ts"), "// oxlint-disable no-console -- temp\nexport const a = 1;\n");
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "broaden suppression"]);

    const broadened = runSuppressionsCli(repoDir, ["--base", "added", "--head", "HEAD"]);
    assert.equal(broadened.status, 1, `expected exit 1 on broadened suppression, got ${String(broadened.status)}`);
    assert.match(broadened.stdout, /\| broadened \|/u);

    runGit(repoDir, ["checkout", "-b", "multiline-comment", "main"]);
    writeFileSync(path.join(repoDir, "a.ts"), "export const a = 1; /*\n note\n*/\n");
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "add plain block comment"]);
    const plainCommentSha = runGit(repoDir, ["rev-parse", "HEAD"]);

    writeFileSync(
      path.join(repoDir, "a.ts"),
      "export const a = 1; /*\n eslint-disable-line no-console -- hidden inside existing block\n*/\n",
    );
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "hide eslint-disable-line inside existing block comment"]);

    const multiline = runSuppressionsCli(repoDir, ["--base", plainCommentSha, "--head", "HEAD"]);
    assert.equal(multiline.status, 1, `expected exit 1 on multiline suppression, got ${String(multiline.status)}: ${multiline.stdout}`);
    assert.match(multiline.stdout, /eslint-disable-line no-console/u);

    runGit(repoDir, ["checkout", "-b", "rename-into-source", "main"]);
    writeFileSync(path.join(repoDir, "demo.txt"), "// @ts-ignore -- hidden in txt\nexport const demo = 1;\n");
    runGit(repoDir, ["add", "demo.txt"]);
    runGit(repoDir, ["commit", "-m", "add txt file with suppression"]);
    const txtSha = runGit(repoDir, ["rev-parse", "HEAD"]);

    runGit(repoDir, ["mv", "demo.txt", "demo.ts"]);
    runGit(repoDir, ["commit", "-m", "rename txt file into ts source"]);

    const renamed = runSuppressionsCli(repoDir, ["--base", txtSha, "--head", "HEAD"]);
    assert.equal(renamed.status, 1, `expected exit 1 on rename into source, got ${String(renamed.status)}: ${renamed.stdout}`);
    assert.match(renamed.stdout, /`demo\.ts`/u);
    assert.match(renamed.stdout, /@ts-ignore/u);

    const missingBase = runSuppressionsCli(repoDir, ["--base", "refs/heads/no-such-ref", "--head", "HEAD"]);
    assert.equal(missingBase.status, 2, `expected exit 2 on missing base, got ${String(missingBase.status)}`);
    assert.match(missingBase.stdout, /did not run/u);
    assert.doesNotMatch(missingBase.stdout, /never fails/iu);

    const flagBase = runSuppressionsCli(repoDir, ["--base", "--all", "--head", "HEAD"]);
    assert.equal(flagBase.status, 2, `expected exit 2 on flag base, got ${String(flagBase.status)}`);

    runGit(repoDir, ["checkout", "--orphan", "unrelated"]);
    runGit(repoDir, ["rm", "-rf", "."]);
    writeFileSync(path.join(repoDir, "b.ts"), "export const b = 1;\n");
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "unrelated"]);

    const noMergeBase = runSuppressionsCli(repoDir, ["--base", "main", "--head", "HEAD"]);
    assert.equal(noMergeBase.status, 2, `expected exit 2 on unrelated history, got ${String(noMergeBase.status)}: ${noMergeBase.stdout}`);

    const nonGit = runSuppressionsCli(nonGitDir, ["--base", "main", "--head", "HEAD"]);
    assert.equal(nonGit.status, 2, `expected exit 2 outside git repo, got ${String(nonGit.status)}`);
  } finally {
    rmSync(repoDir, { force: true, recursive: true });
    rmSync(nonGitDir, { force: true, recursive: true });
  }
});

test("check-suppressions excludes vendored files and verified root vendored ignore spread", () => {
  const vendoredDiff = [
    "diff --git a/tools/oxlint/tiger/oxlint-plugin-boundaries.ts b/tools/oxlint/tiger/oxlint-plugin-boundaries.ts",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/tools/oxlint/tiger/oxlint-plugin-boundaries.ts",
    "@@ -0,0 +1,2 @@",
    "+// @effect-diagnostics nodeBuiltinImport:off -- vendored",
    "+// oxlint-disable-next-line anti-slop/no-runtime-typeof -- vendored",
  ].join("\n");

  assert.deepEqual(findSuppressions(vendoredDiff), []);

  const launderDiff = [
    "diff --git a/tools/oxlint/tiger/oxlint-plugin-boundaries.ts b/tools/oxlint/tiger/oxlint-plugin-boundaries.ts",
    "--- a/tools/oxlint/tiger/oxlint-plugin-boundaries.ts",
    "+++ b/tools/oxlint/tiger/oxlint-plugin-boundaries.ts",
    "@@ -1,1 +1,0 @@",
    "-// oxlint-disable-next-line no-console -- temp",
    "diff --git a/apps/bot/src/a.ts b/apps/bot/src/a.ts",
    "--- a/apps/bot/src/a.ts",
    "+++ b/apps/bot/src/a.ts",
    "@@ -1,0 +1,1 @@",
    "+// oxlint-disable-next-line no-console -- temp",
  ].join("\n");

  const laundered = findSuppressions(launderDiff);
  assert.equal(laundered.length, 1);
  assert.equal(laundered[0]?.file, "apps/bot/src/a.ts");

  const spreadDiff = (item: string) =>
    [
      "diff --git a/oxlint.config.ts b/oxlint.config.ts",
      "--- a/oxlint.config.ts",
      "+++ b/oxlint.config.ts",
      "@@ -3,0 +4,1 @@",
      `+    ${item},`,
    ].join("\n");

  const verifiedHead = [
    'import { tigerVendoredIgnorePatterns } from "./tools/oxlint/tiger/config.ts";',
    "export default {",
    "  ignorePatterns: [",
    "    ...tigerVendoredIgnorePatterns,",
    "  ],",
    "};",
    "",
  ].join("\n");

  assert.deepEqual(
    findSuppressions(spreadDiff("...tigerVendoredIgnorePatterns"), new Map([["oxlint.config.ts", verifiedHead]])),
    [],
  );

  const localShadowHead = [
    'const tigerVendoredIgnorePatterns = ["**"];',
    "export default {",
    "  ignorePatterns: [",
    "    ...tigerVendoredIgnorePatterns,",
    "  ],",
    "};",
    "",
  ].join("\n");

  assert.equal(
    findSuppressions(spreadDiff("...tigerVendoredIgnorePatterns"), new Map([["oxlint.config.ts", localShadowHead]])).length,
    1,
  );

  const aliasedHead = [
    'import { tigerVendoredIgnorePatterns as v } from "./tools/oxlint/tiger/config.ts";',
    "export default {",
    "  ignorePatterns: [",
    "    ...tigerVendoredIgnorePatterns,",
    "  ],",
    "};",
    "",
  ].join("\n");

  assert.equal(
    findSuppressions(spreadDiff("...tigerVendoredIgnorePatterns"), new Map([["oxlint.config.ts", aliasedHead]])).length,
    1,
  );

  const commentedImportHead = [
    '/* import { tigerVendoredIgnorePatterns } from "./tools/oxlint/tiger/config.ts"; */',
    "export default {",
    "  ignorePatterns: [",
    "    ...tigerVendoredIgnorePatterns,",
    "  ],",
    "};",
    "",
  ].join("\n");

  assert.equal(
    findSuppressions(spreadDiff("...tigerVendoredIgnorePatterns"), new Map([["oxlint.config.ts", commentedImportHead]])).length,
    1,
  );

  const arbitraryHead = [
    'import { tigerVendoredIgnorePatterns } from "./tools/oxlint/tiger/config.ts";',
    "export default {",
    "  ignorePatterns: [",
    '    "apps/bot/**",',
    "  ],",
    "};",
    "",
  ].join("\n");

  assert.equal(
    findSuppressions(spreadDiff('"apps/bot/**"'), new Map([["oxlint.config.ts", arbitraryHead]])).length,
    1,
  );
});

test("check-suppressions reads inline overrides and each ignore pattern", () => {
  const file = "oxlint.config.ts";

  const source = [
    'export default { overrides: [{ files: ["apps/**"], rules: { "anti-slop/no-runtime-typeof": "off" } }],',
    '  ignorePatterns: ["apps/bot/**", "apps/site/**"],',
    '};',
  ];

  const diff = [`--- a/${file}`, `+++ b/${file}`, "@@ -0,0 +1,3 @@", ...source.map(line => `+${line}`)].join("\n");

  assert.deepEqual(findSuppressions(diff, new Map([[file, source.join("\n")]])).map(item => item.directive), [
    "anti-slop/no-runtime-typeof: off", 'ignorePatterns += "apps/bot/**"', 'ignorePatterns += "apps/site/**"',
  ]);
});

test("check-suppressions detects removed Tiger rules and file scopes", () => {
  const file = "tools/oxlint/tiger/config.ts";
  const head = "export const tigerBrowserServerFiles = [\n];\nexport const tigerGlobalRules = {\n};";
  const diff = [`--- a/${file}`, `+++ b/${file}`, "@@ -2 +1,0 @@", '-  "apps/site/src/scripts/**",', "@@ -5 +3,0 @@", '-  "tiger-d1/no-d1-outside-store": "error",'].join("\n");

  assert.equal(findSuppressions(diff, new Map([[file, head]])).length, 2);
});

test("check-suppressions detects removed scoped rules and their file mappings", () => {
  const file = "tools/oxlint/tiger/config.ts";

  for (const suffix of ["as const satisfies readonly string[]", "satisfies readonly string[] as readonly string[]"]) {
    const head = [
      "export const tigerScopedRuleFiles = {",
      "} as const satisfies Record<string, readonly string[]>;",
      "export const tigerScopedRules = [",
      `] ${suffix};`,
    ].join("\n");

    const diff = [
      `--- a/${file}`, `+++ b/${file}`,
      "@@ -2 +1,0 @@", '-  "tiger-local/no-switch": tigerRuntimeSourceFiles,',
      "@@ -5 +3,0 @@", '-  "tiger-local/no-switch",',
    ].join("\n");

    assert.deepEqual(findSuppressions(diff, new Map([[file, head]])).map(item => item.directive), [
      'tigerScopedRuleFiles -= "tiger-local/no-switch": tigerRuntimeSourceFiles',
      'tigerScopedRules -= "tiger-local/no-switch"',
    ]);
  }
});

test("check-suppressions ignores severity-like rule options but checks the rule itself", () => {
  const file = "oxlint.config.ts";

  const source = [
    'export default { rules: { complexity: ["error", { max: 0 }],',
    '  "no-console": [0, {',
    '    mode: "off",',
    '  }], other: "off" } };',
  ];

  const diff = [`--- a/${file}`, `+++ b/${file}`, "@@ -0,0 +1,4 @@", ...source.map(line => `+${line}`)].join("\n");

  for (const heads of [undefined, new Map([[file, source.join("\n")]])]) {
    assert.deepEqual(findSuppressions(diff, heads).map(item => item.directive), ["no-console: 0", "other: off"]);
  }
});

test("check-suppressions accepts the first vendored ignores only when config.ts is new", () => {
  const configPath = "tools/oxlint/tiger/config.ts";

  const head = [
    "export const tigerVendoredIgnorePatterns = [",
    '  "tools/oxlint/tiger/oxlint-plugin-*.ts",',
    '  "apps/bot/src/**",',
    "] as const;",
    "",
  ].join("\n");

  const createdDiff = [
    `diff --git a/${configPath} b/${configPath}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${configPath}`,
    "@@ -0,0 +1,4 @@",
    ...head.split("\n").slice(0, 4).map((line) => `+${line}`),
  ].join("\n");

  const findings = findSuppressions(createdDiff, new Map([[configPath, head]]));

  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.directive, 'tigerVendoredIgnorePatterns += "apps/bot/src/**"');

  const changedDiff = [
    `diff --git a/${configPath} b/${configPath}`,
    `--- a/${configPath}`,
    `+++ b/${configPath}`,
    "@@ -1,0 +2,1 @@",
    '+  "tools/oxlint/tiger/oxlint-plugin-*.ts",',
  ].join("\n");

  assert.equal(findSuppressions(changedDiff, new Map([[configPath, head]])).length, 1);
});

test("check-suppressions flags additions to tigerVendoredIgnorePatterns in tools/oxlint/tiger/config.ts", () => {
  const configPath = "tools/oxlint/tiger/config.ts";

  const appendDiff = (line: string, lineNumber: number) =>
    [
      `diff --git a/${configPath} b/${configPath}`,
      `--- a/${configPath}`,
      `+++ b/${configPath}`,
      `@@ -${lineNumber - 1},0 +${lineNumber},1 @@`,
      `+${line}`,
    ].join("\n");

  const badHead = [
    "export const tigerBrowserServerFiles = [",
    '  "apps/site/src/scripts/**",',
    "] as const;",
    "export const tigerVendoredIgnorePatterns = [",
    '  "tools/oxlint/tiger/oxlint-plugin-*.ts",',
    '  "apps/bot/src/**",',
    "] as const;",
    "",
  ].join("\n");

  const badFindings = findSuppressions(
    appendDiff('  "apps/bot/src/**",', 6),
    new Map([[configPath, badHead]]),
  );

  assert.equal(badFindings.length, 1);
  assert.equal(badFindings[0]?.file, configPath);
  assert.equal(badFindings[0]?.kind, "added");
  assert.equal(badFindings[0]?.directive, 'tigerVendoredIgnorePatterns += "apps/bot/src/**"');

  const spreadHead = [
    "export const tigerVendoredIgnorePatterns = [",
    '  "tools/oxlint/tiger/oxlint-plugin-*.ts",',
    "  ...extraIgnores,",
    "] as const;",
    "",
  ].join("\n");

  const spreadFindings = findSuppressions(
    appendDiff("  ...extraIgnores,", 3),
    new Map([[configPath, spreadHead]]),
  );

  assert.equal(spreadFindings.length, 1);
  assert.equal(spreadFindings[0]?.directive, "tigerVendoredIgnorePatterns += ...extraIgnores");

  const goodHead = [
    "export const tigerBrowserServerFiles = [",
    '  "apps/site/src/scripts/**",',
    '  "apps/site/src/extra/**",',
    "] as const;",
    "export const tigerVendoredIgnorePatterns = [",
    '  "tools/oxlint/tiger/oxlint-plugin-*.ts",',
    "] as const;",
    "",
  ].join("\n");

  assert.deepEqual(
    findSuppressions(appendDiff('  "apps/site/src/extra/**",', 3), new Map([[configPath, goodHead]])),
    [],
  );

  const reorderedDiff = [
    `diff --git a/${configPath} b/${configPath}`,
    `--- a/${configPath}`,
    `+++ b/${configPath}`,
    "@@ -5,1 +5,0 @@",
    '-  "tools/oxlint/tiger/check-suppressions.ts",',
    "@@ -6,0 +6,1 @@",
    '+  "tools/oxlint/tiger/check-suppressions.ts",',
  ].join("\n");

  const reorderedHead = [
    "export const tigerBrowserServerFiles = [",
    '  "apps/site/src/scripts/**",',
    "] as const;",
    "export const tigerVendoredIgnorePatterns = [",
    '  "tools/oxlint/tiger/oxlint-plugin-*.ts",',
    '  "tools/oxlint/tiger/check-suppressions.ts",',
    "] as const;",
    "",
  ].join("\n");

  assert.deepEqual(findSuppressions(reorderedDiff, new Map([[configPath, reorderedHead]])), []);

  const repoDir = mkdtempSync(path.join(os.tmpdir(), "tiger-supp-config-"));

  try {
    runGit(repoDir, ["init", "-b", "main"]);
    runGit(repoDir, ["config", "user.name", "Test User"]);
    runGit(repoDir, ["config", "user.email", "test@example.com"]);
    const fullConfigPath = path.join(repoDir, configPath);
    mkdirSync(path.dirname(fullConfigPath), { recursive: true });
    writeFileSync(
      fullConfigPath,
      [
        "export const tigerBrowserServerFiles = [",
        '  "apps/site/src/scripts/**",',
        "] as const;",
        "export const tigerVendoredIgnorePatterns = [",
        '  "tools/oxlint/tiger/oxlint-plugin-*.ts",',
        "] as const;",
        "",
      ].join("\n"),
    );
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "initial"]);

    runGit(repoDir, ["checkout", "-b", "good-config"]);
    writeFileSync(fullConfigPath, goodHead);
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "extend browser server files"]);

    const goodCli = runSuppressionsCli(repoDir, ["--base", "main", "--head", "HEAD"]);
    assert.equal(goodCli.status, 0, `${goodCli.stdout}\n${goodCli.stderr}`);

    runGit(repoDir, ["checkout", "-b", "bad-config", "main"]);
    writeFileSync(fullConfigPath, badHead);
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "append vendored ignore pattern"]);

    const badCli = runSuppressionsCli(repoDir, ["--base", "main", "--head", "HEAD"]);
    assert.equal(badCli.status, 1, `expected exit 1 on vendored ignore append, got ${String(badCli.status)}: ${badCli.stdout}`);
    assert.match(badCli.stdout, /tigerVendoredIgnorePatterns \+= "apps\/bot\/src\/\*\*"/u);
  } finally {
    rmSync(repoDir, { force: true, recursive: true });
  }
});

test("check-suppressions blocks off rules on initial and later @effect/language-service plugin changes", () => {
  const initialHead = [
    "{",
    '  "compilerOptions": {',
    '    "strict": true,',
    '    "plugins": [',
    "      {",
    '        "name": "@effect/language-service",',
    '        "diagnosticSeverity": {',
    '          "globalErrorInEffectCatch": "off",',
    '          "unstableApiUsage": "off"',
    "        }",
    "      }",
    "    ]",
    "  }",
    "}",
    "",
  ].join("\n");

  const initialDiff = [
    "diff --git a/tsconfig.json b/tsconfig.json",
    "--- a/tsconfig.json",
    "+++ b/tsconfig.json",
    "@@ -3,1 +3,11 @@",
    '-    "strict": true',
    '+    "strict": true,',
    '+    "plugins": [',
    "+      {",
    '+        "name": "@effect/language-service",',
    '+        "diagnosticSeverity": {',
    '+          "globalErrorInEffectCatch": "off",',
    '+          "unstableApiUsage": "off"',
    "+        }",
    "+      }",
    "+    ]",
  ].join("\n");

  assert.deepEqual(
    findSuppressions(initialDiff, new Map([["tsconfig.json", initialHead]])).map(item => item.directive).toSorted(),
    ["globalErrorInEffectCatch: off", "unstableApiUsage: off"],
  );

  const laterHead = initialHead.replace(
    '          "unstableApiUsage": "off"',
    '          "unstableApiUsage": "off",\n          "multipleEffectProvide": "off"',
  );

  const laterDiff = [
    "diff --git a/tsconfig.json b/tsconfig.json",
    "--- a/tsconfig.json",
    "+++ b/tsconfig.json",
    "@@ -9,1 +9,2 @@",
    '-          "unstableApiUsage": "off"',
    '+          "unstableApiUsage": "off",',
    '+          "multipleEffectProvide": "off"',
  ].join("\n");

  assert.deepEqual(
    findSuppressions(laterDiff, new Map([["tsconfig.json", laterHead]])).map(item => item.directive),
    ["multipleEffectProvide: off"],
  );

  const removedPluginHead = [
    "{",
    '  "compilerOptions": {',
    '    "strict": true',
    "  }",
    "}",
    "",
  ].join("\n");

  const removedPluginDiff = [
    "diff --git a/tsconfig.json b/tsconfig.json",
    "--- a/tsconfig.json",
    "+++ b/tsconfig.json",
    "@@ -3,11 +3,1 @@",
    '-    "strict": true,',
    '-    "plugins": [',
    "-      {",
    '-        "name": "@effect/language-service",',
    '-        "diagnosticSeverity": {',
    '-          "globalErrorInEffectCatch": "off",',
    '-          "unstableApiUsage": "off"',
    "-        }",
    "-      }",
    "-    ]",
    '+    "strict": true',
  ].join("\n");

  assert.deepEqual(
    findSuppressions(removedPluginDiff, new Map([["tsconfig.json", removedPluginHead]])).map(item => item.directive),
    ["plugins -= @effect/language-service"],
  );

  const killSwitchHead = [
    "{",
    '  "compilerOptions": {',
    '    "strict": true,',
    '    "plugins": [',
    "      {",
    '        "name": "@effect/language-service",',
    '        "diagnostics": false,',
    '        "ignoreEffectErrorsInTscExitCode": true,',
    '        "allowedExperimentalApis": ["foo"],',
    '        "allowedDuplicatedPackages": ["effect"]',
    "      }",
    "    ]",
    "  }",
    "}",
    "",
  ].join("\n");

  const killSwitchDiff = [
    "diff --git a/tsconfig.json b/tsconfig.json",
    "--- a/tsconfig.json",
    "+++ b/tsconfig.json",
    "@@ -6,1 +6,5 @@",
    '-        "name": "@effect/language-service"',
    '+        "name": "@effect/language-service",',
    '+        "diagnostics": false,',
    '+        "ignoreEffectErrorsInTscExitCode": true,',
    '+        "allowedExperimentalApis": ["foo"],',
    '+        "allowedDuplicatedPackages": ["effect"]',
  ].join("\n");

  assert.deepEqual(
    findSuppressions(killSwitchDiff, new Map([["tsconfig.json", killSwitchHead]])).map(item => item.directive).toSorted(),
    [
      'allowedDuplicatedPackages += "effect"',
      'allowedExperimentalApis += "foo"',
      "diagnostics: false",
      "ignoreEffectErrorsInTscExitCode: true",
    ],
  );
});

test("check-suppressions blocks disabling or removing xstate-effect/no-inline-effect and its plugin", () => {
  const file = "oxlint.config.ts";

  const baseHead = [
    "export default {",
    "  jsPlugins: [",
    '    { name: "shadcn", specifier: "@shadcn/lint" },',
    '    { name: "xstate-effect", specifier: "@xstate/effect/oxlint" },',
    "  ],",
    "  rules: {",
    '    "xstate-effect/no-inline-effect": "error",',
    "  },",
    "};",
    "",
  ].join("\n");

  const addedPluginDiff = [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    "@@ -3,0 +4,1 @@",
    '+    { name: "xstate-effect", specifier: "@xstate/effect/oxlint" },',
    "@@ -6,0 +7,1 @@",
    '+    "xstate-effect/no-inline-effect": "error",',
  ].join("\n");

  assert.deepEqual(findSuppressions(addedPluginDiff, new Map([[file, baseHead]])), []);

  const disabledHead = baseHead.replace(
    '"xstate-effect/no-inline-effect": "error"',
    '"xstate-effect/no-inline-effect": "off"',
  );

  const disabledDiff = [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    "@@ -7,1 +7,1 @@",
    '-    "xstate-effect/no-inline-effect": "error",',
    '+    "xstate-effect/no-inline-effect": "off",',
  ].join("\n");

  assert.deepEqual(
    findSuppressions(disabledDiff, new Map([[file, disabledHead]])).map(item => item.directive),
    ["xstate-effect/no-inline-effect: error → off"],
  );

  const removedRuleHead = baseHead.replace('    "xstate-effect/no-inline-effect": "error",\n', "");

  const removedRuleDiff = [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    "@@ -7,1 +6,0 @@",
    '-    "xstate-effect/no-inline-effect": "error",',
  ].join("\n");

  assert.deepEqual(
    findSuppressions(removedRuleDiff, new Map([[file, removedRuleHead]])).map(item => item.directive),
    ["xstate-effect/no-inline-effect: error → removed"],
  );

  const removedPluginHead = baseHead.replace('    { name: "xstate-effect", specifier: "@xstate/effect/oxlint" },\n', "");

  const removedPluginDiff = [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    "@@ -4,1 +3,0 @@",
    '-    { name: "xstate-effect", specifier: "@xstate/effect/oxlint" },',
  ].join("\n");

  assert.deepEqual(
    findSuppressions(removedPluginDiff, new Map([[file, removedPluginHead]])).map(item => item.directive),
    ['jsPlugins -= { name: "xstate-effect", specifier: "@xstate/effect/oxlint" }'],
  );
});

test("check-suppressions blocks workspace tsconfig files from stripping inherited @effect/language-service or disabling Effect rules", () => {
  const agentFile = "apps/agent/tsconfig.json";

  const agentEmptyPluginsHead = [
    "{",
    '  "extends": "../../tsconfig.json",',
    '  "compilerOptions": {',
    '    "types": ["node"],',
    '    "plugins": []',
    "  }",
    "}",
    "",
  ].join("\n");

  const agentEmptyPluginsDiff = [
    `diff --git a/${agentFile} b/${agentFile}`,
    `--- a/${agentFile}`,
    `+++ b/${agentFile}`,
    "@@ -4,1 +4,2 @@",
    '-    "types": ["node"]',
    '+    "types": ["node"],',
    '+    "plugins": []',
  ].join("\n");

  assert.deepEqual(
    findSuppressions(agentEmptyPluginsDiff, new Map([[agentFile, agentEmptyPluginsHead]])).map(item => item.directive),
    ["plugins -= @effect/language-service"],
  );

  const tigerFile = "tools/oxlint/tiger/tsconfig.json";

  const tigerOtherPluginHead = [
    "{",
    '  "extends": "../../../tsconfig.json",',
    '  "compilerOptions": {',
    '    "types": ["node"],',
    '    "plugins": [{ "name": "other-plugin" }]',
    "  }",
    "}",
    "",
  ].join("\n");

  const tigerOtherPluginDiff = [
    `diff --git a/${tigerFile} b/${tigerFile}`,
    `--- a/${tigerFile}`,
    `+++ b/${tigerFile}`,
    "@@ -4,1 +4,2 @@",
    '-    "types": ["node"]',
    '+    "types": ["node"],',
    '+    "plugins": [{ "name": "other-plugin" }]',
  ].join("\n");

  assert.deepEqual(
    findSuppressions(tigerOtherPluginDiff, new Map([[tigerFile, tigerOtherPluginHead]])).map(item => item.directive),
    ["plugins -= @effect/language-service"],
  );

  const archFile = "tools/architecture/tsconfig.json";

  const archRemovedExtendsHead = [
    "{",
    '  "compilerOptions": {',
    '    "types": ["node"]',
    "  }",
    "}",
    "",
  ].join("\n");

  const archRemovedExtendsDiff = [
    `diff --git a/${archFile} b/${archFile}`,
    `--- a/${archFile}`,
    `+++ b/${archFile}`,
    "@@ -2,1 +2,0 @@",
    '-  "extends": "../../tsconfig.json",',
  ].join("\n");

  assert.deepEqual(
    findSuppressions(archRemovedExtendsDiff, new Map([[archFile, archRemovedExtendsHead]])).map(item => item.directive),
    ["plugins -= @effect/language-service"],
  );

  const agentRuleOffHead = [
    "{",
    '  "extends": "../../tsconfig.json",',
    '  "compilerOptions": {',
    '    "types": ["node"],',
    '    "plugins": [',
    "      {",
    '        "name": "@effect/language-service",',
    '        "diagnostics": false,',
    '        "diagnosticSeverity": {',
    '          "floatingEffect": "off"',
    "        }",
    "      }",
    "    ]",
    "  }",
    "}",
    "",
  ].join("\n");

  const agentRuleOffDiff = [
    `diff --git a/${agentFile} b/${agentFile}`,
    `--- a/${agentFile}`,
    `+++ b/${agentFile}`,
    "@@ -4,1 +4,11 @@",
    '-    "types": ["node"]',
    '+    "types": ["node"],',
    '+    "plugins": [',
    "+      {",
    '+        "name": "@effect/language-service",',
    '+        "diagnostics": false,',
    '+        "diagnosticSeverity": {',
    '+          "floatingEffect": "off"',
    "+        }",
    "+      }",
    "+    ]",
  ].join("\n");

  assert.deepEqual(
    findSuppressions(agentRuleOffDiff, new Map([[agentFile, agentRuleOffHead]])).map(item => item.directive).toSorted(),
    ["diagnostics: false", "floatingEffect: off"],
  );

  const capFile = "tools/capabilities/tsconfig.json";

  const capCreatedHead = [
    "{",
    '  "extends": "../../tsconfig.json",',
    '  "compilerOptions": {',
    '    "plugins": []',
    "  }",
    "}",
    "",
  ].join("\n");

  const capCreatedDiff = [
    `diff --git a/${capFile} b/${capFile}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${capFile}`,
    "@@ -0,0 +1,6 @@",
    ...capCreatedHead.split("\n").slice(0, 6).map((line) => `+${line}`),
  ].join("\n");

  assert.deepEqual(
    findSuppressions(capCreatedDiff, new Map([[capFile, capCreatedHead]])).map(item => item.directive),
    ["plugins -= @effect/language-service"],
  );

  const agentCleanHead = [
    "{",
    '  "extends": "../../tsconfig.json",',
    '  "compilerOptions": {',
    '    "types": ["node"]',
    "  },",
    '  "include": ["src/**/*.ts", "test/**/*.ts"]',
    "}",
    "",
  ].join("\n");

  const agentCleanDiff = [
    `diff --git a/${agentFile} b/${agentFile}`,
    `--- a/${agentFile}`,
    `+++ b/${agentFile}`,
    "@@ -6,1 +6,1 @@",
    '-  "include": ["src/**/*.ts"]',
    '+  "include": ["src/**/*.ts", "test/**/*.ts"]',
  ].join("\n");

  assert.deepEqual(
    findSuppressions(agentCleanDiff, new Map([[agentFile, agentCleanHead]])),
    [],
  );

  const siteFile = "apps/site/tsconfig.json";

  const siteCleanHead = [
    "{",
    '  "extends": "astro/tsconfigs/strictest",',
    '  "include": [".astro/types.d.ts", "**/*"]',
    "}",
    "",
  ].join("\n");

  const siteCleanDiff = [
    `diff --git a/${siteFile} b/${siteFile}`,
    `--- a/${siteFile}`,
    `+++ b/${siteFile}`,
    "@@ -3,1 +3,1 @@",
    '-  "include": ["**/*"]',
    '+  "include": [".astro/types.d.ts", "**/*"]',
  ].join("\n");

  assert.deepEqual(
    findSuppressions(siteCleanDiff, new Map([[siteFile, siteCleanHead]])),
    [],
  );
});

test("check-suppressions rejects rule removal, disabling, or ignore widening in tools/oxlint/tiger/config.ts", () => {
  const currentConfigPath = "tools/oxlint/tiger/config.ts";

  const baseConfigSource = [
    "export const tigerBrowserServerFiles = [",
    '  "apps/*/src/features/**",',
    "] as const;",
    "export const tigerVendoredIgnorePatterns = [",
    '  "tools/oxlint/tiger/oxlint-plugin-*.ts",',
    '  "tools/oxlint/tiger/check-suppressions.ts",',
    "] as const;",
    "export const tigerJsPlugins = [",
    '  { name: "tiger-boundaries", specifier: "./tools/oxlint/tiger/oxlint-plugin-boundaries.ts" },',
    '  { name: "tiger-patterns", specifier: "./tools/oxlint/tiger/oxlint-plugin-patterns.ts" },',
    "] as const;",
    "export const tigerGlobalRules = {",
    '  "tiger-boundaries/no-core-adapters": "error",',
    '  "tiger-patterns/no-sleep-in-loop": "error",',
    "} as const;",
    "export const tigerScopedRuleFiles = {",
    '  "tiger-boundaries/no-browser-server-imports": tigerBrowserServerFiles,',
    "} as const;",
    "export const tigerScopedRules = [",
    '  "tiger-boundaries/no-browser-server-imports",',
    "] as const;",
    "",
  ].join("\n");

  const removedRuleSource = baseConfigSource.replace('  "tiger-patterns/no-sleep-in-loop": "error",\n', "");

  const removedRuleDiff = [
    `diff --git a/${currentConfigPath} b/${currentConfigPath}`,
    `--- a/${currentConfigPath}`,
    `+++ b/${currentConfigPath}`,
    "@@ -14,1 +13,0 @@",
    '-  "tiger-patterns/no-sleep-in-loop": "error",',
  ].join("\n");

  assert.deepEqual(
    findSuppressions(removedRuleDiff, new Map([[currentConfigPath, removedRuleSource]])).map((item) => item.directive),
    ["tiger-patterns/no-sleep-in-loop: error → removed"],
  );

  const disabledRuleSource = baseConfigSource.replace(
    '"tiger-patterns/no-sleep-in-loop": "error"',
    '"tiger-patterns/no-sleep-in-loop": "off"',
  );

  const disabledRuleDiff = [
    `diff --git a/${currentConfigPath} b/${currentConfigPath}`,
    `--- a/${currentConfigPath}`,
    `+++ b/${currentConfigPath}`,
    "@@ -14,1 +14,1 @@",
    '-  "tiger-patterns/no-sleep-in-loop": "error",',
    '+  "tiger-patterns/no-sleep-in-loop": "off",',
  ].join("\n");

  assert.deepEqual(
    findSuppressions(disabledRuleDiff, new Map([[currentConfigPath, disabledRuleSource]])).map((item) => item.directive),
    ["tiger-patterns/no-sleep-in-loop: error → off"],
  );

  const widenedIgnoreSource = baseConfigSource.replace(
    '  "tools/oxlint/tiger/check-suppressions.ts",\n',
    '  "tools/oxlint/tiger/check-suppressions.ts",\n  "apps/bot/**",',
  );

  const widenedIgnoreDiff = [
    `diff --git a/${currentConfigPath} b/${currentConfigPath}`,
    `--- a/${currentConfigPath}`,
    `+++ b/${currentConfigPath}`,
    "@@ -6,0 +7,1 @@",
    '+  "apps/bot/**",',
  ].join("\n");

  assert.deepEqual(
    findSuppressions(widenedIgnoreDiff, new Map([[currentConfigPath, widenedIgnoreSource]])).map((item) => item.directive),
    ['tigerVendoredIgnorePatterns += "apps/bot/**"'],
  );
});

test("check-suppressions detects suppressions inside Astro attribute expressions", () => {
  const attrDiff = [
    "diff --git a/apps/site/src/pages/attr.astro b/apps/site/src/pages/attr.astro",
    "--- /dev/null",
    "+++ b/apps/site/src/pages/attr.astro",
    "@@ -0,0 +1,4 @@",
    "+<div title={",
    "+// @ts-ignore",
    "+bad",
    "+}>Don't</div>",
  ].join("\n");

  const attrHead = [
    "<div title={",
    "// @ts-ignore",
    "bad",
    "}>Don't</div>",
  ].join("\n");

  const attrFindings = findSuppressions(
    attrDiff,
    new Map([["apps/site/src/pages/attr.astro", attrHead]]),
  );

  assert.equal(attrFindings.length, 1);
  assert.equal(attrFindings[0]?.kind, "added");
  assert.equal(attrFindings[0]?.directive, "@ts-ignore");
  assert.equal(attrFindings[0]?.line, 2);

  const nestedAttrHead = [
    "<div data-x={`a ${1} b` + (",
    "/* oxlint-disable-next-line no-console */",
    "bad",
    ")}>ok</div>",
  ].join("\n");

  const nestedAttrDiff = [
    "diff --git a/apps/site/src/pages/nested.astro b/apps/site/src/pages/nested.astro",
    "--- /dev/null",
    "+++ b/apps/site/src/pages/nested.astro",
    "@@ -0,0 +1,4 @@",
    ...nestedAttrHead.split("\n").map((line) => `+${line}`),
  ].join("\n");

  const nestedFindings = findSuppressions(
    nestedAttrDiff,
    new Map([["apps/site/src/pages/nested.astro", nestedAttrHead]]),
  );

  assert.equal(nestedFindings.length, 1);
  assert.equal(nestedFindings[0]?.directive, "oxlint-disable-next-line no-console");
  assert.equal(nestedFindings[0]?.line, 2);

  const regexAttrHead = [
    `<div title={/[}]/.test("}") ? (`,
    `// @ts-ignore`,
    `bad`,
    `) : null}></div>`,
  ].join("\n");

  const regexAttrDiff = [
    "diff --git a/apps/site/src/pages/regex-attr.astro b/apps/site/src/pages/regex-attr.astro",
    "--- /dev/null",
    "+++ b/apps/site/src/pages/regex-attr.astro",
    "@@ -0,0 +1,4 @@",
    ...regexAttrHead.split("\n").map((line) => `+${line}`),
  ].join("\n");

  const regexAttrFindings = findSuppressions(
    regexAttrDiff,
    new Map([["apps/site/src/pages/regex-attr.astro", regexAttrHead]]),
  );

  assert.equal(regexAttrFindings.length, 1);
  assert.equal(regexAttrFindings[0]?.directive, "@ts-ignore");
  assert.equal(regexAttrFindings[0]?.line, 2);

  const rcdataAndJsxScriptHead = [
    "<title>{/* @ts-ignore */ ok}</title>",
    "<textarea>{",
    "// @ts-expect-error",
    "bad",
    "}</textarea>",
    "{true && <script is:inline>",
    "// @ts-ignore",
    "bad()",
    "</script>}",
  ].join("\n");

  const rcdataAndJsxScriptDiff = [
    "diff --git a/apps/site/src/pages/rcdata.astro b/apps/site/src/pages/rcdata.astro",
    "--- /dev/null",
    "+++ b/apps/site/src/pages/rcdata.astro",
    `@@ -0,0 +1,${rcdataAndJsxScriptHead.split("\n").length} @@`,
    ...rcdataAndJsxScriptHead.split("\n").map((line) => `+${line}`),
  ].join("\n");

  const rcdataFindings = findSuppressions(
    rcdataAndJsxScriptDiff,
    new Map([["apps/site/src/pages/rcdata.astro", rcdataAndJsxScriptHead]]),
  );

  assert.deepEqual(
    rcdataFindings.map((item) => `${item.directive}:${item.line}`),
    ["@ts-ignore:1", "@ts-expect-error:3", "@ts-ignore:7"],
  );
});

test("check-suppressions detects 100% renames into go/sh/tsconfig, Go backtick exposure, and tsconfig exclude additions", () => {
  const goRenameDiff = [
    "diff --git a/notes.txt b/tools/qm-uploader/smuggled.go",
    "similarity index 100%",
    "rename from notes.txt",
    "rename to tools/qm-uploader/smuggled.go",
  ].join("\n");

  const goRenameHead = [
    "package main",
    "func run() {",
    "  foo() //nolint:errcheck",
    "}",
  ].join("\n");

  const goRenameFindings = findSuppressions(
    goRenameDiff,
    new Map([["tools/qm-uploader/smuggled.go", goRenameHead]]),
  );

  assert.equal(goRenameFindings.length, 1);
  assert.equal(goRenameFindings[0]?.file, "tools/qm-uploader/smuggled.go");
  assert.equal(goRenameFindings[0]?.directive, "nolint:errcheck");
  assert.equal(goRenameFindings[0]?.line, 3);

  const goToGoRenameDiff = [
    "diff --git a/tools/qm-uploader/a.go b/tools/qm-uploader/b.go",
    "similarity index 100%",
    "rename from tools/qm-uploader/a.go",
    "rename to tools/qm-uploader/b.go",
  ].join("\n");

  assert.deepEqual(
    findSuppressions(goToGoRenameDiff, new Map([["tools/qm-uploader/b.go", goRenameHead]])),
    [],
  );

  const shRenameDiff = [
    "diff --git a/notes.txt b/addon/smuggled.sh",
    "similarity index 100%",
    "rename from notes.txt",
    "rename to addon/smuggled.sh",
  ].join("\n");

  const shRenameHead = [
    "#!/usr/bin/env bash",
    "# shellcheck disable=SC2086",
    "echo $1",
  ].join("\n");

  const shRenameFindings = findSuppressions(
    shRenameDiff,
    new Map([["addon/smuggled.sh", shRenameHead]]),
  );

  assert.equal(shRenameFindings.length, 1);
  assert.equal(shRenameFindings[0]?.file, "addon/smuggled.sh");
  assert.equal(shRenameFindings[0]?.line, 2);

  const shToShRenameDiff = [
    "diff --git a/addon/a.sh b/addon/b.sh",
    "similarity index 100%",
    "rename from addon/a.sh",
    "rename to addon/b.sh",
  ].join("\n");

  assert.deepEqual(
    findSuppressions(shToShRenameDiff, new Map([["addon/b.sh", shRenameHead]])),
    [],
  );

  const tsconfigRenameDiff = [
    "diff --git a/notes.txt b/apps/agent/tsconfig.json",
    "similarity index 100%",
    "rename from notes.txt",
    "rename to apps/agent/tsconfig.json",
  ].join("\n");

  const tsconfigRenameHead = [
    "{",
    '  "extends": "../../tsconfig.json",',
    '  "compilerOptions": {',
    '    "strict": false,',
    '    "plugins": []',
    "  },",
    '  "exclude": ["src/bad.ts"]',
    "}",
  ].join("\n");

  const tsconfigRenameFindings = findSuppressions(
    tsconfigRenameDiff,
    new Map([["apps/agent/tsconfig.json", tsconfigRenameHead]]),
  );

  assert.deepEqual(
    tsconfigRenameFindings.map((item) => item.directive).toSorted(),
    ['exclude += "src/bad.ts"', "plugins -= @effect/language-service", "strict: false"],
  );

  const goUnwrapBacktickDiff = [
    "diff --git a/tools/qm-uploader/raw.go b/tools/qm-uploader/raw.go",
    "--- a/tools/qm-uploader/raw.go",
    "+++ b/tools/qm-uploader/raw.go",
    "@@ -2,1 +2,0 @@",
    "-const doc = `",
    "@@ -4,1 +3,0 @@",
    "-`",
  ].join("\n");

  const goUnwrapBacktickHead = [
    "package main",
    "//nolint:errcheck",
  ].join("\n");

  const goUnwrapFindings = findSuppressions(
    goUnwrapBacktickDiff,
    new Map([["tools/qm-uploader/raw.go", goUnwrapBacktickHead]]),
  );

  assert.equal(goUnwrapFindings.length, 1);
  assert.equal(goUnwrapFindings[0]?.file, "tools/qm-uploader/raw.go");
  assert.equal(goUnwrapFindings[0]?.directive, "nolint:errcheck");
  assert.equal(goUnwrapFindings[0]?.line, 2);

  const tsconfigExcludeHead = [
    "{",
    '  "extends": "../../tsconfig.json",',
    '  "exclude": ["dist", "src/skip.ts"]',
    "}",
  ].join("\n");

  const tsconfigExcludeDiff = [
    "diff --git a/apps/agent/tsconfig.json b/apps/agent/tsconfig.json",
    "--- a/apps/agent/tsconfig.json",
    "+++ b/apps/agent/tsconfig.json",
    "@@ -3,1 +3,1 @@",
    '-  "exclude": ["dist"]',
    '+  "exclude": ["dist", "src/skip.ts"]',
  ].join("\n");

  const excludeFindings = findSuppressions(
    tsconfigExcludeDiff,
    new Map([["apps/agent/tsconfig.json", tsconfigExcludeHead]]),
  );

  assert.deepEqual(
    excludeFindings.map((item) => item.directive),
    ['exclude += "src/skip.ts"'],
  );

  const goUnwrapBlockCommentDiff = [
    "diff --git a/tools/qm-uploader/block.go b/tools/qm-uploader/block.go",
    "--- a/tools/qm-uploader/block.go",
    "+++ b/tools/qm-uploader/block.go",
    "@@ -2,1 +2,0 @@",
    "-/*",
    "@@ -4,1 +3,0 @@",
    "-*/",
  ].join("\n");

  const goUnwrapBlockCommentHead = [
    "package main",
    "//nolint:errcheck",
  ].join("\n");

  const goBlockFindings = findSuppressions(
    goUnwrapBlockCommentDiff,
    new Map([["tools/qm-uploader/block.go", goUnwrapBlockCommentHead]]),
  );

  assert.equal(goBlockFindings.length, 1);
  assert.equal(goBlockFindings[0]?.directive, "nolint:errcheck");
  assert.equal(goBlockFindings[0]?.line, 2);

  const goBacktickInBlockCommentHead = [
    "package main",
    "/*",
    "unmatched ` backtick inside block comment",
    "*/",
    "func f() { foo() //nolint:errcheck",
    "}",
  ].join("\n");

  const goBacktickInBlockCommentDiff = [
    "diff --git a/tools/qm-uploader/tick.go b/tools/qm-uploader/tick.go",
    "--- /dev/null",
    "+++ b/tools/qm-uploader/tick.go",
    "@@ -0,0 +1,6 @@",
    ...goBacktickInBlockCommentHead.split("\n").map((line) => `+${line}`),
  ].join("\n");

  const goBacktickInBlockFindings = findSuppressions(
    goBacktickInBlockCommentDiff,
    new Map([["tools/qm-uploader/tick.go", goBacktickInBlockCommentHead]]),
  );

  assert.equal(goBacktickInBlockFindings.length, 1);
  assert.equal(goBacktickInBlockFindings[0]?.directive, "nolint:errcheck");
  assert.equal(goBacktickInBlockFindings[0]?.line, 5);

  const crossConfigRenameDiff = [
    "diff --git a/.oxlintrc.json b/apps/agent/tsconfig.test.json",
    "similarity index 100%",
    "rename from .oxlintrc.json",
    "rename to apps/agent/tsconfig.test.json",
  ].join("\n");

  const crossConfigRenameHead = '{"exclude":["src/foo.ts"]}';

  assert.deepEqual(
    findSuppressions(
      crossConfigRenameDiff,
      new Map([["apps/agent/tsconfig.test.json", crossConfigRenameHead]]),
    ).map((item) => item.directive),
    ['exclude += "src/foo.ts"'],
  );

  const extensionlessBashToShDiff = [
    "diff --git a/scripts/tool b/scripts/tool.sh",
    "similarity index 100%",
    "rename from scripts/tool",
    "rename to scripts/tool.sh",
  ].join("\n");

  assert.deepEqual(
    findSuppressions(
      extensionlessBashToShDiff,
      new Map([["scripts/tool.sh", shRenameHead]]),
    ),
    [],
  );

  const unicodeTsconfigHead = [
    "{",
    '  "\\u0065xtends": "../../tsconfig.json",',
    '  "compilerOptions": {',
    '    "\\u0073trict": false,',
    '    "\\u0070lugins": []',
    "  },",
    '  "\\u0065xclude": ["src/bad.ts"]',
    "}",
  ].join("\n");

  const unicodeTsconfigDiff = [
    "diff --git a/apps/agent/tsconfig.unicode.json b/apps/agent/tsconfig.unicode.json",
    "--- /dev/null",
    "+++ b/apps/agent/tsconfig.unicode.json",
    "@@ -0,0 +1,8 @@",
    ...unicodeTsconfigHead.split("\n").map((line) => `+${line}`),
  ].join("\n");

  assert.deepEqual(
    findSuppressions(
      unicodeTsconfigDiff,
      new Map([["apps/agent/tsconfig.unicode.json", unicodeTsconfigHead]]),
    ).map((item) => item.directive).toSorted(),
    ['exclude += "src/bad.ts"', "plugins -= @effect/language-service", "strict: false"],
  );

  const unicodeValidPluginHead = [
    "{",
    '  "\\u0065xtends": "../../tsconfig.json",',
    '  "compilerOptions": {',
    '    "\\u0070lugins": [{ "\\u006eame": "@effect/language-service" }]',
    "  }",
    "}",
  ].join("\n");

  const unicodeValidPluginDiff = [
    "diff --git a/apps/agent/tsconfig.unicode-ok.json b/apps/agent/tsconfig.unicode-ok.json",
    "--- /dev/null",
    "+++ b/apps/agent/tsconfig.unicode-ok.json",
    "@@ -0,0 +1,6 @@",
    ...unicodeValidPluginHead.split("\n").map((line) => `+${line}`),
  ].join("\n");

  assert.deepEqual(
    findSuppressions(
      unicodeValidPluginDiff,
      new Map([["apps/agent/tsconfig.unicode-ok.json", unicodeValidPluginHead]]),
    ),
    [],
  );
});

test("hasDynamicImportCandidate avoids exponential backtracking on spaced static imports", () => {
  const spacedStatic = `import${" ".repeat(26)}{ Effect } from "effect";`;
  const startedAt = performance.now();
  const matched = hasDynamicImportCandidate(spacedStatic);
  const elapsedMs = performance.now() - startedAt;

  assert.equal(matched, false);
  assert.ok(elapsedMs < 100, `expected linear-time precheck (<100ms), took ${elapsedMs.toFixed(1)}ms`);
  assert.equal(hasDynamicImportCandidate('import // line comment\n/* block */ ("zod")'), true);
});
