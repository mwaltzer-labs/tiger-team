import * as Context from "effect/Context";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { nonNegativeInt } from "./schema.ts";

export class ReportedStepError extends Error {}

export type TelemetryArea = "scheduled" | "queue" | "agent-run" | "agent" | "http";

export type TelemetryValue = string | number | boolean;

export type TelemetryAttributes = Readonly<Partial<Record<string, TelemetryValue | undefined>>>;

export interface TelemetrySink {
  failure(area: TelemetryArea, step: string, code: string, cause: Error | undefined): void;
  event(name: string, attributes: TelemetryAttributes): void;
  step<T extends Promise<unknown>>(area: TelemetryArea, step: string, run: () => T): T;
}

export interface TelemetryService {
  failure(area: TelemetryArea, step: string, code: string, cause?: Error): void;
  event(name: string, attributes: TelemetryAttributes): void;
  step<T extends Promise<unknown>>(area: TelemetryArea, step: string, run: () => T): T;
}

export function createTelemetry(sink?: TelemetrySink): TelemetryService {
  return {
    failure(area, step, code, cause) {
      try {
        sink?.failure(area, step, code, cause);
      } catch {
      }
    },
    event(name, attributes) {
      try {
        sink?.event(name, attributes);
      } catch {
      }
    },
    step(area, step, run) {
      if (sink === undefined) return run();

      let started = false;

      try {
        return sink.step(area, step, () => {
          started = true;

          return run();
        });
      } catch (error) {
        if (started) throw error;

        return run();
      }
    },
  };
}

export const noopTelemetry: TelemetryService = createTelemetry();

export class Telemetry extends Context.Service<Telemetry, TelemetryService>()("@tiger/core/Telemetry") {}

const word = Schema.String.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[A-Za-z][A-Za-z0-9 :_.-]*$/u),
  Schema.makeFilter(value => !/\d{8,}/u.test(value)),
);

const releaseId = Schema.Union([
  Schema.Literals(["local"]),
  Schema.String.check(
    Schema.isPattern(/^(?:[a-f0-9]{64}|[a-f0-9]{40}|(?:[a-f0-9]{40}|\d{8}T\d{6}Z)-[a-f0-9]{12}|(?=[a-f0-9]*[a-f])[a-f0-9]{6,12}|v?\d+\.\d+\.\d+(?:-[a-z0-9.-]{1,32})?)$/u),
  ),
]);

const sentryEnvironment = Schema.Literals(["production", "local", "test"]);

const sdkName = Schema.String.check(Schema.isPattern(/^sentry\.javascript\.[a-z0-9.-]{1,40}$/u));

const sdkVersion = Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]{1,32})?$/u));

const traceIdSchema = Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/u));

const spanIdSchema = Schema.String.check(Schema.isPattern(/^[0-9a-f]{16}$/u));

const ALLOWED_OPERATIONAL_NAMESPACES = new Set([
  "tiger",
  "sentry",
  "http",
  "rpc",
  "db",
  "queue",
  "cron",
  "workflow",
  "agent",
  "bot",
  "addon",
  "site",
  "relay",
]);

function hasApprovedNamespace(value: string): boolean {
  return !value.includes(".") || ALLOWED_OPERATIONAL_NAMESPACES.has(value.split(".")[0] ?? "");
}

const operationalId = Schema.String.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[a-z][a-z0-9]*(?:[._][a-z0-9]+)+$/u),
  Schema.makeFilter(value => !/\d{8,}/u.test(value) && hasApprovedNamespace(value)),
);

const operationalCode = Schema.String.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[a-z][a-z0-9]*(?:[._:][a-z0-9]+)+$/u),
  Schema.makeFilter(value => !/\d{8,}/u.test(value) && hasApprovedNamespace(value)),
);

const exceptionType = Schema.Union([
  Schema.Literals([
    "Error",
    "DOMException",
    "D1Failed",
    "FiberFailure",
    "PiBindingMissing",
    "LeaseLost",
    "ChainRaidConflict",
    "NotAMember",
    "Transient",
    "BadRequest",
    "FencedWrite",
    "ApprovalAbort",
    "CalendarFailure",
    "ObsoleteProposal",
    "SeriesCancellationPending",
    "RatePause",
    "AhFailure",
    "HttpFailure",
    "ResponseFailure",
    "FetchRefused",
  ]),
  Schema.String.check(
    Schema.isMaxLength(64),
    Schema.isPattern(/^[A-Z][a-zA-Z0-9]*Error$/u),
    Schema.makeFilter(value => !/\d{8,}/u.test(value)),
  ),
]);

