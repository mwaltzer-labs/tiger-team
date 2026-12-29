import path from "node:path";

import { definePlugin, defineRule } from "@oxlint/plugins";
import type { Context, ESTree, Variable } from "@oxlint/plugins";

import { createImportIdentityResolver, isStableVariable } from "./import-identity.ts";
import {
  constInitOf,
  findVariable,
  getFileImportIndex,
  propertyName,
  staticStringValue,
  unwrapExpression,
  workspacePath,
} from "./rule-helpers.ts";

const WORKSPACE_PATTERN = /(?:^|\/)(?<workspace>(?:apps|packages)\/.+)$/u;

const RUNTIME_SOURCE_PATTERN = /^(?:apps|packages)\/[^/]+\/src\/.+\.[cm]?[jt]sx?$/u;

const EXCLUDED_PATH_PATTERN =
  /(?:^|\/)(?:__tests__|__fixtures__|__mocks__|tests?|test-helpers?|fixtures?|node_modules|dist|generated|\.astro)\/|(?:^|\/)test-helpers?\.[cm]?[jt]sx?$|\.(?:test|spec|fixture|test-helper)\.[cm]?[jt]sx?$|(?:-test-helper|-fixture)\.[cm]?[jt]sx?$|\.d\.[cm]?ts$/u;

const IGNORE_OPERATIONS = new Set(["ignore", "ignoreCause"]);

const CATCH_OPERATIONS = new Set([
  "catch",
  "catchAll",
  "catchCause",
  "catchAllCause",
  "catchDefect",
]);

const BODY_READ_METHODS = new Set(["json", "text", "arrayBuffer", "bytes", "blob"]);

const BINDING_IO_METHODS = new Set(["get", "put", "delete", "list", "head", "send", "sendBatch"]);

const STREAM_CONSTRUCTORS = new Set(["DecompressionStream", "CompressionStream"]);

const CALLBACK_INVOKING_METHODS = new Set([
  "then",
  "catch",
  "finally",
  "map",
  "flatMap",
  "forEach",
  "filter",
  "some",
  "every",
  "find",
  "findIndex",
  "reduce",
  "reduceRight",
]);

const IN_MEMORY_CONSTRUCTORS = new Set([
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "Headers",
  "URLSearchParams",
  "FormData",
]);

const IN_MEMORY_TYPE_NAMES = new Set([
  "Map",
  "ReadonlyMap",
  "Set",
  "ReadonlySet",
  "WeakMap",
  "WeakSet",
  "Headers",
  "URLSearchParams",
  "FormData",
]);

const IN_MEMORY_PROPERTIES = new Set(["headers", "searchParams"]);

const BINDING_TYPE_NAMES = new Set([
  "R2Bucket",
  "KVNamespace",
  "Queue",
  "DurableObjectStorage",
  "DurableObjectStub",
  "Fetcher",
  "D1Database",
  "Cache",
  "CacheStorage",
]);

const BINDING_NAME_TOKENS = new Set([
  "r2",
  "kv",
  "bucket",
  "store",
  "queue",
  "dlq",
  "storage",
  "transport",
  "stub",
  "binding",
  "namespace",
  "d1",
  "db",
  "client",
  "service",
  "fetcher",
]);

function isCheckedFile(filename: string, cwd: string): boolean {
  const file = workspacePath(path.resolve(cwd, filename), cwd, WORKSPACE_PATTERN);

  return RUNTIME_SOURCE_PATTERN.test(file) && !EXCLUDED_PATH_PATTERN.test(file);
}

function bindingPropertyKeyName(property: ESTree.BindingProperty): string | null {
  if (!property.computed && property.key.type === "Identifier") {
    return property.key.name;
  }

  if (!property.computed) {
    return staticStringValue(property.key);
  }

  if (property.key.type === "PrivateIdentifier") {
    return null;
  }

  return staticStringValue(property.key);
}

const resolveImportIdentity = createImportIdentityResolver({
  readModuleString: staticStringValue,
  readPropertyKeyName: bindingPropertyKeyName,
  readPropertyName: propertyName,
  resolveNamespaceModule(namespace) {
    if (namespace.module === "effect/Effect" && namespace.name === null) {
      return "effect/Effect";
    }

    if (namespace.module === "effect" && namespace.name === "Effect") {
      return "effect/Effect";
    }

    if (namespace.module === "effect" && namespace.name === null) {
      return "effect";
    }

    return null;
  },
  unwrapExpression,
});

function effectExportName(expression: ESTree.Expression, context: Context): string | null {
  const identity = resolveImportIdentity(
    expression,
    context.sourceCode.getScope(expression),
    context,
  );

  if (identity?.module === "effect/Effect" && identity.name !== null) {
    return identity.name;
  }

  return null;
}

