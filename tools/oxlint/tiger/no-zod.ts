import path from "node:path";

import { definePlugin, defineRule } from "@oxlint/plugins";
import type { Context, ESTree, Variable } from "@oxlint/plugins";

import { isStableVariable } from "./import-identity.ts";
import {
  findVariable,
  importVisitors,
  propertyName,
  staticStringValue,
  unwrapExpression,
  workspacePath,
} from "./rule-helpers.ts";

const checkedPrefixes = ["apps/", "packages/", "tools/"] as const;

const workspacePattern = /(?:^|\/)(?<workspace>(?:apps|packages|tools)\/.+)$/u;

const runtimeWorkspacePattern = /(?:^|\/)(?<workspace>(?:apps|packages)\/.+)$/u;

const runtimeSourcePattern = /^(?:apps|packages)\/[^/]+\/src\/.+\.[cm]?[jt]sx?$/u;

const excludedPathPattern =
  /(?:^|\/)(?:__tests__|__fixtures__|__mocks__|tests?|test-helpers?|fixtures?|node_modules|dist|generated|\.astro)\/|(?:^|\/)test-helpers?\.[cm]?[jt]sx?$|\.(?:test|spec|fixture|test-helper)\.[cm]?[jt]sx?$|(?:-test-helper|-fixture)\.[cm]?[jt]sx?$|\.d\.[cm]?ts$/u;

const globalRoots = new Set(["globalThis", "window", "self"]);

function isCheckedFile(file: string): boolean {
  if (file.split("/").includes("node_modules")) {
    return false;
  }

  return checkedPrefixes.some((prefix) => file.startsWith(prefix));
}

function isRuntimeCheckedFile(filename: string, cwd: string): boolean {
  const file = workspacePath(path.resolve(cwd, filename), cwd, runtimeWorkspacePattern);

  return runtimeSourcePattern.test(file) && !excludedPathPattern.test(file);
}

function isZodSpecifier(specifier: string): boolean {
  return specifier === "zod" || specifier.startsWith("zod/");
}

const noZod = defineRule({
  create(context) {
    if (!isCheckedFile(workspacePath(path.resolve(context.filename), context.cwd, workspacePattern))) {
      return {};
    }

    const sourceText = context.sourceCode.text;

    if (!sourceText.includes("zod") && !sourceText.includes("\\")) {
      return {};
    }

    const checkSource = (node: ESTree.Node | null | undefined) => {
      const specifier = staticStringValue(node);

      if (specifier !== null && isZodSpecifier(specifier) && node !== null && node !== undefined) {
        context.report({
          data: { specifier },
          messageId: "zodImport",
          node,
        });
      }
    };

    return importVisitors(checkSource, sourceText);
  },
  meta: {
    docs: {
      description: "Disallow importing zod in apps, packages, and tools.",
    },
    messages: {
      zodImport:
        "Import of `{{specifier}}` is not allowed. Schemas use Effect Schema (`effect/Schema`). Fix: replace this zod import with `effect/Schema`.",
    },
    type: "problem",
  },
});

function unwrapGrouping(
  node: ESTree.Expression,
  unwrapUnknownAssertion: boolean,
): ESTree.Expression {
  if (
    node.type === "ParenthesizedExpression" ||
    node.type === "ChainExpression" ||
    node.type === "TSNonNullExpression"
  ) {
    return unwrapGrouping(node.expression, unwrapUnknownAssertion);
  }

  if (node.type === "TSSatisfiesExpression" && isUnknownTypeNode(node.typeAnnotation)) {
    return unwrapGrouping(node.expression, unwrapUnknownAssertion);
  }

  if (
    unwrapUnknownAssertion &&
    (node.type === "TSAsExpression" || node.type === "TSTypeAssertion") &&
    isUnknownTypeNode(node.typeAnnotation)
  ) {
    return unwrapGrouping(node.expression, unwrapUnknownAssertion);
  }

  return node;
}

function isUnshadowedGlobal(scope: ReturnType<Context["sourceCode"]["getScope"]>, name: string): boolean {
  const variable = findVariable(scope, name);

  return variable === null || variable.defs.length === 0;
}

