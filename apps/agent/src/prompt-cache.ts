import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { looseStruct, strictFields } from "@tiger/core/schema";

const FIVE_MINUTES = { type: "ephemeral", ttl: "5m" } as const;

const ONE_HOUR = { type: "ephemeral", ttl: "1h" } as const;

export const CLAUDE_CACHE_USER_PREFIX = "Use the request data below to answer the current member.";

const chatMessage = looseStruct({
  role: Schema.String,
  content: Schema.optional(Schema.Unknown),
  cache_control: Schema.optional(Schema.Unknown),
});

const chatTool = looseStruct({
  function: looseStruct({ name: Schema.String }),
  cache_control: Schema.optional(Schema.Unknown),
});

const chatPayloadSchema = looseStruct({
  messages: Schema.Array(chatMessage),
  tools: Schema.optional(Schema.Array(chatTool)),
  prompt_cache_options: Schema.optional(Schema.Unknown),
});

export type ChatPayload = typeof chatPayloadSchema.Type;

export const decodeChatPayload = Schema.decodeUnknownOption(chatPayloadSchema);

const stripPayloadSchema = looseStruct({
  messages: Schema.optional(Schema.Array(Schema.Unknown)),
  tools: Schema.optional(Schema.Array(Schema.Unknown)),
  prompt_cache_options: Schema.optional(Schema.Unknown),
});

export type StripPayload = typeof stripPayloadSchema.Type;

export const decodeStripPayload = Schema.decodeUnknownOption(stripPayloadSchema);

const decodeStripMessage = Schema.decodeUnknownOption(looseStruct({
  role: Schema.optional(Schema.Unknown),
  content: Schema.optional(Schema.Unknown),
  cache_control: Schema.optional(Schema.Unknown),
}));

const decodeStripTool = Schema.decodeUnknownOption(looseStruct({
  cache_control: Schema.optional(Schema.Unknown),
}));

const decodePrefixBlock = Schema.decodeUnknownOption(looseStruct({
  type: Schema.Literal("text"),
  text: Schema.Literal(CLAUDE_CACHE_USER_PREFIX),
  cache_control: Schema.Unknown,
}));

const decodePlainTextBlock = Schema.decodeUnknownOption(Schema.Struct({
  type: Schema.Literal("text"),
  text: Schema.String,
}), strictFields);

function compareToolName(left: typeof chatTool.Type, right: typeof chatTool.Type): number {
  const leftName = left.function.name;
  const rightName = right.function.name;

  return leftName < rightName ? -1 : leftName > rightName ? 1 : 0;
}

export function createPromptCacheWarning(): () => void {
  let warned = false;

  return () => {
    if (warned) return;
    warned = true;
    console.warn(JSON.stringify({ event: "claude_prompt_cache_skipped", reason: "unexpected_payload" }));
  };
}

export function claudeCachePayload(
  checked: ChatPayload,
  mode: "agent" | "off",
) {
  const messages = checked.messages.map(message => ({ ...message }));
  const tools = checked.tools?.map(tool => ({ ...tool }));

  const systemIndex = messages.findLastIndex(message => message.role === "system" || message.role === "developer");
  const userIndex = messages.findIndex(message => message.role === "user");
  const user = userIndex >= 0 ? messages[userIndex] : undefined;
  const rawContent = user?.content;
  const blocks = Predicate.isString(rawContent) ? [{ type: "text", text: rawContent }] : Array.isArray(rawContent) ? rawContent : null;

  if (mode === "agent" && systemIndex >= 0 && user !== undefined && blocks !== null) {
    if (tools !== undefined) {
      tools.sort(compareToolName);
      const lastIndex = tools.length - 1;
      const lastTool = tools[lastIndex];

      if (lastTool !== undefined) tools[lastIndex] = { ...lastTool, cache_control: ONE_HOUR };
    }

    const systemMessage = messages[systemIndex];

    if (systemMessage !== undefined) messages[systemIndex] = { ...systemMessage, cache_control: ONE_HOUR };

    messages[userIndex] = {
      ...user,
      content: [{ type: "text", text: CLAUDE_CACHE_USER_PREFIX, cache_control: FIVE_MINUTES }, ...blocks],
    };

    const tailIndex = messages.length - 1;
    const tail = messages[tailIndex];

    if (tail?.role === "tool") messages[tailIndex] = { ...tail, cache_control: FIVE_MINUTES };
  }

  return { ...checked, messages, tools, prompt_cache_options: { mode: "explicit" } };
}

export function stripClaudeCacheMarkers(raw: StripPayload) {
  const { prompt_cache_options: _cacheOptions, messages: rawMessages, tools: rawTools, ...rest } = raw;

  const messages = rawMessages?.map(entry => {
    const parsed = decodeStripMessage(entry);

    if (Option.isNone(parsed)) return entry;
    const { cache_control: _cacheControl, ...messageRest } = parsed.value;

    if (messageRest.role === "user" && Array.isArray(messageRest.content) && Option.isSome(decodePrefixBlock(messageRest.content[0]))) {
      const remaining = messageRest.content.slice(1);
      const single = remaining.length === 1 ? decodePlainTextBlock(remaining[0]) : Option.none();

      return { ...messageRest, content: Option.isSome(single) ? single.value.text : remaining };
    }

    return messageRest;
  });

  const tools = rawTools?.map(entry => {
    const parsed = decodeStripTool(entry);

    if (Option.isNone(parsed)) return entry;
    const { cache_control: _cacheControl, ...toolRest } = parsed.value;

    return toolRest;
  });

  const cleaned = { ...rest };

  if (messages !== undefined) Object.assign(cleaned, { messages });

  if (tools !== undefined) Object.assign(cleaned, { tools });

  return cleaned;
}

export async function claudeCacheRequest(request: Request, mode: "agent" | "off", warn: () => void = createPromptCacheWarning()): Promise<Request> {
  const rawBody = await request.clone().text().catch(() => null);

  if (rawBody === null) {
    warn();

    return request;
  }

  let parsedJson: unknown;

  try {
    parsedJson = JSON.parse(rawBody);
  } catch {
    warn();

    return request;
  }

  const checked = decodeChatPayload(parsedJson);

  if (Option.isNone(checked)) {
    warn();

    return request;
  }

  const tagged = claudeCachePayload(checked.value, mode);
  const headers = new Headers(request.headers);
  headers.delete("Content-Length");

  return new Request(request, { method: "POST", headers, body: JSON.stringify(tagged) });
}
