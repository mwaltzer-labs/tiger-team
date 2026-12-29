import { definePlugin, defineRule } from "@oxlint/plugins";
import type { Context, ESTree } from "@oxlint/plugins";
import { Predicate } from "effect";

import {
  constInitOf,
  findVariable,
  importSpecifierName,
  propertyName,
  staticStringValue,
  unwrapExpression,
} from "./rule-helpers.ts";

const TEST_FILE_PATTERN = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;

const ASSERT_MODULES = new Set(["node:assert", "node:assert/strict", "assert", "assert/strict"]);

const EXIT_INSPECTION_METHODS = new Set([
  "findErrorOption",
  "findError",
  "causeOption",
  "match",
  "matchEffect",
]);

const TEST_RUNNER_NAMES = new Set(["test", "it"]);

const ASSERT_COMPARE_METHODS = new Set([
  "equal",
  "strictEqual",
  "notEqual",
  "notStrictEqual",
  "deepEqual",
  "deepStrictEqual",
  "notDeepEqual",
  "notDeepStrictEqual",
]);

const EXPECT_COMPARE_MATCHERS = new Set(["toBe", "toEqual", "toStrictEqual"]);

function staticMemberKey(node: ESTree.MemberExpression): string | null {
  const named = propertyName(node);

  if (named !== null) {
    return named;
  }

  if (node.computed) {
    const prop = unwrapExpression(node.property);

    if (prop.type === "Literal" && Predicate.isNumber(prop.value)) {
      return String(prop.value);
    }
  }

  return null;
}

function hasClassGetter(
  classNode: ESTree.Class,
  propName: string,
  requireStatic: boolean,
  context: Context,
  visited: Set<ESTree.Node>,
): boolean {
  if (visited.has(classNode)) {
    return false;
  }

  visited.add(classNode);

  const ownMatch = classNode.body.body.some((member) => {
    if (member.type !== "MethodDefinition" || member.kind !== "get") {
      return false;
    }

    if (Boolean(member.static) !== requireStatic) {
      return false;
    }

    if (!member.computed && member.key.type === "Identifier") {
      return member.key.name === propName;
    }

    return staticStringValue(member.key) === propName;
  });

  if (ownMatch) {
    return true;
  }

  if (classNode.superClass !== null && classNode.superClass !== undefined) {
    const superNode = resolveClassNode(classNode.superClass, context);

    if (superNode !== null) {
      return hasClassGetter(superNode, propName, requireStatic, context, visited);
    }
  }

  return false;
}

function resolveClassNode(
  expr: ESTree.Expression,
  context: Context,
): ESTree.Class | null {
  const target = unwrapExpression(expr);

  if (target.type === "ClassExpression") {
    return target;
  }

  if (target.type !== "Identifier") {
    return null;
  }

  const variable = findVariable(context.sourceCode.getScope(target), target.name);
  const definition = variable?.defs[0];

  if (definition?.type === "ClassName" && definition.node.type === "ClassDeclaration") {
    return definition.node;
  }

  if (
    definition?.type === "Variable" &&
    definition.node.type === "VariableDeclarator" &&
    definition.node.init !== null
  ) {
    const init = unwrapExpression(definition.node.init);

    return init.type === "ClassExpression" ? init : null;
  }

  return null;
}

function isLocalGetterAccess(
  node: ESTree.MemberExpression,
  propName: string,
  context: Context,
): boolean {
  const obj = unwrapExpression(node.object);

  if (obj.type !== "Identifier") {
    return false;
  }

  const variable = findVariable(context.sourceCode.getScope(obj), obj.name);

  if (variable === null) {
    return false;
  }

  const definition = variable.defs[0];

  if (definition?.type === "ClassName" && definition.node.type === "ClassDeclaration") {
    return hasClassGetter(definition.node, propName, true, context, new Set());
  }

  const init =
    constInitOf(variable) ??
    (definition?.type === "Variable" && definition.node.type === "VariableDeclarator"
      ? definition.node.init
      : null);

  if (init === null) {
    return false;
  }

  const target = unwrapExpression(init);

  if (target.type === "ObjectExpression") {
    return target.properties.some((prop) => {
      if (prop.type !== "Property" || prop.kind !== "get") {
        return false;
      }

      if (!prop.computed && prop.key.type === "Identifier") {
        return prop.key.name === propName;
      }

      return staticStringValue(prop.key) === propName;
    });
  }

  if (target.type === "ClassExpression") {
    return hasClassGetter(target, propName, true, context, new Set());
  }

  if (target.type === "NewExpression") {
    const classNode = resolveClassNode(target.callee, context);

    return classNode !== null && hasClassGetter(classNode, propName, false, context, new Set());
  }

  return false;
}

