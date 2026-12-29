import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(fileURLToPath(new URL("../../", import.meta.url)));

const cli = resolve(repo, "tools/coherence/node_modules/@posthog/coherence/dist/cli.js");

const hookModule = resolve(repo, "tools/coherence/hook.mjs");

const MISSING_TOOL = "Coherence cannot run in this checkout (the tool or Node is missing), so edit advice is off. Run npm run setup inside nix develop.";

const HOOK_FAILED = "Coherence advice is off: the hook is missing or failed. Run npm run setup inside nix develop.";

function extractContext(stdout) {
  try {
    return JSON.parse(stdout).hookSpecificOutput?.additionalContext ?? "";
  } catch {
    return "";
  }
}

async function loadAnswerHook() {
  if (!existsSync(cli)) return { ok: false, message: MISSING_TOOL };

  if (!existsSync(hookModule)) return { ok: false, message: HOOK_FAILED };

  process.env.COHERENCE_TELEMETRY = "0";
  process.env.COHERENCE_NO_UPDATE_CHECK = "1";
  process.env.DO_NOT_TRACK = "1";

  try {
    const { answerHook } = await import("./hook.mjs");

    if (!answerHook) return { ok: false, message: HOOK_FAILED };

    return { ok: true, answerHook };
  } catch {
    return { ok: false, message: HOOK_FAILED };
  }
}

async function adviceFor(loaded, path) {
  if (!loaded.ok) return loaded.message;

  const event = { cwd: repo, tool_name: "Edit", tool_input: { file_path: resolve(path) } };

  try {
    const result = await loaded.answerHook("hook", "PostToolUse", event, repo);

    if (result.exit !== 0) return HOOK_FAILED;

    result.commit?.();

    return extractContext(result.stdout);
  } catch {
    return HOOK_FAILED;
  }
}

const paths = process.argv.slice(2);

if (paths.length > 0) {
  const loaded = await loadAnswerHook();
  const blocks = new Set();

  for (const path of paths) {
    for (const block of (await adviceFor(loaded, path)).split("\n\n")) {
      if (block) blocks.add(block);
    }
  }

  process.stdout.write([...blocks].join("\n\n"));
}