const rpcMethod = Schema.Union([
  Schema.Literals([
    "ready",
    "submit",
    "result",
    "start",
    "poll",
    "complete",
    "abort",
    "handle",
    "ensure",
    "alarm",
    "create",
    "read",
    "signup",
    "edit",
    "transition",
    "remove",
    "wake",
    "run",
  ]),
  Schema.String.check(
    Schema.isMaxLength(64),
    Schema.isPattern(/^(?:[a-z][a-z0-9]*(?:[A-Z][a-zA-Z0-9]*)+|[a-z][a-z0-9]*(?:_[a-z0-9]+)+)$/u),
    Schema.makeFilter(value => !/\d{8,}/u.test(value)),
  ),
]);

const symbol = Schema.String.check(Schema.isPattern(/^[\w$.<>]{1,100}$/u));

const file = Schema.String.check(Schema.isPattern(/^[\w.-]{1,80}$/u));

const uuid = Schema.String.check(Schema.isUUID());

const telemetryArea = Schema.Literals(["scheduled", "queue", "agent-run", "agent", "http"]);

const scheduledStep = Schema.Literals([
  "planner checks",
  "knowledge index",
  "request index",
  "history cleanup",
  "request runs",
  "application maintenance",
  "raid maintenance",
  "goal checks",
  "event maintenance",
  "raid messages",
  "channel posts",
  "Sentry issues",
  "addon diagnostics",
  "loot addon settlement",
  "profession forum",
  "trial reviews",
  "live pulls",
  "live pull minute",
  "preparation",
  "gear messages",
  "daily digest",
  "pipeline checks",
  "member check",
  "surveys",
  "bounty board",
  "bounty results",
  "legacy rosters",
  "roster launchers",
  "officer roster reminders",
  "signup reminders",
  "patch notes",
  "release notes",
  "professions guide",
  "raid tools guide",
  "Discord changes",
  "Discord standby",
  "agent eval",
  "agent usage report",
  "funnel report",
  "command sync",
  "reminders",
  "expired jobs",
  "member role sync",
  "role reconciliation",
  "welcome board",
  "loot standings board",
  "auction house sync",
  "maintenance",
]);

const agentStep = Schema.Literals(["run", "code mode", "image look", "failure reply"]);

const telemetryStep = Schema.Union([scheduledStep, agentStep, operationalId]);

const failureCodeValue = Schema.Union([
  Schema.Literals(["unknown", "timeout", "network", "storage"]),
  operationalCode,
]);

const scheduleStage = Schema.Union([Schema.Literals(["read", "write"]), operationalId]);

const agentRunOutcome = Schema.Union([Schema.Literals(["reply", "budget", "error"]), operationalId]);

const agentRunLimit = Schema.Union([Schema.Literals(["rounds", "tools", "time"]), operationalId]);

const breadcrumbType = Schema.Literals(["default", "debug", "error", "http", "info", "query", "transaction"]);

const breadcrumbLevel = Schema.Literals(["fatal", "error", "warning", "log", "info", "debug"]);

const breadcrumbCategory = Schema.Union([
  Schema.Literals(["http", "fetch", "console", "rpc", "queue", "scheduled", "agent", "worker"]),
  operationalId,
]);

const breadcrumbTimestamp = Schema.Finite.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(9_999_999_999_999),
);

const boundedInt = (min: number, max: number) => Schema.Int.check(Schema.isGreaterThanOrEqualTo(min), Schema.isLessThanOrEqualTo(max));

const httpStatus = boundedInt(100, 599);

const delaySeconds = boundedInt(0, 86_400);

const durationMs = boundedInt(0, 86_400_000);

const countSmall = boundedInt(0, 1_000);

const countAttempts = boundedInt(0, 100);

const countToolCalls = nonNegativeInt;

const fingerprintPart = Schema.Union([telemetryArea, telemetryStep, failureCodeValue]);

function attributeField(schema: Schema.Codec<TelemetryValue, TelemetryValue>) {
  return Schema.decodeUnknownOption(Schema.Union([
    schema,
    Schema.Struct({ value: schema }).pipe(
      Schema.decodeTo(
        schema,
        SchemaTransformation.transform({
          decode: item => item.value,
          encode: value => ({ value }),
        }),
      ),
    ),
  ]));
}