function pureExpressionKey(node: ESTree.Expression, context: Context): string | null {
  const expr = unwrapExpression(node);

  if (expr.type === "Identifier") {
    return expr.name === "undefined" ? "lit:undefined" : `id:${expr.name}`;
  }

  if (expr.type === "Literal") {
    if (expr.value === null) {
      return "lit:null";
    }

    if (Predicate.isString(expr.value)) {
      return `lit:str:${JSON.stringify(expr.value)}`;
    }

    if (Predicate.isNumber(expr.value)) {
      return `lit:num:${Object.is(expr.value, -0) ? "-0" : String(expr.value)}`;
    }

    if (Predicate.isBoolean(expr.value)) {
      return `lit:bool:${String(expr.value)}`;
    }

    if (Predicate.isBigInt(expr.value)) {
      return `lit:bigint:${String(expr.value)}`;
    }

    return null;
  }

  if (expr.type === "TemplateLiteral") {
    const text = staticStringValue(expr);

    return text === null ? null : `lit:str:${JSON.stringify(text)}`;
  }

  if (expr.type === "MemberExpression" && expr.object.type !== "Super") {
    const propKey = staticMemberKey(expr);

    if (propKey === null || isLocalGetterAccess(expr, propKey, context)) {
      return null;
    }

    const objectKey = pureExpressionKey(expr.object, context);

    if (objectKey === null || objectKey.startsWith("lit:")) {
      return null;
    }

    const accessor = expr.optional ? "?." : ".";

    return `${objectKey}${accessor}${JSON.stringify(propKey)}`;
  }

  return null;
}

function samePureExpression(
  left: ESTree.Expression,
  right: ESTree.Expression,
  context: Context,
): boolean {
  const lhsKey = pureExpressionKey(left, context);

  return lhsKey !== null && lhsKey === pureExpressionKey(right, context);
}

function isConstantTruthyLiteral(node: ESTree.Expression): boolean {
  const expr = unwrapExpression(node);

  if (expr.type === "Literal") {
    if (Predicate.isBoolean(expr.value)) {
      return expr.value;
    }

    if (Predicate.isNumber(expr.value)) {
      return expr.value !== 0 && !Number.isNaN(expr.value);
    }

    if (Predicate.isString(expr.value)) {
      return expr.value.length > 0;
    }

    if (Predicate.isBigInt(expr.value)) {
      return expr.value !== 0n;
    }

    return false;
  }

  if (expr.type === "TemplateLiteral") {
    const text = staticStringValue(expr);

    return text !== null && text.length > 0;
  }

  return false;
}

function assertTruthyMethodName(callee: ESTree.Expression, context: Context): string | null {
  const expr = unwrapExpression(callee);

  if (expr.type === "MemberExpression") {
    const method = propertyName(expr);

    if (method === "ok" && isAssertReceiver(expr.object, context)) {
      return "assert.ok";
    }

    return null;
  }

  if (expr.type === "Identifier") {
    const variable = findVariable(context.sourceCode.getScope(expr), expr.name);
    const definition = variable?.defs[0];

    if (
      definition?.type === "ImportBinding" &&
      definition.node.parent?.type === "ImportDeclaration" &&
      ASSERT_MODULES.has(definition.node.parent.source.value)
    ) {
      if (definition.node.type === "ImportDefaultSpecifier") {
        return "assert";
      }

      if (definition.node.type === "ImportSpecifier" && importSpecifierName(definition.node.imported) === "ok") {
        return "ok";
      }
    }
  }

  return null;
}

