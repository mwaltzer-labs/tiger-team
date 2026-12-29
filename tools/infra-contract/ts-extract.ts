import path from "node:path";
import ts from "typescript";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";
import { agentConfigSchema, type AgentConfig } from "../../apps/agent/scripts/agent-config.ts";
import type {
  AgentConfigSnapshot,
  AgentGeneratedTypesSnapshot,
  BindingKind,
  ConsumerContract,
  ConsumerProperty,
  RpcContractComparison,
} from "./model.ts";

const agentCheckConfigSchema = Schema.Struct({
  ...agentConfigSchema.fields,
  workers_dev: Schema.Boolean,
  preview_urls: Schema.Boolean,
});

const decodeAgentCheckConfig = Schema.decodeUnknownSync(agentCheckConfigSchema, strictFields);

type ParsedAgentConfig = typeof agentCheckConfigSchema.Type;

function toAgentConfigSnapshot(parsed: ParsedAgentConfig): AgentConfigSnapshot {
  return {
    name: parsed.name,
    compatibilityDate: parsed.compatibility_date,
    compatibilityFlags: parsed.compatibility_flags,
    observabilityEnabled: parsed.observability.enabled,
    invocationLogs: parsed.observability.logs.invocation_logs,
    workersDev: parsed.workers_dev,
    previewUrls: parsed.preview_urls,
    aiBinding: parsed.ai.binding,
    vars: parsed.vars,
    durableObjects: parsed.durable_objects.bindings.map(binding => ({
      name: binding.name,
      className: binding.class_name,
    })),
    migrationTags: parsed.migrations.map(migration => migration.tag),
    migrationSqliteClasses: parsed.migrations.flatMap(migration => migration.new_sqlite_classes),
    vpcServices: parsed.vpc_services.map(service => ({
      binding: service.binding,
      serviceId: service.service_id,
    })),
  };
}

export function parseAgentConfigJson(rawJson: string): AgentConfigSnapshot {
  return toAgentConfigSnapshot(decodeAgentCheckConfig(JSON.parse(rawJson)));
}

export function agentConfigSnapshot(config: AgentConfig): AgentConfigSnapshot {
  return toAgentConfigSnapshot(config);
}

const EMPTY_OVERLAY_FILES: ReadonlyMap<string, string> = new Map();

const DECLARATION_FILE_PATTERN = /\.d\.[cm]?ts$/iu;

const TYPESCRIPT_SOURCE_PATTERN = /\.[cm]?tsx?$/iu;

const NODE_MODULES_SEGMENT = `${path.sep}node_modules${path.sep}`;

interface CachedNodeModulesSourceFile {
  readonly text: string;
  readonly sourceFile: ts.SourceFile;
}

const nodeModulesSourceFileCache = new Map<string, CachedNodeModulesSourceFile>();

function isNodeModulesPath(resolvedPath: string): boolean {
  return resolvedPath.includes(NODE_MODULES_SEGMENT);
}

function sourceFileOptionsKey(
  languageVersion: ts.ScriptTarget | ts.CreateSourceFileOptions,
  options: ts.CompilerOptions,
): string {
  const versionPart = Predicate.isNumber(languageVersion)
    ? String(languageVersion)
    : `${languageVersion.languageVersion}:${languageVersion.impliedNodeFormat ?? ""}:${languageVersion.jsDocParsingMode ?? ""}`;

  return `${versionPart}:${options.module ?? ""}:${options.strict ? 1 : 0}`;
}

function normalizeOverlayFiles(
  overlayFiles?: ReadonlyMap<string, string>,
): ReadonlyMap<string, string> {
  if (overlayFiles === undefined || overlayFiles.size === 0) return EMPTY_OVERLAY_FILES;

  const normalized = new Map<string, string>();

  for (const [filePath, content] of overlayFiles.entries()) {
    normalized.set(path.resolve(filePath), content);
  }

  return normalized;
}

function matchesTsConfigPattern(absFile: string, rootDir: string, pattern: string): boolean {
  const absPattern = path.resolve(rootDir, pattern);

  if (path.matchesGlob(absFile, absPattern)) return true;

  if (!/[*?[\]{}]/u.test(pattern) && !/\.[a-z]+$/iu.test(pattern)) {
    return path.matchesGlob(absFile, path.join(absPattern, "**", "*"));
  }

  return false;
}

