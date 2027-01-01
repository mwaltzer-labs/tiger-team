import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AlchemyContext } from "alchemy/AlchemyContext";
import { provideFreshArtifactStore } from "alchemy/Artifacts";
import { AuthProviders } from "alchemy/Auth/AuthProvider";
import { CredentialsStore, type CredentialsStoreService } from "alchemy/Auth/Credentials";
import { DEFAULT_PROFILE_NAME, PROFILE_MANIFEST_VERSION, ProfileStore, type ProfileStoreService } from "alchemy/Auth/Profile";
import * as Interaction from "alchemy/Interaction";
import * as Output from "alchemy/Output";
import type { CompiledStack, ConfiguredStack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as ConfigProvider from "effect/ConfigProvider";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { looseStruct } from "@tiger/core/schema";
import type { BindingKind, DeclaredBinding, UndecodedBinding, WorkerDeploymentSnapshot, WorkerId } from "./model.ts";

interface OfflineEvalOptions {
  readonly stage: string;
  readonly config?: Readonly<Record<string, string>>;
  readonly processEnv?: Readonly<Record<string, string | undefined>>;
}

const ISOLATED_PROCESS_ENV_KEYS = [
  "TIGER_TEAM_SITE_REFRESH",
  "TIGER_TEAM_RELEASE_ID",
  "GITHUB_SHA",
  "TIGER_TEAM_AGENT_EVAL",
  "TIGER_TEAM_GOOGLE_CALENDAR",
  "TIGER_TEAM_WARCRAFT_LOGS",
  "TIGER_TEAM_BLIZZARD_AH",
  "TIGER_TEAM_INCIDENT_FIXER",
  "TIGER_TEAM_AI_RELAY_SERVICE_ID",
] as const;

const offlineHttpLayer = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make(request =>
    Effect.die(new Error(`Offline infrastructure contract check refused HTTP request: ${request.method} ${request.url}`)),
  ),
);

const offlineCredentialsService: CredentialsStoreService = {
  read: () => Effect.succeed(undefined),
  write: () => Effect.die(new Error("Offline infrastructure contract check refused credential write.")),
  delete: () => Effect.die(new Error("Offline infrastructure contract check refused credential delete.")),
  deleteProfile: () => Effect.die(new Error("Offline infrastructure contract check refused profile delete.")),
  scoped: () => offlineCredentialsService,
};

const offlineCredentialsLayer = Layer.succeed(CredentialsStore, offlineCredentialsService);

const offlineProfileService: ProfileStoreService = {
  readManifest: Effect.succeed({ version: PROFILE_MANIFEST_VERSION, profiles: {} }),
  getProfile: () => Effect.succeed(undefined),
  ensureProfile: name => Effect.succeed({ id: name, providers: {} }),
  createProfile: () => Effect.die(new Error("Offline infrastructure contract check refused profile creation.")),
  renameProfile: () => Effect.die(new Error("Offline infrastructure contract check refused profile rename.")),
  current: Effect.succeed({ name: DEFAULT_PROFILE_NAME, source: "default" }),
  setProviderConfig: () => Effect.die(new Error("Offline infrastructure contract check refused profile write.")),
  deleteProviderConfig: () => Effect.die(new Error("Offline infrastructure contract check refused profile delete.")),
  deleteProfile: () => Effect.die(new Error("Offline infrastructure contract check refused profile delete.")),
  loadProviderConfig: () => Effect.die(new Error("Offline infrastructure contract check refused provider config load.")),
};

const offlineProfileLayer = Layer.succeed(ProfileStore, offlineProfileService);

const outputSchema = Schema.declare((value): value is Output.Output => Output.isOutput(value));

const stringOrOutputSchema = Schema.Union([Schema.String, outputSchema]);

const rawBindingSchema = Schema.Struct({
  type: stringOrOutputSchema,
  name: stringOrOutputSchema,
  text: Schema.optional(stringOrOutputSchema),
  className: Schema.optional(stringOrOutputSchema),
  class_name: Schema.optional(stringOrOutputSchema),
  service: Schema.optional(stringOrOutputSchema),
  serviceId: Schema.optional(stringOrOutputSchema),
  entrypoint: Schema.optional(stringOrOutputSchema),
  dataset: Schema.optional(stringOrOutputSchema),
});

const decodeRawBinding = Schema.decodeUnknownOption(rawBindingSchema);

const parsedBindingEntrySchema = Schema.Union([outputSchema, rawBindingSchema]);

