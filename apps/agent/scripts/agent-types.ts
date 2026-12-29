import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AGENT_CONFIG } from "./agent-config.ts";

const DEFAULT_AGENT_DIR = fileURLToPath(new URL("../", import.meta.url));

const DEFAULT_REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

const DEFAULT_SCRIPT_FILE = fileURLToPath(import.meta.url);

const CacheEntrySchema = Schema.fromJsonString(
  Schema.Struct({
    inputHash: Schema.String,
    outputHash: Schema.String,
  }),
);

const PackageVersionSchema = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.String.check(Schema.isMinLength(1)),
  }),
);

const decodeCacheEntry = Schema.decodeUnknownOption(CacheEntrySchema);

const decodePackageVersion = Schema.decodeUnknownOption(PackageVersionSchema);

export const NORMALIZED_HEADER = "// Generated from apps/agent/scripts/agent-config.ts by apps/agent/scripts/agent-types.ts";

export interface AgentTypesOptions {
  readonly agentDir?: string;
  readonly repoRoot?: string;
  readonly outputFile?: string;
  readonly cacheFile?: string;
  readonly wranglerBin?: string;
  readonly wranglerPackageFile?: string;
  readonly scriptFile?: string;
  readonly configJson?: string;
  readonly runWrangler?: (params: {
    readonly wranglerBin: string;
    readonly configFile: string;
    readonly stagedOutput: string;
    readonly agentDir: string;
  }) => void | Promise<void>;
}

