import { definePlugin, defineRule } from "@oxlint/plugins";
import type { Context, ESTree, Variable } from "@oxlint/plugins";

import {
  constInitOf,
  findVariable,
  importSpecifierName,
  propertyName,
  staticStringValue,
  unwrapExpression,
  workspacePath,
} from "./rule-helpers.ts";

const WORKSPACE_PATTERN = /(?:^|\/)(?<workspace>(?:apps|packages)\/[^/]+\/(?:src|scripts)\/.+)$/u;

const TARGET_FILE_PATTERN = /^(?:apps|packages)\/[^/]+\/(?:src|scripts)\/.+\.[cm]?[jt]sx?$/u;

const EXCLUDED_DIR_PATTERN = /(?:^|\/)(?:node_modules|tests?|__tests__|fixtures?|__fixtures__|test-helpers?)\//u;

const EXCLUDED_FILE_PATTERN = /(?:^|\/)test-helpers?\.[cm]?[jt]sx?$|(?:\.(?:test|spec|test-helper|test-helpers|fixture|fixtures)|\.d)\.[cm]?[jt]sx?$/u;

const CONSOLE_METHODS = new Set(["error", "warn", "log", "info", "debug", "trace", "dir"]);

const REPLY_FUNCTIONS = new Set(["commandReply", "privateReply", "reply", "eventResponse"]);

const DISCORD_TRANSPORT_FUNCTIONS = new Set([
  "patchOriginalResponse",
  "patchDeferred",
  "sendDirectMessage",
  "queueDirectMessage",
  "queueChannelMessage",
  "postInThread",
  "postOnce",
  "adminDiscord",
  "discordPost",
]);

const EFFECT_CALLBACK_HANDLERS = new Set([
  "catch",
  "catchAll",
  "catchCause",
  "catchAllCause",
  "catchDefect",
  "catchIf",
  "catchSome",
  "catchSomeCause",
  "catchSomeDefect",
  "tapError",
  "tapErrorCause",
  "tapDefect",
  "mapError",
  "mapErrorCause",
]);

const EFFECT_TAG_HANDLERS = new Set(["catchTag", "tapErrorTag"]);

const EFFECT_TAGS_HANDLERS = new Set(["catchTags"]);

const EFFECT_TRY_HANDLERS = new Set(["try", "tryPromise"]);

const EFFECT_MATCH_HANDLERS = new Set(["match", "matchEffect", "matchCause", "matchCauseEffect"]);

const EFFECT_RESULT_WRAPPERS = new Set(["result", "exit", "either"]);

const CAUSE_EXTRACTION_METHODS = new Set([
  "squash",
  "pretty",
  "findErrorOption",
  "findDefect",
  "failures",
  "defects",
  "failureOption",
]);

const UNSAFE_ERROR_PROPERTIES = new Set(["message", "stack", "cause", "errors"]);

const NESTED_ERROR_PROPERTIES = new Set(["cause", "error"]);

const UNSAFE_STRING_METHODS = new Set([
  "toString",
  "valueOf",
  "slice",
  "substring",
  "substr",
  "trim",
  "trimStart",
  "trimEnd",
  "replace",
  "replaceAll",
  "toLowerCase",
  "toUpperCase",
  "concat",
  "split",
  "padStart",
  "padEnd",
  "repeat",
  "normalize",
  "at",
  "charAt",
]);

const UNSAFE_FORMAT_FUNCTIONS = new Set([
  "String",
  "inspect",
  "encodeURIComponent",
  "decodeURIComponent",
]);

const TRACKED_ERROR_TYPE_NAMES = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "ReferenceError",
  "URIError",
  "EvalError",
  "AggregateError",
  "DOMException",
  "Cause",
  "D1Failed",
  "QueueFailed",
  "WorkFailed",
  "DiscordHttpError",
  "AdminHttpError",
  "BackgroundJobError",
  "PiRefusedError",
]);

const REVIEWED_REFUSAL_TYPE_NAMES = new Set([
  "AdminPlanError",
  "CalendarFailure",
  "ReplyRefused",
  "GuildCraftsReadError",
  "GuildTimeOffReadError",
  "AwayListReadError",
]);