type ValueDecoder = ReturnType<typeof attributeField>;

type FieldSpec = Readonly<Record<string, ValueDecoder>>;

const APPROVED_ATTRIBUTE_KEYS = new Set([
  "area",
  "attempt",
  "attempts",
  "code",
  "count",
  "delay_seconds",
  "duration_ms",
  "errors",
  "failures",
  "fallback",
  "final",
  "kind",
  "limit",
  "method",
  "ok",
  "operation",
  "outcome",
  "reason",
  "retries",
  "retry",
  "route",
  "rounds",
  "stage",
  "status",
  "step",
  "streak",
  "tool_calls",
  "used_fallback",
  "worker",
]);

const safeAttributeKey = Schema.String.check(
  Schema.makeFilter(value => APPROVED_ATTRIBUTE_KEYS.has(value)),
);

const safeAttributeValue = Schema.Union([Schema.Boolean, durationMs, operationalCode]);

const decodeOperationalId = Schema.decodeUnknownOption(operationalId);

const decodeSafeAttributeKey = Schema.decodeUnknownOption(safeAttributeKey);

const decodeSafeAttributeValue = attributeField(safeAttributeValue);

const decodeRecord = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown));

const decodeBreadcrumbType = Schema.decodeUnknownOption(breadcrumbType);

const decodeBreadcrumbLevel = Schema.decodeUnknownOption(breadcrumbLevel);

const decodeBreadcrumbCategory = Schema.decodeUnknownOption(breadcrumbCategory);

const decodeBreadcrumbTimestamp = Schema.decodeUnknownOption(breadcrumbTimestamp);

const decodeWord = Schema.decodeUnknownOption(word);

const decodeReleaseId = Schema.decodeUnknownOption(releaseId);

const decodeEnvironment = Schema.decodeUnknownOption(sentryEnvironment);

const decodeTraceId = Schema.decodeUnknownOption(traceIdSchema);

const decodeSpanId = Schema.decodeUnknownOption(spanIdSchema);

const decodeExceptionType = Schema.decodeUnknownOption(exceptionType);

const decodeRpcMethod = Schema.decodeUnknownOption(rpcMethod);

const decodeSymbol = Schema.decodeUnknownOption(symbol);

const decodeFile = Schema.decodeUnknownOption(file);

const decodeUuid = Schema.decodeUnknownOption(uuid);

const decodeFailureCode = Schema.decodeUnknownOption(failureCodeValue);

const decodeFingerprintPart = Schema.decodeUnknownOption(fingerprintPart);

const TAG_FIELDS = {
  area: attributeField(telemetryArea),
  step: attributeField(telemetryStep),
  failure: attributeField(failureCodeValue),
} satisfies FieldSpec;

const SPAN_FIELDS = {
  "sentry.op": attributeField(word),
  "sentry.release": attributeField(releaseId),
  "sentry.environment": attributeField(sentryEnvironment),
  "sentry.sdk.name": attributeField(sdkName),
  "sentry.sdk.version": attributeField(sdkVersion),
  "http.response.status_code": attributeField(httpStatus),
  "tiger.area": attributeField(telemetryArea),
  "tiger.step": attributeField(telemetryStep),
} satisfies FieldSpec;

const SENTRY_LOG_FIELDS = {
  "sentry.release": attributeField(releaseId),
  "sentry.environment": attributeField(sentryEnvironment),
  "sentry.sdk.name": attributeField(sdkName),
  "sentry.sdk.version": attributeField(sdkVersion),
  "sentry.trace.parent_span_id": attributeField(spanIdSchema),
} satisfies FieldSpec;

