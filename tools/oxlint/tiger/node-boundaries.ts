import { definePlugin, defineRule } from "@oxlint/plugins";
import type { Context, ESTree, Variable } from "@oxlint/plugins";
import { Predicate } from "effect";

import {
  constInitOf,
  findVariable,
  importSpecifierName,
  propertyName,
  resolveStaticString,
  unwrapExpression,
} from "./rule-helpers.ts";

const FS_PATH_PROCESS_MODULES = new Set([
  "node:fs",
  "fs",
  "node:fs/promises",
  "fs/promises",
  "node:path",
  "path",
  "node:path/posix",
  "path/posix",
  "node:path/win32",
  "path/win32",
  "node:child_process",
  "child_process",
]);

const CHILD_PROCESS_MODULES = new Set(["node:child_process", "child_process"]);

const URL_MODULES = new Set(["node:url", "url"]);

const INLINE_SHELL_METHODS = new Set(["spawn", "spawnSync", "execFileSync"]);

const SHELL_EXECUTABLES = new Set(["sh", "bash", "/bin/sh", "/bin/bash"]);

const TEST_FILE_PATTERN = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;

const FS_MODULES = new Set(["node:fs", "fs", "node:fs/promises", "fs/promises"]);

const MKDTEMP_METHODS = new Set(["mkdtemp", "mkdtempSync"]);

const RM_METHODS = new Set(["rm", "rmSync", "rmdir", "rmdirSync"]);

const TEST_CALLBACK_RUNNERS = new Set(["test", "it", "describe", "before", "beforeEach", "beforeAll"]);

const CLEANUP_HOOK_NAMES = new Set(["after", "afterEach", "afterAll", "onTestFinished"]);

function isImportMetaUrl(node: ESTree.Expression): boolean {
  const expr = unwrapExpression(node);

  return (
    expr.type === "MemberExpression" &&
    !expr.computed &&
    expr.property.type === "Identifier" &&
    expr.property.name === "url" &&
    expr.object.type === "MetaProperty" &&
    expr.object.meta.name === "import" &&
    expr.object.property.name === "meta"
  );
}

function isUrlConstructor(callee: ESTree.Expression, context: Context): boolean {
  const expr = unwrapExpression(callee);

  if (expr.type === "Identifier") {
    const variable = findVariable(context.sourceCode.getScope(expr), expr.name);

    if (variable === null) {
      return expr.name === "URL";
    }

    const definition = variable.defs[0];

    if (
      definition?.type === "ImportBinding" &&
      definition.node.type === "ImportSpecifier" &&
      definition.node.parent?.type === "ImportDeclaration" &&
      URL_MODULES.has(definition.node.parent.source.value)
    ) {
      return importSpecifierName(definition.node.imported) === "URL";
    }

    return false;
  }

  if (expr.type === "MemberExpression" && propertyName(expr) === "URL") {
    const object = unwrapExpression(expr.object);

    if (object.type !== "Identifier") {
      return false;
    }

    if (object.name === "globalThis") {
      return findVariable(context.sourceCode.getScope(object), object.name) === null;
    }

    const variable = findVariable(context.sourceCode.getScope(object), object.name);
    const definition = variable?.defs[0];

    return (
      definition?.type === "ImportBinding" &&
      (definition.node.type === "ImportNamespaceSpecifier" || definition.node.type === "ImportDefaultSpecifier") &&
      definition.node.parent?.type === "ImportDeclaration" &&
      URL_MODULES.has(definition.node.parent.source.value)
    );
  }

  return false;
}

function isImportMetaFileUrl(
  node: ESTree.Expression,
  context: Context,
  visited: ReadonlySet<Variable>,
): boolean {
  const expr = unwrapExpression(node);

  if (expr.type === "NewExpression") {
    const firstArg = expr.arguments[0];
    const secondArg = expr.arguments[1];

    return (
      isUrlConstructor(expr.callee, context) &&
      firstArg !== undefined &&
      firstArg.type !== "SpreadElement" &&
      secondArg !== undefined &&
      secondArg.type !== "SpreadElement" &&
      isImportMetaUrl(secondArg)
    );
  }

  if (expr.type === "Identifier") {
    const variable = findVariable(context.sourceCode.getScope(expr), expr.name);

    if (variable === null || visited.has(variable)) {
      return false;
    }

    const init = constInitOf(variable);

    if (init === null) {
      return false;
    }

    const nextVisited = new Set(visited);
    nextVisited.add(variable);

    return isImportMetaFileUrl(init, context, nextVisited);
  }

  return false;
}

