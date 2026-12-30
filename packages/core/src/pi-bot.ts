import * as Schema from "effect/Schema";
import { isHttpUrl, nonNegativeInt } from "./schema.ts";

export const requestIdentifier = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,128}$/u));

const toolName = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_]{1,64}$/u));

const botSkill = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{2,40}$/u)),
  description: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000)),
  tools: Schema.Array(toolName).check(Schema.isMaxLength(64)),
});

export const BOT_RUN_BACKSTOP = { modelRounds: 40 } as const;

export const botRunBudget = Schema.Struct({
  modelRounds: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(160)),
  toolCalls: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  elapsedMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1_000), Schema.isLessThanOrEqualTo(840_000)),
});

export const botRunLimit = Schema.Literals(["rounds", "tools", "time"]);

export const BOT_RUN_MODEL = "claude-opus-5-6";

export const BOT_RUN_IMAGE_BYTES = 1_000_000;

export const BOT_RUN_IMAGE_COUNT = 3;

export const BOT_RUN_IMAGE_CHARS = Math.ceil(BOT_RUN_IMAGE_BYTES / 3) * 4 + BOT_RUN_IMAGE_COUNT * 32;

const imageDataUrl = Schema.String.check(Schema.isPattern(/^data:image\/(?:png|jpeg|webp|gif);base64,/u));

const botRunImage = Schema.Struct({
  handle: Schema.String.check(Schema.isPattern(/^image[1-4]$/u)),
  url: imageDataUrl.check(Schema.isMaxLength(BOT_RUN_IMAGE_CHARS)),
});

export type BotRunImage = typeof botRunImage.Type;

export const BOT_RUN_REQUEST_BYTES = 192_000;

const utf8 = new TextEncoder();

export function botRunTextBytes<Request extends { readonly images?: unknown }>(request: Request): number {
  return utf8.encode(JSON.stringify({ ...request, images: undefined })).length;
}

const botRunRequestFields = Schema.Struct({
  requestId: requestIdentifier,
  actorId: requestIdentifier,
  system: Schema.String.check(Schema.isMaxLength(96000)),
  prompt: Schema.String.check(Schema.isMinLength(1)),
  images: Schema.optional(Schema.Array(botRunImage).check(Schema.isMinLength(1), Schema.isMaxLength(BOT_RUN_IMAGE_COUNT))),
  initialTool: Schema.optional(toolName),
  budget: Schema.optional(botRunBudget),
  mode: Schema.optional(Schema.Literal("agent")),
  thinking: Schema.optional(Schema.Literals(["low", "medium", "high", "xhigh"])),
  model: Schema.optional(Schema.Literal(BOT_RUN_MODEL)),
  codemode: Schema.optional(Schema.Boolean),
  toolApi: Schema.optional(Schema.Struct({
    url: Schema.String.check(Schema.isMinLength(1), Schema.makeFilter(isHttpUrl)),
    token: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2400)),
  })),
  reportUsage: Schema.optional(Schema.Literal(true)),
  privateModelOnly: Schema.optional(Schema.Literal(true)),
  streamReply: Schema.optional(Schema.Literal(true)),
  responseFormat: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
  skills: Schema.optional(Schema.Array(botSkill).check(Schema.isMaxLength(100))),
  tools: Schema.Array(Schema.Struct({
    name: toolName,
    description: Schema.String.check(Schema.isMaxLength(4000)),
    parameters: Schema.Record(Schema.String, Schema.Json),
    access: Schema.optional(Schema.Literals(["read", "write"])),
  })),
});

export const botRunRequest = botRunRequestFields.check(
  Schema.makeFilter(
    request => !(request.streamReply && (!request.privateModelOnly || request.tools.length || request.mode || request.images || !request.responseFormat)),
    { message: "Only private structured replies without tools can stream." },
  ),
  Schema.makeFilter(
    request => {
      const names = new Set(request.tools.map(tool => tool.name));

      return names.size === request.tools.length && (!request.initialTool || names.has(request.initialTool));
    },
    { message: "Tool names must be unique and include the first tool." },
  ),
  Schema.makeFilter(
    request => botRunTextBytes(request) <= BOT_RUN_REQUEST_BYTES,
    { message: "The request is too large." },
  ),
  Schema.makeFilter(
    request => {
      const { images } = request;

      return !(images && (request.mode !== "agent" || images.reduce((size, image) => size + image.url.length, 0) > BOT_RUN_IMAGE_CHARS));
    },
    { message: "The run cannot accept this image set." },
  ),
);