function createParseConfigHost(overlayFiles: ReadonlyMap<string, string>): ts.ParseConfigHost {
  if (overlayFiles.size === 0) return ts.sys;

  return {
    useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
    fileExists: filePath => overlayFiles.has(path.resolve(filePath)) || ts.sys.fileExists(filePath),
    readFile: filePath => overlayFiles.get(path.resolve(filePath)) ?? ts.sys.readFile(filePath),
    readDirectory(rootDir, extensions, excludes, includes, depth) {
      const matched = new Set(ts.sys.readDirectory(rootDir, extensions, excludes, includes, depth).map(filePath => path.resolve(filePath)));

      for (const overlayPath of overlayFiles.keys()) {
        if (matched.has(overlayPath)) continue;

        if (extensions.length > 0 && !extensions.some(ext => overlayPath.endsWith(ext))) continue;

        if (depth !== undefined) {
          const relative = path.relative(rootDir, overlayPath);

          if (relative.startsWith("..") || relative.split(path.sep).length > depth) continue;
        }

        if (!includes.some(pattern => matchesTsConfigPattern(overlayPath, rootDir, pattern))) continue;

        if (excludes !== undefined && excludes.some(pattern => matchesTsConfigPattern(overlayPath, rootDir, pattern))) {
          continue;
        }

        matched.add(overlayPath);
      }

      return [...matched];
    },
  };
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some(modifier => modifier.kind === kind) ?? false);
}

function hasGlobalAugmentationOrReference(filePath: string, content: string): boolean {
  const sourceFile = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, false);

  if (
    sourceFile.referencedFiles.length > 0
    || sourceFile.typeReferenceDirectives.length > 0
    || sourceFile.libReferenceDirectives.length > 0
  ) {
    return true;
  }

  let isExternalModule = false;
  let hasAmbientDeclaration = false;

  for (const statement of sourceFile.statements) {
    if (
      ts.isImportDeclaration(statement)
      || ts.isImportEqualsDeclaration(statement)
      || ts.isExportDeclaration(statement)
      || ts.isExportAssignment(statement)
      || hasModifier(statement, ts.SyntaxKind.ExportKeyword)
    ) {
      isExternalModule = true;
    }

    if (
      ts.isModuleDeclaration(statement)
      && ((statement.flags & ts.NodeFlags.GlobalAugmentation) !== 0 || ts.isStringLiteral(statement.name))
    ) {
      return true;
    }

    if (
      ts.isInterfaceDeclaration(statement)
      || ts.isTypeAliasDeclaration(statement)
      || ts.isModuleDeclaration(statement)
      || hasModifier(statement, ts.SyntaxKind.DeclareKeyword)
    ) {
      hasAmbientDeclaration = true;
    }
  }

  return !isExternalModule && hasAmbientDeclaration;
}

function collectAmbientRootFiles(
  parsedFileNames: readonly string[],
  readFile: (filePath: string) => string | undefined,
): readonly string[] {
  const ambient: string[] = [];

  for (const fileName of parsedFileNames) {
    const resolved = path.resolve(fileName);

    if (DECLARATION_FILE_PATTERN.test(resolved)) {
      ambient.push(resolved);
      continue;
    }

    if (!TYPESCRIPT_SOURCE_PATTERN.test(resolved)) continue;

    const content = readFile(resolved);

    if (content !== undefined && hasGlobalAugmentationOrReference(resolved, content)) {
      ambient.push(resolved);
    }
  }

  return ambient;
}

function collectScopedRootFiles(
  parsedFileNames: readonly string[],
  rootFiles: readonly string[],
  readFile: (filePath: string) => string | undefined,
): readonly string[] {
  const rootNames = new Set(rootFiles.map(file => path.resolve(file)));

  for (const fileName of collectAmbientRootFiles(parsedFileNames, readFile)) {
    rootNames.add(fileName);
  }

  return [...rootNames];
}

function parseProgramConfig(tsconfigPath: string, parseHost: ts.ParseConfigHost) {
  const absoluteConfig = path.resolve(tsconfigPath);
  const configFile = ts.readConfigFile(absoluteConfig, filePath => parseHost.readFile(filePath));

  if (configFile.error !== undefined) {
    throw new Error(ts.flattenDiagnosticMessageText(configFile.error.messageText, "\n"));
  }

  return ts.parseJsonConfigFileContent(configFile.config, parseHost, path.dirname(absoluteConfig));
}

