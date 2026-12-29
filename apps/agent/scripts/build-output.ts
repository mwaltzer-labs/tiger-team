import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { stampDebugId } from "../../bot/sentry-debug-id.ts";
import { AGENT_CONFIG } from "./agent-config.ts";

const agentDirectory = fileURLToPath(new URL("../", import.meta.url));

const distDirectory = join(agentDirectory, "dist");

const wrangler = fileURLToPath(new URL("../../../node_modules/wrangler/bin/wrangler.js", import.meta.url));

const compatibilityFlags = AGENT_CONFIG.compatibility_flags.flatMap((flag) => ["--compatibility-flags", flag]);

await rm(distDirectory, { recursive: true, force: true });

execFileSync(process.execPath, [
  wrangler,
  "deploy",
  "--dry-run",
  "--minify",
  AGENT_CONFIG.main,
  "--name",
  AGENT_CONFIG.name,
  "--compatibility-date",
  AGENT_CONFIG.compatibility_date,
  ...compatibilityFlags,
  "--outdir",
  "dist",
], { cwd: agentDirectory, stdio: "inherit" });

const directory = join(agentDirectory, ".cloudflare/output/v0");

const workerDirectory = `${directory}/workers/default`;

const bundleDirectory = `${workerDirectory}/bundle`;

const env = Object.fromEntries([
  ...Object.entries(AGENT_CONFIG.vars).map(([name, value]) => [name, { type: "text", value }]),
  [AGENT_CONFIG.ai.binding, { type: "ai" }],
  ...AGENT_CONFIG.vpc_services.map((binding) => [binding.binding, { type: "vpc-service", id: binding.service_id }]),
  ...AGENT_CONFIG.durable_objects.bindings.map((binding) => [binding.name, { type: "durable-object", worker: AGENT_CONFIG.name, exportName: binding.class_name }]),
]);

const exports = Object.fromEntries(AGENT_CONFIG.migrations.flatMap((migration) => migration.new_sqlite_classes.map((name) => [name, { type: "durable-object", storage: "sqlite" }])));

await rm(bundleDirectory, { recursive: true, force: true });

await mkdir(bundleDirectory, { recursive: true });

const rawCode = await readFile(join(distDirectory, "worker.js"), "utf8");

const stamped = stampDebugId(rawCode, await readFile(join(distDirectory, "worker.js.map"), "utf8"));

await writeFile(join(bundleDirectory, "worker.js"), stamped.code);

await writeFile(join(bundleDirectory, "worker.js.map"), stamped.map);

const wasmModules = (await readdir(distDirectory)).filter((name) => /^[0-9a-f]{40}-quickjs\.wasm$/u.test(name));

if (!/import[^;]*from\s*"\.\/[0-9a-f]{40}-quickjs\.wasm"/u.test(rawCode) || wasmModules.length !== 1) {
  throw new Error("Expected worker.js to import exactly one QuickJS WebAssembly module. Check the code mode build.");
}

for (const name of wasmModules) await copyFile(join(distDirectory, name), join(bundleDirectory, name));

await writeFile(`${directory}/config.json`, JSON.stringify({ buildContext: { isPreview: false } }));

await writeFile(`${workerDirectory}/worker.config.json`, JSON.stringify({
  name: AGENT_CONFIG.name,
  compatibilityDate: AGENT_CONFIG.compatibility_date,
  compatibilityFlags: AGENT_CONFIG.compatibility_flags,
  workersDev: AGENT_CONFIG.workers_dev,
  previewUrls: AGENT_CONFIG.preview_urls,
  env,
  exports,
  observability: { enabled: AGENT_CONFIG.observability.enabled, logs: { invocationLogs: AGENT_CONFIG.observability.logs.invocation_logs } },
  manifest: { type: "complete", mainModule: "worker.js", modules: { "worker.js": { type: "esm" }, "worker.js.map": { type: "sourcemap" }, ...Object.fromEntries(wasmModules.map((name) => [name, { type: "wasm" }])) } },
}));