function tautologicalAssertionHit(node: ESTree.CallExpression, context: Context): string | null {
  const assertMethod = assertTruthyMethodName(node.callee, context);

  if (assertMethod !== null && node.arguments.length >= 1) {
    const first = node.arguments[0];

    if (first !== undefined && first.type !== "SpreadElement" && isConstantTruthyLiteral(first)) {
      return assertMethod;
    }

    return null;
  }

  const callee = unwrapExpression(node.callee);

  if (callee.type !== "MemberExpression" || propertyName(callee) !== "toBeTruthy") {
    return null;
  }

  const receiver = unwrapExpression(callee.object);

  if (
    receiver.type === "CallExpression" &&
    receiver.arguments.length >= 1 &&
    receiver.callee.type === "Identifier" &&
    receiver.callee.name === "expect"
  ) {
    const actualArg = receiver.arguments[0];

    if (actualArg !== undefined && actualArg.type !== "SpreadElement" && isConstantTruthyLiteral(actualArg)) {
      return "expect(...).toBeTruthy";
    }
  }

  return null;
}

function assertCompareMethodName(callee: ESTree.Expression, context: Context): string | null {
  const expr = unwrapExpression(callee);

  if (expr.type === "MemberExpression") {
    const method = propertyName(expr);

    if (method !== null && ASSERT_COMPARE_METHODS.has(method) && isAssertReceiver(expr.object, context)) {
      return `assert.${method}`;
    }

    return null;
  }

  if (expr.type === "Identifier") {
    const variable = findVariable(context.sourceCode.getScope(expr), expr.name);
    const definition = variable?.defs[0];

    if (
      definition?.type === "ImportBinding" &&
      definition.node.type === "ImportSpecifier" &&
      definition.node.parent?.type === "ImportDeclaration" &&
      ASSERT_MODULES.has(definition.node.parent.source.value)
    ) {
      const imported = importSpecifierName(definition.node.imported);

      return ASSERT_COMPARE_METHODS.has(imported) ? imported : null;
    }
  }

  return null;
}

interface SelfCompareHit {
  readonly assertion: string;
  readonly expr: ESTree.Expression;
}

function selfCompareAssertionHit(node: ESTree.CallExpression, context: Context): SelfCompareHit | null {
  const assertMethod = assertCompareMethodName(node.callee, context);

  if (assertMethod !== null && node.arguments.length >= 2) {
    const first = node.arguments[0];
    const second = node.arguments[1];

    if (
      first !== undefined &&
      first.type !== "SpreadElement" &&
      second !== undefined &&
      second.type !== "SpreadElement" &&
      samePureExpression(first, second, context)
    ) {
      return { assertion: assertMethod, expr: unwrapExpression(first) };
    }

    return null;
  }

  const callee = unwrapExpression(node.callee);

  if (callee.type !== "MemberExpression") {
    return null;
  }

  const matcher = propertyName(callee);

  if (matcher === null || !EXPECT_COMPARE_MATCHERS.has(matcher) || node.arguments.length < 1) {
    return null;
  }

  const expectedArg = node.arguments[0];

  if (expectedArg === undefined || expectedArg.type === "SpreadElement") {
    return null;
  }

  let receiver = unwrapExpression(callee.object);
  let negated = false;

  if (receiver.type === "MemberExpression" && propertyName(receiver) === "not") {
    negated = true;
    receiver = unwrapExpression(receiver.object);
  }

  if (
    receiver.type !== "CallExpression" ||
    receiver.arguments.length < 1 ||
    receiver.callee.type !== "Identifier" ||
    receiver.callee.name !== "expect"
  ) {
    return null;
  }

  const actualArg = receiver.arguments[0];

  if (actualArg === undefined || actualArg.type === "SpreadElement") {
    return null;
  }

  if (samePureExpression(actualArg, expectedArg, context)) {
    return {
      assertion: negated ? `expect(...).not.${matcher}` : `expect(...).${matcher}`,
      expr: unwrapExpression(actualArg),
    };
  }

  return null;
}

