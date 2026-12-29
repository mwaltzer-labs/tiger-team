import * as Sse from "effect/encoding/Sse";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { BotRunLimitReached } from "./bot-run-limit.ts";
import { decodeStripPayload, stripClaudeCacheMarkers } from "./prompt-cache.ts";

type Json = Schema.Json;

export type FallbackInput = {
  messages: Json[];
  tools?: Json[];
  tool_choice?: Json;
  response_format?: Json;
  stream?: true;
  stream_options?: { include_usage: true };
  max_tokens: number;
  reasoning_effort: "low";
};

export interface FallbackAi {
  run(model: string, input: FallbackInput, options: {
    readonly gateway: { readonly id: string; readonly skipCache: true; readonly collectLog: false; readonly retries: { readonly maxAttempts: 1 }; readonly requestTimeoutMs: number; readonly metadata: { readonly feature: "model-fallback" } };
    readonly returnRawResponse: true;
    readonly signal: AbortSignal;
  }): Promise<object>;
}

export interface ModelFallback {
  readonly ai: FallbackAi;
  readonly modelId: string;
  readonly gatewayId: string;
  readonly initialTimeoutMs: number;
}

export type FallbackTelemetryEvent =
  | { readonly event: "model_fallback_selected"; readonly code: string; readonly duration_ms: number }
  | { readonly event: "model_fallback_refused"; readonly code: string; readonly duration_ms: number }
  | { readonly event: "model_fallback_stream_failed"; readonly code: string; readonly duration_ms: number };

export type FallbackTelemetry = (entry: FallbackTelemetryEvent) => void;

const MAX_DURATION_MS = 86_400_000;

function boundedMs(startedMs: number): number {
  return Math.min(MAX_DURATION_MS, Math.max(0, Math.round(performance.now() - startedMs)));
}

function emitFallback(report: FallbackTelemetry | undefined, entry: FallbackTelemetryEvent): void {
  try {
    report?.(entry);
  } catch {
  }
}

const FALLBACK_MAX_TOKENS: ReadonlyMap<string, number> = new Map([["@cf/thinkingmachines/inkling-2-small", 131_072]]);

const FALLBACK_STREAM_MS = 120_000;

const decodeTimeout = Schema.decodeUnknownSync(
  Schema.String.pipe(Schema.decodeTo(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1_000), Schema.isLessThanOrEqualTo(20_000)),
    SchemaTransformation.transform({ decode: Number, encode: String }),
  )),
);

export function modelFallback(env: { readonly AI: FallbackAi; readonly MODEL_FALLBACK_ID: string; readonly MODEL_FALLBACK_GATEWAY: string; readonly MODEL_FALLBACK_TIMEOUT_MS: string }): ModelFallback | undefined {
  if (!env.MODEL_FALLBACK_ID) return undefined;

  if (!FALLBACK_MAX_TOKENS.has(env.MODEL_FALLBACK_ID) || env.MODEL_FALLBACK_GATEWAY === "") throw new Error("The fallback model settings are not valid.");

  return { ai: env.AI, modelId: env.MODEL_FALLBACK_ID, gatewayId: env.MODEL_FALLBACK_GATEWAY, initialTimeoutMs: decodeTimeout(env.MODEL_FALLBACK_TIMEOUT_MS) };
}

const outage = (status: number): boolean => status === 408 || status === 429 || status >= 500;

const decodeChatRequest = Schema.decodeUnknownSync(Schema.Struct({
  messages: Schema.Array(Schema.Json),
  tools: Schema.optional(Schema.Array(Schema.Json)),
  tool_choice: Schema.optional(Schema.Json),
  response_format: Schema.optional(Schema.Json),
  stream: Schema.optional(Schema.Boolean),
  max_tokens: Schema.optional(Schema.Finite),
  max_completion_tokens: Schema.optional(Schema.Finite),
}));

const decodeMultipartMessage = Schema.decodeUnknownOption(Schema.StructWithRest(
  Schema.Struct({ content: Schema.Array(Schema.Json) }),
  [Schema.Record(Schema.String, Schema.Json)],
));

