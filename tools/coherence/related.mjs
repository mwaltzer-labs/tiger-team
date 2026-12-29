import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const repo = fileURLToPath(new URL("../../", import.meta.url));

function readJson(path) {
  try {
    return JSON.parse(readFileSync(join(repo, path), "utf8"));
  } catch {
    return undefined;
  }
}

const projects = readJson("coherence.config.json")?.projects ?? [];

export const owner = path => (projects.length ? projects.find(folder => path.startsWith(folder + "/")) : "");

export const covers = [
  [/^apps\/bot\/src\/domain\/addon-events\.ts$/u, ["apps/bot/test/core/addon-settlement-timing.test.ts", "apps/bot/test/core/addon-trade-report.test.ts", "apps/bot/test/core/addon-raid-binding.test.ts"]],
  [/^packages\/core\/src\/discord\/post-once\.ts$/u, ["apps/bot/test/role-reconciliation.test.ts", "apps/bot/test/raid-jobs.test.ts"]],
  [/^apps\/bot\/src\/discord-format\.ts$/u, ["apps/bot/test/officer-digest.test.ts", "apps/bot/test/raid-roster-text.test.ts", "apps/bot/test/warcraftlogs-pull.test.ts", "apps/bot/test/role-reconciliation.test.ts"]],
  [/^addon\/TigerQuartermaster\/RaidTools\.lua$/u, ["addon/test/client.test.lua", "addon/test/strategy.test.lua", "addon/test/stress.test.lua"]],
  [/^addon\/TigerQuartermaster\/UI\.lua$/u, ["addon/test/client.test.lua", "addon/test/raidtools.test.lua"]],
  [/^addon\/TigerQuartermaster\/(Main|ClientAdapter)\.lua$/u, ["addon/test/client.test.lua", "addon/test/restricted-values.test.lua"]],
  [/^apps\/bot\/src\/raid-event-signup\.ts$/u, ["apps/bot/test/raid-hold.test.ts"]],
  [/^apps\/bot\/src\/events-[^/]+\.ts$/u, ["apps/bot/test/events.test.ts", "apps/bot/test/raid-events.test.ts"]],
  [/^apps\/bot\/src\/(agent-warcraftlogs|warcraftlogs-[^/]+)\.ts$/u, ["apps/bot/test/warcraftlogs.test.ts", "apps/bot/test/warcraftlogs-pull.test.ts"]],
  [/^apps\/bot\/src\/warcraftlogs-(link|text|compare)\.ts$/u, ["apps/bot/test/warcraftlogs-live-fallback.test.ts"]],
  [/^apps\/bot\/src\/agent-parity-[^/]+\.ts$/u, ["apps/bot/test/agent-parity.test.ts"]],
  [/^apps\/site\/src\/(pages|components|layouts)\//u, ["apps/site/src/lib/site-build.test.ts"]],
];

const jsFile = /\.(?:ts|tsx|mjs)$/u;

const jsTestFile = /\.test\.(?:ts|tsx|mjs)$/u;

const importSpec = /(?:from|import)\s*\(?\s*["']([^"']+)["']/gu;

const stemOf = path => posix.basename(path).replace(/\.(?:effect\.)?test\.(?:ts|tsx|mjs)$/u, "").replace(/\.(?:ts|tsx|mjs|lua|go|py|astro)$/u, "");

function sameName(path) {
  const project = owner(path);
  const dir = posix.dirname(path);
  const name = posix.basename(path);
  const dot = name.lastIndexOf(".");
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  const tests = project === undefined ? "" : posix.join(project, "test");

  if (ext === ".lua") return tests ? [posix.join(tests, stem.toLowerCase() + ".test.lua")] : [];

  if (ext === ".go") return [posix.join(dir, stem + "_test.go")];

  if (ext === ".py") return [posix.join(dir, "test_" + name)];

  if ([".ts", ".tsx", ".mjs"].includes(ext)) {
    const list = tests ? [posix.join(tests, stem + ".test.ts"), posix.join(tests, "effect", stem + ".effect.test.ts"), posix.join(tests, "core", stem + ".test.ts")] : [];

    return [...list, posix.join(dir, stem + ".test" + ext)];
  }

  return [];
}

function packageAliases() {
  return ["packages/core", "packages/ui"].flatMap(dir => {
    const pkg = readJson(posix.join(dir, "package.json"));

    return Object.entries(pkg?.exports ?? {}).flatMap(([key, value]) =>
      pkg?.name && value?.startsWith?.(".") ? [[posix.join(pkg.name, key), posix.join(dir, value)]] : [],
    );
  });
}

function resolveAlias(spec, aliases) {
  for (const [entry, target] of aliases) {
    if (spec === entry) return target;

    const star = entry.indexOf("*");

    if (star !== -1 && spec.length >= entry.length - 1 && spec.startsWith(entry.slice(0, star)) && spec.endsWith(entry.slice(star + 1)))
      return target.replace("*", spec.slice(star, spec.length - (entry.length - star - 1)));
  }
}

const CODE_ROOTS = ["apps", "packages", "scripts", "tools"];

function buildImportIndex() {
  const files = new Set();
  const testFiles = [];

  function walk(dir, rel) {
    let entries;

    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) continue;

        walk(join(dir, entry.name), rel ? rel + "/" + entry.name : entry.name);
      } else if (jsFile.test(entry.name)) {
        const path = rel ? rel + "/" + entry.name : entry.name;

        files.add(path);

        if (jsTestFile.test(entry.name)) testFiles.push(path);
      }
    }
  }

  let rootEntries = [];

  try {
    rootEntries = readdirSync(repo, { withFileTypes: true });
  } catch {
    rootEntries = [];
  }

  let walkedCodeRoot = false;

  for (const entry of rootEntries) {
    if (entry.isDirectory()) {
      if (CODE_ROOTS.includes(entry.name)) {
        walkedCodeRoot = true;
        walk(join(repo, entry.name), entry.name);
      }
    } else if (jsFile.test(entry.name)) {
      files.add(entry.name);

      if (jsTestFile.test(entry.name)) testFiles.push(entry.name);
    }
  }

  if (!walkedCodeRoot) {
    walk(repo, "");
  }

  const aliases = packageAliases();
  const importers = new Map();
  const fan = new Map();

  for (const testPath of testFiles) {
    let text;

    try {
      text = readFileSync(join(repo, testPath), "utf8");
    } catch {
      continue;
    }

    if (!text.includes("from") && !text.includes("import")) {
      fan.set(testPath, 0);
      continue;
    }

    const seen = new Set();
    const dir = posix.dirname(testPath);

    for (const [, spec] of text.matchAll(importSpec)) {
      const base = spec.startsWith(".") ? posix.join(dir, spec) : spec.startsWith("@tiger/") ? resolveAlias(spec, aliases) : undefined;

      if (!base) continue;

      let hit;

      if (files.has(base)) hit = base;
      else if (files.has(base + ".ts")) hit = base + ".ts";
      else if (files.has(base + ".tsx")) hit = base + ".tsx";
      else if (files.has(base + ".mjs")) hit = base + ".mjs";
      else if (files.has(base + "/index.ts")) hit = base + "/index.ts";
      else if (base.endsWith(".js")) {
        const tsCandidate = base.slice(0, -3) + ".ts";

        if (files.has(tsCandidate)) hit = tsCandidate;
      }

      if (hit && !jsTestFile.test(hit)) seen.add(hit);
    }

    fan.set(testPath, seen.size);

    for (const hit of seen) {
      const list = importers.get(hit);

      if (list) list.push(testPath);
      else importers.set(hit, [testPath]);
    }
  }

  return { importers, fan };
}

