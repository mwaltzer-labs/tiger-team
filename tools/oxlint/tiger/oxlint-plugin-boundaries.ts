// @effect-diagnostics nodeBuiltinImport:off -- This Oxlint plugin runs as Node tooling and reads repository files directly.
import { existsSync } from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";

import { definePlugin, defineRule } from "@oxlint/plugins";
import type {
  Context,
  Definition,
  ESTree,
  Scope,
  Variable,
} from "@oxlint/plugins";

import {
  createImportIdentityContext,
  isStableVariable,
} from "./import-identity.ts";
import {
  findVariable,
  getFileImportIndex,
  hasRequireCandidate,
  importSpecifierName,
  propertyName,
  staticStringValue,
  unwrapExpression,
} from "./rule-helpers.ts";

type RuleContext = Context;

type NodeOfType<Type extends ESTree.Node["type"]> = Extract<
  ESTree.Node,
  { type: Type }
>;

type PropertyNode = NodeOfType<"Property">;

const repoRoot = path.resolve(import.meta.dirname, "../../..");

const clientNames = new Set([
  "AtomRpc",
  "FetchHttpClient",
  "HttpClient",
  "RpcClient",
]);

const clientFactories = new Set([
  "createHttpClient",
  "createRpcClient",
  "makeHttpClient",
  "makeRpcClient",
]);

const surfaceConstructorNames = new Set([
  "HttpApi",
  "HttpApiEndpoint",
  "HttpApiGroup",
  "Rpc",
  "RpcGroup",
  "Tool",
  "Toolkit",
]);

const browserContractModules = new Set([
  "packages/capability/rpc-group",
  "packages/capability/web-mcp",
  "packages/core/contracts",
  "packages/devtools/contracts",
]);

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

const workspaceDirExistsCache = new Map<string, boolean>();

const workspaceDirExists = (kind: "apps" | "packages", name: string) => {
  const key = `${kind}/${name}`;
  const cached = workspaceDirExistsCache.get(key);

  if (cached !== undefined) {
    return cached;
  }

  const exists = existsSync(path.join(repoRoot, kind, name));
  workspaceDirExistsCache.set(key, exists);

  return exists;
};

const isWithin = (filename: string, directory: string) =>
  filename === directory || filename.startsWith(`${directory}/`);

const reservedApps = new Set(["cli", "infra", "web"]);

const reservedPackages = new Set(["auth", "capability", "devtools"]);

const isPackage = (filename: string) => isWithin(filename, "packages");

const isCapabilityPackage = (filename: string) =>
  isWithin(filename, "packages/capability");

const isInfraApp = (filename: string) => isWithin(filename, "apps/infra");

const isStackFile = (filename: string) =>
  /^apps\/(?:agent|bot)\/alchemy\.run(?:\.[cm]?[jt]s)?$/u.test(filename);

const isWorkerModule = (filename: string) =>
  /^apps\/(?:relay|site)\/src\//u.test(filename) ||
  (/^apps\/(?:agent|bot)\/(?!(?:scripts|test)\/|[^/]+\.config\.[cm]?[jt]s$)/u.test(
    filename
  ) &&
    !isStackFile(filename));

const isFeature = (filename: string) =>
  /^apps\/[^/]+\/src\/(?:dev\/)?features\/.+/u.test(filename) ||
  isWithin(filename, "apps/site/src/scripts");

const isBrowserZone = (filename: string) =>
  isFeature(filename) ||
  /^apps\/[^/]+\/src\/(?:dev\/)?client\/.+/u.test(filename);

const isStringModule = (node: ESTree.Expression): string | null =>
  staticStringValue(node);

const normalizeWorkspacePath = (
  filename: string,
  specifier: string
): string | null => {
  if (specifier.startsWith(".")) {
    return path.posix.normalize(
      path.posix.join(path.posix.dirname(filename), specifier)
    );
  }

  if (specifier.startsWith("apps/") || specifier.startsWith("packages/")) {
    return path.posix.normalize(specifier);
  }

  if (specifier.startsWith("/")) {
    return workspacePath(specifier);
  }

  const workspacePackage = /^@tiger\/(?<name>[^/]+)(?:\/(?<suffix>.*))?$/u.exec(
    specifier
  );

  if (workspacePackage === null) {
    return null;
  }

  const name = workspacePackage.groups?.name;

  if (name === undefined) {
    return null;
  }

  const suffix = workspacePackage.groups?.suffix ?? "";
  const appPackage = path.posix.join("apps", name, suffix);
  const libraryPackage = path.posix.join("packages", name, suffix);

  if (reservedApps.has(name) || workspaceDirExists("apps", name)) {
    return appPackage;
  }

  if (
    reservedPackages.has(name) ||
    workspaceDirExists("packages", name)
  ) {
    return libraryPackage;
  }

  return null;
};