const EVIDENCE_ERROR_PATTERN = /EvidenceUnavailable$/u;

function isReviewedRefusalTypeName(name: string): boolean {
  return REVIEWED_REFUSAL_TYPE_NAMES.has(name) || EVIDENCE_ERROR_PATTERN.test(name);
}

function isCheckedFile(context: Context): boolean {
  const file = workspacePath(context.filename, context.cwd, WORKSPACE_PATTERN);

  return TARGET_FILE_PATTERN.test(file) && !EXCLUDED_DIR_PATTERN.test(file) && !EXCLUDED_FILE_PATTERN.test(file);
}

function isEffectModuleRef(
  node: ESTree.Expression,
  context: Context,
  subpath: string,
  rootExport: string,
): boolean {
  const expr = unwrapExpression(node);

  if (expr.type === "Identifier") {
    const variable = findVariable(context.sourceCode.getScope(expr), expr.name);
    const definition = variable?.defs[0];

    if (definition?.type !== "ImportBinding" || definition.node.parent?.type !== "ImportDeclaration") {
      return false;
    }

    const source = definition.node.parent.source.value;

    if (source === subpath) {
      return definition.node.type === "ImportNamespaceSpecifier" || definition.node.type === "ImportDefaultSpecifier";
    }

    if (source === "effect" && definition.node.type === "ImportSpecifier") {
      return importSpecifierName(definition.node.imported) === rootExport;
    }

    return false;
  }

  if (expr.type === "MemberExpression" && propertyName(expr) === rootExport) {
    const object = unwrapExpression(expr.object);

    if (object.type !== "Identifier") {
      return false;
    }

    const variable = findVariable(context.sourceCode.getScope(object), object.name);
    const definition = variable?.defs[0];

    return (
      definition?.type === "ImportBinding" &&
      definition.node.type === "ImportNamespaceSpecifier" &&
      definition.node.parent?.type === "ImportDeclaration" &&
      definition.node.parent.source.value === "effect"
    );
  }

  return false;
}

function effectMethodName(
  callee: ESTree.Expression,
  context: Context,
  subpath: string,
  rootExport: string,
): string | null {
  const expr = unwrapExpression(callee);

  if (expr.type === "Identifier") {
    const variable = findVariable(context.sourceCode.getScope(expr), expr.name);
    const definition = variable?.defs[0];

    if (
      definition?.type === "ImportBinding" &&
      definition.node.type === "ImportSpecifier" &&
      definition.node.parent?.type === "ImportDeclaration" &&
      definition.node.parent.source.value === subpath
    ) {
      return importSpecifierName(definition.node.imported);
    }

    return null;
  }

  if (expr.type === "MemberExpression" && isEffectModuleRef(expr.object, context, subpath, rootExport)) {
    return propertyName(expr);
  }

  return null;
}

function typeNameIdentifier(typeName: ESTree.TSTypeName): string | null {
  if (typeName.type === "Identifier") {
    return typeName.name;
  }

  if (typeName.type === "TSQualifiedName") {
    return typeName.right.name;
  }

  return null;
}

function isTrackedErrorTypeAnnotation(typeNode: ESTree.TSType): boolean {
  if (typeNode.type === "TSUnknownKeyword") {
    return true;
  }

  if (typeNode.type === "TSParenthesizedType") {
    return isTrackedErrorTypeAnnotation(typeNode.typeAnnotation);
  }

  if (typeNode.type === "TSUnionType" || typeNode.type === "TSIntersectionType") {
    return typeNode.types.some(member => isTrackedErrorTypeAnnotation(member));
  }

  if (typeNode.type === "TSTypeReference") {
    const name = typeNameIdentifier(typeNode.typeName);

    if (name === null || isReviewedRefusalTypeName(name)) {
      return false;
    }

    if (TRACKED_ERROR_TYPE_NAMES.has(name)) {
      return true;
    }

    return name.endsWith("Error") || name.endsWith("Failed");
  }

  return false;
}

