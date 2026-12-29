import path from "node:path";

import { definePlugin, defineRule } from "@oxlint/plugins";
import type { Context, ESTree, Variable } from "@oxlint/plugins";

import {
  constInitOf,
  findVariable,
  importSpecifierName,
  resolveStaticString,
  staticStringValue,
  unwrapExpression,
  workspacePath,
} from "./rule-helpers.ts";

const WORKSPACE_PATTERN = /(?:^|\/)(?<workspace>(?:apps|packages)\/.+)$/u;

const RUNTIME_SOURCE_PATTERN = /^(?:apps|packages)\/[^/]+\/src\/.+\.[cm]?[jt]sx?$/u;

const EXCLUDED_PATH_PATTERN =
  /(?:^|\/)(?:__tests__|__fixtures__|__mocks__|tests?|test-helpers?|fixtures?|node_modules|dist|generated|\.astro)\/|(?:^|\/)test-helpers?\.[cm]?[jt]sx?$|\.(?:test|spec|fixture|test-helper)\.[cm]?[jt]sx?$|(?:-test-helper|-fixture)\.[cm]?[jt]sx?$|\.d\.[cm]?ts$/u;

const ARRAY_TYPE_NAMES = new Set(["Array", "ReadonlyArray"]);

const WIDE_SCHEMA_NAMES = new Set(["Unknown", "Any", "Object"]);

type LocalTypeResolution =
  | { readonly kind: "alias"; readonly node: ESTree.TSTypeAliasDeclaration }
  | { readonly kind: "shadowed" };

function isCheckedFile(filename: string, cwd: string): boolean {
  const file = workspacePath(path.resolve(cwd, filename), cwd, WORKSPACE_PATTERN);

  return RUNTIME_SOURCE_PATTERN.test(file) && !EXCLUDED_PATH_PATTERN.test(file);
}

function propertyName(
  node: ESTree.MemberExpression,
  context: Context,
  visited: ReadonlySet<Variable>,
): string | null {
  if (!node.computed && node.property.type === "Identifier") {
    return node.property.name;
  }

  if (node.computed) {
    return resolveStaticString(node.property, context, visited);
  }

  return null;
}

function bindingPropertyKeyName(
  property: ESTree.BindingProperty,
  context: Context,
  visited: ReadonlySet<Variable>,
): string | null {
  if (!property.computed && property.key.type === "Identifier") {
    return property.key.name;
  }

  if (!property.computed) {
    return staticStringValue(property.key);
  }

  if (property.key.type === "PrivateIdentifier") {
    return null;
  }

  return resolveStaticString(property.key, context, visited);
}

function bindingTargetName(pattern: ESTree.BindingPattern): string | null {
  if (pattern.type === "Identifier") {
    return pattern.name;
  }

  if (pattern.type === "AssignmentPattern" && pattern.left.type === "Identifier") {
    return pattern.left.name;
  }

  return null;
}

function destructuredPropertyInit(
  variable: Variable,
  context: Context,
  visited: ReadonlySet<Variable>,
): { readonly source: ESTree.Expression; readonly key: string } | null {
  const definition = variable.defs[0];

  if (
    definition?.type !== "Variable" ||
    definition.node.type !== "VariableDeclarator" ||
    definition.node.id.type !== "ObjectPattern" ||
    definition.node.init === null ||
    definition.node.parent?.type !== "VariableDeclaration" ||
    definition.node.parent.kind !== "const"
  ) {
    return null;
  }

  for (const prop of definition.node.id.properties) {
    if (prop.type !== "Property") {
      continue;
    }

    if (bindingTargetName(prop.value) !== variable.name) {
      continue;
    }

    const key = bindingPropertyKeyName(prop, context, visited);

    if (key !== null) {
      return { key, source: definition.node.init };
    }
  }

  return null;
}

function hasRuntimeDefinition(variable: Variable): boolean {
  return variable.defs.some(
    (def) =>
      def.node.type !== "TSTypeAliasDeclaration" &&
      def.node.type !== "TSInterfaceDeclaration",
  );
}

