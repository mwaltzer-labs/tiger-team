import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, posix, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainThread, Worker } from "node:worker_threads";
import * as Schema from "effect/Schema";
import { analyzeRepoSource } from "./analyzer.ts";
import {
  compareViolations,
  normalizeRepoPath,
  scriptExtensions,
  workspaceRoots,
  type AnalyzedModule,
  type FenceViolation,
  type SourceInput,
  type Workspace,
} from "./model.ts";
import { evaluateFence } from "./rules.ts";

const SCAN_ROOTS = ["packages", "apps", "scripts", "tools"] as const;

const IGNORED_DIRS = new Set([
  ".agent",
  ".agents",
  ".alchemy",
  ".astro",
  ".claude",
  ".cloudflare",
  ".codex",
  ".coherence",
  ".git",
  ".jj",
  ".pi",
  "dist",
  "node_modules",
]);

const sourceExtensions = [...scriptExtensions, ".astro"];

function loadRepoSources(repoRoot: string): SourceInput[] {
  const paths: string[] = [];

  const walk = (relativeDir: string): void => {
    const fullDir = join(repoRoot, relativeDir);

    if (!existsSync(fullDir)) return;

    const entries = readdirSync(fullDir, { withFileTypes: true });

    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue;

      const relativePath = posix.join(relativeDir, entry.name);

      if (entry.isDirectory()) {
        walk(relativePath);
        continue;
      }

      if (sourceExtensions.some(ext => entry.name.endsWith(ext)) && !/\.d\.[cm]?ts$/u.test(entry.name)) {
        paths.push(normalizeRepoPath(relativePath));
      }
    }
  };

  for (const root of SCAN_ROOTS) {
    walk(root);
  }

  paths.sort((left, right) => left.localeCompare(right));

  return paths.map(filePath => ({
    path: filePath,
    content: readFileSync(join(repoRoot, filePath), "utf8"),
  }));
}

type ExportValue =
  | string
  | null
  | readonly ExportValue[]
  | { readonly [key: string]: ExportValue };

const ExportValueSchema: Schema.Codec<ExportValue> = Schema.suspend(() =>
  Schema.Union([
    Schema.String,
    Schema.Null,
    Schema.Array(ExportValueSchema),
    Schema.Record(Schema.String, ExportValueSchema),
  ]),
);

const WorkspacesSchema = Schema.Union([
  Schema.Array(Schema.String),
  Schema.Struct({ packages: Schema.Array(Schema.String) }),
]);

type WorkspacesField = Schema.Schema.Type<typeof WorkspacesSchema>;

const decodeManifest = Schema.decodeUnknownSync(Schema.Struct({
  name: Schema.optional(Schema.String),
  dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  exports: Schema.optional(ExportValueSchema),
  workspaces: Schema.optional(WorkspacesSchema),
}));

const tsconfigFileName = /^tsconfig[^/]*\.json$/u;

const isString = Schema.is(Schema.String);

const jsonNumberPattern = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/u;

interface DuplicateKeyFinding {
  readonly key: string;
  readonly line: number;
}

interface JsonKeyScanResult {
  readonly duplicates: readonly DuplicateKeyFinding[];
  readonly parseError: string | undefined;
}

interface ExportTargetEntry {
  readonly subpath: string;
  readonly target: string;
}