export interface ProgramOverlayOptions {
  readonly overlayFiles?: ReadonlyMap<string, string> | undefined;
  readonly oldProgram?: ts.Program | undefined;
}

export function readProgramConfig(
  tsconfigPath: string,
  overlayFiles?: ReadonlyMap<string, string>,
) {
  return parseProgramConfig(tsconfigPath, createParseConfigHost(normalizeOverlayFiles(overlayFiles)));
}

function collectOverlayDirectories(overlayFiles: ReadonlyMap<string, string>): ReadonlySet<string> {
  const directories = new Set<string>();

  for (const filePath of overlayFiles.keys()) {
    let current = path.dirname(filePath);

    while (!directories.has(current)) {
      directories.add(current);
      const parent = path.dirname(current);

      if (parent === current) break;
      current = parent;
    }
  }

  return directories;
}

export function createProgramForConfig(
  tsconfigPath: string,
  rootFiles?: readonly string[],
  programOptions?: ProgramOverlayOptions,
): ts.Program {
  const normalizedOverlays = normalizeOverlayFiles(programOptions?.overlayFiles);
  const oldProgram = programOptions?.oldProgram;
  const parseHost = createParseConfigHost(normalizedOverlays);
  const { fileNames, options } = parseProgramConfig(tsconfigPath, parseHost);

  const rootNames = rootFiles === undefined
    ? fileNames
    : collectScopedRootFiles(fileNames, rootFiles, filePath => parseHost.readFile(filePath));

  const host = ts.createCompilerHost(options);
  const overlayDirectories = collectOverlayDirectories(normalizedOverlays);
  const originalGetSourceFile = host.getSourceFile.bind(host);
  const originalFileExists = host.fileExists.bind(host);
  const originalReadFile = host.readFile.bind(host);
  const originalDirectoryExists = host.directoryExists?.bind(host);
  const originalRealpath = host.realpath?.bind(host);

  host.fileExists = fileName => normalizedOverlays.has(path.resolve(fileName)) || originalFileExists(fileName);

  host.readFile = fileName => normalizedOverlays.get(path.resolve(fileName)) ?? originalReadFile(fileName);

  host.directoryExists = dirName =>
    overlayDirectories.has(path.resolve(dirName)) || (originalDirectoryExists?.(dirName) ?? false);

  if (originalRealpath !== undefined) {
    host.realpath = fileName => {
      const resolved = path.resolve(fileName);

      return normalizedOverlays.has(resolved) ? resolved : originalRealpath(fileName);
    };
  }

  host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) => {
    const resolved = path.resolve(fileName);
    const content = normalizedOverlays.get(resolved);

    if (content !== undefined) return ts.createSourceFile(fileName, content, languageVersion);

    const fromOld = oldProgram?.getSourceFile(fileName);

    if (fromOld !== undefined) return fromOld;

    if (shouldCreate !== true && isNodeModulesPath(resolved)) {
      const cacheKey = `${sourceFileOptionsKey(languageVersion, options)}\0${resolved}`;
      const currentText = originalReadFile(fileName);

      if (currentText === undefined) {
        nodeModulesSourceFileCache.delete(cacheKey);

        return undefined;
      }

      const cached = nodeModulesSourceFileCache.get(cacheKey);

      if (cached !== undefined && cached.text === currentText) return cached.sourceFile;

      const parsed = originalGetSourceFile(fileName, languageVersion, onError, shouldCreate);

      if (parsed !== undefined) {
        nodeModulesSourceFileCache.set(cacheKey, { text: currentText, sourceFile: parsed });
      }

      return parsed;
    }

    return originalGetSourceFile(fileName, languageVersion, onError, shouldCreate);
  };

  return ts.createProgram(rootNames, options, host, oldProgram);
}

function isStringLikeType(type: ts.Type): boolean {
  if ((type.flags & ts.TypeFlags.StringLike) !== 0) return true;

  if (type.isUnion()) {
    return type.types.length > 0 && type.types.every(member => (member.flags & ts.TypeFlags.StringLike) !== 0);
  }

  return false;
}