function isModuleImportIdentifier(
  node: ESTree.IdentifierReference,
  context: Context,
  modules: ReadonlySet<string>,
  visited: ReadonlySet<Variable>,
): boolean {
  const variable = findVariable(context.sourceCode.getScope(node), node.name);

  if (variable === null || visited.has(variable)) {
    return false;
  }

  const definition = variable.defs[0];

  if (
    definition?.type === "ImportBinding" &&
    definition.node.parent?.type === "ImportDeclaration" &&
    modules.has(definition.node.parent.source.value)
  ) {
    return true;
  }

  const init = constInitOf(variable);

  if (init === null) {
    return false;
  }

  const nextVisited = new Set(visited);
  nextVisited.add(variable);

  return isNodePathOrProcessCallee(init, context, nextVisited);
}

function isNodePathOrProcessCallee(
  callee: ESTree.Expression,
  context: Context,
  visited: ReadonlySet<Variable>,
): boolean {
  const expr = unwrapExpression(callee);

  if (expr.type === "Identifier") {
    return isModuleImportIdentifier(expr, context, FS_PATH_PROCESS_MODULES, visited);
  }

  if (expr.type === "MemberExpression") {
    return isNodePathOrProcessCallee(expr.object, context, visited);
  }

  return false;
}

const FS_DATA_SECOND_ARG = new Set(["writeFile", "writeFileSync", "appendFile", "appendFileSync"]);

function calleeMethodName(callee: ESTree.Expression): string | null {
  const expr = unwrapExpression(callee);

  if (expr.type === "Identifier") {
    return expr.name;
  }

  if (expr.type === "MemberExpression") {
    return propertyName(expr);
  }

  return null;
}

function flowsIntoPathOrProcessSink(
  node: ESTree.Node,
  context: Context,
  visited: ReadonlySet<Variable>,
): boolean {
  let current: ESTree.Node = node;

  while (current.parent !== null && current.parent !== undefined) {
    const { parent } = current;

    if (
      parent.type === "ParenthesizedExpression" ||
      parent.type === "TSAsExpression" ||
      parent.type === "TSNonNullExpression" ||
      parent.type === "TSSatisfiesExpression" ||
      parent.type === "TSTypeAssertion" ||
      parent.type === "ChainExpression" ||
      parent.type === "TemplateLiteral" ||
      parent.type === "ArrayExpression" ||
      parent.type === "SpreadElement" ||
      parent.type === "ObjectExpression"
    ) {
      current = parent;
      continue;
    }

    if (parent.type === "BinaryExpression" && parent.operator === "+") {
      current = parent;
      continue;
    }

    if (parent.type === "LogicalExpression") {
      current = parent;
      continue;
    }

    if (parent.type === "ConditionalExpression" && (current === parent.consequent || current === parent.alternate)) {
      current = parent;
      continue;
    }

    if (parent.type === "Property" && current === parent.value) {
      current = parent;
      continue;
    }

    if (parent.type === "CallExpression") {
      const argIndex = parent.arguments.findIndex((arg) => arg === current);

      if (argIndex < 0) {
        return false;
      }

      if (!isNodePathOrProcessCallee(parent.callee, context, new Set())) {
        return false;
      }

      const methodName = calleeMethodName(parent.callee);

      if (argIndex === 1 && methodName !== null && FS_DATA_SECOND_ARG.has(methodName)) {
        return false;
      }

      return true;
    }

    if (
      parent.type === "VariableDeclarator" &&
      parent.init === current &&
      parent.id.type === "Identifier" &&
      parent.parent?.type === "VariableDeclaration" &&
      parent.parent.kind === "const"
    ) {
      const variable = findVariable(context.sourceCode.getScope(parent.id), parent.id.name);

      if (variable === null || visited.has(variable)) {
        return false;
      }

      const nextVisited = new Set(visited);
      nextVisited.add(variable);

      return variable.references.some(
        (reference) =>
          reference.isRead() && flowsIntoPathOrProcessSink(reference.identifier, context, nextVisited),
      );
    }

    return false;
  }

  return false;
}