const importModule = (
  context: RuleContext,
  filename: string,
  node: ESTree.Node,
  specifier: string
) => {
  const target = normalizeWorkspacePath(filename, specifier);

  if (target !== null && isPackage(filename) && isWithin(target, "apps")) {
    context.report({ messageId: "packageApp", node });
  }

  if (
    target !== null &&
    isCapabilityPackage(filename) &&
    isWithin(target, "packages/core")
  ) {
    context.report({ messageId: "capabilityDomain", node });
  }

  if (
    target !== null &&
    !isInfraApp(filename) &&
    isWithin(target, "apps/infra")
  ) {
    context.report({ messageId: "infraOwner", node });
  }

  if (
    target !== null &&
    isWorkerModule(filename) &&
    isStackFile(
      normalizeWorkspacePath(filename, specifier.replace(/[?#].*$/u, "")) ?? ""
    )
  ) {
    context.report({ messageId: "stackImport", node });
  }
};

const browserCapabilityModule = (filename: string, specifier: string) => {
  const target = normalizeWorkspacePath(filename, specifier);

  if (
    specifier.startsWith("@") &&
    target !== null &&
    browserContractModules.has(target)
  ) {
    return false;
  }

  return (
    target !== null &&
    (isWithin(target, "packages/capability") ||
      isWithin(target, "packages/core") ||
      isWithin(target, "packages/devtools") ||
      /^apps\/[^/]+\/src\/capabilities(?:\/|$)/u.test(target))
  );
};

const browserServerModule = (filename: string, specifier: string) => {
  const normalized = specifier.toLowerCase();
  const target = normalizeWorkspacePath(filename, specifier);

  return (
    isBuiltin(specifier) ||
    normalized.startsWith("node:") ||
    /^alchemy(?:\/|$)/u.test(normalized) ||
    normalized.startsWith("@alchemy.run/") ||
    normalized === "cloudflare:workers" ||
    normalized === "@effect/platform-node" ||
    normalized.startsWith("@effect/platform-node/") ||
    normalized === "server-only" ||
    normalized.startsWith("server-only/") ||
    normalized.includes("/httpserver") ||
    /(?:^|\/)server(?:\/|$)/u.test(normalized) ||
    /\.server(?:\.[^/]*)?$/u.test(normalized) ||
    (target !== null && isWithin(target, "apps/infra"))
  );
};

const staticPropertyKeyName = (node: PropertyNode): string | undefined => {
  if (!node.computed && node.key.type === "Identifier") {
    return node.key.name;
  }

  return staticStringValue(node.key) ?? undefined;
};

const staticPropertyName = (node: ESTree.MemberExpression): string | undefined =>
  propertyName(node) ?? undefined;

const rootIdentifierNode = (
  node: ESTree.Expression
): ESTree.Expression | null => {
  let current = node;

  while (current.type === "MemberExpression") {
    current = current.object;
  }

  return current.type === "Identifier" ? current : null;
};

const importedName = (
  node: ESTree.ImportDeclaration["specifiers"][number]
): string | null =>
  node.type === "ImportSpecifier" ? importSpecifierName(node.imported) : null;

const variableOf = (name: string, scope: Scope | null): Variable | undefined =>
  findVariable(scope, name) ?? undefined;

const { importIdentity, isRequireFunction } = createImportIdentityContext({
  unwrapExpression,
  readModuleString: isStringModule,
  readPropertyName: staticPropertyName,
  readPropertyKeyName: staticPropertyKeyName,
  resolveNamespaceModule: (namespace) => {
    if (namespace.name === null) {
      return namespace.module;
    }

    return surfaceConstructorNames.has(namespace.name)
      ? `${namespace.module}/${namespace.name}`
      : null;
  },
});

type TransportKind = "client" | "factory";

const transportKindForName = (name: string): TransportKind | null => {
  if (clientNames.has(name)) {
    return "client";
  }

  if (clientFactories.has(name)) {
    return "factory";
  }

  return null;
};

const isTransportNamespace = (module: string) =>
  /(?:^|\/)(?:atomrpc|fetchhttpclient|http|http-api|httpapi|httpclient|rpc|rpcclient)$/iu.test(
    module
  );

const transportKindForExpression = (
  expression: ESTree.Expression,
  scope: Scope | null,
  context: RuleContext
): TransportKind | null => {
  const identity = importIdentity(expression, scope, context);

  if (identity === null) {
    return null;
  }

  if (identity.name !== null) {
    return transportKindForName(identity.name);
  }

  return isTransportNamespace(identity.module) ? "client" : null;
};

const isTypeOnlyDefinition = (definition: Definition) => {
  if (
    definition.node.type === "TSInterfaceDeclaration" ||
    definition.node.type === "TSTypeAliasDeclaration"
  ) {
    return true;
  }

  if (definition.type === "ImportBinding") {
    const { parent } = definition.node;

    if (
      parent?.type === "ImportDeclaration" &&
      (parent.importKind === "type" ||
        (definition.node.type === "ImportSpecifier" &&
          definition.node.importKind === "type"))
    ) {
      return true;
    }
  }

  return (
    definition.node.type === "VariableDeclarator" &&
    definition.node.parent.type === "VariableDeclaration" &&
    definition.node.parent.declare === true
  );
};

const isDeclaredLocally = (name: string, scope: Scope | null): boolean =>
  scope !== null &&
  ((scope.set
    .get(name)
    ?.defs.some((definition) => !isTypeOnlyDefinition(definition)) ??
    false) ||
    isDeclaredLocally(name, scope.upper));

const isReference = (node: ESTree.Node, scope: Scope | null): boolean =>
  scope !== null &&
  (scope.references.some((reference) => reference.identifier === node) ||
    scope.through.some((reference) => reference.identifier === node) ||
    isReference(node, scope.upper));

const isTypePosition = (node: ESTree.Node): boolean => {
  let current = node;

  while (true) {
    const { parent } = current;

    if (parent === null) {
      return false;
    }

    if (
      parent.type === "TSTypeAnnotation" ||
      parent.type === "TSTypeReference" ||
      parent.type === "TSQualifiedName" ||
      parent.type === "TSTypeQuery" ||
      parent.type === "TSImportType" ||
      parent.type === "TSInterfaceDeclaration" ||
      parent.type === "TSTypeAliasDeclaration"
    ) {
      return true;
    }

    current = parent;
  }
};

const globalObjects = new Set(["global", "globalThis", "self", "window"]);

const resolvesGlobalObject = (
  expression: ESTree.Expression,
  scope: Scope | null,
  context: RuleContext,
  seen = new Set<Definition["node"]>()
): boolean => {
  const value = unwrapExpression(expression);

  if (value.type !== "Identifier") {
    return false;
  }

  const variable = variableOf(value.name, scope);
  const definition = variable?.defs[0];

  if (definition === undefined) {
    return globalObjects.has(value.name);
  }

  if (seen.has(definition.node)) {
    return false;
  }

  seen.add(definition.node);

  return (
    definition.type === "Variable" &&
    definition.node.type === "VariableDeclarator" &&
    definition.node.id.type === "Identifier" &&
    definition.node.init !== null &&
    variable !== undefined &&
    isStableVariable(variable) &&
    resolvesGlobalObject(
      definition.node.init,
      context.sourceCode.getScope(definition.node),
      context,
      seen
    )
  );
};

const moduleSourceVisitors = (
  context: RuleContext,
  report: (node: ESTree.Node, source: ESTree.Expression) => void,
  hasRequire: () => boolean
) => ({
  CallExpression(node: ESTree.CallExpression) {
    if (!hasRequire()) {
      return;
    }

    const [argument] = node.arguments;

    if (
      argument !== undefined &&
      argument.type !== "SpreadElement" &&
      isRequireFunction(node.callee, context.sourceCode.getScope(node), context)
    ) {
      report(node, argument);
    }
  },
  ExportAllDeclaration(node: ESTree.ExportAllDeclaration) {
    report(node, node.source);
  },
  ExportNamedDeclaration(node: ESTree.ExportNamedDeclaration) {
    if (node.source !== null) {
      report(node, node.source);
    }
  },
  ImportDeclaration(node: ESTree.ImportDeclaration) {
    report(node, node.source);
  },
  ImportExpression(node: ESTree.ImportExpression) {
    report(node, node.source);
  },
  TSImportEqualsDeclaration(node: ESTree.TSImportEqualsDeclaration) {
    if (node.moduleReference.type === "TSExternalModuleReference") {
      report(node, node.moduleReference.expression);
    }
  },
  TSImportType(node: ESTree.TSImportType) {
    report(node, node.source);
  },
});

const noCrossLayerImports = defineRule({
  createOnce(context) {
    let filename = "";
    let fileHasRequire = false;

    const report = (node: ESTree.Node, source: ESTree.Expression) => {
      const specifier = isStringModule(source);

      if (specifier !== null) {
        importModule(context, filename, node, specifier);
      }
    };

    return {
      before() {
        filename = workspacePath(context.filename);
        fileHasRequire = hasRequireCandidate(context.sourceCode.text);
      },
      ...moduleSourceVisitors(context, report, () => fileHasRequire),
    };
  },
  meta: {
    docs: {
      description:
        "Keep package, capability, infrastructure, and Stack file imports inside their owning layers.",
    },
    messages: {
      capabilityDomain:
        "packages/capability cannot import packages/core domain code. Core depends on capability, so this import makes a cycle. Fix: move the shared type into `packages/capability`, or pass the value in as a parameter.",
      infraOwner:
        "This module imports Stack wiring from apps/infra. The Stack owns its wiring, and outside imports braid deploy code into runtime code. Fix: import the capability or service contract the Stack provides, for example from `@tiger/core`.",
      stackImport:
        "Worker modules cannot import alchemy.run.ts. The Stack file is deploy code, and this import puts it in the Worker bundle. Fix: move the shared value into its own module, and import that module from both places.",
      packageApp:
        "Packages cannot import application code. Dependencies run from apps to packages, so this import makes a cycle. Fix: move the shared code into a package under `packages/`, or have the app pass it in.",
    },
    type: "problem",
  },
});

const noCoreAdapters = defineRule({
  createOnce(context) {
    let filename = "";
    let fileHasRequire = false;

    const report = (node: ESTree.Node, source: ESTree.Expression) => {
      const specifier = isStringModule(source);

      if (specifier === null) {
        return;
      }

      const target = normalizeWorkspacePath(filename, specifier);

      const domainModule =
        target !== null &&
        (isWithin(target, "packages/core") ||
          isWithin(target, "packages/capability"));

      const domainLibrary = /^(?:effect|xstate|@xstate\/effect)(?:\/|$)/u.test(
        specifier
      );

      const httpModule = /^effect\/(?:unstable\/)?http(?:[^/]*)(?:\/|$)/u.test(
        specifier
      );

      const adapterModule = /(?:^|\/)(?:adapters?|vendors?)(?:\/|$)/u.test(
        target ?? specifier
      );

      if ((!domainModule && !domainLibrary) || httpModule || adapterModule) {
        context.report({ messageId: "coreAdapter", node });
      }
    };

    return {
      before() {
        filename = workspacePath(context.filename);

        if (!isWithin(filename, "packages/core/src")) {
          return false;
        }

        fileHasRequire = hasRequireCandidate(context.sourceCode.text);
      },
      ...moduleSourceVisitors(context, report, () => fileHasRequire),
    };
  },
  meta: {
    docs: {
      description:
        "Core owns ports and domain logic; HTTP clients and vendor implementations belong in adapter cartridges.",
    },
    messages: {
      coreAdapter:
        "Core cannot import HTTP clients or adapters. Core owns job-shaped ports, so a provider inside it cannot be swapped or removed. Fix: declare a port in `packages/core`, implement it in an adapter module or app, and provide it from the composition root.",
    },
    type: "problem",
  },
});

const noBrowserServerImports = defineRule({
  createOnce(context) {
    let filename = "";
    let fileHasRequire = false;

    const report = (node: ESTree.Node, source: ESTree.Expression) => {
      const specifier = isStringModule(source);

      if (specifier !== null) {
        if (browserServerModule(filename, specifier)) {
          context.report({ messageId: "serverImport", node });
        }

        if (browserCapabilityModule(filename, specifier)) {
          context.report({ messageId: "capabilityImport", node });
        }
      }
    };

    return {
      before() {
        filename = workspacePath(context.filename);

        if (!isBrowserZone(filename)) {
          return false;
        }

        fileHasRequire = hasRequireCandidate(context.sourceCode.text);
      },
      ...moduleSourceVisitors(context, report, () => fileHasRequire),
    };
  },
  meta: {
    docs: {
      description:
        "Keep Node, Alchemy, Worker, infrastructure, and server-only modules out of browser zones.",
    },
    messages: {
      capabilityImport:
        "Feature and client modules can import only browser-safe contract entry points. Capability handlers and domain implementation would ship server code to the browser. Fix: import from `@tiger/core/contracts`, `@tiger/capability/rpc-group`, or `@tiger/capability/web-mcp`, and reach the handler through the `RpcClient`.",
      serverImport:
        "Feature and client modules cannot import Node, Alchemy, Worker, infra, or server-only modules. The browser bundle would fail to build or leak server code. Fix: put the work behind a server capability and call it from the browser client layer.",
    },
    type: "problem",
  },
});

const isGlobalFetch = (node: ESTree.Node, scope: Scope | null) =>
  node.type === "Identifier" &&
  node.name === "fetch" &&
  !isDeclaredLocally("fetch", scope);

const noFeatureTransport = defineRule({
  createOnce(context) {
    const report = (node: ESTree.Node) => {
      context.report({ messageId: "featureTransport", node });
    };

    return {
      before() {
        if (!isFeature(workspacePath(context.filename))) {
          return false;
        }
      },
      CallExpression(node) {
        const scope = context.sourceCode.getScope(node);
        const callee = unwrapExpression(node.callee);
        const root = rootIdentifierNode(callee);
        const [moduleArgument] = node.arguments;

        const rootScope =
          root === null ? null : context.sourceCode.getScope(root);

        if (
          isGlobalFetch(callee, scope) ||
          isGlobalFetch(root ?? node, rootScope) ||
          transportKindForExpression(callee, scope, context) !== null ||
          (root !== null &&
            transportKindForExpression(root, rootScope, context) !== null) ||
          (moduleArgument !== undefined &&
            moduleArgument.type !== "SpreadElement" &&
            isTransportNamespace(isStringModule(moduleArgument) ?? "") &&
            isRequireFunction(node.callee, scope, context))
        ) {
          report(node);
        }
      },
      Identifier(node) {
        const scope = context.sourceCode.getScope(node);
        const { parent } = node;

        if (
          node.name !== "fetch" ||
          !isReference(node, scope) ||
          isDeclaredLocally("fetch", scope) ||
          (parent.type === "MemberExpression" &&
            (parent.object === node ||
              (parent.property === node && !parent.computed))) ||
          (parent.type === "CallExpression" && parent.callee === node)
        ) {
          return;
        }

        report(node);
      },
      ImportDeclaration(node) {
        for (const specifier of node.specifiers) {
          const name = importedName(specifier);

          if (name !== null && (clientNames.has(name) || name === "fetch")) {
            report(specifier);
          }

          if (
            specifier.type === "ImportNamespaceSpecifier" &&
            isTransportNamespace(node.source.value)
          ) {
            report(specifier);
          }
        }
      },
      ImportExpression(node) {
        const source = isStringModule(node.source);

        if (source !== null && isTransportNamespace(source)) {
          report(node);
        }
      },
      MemberExpression(node) {
        const property = staticPropertyName(node);
        const scope = context.sourceCode.getScope(node);

        if (
          property === "fetch" &&
          resolvesGlobalObject(node.object, scope, context)
        ) {
          report(node);

          return;
        }

        if (
          node.object.type === "Identifier" &&
          node.object.name === "fetch" &&
          !isDeclaredLocally("fetch", scope) &&
          !(
            node.parent.type === "CallExpression" && node.parent.callee === node
          )
        ) {
          report(node);
        }
      },
      NewExpression(node) {
        const scope = context.sourceCode.getScope(node);
        const root = rootIdentifierNode(node.callee);

        if (
          (node.callee.type === "Identifier" &&
            node.callee.name === "HttpClient") ||
          transportKindForExpression(node.callee, scope, context) !== null ||
          (root !== null &&
            transportKindForExpression(
              root,
              context.sourceCode.getScope(root),
              context
            ) !== null)
        ) {
          report(node);
        }
      },
      VariableDeclarator(node) {
        if (
          node.id.type !== "ObjectPattern" ||
          node.init === null ||
          !resolvesGlobalObject(
            node.init,
            context.sourceCode.getScope(node),
            context
          )
        ) {
          return;
        }

        for (const property of node.id.properties) {
          if (
            property.type === "Property" &&
            staticPropertyKeyName(property) === "fetch"
          ) {
            report(property.key);
          }
        }
      },
    };
  },
  meta: {
    docs: {
      description:
        "Keep feature views on their client module instead of constructing transport or making requests.",
    },
    messages: {
      featureTransport:
        "Features and site scripts cannot use fetch or construct transport clients. A direct request hides the transport boundary from review and tests. Fix: move the request into a typed function in `apps/<app>/src/client` and call that function.",
    },
    type: "problem",
  },
});

const surfaceConstructors = new Map<string, ReadonlySet<string>>([
  ["HttpApi", new Set(["make"])],
  [
    "HttpApiEndpoint",
    new Set([
      "del",
      "delete",
      "get",
      "head",
      "make",
      "options",
      "patch",
      "post",
      "put",
    ]),
  ],
  ["HttpApiGroup", new Set(["make"])],
  ["Rpc", new Set(["make"])],
  ["RpcGroup", new Set(["make"])],
  ["Tool", new Set(["make"])],
  ["Toolkit", new Set(["make"])],
]);

const allSurfaceMethods = new Set(
  [...surfaceConstructors.values()].flatMap((methods) => [...methods]),
);

const surfaceConstructorName = (
  expression: ESTree.Expression,
  nodeForScope: ESTree.Node,
  context: RuleContext,
  hasSurfaceCandidate: boolean
): string | null => {
  const object = unwrapExpression(expression);

  if (object.type === "MemberExpression") {
    const name = staticPropertyName(object);

    return name !== undefined && surfaceConstructors.has(name) ? name : null;
  }

  if (object.type !== "Identifier" || !hasSurfaceCandidate) {
    return null;
  }

  const scope = context.sourceCode.getScope(nodeForScope);
  const identity = importIdentity(object, scope, context);

  if (identity === null) {
    return null;
  }

  if (identity.name !== null && surfaceConstructors.has(identity.name)) {
    return identity.name;
  }

  const moduleName = identity.module.split("/").at(-1);

  return moduleName !== undefined && surfaceConstructors.has(moduleName)
    ? moduleName
    : null;
};

const surfaceCallName = (
  expression: ESTree.Expression,
  nodeForScope: ESTree.Node,
  context: RuleContext,
  hasSurfaceCandidate: boolean
): string | null => {
  const callee = unwrapExpression(expression);

  if (callee.type === "MemberExpression") {
    const method = staticPropertyName(callee);

    if (method === undefined || !allSurfaceMethods.has(method)) {
      return null;
    }

    const constructor = surfaceConstructorName(
      callee.object,
      nodeForScope,
      context,
      hasSurfaceCandidate
    );

    return constructor !== null &&
      surfaceConstructors.get(constructor)?.has(method) === true
      ? `${constructor}.${method}`
      : null;
  }

  if (callee.type !== "Identifier" || !hasSurfaceCandidate) {
    return null;
  }

  const identity = importIdentity(
    callee,
    context.sourceCode.getScope(nodeForScope),
    context
  );
  const moduleName = identity?.module.split("/").at(-1);

  return identity?.name !== null &&
    identity?.name !== undefined &&
    moduleName !== undefined &&
    surfaceConstructors.get(moduleName)?.has(identity.name) === true
    ? `${moduleName}.${identity.name}`
    : null;
};

const noHandRolledSurface = defineRule({
  createOnce(context) {
    let filename = "";
    let checkWebMcp = true;
    let checkCapability = true;
    let hasSurfaceCandidate = false;

    return {
      before() {
        filename = workspacePath(context.filename);
        checkWebMcp = filename !== "packages/capability/src/to-web-mcp.ts";
        checkCapability = !isCapabilityPackage(filename);
        hasSurfaceCandidate = false;
      },
      Program(node) {
        if (!checkCapability) {
          return;
        }

        const index = getFileImportIndex(node, context.sourceCode.text);
        hasSurfaceCandidate = index.hasSurfaceCandidate;
      },
      MemberExpression(node) {
        if (checkWebMcp && staticPropertyName(node) === "registerTool") {
          context.report({ messageId: "webMcp", node });
        }
      },
      Property(node) {
        if (
          checkWebMcp &&
          node.parent?.type === "ObjectPattern" &&
          ((!node.computed &&
            node.key.type === "Identifier" &&
            node.key.name === "registerTool") ||
            (node.key.type === "Literal" && node.key.value === "registerTool"))
        ) {
          context.report({ messageId: "webMcp", node });
        }
      },
      CallExpression(node) {
        if (!checkCapability) {
          return;
        }

        let callee = unwrapExpression(node.callee);

        if (callee.type === "MemberExpression") {
          const prop = staticPropertyName(callee);

          if (prop === "apply" || prop === "call") {
            callee = unwrapExpression(callee.object);
          }
        }

        const call = surfaceCallName(callee, node, context, hasSurfaceCandidate);

        if (call !== null) {
          context.report({
            data: { call },
            messageId: "handRolled",
            node,
          });
        }
      },
    };
  },
  meta: {
    docs: {
      description:
        "Build RPC, HTTP, MCP, and WebMCP surfaces from contracts through packages/capability projections.",
    },
    messages: {
      webMcp:
        "registerTool hand-rolls a browser surface. WebMCP tools must share the capability schemas and approval metadata. Fix: project the action with `toWebMcp`.",
      handRolled:
        "{{call}} hand-rolls a surface. A hand-built surface drifts from the schemas every other surface shares. Fix: declare the action with `defineContract`, bind it with `implement`, and project it with `toRpcGroup`, `toRpc`, `toHttpApi`, or `toToolkit`.",
    },
    type: "problem",
  },
});

const browserGlobals = new Set([
  "document",
  "localStorage",
  "navigator",
  "sessionStorage",
  "window",
]);

const isServerSource = (filename: string) =>
  /^(?:apps|packages)\/[^/]+\/src\/.+/u.test(filename) &&
  !isBrowserZone(filename);

const noBrowserGlobalsOnServer = defineRule({
  createOnce(context) {
    const report = (node: ESTree.Node, name: string) => {
      context.report({
        data: { name },
        messageId: "browserGlobal",
        node,
      });
    };

    return {
      before() {
        if (!isServerSource(workspacePath(context.filename))) {
          return false;
        }
      },
      Identifier(node) {
        if (!browserGlobals.has(node.name) || isTypePosition(node)) {
          return;
        }

        const scope = context.sourceCode.getScope(node);

        if (!isReference(node, scope) || isDeclaredLocally(node.name, scope)) {
          return;
        }

        const { parent } = node;

        if (
          (parent.type === "MemberExpression" &&
            (parent.object === node ||
              (parent.property === node && !parent.computed))) ||
          (parent.type === "Property" &&
            parent.key === node &&
            !parent.computed &&
            !parent.shorthand) ||
          (parent.type === "UnaryExpression" && parent.operator === "typeof")
        ) {
          return;
        }

        report(node, node.name);
      },
      MemberExpression(node) {
        if (
          node.object.type === "Identifier" &&
          browserGlobals.has(node.object.name)
        ) {
          const scope = context.sourceCode.getScope(node);

          if (!isDeclaredLocally(node.object.name, scope)) {
            report(node.object, node.object.name);

            return;
          }
        }

        const property = staticPropertyName(node);

        if (property !== undefined && browserGlobals.has(property)) {
          const scope = context.sourceCode.getScope(node);

          if (resolvesGlobalObject(node.object, scope, context)) {
            report(node.property, property);
          }
        }
      },
      VariableDeclarator(node) {
        if (node.id.type !== "ObjectPattern" || node.init === null) {
          return;
        }

        let hasBrowserProperty = false;

        for (const property of node.id.properties) {
          if (property.type === "Property") {
            const name = staticPropertyKeyName(property);

            if (name !== undefined && browserGlobals.has(name)) {
              hasBrowserProperty = true;
              break;
            }
          }
        }

        if (
          !hasBrowserProperty ||
          !resolvesGlobalObject(
            node.init,
            context.sourceCode.getScope(node),
            context
          )
        ) {
          return;
        }

        for (const property of node.id.properties) {
          if (property.type !== "Property") {
            continue;
          }

          const name = staticPropertyKeyName(property);

          if (name !== undefined && browserGlobals.has(name)) {
            report(property.key, name);
          }
        }
      },
    };
  },
  meta: {
    docs: {
      description:
        "Keep browser-only globals in apps/*/src/client and apps/*/src/features.",
    },
    messages: {
      browserGlobal:
        "{{name}} exists only in a browser. Server, Worker, and package code runs without it, so this throws at runtime. Fix: move the code into `apps/*/src/client`, `apps/*/src/features`, or `apps/site/src/scripts`, or pass the value in from the browser.",
    },
    type: "problem",
  },
});

const isDevtoolsModule = (target: string) =>
  isWithin(target, "packages/devtools") ||
  /^packages\/auth\/(?:(?:src|dist)\/)?devtools(?:\/|\.|$)/u.test(target);

const devFolderOf = (target: string) =>
  /^(?<folder>apps\/[^/]+\/src\/dev)(?:\/|$)/u.exec(target)?.groups?.folder;

const isTestSource = (filename: string) =>
  /^(?:apps|packages)\/[^/]+\/test(?:\/|$)/u.test(filename);

const mayUseDevtools = (filename: string) =>
  isWithin(filename, "packages/devtools") ||
  isWithin(filename, "apps/cli") ||
  isTestSource(filename) ||
  devFolderOf(filename) !== undefined;

const noDevtoolsInProduction = defineRule({
  createOnce(context) {
    let filename = "";
    let fileHasRequire = false;

    const check = (node: ESTree.Node, source: ESTree.Expression) => {
      const specifier = isStringModule(source);

      const target =
        specifier === null ? null : normalizeWorkspacePath(filename, specifier);

      if (target === null) {
        return;
      }

      if (isDevtoolsModule(target) && !mayUseDevtools(filename)) {
        context.report({ messageId: "devtools", node });
      }

      const folder = devFolderOf(target);

      if (
        folder !== undefined &&
        !isWithin(filename, folder) &&
        !isTestSource(filename)
      ) {
        context.report({ data: { folder }, messageId: "devFolder", node });
      }
    };

    return {
      before() {
        filename = workspacePath(context.filename);
        fileHasRequire = hasRequireCandidate(context.sourceCode.text);
      },
      ...moduleSourceVisitors(context, check, () => fileHasRequire),
    };
  },
  meta: {
    docs: {
      description:
        "Keep devtools and test people out of anything a production entry can reach.",
    },
    messages: {
      devFolder:
        "Only modules inside {{folder}} may import it. The dev composition is an entry of its own, and production code must not reach it. Fix: move the importing module under `{{folder}}`, or import a production module instead.",
      devtools:
        "Devtools and test people (@tiger/devtools, @tiger/auth/devtools) belong in apps/*/src/dev/**, apps/cli, or tests. Devtools capabilities bypass per-request auth, so a production composition must never include them. Fix: move this import into `apps/<app>/src/dev/`, `apps/cli`, or a test file.",
    },
    type: "problem",
  },
});

export default definePlugin({
  meta: { name: "tiger-boundaries" },
  rules: {
    "no-browser-globals-on-server": noBrowserGlobalsOnServer,
    "no-browser-server-imports": noBrowserServerImports,
    "no-core-adapters": noCoreAdapters,
    "no-cross-layer-imports": noCrossLayerImports,
    "no-devtools-in-production": noDevtoolsInProduction,
    "no-feature-transport": noFeatureTransport,
    "no-hand-rolled-surface": noHandRolledSurface,
  },
});