function parameterTypeAnnotation(param: ESTree.ParamPattern): ESTree.TSType | null {
  if (param.type === "Identifier") {
    return param.typeAnnotation?.typeAnnotation ?? null;
  }

  if (param.type === "AssignmentPattern" && param.left.type === "Identifier") {
    return param.left.typeAnnotation?.typeAnnotation ?? null;
  }

  return null;
}

function isErrorHandlerFunction(
  fnNode: ESTree.ArrowFunctionExpression | ESTree.Function,
  context: Context,
): boolean {
  const parent = fnNode.parent;

  if (parent === null || parent === undefined) {
    return false;
  }

  if (parent.type === "CallExpression") {
    const argIndex = parent.arguments.findIndex(arg => arg === fnNode);

    if (argIndex < 0) {
      return false;
    }

    const callee = unwrapExpression(parent.callee);

    if (callee.type === "MemberExpression" && propertyName(callee) === "catch" && argIndex === 0) {
      return true;
    }

    const effectMethod = effectMethodName(parent.callee, context, "effect/Effect", "Effect");

    if (effectMethod !== null) {
      if (EFFECT_CALLBACK_HANDLERS.has(effectMethod)) {
        return true;
      }

      if (EFFECT_TAG_HANDLERS.has(effectMethod) && argIndex >= 1) {
        return true;
      }
    }

    return false;
  }

  if (parent.type === "Property" && parent.value === fnNode && parent.parent?.type === "ObjectExpression") {
    const objectParent = parent.parent.parent;

    if (objectParent?.type !== "CallExpression") {
      return false;
    }

    const keyName =
      !parent.computed && parent.key.type === "Identifier"
        ? parent.key.name
        : staticStringValue(parent.key);

    const effectMethod = effectMethodName(objectParent.callee, context, "effect/Effect", "Effect");

    if (effectMethod !== null) {
      if (EFFECT_TAGS_HANDLERS.has(effectMethod)) {
        return true;
      }

      if (EFFECT_TRY_HANDLERS.has(effectMethod) && keyName === "catch") {
        return true;
      }

      if (EFFECT_MATCH_HANDLERS.has(effectMethod) && keyName === "onFailure") {
        return true;
      }
    }

    const exitMethod = effectMethodName(objectParent.callee, context, "effect/Exit", "Exit");

    if (exitMethod === "match" && keyName === "onFailure") {
      return true;
    }

    const resultMethod = effectMethodName(objectParent.callee, context, "effect/Result", "Result");

    if (resultMethod === "match" && keyName === "onFailure") {
      return true;
    }
  }

  return false;
}

function isResultOrExitWrapperExpr(node: ESTree.Expression, context: Context): boolean {
  const expr = unwrapExpression(node);

  if (expr.type === "YieldExpression" && expr.argument !== null) {
    return isResultOrExitWrapperExpr(expr.argument, context);
  }

  if (expr.type === "AwaitExpression") {
    return isResultOrExitWrapperExpr(expr.argument, context);
  }

  if (expr.type === "CallExpression") {
    const method = effectMethodName(expr.callee, context, "effect/Effect", "Effect");

    return method !== null && EFFECT_RESULT_WRAPPERS.has(method);
  }

  return false;
}

function isResultOrExitVariable(variable: Variable, context: Context): boolean {
  const init = constInitOf(variable);

  if (init !== null && isResultOrExitWrapperExpr(init, context)) {
    return true;
  }

  return false;
}

function isCauseExtractorCall(node: ESTree.CallExpression, context: Context): boolean {
  const causeMethod = effectMethodName(node.callee, context, "effect/Cause", "Cause");

  if (causeMethod !== null && CAUSE_EXTRACTION_METHODS.has(causeMethod)) {
    return true;
  }

  const callee = unwrapExpression(node.callee);

  if (callee.type === "Identifier" && callee.name === "storeFailure") {
    return true;
  }

  return false;
}