function childProcessSpawnMethod(callee: ESTree.Expression, context: Context): string | null {
  const expr = unwrapExpression(callee);

  if (expr.type === "Identifier") {
    const variable = findVariable(context.sourceCode.getScope(expr), expr.name);
    const definition = variable?.defs[0];

    if (
      definition?.type === "ImportBinding" &&
      definition.node.type === "ImportSpecifier" &&
      definition.node.parent?.type === "ImportDeclaration" &&
      CHILD_PROCESS_MODULES.has(definition.node.parent.source.value)
    ) {
      const imported = importSpecifierName(definition.node.imported);

      return INLINE_SHELL_METHODS.has(imported) ? imported : null;
    }

    return null;
  }

  if (expr.type === "MemberExpression") {
    const name = propertyName(expr);

    if (name === null || !INLINE_SHELL_METHODS.has(name)) {
      return null;
    }

    const object = unwrapExpression(expr.object);

    if (object.type !== "Identifier") {
      return null;
    }

    const variable = findVariable(context.sourceCode.getScope(object), object.name);
    const definition = variable?.defs[0];

    if (
      definition?.type === "ImportBinding" &&
      (definition.node.type === "ImportNamespaceSpecifier" || definition.node.type === "ImportDefaultSpecifier") &&
      definition.node.parent?.type === "ImportDeclaration" &&
      CHILD_PROCESS_MODULES.has(definition.node.parent.source.value)
    ) {
      return name;
    }
  }

  return null;
}

function resolveArrayElements(
  node: ESTree.Expression,
  context: Context,
  visited: ReadonlySet<Variable>,
): readonly (ESTree.Expression | ESTree.SpreadElement | null)[] | null {
  const expr = unwrapExpression(node);

  if (expr.type === "ArrayExpression") {
    return expr.elements;
  }

  if (expr.type === "Identifier") {
    const variable = findVariable(context.sourceCode.getScope(expr), expr.name);

    if (variable === null || visited.has(variable)) {
      return null;
    }

    const init = constInitOf(variable);

    if (init === null) {
      return null;
    }

    const nextVisited = new Set(visited);
    nextVisited.add(variable);

    return resolveArrayElements(init, context, nextVisited);
  }

  return null;
}

function isInlineStringExpression(
  node: ESTree.Expression,
  context: Context,
  visited: ReadonlySet<Variable>,
): boolean {
  const expr = unwrapExpression(node);

  if (expr.type === "Literal" && Predicate.isString(expr.value)) {
    return true;
  }

  if (expr.type === "TemplateLiteral") {
    return true;
  }

  if (expr.type === "BinaryExpression" && expr.operator === "+") {
    return (
      isInlineStringExpression(expr.left, context, visited) ||
      isInlineStringExpression(expr.right, context, visited)
    );
  }

  if (expr.type === "Identifier") {
    const variable = findVariable(context.sourceCode.getScope(expr), expr.name);

    if (variable === null || visited.has(variable)) {
      return false;
    }

    const init = constInitOf(variable);

    if (init === null) {
      return false;
    }

    const nextVisited = new Set(visited);
    nextVisited.add(variable);

    return isInlineStringExpression(init, context, nextVisited);
  }

  return false;
}

const fileUrlPath = defineRule({
  createOnce(context) {
    return {
      before() {
        const sourceText = context.sourceCode.text;

        if (!sourceText.includes("pathname") && !sourceText.includes("\\")) {
          return false;
        }
      },
      MemberExpression(node) {
        if (propertyName(node) !== "pathname") {
          return;
        }

        if (!isImportMetaFileUrl(node.object, context, new Set())) {
          return;
        }

        if (!flowsIntoPathOrProcessSink(node, context, new Set())) {
          return;
        }

        context.report({
          messageId: "fileUrlPathname",
          node,
        });
      },
    };
  },
  meta: {
    docs: {
      description:
        "Disallow using `.pathname` on `new URL(..., import.meta.url)` when passed to filesystem, path, or child-process APIs; use `fileURLToPath`.",
    },
    messages: {
      fileUrlPathname:
        "Use `fileURLToPath(new URL(..., import.meta.url))` from `node:url` instead of `.pathname` for filesystem, path, or child-process paths.",
    },
    type: "problem",
  },
});