export interface AgentTypesResult {
  readonly cacheHit: boolean;
  readonly inputHash: string | null;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

async function readTextIfPresent(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

async function readPackageVersion(path: string): Promise<string | null> {
  const text = await readTextIfPresent(path);

  if (text === null) return null;

  return Option.match(decodePackageVersion(text), {
    onNone: () => null,
    onSome: (pkg) => {
      const trimmed = pkg.version.trim();

      return trimmed.length > 0 ? trimmed : null;
    },
  });
}

async function collectTsFiles(rootDir: string, prefix: string = ""): Promise<string[]> {
  let entries;

  try {
    entries = await readdir(rootDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const found: string[] = [];

  for (const entry of entries) {
    const rel = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name;
    const abs = join(rootDir, entry.name);

    if (entry.isDirectory()) {
      found.push(...(await collectTsFiles(abs, rel)));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      found.push(rel);
    }
  }

  return found.toSorted();
}

function resolveWorkerdPackageFile(wranglerPackageFile: string): string | null {
  try {
    return createRequire(wranglerPackageFile).resolve("workerd/package.json");
  } catch {
    return null;
  }
}

export async function computeAgentTypesInputHash(options: AgentTypesOptions = {}): Promise<string | null> {
  const agentDir = options.agentDir ?? DEFAULT_AGENT_DIR;
  const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
  const wranglerPackageFile = options.wranglerPackageFile ?? join(repoRoot, "node_modules/wrangler/package.json");
  const scriptFile = options.scriptFile ?? DEFAULT_SCRIPT_FILE;

  const configJson =
    options.configJson ??
    JSON.stringify({
      ...AGENT_CONFIG,
      main: join(agentDir, AGENT_CONFIG.main),
    });

  const wranglerVersion = await readPackageVersion(wranglerPackageFile);

  if (wranglerVersion === null) {
    return null;
  }

  const workerdPackageFile = resolveWorkerdPackageFile(wranglerPackageFile);
  const workerdVersion = workerdPackageFile === null ? null : await readPackageVersion(workerdPackageFile);

  if (workerdVersion === null) {
    return null;
  }

  const hash = createHash("sha256");

  hash.update(`header:${NORMALIZED_HEADER}\n`);
  hash.update(`wrangler:${wranglerVersion}\n`);
  hash.update(`workerd:${workerdVersion}\n`);
  hash.update(`config:${configJson}\n`);

  const staticInputs: readonly [label: string, path: string][] = [
    ["package.json", join(agentDir, "package.json")],
    ["wrangler.jsonc", join(agentDir, "wrangler.jsonc")],
    ["scripts/agent-types.ts", scriptFile],
  ];

  for (const [label, path] of staticInputs) {
    const text = await readTextIfPresent(path);

    hash.update(`file:${label}:${text === null ? "missing" : sha256(text)}\n`);
  }

  const srcDir = join(agentDir, "src");
  const srcFiles = await collectTsFiles(srcDir);

  for (const rel of srcFiles) {
    const content = await readTextIfPresent(join(srcDir, rel));

    hash.update(`src:${rel}:${content === null ? "missing" : sha256(content)}\n`);
  }

  return hash.digest("hex");
}

function defaultRunWrangler(params: {
  readonly wranglerBin: string;
  readonly configFile: string;
  readonly stagedOutput: string;
  readonly agentDir: string;
}): void {
  execFileSync(process.execPath, [params.wranglerBin, "types", "--config", params.configFile, params.stagedOutput], {
    cwd: params.agentDir,
    stdio: "inherit",
  });
}

export async function generateAgentTypes(options: AgentTypesOptions = {}): Promise<AgentTypesResult> {
  const agentDir = options.agentDir ?? DEFAULT_AGENT_DIR;
  const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
  const outputFile = options.outputFile ?? join(agentDir, "worker-configuration.d.ts");
  const cacheFile = options.cacheFile ?? join(repoRoot, "node_modules/.cache/tiger-agent-types.json");
  const wranglerBin = options.wranglerBin ?? join(repoRoot, "node_modules/wrangler/bin/wrangler.js");
  const runWrangler = options.runWrangler ?? defaultRunWrangler;

  const configJson =
    options.configJson ??
    JSON.stringify({
      ...AGENT_CONFIG,
      main: join(agentDir, AGENT_CONFIG.main),
    });

  const inputHash = await computeAgentTypesInputHash({ ...options, agentDir, repoRoot, configJson });
  const cachedText = inputHash === null ? null : await readTextIfPresent(cacheFile);
  const existingOutput = inputHash === null ? null : await readTextIfPresent(outputFile);
  const cachedEntry = cachedText === null ? Option.none() : decodeCacheEntry(cachedText);

  const isCacheHit =
    inputHash !== null &&
    existingOutput !== null &&
    Option.isSome(cachedEntry) &&
    cachedEntry.value.inputHash === inputHash &&
    cachedEntry.value.outputHash === sha256(existingOutput);

  if (isCacheHit) {
    return { cacheHit: true, inputHash };
  }

  const stagedOutput = join(dirname(outputFile), `.worker-configuration.${process.pid}.${Date.now()}.d.ts`);
  const stagedCacheFile = join(dirname(cacheFile), `.tiger-agent-types.${process.pid}.${Date.now()}.json`);
  const directory = await mkdtemp(join(tmpdir(), "tiger-agent-types-"));
  const configFile = join(directory, "wrangler.json");

  try {
    await writeFile(configFile, configJson);
    await runWrangler({ wranglerBin, configFile, stagedOutput, agentDir });

    const generated = await readFile(stagedOutput, "utf8");
    const normalized = generated.replace(/^\/\/ Generated by Wrangler by running `[^`]+`/mu, NORMALIZED_HEADER);

    await writeFile(stagedOutput, normalized);
    await rename(stagedOutput, outputFile);

    if (inputHash !== null) {
      await mkdir(dirname(cacheFile), { recursive: true });
      await writeFile(stagedCacheFile, `${JSON.stringify({ inputHash, outputHash: sha256(normalized) }, null, 2)}\n`);
      await rename(stagedCacheFile, cacheFile);
    }

    return { cacheHit: false, inputHash };
  } finally {
    await rm(stagedOutput, { force: true });
    await rm(stagedCacheFile, { force: true });
    await rm(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await generateAgentTypes();
}
