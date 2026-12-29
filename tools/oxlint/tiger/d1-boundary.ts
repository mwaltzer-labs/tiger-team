import path from "node:path";

import { definePlugin, defineRule } from "@oxlint/plugins";
import type { Context, ESTree, Scope, Variable } from "@oxlint/plugins";
import { Predicate } from "effect";
import { unwrapExpression } from "./rule-helpers.ts";

type ReceiverKind = "d1" | "non-d1" | "unknown";

const repoRoot = path.resolve(import.meta.dirname, "../../..");

const allowedStorePrefix = "apps/bot/src/stores/";

const sqlLiteralFiles = new Set(["apps/bot/src/events-store.ts", "apps/bot/src/events-signup-owner.ts", "apps/bot/src/discord-standby.ts"]);

const sqlName = String.raw`[\w."]+`;

const sqlClauseEnd = String.raw`(?:\s+(?:as\s+)?\w+)?\s*(?:$|[;),]|\b(?:where|join|left|right|inner|cross|full|natural|order|group|limit|having|union|except|intersect|on|window)\b)`;

const sqlStatementPattern = new RegExp(String.raw`^\s*(?:select\s+(?:\d+\s*;?\s*$|[\s\S]*?\bfrom\s+(?:\(|${sqlName}${sqlClauseEnd}))|insert\s+(?:or\s+\w+\s+)?into\s|update\s+(?:or\s+\w+\s+)?${sqlName}\s+set\s|delete\s+from\s)`, "iu");

const runtimeSourcePattern = /^(?:apps|packages)\/[^/]+\/src\/.+/u;

const testFilePattern = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;

const declarationFilePattern = /\.d\.[cm]?ts$/u;

const d1Methods = new Set(["prepare", "batch", "exec", "dump", "withSession"]);

const d1StatementExecMethods = new Set(["run", "all", "first", "raw"]);

const d1BindingNames = new Set(["DB", "db", "d1", "database"]);

const nonD1PropertyNames = new Set(["sql"]);

const d1TypeNames = new Set(["D1Database", "D1DatabaseSession"]);

const d1StatementTypeNames = new Set(["D1PreparedStatement"]);

const arrayTypeNames = new Set(["Array", "ReadonlyArray"]);

const nonD1TypeNames = new Set(["RegExp", "SqlStorage", "EventSql", "SignupOwnerSql"]);

const typeSignatureParentTypes = new Set([
  "TSFunctionType",
  "TSMethodSignature",
  "TSCallSignatureDeclaration",
  "TSConstructSignatureDeclaration",
  "TSConstructorType",
  "TSDeclareFunction",
  "TSEmptyBodyFunctionExpression",
  "TSIndexSignature",
]);

const workspacePathCache = new Map<string, string>();

function workspacePath(filename: string): string {
  const cached = workspacePathCache.get(filename);

  if (cached !== undefined) {
    return cached;
  }

  const relative = path
    .relative(repoRoot, path.resolve(filename))
    .split(path.sep)
    .join("/");

  const match = /(?:^|\/)(?<workspace>(?:apps|packages)\/.+)$/u.exec(relative);
  const resolved = match?.groups?.workspace ?? relative;
  workspacePathCache.set(filename, resolved);

  return resolved;
}

function shouldCheckFile(file: string): boolean {
  if (!runtimeSourcePattern.test(file)) {
    return false;
  }

  if (file.includes("/test/") || testFilePattern.test(file) || declarationFilePattern.test(file)) {
    return false;
  }

  return !file.startsWith(allowedStorePrefix);
}

function isExpressionWrapper(node: ESTree.Node): boolean {
  return (
    node.type === "ParenthesizedExpression" ||
    node.type === "ChainExpression" ||
    node.type === "TSAsExpression" ||
    node.type === "TSNonNullExpression" ||
    node.type === "TSSatisfiesExpression" ||
    node.type === "TSInstantiationExpression" ||
    node.type === "TSTypeAssertion"
  );
}

function isImmediateCallee(node: ESTree.MemberExpression): boolean {
  let current: ESTree.Node = node;

  while (current.parent !== null && current.parent !== undefined && isExpressionWrapper(current.parent)) {
    current = current.parent;
  }

  return current.parent?.type === "CallExpression" && current.parent.callee === current;
}