function classifyConsumerType(checker: ts.TypeChecker, type: ts.Type): readonly BindingKind[] {
  const nonNullable = checker.getNonNullableType(type);

  if (isStringLikeType(nonNullable)) {
    return ["text", "secret", "inherit"];
  }

  const propertyNames = new Set(nonNullable.getProperties().map(symbol => symbol.name));

  if (propertyNames.has("prepare")) return ["d1"];

  if (propertyNames.has("send")) return ["queue"];

  if (propertyNames.has("quickAction")) return ["browser"];

  if (propertyNames.has("run") || propertyNames.has("websearch")) return ["ai", "service"];

  if (propertyNames.has("writeDataPoint")) return ["analytics_engine"];

  if (propertyNames.has("create") || propertyNames.has("createBatch")) return ["workflow"];

  if (propertyNames.has("getByName") || (propertyNames.has("idFromName") && propertyNames.has("get"))) {
    return ["durable_object_namespace"];
  }

  if (propertyNames.has("get")) return ["r2_bucket"];

  if (propertyNames.has("fetch") || (propertyNames.has("startBot") && propertyNames.has("pollBot"))) {
    return ["service", "assets", "vpc_service"];
  }

  return [];
}

function isConcreteType(type: ts.Type): boolean {
  return (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never | ts.TypeFlags.Undefined)) === 0;
}

function isObjectTypeReference(type: ts.Type): type is ts.TypeReference {
  return "target" in type && "objectFlags" in type && Predicate.isNumber(type.objectFlags) && (type.objectFlags & ts.ObjectFlags.Reference) !== 0;
}

function extractTypeReferenceArg(
  checker: ts.TypeChecker,
  type: ts.Type,
  expectedNames: readonly string[],
): ts.Type | undefined {
  const symbolName = type.getSymbol()?.name ?? type.aliasSymbol?.name;

  if (symbolName === undefined || !expectedNames.includes(symbolName)) return undefined;

  if (type.aliasTypeArguments !== undefined && type.aliasTypeArguments.length > 0) {
    return type.aliasTypeArguments[0];
  }

  if (isObjectTypeReference(type)) {
    return checker.getTypeArguments(type)[0];
  }

  return undefined;
}

interface ExportedClassContext {
  readonly sourceFile: ts.SourceFile;
  readonly instances: ReadonlyMap<string, ts.Type>;
}

interface TargetClassContract {
  readonly expectedClassName?: string | undefined;
  readonly compatibleClasses?: ReadonlySet<string> | undefined;
}

function extractExportedClassInstances(
  program: ts.Program,
  filePath: string,
): ExportedClassContext {
  const checker = program.getTypeChecker();
  const sourceFile = requireSourceFile(program, filePath);
  const moduleSymbol = checker.getSymbolAtLocation(sourceFile);
  const instances = new Map<string, ts.Type>();

  if (moduleSymbol === undefined) return { sourceFile, instances };

  for (const symbol of checker.getExportsOfModule(moduleSymbol)) {
    if (symbol.name === "default") continue;
    const exportedType = checker.getTypeOfSymbolAtLocation(symbol, sourceFile);
    const [constructSig] = exportedType.getConstructSignatures();

    if (constructSig !== undefined) {
      instances.set(symbol.name, constructSig.getReturnType());
    }
  }

  return { sourceFile, instances };
}

const GENERIC_DO_TYPE_NAMES = new Set(["DurableObjectBranded", "DurableObject", "RpcTarget"]);

function extractWorkflowConsumerParams(
  checker: ts.TypeChecker,
  nonNullable: ts.Type,
  location: ts.Node,
): ts.Type | undefined {
  const createBatch = nonNullable.getProperty("createBatch");

  if (createBatch !== undefined) {
    const [sig] = checker.getTypeOfSymbolAtLocation(createBatch, location).getCallSignatures();
    const firstParam = sig?.parameters[0];

    if (firstParam !== undefined) {
      const paramType = checker.getNonNullableType(checker.getTypeOfSymbolAtLocation(firstParam, location));

      const elementType = paramType.getNumberIndexType()
        ?? (isObjectTypeReference(paramType) ? checker.getTypeArguments(paramType)[0] : undefined);

      const paramsProp = elementType?.getProperty("params");

      if (paramsProp !== undefined) {
        return checker.getNonNullableType(checker.getTypeOfSymbolAtLocation(paramsProp, location));
      }
    }
  }

  const create = nonNullable.getProperty("create");

  if (create !== undefined) {
    const [sig] = checker.getTypeOfSymbolAtLocation(create, location).getCallSignatures();
    const firstParam = sig?.parameters[0];

    if (firstParam !== undefined) {
      const paramType = checker.getNonNullableType(checker.getTypeOfSymbolAtLocation(firstParam, location));
      const paramsProp = paramType.getProperty("params");

      if (paramsProp !== undefined) {
        return checker.getNonNullableType(checker.getTypeOfSymbolAtLocation(paramsProp, location));
      }
    }
  }

  return undefined;
}

