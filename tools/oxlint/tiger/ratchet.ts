import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { Option, Schema } from "effect";

import {
  normalizeRepoFile,
  normalizeRuleCode,
  parseBaselineText,
  tigerAllRules,
  tigerGlobalRules,
  tigerRuleSet,
  tigerScopedRuleFiles,
  tigerScopedRules,
  type BaselineMap,
} from "./config.ts";

export type RatchetMode = "check" | "record" | "update";

export interface RawDiagnostic {
  readonly code: string | undefined;
  readonly message: string;
  readonly severity: string;
  readonly filename: string;
  readonly line: number;
  readonly column: number;
}

export interface CountChange {
  readonly rule: string;
  readonly file: string;
  readonly expected: number;
  readonly actual: number;
}

export interface EvaluateInput {
  readonly diagnostics: readonly RawDiagnostic[];
  readonly baseline: BaselineMap;
  readonly ratchetedRules: ReadonlySet<string>;
  readonly allRules: readonly string[];
  readonly scopedTargets: readonly string[];
  readonly mode: RatchetMode;
}

export interface RatchetEvaluation {
  readonly unratcheted: readonly RawDiagnostic[];
  readonly regressions: readonly CountChange[];
  readonly improvements: readonly CountChange[];
  readonly regressingDiagnostics: readonly RawDiagnostic[];
  readonly totalObserved: number;
  readonly nextBaseline: BaselineMap;
}

const OxlintReportSchema = Schema.fromJsonString(
  Schema.Struct({
    diagnostics: Schema.Array(
      Schema.Struct({
        code: Schema.optionalKey(Schema.NullOr(Schema.String)),
        message: Schema.String,
        severity: Schema.String,
        filename: Schema.String,
        labels: Schema.Array(
          Schema.Struct({
            span: Schema.Struct({
              line: Schema.Int,
              column: Schema.Int,
            }),
          }),
        ),
      }),
    ),
    number_of_files: Schema.optionalKey(Schema.Int),
  }),
);

const decodeOxlintReport = Schema.decodeUnknownOption(OxlintReportSchema);

const passthroughFlags = new Set([
  "-h",
  "--help",
  "-V",
  "--version",
  "--fix",
  "--fix-suggestions",
  "--fix-dangerously",
  "--init",
  "--lsp",
  "--print-config",
  "--rules",
]);

const forwardedValueFlags = new Set(["--threads", "--tsconfig"]);

const forwardedBoolFlags = new Set([
  "--no-error-on-unmatched-pattern",
  "--no-ignore",
  "--report-unused-disable-directives",
]);

const defaultConfigNames = [
  "oxlint.config.ts",
  "oxlint.config.mjs",
  "oxlint.config.cjs",
  "oxlint.config.js",
  ".oxlintrc.json",
  ".oxlintrc.jsonc",
] as const;

const RuleSeveritySchema = Schema.Union([Schema.String, Schema.Number]);

const isRuleSeverity = Schema.is(RuleSeveritySchema);

const RuleEntrySchema = Schema.Union([
  RuleSeveritySchema,
  Schema.Array(Schema.Json),
]);

const LoadedRootConfigSchema = Schema.Struct({
  rules: Schema.optionalKey(Schema.Record(Schema.String, RuleEntrySchema)),
  overrides: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        files: Schema.optionalKey(Schema.Array(Schema.String)),
        excludeFiles: Schema.optionalKey(Schema.Array(Schema.String)),
        rules: Schema.optionalKey(Schema.Record(Schema.String, RuleEntrySchema)),
      }),
    ),
  ),
});

const LoadedRootConfigJsonSchema = Schema.fromJsonString(LoadedRootConfigSchema);

const decodeLoadedRootConfigJson = Schema.decodeUnknownOption(LoadedRootConfigJsonSchema);

const isString = Schema.is(Schema.String);

const rootConfigLoaderScript = [
  'import { pathToFileURL } from "node:url";',
  'const send = typeof process.send === "function" ? process.send.bind(process) : null;',
  'const disconnect = typeof process.disconnect === "function" ? process.disconnect.bind(process) : null;',
  "delete process.send;",
  "delete process.disconnect;",
  "const file = process.argv[1];",
  "const nonce = process.argv[2];",
  "process.argv.splice(2, 1);",
  "if (!send || !nonce) process.exit(3);",
  "const mod = await import(pathToFileURL(file).href);",
  'if (!Object.prototype.hasOwnProperty.call(mod, "default")) process.exit(3);',
  "const raw = mod.default;",
  'if (!raw || typeof raw !== "object" || Array.isArray(raw)) process.exit(3);',
  "const pickRules = (rules) => {",
  '  if (!rules || typeof rules !== "object" || Array.isArray(rules)) return rules;',
  "  const out = {};",
  "  for (const [k, v] of Object.entries(rules)) {",
  "    if (v === undefined) continue;",
  "    out[k] = Array.isArray(v) ? [v[0]] : v;",
  "  }",
  "  return out;",
  "};",
  "const pickOverrides = (overrides) => {",
  "  if (overrides === undefined) return undefined;",
  "  if (!Array.isArray(overrides)) return overrides;",
  "  return overrides.map((entry) => {",
  '    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;',
  "    return {",
  '      ...(entry.files !== undefined ? { files: entry.files } : {}),',
  '      ...(entry.excludeFiles !== undefined ? { excludeFiles: entry.excludeFiles } : {}),',
  '      ...(entry.rules !== undefined ? { rules: pickRules(entry.rules) } : {}),',
  "    };",
  "  });",
  "};",
  "const payload = {",
  '  ...(raw.rules !== undefined ? { rules: pickRules(raw.rules) } : {}),',
  '  ...(raw.overrides !== undefined ? { overrides: pickOverrides(raw.overrides) } : {}),',
  "};",
  "send(JSON.stringify({ nonce, payload }), () => {",
  "  if (disconnect) disconnect();",
  "});",
].join("\n");

const LoadedRootConfigEnvelopeSchema = Schema.fromJsonString(
  Schema.Struct({
    nonce: Schema.String,
    payload: LoadedRootConfigSchema,
  }),
);

const decodeLoadedRootConfigEnvelope = Schema.decodeUnknownOption(LoadedRootConfigEnvelopeSchema);