function isTrackedErrorVariable(
  variable: Variable,
  context: Context,
  visited: ReadonlySet<Variable>,
): boolean {
  if (visited.has(variable)) {
    return false;
  }

  const definition = variable.defs[0];

  if (definition === undefined) {
    return false;
  }

  if (definition.type === "CatchClause") {
    return true;
  }

  if (definition.type === "Parameter") {
    const owner = definition.node;

    if (
      owner.type === "ArrowFunctionExpression" ||
      owner.type === "FunctionExpression" ||
      owner.type === "FunctionDeclaration"
    ) {
      const paramIndex = owner.params.findIndex(param => param === definition.name || (param.type === "AssignmentPattern" && param.left === definition.name));
      const param = paramIndex >= 0 ? owner.params[paramIndex] : undefined;

      if (param !== undefined) {
        const annotation = parameterTypeAnnotation(param);

        if (annotation !== null && isTrackedErrorTypeAnnotation(annotation)) {
          return true;
        }
      }

      if (
        paramIndex === 0 &&
        (owner.type === "ArrowFunctionExpression" || owner.type === "FunctionExpression") &&
        isErrorHandlerFunction(owner, context)
      ) {
        return true;
      }
    }

    return false;
  }

  const init = constInitOf(variable);

  if (init === null) {
    return false;
  }

  const nextVisited = new Set(visited);
  nextVisited.add(variable);

  return isTrackedErrorExpression(init, context, nextVisited);
}

function isOptionOrResultValueOfTracked(
  node: ESTree.MemberExpression,
  context: Context,
  visited: ReadonlySet<Variable>,
): boolean {
  const name = propertyName(node);

  if (name === "value" || name === "success") {
    return isTrackedErrorExpression(node.object, context, visited);
  }

  if (name === "failure" || name === "cause") {
    const object = unwrapExpression(node.object);

    if (object.type === "Identifier") {
      const variable = findVariable(context.sourceCode.getScope(object), object.name);

      if (variable !== null && isResultOrExitVariable(variable, context)) {
        return true;
      }
    }
  }

  return false;
}

function isTrackedErrorExpression(
  node: ESTree.Expression,
  context: Context,
  visited: ReadonlySet<Variable>,
): boolean {
  const expr = unwrapExpression(node);

  if (expr.type === "Identifier") {
    const variable = findVariable(context.sourceCode.getScope(expr), expr.name);

    return variable !== null && isTrackedErrorVariable(variable, context, visited);
  }

  if (expr.type === "MemberExpression") {
    const name = propertyName(expr);

    if (name !== null && NESTED_ERROR_PROPERTIES.has(name) && isTrackedErrorExpression(expr.object, context, visited)) {
      return true;
    }

    return isOptionOrResultValueOfTracked(expr, context, visited);
  }

  if (expr.type === "CallExpression") {
    return isCauseExtractorCall(expr, context);
  }

  if (expr.type === "ConditionalExpression") {
    return (
      isTrackedErrorExpression(expr.consequent, context, visited) ||
      isTrackedErrorExpression(expr.alternate, context, visited)
    );
  }

  if (expr.type === "LogicalExpression") {
    if (expr.operator === "&&") {
      return isTrackedErrorExpression(expr.right, context, visited);
    }

    return (
      isTrackedErrorExpression(expr.left, context, visited) ||
      isTrackedErrorExpression(expr.right, context, visited)
    );
  }

  return false;
}

function isGlobalIdentifier(node: ESTree.Expression, name: string, context: Context): boolean {
  const expr = unwrapExpression(node);

  if (expr.type === "Identifier" && expr.name === name) {
    const variable = findVariable(context.sourceCode.getScope(expr), name);

    return variable === null || variable.defs.length === 0;
  }

  if (expr.type === "MemberExpression" && propertyName(expr) === name) {
    const object = unwrapExpression(expr.object);

    if (object.type !== "Identifier" || object.name !== "globalThis") {
      return false;
    }

    const variable = findVariable(context.sourceCode.getScope(object), "globalThis");

    return variable === null || variable.defs.length === 0;
  }

  return false;
}