function targets(plan) {
  const spec = readJson(posix.join("verify", plan));
  const checks = spec?.checks;
  const sources = Array.isArray(spec?.sources) ? spec.sources.map(String) : [];

  if (!Array.isArray(checks)) return sources;

  const args = checks.flatMap(check => (Array.isArray(check) ? check.map(String) : []));
  const configs = args.flatMap(arg => (/^verify\/tsconfig\.[^/]+\.json$/u.test(arg) ? [readJson(arg)] : []));

  return [...sources, ...args, ...configs.flatMap(config => [...(config?.include ?? []), ...(config?.files ?? [])]).map(entry => posix.join("verify", entry))];
}

const patternCache = new Map();

const pattern = target => {
  let compiled = patternCache.get(target);

  if (compiled === undefined) {
    compiled = new RegExp("^" + target.split("*").map(part => part.replace(/[.+?^${}()|[\]\\]/gu, "\\$&")).join("[^/]*") + "$", "u");
    patternCache.set(target, compiled);
  }

  return compiled;
};

const matchesTarget = (target, path) => target === path || (target.includes("*") && pattern(target).test(path));

const exists = path => existsSync(join(repo, path));

function adviceForPath(path, index, planList) {
  const direct = sameName(path).filter(exists);
  const mapped = covers.flatMap(([source, list]) => (source.test(path) ? list : [])).filter(exists);
  const stem = stemOf(path);

  const imported = (index.importers.get(path) ?? [])
    .map(test => ({ test, rank: stemOf(test) === stem ? 0 : 1, fan: index.fan.get(test) ?? 0 }))
    .sort((a, b) => a.rank - b.rank || a.fan - b.fan || a.test.localeCompare(b.test))
    .map(item => item.test);

  const tests = [...new Set([...direct, ...mapped, ...imported])];
  const primaryTargets = [path, ...direct];
  const secondaryTargets = tests.slice(0, 5).filter(test => !direct.includes(test));
  const primaryPlans = [];
  const secondaryPlans = [];
  const folderPlans = [];

  for (const plan of planList) {
    if (plan.targets.some(target => primaryTargets.some(item => matchesTarget(target, item)))) primaryPlans.push(plan.path);
    else if (plan.targets.some(target => secondaryTargets.some(item => matchesTarget(target, item)))) secondaryPlans.push(plan.path);
    else if (plan.targets.some(target => path.startsWith(target + "/"))) folderPlans.push(plan.path);
  }

  const directPlans = [...primaryPlans, ...secondaryPlans];
  const plans = tests.length === 0 && directPlans.length === 0 ? folderPlans : directPlans;

  return { direct, mapped, imported, plans };
}