function extractWorkflowPayloadType(
  checker: ts.TypeChecker,
  instanceType: ts.Type,
  entrySourceFile: ts.SourceFile,
): ts.Type | undefined {
  const runProp = instanceType.getProperty("run");

  if (runProp === undefined) return undefined;
  const [runSig] = checker.getTypeOfSymbolAtLocation(runProp, entrySourceFile).getCallSignatures();
  const eventParam = runSig?.parameters[0];

  if (eventParam === undefined) return undefined;
  const eventType = checker.getNonNullableType(checker.getTypeOfSymbolAtLocation(eventParam, entrySourceFile));
  const payloadProp = eventType.getProperty("payload");

  if (payloadProp === undefined) return undefined;

  return checker.getTypeOfSymbolAtLocation(payloadProp, entrySourceFile);
}

function rightmostEntityName(name: ts.EntityName): string {
  return ts.isIdentifier(name) ? name.text : name.right.text;
}

function extractAstTypeArgClassName(symbol: ts.Symbol, expectedNames: readonly string[]): string | undefined {
  const declaration = symbol.valueDeclaration ?? symbol.declarations?.[0];

  if (declaration === undefined || (!ts.isPropertySignature(declaration) && !ts.isPropertyDeclaration(declaration))) {
    return undefined;
  }

  const typeNode = declaration.type;

  if (typeNode === undefined || !ts.isTypeReferenceNode(typeNode)) return undefined;

  if (!expectedNames.includes(rightmostEntityName(typeNode.typeName))) return undefined;

  const firstArg = typeNode.typeArguments?.[0];

  if (firstArg === undefined) return undefined;

  if (ts.isImportTypeNode(firstArg) && firstArg.qualifier !== undefined) {
    return rightmostEntityName(firstArg.qualifier);
  }

  if (ts.isTypeReferenceNode(firstArg)) {
    return rightmostEntityName(firstArg.typeName);
  }

  return undefined;
}

function unwrapDurableObjectBrand(type: ts.Type): ts.Type {
  if (!type.isIntersection()) return type;

  const nonBrand = type.types.filter(member => {
    const name = member.getSymbol()?.name;

    return name === undefined || !GENERIC_DO_TYPE_NAMES.has(name);
  });

  return nonBrand.length === 1 && nonBrand[0] !== undefined ? nonBrand[0] : type;
}