export type LoadedRootConfig = Schema.Schema.Type<typeof LoadedRootConfigSchema>;

const defaultRepoRoot = path.resolve(import.meta.dirname, "../../..");

const defaultBaselineRelative = "tools/oxlint/tiger/baseline.json";

const defaultOxlintBin = path.join(defaultRepoRoot, "node_modules/.bin/oxlint");

const defaultBaseRef = "origin/main";

const baseWrapperConfigName = ".tiger-base-oxlint.config.mjs";

const lsTreeEntryPattern = /^(?<mode>\d+)\s+(?<type>\S+)\s+(?<oid>[0-9a-f]+)\t(?<entryPath>[\s\S]+)$/u;

const gitMaxBuffer = 64 * 1024 * 1024;

interface GitResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly detail: string;
}

export type BaseBaselineLookup =
  | { readonly kind: "skipped" }
  | { readonly kind: "missing"; readonly mergeBase: string; readonly ref: string }
  | {
      readonly kind: "loaded";
      readonly repoTopLevel: string;
      readonly mergeBase: string;
      readonly ref: string;
      readonly baseline: BaselineMap;
    }
  | { readonly kind: "error"; readonly message: string };

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareChanges(left: CountChange, right: CountChange): number {
  const ruleOrder = compareStrings(left.rule, right.rule);

  if (ruleOrder !== 0) {
    return ruleOrder;
  }

  return compareStrings(left.file, right.file);
}

function compareDiagnostics(left: RawDiagnostic, right: RawDiagnostic): number {
  const fileOrder = compareStrings(left.filename, right.filename);

  if (fileOrder !== 0) {
    return fileOrder;
  }

  if (left.line !== right.line) {
    return left.line - right.line;
  }

  if (left.column !== right.column) {
    return left.column - right.column;
  }

  return compareStrings(left.message, right.message);
}

export function isInScope(file: string, scopedTargets: readonly string[]): boolean {
  if (scopedTargets.length === 0) {
    return true;
  }

  for (const target of scopedTargets) {
    if (file === target || file.startsWith(`${target}/`)) {
      return true;
    }
  }

  return false;
}

function countDiagnostic(counts: Map<string, Map<string, number>>, rule: string, file: string): void {
  const files = counts.get(rule) ?? new Map<string, number>();
  files.set(file, (files.get(file) ?? 0) + 1);
  counts.set(rule, files);
}

const formatChange = (change: CountChange) =>
  `  ${change.rule} ${change.file}: ${change.expected} -> ${change.actual}`;

function diagnosticKey(rule: string, file: string): string {
  return `${rule}\0${file}`;
}

function sortedCountMap(source: ReadonlyMap<string, number>): ReadonlyMap<string, number> {
  const entries = [...source.entries()].toSorted(([left], [right]) => compareStrings(left, right));
  const sorted = new Map<string, number>();

  for (const [file, count] of entries) {
    if (count > 0) {
      sorted.set(file, count);
    }
  }

  return sorted;
}

export function evaluateRatchet(input: EvaluateInput): RatchetEvaluation {
  const unratcheted: RawDiagnostic[] = [];
  const actualByRule = new Map<string, Map<string, number>>();
  const diagnosticsByKey = new Map<string, RawDiagnostic[]>();
  let totalObserved = 0;

  for (const diagnostic of input.diagnostics) {
    const normalizedRule =
      diagnostic.code === undefined || diagnostic.code === ""
        ? undefined
        : normalizeRuleCode(diagnostic.code);

    if (normalizedRule === undefined || !input.ratchetedRules.has(normalizedRule)) {
      unratcheted.push(diagnostic);
      continue;
    }

    totalObserved += 1;
    countDiagnostic(actualByRule, normalizedRule, diagnostic.filename);
    const key = diagnosticKey(normalizedRule, diagnostic.filename);
    const list = diagnosticsByKey.get(key);

    const normalizedDiagnostic: RawDiagnostic = {
      code: normalizedRule,
      message: diagnostic.message,
      severity: diagnostic.severity,
      filename: diagnostic.filename,
      line: diagnostic.line,
      column: diagnostic.column,
    };

    if (list === undefined) {
      diagnosticsByKey.set(key, [normalizedDiagnostic]);
    } else {
      list.push(normalizedDiagnostic);
    }
  }

  const regressions: CountChange[] = [];
  const improvements: CountChange[] = [];
  const knownRules = new Set(input.allRules);

  for (const rule of input.allRules) {
    const expectedFiles = input.baseline.get(rule) ?? new Map<string, number>();
    const actualFiles = actualByRule.get(rule) ?? new Map<string, number>();
    const files = new Set<string>([...expectedFiles.keys(), ...actualFiles.keys()]);

    for (const file of files) {
      const expected = expectedFiles.get(file) ?? 0;
      const actual = actualFiles.get(file) ?? 0;

      if (actual > expected) {
        regressions.push({ rule, file, expected, actual });
      } else if (actual < expected && isInScope(file, input.scopedTargets)) {
        improvements.push({ rule, file, expected, actual });
      }
    }
  }

  for (const [rule, expectedFiles] of input.baseline) {
    if (knownRules.has(rule)) {
      continue;
    }

    for (const [file, expected] of expectedFiles) {
      if (expected > 0 && isInScope(file, input.scopedTargets)) {
        improvements.push({ rule, file, expected, actual: 0 });
      }
    }
  }

  regressions.sort(compareChanges);
  improvements.sort(compareChanges);
  unratcheted.sort(compareDiagnostics);

  const regressingDiagnostics: RawDiagnostic[] = [];

  for (const regression of regressions) {
    const entries = diagnosticsByKey.get(diagnosticKey(regression.rule, regression.file));

    if (entries !== undefined) {
      for (const entry of entries) {
        regressingDiagnostics.push(entry);
      }
    }
  }

  regressingDiagnostics.sort(compareDiagnostics);

  const nextBaseline = new Map<string, ReadonlyMap<string, number>>();
  const sortedRules = [...input.allRules].toSorted(compareStrings);

  for (const rule of sortedRules) {
    const expectedFiles = input.baseline.get(rule) ?? new Map<string, number>();
    const actualFiles = actualByRule.get(rule) ?? new Map<string, number>();
    const merged = new Map<string, number>();

    if (input.mode === "record") {
      for (const [file, count] of expectedFiles) {
        if (!isInScope(file, input.scopedTargets) && count > 0) {
          merged.set(file, count);
        }
      }

      for (const [file, count] of actualFiles) {
        if (count > 0) {
          merged.set(file, count);
        }
      }
    } else {
      for (const [file, count] of expectedFiles) {
        if (count > 0) {
          merged.set(file, count);
        }
      }

      for (const improvement of improvements) {
        if (improvement.rule !== rule) {
          continue;
        }

        if (improvement.actual === 0) {
          merged.delete(improvement.file);
        } else {
          merged.set(improvement.file, improvement.actual);
        }
      }
    }

    nextBaseline.set(rule, sortedCountMap(merged));
  }

  return {
    unratcheted,
    regressions,
    improvements,
    regressingDiagnostics,
    totalObserved,
    nextBaseline,
  };
}

