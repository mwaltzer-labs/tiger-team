import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { OPENCODE_GO_MODELS } from "@earendil-works/pi-ai/providers/opencode-go.models";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { OUTPUT_TOKENS } from "@tiger/core/text-model";
import { BotRunLimitReached } from "./bot-run-limit.ts";
import { awaitInitialResponse, routeChat } from "./model-fallback.ts";
import { claudeCachePayload, claudeCacheRequest, createPromptCacheWarning, decodeChatPayload, decodeStripPayload, stripClaudeCacheMarkers } from "./prompt-cache.ts";
import type { FallbackTelemetry, ModelFallback } from "./model-fallback.ts";
import type { AssistantMessage, FetchFunction, Model, StreamFunction, StreamOptions } from "@earendil-works/pi-ai";

const decodeModelBody = Schema.decodeUnknownSync(looseStruct({ model: Schema.String }));

const modelRequestPayloadSchema = looseStruct({
  max_tokens: Schema.optional(Schema.Finite),
  tool_choice: Schema.optional(Schema.Unknown),
  tools: Schema.optional(Schema.Array(Schema.Unknown)),
  messages: Schema.optional(Schema.Array(Schema.Unknown)),
  response_format: Schema.optional(Schema.Unknown),
});

export type ModelRequestPayload = typeof modelRequestPayloadSchema.Type;

const decodeModelRequestPayload = Schema.decodeUnknownSync(modelRequestPayloadSchema);

export function forcesTools(modelId: string): boolean {
  return !/(?:^|\/)claude-/u.test(modelId);
}

interface GoModelsConfig {
  readonly gateway: Pick<Fetcher, "fetch">;
  readonly fallback?: ModelFallback | undefined;
  readonly modelId: string;
  readonly deadline?: () => Promise<number | undefined>;
  readonly deadlineMonotonic?: () => Promise<number | undefined>;
  readonly replyObserver?: () => ((delta: string) => void) | undefined;
  readonly privateOnly?: () => boolean;
  readonly promptCache?: () => "agent" | "off" | undefined;
  readonly onModel?: (model: string) => Promise<void>;
  readonly onFallbackEvent?: FallbackTelemetry | undefined;
  readonly extraModelIds?: readonly string[];
  readonly omitImages?: { readonly read: () => Promise<boolean | undefined>; readonly save: () => Promise<void> };
  readonly beforeRequest?: (payload: ModelRequestPayload) => Promise<object>;
}