const isImagePart = Schema.is(Schema.Struct({ type: Schema.Literal("image_url") }));

function fallbackInput(fallback: ModelFallback, body: string): FallbackInput {
  const parsedBody: unknown = JSON.parse(body);
  const strippable = decodeStripPayload(parsedBody);
  const cleanedBody = Option.isSome(strippable) ? stripClaudeCacheMarkers(strippable.value) : parsedBody;
  const request = decodeChatRequest(cleanedBody);
  const limit = FALLBACK_MAX_TOKENS.get(fallback.modelId) ?? 0;

  const messages = request.messages.map(message => {
    const parsed = decodeMultipartMessage(message);

    if (Option.isNone(parsed)) return message;

    return { ...parsed.value, content: parsed.value.content.map(part => isImagePart(part) ? { type: "text", text: "(image not shown)" } : part) };
  });

  const input: FallbackInput = { messages, max_tokens: Math.min(request.max_tokens ?? request.max_completion_tokens ?? limit, limit), reasoning_effort: "low" };

  if (request.stream === true) {
    input.stream = true;
    input.stream_options = { include_usage: true };
  }

  if (request.tool_choice !== "none") {
    if (request.tools?.length) input.tools = [...request.tools];

    if (request.tool_choice !== undefined) input.tool_choice = request.tool_choice;
  }

  if (request.response_format !== undefined) input.response_format = request.response_format;

  return input;
}