export function serializeBaseline(rules: BaselineMap): string {
  const sortedRules = [...rules.keys()].toSorted(compareStrings);
  const serializedRules: Record<string, Record<string, number>> = {};

  for (const rule of sortedRules) {
    const counts = rules.get(rule);
    const serializedFiles: Record<string, number> = {};

    if (counts !== undefined) {
      const sortedFiles = [...counts.keys()].toSorted(compareStrings);

      for (const file of sortedFiles) {
        const count = counts.get(file);

        if (count !== undefined && count > 0) {
          serializedFiles[file] = count;
        }
      }
    }

    serializedRules[rule] = serializedFiles;
  }

  return `${JSON.stringify({ version: 1, rules: serializedRules }, null, 2)}\n`;
}

export function findBaselineIncreases(base: BaselineMap, candidate: BaselineMap): readonly CountChange[] {
  const increases: CountChange[] = [];

  for (const [rule, candidateFiles] of candidate) {
    const baseFiles = base.get(rule);

    for (const [file, actual] of candidateFiles) {
      const expected = baseFiles?.get(file) ?? 0;

      if (actual > expected) {
        increases.push({ rule, file, expected, actual });
      }
    }
  }

  increases.sort(compareChanges);

  return increases;
}

export function parseRenames(nameStatus: string): ReadonlyMap<string, string> {
  const fields = nameStatus.split("\0");
  const renames = new Map<string, string>();

  for (let index = 0; index + 2 < fields.length; index += 3) {
    const from = fields[index + 1];
    const to = fields[index + 2];

    if (fields[index]?.startsWith("R") && from !== undefined && to !== undefined) {
      renames.set(from, to);
    }
  }

  return renames;
}

export function applyRenames(base: BaselineMap, renames: ReadonlyMap<string, string>): BaselineMap {
  const renamed = new Map<string, ReadonlyMap<string, number>>();

  for (const [rule, files] of base) {
    const counts = new Map<string, number>();

    for (const [file, count] of files) {
      const target = renames.get(file) ?? file;

      counts.set(target, (counts.get(target) ?? 0) + count);
    }

    renamed.set(rule, counts);
  }

  return renamed;
}

export function findIntroducedRules(
  base: BaselineMap,
  candidate: BaselineMap,
  ratchetedRules: ReadonlySet<string>,
): ReadonlySet<string> {
  const introduced = new Set<string>();

  for (const [rule, candidateFiles] of candidate) {
    if (ratchetedRules.has(rule) && !base.has(rule) && candidateFiles.size > 0) {
      introduced.add(rule);
    }
  }

  return introduced;
}

function runGit(cwd: string, args: readonly string[], env?: NodeJS.ProcessEnv): GitResult {
  const result = spawnSync("git", [...args], {
    cwd,
    encoding: "utf8",
    env,
    maxBuffer: gitMaxBuffer,
  });

  if (result.error !== undefined || result.status !== 0) {
    const detail = result.error?.message ?? (result.stderr ?? "").trim();

    return { ok: false, stdout: "", detail };
  }

  return { ok: true, stdout: result.stdout ?? "", detail: "" };
}

function isOutsideRoot(relativePath: string): boolean {
  return (
    relativePath === "" ||
    relativePath === "." ||
    relativePath === ".." ||
    relativePath.startsWith("../") ||
    path.isAbsolute(relativePath)
  );
}

function hasZeroBaselineDebt(baseline: BaselineMap): boolean {
  for (const counts of baseline.values()) {
    if (counts.size > 0) {
      return false;
    }
  }

  return true;
}

function readBaselineAtCommit(
  repoRoot: string,
  mergeBase: string,
  ref: string,
  relativeBaseline: string,
): BaseBaselineLookup {
  const lsTree = runGit(repoRoot, ["ls-tree", "-z", mergeBase, "--", relativeBaseline]);

  if (!lsTree.ok) {
    return {
      kind: "error",
      message: `Could not inspect ${relativeBaseline} at merge base ${mergeBase}. ${lsTree.detail}`.trim(),
    };
  }

  const entries = lsTree.stdout.split("\0").filter((entry) => entry.length > 0);

  if (entries.length === 0) {
    return { kind: "missing", mergeBase, ref };
  }

  if (entries.length !== 1) {
    return {
      kind: "error",
      message: `Expected one git tree entry for ${relativeBaseline} at merge base ${mergeBase}, found ${entries.length}.`,
    };
  }

  const match = lsTreeEntryPattern.exec(entries[0] ?? "")?.groups;
  const mode = match?.mode;
  const type = match?.type;
  const oid = match?.oid;
  const entryPath = match?.entryPath;

  if (
    type !== "blob" ||
    (mode !== "100644" && mode !== "100755") ||
    oid === undefined ||
    entryPath !== relativeBaseline
  ) {
    return {
      kind: "error",
      message: `Baseline path ${relativeBaseline} at merge base ${mergeBase} is not a regular file.`,
    };
  }

  const blob = runGit(repoRoot, ["cat-file", "blob", oid]);

  if (!blob.ok) {
    return {
      kind: "error",
      message: `Could not read ${relativeBaseline} at merge base ${mergeBase}. ${blob.detail}`.trim(),
    };
  }

  const decoded = parseBaselineText(blob.stdout);

  if (Option.isNone(decoded)) {
    return {
      kind: "error",
      message: `Baseline file ${relativeBaseline} at merge base ${mergeBase} is not valid Tiger baseline JSON.`,
    };
  }

  const renames = runGit(repoRoot, ["diff", "-M", "--name-status", "-z", "--diff-filter=R", mergeBase]);

  if (!renames.ok) {
    return {
      kind: "error",
      message: `Could not list renamed files since merge base ${mergeBase}. ${renames.detail}`.trim(),
    };
  }

  return {
    kind: "loaded",
    repoTopLevel: repoRoot,
    mergeBase,
    ref,
    baseline: applyRenames(decoded.value, parseRenames(renames.stdout)),
  };
}