export const toolApiAnswer = Schema.Struct({ text: Schema.String, isError: Schema.Boolean });

export const unconfirmedWrite = {
  text: JSON.stringify({ error: "I could not confirm the change. Check the current state before you report the result. Do not repeat the change." }),
  isError: true,
};

export const botToolCall = Schema.Struct({
  callId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  name: toolName,
  arguments: Schema.String.check(Schema.isMaxLength(32000)),
  index: nonNegativeInt,
});

export const botRunUsage = Schema.Struct({
  inputTokens: nonNegativeInt,
  cachedInputTokens: nonNegativeInt,
  cacheWriteTokens: nonNegativeInt,
  outputTokens: nonNegativeInt,
  modelRounds: nonNegativeInt,
  toolCalls: nonNegativeInt,
  elapsedMs: nonNegativeInt,
  model: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
  outcome: Schema.Literals(["reply", "budget", "error"]),
});

export type BotRunUsage = typeof botRunUsage.Type;

export const BOT_RUN_ANSWER_CHARS = 64_000;

export const botRunState = Schema.Union([
  Schema.Struct({ status: Schema.Literal("running"), partial: Schema.optional(Schema.String.check(Schema.isMaxLength(12000))), calls: Schema.Array(botToolCall) }),
  Schema.Struct({ status: Schema.Literal("done"), text: Schema.String.check(Schema.isMaxLength(BOT_RUN_ANSWER_CHARS)), limit: Schema.optional(botRunLimit), usage: Schema.optional(botRunUsage) }),
  Schema.Struct({ status: Schema.Literal("unanswered"), limit: Schema.optional(botRunLimit), usage: Schema.optional(botRunUsage) }),
]);

export const TOOL_RESULT_BYTES = 64_000;

const OVERSIZED_TOOL_RESULT = {
  text: JSON.stringify({ error: "The result is too large. Use a more specific query." }),
  isError: true,
} as const;

export function boundedToolResult(text: string, isError: boolean): { readonly text: string; readonly isError: boolean } {
  return utf8.encode(text).length > TOOL_RESULT_BYTES ? OVERSIZED_TOOL_RESULT : { text, isError };
}

export const botToolResult = Schema.Struct({
  requestId: requestIdentifier,
  callId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  text: Schema.String.check(Schema.isMaxLength(TOOL_RESULT_BYTES)),
  isError: Schema.Boolean,
});

export const BOT_RUN_POLL_MAX_WAIT_MS = 5_000;

export const botRunKey = Schema.Struct({ requestId: requestIdentifier });

export const botRunPoll = Schema.Struct({
  requestId: requestIdentifier,
  waitMs: Schema.optional(Schema.Finite),
});

export type BotRunBudget = typeof botRunBudget.Type;

export type BotRunLimit = typeof botRunLimit.Type;

export type BotRunModel = typeof BOT_RUN_MODEL;

export type BotRunRequest = typeof botRunRequest.Type;

export type BotSkill = typeof botSkill.Type;

export type BotRunState = typeof botRunState.Type;

export type BotToolResult = typeof botToolResult.Type;

export const imageLookRequest = Schema.Struct({
  requestId: requestIdentifier,
  actorId: requestIdentifier,
  system: Schema.String.check(Schema.isMaxLength(4000)),
  question: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000)),
  image: imageDataUrl.check(Schema.isMaxLength(6_000_000)),
});

export type ImageLookRequest = typeof imageLookRequest.Type;

export const imageLookResult = Schema.Union([
  Schema.Struct({ status: Schema.Literal("done"), text: Schema.String.check(Schema.isMaxLength(8000)) }),
  Schema.Struct({ status: Schema.Literal("failed") }),
]);

export type ImageLookResult = typeof imageLookResult.Type;

export interface PiBotService {
  startBot(input: BotRunRequest): Promise<{ status: "accepted" | "conflict" | "invalid-request" }>;
  pollBot(input: { requestId: string; waitMs?: number }): Promise<BotRunState>;
  completeBotTool(input: BotToolResult): Promise<{ status: "accepted" | "conflict" | "invalid-request" }>;
  abortBot(input: { requestId: string }): Promise<boolean>;
  describeImage?(input: ImageLookRequest): Promise<ImageLookResult>;
}
