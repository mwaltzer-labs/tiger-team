import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const TEST_MODULES = new Set(["node:test", "vitest", "@effect/vitest"]);

const LEAF_TEST_NAMES = new Set(["test", "it"]);

const GLOBAL_TEST_NAMES = new Set(["test", "it", "describe", "suite"]);

const LEAF_TEST_MODIFIERS = new Set(["only", "skip", "todo", "effect", "live", "scoped", "scopedLive", "fails", "concurrent", "sequential"]);

const PURE_GLOBALS = new Set([
  "Object",
  "Array",
  "String",
  "Number",
  "Boolean",
  "BigInt",
  "Symbol",
  "Math",
  "Date",
  "JSON",
  "RegExp",
  "Set",
  "Map",
  "WeakSet",
  "WeakMap",
  "URL",
  "URLSearchParams",
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "Buffer",
  "Uint8Array",
  "Int32Array",
  "TextEncoder",
  "TextDecoder",
]);

const PURE_PATH_EXPORTS = new Set(["posix", "join", "resolve", "dirname", "basename", "relative", "normalize", "extname"]);

const PURE_URL_EXPORTS = new Set(["fileURLToPath", "pathToFileURL"]);

function hasParseDiagnostics(sourceFile) {
  return Array.isArray(sourceFile.parseDiagnostics) && sourceFile.parseDiagnostics.length > 0;
}

function collectBindingNames(name, target) {
  if (ts.isIdentifier(name)) {
    target.add(name.text);

    return;
  }

  if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    for (const element of name.elements) {
      if (ts.isBindingElement(element)) collectBindingNames(element.name, target);
    }
  }
}

function isPureCallee(expr, pureImportedIds, shadowed) {
  let root = expr;

  while (ts.isPropertyAccessExpression(root)) root = root.expression;

  if (!ts.isIdentifier(root)) return false;

  if (pureImportedIds.has(root.text)) return true;

  return PURE_GLOBALS.has(root.text) && !shadowed.has(root.text);
}

function isPureClass(node, pureImportedIds, shadowed) {
  if (ts.canHaveDecorators(node) && (ts.getDecorators(node)?.length ?? 0) > 0) return false;

  if (node.heritageClauses) {
    for (const clause of node.heritageClauses) {
      for (const type of clause.types) {
        if (!isPureExpression(type.expression, pureImportedIds, shadowed)) return false;
      }
    }
  }

  for (const member of node.members) {
    if (ts.isClassStaticBlockDeclaration(member)) return false;

    const isStatic = ts.canHaveModifiers(member) && (ts.getModifiers(member)?.some(mod => mod.kind === ts.SyntaxKind.StaticKeyword) ?? false);

    if (isStatic && ts.isPropertyDeclaration(member) && member.initializer) {
      if (!isPureExpression(member.initializer, pureImportedIds, shadowed)) return false;
    }
  }

  return true;
}

function isPureExpression(node, pureImportedIds, shadowed) {
  if (!node) return true;

  if (ts.isFunctionLike(node)) return true;

  if (ts.isClassExpression(node)) return isPureClass(node, pureImportedIds, shadowed);

  if (ts.isAwaitExpression(node) || ts.isTaggedTemplateExpression(node)) return false;

  if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
    if (!isPureCallee(node.expression, pureImportedIds, shadowed)) return false;

    for (const arg of node.arguments ?? []) {
      if (!isPureExpression(arg, pureImportedIds, shadowed)) return false;
    }

    return true;
  }

  let pure = true;

  ts.forEachChild(node, child => {
    if (pure && !isPureExpression(child, pureImportedIds, shadowed)) pure = false;
  });

  return pure;
}

function isLeafTestCallee(callee, leafTestIds, testNamespaces) {
  if (ts.isIdentifier(callee)) return leafTestIds.has(callee.text);

  if (ts.isPropertyAccessExpression(callee)) {
    const obj = callee.expression;
    const prop = callee.name.text;

    if (ts.isIdentifier(obj) && leafTestIds.has(obj.text) && LEAF_TEST_MODIFIERS.has(prop)) return true;

    if (ts.isIdentifier(obj) && testNamespaces.has(obj.text) && LEAF_TEST_NAMES.has(prop)) return true;

    if (
      ts.isPropertyAccessExpression(obj)
      && ts.isIdentifier(obj.expression)
      && testNamespaces.has(obj.expression.text)
      && LEAF_TEST_NAMES.has(obj.name.text)
      && LEAF_TEST_MODIFIERS.has(prop)
    ) {
      return true;
    }
  }

  return false;
}

