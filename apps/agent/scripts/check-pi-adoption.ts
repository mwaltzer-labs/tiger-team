import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import * as Schema from "effect/Schema";
import { requireTestStage } from "../../bot/test-stage.ts";
import { AGENT_CONFIG, agentBundle } from "./agent-config.ts";
import { PiMetadataError, cloudflareCredentials, piCloudflare, piQuery, piQueryNumber, waitForPiNamespaceReady, waitForPiWorker } from "./pi-cloudflare.ts";
import { agentDirectory, buildPi, releasePi } from "./pi-release.ts";

const stage = requireTestStage(`e2e-pi-${process.env["GITHUB_RUN_ID"]}-${process.env["GITHUB_RUN_ATTEMPT"]}`);

const credentials = cloudflareCredentials();

if (process.env["GITHUB_ACTIONS"] !== "true" || !/^e2e-pi-[0-9]+-[0-9]+$/u.test(stage) || credentials === null) {
  throw new Error("The Pi adoption check requires its isolated CI stage.");
}

const { account, token } = credentials;

const name = `${AGENT_CONFIG.name}-${stage}`;

const api = piCloudflare(account, token);

buildPi();

const directory = await mkdtemp(join(tmpdir(), "pi-adoption-"));

const seedConfig = join(directory, "wrangler.json");

const sentinel = { name: "adoption-proof" };

try {
  await writeFile(seedConfig, JSON.stringify({
    name,
    account_id: account,
    main: fileURLToPath(new URL("worker.js", agentBundle)),
    compatibility_date: AGENT_CONFIG.compatibility_date,
    compatibility_flags: AGENT_CONFIG.compatibility_flags,
    workers_dev: false,
    preview_urls: false,
    durable_objects: AGENT_CONFIG.durable_objects,
    migrations: AGENT_CONFIG.migrations,
    vars: { MODEL_ID: AGENT_CONFIG.vars.MODEL_ID, MODEL_FALLBACK_ID: "" },
    find_additional_modules: true,
    rules: [{ type: "CompiledWasm", globs: ["**/*.wasm"] }],
  }));
  const wrangler = fileURLToPath(new URL("../../../node_modules/wrangler/bin/wrangler.js", import.meta.url));

  try {
    execFileSync(process.execPath, [wrangler, "deploy", "--no-bundle", "--config", seedConfig], { cwd: agentDirectory, stdio: "inherit" });
  } catch (error) {
    await waitForPiWorker(api, name, false).catch(() => { throw error; });
    console.log("Wrangler failed after the upload, but the Pi Worker has its expected setup.");
  }

  const before = await waitForPiWorker(api, name, false);

  for (const namespace of before.namespaces) {
    await waitForPiNamespaceReady(api, namespace, sentinel);
    await piQuery(api, namespace, sentinel, [
      "CREATE TABLE IF NOT EXISTS adoption_proof (marker INTEGER PRIMARY KEY)",
      "INSERT OR IGNORE INTO adoption_proof VALUES (1)",
    ]);
    assert.equal(await piQueryNumber(api, namespace, sentinel, "SELECT count(*) FROM adoption_proof WHERE marker = 1"), 1);
  }

  await releasePi(api, stage);

  for (const namespace of before.namespaces) {
    assert.equal(await piQueryNumber(api, namespace, sentinel, "SELECT count(*) FROM adoption_proof WHERE marker = 1"), 1);
  }

  console.log("The Pi adoption preserved both namespace IDs and both test records.");
} finally {
  await rm(directory, { recursive: true, force: true }).catch(() => {
    console.error("Could not remove the Pi adoption test directory.");
  });

  try {
    await api(Schema.Struct({ success: Schema.Literal(true) }), `/workers/scripts/${name}?force=true`, { method: "DELETE" });
  } catch (error) {
    if (!(error instanceof PiMetadataError) || error.status !== 404) {
      console.error("Could not delete the Pi adoption test Worker.");
    }
  }
}