function isPipeCall(node: ESTree.CallExpression, context: Context): boolean {
  const callee = unwrapExpression(node.callee);

  if (callee.type === "MemberExpression" && propertyName(callee) === "pipe") {
    return true;
  }

  const identity = resolveImportIdentity(callee, context.sourceCode.getScope(callee), context);

  return (
    identity !== null &&
    identity.name === "pipe" &&
    (identity.module === "effect" || identity.module === "effect/Function")
  );
}

function isSideEffectFreeVoidArgument(expression: ESTree.Expression): boolean {
  const arg = unwrapExpression(expression);

  return arg.type === "Literal" || arg.type === "Identifier";
}

function isPureSideEffectFreeExpression(
  expression: ESTree.Expression,
  context: Context,
): boolean {
  const expr = unwrapExpression(expression);

  if (
    expr.type === "Literal" ||
    expr.type === "Identifier" ||
    expr.type === "ArrowFunctionExpression" ||
    expr.type === "FunctionExpression"
  ) {
    return true;
  }

  if (
    expr.type === "UnaryExpression" &&
    (expr.operator === "void" ||
      expr.operator === "typeof" ||
      expr.operator === "+" ||
      expr.operator === "-" ||
      expr.operator === "~" ||
      expr.operator === "!")
  ) {
    return isPureSideEffectFreeExpression(expr.argument, context);
  }

  if (expr.type === "ArrayExpression") {
    return expr.elements.every(
      (element) =>
        element === null ||
        (element.type !== "SpreadElement" && isPureSideEffectFreeExpression(element, context)),
    );
  }

  if (expr.type === "ObjectExpression") {
    return expr.properties.every(
      (prop) =>
        prop.type === "Property" &&
        (!prop.computed ||
          (prop.key.type !== "PrivateIdentifier" &&
            isPureSideEffectFreeExpression(prop.key, context))) &&
        isPureSideEffectFreeExpression(prop.value, context),
    );
  }

  if (effectExportName(expr, context) === "void") {
    return true;
  }

  if (expr.type === "CallExpression" && effectExportName(expr.callee, context) === "succeed") {
    return expr.arguments.every(
      (arg) => arg.type !== "SpreadElement" && isPureSideEffectFreeExpression(arg, context),
    );
  }

  return false;
}

function isSideEffectFreeStatement(statement: ESTree.Statement, context: Context): boolean {
  if (statement.type === "EmptyStatement") {
    return true;
  }

  if (statement.type === "ExpressionStatement") {
    return isPureSideEffectFreeExpression(statement.expression, context);
  }

  if (statement.type === "VariableDeclaration") {
    return statement.declarations.every(
      (decl) =>
        decl.id.type === "Identifier" &&
        (decl.init === null || isPureSideEffectFreeExpression(decl.init, context)),
    );
  }

  return false;
}

function isEmptyRecoveryValue(expression: ESTree.Expression, context: Context): boolean {
  const value = unwrapExpression(expression);

  if (value.type === "Literal" && value.value === null) {
    return true;
  }

  if (value.type === "Identifier" && value.name === "undefined") {
    const variable = findVariable(context.sourceCode.getScope(value), "undefined");

    if (variable === null || variable.defs.length === 0) {
      return true;
    }
  }

  if (
    value.type === "UnaryExpression" &&
    value.operator === "void" &&
    isSideEffectFreeVoidArgument(value.argument)
  ) {
    return true;
  }

  if (value.type === "ArrayExpression" && value.elements.length === 0) {
    return true;
  }

  if (value.type === "ObjectExpression" && value.properties.length === 0) {
    return true;
  }

  return false;
}

function isSilentEffectReturn(
  expression: ESTree.Expression,
  context: Context,
  visited: ReadonlySet<Variable> = new Set(),
): boolean {
  const expr = unwrapExpression(expression);

  if (effectExportName(expr, context) === "void") {
    return true;
  }

  if (expr.type === "CallExpression" && effectExportName(expr.callee, context) === "succeed") {
    if (expr.arguments.length !== 1) {
      return false;
    }

    const [first] = expr.arguments;

    if (first === undefined || first.type === "SpreadElement") {
      return false;
    }

    return isEmptyRecoveryValue(first, context);
  }

  if (expr.type === "Identifier") {
    const variable = findVariable(context.sourceCode.getScope(expr), expr.name);

    if (variable === null || visited.has(variable) || !isStableVariable(variable)) {
      return false;
    }

    const init = constInitOf(variable);

    if (init === null) {
      return false;
    }

    const nextVisited = new Set(visited);
    nextVisited.add(variable);

    return isSilentEffectReturn(init, context, nextVisited);
  }

  return false;
}

