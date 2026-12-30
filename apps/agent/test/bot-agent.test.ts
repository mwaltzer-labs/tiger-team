import { sseReply, textOf, toolContent } from "./gateway.ts";
import * as Schema from "effect/Schema";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { botRunState, unconfirmedWrite } from "@tiger/core/pi-bot";
import { looseStruct } from "@tiger/core/schema";
import { agentWorker, botCaller } from "./modules.ts";
import { claudeCacheRequest, createPromptCacheWarning } from "../src/prompt-cache.ts";

const decodeBotRunState = Schema.decodeUnknownSync(botRunState, { onExcessProperty: "error" });

const decodeReceipt = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literals(["accepted", "conflict", "invalid-request"]) }));

const SCRIPT = `
const [raid, character, craft, skills, docs, namespace, privateTool, privateHits, privateSkills] = await Promise.all([
  searchTools("When is our next raid?", { namespace: "bot", limit: 2 }),
  searchTools("What class is my main?", { namespace: "bot", limit: 2 }),
  searchTools("Who can craft this recipe?", { namespace: "bot", limit: 2 }),
  searchSkills({ query: "raid_schedule", limit: 2 }),
  api("raid_schedule"),
  describeNamespace("bot"),
  describeTool("guild_professions"),
  searchTools("guild_professions"),
  searchSkills({ query: "guild-professions" }),
]);
if (!raid.some(tool => tool.name === "raid_schedule") || !character.some(tool => tool.name === "my_characters") ||
    !craft.some(tool => tool.name === "guild_crafts") || !skills.some(skill => skill.name === "raid-and-roster")) {
  throw Error("Discovery missed a match.");
}
if (!docs.includes("limit?: number") || !namespace.tools.includes("raid_schedule")) throw Error("Discovery missed a tool input.");
if (privateTool !== undefined || namespace.tools.includes("guild_professions") ||
    privateHits.some(tool => tool.name === "guild_professions") || privateSkills.some(skill => skill.name === "guild-professions")) {
  throw Error("Discovery showed an officer entry.");
}
try {
  await tools.guild_professions({});
  throw Error("An officer tool ran.");
} catch (error) {
  if (!String(error).includes("does not exist")) throw error;
}
let hint;
try { await tools.raid_schedules({}); } catch (error) { hint = String(error); }
if (!hint?.includes("Did you mean tools.raid_schedule")) throw Error("The tool name hint is missing.");
const skill = await tools.read_skill({ names: ["raid-and-roster"] });
if (skill !== "Read the raid schedule first.") throw Error("The skill did not load.");
const [raids, roster] = await Promise.all([tools.RaidSchedule({ limit: 2 }), tools.my_characters({})]);
text(raids + " | " + roster);
`;

const gatewayBody = Schema.Struct({
  messages: Schema.Array(looseStruct({ role: Schema.String, content: Schema.optional(Schema.Json), cache_control: Schema.optional(Schema.Json) })),
  tools: Schema.optional(Schema.Array(looseStruct({ function: looseStruct({ name: Schema.String }) }))),
  reasoning_effort: Schema.optional(Schema.Unknown),
  tool_choice: Schema.optional(Schema.Unknown),
  response_format: Schema.optional(Schema.Unknown),
  stream_options: Schema.optional(Schema.Unknown),
  prompt_cache_options: Schema.optional(Schema.Unknown),
});

const decodeGatewayBody = Schema.decodeUnknownSync(gatewayBody);

const decodeNativeGatewayBody = Schema.decodeUnknownSync(Schema.Struct({
  messages: Schema.Array(looseStruct({ role: Schema.String })),
  tools: Schema.optional(Schema.Array(looseStruct({ function: looseStruct({ name: Schema.String }) }))),
  reasoning_effort: Schema.optional(Schema.String),
}));

const decodeApiGatewayBody = Schema.decodeUnknownSync(Schema.Struct({
  messages: Schema.Array(looseStruct({ role: Schema.String, content: Schema.optional(Schema.Unknown) })),
}));

const decodeToolCallBody = Schema.decodeUnknownSync(Schema.Struct({ callId: Schema.String, arguments: Schema.String }));

const decodeJson = Schema.decodeUnknownSync(Schema.Json);

type Seen = typeof gatewayBody.Type;

test("the Claude cache adapter sends unexpected payloads unchanged and logs once", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  const warned = createPromptCacheWarning();

  for (const body of ['{"messages":[{"role":"future_role"}],"tools":[{"type":"future_tool"}]}', "invalid JSON"]) {
    const request = new Request("http://model-gateway.internal/v1/chat/completions", { method: "POST", body });
    const forwarded = await claudeCacheRequest(request, "agent", warned);

    assert.equal(forwarded, request);
    assert.equal(await forwarded.text(), body);
  }

  const line = JSON.stringify({ event: "claude_prompt_cache_skipped", reason: "unexpected_payload" });
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [[line]]);

  await claudeCacheRequest(new Request("http://model-gateway.internal/v1/chat/completions", { method: "POST", body: "invalid JSON" }), "agent", createPromptCacheWarning());
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [[line], [line]], "a fresh group warns once more");
});