function identifierPropertyName(node: ESTree.MemberExpression): string | null {
  if (!node.computed) {
    return node.property.type === "Identifier" ? node.property.name : null;
  }

  if (node.property.type === "Literal" && Predicate.isString(node.property.value)) {
    return node.property.value;
  }

  if (node.property.type === "TemplateLiteral" && node.property.expressions.length === 0 && node.property.quasis.length === 1) {
    const first = node.property.quasis[0];

    return first === undefined ? null : first.value.cooked ?? first.value.raw;
  }

  return null;
}

function classifyName(name: string): ReceiverKind {
  if (nonD1PropertyNames.has(name)) {
    return "non-d1";
  }

  if (d1BindingNames.has(name)) {
    return "d1";
  }

  return "unknown";
}

function typeNameOf(typeName: ESTree.TSTypeName): string {
  if (typeName.type === "Identifier") {
    return typeName.name;
  }

  if (typeName.type === "TSQualifiedName") {
    return typeName.right.name;
  }

  return "";
}

type TypeNode = ESTree.TSTypeAnnotation["typeAnnotation"];

function classifyTypeNode(node: TypeNode): ReceiverKind {
  if (node.type === "TSParenthesizedType") {
    return classifyTypeNode(node.typeAnnotation);
  }

  if (node.type === "TSTypeReference") {
    const name = typeNameOf(node.typeName);

    if (nonD1TypeNames.has(name)) {
      return "non-d1";
    }

    if (d1TypeNames.has(name)) {
      return "d1";
    }

    return "unknown";
  }

  if (node.type === "TSUnionType") {
    let sawD1 = false;
    let sawNonD1 = false;

    for (const member of node.types) {
      if (member.type === "TSUndefinedKeyword" || member.type === "TSNullKeyword") {
        continue;
      }

      const kind = classifyTypeNode(member);

      if (kind === "d1") {
        sawD1 = true;
      } else if (kind === "non-d1") {
        sawNonD1 = true;
      } else {
        return "unknown";
      }
    }

    if (sawD1 && !sawNonD1) {
      return "d1";
    }

    if (sawNonD1 && !sawD1) {
      return "non-d1";
    }
  }

  return "unknown";
}

function classifyBindingAnnotation(identifier: ESTree.BindingIdentifier): ReceiverKind {
  const annotation = identifier.typeAnnotation;

  if (annotation === null || annotation === undefined) {
    return "unknown";
  }

  return classifyTypeNode(annotation.typeAnnotation);
}

function isPreparedStatementType(node: TypeNode): boolean {
  if (node.type === "TSParenthesizedType") {
    return isPreparedStatementType(node.typeAnnotation);
  }

  if (node.type === "TSTypeReference") {
    return d1StatementTypeNames.has(typeNameOf(node.typeName));
  }

  if (node.type === "TSUnionType") {
    let sawStatement = false;

    for (const member of node.types) {
      if (member.type === "TSUndefinedKeyword" || member.type === "TSNullKeyword") {
        continue;
      }

      if (!isPreparedStatementType(member)) {
        return false;
      }

      sawStatement = true;
    }

    return sawStatement;
  }

  return false;
}

function isPreparedStatementArrayType(node: TypeNode): boolean {
  if (node.type === "TSParenthesizedType") {
    return isPreparedStatementArrayType(node.typeAnnotation);
  }

  if (node.type === "TSTypeOperator" && node.operator === "readonly" && node.typeAnnotation !== undefined) {
    return isPreparedStatementArrayType(node.typeAnnotation);
  }

  if (node.type === "TSArrayType") {
    return isPreparedStatementType(node.elementType);
  }

  if (node.type === "TSTypeReference" && arrayTypeNames.has(typeNameOf(node.typeName))) {
    const params = node.typeArguments?.params;

    return params !== undefined && params.length === 1 && params[0] !== undefined && isPreparedStatementType(params[0]);
  }

  if (node.type === "TSUnionType") {
    let sawArray = false;

    for (const member of node.types) {
      if (member.type === "TSUndefinedKeyword" || member.type === "TSNullKeyword") {
        continue;
      }

      if (!isPreparedStatementArrayType(member)) {
        return false;
      }

      sawArray = true;
    }

    return sawArray;
  }

  return false;
}