const noInlineShell = defineRule({
  createOnce(context) {
    return {
      before() {
        const sourceText = context.sourceCode.text;

        if (!sourceText.includes("child_process") && !sourceText.includes("\\")) {
          return false;
        }
      },
      CallExpression(node) {
        const method = childProcessSpawnMethod(node.callee, context);

        if (method === null) {
          return;
        }

        const commandArg = node.arguments[0];
        const argsArg = node.arguments[1];

        if (
          commandArg === undefined ||
          commandArg.type === "SpreadElement" ||
          argsArg === undefined ||
          argsArg.type === "SpreadElement"
        ) {
          return;
        }

        const executable = resolveStaticString(commandArg, context, new Set());

        if (executable === null || !SHELL_EXECUTABLES.has(executable)) {
          return;
        }

        const elements = resolveArrayElements(argsArg, context, new Set());

        if (elements === null) {
          return;
        }

        let flagIndex = -1;

        for (let index = 0; index < elements.length; index += 1) {
          const element = elements[index];

          if (element === undefined || element === null || element.type === "SpreadElement") {
            break;
          }

          const arg = resolveStaticString(element, context, new Set());

          if (arg === null || arg === "--") {
            break;
          }

          if (arg === "-c") {
            flagIndex = index;
            break;
          }

          if (arg === "-o" || arg === "+o" || (arg.startsWith("-") && !arg.startsWith("--") && arg.endsWith("o"))) {
            index += 1;
            continue;
          }

          if (!arg.startsWith("-")) {
            break;
          }
        }

        if (flagIndex < 0) {
          return;
        }

        const scriptArg = elements[flagIndex + 1];

        if (scriptArg === undefined || scriptArg === null || scriptArg.type === "SpreadElement") {
          return;
        }

        if (!isInlineStringExpression(scriptArg, context, new Set())) {
          return;
        }

        context.report({
          data: { callee: method },
          messageId: "inlineShell",
          node,
        });
      },
    };
  },
  meta: {
    docs: {
      description:
        "Disallow inline shell scripts passed to `sh`/`bash` via `-c` in `spawn`, `spawnSync`, or `execFileSync`.",
    },
    messages: {
      inlineShell:
        "Avoid passing an inline shell script via `-c` to `{{callee}}`. Invoke the target executable directly with an argument array or run a checked-in script file.",
    },
    type: "problem",
  },
});

function isFsNamespaceImport(node: ESTree.Expression, context: Context): boolean {
  const expr = unwrapExpression(node);

  if (expr.type !== "Identifier") {
    return false;
  }

  const variable = findVariable(context.sourceCode.getScope(expr), expr.name);
  const definition = variable?.defs[0];

  return (
    definition?.type === "ImportBinding" &&
    (definition.node.type === "ImportNamespaceSpecifier" || definition.node.type === "ImportDefaultSpecifier") &&
    definition.node.parent?.type === "ImportDeclaration" &&
    FS_MODULES.has(definition.node.parent.source.value)
  );
}

function fsImportedMethod(
  callee: ESTree.Expression,
  context: Context,
  allowedMethods: ReadonlySet<string>,
): string | null {
  const expr = unwrapExpression(callee);

  if (expr.type === "Identifier") {
    const variable = findVariable(context.sourceCode.getScope(expr), expr.name);
    const definition = variable?.defs[0];

    if (
      definition?.type === "ImportBinding" &&
      definition.node.type === "ImportSpecifier" &&
      definition.node.parent?.type === "ImportDeclaration" &&
      FS_MODULES.has(definition.node.parent.source.value)
    ) {
      const imported = importSpecifierName(definition.node.imported);

      return allowedMethods.has(imported) ? imported : null;
    }

    return null;
  }

  if (expr.type === "MemberExpression") {
    const name = propertyName(expr);

    if (name === null || !allowedMethods.has(name)) {
      return null;
    }

    const object = unwrapExpression(expr.object);

    if (isFsNamespaceImport(object, context)) {
      return name;
    }

    if (
      object.type === "MemberExpression" &&
      propertyName(object) === "promises" &&
      isFsNamespaceImport(object.object, context)
    ) {
      return name;
    }
  }

  return null;
}

function rootCalleeName(callee: ESTree.Expression): string | null {
  const expr = unwrapExpression(callee);

  if (expr.type === "Identifier") {
    return expr.name;
  }

  if (expr.type === "MemberExpression") {
    return rootCalleeName(expr.object);
  }

  if (expr.type === "CallExpression") {
    return rootCalleeName(expr.callee);
  }

  return null;
}

function isCleanupHookCall(node: ESTree.CallExpression): boolean {
  const callee = unwrapExpression(node.callee);

  if (callee.type === "Identifier") {
    return CLEANUP_HOOK_NAMES.has(callee.name);
  }

  if (callee.type === "MemberExpression") {
    const prop = propertyName(callee);

    return prop !== null && CLEANUP_HOOK_NAMES.has(prop);
  }

  return false;
}