function singleReturnedExpression(
  fn: ESTree.ArrowFunctionExpression | ESTree.Function,
  context: Context,
): ESTree.Expression | null {
  if (fn.body === null) {
    return null;
  }

  if (fn.body.type !== "BlockStatement") {
    return fn.body;
  }

  if (fn.body.body.length === 0) {
    return null;
  }

  const last = fn.body.body.at(-1);

  if (last?.type !== "ReturnStatement" || last.argument === null) {
    return null;
  }

  for (let index = 0; index < fn.body.body.length - 1; index += 1) {
    const statement = fn.body.body[index];

    if (statement === undefined || !isSideEffectFreeStatement(statement, context)) {
      return null;
    }
  }

  return last.argument;
}

function resolveHandlerFunction(
  expression: ESTree.Expression,
  context: Context,
  visited: ReadonlySet<Variable>,
): ESTree.ArrowFunctionExpression | ESTree.Function | null {
  const expr = unwrapExpression(expression);

  if (expr.type === "ArrowFunctionExpression" || expr.type === "FunctionExpression") {
    return expr;
  }

  if (expr.type !== "Identifier") {
    return null;
  }

  const variable = findVariable(context.sourceCode.getScope(expr), expr.name);

  if (variable === null || visited.has(variable) || !isStableVariable(variable)) {
    return null;
  }

  const init = constInitOf(variable);

  if (init !== null) {
    const nextVisited = new Set(visited);
    nextVisited.add(variable);

    return resolveHandlerFunction(init, context, nextVisited);
  }

  const [definition] = variable.defs;

  if (definition?.type === "FunctionName" && definition.node.type === "FunctionDeclaration") {
    return definition.node;
  }

  return null;
}

function catchHandlerArgument(node: ESTree.CallExpression): ESTree.Expression | null {
  if (node.arguments.length === 1) {
    const [first] = node.arguments;

    return first !== undefined && first.type !== "SpreadElement" ? first : null;
  }

  if (node.arguments.length === 2) {
    const second = node.arguments[1];

    return second !== undefined && second.type !== "SpreadElement" ? second : null;
  }

  return null;
}

const noSilentEffectRecovery = defineRule({
  createOnce(context) {
    let active = false;

    return {
      before() {
        active = false;

        if (!isCheckedFile(context.filename, context.cwd)) {
          return false;
        }
      },
      Program(node) {
        const index = getFileImportIndex(node, context.sourceCode.text);
        active = index.hasDynamicLoader || index.hasEffectModule;
      },
      CallExpression(node) {
        if (!active) {
          return;
        }

        const callee = unwrapExpression(node.callee);

        if (callee.type === "MemberExpression") {
          const prop = propertyName(callee);

          if (
            prop === null ||
            (prop !== "pipe" && !IGNORE_OPERATIONS.has(prop) && !CATCH_OPERATIONS.has(prop))
          ) {
            return;
          }
        }

        const operation = effectExportName(node.callee, context);

        if (operation !== null && IGNORE_OPERATIONS.has(operation)) {
          context.report({
            data: { operation },
            messageId: "silentIgnore",
            node,
          });

          return;
        }

        if (operation !== null && CATCH_OPERATIONS.has(operation)) {
          const handlerArg = catchHandlerArgument(node);

          if (handlerArg === null) {
            return;
          }

          const handlerFn = resolveHandlerFunction(handlerArg, context, new Set());

          if (handlerFn === null) {
            return;
          }

          const returned = singleReturnedExpression(handlerFn, context);

          if (returned !== null && isSilentEffectReturn(returned, context)) {
            context.report({
              data: { operation },
              messageId: "silentCatch",
              node,
            });
          }

          return;
        }

        if (isPipeCall(node, context)) {
          for (const arg of node.arguments) {
            if (arg.type === "SpreadElement") {
              continue;
            }

            const unwrapped = unwrapExpression(arg);

            if (unwrapped.type === "CallExpression") {
              continue;
            }

            const pipedOp = effectExportName(unwrapped, context);

            if (pipedOp !== null && IGNORE_OPERATIONS.has(pipedOp)) {
              context.report({
                data: { operation: pipedOp },
                messageId: "silentIgnore",
                node: arg,
              });
            }
          }
        }
      },
    };
  },
  meta: {
    docs: {
      description:
        "Disallow silent Effect error recovery (Effect.ignore, Effect.ignoreCause, and catch handlers that unconditionally return void/null/undefined/[]/{}).",
    },
    messages: {
      silentCatch:
        "Effect.{{operation}} silently discards failures with an empty fallback. Log a controlled failure code, preserve the failure/interruption, or handle specific tagged failures.",
      silentIgnore:
        "Effect.{{operation}} silently discards failures. Use Effect.asVoid with explicit controlled failure logging or propagate the failure.",
    },
    type: "problem",
  },
});

