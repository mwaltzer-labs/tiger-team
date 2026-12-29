import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";

import { Option, Schema } from "effect";

export type JsonValue = Schema.Json;

export interface JsonObject {
  readonly [key: string]: JsonValue;
}

interface MutableResolvedTsConfig {
  compilerOptions: JsonObject;
  include?: readonly string[];
  exclude?: readonly string[];
}

interface MutableResolvedOxlintOverride {
  files: readonly string[];
  excludeFiles?: readonly string[];
  rules: JsonObject;
}

interface MutableResolvedOxlintConfig {
  ignorePatterns: readonly string[];
  jsPlugins: readonly ResolvedOxlintPlugin[];
  plugins?: readonly string[];
  rules: JsonObject;
  overrides: readonly ResolvedOxlintOverride[];
}

export interface ResolvedTsConfig {
  readonly compilerOptions: JsonObject;
  readonly include?: readonly string[];
  readonly exclude?: readonly string[];
}

export interface ResolvedOxlintPlugin {
  readonly name: string;
  readonly specifier: string;
}

export interface ResolvedOxlintOverride {
  readonly files: readonly string[];
  readonly excludeFiles?: readonly string[];
  readonly rules: JsonObject;
}

export interface ResolvedOxlintConfig {
  readonly ignorePatterns: readonly string[];
  readonly jsPlugins: readonly ResolvedOxlintPlugin[];
  readonly plugins?: readonly string[];
  readonly rules: JsonObject;
  readonly overrides: readonly ResolvedOxlintOverride[];
}

export interface ResolvedGoConfig {
  readonly moduleDir: string;
  readonly modulePath: string;
  readonly goVersion: string;
  readonly ciChecksByJob: { readonly [jobName: string]: readonly string[] };
}

export interface ResolvedConfigSnapshot {
  readonly version: 1;
  readonly tsconfigs: { readonly [configPath: string]: ResolvedTsConfig };
  readonly oxlint: ResolvedOxlintConfig;
  readonly go: ResolvedGoConfig;
}

export interface SnapshotComparison {
  readonly ok: boolean;
  readonly diffs: readonly string[];
}

export const activeTsConfigPaths = [
  "tsconfig.json",
  "apps/agent/tsconfig.json",
  "apps/site/tsconfig.json",
  "packages/core/tsconfig.build.json",
  "tools/infra-contract/tsconfig.json",
  "tools/oxlint/tiger/tsconfig.json",
] as const;

export const activeGoModuleDir = "tools/qm-uploader";

const defaultRepoRoot = path.resolve(import.meta.dirname, "../../..");

const defaultSnapshotRelative = "tools/oxlint/tiger/resolved.json";

const defaultOxlintConfigRelative = "oxlint.config.ts";

const defaultCiWorkflowRelative = ".github/workflows/ci.yml";

const JsonObjectSchema = Schema.Record(Schema.String, Schema.Json);

