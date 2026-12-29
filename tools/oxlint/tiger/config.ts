import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { Option, Schema } from "effect";

export const tigerBrowserServerFiles = [
  "apps/*/src/features/**",
  "apps/*/src/client/**",
  "apps/*/src/dev/features/**",
  "apps/*/src/dev/client/**",
  "apps/site/src/scripts/**",
] as const;

export const tigerFeatureFiles = [
  "apps/*/src/features/**",
  "apps/*/src/dev/features/**",
  "apps/site/src/scripts/**",
] as const;

export const tigerRuntimeSourceFiles = [
  "apps/*/src/**",
  "packages/*/src/**",
] as const;

export const tigerVendoredIgnorePatterns = [
  "tools/oxlint/tiger/oxlint-plugin-*.ts",
  "tools/oxlint/tiger/check-suppressions.ts",
] as const;

export function isTigerVendoredFile(file: string): boolean {
  return tigerVendoredIgnorePatterns.some((pattern) => path.posix.matchesGlob(file, pattern));
}

export const tigerJsPlugins = [
  { name: "effect-tests", specifier: "./tools/oxlint/tiger/oxlint-plugin-effect-tests.ts" },
  { name: "no-comments", specifier: "./tools/oxlint/tiger/oxlint-plugin-no-comments.ts" },
  { name: "tiger-boundaries", specifier: "./tools/oxlint/tiger/oxlint-plugin-boundaries.ts" },
  { name: "tiger-debt", specifier: "./tools/oxlint/tiger/oxlint-plugin-debt-ledger.ts" },
  { name: "tiger-local", specifier: "./tools/oxlint/tiger/local-no-switch.ts" },
  { name: "tiger-patterns", specifier: "./tools/oxlint/tiger/oxlint-plugin-patterns.ts" },
  { name: "tiger-d1", specifier: "./tools/oxlint/tiger/d1-boundary.ts" },
  { name: "tiger-discord", specifier: "./tools/oxlint/tiger/discord-rest-boundary.ts" },
  { name: "tiger-effect", specifier: "./tools/oxlint/tiger/effect-recovery.ts" },
  { name: "tiger-lifecycle", specifier: "./tools/oxlint/tiger/lifecycle-state.ts" },
  { name: "tiger-node", specifier: "./tools/oxlint/tiger/node-boundaries.ts" },
  { name: "tiger-output", specifier: "./tools/oxlint/tiger/error-output.ts" },
  { name: "tiger-runtime", specifier: "./tools/oxlint/tiger/promise-entry.ts" },
  { name: "tiger-schema", specifier: "./tools/oxlint/tiger/no-zod.ts" },
  { name: "tiger-tests", specifier: "./tools/oxlint/tiger/test-outcomes.ts" },
  { name: "tiger-types", specifier: "./tools/oxlint/tiger/boundary-types.ts" },
] as const;

export const tigerGlobalRules = {
  "effect-tests/no-manual-effect-runtime-in-tests": "error",
  "no-comments/directive-reason": "error",
  "no-comments/no-comments": "error",
  "tiger-boundaries/no-browser-globals-on-server": "error",
  "tiger-boundaries/no-core-adapters": "error",
  "tiger-boundaries/no-cross-layer-imports": "error",
  "tiger-boundaries/no-devtools-in-production": "error",
  "tiger-boundaries/no-hand-rolled-surface": "error",
  "tiger-debt/debt-ledger": "error",
  "tiger-patterns/acquire-release-constructs-in-acquire-body": "error",
  "tiger-patterns/contract-binding-matches-name": "error",
  "tiger-patterns/effect-try-needs-catch": "error",
  "tiger-patterns/effect-ui-view-boundaries": "error",
  "tiger-patterns/flag-removal-date": "error",
  "tiger-patterns/hoist-schema-compile": "error",
  "tiger-patterns/no-hand-rolled-hex": "error",
  "tiger-patterns/no-module-level-mutable-state": "error",
  "tiger-patterns/no-shared-pending-cache": "error",
  "tiger-patterns/no-sleep-in-loop": "error",
  "tiger-patterns/retain-needs-stage-policy": "error",
  "tiger-patterns/shared-waiters": "error",
  "tiger-patterns/tagged-error-no-message-only": "error",
  "tiger-patterns/watch-effect-actors": "error",
  "tiger-d1/no-d1-outside-store": "error",
  "tiger-discord/no-direct-rest": "error",
  "tiger-discord/no-origin-literal": "error",
  "tiger-effect/no-io-in-effect-promise": "error",
  "tiger-effect/no-silent-effect-recovery": "error",
  "tiger-lifecycle/fsm-only": "error",
  "tiger-lifecycle/ledger-writes": "error",
  "tiger-lifecycle/marker-scan": "error",
  "tiger-lifecycle/no-raw-state": "error",
  "tiger-lifecycle/single-writer": "error",
  "tiger-node/file-url-path": "error",
  "tiger-node/no-inline-shell": "error",
  "tiger-node/temp-dir-cleanup": "error",
  "tiger-output/no-foreign-error-output": "error",
  "tiger-runtime/no-core-import": "error",
  "tiger-runtime/no-promise-entry": "error",
  "tiger-runtime/no-reexport": "error",
  "tiger-schema/no-untyped-json-parse": "error",
  "tiger-schema/no-zod": "error",
  "tiger-tests/exact-outcome": "error",
  "tiger-types/no-wide-boundary-type": "error",
} as const;

