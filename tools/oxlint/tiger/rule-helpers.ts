import path from "node:path";
import type { Context, ESTree, Scope, Variable, Visitor } from "@oxlint/plugins";
import { Predicate } from "effect";

const repoRoot = path.resolve(import.meta.dirname, "../../..");

const workspacePathCache = new WeakMap<RegExp, Map<string, string>>();

const dynamicImportPattern = /\bimport(?:\s+|\/\*[\s\S]*?\*\/|\/\/[^\r\n\u2028\u2029]*)*\(/u;

const surfaceConstructorNames = new Set([
  "HttpApi",
  "HttpApiEndpoint",
  "HttpApiGroup",
  "Rpc",
  "RpcGroup",
  "Tool",
  "Toolkit",
]);

const flagModuleNames = new Set(["@tiger/core/flags", "@tiger/flags"]);

export interface FileImportIndex {
  readonly hasRequire: boolean;
  readonly hasDynamicImport: boolean;
  readonly hasDynamicLoader: boolean;
  readonly hasEffectModule: boolean;
  readonly hasSchemaModule: boolean;
  readonly hasFlagModule: boolean;
  readonly hasAlchemyModule: boolean;
  readonly hasXstateEffectModule: boolean;
  readonly hasContractModule: boolean;
  readonly hasSurfaceCandidate: boolean;
}

const fileImportIndexByProgram = new WeakMap<ESTree.Program, FileImportIndex>();

export function hasRequireCandidate(sourceText: string): boolean {
  return sourceText.includes("require") || sourceText.includes("Require") || sourceText.includes("\\");
}

export function hasDynamicImportCandidate(sourceText: string): boolean {
  return sourceText.includes("import") && dynamicImportPattern.test(sourceText);
}

export function getFileImportIndex(program: ESTree.Program, sourceText: string): FileImportIndex {
  const cached = fileImportIndexByProgram.get(program);

  if (cached !== undefined) {
    return cached;
  }

  const hasRequire = hasRequireCandidate(sourceText);
  const hasDynamicImport = hasDynamicImportCandidate(sourceText);
  const hasDynamicLoader = hasRequire || hasDynamicImport;
  let hasEffectModule = false;
  let hasSchemaModule = false;
  let hasFlagModule = false;
  let hasAlchemyModule = false;
  let hasXstateEffectModule = false;
  let hasContractModule = false;
  let hasSurfaceCandidate = hasDynamicLoader;

  for (const statement of program.body) {
    if (statement.type !== "ImportDeclaration" || statement.importKind === "type") {
      continue;
    }

    const source = statement.source.value;

    if (source === "effect" || source.startsWith("effect/")) {
      hasEffectModule = true;

      if (source === "effect" || source === "effect/Schema" || source === "effect/SchemaParser") {
        hasSchemaModule = true;
      }
    }

    if (flagModuleNames.has(source)) {
      hasFlagModule = true;
    }

    if (source === "alchemy" || source.startsWith("alchemy/") || source.startsWith("@alchemy.run/")) {
      hasAlchemyModule = true;
    }

    if (source === "@xstate/effect") {
      hasXstateEffectModule = true;
    }

    if (
      source === "@tiger/capability" ||
      source === "@tiger/capability/contract" ||
      (source.startsWith(".") && source.includes("contract"))
    ) {
      hasContractModule = true;
    }

    if (!hasSurfaceCandidate) {
      const tail = source.split("/").at(-1);

      if (tail !== undefined && surfaceConstructorNames.has(tail)) {
        hasSurfaceCandidate = true;
      } else {
        for (const specifier of statement.specifiers) {
          if (specifier.type === "ImportSpecifier" && specifier.importKind === "type") {
            continue;
          }

          if (
            specifier.type === "ImportNamespaceSpecifier" ||
            specifier.type === "ImportDefaultSpecifier"
          ) {
            hasSurfaceCandidate = true;
            break;
          }

          if (surfaceConstructorNames.has(importSpecifierName(specifier.imported))) {
            hasSurfaceCandidate = true;
            break;
          }
        }
      }
    }
  }

  const index: FileImportIndex = {
    hasRequire,
    hasDynamicImport,
    hasDynamicLoader,
    hasEffectModule,
    hasSchemaModule,
    hasFlagModule,
    hasAlchemyModule,
    hasXstateEffectModule,
    hasContractModule,
    hasSurfaceCandidate,
  };

  fileImportIndexByProgram.set(program, index);

  return index;
}

function relativeInside(base: string, target: string): string | null {
  const relative = path.relative(base, target).split(path.sep).join("/");

  if (relative === "" || relative === ".." || relative.startsWith("../") || path.isAbsolute(relative)) {
    return null;
  }

  return relative;
}

export function workspacePath(resolved: string, cwd: string, workspacePattern: RegExp): string {
  let byPath = workspacePathCache.get(workspacePattern);

  if (byPath === undefined) {
    byPath = new Map<string, string>();
    workspacePathCache.set(workspacePattern, byPath);
  }

  const cacheKey = `${cwd}\0${resolved}`;
  const cached = byPath.get(cacheKey);

  if (cached !== undefined) {
    return cached;
  }

  const relative = relativeInside(repoRoot, resolved) ?? relativeInside(cwd, resolved);

  const result =
    relative ??
    workspacePattern.exec(resolved.split(path.sep).join("/"))?.groups?.workspace ??
    resolved.split(path.sep).join("/");

  byPath.set(cacheKey, result);

  return result;
}

export function unwrapExpression(node: ESTree.Expression): ESTree.Expression {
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
}

export function staticStringValue(node: ESTree.Node | null | undefined): string | null {
  if (node === null || node === undefined) {
    return null;
  }

  if (
    node.type === "ParenthesizedExpression" ||
    node.type === "ChainExpression" ||
    node.type === "TSAsExpression" ||
    node.type === "TSNonNullExpression" ||
    node.type === "TSSatisfiesExpression" ||
    node.type === "TSInstantiationExpression" ||
    node.type === "TSTypeAssertion"
  ) {
    return staticStringValue(node.expression);
  }

  if (node.type === "Literal" && Predicate.isString(node.value)) {
    return node.value;
  }

  if (node.type === "TemplateLiteral" && node.expressions.length === 0 && node.quasis.length === 1) {
    const first = node.quasis[0];

    return first === undefined ? null : first.value.cooked ?? first.value.raw;
  }

  return null;
}

export function findVariable(scope: Scope | null, name: string): Variable | null {
  for (let current = scope; current !== null; current = current.upper) {
    const variable = current.set.get(name);

    if (variable !== undefined) {
      return variable;
    }
  }

  return null;
}

export function propertyName(node: ESTree.MemberExpression): string | null {
  if (!node.computed && node.property.type === "Identifier") {
    return node.property.name;
  }

  if (node.computed) {
    return staticStringValue(node.property);
  }

  return null;
}

export function importSpecifierName(imported: ESTree.IdentifierName | ESTree.StringLiteral): string {
  return imported.type === "Identifier" ? imported.name : imported.value;
}

export function constInitOf(variable: Variable): ESTree.Expression | null {
  const definition = variable.defs[0];

  if (
    definition?.type === "Variable" &&
    definition.node.type === "VariableDeclarator" &&
    definition.node.id.type === "Identifier" &&
    definition.node.init !== null &&
    definition.node.parent?.type === "VariableDeclaration" &&
    definition.node.parent.kind === "const"
  ) {
    return definition.node.init;
  }

  return null;
}

export function resolveStaticString(
  node: ESTree.Expression,
  context: Context,
  visited: ReadonlySet<Variable>,
): string | null {
  const expr = unwrapExpression(node);
  const direct = staticStringValue(expr);

  if (direct !== null) {
    return direct;
  }

  if (expr.type === "Identifier") {
    const variable = findVariable(context.sourceCode.getScope(expr), expr.name);

    if (variable === null || visited.has(variable)) {
      return null;
    }

    const init = constInitOf(variable);

    if (init === null) {
      return null;
    }

    const nextVisited = new Set(visited);
    nextVisited.add(variable);

    return resolveStaticString(init, context, nextVisited);
  }

  return null;
}

function isModulePackageSpecifier(specifier: string | null): boolean {
  return specifier === "node:module" || specifier === "module";
}

interface LexicalBinding {
  moduleNamespace: boolean;
  createRequire: boolean;
  requireFn: boolean;
}

interface LexicalScope {
  readonly parent: LexicalScope | null;
  readonly kind: "function" | "block";
  readonly bindings: Map<string, LexicalBinding>;
}

function createLexicalScope(parent: LexicalScope | null, kind: "function" | "block"): LexicalScope {
  return { parent, kind, bindings: new Map() };
}

function nearestFunctionScope(scope: LexicalScope): LexicalScope {
  let current = scope;

  while (current.kind !== "function" && current.parent !== null) {
    current = current.parent;
  }

  return current;
}

function ensureLexicalBinding(scope: LexicalScope, name: string): LexicalBinding {
  const existing = scope.bindings.get(name);

  if (existing !== undefined) {
    return existing;
  }

  const fresh: LexicalBinding = { moduleNamespace: false, createRequire: false, requireFn: false };
  scope.bindings.set(name, fresh);

  return fresh;
}

function lookupLexicalBinding(scope: LexicalScope, name: string): LexicalBinding | null {
  let current: LexicalScope | null = scope;

  while (current !== null) {
    const found = current.bindings.get(name);

    if (found !== undefined) {
      return found;
    }

    current = current.parent;
  }

  return null;
}

type TrackedAssignment = {
  readonly left:
    | { readonly kind: "id"; readonly name: string }
    | { readonly kind: "pattern"; readonly pattern: ESTree.ObjectPattern };
  readonly value: ESTree.Expression;
  readonly scope: LexicalScope;
};

function registerPatternBindings(
  pattern: ESTree.Node | null | undefined,
  targetScope: LexicalScope,
  defaultAssignments?: TrackedAssignment[],
  defaultScope?: LexicalScope,
): void {
  if (pattern === null || pattern === undefined) {
    return;
  }

  if (pattern.type === "Identifier") {
    ensureLexicalBinding(targetScope, pattern.name);

    return;
  }

  if (pattern.type === "AssignmentPattern") {
    registerPatternBindings(pattern.left, targetScope, defaultAssignments, defaultScope);

    if (defaultAssignments !== undefined && defaultScope !== undefined) {
      if (pattern.left.type === "Identifier") {
        defaultAssignments.push({
          left: { kind: "id", name: pattern.left.name },
          value: pattern.right,
          scope: defaultScope,
        });
      } else if (isObjectPatternLike(pattern.left)) {
        defaultAssignments.push({
          left: { kind: "pattern", pattern: pattern.left },
          value: pattern.right,
          scope: defaultScope,
        });
      }
    }

    return;
  }

  if (pattern.type === "RestElement") {
    registerPatternBindings(pattern.argument, targetScope, defaultAssignments, defaultScope);

    return;
  }

  if (pattern.type === "TSParameterProperty") {
    registerPatternBindings(pattern.parameter, targetScope, defaultAssignments, defaultScope);

    return;
  }

  if (pattern.type === "ArrayPattern") {
    for (const element of pattern.elements) {
      registerPatternBindings(element, targetScope, defaultAssignments, defaultScope);
    }

    return;
  }

  if (pattern.type === "ObjectPattern") {
    for (const prop of pattern.properties) {
      if (prop.type === "Property") {
        registerPatternBindings(prop.value, targetScope, defaultAssignments, defaultScope);
      } else {
        registerPatternBindings(prop.argument, targetScope, defaultAssignments, defaultScope);
      }
    }
  }
}

function objectPatternPropertyTarget(value: ESTree.Node): string | null {
  if (value.type === "Identifier") {
    return value.name;
  }

  if (value.type === "AssignmentPattern" && value.left.type === "Identifier") {
    return value.left.name;
  }

  return null;
}

function objectPatternPropertyNestedPattern(value: ESTree.Node): ESTree.ObjectPattern | null {
  if (isObjectPatternLike(value)) {
    return value;
  }

  if (value.type === "AssignmentPattern" && isObjectPatternLike(value.left)) {
    return value.left;
  }

  return null;
}

function isObjectPatternLike(
  node: ESTree.Node,
): node is ESTree.ObjectPattern {
  return node.type === "ObjectPattern";
}

function patternPropertyKeyName(property: ESTree.BindingProperty): string | null {
  if (!property.computed && property.key.type === "Identifier") {
    return property.key.name;
  }

  if (property.key.type === "PrivateIdentifier") {
    return null;
  }

  return staticStringValue(property.key);
}

export function importVisitors(
  checkSource: (node: ESTree.Node | null | undefined) => void,
  sourceText?: string,
): Visitor {
  if (sourceText !== undefined && !hasRequireCandidate(sourceText)) {
    return {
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
        checkSource(node.source);
      },
      TSExternalModuleReference(node) {
        checkSource(node.expression);
      },
      TSImportType(node) {
        checkSource(node.source);
      },
    };
  }

  const rootScope = createLexicalScope(null, "function");
  const scopeStack: LexicalScope[] = [rootScope];
  const declarations: { readonly decl: ESTree.VariableDeclarator; readonly scope: LexicalScope }[] = [];

  const assignments: TrackedAssignment[] = [];
  let ambientDepth = 0;

  const calls: { readonly node: ESTree.CallExpression; readonly scope: LexicalScope }[] = [];

  const currentScope = (): LexicalScope => scopeStack.at(-1) ?? rootScope;

  const pushScope = (kind: "function" | "block"): LexicalScope => {
    const scope = createLexicalScope(currentScope(), kind);
    scopeStack.push(scope);

    return scope;
  };

  const popScope = (): void => {
    if (scopeStack.length > 1) {
      scopeStack.pop();
    }
  };

  const enterFunction = (node: ESTree.Function | ESTree.ArrowFunctionExpression): void => {
    if (ambientDepth > 0 || ("declare" in node && node.declare === true)) {
      pushScope("function");

      return;
    }

    if (node.type === "FunctionDeclaration" && node.id !== null) {
      ensureLexicalBinding(currentScope(), node.id.name);
    }

    const fnScope = pushScope("function");

    if (node.type === "FunctionExpression" && node.id !== null) {
      ensureLexicalBinding(fnScope, node.id.name);
    }

    for (const param of node.params) {
      registerPatternBindings(param, fnScope, assignments, fnScope);
    }
  };

  const isModuleNamespace = (expr: ESTree.Expression, scope: LexicalScope): boolean => {
    const target = unwrapExpression(expr);

    if (target.type === "AwaitExpression") {
      return isModuleNamespace(target.argument, scope);
    }

    if (target.type === "Identifier") {
      return lookupLexicalBinding(scope, target.name)?.moduleNamespace === true;
    }

    if (target.type === "MemberExpression") {
      const key = propertyName(target);

      if ((key === "default" || key === "Module") && isModuleNamespace(target.object, scope)) {
        return true;
      }
    }

    if (target.type === "ImportExpression") {
      return isModulePackageSpecifier(staticStringValue(target.source));
    }

    if (target.type === "CallExpression" && isRequireCallee(target.callee, scope)) {
      const first = target.arguments[0];

      return first !== undefined && first.type !== "SpreadElement" && isModulePackageSpecifier(staticStringValue(first));
    }

    return false;
  };

  const isCreateRequireCallee = (expr: ESTree.Expression, scope: LexicalScope): boolean => {
    const target = unwrapExpression(expr);

    if (target.type === "Identifier") {
      return lookupLexicalBinding(scope, target.name)?.createRequire === true;
    }

    if (target.type === "MemberExpression") {
      return propertyName(target) === "createRequire" && isModuleNamespace(target.object, scope);
    }

    return false;
  };

  const isRequireCallee = (expr: ESTree.Expression, scope: LexicalScope): boolean => {
    const target = unwrapExpression(expr);

    if (target.type === "Identifier") {
      const binding = lookupLexicalBinding(scope, target.name);

      if (binding !== null) {
        return binding.requireFn;
      }

      return target.name === "require";
    }

    if (target.type === "MemberExpression" && propertyName(target) === "require") {
      const owner = unwrapExpression(target.object);

      if (owner.type === "Identifier" && owner.name === "module" && lookupLexicalBinding(scope, "module") === null) {
        return true;
      }
    }

    return target.type === "CallExpression" && isCreateRequireCallee(target.callee, scope);
  };

  const trackBinding = (name: string, value: ESTree.Expression, scope: LexicalScope): boolean => {
    const binding = lookupLexicalBinding(scope, name);

    if (binding === null) {
      return false;
    }

    let changed = false;

    if (isModuleNamespace(value, scope) && !binding.moduleNamespace) {
      binding.moduleNamespace = true;
      changed = true;
    }

    if (isCreateRequireCallee(value, scope) && !binding.createRequire) {
      binding.createRequire = true;
      changed = true;
    }

    if (isRequireCallee(value, scope) && !binding.requireFn) {
      binding.requireFn = true;
      changed = true;
    }

    return changed;
  };

  const trackFromModuleNamespaceObjectPattern = (
    pattern: ESTree.ObjectPattern,
    scope: LexicalScope,
  ): boolean => {
    let changed = false;

    for (const prop of pattern.properties) {
      if (prop.type !== "Property") {
        continue;
      }

      const key = patternPropertyKeyName(prop);

      if (key === "createRequire") {
        const targetName = objectPatternPropertyTarget(prop.value);

        if (targetName === null) {
          continue;
        }

        const binding = lookupLexicalBinding(scope, targetName);

        if (binding !== null && !binding.createRequire) {
          binding.createRequire = true;
          changed = true;
        }
      } else if (key === "default" || key === "Module") {
        const targetName = objectPatternPropertyTarget(prop.value);

        if (targetName !== null) {
          const binding = lookupLexicalBinding(scope, targetName);

          if (binding !== null && !binding.moduleNamespace) {
            binding.moduleNamespace = true;
            changed = true;
          }
        } else {
          const nested = objectPatternPropertyNestedPattern(prop.value);

          if (nested !== null && trackFromModuleNamespaceObjectPattern(nested, scope)) {
            changed = true;
          }
        }
      }
    }

    return changed;
  };

  const trackCreateRequireFromPattern = (
    pattern: ESTree.ObjectPattern,
    value: ESTree.Expression,
    scope: LexicalScope,
  ): boolean => {
    if (!isModuleNamespace(value, scope)) {
      return false;
    }

    return trackFromModuleNamespaceObjectPattern(pattern, scope);
  };

  return {
    ArrowFunctionExpression: enterFunction,
    "ArrowFunctionExpression:exit": popScope,
    AssignmentExpression(node) {
      if (node.operator !== "=") {
        return;
      }

      if (node.left.type === "Identifier") {
        assignments.push({ left: { kind: "id", name: node.left.name }, value: node.right, scope: currentScope() });
      } else if (isObjectPatternLike(node.left)) {
        assignments.push({ left: { kind: "pattern", pattern: node.left }, value: node.right, scope: currentScope() });
      }
    },
    BlockStatement() {
      pushScope("block");
    },
    "BlockStatement:exit": popScope,
    CallExpression(node) {
      calls.push({ node, scope: currentScope() });
    },
    CatchClause(node) {
      const catchScope = pushScope("block");
      registerPatternBindings(node.param, catchScope);
    },
    "CatchClause:exit": popScope,
    ExportAllDeclaration(node) {
      checkSource(node.source);
    },
    ExportNamedDeclaration(node) {
      checkSource(node.source);
    },
    ForInStatement() {
      pushScope("block");
    },
    "ForInStatement:exit": popScope,
    ForOfStatement() {
      pushScope("block");
    },
    "ForOfStatement:exit": popScope,
    ForStatement() {
      pushScope("block");
    },
    "ForStatement:exit": popScope,
    FunctionDeclaration: enterFunction,
    "FunctionDeclaration:exit": popScope,
    FunctionExpression: enterFunction,
    "FunctionExpression:exit": popScope,
    ImportDeclaration(node) {
      checkSource(node.source);

      if (node.importKind === "type") {
        return;
      }

      const isModule = isModulePackageSpecifier(staticStringValue(node.source));

      for (const specifier of node.specifiers) {
        if (specifier.type === "ImportSpecifier" && specifier.importKind === "type") {
          continue;
        }

        const binding = ensureLexicalBinding(rootScope, specifier.local.name);

        if (!isModule) {
          continue;
        }

        if (specifier.type === "ImportDefaultSpecifier" || specifier.type === "ImportNamespaceSpecifier") {
          binding.moduleNamespace = true;
        } else {
          const imported = importSpecifierName(specifier.imported);

          if (imported === "createRequire") {
            binding.createRequire = true;
          } else if (imported === "default" || imported === "Module") {
            binding.moduleNamespace = true;
          }
        }
      }
    },
    ImportExpression(node) {
      checkSource(node.source);
    },
    "Program:exit"() {
      let changed = true;

      while (changed) {
        changed = false;

        for (const { decl, scope } of declarations) {
          if (decl.init === null) {
            continue;
          }

          if (decl.id.type === "Identifier") {
            if (trackBinding(decl.id.name, decl.init, scope)) {
              changed = true;
            }
          } else if (decl.id.type === "ObjectPattern") {
            if (trackCreateRequireFromPattern(decl.id, decl.init, scope)) {
              changed = true;
            }
          }
        }

        for (const assignment of assignments) {
          if (assignment.left.kind === "id") {
            if (trackBinding(assignment.left.name, assignment.value, assignment.scope)) {
              changed = true;
            }
          } else if (trackCreateRequireFromPattern(assignment.left.pattern, assignment.value, assignment.scope)) {
            changed = true;
          }
        }
      }

      for (const { node: call, scope } of calls) {
        if (!isRequireCallee(call.callee, scope)) {
          continue;
        }

        const first = call.arguments[0];

        if (first !== undefined && first.type !== "SpreadElement") {
          checkSource(first);
        }
      }
    },
    TSExternalModuleReference(node) {
      checkSource(node.expression);
    },
    TSImportEqualsDeclaration(node) {
      if (node.importKind === "type") {
        return;
      }

      const binding = ensureLexicalBinding(rootScope, node.id.name);

      if (
        node.moduleReference.type === "TSExternalModuleReference" &&
        isModulePackageSpecifier(staticStringValue(node.moduleReference.expression))
      ) {
        binding.moduleNamespace = true;
      }
    },
    TSImportType(node) {
      checkSource(node.source);
    },
    TSModuleDeclaration(node) {
      if (node.declare || node.global) {
        ambientDepth += 1;
      }
    },
    "TSModuleDeclaration:exit"(node) {
      if (node.declare || node.global) {
        ambientDepth = Math.max(0, ambientDepth - 1);
      }
    },
    VariableDeclaration(node) {
      if (node.declare || ambientDepth > 0) {
        return;
      }

      const scope = currentScope();
      const ownerScope = node.kind === "var" ? nearestFunctionScope(scope) : scope;

      for (const decl of node.declarations) {
        registerPatternBindings(decl.id, ownerScope, assignments, scope);

        if (decl.init !== null) {
          declarations.push({ decl, scope });
        }
      }
    },
  };
}