const LOG_EVENT_SCHEMAS = {
  job_failed: {
    kind: attributeField(operationalId),
    code: attributeField(failureCodeValue),
    final: attributeField(Schema.Boolean),
  },
  job_retry: {
    kind: attributeField(operationalId),
    delay_seconds: attributeField(delaySeconds),
  },
  queue_lookup_retry: {
    code: attributeField(failureCodeValue),
    delay_seconds: attributeField(delaySeconds),
  },
  background_run_failed: {
    kind: attributeField(Schema.Union([scheduledStep, operationalId])),
    code: attributeField(failureCodeValue),
    final: attributeField(Schema.Boolean),
  },
  background_run_completed: {
    jobs: attributeField(countSmall),
    failures: attributeField(countSmall),
    duration_ms: attributeField(durationMs),
  },
  background_run_transient: {
    failures: attributeField(countSmall),
    streak: attributeField(countSmall),
  },
  maintenance_failed: {
    operation: attributeField(operationalId),
    code: attributeField(failureCodeValue),
  },
  schedule_state_failed: {
    stage: attributeField(scheduleStage),
  },
  bot_run_done: {
    duration_ms: attributeField(durationMs),
    attempts: attributeField(countAttempts),
  },
  agent_run_finished: {
    outcome: attributeField(agentRunOutcome),
    limit: attributeField(agentRunLimit),
    duration_ms: attributeField(durationMs),
    rounds: attributeField(countSmall),
    tool_calls: attributeField(countToolCalls),
  },
  model_fallback_selected: {
    code: attributeField(failureCodeValue),
    duration_ms: attributeField(durationMs),
  },
  model_fallback_refused: {
    code: attributeField(failureCodeValue),
    duration_ms: attributeField(durationMs),
  },
  model_fallback_stream_failed: {
    code: attributeField(failureCodeValue),
    duration_ms: attributeField(durationMs),
  },
} satisfies Readonly<Record<string, FieldSpec>>;

const LOG_EVENT_REGISTRY = new Map<string, FieldSpec>(Object.entries(LOG_EVENT_SCHEMAS));

export type TelemetrySeverity = "fatal" | "error" | "warning" | "log" | "info" | "debug";

export type TelemetryLogSeverity = "trace" | "debug" | "info" | "warn" | "error" | "fatal";

export interface TelemetrySanitizedStackFrame {
  filename?: string;
  abs_path?: string;
  function?: string;
  lineno?: number;
  colno?: number;
  in_app?: boolean;
}

export interface TelemetryStackFrame extends TelemetrySanitizedStackFrame {
  vars?: unknown;
  context_line?: string;
  pre_context?: string[];
  post_context?: string[];
}

export interface TelemetryMechanism {
  type: string;
  handled?: boolean;
  data?: unknown;
}

export interface TelemetrySanitizedException {
  type: string;
  value: string;
  mechanism?: { type: string; handled: boolean };
  stacktrace?: { frames: TelemetrySanitizedStackFrame[] };
}

export interface TelemetryException {
  type?: string;
  value?: string;
  mechanism?: TelemetryMechanism;
  stacktrace?: { frames?: TelemetryStackFrame[] };
}

export interface TelemetryDebugImage {
  type: string;
  code_file?: string;
  debug_id?: string;
}

export interface TelemetrySourcemapImage {
  type: "sourcemap";
  code_file: string;
  debug_id: string;
}

export interface TelemetryTraceContext {
  trace_id?: string;
  span_id?: string;
  data?: unknown;
}

export type TelemetryTagValue = TelemetryValue | bigint | symbol | null | undefined;

export interface TelemetryErrorEvent {
  type: undefined;
  platform?: string;
  event_id?: string;
  timestamp?: number;
  level?: TelemetrySeverity;
  message?: string;
  release?: string;
  environment?: string;
  server_name?: string;
  request?: unknown;
  user?: unknown;
  extra?: unknown;
  breadcrumbs?: unknown;
  tags?: Readonly<Record<string, TelemetryTagValue>>;
  fingerprint?: string[];
  exception?: { values?: TelemetryException[] };
  contexts?: { trace?: TelemetryTraceContext; readonly device?: { readonly name?: string } };
  debug_meta?: { images?: TelemetryDebugImage[] };
}

export interface TelemetryBreadcrumb {
  type?: string;
  level?: TelemetrySeverity;
  category?: string;
  message?: string;
  data?: object;
  timestamp?: number;
}

export interface TelemetrySanitizedBreadcrumb {
  type?: string;
  level?: TelemetrySeverity;
  category?: string;
  message?: string;
  data?: Record<string, TelemetryValue>;
  timestamp?: number;
}

export interface TelemetrySanitizedErrorEvent {
  type: undefined;
  platform: "javascript";
  event_id?: string;
  timestamp?: number;
  level?: TelemetrySeverity;
  release?: string;
  environment?: string;
  tags: Record<string, TelemetryValue>;
  fingerprint?: string[];
  exception?: { values: TelemetrySanitizedException[] };
  contexts?: { trace: { trace_id: string; span_id: string } };
  request?: never;
  user?: never;
  breadcrumbs?: TelemetrySanitizedBreadcrumb[];
  debug_meta?: { images: TelemetrySourcemapImage[] };
}

