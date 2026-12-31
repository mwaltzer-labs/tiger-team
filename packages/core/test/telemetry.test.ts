import assert from "node:assert/strict";
import { test } from "node:test";
import { ReportedStepError, createTelemetry, noopTelemetry, sanitizeBreadcrumb, scrubEvent, scrubLog, scrubSpan, telemetryOptions } from "../src/telemetry.ts";

type Event = Parameters<typeof scrubEvent>[0];

type Span = Parameters<typeof scrubSpan>[0];

type Log = Parameters<typeof scrubLog>[0];

const SECRETS = ["SECRET-MESSAGE", "123456789012345678", "private.example", "Ragnaros", "member@example.com", "token=abc"];

function noSecrets(value: Event | Span | Log): void {
  for (const secret of SECRETS) assert.equal(JSON.stringify(value).includes(secret), false, secret);
}

const rawEvent: Event = {
  type: undefined,
  event_id: "0123456789abcdef0123456789abcdef",
  timestamp: 1,
  level: "error",
  message: "SECRET-MESSAGE for 123456789012345678",
  release: "abc123",
  environment: "production",
  server_name: "private.example",
  request: { url: "https://private.example/a?token=abc", headers: { cookie: "SECRET-MESSAGE" }, data: "Ragnaros" },
  user: { email: "member@example.com", ip_address: "10.0.0.1" },
  extra: { prompt: "SECRET-MESSAGE" },
  breadcrumbs: [{ message: "fetch https://private.example/a" }],
  contexts: { trace: { trace_id: "0123456789abcdef0123456789abcdef", span_id: "0123456789abcdef", data: { url: "private.example" } }, device: { name: "Ragnaros" } },
  tags: { area: "scheduled", step: "live pulls", failure: "database:locked", member: "Ragnaros", url: "https://private.example" },
  fingerprint: ["scheduled", "live pulls", "https://private.example/x"],
  exception: {
    values: [{
      type: "DiscordHttpError",
      value: "Discord said SECRET-MESSAGE for 123456789012345678",
      mechanism: { type: "auto.faas.cloudflare.scheduled", handled: false, data: { url: "private.example" } },
      stacktrace: { frames: [{ filename: "/home/runner/work/tiger/src/index.ts", function: "runTailStep", lineno: 10, colno: 2, in_app: true, vars: { name: "Ragnaros" }, context_line: "const token = 'abc'", pre_context: ["SECRET-MESSAGE"] }] },
    }],
  },
};

test("an error keeps its class, stack, trace link and fixed tags, and loses every message and request field", () => {
  const event = scrubEvent(rawEvent);

  noSecrets(event);
  assert.deepEqual(event.tags, { area: "scheduled", step: "live pulls", failure: "database:locked" });
  assert.deepEqual(event.fingerprint, ["scheduled", "live pulls"]);
  assert.deepEqual(event.contexts, { trace: { trace_id: "0123456789abcdef0123456789abcdef", span_id: "0123456789abcdef" } });
  assert.equal(event.release, "abc123");
  assert.equal(event.environment, "production");
  assert.equal(event.request, undefined);
  assert.equal(event.user, undefined);
  assert.equal(event.breadcrumbs, undefined);
  const exception = event.exception?.values?.[0];
  assert.equal(exception?.type, "DiscordHttpError");
  assert.equal(exception?.value, "database:locked", "the message becomes the failure code");
  assert.deepEqual(exception?.stacktrace?.frames, [{ filename: "index.ts", abs_path: "index.ts", function: "runTailStep", lineno: 10, colno: 2, in_app: true }]);
});

test("only a cron summary for an already reported step is dropped", () => {
  const send = telemetryOptions({}).beforeSend;

  assert.ok(send);
  assert.equal(send(rawEvent, { originalException: new ReportedStepError("failed") }), null);
  assert.deepEqual(send(rawEvent, { originalException: new Error("failed") }), scrubEvent(rawEvent));
});

test("both Worker release IDs survive filtering even when they start with digits", () => {
  for (const release of ["0".repeat(64), "1".repeat(40) + "-abcdef012345", "20261213T120000Z-0123456789ab"]) {
    assert.equal(scrubEvent({ ...rawEvent, release }).release, release);
  }

  assert.equal(scrubEvent({ ...rawEvent, release: "123456789012345678" }).release, undefined);
});