async function until<T extends object>(start: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();

  const work = start();
  let stop: () => void = () => {};

  const stopped = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);

    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });

  try {
    return await Promise.race([work, stopped]);
  } catch (error) {
    void work.then(late => late instanceof Response ? late.body?.cancel().catch(() => undefined) : undefined, () => undefined);
    throw error;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

const MAX_EVENT_CHARS = 1_048_576;

const FIXED_FAILURE = "The fallback model route failed.";

const FIXED_ERROR_EVENT = `data: ${JSON.stringify({ error: { message: FIXED_FAILURE } })}\n\n`;

const decodeErrorData = Schema.decodeUnknownOption(Schema.Struct({ error: Schema.Json }));

function isErrorEvent(event: Sse.Event): boolean {
  if (event.event.trim() === "error") return true;

  try {
    const parsed = decodeErrorData(JSON.parse(event.data));

    return Option.isSome(parsed) && parsed.value.error !== null;
  } catch {
    return false;
  }
}

function encodeStreamEvent(event: Sse.AnyEvent) {
  if (!Sse.Retry.is(event)) {
    if (event.data.length > MAX_EVENT_CHARS) return { ok: false as const, failureCode: "stream_oversize" as const };

    if (isErrorEvent(event)) return { ok: false as const, failureCode: "stream_error" as const };
  }

  return { ok: true as const, text: Sse.encoder.write(event) };
}

function createFrameSizeGuard(limit: number) {
  let isFirstChar = true;
  let discardLf = false;
  let hasFrameLine = false;
  let frameChars = 0;
  let lineChars = 0;
  let pending = "";

  return (chunk: string) => {
    let completed = "";
    let pendingStart = 0;

    for (let index = 0; index < chunk.length; index++) {
      const code = chunk.charCodeAt(index);

      if (isFirstChar) {
        isFirstChar = false;

        if (code === 0xfeff) {
          pendingStart = index + 1;
          continue;
        }
      }

      if (discardLf) {
        discardLf = false;

        if (code === 10) {
          if (!hasFrameLine && lineChars === 0) {
            completed += chunk.slice(pendingStart, index + 1);
            pendingStart = index + 1;
          }

          continue;
        }
      }

      if (code === 13 || code === 10) {
        if (code === 13) discardLf = true;

        if (lineChars === 0) {
          completed += pending + chunk.slice(pendingStart, index + 1);
          pending = "";
          pendingStart = index + 1;
          hasFrameLine = false;
          frameChars = 0;
        } else {
          frameChars += (hasFrameLine ? 1 : 0) + lineChars;
          hasFrameLine = true;
          lineChars = 0;
        }

        continue;
      }

      lineChars += 1;

      if (frameChars + (hasFrameLine ? 1 : 0) + lineChars > limit) {
        pending = "";

        return { oversize: true as const, feedText: completed };
      }
    }

    pending += chunk.slice(pendingStart);

    return { oversize: false as const, feedText: completed };
  };
}

export async function awaitInitialResponse(
  start: (signal: AbortSignal) => Promise<Response>,
  caller: AbortSignal,
  timeoutMs: number,
): Promise<{ readonly response: Response; readonly timedOut: false } | { readonly response: undefined; readonly timedOut: boolean }> {
  const slow = new AbortController();
  const timer = setTimeout(() => slow.abort(new Error("The private model route did not answer in time.")), timeoutMs);
  const signal = AbortSignal.any([caller, slow.signal]);

  try {
    return { response: await until(() => start(signal), signal), timedOut: false };
  } catch {
    caller.throwIfAborted();

    return { response: undefined, timedOut: slow.signal.aborted };
  } finally {
    clearTimeout(timer);
  }
}

function guardStream(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  caller: AbortSignal,
  model: string,
  onTelemetry: FallbackTelemetry | undefined,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const startedMs = performance.now();
  const checkFrameSize = createFrameSizeGuard(MAX_EVENT_CHARS);
  let out = "";
  let failureCode: string | undefined;
  let finished = false;
  let onAbort: () => void = () => {};

  const parser = Sse.makeParser(event => {
    if (failureCode !== undefined) return;
    const encoded = encodeStreamEvent(event);

    if (!encoded.ok) {
      failureCode = encoded.failureCode;
      parser.reset();

      return;
    }

    out += encoded.text;
  }, { maxEventSize: MAX_EVENT_CHARS, dispatchEmptyNamedEvents: true });

  const finish = (controller: ReadableStreamDefaultController<Uint8Array>, how: "end" | "fixed" | "caller", code?: string) => {
    if (finished) return;
    finished = true;
    signal.removeEventListener("abort", onAbort);
    void reader.cancel().catch(() => undefined);

    if (how === "caller") {
      controller.error(caller.reason);

      return;
    }

    if (how === "fixed") {
      console.warn(JSON.stringify({ event: "model_fallback_stream_error", model }));
      emitFallback(onTelemetry, { event: "model_fallback_stream_failed", code: code ?? "stream_error", duration_ms: boundedMs(startedMs) });
      controller.enqueue(encoder.encode(FIXED_ERROR_EVENT));
    }

    controller.close();
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      onAbort = () => finish(controller, caller.aborted ? "caller" : "fixed", "stream_timeout");

      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    },
    async pull(controller) {
      try {
        while (!finished) {
          const { done, value } = await reader.read();

          if (finished) return;

          out = "";
          failureCode = undefined;

          const chunk = done ? `${decoder.decode()}\n\n` : decoder.decode(value, { stream: true });
          const checked = checkFrameSize(chunk);
          const parseError = checked.feedText === "" ? undefined : parser.feed(checked.feedText);

          if (failureCode === undefined && (checked.oversize || parseError !== undefined)) {
            failureCode = "stream_oversize";
            parser.reset();
          }

          if (out !== "") controller.enqueue(encoder.encode(out));

          if (failureCode !== undefined || done) {
            finish(controller, failureCode !== undefined ? "fixed" : "end", failureCode);

            return;
          }

          if (out !== "") return;
        }
      } catch {
        finish(controller, caller.aborted ? "caller" : "fixed", "stream_read_error");
      }
    },
    cancel(reason) {
      finished = true;
      signal.removeEventListener("abort", onAbort);

      return reader.cancel(reason);
    },
  });
}