function isEffectAcquireReleaseCall(node: ESTree.CallExpression): boolean {
  const callee = unwrapExpression(node.callee);

  if (callee.type === "Identifier") {
    return callee.name === "acquireRelease";
  }

  if (callee.type === "MemberExpression") {
    return propertyName(callee) === "acquireRelease";
  }

  return false;
}

function enclosingFunctionNode(node: ESTree.Node): ESTree.Node | null {
  let current: ESTree.Node | null | undefined = node.parent;

  while (current !== null && current !== undefined) {
    if (
      current.type === "ArrowFunctionExpression" ||
      current.type === "FunctionExpression" ||
      current.type === "FunctionDeclaration"
    ) {
      return current;
    }

    current = current.parent;
  }

  return null;
}

function isTestOrSuiteCallback(fn: ESTree.Node): boolean {
  if (fn.type === "FunctionDeclaration") {
    return false;
  }

  const parent = fn.parent;

  if (parent === null || parent === undefined || parent.type !== "CallExpression") {
    return false;
  }

  const root = rootCalleeName(parent.callee);

  return root !== null && TEST_CALLBACK_RUNNERS.has(root);
}

function isSafePreTryExpression(node: ESTree.Expression, context: Context): boolean {
  const expr = unwrapExpression(node);

  if (
    expr.type === "Literal" ||
    expr.type === "Identifier" ||
    expr.type === "ArrowFunctionExpression" ||
    expr.type === "FunctionExpression"
  ) {
    return true;
  }

  if (expr.type === "TemplateLiteral") {
    return expr.expressions.every((item) => isSafePreTryExpression(item, context));
  }

  if (expr.type === "ArrayExpression") {
    return expr.elements.every(
      (element) =>
        element === null ||
        (element.type !== "SpreadElement" && isSafePreTryExpression(element, context)),
    );
  }

  if (expr.type === "ObjectExpression") {
    return expr.properties.every(
      (prop) =>
        prop.type === "Property" &&
        !prop.computed &&
        isSafePreTryExpression(prop.value, context),
    );
  }

  if (expr.type === "BinaryExpression" || expr.type === "LogicalExpression") {
    return (
      expr.left.type !== "PrivateIdentifier" &&
      isSafePreTryExpression(expr.left, context) &&
      isSafePreTryExpression(expr.right, context)
    );
  }

  if (expr.type === "UnaryExpression") {
    return isSafePreTryExpression(expr.argument, context);
  }

  if (expr.type === "AwaitExpression") {
    return isSafePreTryExpression(expr.argument, context);
  }

  if (expr.type === "CallExpression") {
    if (fsImportedMethod(expr.callee, context, MKDTEMP_METHODS) !== null) {
      return true;
    }

    const method = calleeMethodName(expr.callee);

    if (method === "join" || method === "resolve") {
      return expr.arguments.every(
        (arg) => arg.type !== "SpreadElement" && isSafePreTryExpression(arg, context),
      );
    }

    return false;
  }

  return false;
}

function isSafePreTryStatement(stmt: ESTree.Statement, context: Context): boolean {
  if (stmt.type === "FunctionDeclaration") {
    return true;
  }

  if (stmt.type === "VariableDeclaration") {
    return stmt.declarations.every(
      (decl) => decl.init === null || isSafePreTryExpression(decl.init, context),
    );
  }

  return false;
}

function isInsideAncestor(node: ESTree.Node, ancestor: ESTree.Node): boolean {
  let current: ESTree.Node | null | undefined = node;

  while (current !== null && current !== undefined) {
    if (current === ancestor) {
      return true;
    }

    current = current.parent;
  }

  return false;
}

function enclosingStatementIndex(
  node: ESTree.Node,
  listOwner: ESTree.BlockStatement | ESTree.Program,
): number {
  let current: ESTree.Node | null | undefined = node;

  while (current !== null && current !== undefined) {
    if (current.parent === listOwner) {
      return listOwner.body.findIndex((stmt) => stmt === current);
    }

    current = current.parent;
  }

  return -1;
}