function repoRelativeBaseline(realTopLevel: string, baselinePath: string): string {
  const realDir = realpathSync(path.dirname(baselinePath));

  return normalizeRepoFile(realTopLevel, path.join(realDir, path.basename(baselinePath)));
}

function failOrSkip(strict: boolean, message: string): BaseBaselineLookup {
  return strict ? { kind: "error", message } : { kind: "skipped" };
}

export function resolveBaseBaseline(
  repoRoot: string,
  baselinePath: string,
  explicitBaseRef: string | undefined,
): BaseBaselineLookup {
  const strict = explicitBaseRef !== undefined;
  const targetRef = explicitBaseRef ?? defaultBaseRef;

  if (strict && explicitBaseRef.startsWith("-")) {
    return { kind: "error", message: `Invalid --base-ref value: ${explicitBaseRef}.` };
  }

  const topLevel = runGit(repoRoot, ["rev-parse", "--show-toplevel"]);

  if (!topLevel.ok) {
    return failOrSkip(
      strict,
      `Could not locate a git repository for ${repoRoot} to resolve --base-ref ${targetRef}. ${topLevel.detail}`.trim(),
    );
  }

  const realTopLevel = realpathSync(topLevel.stdout.trim());

  if (!strict && realTopLevel !== realpathSync(repoRoot)) {
    return { kind: "skipped" };
  }

  const relativeBaseline = repoRelativeBaseline(realTopLevel, baselinePath);

  if (isOutsideRoot(relativeBaseline)) {
    return failOrSkip(
      strict,
      `Baseline file ${baselinePath} is outside git repository ${realTopLevel}; cannot compare against --base-ref ${targetRef}.`,
    );
  }

  const resolvedRef = runGit(realTopLevel, ["rev-parse", "--verify", "--quiet", `${targetRef}^{commit}`]);

  if (!resolvedRef.ok) {
    return failOrSkip(strict, `Could not resolve --base-ref ${targetRef} in ${realTopLevel}.`);
  }

  const mergeBase = runGit(realTopLevel, ["merge-base", resolvedRef.stdout.trim(), "HEAD"]);

  if (!mergeBase.ok) {
    return failOrSkip(
      strict,
      `Could not find merge base between ${targetRef} and HEAD in ${realTopLevel}. Ensure full git history is fetched (for example, fetch-depth: 0).`,
    );
  }

  const mergeBaseSha = mergeBase.stdout.trim();

  return readBaselineAtCommit(realTopLevel, mergeBaseSha, targetRef, relativeBaseline);
}

interface ParsedCliArgs {
  readonly mode: RatchetMode;
  readonly root: string;
  readonly baselinePath: string;
  readonly baseRef: string | undefined;
  readonly configPath: string | undefined;
  readonly denyWarnings: boolean;
  readonly quiet: boolean;
  readonly forwardedFlags: readonly string[];
  readonly targets: readonly string[];
}

type ParseResult =
  | { readonly ok: true; readonly value: ParsedCliArgs }
  | { readonly ok: false; readonly message: string };

function parseCliArgs(argv: readonly string[], cwd: string): ParseResult {
  let mode: RatchetMode = "check";
  let modeCount = 0;
  let root = defaultRepoRoot;
  let baselineArg: string | undefined;
  let baseRefArg: string | undefined;
  let configArg: string | undefined;
  let denyWarnings = false;
  let quiet = false;
  const forwardedFlags: string[] = [];
  const targets: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    if (arg === undefined) {
      continue;
    }

    if (arg === "--update") {
      mode = "update";
      modeCount += 1;
      continue;
    }

    if (arg === "--record") {
      mode = "record";
      modeCount += 1;
      continue;
    }

    if (arg === "--check") {
      mode = "check";
      modeCount += 1;
      continue;
    }

    if (arg === "--deny-warnings") {
      denyWarnings = true;
      continue;
    }

    if (arg === "--disable-nested-config") {
      continue;
    }

    if (arg === "--quiet") {
      quiet = true;
      continue;
    }

    const eqIndex = arg.indexOf("=");
    const flagName = eqIndex === -1 ? arg : arg.slice(0, eqIndex);

    if (flagName === "--root" || flagName === "--baseline" || flagName === "--base-ref" || flagName === "--config") {
      const value = eqIndex === -1 ? argv[index + 1] : arg.slice(eqIndex + 1);

      if (value === undefined || value === "") {
        return { ok: false, message: `Missing value for ${flagName}.` };
      }

      if (flagName === "--base-ref") {
        if (value.startsWith("-")) return { ok: false, message: `Invalid value for --base-ref: ${value}.` };
        baseRefArg = value;
      } else if (flagName === "--root") {
        root = path.resolve(cwd, value);
      } else if (flagName === "--baseline") {
        baselineArg = path.resolve(cwd, value);
      } else {
        configArg = path.resolve(cwd, value);
      }

      if (eqIndex === -1) index += 1;
      continue;
    }

    if (forwardedBoolFlags.has(arg)) {
      forwardedFlags.push(arg);
      continue;
    }

    if (forwardedValueFlags.has(flagName)) {
      forwardedFlags.push(arg);

      if (eqIndex === -1) {
        const value = argv[index + 1];

        if (value === undefined) {
          return { ok: false, message: `Missing value for ${flagName}.` };
        }

        forwardedFlags.push(value);
        index += 1;
      }

      continue;
    }

    if (arg.startsWith("-")) {
      return { ok: false, message: `Unknown option: ${arg}.` };
    }

    targets.push(arg);
  }

  if (modeCount > 1) {
    return { ok: false, message: "Use only one of --check, --update, or --record." };
  }

  if (mode === "record" && baseRefArg !== undefined) {
    return { ok: false, message: "Cannot combine --base-ref with --record." };
  }

  const baselinePath = baselineArg ?? path.join(root, defaultBaselineRelative);

  return {
    ok: true,
    value: {
      mode,
      root,
      baselinePath,
      baseRef: baseRefArg,
      configPath: configArg,
      denyWarnings,
      quiet,
      forwardedFlags,
      targets,
    },
  };
}