function destructuredPropertyName(identifier: ESTree.BindingIdentifier): string | null {
  let current: ESTree.Node = identifier;

  while (current.parent?.type === "AssignmentPattern" && current.parent.left === current) {
    current = current.parent;
  }

  const parent = current.parent;

  if (parent?.type !== "Property" || parent.value !== current || parent.computed) {
    return null;
  }

  return parent.key.type === "Identifier" ? parent.key.name : null;
}

function variableOf(name: string, scope: Scope | null): Variable | undefined {
  let current = scope;

  while (current !== null) {
    const found = current.set.get(name);

    if (found !== undefined) {
      return found;
    }

    current = current.upper;
  }

  return undefined;
}

function classifyReceiver(
  node: ESTree.Expression,
  scope: Scope | null,
  context: Context,
  visited: ReadonlySet<Variable>,
): ReceiverKind {
  const expression = unwrapExpression(node);

  if (expression.type === "Literal" || expression.type === "NewExpression") {
    return "non-d1";
  }

  if (expression.type === "CallExpression") {
    if (expression.callee.type === "Super") {
      return "unknown";
    }

    const callee = unwrapExpression(expression.callee);

    if (
      callee.type === "MemberExpression" &&
      callee.object.type !== "Super" &&
      identifierPropertyName(callee) === "withSession" &&
      classifyReceiver(callee.object, scope, context, visited) === "d1"
    ) {
      return "d1";
    }

    return "unknown";
  }

  if (expression.type === "MemberExpression") {
    const property = identifierPropertyName(expression);

    return property === null ? "unknown" : classifyName(property);
  }

  if (expression.type !== "Identifier") {
    return "unknown";
  }

  const variable = variableOf(expression.name, scope);

  if (variable !== undefined && !visited.has(variable)) {
    const nextVisited = new Set(visited);
    nextVisited.add(variable);
    const definition = variable.defs[0];

    if (definition !== undefined) {
      const annotated = classifyBindingAnnotation(definition.name);

      if (annotated !== "unknown") {
        return annotated;
      }

      if (definition.type === "Variable" && definition.node.type === "VariableDeclarator") {
        const init = definition.node.init;

        const initKind =
          init === null
            ? "unknown"
            : classifyReceiver(init, context.sourceCode.getScope(init), context, nextVisited);

        if (definition.node.id === definition.name) {
          if (initKind !== "unknown") {
            return initKind;
          }
        } else {
          const property = destructuredPropertyName(definition.name);

          if (property !== null) {
            const propertyKind = classifyName(property);

            if (propertyKind === "non-d1" || (propertyKind === "d1" && initKind !== "non-d1")) {
              return propertyKind;
            }
          }
        }
      } else if (definition.type === "Parameter") {
        const property = destructuredPropertyName(definition.name);

        if (property !== null) {
          const propertyKind = classifyName(property);

          if (propertyKind !== "unknown") {
            return propertyKind;
          }
        }
      }
    }
  }

  return classifyName(expression.name);
}

function isPreparedStatementList(
  node: ESTree.Expression,
  scope: Scope | null,
  context: Context,
  visited: ReadonlySet<Variable>,
): boolean {
  const expression = unwrapExpression(node);

  if (expression.type === "ArrayExpression") {
    if (expression.elements.length === 0) {
      return false;
    }

    return expression.elements.every(
      (element) =>
        element !== null &&
        element.type !== "SpreadElement" &&
        isPreparedStatement(element, scope, context, true, visited),
    );
  }

  if (expression.type !== "Identifier") {
    return false;
  }

  const variable = variableOf(expression.name, scope);

  if (variable === undefined || visited.has(variable)) {
    return false;
  }

  const definition = variable.defs[0];

  if (definition === undefined) {
    return false;
  }

  const annotation = definition.name.typeAnnotation;

  if (annotation !== null && annotation !== undefined && isPreparedStatementArrayType(annotation.typeAnnotation)) {
    return true;
  }

  if (
    definition.type === "Variable" &&
    definition.node.type === "VariableDeclarator" &&
    definition.node.id === definition.name &&
    definition.node.init !== null
  ) {
    const nextVisited = new Set(visited);
    nextVisited.add(variable);

    return isPreparedStatementList(
      definition.node.init,
      context.sourceCode.getScope(definition.node.init),
      context,
      nextVisited,
    );
  }

  return false;
}