function isGlobalThis(
  node: ESTree.Expression,
  context: Context,
  visited: ReadonlySet<Variable>,
): boolean {
  const expr = unwrapExpression(node);

  if (expr.type !== "Identifier") {
    return false;
  }

  const variable = findVariable(context.sourceCode.getScope(expr), expr.name);

  if (variable === null || !hasRuntimeDefinition(variable)) {
    return expr.name === "globalThis";
  }

  if (visited.has(variable)) {
    return false;
  }

  const init = constInitOf(variable);

  if (init === null) {
    return false;
  }

  const nextVisited = new Set(visited);
  nextVisited.add(variable);

  return isGlobalThis(init, context, nextVisited);
}

function isGlobalReflect(
  node: ESTree.Expression,
  context: Context,
  visited: ReadonlySet<Variable>,
): boolean {
  const expr = unwrapExpression(node);

  if (expr.type === "Identifier") {
    const variable = findVariable(context.sourceCode.getScope(expr), expr.name);

    if (variable === null || !hasRuntimeDefinition(variable)) {
      return expr.name === "Reflect";
    }

    if (visited.has(variable)) {
      return false;
    }

    const nextVisited = new Set(visited);
    nextVisited.add(variable);

    const init = constInitOf(variable);

    if (init !== null) {
      return isGlobalReflect(init, context, nextVisited);
    }

    const destructured = destructuredPropertyInit(variable, context, nextVisited);

    if (destructured !== null && destructured.key === "Reflect") {
      return isGlobalThis(destructured.source, context, nextVisited);
    }

    return false;
  }

  if (expr.type === "MemberExpression") {
    return (
      propertyName(expr, context, visited) === "Reflect" &&
      isGlobalThis(expr.object, context, visited)
    );
  }

  return false;
}

function isGlobalReflectSet(
  callee: ESTree.Expression,
  context: Context,
  visited: ReadonlySet<Variable>,
): boolean {
  const expr = unwrapExpression(callee);

  if (expr.type === "MemberExpression") {
    return (
      propertyName(expr, context, visited) === "set" &&
      isGlobalReflect(expr.object, context, visited)
    );
  }

  if (expr.type === "Identifier") {
    const variable = findVariable(context.sourceCode.getScope(expr), expr.name);

    if (variable === null || visited.has(variable)) {
      return false;
    }

    const nextVisited = new Set(visited);
    nextVisited.add(variable);

    const init = constInitOf(variable);

    if (init !== null) {
      return isGlobalReflectSet(init, context, nextVisited);
    }

    const destructured = destructuredPropertyInit(variable, context, nextVisited);

    if (destructured !== null && destructured.key === "set") {
      return isGlobalReflect(destructured.source, context, nextVisited);
    }
  }

  return false;
}

function hasTypeParameterNamed(
  params: ESTree.TSTypeParameterDeclaration | null | undefined,
  name: string,
): boolean {
  if (params === null || params === undefined) {
    return false;
  }

  for (const param of params.params) {
    if (param.name.name === name) {
      return true;
    }
  }

  return false;
}

function findTypeInStatements(
  statements: readonly ESTree.Statement[],
  name: string,
): LocalTypeResolution | null {
  for (const rawStatement of statements) {
    const statement =
      rawStatement.type === "ExportNamedDeclaration" && rawStatement.declaration !== null
        ? rawStatement.declaration
        : rawStatement.type === "ExportDefaultDeclaration"
          ? rawStatement.declaration
          : rawStatement;

    if (statement.type === "TSTypeAliasDeclaration" && statement.id.name === name) {
      return { kind: "alias", node: statement };
    }

    if (
      (statement.type === "TSInterfaceDeclaration" || statement.type === "ClassDeclaration") &&
      statement.id?.name === name
    ) {
      return { kind: "shadowed" };
    }

    if (statement.type === "ImportDeclaration") {
      for (const specifier of statement.specifiers) {
        if (specifier.local.name === name) {
          return { kind: "shadowed" };
        }
      }
    }
  }

  return null;
}

