// @effect-diagnostics nodeBuiltinImport:off -- This Oxlint plugin runs as Node tooling and reads repository files directly.
import path from "node:path";

import { definePlugin, defineRule } from "@oxlint/plugins";
import type {
  Context,
  Definition,
  ESTree,
  Reference,
  Scope,
  Variable,
} from "@oxlint/plugins";

import {
  createImportIdentityResolver,
  isStableVariable,
} from "./import-identity.ts";
import type { ImportIdentity } from "./import-identity.ts";
import { getFileImportIndex } from "./rule-helpers.ts";

const budgetMessage = (what: string, why: string, fix: string) =>
  `${what}. ${why}. Fix: ${fix}.`;

type NodeOfType<Type extends ESTree.Node["type"]> = Extract<
  ESTree.Node,
  { type: Type }
>;

type IdentifierNode = NodeOfType<"Identifier">;

type ReturnStatementNode = NodeOfType<"ReturnStatement">;

type FunctionThunk = ESTree.ArrowFunctionExpression | ESTree.Function;

const repoRoot = path.resolve(import.meta.dirname, "../../..");

const workspacePathCache = new Map<string, string>();

const workspacePath = (filename: string) => {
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
};

const isRuntimeSource = (filename: string) =>
  /^(?:apps|packages)\/[^/]+\/src\/.+/u.test(filename);

const unwrapExpression = (node: ESTree.Expression): ESTree.Expression => {
  if (
    node.type === "ParenthesizedExpression" ||
    node.type === "ChainExpression" ||
    node.type === "TSAsExpression" ||
    node.type === "TSNonNullExpression" ||
    node.type === "TSSatisfiesExpression" ||
    node.type === "TSInstantiationExpression" ||
    node.type === "TSTypeAssertion"
  ) {
    return unwrapExpression(node.expression);
  }

  return node;
};

const staticPropertyName = (node: ESTree.MemberExpression): string | null => {
  if (!node.computed) {
    return node.property.type === "Identifier" ? node.property.name : null;
  }

  return staticString(node.property);
};

const staticPropertyKeyName = (
  node: ESTree.ObjectProperty | ESTree.ObjectMethodProperty | ESTree.BindingProperty
): string | null => {
  if (!node.computed && node.key.type === "Identifier") {
    return node.key.name;
  }

  return staticString(node.key);
};

const stringValue = (node: ESTree.Expression): string | null =>
  staticString(unwrapExpression(node));

const staticString = (expression: ESTree.Node): string | null => {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- ESTree Literal also represents numbers and booleans, so contract names need a string check.
  if (expression.type === "Literal" && typeof expression.value === "string") {
    return expression.value;
  }

  if (
    expression.type === "TemplateLiteral" &&
    expression.expressions.length === 0
  ) {
    return (
      expression.quasis[0]?.value.cooked ??
      expression.quasis[0]?.value.raw ??
      null
    );
  }

  return null;
};

const variableOf = (name: string, scope: Scope | null): Variable | undefined =>
  scope === null
    ? undefined
    : (scope.set.get(name) ?? variableOf(name, scope.upper));

const declarationOf = (
  name: string,
  scope: Scope | null
): Definition | undefined => variableOf(name, scope)?.defs[0];

const importedName = (node: ESTree.ImportSpecifier) =>
  node.imported.type === "Identifier"
    ? node.imported.name
    : node.imported.value;

const nestedNamespaces = new Set(["Effect", "Schema", "SchemaParser"]);

const importIdentity = createImportIdentityResolver({
  unwrapExpression,
  readModuleString: stringValue,
  readPropertyName: staticPropertyName,
  readPropertyKeyName: staticPropertyKeyName,
  resolveNamespaceModule: (namespace, accessKind) => {
    if (namespace.name === null) {
      return namespace.module;
    }

    if (!nestedNamespaces.has(namespace.name)) {
      return null;
    }

    return accessKind === "member" && namespace.name === "Effect"
      ? namespace.module
      : `${namespace.module}/${namespace.name}`;
  },
});

const isEffectCall = (
  node: ESTree.Node,
  member: string,
  context: Context
) => {
  if (node.type !== "CallExpression") {
    return false;
  }

  const callee = unwrapExpression(node.callee);

  if (callee.type === "Identifier") {
    const scope = context.sourceCode.getScope(node);
    const identity = importIdentity(callee, scope, context);

    return (
      identity !== null &&
      (identity.module === "effect" || identity.module.startsWith("effect/")) &&
      identity.name === member
    );
  }

  if (
    callee.type !== "MemberExpression" ||
    staticPropertyName(callee) !== member
  ) {
    return false;
  }

  const scope = context.sourceCode.getScope(node);
  const identity = importIdentity(callee.object, scope, context);

  return (
    identity !== null &&
    (identity.module === "effect" || identity.module.startsWith("effect/")) &&
    (identity.name === "Effect" || identity.name === null)
  );
};

const isAnyEffectCall = (
  node: ESTree.CallExpression,
  members: ReadonlySet<string>,
  context: Context
) => {
  const callee = unwrapExpression(node.callee);

  if (callee.type === "Identifier") {
    const scope = context.sourceCode.getScope(node);
    const identity = importIdentity(callee, scope, context);

    return (
      identity !== null &&
      (identity.module === "effect" || identity.module.startsWith("effect/")) &&
      identity.name !== null &&
      members.has(identity.name)
    );
  }

  if (callee.type !== "MemberExpression") {
    return false;
  }

  const member = staticPropertyName(callee);

  if (member === null || !members.has(member)) {
    return false;
  }

  const scope = context.sourceCode.getScope(node);
  const identity = importIdentity(callee.object, scope, context);

  return (
    identity !== null &&
    (identity.module === "effect" || identity.module.startsWith("effect/")) &&
    (identity.name === "Effect" || identity.name === null)
  );
};

const flagModules = new Set(["@tiger/core/flags", "@tiger/flags"]);

const cacheConstructors = new Set([
  "cached",
  "cachedWithTTL",
  "cachedInvalidateWithTTL",
]);

const isAlchemyModule = (module: string) =>
  module.startsWith("alchemy") || module.startsWith("@alchemy.run/");

const isInitializationCall = (
  node: ESTree.CallExpression,
  context: Context
) => {
  const scope = context.sourceCode.getScope(node);
  const identity = importIdentity(node.callee, scope, context);

  if (identity !== null && isAlchemyModule(identity.module)) {
    return true;
  }

  if (node.callee.type !== "MemberExpression") {
    return false;
  }

  const object = importIdentity(node.callee.object, scope, context);

  return (
    object !== null &&
    ((object.module === "effect" && object.name === "Layer") ||
      object.module === "effect/Layer" ||
      isAlchemyModule(object.module))
  );
};

const isFetchFunction = (node: FunctionThunk) => {
  const { parent } = node;

  return (
    (node.type === "FunctionDeclaration" && node.id?.name === "fetch") ||
    (parent?.type === "VariableDeclarator" &&
      parent.id.type === "Identifier" &&
      parent.id.name === "fetch") ||
    (parent?.type === "Property" &&
      parent.key.type === "Identifier" &&
      parent.key.name === "fetch")
  );
};

const isEffectThunk = (node: FunctionThunk, context: Context) => {
  const { parent } = node;

  return (
    parent?.type === "CallExpression" &&
    (isEffectCall(parent, "gen", context) ||
      (parent.callee.type === "CallExpression" &&
        isEffectCall(parent.callee, "fn", context)) ||
      isEffectCall(parent, "fnUntraced", context))
  );
};

const isEffectFunctionCall = (call: ESTree.CallExpression, context: Context) =>
  isEffectCall(call, "fn", context) ||
  isEffectCall(call, "fnUntraced", context) ||
  (call.callee.type === "CallExpression" && isEffectCall(call.callee, "fn", context));

const isEffectFnMethod = (node: FunctionThunk, context: Context) => {
  const call = node.parent;

  return (
    call?.type === "CallExpression" &&
    call.parent?.type === "Property" &&
    call.parent.value === call &&
    isEffectFunctionCall(call, context)
  );
};

const isSharedConstruction = (node: ESTree.Node, context: Context) => {
  let current: ESTree.Node | null = node.parent;

  while (current !== null) {
    if (
      current.type === "CallExpression" &&
      isInitializationCall(current, context)
    ) {
      return true;
    }

    if (
      isFunctionNode(current) &&
      isEffectFnMethod(current, context)
    ) {
      return false;
    }

    if (
      isFunctionNode(current) &&
      !isEffectThunk(current, context)
    ) {
      if (isFetchFunction(current)) {
        return false;
      }

      const scope = context.sourceCode.getScope(current);

      if (scope.upper?.type !== "module" && scope.upper?.type !== "global") {
        return false;
      }
    }

    current = current.parent;
  }

  return true;
};