export function relatedChecks(paths) {
  if (!paths.length) return;

  const index = paths.some(path => jsFile.test(path)) ? buildImportIndex() : { importers: new Map(), fan: new Map() };

  const planList = existsSync(join(repo, "verify"))
    ? readdirSync(join(repo, "verify")).sort().flatMap(name => (name.endsWith(".verify.json") ? [{ path: "verify/" + name, targets: targets(name) }] : []))
    : [];

  const found = paths.map(path => adviceForPath(path, index, planList));
  const tests = [...new Set([...found.flatMap(item => item.direct), ...found.flatMap(item => item.mapped), ...found.flatMap(item => item.imported)])];
  const plans = [...new Set(found.flatMap(item => item.plans))];
  const shownTests = tests.slice(0, 5);
  const shownPlans = plans.slice(0, 3);
  const shown = [...shownTests, ...shownPlans];

  if (!shown.length) return;

  const extra = tests.length - shownTests.length + plans.length - shownPlans.length;
  const more = extra ? "\nAnd " + extra + " more." : "";

  return "Related checks (not run)\n" + shown.join("\n") + more;
}

function run(ctx) {
  const context = relatedChecks(ctx.writtenFiles.map(file => posix.relative(repo, posix.join(ctx.root, file))));

  return context && { context };
}

export const related = { id: "related-checks", events: ["PostToolUse"], run };

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const advice = relatedChecks(process.argv.slice(2).values().map(arg => relative(repo, resolve(arg)).split(sep).join("/")).filter(path => path && !path.startsWith("..")).toArray());

  if (advice) console.log(advice);
}