function containsInferTypeNamed(node: ESTree.TSType | ESTree.TSTupleElement | null | undefined, name: string): boolean {
  if (node === null || node === undefined) {
    return false;
  }

  if (node.type === "TSInferType") {
    return node.typeParameter.name.name === name;
  }

  if (node.type === "TSParenthesizedType") {
    return containsInferTypeNamed(node.typeAnnotation, name);
  }

  if (node.type === "TSTypeOperator") {
    return containsInferTypeNamed(node.typeAnnotation, name);
  }

  if (node.type === "TSArrayType") {
    return containsInferTypeNamed(node.elementType, name);
  }

  if (node.type === "TSOptionalType" || node.type === "TSRestType") {
    return containsInferTypeNamed(node.typeAnnotation, name);
  }

  if (node.type === "TSNamedTupleMember") {
    return containsInferTypeNamed(node.elementType, name);
  }

  if (node.type === "TSTupleType") {
    return node.elementTypes.some((item) => containsInferTypeNamed(item, name));
  }

  if (node.type === "TSUnionType" || node.type === "TSIntersectionType") {
    return node.types.some((item) => containsInferTypeNamed(item, name));
  }

  if (node.type === "TSTypeReference") {
    return (node.typeArguments?.params ?? []).some((param) => containsInferTypeNamed(param, name));
  }

  if (node.type === "TSIndexedAccessType") {
    return containsInferTypeNamed(node.objectType, name) || containsInferTypeNamed(node.indexType, name);
  }

  if (node.type === "TSConditionalType") {
    return (
      containsInferTypeNamed(node.checkType, name) ||
      containsInferTypeNamed(node.extendsType, name) ||
      containsInferTypeNamed(node.trueType, name) ||
      containsInferTypeNamed(node.falseType, name)
    );
  }

  if (node.type === "TSMappedType") {
    return containsInferTypeNamed(node.typeAnnotation, name) || containsInferTypeNamed(node.constraint, name);
  }

  if (node.type === "TSFunctionType" || node.type === "TSConstructorType") {
    return (
      containsInferTypeNamed(node.returnType?.typeAnnotation, name) ||
      node.params.some((param) =>
        param.type === "Identifier" && containsInferTypeNamed(param.typeAnnotation?.typeAnnotation, name),
      )
    );
  }

  if (node.type === "TSTypeLiteral") {
    return node.members.some((member) => {
      if (member.type === "TSPropertySignature") {
        return containsInferTypeNamed(member.typeAnnotation?.typeAnnotation, name);
      }

      if (member.type === "TSMethodSignature" || member.type === "TSCallSignatureDeclaration") {
        return containsInferTypeNamed(member.returnType?.typeAnnotation, name);
      }

      return false;
    });
  }

  return false;
}

function findLocalTypeDeclaration(node: ESTree.Node, name: string): LocalTypeResolution | null {
  let child: ESTree.Node = node;
  let current: ESTree.Node | null | undefined = node.parent;

  while (current !== null && current !== undefined) {
    if (
      current.type === "TSConditionalType" &&
      current.trueType === child &&
      containsInferTypeNamed(current.extendsType, name)
    ) {
      return { kind: "shadowed" };
    }

    if (
      (current.type === "FunctionDeclaration" ||
        current.type === "FunctionExpression" ||
        current.type === "ArrowFunctionExpression" ||
        current.type === "TSFunctionType" ||
        current.type === "TSMethodSignature" ||
        current.type === "TSCallSignatureDeclaration" ||
        current.type === "TSConstructSignatureDeclaration" ||
        current.type === "TSConstructorType" ||
        current.type === "ClassDeclaration" ||
        current.type === "ClassExpression" ||
        current.type === "TSInterfaceDeclaration" ||
        current.type === "TSTypeAliasDeclaration") &&
      hasTypeParameterNamed(current.typeParameters, name)
    ) {
      return { kind: "shadowed" };
    }

    if (current.type === "TSMappedType" && current.key.name === name) {
      return { kind: "shadowed" };
    }

    if (
      current.type === "BlockStatement" ||
      current.type === "Program" ||
      current.type === "TSModuleBlock"
    ) {
      const found = findTypeInStatements(current.body, name);

      if (found !== null) {
        return found;
      }
    }

    child = current;
    current = current.parent;
  }

  return null;
}