function isExitModuleReference(node: ESTree.Expression, context: Context): boolean {
  const expr = unwrapExpression(node);

  if (expr.type === "Identifier") {
    const variable = findVariable(context.sourceCode.getScope(expr), expr.name);
    const definition = variable?.defs[0];

    if (definition?.type !== "ImportBinding" || definition.node.parent?.type !== "ImportDeclaration") {
      return false;
    }

    const source = definition.node.parent.source.value;

    if (source === "effect/Exit") {
      return definition.node.type === "ImportNamespaceSpecifier" || definition.node.type === "ImportDefaultSpecifier";
    }

    if (source === "effect" && definition.node.type === "ImportSpecifier") {
      return importSpecifierName(definition.node.imported) === "Exit";
    }

    return false;
  }

  if (expr.type === "MemberExpression" && propertyName(expr) === "Exit") {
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

function exitMethodName(callee: ESTree.Expression, context: Context): string | null {
  const expr = unwrapExpression(callee);

  if (expr.type === "MemberExpression") {
    const name = propertyName(expr);

    if (name !== null && isExitModuleReference(expr.object, context)) {
      return name;
    }

    return null;
  }

  if (expr.type === "Identifier") {
    const variable = findVariable(context.sourceCode.getScope(expr), expr.name);
    const definition = variable?.defs[0];

    if (
      definition?.type === "ImportBinding" &&
      definition.node.type === "ImportSpecifier" &&
      definition.node.parent?.type === "ImportDeclaration" &&
      definition.node.parent.source.value === "effect/Exit"
    ) {
      return importSpecifierName(definition.node.imported);
    }
  }

  return null;
}

function isAssertReceiver(node: ESTree.Expression, context: Context): boolean {
  const expr = unwrapExpression(node);

  if (expr.type !== "Identifier") {
    return false;
  }

  const variable = findVariable(context.sourceCode.getScope(expr), expr.name);

  if (variable === null) {
    return expr.name === "assert";
  }

  const definition = variable.defs[0];

  return (
    definition?.type === "ImportBinding" &&
    definition.node.parent?.type === "ImportDeclaration" &&
    ASSERT_MODULES.has(definition.node.parent.source.value)
  );
}

function isExitFailureCall(node: ESTree.Expression, context: Context): ESTree.CallExpression | null {
  const expr = unwrapExpression(node);

  if (expr.type !== "CallExpression" || expr.arguments.length !== 1) {
    return null;
  }

  if (exitMethodName(expr.callee, context) !== "isFailure") {
    return null;
  }

  return expr;
}

function bareFailureTarget(node: ESTree.CallExpression, context: Context): ESTree.Expression | null {
  const callee = unwrapExpression(node.callee);

  if (callee.type === "MemberExpression" && propertyName(callee) === "ok" && isAssertReceiver(callee.object, context)) {
    const firstArg = node.arguments[0];

    if (firstArg === undefined || firstArg.type === "SpreadElement") {
      return null;
    }

    const failureCall = isExitFailureCall(firstArg, context);
    const target = failureCall?.arguments[0];

    return target !== undefined && target.type !== "SpreadElement" ? unwrapExpression(target) : null;
  }

  if (callee.type === "MemberExpression" && propertyName(callee) === "toBe") {
    const expectedArg = node.arguments[0];

    if (
      node.arguments.length !== 1 ||
      expectedArg === undefined ||
      expectedArg.type === "SpreadElement"
    ) {
      return null;
    }

    const expected = unwrapExpression(expectedArg);

    if (expected.type !== "Literal" || expected.value !== true) {
      return null;
    }

    const expectCall = unwrapExpression(callee.object);

    if (
      expectCall.type !== "CallExpression" ||
      expectCall.arguments.length !== 1 ||
      expectCall.callee.type !== "Identifier" ||
      expectCall.callee.name !== "expect"
    ) {
      return null;
    }

    const actualArg = expectCall.arguments[0];

    if (actualArg === undefined || actualArg.type === "SpreadElement") {
      return null;
    }

    const failureCall = isExitFailureCall(actualArg, context);
    const target = failureCall?.arguments[0];

    return target !== undefined && target.type !== "SpreadElement" ? unwrapExpression(target) : null;
  }

  return null;
}

function rootCalleeIdentifier(callee: ESTree.Expression): string | null {
  const expr = unwrapExpression(callee);

  if (expr.type === "Identifier") {
    return expr.name;
  }

  if (expr.type === "MemberExpression") {
    return rootCalleeIdentifier(expr.object);
  }

  if (expr.type === "CallExpression") {
    return rootCalleeIdentifier(expr.callee);
  }

  return null;
}

function isTestRegistrationCall(node: ESTree.Node): boolean {
  if (node.type !== "CallExpression") {
    return false;
  }

  const rootName = rootCalleeIdentifier(node.callee);

  return rootName !== null && TEST_RUNNER_NAMES.has(rootName);
}

function enclosingTestCallback(node: ESTree.Node): ESTree.Node | null {
  let nearestFunction: ESTree.Node | null = null;
  let current: ESTree.Node | null | undefined = node.parent;

  while (current !== null && current !== undefined) {
    if (
      current.type === "ArrowFunctionExpression" ||
      current.type === "FunctionExpression" ||
      current.type === "FunctionDeclaration"
    ) {
      if (nearestFunction === null) {
        nearestFunction = current;
      }

      if (current.parent !== null && current.parent !== undefined && isTestRegistrationCall(current.parent)) {
        return current;
      }
    }

    current = current.parent;
  }

  return nearestFunction;
}

function isInsideNode(node: ESTree.Node, ancestor: ESTree.Node | null): boolean {
  if (ancestor === null) {
    return true;
  }

  let current: ESTree.Node | null | undefined = node;

  while (current !== null && current !== undefined) {
    if (current === ancestor) {
      return true;
    }

    current = current.parent;
  }

  return false;
}

function isCauseInspectionReference(identifier: ESTree.Node, context: Context): boolean {
  let current: ESTree.Node = identifier;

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

    if (parent.type === "MemberExpression" && parent.object === current) {
      return propertyName(parent) === "cause";
    }

    if (
      parent.type === "VariableDeclarator" &&
      parent.init === current &&
      parent.id.type === "ObjectPattern"
    ) {
      return parent.id.properties.some(
        (prop) =>
          prop.type === "Property" &&
          !prop.computed &&
          ((prop.key.type === "Identifier" && prop.key.name === "cause") ||
            (prop.key.type === "Literal" && prop.key.value === "cause")),
      );
    }

    if (parent.type === "CallExpression" && parent.arguments.some((arg) => arg === current)) {
      const method = exitMethodName(parent.callee, context);

      return method !== null && EXIT_INSPECTION_METHODS.has(method);
    }

    return false;
  }

  return false;
}

const exactOutcome = defineRule({
  createOnce(context) {
    return {
      before() {
        if (!TEST_FILE_PATTERN.test(context.filename)) {
          return false;
        }
      },
      CallExpression(node) {
        const selfCompare = selfCompareAssertionHit(node, context);

        if (selfCompare !== null) {
          context.report({
            data: {
              assertion: selfCompare.assertion,
              expr: context.sourceCode.getText(selfCompare.expr),
            },
            messageId: "selfCompareAssertion",
            node,
          });

          return;
        }

        const tautology = tautologicalAssertionHit(node, context);

        if (tautology !== null) {
          context.report({
            data: { assertion: tautology },
            messageId: "tautologicalAssertion",
            node,
          });

          return;
        }

        const target = bareFailureTarget(node, context);

        if (target === null) {
          return;
        }

        if (target.type !== "Identifier") {
          context.report({
            data: { name: "exit" },
            messageId: "bareFailureCheck",
            node,
          });

          return;
        }

        const variable = findVariable(context.sourceCode.getScope(target), target.name);

        if (variable === null) {
          context.report({
            data: { name: target.name },
            messageId: "bareFailureCheck",
            node,
          });

          return;
        }

        const callback = enclosingTestCallback(node);

        const hasCauseInspection = variable.references.some(
          (reference) =>
            reference.isRead() &&
            isInsideNode(reference.identifier, callback) &&
            isCauseInspectionReference(reference.identifier, context),
        );

        if (!hasCauseInspection) {
          context.report({
            data: { name: target.name },
            messageId: "bareFailureCheck",
            node,
          });
        }
      },
    };
  },
  meta: {
    docs: {
      description:
        "Require tests that assert `Exit.isFailure(result)` to also inspect the failure cause, and disallow comparing a value against itself in assertions.",
    },
    messages: {
      bareFailureCheck:
        "Assert the exact failure cause for `{{name}}` instead of only checking `Exit.isFailure({{name}})`. Inspect `{{name}}.cause` (for example via `Cause.squash({{name}}.cause)`, `Cause.findErrorOption({{name}}.cause)`, or `Cause.hasInterruptsOnly({{name}}.cause)`) or `Exit.findErrorOption({{name}})`.",
      selfCompareAssertion:
        "Comparing `{{expr}}` against itself in `{{assertion}}` always yields the same result. Compare the value under test against an independent expected value.",
      tautologicalAssertion:
        "Asserting a constant truthy value in `{{assertion}}` always passes. Assert a computed outcome from the code under test instead.",
    },
    type: "problem",
  },
});

export default definePlugin({
  meta: { name: "tiger-tests" },
  rules: {
    "exact-outcome": exactOutcome,
  },
});