export interface TelemetrySpan {
  trace_id: string;
  span_id: string;
  parent_span_id?: string;
  name: string;
  start_timestamp: number;
  end_timestamp?: number;
  status: "ok" | "error";
  is_segment: boolean;
  attributes: object;
}

export interface TelemetrySanitizedSpan extends TelemetrySpan {
  attributes: Record<string, TelemetryValue>;
}

export interface TelemetryLog {
  level: TelemetryLogSeverity;
  message: string;
  severityNumber?: number;
  attributes?: object;
}

export interface TelemetrySanitizedLog extends TelemetryLog {
  attributes: Record<string, TelemetryValue>;
}

export interface TelemetryEventHint {
  originalException?: unknown;
}

export interface TelemetryDsc {
  transaction?: string;
}

export interface TelemetryIntegrationClient {
  on(event: "createDsc", listener: (dsc: TelemetryDsc) => void): void;
}

export interface TelemetryIntegration {
  name: string;
  setup?: (client: TelemetryIntegrationClient) => void;
}

export interface TelemetryDataCollection {
  userInfo: boolean;
  cookies: boolean;
  httpHeaders: boolean;
  httpBodies: never[];
  urlQueryParams: boolean;
  graphQL: { document: boolean; variables: boolean };
  genAI: { inputs: boolean; outputs: boolean };
  mcp: { inputs: boolean; outputs: boolean };
  databaseQueryData: boolean;
  queues: boolean;
  stackFrameVariables: boolean;
  frameContextLines: number;
}

export interface TelemetryOptions {
  dsn?: string;
  environment?: string;
  release?: string;
  tracesSampleRate: number;
  traceLifecycle: "stream";
  tracePropagationTargets: string[];
  maxBreadcrumbs: number;
  beforeBreadcrumb: (breadcrumb: TelemetryBreadcrumb) => TelemetrySanitizedBreadcrumb | null;
  dataCollection: TelemetryDataCollection;
  beforeSend: (event: TelemetryErrorEvent, hint: TelemetryEventHint) => TelemetrySanitizedErrorEvent | null;
  beforeSendSpan: (span: TelemetrySpan) => TelemetrySanitizedSpan;
  beforeSendLog: (log: TelemetryLog) => TelemetrySanitizedLog | null;
  beforeSendMetric: () => null;
  ignoreSpans: { op: RegExp }[];
  integrations: <T>(defaults: T[]) => (T | TelemetryIntegration)[];
}

interface Kept {
  [key: string]: TelemetryValue;
}

function pickFields<S extends object>(source: S, ...specs: readonly FieldSpec[]): Kept {
  const kept: Kept = {};

  for (const spec of specs) {
    for (const [key, decode] of Object.entries(spec)) {
      const raw: unknown = Object.getOwnPropertyDescriptor(source, key)?.value;
      const value = decode(raw);

      if (Option.isSome(value)) kept[key] = value.value;
    }
  }

  return kept;
}

function scrubSafeAttributes<S extends object>(source: S): Kept {
  const kept: Kept = {};
  let count = 0;

  for (const key of Object.keys(source)) {
    if (count >= 20) break;

    const decodedKey = decodeSafeAttributeKey(key);

    if (Option.isNone(decodedKey)) continue;

    const raw: unknown = Object.getOwnPropertyDescriptor(source, key)?.value;
    const value = decodeSafeAttributeValue(raw);

    if (Option.isSome(value)) {
      kept[decodedKey.value] = value.value;
      count += 1;
    }
  }

  return kept;
}

function sanitizeBreadcrumbFields<S extends object>(breadcrumb: S): TelemetrySanitizedBreadcrumb | null {
  const category = decodeBreadcrumbCategory(Object.getOwnPropertyDescriptor(breadcrumb, "category")?.value);
  const level = decodeBreadcrumbLevel(Object.getOwnPropertyDescriptor(breadcrumb, "level")?.value);
  const type = decodeBreadcrumbType(Object.getOwnPropertyDescriptor(breadcrumb, "type")?.value);
  const timestamp = decodeBreadcrumbTimestamp(Object.getOwnPropertyDescriptor(breadcrumb, "timestamp")?.value);
  const message = decodeFailureCode(Object.getOwnPropertyDescriptor(breadcrumb, "message")?.value);
  const rawData = decodeRecord(Object.getOwnPropertyDescriptor(breadcrumb, "data")?.value);
  const data = Option.isSome(rawData) ? scrubSafeAttributes(rawData.value) : {};

  const hasData = Object.keys(data).length > 0;

  if (Option.isNone(message) && !hasData) return null;

  const kept: TelemetrySanitizedBreadcrumb = {};

  if (Option.isSome(type)) kept.type = type.value;

  if (Option.isSome(level)) kept.level = level.value;

  if (Option.isSome(category)) kept.category = category.value;

  if (Option.isSome(message)) kept.message = message.value;

  if (hasData) kept.data = data;

  if (Option.isSome(timestamp)) kept.timestamp = timestamp.value;

  return kept;
}

