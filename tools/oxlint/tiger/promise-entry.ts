import path from "node:path";

import { definePlugin, defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";
import { Predicate } from "effect";
import { staticStringValue, unwrapExpression, workspacePath } from "./rule-helpers.ts";

const botSrcPrefix = "apps/bot/src/";

const botTestPrefix = "apps/bot/test/";

const storesDir = "apps/bot/src/stores";

const storesPrefix = "apps/bot/src/stores/";

const storesCoreDir = "apps/bot/src/stores/core";

const storesCorePrefix = "apps/bot/src/stores/core/";

const storesRuntimeStem = "apps/bot/src/stores/d1";

const storesRuntimeFile = `${storesRuntimeStem}.ts`;

const allowedEntryFiles = new Set([
  "apps/bot/src/index.ts",
  "apps/bot/src/events-object.ts",
  "apps/bot/src/discord-standby.ts",
  "apps/bot/src/prep-draft-workflow.ts",
  "apps/bot/src/e2e-stage.ts",
  "apps/bot/test/run-effect.ts",
  "apps/bot/test/store-runtime-tracker.ts",
]);

const directRuntimeCalls = new Set(["enterStores"]);

const removedRunner = ["store", "Promise", "Runner"].join("");

const removedHelperNames = new Set([
  removedRunner,
  `${removedRunner[0]?.toUpperCase()}${removedRunner.slice(1)}`,
  "withStores",
  "withLazyStores",
  "withDeferredStores",
  "openStores",
]);

const removedFunctionNames = new Set(["runStore", "runStoreExit"]);

const reexportEntryFiles = new Set([
  "packages/core/src/discord/index.ts",
  "packages/core/src/data/contracts.ts",
]);

const defaultReexportFile = "apps/bot/test/fake-discord/worker.ts";

const reexportScopePattern = /^(?:apps|packages)\/[^/]+\/(?:src|test|scripts)\//u;

const aliasedRuntimeHelpers = new Set([
  ...directRuntimeCalls,
  "entryRuntime",
]);

const effectModules = new Set(["effect", "effect/Effect"]);

const managedRuntimeModules = new Set(["effect/ManagedRuntime"]);

const effectRunMethods = new Set([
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

const managedRuntimeRunMethods = new Set([
  "runCallback",
  "runFork",
  "runPromise",
  "runPromiseExit",
  "runSync",
  "runSyncExit",
]);

const runtimeTypeNames = new Set(["EntryRun"]);

const runtimeParamNames = new Set(["stores", "getStores"]);

const d1DatabaseTypeName = "D1Database";

const coreImportRoots = ["apps/", "packages/", "tools/", "scripts/"] as const;

const workspacePattern = /(?:^|\/)(?<workspace>(?:apps|packages|tools|scripts)\/.+)$/u;

const runtimeSourcePattern = /^(?:apps|packages)\/[^/]+\/src\//u;

const testFilePattern = /\.test\.[cm]?[jt]sx?$/u;

const urlSchemePattern = /^[a-zA-Z][a-zA-Z\d+.-]*:/u;

const queryOrHashPattern = /[?#][\s\S]*$/u;

function isInNodeModules(file: string): boolean {
  return file.split("/").includes("node_modules");
}

function isDirectStoreFile(file: string): boolean {
  if (!file.startsWith(storesPrefix) || !file.endsWith(".ts")) {
    return false;
  }

  return !file.slice(storesPrefix.length).includes("/");
}

function keyName(key: ESTree.Node, computed: boolean): string | null {
  if (!computed) {
    if (key.type === "Identifier") {
      return key.name;
    }

    return key.type === "Literal" && Predicate.isString(key.value) ? key.value : null;
  }

  return staticStringValue(key);
}

function directRuntimeCallName(calleeNode: ESTree.Expression): string | null {
  const callee = unwrapExpression(calleeNode);

  return callee.type === "Identifier" && directRuntimeCalls.has(callee.name) ? callee.name : null;
}

function isEffectRootMember(
  node: ESTree.Expression,
  effectRootBindings: ReadonlySet<string>,
  memberName: "Effect" | "ManagedRuntime",
): boolean {
  const unwrapped = unwrapExpression(node);

  if (unwrapped.type !== "MemberExpression" || unwrapped.object.type === "Super") {
    return false;
  }

  const receiver = unwrapExpression(unwrapped.object);

  return (
    receiver.type === "Identifier" &&
    effectRootBindings.has(receiver.name) &&
    keyName(unwrapped.property, unwrapped.computed) === memberName
  );
}

function runtimeMemberName(
  member: ESTree.MemberExpression,
  effectBindings: ReadonlySet<string>,
  effectRootBindings: ReadonlySet<string>,
  managedRuntimeBindings: ReadonlySet<string>,
): string | null {
  if (member.object.type === "Super") {
    return null;
  }

  const method = keyName(member.property, member.computed);

  if (method === null) {
    return null;
  }

  const receiver = unwrapExpression(member.object);

  if (receiver.type === "Identifier") {
    if (receiver.name === "entryRuntime" && method === "open") {
      return "entryRuntime.open";
    }

    if (managedRuntimeBindings.has(receiver.name) && method === "make") {
      return "ManagedRuntime.make";
    }

    if ((effectBindings.has(receiver.name) || effectRootBindings.has(receiver.name)) && effectRunMethods.has(method)) {
      return `Effect.${method}`;
    }

    return null;
  }

  if (isEffectRootMember(receiver, effectRootBindings, "Effect") && effectRunMethods.has(method)) {
    return `Effect.${method}`;
  }

  if (isEffectRootMember(receiver, effectRootBindings, "ManagedRuntime") && method === "make") {
    return "ManagedRuntime.make";
  }

  return null;
}

function isDynamicImportSource(node: ESTree.Expression, modules: ReadonlySet<string>): boolean {
  const unwrapped = unwrapExpression(node);

  if (unwrapped.type !== "AwaitExpression") {
    return false;
  }

  const target = unwrapExpression(unwrapped.argument);

  if (target.type !== "ImportExpression") {
    return false;
  }

  const source = staticStringValue(target.source);

  return source !== null && modules.has(source);
}

function isStoresRuntimePath(resolved: string): boolean {
  return resolved === storesRuntimeFile || resolved === storesRuntimeStem;
}

function typeReferenceName(typeName: ESTree.TSTypeName): string | null {
  if (typeName.type === "Identifier") {
    return typeName.name;
  }

  if (typeName.type === "TSQualifiedName") {
    return typeName.right.name;
  }

  return null;
}

function isSameBindingName(node: ESTree.Node, expected: string): boolean {
  if (node.type === "Identifier") {
    return node.name === expected;
  }

  return node.type === "AssignmentPattern" && node.left.type === "Identifier" && node.left.name === expected;
}

function inspectParameter(node: ESTree.Node | null | undefined, onMatch: (name: string, target: ESTree.Node) => void): void {
  if (node === null || node === undefined) {
    return;
  }

  if (node.type === "Identifier") {
    if (runtimeParamNames.has(node.name)) {
      onMatch(node.name, node);
    }

    return;
  }

  if (node.type === "AssignmentPattern") {
    inspectParameter(node.left, onMatch);

    return;
  }

  if (node.type === "RestElement") {
    inspectParameter(node.argument, onMatch);

    return;
  }

  if (node.type === "TSParameterProperty") {
    inspectParameter(node.parameter, onMatch);

    return;
  }

  if (node.type === "ArrayPattern") {
    for (const element of node.elements) {
      inspectParameter(element, onMatch);
    }

    return;
  }

  if (node.type === "ObjectPattern") {
    for (const property of node.properties) {
      if (property.type === "RestElement") {
        inspectParameter(property.argument, onMatch);
        continue;
      }

      const name = keyName(property.key, property.computed);

      if (name !== null && runtimeParamNames.has(name)) {
        onMatch(name, property);

        if (isSameBindingName(property.value, name)) {
          continue;
        }
      }

      inspectParameter(property.value, onMatch);
    }
  }
}

function isRelativeUrlPath(specifier: string): boolean {
  return specifier.startsWith(".") || (!specifier.startsWith("/") && !urlSchemePattern.test(specifier));
}

function resolveRelativeRepoPath(file: string, specifier: string, allowBareRelative = false): string | null {
  if (!specifier.startsWith(".") && !(allowBareRelative && isRelativeUrlPath(specifier))) {
    return null;
  }

  const stripped = specifier.replace(queryOrHashPattern, "");

  return path.posix.normalize(path.posix.join(path.posix.dirname(file), stripped));
}

function isRuntimeSourceFile(file: string): boolean {
  return runtimeSourcePattern.test(file) && !testFilePattern.test(file);
}

function isImportMeta(node: ESTree.Expression | ESTree.Super): boolean {
  if (node.type === "Super") {
    return false;
  }

  const unwrapped = unwrapExpression(node);

  return (
    unwrapped.type === "MetaProperty" &&
    unwrapped.meta.name === "import" &&
    unwrapped.property.name === "meta"
  );
}

function isImportMetaProperty(node: ESTree.Expression, property: "url" | "resolve"): boolean {
  const unwrapped = unwrapExpression(node);

  return (
    unwrapped.type === "MemberExpression" &&
    isImportMeta(unwrapped.object) &&
    keyName(unwrapped.property, unwrapped.computed) === property
  );
}

function isMockModuleCall(callee: ESTree.Expression): boolean {
  const unwrapped = unwrapExpression(callee);

  if (unwrapped.type !== "MemberExpression" || unwrapped.object.type === "Super") {
    return false;
  }

  const receiver = unwrapExpression(unwrapped.object);

  return (
    receiver.type === "Identifier" &&
    receiver.name === "mock" &&
    keyName(unwrapped.property, unwrapped.computed) === "module"
  );
}

function isCorePath(resolved: string): boolean {
  return resolved === storesCoreDir || resolved.startsWith(storesCorePrefix);
}

function isStorePath(resolved: string): boolean {
  return resolved === storesDir || resolved.startsWith(storesPrefix);
}

const noPromiseEntry = defineRule({
  create(context) {
    const file = workspacePath(path.resolve(context.cwd, context.filename), context.cwd, workspacePattern);

    if (isInNodeModules(file)) {
      return {};
    }

    const inBotSrc = file.startsWith(botSrcPrefix);
    const inBotTest = file.startsWith(botTestPrefix);

    if (!inBotSrc && !inBotTest) {
      return {};
    }

    const reportRemoved = (name: string | null, node: ESTree.Node) => {
      if (name !== null && removedHelperNames.has(name)) {
        context.report({ data: { name }, messageId: "removedHelper", node });
      }
    };

    const reportRemovedFunction = (name: string | null, node: ESTree.Node) => {
      if (name !== null && removedFunctionNames.has(name)) {
        context.report({ data: { name }, messageId: "removedHelper", node });
      }
    };

    const removedVisitor = {
      ClassDeclaration: (node: ESTree.Class) => reportRemoved(node.id?.name ?? null, node),
      FunctionDeclaration(node: ESTree.Function) {
        reportRemoved(node.id?.name ?? null, node);
        reportRemovedFunction(node.id?.name ?? null, node);
      },
      ImportDefaultSpecifier: (node: ESTree.ImportDefaultSpecifier) => reportRemoved(node.local.name, node),
      ImportSpecifier: (node: ESTree.ImportSpecifier) => reportRemoved(keyName(node.imported, false), node),
      TSInterfaceDeclaration: (node: ESTree.TSInterfaceDeclaration) => reportRemoved(node.id.name, node),
      TSTypeAliasDeclaration: (node: ESTree.TSTypeAliasDeclaration) => reportRemoved(node.id.name, node),
      VariableDeclarator(node: ESTree.VariableDeclarator) {
        const name = node.id.type === "Identifier" ? node.id.name : null;
        reportRemoved(name, node);

        if (node.init?.type === "ArrowFunctionExpression" || node.init?.type === "FunctionExpression") {
          reportRemovedFunction(name, node);
        }
      },
    };

    if (file === storesRuntimeFile || allowedEntryFiles.has(file)) {
      return removedVisitor;
    }

    const allowD1Type = isDirectStoreFile(file);
    const inStores = file.startsWith(storesPrefix);
    const effectBindings = new Set(["Effect"]);
    const effectRootBindings = new Set<string>();
    const managedRuntimeBindings = new Set(["ManagedRuntime"]);
    const storeBindings = new Set<string>();

    const reportParam = (name: string, node: ESTree.Node) => {
      context.report({
        data: { name },
        messageId: "runtimeParameter",
        node,
      });
    };

    const checkParams = (node: { readonly params: readonly ESTree.Node[] }) => {
      for (const param of node.params) {
        inspectParameter(param, reportParam);
      }
    };

    const isForbiddenAlias = (imported: string): boolean => {
      if (aliasedRuntimeHelpers.has(imported)) {
        return true;
      }

      if (!inBotSrc) {
        return false;
      }

      if (runtimeTypeNames.has(imported)) {
        return true;
      }

      return !allowD1Type && imported === d1DatabaseTypeName;
    };

    const callVisitor = {
      ...removedVisitor,
      CallExpression(node: ESTree.CallExpression) {
        if (node.callee.type === "Super") {
          return;
        }

        const name = directRuntimeCallName(node.callee);

        if (name !== null) {
          context.report({
            data: { name },
            messageId: "runtimeCall",
            node: node.callee,
          });

          return;
        }

        const callee = unwrapExpression(node.callee);

        if (callee.type !== "MemberExpression") {
          return;
        }

        const method = keyName(callee.property, callee.computed);

        const receiver = callee.object.type === "Super" ? null : unwrapExpression(callee.object);

        if (inBotSrc && !inStores && method === "layer" && receiver?.type === "Identifier" && (receiver.name.endsWith("Store") || storeBindings.has(receiver.name))) {
          context.report({
            data: { name: receiver.name },
            messageId: "storeLayer",
            node: callee,
          });

          return;
        }

        if (
          method !== null &&
          managedRuntimeRunMethods.has(method) &&
          runtimeMemberName(callee, effectBindings, effectRootBindings, managedRuntimeBindings) === null
        ) {
          context.report({
            data: { name: `ManagedRuntime.${method}` },
            messageId: "runtimeCall",
            node: callee,
          });
        }
      },
      ImportDeclaration(node: ESTree.ImportDeclaration) {
        const source = staticStringValue(node.source);
        const resolved = source === null ? null : resolveRelativeRepoPath(file, source);
        const isRuntimeModule = resolved !== null && isStoresRuntimePath(resolved);
        const isEffectModule = source !== null && effectModules.has(source);
        const isManagedRuntimeModule = source !== null && managedRuntimeModules.has(source);
        const isValueImport = node.importKind !== "type";

        for (const specifier of node.specifiers) {
          if (specifier.type === "ImportNamespaceSpecifier") {
            if (isRuntimeModule && source !== null) {
              context.report({
                data: { specifier: source },
                messageId: "runtimeNamespaceImport",
                node: specifier,
              });
            } else if (isValueImport && source === "effect/Effect") {
              effectBindings.add(specifier.local.name);
            } else if (isValueImport && source === "effect") {
              effectRootBindings.add(specifier.local.name);
            } else if (isValueImport && isManagedRuntimeModule) {
              managedRuntimeBindings.add(specifier.local.name);
            }

            continue;
          }

          if (specifier.type !== "ImportSpecifier") {
            continue;
          }

          const imported = keyName(specifier.imported, false);

          if (imported === null) {
            continue;
          }

          if (imported.endsWith("Store")) {
            storeBindings.add(specifier.local.name);
          }

          if (isValueImport && specifier.importKind !== "type") {
            if (isEffectModule && effectRunMethods.has(imported)) {
              context.report({
                data: { name: imported },
                messageId: "runtimeCall",
                node: specifier,
              });
              continue;
            }

            if (isManagedRuntimeModule && imported === "make") {
              context.report({
                data: { name: "ManagedRuntime.make" },
                messageId: "runtimeCall",
                node: specifier,
              });
              continue;
            }

            if (source === "effect" && imported === "Effect") {
              effectBindings.add(specifier.local.name);
            } else if (source === "effect" && imported === "ManagedRuntime") {
              managedRuntimeBindings.add(specifier.local.name);
            }
          }

          if (imported !== specifier.local.name && isForbiddenAlias(imported)) {
            context.report({
              data: { imported, local: specifier.local.name },
              messageId: "runtimeAliasedImport",
              node: specifier,
            });
          } else if (isRuntimeModule && isValueImport && specifier.importKind !== "type" && aliasedRuntimeHelpers.has(imported)) {
            context.report({
              data: { name: imported },
              messageId: "runtimeCall",
              node: specifier,
            });
          }
        }
      },
      ExportAllDeclaration(node: ESTree.ExportAllDeclaration) {
        const source = staticStringValue(node.source);
        const resolved = source === null ? null : resolveRelativeRepoPath(file, source);

        if (source !== null && resolved !== null && isStoresRuntimePath(resolved) && node.exportKind !== "type") {
          context.report({
            data: { specifier: source },
            messageId: "runtimeNamespaceImport",
            node,
          });
        }
      },
      ExportNamedDeclaration(node: ESTree.ExportNamedDeclaration) {
        const source = staticStringValue(node.source);
        const resolved = source === null ? null : resolveRelativeRepoPath(file, source);

        if (resolved === null || !isStoresRuntimePath(resolved) || node.exportKind === "type") {
          return;
        }

        for (const specifier of node.specifiers) {
          const name = keyName(specifier.local, false);

          if (specifier.exportKind !== "type" && name !== null && aliasedRuntimeHelpers.has(name)) {
            context.report({
              data: { name },
              messageId: "runtimeCall",
              node: specifier,
            });
          }
        }
      },
      ImportExpression(node: ESTree.ImportExpression) {
        const source = staticStringValue(node.source);
        const resolved = source === null ? null : resolveRelativeRepoPath(file, source);

        if (source !== null && resolved !== null && isStoresRuntimePath(resolved)) {
          context.report({
            data: { specifier: source },
            messageId: "runtimeNamespaceImport",
            node,
          });
        }
      },
      MemberExpression(node: ESTree.MemberExpression) {
        const name = runtimeMemberName(node, effectBindings, effectRootBindings, managedRuntimeBindings);

        if (name !== null) {
          context.report({
            data: { name },
            messageId: "runtimeCall",
            node,
          });
        }
      },
      ObjectPattern(node: ESTree.ObjectPattern) {
        const parent = node.parent;

        const sourceExpr =
          parent?.type === "VariableDeclarator" && parent.id === node && parent.init !== null
            ? parent.init
            : parent?.type === "AssignmentExpression" && parent.left === node
              ? parent.right
              : null;

        if (sourceExpr === null) {
          return;
        }

        const unwrapped = unwrapExpression(sourceExpr);

        const isEffectSource =
          (unwrapped.type === "Identifier" && (effectBindings.has(unwrapped.name) || effectRootBindings.has(unwrapped.name))) ||
          isEffectRootMember(unwrapped, effectRootBindings, "Effect") ||
          isDynamicImportSource(unwrapped, effectModules);

        const isManagedRuntimeSource =
          (unwrapped.type === "Identifier" && managedRuntimeBindings.has(unwrapped.name)) ||
          isEffectRootMember(unwrapped, effectRootBindings, "ManagedRuntime") ||
          isDynamicImportSource(unwrapped, managedRuntimeModules);

        if (!isEffectSource && !isManagedRuntimeSource) {
          return;
        }

        for (const property of node.properties) {
          if (property.type !== "Property") {
            continue;
          }

          const name = keyName(property.key, property.computed);

          if (name === null) {
            continue;
          }

          if (isEffectSource && effectRunMethods.has(name)) {
            context.report({
              data: { name: `Effect.${name}` },
              messageId: "runtimeCall",
              node: property,
            });
          } else if (isManagedRuntimeSource && name === "make") {
            context.report({
              data: { name: "ManagedRuntime.make" },
              messageId: "runtimeCall",
              node: property,
            });
          } else if (isEffectSource && name === "Effect" && property.value.type === "Identifier") {
            effectBindings.add(property.value.name);
          } else if (isEffectSource && name === "ManagedRuntime" && property.value.type === "Identifier") {
            managedRuntimeBindings.add(property.value.name);
          }
        }
      },
    };

    if (!inBotSrc) {
      return callVisitor;
    }

    return {
      ...callVisitor,
      ArrowFunctionExpression: checkParams,
      FunctionDeclaration(node) {
        checkParams(node);
        removedVisitor.FunctionDeclaration(node);
      },
      FunctionExpression: checkParams,
      TSCallSignatureDeclaration: checkParams,
      TSConstructorType: checkParams,
      TSConstructSignatureDeclaration: checkParams,
      TSDeclareFunction: checkParams,
      TSEmptyBodyFunctionExpression: checkParams,
      TSFunctionType: checkParams,
      TSMethodSignature: checkParams,
      TSPropertySignature(node) {
        const name = keyName(node.key, node.computed);

        if (name !== null && runtimeParamNames.has(name)) {
          reportParam(name, node);
        }
      },
      TSTypeReference(node) {
        const name = typeReferenceName(node.typeName);

        if (name === null) {
          return;
        }

        if (runtimeTypeNames.has(name)) {
          context.report({
            data: { name },
            messageId: "runtimeType",
            node,
          });

          return;
        }

        if (!allowD1Type && name === d1DatabaseTypeName) {
          context.report({
            data: { name },
            messageId: "d1DatabaseType",
            node,
          });
        }
      },
    };
  },
  meta: {
    docs: {
      description: "Disallow creating or passing bot store runtimes and D1Database types outside allowed entry files.",
    },
    messages: {
      d1DatabaseType:
        "Type `{{name}}` is not allowed outside apps/bot/src/stores/*.ts and entry files. Domain functions require store services instead of a D1Database binding. Fix: yield the store service from Effect context.",
      removedHelper:
        "`{{name}}` is a removed store runner or helper. Entry files run store Effects with the one runtime primitive. Fix: return an Effect and let the entry file run it.",
      runtimeAliasedImport:
        "Aliased import `{{imported}} as {{local}}` is not allowed outside allowed runtime entry files. Renaming runtime helpers or types hides boundary usage. Fix: import only permitted symbols or keep runtime execution in an entry file.",
      runtimeCall:
        "Runtime entry `{{name}}` is not allowed outside allowed runtime entry files. Only entry files open or run the store runtime. Fix: return an Effect and let the entry file execute it.",
      storeLayer:
        "`{{name}}.layer(...)` builds a store layer outside apps/bot/src/stores/ and the entry files. Fix: yield the store service from the Effect context.",
      runtimeNamespaceImport:
        "Namespace import of `{{specifier}}` is not allowed outside allowed runtime entry files. Namespace access hides runtime helper calls. Fix: use named imports for allowed symbols such as `D1Failed`.",
      runtimeParameter:
        "Parameter or property `{{name}}` is not allowed outside allowed runtime entry files. Do not pass a store runtime or getter between functions. Fix: return an Effect that requires the needed store services.",
      runtimeType:
        "Type `{{name}}` is not allowed outside allowed runtime entry files. Domain functions depend on store services instead of runtime handles. Fix: require store services in the Effect context.",
    },
    type: "problem",
  },
});

const noReexport = defineRule({
  createOnce(context) {
    let file = "";

    return {
      before() {
        file = workspacePath(path.resolve(context.cwd, context.filename), context.cwd, workspacePattern);

        if (isInNodeModules(file) || !reexportScopePattern.test(file) || reexportEntryFiles.has(file)) {
          return false;
        }
      },
      Program(program) {
        const imported = new Set<string>();

        for (const statement of program.body) {
          if (statement.type === "ImportDeclaration") {
            for (const specifier of statement.specifiers) {
              imported.add(specifier.local.name);
            }
          }
        }

        const isImportedName = (node: ESTree.Node | null | undefined): boolean => {
          if (node === null || node === undefined) return false;

          if (node.type === "ParenthesizedExpression" || node.type === "TSAsExpression" || node.type === "TSSatisfiesExpression" || node.type === "TSNonNullExpression") return isImportedName(node.expression);

          return node.type === "Identifier" && imported.has(node.name);
        };

        for (const statement of program.body) {
          if (statement.type !== "VariableDeclaration") continue;

          for (const declarator of statement.declarations) {
            if (declarator.id.type === "Identifier" && isImportedName(declarator.init)) imported.add(declarator.id.name);
          }
        }

        for (const statement of program.body) {
          if (statement.type === "ExportAllDeclaration" || (statement.type === "ExportNamedDeclaration" && statement.source !== null)) {
            context.report({ messageId: "reexport", node: statement });
          } else if (statement.type === "ExportDefaultDeclaration") {
            if (file !== defaultReexportFile && isImportedName(statement.declaration)) context.report({ messageId: "reexport", node: statement });
          } else if (statement.type === "ExportNamedDeclaration") {
            for (const specifier of statement.specifiers) {
              const name = keyName(specifier.local, false);

              if (name !== null && imported.has(name)) {
                context.report({ messageId: "reexport", node: specifier });
              }
            }

            if (statement.declaration?.type === "VariableDeclaration") {
              for (const declarator of statement.declaration.declarations) {
                if (isImportedName(declarator.init)) context.report({ messageId: "reexport", node: declarator });
              }
            }
          }
        }
      },
    };
  },
  meta: {
    docs: {
      description: "Disallow re-exporting names from another module outside the declared package entry files.",
    },
    messages: {
      reexport:
        "Re-export of an imported name. A second path to the same name hides who owns it. Fix: import the name from the module that defines it. Only packages/core/src/discord/index.ts and packages/core/src/data/contracts.ts are package entry files.",
    },
    type: "problem",
  },
});

const noCoreImport = defineRule({
  createOnce(context) {
    let file = "";
    let inStore = false;
    let isRuntimeSource = false;

    const checkSource = (
      node: ESTree.Node | null | undefined,
      options?: { readonly allowBareRelative?: boolean; readonly dynamicCall?: string | undefined },
    ) => {
      if (node === null || node === undefined) {
        return;
      }

      const specifier = staticStringValue(node);

      if (specifier === null) {
        if (options?.dynamicCall !== undefined) {
          context.report({
            data: { call: options.dynamicCall },
            messageId: "dynamicSpecifier",
            node,
          });
        }

        return;
      }

      const resolved = resolveRelativeRepoPath(file, specifier, options?.allowBareRelative ?? false);

      if (resolved === null) {
        return;
      }

      if (isCorePath(resolved)) {
        context.report({
          data: { specifier },
          messageId: "coreImport",
          node,
        });

        return;
      }

      if (inStore && !isStorePath(resolved)) {
        context.report({
          data: { specifier },
          messageId: "storeEscape",
          node,
        });
      }
    };

    return {
      before() {
        file = workspacePath(path.resolve(context.cwd, context.filename), context.cwd, workspacePattern);

        if (isInNodeModules(file) || !coreImportRoots.some((prefix) => file.startsWith(prefix))) {
          return false;
        }

        inStore = file.startsWith(storesPrefix);
        isRuntimeSource = isRuntimeSourceFile(file);
      },
      CallExpression(node) {
        if (node.callee.type === "Super") {
          return;
        }

        const first = node.arguments[0];

        if (first === undefined || first.type === "SpreadElement") {
          return;
        }

        const callee = unwrapExpression(node.callee);

        if (callee.type === "Identifier" && callee.name === "require") {
          checkSource(first, { dynamicCall: "require" });
        } else if (isMockModuleCall(callee)) {
          checkSource(first, { dynamicCall: "mock.module" });
        } else if (isImportMetaProperty(callee, "resolve")) {
          checkSource(first, { dynamicCall: "import.meta.resolve" });
        }
      },
      NewExpression(node) {
        const callee = unwrapExpression(node.callee);

        if (callee.type !== "Identifier" || callee.name !== "URL") {
          return;
        }

        const first = node.arguments[0];

        if (first === undefined || first.type === "SpreadElement") {
          return;
        }

        const second = node.arguments[1];
        const relativeToModule = second !== undefined && second.type !== "SpreadElement" && isImportMetaProperty(second, "url");

        if (relativeToModule) {
          checkSource(first, { allowBareRelative: true, dynamicCall: isRuntimeSource ? "new URL" : undefined });
        } else {
          checkSource(first);
        }
      },
      ExportAllDeclaration(node) {
        checkSource(node.source);
      },
      ExportNamedDeclaration(node) {
        checkSource(node.source);
      },
      ImportDeclaration(node) {
        checkSource(node.source);
      },
      ImportExpression(node) {
        checkSource(node.source, { dynamicCall: isRuntimeSource ? "import()" : undefined });
      },
      TSExternalModuleReference(node) {
        checkSource(node.expression);
      },
      TSImportType(node) {
        checkSource(node.source);
      },
    };
  },
  meta: {
    docs: {
      description: "Disallow importing apps/bot/src/stores/core/ and relative imports leaving apps/bot/src/stores/.",
    },
    messages: {
      coreImport:
        "Import of `{{specifier}}` resolves into apps/bot/src/stores/core/. Legacy core store wrappers were removed. Fix: import the Effect store service, domain module, or `@tiger/core/d1-types` directly.",
      dynamicSpecifier:
        "Dynamic specifier in `{{call}}` is not allowed in guarded files because it bypasses core-store and store-boundary checks. Fix: pass a static string literal specifier.",
      storeEscape:
        "Relative import `{{specifier}}` leaves apps/bot/src/stores/. Stores may import only other modules in apps/bot/src/stores/ or workspace packages such as `@tiger/core`. Fix: move the shared definition into `stores/` or `@tiger/core`.",
    },
    type: "problem",
  },
});

export default definePlugin({
  meta: { name: "tiger-runtime" },
  rules: {
    "no-core-import": noCoreImport,
    "no-promise-entry": noPromiseEntry,
    "no-reexport": noReexport,
  },
});