function unwrapType(node: ESTree.TSType): ESTree.TSType {
  if (node.type === "TSParenthesizedType") {
    return unwrapType(node.typeAnnotation);
  }

  if (
    node.type === "TSTypeOperator" &&
    node.operator === "readonly" &&
    node.typeAnnotation !== undefined
  ) {
    return unwrapType(node.typeAnnotation);
  }

  return node;
}

function isBuiltInArrayReference(node: ESTree.TSTypeReference): ESTree.TSType | null {
  if (node.typeName.type !== "Identifier" || !ARRAY_TYPE_NAMES.has(node.typeName.name)) {
    return null;
  }

  if (findLocalTypeDeclaration(node, node.typeName.name) !== null) {
    return null;
  }

  const params = node.typeArguments?.params;

  if (params === undefined || params.length !== 1 || params[0] === undefined) {
    return null;
  }

  return params[0];
}

function bindTypeParameters(
  alias: ESTree.TSTypeAliasDeclaration,
  typeArguments: ESTree.TSTypeParameterInstantiation | null | undefined,
  outerBindings: ReadonlyMap<string, ESTree.TSType>,
): ReadonlyMap<string, ESTree.TSType> {
  const params = alias.typeParameters?.params ?? [];

  if (params.length === 0) {
    return outerBindings;
  }

  const next = new Map<string, ESTree.TSType>();
  const args = typeArguments?.params ?? [];

  for (let index = 0; index < params.length; index += 1) {
    const param = params[index];

    if (param === undefined) {
      continue;
    }

    const arg = args[index] ?? param.default;

    if (arg !== undefined && arg !== null) {
      next.set(param.name.name, arg);
    }
  }

  return next;
}

function resolvesToObjectKeyword(
  node: ESTree.TSType,
  visited: ReadonlySet<ESTree.TSTypeAliasDeclaration>,
  typeBindings: ReadonlyMap<string, ESTree.TSType> = new Map(),
): boolean {
  const unwrapped = unwrapType(node);

  if (unwrapped.type === "TSObjectKeyword") {
    return true;
  }

  if (unwrapped.type === "TSUnionType") {
    return unwrapped.types.some((member) => resolvesToObjectKeyword(member, visited, typeBindings));
  }

  if (unwrapped.type === "TSTypeReference" && unwrapped.typeName.type === "Identifier") {
    const bound = typeBindings.get(unwrapped.typeName.name);

    if (bound !== undefined && (unwrapped.typeArguments === null || unwrapped.typeArguments === undefined)) {
      return resolvesToObjectKeyword(bound, visited);
    }

    const resolved = findLocalTypeDeclaration(unwrapped, unwrapped.typeName.name);

    if (resolved?.kind === "alias" && !visited.has(resolved.node)) {
      const nextVisited = new Set(visited);
      nextVisited.add(resolved.node);
      const nextBindings = bindTypeParameters(resolved.node, unwrapped.typeArguments, typeBindings);

      return resolvesToObjectKeyword(resolved.node.typeAnnotation, nextVisited, nextBindings);
    }
  }

  return false;
}

function resolvesToWideObjectArray(
  node: ESTree.TSType,
  visited: ReadonlySet<ESTree.TSTypeAliasDeclaration>,
  typeBindings: ReadonlyMap<string, ESTree.TSType> = new Map(),
): boolean {
  const unwrapped = unwrapType(node);

  if (unwrapped.type === "TSArrayType") {
    return resolvesToObjectKeyword(unwrapped.elementType, visited, typeBindings);
  }

  if (unwrapped.type === "TSTypeReference") {
    const arrayElement = isBuiltInArrayReference(unwrapped);

    if (arrayElement !== null) {
      return resolvesToObjectKeyword(arrayElement, visited, typeBindings);
    }

    if (unwrapped.typeName.type === "Identifier") {
      const bound = typeBindings.get(unwrapped.typeName.name);

      if (bound !== undefined && (unwrapped.typeArguments === null || unwrapped.typeArguments === undefined)) {
        return resolvesToWideObjectArray(bound, visited);
      }

      const resolved = findLocalTypeDeclaration(unwrapped, unwrapped.typeName.name);

      if (resolved?.kind === "alias" && !visited.has(resolved.node)) {
        const nextVisited = new Set(visited);
        nextVisited.add(resolved.node);
        const nextBindings = bindTypeParameters(resolved.node, unwrapped.typeArguments, typeBindings);

        return resolvesToWideObjectArray(resolved.node.typeAnnotation, nextVisited, nextBindings);
      }
    }
  }

  return false;
}