export function sanitizeBreadcrumb(breadcrumb: TelemetryBreadcrumb): TelemetrySanitizedBreadcrumb | null {
  return sanitizeBreadcrumbFields(breadcrumb);
}

function scrubFrame(frame: TelemetryStackFrame): TelemetrySanitizedStackFrame {
  const filename = decodeFile((frame.filename ?? frame.abs_path ?? "").split(/[\\/]/u).pop());
  const name = decodeSymbol(frame.function);
  const kept: TelemetrySanitizedStackFrame = {};

  if (Option.isSome(filename)) {
    kept.filename = filename.value;
    kept.abs_path = filename.value;
  }

  if (Option.isSome(name)) kept.function = name.value;

  if (frame.lineno !== undefined) kept.lineno = frame.lineno;

  if (frame.colno !== undefined) kept.colno = frame.colno;

  if (frame.in_app !== undefined) kept.in_app = frame.in_app;

  return kept;
}

function scrubException(exception: TelemetryException, failure: string | undefined): TelemetrySanitizedException {
  const type = decodeExceptionType(exception.type);
  const name = Option.isSome(type) ? type.value : "Error";
  const kept: TelemetrySanitizedException = { type: name, value: failure ?? name };
  const mechanism = decodeWord(exception.mechanism?.type);
  const frames = exception.stacktrace?.frames?.slice(-50).map(scrubFrame);

  if (Option.isSome(mechanism)) kept.mechanism = { type: mechanism.value, handled: exception.mechanism?.handled ?? false };

  if (frames !== undefined) kept.stacktrace = { frames };

  return kept;
}

export function scrubEvent(event: TelemetryErrorEvent): TelemetrySanitizedErrorEvent {
  const kept: TelemetrySanitizedErrorEvent = { type: undefined, platform: "javascript", tags: pickFields(event.tags ?? {}, TAG_FIELDS) };
  const failure = decodeFailureCode(kept.tags?.["failure"]);
  const release = decodeReleaseId(event.release);
  const environment = decodeEnvironment(event.environment);

  const fingerprint = event.fingerprint?.slice(0, 6).flatMap(part => {
    const decoded = decodeFingerprintPart(part);

    return Option.isSome(decoded) ? [decoded.value] : [];
  });

  const failureText = Option.isSome(failure) ? failure.value : undefined;
  const values = event.exception?.values?.slice(0, 4).map(exception => scrubException(exception, failureText));
  const trace = event.contexts?.["trace"];
  const traceId = decodeTraceId(trace?.trace_id);
  const spanId = decodeSpanId(trace?.span_id);

  const images = event.debug_meta?.images?.flatMap(image => {
    if (image.type !== "sourcemap") return [];
    const basename = decodeFile(image.code_file?.split(/[\\/]/u).pop());
    const id = decodeUuid(image.debug_id);

    return Option.isSome(basename) && Option.isSome(id) ? [{ type: "sourcemap" as const, code_file: basename.value, debug_id: id.value }] : [];
  });

  const breadcrumbs = Array.isArray(event.breadcrumbs)
    ? event.breadcrumbs.slice(-20).flatMap(item => {
        const record = decodeRecord(item);

        if (Option.isNone(record)) return [];

        const sanitized = sanitizeBreadcrumbFields(record.value);

        return sanitized !== null ? [sanitized] : [];
      })
    : undefined;

  if (images?.length) kept.debug_meta = { images };

  if (breadcrumbs !== undefined && breadcrumbs.length > 0) kept.breadcrumbs = breadcrumbs;

  if (event.event_id !== undefined) kept.event_id = event.event_id;

  if (event.timestamp !== undefined) kept.timestamp = event.timestamp;

  if (event.level !== undefined) kept.level = event.level;

  if (Option.isSome(release)) kept.release = release.value;

  if (Option.isSome(environment)) kept.environment = environment.value;

  if (fingerprint !== undefined && fingerprint.length > 0) kept.fingerprint = fingerprint;

  if (values !== undefined) kept.exception = { values };

  if (Option.isSome(traceId) && Option.isSome(spanId)) kept.contexts = { trace: { trace_id: traceId.value, span_id: spanId.value } };

  return kept;
}