const decodeParsedBindingEntry = Schema.decodeUnknownOption(parsedBindingEntrySchema);

type ParsedBindingEntry = typeof parsedBindingEntrySchema.Type;

const workersDevObject = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
  previewsEnabled: Schema.optional(Schema.Boolean),
});

const workersDevSchema = Schema.Union([
  Schema.Boolean.pipe(Schema.decodeTo(
    workersDevObject,
    SchemaTransformation.transform({
      decode: (enabled): typeof workersDevObject.Type => ({ enabled, previewsEnabled: enabled }),
      encode: value => value.enabled ?? false,
    }),
  )),
  workersDevObject,
]);

const EMPTY_ALIASES: readonly string[] = [];

const normalizedDomain = Schema.Struct({ name: Schema.String, aliases: Schema.Array(Schema.String) });

const domainSchema = Schema.Union([
  Schema.Null.pipe(Schema.decodeTo(
    Schema.Undefined,
    SchemaTransformation.transform({ decode: () => undefined, encode: () => null }),
  )),
  Schema.String.pipe(Schema.decodeTo(
    normalizedDomain,
    SchemaTransformation.transform({ decode: name => ({ name, aliases: EMPTY_ALIASES }), encode: value => value.name }),
  )),
  Schema.Struct({ name: Schema.String, aliases: Schema.optional(Schema.Array(Schema.String)) }).pipe(Schema.decodeTo(
    normalizedDomain,
    SchemaTransformation.transform({
      decode: domain => ({ name: domain.name, aliases: domain.aliases ?? EMPTY_ALIASES }),
      encode: domain => domain,
    }),
  )),
]);

const compatibilitySchema = Schema.Struct({
  date: Schema.optional(Schema.String),
  flags: Schema.optional(Schema.Array(Schema.String)),
});

const normalizedObservability = Schema.Struct({ enabled: Schema.optional(Schema.Boolean), invocationLogs: Schema.optional(Schema.Boolean) });

const observabilitySchema = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
  logs: Schema.optional(Schema.Struct({
    enabled: Schema.optional(Schema.Boolean),
    invocationLogs: Schema.optional(Schema.Boolean),
  })),
}).pipe(Schema.decodeTo(
  normalizedObservability,
  SchemaTransformation.transform({
    decode: (observability): typeof normalizedObservability.Type => ({ enabled: observability.enabled, invocationLogs: observability.logs?.invocationLogs }),
    encode: observability => ({ enabled: observability.enabled }),
  }),
));

const assetsObjectSchema = looseStruct({
  directory: Schema.optional(stringOrOutputSchema),
  runWorkerFirst: Schema.optional(Schema.Union([Schema.Boolean, Schema.Array(Schema.String)])),
});

const assetsConfigSchema = Schema.Union([Schema.String, assetsObjectSchema]);

const decodeAssetsObject = Schema.decodeUnknownOption(assetsObjectSchema);

const decodeWorkerProps = Schema.decodeUnknownSync(Schema.Struct({
  name: Schema.optional(Schema.String),
  main: Schema.optional(Schema.NullOr(Schema.String)),
  bundle: Schema.optional(Schema.Boolean),
  assets: Schema.optional(assetsConfigSchema),
  workersDev: Schema.optional(workersDevSchema),
  domain: Schema.optional(domainSchema),
  crons: Schema.optional(Schema.Array(Schema.String)),
  compatibility: Schema.optional(compatibilitySchema),
  observability: Schema.optional(observabilitySchema),
}));

const decodeNamedResourceProps = Schema.decodeUnknownOption(Schema.Struct({ name: Schema.String }));

const bindingContainerSchema = Schema.Struct({ bindings: Schema.Array(Schema.Unknown) });

type BindingContainer = typeof bindingContainerSchema.Type;

const decodeBindingContainer = Schema.decodeUnknownOption(bindingContainerSchema);

const bindingContainerOrOutputSchema = Schema.Union([outputSchema, bindingContainerSchema]);

const decodeBindingContainerOrOutput = Schema.decodeUnknownOption(bindingContainerOrOutputSchema);

const decodeUnknownRecord = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown));

const decodeStringOrOutput = Schema.decodeUnknownOption(stringOrOutputSchema);

