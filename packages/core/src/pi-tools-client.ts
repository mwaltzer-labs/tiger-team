import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { strictFields } from "./schema.ts";
import { isParts } from "./message-content.ts";
import { type TextInput } from "./application.ts";
import { classifyFailure, toError } from "./error.ts";
import { messageText, type TextModelOutput, type TextToolLoopOptions } from "./text-model.ts";
import { BOT_RUN_POLL_MAX_WAIT_MS, botRunRequest, botRunState, botRunTextBytes, boundedToolResult } from "./pi-bot.ts";
import type { BotRunLimit, BotRunState, PiBotService } from "./pi-bot.ts";

const decodeBotRunRequest = Schema.decodeUnknownSync(botRunRequest, strictFields);

const decodeBotRunState = Schema.decodeUnknownSync(botRunState, strictFields);

export function withoutCodeFence(text: string): string {
  const fenced = /^\s*```[A-Za-z]*[ \t]*\r?\n([\s\S]*?)\r?\n?```\s*$/u.exec(text);

  return fenced?.[1] ?? text;
}

export class PiRefusedError extends Error {
  public readonly status: "conflict" | "invalid-request";

  public constructor(status: "conflict" | "invalid-request") {
    super("Pi refused this request.");
    this.status = status;
  }
}

const CLAUDE_REFUSED_KEYWORDS = new Set([
  "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf",
  "minLength", "maxLength", "minItems", "maxItems", "uniqueItems",
]);

const decodeJson = Schema.decodeUnknownSync(Schema.Json);

const decodeSchemaNode = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json));

export function claudeAnswerSchema(node: Schema.Json): Schema.Json {
  if (Array.isArray(node)) return node.map(claudeAnswerSchema);
  const record = Option.getOrUndefined(decodeSchemaNode(node));

  if (record === undefined) return node;
  const properties = Option.getOrUndefined(decodeSchemaNode(record["properties"]));

  const kept = Object.entries(record)
    .filter(([key]) => !CLAUDE_REFUSED_KEYWORDS.has(key))
    .map(([key, value]) => [key, key === "enum" || key === "const" ? value : claudeAnswerSchema(value)]);

  return {
    ...Object.fromEntries(kept),
    ...properties && { properties: Object.fromEntries(Object.entries(properties).map(([name, value]) => [name, claudeAnswerSchema(value)])) },
    ...record["type"] === "object" && { additionalProperties: false },
  };
}

function runRequest<E, R>(requestId: string, actorId: string, input: TextInput, loop: TextToolLoopOptions<E, R>) {
  if (input.messages.some(message => isParts(message.content) && message.content.some(part => part.type !== "text"))) throw new Error("Pi takes text only.");

  const agent = loop.agent;
  const conversation = input.messages.filter(message => message.role !== "system");

  return {
    requestId,
    actorId,
    ...loop.onPartial && { streamReply: true as const },
    ...loop.reportUsage && { reportUsage: true as const },
    ...loop.privateModelOnly && { privateModelOnly: true as const },
    system: input.messages.filter(message => message.role === "system").map(message => messageText(message.content)).join("\n"),
    prompt: agent === undefined ? JSON.stringify(conversation) : conversation.map(message => messageText(message.content)).join("\n\n"),
    ...agent?.images !== undefined && { images: agent.images },
    mode: agent === undefined ? undefined : "agent" as const,
    thinking: agent?.thinking ?? loop.thinking,
    ...loop.model !== undefined && { model: loop.model },
    codemode: agent?.codemode,
    toolApi: agent?.toolApi,
    ...agent?.skills !== undefined && { skills: agent.skills },
    initialTool: loop.initialTool,
    budget: loop.budget === undefined
      ? undefined
      : {
        modelRounds: loop.budget.modelRounds,
        ...loop.budget.toolCalls !== undefined && { toolCalls: loop.budget.toolCalls },
        elapsedMs: Math.min(840_000, Math.max(1_000, loop.timeoutMs ?? 30_000)),
      },
    responseFormat: input.response_format ? { type: "json_schema", json_schema: { name: "tiger_plan", schema: claudeAnswerSchema(decodeJson(input.response_format.json_schema)) } } : undefined,
    tools: loop.tools.map(tool => ({ ...tool.definition.function, access: tool.access })),
  };
}

export function piRequestBytes<E, R>(requestId: string, actorId: string, input: TextInput, loop: TextToolLoopOptions<E, R>): number {
  return botRunTextBytes(runRequest(requestId, actorId, input, loop));
}

const rpc = <A>(run: () => Promise<A>): Effect.Effect<A, Error> => Effect.tryPromise({ try: run, catch: toError });

