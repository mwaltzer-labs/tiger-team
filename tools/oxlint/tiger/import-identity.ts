import type { Context, Definition, ESTree, Scope, Variable } from "@oxlint/plugins";

import { findVariable, importSpecifierName } from "./rule-helpers.ts";

export interface ImportIdentity {
  readonly module: string;
  readonly name: string | null;
}

export interface ImportIdentityOptions {
  readonly unwrapExpression: (node: ESTree.Expression) => ESTree.Expression;
  readonly readModuleString: (node: ESTree.Expression) => string | null;
  readonly readPropertyName: (node: ESTree.MemberExpression) => string | null | undefined;
  readonly readPropertyKeyName: (node: ESTree.BindingProperty) => string | null | undefined;
  readonly resolveNamespaceModule: (
    namespace: ImportIdentity,
    accessKind: "member" | "pattern",
  ) => string | null;
}

export type ImportIdentityResolver = (
  expression: ESTree.Expression,
  scope: Scope | null,
  context: Context,
  seen?: Set<Definition["node"]>,
) => ImportIdentity | null;

export type RequireFunctionChecker = (
  expression: ESTree.Expression,
  scope: Scope | null,
  context: Context,
  visited?: Set<Definition["node"]>,
) => boolean;

export interface ImportIdentityContext {
  readonly importIdentity: ImportIdentityResolver;
  readonly isRequireFunction: RequireFunctionChecker;
}

export const isStableVariable = (variable: Variable): boolean =>
  variable.references.every((reference) => !reference.isWrite() || reference.init);

export const createImportIdentityContext = (
  options: ImportIdentityOptions,
): ImportIdentityContext => {
  const importBindingIdentity = (definition: Definition): ImportIdentity | null => {
    const { parent } = definition.node;

    if (definition.type !== "ImportBinding" || parent?.type !== "ImportDeclaration") {
      return null;
    }

    const module = options.readModuleString(parent.source);

    if (module === null) {
      return null;
    }

    return {
      module,
      name:
        definition.node.type === "ImportSpecifier"
          ? importSpecifierName(definition.node.imported)
          : null,
    };
  };

  const requireFunction: RequireFunctionChecker = (
    candidate,
    candidateScope,
    context,
    visited = new Set<Definition["node"]>(),
  ): boolean => {
    const requireBinding = (name: string, bindingScope: Scope | null): boolean => {
      const variable = findVariable(bindingScope, name);

      if (variable === null) {
        return name === "require";
      }

      const [definition] = variable.defs;

      if (
        definition?.type !== "Variable" ||
        definition.node.type !== "VariableDeclarator" ||
        definition.node.init === null ||
        !isStableVariable(variable) ||
        visited.has(definition.node)
      ) {
        return false;
      }

      visited.add(definition.node);

      const declarationScope = context.sourceCode.getScope(definition.node);

      if (definition.node.id.type === "ObjectPattern") {
        const initializer = options.unwrapExpression(definition.node.init);

        return (
          initializer.type === "Identifier" &&
          initializer.name === "module" &&
          findVariable(declarationScope, "module") === null &&
          definition.node.id.properties.some(
            (property) =>
              property.type === "Property" &&
              property.value.type === "Identifier" &&
              property.value.name === name &&
              options.readPropertyKeyName(property) === "require",
          )
        );
      }

      if (definition.node.id.type !== "Identifier") {
        return false;
      }

      return requireFunction(definition.node.init, declarationScope, context, visited);
    };

    const target = options.unwrapExpression(candidate);

    if (target.type === "Identifier") {
      return requireBinding(target.name, candidateScope);
    }

    if (target.type === "MemberExpression") {
      return (
        options.readPropertyName(target) === "require" &&
        target.object.type === "Identifier" &&
        target.object.name === "module" &&
        findVariable(candidateScope, "module") === null
      );
    }

    if (target.type === "CallExpression") {
      const identity = importIdentity(target.callee, candidateScope, context, visited);

      return (
        identity?.name === "createRequire" &&
        (identity.module === "module" || identity.module === "node:module")
      );
    }

    return false;
  };

  const importIdentity: ImportIdentityResolver = (
    expression,
    scope,
    context,
    seen = new Set<Definition["node"]>(),
  ): ImportIdentity | null => {
    const loadedModuleIdentity = (
      candidate: ESTree.Expression,
      candidateScope: Scope | null,
    ): ImportIdentity | null => {
      const target = options.unwrapExpression(candidate);

      if (target.type === "AwaitExpression") {
        return loadedModuleIdentity(target.argument, candidateScope);
      }

      if (target.type === "ImportExpression") {
        const module = options.readModuleString(target.source);

        return module === null ? null : { module, name: null };
      }

      if (target.type !== "CallExpression") {
        return null;
      }

      const [argument] = target.arguments;

      if (
        argument === undefined ||
        argument.type === "SpreadElement" ||
        !requireFunction(target.callee, candidateScope, context)
      ) {
        return null;
      }

      const module = options.readModuleString(argument);

      return module === null ? null : { module, name: null };
    };

    const importIdentityForPattern = (
      name: string,
      pattern: ESTree.ObjectPattern,
      initializer: ESTree.Expression,
      patternScope: Scope | null,
    ): ImportIdentity | null => {
      const property = pattern.properties.find(
        (item) =>
          item.type === "Property" &&
          item.value.type === "Identifier" &&
          item.value.name === name,
      );

      if (property?.type !== "Property") {
        return null;
      }

      const imported = options.readPropertyKeyName(property);
      const namespace = importIdentity(initializer, patternScope, context, seen);

      if (namespace === null || imported === null || imported === undefined) {
        return null;
      }

      const module = options.resolveNamespaceModule(namespace, "pattern");

      return module === null ? null : { module, name: imported };
    };

    const importIdentityForVariable = (
      name: string,
      variable: Variable,
    ): ImportIdentity | null => {
      const [definition] = variable.defs;

      if (definition === undefined || seen.has(definition.node)) {
        return null;
      }

      seen.add(definition.node);

      const imported = importBindingIdentity(definition);

      if (imported !== null) {
        return imported;
      }

      if (
        definition.type !== "Variable" ||
        definition.node.type !== "VariableDeclarator" ||
        !isStableVariable(variable) ||
        definition.node.init === null
      ) {
        return null;
      }

      const initializer = definition.node.init;
      const declarationScope = context.sourceCode.getScope(definition.node);

      if (definition.node.id.type === "ObjectPattern") {
        return importIdentityForPattern(name, definition.node.id, initializer, declarationScope);
      }

      return importIdentity(initializer, declarationScope, context, seen);
    };

    const loadedModule = loadedModuleIdentity(expression, scope);

    if (loadedModule !== null) {
      return loadedModule;
    }

    const value = options.unwrapExpression(expression);

    if (value.type === "Identifier") {
      const variable = findVariable(scope, value.name);

      return variable === null ? null : importIdentityForVariable(value.name, variable);
    }

    if (value.type === "MemberExpression") {
      const object = importIdentity(value.object, scope, context, seen);
      const name = options.readPropertyName(value);

      if (object === null || name === null || name === undefined) {
        return null;
      }

      const module = options.resolveNamespaceModule(object, "member");

      return module === null ? null : { module, name };
    }

    return null;
  };

  return { importIdentity, isRequireFunction: requireFunction };
};

export const createImportIdentityResolver = (
  options: ImportIdentityOptions,
): ImportIdentityResolver => createImportIdentityContext(options).importIdentity;