const WIRE_BINDING_KINDS: ReadonlyMap<string, BindingKind> = new Map([
  ["d1", "d1"],
  ["r2_bucket", "r2_bucket"],
  ["queue", "queue"],
  ["ai", "ai"],
  ["browser", "browser"],
  ["analytics_engine", "analytics_engine"],
  ["workflow", "workflow"],
  ["durable_object_namespace", "durable_object_namespace"],
  ["service", "service"],
  ["self_service", "service"],
  ["vpc_service", "vpc_service"],
  ["assets", "assets"],
  ["plain_text", "text"],
  ["json", "text"],
  ["self_url", "text"],
  ["secret_text", "secret"],
  ["r2_s3_credentials", "secret"],
  ["inherit", "inherit"],
]);

interface ResolvedOfflineBox {
  readonly value: unknown;
}

function unwrapOutputBox(
  box: ResolvedOfflineBox,
  resourceNames: ReadonlyMap<string, string>,
): Option.Option<ResolvedOfflineBox> {
  return Output.isOutput(box.value)
    ? resolveOutputOffline(box.value, resourceNames)
    : Option.some(box);
}

function resolveOutputOffline(
  output: Output.Output,
  resourceNames: ReadonlyMap<string, string>,
): Option.Option<ResolvedOfflineBox> {
  if (Output.isLiteralExpr(output)) {
    return unwrapOutputBox({ value: output.value }, resourceNames);
  }

  if (Output.isNamedExpr(output)) {
    return resolveOutputOffline(output.expr, resourceNames);
  }

  if (Output.isAllExpr(output)) {
    const resolved: unknown[] = [];

    for (const item of output.outs) {
      const next = Output.isOutput(item)
        ? resolveOutputOffline(item, resourceNames)
        : Option.some<ResolvedOfflineBox>({ value: item });

      if (Option.isNone(next)) return Option.none();
      resolved.push(next.value.value);
    }

    return Option.some({ value: resolved });
  }

  if (Output.isApplyExpr(output)) {
    const inner = resolveOutputOffline(output.expr, resourceNames);

    if (Option.isNone(inner)) return Option.none();

    return unwrapOutputBox({ value: output.f(inner.value.value) }, resourceNames);
  }

  if (Output.isFlatMapExpr(output)) {
    const inner = resolveOutputOffline(output.expr, resourceNames);

    if (Option.isNone(inner)) return Option.none();

    return unwrapOutputBox({ value: output.f(inner.value.value) }, resourceNames);
  }

  if (!Output.isPropExpr(output)) return Option.none();

  const identifier = String(output.identifier);

  if (Output.isResourceExpr(output.expr)) {
    const resourceType = output.expr.src.Type;

    if (resourceType === "Alchemy.Random" || identifier === "secret") {
      return Option.some({ value: Redacted.make("synthetic-secret") });
    }

    if (identifier === "workerName" || identifier === "queueName" || identifier === "name") {
      const logicalId = output.expr.src.LogicalId;

      return Option.some({ value: resourceNames.get(logicalId) ?? logicalId });
    }

    return Option.none();
  }

  if (Output.isLookupExpr(output.expr)) {
    const props = Option.getOrUndefined(decodeUnknownRecord(output.expr.expr));

    if (props === undefined || !Object.hasOwn(props, identifier)) return Option.none();

    return unwrapOutputBox({ value: props[identifier] }, resourceNames);
  }

  const target = resolveOutputOffline(output.expr, resourceNames);

  if (Option.isNone(target)) return Option.none();

  if (Array.isArray(target.value.value)) {
    const index = Number(identifier);

    if (!Number.isInteger(index) || index < 0 || index >= target.value.value.length) return Option.none();

    return unwrapOutputBox({ value: target.value.value[index] }, resourceNames);
  }

  const record = Option.getOrUndefined(decodeUnknownRecord(target.value.value));

  if (record === undefined || !Object.hasOwn(record, identifier)) return Option.none();

  return unwrapOutputBox({ value: record[identifier] }, resourceNames);
}

function decodeOutputBinding(
  output: Output.Output,
  resourceNames: ReadonlyMap<string, string>,
): typeof rawBindingSchema.Type | null {
  if (!Output.isApplyExpr(output) && !Output.isFlatMapExpr(output) && !Output.isNamedExpr(output)) {
    return null;
  }

  const resolved = resolveOutputOffline(output, resourceNames);

  if (Option.isNone(resolved)) return null;

  return Option.getOrNull(decodeRawBinding(resolved.value.value));
}