function extractTargetClassContract(
  checker: ts.TypeChecker,
  symbol: ts.Symbol,
  propType: ts.Type,
  expectedKinds: readonly BindingKind[],
  location: ts.Node,
  exportedClasses?: ExportedClassContext,
): TargetClassContract {
  if (exportedClasses === undefined) return {};

  const nonNullable = checker.getNonNullableType(propType);

  if (expectedKinds.includes("durable_object_namespace")) {
    const genericArg = extractTypeReferenceArg(checker, nonNullable, ["DurableObjectNamespace"]);

    if (genericArg !== undefined) {
      const arg = unwrapDurableObjectBrand(checker.getNonNullableType(genericArg));
      const argSymbol = arg.getSymbol();

      if (isConcreteType(arg) && (argSymbol === undefined || !GENERIC_DO_TYPE_NAMES.has(argSymbol.name))) {
        const compatible = new Set<string>();
        let exactMatch: string | undefined;

        for (const [exportName, instanceType] of exportedClasses.instances.entries()) {
          if (argSymbol !== undefined && instanceType.getSymbol() === argSymbol) {
            exactMatch = exportName;
            compatible.add(exportName);
          } else if (checker.isTypeAssignableTo(instanceType, arg)) {
            compatible.add(exportName);
          }
        }

        return exactMatch !== undefined
          ? { expectedClassName: exactMatch, compatibleClasses: new Set([exactMatch]) }
          : { expectedClassName: argSymbol?.name, compatibleClasses: compatible };
      }
    }

    const astClassName = extractAstTypeArgClassName(symbol, ["DurableObjectNamespace"]);

    if (astClassName !== undefined && !GENERIC_DO_TYPE_NAMES.has(astClassName)) {
      return { expectedClassName: astClassName, compatibleClasses: new Set([astClassName]) };
    }

    const stubMethod = nonNullable.getProperty("getByName") ?? nonNullable.getProperty("get");

    if (stubMethod !== undefined) {
      const [sig] = checker.getTypeOfSymbolAtLocation(stubMethod, location).getCallSignatures();

      if (sig !== undefined) {
        const rawStub = checker.getNonNullableType(sig.getReturnType());
        const stubType = extractTypeReferenceArg(checker, rawStub, ["DurableObjectStub"]) ?? rawStub;

        if (isConcreteType(stubType) && stubType.getProperties().length > 0) {
          const compatible = new Set<string>();

          for (const [exportName, instanceType] of exportedClasses.instances.entries()) {
            if (checker.isTypeAssignableTo(instanceType, stubType)) {
              compatible.add(exportName);
            }
          }

          return { compatibleClasses: compatible };
        }
      }
    }
  }

  if (expectedKinds.includes("workflow")) {
    const genericArg = extractTypeReferenceArg(checker, nonNullable, ["Workflow"]);
    let consumerParams: ts.Type | undefined;

    if (genericArg !== undefined) {
      const arg = checker.getNonNullableType(genericArg);

      if (isConcreteType(arg)) {
        if (arg.getProperty("run") !== undefined) {
          const argSymbol = arg.getSymbol();
          const compatible = new Set<string>();
          let exactMatch: string | undefined;

          for (const [exportName, instanceType] of exportedClasses.instances.entries()) {
            if (argSymbol !== undefined && instanceType.getSymbol() === argSymbol) {
              exactMatch = exportName;
              compatible.add(exportName);
            } else if (checker.isTypeAssignableTo(instanceType, arg) && checker.isTypeAssignableTo(arg, instanceType)) {
              compatible.add(exportName);
            }
          }

          return exactMatch !== undefined
            ? { expectedClassName: exactMatch, compatibleClasses: new Set([exactMatch]) }
            : { expectedClassName: argSymbol?.name, compatibleClasses: compatible };
        }

        consumerParams = arg;
      }
    }

    consumerParams ??= extractWorkflowConsumerParams(checker, nonNullable, location);

    if (consumerParams !== undefined && isConcreteType(consumerParams)) {
      const compatible = new Set<string>();

      for (const [exportName, instanceType] of exportedClasses.instances.entries()) {
        const payloadType = extractWorkflowPayloadType(checker, instanceType, exportedClasses.sourceFile);

        if (
          payloadType !== undefined
          && isConcreteType(payloadType)
          && checker.isTypeAssignableTo(consumerParams, payloadType)
          && checker.isTypeAssignableTo(payloadType, consumerParams)
        ) {
          compatible.add(exportName);
        }
      }

      return { compatibleClasses: compatible };
    }
  }

  return {};
}

function extractPropertiesFromType(
  checker: ts.TypeChecker,
  type: ts.Type,
  location: ts.Node,
  exportedClasses?: ExportedClassContext,
): ReadonlyMap<string, ConsumerProperty> {
  const properties = new Map<string, ConsumerProperty>();

  for (const symbol of type.getProperties()) {
    const propType = checker.getTypeOfSymbolAtLocation(symbol, location);
    const required = (symbol.flags & ts.SymbolFlags.Optional) === 0;
    const expectedKinds = classifyConsumerType(checker, propType);
    const classContract = extractTargetClassContract(checker, symbol, propType, expectedKinds, location, exportedClasses);

    properties.set(symbol.name, {
      name: symbol.name,
      required,
      expectedKinds,
      typeText: checker.typeToString(propType),
      expectedClassName: classContract.expectedClassName,
      compatibleClasses: classContract.compatibleClasses,
    });
  }

  return properties;
}

function requireSourceFile(program: ts.Program, filePath: string): ts.SourceFile {
  const sourceFile = program.getSourceFile(path.resolve(filePath));

  if (sourceFile === undefined) {
    throw new Error(`Source file ${filePath} is not in the TypeScript program.`);
  }

  return sourceFile;
}