test("an agent run offers one codemode tool, runs its script's tool calls together, and answers after one script", { timeout: 60000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tiger-pi-agent-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const seen: Seen[] = [];

  const options = convertV4MiniflareOptions({
    resourcePersistencePath: directory,
    workers: [{
      ...agentWorker(),
      bindings: { MODEL_ID: "claude-sonnet-5-6" },
      serviceBindings: { MODEL_GATEWAY: async (request: Request) => {
        const body = decodeGatewayBody(await request.json());
        seen.push(body);
        const chunk = { id: "test", object: "chat.completion.chunk", created: 0, model: "claude-sonnet-5-6" };
        const final = body.messages.some(message => message.role === "tool") || !body.tools?.length;
        const delta = final ? { role: "assistant", content: "Raid Wednesday. Your main is a priest." } : { role: "assistant", content: "Checking now. The raid is Thursday.", tool_calls: [{ index: 0, id: "model-script-1", type: "function", function: { name: "codemode", arguments: JSON.stringify({ code: SCRIPT }) } }] };
        const first = { ...chunk, choices: [{ index: 0, delta, finish_reason: null }] };
        const last = { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: final ? "stop" : "tool_calls" }] };

        const usage = { ...chunk, choices: [], usage: final
          ? { prompt_tokens: 220, prompt_tokens_details: { cached_tokens: 100 }, completion_tokens: 30 }
          : { prompt_tokens: 120, prompt_tokens_details: { cached_tokens: 30, cache_write_tokens: 8 }, completion_tokens: 19 } };

        return new Response(`data: ${JSON.stringify(first)}\n\ndata: ${JSON.stringify(last)}\n\ndata: ${JSON.stringify(usage)}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
      } },
      outboundService: async () => { throw new Error("Public model access is closed."); },
    }, botCaller],
  });

  let runtime = new Miniflare(options);
  let caller = await runtime.getWorker("caller");
  const call = async (path: string, value: Schema.Json) => (await caller.fetch(`https://test/${path}`, { method: "POST", body: JSON.stringify(value) })).json();
  const tool = (name: string) => ({ name, description: `Read ${name}.`, parameters: { type: "object", properties: {}, additionalProperties: false } });
  const budget = { modelRounds: 20, toolCalls: 64, elapsedMs: 60_000 };

  const input = {
    requestId: "agent-1", actorId: "member-1", system: "You are the guild bot. Talk like a guildmate.",
    prompt: JSON.stringify({ caller: "CallerOne", now: "2026-12-10T19:00:00Z", channel: "ChannelOne", roster: "RosterOne", emojis: "EmojiOne", memory: "MemoryOne", message: "When is the raid and who am I?" }),
    mode: "agent", reportUsage: true, budget,
    skills: [{ name: "raid-and-roster", description: "Find when the next raid is.", tools: ["raid_schedule"] }],
    tools: [
      { name: "raid_schedule", description: "Read the next raid times.", parameters: { type: "object", properties: { limit: { type: "number", maximum: 10 } } } },
      { ...tool("my_characters"), description: "Read the class of my main character." },
      { ...tool("guild_crafts"), description: "Find who can craft a recipe." },
      { name: "read_skill", description: "Load skills by name.", parameters: { type: "object", properties: { names: { type: "array", items: { type: "string" } } }, required: ["names"] } },
    ],
  };

  try {
    assert.equal(decodeReceipt(await call("start", input)).status, "accepted");
    let together = 0;
    let restarted = false;
    let state = decodeBotRunState(await call("poll", { requestId: input.requestId }));

    for (let attempt = 0; attempt < 400 && state.status === "running"; attempt++) {
      if (state.calls.length > 0) {
        together = Math.max(together, state.calls.length);

        if (state.calls.length === 2 && !restarted) {
          await runtime.dispose();
          runtime = new Miniflare(options);
          caller = await runtime.getWorker("caller");
          restarted = true;
          const recovered = decodeBotRunState(await call("poll", { requestId: input.requestId }));

          assert.deepEqual(recovered, state);
        }

        const results = new Map([["raid_schedule", "Wednesday 8pm"], ["my_characters", "Priest main"], ["read_skill", "Read the raid schedule first."]]);

        for (const pending of state.calls) {
          const text = results.get(pending.name);

          assert.ok(text, "only the selected tools run");
          assert.equal(decodeReceipt(await call("complete", { requestId: input.requestId, callId: pending.callId, text, isError: false })).status, "accepted");
        }
      }

      await new Promise(resolve => setTimeout(resolve, 25));
      state = decodeBotRunState(await call("poll", { requestId: input.requestId }));
    }

    assert.match(JSON.stringify(seen[1]?.messages), /Wednesday 8pm \| Priest main/u);
    assert.equal(state.status, "done");
    assert.equal(state.text, "Raid Wednesday. Your main is a priest.");
    assert.ok(state.usage);
    assert.deepEqual(state.usage, {
      model: "claude-sonnet-5-6", modelRounds: 2, toolCalls: 3, elapsedMs: state.usage.elapsedMs, outcome: "reply",
      inputTokens: 340, cachedInputTokens: 130, cacheWriteTokens: 8, outputTokens: 49,
    });
    assert.ok(state.usage.elapsedMs > 0);
    assert.deepEqual(decodeBotRunState(await call("poll", { requestId: input.requestId })), state);
    assert.ok(seen.every(turn => JSON.stringify(turn.stream_options) === '{"include_usage":true}'));
    assert.equal(together, 2, "both tool calls of the script were requested together");
    assert.equal(restarted, true, "the script recovered its search and schema after a restart");
    assert.equal(seen.length, 2, "two model rounds: one script, then the answer");
    const [first, second] = seen;
    assert.ok(first && second);
    assert.deepEqual(first.tools?.map(tool => tool.function.name), ["codemode"]);
    assert.equal(first.reasoning_effort, "high");
    assert.equal(first.tool_choice, undefined);
    assert.equal(first.response_format, undefined);
    assert.deepEqual(first.prompt_cache_options, { mode: "explicit" });
    assert.deepEqual(first.tools?.at(-1)?.cache_control, { type: "ephemeral", ttl: "1h" });
    assert.deepEqual(first.messages.flatMap(message => message.cache_control === undefined ? [] : [message.role]), ["system"]);
    assert.deepEqual(second.messages.flatMap(message => message.cache_control === undefined ? [] : [message.role]), ["system", "tool"]);
    assert.deepEqual(second.messages.at(-1)?.cache_control, { type: "ephemeral", ttl: "5m" });
    const system = first.messages.find(message => message.role === "system");

    assert.deepEqual(system?.cache_control, { type: "ephemeral", ttl: "1h" });
    assert.match(JSON.stringify(system), /searchSkills/u);
    assert.doesNotMatch(JSON.stringify(system), /raid_schedule|raid-and-roster|Tool requests do not execute changes|Return only the requested answer or JSON plan/u);

    const capped = {
      ...input, requestId: "agent-capped", actorId: "member-2", budget: { ...budget, modelRounds: 2, toolCalls: 1 },
      prompt: JSON.stringify({ caller: "CallerTwo", now: "2026-12-10T20:00:00Z", channel: "ChannelTwo", roster: "RosterTwo", emojis: "EmojiTwo", memory: "MemoryTwo", message: "What is my class?" }),
      tools: [tool("officer_tool"), ...input.tools.toReversed()],
      skills: [{ name: "officer-skill", description: "Read officer data.", tools: ["officer_tool"] }, ...input.skills],
    };

    assert.equal(decodeReceipt(await call("start", capped)).status, "accepted");
    state = decodeBotRunState(await call("poll", { requestId: capped.requestId }));

    for (let attempt = 0; attempt < 400 && state.status === "running"; attempt++) {
      assert.ok(state.calls.length <= 1);

      for (const pending of state.calls) await call("complete", { requestId: capped.requestId, callId: pending.callId, text: "Read the raid schedule first.", isError: false });

      await new Promise(resolve => setTimeout(resolve, 25));
      state = decodeBotRunState(await call("poll", { requestId: capped.requestId }));
    }

    assert.equal(state.status, "done");
    const [, , other, final] = seen;

    assert.ok(other && final);
    assert.deepEqual(other.messages.map(message => message.role), ["system", "user"]);
    assert.match(JSON.stringify(final.messages), /The tool limit of this run is reached/u);
    assert.match(JSON.stringify(final.messages.at(-1)), /last model turn of this run/u);
    assert.equal(final.tool_choice, "none");

    const prefix = (body: Seen) => {
      const [system, user] = body.messages;
      assert.ok(Array.isArray(user?.content));
      assert.deepEqual(user.content[0], { type: "text", text: "Use the request data below to answer the current member.", cache_control: { type: "ephemeral", ttl: "5m" } });
      assert.doesNotMatch(JSON.stringify(user.content.slice(1)), /cache_control/u);

      return Buffer.from(JSON.stringify([body.tools, system, user.content[0]]));
    };

    const cached = prefix(first);

    assert.deepEqual(cached, prefix(second));
    assert.deepEqual(cached, prefix(other));
    assert.deepEqual(cached, prefix(final));
    assert.doesNotMatch(cached.toString(), /Caller(One|Two)|2026-12-10T|Channel(One|Two)|Roster(One|Two)|Emoji(One|Two)|Memory(One|Two)|When is the raid|What is my class/u);
    assert.match(JSON.stringify(first.messages[1]), /CallerOne.*19:00.*When is the raid/u);
    assert.match(JSON.stringify(other.messages[1]), /CallerTwo.*20:00.*What is my class/u);
    assert.equal(state.limit, "tools");
    assert.equal(state.usage?.outcome, "budget");
    assert.equal(state.usage?.toolCalls, 1);

    const judge = { requestId: "eval-judge", actorId: "agent-eval", model: "claude-opus-5-6", system: "Grade this reply.", prompt: "Use the rubric.", privateModelOnly: true, tools: [] };
    assert.equal(decodeReceipt(await call("start", judge)).status, "accepted");

    let judged = decodeBotRunState(await call("poll", { requestId: judge.requestId }));

    for (let attempt = 0; attempt < 400 && judged.status === "running"; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 25));
      judged = decodeBotRunState(await call("poll", { requestId: judge.requestId }));
    }

    assert.equal(judged.status, "done");
    const judgeTurn = seen.at(-1);
    assert.match(JSON.stringify(judgeTurn?.messages), /Grade this reply/u);
    assert.deepEqual(judgeTurn?.prompt_cache_options, { mode: "explicit" });
    assert.doesNotMatch(JSON.stringify(judgeTurn?.messages), /cache_control/u);
  } finally {
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

const PACKAGE_DOCUMENTED_CLOUDFLARE_SECONDS_PER_POLL = 10 / 100_000;

const RUNAWAY_SCRIPTS = [
  { name: "computes", code: "while (true) {}", measuredCpuPerPollVersusEmptyLoop: 1 },
  { name: "waits on the clock", code: "const end = Date.now() + 48000; while (Date.now() < end) {}", measuredCpuPerPollVersusEmptyLoop: 55 },
] as const;

for (const { name, code, measuredCpuPerPollVersusEmptyLoop } of RUNAWAY_SCRIPTS) test(`a script that ${name} without end fails inside the CPU limit of its object, and the run still answers`, { timeout: 60000 }, async (t) => {
  const DURABLE_OBJECT_CPU_LIMIT_SECONDS = 30;
  const directory = await mkdtemp(join(tmpdir(), "tiger-pi-runaway-"));
  const toolResults: string[] = [];

  const runtime = new Miniflare(convertV4MiniflareOptions({
    resourcePersistencePath: directory,
    workers: [{
      ...agentWorker(),
      bindings: { MODEL_ID: "claude-sonnet-5-6" },
      serviceBindings: { MODEL_GATEWAY: async (request: Request) => {
        const results = decodeApiGatewayBody(await request.json()).messages.filter(message => message.role === "tool");
        toolResults.push(...results.map(message => JSON.stringify(message.content)));

        if (results.length > 0) return sseReply({ role: "assistant", content: "That took too long to work out." }, "stop");

        return sseReply({ role: "assistant", tool_calls: [{ index: 0, id: "script-runaway", type: "function", function: { name: "codemode", arguments: JSON.stringify({ code }) } }] }, "tool_calls");
      } },
      outboundService: async () => { throw new Error("Public model access is closed."); },
    }, botCaller],
  }));

  t.after(async () => {
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  });

  const caller = await runtime.getWorker("caller");
  const call = async (path: string, value: Schema.Json) => (await caller.fetch(`https://test/${path}`, { method: "POST", body: JSON.stringify(value) })).json();
  const requestId = "agent-runaway-1";
  const input = { requestId, actorId: "member-1", system: "You are the guild bot.", prompt: "Go.", mode: "agent", budget: { modelRounds: 5, toolCalls: 5, elapsedMs: 50_000 }, tools: [] };

  assert.equal(decodeReceipt(await call("start", input)).status, "accepted");
  let state = decodeBotRunState(await call("poll", { requestId }));

  for (let attempt = 0; attempt < 400 && state.status === "running"; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 100));
    state = decodeBotRunState(await call("poll", { requestId }));
  }

  const polls = Number(/exceeded its interrupt budget of (\d+)/u.exec(toolResults.join(" "))?.[1]);
  assert.ok(polls * measuredCpuPerPollVersusEmptyLoop * PACKAGE_DOCUMENTED_CLOUDFLARE_SECONDS_PER_POLL < DURABLE_OBJECT_CPU_LIMIT_SECONDS, `${polls} polls end the script before the object is reset`);
  assert.deepEqual(state, { status: "done", text: "That took too long to work out." });
});

test("an agent run can use native tool calls when code mode is off, and a run without a mode keeps its old rules", { timeout: 60000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tiger-pi-native-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const seen: { tools: string[]; effort: string | undefined; system: string }[] = [];

  const options = convertV4MiniflareOptions({
    resourcePersistencePath: directory,
    workers: [{
      ...agentWorker(),
      bindings: { MODEL_ID: "claude-sonnet-5-6" },
      serviceBindings: { MODEL_GATEWAY: async (request: Request) => {
        const body = decodeNativeGatewayBody(await request.json());
        seen.push({ tools: (body.tools ?? []).map(tool => tool.function.name), effort: body.reasoning_effort, system: JSON.stringify(body.messages.filter(message => message.role === "system")) });
        const chunk = { id: "test", object: "chat.completion.chunk", created: 0, model: "claude-sonnet-5-6" };
        const first = { ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: "Hello there." }, finish_reason: null }] };
        const last = { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };

        return new Response(`data: ${JSON.stringify(first)}\n\ndata: ${JSON.stringify(last)}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
      } },
      outboundService: async () => { throw new Error("Public model access is closed."); },
    }, botCaller],
  });

  const runtime = new Miniflare(options);
  const caller = await runtime.getWorker("caller");
  const call = async (path: string, value: Schema.Json) => (await caller.fetch(`https://test/${path}`, { method: "POST", body: JSON.stringify(value) })).json();
  const parameters = { type: "object", properties: {}, additionalProperties: false };

  const tools = [
    { name: "raid_schedule", description: "Read raids.", parameters },
    { name: "guild_crafts", description: "Read crafts.", parameters },
  ];

  const run = async (requestId: string, extra: Record<string, Schema.Json>) => {
    const system = "You are the guild bot.\n\nShared skill index\n- raid-and-roster: Read raid times.";

    assert.equal(decodeReceipt(await call("start", { requestId, actorId: "member-1", system, prompt: "Hi", tools, ...extra })).status, "accepted");

    for (let attempt = 0; attempt < 200; attempt++) {
      const state = decodeBotRunState(await call("poll", { requestId }));

      if (state.status !== "running") return state;
      await new Promise(resolve => setTimeout(resolve, 25));
    }

    throw new Error("The run did not end.");
  };

  try {
    const skills = [
      { name: "raid-and-roster", description: "Read raid times.", tools: ["raid_schedule"] },
      { name: "crafts", description: "Read crafts.", tools: ["guild_crafts"] },
    ];

    assert.deepEqual(await run("native-1", { mode: "agent", codemode: false, thinking: "high", skills }), { status: "done", text: "Hello there." });
    assert.deepEqual(seen[0]?.tools, ["guild_crafts", "raid_schedule"], "native tools reach Claude in name order");
    assert.equal(seen[0]?.effort, "high");
    assert.equal([...String(seen[0]?.system).matchAll(/raid-and-roster: Read raid times\./gu)].length, 1);
    assert.match(seen[0]?.system ?? "", /crafts: Read crafts/u);
    assert.doesNotMatch(seen[0]?.system ?? "", /Tool requests do not execute changes/u);

    assert.deepEqual(await run("old-1", {}), { status: "done", text: "Hello there." });
    assert.equal(seen[1]?.effort, "low", "a run without a mode keeps the low level");
    assert.match(seen[1]?.system ?? "", /Tool requests do not execute changes/u, "and its old system text");
  } finally {
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

test("an agent run with a tool API calls it with the run token, once for each call, and the bot serves nothing", { timeout: 60000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tiger-pi-api-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const requests: { url: string; authorization: string | null; callId: string; arguments: string }[] = [];
  const toolResults: string[] = [];
  let flaky = 0;

  const options = convertV4MiniflareOptions({
    resourcePersistencePath: directory,
    workers: [{
      ...agentWorker(),
      bindings: { MODEL_ID: "claude-sonnet-5-6" },
      serviceBindings: { MODEL_GATEWAY: async (request: Request) => {
        const body = decodeApiGatewayBody(await request.json());
        const results = body.messages.filter(message => message.role === "tool");
        toolResults.push(...results.map(message => JSON.stringify(message.content)));
        const chunk = { id: "test", object: "chat.completion.chunk", created: 0, model: "claude-sonnet-5-6" };
        const script = "const [a, b, c, d] = await Promise.allSettled([tools.raid_schedule({}), tools.channel_create({}), tools.my_characters({}), tools.remind_me({})]);\ntext([a, b, c, d].map(item => item.status === \"fulfilled\" ? item.value : String(item.reason)).join(' | '));";
        const delta = results.length > 0 ? { role: "assistant", content: "Done." } : { role: "assistant", tool_calls: [{ index: 0, id: "model-script-1", type: "function", function: { name: "codemode", arguments: JSON.stringify({ code: script }) } }] };
        const first = { ...chunk, choices: [{ index: 0, delta, finish_reason: null }] };
        const last = { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: results.length > 0 ? "stop" : "tool_calls" }] };

        return new Response(`data: ${JSON.stringify(first)}\n\ndata: ${JSON.stringify(last)}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
      } },
      outboundService: async (request: Request) => {
        const call = decodeToolCallBody(await request.json());
        requests.push({ url: request.url, authorization: request.headers.get("authorization"), callId: call.callId, arguments: call.arguments });

        if (request.url.endsWith("/write/remind_me")) return new Response("unavailable", { status: 502 });

        if (request.url.endsWith("/write/channel_create")) return Response.json({ text: JSON.stringify({ error: "Only a current officer or the GM can use this tool." }), isError: true }, { status: 403 });

        if (request.url.endsWith("/read/my_characters") && flaky++ === 0) return new Response("down", { status: 503 });

        return Response.json({ text: request.url.endsWith("/read/my_characters") ? "Priest main" : "Wednesday 8pm", isError: false });
      },
    }, botCaller],
  });

  const runtime = new Miniflare(options);
  const caller = await runtime.getWorker("caller");
  const call = async (path: string, value: Schema.Json) => (await caller.fetch(`https://test/${path}`, { method: "POST", body: JSON.stringify(value) })).json();
  const tool = (name: string, access: "read" | "write") => ({ name, description: `Use ${name}.`, parameters: { type: "object", properties: {}, additionalProperties: false }, access });
  const input = { requestId: "agent-api-1", actorId: "member-1", system: "You are the guild bot.", prompt: "Go.", mode: "agent", budget: { modelRounds: 20, toolCalls: 64, elapsedMs: 60_000 }, toolApi: { url: "http://bot.test/agent-tools", token: "run-token-1" }, tools: [tool("raid_schedule", "read"), tool("channel_create", "write"), tool("my_characters", "read"), tool("remind_me", "write")] };

  try {
    assert.equal(decodeReceipt(await call("start", input)).status, "accepted");
    let state = decodeBotRunState(await call("poll", { requestId: input.requestId }));
    let served = 0;

    for (let attempt = 0; attempt < 400 && state.status === "running"; attempt++) {
      served += state.calls.length;
      await new Promise(resolve => setTimeout(resolve, 25));
      state = decodeBotRunState(await call("poll", { requestId: input.requestId }));
    }

    assert.deepEqual(state, { status: "done", text: "Done." });
    assert.equal(served, 0, "the bot is asked to serve no call");
    const urls = requests.map(item => item.url).sort();
    assert.deepEqual(urls, [
      "http://bot.test/agent-tools/read/my_characters",
      "http://bot.test/agent-tools/read/my_characters",
      "http://bot.test/agent-tools/read/raid_schedule",
      "http://bot.test/agent-tools/write/channel_create",
      "http://bot.test/agent-tools/write/remind_me",
    ], "each tool goes to the family of its access");
    assert.ok(requests.every(item => item.authorization === "Bearer run-token-1"), "every call carries the run token");
    const mine = requests.filter(item => item.url.endsWith("/my_characters"));
    assert.equal(mine.length, 2, "a 503 is tried once more");
    assert.equal(new Set(mine.map(item => item.callId)).size, 1, "with the same call ID");
    assert.equal(requests.filter(item => item.url.endsWith("/raid_schedule")).length, 1);
    assert.equal(requests.filter(item => item.url.endsWith("/remind_me")).length, 1, "a lost reply must not repeat a write");
    assert.match(toolResults.join(" "), /could not confirm the change/u);
    assert.match(toolResults.join(" "), /Only a current officer or the GM/u, "a refusal comes back to the model as a tool error");
  } finally {
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

const settledEntry = Schema.Struct({ status: Schema.Literals(["fulfilled", "rejected"]), value: Schema.String });

const decodeSettledRecord = Schema.decodeUnknownSync(Schema.Record(Schema.String, settledEntry));

const decodeSettledPair = Schema.decodeUnknownSync(Schema.Struct({ write: settledEntry, read: settledEntry }));

const decodeToolGatewayBody = Schema.decodeUnknownSync(Schema.Struct({
  messages: Schema.Array(looseStruct({ role: Schema.String, content: Schema.optional(Schema.NullOr(toolContent)) })),
}));

function scriptPayload(output: string | undefined): Schema.Json {
  const line = output?.split("\n").find(entry => entry.startsWith("OUTCOMES:"));

  assert.ok(line !== undefined, `expected OUTCOMES line in ${output}`);

  return decodeJson(JSON.parse(line.slice("OUTCOMES:".length)));
}

test("a tool API write marks malformed 200, proxy, 5xx and dropped replies unconfirmed once while keeping structured refusals", { timeout: 60000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tiger-pi-write-reply-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const counts = new Map<string, number>();
  let toolText: string | undefined;

  const cases: readonly {
    readonly name: string;
    readonly access: "read" | "write";
    readonly reply: () => Response;
    readonly status: "fulfilled" | "rejected";
    readonly expected: string;
    readonly unconfirmed: boolean;
  }[] = [
    { name: "write_html_200", access: "write", reply: () => new Response("<html>ok</html>", { status: 200, headers: { "content-type": "text/html" } }), status: "rejected", expected: unconfirmedWrite.text, unconfirmed: true },
    { name: "write_shape_200", access: "write", reply: () => Response.json({ ok: true }, { status: 200 }), status: "rejected", expected: unconfirmedWrite.text, unconfirmed: true },
    { name: "write_missing_flag", access: "write", reply: () => Response.json({ text: "Saved." }, { status: 200 }), status: "rejected", expected: unconfirmedWrite.text, unconfirmed: true },
    { name: "write_proxy_html", access: "write", reply: () => new Response("<html>blocked</html>", { status: 403, headers: { "content-type": "text/html" } }), status: "rejected", expected: unconfirmedWrite.text, unconfirmed: true },
    { name: "write_proxy_json", access: "write", reply: () => Response.json({ error: "The run token is not valid." }, { status: 401 }), status: "rejected", expected: unconfirmedWrite.text, unconfirmed: true },
    { name: "write_server_500", access: "write", reply: () => Response.json({ text: JSON.stringify({ error: "Upstream failed." }), isError: true }, { status: 500 }), status: "rejected", expected: unconfirmedWrite.text, unconfirmed: true },
    { name: "write_network_drop", access: "write", reply: () => { throw new Error("connection reset"); }, status: "rejected", expected: unconfirmedWrite.text, unconfirmed: true },
    { name: "write_refused_403", access: "write", reply: () => Response.json({ text: JSON.stringify({ error: "Only a current officer or the GM can use this tool." }), isError: true }, { status: 403 }), status: "rejected", expected: "Only a current officer or the GM can use this tool.", unconfirmed: false },
    { name: "write_refused_409", access: "write", reply: () => Response.json({ text: JSON.stringify({ error: "The run is closed." }), isError: true }, { status: 409 }), status: "rejected", expected: "The run is closed.", unconfirmed: false },
    { name: "write_refused_200", access: "write", reply: () => Response.json({ text: JSON.stringify({ error: "Read this item first." }), isError: true }, { status: 200 }), status: "rejected", expected: "Read this item first.", unconfirmed: false },
    { name: "write_false_flag_403", access: "write", reply: () => Response.json({ text: "Not allowed.", isError: false }, { status: 403 }), status: "rejected", expected: "Not allowed.", unconfirmed: false },
    { name: "write_ok", access: "write", reply: () => Response.json({ text: "Saved reminder.", isError: false }, { status: 200 }), status: "fulfilled", expected: "Saved reminder.", unconfirmed: false },
    { name: "read_html_200", access: "read", reply: () => new Response("<html>ok</html>", { status: 200 }), status: "rejected", expected: "The tool returned no data.", unconfirmed: false },
    { name: "read_proxy_403", access: "read", reply: () => new Response("<html>blocked</html>", { status: 403 }), status: "rejected", expected: "The tool was refused (403).", unconfirmed: false },
  ];

  const byName = new Map(cases.map(entry => [entry.name, entry]));
  const names = cases.map(entry => entry.name);
  const script = `const names = ${JSON.stringify(names)};\nconst items = await Promise.allSettled(names.map(name => tools[name]({})));\ntext("OUTCOMES:" + JSON.stringify(Object.fromEntries(names.map((name, index) => [name, { status: items[index].status, value: items[index].status === "fulfilled" ? items[index].value : String(items[index].reason) }]))));`;

  const options = convertV4MiniflareOptions({
    resourcePersistencePath: directory,
    workers: [{
      ...agentWorker(),
      bindings: { MODEL_ID: "claude-sonnet-5-6" },
      serviceBindings: { MODEL_GATEWAY: async (request: Request) => {
        const body = decodeToolGatewayBody(await request.json());
        const toolMessage = body.messages.find(message => message.role === "tool");

        if (toolMessage !== undefined) {
          toolText = textOf(toolMessage.content);

          return sseReply({ role: "assistant", content: "Done." }, "stop");
        }

        return sseReply({ role: "assistant", tool_calls: [{ index: 0, id: "script-writes", type: "function", function: { name: "codemode", arguments: JSON.stringify({ code: script }) } }] }, "tool_calls");
      } },
      outboundService: async (request: Request) => {
        decodeToolCallBody(await request.json());
        const name = new URL(request.url).pathname.split("/").at(-1) ?? "";
        counts.set(name, (counts.get(name) ?? 0) + 1);
        const entry = byName.get(name);

        if (entry === undefined) throw new Error(`Unexpected tool ${name}`);

        return entry.reply();
      },
    }, botCaller],
  });

  const runtime = new Miniflare(options);
  const caller = await runtime.getWorker("caller");
  const call = async (path: string, value: Schema.Json) => (await caller.fetch(`https://test/${path}`, { method: "POST", body: JSON.stringify(value) })).json();

  const input = {
    requestId: "agent-write-replies", actorId: "member-1", system: "You are the guild bot.", prompt: "Run the writes.",
    mode: "agent", budget: { modelRounds: 10, toolCalls: 64, elapsedMs: 60_000 },
    toolApi: { url: "http://bot.test/agent-tools", token: "run-token-writes" },
    tools: cases.map(entry => ({ name: entry.name, description: `Use ${entry.name}.`, parameters: { type: "object", properties: {}, additionalProperties: false }, access: entry.access })),
  };

  try {
    assert.equal(decodeReceipt(await call("start", input)).status, "accepted");
    let state = decodeBotRunState(await call("poll", { requestId: input.requestId }));

    for (let attempt = 0; attempt < 400 && state.status === "running"; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 25));
      state = decodeBotRunState(await call("poll", { requestId: input.requestId }));
    }

    assert.deepEqual(state, { status: "done", text: "Done." });
    const outcomes = decodeSettledRecord(scriptPayload(toolText));

    for (const entry of cases) {
      assert.equal(counts.get(entry.name), 1, `${entry.name} runs once`);
      const outcome = outcomes[entry.name];
      assert.ok(outcome, `${entry.name} recorded an outcome`);
      assert.equal(outcome.status, entry.status, `${entry.name} settled as ${entry.status}`);
      assert.ok(outcome.value.includes(entry.expected), `${entry.name} value (${outcome.value}) includes expected text`);

      if (!entry.unconfirmed) assert.doesNotMatch(outcome.value, /could not confirm/u, `${entry.name} keeps its own reply`);
    }
  } finally {
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

test("an agent codemode run does not replay an in-flight tool API write after restart, while a paired read reruns", { timeout: 60000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tiger-pi-write-restart-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sent: { readonly name: string; readonly callId: string; readonly afterRestart: boolean }[] = [];
  const releases: (() => void)[] = [];
  let restarted = false;
  let toolText: string | undefined;
  let markReady: () => void = () => {};

  const bothInFlight = new Promise<void>(resolve => { markReady = resolve; });
  const script = `const [write, read] = await Promise.allSettled([tools.remind_me({}), tools.raid_schedule({})]);\nconst view = item => ({ status: item.status, value: item.status === "fulfilled" ? item.value : String(item.reason) });\ntext("OUTCOMES:" + JSON.stringify({ write: view(write), read: view(read) }));`;

  const options = convertV4MiniflareOptions({
    resourcePersistencePath: directory,
    workers: [{
      ...agentWorker(),
      bindings: { MODEL_ID: "claude-sonnet-5-6" },
      serviceBindings: { MODEL_GATEWAY: async (request: Request) => {
        const body = decodeToolGatewayBody(await request.json());
        const toolMessage = body.messages.find(message => message.role === "tool");

        if (toolMessage !== undefined) {
          toolText = textOf(toolMessage.content);

          return sseReply({ role: "assistant", content: "Done." }, "stop");
        }

        return sseReply({ role: "assistant", tool_calls: [{ index: 0, id: "script-restart", type: "function", function: { name: "codemode", arguments: JSON.stringify({ code: script }) } }] }, "tool_calls");
      } },
      outboundService: async (request: Request) => {
        const body = decodeToolCallBody(await request.json());
        const name = new URL(request.url).pathname.split("/").at(-1) ?? "";
        sent.push({ name, callId: body.callId, afterRestart: restarted });

        if (!restarted) {
          if (sent.some(item => item.name === "remind_me") && sent.some(item => item.name === "raid_schedule")) markReady();

          return new Promise<Response>((_, reject) => {
            const drop = () => reject(new Error("runtime stopped"));
            releases.push(drop);
            request.signal.addEventListener("abort", drop, { once: true });
          });
        }

        if (name === "raid_schedule") return Response.json({ text: "Wednesday 8pm", isError: false });

        return Response.json({ text: "Replayed write.", isError: false });
      },
    }, botCaller],
  });

  let runtime = new Miniflare(options);
  let caller = await runtime.getWorker("caller");
  const call = async (path: string, value: Schema.Json) => (await caller.fetch(`https://test/${path}`, { method: "POST", body: JSON.stringify(value) })).json();
  const parameters = { type: "object", properties: {}, additionalProperties: false };

  const input = {
    requestId: "agent-write-restart", actorId: "member-1", system: "You are the guild bot.", prompt: "Save and read.",
    mode: "agent", budget: { modelRounds: 10, toolCalls: 64, elapsedMs: 60_000 },
    toolApi: { url: "http://bot.test/agent-tools", token: "run-token-restart" },
    tools: [
      { name: "remind_me", description: "Save a reminder.", parameters, access: "write" },
      { name: "raid_schedule", description: "Read raid times.", parameters, access: "read" },
    ],
  };

  try {
    assert.equal(decodeReceipt(await call("start", input)).status, "accepted");
    await Promise.race([bothInFlight, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("In-flight calls did not arrive.")), 15_000).unref())]);
    await runtime.dispose();
    restarted = true;

    for (const drop of releases) drop();
    runtime = new Miniflare(options);
    caller = await runtime.getWorker("caller");
    let state = decodeBotRunState(await call("poll", { requestId: input.requestId }));

    for (let attempt = 0; attempt < 400 && state.status === "running"; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 25));
      state = decodeBotRunState(await call("poll", { requestId: input.requestId }));
    }

    assert.deepEqual(state, { status: "done", text: "Done." });
    const writes = sent.filter(item => item.name === "remind_me");
    const reads = sent.filter(item => item.name === "raid_schedule");

    assert.equal(writes.length, 1, "an in-flight write must not replay after restart");
    assert.equal(writes[0]?.afterRestart, false);
    assert.equal(reads.length, 2, "an in-flight read runs again after restart");
    assert.deepEqual(reads.map(item => item.afterRestart), [false, true]);
    assert.equal(reads[0]?.callId, reads[1]?.callId, "the read retry keeps its call ID");
    const outcome = decodeSettledPair(scriptPayload(toolText));

    assert.equal(outcome.write.status, "rejected");
    assert.ok(outcome.write.value.includes(unconfirmedWrite.text));
    assert.deepEqual(outcome.read, { status: "fulfilled", value: "Wednesday 8pm" });
  } finally {
    for (const drop of releases) drop();
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a tool API HTTP 200 body stream failure retries a read once with the same callId while a write makes one request and returns unconfirmed", { timeout: 60_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tiger-pi-stream-retry-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let toolText: string | undefined;

  const toolApiScript = `
    const sent = [];
    export default {
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/__sent") return Response.json(sent);
        const body = await request.json();
        const name = url.pathname.split("/").at(-1) ?? "";
        const previous = sent.filter(item => item.name === name).length;
        sent.push({ name, callId: body.callId });
        if (name === "raid_schedule" && previous === 1) {
          return Response.json({ text: "Recovered read.", isError: false });
        }
        let sentChunk = false;
        const stream = new ReadableStream({
          pull(controller) {
            if (!sentChunk) {
              sentChunk = true;
              controller.enqueue(new TextEncoder().encode('{"text":"partial'));
              return;
            }
            controller.error(new Error("stream transport reset"));
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
      },
    };
  `;

  const script = `const [read, write] = await Promise.allSettled([tools.raid_schedule({}), tools.remind_me({})]);\nconst view = item => ({ status: item.status, value: item.status === "fulfilled" ? item.value : String(item.reason) });\ntext("OUTCOMES:" + JSON.stringify({ write: view(write), read: view(read) }));`;

  const options = convertV4MiniflareOptions({
    resourcePersistencePath: directory,
    workers: [{
      ...agentWorker(),
      bindings: { MODEL_ID: "claude-sonnet-5-6" },
      serviceBindings: { MODEL_GATEWAY: async (request: Request) => {
        const body = decodeToolGatewayBody(await request.json());
        const toolMessage = body.messages.find(message => message.role === "tool");

        if (toolMessage !== undefined) {
          toolText = textOf(toolMessage.content);

          return sseReply({ role: "assistant", content: "Done." }, "stop");
        }

        return sseReply({ role: "assistant", tool_calls: [{ index: 0, id: "script-stream-retry", type: "function", function: { name: "codemode", arguments: JSON.stringify({ code: script }) } }] }, "tool_calls");
      } },
      outboundService: "tool-api",
    }, {
      name: "tool-api",
      modules: true,
      compatibilityDate: "2026-10-16",
      script: toolApiScript,
    }, botCaller],
  });

  const runtime = new Miniflare(options);
  const caller = await runtime.getWorker("caller");
  const toolApi = await runtime.getWorker("tool-api");
  const call = async (path: string, value: Schema.Json) => (await caller.fetch(`https://test/${path}`, { method: "POST", body: JSON.stringify(value) })).json();
  const decodeSent = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ name: Schema.String, callId: Schema.String })));
  const parameters = { type: "object", properties: {}, additionalProperties: false };

  const input = {
    requestId: "agent-stream-retry", actorId: "member-1", system: "You are the guild bot.", prompt: "Read and write.",
    mode: "agent", budget: { modelRounds: 10, toolCalls: 64, elapsedMs: 60_000 },
    toolApi: { url: "http://bot.test/agent-tools", token: "run-token-stream" },
    tools: [
      { name: "raid_schedule", description: "Read raid times.", parameters, access: "read" },
      { name: "remind_me", description: "Save a reminder.", parameters, access: "write" },
    ],
  };

  try {
    assert.equal(decodeReceipt(await call("start", input)).status, "accepted");
    let state = decodeBotRunState(await call("poll", { requestId: input.requestId }));

    for (let attempt = 0; attempt < 400 && state.status === "running"; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 25));
      state = decodeBotRunState(await call("poll", { requestId: input.requestId }));
    }

    assert.deepEqual(state, { status: "done", text: "Done." });
    const sent = decodeSent(await (await toolApi.fetch("http://bot.test/__sent")).json());
    const reads = sent.filter(item => item.name === "raid_schedule");
    const writes = sent.filter(item => item.name === "remind_me");

    assert.equal(reads.length, 2);
    assert.equal(reads[0]?.callId, reads[1]?.callId);
    assert.equal(writes.length, 1);

    const outcome = decodeSettledPair(scriptPayload(toolText));
    assert.deepEqual(outcome.read, { status: "fulfilled", value: "Recovered read." });
    assert.equal(outcome.write.status, "rejected");
    assert.ok(outcome.write.value.includes(unconfirmedWrite.text));
  } finally {
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});