function scanJsonDuplicateKeys(source: string, allowJsonc: boolean): JsonKeyScanResult {
  if (!allowJsonc) {
    try {
      JSON.parse(source);
    } catch (error) {
      return {
        duplicates: [],
        parseError: error instanceof Error ? error.message : String(error),
      };
    }
  }

  const duplicates: DuplicateKeyFinding[] = [];
  let pos = 0;
  let line = 1;
  let parseError: string | undefined;

  const fail = (message: string): void => {
    if (parseError === undefined) {
      parseError = `${message} at line ${line}`;
    }
  };

  const skipTrivia = (): void => {
    while (pos < source.length && parseError === undefined) {
      const ch = source[pos];

      if (ch === "\n") {
        line += 1;
        pos += 1;
        continue;
      }

      if (ch === " " || ch === "\t" || ch === "\r") {
        pos += 1;
        continue;
      }

      if (allowJsonc && ch === "/" && source[pos + 1] === "/") {
        pos += 2;

        while (pos < source.length && source[pos] !== "\n") {
          pos += 1;
        }

        continue;
      }

      if (allowJsonc && ch === "/" && source[pos + 1] === "*") {
        pos += 2;
        let closed = false;

        while (pos < source.length) {
          if (source[pos] === "*" && source[pos + 1] === "/") {
            pos += 2;
            closed = true;
            break;
          }

          if (source[pos] === "\n") {
            line += 1;
          }

          pos += 1;
        }

        if (!closed) {
          fail("Unterminated block comment");
        }

        continue;
      }

      break;
    }
  };

  const readString = () => {
    const start = pos;
    const startLine = line;

    if (source[pos] !== '"') {
      fail("Expected string");

      return { value: "", line: startLine };
    }

    pos += 1;
    let closed = false;

    while (pos < source.length) {
      const ch = source[pos];

      if (ch === "\\") {
        pos += 2;
        continue;
      }

      if (ch === '"') {
        pos += 1;
        closed = true;
        break;
      }

      if (ch === "\n") {
        line += 1;
      }

      pos += 1;
    }

    if (!closed) {
      fail("Unterminated string literal");

      return { value: "", line: startLine };
    }

    try {
      return {
        value: String(JSON.parse(source.slice(start, pos))),
        line: startLine,
      };
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));

      return { value: "", line: startLine };
    }
  };

  const scanValue = (): void => {
    skipTrivia();

    if (parseError !== undefined) return;

    const ch = source[pos];

    if (ch === "{") {
      pos += 1;
      skipTrivia();

      if (source[pos] === "}") {
        pos += 1;

        return;
      }

      const seen = new Set<string>();

      while (pos < source.length && parseError === undefined) {
        skipTrivia();
        const keyToken = readString();

        if (parseError !== undefined) return;

        if (seen.has(keyToken.value)) {
          duplicates.push({ key: keyToken.value, line: keyToken.line });
        } else {
          seen.add(keyToken.value);
        }

        skipTrivia();

        if (source[pos] !== ":") {
          fail("Expected ':' after object key");

          return;
        }

        pos += 1;
        scanValue();

        if (parseError !== undefined) return;

        skipTrivia();

        if (source[pos] === ",") {
          pos += 1;
          skipTrivia();

          if (allowJsonc && source[pos] === "}") {
            pos += 1;
            break;
          }

          continue;
        }

        if (source[pos] === "}") {
          pos += 1;
          break;
        }

        fail("Expected ',' or '}' in object");

        return;
      }

      return;
    }

    if (ch === "[") {
      pos += 1;
      skipTrivia();

      if (source[pos] === "]") {
        pos += 1;

        return;
      }

      while (pos < source.length && parseError === undefined) {
        scanValue();

        if (parseError !== undefined) return;

        skipTrivia();

        if (source[pos] === ",") {
          pos += 1;
          skipTrivia();

          if (allowJsonc && source[pos] === "]") {
            pos += 1;
            break;
          }

          continue;
        }

        if (source[pos] === "]") {
          pos += 1;
          break;
        }

        fail("Expected ',' or ']' in array");

        return;
      }

      return;
    }

    if (ch === '"') {
      readString();

      return;
    }

    if (source.startsWith("true", pos)) {
      pos += 4;

      return;
    }

    if (source.startsWith("false", pos)) {
      pos += 5;

      return;
    }

    if (source.startsWith("null", pos)) {
      pos += 4;

      return;
    }

    const numMatch = jsonNumberPattern.exec(source.slice(pos));

    if (numMatch !== null) {
      pos += numMatch[0].length;

      return;
    }

    fail(`Unexpected token '${ch ?? "EOF"}'`);
  };

  scanValue();
  skipTrivia();

  if (parseError === undefined && pos < source.length) {
    fail(`Unexpected trailing token '${source[pos] ?? ""}'`);
  }

  return { duplicates, parseError };
}

function findRepoManifestFiles(repoRoot: string): string[] {
  const files: string[] = [];

  const walk = (relativeDir: string): void => {
    const fullDir = relativeDir === "" ? repoRoot : join(repoRoot, relativeDir);

    if (!existsSync(fullDir)) return;

    const entries = readdirSync(fullDir, { withFileTypes: true });

    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue;

      const relativePath = relativeDir === "" ? entry.name : posix.join(relativeDir, entry.name);

      if (entry.isDirectory()) {
        walk(relativePath);
        continue;
      }

      if (entry.name === "package.json" || tsconfigFileName.test(entry.name)) {
        files.push(normalizeRepoPath(relativePath));
      }
    }
  };

  walk("");
  files.sort((left, right) => left.localeCompare(right));

  return files;
}