function isPreparedStatement(
  node: ESTree.Expression,
  scope: Scope | null,
  context: Context,
  includePrepareCall: boolean,
  visited: ReadonlySet<Variable>,
): boolean {
  const expression = unwrapExpression(node);

  if (expression.type === "CallExpression") {
    if (expression.callee.type === "Super") {
      return false;
    }

    const callee = unwrapExpression(expression.callee);

    if (callee.type !== "MemberExpression" || callee.object.type === "Super") {
      return false;
    }

    const method = identifierPropertyName(callee);

    if (method === "prepare" && includePrepareCall) {
      return classifyReceiver(callee.object, scope, context, new Set()) === "d1";
    }

    if (method === "bind") {
      return isPreparedStatement(callee.object, scope, context, includePrepareCall, visited);
    }

    return false;
  }

  if (expression.type !== "Identifier") {
    return false;
  }

  const variable = variableOf(expression.name, scope);

  if (variable === undefined || visited.has(variable)) {
    return false;
  }

  const definition = variable.defs[0];

  if (definition === undefined) {
    return false;
  }

  const annotation = definition.name.typeAnnotation;

  if (annotation !== null && annotation !== undefined) {
    return isPreparedStatementType(annotation.typeAnnotation);
  }

  if (
    definition.type !== "Variable" ||
    definition.node.type !== "VariableDeclarator" ||
    definition.node.id !== definition.name
  ) {
    return false;
  }

  const nextVisited = new Set(visited);
  nextVisited.add(variable);

  if (definition.node.init !== null) {
    return isPreparedStatement(
      definition.node.init,
      context.sourceCode.getScope(definition.node.init),
      context,
      true,
      nextVisited,
    );
  }

  const declaration = definition.node.parent;
  const loop = declaration?.parent;

  if (declaration?.type === "VariableDeclaration" && loop?.type === "ForOfStatement" && loop.left === declaration) {
    return isPreparedStatementList(loop.right, context.sourceCode.getScope(loop.right), context, nextVisited);
  }

  return false;
}

type ObjectDestructureNode = ESTree.ObjectPattern | ESTree.ObjectAssignmentTarget;

interface PatternParent {
  readonly current: ESTree.Node;
  readonly parent: ESTree.Node | null | undefined;
}

function unwrapPatternParent(pattern: ObjectDestructureNode): PatternParent {
  let current: ESTree.Node = pattern;

  while (current.parent?.type === "AssignmentPattern" && current.parent.left === current) {
    current = current.parent;
  }

  return { current, parent: current.parent };
}

function isInsideTypeSignature(node: ESTree.Node): boolean {
  let current = node.parent;

  while (current !== null && current !== undefined) {
    if (typeSignatureParentTypes.has(current.type)) {
      return true;
    }

    if (
      current.type !== "Property" &&
      current.type !== "ObjectPattern" &&
      current.type !== "ArrayPattern" &&
      current.type !== "AssignmentPattern" &&
      current.type !== "RestElement"
    ) {
      return false;
    }

    current = current.parent;
  }

  return false;
}

function classifyObjectPattern(pattern: ObjectDestructureNode, context: Context): ReceiverKind {
  const annotation = "typeAnnotation" in pattern ? pattern.typeAnnotation : undefined;

  if (annotation !== null && annotation !== undefined) {
    const annotated = classifyTypeNode(annotation.typeAnnotation);

    if (annotated !== "unknown") {
      return annotated;
    }
  }

  const { current, parent } = unwrapPatternParent(pattern);

  if (parent?.type === "VariableDeclarator" && parent.id === current && parent.init !== null) {
    return classifyReceiver(parent.init, context.sourceCode.getScope(parent.init), context, new Set());
  }

  if (parent?.type === "AssignmentExpression" && parent.left === current) {
    return classifyReceiver(parent.right, context.sourceCode.getScope(parent.right), context, new Set());
  }

  if (
    parent?.type === "Property" &&
    parent.value === current &&
    !parent.computed &&
    parent.key.type === "Identifier" &&
    parent.parent?.type === "ObjectPattern"
  ) {
    const propertyKind = classifyName(parent.key.name);

    if (propertyKind === "non-d1") {
      return "non-d1";
    }

    if (propertyKind === "d1") {
      return classifyObjectPattern(parent.parent, context) === "non-d1" ? "unknown" : "d1";
    }
  }

  return "unknown";
}