function isBindingName(name: string): boolean {
  const tokens = name
    .replaceAll(/([a-z0-9])([A-Z])/gu, "$1_$2")
    .replaceAll(/([A-Z]+)([A-Z][a-z])/gu, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((token) => token.length > 0);

  return tokens.some((token) => BINDING_NAME_TOKENS.has(token));
}

function typeNameOf(typeNode: ESTree.TSType): string | null {
  if (typeNode.type === "TSParenthesizedType") {
    return typeNameOf(typeNode.typeAnnotation);
  }

  if (typeNode.type === "TSTypeReference") {
    if (typeNode.typeName.type === "Identifier") {
      return typeNode.typeName.name;
    }

    if (
      typeNode.typeName.type === "TSQualifiedName" &&
      typeNode.typeName.right.type === "Identifier"
    ) {
      return typeNode.typeName.right.name;
    }
  }

  return null;
}

function declaredTypeOfVariable(variable: Variable): ESTree.TSType | null {
  const [definition] = variable.defs;

  if (definition === undefined) {
    return null;
  }

  if (
    definition.type === "Variable" &&
    definition.node.type === "VariableDeclarator" &&
    definition.node.id.type === "Identifier"
  ) {
    return definition.node.id.typeAnnotation?.typeAnnotation ?? null;
  }

  if (definition.type === "Parameter") {
    return definition.name.typeAnnotation?.typeAnnotation ?? null;
  }

  return null;
}

function objectPropertyKeyName(property: ESTree.ObjectProperty | ESTree.ObjectMethodProperty): string | null {
  if (!property.computed && property.key.type === "Identifier") {
    return property.key.name;
  }

  if (!property.computed) {
    return staticStringValue(property.key);
  }

  if (property.key.type === "PrivateIdentifier") {
    return null;
  }

  return staticStringValue(property.key);
}

function typeLiteralPropertyType(typeNode: ESTree.TSType, propName: string): ESTree.TSType | null {
  if (typeNode.type === "TSParenthesizedType") {
    return typeLiteralPropertyType(typeNode.typeAnnotation, propName);
  }

  if (typeNode.type !== "TSTypeLiteral") {
    return null;
  }

  for (const member of typeNode.members) {
    if (member.type !== "TSPropertySignature") {
      continue;
    }

    const keyName =
      !member.computed && member.key.type === "Identifier"
        ? member.key.name
        : staticStringValue(member.key);

    if (keyName === propName) {
      return member.typeAnnotation?.typeAnnotation ?? null;
    }
  }

  return null;
}

function resolveObjectPropertyInit(
  objectExpr: ESTree.Expression,
  propName: string,
  context: Context,
  visited: ReadonlySet<Variable>,
): ESTree.Expression | null {
  const obj = unwrapExpression(objectExpr);

  if (obj.type === "ObjectExpression") {
    for (let index = obj.properties.length - 1; index >= 0; index -= 1) {
      const prop = obj.properties[index];

      if (prop?.type !== "Property" || prop.kind !== "init") {
        continue;
      }

      if (objectPropertyKeyName(prop) === propName) {
        return prop.value;
      }
    }

    return null;
  }

  if (obj.type === "Identifier") {
    const variable = findVariable(context.sourceCode.getScope(obj), obj.name);

    if (variable === null || visited.has(variable) || !isStableVariable(variable)) {
      return null;
    }

    const init = constInitOf(variable);

    if (init === null) {
      return null;
    }

    const nextVisited = new Set(visited);
    nextVisited.add(variable);

    return resolveObjectPropertyInit(init, propName, context, nextVisited);
  }

  if (obj.type === "MemberExpression") {
    const outerProp = propertyName(obj);

    if (outerProp === null) {
      return null;
    }

    const innerInit = resolveObjectPropertyInit(obj.object, outerProp, context, visited);

    return innerInit === null
      ? null
      : resolveObjectPropertyInit(innerInit, propName, context, visited);
  }

  return null;
}

function resolveObjectPropertyType(
  objectExpr: ESTree.Expression,
  propName: string,
  context: Context,
): ESTree.TSType | null {
  const obj = unwrapExpression(objectExpr);

  if (obj.type === "Identifier") {
    const variable = findVariable(context.sourceCode.getScope(obj), obj.name);

    if (variable === null) {
      return null;
    }

    const declared = declaredTypeOfVariable(variable);

    return declared === null ? null : typeLiteralPropertyType(declared, propName);
  }

  if (obj.type === "MemberExpression") {
    const outerProp = propertyName(obj);

    if (outerProp === null) {
      return null;
    }

    const outerType = resolveObjectPropertyType(obj.object, outerProp, context);

    return outerType === null ? null : typeLiteralPropertyType(outerType, propName);
  }

  return null;
}

function destructuredPropertyOfVariable(
  variable: Variable,
  localName: string,
): { readonly propName: string; readonly source: ESTree.Expression } | null {
  const [definition] = variable.defs;

  if (
    definition?.type !== "Variable" ||
    definition.node.type !== "VariableDeclarator" ||
    definition.node.id.type !== "ObjectPattern" ||
    definition.node.init === null ||
    !isStableVariable(variable)
  ) {
    return null;
  }

  for (const prop of definition.node.id.properties) {
    if (prop.type !== "Property") {
      continue;
    }

    const boundName =
      prop.value.type === "Identifier"
        ? prop.value.name
        : prop.value.type === "AssignmentPattern" && prop.value.left.type === "Identifier"
          ? prop.value.left.name
          : null;

    if (boundName !== localName) {
      continue;
    }

    const propName = bindingPropertyKeyName(prop);

    if (propName !== null) {
      return { propName, source: definition.node.init };
    }
  }

  return null;
}

function isInMemoryReceiver(
  receiver: ESTree.Expression,
  context: Context,
  visited: ReadonlySet<Variable>,
): boolean {
  const expr = unwrapExpression(receiver);

  if (expr.type === "NewExpression") {
    const callee = unwrapExpression(expr.callee);

    if (callee.type === "Identifier" && IN_MEMORY_CONSTRUCTORS.has(callee.name)) {
      return true;
    }
  }

  if (expr.type === "MemberExpression") {
    const prop = propertyName(expr);

    if (prop !== null && IN_MEMORY_PROPERTIES.has(prop)) {
      return true;
    }

    if (prop !== null) {
      const propInit = resolveObjectPropertyInit(expr.object, prop, context, visited);

      if (propInit !== null && isInMemoryReceiver(propInit, context, visited)) {
        return true;
      }

      const propType = resolveObjectPropertyType(expr.object, prop, context);

      if (propType !== null) {
        const typeName = typeNameOf(propType);

        if (typeName !== null && IN_MEMORY_TYPE_NAMES.has(typeName)) {
          return true;
        }
      }
    }
  }

  if (expr.type === "Identifier") {
    const variable = findVariable(context.sourceCode.getScope(expr), expr.name);

    if (variable !== null && !visited.has(variable)) {
      const declaredType = declaredTypeOfVariable(variable);

      if (declaredType !== null) {
        const typeName = typeNameOf(declaredType);

        if (typeName !== null && IN_MEMORY_TYPE_NAMES.has(typeName)) {
          return true;
        }
      }

      const init = constInitOf(variable);

      if (init !== null) {
        const nextVisited = new Set(visited);
        nextVisited.add(variable);

        if (isInMemoryReceiver(init, context, nextVisited)) {
          return true;
        }
      }

      const destructured = destructuredPropertyOfVariable(variable, expr.name);

      if (destructured !== null) {
        if (IN_MEMORY_PROPERTIES.has(destructured.propName)) {
          return true;
        }

        const nextVisited = new Set(visited);
        nextVisited.add(variable);

        const propInit = resolveObjectPropertyInit(
          destructured.source,
          destructured.propName,
          context,
          nextVisited,
        );

        if (propInit !== null && isInMemoryReceiver(propInit, context, nextVisited)) {
          return true;
        }

        const propType = resolveObjectPropertyType(
          destructured.source,
          destructured.propName,
          context,
        );

        if (propType !== null) {
          const typeName = typeNameOf(propType);

          if (typeName !== null && IN_MEMORY_TYPE_NAMES.has(typeName)) {
            return true;
          }
        }
      }
    }
  }

  return false;
}

function isEnvOrCacheRooted(expr: ESTree.Expression): boolean {
  if (expr.type !== "MemberExpression") {
    return false;
  }

  const obj = unwrapExpression(expr.object);

  if (obj.type === "Identifier" && (obj.name === "env" || obj.name === "caches")) {
    return true;
  }

  if (obj.type === "MemberExpression" && propertyName(obj) === "env") {
    return true;
  }

  return false;
}

function isBindingLikeReceiver(
  receiver: ESTree.Expression,
  context: Context,
  visited: ReadonlySet<Variable> = new Set(),
): boolean {
  if (isInMemoryReceiver(receiver, context, visited)) {
    return false;
  }

  const expr = unwrapExpression(receiver);

  if (isEnvOrCacheRooted(expr)) {
    return true;
  }

  if (expr.type === "MemberExpression") {
    const prop = propertyName(expr);

    if (prop !== null && isBindingName(prop)) {
      return true;
    }
  }

  if (expr.type === "Identifier") {
    const variable = findVariable(context.sourceCode.getScope(expr), expr.name);

    if (variable !== null && !visited.has(variable)) {
      const declaredType = declaredTypeOfVariable(variable);

      if (declaredType !== null) {
        const typeName = typeNameOf(declaredType);

        if (typeName !== null && BINDING_TYPE_NAMES.has(typeName)) {
          return true;
        }
      }

      const init = constInitOf(variable);

      if (init !== null) {
        const nextVisited = new Set(visited);
        nextVisited.add(variable);

        if (isBindingLikeReceiver(init, context, nextVisited)) {
          return true;
        }
      }
    }

    if (isBindingName(expr.name)) {
      return true;
    }
  }

  return false;
}

function streamConstructorName(callee: ESTree.Expression): string | null {
  const expr = unwrapExpression(callee);

  if (expr.type === "Identifier" && STREAM_CONSTRUCTORS.has(expr.name)) {
    return expr.name;
  }

  if (expr.type === "MemberExpression") {
    const prop = propertyName(expr);

    if (prop !== null && STREAM_CONSTRUCTORS.has(prop)) {
      return prop;
    }
  }

  return null;
}

function resolveDirectIoCallee(
  callee: ESTree.Expression,
  context: Context,
  visited: ReadonlySet<Variable> = new Set(),
): string | null {
  const expr = unwrapExpression(callee);

  if (expr.type === "Identifier") {
    if (expr.name === "fetch") {
      return "fetch()";
    }

    if (expr.name === "transport") {
      return "transport()";
    }

    const variable = findVariable(context.sourceCode.getScope(expr), expr.name);

    if (variable !== null && !visited.has(variable) && isStableVariable(variable)) {
      const init = constInitOf(variable);

      if (init !== null) {
        const nextVisited = new Set(visited);
        nextVisited.add(variable);

        return resolveDirectIoCallee(init, context, nextVisited);
      }

      const destructured = destructuredPropertyOfVariable(variable, expr.name);

      if (destructured !== null) {
        const nextVisited = new Set(visited);
        nextVisited.add(variable);

        const propInit = resolveObjectPropertyInit(
          destructured.source,
          destructured.propName,
          context,
          nextVisited,
        );

        if (propInit !== null) {
          return resolveDirectIoCallee(propInit, context, nextVisited);
        }

        if (destructured.propName === "fetch") {
          return "fetch()";
        }

        if (destructured.propName === "transport") {
          return "transport()";
        }
      }
    }

    return null;
  }

  if (expr.type === "MemberExpression") {
    const method = propertyName(expr);

    if (method === "fetch") {
      return "fetch()";
    }

    if (method === "transport") {
      return "transport()";
    }
  }

  return null;
}

function ioOperationOfCall(node: ESTree.CallExpression, context: Context): string | null {
  const direct = resolveDirectIoCallee(node.callee, context);

  if (direct !== null) {
    return direct;
  }

  const callee = unwrapExpression(node.callee);

  if (callee.type === "MemberExpression") {
    const method = propertyName(callee);

    if (method === null) {
      return null;
    }

    if (BODY_READ_METHODS.has(method) && node.arguments.length === 0) {
      return `.${method}()`;
    }

    if (BINDING_IO_METHODS.has(method) && isBindingLikeReceiver(callee.object, context)) {
      return `.${method}()`;
    }
  }

  return null;
}

function findIoInFunctionBody(
  fn: ESTree.ArrowFunctionExpression | ESTree.Function,
  context: Context,
  visitedFns: ReadonlySet<ESTree.Node>,
): string | null {
  if (fn.body === null || visitedFns.has(fn)) {
    return null;
  }

  const nextVisited = new Set(visitedFns);
  nextVisited.add(fn);

  return fn.body.type === "BlockStatement"
    ? findIoInBlock(fn.body, context, nextVisited)
    : findIoInExpression(fn.body, context, nextVisited);
}

function findIoInExpression(
  node: ESTree.Expression,
  context: Context,
  visitedFns: ReadonlySet<ESTree.Node>,
): string | null {
  const expr = unwrapExpression(node);

  if (expr.type === "ImportExpression") {
    return "import()";
  }

  if (expr.type === "NewExpression") {
    const streamName = streamConstructorName(expr.callee);

    if (streamName !== null) {
      return `new ${streamName}()`;
    }

    const fromCallee = findIoInExpression(expr.callee, context, visitedFns);

    if (fromCallee !== null) {
      return fromCallee;
    }

    const unwrappedCallee = unwrapExpression(expr.callee);
    const isPromiseCtor = unwrappedCallee.type === "Identifier" && unwrappedCallee.name === "Promise";

    for (let index = 0; index < expr.arguments.length; index += 1) {
      const arg = expr.arguments[index];

      if (arg === undefined) {
        continue;
      }

      const target = arg.type === "SpreadElement" ? arg.argument : arg;

      if (isPromiseCtor && index === 0 && arg.type !== "SpreadElement") {
        const executor = resolveHandlerFunction(target, context, new Set());

        if (executor !== null) {
          const fromExecutor = findIoInFunctionBody(executor, context, visitedFns);

          if (fromExecutor !== null) {
            return fromExecutor;
          }
        }
      }

      const found = findIoInExpression(target, context, visitedFns);

      if (found !== null) {
        return found;
      }
    }

    return null;
  }

  if (expr.type === "CallExpression") {
    const effectOp = effectExportName(expr.callee, context);

    if (effectOp === "tryPromise" || effectOp === "promise") {
      return null;
    }

    const directIo = ioOperationOfCall(expr, context);

    if (directIo !== null) {
      return directIo;
    }

    const invokedFn = resolveHandlerFunction(expr.callee, context, new Set());

    if (invokedFn !== null) {
      const fromInvoked = findIoInFunctionBody(invokedFn, context, visitedFns);

      if (fromInvoked !== null) {
        return fromInvoked;
      }
    }

    const fromCallee = findIoInExpression(expr.callee, context, visitedFns);

    if (fromCallee !== null) {
      return fromCallee;
    }

    const unwrappedCallee = unwrapExpression(expr.callee);

    const invokedMethod =
      unwrappedCallee.type === "MemberExpression" ? propertyName(unwrappedCallee) : null;

    const invokesCallbacks =
      invokedMethod !== null && CALLBACK_INVOKING_METHODS.has(invokedMethod);

    for (const arg of expr.arguments) {
      const target = arg.type === "SpreadElement" ? arg.argument : arg;

      if (invokesCallbacks && arg.type !== "SpreadElement") {
        const directCallbackIo = resolveDirectIoCallee(target, context);

        if (directCallbackIo !== null) {
          return directCallbackIo;
        }

        const callbackArg = resolveHandlerFunction(target, context, new Set());

        if (callbackArg !== null) {
          const fromCallback = findIoInFunctionBody(callbackArg, context, visitedFns);

          if (fromCallback !== null) {
            return fromCallback;
          }
        }
      }

      const found = findIoInExpression(target, context, visitedFns);

      if (found !== null) {
        return found;
      }
    }

    return null;
  }

  if (expr.type === "MemberExpression") {
    const fromObj = findIoInExpression(expr.object, context, visitedFns);

    if (fromObj !== null) {
      return fromObj;
    }

    if (expr.computed) {
      return findIoInExpression(expr.property, context, visitedFns);
    }

    return null;
  }

  if (expr.type === "AwaitExpression" || expr.type === "UnaryExpression" || expr.type === "UpdateExpression") {
    return findIoInExpression(expr.argument, context, visitedFns);
  }

  if (expr.type === "YieldExpression") {
    return expr.argument === null || expr.argument === undefined
      ? null
      : findIoInExpression(expr.argument, context, visitedFns);
  }

  if (expr.type === "BinaryExpression" || expr.type === "LogicalExpression") {
    const left = expr.left.type === "PrivateIdentifier" ? null : findIoInExpression(expr.left, context, visitedFns);

    return left ?? findIoInExpression(expr.right, context, visitedFns);
  }

  if (expr.type === "AssignmentExpression") {
    return findIoInExpression(expr.right, context, visitedFns);
  }

  if (expr.type === "ConditionalExpression") {
    return (
      findIoInExpression(expr.test, context, visitedFns) ??
      findIoInExpression(expr.consequent, context, visitedFns) ??
      findIoInExpression(expr.alternate, context, visitedFns)
    );
  }

  if (expr.type === "SequenceExpression") {
    for (const item of expr.expressions) {
      const found = findIoInExpression(item, context, visitedFns);

      if (found !== null) {
        return found;
      }
    }

    return null;
  }

  if (expr.type === "ArrayExpression") {
    for (const element of expr.elements) {
      if (element === null) {
        continue;
      }

      const target = element.type === "SpreadElement" ? element.argument : element;
      const found = findIoInExpression(target, context, visitedFns);

      if (found !== null) {
        return found;
      }
    }

    return null;
  }

  if (expr.type === "ObjectExpression") {
    for (const prop of expr.properties) {
      if (prop.type === "SpreadElement") {
        const found = findIoInExpression(prop.argument, context, visitedFns);

        if (found !== null) {
          return found;
        }

        continue;
      }

      if (prop.computed && prop.key.type !== "PrivateIdentifier") {
        const fromKey = findIoInExpression(prop.key, context, visitedFns);

        if (fromKey !== null) {
          return fromKey;
        }
      }

      const found = findIoInExpression(prop.value, context, visitedFns);

      if (found !== null) {
        return found;
      }
    }

    return null;
  }

  if (expr.type === "TemplateLiteral") {
    for (const item of expr.expressions) {
      const found = findIoInExpression(item, context, visitedFns);

      if (found !== null) {
        return found;
      }
    }

    return null;
  }

  if (expr.type === "TaggedTemplateExpression") {
    return (
      findIoInExpression(expr.tag, context, visitedFns) ??
      findIoInExpression(expr.quasi, context, visitedFns)
    );
  }

  return null;
}

function findIoInBlock(
  block: ESTree.BlockStatement,
  context: Context,
  visitedFns: ReadonlySet<ESTree.Node>,
): string | null {
  for (const statement of block.body) {
    const found = findIoInStatement(statement, context, visitedFns);

    if (found !== null) {
      return found;
    }
  }

  return null;
}

function findIoInStatement(
  statement: ESTree.Statement,
  context: Context,
  visitedFns: ReadonlySet<ESTree.Node>,
): string | null {
  if (statement.type === "BlockStatement") {
    return findIoInBlock(statement, context, visitedFns);
  }

  if (statement.type === "ExpressionStatement") {
    return findIoInExpression(statement.expression, context, visitedFns);
  }

  if (statement.type === "ReturnStatement") {
    return statement.argument === null ? null : findIoInExpression(statement.argument, context, visitedFns);
  }

  if (statement.type === "ThrowStatement") {
    return findIoInExpression(statement.argument, context, visitedFns);
  }

  if (statement.type === "VariableDeclaration") {
    for (const decl of statement.declarations) {
      if (decl.init !== null) {
        const found = findIoInExpression(decl.init, context, visitedFns);

        if (found !== null) {
          return found;
        }
      }
    }

    return null;
  }

  if (statement.type === "IfStatement") {
    return (
      findIoInExpression(statement.test, context, visitedFns) ??
      findIoInStatement(statement.consequent, context, visitedFns) ??
      (statement.alternate === null ? null : findIoInStatement(statement.alternate, context, visitedFns))
    );
  }

  if (statement.type === "ForStatement") {
    const fromInit =
      statement.init === null
        ? null
        : statement.init.type === "VariableDeclaration"
          ? findIoInStatement(statement.init, context, visitedFns)
          : findIoInExpression(statement.init, context, visitedFns);

    return (
      fromInit ??
      (statement.test === null ? null : findIoInExpression(statement.test, context, visitedFns)) ??
      (statement.update === null ? null : findIoInExpression(statement.update, context, visitedFns)) ??
      findIoInStatement(statement.body, context, visitedFns)
    );
  }

  if (statement.type === "ForInStatement" || statement.type === "ForOfStatement") {
    return (
      findIoInExpression(statement.right, context, visitedFns) ??
      findIoInStatement(statement.body, context, visitedFns)
    );
  }

  if (statement.type === "WhileStatement" || statement.type === "DoWhileStatement") {
    return (
      findIoInExpression(statement.test, context, visitedFns) ??
      findIoInStatement(statement.body, context, visitedFns)
    );
  }

  if (statement.type === "TryStatement") {
    return (
      findIoInBlock(statement.block, context, visitedFns) ??
      (statement.handler === null ? null : findIoInBlock(statement.handler.body, context, visitedFns)) ??
      (statement.finalizer === null ? null : findIoInBlock(statement.finalizer, context, visitedFns))
    );
  }

  if (statement.type === "SwitchStatement") {
    const fromDiscriminant = findIoInExpression(statement.discriminant, context, visitedFns);

    if (fromDiscriminant !== null) {
      return fromDiscriminant;
    }

    for (const item of statement.cases) {
      if (item.test !== null) {
        const fromTest = findIoInExpression(item.test, context, visitedFns);

        if (fromTest !== null) {
          return fromTest;
        }
      }

      for (const consequent of item.consequent) {
        const found = findIoInStatement(consequent, context, visitedFns);

        if (found !== null) {
          return found;
        }
      }
    }

    return null;
  }

  if (statement.type === "LabeledStatement") {
    return findIoInStatement(statement.body, context, visitedFns);
  }

  return null;
}

const noIoInEffectPromise = defineRule({
  createOnce(context) {
    let active = false;

    return {
      before() {
        active = false;

        if (!isCheckedFile(context.filename, context.cwd)) {
          return false;
        }
      },
      Program(node) {
        const index = getFileImportIndex(node, context.sourceCode.text);
        active = index.hasDynamicLoader || index.hasEffectModule;
      },
      CallExpression(node) {
        if (!active) {
          return;
        }

        const callee = unwrapExpression(node.callee);

        if (callee.type === "MemberExpression" && propertyName(callee) !== "promise") {
          return;
        }

        if (effectExportName(node.callee, context) !== "promise") {
          return;
        }

        const [firstArg] = node.arguments;

        if (firstArg === undefined || firstArg.type === "SpreadElement") {
          return;
        }

        const callback = resolveHandlerFunction(firstArg, context, new Set());

        if (callback === null || callback.body === null) {
          return;
        }

        const operation = findIoInFunctionBody(callback, context, new Set());

        if (operation !== null) {
          context.report({
            data: { operation },
            messageId: "ioInEffectPromise",
            node,
          });
        }
      },
    };
  },
  meta: {
    docs: {
      description:
        "Disallow failable I/O (fetch, response body reads, binding storage/queue calls, dynamic import, compression streams) inside Effect.promise; use Effect.tryPromise with a typed error.",
    },
    messages: {
      ioInEffectPromise:
        "Effect.promise callback performs failable I/O (`{{operation}}`). Use Effect.tryPromise with an explicit typed catch handler instead.",
    },
    type: "problem",
  },
});

export default definePlugin({
  meta: { name: "tiger-effect" },
  rules: {
    "no-io-in-effect-promise": noIoInEffectPromise,
    "no-silent-effect-recovery": noSilentEffectRecovery,
  },
});