function tryStatementProtectsCreation(
  tryStmt: ESTree.TryStatement,
  creationNode: ESTree.CallExpression,
  context: Context,
): boolean {
  if (isInsideAncestor(creationNode, tryStmt.block)) {
    return true;
  }

  const listOwner = tryStmt.parent;

  if (listOwner === null || listOwner === undefined || (listOwner.type !== "BlockStatement" && listOwner.type !== "Program")) {
    return false;
  }

  const creationIndex = enclosingStatementIndex(creationNode, listOwner);
  const tryIndex = listOwner.body.indexOf(tryStmt);

  if (creationIndex < 0 || tryIndex <= creationIndex) {
    return false;
  }

  for (let index = creationIndex + 1; index < tryIndex; index += 1) {
    const stmt = listOwner.body[index];

    if (stmt === undefined || !isSafePreTryStatement(stmt, context)) {
      return false;
    }
  }

  return true;
}

function isFunctionNode(node: ESTree.Node): boolean {
  return (
    node.type === "ArrowFunctionExpression" ||
    node.type === "FunctionExpression" ||
    node.type === "FunctionDeclaration"
  );
}

function isDirectForEachCallback(fn: ESTree.Node): boolean {
  const parent = fn.parent;

  if (parent === null || parent === undefined || parent.type !== "CallExpression" || parent.arguments[0] !== fn) {
    return false;
  }

  const callee = unwrapExpression(parent.callee);

  return callee.type === "MemberExpression" && propertyName(callee) === "forEach";
}

function isInsideCleanupBlock(
  node: ESTree.Node,
  creationNode: ESTree.CallExpression | null,
  context: Context,
): boolean {
  let current: ESTree.Node | null | undefined = node;
  let crossedFunction = false;

  while (current !== null && current !== undefined) {
    const parent: ESTree.Node | null | undefined = current.parent;

    if (parent === null || parent === undefined) {
      return false;
    }

    if (parent.type === "TryStatement" && parent.finalizer === current) {
      if (crossedFunction) {
        return false;
      }

      if (creationNode !== null && !tryStatementProtectsCreation(parent, creationNode, context)) {
        return false;
      }

      return true;
    }

    if (parent.type === "CallExpression" && isCleanupHookCall(parent) && parent.arguments.some((arg) => arg === current)) {
      return !crossedFunction || isFunctionNode(current);
    }

    if (parent.type === "CallExpression" && isEffectAcquireReleaseCall(parent) && parent.arguments[1] === current) {
      return !crossedFunction || isFunctionNode(current);
    }

    if (parent.type === "CallExpression" && parent.arguments[0] === current) {
      const callee = unwrapExpression(parent.callee);

      if (callee.type === "MemberExpression" && propertyName(callee) === "finally") {
        return !crossedFunction || isFunctionNode(current);
      }
    }

    if (isFunctionNode(parent)) {
      if (crossedFunction) {
        return false;
      }

      if (!isDirectForEachCallback(parent)) {
        crossedFunction = true;
      }
    }

    current = parent;
  }

  return false;
}

function isReturnedFromFunction(node: ESTree.Node, fn: ESTree.Node): boolean {
  let current: ESTree.Node = node;

  while (current.parent !== null && current.parent !== undefined) {
    const { parent } = current;

    if (parent === fn) {
      return fn.type === "ArrowFunctionExpression" && fn.body === current;
    }

    if (parent.type === "ReturnStatement") {
      return enclosingFunctionNode(parent) === fn;
    }

    if (
      parent.type === "ArrowFunctionExpression" ||
      parent.type === "FunctionExpression" ||
      parent.type === "FunctionDeclaration"
    ) {
      return false;
    }

    if (
      parent.type === "ParenthesizedExpression" ||
      parent.type === "AwaitExpression" ||
      parent.type === "TSAsExpression" ||
      parent.type === "TSNonNullExpression" ||
      parent.type === "TSSatisfiesExpression" ||
      parent.type === "TSTypeAssertion" ||
      parent.type === "ObjectExpression" ||
      parent.type === "Property" ||
      parent.type === "ArrayExpression" ||
      parent.type === "SpreadElement" ||
      parent.type === "ConditionalExpression" ||
      parent.type === "LogicalExpression"
    ) {
      current = parent;
      continue;
    }

    return false;
  }

  return false;
}

function hasRmCallInside(node: ESTree.Node, context: Context): boolean {
  let current: ESTree.Node = node;

  while (current.parent !== null && current.parent !== undefined) {
    const { parent } = current;

    if (
      parent.type === "ParenthesizedExpression" ||
      parent.type === "TSAsExpression" ||
      parent.type === "TSNonNullExpression" ||
      parent.type === "TSSatisfiesExpression" ||
      parent.type === "TSTypeAssertion" ||
      parent.type === "ChainExpression"
    ) {
      current = parent;
      continue;
    }

    if (parent.type === "CallExpression" && parent.arguments.some((arg) => arg === current)) {
      if (fsImportedMethod(parent.callee, context, RM_METHODS) !== null) {
        return true;
      }

      return false;
    }

    return false;
  }

  return false;
}

