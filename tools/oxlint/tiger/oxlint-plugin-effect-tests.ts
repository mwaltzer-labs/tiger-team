import { definePlugin, defineRule } from "@oxlint/plugins";
import type { Context, ESTree, Scope, Variable } from "@oxlint/plugins";

const TEST_FILE_PATTERN = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;

const EFFECT_RUNTIME_METHODS = new Set([
  "runCallback",
  "runCallbackWith",
  "runFork",
  "runForkWith",
  "runPromise",
  "runPromiseExit",
  "runPromiseExitWith",
  "runPromiseWith",
  "runSync",
  "runSyncExit",
  "runSyncExitWith",
  "runSyncWith",
]);

const RUNTIME_NAMESPACES = new Set(["Effect", "ManagedRuntime"]);

const MODULE_NAMESPACES = new Map([
  ["effect", "effect"],
  ["effect/Effect", "Effect"],
  ["effect/ManagedRuntime", "ManagedRuntime"],
]);

const stringValue = (node: ESTree.Node): string | undefined => {
  if (node.type === "Literal") {
    return String(node.value);
  }

  return node.type === "TemplateLiteral" && node.expressions.length === 0
    ? (node.quasis[0]?.value.cooked ?? undefined)
    : undefined;
};

const keyName = (key: ESTree.Node, computed: boolean): string | undefined =>
  key.type === "Identifier" && !computed ? key.name : stringValue(key);

const manualRunnerName = (namespace: string | undefined, method: string | undefined): string | undefined =>
  method !== undefined &&
  ((namespace === "Effect" && EFFECT_RUNTIME_METHODS.has(method)) ||
    (namespace === "ManagedRuntime" && method === "make"))
    ? `${namespace}.${method}`
    : undefined;

const variableOf = (name: string, scope: Scope | null): Variable | undefined =>
  scope === null ? undefined : (scope.set.get(name) ?? variableOf(name, scope.upper));

const memberNamespace = (namespace: string | undefined, key: string | undefined) =>
  namespace === "effect" && key !== undefined && RUNTIME_NAMESPACES.has(key) ? key : undefined;

const patternNamespace = (
  pattern: ESTree.Node,
  name: string,
  namespace: string | undefined,
): string | undefined => {
  if (pattern.type === "Identifier") {
    return pattern.name === name ? namespace : undefined;
  }

  if (pattern.type === "AssignmentPattern") {
    return patternNamespace(pattern.left, name, namespace);
  }

  if (pattern.type !== "ObjectPattern") {
    return undefined;
  }

  return pattern.properties
    .map((property) =>
      property.type === "Property"
        ? patternNamespace(property.value, name, memberNamespace(namespace, keyName(property.key, property.computed)))
        : undefined,
    )
    .find((found) => found !== undefined);
};

const writeSource = (identifier: ESTree.Node) => {
  let pattern = identifier;

  while (
    pattern.parent?.type === "ObjectPattern" ||
    pattern.parent?.type === "Property" ||
    pattern.parent?.type === "AssignmentPattern"
  ) {
    pattern = pattern.parent;
  }

  const { parent } = pattern;

  if (parent?.type === "AssignmentExpression") {
    return { pattern, value: parent.right };
  }

  return parent?.type === "VariableDeclarator" && parent.init !== null ? { pattern, value: parent.init } : undefined;
};

const importNamespace = (specifier: ESTree.Node): string | undefined => {
  if (specifier.parent?.type !== "ImportDeclaration") {
    return undefined;
  }

  const namespace = MODULE_NAMESPACES.get(specifier.parent.source.value);

  if (specifier.type === "ImportNamespaceSpecifier") {
    return namespace;
  }

  return specifier.type === "ImportSpecifier"
    ? memberNamespace(namespace, keyName(specifier.imported, false))
    : undefined;
};