function resolvesToConsoleMethod(
  node: ESTree.Expression,
  context: Context,
  visited: ReadonlySet<Variable>,
): boolean {
  const expr = unwrapExpression(node);
  const literal = staticStringValue(expr);

  if (literal !== null) {
    return CONSOLE_METHODS.has(literal);
  }

  if (expr.type === "ConditionalExpression") {
    return (
      resolvesToConsoleMethod(expr.consequent, context, visited) ||
      resolvesToConsoleMethod(expr.alternate, context, visited)
    );
  }

  if (expr.type === "LogicalExpression") {
    return (
      resolvesToConsoleMethod(expr.left, context, visited) ||
      resolvesToConsoleMethod(expr.right, context, visited)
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

    return resolvesToConsoleMethod(init, context, nextVisited);
  }

  return false;
}

function bindingPropertyKey(prop: ESTree.BindingProperty): string | null {
  if (!prop.computed && prop.key.type === "Identifier") {
    return prop.key.name;
  }

  if (!prop.computed) {
    return staticStringValue(prop.key);
  }

  if (prop.key.type === "PrivateIdentifier") {
    return null;
  }

  return staticStringValue(prop.key);
}

function destructuredKeyInPattern(pattern: ESTree.ObjectPattern, targetName: string): string | null {
  for (const prop of pattern.properties) {
    if (prop.type !== "Property") {
      continue;
    }

    const value = prop.value.type === "AssignmentPattern" ? prop.value.left : prop.value;

    if (value.type === "Identifier" && value.name === targetName) {
      return bindingPropertyKey(prop);
    }
  }

  return null;
}

function isDestructuredUnsafeErrorProperty(
  variable: Variable,
  context: Context,
  visited: ReadonlySet<Variable>,
): boolean {
  const definition = variable.defs[0];

  if (definition === undefined) {
    return false;
  }

  if (
    definition.type === "Variable" &&
    definition.node.type === "VariableDeclarator" &&
    definition.node.id.type === "ObjectPattern" &&
    definition.node.init !== null
  ) {
    const key = destructuredKeyInPattern(definition.node.id, variable.name);

    if (key === null || !UNSAFE_ERROR_PROPERTIES.has(key)) {
      return false;
    }

    const nextVisited = new Set(visited);
    nextVisited.add(variable);

    return isTrackedErrorExpression(definition.node.init, context, nextVisited);
  }

  if (definition.type === "CatchClause" && definition.node.type === "CatchClause") {
    const param = definition.node.param;

    if (param !== null && param.type === "ObjectPattern") {
      const key = destructuredKeyInPattern(param, variable.name);

      return key !== null && UNSAFE_ERROR_PROPERTIES.has(key);
    }
  }

  if (definition.type === "Parameter") {
    const owner = definition.node;

    if (
      (owner.type === "ArrowFunctionExpression" || owner.type === "FunctionExpression") &&
      isErrorHandlerFunction(owner, context)
    ) {
      const first = owner.params[0];
      const pattern = first?.type === "AssignmentPattern" ? first.left : first;

      if (pattern?.type === "ObjectPattern") {
        const key = destructuredKeyInPattern(pattern, variable.name);

        return key !== null && UNSAFE_ERROR_PROPERTIES.has(key);
      }
    }
  }

  return false;
}

function isConsoleMethodRef(expr: ESTree.Expression, context: Context): boolean {
  const unwrapped = unwrapExpression(expr);

  if (unwrapped.type === "ConditionalExpression") {
    return (
      isConsoleMethodRef(unwrapped.consequent, context) ||
      isConsoleMethodRef(unwrapped.alternate, context)
    );
  }

  if (unwrapped.type !== "MemberExpression") {
    return false;
  }

  if (!isGlobalIdentifier(unwrapped.object, "console", context)) {
    return false;
  }

  if (!unwrapped.computed && unwrapped.property.type === "Identifier") {
    return CONSOLE_METHODS.has(unwrapped.property.name);
  }

  if (unwrapped.computed) {
    return resolvesToConsoleMethod(unwrapped.property, context, new Set());
  }

  return false;
}

function isConsoleSinkCall(node: ESTree.CallExpression, context: Context): boolean {
  return isConsoleMethodRef(node.callee, context);
}

function isReplyOrTransportSinkCall(node: ESTree.CallExpression, context: Context): boolean {
  const callee = unwrapExpression(node.callee);

  if (callee.type === "Identifier") {
    return REPLY_FUNCTIONS.has(callee.name) || DISCORD_TRANSPORT_FUNCTIONS.has(callee.name);
  }

  if (callee.type === "MemberExpression") {
    const name = propertyName(callee);

    if (name === "json" && isGlobalIdentifier(callee.object, "Response", context)) {
      return true;
    }
  }

  return false;
}

function isJsonStringifyCall(node: ESTree.CallExpression, context: Context): boolean {
  const callee = unwrapExpression(node.callee);

  return (
    callee.type === "MemberExpression" &&
    propertyName(callee) === "stringify" &&
    isGlobalIdentifier(callee.object, "JSON", context)
  );
}

function isReviewedInstanceofCheck(
  test: ESTree.Expression,
  targetVariable: Variable,
  context: Context,
  visited: ReadonlySet<Variable>,
): boolean {
  const expr = unwrapExpression(test);

  if (expr.type === "BinaryExpression" && expr.operator === "instanceof") {
    const left = unwrapExpression(expr.left);

    if (left.type !== "Identifier") {
      return false;
    }

    const checkedVar = findVariable(context.sourceCode.getScope(left), left.name);

    if (checkedVar !== targetVariable) {
      return false;
    }

    const right = unwrapExpression(expr.right);

    if (right.type === "Identifier") {
      return isReviewedRefusalTypeName(right.name);
    }

    if (right.type === "MemberExpression") {
      const memberName = propertyName(right);

      return memberName !== null && isReviewedRefusalTypeName(memberName);
    }

    return false;
  }

  if (expr.type === "LogicalExpression" && expr.operator === "&&") {
    return (
      isReviewedInstanceofCheck(expr.left, targetVariable, context, visited) ||
      isReviewedInstanceofCheck(expr.right, targetVariable, context, visited)
    );
  }

  if (expr.type === "LogicalExpression" && expr.operator === "||") {
    return (
      isReviewedInstanceofCheck(expr.left, targetVariable, context, visited) &&
      isReviewedInstanceofCheck(expr.right, targetVariable, context, visited)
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

    return isReviewedRefusalGuardInit(init, targetVariable, context, nextVisited);
  }

  return false;
}

function isReviewedRefusalGuardInit(
  init: ESTree.Expression,
  targetVariable: Variable,
  context: Context,
  visited: ReadonlySet<Variable>,
): boolean {
  const expr = unwrapExpression(init);

  if (expr.type === "YieldExpression" && expr.argument !== null) {
    return isReviewedRefusalGuardInit(expr.argument, targetVariable, context, visited);
  }

  if (expr.type === "CallExpression") {
    const method = effectMethodName(expr.callee, context, "effect/Effect", "Effect");

    if (method === "promise" || method === "sync") {
      const first = expr.arguments[0];

      if (first !== undefined && (first.type === "ArrowFunctionExpression" || first.type === "FunctionExpression")) {
        if (first.body !== null && first.body.type !== "BlockStatement") {
          return isReviewedInstanceofCheck(first.body, targetVariable, context, visited);
        }
      }
    }
  }

  return isReviewedInstanceofCheck(expr, targetVariable, context, visited);
}

function isNarrowedToReviewedRefusal(
  node: ESTree.Node,
  targetVariable: Variable,
  context: Context,
): boolean {
  let current: ESTree.Node = node;

  while (current.parent !== null && current.parent !== undefined) {
    const { parent } = current;

    if (parent.type === "IfStatement" && current === parent.consequent) {
      if (isReviewedInstanceofCheck(parent.test, targetVariable, context, new Set())) {
        return true;
      }
    }

    if (parent.type === "ConditionalExpression" && current === parent.consequent) {
      if (isReviewedInstanceofCheck(parent.test, targetVariable, context, new Set())) {
        return true;
      }
    }

    if (parent.type === "LogicalExpression" && parent.operator === "&&" && current === parent.right) {
      if (isReviewedInstanceofCheck(parent.left, targetVariable, context, new Set())) {
        return true;
      }
    }

    current = parent;
  }

  return false;
}

function trackedVariableOf(node: ESTree.Expression, context: Context): Variable | null {
  const expr = unwrapExpression(node);

  if (expr.type !== "Identifier") {
    return null;
  }

  const variable = findVariable(context.sourceCode.getScope(expr), expr.name);

  if (variable !== null && isTrackedErrorVariable(variable, context, new Set())) {
    return variable;
  }

  return null;
}

function isSafeMemberOnReviewedRefusal(
  expr: ESTree.MemberExpression,
  context: Context,
): boolean {
  const variable = trackedVariableOf(expr.object, context);

  if (variable === null) {
    return false;
  }

  return isNarrowedToReviewedRefusal(expr, variable, context);
}

function isUnsafeCallExpression(
  expr: ESTree.CallExpression,
  context: Context,
  visited: ReadonlySet<Variable>,
): boolean {
  if (isCauseExtractorCall(expr, context)) {
    return true;
  }

  if (isJsonStringifyCall(expr, context)) {
    const first = expr.arguments[0];

    return first !== undefined && first.type !== "SpreadElement" && isUnsafeOutputExpression(first, context, visited);
  }

  const callee = unwrapExpression(expr.callee);

  if (callee.type === "Identifier" && UNSAFE_FORMAT_FUNCTIONS.has(callee.name)) {
    return expr.arguments.some(
      arg => arg.type !== "SpreadElement" && isUnsafeOutputExpression(arg, context, visited),
    );
  }

  if (callee.type === "MemberExpression") {
    const method = propertyName(callee);

    if (method === "inspect" || method === "format") {
      return expr.arguments.some(
        arg => arg.type !== "SpreadElement" && isUnsafeOutputExpression(arg, context, visited),
      );
    }

    if (method !== null && UNSAFE_STRING_METHODS.has(method)) {
      if (isUnsafeOutputExpression(callee.object, context, visited)) {
        return true;
      }

      if (method === "concat" || method === "replace" || method === "replaceAll") {
        return expr.arguments.some(
          arg => arg.type !== "SpreadElement" && isUnsafeOutputExpression(arg, context, visited),
        );
      }
    }
  }

  return false;
}

function isUnsafeOutputExpression(
  node: ESTree.Expression,
  context: Context,
  visited: ReadonlySet<Variable>,
): boolean {
  const expr = unwrapExpression(node);

  if (expr.type === "ArrowFunctionExpression" || expr.type === "FunctionExpression" || expr.type === "ClassExpression") {
    return false;
  }

  if (expr.type === "Identifier") {
    const variable = findVariable(context.sourceCode.getScope(expr), expr.name);

    if (variable === null || visited.has(variable)) {
      return false;
    }

    if (isDestructuredUnsafeErrorProperty(variable, context, visited)) {
      return true;
    }

    if (isTrackedErrorVariable(variable, context, visited)) {
      return !isNarrowedToReviewedRefusal(expr, variable, context);
    }

    const init = constInitOf(variable);

    if (init === null) {
      return false;
    }

    const nextVisited = new Set(visited);
    nextVisited.add(variable);

    return isUnsafeOutputExpression(init, context, nextVisited);
  }

  if (expr.type === "MemberExpression") {
    if (isSafeMemberOnReviewedRefusal(expr, context)) {
      return false;
    }

    const name = propertyName(expr);

    if (name !== null && UNSAFE_ERROR_PROPERTIES.has(name) && isTrackedErrorExpression(expr.object, context, visited)) {
      return true;
    }

    if (isTrackedErrorExpression(expr, context, visited)) {
      return true;
    }

    return false;
  }

  if (expr.type === "CallExpression") {
    return isUnsafeCallExpression(expr, context, visited);
  }

  if (expr.type === "TemplateLiteral") {
    return expr.expressions.some(part => isUnsafeOutputExpression(part, context, visited));
  }

  if (expr.type === "BinaryExpression" && expr.operator === "+") {
    return (
      isUnsafeOutputExpression(expr.left, context, visited) ||
      isUnsafeOutputExpression(expr.right, context, visited)
    );
  }

  if (expr.type === "ConditionalExpression") {
    return (
      isUnsafeOutputExpression(expr.consequent, context, visited) ||
      isUnsafeOutputExpression(expr.alternate, context, visited)
    );
  }

  if (expr.type === "LogicalExpression") {
    if (expr.operator === "&&") {
      return isUnsafeOutputExpression(expr.right, context, visited);
    }

    return (
      isUnsafeOutputExpression(expr.left, context, visited) ||
      isUnsafeOutputExpression(expr.right, context, visited)
    );
  }

  if (expr.type === "ObjectExpression") {
    return expr.properties.some(prop => {
      if (prop.type === "SpreadElement") {
        return isUnsafeOutputExpression(prop.argument, context, visited);
      }

      return isUnsafeOutputExpression(prop.value, context, visited);
    });
  }

  if (expr.type === "ArrayExpression") {
    return expr.elements.some(element => {
      if (element === null) {
        return false;
      }

      if (element.type === "SpreadElement") {
        return isUnsafeOutputExpression(element.argument, context, visited);
      }

      return isUnsafeOutputExpression(element, context, visited);
    });
  }

  return false;
}

function inspectSinkValue(
  node: ESTree.Expression,
  context: Context,
  reported: Set<ESTree.Node>,
): void {
  const expr = unwrapExpression(node);

  if (expr.type === "ArrowFunctionExpression" || expr.type === "FunctionExpression" || expr.type === "ClassExpression") {
    return;
  }

  if (expr.type === "CallExpression" && isJsonStringifyCall(expr, context)) {
    const first = expr.arguments[0];

    if (first !== undefined && first.type !== "SpreadElement") {
      inspectSinkValue(first, context, reported);
    }

    return;
  }

  if (expr.type === "ObjectExpression") {
    for (const prop of expr.properties) {
      if (prop.type === "SpreadElement") {
        inspectSinkValue(prop.argument, context, reported);
        continue;
      }

      inspectSinkValue(prop.value, context, reported);
    }

    return;
  }

  if (expr.type === "ArrayExpression") {
    for (const element of expr.elements) {
      if (element === null) {
        continue;
      }

      if (element.type === "SpreadElement") {
        inspectSinkValue(element.argument, context, reported);
        continue;
      }

      inspectSinkValue(element, context, reported);
    }

    return;
  }

  if (isUnsafeOutputExpression(expr, context, new Set()) && !reported.has(expr)) {
    reported.add(expr);
    context.report({
      messageId: "foreignErrorOutput",
      node: expr,
    });
  }
}

const noForeignErrorOutput = defineRule({
  createOnce(context) {
    const reported = new Set<ESTree.Node>();

    return {
      before() {
        reported.clear();

        if (!isCheckedFile(context)) {
          return false;
        }
      },
      CallExpression(node) {
        if (
          !isConsoleSinkCall(node, context) &&
          !isReplyOrTransportSinkCall(node, context) &&
          !isJsonStringifyCall(node, context)
        ) {
          return;
        }

        if (isJsonStringifyCall(node, context)) {
          const first = node.arguments[0];

          if (first !== undefined && first.type !== "SpreadElement") {
            inspectSinkValue(first, context, reported);
          }

          return;
        }

        for (const arg of node.arguments) {
          if (arg.type === "SpreadElement") {
            inspectSinkValue(arg.argument, context, reported);
            continue;
          }

          inspectSinkValue(arg, context, reported);
        }
      },
    };
  },
  meta: {
    docs: {
      description:
        "Disallow emitting raw foreign error objects, messages, stacks, or causes into logs, replies, or Discord payloads without classification.",
    },
    messages: {
      foreignErrorOutput:
        "Classify caught or foreign errors with `failureCode(...)` or a controlled value instead of emitting raw error objects, messages, stacks, or causes.",
    },
    type: "problem",
  },
});

export default definePlugin({
  meta: { name: "tiger-output" },
  rules: {
    "no-foreign-error-output": noForeignErrorOutput,
  },
});