function resolveOxlintBin(repoRoot: string): string {
  const local = path.join(repoRoot, "node_modules/.bin/oxlint");

  return existsSync(local) ? local : defaultOxlintBin;
}

function isRuleDisabled(severity: string | number): boolean {
  return severity === "off" || severity === "allow" || severity === 0;
}

function isRuleEnabled(severity: string | number): boolean {
  return severity === "error" || severity === "deny" || severity === 2;
}

function isWarningSeverity(severity: string): boolean {
  const normalized = severity.toLowerCase();

  return normalized === "warning" || normalized === "warn";
}

function normalizeGlobPattern(pattern: string): string {
  return pattern.replace(/^\.\//u, "");
}

function globCoversPattern(candidate: string, required: string): boolean {
  if (candidate.startsWith("!")) {
    return false;
  }

  if (candidate === required || candidate === "**") {
    return true;
  }

  if (candidate.endsWith("/**")) {
    const prefix = candidate.slice(0, -3);

    return required === prefix || required.startsWith(`${prefix}/`);
  }

  return false;
}

function resolveRootConfig(repoRoot: string, explicitConfig: string | undefined): string | undefined {
  if (explicitConfig !== undefined) {
    return existsSync(explicitConfig) ? explicitConfig : undefined;
  }

  for (const name of defaultConfigNames) {
    const candidate = path.join(repoRoot, name);

    if (existsSync(candidate)) {
      return candidate;
    }
  }

  return undefined;
}

function extractRuleSeverity(entry: string | number | readonly Schema.Json[] | undefined): string | number | undefined {
  if (entry === undefined) {
    return undefined;
  }

  if (isRuleSeverity(entry)) {
    return entry;
  }

  const first = entry[0];

  return first !== undefined && isRuleSeverity(first) ? first : undefined;
}

export function validateRootConfigObject(configPath: string, config: LoadedRootConfig): string | undefined {
  const rules = config.rules ?? {};
  const overrides = config.overrides ?? [];
  const problems: string[] = [];

  for (const rule of Object.keys(tigerGlobalRules)) {
    const severity = extractRuleSeverity(rules[rule]);

    if (severity === undefined || isRuleDisabled(severity) || !isRuleEnabled(severity)) {
      problems.push(`${rule} (${severity === undefined ? "missing" : String(severity)})`);
    }
  }

  for (const rule of tigerScopedRules) {
    const rootSeverity = extractRuleSeverity(rules[rule]);

    if (rootSeverity !== undefined && isRuleDisabled(rootSeverity)) {
      problems.push(`${rule} (${String(rootSeverity)})`);
      continue;
    }

    if (rootSeverity !== undefined && isRuleEnabled(rootSeverity)) {
      continue;
    }

    const enablingOverrides = overrides.filter((override) => {
      const overrideSeverity = extractRuleSeverity(override.rules?.[rule]);

      return overrideSeverity !== undefined && isRuleEnabled(overrideSeverity);
    });

    if (enablingOverrides.length === 0) {
      problems.push(`${rule} (missing)`);
      continue;
    }

    const effectiveFiles: string[] = [];

    for (const override of enablingOverrides) {
      const files = override.files ?? [];
      const excludeFiles = override.excludeFiles ?? [];

      if (excludeFiles.length > 0 || files.some((pattern) => pattern.startsWith("!"))) {
        continue;
      }

      for (const pattern of files) {
        effectiveFiles.push(normalizeGlobPattern(pattern));
      }
    }

    const missingScope = tigerScopedRuleFiles[rule].filter((required) => {
      const normalized = normalizeGlobPattern(required);

      return !effectiveFiles.some((candidate) => globCoversPattern(candidate, normalized));
    });

    if (missingScope.length > 0) {
      problems.push(`${rule} (missing scope: ${missingScope.join(", ")})`);
    }
  }

  for (let index = 0; index < overrides.length; index += 1) {
    const override = overrides[index];

    if (override?.rules === undefined) {
      continue;
    }

    for (const [rule, rawSeverity] of Object.entries(override.rules)) {
      const severity = extractRuleSeverity(rawSeverity);

      if (tigerRuleSet.has(rule) && (severity === undefined || !isRuleEnabled(severity))) {
        problems.push(`${rule} (override[${index}]=${String(severity)})`);
      }
    }
  }

  if (problems.length > 0) {
    return `Ratchet failed: root Oxlint config ${configPath} disables, narrows, or omits ratcheted rule(s): ${problems.join(", ")}.`;
  }

  return undefined;
}

async function loadRootConfigIsolated(
  configPath: string,
  repoRoot: string,
): Promise<{ readonly ok: true; readonly config: LoadedRootConfig } | { readonly ok: false; readonly message: string }> {
  if (path.extname(configPath) === ".json") {
    try {
      const decoded = decodeLoadedRootConfigJson(readFileSync(configPath, "utf8"));

      return Option.isSome(decoded)
        ? { ok: true, config: decoded.value }
        : { ok: false, message: `Root Oxlint config ${configPath} has an unsupported rule configuration.` };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);

      return { ok: false, message: `Could not load root Oxlint config ${configPath}. ${detail}`.trim() };
    }
  }

  return new Promise((resolve) => {
    const nonce = crypto.randomUUID();

    const child = spawn(process.execPath, ["--input-type=module", "-e", rootConfigLoaderScript, configPath, nonce], {
      cwd: repoRoot,
      env: { ...process.env, TIGER_RATCHET: "1" },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let payload: string | undefined;
    let messageCount = 0;

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });

    child.on("message", (message) => {
      messageCount += 1;

      if (messageCount === 1 && isString(message)) {
        payload = message;
      } else {
        payload = undefined;
      }
    });

    child.on("error", (error) => {
      resolve({
        ok: false,
        message: `Could not load root Oxlint config ${configPath}. ${error.message}`.trim(),
      });
    });

    child.on("close", (status) => {
      if (status !== 0 || messageCount !== 1 || payload === undefined) {
        const stderr = Buffer.concat(stderrChunks).toString("utf8");
        const stdout = Buffer.concat(stdoutChunks).toString("utf8");

        const detail = [stderr, stdout]
          .filter((part) => part.trim() !== "")
          .join("\n")
          .slice(0, 1000);

        resolve({
          ok: false,
          message: `Could not load root Oxlint config ${configPath} (status ${String(status)}). ${detail}`.trim(),
        });

        return;
      }

      const decoded = decodeLoadedRootConfigEnvelope(payload);

      if (Option.isNone(decoded) || decoded.value.nonce !== nonce) {
        resolve({
          ok: false,
          message: `Root Oxlint config ${configPath} has an unsupported rule configuration.`,
        });

        return;
      }

      resolve({ ok: true, config: decoded.value.payload });
    });
  });
}