const namespaceOf = (
  node: ESTree.Expression,
  context: Context,
  seen: ReadonlySet<Variable> = new Set(),
): string | undefined => {
  if (node.type === "AwaitExpression") {
    return namespaceOf(node.argument, context, seen);
  }

  if (
    node.type === "ChainExpression" ||
    node.type === "ParenthesizedExpression" ||
    node.type === "TSAsExpression" ||
    node.type === "TSInstantiationExpression" ||
    node.type === "TSNonNullExpression" ||
    node.type === "TSSatisfiesExpression" ||
    node.type === "TSTypeAssertion"
  ) {
    return namespaceOf(node.expression, context, seen);
  }

  if (node.type === "ImportExpression") {
    return MODULE_NAMESPACES.get(stringValue(node.source) ?? "");
  }

  if (node.type === "MemberExpression") {
    return memberNamespace(namespaceOf(node.object, context, seen), keyName(node.property, node.computed));
  }

  if (node.type !== "Identifier") {
    return undefined;
  }

  const variable = variableOf(node.name, context.sourceCode.getScope(node));
  const definition = variable?.defs[0];

  if (variable === undefined || definition === undefined) {
    return RUNTIME_NAMESPACES.has(node.name) ? node.name : undefined;
  }

  if (definition.type === "ImportBinding") {
    return importNamespace(definition.node);
  }

  if (seen.has(variable)) {
    return undefined;
  }

  const visited = new Set(seen).add(variable);

  return variable.references
    .filter((reference) => reference.isWrite())
    .map((reference) => {
      const source = writeSource(reference.identifier);

      return source === undefined
        ? undefined
        : patternNamespace(source.pattern, node.name, namespaceOf(source.value, context, visited));
    })
    .find((found) => found !== undefined);
};

const noManualEffectRuntimeInTests = defineRule({
  createOnce(context) {
    const check = (node: ESTree.Node, namespace: string | undefined, key: string | undefined) => {
      if (manualRunnerName(namespace, key) !== undefined) {
        context.report({ messageId: "manualRunner", node });
      }
    };

    const checkPattern = (pattern: ESTree.Node, namespace: string | undefined) => {
      if (pattern.type === "AssignmentPattern") {
        checkPattern(pattern.left, namespace);
      }

      if (pattern.type !== "ObjectPattern") {
        return;
      }

      for (const property of pattern.properties) {
        if (property.type === "Property") {
          const key = keyName(property.key, property.computed);
          check(property, namespace, key);
          checkPattern(property.value, memberNamespace(namespace, key));
        }
      }
    };

    return {
      before() {
        if (!TEST_FILE_PATTERN.test(context.filename)) {
          return false;
        }
      },
      AssignmentExpression(node) {
        if (node.left.type !== "ObjectPattern") {
          return;
        }

        checkPattern(node.left, namespaceOf(node.right, context));
      },
      ImportDeclaration(node) {
        const namespace = MODULE_NAMESPACES.get(node.source.value);

        if (namespace === undefined) {
          return;
        }

        for (const specifier of node.specifiers) {
          if (specifier.type === "ImportSpecifier" && specifier.importKind !== "type" && node.importKind !== "type") {
            check(specifier, namespace, keyName(specifier.imported, false));
          }
        }
      },
      MemberExpression(node) {
        const key = keyName(node.property, node.computed);

        if (key === undefined || (!EFFECT_RUNTIME_METHODS.has(key) && key !== "make")) {
          return;
        }

        check(node, namespaceOf(node.object, context), key);
      },
      VariableDeclarator(node) {
        if (
          node.init !== null &&
          (node.id.type === "ObjectPattern" || node.id.type === "AssignmentPattern")
        ) {
          checkPattern(node.id, namespaceOf(node.init, context));
        }
      },
    };
  },
  meta: {
    docs: {
      description:
        "Disallow manually creating or running Effect runtimes in tests; use @effect/vitest.",
    },
    messages: {
      manualRunner:
        "Tests cannot run Effects by hand. Effect.run* and ManagedRuntime.make skip the test runtime's scope, clock, and layer cleanup. Fix: write the test with `it.effect(...)` or `it.layer(layer)(...)` from `@effect/vitest`.",
    },
    type: "problem",
  },
});

export default definePlugin({
  meta: { name: "effect-tests" },
  rules: { "no-manual-effect-runtime-in-tests": noManualEffectRuntimeInTests },
});