function analyzeSource(text, fileName = "test.tsx") {
  const sourceFile = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

  if (hasParseDiagnostics(sourceFile)) return { uncertain: true, titles: [], relativeImports: [] };

  const leafTestIds = new Set(LEAF_TEST_NAMES);

  const testNamespaces = new Set();

  const pureImportedIds = new Set();

  const shadowed = new Set();

  const relativeImports = [];

  for (const stmt of sourceFile.statements) {
    if (ts.isImportDeclaration(stmt)) {
      if (stmt.importClause?.isTypeOnly) continue;

      if (!stmt.importClause) return { uncertain: true, titles: [], relativeImports: [] };

      const spec = ts.isStringLiteral(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : "";

      const clause = stmt.importClause;

      let hasValueBinding = false;

      if (TEST_MODULES.has(spec)) {
        if (clause.name) {
          leafTestIds.add(clause.name.text);
          hasValueBinding = true;
        }

        if (clause.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            testNamespaces.add(clause.namedBindings.name.text);
            hasValueBinding = true;
          } else {
            for (const element of clause.namedBindings.elements) {
              if (element.isTypeOnly) continue;
              hasValueBinding = true;
              const imported = element.propertyName?.text ?? element.name.text;
              const local = element.name.text;

              if (LEAF_TEST_NAMES.has(imported)) {
                leafTestIds.add(local);
              } else {
                leafTestIds.delete(local);
                shadowed.add(local);
              }
            }
          }
        }

        continue;
      }

      if (clause.name) {
        hasValueBinding = true;
        const local = clause.name.text;

        leafTestIds.delete(local);
        shadowed.add(local);

        if (spec === "node:path") pureImportedIds.add(local);
      }

      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          hasValueBinding = true;
          const local = clause.namedBindings.name.text;

          leafTestIds.delete(local);
          shadowed.add(local);

          if (spec === "effect/Schema" || spec === "node:path") pureImportedIds.add(local);
        } else {
          for (const element of clause.namedBindings.elements) {
            if (element.isTypeOnly) continue;
            hasValueBinding = true;
            const imported = element.propertyName?.text ?? element.name.text;
            const local = element.name.text;

            leafTestIds.delete(local);
            shadowed.add(local);

            if ((spec === "effect" && imported === "Schema")
              || (spec === "node:path" && PURE_PATH_EXPORTS.has(imported))
              || (spec === "node:url" && PURE_URL_EXPORTS.has(imported))) {
              pureImportedIds.add(local);
            }
          }
        }
      }

      if (hasValueBinding && (spec.startsWith("./") || spec.startsWith("../"))) relativeImports.push(spec);

      continue;
    }

    if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt) || ts.isEnumDeclaration(stmt)) && stmt.name) {
      leafTestIds.delete(stmt.name.text);
      shadowed.add(stmt.name.text);
      continue;
    }

    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        const names = new Set();

        collectBindingNames(decl.name, names);

        for (const local of names) {
          leafTestIds.delete(local);
          shadowed.add(local);
        }
      }
    }
  }

  const titles = [];

  for (const stmt of sourceFile.statements) {
    if (
      ts.isImportDeclaration(stmt)
      || ts.isTypeAliasDeclaration(stmt)
      || ts.isInterfaceDeclaration(stmt)
      || ts.isEnumDeclaration(stmt)
      || ts.isFunctionDeclaration(stmt)
      || ts.isEmptyStatement(stmt)
    ) {
      continue;
    }

    if (ts.isExportDeclaration(stmt)) {
      if (stmt.isTypeOnly || !stmt.moduleSpecifier) continue;

      const spec = ts.isStringLiteral(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : "";

      if (spec.startsWith("./") || spec.startsWith("../")) {
        relativeImports.push(spec);
        continue;
      }

      return { uncertain: true, titles: [], relativeImports: [] };
    }

    if (ts.isClassDeclaration(stmt)) {
      if (!isPureClass(stmt, pureImportedIds, shadowed)) return { uncertain: true, titles: [], relativeImports: [] };

      continue;
    }

    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (decl.initializer && !isPureExpression(decl.initializer, pureImportedIds, shadowed)) {
          return { uncertain: true, titles: [], relativeImports: [] };
        }
      }

      continue;
    }

    if (ts.isThrowStatement(stmt)) {
      if (!isPureExpression(stmt.expression, pureImportedIds, shadowed)) {
        return { uncertain: true, titles: [], relativeImports: [] };
      }

      continue;
    }

    if (ts.isExpressionStatement(stmt) && ts.isCallExpression(stmt.expression) && isLeafTestCallee(stmt.expression.expression, leafTestIds, testNamespaces)) {
      const args = stmt.expression.arguments;

      if (args.length === 0) return { uncertain: true, titles: [], relativeImports: [] };

      const first = args[0];

      if (!(ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first))) {
        return { uncertain: true, titles: [], relativeImports: [] };
      }

      for (let i = 1; i < args.length; i += 1) {
        if (!isPureExpression(args[i], pureImportedIds, shadowed)) {
          return { uncertain: true, titles: [], relativeImports: [] };
        }
      }

      titles.push(first.text);
      continue;
    }

    return { uncertain: true, titles: [], relativeImports: [] };
  }

  return { uncertain: false, titles, relativeImports };
}