async function askFallback(
  fallback: ModelFallback,
  body: string,
  caller: AbortSignal,
  limitMs: number,
  onTelemetry: FallbackTelemetry | undefined,
): Promise<Response> {
  const signal = AbortSignal.any([caller, AbortSignal.timeout(limitMs)]);
  const startedMs = performance.now();

  try {
    const input = fallbackInput(fallback, body);

    const response = await until(async () => fallback.ai.run(fallback.modelId, input, {
      gateway: { id: fallback.gatewayId, skipCache: true, collectLog: false, retries: { maxAttempts: 1 }, requestTimeoutMs: limitMs, metadata: { feature: "model-fallback" } },
      returnRawResponse: true,
      signal,
    }), signal);

    if (response instanceof Response && response.ok) {
      return input.stream === true && response.body ? new Response(guardStream(response.body, signal, caller, fallback.modelId, onTelemetry), { status: response.status, headers: response.headers }) : response;
    }

    if (response instanceof Response) {
      await response.body?.cancel().catch(() => undefined);
      console.warn(JSON.stringify({ event: "model_fallback_refused", status: response.status, model: fallback.modelId }));
      emitFallback(onTelemetry, { event: "model_fallback_refused", code: `http_${response.status}`, duration_ms: boundedMs(startedMs) });
    } else {
      emitFallback(onTelemetry, { event: "model_fallback_refused", code: "invalid_response", duration_ms: boundedMs(startedMs) });
    }
  } catch {
    caller.throwIfAborted();
    emitFallback(onTelemetry, { event: "model_fallback_refused", code: signal.aborted ? "timeout" : "fallback_error", duration_ms: boundedMs(startedMs) });
  }

  throw new Error(FIXED_FAILURE);
}

export async function routeChat(
  route: {
    readonly gateway: Pick<Fetcher, "fetch">;
    readonly fallback?: ModelFallback | undefined;
    readonly deadline?: number | undefined;
    readonly deadlineMonotonic?: number | undefined;
    readonly onFallback?: (() => Promise<void>) | undefined;
    readonly onTelemetry?: FallbackTelemetry | undefined;
  },
  request: Request,
): Promise<Response> {
  const { gateway, fallback, deadline, deadlineMonotonic: explicitMonotonic } = route;

  if (!fallback) return gateway.fetch(request);

  request.signal.throwIfAborted();

  const deadlineMonotonic = explicitMonotonic !== undefined
    ? explicitMonotonic
    : deadline === undefined
      ? Infinity
      : performance.now() + (deadline - Date.now());

  const remaining = () => deadlineMonotonic === Infinity ? Infinity : deadlineMonotonic - performance.now();

  if (remaining() <= 0) throw new BotRunLimitReached({ reason: "time" });
  const body = await request.text();
  const initialRemaining = remaining();

  if (initialRemaining <= 0) throw new BotRunLimitReached({ reason: "time" });
  const primaryStartedMs = performance.now();

  const attempt = await awaitInitialResponse(
    signal => gateway.fetch(new Request(request.url, { method: request.method, headers: request.headers, body, signal })),
    request.signal,
    Math.min(fallback.initialTimeoutMs, initialRemaining),
  );

  let reason: string;
  let code: string;

  if (attempt.response !== undefined) {
    if (!outage(attempt.response.status)) return attempt.response;

    await attempt.response.body?.cancel().catch(() => undefined);
    reason = `http-${attempt.response.status}`;
    code = `http_${attempt.response.status}`;
  } else {
    reason = attempt.timedOut ? "timeout" : "network";
    code = reason;
  }

  const limitMs = Math.min(FALLBACK_STREAM_MS, remaining());

  request.signal.throwIfAborted();

  if (limitMs <= 0) throw new BotRunLimitReached({ reason: "time" });
  console.warn(JSON.stringify({ event: "model_fallback", reason, model: fallback.modelId }));
  emitFallback(route.onTelemetry, { event: "model_fallback_selected", code, duration_ms: boundedMs(primaryStartedMs) });

  const response = await askFallback(fallback, body, request.signal, Math.ceil(limitMs), route.onTelemetry);
  await route.onFallback?.();

  return response;
}
