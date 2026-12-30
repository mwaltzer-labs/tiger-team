import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import type { BotRunBudget, BotRunImage, BotRunLimit, BotRunModel, BotRunUsage, BotSkill } from "./pi-bot.ts";
import { toError } from "./error.ts";
import { nonNegativeInt } from "./schema.ts";
import { isParts } from "./message-content.ts";
import { type AiRunOptions, type TextInput, type TextRequest, type AiMessage, type AiToolCall, type AiToolDefinition } from "./application.ts";

export const PRIMARY_TEXT_MODEL = "@cf/thinkingmachines/inkling-2-small";

export const FALLBACK_TEXT_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

export const OUTPUT_TOKENS = 128_000;

const FALLBACK_OUTPUT_TOKENS = 8_000;

export interface TextModelAi {
  run(model: string, input: TextRequest, options: AiRunOptions): Promise<object>;
}

const normalizedCall = Schema.Struct({
  id: Schema.String,
  type: Schema.Literal("function"),
  function: Schema.Struct({ name: Schema.String, arguments: Schema.String }),
});

const jsonArguments = Schema.Json.pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transform({
      decode: value => JSON.stringify(value),
      encode: value => value,
    }),
  ),
);

const callSchema = Schema.Union([
  Schema.Struct({
    id: Schema.optional(Schema.String),
    type: Schema.optional(Schema.Literal("function")),
    function: Schema.Struct({ name: Schema.String, arguments: Schema.String }),
  }).pipe(
    Schema.decodeTo(
      normalizedCall,
      SchemaTransformation.transform({
        decode: call => ({ id: call.id ?? crypto.randomUUID(), type: "function" as const, function: call.function }),
        encode: call => call,
      }),
    ),
  ),
  Schema.Struct({
    name: Schema.String,
    arguments: Schema.Union([Schema.String, jsonArguments]),
  }).pipe(
    Schema.decodeTo(
      normalizedCall,
      SchemaTransformation.transform({
        decode: call => ({ id: String(crypto.randomUUID()), type: "function" as const, function: call }),
        encode: call => ({ name: call.function.name, arguments: call.function.arguments }),
      }),
    ),
  ),
]);

const outputSchema = Schema.Struct({
  response: Schema.optional(Schema.Unknown),
  tool_calls: Schema.optional(Schema.NullOr(Schema.Array(callSchema))),
  choices: Schema.optional(Schema.Array(Schema.Struct({
    message: Schema.Struct({
      content: Schema.optional(Schema.NullOr(Schema.String)),
      tool_calls: Schema.optional(Schema.NullOr(Schema.Array(callSchema))),
    }),
  }))),
});

const decodeOutput = Schema.decodeUnknownSync(outputSchema);

const normalizedUsage = Schema.Struct({ input: nonNegativeInt, output: nonNegativeInt });

const usageSchema = Schema.Struct({
  usage: Schema.Union([
    Schema.Struct({ prompt_tokens: nonNegativeInt, completion_tokens: nonNegativeInt }).pipe(
      Schema.decodeTo(
        normalizedUsage,
        SchemaTransformation.transform({
          decode: value => ({ input: value.prompt_tokens, output: value.completion_tokens }),
          encode: value => ({ prompt_tokens: value.input, completion_tokens: value.output }),
        }),
      ),
    ),
    Schema.Struct({ input_tokens: nonNegativeInt, output_tokens: nonNegativeInt.pipe(Schema.withDecodingDefault(Effect.succeed(0))) }).pipe(
      Schema.decodeTo(
        normalizedUsage,
        SchemaTransformation.transform({
          decode: value => ({ input: value.input_tokens, output: value.output_tokens }),
          encode: value => ({ input_tokens: value.input, output_tokens: value.output }),
        }),
      ),
    ),
  ]),
});

const decodeUsage = Schema.decodeUnknownOption(usageSchema);

export interface TextModelOutput {
  readonly response: unknown;
  readonly tool_calls?: readonly AiToolCall[];
  readonly model?: string;
  readonly limit?: BotRunLimit;
  readonly usage?: BotRunUsage | undefined;
}

export const PRIMARY_TEXT_CALLS_PER_MINUTE = 50;

export interface ModelUsagePort<R = never> {
  reservePrimaryCall(limit: number, id: string, nowMs: number): Effect.Effect<boolean, Error, R>;
  recordUsage(day: string, feature: string, inputTokens: number, outputTokens: number): Effect.Effect<void, Error, R>;
  countFallback(hour: string, reason: string): Effect.Effect<void, Error, R>;
}

export function reservePrimaryTextCall<R>(usage: ModelUsagePort<R>, limit = PRIMARY_TEXT_CALLS_PER_MINUTE, id = crypto.randomUUID(), now = Date.now()): Effect.Effect<boolean, Error, R> {
  return usage.reservePrimaryCall(limit, id, now);
}

export function messageText(content: AiMessage["content"]): string {
  return isParts(content) ? content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n") : content;
}

function plainText(content: AiMessage["content"]): string {
  return isParts(content) && content.some(part => part.type === "image_url") ? `${messageText(content)}\n(The images were removed. This model cannot see images.)` : messageText(content);
}