function entityNameSegments(
  node: ESTree.TSTypeName | ESTree.TSTypeQueryExprName,
): readonly string[] | null {
  if (node.type === "Identifier") {
    return [node.name];
  }

  if (node.type === "TSQualifiedName") {
    const left = entityNameSegments(node.left);

    if (left === null) {
      return null;
    }

    return [...left, node.right.name];
  }

  return null;
}

function isImportedEffectSchemaNamespace(variable: Variable): boolean {
  const definition = variable.defs[0];

  if (definition?.type !== "ImportBinding" || definition.node.parent?.type !== "ImportDeclaration") {
    return false;
  }

  const source = definition.node.parent.source.value;

  if (source === "effect/Schema") {
    return (
      definition.node.type === "ImportNamespaceSpecifier" ||
      definition.node.type === "ImportDefaultSpecifier"
    );
  }

  if (source === "effect" && definition.node.type === "ImportSpecifier") {
    return importSpecifierName(definition.node.imported) === "Schema";
  }

  return false;
}

function isImportedEffectRootNamespace(variable: Variable): boolean {
  const definition = variable.defs[0];

  return (
    definition?.type === "ImportBinding" &&
    definition.node.type === "ImportNamespaceSpecifier" &&
    definition.node.parent?.type === "ImportDeclaration" &&
    definition.node.parent.source.value === "effect"
  );
}

function isImportedWideSchemaBinding(variable: Variable): boolean {
  const definition = variable.defs[0];

  return (
    definition?.type === "ImportBinding" &&
    definition.node.type === "ImportSpecifier" &&
    definition.node.parent?.type === "ImportDeclaration" &&
    definition.node.parent.source.value === "effect/Schema" &&
    WIDE_SCHEMA_NAMES.has(importSpecifierName(definition.node.imported))
  );
}

function isEffectRootNamespaceExpression(
  node: ESTree.Expression,
  context: Context,
  visited: ReadonlySet<Variable>,
): boolean {
  const expr = unwrapExpression(node);

  if (expr.type !== "Identifier") {
    return false;
  }

  const variable = findVariable(context.sourceCode.getScope(expr), expr.name);

  if (variable === null || visited.has(variable)) {
    return false;
  }

  if (isImportedEffectRootNamespace(variable)) {
    return true;
  }

  const init = constInitOf(variable);

  if (init === null) {
    return false;
  }

  const nextVisited = new Set(visited);
  nextVisited.add(variable);

  return isEffectRootNamespaceExpression(init, context, nextVisited);
}

function isEffectSchemaNamespaceExpression(
  node: ESTree.Expression,
  context: Context,
  visited: ReadonlySet<Variable>,
): boolean {
  const expr = unwrapExpression(node);

  if (expr.type === "Identifier") {
    const variable = findVariable(context.sourceCode.getScope(expr), expr.name);

    if (variable === null || visited.has(variable)) {
      return false;
    }

    if (isImportedEffectSchemaNamespace(variable)) {
      return true;
    }

    const nextVisited = new Set(visited);
    nextVisited.add(variable);

    const init = constInitOf(variable);

    if (init !== null) {
      return isEffectSchemaNamespaceExpression(init, context, nextVisited);
    }

    const destructured = destructuredPropertyInit(variable, context, nextVisited);

    return (
      destructured !== null &&
      destructured.key === "Schema" &&
      isEffectRootNamespaceExpression(destructured.source, context, nextVisited)
    );
  }

  if (expr.type === "MemberExpression") {
    if (propertyName(expr, context, visited) !== "Schema") {
      return false;
    }

    return isEffectRootNamespaceExpression(expr.object, context, visited);
  }

  return false;
}

