import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_CONTRIBUTORS, readStdinJson, runHook } from "@posthog/coherence/hooks";
import { writtenPaths } from "./node_modules/@posthog/coherence/dist/lifecycle/hook.js";
import { owner, related, relatedChecks, repo } from "./related.mjs";

const checks = new Set(["spec-at-edit", "edit-chokepoints", "boundaries", "mirror-alarm"]);

const contributors = DEFAULT_CONTRIBUTORS.filter(item => checks.has(item.id));

function edited(host, event, input, base) {
  if (event !== "PostToolUse" || host === "hook-antigravity" || !input) return [];

  return writtenPaths(input, base)
    .map(path => relative(repo, path))
    .filter(path => path && !path.startsWith(".."));
}

function patchByProject(input, base) {
  const data = input.tool_input;

  const patch = [data, data?.patch, data?.input, data?.command].find(value => value?.startsWith?.("*** Begin Patch"));

  if (!patch?.trimEnd().endsWith("*** End Patch")) return [];

  const groups = new Map();

  const body = patch.trimEnd().replace(/\n?\*\*\* End Patch$/u, "");

  for (const section of body.split(/\n(?=\*\*\* (?:Add|Update|Delete) File: )/u).slice(1)) {
    const names = [...section.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gmu)].map(match => relative(repo, resolve(base, match[1].trim())));

    for (const project of new Set(names.map(owner))) {
      if (project !== undefined) groups.set(project, [...(groups.get(project) ?? []), section]);
    }
  }

  const header = patch.slice(0, patch.indexOf("\n") + 1);

  return [...groups.values()].map(parts => header + parts.join("\n") + "\n*** End Patch");
}

function context(result) {
  try {
    return JSON.parse(result.stdout).hookSpecificOutput?.additionalContext ?? "";
  } catch {
    return "";
  }
}

function combine(event, results, extra) {
  const blocks = new Set([...results.map(context), extra ?? ""].flatMap(text => text.split("\n\n")).filter(Boolean));

  const stdout = blocks.size
    ? JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: [...blocks].join("\n\n") } }) + "\n"
    : "";

  return {
    stdout,
    stderr: [...new Set(results.map(result => result.stderr).filter(Boolean))].join(""),
    exit: Math.max(0, ...results.map(result => result.exit)),
    commit: () => results.forEach(result => result.commit?.())
  };
}

export async function answerHook(host, event, input, cwd = process.cwd()) {
  const base = input?.cwd ? resolve(input.cwd) : cwd;

  const paths = edited(host, event, input, base);

  const owners = new Set(paths.map(owner));

  if (owners.size === 0 || (owners.size === 1 && !owners.has(undefined))) {
    if (host === "hook-antigravity") {
      const { runAntigravityHook } = await import("./node_modules/@posthog/coherence/dist/lifecycle/antigravity.js");

      return runAntigravityHook(event, input, cwd, { contributors: [...contributors, related] });
    }

    return runHook(event, input, cwd, { contributors: [...contributors, related] });
  }

  const results = [];

  for (const part of patchByProject(input, base)) results.push(await runHook(event, { ...input, tool_input: part }, cwd, { contributors }));

  return combine(event, results, relatedChecks(paths));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , host, event] = process.argv;

  const input = await readStdinJson(process.stdin);

  const result = await answerHook(host, event, input, process.cwd());

  if (result.stderr) process.stderr.write(result.stderr);

  process.stdout.write(result.stdout, error => {
    if (!error) result.commit?.();
  });

  process.exitCode = result.exit;
}
