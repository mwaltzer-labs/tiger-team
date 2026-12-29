import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function splitAlternatives(filter) {
  const parts = [];
  let current = "";
  let depth = 0;
  let inClass = false;

  for (let i = 0; i < filter.length; i += 1) {
    const ch = filter[i];

    if (ch === "\\" && i + 1 < filter.length) {
      current += ch + filter[i + 1];
      i += 1;
      continue;
    }

    if (inClass) {
      if (ch === "]") inClass = false;
      current += ch;
      continue;
    }

    if (ch === "[") {
      inClass = true;
      current += ch;
      continue;
    }

    if (ch === "(") depth += 1;
    else if (ch === ")" && depth > 0) depth -= 1;

    if (ch === "|" && depth === 0) {
      parts.push(current);
      current = "";
      continue;
    }

    current += ch;
  }

  parts.push(current);

  return parts;
}

function unescapeLiteral(branch) {
  return branch.replace(/\\(.)/gu, "$1");
}

function readTemplatePattern(text, openTick) {
  let chunk = "";
  let regexSource = "";
  let i = openTick + 1;

  while (i < text.length) {
    const ch = text[i];

    if (ch === "\\" && i + 1 < text.length) {
      chunk += text[i + 1];
      i += 2;
      continue;
    }

    if (ch === "`") {
      regexSource += escapeRegExp(chunk);

      return { end: i, regex: new RegExp(regexSource, "u") };
    }

    if (ch === "$" && text[i + 1] === "{") {
      regexSource += `${escapeRegExp(chunk)}.*`;
      chunk = "";
      i += 2;
      let braces = 1;
      let quote = "";

      while (i < text.length && braces > 0) {
        const inner = text[i];

        if (inner === "\\" && i + 1 < text.length) {
          i += 2;
          continue;
        }

        if (quote !== "") {
          if (inner === quote) quote = "";
          i += 1;
          continue;
        }

        if (inner === '"' || inner === "'") quote = inner;
        else if (inner === "{") braces += 1;
        else if (inner === "}") braces -= 1;

        i += 1;
      }

      continue;
    }

    chunk += ch;
    i += 1;
  }

  return undefined;
}

export function fileMatchesFilter(text, filter) {
  let direct;

  try {
    direct = new RegExp(filter, "u");
  } catch {
    return true;
  }

  if (direct.test(text)) return true;

  if (/\bdescribe(?:\.[a-z]+)?\s*\(/u.test(text)) return true;

  const plainBranches = splitAlternatives(filter).map(unescapeLiteral);

  const registration = /\b(?:test|it)(?:\.[a-z]+)?\s*\(\s*/gu;

  for (const match of text.matchAll(registration)) {
    const argStart = match.index + match[0].length;
    const first = text[argStart];

    if (first === '"' || first === "'") continue;

    if (first === "`") {
      const template = readTemplatePattern(text, argStart);

      if (!template) return true;

      if (plainBranches.some(branch => template.regex.test(branch))) return true;

      continue;
    }

    return true;
  }

  return false;
}

export function selectMatchingFiles(files, cwd, filter) {
  const matched = [];

  for (const file of files) {
    const text = readFileSync(path.resolve(cwd, file), "utf8");

    if (fileMatchesFilter(text, filter)) matched.push(file);
  }

  return matched;
}

function main(argv) {
  const [outPath, filter, ...rest] = argv;

  if (outPath === undefined || filter === undefined) {
    process.stderr.write("usage: test-json.mjs <out> <filter> --node <files...> --effect <files...>\n");

    return 2;
  }

  const nodeFiles = [];

  const effectFiles = [];

  let target = null;

  for (const arg of rest) {
    if (arg === "--node") {
      target = nodeFiles;
      continue;
    }

    if (arg === "--effect") {
      target = effectFiles;
      continue;
    }

    if (target === null) {
      process.stderr.write(`unexpected argument before --node or --effect: ${arg}\n`);

      return 2;
    }

    target.push(arg);
  }

  const repoRoot = path.resolve(import.meta.dirname, "../..");

  if (nodeFiles.length === 0 && effectFiles.length === 0) {
    process.stderr.write("no test files provided to test-json.mjs\n");

    return 2;
  }

  for (const [kind, files, cwd] of [["node", nodeFiles, process.cwd()], ["effect", effectFiles, repoRoot]]) {
    for (const file of files) {
      if (!existsSync(path.resolve(cwd, file))) {
        process.stderr.write(`missing ${kind} test file: ${file}\n`);

        return 1;
      }
    }
  }

  const matchedNode = selectMatchingFiles(nodeFiles, process.cwd(), filter);

  const matchedEffect = selectMatchingFiles(effectFiles, repoRoot, filter);

  const reporter = path.join(repoRoot, "tools/coherence/node_modules/@posthog/coherence/dist/enforcement/node-test-reporter.js");

  const vitestBin = path.join(repoRoot, "node_modules/vitest/vitest.mjs");

  const vitestConfig = path.join(repoRoot, "tools/vitest.effect.config.ts");

  const workDir = mkdtempSync(path.join(tmpdir(), "coherence-test-json-"));

  try {
    const testResults = [];
    let status = 0;

    function collect(output, args, cwd) {
      const run = spawnSync(process.execPath, args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

      if (run.stderr) process.stderr.write(run.stderr);

      if (run.error) throw run.error;

      if (run.status !== 0 && status === 0) status = run.status ?? 1;

      if (existsSync(output)) {
        const parsed = JSON.parse(readFileSync(output, "utf8"));

        if (Array.isArray(parsed.testResults)) testResults.push(...parsed.testResults);
      }
    }

    if (matchedNode.length === 0 && matchedEffect.length === 0) {
      process.stderr.write(`no test files matched filter: ${filter}\n`);
      status = 1;
    }

    if (matchedNode.length > 0) {
      const nodeOut = path.join(workDir, "node.json");
      collect(nodeOut, [
        "--test",
        `--test-reporter=${reporter}`,
        `--test-reporter-destination=${nodeOut}`,
        `--test-name-pattern=${filter}`,
        ...matchedNode,
      ], process.cwd());
    }

    if (matchedEffect.length > 0) {
      const effectOut = path.join(workDir, "effect.json");
      collect(effectOut, [
        vitestBin,
        "run",
        "--config",
        vitestConfig,
        "--reporter=json",
        `--outputFile=${effectOut}`,
        `--testNamePattern=${filter}`,
        ...matchedEffect,
      ], repoRoot);
    }

    writeFileSync(outPath, `${JSON.stringify({ testResults }, null, 2)}\n`);

    return status;
  } finally {
    rmSync(workDir, { force: true, recursive: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