function isInsideRealDir(realPackageRoot: string, fullTarget: string): boolean {
  const realTarget = realpathSync(fullTarget);
  const rootPrefix = realPackageRoot.endsWith(sep) ? realPackageRoot : `${realPackageRoot}${sep}`;

  return realTarget.startsWith(rootPrefix);
}

function globToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replaceAll(/[.+?^${}()|[\]\\]/gu, "\\$&")
    .replaceAll("**/", "(?:.*/)?")
    .replaceAll("**", ".*")
    .replaceAll("*", "[^/]+");

  return new RegExp(`^${escaped}$`, "u");
}

function exportPatternToRegex(resolvedPattern: string): RegExp {
  const escaped = resolvedPattern
    .replaceAll(/[.+?^${}()|[\]\\]/gu, "\\$&")
    .replaceAll("*", ".+");

  return new RegExp(`^${escaped}$`, "u");
}

function wildcardExportHasMatch(
  repoRoot: string,
  realPackageRoot: string,
  resolvedPattern: string,
): boolean {
  const star = resolvedPattern.indexOf("*");
  const beforeStar = resolvedPattern.slice(0, star);
  const lastSlash = beforeStar.lastIndexOf("/");
  const searchDir = lastSlash === -1 ? "" : beforeStar.slice(0, lastSlash);
  const fullSearchDir = join(repoRoot, searchDir);

  if (!existsSync(fullSearchDir) || !statSync(fullSearchDir).isDirectory()) {
    return false;
  }

  const matcher = exportPatternToRegex(resolvedPattern);

  const walk = (relativeSubdir: string): boolean => {
    const currentDir = relativeSubdir === "" ? fullSearchDir : join(fullSearchDir, relativeSubdir);
    const entries = readdirSync(currentDir, { withFileTypes: true });

    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue;

      const relativeFromSearch = relativeSubdir === "" ? entry.name : posix.join(relativeSubdir, entry.name);

      if (entry.isDirectory()) {
        if (walk(relativeFromSearch)) return true;
        continue;
      }

      const repoRelative = normalizeRepoPath(
        searchDir === "" ? relativeFromSearch : posix.join(searchDir, relativeFromSearch),
      );

      if (matcher.test(repoRelative) && isInsideRealDir(realPackageRoot, join(repoRoot, repoRelative))) {
        return true;
      }
    }

    return false;
  };

  return walk("");
}

function collectExportTargets(exportsValue: ExportValue | undefined): ExportTargetEntry[] {
  const entries: ExportTargetEntry[] = [];

  const visit = (subpath: string, value: ExportValue | undefined): void => {
    if (value === null || value === undefined) return;

    if (isString(value)) {
      entries.push({ subpath, target: value });

      return;
    }

    if (Array.isArray(value)) {
      for (const item of value) {
        visit(subpath, item);
      }

      return;
    }

    const recordEntries = Object.entries(value);
    const isSubpathMap = recordEntries.length > 0 && recordEntries.every(([key]) => key.startsWith("."));

    for (const [key, nested] of recordEntries) {
      visit(isSubpathMap ? key : subpath, nested);
    }
  };

  visit(".", exportsValue);

  return entries;
}

function extractWorkspacePatterns(workspacesValue: WorkspacesField | undefined): readonly string[] {
  if (workspacesValue === undefined) {
    return [];
  }

  return "packages" in workspacesValue ? workspacesValue.packages : workspacesValue;
}

function discoverWorkspacePrefixes(
  manifestContents: ReadonlyMap<string, string>,
  invalidJsonFiles: ReadonlySet<string>,
): Map<string, Workspace | undefined> {
  const prefixes = new Map<string, Workspace | undefined>();

  for (const [workspace, prefix] of workspaceRoots) {
    prefixes.set(prefix, workspace);
  }

  const rootManifestText = manifestContents.get("package.json");

  if (rootManifestText === undefined || invalidJsonFiles.has("package.json")) {
    return prefixes;
  }

  const rootManifest = decodeManifest(JSON.parse(rootManifestText));
  const patterns = extractWorkspacePatterns(rootManifest.workspaces);

  if (patterns.length === 0) {
    return prefixes;
  }

  const matchers = patterns.map((pattern) => globToRegex(normalizeRepoPath(pattern.replace(/\/+$/u, ""))));

  for (const relativePath of manifestContents.keys()) {
    if (posix.basename(relativePath) !== "package.json") continue;

    const dir = posix.dirname(relativePath);

    if (dir === ".") continue;

    if (matchers.some((matcher) => matcher.test(dir))) {
      const prefix = `${dir}/`;

      if (!prefixes.has(prefix)) {
        prefixes.set(prefix, undefined);
      }
    }
  }

  return prefixes;
}