test("an error class that is not a plain name becomes Error", () => {
  const event = scrubEvent({ ...rawEvent, tags: {}, exception: { values: [{ type: "Failed for 123456789012345678", value: "x" }] } });

  assert.equal(event.exception?.values?.[0]?.type, "Error");
});

test("private values in release, parent span id, RPC span name, and exception type or value are rejected", () => {
  const spanWithSecretRelease = scrubSpan({
    ...rawSpan,
    attributes: { "sentry.op": "http.client", "sentry.release": "SECRET-PROMPT" },
  });

  assert.equal(spanWithSecretRelease.attributes["sentry.release"], undefined);

  const eventWithSecretRelease = scrubEvent({ ...rawEvent, release: "SECRET-PROMPT" });

  assert.equal(eventWithSecretRelease.release, undefined);

  const logWithBadMetadata = scrubLog({
    level: "info",
    message: "background_run_completed",
    attributes: {
      jobs: 1,
      failures: 0,
      duration_ms: 10,
      "sentry.release": "SECRET-PROMPT",
      "sentry.trace.parent_span_id": "123456789012345678",
    },
  });

  assert.deepEqual(logWithBadMetadata?.attributes, { jobs: 1, failures: 0, duration_ms: 10 });

  const logWithValidParentSpan = scrubLog({
    level: "info",
    message: "background_run_completed",
    attributes: {
      jobs: 1,
      failures: 0,
      duration_ms: 10,
      "sentry.trace.parent_span_id": "0123456789abcdef",
    },
  });

  assert.deepEqual(logWithValidParentSpan?.attributes, {
    jobs: 1,
    failures: 0,
    duration_ms: 10,
    "sentry.trace.parent_span_id": "0123456789abcdef",
  });

  const rpcSpanWithMemberName = scrubSpan({
    ...rawSpan,
    name: "Ragnaros",
    attributes: { "sentry.op": "rpc" },
  });

  assert.equal(rpcSpanWithMemberName.name, "rpc");

  const eventWithBindingException = scrubEvent({
    ...rawEvent,
    tags: {},
    exception: { values: [{ type: "MODEL_GATEWAY", value: "MODEL_GATEWAY" }] },
  });

  assert.equal(eventWithBindingException.exception?.values?.[0]?.type, "Error");
  assert.equal(eventWithBindingException.exception?.values?.[0]?.value, "Error");
  assert.equal(JSON.stringify(eventWithBindingException).includes("MODEL_GATEWAY"), false);
});

const rawSpan: Span = {
  trace_id: "0123456789abcdef0123456789abcdef",
  span_id: "0123456789abcdef",
  parent_span_id: "fedcba9876543210",
  name: "GET https://private.example/channels/123456789012345678/messages",
  start_timestamp: 1,
  end_timestamp: 2,
  status: "error",
  is_segment: false,
  attributes: {
    "sentry.op": "http.client",
    "sentry.release": "abc123",
    "http.response.status_code": 429,
    "http.url": "https://private.example/channels/123456789012345678",
    "http.query": "token=abc",
    "db.query.text": "select * from members where name = 'Ragnaros'",
    "tiger.step": { value: "live pulls", type: "string" },
  },
};

test("a span keeps its timing, status and fixed attributes, and is named by its operation", () => {
  const span = scrubSpan(rawSpan);

  noSecrets(span);
  assert.equal(span.name, "http.client");
  assert.equal(span.status, "error");
  assert.equal(span.start_timestamp, 1);
  assert.equal(span.end_timestamp, 2);
  assert.equal(span.parent_span_id, "fedcba9876543210");
  assert.deepEqual(span.attributes, { "sentry.op": "http.client", "sentry.release": "abc123", "http.response.status_code": 429, "tiger.step": "live pulls" });
});

test("a step of this code and an RPC method keep their own names, and a name with an ID does not", () => {
  assert.equal(scrubSpan({ ...rawSpan, name: "scheduled live pulls", attributes: { "sentry.op": "tiger.step" } }).name, "scheduled live pulls");
  assert.equal(scrubSpan({ ...rawSpan, name: "pollBot", attributes: { "sentry.op": "rpc" } }).name, "pollBot");
  assert.equal(scrubSpan({ ...rawSpan, name: "scheduled 123456789012345678", attributes: { "sentry.op": "tiger.step" } }).name, "tiger.step");
  assert.equal(scrubSpan({ ...rawSpan, attributes: {} }).name, "span");
});