export function goModels(config: GoModelsConfig) {
  const catalog = Object.values(OPENCODE_GO_MODELS).find((entry) => entry.id === "glm-5.3-flash");

  if (!catalog) {
    throw new Error("The installed Pi catalog does not contain GLM-5.3-Flash.");
  }

  const baseUrl = "http://model-gateway.internal/v1";

  const entry = (id: string): Model<"openai-completions"> => {
    if (forcesTools(id)) return { ...catalog, provider: "cliproxyapi", id, baseUrl };

    return { ...catalog, provider: "cliproxyapi", id, baseUrl, input: ["text", "image"], thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null } };
  };

  const model = entry(config.modelId);
  const promptCacheWarning = createPromptCacheWarning();

  const fetchGateway = (modelId: string, readTaggedModel: () => string | null): FetchFunction => async (input, init) => {
    const request = new Request(input, init);

    if (request.url !== `${baseUrl}/chat/completions` || request.method !== "POST") {
      throw new Error("The private model route refused this request.");
    }

    request.headers.delete("Authorization");
    const privateOnly = config.privateOnly?.();
    const fallback = privateOnly ? undefined : config.fallback;
    let served = config.modelId;

    const privateFetch = async (input: Request, id: string): Promise<Response> => {
      const mode = config.promptCache?.();
      const taggedModel = readTaggedModel();

      if (taggedModel !== null && !forcesTools(id)) {
        return config.gateway.fetch(input);
      }

      const body = mode === undefined || forcesTools(id) ? input : await claudeCacheRequest(input, mode, promptCacheWarning);

      return config.gateway.fetch(body);
    };

    const explicitMonotonic = await config.deadlineMonotonic?.();
    const epochDeadline = explicitMonotonic === undefined ? await config.deadline?.() : undefined;

    const deadlineMonotonic = explicitMonotonic !== undefined
      ? explicitMonotonic
      : epochDeadline === undefined
        ? undefined
        : performance.now() + (epochDeadline - Date.now());

    const route = {
      gateway: { fetch: (input: Request) => privateFetch(input, config.modelId) },
      fallback,
      deadlineMonotonic,
      onFallback: async () => { served = fallback?.modelId ?? config.modelId; },
      onTelemetry: config.onFallbackEvent,
    };

    const routed = async (input: Request) => {
      const response = await routeChat(route, input);

      if (response.ok) await config.onModel?.(served);

      return response;
    };

    if (modelId === config.modelId) return routed(request);

    request.signal.throwIfAborted();

    if (privateOnly) {
      const named = await privateFetch(request, modelId);

      if (named.ok) await config.onModel?.(modelId);

      return named;
    }

    const rawBody = await request.text();

    const makeNamed = (signal: AbortSignal) => privateFetch(
      new Request(request.url, { method: request.method, headers: request.headers, body: rawBody, signal }),
      modelId,
    );

    let attempt: { readonly response: Response; readonly timedOut: false } | { readonly response: undefined; readonly timedOut: boolean };

    if (fallback === undefined) {
      try {
        attempt = { response: await makeNamed(request.signal), timedOut: false };
      } catch {
        request.signal.throwIfAborted();
        attempt = { response: undefined, timedOut: false };
      }
    } else {
      const initialRemaining = deadlineMonotonic === undefined ? Infinity : deadlineMonotonic - performance.now();

      if (initialRemaining <= 0) throw new BotRunLimitReached({ reason: "time" });
      attempt = await awaitInitialResponse(makeNamed, request.signal, Math.min(fallback.initialTimeoutMs, initialRemaining));
    }

    if (attempt.response?.ok) {
      await config.onModel?.(modelId);

      return attempt.response;
    }

    await attempt.response?.body?.cancel().catch(() => undefined);
    request.signal.throwIfAborted();

    if (deadlineMonotonic !== undefined && performance.now() >= deadlineMonotonic) throw new BotRunLimitReached({ reason: "time" });
    console.warn(JSON.stringify({ event: "named_model_failed", status: attempt.response?.status ?? (attempt.timedOut ? "timeout" : "network"), model: modelId }));
    const rawParsed: unknown = JSON.parse(rawBody);
    const body = decodeModelBody(rawParsed);
    const stripCandidate = readTaggedModel() !== null && forcesTools(config.modelId) ? decodeStripPayload(rawParsed) : Option.none();

    const rewritten = Option.isSome(stripCandidate)
      ? { ...stripClaudeCacheMarkers(stripCandidate.value), model: config.modelId }
      : { ...body, model: config.modelId };

    return routed(new Request(request.url, { method: request.method, headers: request.headers, body: JSON.stringify(rewritten), signal: request.signal }));
  };

  const api = openAICompletionsApi();

  const makeOnPayload = (modelId: string, markTagged: (id: string | null) => void): NonNullable<StreamOptions["onPayload"]> => async payload => {
    markTagged(null);
    let next: unknown = payload;

    if (config.beforeRequest) {
      next = await config.beforeRequest(decodeModelRequestPayload(payload));
    }

    const mode = config.promptCache?.();

    if (mode !== undefined && !forcesTools(modelId)) {
      const checked = decodeChatPayload(next);

      if (Option.isSome(checked)) {
        markTagged(modelId);

        return claudeCachePayload(checked.value, mode);
      }

      promptCacheWarning();
    }

    return next === payload ? undefined : next;
  };

  const wrapStream = <Options extends StreamOptions>(stream: StreamFunction<"openai-completions", Options>): StreamFunction<"openai-completions", Options> =>
    (selected, context, options) => {
      const omit = config.omitImages;

      const observe = config.replyObserver?.();

      if (!observe && (!omit || !context.messages.some(message => message.role === "user" && Array.isArray(message.content) && message.content.some(part => part.type === "image")))) {
        return stream(selected, context, options);
      }

      const textContext = {
        ...context,
        messages: context.messages.map(message => message.role === "user" && Array.isArray(message.content)
          ? { ...message, content: message.content.map(part => part.type === "image" ? { type: "text" as const, text: "(image not shown)" } : part) }
          : message),
      };

      const output = createAssistantMessageEventStream();

      void (async () => {
        try {
          const omitted = !observe && await omit?.read().catch(() => false);
          let answer = stream(selected, omitted ? textContext : context, options);

          if (!observe && omit && !omitted && (await answer.result()).stopReason === "error" && !options?.signal?.aborted) {
            const saved = await omit.save().then(() => true, () => false);

            if (saved) answer = stream(selected, textContext, options);
          }

          for await (const event of answer) {
            if (event.type === "text_delta") observe?.(event.delta);
            output.push(event);
          }

          output.end(await answer.result());
        } catch {
          const error: AssistantMessage = {
            role: "assistant", api: selected.api, provider: selected.provider, model: selected.id,
            content: [], stopReason: "error", errorMessage: "The model could not complete the request.", timestamp: Date.now(),
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          };

          output.push({ type: "error", reason: "error", error });
          output.end(error);
        }
      })();

      return output;
    };

  const models = createModels();
  models.setProvider(createProvider({
    id: "cliproxyapi",
    models: [model, ...(config.extraModelIds ?? []).filter(id => id !== config.modelId).map(entry)],
    auth: {
      apiKey: {
        name: "Private VPC service",
        resolve: async () => ({ auth: { apiKey: "private-vpc" } }),
      },
    },
    api: {
      stream: wrapStream((selected, context, options) => {
        let taggedModel: string | null = null;

        return api.stream(selected, context, {
          ...options,
          fetch: fetchGateway(selected.id, () => taggedModel),
          onPayload: makeOnPayload(selected.id, id => { taggedModel = id; }),
          maxRetries: 0,
          maxTokens: OUTPUT_TOKENS,
        });
      }),
      streamSimple: wrapStream((selected, context, options) => {
        let taggedModel: string | null = null;

        return api.streamSimple(selected, context, {
          ...options,
          fetch: fetchGateway(selected.id, () => taggedModel),
          onPayload: makeOnPayload(selected.id, id => { taggedModel = id; }),
          maxRetries: 0,
          maxTokens: OUTPUT_TOKENS,
        });
      }),
    },
  }));

  return models;
}