function resolveOffline(
  value: string | Output.Output | undefined,
  resourceNames: ReadonlyMap<string, string>,
): string | undefined {
  if (value === undefined || !Output.isOutput(value)) return value;

  const resolved = resolveOutputOffline(value, resourceNames);

  if (Option.isNone(resolved)) return undefined;

  return Predicate.isString(resolved.value.value) ? resolved.value.value : undefined;
}

function resolveOfflineContainer(
  output: Output.Output,
  resourceNames: ReadonlyMap<string, string>,
): Option.Option<BindingContainer> {
  const resolved = resolveOutputOffline(output, resourceNames);

  if (Option.isNone(resolved)) return Option.none();

  return decodeBindingContainer(resolved.value.value);
}

type DecodedBindingResult =
  | { readonly ok: true; readonly binding: DeclaredBinding }
  | { readonly ok: false; readonly undecoded: UndecodedBinding };

function decodeBindingEntry(
  raw: ParsedBindingEntry,
  resourceNames: ReadonlyMap<string, string>,
): DecodedBindingResult {
  const entry = Output.isOutput(raw) ? decodeOutputBinding(raw, resourceNames) : raw;

  if (entry === null) {
    return {
      ok: false,
      undecoded: { reason: "unresolved Output binding expression" },
    };
  }

  const resolvedType = resolveOffline(entry.type, resourceNames);
  const resolvedName = resolveOffline(entry.name, resourceNames);

  if (resolvedType === undefined) {
    return {
      ok: false,
      undecoded: {
        name: resolvedName,
        reason: "unresolved Output for type",
      },
    };
  }

  if (resolvedName === undefined) {
    return {
      ok: false,
      undecoded: {
        rawType: resolvedType,
        reason: "unresolved Output for name",
      },
    };
  }

  const kind = WIRE_BINDING_KINDS.get(resolvedType);

  if (kind === undefined) {
    return {
      ok: false,
      undecoded: {
        name: resolvedName,
        rawType: resolvedType,
        reason: `unsupported wire binding type ${resolvedType}`,
      },
    };
  }

  const rawClassName = entry.className ?? entry.class_name;
  const rawService = entry.service ?? entry.serviceId;
  const rawEntrypoint = entry.entrypoint;
  const rawText = entry.text;
  const rawDataset = entry.dataset;

  const className = resolveOffline(rawClassName, resourceNames);
  const service = resolveOffline(rawService, resourceNames);
  const entrypoint = resolveOffline(rawEntrypoint, resourceNames);
  const text = resolveOffline(rawText, resourceNames);
  const dataset = resolveOffline(rawDataset, resourceNames);

  const unresolvedFields: string[] = [];

  for (const [fieldName, rawField, resolvedField] of [
    ["className", rawClassName, className],
    ["service", rawService, service],
    ["entrypoint", rawEntrypoint, entrypoint],
    ["text", rawText, text],
    ["dataset", rawDataset, dataset],
  ] as const) {
    if (rawField !== undefined && resolvedField === undefined) {
      unresolvedFields.push(fieldName);
    }
  }

  if (unresolvedFields.length > 0) {
    return {
      ok: false,
      undecoded: {
        name: resolvedName,
        rawType: resolvedType,
        reason: `unresolved Output for ${unresolvedFields.join(", ")}`,
      },
    };
  }

  return {
    ok: true,
    binding: {
      name: resolvedName,
      kind,
      className,
      service,
      entrypoint,
      text,
      dataset,
    },
  };
}

export async function evaluateStackOffline<StackOutput, StackReq>(
  stack: ConfiguredStack<StackOutput, StackReq>,
  options: OfflineEvalOptions,
): Promise<CompiledStack<StackOutput>> {
  const dotAlchemy = mkdtempSync(path.join(tmpdir(), "tiger-infra-contract-"));
  const savedEnv = new Map<string, string | undefined>();
  const envKeys = new Set<string>([...ISOLATED_PROCESS_ENV_KEYS, ...Object.keys(options.processEnv ?? {})]);

  for (const key of envKeys) {
    savedEnv.set(key, process.env[key]);
    const override = options.processEnv?.[key];

    if (override === undefined) delete process.env[key];
    else process.env[key] = override;
  }

  try {
    return await Effect.runPromise(
      stack.pipe(
        Effect.scoped,
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(options.config ?? {}))),
        Effect.provideService(Stage, options.stage),
        Effect.provideService(AlchemyContext, {
          dotAlchemy,
          dev: false,
          adopt: false,
          updateStateStore: false,
        }),
        provideFreshArtifactStore,
        Effect.provideService(AuthProviders, {}),
        Effect.provide(offlineCredentialsLayer),
        Effect.provide(offlineProfileLayer),
        Effect.provide(Interaction.layerNonInteractive()),
        Effect.provide(offlineHttpLayer),
        Effect.provide(SecureRandom.layerWebCrypto),
        Effect.provide(NodeServices.layer),
      ),
    );
  } finally {
    for (const [key, value] of savedEnv.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }

    rmSync(dotAlchemy, { recursive: true, force: true });
  }
}