function loadManifests(repoRoot: string) {
  const dependencies = new Map<Workspace, ReadonlySet<string>>();
  const packageExports = new Map<string, string>();
  const violations: FenceViolation[] = [];
  const invalidJsonFiles = new Set<string>();
  const manifestContents = new Map<string, string>();

  for (const relativePath of findRepoManifestFiles(repoRoot)) {
    const content = readFileSync(join(repoRoot, relativePath), "utf8");
    const allowJsonc = tsconfigFileName.test(posix.basename(relativePath));

    if (!allowJsonc) {
      manifestContents.set(relativePath, content);
    }

    const scan = scanJsonDuplicateKeys(content, allowJsonc);

    if (scan.parseError !== undefined) {
      invalidJsonFiles.add(relativePath);
      violations.push({
        rule: "manifest-integrity",
        path: relativePath,
        line: 1,
        message: `Manifest is not valid JSON: ${scan.parseError}`,
      });
      continue;
    }

    for (const duplicate of scan.duplicates) {
      violations.push({
        rule: "manifest-integrity",
        path: relativePath,
        line: duplicate.line,
        message: `Manifest contains duplicate JSON key \`${duplicate.key}\`.`,
      });
    }
  }

  for (const [prefix, workspace] of discoverWorkspacePrefixes(manifestContents, invalidJsonFiles)) {
    const manifestRelPath = normalizeRepoPath(posix.join(prefix, "package.json"));
    const cachedText = manifestContents.get(manifestRelPath);

    if (cachedText === undefined || invalidJsonFiles.has(manifestRelPath)) {
      if (workspace !== undefined) {
        dependencies.set(workspace, new Set());
      }

      continue;
    }

    const manifest = decodeManifest(JSON.parse(cachedText));

    if (workspace !== undefined) {
      dependencies.set(workspace, new Set(Object.keys(manifest.dependencies ?? {})));
    }

    const name = manifest.name ?? (workspace !== undefined ? `@tiger/${workspace}` : prefix.replace(/\/$/u, ""));
    const fullPackageRoot = join(repoRoot, prefix);
    const realPackageRoot = existsSync(fullPackageRoot) ? realpathSync(fullPackageRoot) : fullPackageRoot;

    for (const { subpath, target } of collectExportTargets(manifest.exports)) {
      const specifier = subpath === "." ? name : `${name}/${subpath.replace(/^\.\//u, "")}`;
      const resolvedTarget = normalizeRepoPath(posix.join(prefix, target));

      if (!packageExports.has(specifier)) {
        packageExports.set(specifier, resolvedTarget);
      }

      if (
        target.startsWith("/") ||
        target.includes("\0") ||
        !resolvedTarget.startsWith(prefix) ||
        resolvedTarget === prefix
      ) {
        violations.push({
          rule: "manifest-integrity",
          path: manifestRelPath,
          line: 1,
          message: `Declared export \`${subpath}\` target \`${target}\` escapes package root \`${prefix}\`.`,
        });
        continue;
      }

      if (target.includes("*")) {
        if (!wildcardExportHasMatch(repoRoot, realPackageRoot, resolvedTarget)) {
          violations.push({
            rule: "manifest-integrity",
            path: manifestRelPath,
            line: 1,
            message: `Declared export \`${subpath}\` pattern \`${target}\` matches no existing files in \`${prefix}\`.`,
          });
        }

        continue;
      }

      const fullTarget = join(repoRoot, resolvedTarget);

      if (!existsSync(fullTarget) || !statSync(fullTarget).isFile()) {
        violations.push({
          rule: "manifest-integrity",
          path: manifestRelPath,
          line: 1,
          message: `Declared export \`${subpath}\` target \`${target}\` does not resolve to an existing file (\`${resolvedTarget}\`).`,
        });
        continue;
      }

      if (!isInsideRealDir(realPackageRoot, fullTarget)) {
        violations.push({
          rule: "manifest-integrity",
          path: manifestRelPath,
          line: 1,
          message: `Declared export \`${subpath}\` target \`${target}\` resolves via symlink outside package root \`${prefix}\`.`,
        });
      }
    }
  }

  return { dependencies, packageExports, violations };
}

const MIN_PARALLEL_SOURCES = 64;