function variableHasCleanup(
  variable: Variable,
  creationNode: ESTree.CallExpression | null,
  context: Context,
  visited: ReadonlySet<Variable>,
): boolean {
  if (visited.has(variable)) {
    return false;
  }

  const nextVisited = new Set(visited);
  nextVisited.add(variable);

  for (const reference of variable.references) {
    if (!reference.isRead()) {
      continue;
    }

    const id = reference.identifier;

    if (isInsideCleanupBlock(id, creationNode, context) && hasRmCallInside(id, context)) {
      return true;
    }

    const parent = id.parent;

    if (
      parent !== null &&
      parent !== undefined &&
      parent.type === "CallExpression" &&
      parent.arguments.some((arg) => arg === id)
    ) {
      const callee = unwrapExpression(parent.callee);

      if (callee.type === "MemberExpression") {
        const method = propertyName(callee);

        if ((method === "push" || method === "add") && callee.object.type === "Identifier") {
          const collectionVar = findVariable(context.sourceCode.getScope(callee.object), callee.object.name);

          if (collectionVar !== null && collectionHasCleanup(collectionVar, creationNode, context, nextVisited)) {
            return true;
          }
        }
      }
    }
  }

  return false;
}

function collectionHasCleanup(
  collectionVar: Variable,
  creationNode: ESTree.CallExpression | null,
  context: Context,
  visited: ReadonlySet<Variable>,
): boolean {
  if (visited.has(collectionVar)) {
    return false;
  }

  const nextVisited = new Set(visited);
  nextVisited.add(collectionVar);

  for (const reference of collectionVar.references) {
    if (!reference.isRead()) {
      continue;
    }

    const id = reference.identifier;

    if (!isInsideCleanupBlock(id, creationNode, context)) {
      continue;
    }

    let current: ESTree.Node | null | undefined = id.parent;

    while (current !== null && current !== undefined) {
      if (current.type === "ForOfStatement" && current.left.type === "VariableDeclaration") {
        const declarator = current.left.declarations[0];

        if (declarator?.id.type === "Identifier") {
          const loopVar = findVariable(context.sourceCode.getScope(declarator.id), declarator.id.name);

          if (loopVar !== null && variableHasCleanup(loopVar, null, context, nextVisited)) {
            return true;
          }
        }
      }

      if (current.type === "CallExpression") {
        const callee = unwrapExpression(current.callee);

        if (callee.type === "MemberExpression" && propertyName(callee) === "forEach") {
          const cb = current.arguments[0];

          if (cb !== undefined && (cb.type === "ArrowFunctionExpression" || cb.type === "FunctionExpression")) {
            const firstParam = cb.params[0];

            if (firstParam?.type === "Identifier") {
              const paramVar = findVariable(context.sourceCode.getScope(firstParam), firstParam.name);

              if (paramVar !== null && variableHasCleanup(paramVar, null, context, nextVisited)) {
                return true;
              }
            }
          }
        }
      }

      if (
        current.type === "TryStatement" ||
        current.type === "ArrowFunctionExpression" ||
        current.type === "FunctionExpression" ||
        current.type === "FunctionDeclaration"
      ) {
        break;
      }

      current = current.parent;
    }
  }

  return false;
}

function assignedTargetVariable(node: ESTree.CallExpression, context: Context): Variable | null {
  let current: ESTree.Node = node;

  while (current.parent !== null && current.parent !== undefined) {
    const parent: ESTree.Node = current.parent;

    if (
      parent.type === "ParenthesizedExpression" ||
      parent.type === "AwaitExpression" ||
      parent.type === "TSAsExpression" ||
      parent.type === "TSNonNullExpression" ||
      parent.type === "TSSatisfiesExpression" ||
      parent.type === "TSTypeAssertion"
    ) {
      current = parent;
      continue;
    }

    if (parent.type === "VariableDeclarator" && parent.init === current && parent.id.type === "Identifier") {
      return findVariable(context.sourceCode.getScope(parent.id), parent.id.name);
    }

    if (parent.type === "AssignmentExpression" && parent.right === current && parent.left.type === "Identifier") {
      return findVariable(context.sourceCode.getScope(parent.left), parent.left.name);
    }

    return null;
  }

  return null;
}