export function extractWorkerSnapshot<StackOutput>(
  stack: CompiledStack<StackOutput>,
  logicalId: string,
  worker: WorkerId,
): WorkerDeploymentSnapshot {
  const resource = stack.resources[logicalId];

  if (resource === undefined) {
    throw new Error(`Worker resource ${logicalId} is not declared in stack ${stack.name} (${stack.stage}).`);
  }

  const props = decodeWorkerProps(resource.Props);
  const protectedResources = new Map<string, string>();
  const resourceNames = new Map<string, string>();

  for (const [id, item] of Object.entries(stack.resources)) {
    if (item.RemovalPolicy !== undefined) protectedResources.set(id, item.RemovalPolicy);
    const parsedName = decodeNamedResourceProps(item.Props);

    if (Option.isSome(parsedName)) resourceNames.set(id, parsedName.value.name);
  }

  const bindings = new Map<string, DeclaredBinding>();
  const duplicateBindings: string[] = [];
  const undecodedBindings: UndecodedBinding[] = [];

  for (const registered of stack.bindings[logicalId] ?? []) {
    const rawContainer = decodeBindingContainerOrOutput(registered.data);

    if (Option.isNone(rawContainer)) {
      undecodedBindings.push({
        name: registered.sid,
        reason: "binding container could not be decoded",
      });

      continue;
    }

    const parsedContainer = Output.isOutput(rawContainer.value)
      ? resolveOfflineContainer(rawContainer.value, resourceNames)
      : Option.some(rawContainer.value);

    if (Option.isNone(parsedContainer)) {
      undecodedBindings.push({
        name: registered.sid,
        reason: "unresolved Output binding container",
      });

      continue;
    }

    for (const rawEntry of parsedContainer.value.bindings) {
      const parsedEntry = decodeParsedBindingEntry(rawEntry);

      if (Option.isNone(parsedEntry)) {
        undecodedBindings.push({
          name: registered.sid,
          reason: "binding entry could not be decoded",
        });

        continue;
      }

      const decoded = decodeBindingEntry(parsedEntry.value, resourceNames);

      if (!decoded.ok) {
        undecodedBindings.push(decoded.undecoded);

        continue;
      }

      if (bindings.has(decoded.binding.name)) {
        duplicateBindings.push(decoded.binding.name);
      }

      bindings.set(decoded.binding.name, decoded.binding);
    }
  }

  if (props.assets !== undefined) {
    if (bindings.has("ASSETS")) duplicateBindings.push("ASSETS");
    bindings.set("ASSETS", { name: "ASSETS", kind: "assets" });
  }

  const outputs = new Map<string, string>();
  const parsedOutput = decodeUnknownRecord(stack.output);

  for (const [key, value] of Object.entries(Option.isSome(parsedOutput) ? parsedOutput.value : {})) {
    const resolved = resolveOffline(Option.getOrUndefined(decodeStringOrOutput(value)), resourceNames);

    if (resolved !== undefined) outputs.set(key, resolved);
  }

  const runWorkerFirst = Option.getOrUndefined(decodeAssetsObject(props.assets))?.runWorkerFirst;

  return {
    worker,
    stage: stack.stage === "prod" ? "prod" : "test",
    stageName: stack.stage,
    workerName: props.name ?? logicalId,
    main: props.main === null || props.main === undefined ? "" : path.resolve(props.main),
    bundle: props.bundle,
    runWorkerFirst,
    bindings,
    duplicateBindings,
    undecodedBindings,
    adopt: resource.Adopt,
    removalPolicy: resource.RemovalPolicy,
    protectedResources,
    workersDev: props.workersDev,
    domainName: props.domain?.name,
    domainAliases: props.domain?.aliases ?? [],
    crons: props.crons ?? [],
    compatibility: props.compatibility,
    observability: props.observability,
    resources: new Set(Object.keys(stack.resources)),
    resourceNames,
    outputs,
  };
}