function legacyToolInput(input: TextInput): TextInput {
  const { tool_choice: _choice, ...legacy } = input;

  const messages = input.messages.map((message): AiMessage => {
    if (message.role === "tool") return { role: "user", content: JSON.stringify({ tool_result: { name: message.name, call_id: message.tool_call_id, content: plainText(message.content) } }) };

    if (message.tool_calls?.length) return { role: message.role, content: `${plainText(message.content)}\n${JSON.stringify(message.tool_calls.map(call => ({ name: call.function.name, arguments: call.function.arguments })))}` };

    return { role: message.role, content: plainText(message.content) };
  });

  return input.tools ? { ...legacy, messages, tools: input.tools.map(tool => "function" in tool ? tool.function : tool) } : { ...legacy, messages };
}

export interface TextModelReservation {
  readonly fallback?: boolean | undefined;
}

const callModel = (ai: TextModelAi, model: string, input: TextRequest, options: AiRunOptions): Effect.Effect<object, Error> =>
  Effect.tryPromise({ try: () => ai.run(model, input, options), catch: toError });

export const runTextModel = <R = never>(ai: TextModelAi, model: string, input: TextInput, options: AiRunOptions, usage?: ModelUsagePort<R>, reservation: TextModelReservation = {}): Effect.Effect<TextModelOutput, Error, R> =>
  Effect.gen(function* () {
    let used = model;

    const primary = Effect.gen(function* () {
      if (model === PRIMARY_TEXT_MODEL && usage && !(yield* reservePrimaryTextCall(usage))) return yield* Effect.fail(new Error("Primary text model rate limit"));

      return yield* callModel(ai, model, { ...(model === PRIMARY_TEXT_MODEL ? input : legacyToolInput(input)), max_tokens: OUTPUT_TOKENS, reasoning_effort: model === PRIMARY_TEXT_MODEL ? "low" : undefined }, options);
    });

    const raw = yield* primary.pipe(Effect.catch(error => {
      if (model !== PRIMARY_TEXT_MODEL || reservation.fallback === false) return Effect.fail(error);

      return Effect.gen(function* () {
        console.warn(JSON.stringify({ event: "ai_fallback", feature: options.gateway.metadata.feature, error: fallbackReason(error.message) }));

        if (usage) yield* countFallback(usage, fallbackReason(error.message));
        used = FALLBACK_TEXT_MODEL;

        return yield* callModel(ai, FALLBACK_TEXT_MODEL, { ...legacyToolInput(input), max_tokens: FALLBACK_OUTPUT_TOKENS, reasoning_effort: undefined }, options);
      });
    }));

    if (usage) yield* recordModelUsage(usage, raw, options.gateway.metadata.feature);

    const output = yield* Effect.try({ try: () => decodeOutput(raw), catch: toError });
    const response = output.response ?? output.choices?.[0]?.message.content ?? null;
    const calls = output.tool_calls ?? output.choices?.[0]?.message.tool_calls;

    if (calls?.length) return { response, tool_calls: calls, model: used };

    if (input.response_format && Predicate.isString(response)) {
      try {
        return { response: JSON.parse(response), model: used };
      } catch {
        return { response: null, model: used };
      }
    }

    return { response, model: used };
  });

export const recordModelUsage = <R>(port: ModelUsagePort<R>, output: Awaited<ReturnType<TextModelAi["run"]>>, feature: string, day = new Date().toISOString().slice(0, 10)): Effect.Effect<void, never, R> => {
  const usage = decodeUsage(output);

  if (Option.isNone(usage)) return Effect.void;

  return port.recordUsage(day, feature, usage.value.usage.input, usage.value.usage.output).pipe(
    Effect.catch(() => Effect.sync(() => { console.warn(JSON.stringify({ event: "ai_usage_write_failed", feature })); })),
  );
};

export function fallbackReason(message: string): string {
  if (/\b429\b|rate.?limit|too many requests/iu.test(message)) return "rate limit";

  return /time(?:d)?.?out/iu.test(message) ? "timeout" : "error";
}

const countFallback = <R>(port: ModelUsagePort<R>, reason: string, hour = new Date().toISOString().slice(0, 13)): Effect.Effect<void, never, R> =>
  port.countFallback(hour, reason).pipe(
    Effect.catch(() => Effect.sync(() => { console.warn(JSON.stringify({ event: "ai_fallback_count_failed" })); })),
  );

export interface ReadOnlyTextTool<E = Error, R = never> {
  readonly definition: AiToolDefinition;
  readonly access?: "read" | "write";
  run(args: string, call?: { readonly id: string }): Effect.Effect<string, E, R>;
}

export interface TextToolLoopOptions<E = never, R = never> {
  readonly budget?: (Pick<BotRunBudget, "modelRounds"> & { readonly toolCalls?: BotRunBudget["toolCalls"] | undefined }) | undefined;
  readonly reportUsage?: true;
  readonly privateModelOnly?: true;
  readonly onPartial?: ((text: string) => void) | undefined;
  readonly agent?: { readonly thinking?: "low" | "medium" | "high" | "xhigh"; readonly codemode?: boolean; readonly toolApi?: { readonly url: string; readonly token: string } | undefined; readonly skills?: readonly BotSkill[]; readonly images?: readonly BotRunImage[] | undefined } | undefined;
  readonly model?: BotRunModel | undefined;
  readonly thinking?: "low" | "medium" | "high" | "xhigh" | undefined;
  readonly tools: readonly ReadOnlyTextTool<Error, R>[];
  readonly initialTool?: string;
  readonly timeoutMs?: number;
  readonly trace?: (round: number, call: AiToolCall, result: string, index?: number) => Effect.Effect<void, E, R>;
  readonly guard?: (name: string) => Effect.Effect<string | null, Error, R>;
}