const RawShowConfigSchema = Schema.fromJsonString(
  Schema.Struct({
    compilerOptions: Schema.optionalKey(JsonObjectSchema),
    include: Schema.optionalKey(Schema.Array(Schema.String)),
    exclude: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
);

const decodeRawShowConfig = Schema.decodeUnknownOption(RawShowConfigSchema);

const RawOxlintPluginSchema = Schema.Union([
  Schema.String,
  Schema.Struct({
    name: Schema.String,
    specifier: Schema.String,
  }),
]);

const RawOxlintOverrideSchema = Schema.Struct({
  files: Schema.Array(Schema.String),
  excludeFiles: Schema.optionalKey(Schema.Array(Schema.String)),
  rules: Schema.optionalKey(JsonObjectSchema),
});

const RawOxlintConfigSchema = Schema.fromJsonString(
  Schema.Struct({
    ignorePatterns: Schema.optionalKey(Schema.Array(Schema.String)),
    jsPlugins: Schema.optionalKey(Schema.Array(RawOxlintPluginSchema)),
    plugins: Schema.optionalKey(Schema.Array(Schema.String)),
    rules: Schema.optionalKey(JsonObjectSchema),
    overrides: Schema.optionalKey(Schema.Array(RawOxlintOverrideSchema)),
  }),
);

const decodeRawOxlintConfig = Schema.decodeUnknownOption(RawOxlintConfigSchema);

const ResolvedTsConfigSchema = Schema.Struct({
  compilerOptions: JsonObjectSchema,
  include: Schema.optionalKey(Schema.Array(Schema.String)),
  exclude: Schema.optionalKey(Schema.Array(Schema.String)),
});

const ResolvedOxlintPluginSchema = Schema.Struct({
  name: Schema.String,
  specifier: Schema.String,
});

const ResolvedOxlintOverrideSchema = Schema.Struct({
  files: Schema.Array(Schema.String),
  excludeFiles: Schema.optionalKey(Schema.Array(Schema.String)),
  rules: JsonObjectSchema,
});

const ResolvedOxlintConfigSchema = Schema.Struct({
  ignorePatterns: Schema.Array(Schema.String),
  jsPlugins: Schema.Array(ResolvedOxlintPluginSchema),
  plugins: Schema.optionalKey(Schema.Array(Schema.String)),
  rules: JsonObjectSchema,
  overrides: Schema.Array(ResolvedOxlintOverrideSchema),
});

const ResolvedGoConfigSchema = Schema.Struct({
  moduleDir: Schema.String,
  modulePath: Schema.String,
  goVersion: Schema.String,
  ciChecksByJob: Schema.Record(Schema.String, Schema.Array(Schema.String)),
});

const ResolvedSnapshotSchema = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    tsconfigs: Schema.Record(Schema.String, ResolvedTsConfigSchema),
    oxlint: ResolvedOxlintConfigSchema,
    go: ResolvedGoConfigSchema,
  }),
);

const decodeResolvedSnapshot = Schema.decodeUnknownOption(ResolvedSnapshotSchema);

const isJsonObject = Schema.is(JsonObjectSchema);

const isJsonArray = Schema.is(Schema.Array(Schema.Json));

const isStringArray = Schema.is(Schema.Array(Schema.String));

const isStringValue = Schema.is(Schema.String);

const oxlintLoaderScript = [
  'import { pathToFileURL } from "node:url";',
  "const file = process.argv[1];",
  "const loaded = (await import(pathToFileURL(file).href)).default;",
  'if (!loaded || typeof loaded !== "object") process.exit(3);',
  "const payload = {",
  "  ignorePatterns: Array.isArray(loaded.ignorePatterns) ? loaded.ignorePatterns : [],",
  "  jsPlugins: Array.isArray(loaded.jsPlugins) ? loaded.jsPlugins : [],",
  "  ...(Array.isArray(loaded.plugins) ? { plugins: loaded.plugins } : {}),",
  "  rules: loaded.rules && typeof loaded.rules === \"object\" ? loaded.rules : {},",
  "  overrides: Array.isArray(loaded.overrides) ? loaded.overrides : [],",
  "};",
  "process.stdout.write(JSON.stringify(payload));",
].join("\n");

const goModuleLinePattern = /^module\s+(?<modulePath>\S+)\s*$/mu;

const goVersionLinePattern = /^go\s+(?<goVersion>\S+)\s*$/mu;