const rawLog: Log = {
  level: "info",
  message: "background_run_completed",
  severityNumber: 9,
  attributes: { jobs: 3, failures: 0, duration_ms: 1200, final: false, kind: "bot_request_run", code: "database:locked", user: "member@example.com", member: "Ragnaros", url: "https://private.example", prompt: "SECRET-MESSAGE", "sentry.release": "abc123", "sentry.environment": "production" },
};

test("a log keeps only a registered event name and its own schema attributes, dropping cross-event and secret fields", () => {
  const log = scrubLog(rawLog);

  assert.ok(log);
  noSecrets(log);
  assert.equal(log.message, "background_run_completed");
  assert.deepEqual(log.attributes, { jobs: 3, failures: 0, duration_ms: 1200, "sentry.release": "abc123", "sentry.environment": "production" });
});

test("unknown single words, prototype keys, bindings, and prose are dropped from logs while new structured operational events pass", () => {
  for (const name of ["Could not post for Ragnaros", "Ragnaros", "Builder", "ragnaros", "hello", "toString", "constructor", "MODEL_GATEWAY", "SECRET-PROMPT", "123456789012345678"]) {
    assert.equal(scrubLog({ ...rawLog, message: name }), null, name);
  }

  const customSnake = scrubLog({
    level: "info",
    message: "roster_sync_completed",
    attributes: {
      count: 12,
      ok: true,
      code: "sync_ok",
      "sentry.release": "abc123",
      member: "Ragnaros",
      ragnaros: "sync_ok",
      attempt_123456789012345678: 1,
      reason: "private.example",
      url: "https://private.example/roster",
      prompt: "SECRET-PROMPT",
      email: "member@example.com",
      token: "token=abc",
      snowflake_id: "123456789012345678",
      binding: "MODEL_GATEWAY",
      bad_label: "Ragnaros",
    },
  });

  assert.ok(customSnake);
  noSecrets(customSnake);
  assert.equal(customSnake.message, "roster_sync_completed");
  assert.deepEqual(customSnake.attributes, {
    "sentry.release": "abc123",
    count: 12,
    ok: true,
    code: "sync_ok",
  });

  const customDotted = scrubLog({
    level: "warn",
    message: "agent.codemode_unavailable",
    attributes: { stage: "tool_dispatch", duration_ms: 42, retries: 2 },
  });

  assert.ok(customDotted);
  assert.equal(customDotted.message, "agent.codemode_unavailable");
  assert.deepEqual(customDotted.attributes, { stage: "tool_dispatch", duration_ms: 42, retries: 2 });
});

test("new standard Error class names and camelCase or snake_case RPC methods pass without static allowlist edits", () => {
  const customErrorEvent = scrubEvent({
    ...rawEvent,
    tags: { area: "queue", step: "roster_sync_job", failure: "queue_publish_timeout" },
    exception: { values: [{ type: "QueuePublishError", value: "SECRET-PROMPT" }] },
  });

  noSecrets(customErrorEvent);
  assert.deepEqual(customErrorEvent.tags, { area: "queue", step: "roster_sync_job", failure: "queue_publish_timeout" });
  assert.equal(customErrorEvent.exception?.values?.[0]?.type, "QueuePublishError");
  assert.equal(customErrorEvent.exception?.values?.[0]?.value, "queue_publish_timeout");

  const domExceptionEvent = scrubEvent({
    ...rawEvent,
    tags: {},
    exception: { values: [{ type: "DOMException", value: "SECRET-MESSAGE" }] },
  });

  assert.equal(domExceptionEvent.exception?.values?.[0]?.type, "DOMException");
  assert.equal(domExceptionEvent.exception?.values?.[0]?.value, "DOMException");

  const idErrorEvent = scrubEvent({
    ...rawEvent,
    tags: {},
    exception: { values: [{ type: "Job123456789012345678Error", value: "Job123456789012345678Error" }] },
  });

  noSecrets(idErrorEvent);
  assert.equal(idErrorEvent.exception?.values?.[0]?.type, "Error");
  assert.equal(idErrorEvent.exception?.values?.[0]?.value, "Error");

  assert.equal(scrubSpan({ ...rawSpan, name: "syncRosterBatch", attributes: { "sentry.op": "rpc" } }).name, "syncRosterBatch");
  assert.equal(scrubSpan({ ...rawSpan, name: "sync_roster_batch", attributes: { "sentry.op": "rpc" } }).name, "sync_roster_batch");
  assert.equal(scrubSpan({ ...rawSpan, name: "MODEL_GATEWAY", attributes: { "sentry.op": "rpc" } }).name, "rpc");
  assert.equal(scrubSpan({ ...rawSpan, name: "Builder", attributes: { "sentry.op": "rpc" } }).name, "rpc");
});