function isInsideReturnedNode(node: ESTree.Node, fn: ESTree.Node): boolean {
  let current: ESTree.Node | null | undefined = node.parent;

  while (current !== null && current !== undefined && current !== fn) {
    if (current.type === "ReturnStatement" && enclosingFunctionNode(current) === fn) {
      return true;
    }

    current = current.parent;
  }

  return fn.type === "ArrowFunctionExpression" && fn.body.type !== "BlockStatement";
}

function prefixBaseDirectoryVariable(node: ESTree.CallExpression, context: Context): Variable | null {
  const firstArg = node.arguments[0];

  if (firstArg === undefined || firstArg.type === "SpreadElement") {
    return null;
  }

  const expr = unwrapExpression(firstArg);

  if (expr.type === "CallExpression" && expr.arguments.length >= 2) {
    const method = calleeMethodName(expr.callee);

    if (method === "join" || method === "resolve") {
      const baseArg = expr.arguments[0];

      if (baseArg !== undefined && baseArg.type !== "SpreadElement") {
        const baseExpr = unwrapExpression(baseArg);

        if (baseExpr.type === "Identifier") {
          return findVariable(context.sourceCode.getScope(baseExpr), baseExpr.name);
        }
      }
    }
  }

  if (expr.type === "TemplateLiteral" && expr.expressions.length > 0) {
    const leadingQuasi = expr.quasis[0];
    const separatorQuasi = expr.quasis[1];
    const separatorText = separatorQuasi?.value.cooked ?? separatorQuasi?.value.raw ?? "";

    if (
      leadingQuasi?.value.raw === "" &&
      (separatorText.startsWith("/") || separatorText.startsWith("\\"))
    ) {
      const firstExpr = expr.expressions[0];

      if (firstExpr !== undefined) {
        const baseExpr = unwrapExpression(firstExpr);

        if (baseExpr.type === "Identifier") {
          return findVariable(context.sourceCode.getScope(baseExpr), baseExpr.name);
        }
      }
    }
  }

  return null;
}

const tempDirCleanup = defineRule({
  createOnce(context) {
    return {
      before() {
        if (!TEST_FILE_PATTERN.test(context.filename)) {
          return false;
        }

        const sourceText = context.sourceCode.text;

        if (!sourceText.includes("mkdtemp") && !sourceText.includes("\\")) {
          return false;
        }
      },
      CallExpression(node) {
        const method = fsImportedMethod(node.callee, context, MKDTEMP_METHODS);

        if (method === null) {
          return;
        }

        const parentDirVar = prefixBaseDirectoryVariable(node, context);

        if (parentDirVar !== null && variableHasCleanup(parentDirVar, null, context, new Set())) {
          return;
        }

        const enclosingFn = enclosingFunctionNode(node);
        const isHelperFn = enclosingFn !== null && !isTestOrSuiteCallback(enclosingFn);

        if (isHelperFn && isReturnedFromFunction(node, enclosingFn)) {
          return;
        }

        const targetVar = assignedTargetVariable(node, context);

        if (targetVar === null) {
          context.report({
            data: { callee: method },
            messageId: "missingTempDirCleanup",
            node,
          });

          return;
        }

        if (
          isHelperFn &&
          targetVar.references.some(
            (ref) =>
              ref.isRead() &&
              (isReturnedFromFunction(ref.identifier, enclosingFn) ||
                (hasRmCallInside(ref.identifier, context) && isInsideReturnedNode(ref.identifier, enclosingFn))),
          )
        ) {
          return;
        }

        if (variableHasCleanup(targetVar, node, context, new Set())) {
          return;
        }

        context.report({
          data: { callee: method },
          messageId: "missingTempDirCleanup",
          node,
        });
      },
    };
  },
  meta: {
    docs: {
      description:
        "Require temporary directories created via `mkdtemp` or `mkdtempSync` in tests to be cleaned up in `finally`, `t.after`, `afterEach`, or returned from a fixture helper.",
    },
    messages: {
      missingTempDirCleanup:
        "Clean up the temporary directory created by `{{callee}}` in a `finally` block (`rmSync`/`rm`), `t.after(...)`, or `afterEach(...)` in the same scope, or return it from a shared fixture helper.",
    },
    type: "problem",
  },
});

export default definePlugin({
  meta: { name: "tiger-node" },
  rules: {
    "file-url-path": fileUrlPath,
    "no-inline-shell": noInlineShell,
    "temp-dir-cleanup": tempDirCleanup,
  },
});