const ANALYZE_WORKER_URL = new URL("./analyze-worker.ts", import.meta.url);

async function analyzeRepoSourcesParallel(sources: readonly SourceInput[]): Promise<readonly AnalyzedModule[]> {
  const workerCount = Math.min(4, Math.max(1, availableParallelism()));

  if (!isMainThread || workerCount <= 1 || sources.length < MIN_PARALLEL_SOURCES) {
    return sources.map(analyzeRepoSource);
  }

  const buckets: SourceInput[][] = Array.from({ length: workerCount }, () => []);

  for (let index = 0; index < sources.length; index += 1) {
    const source = sources[index];

    if (source !== undefined) {
      buckets[index % workerCount]?.push(source);
    }
  }

  const [localBucket = [], ...remoteBuckets] = buckets.filter(bucket => bucket.length > 0);

  const remotePromise = Promise.all(
    remoteBuckets.map(
      bucket =>
        new Promise<readonly AnalyzedModule[]>((resolve, reject) => {
          const worker = new Worker(ANALYZE_WORKER_URL);
          let settled = false;

          const finish = (outcome: { readonly ok: true; readonly modules: readonly AnalyzedModule[] } | { readonly ok: false; readonly error: Error }) => {
            if (settled) return;

            settled = true;
            void worker.terminate();

            if (outcome.ok) {
              resolve(outcome.modules);
            } else {
              reject(outcome.error);
            }
          };

          worker.once("message", (modules: readonly AnalyzedModule[]) => {
            finish({ ok: true, modules });
          });

          worker.once("error", error => {
            finish({ ok: false, error: error instanceof Error ? error : new Error(String(error)) });
          });

          worker.once("exit", code => {
            if (!settled) {
              finish({ ok: false, error: new Error(`Architecture analyzer worker exited with status ${code}.`) });
            }
          });

          worker.postMessage(bucket);
        }),
    ),
  );

  const localModules = localBucket.map(analyzeRepoSource);
  const shardResults = await remotePromise;

  return [...localModules, ...shardResults.flat()];
}

function finalizeArchitectureCheck(repoRoot: string, modules: readonly AnalyzedModule[]) {
  const manifests = loadManifests(repoRoot);
  const violations = [...manifests.violations, ...evaluateFence(modules, manifests)].sort(compareViolations);

  return { ok: modules.length > 0 && violations.length === 0, modulesScanned: modules.length, violations };
}

export function runArchitectureCheck(repoRoot: string) {
  const modules = loadRepoSources(repoRoot).map(analyzeRepoSource);

  return finalizeArchitectureCheck(repoRoot, modules);
}

export async function runArchitectureCheckAsync(repoRoot: string) {
  const modules = await analyzeRepoSourcesParallel(loadRepoSources(repoRoot));

  return finalizeArchitectureCheck(repoRoot, modules);
}

function formatCliOutcome(result: ReturnType<typeof finalizeArchitectureCheck>, args: readonly string[]) {
  const summary = result.modulesScanned === 0
    ? "No source files found."
    : `Architecture check: ${result.violations.length} violations in ${result.modulesScanned} modules.`;

  const output = args.includes("--json")
    ? JSON.stringify(result, null, 2)
    : [summary, ...result.violations.map(v => `${v.path}:${v.line} [${v.rule}] ${v.message}`)].join("\n");

  return result.ok
    ? { exitCode: 0, stdout: output + "\n", stderr: "" }
    : { exitCode: 1, stdout: "", stderr: output + "\n" };
}

export function runCli(repoRoot: string, args: readonly string[]) {
  const unknown = args.find(arg => arg !== "--json");

  if (unknown !== undefined) return { exitCode: 2, stdout: "", stderr: `Unknown option: ${unknown}\n` };

  return formatCliOutcome(runArchitectureCheck(repoRoot), args);
}

export async function runCliAsync(repoRoot: string, args: readonly string[]) {
  const unknown = args.find(arg => arg !== "--json");

  if (unknown !== undefined) return { exitCode: 2, stdout: "", stderr: `Unknown option: ${unknown}\n` };

  return formatCliOutcome(await runArchitectureCheckAsync(repoRoot), args);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
  const outcome = await runCliAsync(repoRoot, process.argv.slice(2));

  if (outcome.stdout.length > 0) process.stdout.write(outcome.stdout);

  if (outcome.stderr.length > 0) process.stderr.write(outcome.stderr);

  process.exitCode = outcome.exitCode;
}