export const tigerScopedRuleFiles = {
  "tiger-boundaries/no-browser-server-imports": tigerBrowserServerFiles,
  "tiger-boundaries/no-feature-transport": tigerFeatureFiles,
  "tiger-local/no-switch": tigerRuntimeSourceFiles,
} as const satisfies Record<string, readonly string[]>;

export const tigerScopedRules = [
  "tiger-boundaries/no-browser-server-imports",
  "tiger-boundaries/no-feature-transport",
  "tiger-local/no-switch",
] as const satisfies readonly (keyof typeof tigerScopedRuleFiles)[];

export const tigerAllRules: readonly string[] = [
  ...Object.keys(tigerGlobalRules),
  ...tigerScopedRules,
].toSorted((left, right) => left.localeCompare(right));

export const tigerRuleSet: ReadonlySet<string> = new Set(tigerAllRules);

export type BaselineMap = ReadonlyMap<string, ReadonlyMap<string, number>>;

const BaselineJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    rules: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Int)),
  }),
);

const decodeBaselineJson = Schema.decodeUnknownOption(BaselineJsonSchema);

const ruleCodePattern = /^(?<plugin>[^()]+)\((?<rule>[^()]+)\)$/u;

export function normalizeRuleCode(code: string): string {
  const match = ruleCodePattern.exec(code)?.groups;

  if (match?.plugin === undefined || match.rule === undefined) {
    return code;
  }

  return `${match.plugin}/${match.rule}`;
}

export function normalizeRepoFile(repoRoot: string, filename: string): string {
  return path.relative(repoRoot, path.resolve(repoRoot, filename)).split(path.sep).join("/");
}

export function parseBaselineText(text: string): Option.Option<BaselineMap> {
  const decoded = decodeBaselineJson(text);

  if (Option.isNone(decoded)) {
    return Option.none();
  }

  const rules = new Map<string, ReadonlyMap<string, number>>();

  for (const [rule, fileEntries] of Object.entries(decoded.value.rules)) {
    const counts = new Map<string, number>();

    for (const [file, count] of Object.entries(fileEntries)) {
      if (count < 0) {
        return Option.none();
      }

      if (count > 0) {
        counts.set(file, count);
      }
    }

    rules.set(rule, counts);
  }

  return Option.some(rules);
}

export interface TigerOverride {
  readonly files: string[];
  readonly rules: Record<string, "error" | "off">;
}

export function tigerScopeOverrides(): TigerOverride[] {
  return tigerScopedRules.map((rule) => {
    const rules: Record<string, "error" | "off"> = {};
    rules[rule] = "error";

    return {
      files: [...tigerScopedRuleFiles[rule]],
      rules,
    };
  });
}

function escapeGlobPath(file: string): string {
  return file.replaceAll(/[\\*?[\]{}()!]/gu, "\\$&");
}

export function loadTigerOverrides(baselinePath: string | URL): TigerOverride[] {
  const overrides = tigerScopeOverrides();

  if (process.env.TIGER_RATCHET === "1" || !existsSync(baselinePath)) {
    return overrides;
  }

  const parsed = parseBaselineText(readFileSync(baselinePath, "utf8"));

  if (Option.isNone(parsed)) {
    throw new Error(`Invalid Tiger baseline JSON at ${String(baselinePath)}. Fix: repair or regenerate it with \`npm run lint -- --record\`.`);
  }

  const disabled = "off" as const;

  for (const [rule, counts] of parsed.value) {
    if (counts.size === 0) {
      continue;
    }

    const rules: Record<string, "error" | "off"> = {};
    rules[rule] = disabled;
    overrides.push({ files: [...counts.keys()].map(escapeGlobPath), rules });
  }

  return overrides;
}