const parse = <A>(run: () => A): Effect.Effect<A, Error> => Effect.try({ try: run, catch: toError });

export const runPiTools = <E = never, R = never>(service: PiBotService, requestId: string, actorId: string, input: TextInput, loop: TextToolLoopOptions<E, R>): Effect.Effect<TextModelOutput, Error | E, R> =>
  Effect.gen(function* () {
    const agent = loop.agent;
    const request = yield* parse(() => decodeBotRunRequest(runRequest(requestId, actorId, input, loop)));

    const deadline = Date.now() + (loop.timeoutMs ?? 30_000);
    const limited = (limit: BotRunLimit | undefined): { readonly limit?: BotRunLimit } => loop.budget === undefined || limit === undefined ? {} : { limit };
    const pollState = (waitMs = 0) => rpc(() => service.pollBot(waitMs > 0 ? { requestId, waitMs } : { requestId })).pipe(Effect.flatMap(polled => parse(() => decodeBotRunState(polled))));
    let active = true;
    let accepted = false;
    let pendingStart: Promise<{ readonly status: string }> | null = null;
    let pendingAbort: Promise<boolean> | null = null;
    let abortState: "idle" | "attempted" | "acknowledged" = "idle";
    const running = new Set<Fiber.Fiber<unknown, unknown>>();

    const requestAbort = (): Effect.Effect<boolean, Error> => Effect.gen(function* () {
      if (abortState === "acknowledged") return true;

      if (pendingAbort === null) {
        abortState = "attempted";
        pendingAbort = service.abortBot({ requestId });
      }

      const inflight = pendingAbort;

      try {
        const acknowledged = yield* rpc(() => inflight);

        if (pendingAbort === inflight) pendingAbort = null;

        if (acknowledged) abortState = "acknowledged";

        return acknowledged;
      } catch (error) {
        if (pendingAbort === inflight) pendingAbort = null;

        return yield* Effect.fail(toError(error));
      }
    });

    const serve = (call: Extract<BotRunState, { readonly status: "running" }>["calls"][number]): Effect.Effect<void, Error | E, R> => Effect.gen(function* () {
      if (!active || Date.now() >= deadline) return;
      const tool = loop.tools.find(item => item.definition.function.name === call.name);

      const execute = Effect.gen(function* () {
        const attempt = Effect.gen(function* () {
          if (tool === undefined) return yield* Effect.fail(new SyntaxError("Unknown read tool."));
          const refused = loop.guard === undefined ? null : yield* loop.guard(call.name);
          const text = refused ?? (yield* tool.run(call.arguments, { id: call.callId }));

          return boundedToolResult(text, false);
        }).pipe(Effect.catchCause(() => Effect.succeed({ text: JSON.stringify({ error: "The read tool did not return data. Ask for the missing detail." }), isError: true })));

        const { text, isError } = yield* attempt;

        if (loop.trace !== undefined) yield* loop.trace(Math.floor(call.index / 8), { id: call.callId, type: "function", function: { name: call.name, arguments: call.arguments } }, text, call.index);

        return { text, isError };
      });

      const fiber = yield* Effect.forkDetach(execute);
      running.add(fiber);
      fiber.addObserver(() => { running.delete(fiber); });

      const { text, isError } = yield* Fiber.join(fiber);

      if (!active || Date.now() >= deadline) return;
      const receipt = yield* rpc(() => service.completeBotTool({ requestId, callId: call.callId, text, isError }));

      if (receipt.status !== "accepted") return yield* Effect.fail(new Error("Pi refused the tool result."));
    });

    const work: Effect.Effect<TextModelOutput, Error | E, R> = Effect.gen(function* () {
      const startPromise = service.startBot(request);
      pendingStart = startPromise;
      const started = yield* rpc(() => startPromise);
      pendingStart = null;

      if (started.status === "accepted") accepted = true;

      if (!active) return { response: null };

      if (started.status !== "accepted") return yield* Effect.fail(new PiRefusedError(started.status));

      let lastPartial = "";
      let nextDelayMs = 0;
      let legacyPoll = false;

      const poll: Effect.Effect<Option.Option<TextModelOutput>, Error | E, R> = Effect.gen(function* () {
        nextDelayMs = 0;
        const remaining = deadline - Date.now();

        if (!active || remaining <= 0) return Option.some({ response: null, ...limited("time") });
        const waitMs = legacyPoll ? 0 : Math.min(BOT_RUN_POLL_MAX_WAIT_MS, Math.floor(remaining));
        const startedAt = Date.now();
        let state = yield* pollState(waitMs);

        if (!active) return Option.some({ response: null, ...limited("time") });

        if (waitMs > 0 && state.status === "unanswered" && state.limit === undefined && state.usage === undefined) {
          legacyPoll = true;
          state = yield* pollState(0);

          if (!active) return Option.some({ response: null, ...limited("time") });
        }

        if (state.status !== "running") {
          const details: { limit?: BotRunLimit; usage?: TextModelOutput["usage"] } = limited(state.limit);

          if (state.usage !== undefined) details.usage = state.usage;

          if (state.status === "unanswered") return Option.some({ response: null, ...details });

          if (!input.response_format) return Option.some({ response: state.text, ...details });

          try { return Option.some({ response: JSON.parse(withoutCodeFence(state.text)), ...details }); }
          catch { return Option.some({ response: null, ...details }); }
        }

        let progressed = false;

        if (state.partial && state.partial !== lastPartial) {
          lastPartial = state.partial;
          loop.onPartial?.(state.partial);
          progressed = true;
        }

        if (agent?.toolApi === undefined && state.calls.length > 0) {
          progressed = true;

          if (agent === undefined) yield* Effect.forEach(state.calls, serve, { discard: true });
          else yield* Effect.forEach(state.calls, serve, { concurrency: "unbounded", discard: true });
        }

        if (!progressed && (legacyPoll || Date.now() - startedAt < 50)) nextDelayMs = Math.min(100, Math.max(0, deadline - Date.now()));

        return Option.none();
      });

      const pollSchedule = Schedule.forever.pipe(Schedule.addDelay(() => Effect.sync(() => Duration.millis(nextDelayMs))));
      const polled = yield* Effect.repeat(poll, { schedule: pollSchedule, until: Option.isSome });

      return Option.getOrElse(polled, (): TextModelOutput => ({ response: null, ...limited("time") }));
    });

    const timedOut = Effect.sleep(Duration.millis(Math.max(0, deadline - Date.now()))).pipe(
      Effect.map((): TextModelOutput => {
        active = false;

        return { response: null, ...limited("time") };
      }),
    );

    const settle = Effect.gen(function* () {
      const output = yield* Effect.raceFirst(work, timedOut);

      if (!(loop.reportUsage && (!active || (output.limit === "time" && output.response === null)) && output.usage === undefined)) return output;

      const receipt = Effect.gen(function* () {
        yield* requestAbort();
        const state = yield* pollState(0);

        return state.status === "running" || state.usage === undefined ? output : { ...output, usage: { ...state.usage, outcome: "budget" as const } };
      }).pipe(Effect.catch(() => Effect.succeed(output)));

      return yield* receipt.pipe(Effect.timeout(Duration.seconds(2)), Effect.catch(() => Effect.succeed(output)));
    });

    return yield* settle.pipe(
      Effect.onExit(exit => Effect.gen(function* () {
        const wasInterrupted = Exit.hasInterrupts(exit);

        if (wasInterrupted && !accepted && pendingStart !== null) {
          const inflightStart = pendingStart;
          pendingStart = null;

          const lateStart = yield* rpc(() => inflightStart).pipe(
            Effect.timeout(Duration.seconds(2)),
            Effect.catch(error => Effect.sync(() => {
              console.warn(JSON.stringify({ event: "pi_tools_client_recovery", operation: "await_start_bot", code: classifyFailure(error) }));

              return null;
            })),
          );

          if (lateStart?.status === "accepted") accepted = true;
        }

        if (pendingAbort !== null) {
          const inflightAbort = pendingAbort;

          const acknowledged = yield* rpc(() => inflightAbort).pipe(
            Effect.timeout(Duration.seconds(2)),
            Effect.catch(error => Effect.sync(() => {
              console.warn(JSON.stringify({ event: "pi_tools_client_recovery", operation: "await_abort_bot", code: classifyFailure(error) }));

              return false;
            })),
          );

          if (pendingAbort === inflightAbort) pendingAbort = null;

          if (acknowledged) abortState = "acknowledged";
        }

        const interrupted = wasInterrupted && accepted;
        const shouldAbort = abortState === "attempted" || (abortState === "idle" && (interrupted || !active || Date.now() >= deadline));
        active = false;

        if (!shouldAbort) return;

        yield* requestAbort().pipe(
          Effect.timeout(Duration.seconds(2)),
          Effect.asVoid,
          Effect.catch(error => Effect.sync(() => {
            console.warn(JSON.stringify({ event: "pi_tools_client_recovery", operation: "abort_bot", code: classifyFailure(error) }));
          })),
        );
      })),
      Effect.ensuring(Effect.suspend(() => Effect.forEach([...running], Fiber.await, { discard: true }).pipe(
        Effect.timeout(Duration.seconds(30)),
        Effect.catch(() => Effect.forEach([...running], Fiber.interrupt, { discard: true })),
      ))),
    );
  });
