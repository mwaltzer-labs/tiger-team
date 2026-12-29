import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(fileURLToPath(new URL("../../", import.meta.url)));

const cli = resolve(repo, "tools/coherence/node_modules/@posthog/coherence/dist/cli.js");

const hookModule = resolve(repo, "tools/coherence/hook.mjs");

const SETUP = "Coherence advice is off: the hook is missing or failed. Run npm run setup inside nix develop.";

function extractContext(stdout) {
  try {
    return JSON.parse(stdout).hookSpecificOutput?.additionalContext ?? "";
  } catch {
    return "";
  }
}

async function loadAnswerHook() {
  if (!existsSync(cli) || !existsSync(hookModule)) return undefined;

  process.env.COHERENCE_TELEMETRY = "0";
  process.env.COHERENCE_NO_UPDATE_CHECK = "1";
  process.env.DO_NOT_TRACK = "1";

  try {
    const { answerHook } = await import("./hook.mjs");

    return answerHook;
  } catch {
    return undefined;
  }
}

async function adviceFor(answerHook, path) {
  if (!answerHook) return SETUP;

  const event = { cwd: repo, tool_name: "Edit", tool_input: { file_path: resolve(path) } };

  try {
    const result = await answerHook("hook", "PostToolUse", event, repo);

    if (result.exit !== 0) return SETUP;

    result.commit?.();

    return extractContext(result.stdout);
  } catch {
    return SETUP;
  }
}

const paths = process.argv.slice(2);

if (paths.length > 0) {
  const answerHook = await loadAnswerHook();
  const blocks = new Set();

  for (const path of paths) {
    for (const block of (await adviceFor(answerHook, path)).split("\n\n")) {
      if (block) blocks.add(block);
    }
  }

  process.stdout.write([...blocks].join("\n\n"));
}