test("sanitized operational breadcrumbs pass through while secrets, member names, snowflakes, URLs, and prose are stripped", () => {
  const sanitized = sanitizeBreadcrumb({
    category: "tiger.event",
    level: "info",
    type: "default",
    timestamp: 1_700_000_000,
    message: "queue_retry_scheduled",
    data: {
      code: "database:locked",
      delay_seconds: 30,
      final: false,
      member: "Ragnaros",
      url: "https://private.example/channels/123456789012345678",
      headers: { authorization: "Bearer token=abc" },
      body: "SECRET-PROMPT",
      sql_params: ["Ragnaros"],
      email: "member@example.com",
      mention: "<@123456789012345678>",
      id_num: 900_000_000,
      id_str: "123456789012345678",
      binding: "MODEL_GATEWAY",
      prose: "hello world from Ragnaros",
      single_word: "Ragnaros",
      ragnaros: "http_503",
      attempt_123456789012345678: 1,
      reason: "private.example",
    },
  });

  assert.deepEqual(sanitized, {
    type: "default",
    level: "info",
    category: "tiger.event",
    message: "queue_retry_scheduled",
    data: { code: "database:locked", delay_seconds: 30, final: false },
    timestamp: 1_700_000_000,
  });

  for (const dropped of [
    { message: "fetch https://private.example/a" },
    { message: "private.example" },
    { message: "Ragnaros" },
    { message: "SECRET-PROMPT" },
    { message: "MODEL_GATEWAY" },
    { message: "123456789012345678" },
    { message: "member@example.com" },
    { message: "token=abc" },
    { message: "<@123456789012345678>" },
    { category: "http", data: { url: "https://private.example/a", authorization: "token=abc" } },
  ]) {
    assert.equal(sanitizeBreadcrumb(dropped), null, JSON.stringify(dropped));
  }

  const eventWithBreadcrumbs = scrubEvent({
    ...rawEvent,
    breadcrumbs: [
      { message: "fetch https://private.example/a" },
      {
        category: "tiger.event",
        level: "warning",
        type: "default",
        timestamp: 1_700_000_001,
        message: "model_fallback_selected",
        data: { code: "http_503", duration_ms: 180, prompt: "SECRET-PROMPT", member: "Ragnaros" },
      },
    ],
  });

  noSecrets(eventWithBreadcrumbs);
  assert.deepEqual(eventWithBreadcrumbs.breadcrumbs, [
    {
      type: "default",
      level: "warning",
      category: "tiger.event",
      message: "model_fallback_selected",
      data: { code: "http_503", duration_ms: 180 },
      timestamp: 1_700_000_001,
    },
  ]);
});