function extractModuleExports(program: ts.Program, filePath: string): ReadonlySet<string> {
  const checker = program.getTypeChecker();
  const sourceFile = requireSourceFile(program, filePath);

  const moduleSymbol = checker.getSymbolAtLocation(sourceFile);

  if (moduleSymbol === undefined) return new Set<string>();

  return new Set(checker.getExportsOfModule(moduleSymbol).map(symbol => symbol.name));
}

interface ExportedTypeLookup {
  readonly type: ts.Type;
  readonly sourceFile: ts.SourceFile;
}

function findExportedType(program: ts.Program, filePath: string, symbolName: string): ExportedTypeLookup {
  const checker = program.getTypeChecker();
  const sourceFile = requireSourceFile(program, filePath);

  const moduleSymbol = checker.getSymbolAtLocation(sourceFile);

  const exported = moduleSymbol === undefined
    ? undefined
    : checker.getExportsOfModule(moduleSymbol).find(symbol => symbol.name === symbolName);

  if (exported === undefined) {
    throw new Error(`Exported type ${symbolName} was not found in ${filePath}.`);
  }

  return { type: checker.getDeclaredTypeOfSymbol(exported), sourceFile };
}

interface ExtractConsumerContractOptions {
  readonly envFilePath: string;
  readonly envTypeName: string;
  readonly entryFilePath: string;
}

export function extractConsumerContract(
  program: ts.Program,
  options: ExtractConsumerContractOptions,
): ConsumerContract {
  const { type, sourceFile } = findExportedType(program, options.envFilePath, options.envTypeName);
  const exportedClasses = extractExportedClassInstances(program, options.entryFilePath);

  return {
    properties: extractPropertiesFromType(program.getTypeChecker(), type, sourceFile, exportedClasses),
    exportedSymbols: extractModuleExports(program, options.entryFilePath),
  };
}

export function mergeConsumerContracts(
  contracts: readonly ConsumerContract[],
): ConsumerContract {
  const properties = new Map<string, ConsumerProperty>();
  const exportedSymbols = new Set<string>();

  for (const contract of contracts) {
    for (const symbol of contract.exportedSymbols) exportedSymbols.add(symbol);

    for (const [name, prop] of contract.properties.entries()) {
      const existing = properties.get(name);

      if (existing === undefined) {
        properties.set(name, prop);
      } else {
        const compatibleClasses = existing.compatibleClasses !== undefined && prop.compatibleClasses !== undefined
          ? new Set([...existing.compatibleClasses].filter(item => prop.compatibleClasses?.has(item)))
          : existing.compatibleClasses ?? prop.compatibleClasses;

        properties.set(name, {
          name,
          required: existing.required || prop.required,
          expectedKinds: existing.expectedKinds.length > 0 ? existing.expectedKinds : prop.expectedKinds,
          typeText: existing.typeText,
          expectedClassName: existing.expectedClassName ?? prop.expectedClassName,
          compatibleClasses,
        });
      }
    }
  }

  return { properties, exportedSymbols };
}

function requireAgentDeclarations(program: ts.Program, dtsPath: string): ts.SourceFile {
  const dtsFile = program.getSourceFile(path.resolve(dtsPath));

  if (dtsFile === undefined) {
    throw new Error(`Declaration file ${dtsPath} is not in the agent TypeScript program.`);
  }

  return dtsFile;
}

function findGlobalInterface(sourceFile: ts.SourceFile, name: string): ts.InterfaceDeclaration | undefined {
  for (const statement of sourceFile.statements) {
    if (ts.isInterfaceDeclaration(statement) && statement.name.text === name) {
      return statement;
    }
  }

  return undefined;
}

export function extractAgentConsumerContract(
  program: ts.Program,
  dtsPath: string,
  entryFilePath: string,
): ConsumerContract {
  const checker = program.getTypeChecker();
  const dtsFile = requireAgentDeclarations(program, dtsPath);

  const envDecl = findGlobalInterface(dtsFile, "Env");

  if (envDecl === undefined) {
    throw new Error(`Global interface Env was not found in ${dtsPath}.`);
  }

  const envSymbol = checker.getSymbolAtLocation(envDecl.name);

  if (envSymbol === undefined) {
    throw new Error(`Could not resolve symbol for Env in ${dtsPath}.`);
  }

  const envType = checker.getDeclaredTypeOfSymbol(envSymbol);
  const exportedClasses = extractExportedClassInstances(program, entryFilePath);

  return {
    properties: extractPropertiesFromType(checker, envType, envDecl, exportedClasses),
    exportedSymbols: extractModuleExports(program, entryFilePath),
  };
}