function isWideEffectSchemaExpression(
  node: ESTree.Expression,
  context: Context,
  visited: ReadonlySet<Variable>,
): boolean {
  const expr = unwrapExpression(node);

  if (expr.type === "Identifier") {
    const variable = findVariable(context.sourceCode.getScope(expr), expr.name);

    if (variable === null || visited.has(variable)) {
      return false;
    }

    if (isImportedWideSchemaBinding(variable)) {
      return true;
    }

    const nextVisited = new Set(visited);
    nextVisited.add(variable);

    const init = constInitOf(variable);

    if (init !== null) {
      return isWideEffectSchemaExpression(init, context, nextVisited);
    }

    const destructured = destructuredPropertyInit(variable, context, nextVisited);

    if (destructured !== null && WIDE_SCHEMA_NAMES.has(destructured.key)) {
      return isEffectSchemaNamespaceExpression(destructured.source, context, nextVisited);
    }

    return false;
  }

  if (expr.type === "MemberExpression") {
    const prop = propertyName(expr, context, visited);

    return (
      prop !== null &&
      WIDE_SCHEMA_NAMES.has(prop) &&
      isEffectSchemaNamespaceExpression(expr.object, context, visited)
    );
  }

  return false;
}

function resolvesSegmentsToWideEffectSchema(
  rootNode: ESTree.Node,
  segments: readonly string[],
  context: Context,
): boolean {
  const rootName = segments[0];

  if (rootName === undefined) {
    return false;
  }

  const variable = findVariable(context.sourceCode.getScope(rootNode), rootName);

  if (variable === null) {
    return false;
  }

  if (segments.length === 1) {
    if (isImportedWideSchemaBinding(variable)) {
      return true;
    }

    const visited = new Set<Variable>([variable]);
    const init = constInitOf(variable);

    if (init !== null) {
      return isWideEffectSchemaExpression(init, context, visited);
    }

    const destructured = destructuredPropertyInit(variable, context, visited);

    return (
      destructured !== null &&
      WIDE_SCHEMA_NAMES.has(destructured.key) &&
      isEffectSchemaNamespaceExpression(destructured.source, context, visited)
    );
  }

  if (segments.length === 2) {
    const second = segments[1];

    if (second === undefined || !WIDE_SCHEMA_NAMES.has(second)) {
      return false;
    }

    if (isImportedEffectSchemaNamespace(variable)) {
      return true;
    }

    const visited = new Set<Variable>([variable]);
    const init = constInitOf(variable);

    if (init !== null) {
      return isEffectSchemaNamespaceExpression(init, context, visited);
    }

    const destructured = destructuredPropertyInit(variable, context, visited);

    return (
      destructured !== null &&
      destructured.key === "Schema" &&
      isEffectRootNamespaceExpression(destructured.source, context, visited)
    );
  }

  if (segments.length === 3) {
    const third = segments[2];

    return (
      isImportedEffectRootNamespace(variable) &&
      segments[1] === "Schema" &&
      third !== undefined &&
      WIDE_SCHEMA_NAMES.has(third)
    );
  }

  return false;
}

function isTypeIndexKey(
  node: ESTree.TSType,
  visited: ReadonlySet<ESTree.TSTypeAliasDeclaration>,
): boolean {
  const unwrapped = unwrapType(node);

  if (unwrapped.type === "TSLiteralType") {
    return staticStringValue(unwrapped.literal) === "Type";
  }

  if (
    unwrapped.type === "TSTypeReference" &&
    unwrapped.typeName.type === "Identifier" &&
    (unwrapped.typeArguments === null || unwrapped.typeArguments === undefined)
  ) {
    const resolved = findLocalTypeDeclaration(unwrapped, unwrapped.typeName.name);

    if (resolved?.kind === "alias" && !visited.has(resolved.node)) {
      const nextVisited = new Set(visited);
      nextVisited.add(resolved.node);

      return isTypeIndexKey(resolved.node.typeAnnotation, nextVisited);
    }
  }

  return false;
}