function isGlobalJsonObject(
  expression: ESTree.Expression,
  context: Context,
  visited: ReadonlySet<Variable> = new Set(),
): boolean {
  const expr = unwrapExpression(expression);

  if (expr.type === "Identifier") {
    const scope = context.sourceCode.getScope(expr);

    if (expr.name === "JSON" && isUnshadowedGlobal(scope, "JSON")) {
      return true;
    }

    const variable = findVariable(scope, expr.name);

    if (variable === null || visited.has(variable) || !isStableVariable(variable)) {
      return false;
    }

    const [definition] = variable.defs;

    if (
      definition?.type !== "Variable" ||
      definition.node.type !== "VariableDeclarator" ||
      definition.node.init === null
    ) {
      return false;
    }

    const nextVisited = new Set(visited);
    nextVisited.add(variable);

    if (definition.node.id.type === "Identifier") {
      return isGlobalJsonObject(definition.node.init, context, nextVisited);
    }

    if (definition.node.id.type === "ObjectPattern") {
      const matched = definition.node.id.properties.some(
        (prop) =>
          prop.type === "Property" &&
          prop.value.type === "Identifier" &&
          prop.value.name === expr.name &&
          bindingPropertyKeyName(prop) === "JSON",
      );

      if (!matched) {
        return false;
      }

      const root = unwrapExpression(definition.node.init);

      return (
        root.type === "Identifier" &&
        globalRoots.has(root.name) &&
        isUnshadowedGlobal(context.sourceCode.getScope(root), root.name)
      );
    }

    return false;
  }

  if (expr.type === "MemberExpression" && propertyName(expr) === "JSON") {
    const root = unwrapExpression(expr.object);

    return (
      root.type === "Identifier" &&
      globalRoots.has(root.name) &&
      isUnshadowedGlobal(context.sourceCode.getScope(root), root.name)
    );
  }

  return false;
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

function isJsonParseFunction(
  expression: ESTree.Expression,
  context: Context,
  visited: ReadonlySet<Variable> = new Set(),
): boolean {
  const expr = unwrapExpression(expression);

  if (expr.type === "MemberExpression") {
    return propertyName(expr) === "parse" && isGlobalJsonObject(expr.object, context);
  }

  if (expr.type === "Identifier") {
    const variable = findVariable(context.sourceCode.getScope(expr), expr.name);

    if (variable === null || visited.has(variable) || !isStableVariable(variable)) {
      return false;
    }

    const [definition] = variable.defs;

    if (
      definition?.type !== "Variable" ||
      definition.node.type !== "VariableDeclarator" ||
      definition.node.init === null
    ) {
      return false;
    }

    const nextVisited = new Set(visited);
    nextVisited.add(variable);

    if (definition.node.id.type === "Identifier") {
      return isJsonParseFunction(definition.node.init, context, nextVisited);
    }

    if (definition.node.id.type === "ObjectPattern") {
      const matched = definition.node.id.properties.some(
        (prop) =>
          prop.type === "Property" &&
          prop.value.type === "Identifier" &&
          prop.value.name === expr.name &&
          bindingPropertyKeyName(prop) === "parse",
      );

      return matched && isGlobalJsonObject(definition.node.init, context);
    }
  }

  return false;
}

function isUntypedJsonParseBinding(
  variable: Variable,
  context: Context,
  unwrapUnknownAssertion: boolean,
  visited: ReadonlySet<Variable>,
  includeContainers: boolean,
): boolean {
  const annotated = variableTypeAnnotation(variable);

  if (annotated !== null) {
    return false;
  }

  const nextVisited = new Set(visited);
  nextVisited.add(variable);

  const [definition] = variable.defs;

  if (
    definition?.type === "Variable" &&
    definition.node.type === "VariableDeclarator" &&
    definition.node.id.type === "Identifier" &&
    definition.node.init !== null &&
    isJsonParseCall(
      definition.node.init,
      context,
      unwrapUnknownAssertion,
      nextVisited,
      includeContainers,
    )
  ) {
    return true;
  }

  for (const reference of variable.references) {
    if (
      reference.isWrite() &&
      reference.writeExpr !== null &&
      reference.writeExpr !== undefined &&
      isJsonParseCall(
        reference.writeExpr,
        context,
        unwrapUnknownAssertion,
        nextVisited,
        includeContainers,
      )
    ) {
      return true;
    }
  }

  return false;
}

function isJsonParseCall(
  expression: ESTree.Expression,
  context: Context,
  unwrapUnknownAssertion = false,
  visited: ReadonlySet<Variable> = new Set(),
  includeContainers = false,
): boolean {
  const expr = unwrapGrouping(expression, unwrapUnknownAssertion);

  if (expr.type === "AwaitExpression") {
    return isJsonParseCall(expr.argument, context, unwrapUnknownAssertion, visited, includeContainers);
  }

  if (expr.type === "ConditionalExpression") {
    return (
      isJsonParseCall(expr.consequent, context, unwrapUnknownAssertion, visited, includeContainers) ||
      isJsonParseCall(expr.alternate, context, unwrapUnknownAssertion, visited, includeContainers)
    );
  }

  if (expr.type === "LogicalExpression") {
    return (
      isJsonParseCall(expr.left, context, unwrapUnknownAssertion, visited, includeContainers) ||
      isJsonParseCall(expr.right, context, unwrapUnknownAssertion, visited, includeContainers)
    );
  }

  if (expr.type === "MemberExpression" && expr.object.type !== "Super") {
    return isJsonParseCall(
      expr.object,
      context,
      unwrapUnknownAssertion,
      visited,
      includeContainers,
    );
  }

  if (expr.type === "Identifier") {
    const variable = findVariable(context.sourceCode.getScope(expr), expr.name);

    if (variable === null || visited.has(variable)) {
      return false;
    }

    return isUntypedJsonParseBinding(
      variable,
      context,
      unwrapUnknownAssertion,
      visited,
      includeContainers,
    );
  }

  if (includeContainers && expr.type === "ObjectExpression") {
    return expr.properties.some((prop) => {
      if (prop.type === "SpreadElement") {
        return isJsonParseCall(prop.argument, context, unwrapUnknownAssertion, visited, true);
      }

      if (prop.type === "Property" && prop.value.type !== "TSEmptyBodyFunctionExpression") {
        return isJsonParseCall(prop.value, context, unwrapUnknownAssertion, visited, true);
      }

      return false;
    });
  }

  if (includeContainers && expr.type === "ArrayExpression") {
    return expr.elements.some((element) => {
      if (element === null) {
        return false;
      }

      const target = element.type === "SpreadElement" ? element.argument : element;

      return isJsonParseCall(target, context, unwrapUnknownAssertion, visited, true);
    });
  }

  if (expr.type !== "CallExpression") {
    return false;
  }

  if (includeContainers && isOptionSomeCallee(expr.callee)) {
    return expr.arguments.some(
      (arg) =>
        arg.type !== "SpreadElement" &&
        isJsonParseCall(arg, context, unwrapUnknownAssertion, visited, true),
    );
  }

  if (isJsonParseFunction(expr.callee, context)) {
    return true;
  }

  const callee = unwrapGrouping(expr.callee, unwrapUnknownAssertion);

  if (callee.type === "MemberExpression" && callee.object.type !== "Super") {
    return isJsonParseCall(
      callee.object,
      context,
      unwrapUnknownAssertion,
      visited,
      includeContainers,
    );
  }

  return false;
}

function isUnknownTypeNode(typeNode: ESTree.TSType): boolean {
  if (typeNode.type === "TSParenthesizedType") {
    return isUnknownTypeNode(typeNode.typeAnnotation);
  }

  return typeNode.type === "TSUnknownKeyword";
}

function isPromiseOfUnknownTypeNode(typeNode: ESTree.TSType): boolean {
  if (typeNode.type === "TSParenthesizedType") {
    return isPromiseOfUnknownTypeNode(typeNode.typeAnnotation);
  }

  if (
    typeNode.type === "TSTypeReference" &&
    typeNode.typeName.type === "Identifier" &&
    typeNode.typeName.name === "Promise"
  ) {
    const params = typeNode.typeArguments?.params;

    return params !== undefined && params.length === 1 && params[0] !== undefined && isUnknownTypeNode(params[0]);
  }

  return false;
}

function enclosingFunction(
  node: ESTree.Node,
): ESTree.Function | ESTree.ArrowFunctionExpression | null {
  for (let current = node.parent; current !== null && current !== undefined; current = current.parent) {
    if (
      current.type === "FunctionDeclaration" ||
      current.type === "FunctionExpression" ||
      current.type === "ArrowFunctionExpression"
    ) {
      return current;
    }
  }

  return null;
}

function hasDisallowedReturnType(
  fn: ESTree.Function | ESTree.ArrowFunctionExpression,
): boolean {
  const annotation = fn.returnType?.typeAnnotation;

  if (annotation === undefined) {
    return false;
  }

  if (isUnknownTypeNode(annotation)) {
    return false;
  }

  if (fn.async && isPromiseOfUnknownTypeNode(annotation)) {
    return false;
  }

  return true;
}

const assignmentOperators = new Set(["=", "??=", "||=", "&&="]);

function variableTypeAnnotation(variable: Variable): ESTree.TSType | null {
  const [definition] = variable.defs;

  if (
    definition?.type === "Variable" &&
    definition.node.type === "VariableDeclarator" &&
    definition.node.id.type === "Identifier"
  ) {
    return definition.node.id.typeAnnotation?.typeAnnotation ?? null;
  }

  if (definition?.type === "Parameter") {
    return definition.name.typeAnnotation?.typeAnnotation ?? null;
  }

  return null;
}

function isAssignmentTargetAllUnknown(
  target: ESTree.Node,
  context: Context,
): boolean {
  if (target.type === "Identifier") {
    const variable = findVariable(context.sourceCode.getScope(target), target.name);

    if (variable === null) {
      return false;
    }

    const annotated = variableTypeAnnotation(variable);

    return annotated !== null && isUnknownTypeNode(annotated);
  }

  if (target.type === "AssignmentPattern") {
    return isAssignmentTargetAllUnknown(target.left, context);
  }

  if (target.type === "RestElement") {
    return isAssignmentTargetAllUnknown(target.argument, context);
  }

  if (target.type === "ObjectPattern") {
    if (target.properties.length === 0) {
      return false;
    }

    return target.properties.every((prop) =>
      prop.type === "Property"
        ? isAssignmentTargetAllUnknown(prop.value, context)
        : isAssignmentTargetAllUnknown(prop.argument, context),
    );
  }

  if (target.type === "ArrayPattern") {
    const elements = target.elements.filter((element) => element !== null);

    if (elements.length === 0) {
      return false;
    }

    return elements.every((element) => isAssignmentTargetAllUnknown(element, context));
  }

  return false;
}

function isInsideAssignmentExpressionLeft(node: ESTree.AssignmentPattern): boolean {
  let current: ESTree.Node = node;

  while (current.parent !== null && current.parent !== undefined) {
    const parent: ESTree.Node = current.parent;

    if (parent.type === "AssignmentExpression") {
      return parent.left === current;
    }

    if (
      parent.type === "Property" ||
      parent.type === "ObjectPattern" ||
      parent.type === "ArrayPattern" ||
      parent.type === "RestElement" ||
      parent.type === "AssignmentPattern"
    ) {
      current = parent;
      continue;
    }

    return false;
  }

  return false;
}

const importedDecoderNamePattern = /^(?:decode|parse)(?:[A-Z]|$)/u;

function isSchemaJsonTypeNode(typeNode: ESTree.TSType): boolean {
  if (typeNode.type === "TSParenthesizedType") {
    return isSchemaJsonTypeNode(typeNode.typeAnnotation);
  }

  return (
    typeNode.type === "TSTypeReference" &&
    typeNode.typeName.type === "TSQualifiedName" &&
    typeNode.typeName.left.type === "Identifier" &&
    typeNode.typeName.left.name === "Schema" &&
    typeNode.typeName.right.type === "Identifier" &&
    typeNode.typeName.right.name === "Json"
  );
}

function isSafeJsonParamType(typeNode: ESTree.TSType): boolean {
  return isUnknownTypeNode(typeNode) || isSchemaJsonTypeNode(typeNode);
}

function isOptionSomeCallee(expression: ESTree.Expression): boolean {
  const expr = unwrapExpression(expression);

  if (expr.type !== "MemberExpression" || propertyName(expr) !== "some") {
    return false;
  }

  const owner = unwrapExpression(expr.object);

  return owner.type === "Identifier" && owner.name === "Option";
}

function isSchemaDecoderFactory(expression: ESTree.Expression): boolean {
  const expr = unwrapExpression(expression);

  if (expr.type === "MemberExpression") {
    const name = propertyName(expr);

    return name !== null && name.startsWith("decodeUnknown");
  }

  if (expr.type === "Identifier") {
    return expr.name.startsWith("decodeUnknown");
  }

  return false;
}

function isAllowlistedDecoderCallee(
  expression: ESTree.Expression,
  context: Context,
  visited: ReadonlySet<Variable> = new Set(),
): boolean {
  const expr = unwrapExpression(expression);

  if (expr.type === "CallExpression") {
    return isSchemaDecoderFactory(expr.callee);
  }

  if (expr.type === "MemberExpression") {
    const name = propertyName(expr);

    return name !== null && (name.startsWith("decodeUnknown") || name === "parse");
  }

  if (expr.type === "Identifier") {
    const variable = findVariable(context.sourceCode.getScope(expr), expr.name);

    if (variable === null) {
      return expr.name.startsWith("decodeUnknown");
    }

    if (visited.has(variable)) {
      return false;
    }

    const [definition] = variable.defs;

    if (definition === undefined) {
      return expr.name.startsWith("decodeUnknown");
    }

    if (definition.type === "ImportBinding") {
      return importedDecoderNamePattern.test(expr.name);
    }

    if (
      definition.type === "Variable" &&
      definition.node.type === "VariableDeclarator" &&
      definition.node.init !== null
    ) {
      const init = unwrapExpression(definition.node.init);

      if (init.type === "FunctionExpression" || init.type === "ArrowFunctionExpression") {
        return false;
      }

      const nextVisited = new Set(visited);
      nextVisited.add(variable);

      return isAllowlistedDecoderCallee(init, context, nextVisited);
    }
  }

  return false;
}

function isVoidTypeNode(typeNode: ESTree.TSType): boolean {
  if (typeNode.type === "TSParenthesizedType") {
    return isVoidTypeNode(typeNode.typeAnnotation);
  }

  return typeNode.type === "TSVoidKeyword";
}

function enclosingClassBody(node: ESTree.Node): ESTree.ClassBody | null {
  for (let current = node.parent; current !== null && current !== undefined; current = current.parent) {
    if (current.type === "ClassBody") {
      return current;
    }
  }

  return null;
}

function resolveLocalFunctionNode(
  callee: ESTree.Expression,
  context: Context,
): ESTree.Function | ESTree.ArrowFunctionExpression | null {
  const expr = unwrapExpression(callee);

  if (expr.type === "FunctionExpression" || expr.type === "ArrowFunctionExpression") {
    return expr;
  }

  if (expr.type === "Identifier") {
    const variable = findVariable(context.sourceCode.getScope(expr), expr.name);
    const [definition] = variable?.defs ?? [];

    if (definition?.type === "FunctionName" && definition.node.type === "FunctionDeclaration") {
      return definition.node;
    }

    if (
      definition?.type === "Variable" &&
      definition.node.type === "VariableDeclarator" &&
      definition.node.init !== null
    ) {
      const init = unwrapExpression(definition.node.init);

      if (init.type === "FunctionExpression" || init.type === "ArrowFunctionExpression") {
        return init;
      }
    }

    return null;
  }

  if (expr.type === "MemberExpression" && unwrapExpression(expr.object).type === "ThisExpression") {
    const methodName = propertyName(expr);
    const classBody = methodName === null ? null : enclosingClassBody(expr);

    if (classBody === null) {
      return null;
    }

    for (const member of classBody.body) {
      if (
        member.type === "MethodDefinition" &&
        member.value.type === "FunctionExpression" &&
        !member.computed &&
        member.key.type === "Identifier" &&
        member.key.name === methodName
      ) {
        return member.value;
      }
    }
  }

  return null;
}

function typeReferencesIdentifier(typeNode: ESTree.TSType, name: string): boolean {
  if (typeNode.type === "TSParenthesizedType") {
    return typeReferencesIdentifier(typeNode.typeAnnotation, name);
  }

  return (
    typeNode.type === "TSTypeReference" &&
    typeNode.typeName.type === "Identifier" &&
    typeNode.typeName.name === name &&
    (typeNode.typeArguments === undefined || typeNode.typeArguments === null)
  );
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

function resolveFunctionTypeParamAt(
  callee: ESTree.Expression,
  argIndex: number,
  context: Context,
): ESTree.TSType | null {
  const expr = unwrapExpression(callee);

  if (expr.type !== "Identifier") {
    return null;
  }

  const variable = findVariable(context.sourceCode.getScope(expr), expr.name);

  if (variable === null) {
    return null;
  }

  let typeNode = variableTypeAnnotation(variable);

  while (typeNode?.type === "TSParenthesizedType") {
    typeNode = typeNode.typeAnnotation;
  }

  if (typeNode?.type !== "TSFunctionType") {
    return null;
  }

  const param = typeNode.params[argIndex];

  return param === undefined ? null : parameterTypeAnnotation(param);
}

function acceptsOpaqueArgAt(
  callee: ESTree.Expression,
  argIndex: number,
  context: Context,
): boolean {
  const fnTypeParam = resolveFunctionTypeParamAt(callee, argIndex, context);

  if (fnTypeParam !== null) {
    return isSafeJsonParamType(fnTypeParam);
  }

  const fn = resolveLocalFunctionNode(callee, context);

  if (fn === null) {
    return false;
  }

  const param = fn.params[argIndex];

  if (param === undefined) {
    return false;
  }

  const paramType = parameterTypeAnnotation(param);

  if (paramType === null) {
    return false;
  }

  if (isSafeJsonParamType(paramType)) {
    return true;
  }

  const returnAnnotation = fn.returnType?.typeAnnotation;

  if (returnAnnotation === undefined || returnAnnotation === null || !isVoidTypeNode(returnAnnotation)) {
    return false;
  }

  const typeParams = fn.typeParameters?.params ?? [];

  for (const typeParam of typeParams) {
    if (
      (typeParam.constraint === undefined || typeParam.constraint === null) &&
      typeReferencesIdentifier(paramType, typeParam.name.name)
    ) {
      const usedElsewhere = fn.params.some((other, index) => {
        if (index === argIndex) {
          return false;
        }

        const otherType = parameterTypeAnnotation(other);

        return otherType !== null && typeReferencesIdentifier(otherType, typeParam.name.name);
      });

      if (!usedElsewhere) {
        return true;
      }
    }
  }

  return false;
}

const noUntypedJsonParse = defineRule({
  createOnce(context) {
    const checkAssertion = (
      node: ESTree.TSAsExpression | ESTree.TSTypeAssertion | ESTree.TSSatisfiesExpression,
    ) => {
      if (
        !isUnknownTypeNode(node.typeAnnotation) &&
        isJsonParseCall(node.expression, context, true, new Set(), true)
      ) {
        context.report({
          messageId: "typeAssertion",
          node,
        });
      }
    };

    const checkClassField = (node: ESTree.PropertyDefinition | ESTree.AccessorProperty) => {
      if (node.value === null) {
        return;
      }

      const annotation = node.typeAnnotation?.typeAnnotation;

      if (annotation !== undefined && isUnknownTypeNode(annotation)) {
        return;
      }

      if (isJsonParseCall(node.value, context, false, new Set(), true)) {
        context.report({
          messageId: "typedVariable",
          node,
        });
      }
    };

    return {
      before() {
        if (!isRuntimeCheckedFile(context.filename, context.cwd)) {
          return false;
        }

        const sourceText = context.sourceCode.text;

        if (!sourceText.includes("parse") && !sourceText.includes("\\")) {
          return false;
        }
      },
      AccessorProperty: checkClassField,
      ArrowFunctionExpression(node) {
        if (
          node.body.type !== "BlockStatement" &&
          hasDisallowedReturnType(node) &&
          isJsonParseCall(node.body, context, false, new Set(), true)
        ) {
          context.report({
            messageId: "typedReturn",
            node,
          });
        }
      },
      AssignmentExpression(node) {
        if (!assignmentOperators.has(node.operator)) {
          return;
        }

        if (node.left.type === "MemberExpression") {
          if (isJsonParseCall(node.right, context, false, new Set(), true)) {
            context.report({
              messageId: "typedVariable",
              node,
            });
          }

          return;
        }

        if (node.left.type === "ObjectPattern" || node.left.type === "ArrayPattern") {
          if (
            !isAssignmentTargetAllUnknown(node.left, context) &&
            isJsonParseCall(node.right, context, false, new Set(), true)
          ) {
            context.report({
              messageId: "typedVariable",
              node,
            });
          }

          return;
        }

        if (node.left.type !== "Identifier") {
          return;
        }

        const variable = findVariable(context.sourceCode.getScope(node.left), node.left.name);

        if (variable === null) {
          return;
        }

        const annotated = variableTypeAnnotation(variable);

        if (annotated !== null && isUnknownTypeNode(annotated)) {
          return;
        }

        if (isJsonParseCall(node.right, context, false, new Set(), true)) {
          context.report({
            messageId: "typedVariable",
            node,
          });
        }
      },
      AssignmentPattern(node) {
        if (isInsideAssignmentExpressionLeft(node)) {
          if (isAssignmentTargetAllUnknown(node.left, context)) {
            return;
          }
        } else {
          const annotation =
            "typeAnnotation" in node.left ? node.left.typeAnnotation?.typeAnnotation : undefined;

          if (annotation !== undefined && isUnknownTypeNode(annotation)) {
            return;
          }
        }

        if (isJsonParseCall(node.right, context, false, new Set(), true)) {
          context.report({
            messageId: "typedVariable",
            node,
          });
        }
      },
      CallExpression(node) {
        if (isAllowlistedDecoderCallee(node.callee, context)) {
          return;
        }

        const allowContainerArg = isOptionSomeCallee(node.callee);
        let sawSpread = false;

        for (let index = 0; index < node.arguments.length; index += 1) {
          const arg = node.arguments[index];

          if (arg === undefined) {
            continue;
          }

          if (arg.type === "SpreadElement") {
            sawSpread = true;

            if (isJsonParseCall(arg.argument, context, false, new Set(), true)) {
              context.report({
                messageId: "untypedCallArg",
                node: arg,
              });
            }

            continue;
          }

          if (!sawSpread && acceptsOpaqueArgAt(node.callee, index, context)) {
            continue;
          }

          const hasUntypedParse = isJsonParseCall(
            arg,
            context,
            false,
            new Set(),
            !allowContainerArg,
          );

          if (!hasUntypedParse) {
            continue;
          }

          context.report({
            messageId: "untypedCallArg",
            node: arg,
          });
        }
      },
      NewExpression(node) {
        for (const arg of node.arguments) {
          const target = arg.type === "SpreadElement" ? arg.argument : arg;

          if (isJsonParseCall(target, context, false, new Set(), true)) {
            context.report({
              messageId: "untypedCallArg",
              node: arg,
            });
          }
        }
      },
      PropertyDefinition: checkClassField,
      ReturnStatement(node) {
        if (node.argument === null) {
          return;
        }

        const fn = enclosingFunction(node);

        if (
          fn !== null &&
          hasDisallowedReturnType(fn) &&
          isJsonParseCall(node.argument, context, false, new Set(), true)
        ) {
          context.report({
            messageId: "typedReturn",
            node,
          });
        }
      },
      TSAsExpression: checkAssertion,
      TSSatisfiesExpression: checkAssertion,
      TSTypeAssertion: checkAssertion,
      VariableDeclarator(node) {
        if (node.init === null) {
          return;
        }

        const annotation =
          "typeAnnotation" in node.id ? node.id.typeAnnotation?.typeAnnotation : undefined;

        if (annotation !== undefined && isUnknownTypeNode(annotation)) {
          return;
        }

        if (isJsonParseCall(node.init, context, false, new Set(), true)) {
          context.report({
            messageId: "typedVariable",
            node,
          });
        }
      },
    };
  },
  meta: {
    docs: {
      description:
        "Disallow untyped JSON.parse type escapes (non-unknown type assertions, untyped/typed variable assignments, unvalidated call arguments, and typed direct returns); validate parsed JSON with Effect Schema.",
    },
    messages: {
      typeAssertion:
        "Do not assert the result of JSON.parse(...) to a concrete type. Decode through Effect Schema (`Schema.decodeUnknown*` or `Schema.fromJsonString`) or narrow from `unknown`.",
      typedReturn:
        "Do not return JSON.parse(...) directly from a function with a non-`unknown` return type. Decode through Effect Schema (`Schema.decodeUnknown*` or `Schema.fromJsonString`) first.",
      typedVariable:
        "Do not assign JSON.parse(...) without an explicit `unknown` type annotation. Type it as `unknown`, cast `as unknown`, or decode through Effect Schema (`Schema.decodeUnknown*` or `Schema.fromJsonString`).",
      untypedCallArg:
        "Do not pass untyped JSON.parse(...) directly to a non-decoder function. Type it as `unknown` or decode through Effect Schema (`Schema.decodeUnknown*` or `Schema.fromJsonString`) first.",
    },
    type: "problem",
  },
});

export default definePlugin({
  meta: { name: "tiger-schema" },
  rules: {
    "no-untyped-json-parse": noUntypedJsonParse,
    "no-zod": noZod,
  },
});