function isPreparedStatementPattern(pattern: ESTree.ObjectPattern, context: Context): boolean {
  const annotation = pattern.typeAnnotation;

  if (annotation !== null && annotation !== undefined) {
    return isPreparedStatementType(annotation.typeAnnotation);
  }

  const { current, parent } = unwrapPatternParent(pattern);

  if (parent?.type === "VariableDeclarator" && parent.id === current && parent.init !== null) {
    return isPreparedStatement(parent.init, context.sourceCode.getScope(parent.init), context, false, new Set());
  }

  if (parent?.type === "AssignmentExpression" && parent.left === current) {
    return isPreparedStatement(parent.right, context.sourceCode.getScope(parent.right), context, false, new Set());
  }

  return false;
}

const noD1OutsideStore = defineRule({
  createOnce(context) {
    let file = "";
    let allowSqlLiterals = false;

    const checkSqlLiteral = (node: ESTree.Node, text: string | null | undefined) => {
      if (!allowSqlLiterals && text !== null && text !== undefined && text.length >= 8 && sqlStatementPattern.test(text)) {
        context.report({ messageId: "sqlLiteral", node });
      }
    };

    return {
      before() {
        file = workspacePath(context.filename);

        if (!shouldCheckFile(file)) {
          return false;
        }

        allowSqlLiterals = sqlLiteralFiles.has(file);
      },
      Literal(node) {
        checkSqlLiteral(node, Predicate.isString(node.value) ? node.value : null);
      },
      TemplateLiteral(node) {
        checkSqlLiteral(node, node.quasis.map(quasi => quasi.value.cooked).join(" "));
      },
      Property(node) {
        const key = node.key;

        if ((!node.computed && key.type === "Identifier" && key.name === "existsSql") || (key.type === "Literal" && key.value === "existsSql")) {
          context.report({ messageId: "sqlFence", node });
        }
      },
      MemberExpression(node) {
        if (node.object.type === "Super") {
          return;
        }

        const method = identifierPropertyName(node);

        if (method === null) {
          return;
        }

        const isD1Method = d1Methods.has(method);
        const isExecMethod = !isD1Method && d1StatementExecMethods.has(method);

        if (!isD1Method && !isExecMethod) {
          return;
        }

        const scope = context.sourceCode.getScope(node);

        if (isD1Method && classifyReceiver(node.object, scope, context, new Set()) === "d1") {
          context.report({
            data: { operation: isImmediateCallee(node) ? `.${method}()` : `.${method}` },
            messageId: "d1Operation",
            node,
          });

          return;
        }

        if (isExecMethod && isPreparedStatement(node.object, scope, context, false, new Set())) {
          context.report({
            data: { operation: isImmediateCallee(node) ? `.${method}()` : `.${method}` },
            messageId: "d1Operation",
            node,
          });
        }
      },
      ObjectPattern(node) {
        if (isInsideTypeSignature(node)) {
          return;
        }

        const methods =
          classifyObjectPattern(node, context) === "d1"
            ? d1Methods
            : isPreparedStatementPattern(node, context)
              ? d1StatementExecMethods
              : null;

        if (methods === null) {
          return;
        }

        for (const property of node.properties) {
          if (
            property.type === "Property" &&
            !property.computed &&
            property.key.type === "Identifier" &&
            methods.has(property.key.name)
          ) {
            context.report({
              data: { operation: `.${property.key.name}` },
              messageId: "d1Operation",
              node: property,
            });
          }
        }
      },
    };
  },
  meta: {
    docs: {
      description: "Disallow raw D1 database calls outside apps/bot/src/stores/.",
    },
    messages: {
      d1Operation:
        "D1 call `{{operation}}` is outside apps/bot/src/stores/. Raw D1 access belongs in a named Effect store so callers do not hold database queries. Fix: move this query into a store under apps/bot/src/stores/ and inject its service.",
      sqlFence:
        "A post-once fence `existsSql` is outside apps/bot/src/stores/. The store that owns the row also owns the SQL that guards its writes. Fix: export a named fence from that store and import it.",
      sqlLiteral:
        "A SQL statement literal is outside apps/bot/src/stores/ and the Durable Object stores. Fix: move the statement into the store that owns the table.",
    },
    type: "problem",
  },
});

export default definePlugin({
  meta: { name: "tiger-d1" },
  rules: { "no-d1-outside-store": noD1OutsideStore },
});