function resolvesTypeToWideEffectSchemaQuery(
  node: ESTree.TSType,
  context: Context,
  visited: ReadonlySet<ESTree.TSTypeAliasDeclaration>,
): boolean {
  const unwrapped = unwrapType(node);

  if (unwrapped.type === "TSTypeQuery") {
    const segments = entityNameSegments(unwrapped.exprName);

    return segments !== null && resolvesSegmentsToWideEffectSchema(unwrapped, segments, context);
  }

  if (
    unwrapped.type === "TSTypeReference" &&
    unwrapped.typeName.type === "Identifier" &&
    (unwrapped.typeArguments === null || unwrapped.typeArguments === undefined)
  ) {
    const resolved = findLocalTypeDeclaration(unwrapped, unwrapped.typeName.name);

    if (resolved?.kind === "alias" && !visited.has(resolved.node)) {
      const nextVisited = new Set(visited);
      nextVisited.add(resolved.node);

      return resolvesTypeToWideEffectSchemaQuery(resolved.node.typeAnnotation, context, nextVisited);
    }
  }

  return false;
}

const noWideBoundaryType = defineRule({
  createOnce(context) {
    let hasReflect = false;

    return {
      before() {
        if (!isCheckedFile(context.filename, context.cwd)) {
          return false;
        }

        const sourceText = context.sourceCode.text;
        hasReflect = sourceText.includes("Reflect") || sourceText.includes("\\");
      },
      CallExpression(node) {
        if (hasReflect && isGlobalReflectSet(node.callee, context, new Set())) {
          context.report({
            messageId: "reflectSet",
            node,
          });
        }
      },
      TSArrayType(node) {
        if (resolvesToObjectKeyword(node.elementType, new Set())) {
          context.report({
            messageId: "wideObjectArray",
            node,
          });
        }
      },
      TSIndexedAccessType(node) {
        if (
          isTypeIndexKey(node.indexType, new Set()) &&
          resolvesTypeToWideEffectSchemaQuery(node.objectType, context, new Set())
        ) {
          context.report({
            messageId: "wideSchemaType",
            node,
          });
        }
      },
      TSTypeAliasDeclaration(node) {
        const unwrapped = unwrapType(node.typeAnnotation);

        if (unwrapped.type !== "TSTypeReference" || isBuiltInArrayReference(unwrapped) !== null) {
          return;
        }

        if (resolvesToWideObjectArray(unwrapped, new Set([node]))) {
          context.report({
            messageId: "wideObjectArray",
            node,
          });
        }
      },
      TSTypeQuery(node) {
        const segments = entityNameSegments(node.exprName);

        if (segments === null || segments.length < 2 || segments.at(-1) !== "Type") {
          return;
        }

        if (resolvesSegmentsToWideEffectSchema(node, segments.slice(0, -1), context)) {
          context.report({
            messageId: "wideSchemaType",
            node,
          });
        }
      },
      TSTypeReference(node) {
        const elementType = isBuiltInArrayReference(node);

        if (elementType !== null) {
          if (resolvesToObjectKeyword(elementType, new Set())) {
            context.report({
              messageId: "wideObjectArray",
              node,
            });
          }

          return;
        }

        if (
          node.typeArguments !== null &&
          node.typeArguments !== undefined &&
          !(node.parent?.type === "TSTypeAliasDeclaration" && unwrapType(node.parent.typeAnnotation) === node) &&
          resolvesToWideObjectArray(node, new Set())
        ) {
          context.report({
            messageId: "wideObjectArray",
            node,
          });
        }
      },
    };
  },
  meta: {
    docs: {
      description:
        "Disallow wide boundary types (`object[]`, `Array<object>`, `ReadonlyArray<object>`, `Reflect.set`, and wide Effect schema `.Type` projections) in runtime source.",
    },
    messages: {
      reflectSet:
        "Avoid `Reflect.set` in runtime source. Write through a typed property or map instead.",
      wideObjectArray:
        "Avoid `object[]`, `Array<object>`, or `ReadonlyArray<object>` in runtime source. Define a concrete row, option, or component type instead.",
      wideSchemaType:
        "Avoid projecting `.Type` from `Schema.Unknown`, `Schema.Any`, or `Schema.Object`. Use a concrete Effect schema instead.",
    },
    type: "problem",
  },
});

export default definePlugin({
  meta: { name: "tiger-types" },
  rules: {
    "no-wide-boundary-type": noWideBoundaryType,
  },
});