function scrubSpanName(opValue: string | undefined, name: string): string {
  if (opValue === "tiger.step") {
    const decoded = decodeWord(name);

    return Option.isSome(decoded) ? decoded.value : opValue;
  }

  if (opValue === "rpc") {
    const decoded = decodeRpcMethod(name);

    return Option.isSome(decoded) ? decoded.value : opValue;
  }

  return opValue ?? "span";
}

export function scrubSpan(span: TelemetrySpan): TelemetrySanitizedSpan {
  const attributes = pickFields(span.attributes, SPAN_FIELDS);
  const op = decodeWord(attributes["sentry.op"]);
  const opValue = Option.isSome(op) ? op.value : undefined;

  const kept: TelemetrySanitizedSpan = {
    trace_id: span.trace_id,
    span_id: span.span_id,
    name: scrubSpanName(opValue, span.name),
    start_timestamp: span.start_timestamp,
    status: span.status,
    is_segment: span.is_segment,
    attributes,
  };

  if (span.parent_span_id !== undefined) kept.parent_span_id = span.parent_span_id;

  if (span.end_timestamp !== undefined) kept.end_timestamp = span.end_timestamp;

  return kept;
}

export function scrubLog(log: TelemetryLog): TelemetrySanitizedLog | null {
  const name = String(log.message);
  const schema = LOG_EVENT_REGISTRY.get(name);

  if (schema !== undefined) {
    const kept: TelemetrySanitizedLog = {
      level: log.level,
      message: name,
      attributes: pickFields(log.attributes ?? {}, SENTRY_LOG_FIELDS, schema),
    };

    if (log.severityNumber !== undefined) kept.severityNumber = log.severityNumber;

    return kept;
  }

  const structuredName = decodeOperationalId(name);

  if (Option.isNone(structuredName)) return null;

  const source = log.attributes ?? {};

  const kept: TelemetrySanitizedLog = {
    level: log.level,
    message: structuredName.value,
    attributes: { ...pickFields(source, SENTRY_LOG_FIELDS), ...scrubSafeAttributes(source) },
  };

  if (log.severityNumber !== undefined) kept.severityNumber = log.severityNumber;

  return kept;
}

export interface TelemetryEnv {
  readonly SENTRY_DSN?: string | undefined;
  readonly SENTRY_ENVIRONMENT?: string | undefined;
  readonly SENTRY_RELEASE?: string | undefined;
}

const NO_DATA = (): TelemetryDataCollection => ({
  userInfo: false,
  cookies: false,
  httpHeaders: false,
  httpBodies: [],
  urlQueryParams: false,
  graphQL: { document: false, variables: false },
  genAI: { inputs: false, outputs: false },
  mcp: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  stackFrameVariables: false,
  frameContextLines: 0,
});

export function telemetryOptions(env: TelemetryEnv): TelemetryOptions {
  const options: TelemetryOptions = {
    tracesSampleRate: env.SENTRY_ENVIRONMENT === "production" ? 0.1 : 1,
    traceLifecycle: "stream",
    tracePropagationTargets: [],
    maxBreadcrumbs: 20,
    beforeBreadcrumb: sanitizeBreadcrumb,
    dataCollection: NO_DATA(),
    beforeSend: (event, hint) => hint.originalException instanceof ReportedStepError ? null : scrubEvent(event),
    beforeSendSpan: scrubSpan,
    beforeSendLog: scrubLog,
    beforeSendMetric: () => null,
    ignoreSpans: [{ op: /^db/u }],
    integrations: defaults => [...defaults, { name: "TigerTraceHeader", setup: client => void client.on("createDsc", dsc => { delete dsc.transaction; }) }],
  };

  if (env.SENTRY_DSN) options.dsn = env.SENTRY_DSN;

  if (env.SENTRY_ENVIRONMENT !== undefined) options.environment = env.SENTRY_ENVIRONMENT;

  if (env.SENTRY_RELEASE !== undefined) options.release = env.SENTRY_RELEASE;

  return options;
}