test("synthetic secrets and benign single words injected into allowed log keys, tags, and fingerprints are dropped", () => {
  const injected = [
    "Ragnaros",
    "Arthas",
    "token=abc",
    "SECRET-PROMPT",
    "SECRET-REPLY",
    "https://private.example/x",
    "123456789012345678",
    "MODEL_GATEWAY",
    "@cf/thinkingmachines/inkling-2-small",
    "default",
    "ok",
  ];

  for (const bad of injected) {
    const jobFailed = scrubLog({ level: "info", message: "job_failed", attributes: { kind: bad, code: bad, final: true } });
    assert.deepEqual(jobFailed?.attributes, { final: true }, `job_failed:${bad}`);

    const maint = scrubLog({ level: "info", message: "maintenance_failed", attributes: { operation: bad, code: bad } });
    assert.deepEqual(maint?.attributes, {}, `maintenance_failed:${bad}`);

    const sched = scrubLog({ level: "info", message: "schedule_state_failed", attributes: { stage: bad } });
    assert.deepEqual(sched?.attributes, {}, `schedule_state_failed:${bad}`);

    const runFinished = scrubLog({ level: "info", message: "agent_run_finished", attributes: { outcome: bad, limit: bad, duration_ms: 50, rounds: 1, tool_calls: 2 } });
    assert.deepEqual(runFinished?.attributes, { duration_ms: 50, rounds: 1, tool_calls: 2 }, `agent_run_finished:${bad}`);

    const fallbackSel = scrubLog({ level: "info", message: "model_fallback_selected", attributes: { code: bad, duration_ms: 100 } });
    assert.deepEqual(fallbackSel?.attributes, { duration_ms: 100 }, `model_fallback_selected:${bad}`);

    const fallbackRef = scrubLog({ level: "info", message: "model_fallback_refused", attributes: { code: bad, duration_ms: 100 } });
    assert.deepEqual(fallbackRef?.attributes, { duration_ms: 100 }, `model_fallback_refused:${bad}`);

    const fallbackStream = scrubLog({ level: "info", message: "model_fallback_stream_failed", attributes: { code: bad, duration_ms: 100 } });
    assert.deepEqual(fallbackStream?.attributes, { duration_ms: 100 }, `model_fallback_stream_failed:${bad}`);

    const event = scrubEvent({
      ...rawEvent,
      environment: bad,
      tags: { area: bad, step: bad, failure: bad, member: bad },
      fingerprint: ["scheduled", bad, "live pulls"],
    });

    assert.deepEqual(event.tags, {}, `tags:${bad}`);
    assert.deepEqual(event.fingerprint, ["scheduled", "live pulls"], `fingerprint:${bad}`);
    assert.equal(event.environment, undefined, `environment:${bad}`);
    assert.equal(event.exception?.values?.[0]?.value, "DiscordHttpError", `exception:${bad}`);
  }
});

test("integer fields in logs are bounded and reject negatives, floats, and out-of-range values", () => {
  assert.deepEqual(
    scrubLog({ level: "info", message: "background_run_completed", attributes: { jobs: -1, failures: 1.5, duration_ms: 99_999_999 } })?.attributes,
    {},
  );
  assert.deepEqual(
    scrubLog({ level: "info", message: "queue_lookup_retry", attributes: { code: "database:locked", delay_seconds: 999_999 } })?.attributes,
    { code: "database:locked" },
  );
  assert.deepEqual(
    scrubLog({ level: "info", message: "background_run_transient", attributes: { failures: 2, streak: 1 } })?.attributes,
    { failures: 2, streak: 1 },
  );
  assert.deepEqual(
    scrubLog({ level: "info", message: "bot_run_done", attributes: { duration_ms: 500, attempts: 2 } })?.attributes,
    { duration_ms: 500, attempts: 2 },
  );
  assert.deepEqual(
    scrubLog({ level: "info", message: "bot_run_done", attributes: { duration_ms: Number.NaN, attempts: 101 } })?.attributes,
    {},
  );
});