async function validateRootConfig(repoRoot: string, explicitConfig: string | undefined): Promise<string | undefined> {
  const configPath = resolveRootConfig(repoRoot, explicitConfig);

  if (configPath === undefined) {
    const target = explicitConfig ?? repoRoot;

    return `Root Oxlint config not found at ${target}.`;
  }

  const loaded = await loadRootConfigIsolated(configPath, repoRoot);

  if (!loaded.ok) {
    return loaded.message;
  }

  return validateRootConfigObject(configPath, loaded.config);
}

function formatDiagnostic(diagnostic: RawDiagnostic): string {
  const label = diagnostic.code ?? "syntax";

  return `${diagnostic.filename}:${diagnostic.line}:${diagnostic.column} [${label}] ${diagnostic.message}`;
}

interface DecodedOxlintReport {
  readonly diagnostics: readonly RawDiagnostic[];
  readonly fileCount: number;
}

type OxlintRunResult =
  | { readonly ok: true; readonly report: DecodedOxlintReport }
  | { readonly ok: false; readonly message: string };

function runOxlintReport(oxlintBin: string, cwd: string, args: readonly string[]): Promise<OxlintRunResult> {
  return new Promise((resolve) => {
    const child = spawn(oxlintBin, [...args], {
      cwd,
      env: { ...process.env, TIGER_RATCHET: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });

    child.on("error", (error) => {
      resolve({
        ok: false,
        message: `Oxlint failed before the ratchet could run (status null). ${error.message}`.trim(),
      });
    });

    child.on("close", (status) => {
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      const report = decodeOxlintReport(stdout);

      if ((status !== 0 && status !== 1) || Option.isNone(report)) {
        const detail = [stderr, stdout]
          .filter((part) => part.trim() !== "")
          .join("\n")
          .slice(0, 1000);

        resolve({
          ok: false,
          message: `Oxlint failed before the ratchet could run (status ${String(status)}). ${detail}`.trim(),
        });

        return;
      }

      const diagnostics: RawDiagnostic[] = report.value.diagnostics.map((item) => {
        const span = item.labels[0]?.span;

        return {
          code: item.code ?? undefined,
          message: item.message,
          severity: item.severity,
          filename: normalizeRepoFile(cwd, item.filename),
          line: span?.line ?? 1,
          column: span?.column ?? 1,
        };
      });

      resolve({ ok: true, report: { diagnostics, fileCount: report.value.number_of_files ?? 0 } });
    });
  });
}

function hasCandidateFileInTree(
  baseRoot: string,
  candidate: BaselineMap,
  introducedRules: ReadonlySet<string>,
): boolean {
  for (const rule of introducedRules) {
    const files = candidate.get(rule);

    if (files === undefined) {
      continue;
    }

    for (const file of files.keys()) {
      if (!isOutsideRoot(file) && existsSync(path.join(baseRoot, file))) {
        return true;
      }
    }
  }

  return false;
}

function writeBaseWrapperConfig(baseRoot: string, headConfigPath: string): string {
  const wrapperPath = path.join(baseRoot, baseWrapperConfigName);
  const headDir = path.dirname(headConfigPath);
  const isJson = path.extname(headConfigPath) === ".json";

  const loadStatement = isJson
    ? `const base = JSON.parse(readFileSync(${JSON.stringify(headConfigPath)}, "utf8"));`
    : `const base = (await import(${JSON.stringify(pathToFileURL(headConfigPath).href)})).default;`;

  const lines = [
    ...(isJson ? ['import { readFileSync } from "node:fs";'] : []),
    'import path from "node:path";',
    `const headDir = ${JSON.stringify(headDir)};`,
    loadStatement,
    "const rewritePlugin = (plugin) => {",
    '  if (typeof plugin === "string") {',
    '    return plugin.startsWith(".") ? path.resolve(headDir, plugin) : plugin;',
    "  }",
    '  if (plugin && typeof plugin === "object" && typeof plugin.specifier === "string" && plugin.specifier.startsWith(".")) {',
    "    return { ...plugin, specifier: path.resolve(headDir, plugin.specifier) };",
    "  }",
    "  return plugin;",
    "};",
    "export default {",
    "  ...base,",
    `  ignorePatterns: [...(Array.isArray(base.ignorePatterns) ? base.ignorePatterns : []), ${JSON.stringify(baseWrapperConfigName)}],`,
    "  jsPlugins: Array.isArray(base.jsPlugins) ? base.jsPlugins.map(rewritePlugin) : base.jsPlugins,",
    "};",
    "",
  ];

  writeFileSync(wrapperPath, lines.join("\n"));

  return wrapperPath;
}

interface CountBaseRulesInput {
  readonly repoTopLevel: string;
  readonly repoRoot: string;
  readonly mergeBase: string;
  readonly oxlintBin: string;
  readonly explicitConfig: string | undefined;
  readonly candidate: BaselineMap;
  readonly introducedRules: ReadonlySet<string>;
}

type CountBaseRulesResult =
  | { readonly ok: true; readonly counts: BaselineMap }
  | { readonly ok: false; readonly message: string };

async function countIntroducedRulesAtCommit(input: CountBaseRulesInput): Promise<CountBaseRulesResult> {
  const realRoot = realpathSync(input.repoRoot);
  const rootRelative = path.relative(input.repoTopLevel, realRoot);

  if (rootRelative === ".." || rootRelative.startsWith(`..${path.sep}`) || path.isAbsolute(rootRelative)) {
    return {
      ok: false,
      message: `Root ${input.repoRoot} is outside git repository ${input.repoTopLevel}; cannot count introduced rules at ${input.mergeBase}.`,
    };
  }

  const headConfigPath = resolveRootConfig(realRoot, input.explicitConfig);

  if (headConfigPath === undefined) {
    return {
      ok: false,
      message: `Root Oxlint config not found at ${input.explicitConfig ?? realRoot}.`,
    };
  }

  const tempDir = mkdtempSync(path.join(os.tmpdir(), "tiger-base-"));

  try {
    const indexFile = path.join(tempDir, "index");
    const treeTop = path.join(tempDir, "tree");
    mkdirSync(treeTop, { recursive: true });
    const gitEnv: NodeJS.ProcessEnv = { ...process.env, GIT_INDEX_FILE: indexFile };
    const readTree = runGit(input.repoTopLevel, ["read-tree", input.mergeBase], gitEnv);

    if (!readTree.ok) {
      return {
        ok: false,
        message: `Could not read merge base tree ${input.mergeBase}. ${readTree.detail}`.trim(),
      };
    }

    const checkout = runGit(
      input.repoTopLevel,
      ["checkout-index", "--all", "--force", `--prefix=${treeTop}${path.sep}`],
      gitEnv,
    );

    if (!checkout.ok) {
      return {
        ok: false,
        message: `Could not extract merge base tree ${input.mergeBase}. ${checkout.detail}`.trim(),
      };
    }

    const baseRoot = rootRelative === "" ? treeTop : path.join(treeTop, rootRelative);

    if (!existsSync(baseRoot) || !hasCandidateFileInTree(baseRoot, input.candidate, input.introducedRules)) {
      return { ok: true, counts: new Map() };
    }

    const headNodeModules = path.join(realRoot, "node_modules");
    const baseNodeModules = path.join(baseRoot, "node_modules");

    if (existsSync(headNodeModules) && !existsSync(baseNodeModules)) {
      symlinkSync(headNodeModules, baseNodeModules, "dir");
    }

    const wrapperConfig = writeBaseWrapperConfig(baseRoot, headConfigPath);

    const run = await runOxlintReport(input.oxlintBin, baseRoot, [
      "--threads",
      "2",
      "--format",
      "json",
      "--disable-nested-config",
      "--no-error-on-unmatched-pattern",
      "--config",
      wrapperConfig,
    ]);

    if (!run.ok) {
      return {
        ok: false,
        message: `Could not count introduced rules at merge base ${input.mergeBase}. ${run.message}`,
      };
    }

    const counts = new Map<string, Map<string, number>>();

    for (const diagnostic of run.report.diagnostics) {
      if (diagnostic.code === undefined || diagnostic.code === "") {
        continue;
      }

      const rule = normalizeRuleCode(diagnostic.code);

      if (!input.introducedRules.has(rule)) {
        continue;
      }

      countDiagnostic(counts, rule, diagnostic.filename);
    }

    return { ok: true, counts };
  } finally {
    rmSync(tempDir, { force: true, recursive: true });
  }
}

export interface CliOutcome {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export async function runCli(argv: readonly string[], cwd: string): Promise<CliOutcome> {
  if (argv.some(arg => passthroughFlags.has(arg))) {
    const result = spawnSync(resolveOxlintBin(defaultRepoRoot), [...argv], { cwd, stdio: "inherit" });

    return { exitCode: result.status ?? 1, stdout: "", stderr: "" };
  }

  const parsed = parseCliArgs(argv, cwd);

  if (!parsed.ok) {
    return { exitCode: 2, stdout: "", stderr: `${parsed.message}\n` };
  }

  const options = parsed.value;
  const oxlintBin = resolveOxlintBin(options.root);

  let baseline: BaselineMap = new Map();

  if (existsSync(options.baselinePath)) {
    const decodedBaseline = parseBaselineText(readFileSync(options.baselinePath, "utf8"));

    if (Option.isNone(decodedBaseline)) {
      return {
        exitCode: 2,
        stdout: "",
        stderr: `Baseline file ${options.baselinePath} is not valid Tiger baseline JSON.\n`,
      };
    }

    baseline = decodedBaseline.value;
  } else if (options.mode !== "record") {
    return {
      exitCode: 2,
      stdout: "",
      stderr: `Baseline file ${options.baselinePath} is missing. Fix: run \`npm run lint -- --record\`.\n`,
    };
  }

  const skipImplicitZeroDebtBase =
    options.baseRef === undefined && hasZeroBaselineDebt(baseline);

  const baseLookup: BaseBaselineLookup =
    options.mode === "record" || skipImplicitZeroDebtBase
      ? { kind: "skipped" }
      : resolveBaseBaseline(options.root, options.baselinePath, options.baseRef);

  if (baseLookup.kind === "error") {
    return { exitCode: 2, stdout: "", stderr: `${baseLookup.message}\n` };
  }

  const missingBaseNote =
    baseLookup.kind === "missing" && !options.quiet
      ? `Ratchet note: no baseline at merge base ${baseLookup.mergeBase.slice(0, 12)} (${baseLookup.ref}); treating candidate baseline as first introduction.\n`
      : "";

  const configError = await validateRootConfig(options.root, options.configPath);

  if (configError !== undefined) {
    return { exitCode: 2, stdout: "", stderr: `${configError}\n` };
  }

  const hasExplicitThreads = options.forwardedFlags.some(
    (flag) => flag === "--threads" || flag.startsWith("--threads="),
  );

  const oxlintArgs = [
    ...(hasExplicitThreads ? [] : ["--threads", "2"]),
    "--format",
    "json",
    "--disable-nested-config",
    ...options.forwardedFlags,
  ];

  if (options.denyWarnings) {
    oxlintArgs.push("--deny-warnings");
  }

  if (options.configPath !== undefined) {
    oxlintArgs.push("--config", options.configPath);
  }

  const scopedTargets: string[] = [];
  let coversRoot = options.targets.length === 0;

  for (const target of options.targets) {
    const resolved = path.resolve(cwd, target);
    oxlintArgs.push(resolved);
    const relative = normalizeRepoFile(options.root, resolved).replace(/\/+$/u, "");

    if (relative === "" || relative === ".") {
      coversRoot = true;
    } else if (!relative.startsWith("..")) {
      scopedTargets.push(relative);
    }
  }

  const run = await runOxlintReport(oxlintBin, options.root, oxlintArgs);

  if (!run.ok) {
    return {
      exitCode: 2,
      stdout: "",
      stderr: `${run.message}\n`,
    };
  }

  const diagnostics = run.report.diagnostics;

  if (options.denyWarnings) {
    const warnings = diagnostics.filter((item) => isWarningSeverity(item.severity));

    if (warnings.length > 0) {
      const lines = [
        `Lint failed: ${warnings.length} warning diagnostic${warnings.length === 1 ? "" : "s"} (--deny-warnings).`,
      ];

      for (const item of warnings) {
        lines.push(`  ${formatDiagnostic(item)}`);
      }

      return { exitCode: 1, stdout: "", stderr: `${lines.join("\n")}\n` };
    }
  }

  const evaluation = evaluateRatchet({
    diagnostics,
    baseline,
    ratchetedRules: tigerRuleSet,
    allRules: tigerAllRules,
    scopedTargets: coversRoot ? [] : scopedTargets,
    mode: options.mode,
  });

  if (evaluation.unratcheted.length > 0) {
    const lines = [
      `Lint failed: ${evaluation.unratcheted.length} unratcheted diagnostic${evaluation.unratcheted.length === 1 ? "" : "s"}.`,
    ];

    for (const item of evaluation.unratcheted) {
      lines.push(`  ${formatDiagnostic(item)}`);
    }

    return { exitCode: 1, stdout: "", stderr: `${lines.join("\n")}\n` };
  }

  if (options.mode === "record") {
    mkdirSync(path.dirname(options.baselinePath), { recursive: true });
    writeFileSync(options.baselinePath, serializeBaseline(evaluation.nextBaseline));

    return {
      exitCode: 0,
      stdout: `Recorded Tiger baseline: ${evaluation.totalObserved} diagnostics across ${tigerAllRules.length} rules.\n`,
      stderr: "",
    };
  }

  if (baseLookup.kind === "loaded") {
    const candidateBaseline = options.mode === "update" ? evaluation.nextBaseline : baseline;
    const introducedRules = findIntroducedRules(baseLookup.baseline, candidateBaseline, tigerRuleSet);
    let effectiveBase: BaselineMap = baseLookup.baseline;

    if (introducedRules.size > 0) {
      const baseCounts = await countIntroducedRulesAtCommit({
        repoTopLevel: baseLookup.repoTopLevel,
        repoRoot: options.root,
        mergeBase: baseLookup.mergeBase,
        oxlintBin,
        explicitConfig: options.configPath,
        candidate: candidateBaseline,
        introducedRules,
      });

      if (!baseCounts.ok) {
        return { exitCode: 2, stdout: "", stderr: `${baseCounts.message}\n` };
      }

      const mergedBase = new Map<string, ReadonlyMap<string, number>>(baseLookup.baseline);

      for (const rule of introducedRules) {
        mergedBase.set(rule, baseCounts.counts.get(rule) ?? new Map<string, number>());
      }

      effectiveBase = mergedBase;
    }

    const increases = findBaselineIncreases(effectiveBase, candidateBaseline);

    if (increases.length > 0) {
      const lines = [
        `Ratchet failed: baseline increased above merge base ${baseLookup.mergeBase.slice(0, 12)} (${baseLookup.ref}) for ${increases.length} file-rule count${increases.length === 1 ? "" : "s"}.`,
      ];

      for (const change of increases) lines.push(formatChange(change));

      lines.push("Fix: restore or lower the raised entries in the baseline. Never raise the baseline.");

      return { exitCode: 1, stdout: "", stderr: `${lines.join("\n")}\n` };
    }
  }

  if (evaluation.regressions.length > 0) {
    const lines = [
      `Ratchet failed: ${evaluation.regressions.length} file-rule count${evaluation.regressions.length === 1 ? "" : "s"} increased.`,
    ];

    for (const change of evaluation.regressions) lines.push(formatChange(change));

    for (const item of evaluation.regressingDiagnostics) {
      lines.push(`  ${formatDiagnostic(item)}`);
    }

    lines.push("Fix: remove the new violations. Never raise the baseline to hide new debt.");

    return { exitCode: 1, stdout: "", stderr: `${lines.join("\n")}\n` };
  }

  if (evaluation.improvements.length > 0) {
    if (options.mode === "update") {
      mkdirSync(path.dirname(options.baselinePath), { recursive: true });
      writeFileSync(options.baselinePath, serializeBaseline(evaluation.nextBaseline));

      const lines = [
        `Lowered Tiger baseline for ${evaluation.improvements.length} file-rule count${evaluation.improvements.length === 1 ? "" : "s"}.`,
      ];

      for (const change of evaluation.improvements) lines.push(formatChange(change));

      return { exitCode: 0, stdout: `${missingBaseNote}${lines.join("\n")}\n`, stderr: "" };
    }

    const lines = [
      `Ratchet failed: baseline is stale for ${evaluation.improvements.length} file-rule count${evaluation.improvements.length === 1 ? "" : "s"}.`,
    ];

    for (const change of evaluation.improvements) lines.push(formatChange(change));

    lines.push("Fix: run `npm run lint -- --update` to lower the baseline.");

    return { exitCode: 1, stdout: "", stderr: `${lines.join("\n")}\n` };
  }

  const fileCount = run.report.fileCount;

  return {
    exitCode: 0,
    stdout: options.quiet
      ? ""
      : `${missingBaseNote}Ratchet ok: ${fileCount} files checked, ${evaluation.totalObserved} baselined diagnostics across ${tigerAllRules.length} rules.\n`,
    stderr: "",
  };
}

if (import.meta.main) {
  const outcome = await runCli(process.argv.slice(2), process.cwd());

  if (outcome.stdout.length > 0) {
    process.stdout.write(outcome.stdout);
  }

  if (outcome.stderr.length > 0) {
    process.stderr.write(outcome.stderr);
  }

  process.exitCode = outcome.exitCode;
}