const yamlJobHeaderPattern = /^ {2}(?<jobName>[A-Za-z0-9_-]+):\s*(?:#.*)?$/u;

const yamlRunLinePattern = /^(?<indent> +)(?:-\s+)?run:\s*(?<rest>.*)$/u;

const blockScalarHeaderPattern = /^[|>][+-]?\d*(?:\s+#.*)?$/u;

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function repoPrefixes(repoRoot: string): readonly string[] {
  const prefixes = new Set<string>();
  const resolved = path.resolve(repoRoot).split(path.sep).join("/");
  prefixes.add(resolved);

  if (existsSync(repoRoot)) {
    const real = realpathSync(repoRoot).split(path.sep).join("/");
    prefixes.add(real);
  }

  return [...prefixes].toSorted((left, right) => right.length - left.length);
}

function stripCheckoutPrefix(value: string, prefixes: readonly string[]): string {
  const normalized = value.split(path.sep).join("/");

  for (const prefix of prefixes) {
    if (normalized === prefix) {
      return ".";
    }

    if (normalized.startsWith(`${prefix}/`)) {
      return `./${normalized.slice(prefix.length + 1)}`;
    }
  }

  return value;
}

function normalizeJsonValue(value: JsonValue, prefixes: readonly string[]): JsonValue {
  if (isStringValue(value)) {
    return stripCheckoutPrefix(value, prefixes);
  }

  if (isJsonArray(value)) {
    return value.map((item) => normalizeJsonValue(item, prefixes));
  }

  if (isJsonObject(value)) {
    const sorted: Record<string, JsonValue> = {};
    const keys = Object.keys(value).toSorted(compareStrings);

    for (const key of keys) {
      const entry = value[key];

      if (entry !== undefined) {
        sorted[key] = normalizeJsonValue(entry, prefixes);
      }
    }

    return sorted;
  }

  return value;
}

function normalizeJsonObject(value: JsonObject, prefixes: readonly string[]): JsonObject {
  const sorted: Record<string, JsonValue> = {};
  const keys = Object.keys(value).toSorted(compareStrings);

  for (const key of keys) {
    const entry = value[key];

    if (entry !== undefined) {
      sorted[key] = normalizeJsonValue(entry, prefixes);
    }
  }

  return sorted;
}

export function normalizeTsConfigShowOutput(rawJson: string, repoRoot: string): ResolvedTsConfig {
  const decoded = decodeRawShowConfig(rawJson);

  if (Option.isNone(decoded)) {
    throw new Error("Could not parse tsc --showConfig JSON output.");
  }

  const prefixes = repoPrefixes(repoRoot);
  const compilerOptions = normalizeJsonObject(decoded.value.compilerOptions ?? {}, prefixes);

  const include =
    decoded.value.include === undefined
      ? undefined
      : decoded.value.include.map((entry) => stripCheckoutPrefix(entry, prefixes));

  const exclude =
    decoded.value.exclude === undefined
      ? undefined
      : decoded.value.exclude.map((entry) => stripCheckoutPrefix(entry, prefixes));

  const result: MutableResolvedTsConfig = {
    compilerOptions,
  };

  if (include !== undefined) {
    result.include = include;
  }

  if (exclude !== undefined) {
    result.exclude = exclude;
  }

  return result;
}

interface SpawnTextResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: Error;
}

function spawnTextAsync(
  command: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly env?: NodeJS.ProcessEnv },
): Promise<SpawnTextResult> {
  return new Promise((resolve) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const finish = (result: SpawnTextResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", (error: Error) => {
      finish({ status: null, stdout: "", stderr: "", error });
    });
    child.on("close", (status) => {
      finish({
        status,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}

export async function readResolvedTsConfig(
  repoRoot: string,
  configRelativePath: string,
): Promise<ResolvedTsConfig> {
  const tscBin = path.join(repoRoot, "node_modules/typescript-compiler/bin/tsc");
  const configAbsolutePath = path.join(repoRoot, configRelativePath);

  if (!existsSync(tscBin)) {
    throw new Error(`Missing TypeScript compiler at ${tscBin}.`);
  }

  if (!existsSync(configAbsolutePath)) {
    throw new Error(`Missing tsconfig at ${configRelativePath}.`);
  }

  const result = await spawnTextAsync(process.execPath, [tscBin, "--showConfig", "-p", configAbsolutePath], {
    cwd: repoRoot,
  });

  if (result.error !== undefined || result.status !== 0) {
    const detail = result.error?.message ?? (result.stderr || result.stdout || "").trim();
    throw new Error(`tsc --showConfig failed for ${configRelativePath}: ${detail}`);
  }

  return normalizeTsConfigShowOutput(result.stdout, repoRoot);
}

export function normalizeOxlintConfigJson(rawJson: string, repoRoot: string): ResolvedOxlintConfig {
  const decoded = decodeRawOxlintConfig(rawJson);

  if (Option.isNone(decoded)) {
    throw new Error("Could not parse Oxlint configuration payload.");
  }

  const prefixes = repoPrefixes(repoRoot);

  const ignorePatterns = [...(decoded.value.ignorePatterns ?? [])]
    .map((pattern) => stripCheckoutPrefix(pattern, prefixes))
    .toSorted(compareStrings);

  const jsPlugins = (decoded.value.jsPlugins ?? [])
    .map((entry): ResolvedOxlintPlugin => {
      if (isStringValue(entry)) {
        const specifier = stripCheckoutPrefix(entry, prefixes);

        return { name: specifier, specifier };
      }

      return {
        name: entry.name,
        specifier: stripCheckoutPrefix(entry.specifier, prefixes),
      };
    })
    .toSorted((left, right) => {
      const nameOrder = compareStrings(left.name, right.name);

      return nameOrder !== 0 ? nameOrder : compareStrings(left.specifier, right.specifier);
    });

  const plugins =
    decoded.value.plugins === undefined
      ? undefined
      : [...decoded.value.plugins].toSorted(compareStrings);

  const rules = normalizeJsonObject(decoded.value.rules ?? {}, prefixes);

  const overrides = (decoded.value.overrides ?? [])
    .map((entry): ResolvedOxlintOverride => {
      const files = [...entry.files]
        .map((pattern) => stripCheckoutPrefix(pattern, prefixes))
        .toSorted(compareStrings);

      const excludeFiles =
        entry.excludeFiles === undefined || entry.excludeFiles.length === 0
          ? undefined
          : [...entry.excludeFiles]
              .map((pattern) => stripCheckoutPrefix(pattern, prefixes))
              .toSorted(compareStrings);

      const overrideRules = normalizeJsonObject(entry.rules ?? {}, prefixes);

      const normalizedOverride: MutableResolvedOxlintOverride = {
        files,
        rules: overrideRules,
      };

      if (excludeFiles !== undefined) {
        normalizedOverride.excludeFiles = excludeFiles;
      }

      return normalizedOverride;
    })
    .toSorted((left, right) => compareStrings(JSON.stringify(left), JSON.stringify(right)));

  const normalizedConfig: MutableResolvedOxlintConfig = {
    ignorePatterns,
    jsPlugins,
    rules,
    overrides,
  };

  if (plugins !== undefined) {
    normalizedConfig.plugins = plugins;
  }

  return normalizedConfig;
}

export async function readResolvedOxlintConfig(
  repoRoot: string,
  configRelativePath: string = defaultOxlintConfigRelative,
): Promise<ResolvedOxlintConfig> {
  const configAbsolutePath = path.join(repoRoot, configRelativePath);

  if (!existsSync(configAbsolutePath)) {
    throw new Error(`Missing Oxlint config at ${configRelativePath}.`);
  }

  const result = await spawnTextAsync(
    process.execPath,
    ["--input-type=module", "-e", oxlintLoaderScript, configAbsolutePath],
    {
      cwd: repoRoot,
      env: { ...process.env, TIGER_RATCHET: "1" },
    },
  );

  if (result.error !== undefined || result.status !== 0) {
    const detail = result.error?.message ?? (result.stderr || result.stdout || "").trim();
    throw new Error(`Could not load Oxlint config ${configRelativePath}: ${detail}`);
  }

  return normalizeOxlintConfigJson(result.stdout, repoRoot);
}

function stripGoModComments(goModText: string): string {
  return goModText
    .split(/\r?\n/u)
    .map((line) => {
      const commentIndex = line.indexOf("//");

      return (commentIndex === -1 ? line : line.slice(0, commentIndex)).trimEnd();
    })
    .join("\n");
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();

  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replaceAll('\\"', '"')
      .replaceAll("\\\\", "\\");
  }

  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replaceAll("''", "'");
  }

  const hashIndex = trimmed.search(/\s+#/u);

  return hashIndex === -1 ? trimmed : trimmed.slice(0, hashIndex).trimEnd();
}

interface PendingHeredoc {
  readonly delimiter: string;
  readonly stripTabs: boolean;
}

function parseHeredocDelimiter(line: string, start: number): { readonly delimiter: string; readonly end: number } | null {
  let cursor = start;

  while (cursor < line.length && (line[cursor] === " " || line[cursor] === "\t")) cursor += 1;

  if (cursor >= line.length) return null;

  let delimiter = "";
  let quote: "'" | '"' | null = null;

  while (cursor < line.length) {
    const ch = line[cursor];

    if (ch === undefined) break;

    if (quote !== null) {
      if (ch === quote) {
        quote = null;
        cursor += 1;
        continue;
      }

      if (quote === '"' && ch === "\\" && cursor + 1 < line.length) {
        delimiter += line[cursor + 1] ?? "";
        cursor += 2;
        continue;
      }

      delimiter += ch;
      cursor += 1;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      cursor += 1;
      continue;
    }

    if (ch === "\\" && cursor + 1 < line.length) {
      delimiter += line[cursor + 1] ?? "";
      cursor += 2;
      continue;
    }

    if (/[\s;&|()<>]/u.test(ch)) break;

    delimiter += ch;
    cursor += 1;
  }

  return delimiter.length > 0 ? { delimiter, end: cursor } : null;
}

function extractShellCommands(script: string): readonly string[] {
  const commands: string[] = [];
  const pendingHeredocs: PendingHeredoc[] = [];
  let quote: "'" | '"' | null = null;
  let current = "";

  const flush = (): void => {
    const trimmed = current.trim();

    if (trimmed.length > 0) commands.push(trimmed);
    current = "";
  };

  for (const rawLine of script.split(/\r?\n/u)) {
    const activeHeredoc = pendingHeredocs[0];

    if (activeHeredoc !== undefined) {
      const candidate = activeHeredoc.stripTabs ? rawLine.replace(/^\t+/u, "") : rawLine;

      if (candidate === activeHeredoc.delimiter) pendingHeredocs.shift();
      continue;
    }

    let escaped = false;

    for (let index = 0; index < rawLine.length; index += 1) {
      const ch = rawLine[index] ?? "";

      if (escaped) {
        current += ch;
        escaped = false;
        continue;
      }

      if (quote === "'") {
        current += ch;

        if (ch === "'") quote = null;
        continue;
      }

      if (quote === '"') {
        current += ch;

        if (ch === "\\") {
          escaped = true;
          continue;
        }

        if (ch === '"') quote = null;
        continue;
      }

      if (ch === "\\") {
        current += ch;
        escaped = true;
        continue;
      }

      if (ch === "'" || ch === '"') {
        quote = ch;
        current += ch;
        continue;
      }

      if (ch === "#" && (index === 0 || /\s/u.test(rawLine[index - 1] ?? ""))) {
        break;
      }

      if (ch === "<" && rawLine[index + 1] === "<" && rawLine[index + 2] !== "<") {
        const stripTabs = rawLine[index + 2] === "-";
        const afterOp = index + (stripTabs ? 3 : 2);
        const parsed = parseHeredocDelimiter(rawLine, afterOp);

        if (parsed !== null) {
          pendingHeredocs.push({ delimiter: parsed.delimiter, stripTabs });
          current += rawLine.slice(index, parsed.end);
          index = parsed.end - 1;
          continue;
        }
      }

      if (ch === ";" || ch === "&" || ch === "|" || ch === "(" || ch === ")" || ch === "{" || ch === "}") {
        flush();

        if ((ch === "&" || ch === "|") && rawLine[index + 1] === ch) index += 1;
        continue;
      }

      current += ch;
    }

    if (escaped) {
      current = current.slice(0, -1);
    } else if (quote !== null) {
      current += "\n";
    } else {
      flush();
    }
  }

  flush();

  return commands;
}

function extractGoCommandsFromRun(script: string, moduleDir: string): readonly string[] {
  const found: string[] = [];
  const escapedDir = moduleDir.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const pattern = new RegExp(`^(?:(?:then|else|do)\\s+)*(?:run\\s+)?(go\\s+-C\\s+${escapedDir}\\s+\\S.*)$`, "u");

  for (const segment of extractShellCommands(script)) {
    const match = pattern.exec(segment);

    if (match?.[1] === undefined) continue;
    const command = match[1].trim().replaceAll(/\s+/gu, " ");

    if (command.length > 0) {
      found.push(command);
    }
  }

  return found;
}

function extractJobRunScripts(ciWorkflowText: string): ReadonlyMap<string, readonly string[]> {
  const lines = ciWorkflowText.split(/\r?\n/u);
  const runsByJob = new Map<string, string[]>();
  let inJobs = false;
  let currentJob: string | null = null;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";

    if (/^jobs:\s*(?:#.*)?$/u.test(line)) {
      inJobs = true;
      currentJob = null;
      continue;
    }

    if (inJobs && /^[A-Za-z0-9_-]+:/u.test(line)) {
      inJobs = false;
      currentJob = null;
      continue;
    }

    if (!inJobs) continue;

    const jobMatch = yamlJobHeaderPattern.exec(line)?.groups;

    if (jobMatch?.jobName !== undefined) {
      currentJob = jobMatch.jobName;
      continue;
    }

    if (currentJob === null) continue;

    const runMatch = yamlRunLinePattern.exec(line)?.groups;

    if (runMatch?.indent === undefined || runMatch.rest === undefined) continue;

    const runIndent = runMatch.indent.length;
    const rest = runMatch.rest.trim();
    const list = runsByJob.get(currentJob) ?? [];
    runsByJob.set(currentJob, list);

    if (blockScalarHeaderPattern.test(rest)) {
      const blockLines: string[] = [];
      let blockIndent: number | null = null;

      while (index + 1 < lines.length) {
        const nextLine = lines[index + 1] ?? "";

        if (nextLine.trim().length === 0) {
          blockLines.push("");
          index += 1;
          continue;
        }

        const leadingSpaces = nextLine.length - nextLine.trimStart().length;

        if (leadingSpaces <= runIndent) break;

        if (blockIndent === null) blockIndent = leadingSpaces;

        blockLines.push(nextLine.slice(Math.min(blockIndent, leadingSpaces)));
        index += 1;
      }

      list.push(blockLines.join("\n"));
    } else if (rest.length > 0) {
      list.push(unquoteYamlScalar(rest));
    }
  }

  return runsByJob;
}

export function parseGoConfig(
  moduleDir: string,
  goModText: string,
  ciWorkflowText: string,
): ResolvedGoConfig {
  const cleanedGoMod = stripGoModComments(goModText);
  const moduleMatch = goModuleLinePattern.exec(cleanedGoMod)?.groups;
  const goVersionMatch = goVersionLinePattern.exec(cleanedGoMod)?.groups;

  if (moduleMatch?.modulePath === undefined || goVersionMatch?.goVersion === undefined) {
    throw new Error(`Could not parse module or go version from ${moduleDir}/go.mod.`);
  }

  const runsByJob = extractJobRunScripts(ciWorkflowText);
  const ciChecksByJob: Record<string, readonly string[]> = {};

  for (const jobName of [...runsByJob.keys()].toSorted(compareStrings)) {
    const scripts = runsByJob.get(jobName) ?? [];
    const commands = new Set<string>();

    for (const script of scripts) {
      for (const command of extractGoCommandsFromRun(script, moduleDir)) {
        commands.add(command);
      }
    }

    if (commands.size > 0) {
      ciChecksByJob[jobName] = [...commands].toSorted(compareStrings);
    }
  }

  return {
    moduleDir,
    modulePath: moduleMatch.modulePath,
    goVersion: goVersionMatch.goVersion,
    ciChecksByJob,
  };
}

export function readResolvedGoConfig(
  repoRoot: string,
  moduleDir: string = activeGoModuleDir,
  ciWorkflowRelativePath: string = defaultCiWorkflowRelative,
): ResolvedGoConfig {
  const goModPath = path.join(repoRoot, moduleDir, "go.mod");
  const ciWorkflowPath = path.join(repoRoot, ciWorkflowRelativePath);

  if (!existsSync(goModPath)) {
    throw new Error(`Missing Go module file at ${moduleDir}/go.mod.`);
  }

  if (!existsSync(ciWorkflowPath)) {
    throw new Error(`Missing CI workflow file at ${ciWorkflowRelativePath}.`);
  }

  return parseGoConfig(
    moduleDir,
    readFileSync(goModPath, "utf8"),
    readFileSync(ciWorkflowPath, "utf8"),
  );
}

export async function collectResolvedSnapshot(
  repoRoot: string = defaultRepoRoot,
  tsconfigPaths: readonly string[] = activeTsConfigPaths,
): Promise<ResolvedConfigSnapshot> {
  const sortedConfigPaths = [...tsconfigPaths].toSorted(compareStrings);

  const [resolvedTsConfigs, oxlint] = await Promise.all([
    Promise.all(sortedConfigPaths.map((configPath) => readResolvedTsConfig(repoRoot, configPath))),
    readResolvedOxlintConfig(repoRoot),
  ]);

  const tsconfigs: Record<string, ResolvedTsConfig> = {};

  for (let index = 0; index < sortedConfigPaths.length; index += 1) {
    const configPath = sortedConfigPaths[index];
    const resolved = resolvedTsConfigs[index];

    if (configPath !== undefined && resolved !== undefined) {
      tsconfigs[configPath] = resolved;
    }
  }

  const go = readResolvedGoConfig(repoRoot);

  return {
    version: 1,
    tsconfigs,
    oxlint,
    go,
  };
}

export function serializeResolvedSnapshot(snapshot: ResolvedConfigSnapshot): string {
  return `${JSON.stringify(snapshot, null, 2)}\n`;
}

export function parseResolvedSnapshotText(text: string): Option.Option<ResolvedConfigSnapshot> {
  return decodeResolvedSnapshot(text);
}

function formatPathKey(prefix: string, key: string): string {
  const simpleIdentifier = /^[A-Za-z0-9_$]+$/u;

  if (simpleIdentifier.test(key)) {
    return prefix === "" ? key : `${prefix}.${key}`;
  }

  return `${prefix}[${JSON.stringify(key)}]`;
}

function diffJsonValues(
  expected: JsonValue,
  actual: JsonValue,
  pathLabel: string,
  diffs: string[],
): void {
  if (expected === actual) {
    return;
  }

  if (isStringArray(expected) && isStringArray(actual)) {
    const expectedSet = new Set(expected);
    const actualSet = new Set(actual);

    for (const item of expected) {
      if (!actualSet.has(item)) {
        diffs.push(`${pathLabel}: removed ${JSON.stringify(item)}`);
      }
    }

    for (const item of actual) {
      if (!expectedSet.has(item)) {
        diffs.push(`${pathLabel}: added ${JSON.stringify(item)}`);
      }
    }

    if (
      expectedSet.size === actualSet.size &&
      expected.every((item) => actualSet.has(item)) &&
      JSON.stringify(expected) !== JSON.stringify(actual)
    ) {
      diffs.push(
        `${pathLabel}: order changed (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`,
      );
    }

    return;
  }

  if (isJsonArray(expected) && isJsonArray(actual)) {
    const maxLen = Math.max(expected.length, actual.length);

    for (let index = 0; index < maxLen; index += 1) {
      const entryPath = `${pathLabel}[${index}]`;

      if (index >= expected.length) {
        diffs.push(`${entryPath}: added ${JSON.stringify(actual[index])}`);
      } else if (index >= actual.length) {
        diffs.push(`${entryPath}: removed ${JSON.stringify(expected[index])}`);
      } else {
        const expectedItem = expected[index];
        const actualItem = actual[index];

        if (expectedItem !== undefined && actualItem !== undefined) {
          diffJsonValues(expectedItem, actualItem, entryPath, diffs);
        }
      }
    }

    return;
  }

  if (isJsonObject(expected) && isJsonObject(actual)) {
    const keys = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].toSorted(
      compareStrings,
    );

    for (const key of keys) {
      const nextPath = formatPathKey(pathLabel, key);
      const hasExpected = Object.hasOwn(expected, key);
      const hasActual = Object.hasOwn(actual, key);

      if (hasExpected && !hasActual) {
        diffs.push(`${nextPath}: removed (was ${JSON.stringify(expected[key])})`);
      } else if (!hasExpected && hasActual) {
        diffs.push(`${nextPath}: added (${JSON.stringify(actual[key])})`);
      } else {
        const expectedValue = expected[key];
        const actualValue = actual[key];

        if (expectedValue !== undefined && actualValue !== undefined) {
          diffJsonValues(expectedValue, actualValue, nextPath, diffs);
        }
      }
    }

    return;
  }

  diffs.push(`${pathLabel}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

export function compareResolvedSnapshots(
  expected: ResolvedConfigSnapshot,
  actual: ResolvedConfigSnapshot,
): SnapshotComparison {
  const diffs: string[] = [];
  const expectedJson = JSON.parse(serializeResolvedSnapshot(expected));
  const actualJson = JSON.parse(serializeResolvedSnapshot(actual));

  if (isJsonObject(expectedJson) && isJsonObject(actualJson)) {
    diffJsonValues(expectedJson, actualJson, "", diffs);
  }

  return {
    ok: diffs.length === 0,
    diffs,
  };
}

interface ParsedArgs {
  readonly write: boolean;
  readonly root: string;
  readonly snapshotPath: string;
}

type ParseArgsResult =
  | { readonly ok: true; readonly value: ParsedArgs }
  | { readonly ok: false; readonly message: string };

function parseCliArgs(argv: readonly string[], cwd: string): ParseArgsResult {
  let write = false;
  let root = defaultRepoRoot;
  let snapshotArg: string | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    if (arg === undefined) {
      continue;
    }

    if (arg === "--write") {
      write = true;
      continue;
    }

    if (arg === "--check") {
      write = false;
      continue;
    }

    const eqIndex = arg.indexOf("=");
    const flagName = eqIndex === -1 ? arg : arg.slice(0, eqIndex);

    if (flagName === "--root" || flagName === "--snapshot") {
      const value = eqIndex === -1 ? argv[index + 1] : arg.slice(eqIndex + 1);

      if (value === undefined || value === "") {
        return { ok: false, message: `Missing value for ${flagName}.` };
      }

      if (eqIndex === -1) {
        index += 1;
      }

      if (flagName === "--root") {
        root = path.resolve(cwd, value);
      } else {
        snapshotArg = path.resolve(cwd, value);
      }

      continue;
    }

    return { ok: false, message: `Unknown argument: ${arg}.` };
  }

  return {
    ok: true,
    value: {
      write,
      root,
      snapshotPath: snapshotArg ?? path.join(root, defaultSnapshotRelative),
    },
  };
}

export async function runCli(
  argv: readonly string[],
  cwd: string = process.cwd(),
  stdout: Pick<typeof process.stdout, "write"> = process.stdout,
  stderr: Pick<typeof process.stderr, "write"> = process.stderr,
): Promise<number> {
  const parsed = parseCliArgs(argv, cwd);

  if (!parsed.ok) {
    stderr.write(`${parsed.message}\n`);

    return 2;
  }

  const { write, root, snapshotPath } = parsed.value;
  const liveSnapshot = await collectResolvedSnapshot(root);
  const serializedLive = serializeResolvedSnapshot(liveSnapshot);

  if (write) {
    writeFileSync(snapshotPath, serializedLive, "utf8");
    const tsCount = Object.keys(liveSnapshot.tsconfigs).length;
    const ruleCount = Object.keys(liveSnapshot.oxlint.rules).length;
    stdout.write(
      `Wrote resolved config snapshot to ${snapshotPath} (${tsCount} tsconfigs, ${ruleCount} oxlint rules, 1 go module).\n`,
    );

    return 0;
  }

  if (!existsSync(snapshotPath)) {
    stderr.write(
      `Missing resolved config snapshot at ${snapshotPath}. Fix: run \`node tools/oxlint/tiger/resolved.ts --write\` and review the diff.\n`,
    );

    return 1;
  }

  const committedText = readFileSync(snapshotPath, "utf8");
  const committedSnapshot = parseResolvedSnapshotText(committedText);

  if (Option.isNone(committedSnapshot)) {
    stderr.write(
      `Invalid resolved config snapshot JSON at ${snapshotPath}. Fix: regenerate with \`node tools/oxlint/tiger/resolved.ts --write\`.\n`,
    );

    return 1;
  }

  const comparison = compareResolvedSnapshots(committedSnapshot.value, liveSnapshot);

  if (!comparison.ok) {
    stderr.write(
      `Resolved configuration drift detected (${comparison.diffs.length} difference${comparison.diffs.length === 1 ? "" : "s"}):\n`,
    );

    for (const diff of comparison.diffs) {
      stderr.write(`  - ${diff}\n`);
    }

    stderr.write(
      "If this change is intentional, run `node tools/oxlint/tiger/resolved.ts --write` and review the snapshot diff.\n",
    );

    return 1;
  }

  if (committedText !== serializedLive) {
    stderr.write(
      `Resolved config snapshot formatting drifted at ${snapshotPath}. Run \`node tools/oxlint/tiger/resolved.ts --write\` to normalize formatting.\n`,
    );

    return 1;
  }

  const tsCount = Object.keys(liveSnapshot.tsconfigs).length;
  const ruleCount = Object.keys(liveSnapshot.oxlint.rules).length;
  stdout.write(
    `Resolved config snapshot matches (${tsCount} tsconfigs, ${ruleCount} oxlint rules, 1 go module).\n`,
  );

  return 0;
}

const isEntryPoint =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);

if (isEntryPoint) {
  process.exitCode = await runCli(process.argv.slice(2));
}