test("every registered telemetry event accepts its allowlisted attributes and wrapped Sentry attribute objects", () => {
  const cases: readonly { readonly message: string; readonly attributes: Record<string, string | number | boolean | { readonly value: string | number | boolean }>; readonly expected: Record<string, string | number | boolean> }[] = [
    { message: "job_failed", attributes: { kind: { value: "raid_reminder" }, code: "discord_http_403", final: true }, expected: { kind: "raid_reminder", code: "discord_http_403", final: true } },
    { message: "job_retry", attributes: { kind: "discord_admin_apply", delay_seconds: 120 }, expected: { kind: "discord_admin_apply", delay_seconds: 120 } },
    { message: "queue_lookup_retry", attributes: { code: "database:internal", delay_seconds: 30 }, expected: { code: "database:internal", delay_seconds: 30 } },
    { message: "background_run_failed", attributes: { kind: "live pulls", code: "patchbot_fetch:feed_http_503", final: false }, expected: { kind: "live pulls", code: "patchbot_fetch:feed_http_503", final: false } },
    { message: "background_run_completed", attributes: { jobs: 5, failures: 1, duration_ms: 420 }, expected: { jobs: 5, failures: 1, duration_ms: 420 } },
    { message: "background_run_transient", attributes: { failures: 1, streak: 2 }, expected: { failures: 1, streak: 2 } },
    { message: "maintenance_failed", attributes: { operation: "founding_ranks", code: "database:locked" }, expected: { operation: "founding_ranks", code: "database:locked" } },
    { message: "maintenance_failed", attributes: { operation: "bot_log", code: "unknown" }, expected: { operation: "bot_log", code: "unknown" } },
    { message: "schedule_state_failed", attributes: { stage: "read" }, expected: { stage: "read" } },
    { message: "schedule_state_failed", attributes: { stage: "write" }, expected: { stage: "write" } },
    { message: "bot_run_done", attributes: { duration_ms: 2500, attempts: 1 }, expected: { duration_ms: 2500, attempts: 1 } },
    { message: "agent_run_finished", attributes: { outcome: "budget", limit: "time", duration_ms: 12000, rounds: 3, tool_calls: 4 }, expected: { outcome: "budget", limit: "time", duration_ms: 12000, rounds: 3, tool_calls: 4 } },
    { message: "agent_run_finished", attributes: { outcome: "reply", duration_ms: 12000, rounds: 3, tool_calls: 10_001 }, expected: { outcome: "reply", duration_ms: 12000, rounds: 3, tool_calls: 10_001 } },
    { message: "agent_run_finished", attributes: { outcome: "reply", duration_ms: 12000, rounds: 3, tool_calls: -1 }, expected: { outcome: "reply", duration_ms: 12000, rounds: 3 } },
    { message: "model_fallback_selected", attributes: { code: "http_503", duration_ms: 180 }, expected: { code: "http_503", duration_ms: 180 } },
    { message: "model_fallback_refused", attributes: { code: "http_429", duration_ms: 90 }, expected: { code: "http_429", duration_ms: 90 } },
    { message: "model_fallback_stream_failed", attributes: { code: "stream_oversize", duration_ms: 410 }, expected: { code: "stream_oversize", duration_ms: 410 } },
  ];

  for (const item of cases) {
    const scrubbed = scrubLog({ level: "info", message: item.message, attributes: item.attributes });
    assert.ok(scrubbed, item.message);
    assert.deepEqual(scrubbed.attributes, item.expected, item.message);
  }
});

test("Sentry sends nothing without a DSN, and traces are all kept locally and one in ten in production", () => {
  assert.equal(telemetryOptions({}).dsn, undefined);
  assert.equal(telemetryOptions({ SENTRY_DSN: "" }).dsn, undefined);
  assert.equal(telemetryOptions({ SENTRY_DSN: "https://key@sentry.test/1" }).dsn, "https://key@sentry.test/1");
  assert.equal(telemetryOptions({ SENTRY_ENVIRONMENT: "local" }).tracesSampleRate, 1);
  assert.equal(telemetryOptions({ SENTRY_ENVIRONMENT: "test" }).tracesSampleRate, 1);
  assert.equal(telemetryOptions({ SENTRY_ENVIRONMENT: "production" }).tracesSampleRate, 0.1);
  assert.equal(telemetryOptions({ SENTRY_ENVIRONMENT: "production", SENTRY_RELEASE: "abc123" }).release, "abc123");
  assert.equal(telemetryOptions({}).maxBreadcrumbs, 20);
  assert.deepEqual(telemetryOptions({}).tracePropagationTargets, []);
  assert.equal(telemetryOptions({}).beforeBreadcrumb({ message: "x" }), null);
  assert.deepEqual(
    telemetryOptions({}).beforeBreadcrumb({ category: "tiger.event", level: "info", type: "default", message: "queue_retry", data: { delay_seconds: 15, member: "Ragnaros" } }),
    { category: "tiger.event", level: "info", type: "default", message: "queue_retry", data: { delay_seconds: 15 } },
  );
});

test("telemetry options cover every Sentry data collection category", () => {
  const exhaustive: import("@sentry/cloudflare").ExhaustiveDataCollection = telemetryOptions({}).dataCollection;

  void exhaustive;
});

test("telemetry never changes the work: a step runs without a sink, and a sink that throws is ignored", async () => {
  assert.equal(await noopTelemetry.step("scheduled", "live pulls", async () => 7), 7);

  const failing = createTelemetry({
    failure() { throw new Error("sink failed"); },
    event() { throw new Error("sink failed"); },
    step() { throw new Error("sink failed"); },
  });

  failing.failure("queue", "bot-run", "unknown");
  failing.event("job_failed", { kind: "bot-run" });
  assert.equal(await failing.step("queue", "bot-run", async () => 1), 1);
});