function resolveLocalModule(fromFile, specifier) {
  const base = path.resolve(path.dirname(fromFile), specifier);

  const candidates = [base, `${base}.ts`, `${base}.tsx`, `${base}.mjs`, `${base}.js`, path.join(base, "index.ts"), path.join(base, "index.mjs"), base.replace(/\.js$/u, ".ts")];

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }

  return undefined;
}

function moduleMayRegisterTests(filePath, cache, visiting) {
  if (cache.has(filePath)) return cache.get(filePath);

  if (visiting.has(filePath)) return false;

  visiting.add(filePath);

  let text;

  try {
    text = readFileSync(filePath, "utf8");
  } catch {
    visiting.delete(filePath);
    cache.set(filePath, true);

    return true;
  }

  const sourceFile = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

  if (hasParseDiagnostics(sourceFile)) {
    visiting.delete(filePath);
    cache.set(filePath, true);

    return true;
  }

  const relativeImports = [];

  let mayRegister = false;

  for (const stmt of sourceFile.statements) {
    if (ts.isImportDeclaration(stmt)) {
      if (stmt.importClause?.isTypeOnly) continue;

      const spec = ts.isStringLiteral(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : "";

      if (TEST_MODULES.has(spec)) {
        mayRegister = true;
        break;
      }

      if (spec.startsWith("./") || spec.startsWith("../")) relativeImports.push(spec);
      else if (!stmt.importClause) {
        mayRegister = true;
        break;
      }
    } else if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly && stmt.moduleSpecifier) {
      const spec = ts.isStringLiteral(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : "";

      if (spec.startsWith("./") || spec.startsWith("../")) relativeImports.push(spec);
    }
  }

  if (!mayRegister) {
    const inspect = node => {
      if (mayRegister) return;

      if (ts.isCallExpression(node)) {
        const callee = node.expression;

        if (callee.kind === ts.SyntaxKind.ImportKeyword) {
          mayRegister = true;

          return;
        }

        if (ts.isIdentifier(callee) && (callee.text === "require" || GLOBAL_TEST_NAMES.has(callee.text))) {
          mayRegister = true;

          return;
        }

        if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && GLOBAL_TEST_NAMES.has(callee.expression.text)) {
          mayRegister = true;

          return;
        }
      }

      ts.forEachChild(node, inspect);
    };

    inspect(sourceFile);
  }

  if (!mayRegister) {
    for (const spec of relativeImports) {
      const target = resolveLocalModule(filePath, spec);

      if (!target || moduleMayRegisterTests(target, cache, visiting)) {
        mayRegister = true;
        break;
      }
    }
  }

  visiting.delete(filePath);
  cache.set(filePath, mayRegister);

  return mayRegister;
}

export function fileMatchesFilter(text, filter) {
  let direct;

  try {
    direct = new RegExp(filter, "u");
  } catch {
    return true;
  }

  const analysis = analyzeSource(text);

  if (analysis.uncertain) return true;

  return analysis.titles.some(title => direct.test(title));
}

export function selectMatchingFiles(files, cwd, filter) {
  let direct;

  try {
    direct = new RegExp(filter, "u");
  } catch {
    return [...files];
  }

  const matched = [];

  const importCache = new Map();

  for (const file of files) {
    const fullPath = path.resolve(cwd, file);
    const text = readFileSync(fullPath, "utf8");
    const analysis = analyzeSource(text, fullPath);

    if (analysis.uncertain || analysis.titles.some(title => direct.test(title))) {
      matched.push(file);
      continue;
    }

    const helperRegisters = analysis.relativeImports.some(spec => {
      const target = resolveLocalModule(fullPath, spec);

      return !target || moduleMayRegisterTests(target, importCache, new Set());
    });

    if (helperRegisters) matched.push(file);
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