const noSharedPendingCache = defineRule({
  createOnce(context) {
    let active = false;

    return {
      before() {
        active = false;

        if (!isRuntimeSource(workspacePath(context.filename))) {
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

        if (
          isAnyEffectCall(node, cacheConstructors, context) &&
          isSharedConstruction(node, context)
        ) {
          context.report({ messageId: "pendingCache", node });
        }
      },
    };
  },
  meta: {
    docs: {
      description:
        "Keep pending request work out of shared initialization caches.",
    },
    messages: {
      pendingCache:
        "Effect.cached* at this scope shares pending work across requests. One request's interruption or failure then reaches every caller waiting on it. Fix: cache completed values only at module, service, or Worker initialization scope, or move the cache into the request; a scoped exception names its lifetime with `-- <reason>`.",
    },
    type: "problem",
  },
});

const isNodeWithin = (node: ESTree.Node, ancestor: ESTree.Node) => {
  let current: ESTree.Node | null = node;

  while (current !== null) {
    if (current === ancestor) {
      return true;
    }

    current = current.parent;
  }

  return false;
};

const isCapturedValue = (
  expression: ESTree.Expression,
  thunk: FunctionThunk,
  context: Context,
  seen = new Set<Definition["node"]>()
): boolean => {
  const value = unwrapExpression(expression);

  if (value.type === "Identifier") {
    const definition = declarationOf(
      value.name,
      context.sourceCode.getScope(value)
    );

    if (definition === undefined) {
      return true;
    }

    if (seen.has(definition.node)) {
      return false;
    }

    seen.add(definition.node);

    if (!isNodeWithin(definition.node, thunk)) {
      return true;
    }

    if (definition.node.type === "VariableDeclarator") {
      return definition.node.init === null
        ? false
        : isCapturedValue(definition.node.init, thunk, context, seen);
    }

    const defaultedParameter = thunk.params.find(
      (parameter): parameter is ESTree.AssignmentPattern =>
        parameter.type === "AssignmentPattern" &&
        parameter.left.type === "Identifier" &&
        parameter.left.name === value.name
    );

    return defaultedParameter === undefined
      ? false
      : isCapturedValue(defaultedParameter.right, thunk, context, seen);
  }

  if (value.type === "ThisExpression") {
    return true;
  }

  if (value.type === "MemberExpression") {
    if (value.object.type === "ThisExpression") {
      return true;
    }

    return isCapturedValue(value.object, thunk, context, seen);
  }

  return false;
};

const returnsCapturedHandle = (node: ESTree.Node, context: Context) => {
  if (node.type !== "CallExpression" || !isEffectCall(node, "sync", context)) {
    return false;
  }

  const [argument] = node.arguments;

  const thunk =
    argument === undefined || argument.type === "SpreadElement"
      ? null
      : unwrapExpression(argument);

  if (
    thunk === null ||
    (thunk.type !== "ArrowFunctionExpression" &&
      thunk.type !== "FunctionExpression") ||
    thunk.body === null
  ) {
    return false;
  }

  if (thunk.body.type !== "BlockStatement") {
    return isCapturedValue(thunk.body, thunk, context);
  }

  const returns = thunk.body.body.filter(
    (statement): statement is ReturnStatementNode =>
      statement.type === "ReturnStatement"
  );

  const [returned] = returns;

  return (
    returns.length === 1 &&
    returned !== undefined &&
    returned.argument !== null &&
    isCapturedValue(returned.argument, thunk, context)
  );
};

const acquireReleaseConstructsInAcquireBody = defineRule({
  createOnce(context) {
    let active = false;

    return {
      before() {
        active = false;
      },
      Program(node) {
        const index = getFileImportIndex(node, context.sourceCode.text);
        active = index.hasDynamicLoader || index.hasEffectModule;
      },
      CallExpression(node) {
        if (!active || !isEffectCall(node, "acquireRelease", context)) {
          return;
        }

        const [acquire] = node.arguments;

        if (acquire === undefined || acquire.type === "SpreadElement") {
          return;
        }

        const expression = unwrapExpression(acquire);

        if (
          isEffectCall(expression, "succeed", context) ||
          returnsCapturedHandle(expression, context)
        ) {
          context.report({ messageId: "eagerAcquire", node: acquire });
        }
      },
    };
  },
  meta: {
    docs: {
      description:
        "Construct a resource inside the Effect.acquireRelease acquire Effect, not before it.",
    },
    messages: {
      eagerAcquire:
        "This acquire returns a resource built before acquire runs. An interruption in between leaks it, because release never sees it. Fix: build the resource inside acquire, for example `Effect.sync(() => new Pool(options))` or `Effect.tryPromise(...)`, not `Effect.succeed(handle)` or `Effect.sync(() => handle)`.",
    },
    type: "problem",
  },
});

const isModuleScopedVar = (node: ESTree.Node) => {
  let current = node.parent;

  while (current !== null && current.type !== "Program") {
    if (
      current.type === "ArrowFunctionExpression" ||
      current.type === "FunctionDeclaration" ||
      current.type === "FunctionExpression" ||
      current.type === "StaticBlock" ||
      current.type === "TSDeclareFunction" ||
      current.type === "TSModuleBlock"
    ) {
      return false;
    }

    current = current.parent;
  }

  return current?.type === "Program";
};

const mutableContainerConstructors = new Set([
  "Array",
  "BigInt64Array",
  "BigUint64Array",
  "DataView",
  "Float32Array",
  "Float64Array",
  "Headers",
  "Int16Array",
  "Int32Array",
  "Int8Array",
  "Map",
  "Set",
  "URLSearchParams",
  "Uint16Array",
  "Uint32Array",
  "Uint8Array",
  "Uint8ClampedArray",
  "WeakMap",
  "WeakSet",
]);

const mutableContainerMethods = new Set([
  "add",
  "append",
  "clear",
  "copyWithin",
  "delete",
  "fill",
  "pop",
  "push",
  "reverse",
  "set",
  "shift",
  "sort",
  "splice",
  "unshift",
]);

const objectMutatingMethods = new Set([
  "assign",
  "defineProperties",
  "defineProperty",
  "setPrototypeOf",
]);

const reflectMutatingMethods = new Set([
  "defineProperty",
  "deleteProperty",
  "set",
  "setPrototypeOf",
]);

const isUnshadowedGlobal = (
  node: ESTree.Expression,
  name: string,
  scope: Scope | null
) => {
  const value = unwrapExpression(node);

  if (value.type !== "Identifier" || value.name !== name) {
    return false;
  }

  const variable = variableOf(name, scope);

  return variable === undefined || variable.defs.length === 0;
};

const isMutableContainerInit = (
  node: ESTree.Expression,
  scope: Scope | null
): boolean => {
  const value = unwrapExpression(node);

  if (value.type === "ObjectExpression" || value.type === "ArrayExpression") {
    return true;
  }

  if (value.type === "NewExpression") {
    const callee = unwrapExpression(value.callee);

    if (
      callee.type !== "Identifier" ||
      !mutableContainerConstructors.has(callee.name)
    ) {
      return false;
    }

    return isUnshadowedGlobal(callee, callee.name, scope);
  }

  if (value.type !== "CallExpression") {
    return false;
  }

  if (isUnshadowedGlobal(value.callee, "Array", scope)) {
    return true;
  }

  if (
    isMemberCall(value, "from") ||
    isMemberCall(value, "of")
  ) {
    return (
      value.callee.object.type !== "Super" &&
      isUnshadowedGlobal(value.callee.object, "Array", scope)
    );
  }

  if (
    isMemberCall(value, "create") ||
    isMemberCall(value, "fromEntries") ||
    isMemberCall(value, "assign")
  ) {
    return (
      value.callee.object.type !== "Super" &&
      isUnshadowedGlobal(value.callee.object, "Object", scope)
    );
  }

  return false;
};

const unwrapParent = (node: ESTree.Node): ESTree.Node => {
  let current = node;
  let ancestor = current.parent;

  while (ancestor !== null && isTransparentWrapper(ancestor, current)) {
    current = ancestor;
    ancestor = current.parent;
  }

  return current;
};

const isWriteTarget = (node: ESTree.Node): boolean => {
  const current = unwrapParent(node);
  const { parent } = current;

  if (parent === null) {
    return false;
  }

  if (parent.type === "AssignmentExpression") {
    return parent.left === current;
  }

  if (parent.type === "UpdateExpression") {
    return parent.argument === current;
  }

  if (parent.type === "UnaryExpression") {
    return parent.operator === "delete" && parent.argument === current;
  }

  if (parent.type === "ForInStatement" || parent.type === "ForOfStatement") {
    return parent.left === current;
  }

  if (parent.type === "AssignmentPattern") {
    return parent.left === current && isWriteTarget(parent);
  }

  if (parent.type === "RestElement") {
    return parent.argument === current && isWriteTarget(parent);
  }

  if (parent.type === "ArrayPattern") {
    return isWriteTarget(parent);
  }

  if (
    parent.type === "Property" &&
    parent.value === current &&
    parent.parent?.type === "ObjectPattern"
  ) {
    return isWriteTarget(parent.parent);
  }

  return false;
};

const isMutatingTargetCall = (
  node: ESTree.Node,
  context: Context
): boolean => {
  const current = unwrapParent(node);
  const { parent } = current;

  if (parent?.type !== "CallExpression" || parent.arguments[0] !== current) {
    return false;
  }

  const callee = unwrapExpression(parent.callee);

  if (callee.type !== "MemberExpression" || callee.object.type === "Super") {
    return false;
  }

  const method = staticPropertyName(callee);

  if (method === null) {
    return false;
  }

  const scope = context.sourceCode.getScope(parent);

  return (
    (objectMutatingMethods.has(method) &&
      isUnshadowedGlobal(callee.object, "Object", scope)) ||
    (reflectMutatingMethods.has(method) &&
      isUnshadowedGlobal(callee.object, "Reflect", scope))
  );
};

const isReferenceMutated = (
  identifier: ESTree.Node,
  context: Context
): boolean => {
  let current = unwrapParent(identifier);

  if (isMutatingTargetCall(current, context)) {
    return true;
  }

  while (
    current.parent?.type === "MemberExpression" &&
    current.parent.object === current
  ) {
    const member = current.parent;
    const wrapped = unwrapParent(member);

    if (isWriteTarget(member) || isMutatingTargetCall(member, context)) {
      return true;
    }

    if (
      wrapped.parent?.type === "CallExpression" &&
      wrapped.parent.callee === wrapped
    ) {
      const method = staticPropertyName(member);

      if (method !== null && mutableContainerMethods.has(method)) {
        return true;
      }
    }

    current = wrapped;
  }

  return false;
};

const isVariableMutated = (
  variable: Variable,
  context: Context,
  seen = new Set<Variable>()
): boolean => {
  if (seen.has(variable)) {
    return false;
  }

  seen.add(variable);

  for (const reference of variable.references) {
    if (reference.init) {
      continue;
    }

    if (isReferenceMutated(reference.identifier, context)) {
      return true;
    }

    const wrapped = unwrapParent(reference.identifier);
    const { parent } = wrapped;

    if (
      parent?.type === "VariableDeclarator" &&
      parent.init === wrapped &&
      parent.id.type === "Identifier"
    ) {
      const alias = variableOf(
        parent.id.name,
        context.sourceCode.getScope(parent)
      );

      if (alias !== undefined && isVariableMutated(alias, context, seen)) {
        return true;
      }
    }
  }

  return false;
};

const noModuleLevelMutableState = defineRule({
  createOnce(context) {
    return {
      before() {
        if (!isRuntimeSource(workspacePath(context.filename))) {
          return false;
        }
      },
      VariableDeclaration(node) {
        const scope = context.sourceCode.getScope(node);

        if (node.kind === "let" || node.kind === "var") {
          const moduleScoped =
            node.kind === "let"
              ? scope.type === "module" || scope.type === "global"
              : isModuleScopedVar(node);

          if (moduleScoped) {
            context.report({ messageId: "moduleState", node });
          }

          return;
        }

        if (scope.type !== "module" && scope.type !== "global") {
          return;
        }

        for (const declarator of node.declarations) {
          if (
            declarator.id.type !== "Identifier" ||
            declarator.init === null ||
            !isMutableContainerInit(declarator.init, scope)
          ) {
            continue;
          }

          const variable = variableOf(declarator.id.name, scope);

          if (variable !== undefined && isVariableMutated(variable, context)) {
            context.report({ messageId: "moduleContainer", node: declarator });
          }
        }
      },
    };
  },
  meta: {
    docs: {
      description:
        "Keep mutable state out of module-level let, var, and mutated const container bindings.",
    },
    messages: {
      moduleContainer:
        "Module-level const container is mutated after declaration and holds state that outlives one request. Every request a Worker isolate or server process handles shares it, so one request's state leaks into the next. Fix: keep the state in a `Ref` inside a Layer, a Durable Object, or a value passed explicitly.",
      moduleState:
        "Module-level let and var hold state that outlives one request. Every request a Worker isolate or server process handles shares it, so one request's state leaks into the next. Fix: keep the state in a `Ref` inside a Layer, a Durable Object, or the database.",
    },
    type: "problem",
  },
});

const waitingConstructors = new Map([
  ["Deferred", new Set(["make", "makeUnsafe"])],
  ["Cache", new Set(["make", "makeWith"])],
  ["Ref", new Set(["make", "makeUnsafe"])],
  ["Semaphore", new Set(["make", "makeUnsafe"])],
  ["Queue", new Set(["make", "bounded", "unbounded", "dropping", "sliding"])],
  ["Latch", new Set(["make", "makeUnsafe"])],
  ["PubSub", new Set(["make", "bounded", "unbounded", "dropping", "sliding"])],
  ["PartitionedSemaphore", new Set(["make", "makeUnsafe"])],
  ["TxSemaphore", new Set(["make"])],
]);

const waitingMethodNames = new Set(
  [...waitingConstructors.values()].flatMap((methods) => [...methods]),
);

const isWaitingConstructor = (
  node: ESTree.CallExpression,
  context: Context
) => {
  const callee = unwrapExpression(node.callee);

  if (callee.type === "MemberExpression") {
    const method = staticPropertyName(callee);

    if (method === null || !waitingMethodNames.has(method)) {
      return false;
    }
  }

  const scope = context.sourceCode.getScope(node);
  const identity = importIdentity(callee, scope, context);

  if (identity?.module.startsWith("effect/") === true) {
    const primitive = identity.module.slice("effect/".length);

    return (
      waitingConstructors.get(primitive)?.has(identity.name ?? "") === true
    );
  }

  if (callee.type !== "MemberExpression") {
    return false;
  }

  const object = importIdentity(callee.object, scope, context);

  return (
    object?.module === "effect" &&
    waitingConstructors
      .get(object.name ?? "")
      ?.has(staticPropertyName(callee) ?? "") === true
  );
};

const isLayerOwnedConstruction = (
  node: ESTree.CallExpression,
  context: Context
) => {
  const callee = unwrapExpression(node.callee);

  const constructorName =
    callee.type === "MemberExpression"
      ? staticPropertyName(callee)
      : importIdentity(callee, context.sourceCode.getScope(node), context)
          ?.name;

  if (constructorName === "makeUnsafe") {
    return false;
  }

  if (node.parent?.type !== "CallExpression") {
    return false;
  }

  const target = unwrapExpression(node.parent.callee);
  const scope = context.sourceCode.getScope(node.parent);
  const identity = importIdentity(target, scope, context);

  if (identity?.module === "effect/Layer") {
    return identity.name === "effect" || identity.name === "effectDiscard";
  }

  if (target.type !== "MemberExpression") {
    return false;
  }

  const owner = importIdentity(target.object, scope, context);

  return (
    (staticPropertyName(target) === "effect" ||
      staticPropertyName(target) === "effectDiscard") &&
    owner?.module === "effect" &&
    owner.name === "Layer"
  );
};

const isDurableObjectInstanceField = (
  field: ESTree.PropertyDefinition,
  context: Context
) => {
  const owner = field.parent?.parent;

  const superclass =
    owner?.type === "ClassDeclaration" || owner?.type === "ClassExpression"
      ? owner.superClass
      : null;

  const identity =
    superclass === null
      ? null
      : importIdentity(superclass, context.sourceCode.getScope(field), context);

  return (
    !field.static &&
    identity?.module === "cloudflare:workers" &&
    identity.name === "DurableObject"
  );
};

const sharedWaiterOwner = (
  node: ESTree.Node,
  context: Context
): ESTree.Node | null => {
  let current = node.parent;

  while (current !== null) {
    if (isFunctionNode(current)) {
      return null;
    }

    if (current.type === "PropertyDefinition") {
      return isDurableObjectInstanceField(current, context) ? null : current;
    }

    if (
      current.type === "VariableDeclarator" &&
      current.parent?.type === "VariableDeclaration" &&
      current.parent.kind === "const" &&
      isModuleScopedVar(current)
    ) {
      return current;
    }

    current = current.parent;
  }

  return null;
};

const sharedWaiters = defineRule({
  createOnce(context) {
    let active = false;

    return {
      before() {
        active = false;

        if (!isRuntimeSource(workspacePath(context.filename))) {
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

        if (
          sharedWaiterOwner(node, context) !== null &&
          isWaitingConstructor(node, context) &&
          !isLayerOwnedConstruction(node, context)
        ) {
          context.report({ messageId: "sharedWaiter", node });
        }
      },
    };
  },
  meta: {
    docs: {
      description:
        "Keep Deferred, Cache, Ref, Semaphore, Queue, Latch, PubSub, PartitionedSemaphore, and TxSemaphore construction out of module const bindings and class fields outside Durable Object instances. In drovr #2344 and #2348, cross-request waiters in a Worker isolate made another caller hang or receive a 503.",
    },
    messages: {
      sharedWaiter:
        "This waiting primitive lives at module level or outside a Durable Object instance. Worker request contexts then share its pending work, so another caller hangs or gets a 503. Fix: construct it inside a request-owned Effect or a Durable Object instance; for Layers use `Layer.effect(Tag, Ref.make(...))`, not `Layer.succeed(Tag, Ref.makeUnsafe(...))`, and never store it or its run result in a module const.",
    },
    type: "problem",
  },
});

const camelCase = (name: string) =>
  name
    .split(/[^A-Za-z0-9]+/u)
    .filter((part) => part !== "")
    .map((part, index) =>
      index === 0
        ? `${part.charAt(0).toLowerCase()}${part.slice(1)}`
        : `${part.charAt(0).toUpperCase()}${part.slice(1)}`
    )
    .join("");

const resolvesToName = (
  expression: ESTree.Expression,
  expected: string,
  scope: Scope | null,
  context: Context
): boolean => {
  const identity = importIdentity(expression, scope, context);

  if (identity?.name !== expected) {
    return false;
  }

  if (/^@tiger\/capability(?:\/contract)?$/u.test(identity.module)) {
    return true;
  }

  if (identity.module.startsWith(".")) {
    const resolved = path.posix.normalize(
      path.posix.join(
        path.posix.dirname(workspacePath(context.filename)),
        identity.module
      )
    );

    return /^apps\/bot\/src\/capabilities\/contract(?:\.[cm]?[jt]s)?$/u.test(
      resolved
    );
  }

  return false;
};

const contractName = (
  node: ESTree.Expression,
  scope: Scope | null,
  context: Context
): string | null => {
  const expression = unwrapExpression(node);

  if (expression.type !== "CallExpression") {
    return null;
  }

  if (!resolvesToName(expression.callee, "defineContract", scope, context)) {
    return null;
  }

  const [first] = expression.arguments;

  if (first === undefined || first.type === "SpreadElement") {
    return null;
  }

  const literal = stringValue(first);

  if (literal !== null) {
    return literal;
  }

  const definition = unwrapExpression(first);

  if (definition.type !== "ObjectExpression") {
    return null;
  }

  const nameProperty = definition.properties.find(
    (property) =>
      property.type === "Property" && staticPropertyKeyName(property) === "name"
  );

  return nameProperty?.type === "Property"
    ? stringValue(nameProperty.value)
    : null;
};

const contractBindingMatchesName = defineRule({
  createOnce(context) {
    let active = false;

    const check = (
      identifier: IdentifierNode,
      expression: ESTree.Expression
    ) => {
      if (unwrapExpression(expression).type !== "CallExpression") {
        return;
      }

      const name = contractName(
        expression,
        context.sourceCode.getScope(identifier),
        context
      );

      if (name === null) {
        return;
      }

      const expected = camelCase(name);

      if (
        identifier.name !== expected &&
        identifier.name !== `${expected}Contract`
      ) {
        context.report({
          data: { expected, name },
          messageId: "binding",
          node: identifier,
        });
      }
    };

    return {
      before() {
        active = false;
      },
      Program(node) {
        const index = getFileImportIndex(node, context.sourceCode.text);
        active = index.hasDynamicLoader || index.hasContractModule;
      },
      AssignmentExpression(node) {
        if (
          !active ||
          node.left.type !== "Identifier" ||
          unwrapExpression(node.right).type !== "CallExpression"
        ) {
          return;
        }

        const definition = declarationOf(
          node.left.name,
          context.sourceCode.getScope(node.left)
        );

        if (
          definition?.type === "Variable" &&
          definition.node.type === "VariableDeclarator"
        ) {
          check(node.left, node.right);
        }
      },
      VariableDeclarator(node) {
        if (active && node.id.type === "Identifier" && node.init !== null) {
          check(node.id, node.init);
        }
      },
    };
  },
  meta: {
    docs: {
      description:
        "Name a defineContract binding after the contract, so a search for the name finds it.",
    },
    messages: {
      binding:
        'This binding does not match the contract name "{{name}}". Matching names keep imports, search, and the catalog lined up. Fix: rename it to `{{expected}}Contract` or `{{expected}}`.',
    },
    type: "suggestion",
  },
});

const isCapabilityWatcherModule = (module: string) =>
  /^@tiger\/capability(?:\/actor-watch)?$/u.test(module);

const callTarget = (node: ESTree.CallExpression) => {
  const callee = unwrapExpression(node.callee);

  if (callee.type !== "MemberExpression") {
    return { expression: callee, method: null };
  }

  const method = staticPropertyName(callee);

  return method === "call" || method === "apply"
    ? { expression: unwrapExpression(callee.object), method }
    : { expression: callee, method: null };
};

const callTargetIdentity = (
  node: ESTree.CallExpression,
  context: Context
): ImportIdentity | null =>
  importIdentity(
    callTarget(node).expression,
    context.sourceCode.getScope(node),
    context
  );

const callArgument = (
  node: ESTree.CallExpression,
  index: number
): ESTree.Expression | null => {
  const { method } = callTarget(node);

  if (method === "call") {
    const argument = node.arguments[index + 1];

    return argument === undefined || argument.type === "SpreadElement"
      ? null
      : argument;
  }

  if (method === "apply") {
    const [, argumentList] = node.arguments;

    if (argumentList?.type !== "ArrayExpression") {
      return null;
    }

    const argument = argumentList.elements[index];

    return argument === null ||
      argument === undefined ||
      argument.type === "SpreadElement"
      ? null
      : argument;
  }

  const argument = node.arguments[index];

  return argument === undefined || argument.type === "SpreadElement"
    ? null
    : argument;
};

const isTransparentWrapper = (parent: ESTree.Node, child: ESTree.Node) => {
  if (parent.type === "AwaitExpression" || parent.type === "YieldExpression") {
    return parent.argument === child;
  }

  return (
    (parent.type === "ChainExpression" ||
      parent.type === "ParenthesizedExpression" ||
      parent.type === "TSAsExpression" ||
      parent.type === "TSNonNullExpression" ||
      parent.type === "TSSatisfiesExpression" ||
      parent.type === "TSTypeAssertion" ||
      parent.type === "TSInstantiationExpression") &&
    parent.expression === child
  );
};

const expressionForVariable = (
  node: ESTree.CallExpression,
  context: Context
): ESTree.VariableDeclarator | null => {
  let current: ESTree.Node = node;
  let ancestor: ESTree.Node | null = current.parent;

  while (ancestor !== null) {
    if (isTransparentWrapper(ancestor, current)) {
      current = ancestor;
      ancestor = current.parent;
      continue;
    }

    if (ancestor.type === "VariableDeclarator" && ancestor.init === current) {
      return ancestor;
    }

    if (
      ancestor.type === "AssignmentExpression" &&
      ancestor.right === current &&
      ancestor.left.type === "Identifier"
    ) {
      const definition = declarationOf(
        ancestor.left.name,
        context.sourceCode.getScope(ancestor.left)
      );

      return definition?.node.type === "VariableDeclarator"
        ? definition.node
        : null;
    }

    return null;
  }

  return null;
};

const variableBinding = (
  identifier: IdentifierNode,
  context: Context,
  seen = new Set<Definition["node"]>()
): ESTree.VariableDeclarator | null => {
  const variable = variableOf(
    identifier.name,
    context.sourceCode.getScope(identifier)
  );

  const definition = variable?.defs[0];

  if (
    definition?.type !== "Variable" ||
    definition.node.type !== "VariableDeclarator" ||
    seen.has(definition.node)
  ) {
    return null;
  }

  seen.add(definition.node);

  const initializer =
    definition.node.init === null
      ? null
      : unwrapExpression(definition.node.init);

  if (
    initializer?.type === "Identifier" &&
    variable !== undefined &&
    isStableVariable(variable)
  ) {
    return variableBinding(initializer, context, seen) ?? definition.node;
  }

  return definition.node;
};

const watchEffectActors = defineRule({
  createOnce(context) {
    let active = false;

    const started: {
      readonly binding: ESTree.VariableDeclarator | null;
      readonly node: ESTree.CallExpression;
    }[] = [];

    const watchedBindings = new Set<ESTree.VariableDeclarator>();
    const watchedCalls = new Set<ESTree.CallExpression>();

    const bindingIsStable = (
      binding: ESTree.VariableDeclarator,
      actor: ESTree.CallExpression
    ) => {
      if (binding.id.type !== "Identifier") {
        return false;
      }

      const variable = variableOf(
        binding.id.name,
        context.sourceCode.getScope(binding)
      );

      return (
        variable !== undefined &&
        variable.references.every(
          (reference) =>
            !reference.isWrite() ||
            reference.init ||
            (reference.writeExpr !== null &&
              isNodeWithin(actor, reference.writeExpr))
        )
      );
    };

    return {
      before() {
        active = false;
        started.length = 0;
        watchedBindings.clear();
        watchedCalls.clear();

        if (!isRuntimeSource(workspacePath(context.filename))) {
          return false;
        }
      },
      Program(node) {
        const index = getFileImportIndex(node, context.sourceCode.text);
        active = index.hasDynamicLoader || index.hasXstateEffectModule;
      },
      CallExpression(node) {
        if (!active) {
          return;
        }

        const identity = callTargetIdentity(node, context);

        if (
          identity?.module === "@xstate/effect" &&
          identity.name === "createEffectActor"
        ) {
          started.push({ binding: expressionForVariable(node, context), node });
        }

        if (
          identity === null ||
          !isCapabilityWatcherModule(identity.module) ||
          identity.name !== "watchActor"
        ) {
          return;
        }

        const argument = callArgument(node, 1);

        if (argument === null) {
          return;
        }

        const actor = unwrapExpression(argument);

        if (actor.type === "Identifier") {
          const binding = variableBinding(actor, context);

          if (binding !== null) {
            watchedBindings.add(binding);
          }

          return;
        }

        if (actor.type === "CallExpression") {
          watchedCalls.add(actor);
        }
      },
      "Program:exit"() {
        if (!active || started.length === 0) {
          return;
        }

        for (const actor of started) {
          const watched =
            actor.binding === null
              ? watchedCalls.has(actor.node)
              : watchedBindings.has(actor.binding) &&
                bindingIsStable(actor.binding, actor.node);

          if (!watched) {
            context.report({ messageId: "unwatched", node: actor.node });
          }
        }
      },
    };
  },
  meta: {
    docs: {
      description:
        "Hand every Effect-backed actor to watchActor so devtools can inspect it.",
    },
    messages: {
      unwatched:
        'This createEffectActor result is never passed to watchActor. Without it, devtools cannot inspect this machine. Fix: call `watchActor("<machine>", actor)` from `@tiger/capability/actor-watch` after `createEffectActor`; it is a no-op until devtools provides a watcher.',
    },
    type: "suggestion",
  },
});

const flagRemovalDate = defineRule({
  createOnce(context) {
    let hasFlagCandidate = false;

    return {
      before() {
        hasFlagCandidate = false;
      },
      Program(node) {
        const index = getFileImportIndex(node, context.sourceCode.text);
        hasFlagCandidate = index.hasDynamicLoader || index.hasFlagModule;
      },
      CallExpression(node) {
        const direct =
          node.callee.type === "Identifier" &&
          node.callee.name === "defineFlag";

        if (!direct) {
          if (!hasFlagCandidate) {
            return;
          }

          const identity = importIdentity(
            node.callee,
            context.sourceCode.getScope(node),
            context
          );

          if (
            !(identity?.name === "defineFlag" && flagModules.has(identity.module))
          ) {
            return;
          }
        }

        const options = node.arguments.at(2);

        const removal =
          options?.type === "ObjectExpression"
            ? options.properties.find(
                (property) =>
                  property.type === "Property" &&
                  staticPropertyKeyName(property) === "removeBy"
              )
            : undefined;

        const date =
          removal?.type === "Property" ? stringValue(removal.value) : null;

        if (date === null || !/^\d{4}-\d{2}-\d{2}$/u.test(date)) {
          context.report({ messageId: "removeBy", node });
        }
      },
    };
  },
  meta: {
    docs: {
      description:
        "Every feature flag declares its removal date at the call site.",
    },
    messages: {
      removeBy:
        'This defineFlag options object has no removeBy date literal. A flag without a removal date never gets cleaned up. Fix: add `removeBy: "YYYY-MM-DD"` as a string literal.',
    },
    type: "problem",
  },
});

const retainNeedsStagePolicy = defineRule({
  createOnce(context) {
    let active = false;

    return {
      before() {
        active = false;
      },
      Program(node) {
        const index = getFileImportIndex(node, context.sourceCode.text);
        active = index.hasDynamicLoader || index.hasAlchemyModule;
      },
      CallExpression(node) {
        if (!active || node.arguments.length !== 0) {
          return;
        }

        const identity = importIdentity(
          node.callee,
          context.sourceCode.getScope(node),
          context
        );

        if (
          identity?.name === "retain" &&
          (identity.module === "alchemy/RemovalPolicy" ||
            identity.module === "alchemy")
        ) {
          context.report({ messageId: "policy", node });
        }
      },
    };
  },
  meta: {
    docs: { description: "Resource retention needs an explicit stage policy." },
    messages: {
      policy:
        'This retain call has no stage policy. Unconditional retention leaves destroyed non-production stages orphaned. Fix: pass `Stage.pipe(Effect.map((stage) => stage === "prod"))`, or add a reasoned `tiger-patterns/retain-needs-stage-policy` disable directive for shared irreplaceable resources.',
    },
    type: "problem",
  },
});

const unwrapCallableBody = (
  node: ESTree.Expression,
  context: Context
): FunctionThunk | null => {
  const value = unwrapExpression(node);

  if (isFunctionNode(value)) {
    return value;
  }

  if (
    value.type === "CallExpression" &&
    isEffectFunctionCall(value, context)
  ) {
    const [first] = value.arguments;

    if (first !== undefined && first.type !== "SpreadElement") {
      const inner = unwrapExpression(first);

      return isFunctionNode(inner) ? inner : null;
    }
  }

  return null;
};

interface RecursiveSleepRecord {
  readonly node: ESTree.Node;
  readonly variable: Variable | null;
  readonly methodName: string | null;
  hasSleep: boolean;
  hasSelfCall: boolean;
}

const isLoop = (node: ESTree.Node) =>
  node.type === "WhileStatement" ||
  node.type === "DoWhileStatement" ||
  node.type === "ForStatement" ||
  node.type === "ForOfStatement" ||
  node.type === "ForInStatement";

const noSleepInLoop = defineRule({
  createOnce(context) {
    let active = false;
    const recordsByFunction = new Map<ESTree.Node, RecursiveSleepRecord[]>();

    const registerRecord = (
      fnNode: ESTree.Node,
      source: Pick<RecursiveSleepRecord, "node" | "variable" | "methodName">
    ) => {
      const record = { ...source, hasSelfCall: false, hasSleep: false };
      const existing = recordsByFunction.get(fnNode);

      if (existing === undefined) {
        recordsByFunction.set(fnNode, [record]);
      } else {
        existing.push(record);
      }
    };

    const enclosingRecords = (
      node: ESTree.Node,
      stopAtMethodBoundary = false
    ): RecursiveSleepRecord[] => {
      const found: RecursiveSleepRecord[] = [];
      let current = node.parent;

      while (current !== null) {
        const records = recordsByFunction.get(current);

        if (records !== undefined) {
          found.push(...records);
        }

        if (stopAtMethodBoundary && (
          current.type === "ClassDeclaration" ||
          current.type === "ClassExpression" ||
          current.type === "FunctionDeclaration" ||
          (current.type === "FunctionExpression" && !isEffectThunk(current, context))
        )) break;

        current = current.parent;
      }

      return found;
    };

    const sleepCalls: ESTree.CallExpression[] = [];
    const candidateCalls: ESTree.CallExpression[] = [];

    const registerNamedFunction = (node: ESTree.Function) => {
      if (!active || node.id === null) {
        return;
      }

      const scope =
        node.type === "FunctionDeclaration"
          ? context.sourceCode.getScope(node).upper ??
            context.sourceCode.getScope(node)
          : context.sourceCode.getScope(node);

      const variable = variableOf(node.id.name, scope);

      if (variable !== undefined) {
        registerRecord(node, {
          methodName: null,
          node,
          variable,
        });
      }
    };

    return {
      before() {
        active = false;
        recordsByFunction.clear();
        sleepCalls.length = 0;
        candidateCalls.length = 0;

        if (!isRuntimeSource(workspacePath(context.filename))) {
          return false;
        }
      },
      Program(node) {
        const index = getFileImportIndex(node, context.sourceCode.text);
        active = index.hasDynamicLoader || index.hasEffectModule;
      },
      AssignmentExpression(node) {
        if (!active || node.left.type !== "Identifier") {
          return;
        }

        const fn = unwrapCallableBody(node.right, context);

        if (fn === null) {
          return;
        }

        const variable = variableOf(
          node.left.name,
          context.sourceCode.getScope(node.left)
        );

        if (variable !== undefined) {
          registerRecord(fn, {
            methodName: null,
            node,
            variable,
          });
        }
      },
      CallExpression(node) {
        if (!active) {
          return;
        }

        if (isEffectCall(node, "sleep", context)) {
          sleepCalls.push(node);

          let yielded = false;
          let parent: ESTree.Node | null = node;

          while (parent !== null) {
            if (isFunctionNode(parent)) {
              return;
            }

            if (parent.type === "YieldExpression") {
              yielded = true;
            }

            if (yielded && isLoop(parent)) {
              context.report({ messageId: "machine", node: parent });

              return;
            }

            ({ parent } = parent);
          }

          return;
        }

        candidateCalls.push(node);
      },
      FunctionDeclaration: registerNamedFunction,
      FunctionExpression: registerNamedFunction,
      MethodDefinition(node) {
        if (!active || node.value.type !== "FunctionExpression") {
          return;
        }

        const name =
          !node.computed && node.key.type === "Identifier"
            ? node.key.name
            : null;

        if (name !== null) {
          registerRecord(node.value, {
            methodName: name,
            node,
            variable: null,
          });
        }
      },
      ObjectExpression(node) {
        if (!active) {
          return;
        }

        for (const property of node.properties) {
          if (property.type !== "Property") {
            continue;
          }

          const fn = unwrapCallableBody(property.value, context);
          const name = staticPropertyKeyName(property);

          if (fn !== null && name !== null) {
            registerRecord(fn, {
              methodName: name,
              node: property,
              variable: null,
            });
          }
        }
      },
      VariableDeclarator(node) {
        if (!active || node.id.type !== "Identifier" || node.init === null) {
          return;
        }

        const fn = unwrapCallableBody(node.init, context);

        if (fn === null) {
          return;
        }

        const variable = variableOf(
          node.id.name,
          context.sourceCode.getScope(node)
        );

        if (variable !== undefined) {
          registerRecord(fn, {
            methodName: null,
            node,
            variable,
          });
        }
      },
      "Program:exit"() {
        if (!active || sleepCalls.length === 0) {
          return;
        }
        for (const call of sleepCalls) {
          for (const record of enclosingRecords(call)) {
            record.hasSleep = true;
          }
        }

        for (const call of candidateCalls) {
          const target = callTarget(call).expression;

          if (target.type === "Identifier") {
            const variable = variableOf(
              target.name,
              context.sourceCode.getScope(call)
            );

            if (variable === undefined) {
              continue;
            }

            for (const record of enclosingRecords(call)) {
              if (record.variable === variable) {
                record.hasSelfCall = true;
              }
            }

            continue;
          }

          if (
            target.type === "MemberExpression" &&
            target.object.type === "ThisExpression"
          ) {
            const name = staticPropertyName(target);

            if (name === null) {
              continue;
            }

            for (const record of enclosingRecords(call, true)) {
              if (record.methodName === name) {
                record.hasSelfCall = true;
              }
            }
          }
        }

        const reported = new Set<ESTree.Node>();

        for (const records of recordsByFunction.values()) {
          for (const record of records) {
            if (
              record.hasSleep &&
              record.hasSelfCall &&
              !reported.has(record.node)
            ) {
              reported.add(record.node);
              context.report({ messageId: "recursive", node: record.node });
            }
          }
        }
      },
    };
  },
  meta: {
    docs: {
      description:
        "Sleeping retry loops and recursive sleep functions belong in Schedule or lifecycle machines.",
    },
    messages: {
      machine:
        "This loop yields Effect.sleep. A hand-rolled retry or polling loop hides its states, cancellation, and resumption. Fix: use `Schedule` with `Effect.retry` or `Effect.repeat`, or move the loop into an XState lifecycle machine with declared `createEffectLogic` actors.",
      recursive:
        "This function calls Effect.sleep and calls itself. Tail recursion with Effect.sleep is a hand-rolled retry or polling loop. Fix: use `Schedule` with `Effect.retry` or `Effect.repeat`, or move the loop into an XState lifecycle machine.",
    },
    type: "problem",
  },
});

const isLiteralArgument = (
  node: ESTree.Node | undefined,
  value: number | string
) => node?.type === "Literal" && node.value === value;

const isMemberCall = (
  node: ESTree.Expression,
  member: string
): node is ESTree.CallExpression & { callee: ESTree.MemberExpression } => {
  if (node.type !== "CallExpression") {
    return false;
  }

  const callee = unwrapExpression(node.callee);

  return (
    callee.type === "MemberExpression" && staticPropertyName(callee) === member
  );
};

const isByteToHexPair = (node: ESTree.CallExpression) => {
  if (
    !isMemberCall(node, "padStart") ||
    !isLiteralArgument(node.arguments[0], 2) ||
    !isLiteralArgument(node.arguments[1], "0")
  ) {
    return false;
  }

  const radix = unwrapExpression(node.callee.object);

  return (
    isMemberCall(radix, "toString") && isLiteralArgument(radix.arguments[0], 16)
  );
};

const hexIteratorMethods = new Set([
  "flatMap",
  "forEach",
  "map",
  "reduce",
  "reduceRight",
]);

const isHexIterationCallbackOrLoop = (
  node: ESTree.CallExpression,
  context: Context
) => {
  let current: ESTree.Node | null = node.parent;

  while (current !== null) {
    if (
      current.type === "ArrowFunctionExpression" ||
      current.type === "FunctionExpression"
    ) {
      const owner = current.parent;

      if (owner?.type !== "CallExpression") {
        return false;
      }

      const callee = unwrapExpression(owner.callee);

      if (callee.type !== "MemberExpression" || callee.object.type === "Super") {
        return false;
      }

      const method = staticPropertyName(callee);

      if (
        method !== null &&
        hexIteratorMethods.has(method) &&
        owner.arguments.includes(current)
      ) {
        return true;
      }

      if (
        (method === "from" || method === "fromAsync") &&
        owner.arguments[1] === current &&
        isUnshadowedGlobal(
          callee.object,
          "Array",
          context.sourceCode.getScope(owner)
        )
      ) {
        return true;
      }

      return false;
    }

    if (current.type === "FunctionDeclaration") {
      return false;
    }

    if (isLoop(current)) {
      return true;
    }

    ({ parent: current } = current);
  }

  return false;
};

const mappedPosition = (node: ESTree.CallExpression, name: string) => {
  let current: ESTree.Node | null = node.parent;

  while (current !== null) {
    if (
      current.type === "ArrowFunctionExpression" ||
      current.type === "FunctionExpression"
    ) {
      const owner = current.parent;
      const [, index] = current.params;

      return (
        owner?.type === "CallExpression" &&
        isMemberCall(owner, "map") &&
        owner.arguments.includes(current) &&
        index?.type === "Identifier" &&
        index.name === name
      );
    }

    ({ parent: current } = current);
  }

  return false;
};

const unkeyedHtmlRow = (node: ESTree.Expression): boolean => {
  const value = unwrapExpression(node);

  if (value.type === "CallExpression") {
    return unkeyedHtmlRow(value.callee);
  }

  if (value.type !== "MemberExpression") {
    return false;
  }

  if (value.object.type === "Identifier" && value.object.name === "h") {
    const tag = staticPropertyName(value);

    return tag === "li" || tag === "tr";
  }

  return staticPropertyName(value) !== "key" && unkeyedHtmlRow(value.object);
};

const effectUiViewBoundaries = defineRule({
  createOnce(context) {
    return {
      before() {
        if (
          !/^apps\/(?:web\/src\/(?:client|features)|site\/src\/(?:client|features|scripts))\//u.test(
            workspacePath(context.filename)
          )
        ) {
          return false;
        }
      },
      CallExpression(node) {
        const [argument] = node.arguments;

        const keyParts =
          argument?.type === "TemplateLiteral"
            ? argument.expressions
            : [argument];

        if (
          isMemberCall(node, "key") &&
          keyParts.some(
            (part) =>
              part?.type === "Identifier" && mappedPosition(node, part.name)
          )
        ) {
          context.report({ messageId: "position", node });
        }

        if (
          isMemberCall(node, "map") &&
          argument?.type === "ArrowFunctionExpression" &&
          argument.body.type !== "BlockStatement" &&
          unkeyedHtmlRow(argument.body)
        ) {
          context.report({ messageId: "missingKey", node: argument.body });
        }

        if (
          isMemberCall(node, "attr") &&
          argument?.type === "Literal" &&
          /^on[a-z]+$/iu.test(String(argument.value))
        ) {
          context.report({ messageId: "event", node: argument });
        }
      },
    };
  },
  meta: {
    docs: {
      description:
        "Keep Effect UI item identity and event dispatch in the view protocol.",
    },
    messages: {
      event:
        "This raw DOM event attribute bypasses typed dispatch. A view must send a Message instead of running HTML event code. Fix: use `.on(event, message)`.",
      missingKey:
        "This mapped row has no stable key. The view can attach DOM state to another item when the list changes. Fix: add `.key(item.id)`.",
      position:
        "This view uses the array position as a key. Reordering makes DOM state follow the position instead of the item. Fix: use `.key(item.id)` or another stable identifier.",
    },
    type: "problem",
  },
});

const noHandRolledHex = defineRule({
  createOnce(context) {
    return {
      before() {
        if (!isRuntimeSource(workspacePath(context.filename))) {
          return false;
        }
      },
      CallExpression(node) {
        if (isByteToHexPair(node) && isHexIterationCallbackOrLoop(node, context)) {
          context.report({ messageId: "hex", node });
        }
      },
    };
  },
  meta: {
    docs: { description: "Encode bytes as hex with effect/encoding." },
    messages: {
      hex: 'This expression hand-rolls hex encoding with `toString(16)` and `padStart(2, "0")`. Every copy is another encoder to keep lowercase and two digits per byte. Fix: call `Hex.encode(bytes)` from `effect/encoding`.',
    },
    type: "problem",
  },
});

const effectTryNames = new Set(["try", "tryPromise"]);

const hasCatchHandler = (node: ESTree.Node | undefined) =>
  node?.type === "ObjectExpression" &&
  node.properties.some(
    (property) =>
      property.type === "Property" &&
      ((property.key.type === "Identifier" &&
        !property.computed &&
        property.key.name === "catch") ||
        (property.key.type === "Literal" && property.key.value === "catch"))
  );

const effectTryNeedsCatch = defineRule({
  createOnce(context) {
    const namespaces = new Set(["Effect"]);
    const directCalls = new Map<string, string>();

    const effectTryName = (callee: ESTree.Expression) => {
      if (callee.type === "Identifier") {
        return directCalls.get(callee.name) ?? null;
      }

      if (
        callee.type !== "MemberExpression" ||
        callee.object.type !== "Identifier" ||
        !namespaces.has(callee.object.name)
      ) {
        return null;
      }

      const name = staticPropertyName(callee);

      return name !== null && effectTryNames.has(name) ? name : null;
    };

    return {
      before() {
        namespaces.clear();
        namespaces.add("Effect");
        directCalls.clear();
      },
      CallExpression(node) {
        const name = effectTryName(unwrapExpression(node.callee));

        if (
          name !== null &&
          node.arguments.length > 0 &&
          !hasCatchHandler(node.arguments[0])
        ) {
          context.report({ data: { name }, messageId: "catch", node });
        }
      },
      ImportDeclaration(node) {
        const source = node.source.value;

        for (const specifier of node.specifiers) {
          if (
            source === "effect" &&
            specifier.type === "ImportSpecifier" &&
            importedName(specifier) === "Effect"
          ) {
            namespaces.add(specifier.local.name);
          }

          if (source !== "effect/Effect") {
            continue;
          }

          if (specifier.type === "ImportNamespaceSpecifier") {
            namespaces.add(specifier.local.name);
          } else if (
            specifier.type === "ImportSpecifier" &&
            effectTryNames.has(importedName(specifier))
          ) {
            directCalls.set(specifier.local.name, importedName(specifier));
          }
        }
      },
    };
  },
  meta: {
    docs: {
      description:
        "Require a catch handler on Effect.try and Effect.tryPromise so failures carry a named error.",
    },
    messages: {
      catch:
        "This `Effect.{{name}}` has no catch handler, so its failure surfaces as the generic `UnknownError` and loses what went wrong. Callers cannot tell one failure from another, and incident names read `UnknownError`. Fix: pass `{ try, catch: (cause) => new NamedFailure({ cause }) }` with a `Schema.TaggedError`.",
    },
    type: "problem",
  },
});

const taggedErrorNoMessageOnly = defineRule({
  createOnce(context) {
    const namespaces = new Set<string>();
    const directTaggedErrors = new Set<string>();
    const directFixedText = new Set<string>();
    const directStructs = new Set<string>();

    const isSchemaMember = (
      callee: ESTree.Expression,
      expected: string
    ) => {
      if (
        callee.type !== "MemberExpression" ||
        callee.object.type !== "Identifier" ||
        !namespaces.has(callee.object.name)
      ) {
        return false;
      }

      return staticPropertyName(callee) === expected;
    };

    const isSchemaCall = (
      node: ESTree.Expression,
      expected: string,
      direct: ReadonlySet<string>
    ) => {
      if (node.type !== "CallExpression") {
        return false;
      }

      const callee = unwrapExpression(node.callee);

      return (
        (callee.type === "Identifier" && direct.has(callee.name)) ||
        isSchemaMember(callee, expected)
      );
    };

    const isFixedText = (node: ESTree.Expression): boolean => {
      const value = unwrapExpression(node);

      if (
        value.type === "CallExpression" &&
        isMemberCall(value, "annotate") &&
        value.callee.object.type !== "Super"
      ) {
        return isFixedText(value.callee.object);
      }

      return isSchemaCall(value, "Literal", directFixedText);
    };

    const fieldsOf = (
      node: ESTree.CallExpression["arguments"][number] | undefined
    ) => {
      if (node === undefined || node.type === "SpreadElement") {
        return null;
      }

      const fields = unwrapExpression(node);

      if (fields.type === "ObjectExpression") {
        return fields;
      }

      if (
        fields.type === "CallExpression" &&
        isSchemaCall(fields, "Struct", directStructs)
      ) {
        const [inner] = fields.arguments;

        return inner !== undefined &&
          inner.type !== "SpreadElement" &&
          unwrapExpression(inner).type === "ObjectExpression"
          ? unwrapExpression(inner)
          : null;
      }

      return null;
    };

    const messageOnlyField = (
      argument: ESTree.CallExpression["arguments"][number] | undefined
    ) => {
      const node = fieldsOf(argument);

      if (node?.type !== "ObjectExpression" || node.properties.length !== 1) {
        return null;
      }

      const [field] = node.properties;

      if (
        field?.type !== "Property" ||
        staticPropertyKeyName(field) !== "message"
      ) {
        return null;
      }

      return isFixedText(field.value) ? null : field;
    };

    return {
      before() {
        namespaces.clear();
        directTaggedErrors.clear();
        directFixedText.clear();
        directStructs.clear();

        if (!isRuntimeSource(workspacePath(context.filename))) {
          return false;
        }
      },
      CallExpression(node) {
        const factory = unwrapExpression(node.callee);

        if (factory.type !== "CallExpression") {
          return;
        }

        const callee = unwrapExpression(factory.callee);

        const taggedError =
          (callee.type === "Identifier" &&
            directTaggedErrors.has(callee.name)) ||
          isSchemaMember(callee, "TaggedError");

        if (!taggedError) {
          return;
        }

        const field = messageOnlyField(node.arguments[1]);

        if (field !== null) {
          context.report({ messageId: "messageOnly", node: field });
        }
      },
      ImportDeclaration(node) {
        const source = node.source.value;

        for (const specifier of node.specifiers) {
          if (
            source === "effect" &&
            specifier.type === "ImportSpecifier" &&
            importedName(specifier) === "Schema"
          ) {
            namespaces.add(specifier.local.name);
          }

          if (source !== "effect/Schema") {
            continue;
          }

          if (specifier.type === "ImportNamespaceSpecifier") {
            namespaces.add(specifier.local.name);
          } else if (specifier.type === "ImportSpecifier") {
            const imported = importedName(specifier);

            if (imported === "TaggedError") {
              directTaggedErrors.add(specifier.local.name);
            }

            if (imported === "Literal") {
              directFixedText.add(specifier.local.name);
            }

            if (imported === "Struct") {
              directStructs.add(specifier.local.name);
            }
          }
        }
      },
    };
  },
  meta: {
    docs: {
      description:
        "Give each failure reason its own tagged error with typed fields, not a free-form message string.",
    },
    messages: {
      messageOnly:
        "This tagged error carries only a free-form `message` string. Callers and tests can tell its reasons apart only by reading prose, and its type cannot list them. Fix: give each reason its own tagged error with the fields a caller acts on and build the text in `get message()`, or pin one fixed text with `Schema.Literal(TEXT)`.",
    },
    type: "problem",
  },
});

const schemaCompilers = new Set([
  "asserts",
  "decodeEffect",
  "decodeExit",
  "decodeOption",
  "decodePromise",
  "decodeResult",
  "decodeSync",
  "decodeUnknownEffect",
  "decodeUnknownExit",
  "decodeUnknownOption",
  "decodeUnknownPromise",
  "decodeUnknownResult",
  "decodeUnknownSync",
  "encodeEffect",
  "encodeExit",
  "encodeOption",
  "encodePromise",
  "encodeResult",
  "encodeSync",
  "encodeUnknownEffect",
  "encodeUnknownExit",
  "encodeUnknownOption",
  "encodeUnknownPromise",
  "encodeUnknownResult",
  "encodeUnknownSync",
  "is",
]);

const parserConstructors = new Set(["make", "makeEffect", "makeOption"]);

const schemaModules = new Map([
  ["effect/Schema", "Schema"],
  ["effect/SchemaParser", "SchemaParser"],
]);

const schemaBuilderMethods = new Set([
  "annotate",
  "annotateKey",
  "check",
  "mapElements",
  "mapFields",
  "mapMembers",
  "pick",
  "pipe",
  "rebuild",
  "transform",
]);

const memoizedProjections = new Set([
  "flip",
  "readonlyKey",
  "revealBottom",
  "toEncoded",
  "toType",
]);

const literalConstructors = new Set([
  "Literals",
  "Struct",
  "TaggedStruct",
  "Tuple",
  "Union",
]);

const pipeModules = new Set(["effect", "effect/Function"]);

interface SchemaMember {
  readonly name: string;
  readonly namespace: string;
}

const isFunctionNode = (node: ESTree.Node): node is FunctionThunk =>
  node.type === "ArrowFunctionExpression" ||
  node.type === "FunctionDeclaration" ||
  node.type === "FunctionExpression";

const isCallTimeVariable = (variable: Variable) => {
  const owner = variable.scope.variableScope.type;

  return owner !== "module" && owner !== "global";
};

const functionName = (node: FunctionThunk): string => {
  if (node.type !== "ArrowFunctionExpression" && node.id) {
    return node.id.name;
  }

  const { parent } = node;

  if (
    parent?.type === "VariableDeclarator" &&
    parent.id.type === "Identifier"
  ) {
    return parent.id.name;
  }

  if (parent?.type === "Property" || parent?.type === "MethodDefinition") {
    return parent.key.type === "Identifier" ? parent.key.name : "(computed)";
  }

  return "(anonymous)";
};

const isWithin = (inner: ESTree.Node, outer: ESTree.Node) =>
  inner.range[0] >= outer.range[0] && inner.range[1] <= outer.range[1];

const hoistSchemaCompile = defineRule({
  createOnce(context) {
    let hasSchemaCandidate = false;
    const purity = new Map<ESTree.Node, boolean>();
    const active = new Set<ESTree.Node>();

    const schemaMember = (
      callee: ESTree.Expression,
      scope: Scope
    ): SchemaMember | null => {
      const identity = importIdentity(unwrapExpression(callee), scope, context);

      const namespace =
        identity === null ? undefined : schemaModules.get(identity.module);

      return identity?.name === null ||
        identity?.name === undefined ||
        namespace === undefined
        ? null
        : { name: identity.name, namespace };
    };

    const isPipeCall = (callee: ESTree.Expression, scope: Scope) => {
      const identity = importIdentity(unwrapExpression(callee), scope, context);

      return identity?.name === "pipe" && pipeModules.has(identity.module);
    };

    const referencesIn = (node: ESTree.Node) => {
      const within = (scope: Scope): Reference[] => [
        ...scope.references.filter(({ identifier }) =>
          isWithin(identifier, node)
        ),
        ...scope.childScopes.flatMap(within),
      ];

      return within(context.sourceCode.getScope(node));
    };

    const usesReceiver = (node: ESTree.Node) =>
      context.sourceCode
        .getTokens(node)
        .some(
          ({ type, value }) =>
            type === "Keyword" && (value === "this" || value === "super")
        );

    const localSchema = (variable: Variable): ESTree.Expression | null => {
      const [definition] = variable.defs;

      if (
        variable.defs.length !== 1 ||
        definition?.type !== "Variable" ||
        definition.node.type !== "VariableDeclarator" ||
        definition.node.id.type !== "Identifier" ||
        definition.node.init === null ||
        !isStableVariable(variable)
      ) {
        return null;
      }

      const init = unwrapExpression(definition.node.init);

      return builtSchema(init) === null ? null : init;
    };

    const isPureLocal = (variable: Variable): boolean => {
      const local = localSchema(variable);

      if (local === null || active.has(local)) {
        return false;
      }

      const known = purity.get(local);

      if (known !== undefined) {
        return known;
      }

      active.add(local);
      const pure = !dependsOnCallTime(local);
      active.delete(local);
      purity.set(local, pure);

      return pure;
    };

    const dependsOnCallTime = (node: ESTree.Expression): boolean =>
      usesReceiver(node) ||
      referencesIn(node).some(({ resolved }) => {
        if (resolved === null || !isCallTimeVariable(resolved)) {
          return false;
        }

        if (
          resolved.identifiers.length > 0 &&
          resolved.identifiers.every((identifier) => isWithin(identifier, node))
        ) {
          return false;
        }

        return !isPureLocal(resolved);
      });

    const builtSchema = (node: ESTree.Expression): ESTree.Expression | null => {
      const value = unwrapExpression(node);

      if (value.type === "Identifier") {
        const variable = variableOf(
          value.name,
          context.sourceCode.getScope(value)
        );

        return variable !== undefined &&
          isCallTimeVariable(variable) &&
          localSchema(variable) !== null
          ? value
          : null;
      }

      if (value.type !== "CallExpression") {
        return null;
      }

      const scope = context.sourceCode.getScope(value);
      const callee = unwrapExpression(value.callee);
      const member = schemaMember(callee, scope);

      if (member !== null && memoizedProjections.has(member.name)) {
        const [inner] = value.arguments;

        return inner === undefined || inner.type === "SpreadElement"
          ? null
          : builtSchema(inner);
      }

      if (member !== null || isPipeCall(callee, scope)) {
        return value;
      }

      return callee.type === "MemberExpression" &&
        schemaBuilderMethods.has(staticPropertyName(callee) ?? "")
        ? value
        : null;
    };

    const perCallSchema = (
      argument:
        | ESTree.CallExpression["arguments"][number]
        | ESTree.MemberExpression["object"]
        | undefined
    ): ESTree.Expression | null => {
      if (
        argument === undefined ||
        argument.type === "SpreadElement" ||
        argument.type === "Super"
      ) {
        return null;
      }

      const value = unwrapExpression(argument);
      const built = builtSchema(value);

      if (built === null) {
        return null;
      }

      if (built.type !== "Identifier") {
        return dependsOnCallTime(built) ? null : built;
      }

      const variable = variableOf(
        built.name,
        context.sourceCode.getScope(built)
      );

      return variable !== undefined && isPureLocal(variable)
        ? localSchema(variable)
        : null;
    };

    const hasSchemaLiteral = (
      node: ESTree.CallExpression["arguments"][number]
    ): boolean => {
      if (node.type === "SpreadElement") {
        return hasSchemaLiteral(node.argument);
      }

      if (
        node.type === "Literal" ||
        node.type === "Identifier" ||
        isFunctionNode(node)
      ) {
        return false;
      }

      const value = unwrapExpression(node);

      if (value.type === "MemberExpression") {
        return value.object.type !== "Super" && hasSchemaLiteral(value.object);
      }

      if (value.type === "ObjectExpression") {
        return value.properties.some((property) =>
          property.type === "Property"
            ? hasSchemaLiteral(property.value)
            : hasSchemaLiteral(property)
        );
      }

      if (value.type === "ArrayExpression") {
        return value.elements.some(
          (element) => element !== null && hasSchemaLiteral(element)
        );
      }

      if (value.type !== "CallExpression") {
        return false;
      }

      const member = schemaMember(
        value.callee,
        context.sourceCode.getScope(value)
      );

      if (
        member !== null &&
        literalConstructors.has(member.name) &&
        value.arguments.some((item) => {
          const inner =
            item.type === "SpreadElement" ? item : unwrapExpression(item);

          return (
            inner.type === "ObjectExpression" ||
            inner.type === "ArrayExpression"
          );
        })
      ) {
        return true;
      }

      return (
        (value.callee.type !== "Super" && hasSchemaLiteral(value.callee)) ||
        value.arguments.some(hasSchemaLiteral)
      );
    };

    const report = (
      node: ESTree.CallExpression,
      owners: readonly FunctionThunk[],
      call: string,
      method: string,
      schema: ESTree.Expression
    ) => {
      const built =
        schema.type === "CallExpression"
          ? context.sourceCode.getText(unwrapExpression(schema.callee))
          : context.sourceCode.getText(schema);

      const signature = JSON.stringify([
        "compile",
        owners.map(functionName),
        method,
        built.replaceAll(/\s+/gu, ""),
      ]);

      let messageId: "asserts" | "derived" | "literal" = "derived";

      if (method === "asserts") {
        messageId = "asserts";
      } else if (hasSchemaLiteral(schema)) {
        messageId = "literal";
      }

      context.report({ data: { call, signature }, messageId, node });
    };

    return {
      before() {
        hasSchemaCandidate = false;
        purity.clear();
        active.clear();

        if (!isRuntimeSource(workspacePath(context.filename))) {
          return false;
        }
      },
      Program(node) {
        const index = getFileImportIndex(node, context.sourceCode.text);
        hasSchemaCandidate = index.hasDynamicLoader || index.hasSchemaModule;
      },
      CallExpression(node) {
        const callee = unwrapExpression(node.callee);

        if (callee.type === "MemberExpression") {
          const method = staticPropertyName(callee);

          if (
            method === null ||
            (!parserConstructors.has(method) &&
              (!hasSchemaCandidate || !schemaCompilers.has(method)))
          ) {
            return;
          }
        } else if (!hasSchemaCandidate) {
          return;
        }

        const owners: FunctionThunk[] = [];

        for (
          let current: ESTree.Node | null = node.parent;
          current !== null;
          current = current.parent
        ) {
          if (isFunctionNode(current)) {
            owners.unshift(current);
          }
        }

        if (owners.length === 0) {
          return;
        }

        if (hasSchemaCandidate) {
          const scope = context.sourceCode.getScope(node);
          const member = schemaMember(callee, scope);

          if (
            member !== null &&
            (schemaCompilers.has(member.name) ||
              (member.namespace === "SchemaParser" &&
                parserConstructors.has(member.name)))
          ) {
            const schema = perCallSchema(node.arguments[0]);

            if (schema !== null) {
              report(
                node,
                owners,
                `${member.namespace}.${member.name}`,
                member.name,
                schema
              );
            }

            return;
          }
        }

        const method =
          callee.type === "MemberExpression"
            ? staticPropertyName(callee)
            : null;

        if (
          callee.type !== "MemberExpression" ||
          method === null ||
          !parserConstructors.has(method)
        ) {
          return;
        }

        const schema = perCallSchema(callee.object);

        if (schema !== null) {
          report(node, owners, `schema.${method}`, method, schema);
        }
      },
    };
  },
  meta: {
    docs: {
      description:
        "Warn when a Schema decoder, encoder, guard or constructor compiles a schema built inside a function body, so every call compiles it again. Known limits: a schema returned by a helper function called per request, and compilers in instance class fields, are not traced.",
    },
    messages: {
      asserts: budgetMessage(
        "This `{{call}}` checks against a schema built inside a function body",
        "Effect caches a compiled parser per schema AST, and a schema built on each call has a new AST, so every call misses that cache and compiles again; Workers pay that CPU on every request",
        "move the schema to a module-level `const` and pass it, as in `Schema.asserts(Body, input)`, or keep the entry in `tools/oxlint/tiger/baseline.json`"
      ),
      derived: budgetMessage(
        "This `{{call}}` compiles a schema derived inside a function body",
        "Effect caches a compiled parser per schema AST, and a schema derived on each call has a new AST, so every call misses that cache and compiles again; Workers pay that CPU on every request",
        "hoist the schema and its compiled function to a module-level `const`, for example `const decodeBody = Schema.decodeUnknownSync(Schema.fromJsonString(Body))`, or keep the entry in `tools/oxlint/tiger/baseline.json`"
      ),
      literal: budgetMessage(
        "This `{{call}}` compiles a schema literal built inside a function body",
        "Every call allocates the whole schema tree again, and Effect's per-AST parser cache cannot match a new AST, so each call compiles the full parser; Workers pay that CPU on every request",
        "move the schema literal and its compiled function to module-level constants, for example `const decodeBody = Schema.decodeUnknownSync(Body)`, or keep the entry in `tools/oxlint/tiger/baseline.json`"
      ),
    },
    type: "suggestion",
  },
});

export default definePlugin({
  meta: { name: "tiger-patterns" },
  rules: {
    "acquire-release-constructs-in-acquire-body":
      acquireReleaseConstructsInAcquireBody,
    "contract-binding-matches-name": contractBindingMatchesName,
    "effect-try-needs-catch": effectTryNeedsCatch,
    "effect-ui-view-boundaries": effectUiViewBoundaries,
    "flag-removal-date": flagRemovalDate,
    "hoist-schema-compile": hoistSchemaCompile,
    "no-hand-rolled-hex": noHandRolledHex,
    "no-module-level-mutable-state": noModuleLevelMutableState,
    "no-shared-pending-cache": noSharedPendingCache,
    "no-sleep-in-loop": noSleepInLoop,
    "retain-needs-stage-policy": retainNeedsStagePolicy,
    "shared-waiters": sharedWaiters,
    "tagged-error-no-message-only": taggedErrorNoMessageOnly,
    "watch-effect-actors": watchEffectActors,
  },
});