export function extractAgentGeneratedTypes(
  program: ts.Program,
  dtsPath: string,
): AgentGeneratedTypesSnapshot {
  const checker = program.getTypeChecker();
  const dtsFile = requireAgentDeclarations(program, dtsPath);

  const baseDecl = findGlobalInterface(dtsFile, "__BaseEnv_Env");

  if (baseDecl === undefined) {
    throw new Error(`Interface __BaseEnv_Env was not found in ${dtsPath}.`);
  }

  const baseSymbol = checker.getSymbolAtLocation(baseDecl.name);

  if (baseSymbol === undefined) {
    throw new Error(`Could not resolve symbol for __BaseEnv_Env in ${dtsPath}.`);
  }

  const baseEnvProperties = extractPropertiesFromType(
    checker,
    checker.getDeclaredTypeOfSymbol(baseSymbol),
    baseDecl,
  );

  const globalDurableNamespaces = new Set<string>();

  for (const statement of dtsFile.statements) {
    if (!ts.isModuleDeclaration(statement) || statement.name.text !== "Cloudflare" || statement.body === undefined || !ts.isModuleBlock(statement.body)) {
      continue;
    }

    for (const inner of statement.body.statements) {
      if (!ts.isInterfaceDeclaration(inner) || inner.name.text !== "GlobalProps") continue;
      const globalPropsSymbol = checker.getSymbolAtLocation(inner.name);

      if (globalPropsSymbol === undefined) continue;
      const globalPropsType = checker.getDeclaredTypeOfSymbol(globalPropsSymbol);
      const nsProp = globalPropsType.getProperty("durableNamespaces");

      if (nsProp === undefined) continue;
      const nsType = checker.getTypeOfSymbolAtLocation(nsProp, inner);

      if (nsType.isStringLiteral()) {
        globalDurableNamespaces.add(nsType.value);
      } else if (nsType.isUnion()) {
        for (const member of nsType.types) {
          if (member.isStringLiteral()) globalDurableNamespaces.add(member.value);
        }
      }
    }
  }

  return { baseEnvProperties, globalDurableNamespaces };
}

export function extractRequiredRpcMethods(
  botProgram: ts.Program,
  piBotFilePath: string,
): readonly string[] {
  const { type: serviceType } = findExportedType(botProgram, piBotFilePath, "PiBotService");
  const requiredMethods: string[] = [];

  for (const prop of serviceType.getProperties()) {
    if ((prop.flags & ts.SymbolFlags.Optional) === 0) requiredMethods.push(prop.name);
  }

  return requiredMethods;
}

export function extractImplementedRpcMethods(
  agentProgram: ts.Program,
  agentWorkerFilePath: string,
): ReadonlySet<string> {
  const agentChecker = agentProgram.getTypeChecker();
  const agentFile = agentProgram.getSourceFile(path.resolve(agentWorkerFilePath));

  if (agentFile === undefined) {
    throw new Error(`Agent entry file ${agentWorkerFilePath} is not in the agent TypeScript program.`);
  }

  const agentModule = agentChecker.getSymbolAtLocation(agentFile);

  const defaultExport = agentModule === undefined
    ? undefined
    : agentChecker.getExportsOfModule(agentModule).find(symbol => symbol.name === "default");

  const implementedMethods = new Set<string>();

  if (defaultExport !== undefined) {
    const defaultType = agentChecker.getTypeOfSymbolAtLocation(defaultExport, agentFile);
    const [constructorSig] = defaultType.getConstructSignatures();

    if (constructorSig !== undefined) {
      for (const prop of constructorSig.getReturnType().getProperties()) {
        implementedMethods.add(prop.name);
      }
    }
  }

  return implementedMethods;
}

export function extractRpcContractComparison(
  botProgram: ts.Program,
  agentProgram: ts.Program,
  piBotFilePath: string,
  agentWorkerFilePath: string,
): RpcContractComparison {
  return {
    requiredMethods: extractRequiredRpcMethods(botProgram, piBotFilePath),
    implementedMethods: extractImplementedRpcMethods(agentProgram, agentWorkerFilePath),
  };
}
