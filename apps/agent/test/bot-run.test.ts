import { sseReply, textOf, toolContent } from "./gateway.ts";
import * as Schema from "effect/Schema";
import assert from "node:assert/strict";
import { OUTPUT_TOKENS } from "@tiger/core/text-model";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { botRunState, TOOL_RESULT_BYTES, unconfirmedWrite } from "@tiger/core/pi-bot";
import { looseStruct } from "@tiger/core/schema";
import { BotRunLimitReached } from "../src/bot-run-limit.ts";
import { agentWorker, botCaller } from "./modules.ts";

const decodeBotRunState = Schema.decodeUnknownSync(botRunState, { onExcessProperty: "error" });

const decodeReceipt = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literals(["accepted", "conflict", "invalid-request"]) }));

const decodeJson = Schema.decodeUnknownSync(Schema.Json);

const decodeImagePayload = Schema.decodeUnknownSync(Schema.Struct({ messages: Schema.Array(Schema.Struct({ role: Schema.String, content: Schema.Json })) }));

const isImagePart = Schema.is(Schema.Struct({ type: Schema.Literal("image_url"), image_url: Schema.Struct({ url: Schema.String }) }));

const decodeToolGateway = Schema.decodeUnknownSync(Schema.Struct({
  max_tokens: Schema.Finite,
  tool_choice: Schema.optional(Schema.Unknown),
  tools: Schema.optional(Schema.Unknown),
  messages: Schema.Array(Schema.Struct({ role: Schema.String, content: Schema.optional(Schema.Unknown) })),
}));

const decodeBudgetGateway = Schema.decodeUnknownSync(Schema.Struct({
  tools: Schema.optional(Schema.Unknown),
  messages: Schema.optional(Schema.Array(Schema.Struct({ role: Schema.String, content: Schema.optional(Schema.Unknown) }))),
}));

const decodeRoleGateway = Schema.decodeUnknownSync(Schema.Struct({ messages: Schema.Array(looseStruct({ role: Schema.String })) }));

const decodeToolCallBody = Schema.decodeUnknownSync(Schema.Struct({ callId: Schema.String, arguments: Schema.String }));

test("the Claude proxy receives Discord attachments as image blocks", { timeout: 30_000 }, () => checkImageRun(false));

test("an image stream error retries once with text", { timeout: 30_000 }, () => checkImageRun(true));

async function checkImageRun(failImage: boolean) {
  const url = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII=";
  const captured: Schema.Json[] = [];

  const runtime = new Miniflare(convertV4MiniflareOptions({
    workers: [{
      ...agentWorker(),
      bindings: { MODEL_ID: "claude-sonnet-5-6" },
      serviceBindings: { MODEL_GATEWAY: async (request: Request) => {
        captured.push(decodeJson(await request.json()));
        const chunk = { id: "one", object: "chat.completion.chunk", created: 0, model: "claude-sonnet-5-6" };
        const headers = { "Content-Type": "text/event-stream" };

        if (failImage && captured.length === 1) {
          const partial = { ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: "This partial answer must be discarded." }, finish_reason: null }] };

          return new Response(`data: ${JSON.stringify(partial)}\n\ndata: {"error":{"message":"The provider could not read the image."}}\n\n`, { headers });
        }

        const body = { ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: "Here is my answer." }, finish_reason: "stop" }] };

        return new Response(`data: ${JSON.stringify(body)}\n\ndata: [DONE]\n\n`, { headers });
      } },
      outboundService: async () => { throw new Error("Public model access is closed."); },
    }, botCaller],
  }));

  try {
    const caller = await runtime.getWorker("caller");
    const requestId = "image-request";

    const call = async (path: string, value: Schema.Json) =>
      (await caller.fetch(`https://test/${path}`, { method: "POST", body: JSON.stringify(value) })).json();

    const input = { requestId, actorId: "member", mode: "agent", codemode: false, system: "Read the image.", prompt: "What is in this image?", images: [{ handle: "image1", url }], tools: [] };
    const start = await call("start", input);
    assert.equal(decodeReceipt(start).status, "accepted");
    assert.equal(decodeReceipt(await call("start", { ...input, images: [{ handle: "image1", url: url.replace("iVBOR", "iVBOS") }] })).status, "conflict", "another image is another request");
    assert.equal(decodeReceipt(await call("start", input)).status, "accepted", "the same request is acknowledged again");

    let done = false;

    for (let attempt = 0; attempt < 150; attempt++) {
      const reply = decodeBotRunState(await call("poll", { requestId }));

      if (reply.status !== "running") {
        assert.deepEqual(reply, { status: "done", text: "Here is my answer." });
        done = true;
        break;
      }

      await new Promise(resolve => setTimeout(resolve, 50));
    }

    assert.equal(done, true);
    const payload = decodeImagePayload(captured[0]);
    const user = payload.messages.find(message => message.role === "user");
    assert.ok(Array.isArray(user?.content));
    assert.ok(user.content.some(part => JSON.stringify(part).includes("What is in this image?")));
    assert.ok(user.content.some(part => isImagePart(part) && part.image_url.url === url));
    assert.equal(captured.length, failImage ? 2 : 1);

    if (failImage) {
      const text = JSON.stringify(captured[1]);

      assert.match(text, /What is in this image\?/u);
      assert.match(text, /image not shown/u);
      assert.doesNotMatch(text, /image_url/u);
    }
  } finally {
    await runtime.dispose();
  }
}

test("Pi requests a bot read, recovers it after restart, and commits its result once", { timeout: 60000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tiger-pi-tools-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let modelCalls = 0;

  const options = convertV4MiniflareOptions({
    resourcePersistencePath: directory,
    workers: [{
      ...agentWorker(),
      bindings: { MODEL_ID: "opencode-go/glm-5.3-flash" },
      serviceBindings: { MODEL_GATEWAY: async (request: Request) => {
        assert.equal(request.headers.has("Authorization"), false);
        const body = decodeToolGateway(await request.json());
        modelCalls++;
        assert.equal(body.max_tokens, OUTPUT_TOKENS);
        const final = body.messages.some(message => message.role === "tool");

        if (final) assert.match(JSON.stringify(body.messages), /Next raid/u);
        else assert.deepEqual(body.tool_choice, { type: "function", function: { name: "raid_schedule" } });
        const chunk = { id: "test", object: "chat.completion.chunk", created: 0, model: "glm-5.3-flash" };
        const delta = final ? { role: "assistant", content: "Next raid is tomorrow." } : { role: "assistant", content: "Raids are cancelled all week.", tool_calls: [{ index: 0, id: "model-read-1", type: "function", function: { name: "raid_schedule", arguments: "{}" } }] };
        const first = { ...chunk, choices: [{ index: 0, delta, finish_reason: null }] };
        const last = { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: final ? "stop" : "tool_calls" }] };

        return new Response(`data: ${JSON.stringify(first)}\n\ndata: ${JSON.stringify(last)}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
      } },
      outboundService: async () => { throw new Error("Public model access is closed."); },
    }, botCaller],
  });

  let runtime = new Miniflare(options);
  let caller = await runtime.getWorker("caller");
  const input = { requestId: "answer-event-1", actorId: "member-1", system: "Use the raid tool.", prompt: "When is the raid?", initialTool: "raid_schedule", budget: { modelRounds: 40, toolCalls: 200, elapsedMs: 120_000 }, tools: [{ name: "raid_schedule", description: "Read raids.", parameters: { type: "object", properties: {}, additionalProperties: false } }] };
  const call = async (path: string, value: Schema.Json) => (await caller.fetch(`https://test/${path}`, { method: "POST", body: JSON.stringify(value) })).json();
  const poll = async () => decodeBotRunState(await call("poll", { requestId: input.requestId }));

  const until = async (done: (state: typeof botRunState.Type) => boolean) => {
    for (let attempt = 0; attempt < 150; attempt++) {
      const state = await poll();

      if (done(state)) return state;
      await new Promise(resolve => setTimeout(resolve, 50));
    }

    throw new Error("Pi did not reach the expected state.");
  };

  try {
    assert.equal(decodeReceipt(await call("start", input)).status, "accepted");
    const pending = await until(state => state.status === "running" && state.calls.length === 1);
    assert.equal(pending.status, "running");

    if (pending.status !== "running") throw new Error("Expected a tool call.");
    const first = pending.calls[0];
    assert.ok(first);
    assert.equal(first.name, "raid_schedule");
    assert.equal(decodeReceipt(await call("start", { ...input, actorId: "other-member" })).status, "conflict");
    await runtime.dispose();
    runtime = new Miniflare(options);
    caller = await runtime.getWorker("caller");
    const recovered = await until(state => state.status === "running" && state.calls.length === 1);
    assert.deepEqual(recovered, pending);
    assert.equal(decodeReceipt(await call("start", { ...input, budget: { modelRounds: 40, toolCalls: 200, elapsedMs: 90_000 } })).status, "accepted", "a retry with only a new remaining time is the same run");
    assert.equal(decodeReceipt(await call("start", { ...input, system: "New live facts do not replace stored context." })).status, "conflict", "changed system text is a conflict");
    const result = { requestId: input.requestId, callId: first.callId, text: '[{"title":"Next raid"}]', isError: false };
    assert.equal(decodeReceipt(await call("complete", { ...result, callId: "unknown" })).status, "invalid-request");
    assert.equal(decodeReceipt(await call("complete", result)).status, "accepted");
    assert.equal(decodeReceipt(await call("complete", result)).status, "accepted");
    assert.equal(decodeReceipt(await call("complete", { ...result, text: "different" })).status, "conflict");
    const answer = await until(state => state.status !== "running");
    assert.deepEqual(answer, { status: "done", text: "Next raid is tomorrow." }, "an early claim before the tool call is not delivered: the final turn answers after the tool result");
    assert.equal(modelCalls, 2);
    await runtime.dispose();
    runtime = new Miniflare(options);
    caller = await runtime.getWorker("caller");
    assert.deepEqual(await poll(), answer);
    assert.equal(modelCalls, 2);
    await call("abort", { requestId: "aborted-before-start" });
    assert.equal(decodeReceipt(await call("start", { ...input, requestId: "aborted-before-start" })).status, "conflict");
    assert.equal(modelCalls, 2);
  } finally {
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a run with a budget uses its rounds, tool calls and time, names the limit it hit, and a run without one reports none", { timeout: 60000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tiger-pi-budget-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let modelCalls = 0;
  let toolRounds = 0;
  const toolsOffered: boolean[] = [];
  const lastNotice: boolean[] = [];
  let toolLimitSeen = false;
  let firstModelDelayMs = 0;

  const options = convertV4MiniflareOptions({
    resourcePersistencePath: directory,
    workers: [{
      ...agentWorker(),
      bindings: { MODEL_ID: "opencode-go/glm-5.3-flash" },
      serviceBindings: { MODEL_GATEWAY: async (request: Request) => {
        const rawBody = decodeBudgetGateway(await request.json());
        const body = { tools: rawBody.tools, messages: rawBody.messages ?? [] };
        modelCalls++;

        if (modelCalls === 1 && firstModelDelayMs > 0) await new Promise(resolve => setTimeout(resolve, firstModelDelayMs));

        toolsOffered.push(body.tools !== undefined);
        lastNotice.push(JSON.stringify(body.messages).includes("last model turn of this run"));
        toolLimitSeen ||= JSON.stringify(body.messages).includes("The tool limit of this run is reached (1 calls)");
        const asks = modelCalls <= toolRounds;
        const chunk = { id: "test", object: "chat.completion.chunk", created: 0, model: "glm-5.3-flash" };
        const delta = asks ? { role: "assistant", tool_calls: [{ index: 0, id: `model-read-${modelCalls}`, type: "function", function: { name: "raid_schedule", arguments: "{}" } }] } : { role: "assistant", content: "Answer from what I have." };
        const first = { ...chunk, choices: [{ index: 0, delta, finish_reason: null }] };
        const last = { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: asks ? "tool_calls" : "stop" }] };

        return new Response(`data: ${JSON.stringify(first)}\n\ndata: ${JSON.stringify(last)}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
      } },
      outboundService: async () => { throw new Error("Public model access is closed."); },
    }, botCaller],
  });

  const runtime = new Miniflare(options);
  const caller = await runtime.getWorker("caller");
  const call = async (path: string, value: Schema.Json) => (await caller.fetch(`https://test/${path}`, { method: "POST", body: JSON.stringify(value) })).json();
  const tool = { name: "raid_schedule", description: "Read raids.", parameters: { type: "object", properties: {}, additionalProperties: false } };

  const finish = async (requestId: string, extra: Record<string, Schema.Json>) => {
    assert.equal(decodeReceipt(await call("start", { requestId, actorId: "member-1", system: "Use the tool.", prompt: "When is the raid?", tools: [tool], ...extra })).status, "accepted");

    for (let attempt = 0; attempt < 300; attempt++) {
      const state = decodeBotRunState(await call("poll", { requestId }));

      if (state.status !== "running") return state;

      for (const pending of state.calls) await call("complete", { requestId, callId: pending.callId, text: '[{"title":"Next raid"}]', isError: false });
      await new Promise(resolve => setTimeout(resolve, 25));
    }

    throw new Error("The run did not end.");
  };

  try {
    toolRounds = 99;
    modelCalls = 0;
    toolsOffered.length = 0;
    const rounds = await finish("budget-rounds", { budget: { modelRounds: 3, toolCalls: 64, elapsedMs: 60_000 } });

    assert.deepEqual(rounds, { status: "unanswered", limit: "rounds" });
    assert.equal(modelCalls, 3);
    assert.deepEqual(toolsOffered, [true, true, false], "the last round offers no tools");
    assert.deepEqual(lastNotice, [false, false, true], "the model is told on the last round that no tools are left");

    toolRounds = 3;
    modelCalls = 0;
    const tools = await finish("budget-tools", { budget: { modelRounds: 20, toolCalls: 1, elapsedMs: 60_000 } });

    assert.deepEqual(tools, { status: "done", text: "Answer from what I have.", limit: "tools" });
    assert.equal(toolLimitSeen, true, "the refused call gives the model a result that names the limit");

    toolRounds = 1;
    modelCalls = 0;
    assert.deepEqual(await finish("budget-ok", { budget: { modelRounds: 20, toolCalls: 64, elapsedMs: 60_000 } }), { status: "done", text: "Answer from what I have." });
    toolRounds = 99;
    modelCalls = 0;
    assert.deepEqual(await finish("budget-none", {}), { status: "unanswered" });
    assert.equal(modelCalls, 40);

    modelCalls = 0;
    toolRounds = 1;
    toolsOffered.length = 0;
    lastNotice.length = 0;
    firstModelDelayMs = 2_250;
    const partial = await finish("budget-partial", { budget: { modelRounds: 160, toolCalls: 200, elapsedMs: 4_000 } });

    assert.deepEqual(partial, { status: "done", text: "Answer from what I have.", limit: "time" });
    assert.deepEqual(toolsOffered, [true, false]);
    assert.deepEqual(lastNotice, [false, true]);
    firstModelDelayMs = 0;

    toolRounds = 99;
    const slowId = "budget-time";

    assert.equal(decodeReceipt(await call("start", { requestId: slowId, actorId: "member-1", system: "Use the tool.", prompt: "When is the raid?", tools: [tool], budget: { modelRounds: 20, toolCalls: 64, elapsedMs: 1_000 } })).status, "accepted");
    await new Promise(resolve => setTimeout(resolve, 1_300));
    const state = decodeBotRunState(await call("poll", { requestId: slowId }));

    assert.deepEqual(state, { status: "unanswered", limit: "time" });
  } finally {
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

const decodeNativeToolGateway = Schema.decodeUnknownSync(Schema.Struct({
  messages: Schema.Array(looseStruct({ role: Schema.String, tool_call_id: Schema.optional(Schema.String), content: Schema.optional(Schema.NullOr(toolContent)) })),
}));

async function checkSavedReply(
  call: (path: string, value: Record<string, string | boolean>) => Promise<Schema.Json>,
  requestId: string, callId: string, text: string,
): Promise<void> {
  const result = { requestId, callId, isError: true, text };
  assert.equal(decodeReceipt(await call("complete", { ...result, text: "Different reply" })).status, "conflict", callId);
  assert.equal(decodeReceipt(await call("complete", result)).status, "accepted", callId);
}

test("BotRun does not replay an in-flight native tool API write after restart while a paired read reruns", { timeout: 60000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tiger-pi-run-write-restart-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sent: { readonly name: string; readonly callId: string; readonly afterRestart: boolean }[] = [];
  const releases: (() => void)[] = [];
  const toolReplies = new Map<string, string>();
  let restarted = false;
  let markReady: () => void = () => {};

  const bothInFlight = new Promise<void>(resolve => { markReady = resolve; });

  const options = convertV4MiniflareOptions({
    resourcePersistencePath: directory,
    workers: [{
      ...agentWorker(),
      bindings: { MODEL_ID: "claude-sonnet-5-6" },
      serviceBindings: { MODEL_GATEWAY: async (request: Request) => {
        const body = decodeNativeToolGateway(await request.json());
        const finished = body.messages.filter(message => message.role === "tool");

        if (finished.length > 0) {
          for (const message of finished) {
            if (message.tool_call_id !== undefined) toolReplies.set(message.tool_call_id, textOf(message.content));
          }

          return sseReply({ role: "assistant", content: "Done." }, "stop");
        }

        return sseReply({ role: "assistant", tool_calls: [
          { index: 0, id: "write-call-1", type: "function", function: { name: "remind_me", arguments: "{}" } },
          { index: 1, id: "read-call-1", type: "function", function: { name: "raid_schedule", arguments: "{}" } },
        ] }, "tool_calls");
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
  const call = async (path: string, value: Schema.Json) => decodeJson(await (await caller.fetch(`https://test/${path}`, { method: "POST", body: JSON.stringify(value) })).json());
  const parameters = { type: "object", properties: {}, additionalProperties: false };

  const input = {
    requestId: "native-write-restart", actorId: "member-1", system: "You are the guild bot.", prompt: "Save and read.",
    mode: "agent", codemode: false, budget: { modelRounds: 10, toolCalls: 64, elapsedMs: 60_000 },
    toolApi: { url: "http://bot.test/agent-tools", token: "run-token-native" },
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

    assert.deepEqual(writes, [{ name: "remind_me", callId: "write-call-1", afterRestart: false }]);
    assert.deepEqual(reads, [{ name: "raid_schedule", callId: "read-call-1", afterRestart: false }, { name: "raid_schedule", callId: "read-call-1", afterRestart: true }]);
    assert.equal(toolReplies.get("write-call-1"), unconfirmedWrite.text);
    await checkSavedReply(call, input.requestId, "write-call-1", unconfirmedWrite.text);
    assert.equal(toolReplies.get("read-call-1"), "Wednesday 8pm");
  } finally {
    for (const drop of releases) drop();
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

test("BotRun stops starting and retrying tool API reads when the run deadline has passed", { timeout: 60000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tiger-pi-read-cutoff-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sent: { readonly name: string; readonly callId: string }[] = [];
  let modelCalls = 0;
  let modelDelayMs = 0;
  let stallFirst = false;
  const releases: (() => void)[] = [];

  const options = convertV4MiniflareOptions({
    resourcePersistencePath: directory,
    workers: [{
      ...agentWorker(),
      bindings: { MODEL_ID: "claude-sonnet-5-6" },
      serviceBindings: { MODEL_GATEWAY: async (request: Request) => {
        const body = decodeRoleGateway(await request.json());
        modelCalls += 1;

        if (body.messages.some(message => message.role === "tool")) return sseReply({ role: "assistant", content: "Done." }, "stop");

        if (modelDelayMs > 0) await new Promise(resolve => setTimeout(resolve, modelDelayMs));

        return sseReply({ role: "assistant", tool_calls: [
          { index: 0, id: `slow-${modelCalls}`, type: "function", function: { name: "slow_read", arguments: "{}" } },
          { index: 1, id: `late-${modelCalls}`, type: "function", function: { name: "late_read", arguments: "{}" } },
        ] }, "tool_calls");
      } },
      outboundService: async (request: Request) => {
        const body = decodeToolCallBody(await request.json());
        const name = new URL(request.url).pathname.split("/").at(-1) ?? "";
        sent.push({ name, callId: body.callId });

        if (name === "slow_read" && stallFirst) {
          return new Promise<Response>((_, reject) => {
            const drop = () => reject(new Error("aborted"));
            releases.push(drop);
            request.signal.addEventListener("abort", drop, { once: true });
          });
        }

        if (name === "slow_read" && sent.filter(item => item.name === "slow_read").length === 1) return new Response("down", { status: 503 });

        return Response.json({ text: name, isError: false });
      },
    }, botCaller],
  });

  const runtime = new Miniflare(options);
  const caller = await runtime.getWorker("caller");
  const call = async (path: string, value: Schema.Json) => decodeJson(await (await caller.fetch(`https://test/${path}`, { method: "POST", body: JSON.stringify(value) })).json());
  const parameters = { type: "object", properties: {}, additionalProperties: false };

  const request = (requestId: string, elapsedMs: number) => ({
    requestId, actorId: "member-1", system: "Read both tools.", prompt: "Check.",
    reportUsage: true, budget: { modelRounds: 4, toolCalls: 4, elapsedMs },
    toolApi: { url: "http://bot.test/agent-tools", token: "run-token-cutoff" },
    tools: [
      { name: "slow_read", description: "Read first.", parameters, access: "read" },
      { name: "late_read", description: "Read second.", parameters, access: "read" },
    ],
  });

  const waitEnd = async (requestId: string) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const state = decodeBotRunState(await call("poll", { requestId }));

      if (state.status !== "running") return state;
      await new Promise(resolve => setTimeout(resolve, 25));
    }

    throw new Error(`Run ${requestId} did not end.`);
  };

  try {
    assert.equal(decodeReceipt(await call("start", request("read-control", 60_000))).status, "accepted");
    const control = await waitEnd("read-control");

    assert.equal(control.status, "done");
    assert.equal(control.text, "Done.");
    assert.equal(sent.filter(item => item.name === "slow_read").length, 2);
    assert.equal(sent.filter(item => item.name === "late_read").length, 1);

    const readBudget = 3_000;
    const startError = JSON.stringify({ error: "The run ended before this request could start." });
    sent.length = 0;
    modelCalls = 0;
    stallFirst = true;
    assert.equal(decodeReceipt(await call("start", request("read-retry-cutoff", readBudget))).status, "accepted");
    await new Promise(resolve => setTimeout(resolve, readBudget + 500));
    const retryCutoff = await waitEnd("read-retry-cutoff");

    assert.equal(sent.filter(item => item.name === "slow_read").length, 1, "the timed-out read is not retried after the deadline");
    assert.equal(sent.filter(item => item.name === "late_read").length, 0, "the queued read never starts after the deadline");
    assert.equal(modelCalls, 1);
    assert.equal(retryCutoff.status, "unanswered");
    assert.equal(retryCutoff.limit, "time");
    assert.equal(retryCutoff.usage?.toolCalls, 2);
    await checkSavedReply(call, "read-retry-cutoff", "slow-1", JSON.stringify({ error: "The run ended before this request could retry." }));
    await checkSavedReply(call, "read-retry-cutoff", "late-1", startError);

    sent.length = 0;
    modelCalls = 0;
    stallFirst = false;
    modelDelayMs = 1_250;
    assert.equal(decodeReceipt(await call("start", request("read-initial-cutoff", 1_000))).status, "accepted");
    await new Promise(resolve => setTimeout(resolve, modelDelayMs + 500));
    const initialCutoff = await waitEnd("read-initial-cutoff");

    assert.deepEqual(sent, [], "no read starts when remaining time is zero or less");
    assert.equal(modelCalls, 1);
    assert.equal(initialCutoff.status, "unanswered");
    assert.equal(initialCutoff.limit, "time");
    assert.equal(initialCutoff.usage?.toolCalls, 2);
    await checkSavedReply(call, "read-initial-cutoff", "slow-1", startError);
    await checkSavedReply(call, "read-initial-cutoff", "late-1", startError);
  } finally {
    for (const drop of releases) drop();
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

test("BotRun gives a tool API refusal of a stale catalog back to the model and never routes it to another tool", { timeout: 60000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tiger-pi-stale-catalog-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const paths: string[] = [];
  const unknown = JSON.stringify({ error: "Unknown tool." });

  const options = convertV4MiniflareOptions({
    resourcePersistencePath: directory,
    workers: [{
      ...agentWorker(),
      bindings: { MODEL_ID: "claude-sonnet-5-6" },
      serviceBindings: { MODEL_GATEWAY: async (request: Request) => {
        const body = decodeRoleGateway(await request.json());

        if (body.messages.some(message => message.role === "tool")) return sseReply({ role: "assistant", content: "Done." }, "stop");

        return sseReply({ role: "assistant", tool_calls: [{ index: 0, id: "stale-1", type: "function", function: { name: "open_link", arguments: JSON.stringify({ handle: "link1" }) } }] }, "tool_calls");
      } },
      outboundService: async (request: Request) => {
        paths.push(new URL(request.url).pathname);

        return Response.json({ text: unknown, isError: true }, { status: 404 });
      },
    }, botCaller],
  });

  const runtime = new Miniflare(options);
  const caller = await runtime.getWorker("caller");
  const call = async (path: string, value: Schema.Json) => decodeJson(await (await caller.fetch(`https://test/${path}`, { method: "POST", body: JSON.stringify(value) })).json());

  try {
    const start = (toolApi: { readonly url: string; readonly token: string }) => call("start", {
      requestId: "stale-catalog", actorId: "member-1", system: "Read the link.", prompt: "Check.", reportUsage: true,
      budget: { modelRounds: 4, toolCalls: 4, elapsedMs: 60_000 }, toolApi,
      tools: [{ name: "open_link", description: "Read a link.", parameters: { type: "object", properties: { handle: { type: "string" } }, required: ["handle"], additionalProperties: false }, access: "read" }],
    });

    const started = await start({ url: "http://bot.test/agent-tools", token: "run-token-stale" });
    assert.equal(decodeReceipt(started).status, "accepted");
    assert.equal(decodeReceipt(await start({ url: "http://bot.test/agent-tools", token: "renewed-token" })).status, "accepted", "a renewed token is the same run");
    assert.equal(decodeReceipt(await start({ url: "http://other.test/agent-tools", token: "run-token-stale" })).status, "conflict", "another tool route is another run");

    for (let attempt = 0; attempt < 200; attempt++) {
      if (decodeBotRunState(await call("poll", { requestId: "stale-catalog" })).status !== "running") break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }

    assert.deepEqual(paths, ["/agent-tools/read/open_link"], "the refused tool is asked once and is not routed to read_source");
    await checkSavedReply(call, "stale-catalog", "stale-1", unknown);
  } finally {
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

test("BotRunLimitReached preserves tagged error identity and exact message across all limit reasons", () => {
  for (const reason of ["missing_request", "aborted", "rounds", "time"] as const) {
    const error = new BotRunLimitReached({ reason });

    assert.ok(error instanceof Error);
    assert.equal(error._tag, "BotRunLimitReached");
    assert.equal(error.reason, reason);
    assert.equal(error.message, "The bot request limit was reached.");
  }
});

test("duplicate start preserves run duration and elapsed usage remains monotonic across restart", { timeout: 60000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tiger-pi-monotonic-elapsed-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let calls = 0;

  const options = convertV4MiniflareOptions({
    resourcePersistencePath: directory,
    workers: [{
      ...agentWorker(),
      bindings: { MODEL_ID: "claude-sonnet-5-6" },
      serviceBindings: { MODEL_GATEWAY: async (request: Request) => {
        const body = decodeRoleGateway(await request.json());
        calls += 1;

        if (body.messages.some(message => message.role === "tool")) return sseReply({ role: "assistant", content: "Finished." }, "stop");

        return sseReply({ role: "assistant", tool_calls: [{ index: 0, id: "mono-1", type: "function", function: { name: "raid_schedule", arguments: "{}" } }] }, "tool_calls");
      } },
      outboundService: async () => { throw new Error("Public model access is closed."); },
    }, botCaller],
  });

  let runtime = new Miniflare(options);
  let caller = await runtime.getWorker("caller");
  const call = async (path: string, value: Schema.Json) => decodeJson(await (await caller.fetch(`https://test/${path}`, { method: "POST", body: JSON.stringify(value) })).json());

  const input = {
    requestId: "monotonic-elapsed-run",
    actorId: "member-1",
    system: "Use the tool.",
    prompt: "When is raid?",
    reportUsage: true,
    budget: { modelRounds: 4, toolCalls: 4, elapsedMs: 60_000 },
    tools: [{ name: "raid_schedule", description: "Read raids.", parameters: { type: "object", properties: {}, additionalProperties: false } }],
  };

  try {
    const startedAt = performance.now();
    assert.equal(decodeReceipt(await call("start", input)).status, "accepted");

    let pending = decodeBotRunState(await call("poll", { requestId: input.requestId }));

    for (let attempt = 0; attempt < 200 && (pending.status !== "running" || pending.calls.length === 0); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 25));
      pending = decodeBotRunState(await call("poll", { requestId: input.requestId }));
    }

    assert.equal(pending.status, "running");
    const toolCall = pending.calls[0];
    assert.ok(toolCall);

    await new Promise(resolve => setTimeout(resolve, 250));
    const beforeDuplicateStart = performance.now();
    assert.equal(decodeReceipt(await call("start", input)).status, "accepted");

    await runtime.dispose();
    runtime = new Miniflare(options);
    caller = await runtime.getWorker("caller");

    assert.equal(decodeReceipt(await call("complete", { requestId: input.requestId, callId: toolCall.callId, text: "Tuesday 8pm", isError: false })).status, "accepted");

    let done = decodeBotRunState(await call("poll", { requestId: input.requestId }));

    for (let attempt = 0; attempt < 200 && done.status === "running"; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 25));
      done = decodeBotRunState(await call("poll", { requestId: input.requestId }));
    }

    const finishedAt = performance.now();
    const elapsedSinceDuplicate = finishedAt - beforeDuplicateStart;
    const totalElapsed = finishedAt - startedAt;

    assert.equal(done.status, "done");
    assert.equal(done.text, "Finished.");
    assert.ok(
      done.usage !== undefined
      && done.usage.elapsedMs > elapsedSinceDuplicate + 150
      && done.usage.elapsedMs <= totalElapsed + 1_000,
      `elapsedMs=${done.usage?.elapsedMs}, sinceDuplicate=${elapsedSinceDuplicate}, total=${totalElapsed}`,
    );
    assert.equal(calls, 2);
  } finally {
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

test("BotRun marks an oversized successful tool API response as an error", { timeout: 60000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tiger-pi-oversized-api-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const oversizedText = `${"a".repeat(TOOL_RESULT_BYTES - 2)}\u20ac`;
  const expectedError = JSON.stringify({ error: "The result is too large. Use a more specific query." });
  const toolReplies = new Map<string, string>();

  const runtime = new Miniflare(convertV4MiniflareOptions({
    resourcePersistencePath: directory,
    workers: [{
      ...agentWorker(),
      bindings: { MODEL_ID: "claude-sonnet-5-6" },
      serviceBindings: { MODEL_GATEWAY: async (request: Request) => {
        const body = decodeNativeToolGateway(await request.json());
        const finished = body.messages.filter(message => message.role === "tool");

        if (finished.length > 0) {
          for (const message of finished) {
            if (message.tool_call_id !== undefined) toolReplies.set(message.tool_call_id, textOf(message.content));
          }

          return sseReply({ role: "assistant", content: "Done." }, "stop");
        }

        return sseReply({ role: "assistant", tool_calls: [
          { index: 0, id: "oversized-call-1", type: "function", function: { name: "raid_schedule", arguments: "{}" } },
        ] }, "tool_calls");
      } },
      outboundService: async () => Response.json({ text: oversizedText, isError: false }),
    }, botCaller],
  }));

  const caller = await runtime.getWorker("caller");
  const call = async (path: string, value: Schema.Json) => decodeJson(await (await caller.fetch(`https://test/${path}`, { method: "POST", body: JSON.stringify(value) })).json());

  const input = {
    requestId: "oversized-api-response",
    actorId: "member-1",
    system: "You are the guild bot.",
    prompt: "Check schedule.",
    mode: "agent",
    codemode: false,
    budget: { modelRounds: 4, toolCalls: 4, elapsedMs: 60_000 },
    toolApi: { url: "http://bot.test/agent-tools", token: "run-token-oversized" },
    tools: [{ name: "raid_schedule", description: "Read raids.", parameters: { type: "object", properties: {}, additionalProperties: false }, access: "read" }],
  };

  try {
    assert.equal(decodeReceipt(await call("start", input)).status, "accepted");
    let state = decodeBotRunState(await call("poll", { requestId: input.requestId }));

    for (let attempt = 0; attempt < 200 && state.status === "running"; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 25));
      state = decodeBotRunState(await call("poll", { requestId: input.requestId }));
    }

    assert.deepEqual(state, { status: "done", text: "Done." });
    assert.equal(toolReplies.get("oversized-call-1"), expectedError);
    assert.equal(decodeReceipt(await call("complete", { requestId: input.requestId, callId: "oversized-call-1", text: expectedError, isError: false })).status, "conflict");
    await checkSavedReply(call, input.requestId, "oversized-call-1", expectedError);
  } finally {
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

test("an answer at the 64,000 char limit succeeds while a 64,001 char answer returns a valid terminal unanswered state with usage on repeated polls", { timeout: 60_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tiger-pi-answer-limit-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let replyText = "";

  const runtime = new Miniflare(convertV4MiniflareOptions({
    resourcePersistencePath: directory,
    workers: [{
      ...agentWorker(),
      bindings: { MODEL_ID: "claude-sonnet-5-6" },
      serviceBindings: { MODEL_GATEWAY: async () => {
        const chunk = { id: "limit", object: "chat.completion.chunk", created: 0, model: "claude-sonnet-5-6" };
        const first = { ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: replyText }, finish_reason: null }] };
        const last = { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };
        const usage = { ...chunk, choices: [], usage: { prompt_tokens: 50, completion_tokens: 25 } };

        return new Response(`data: ${JSON.stringify(first)}\n\ndata: ${JSON.stringify(last)}\n\ndata: ${JSON.stringify(usage)}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
      } },
      outboundService: async () => { throw new Error("Public model access is closed."); },
    }, botCaller],
  }));

  const caller = await runtime.getWorker("caller");
  const call = async (path: string, value: Schema.Json) => decodeJson(await (await caller.fetch(`https://test/${path}`, { method: "POST", body: JSON.stringify(value) })).json());

  const runCase = async (requestId: string, text: string) => {
    replyText = text;
    assert.equal(decodeReceipt(await call("start", {
      requestId,
      actorId: "member-1",
      system: "Answer the question.",
      prompt: "Reply.",
      reportUsage: true,
      budget: { modelRounds: 4, toolCalls: 4, elapsedMs: 60_000 },
      tools: [],
    })).status, "accepted");

    for (let attempt = 0; attempt < 200; attempt++) {
      const state = decodeBotRunState(await call("poll", { requestId }));

      if (state.status !== "running") return state;
      await new Promise(resolve => setTimeout(resolve, 25));
    }

    throw new Error("The run did not finish.");
  };

  try {
    const exact = "a".repeat(64_000);
    const exactState = await runCase("answer-64000", exact);
    assert.equal(exactState.status, "done");
    assert.equal(exactState.text, exact);
    assert.equal(exactState.usage?.outcome, "reply");
    assert.equal(exactState.usage?.inputTokens, 50);
    assert.equal(exactState.usage?.outputTokens, 25);

    const over = `{"payload":"${"b".repeat(63_987)}"}`;
    assert.equal(over.length, 64_001);
    const overState = await runCase("answer-64001", over);
    assert.equal(overState.status, "unanswered");
    assert.equal(overState.usage?.outcome, "error");
    assert.equal(overState.usage?.inputTokens, 50);
    assert.equal(overState.usage?.outputTokens, 25);

    const repeated = decodeBotRunState(await call("poll", { requestId: "answer-64001" }));
    assert.deepEqual(repeated, overState);
  } finally {
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

test("BotRun long-poll wakes immediately on tool call and completion, clamps waitMs, keeps waitMs optional, and recovers persisted calls after cold restart", { timeout: 60_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tiger-pi-long-poll-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let round = 0;
  let stallForever = false;
  let round1ResolvedAt = 0;
  let round2ResolvedAt = 0;
  const releases: (() => void)[] = [];

  const options = convertV4MiniflareOptions({
    resourcePersistencePath: directory,
    workers: [{
      ...agentWorker(),
      bindings: { MODEL_ID: "claude-sonnet-5-6" },
      serviceBindings: { MODEL_GATEWAY: async (request: Request) => {
        if (stallForever) {
          return new Promise<Response>((_, reject) => {
            const drop = () => reject(new Error("aborted"));
            releases.push(drop);
            request.signal.addEventListener("abort", drop, { once: true });
          });
        }

        const body = decodeRoleGateway(await request.json());
        const hasToolResult = body.messages.some(message => message.role === "tool");
        round += 1;
        await new Promise(resolve => setTimeout(resolve, 150));

        if (!hasToolResult) {
          round1ResolvedAt = performance.now();

          return sseReply({ role: "assistant", tool_calls: [{ index: 0, id: "lp-call-1", type: "function", function: { name: "raid_schedule", arguments: "{}" } }] }, "tool_calls");
        }

        round2ResolvedAt = performance.now();

        return sseReply({ role: "assistant", content: "Long poll finished." }, "stop");
      } },
      outboundService: async () => { throw new Error("Public model access is closed."); },
    }, botCaller],
  });

  let runtime = new Miniflare(options);
  let caller = await runtime.getWorker("caller");
  const call = async (path: string, value: Schema.Json) => decodeJson(await (await caller.fetch(`https://test/${path}`, { method: "POST", body: JSON.stringify(value) })).json());
  const tool = { name: "raid_schedule", description: "Read raids.", parameters: { type: "object", properties: {}, additionalProperties: false } };

  try {
    const requestId = "long-poll-run";

    assert.equal(decodeReceipt(await call("start", {
      requestId,
      actorId: "member-1",
      system: "Use the raid tool.",
      prompt: "When is raid?",
      budget: { modelRounds: 4, toolCalls: 4, elapsedMs: 60_000 },
      tools: [tool],
    })).status, "accepted");

    const immediateStart = performance.now();
    const immediate = decodeBotRunState(await call("poll", { requestId }));
    assert.ok(performance.now() - immediateStart < 100, "omitting waitMs returns immediately");
    assert.deepEqual(immediate, { status: "running", calls: [] });

    const waitedTool = decodeBotRunState(await call("poll", { requestId, waitMs: 5_000 }));
    const toolWakeDelay = performance.now() - round1ResolvedAt;
    assert.equal(waitedTool.status, "running");

    if (waitedTool.status !== "running") throw new Error("Expected pending tool call.");
    assert.equal(waitedTool.calls.length, 1);
    assert.ok(toolWakeDelay < 150, `tool call wake took ${toolWakeDelay}ms`);
    const pendingCall = waitedTool.calls[0];
    assert.ok(pendingCall);

    await runtime.dispose();
    runtime = new Miniflare(options);
    caller = await runtime.getWorker("caller");

    const recoveredStart = performance.now();
    const recovered = decodeBotRunState(await call("poll", { requestId, waitMs: 5_000 }));
    const recoveredElapsed = performance.now() - recoveredStart;
    assert.ok(recoveredElapsed < 2_000, `cold restart poll took ${recoveredElapsed}ms instead of returning persisted pending call before the 5000ms wait`);
    assert.deepEqual(recovered, waitedTool);

    assert.equal(decodeReceipt(await call("complete", { requestId, callId: pendingCall.callId, text: "Tuesday 8pm", isError: false })).status, "accepted");

    const waitedDone = decodeBotRunState(await call("poll", { requestId, waitMs: 5_000 }));
    const doneWakeDelay = performance.now() - round2ResolvedAt;
    assert.deepEqual(waitedDone, { status: "done", text: "Long poll finished." });
    assert.ok(doneWakeDelay < 150, `terminal wake took ${doneWakeDelay}ms`);
    assert.equal(round, 2);

    stallForever = true;
    const deadlineId = "long-poll-deadline";
    assert.equal(decodeReceipt(await call("start", {
      requestId: deadlineId,
      actorId: "member-1",
      system: "Use the raid tool.",
      prompt: "When is raid?",
      budget: { modelRounds: 4, toolCalls: 4, elapsedMs: 1_000 },
      tools: [tool],
    })).status, "accepted");

    await new Promise(resolve => setTimeout(resolve, 750));
    const clampStart = performance.now();
    const expired = decodeBotRunState(await call("poll", { requestId: deadlineId, waitMs: 60_000 }));
    const clampElapsed = performance.now() - clampStart;
    assert.deepEqual(expired, { status: "unanswered", limit: "time" });
    assert.ok(clampElapsed < 1_000, `clamped poll took ${clampElapsed}ms instead of waiting 5000ms`);
  } finally {
    for (const drop of releases) drop();
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

test("BotRun executes more than 256 tool calls when budget.toolCalls is omitted while enforcing a legacy toolCalls budget during rolling deploy", { timeout: 60_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tiger-pi-uncapped-tools-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const roundsByTag = new Map<string, number>();
  const apiCallsByTag = new Map<string, number>();
  let legacyNoticeSeen = false;

  const runtime = new Miniflare(convertV4MiniflareOptions({
    resourcePersistencePath: directory,
    workers: [{
      ...agentWorker(),
      bindings: { MODEL_ID: "claude-sonnet-5-6" },
      serviceBindings: { MODEL_GATEWAY: async (request: Request) => {
        const rawBody = decodeBudgetGateway(await request.json());
        const serialized = JSON.stringify(rawBody.messages ?? []);

        const tag = serialized.includes("legacy-rolling-run")
          ? "legacy"
          : serialized.includes("poll-burst-default-run")
            ? "poll"
            : "uncapped";

        const round = (roundsByTag.get(tag) ?? 0) + 1;
        roundsByTag.set(tag, round);

        if (tag === "legacy") {
          legacyNoticeSeen ||= serialized.includes("The tool limit of this run is reached (200 calls)");

          if (round === 1) {
            const batch = Array.from({ length: 205 }, (_, index) => ({
              index,
              id: `legacy-call-${index}`,
              type: "function",
              function: { name: "raid_schedule", arguments: "{}" },
            }));

            return sseReply({ role: "assistant", tool_calls: batch }, "tool_calls");
          }

          return sseReply({ role: "assistant", content: "Legacy capped reply." }, "stop");
        }

        if (tag === "poll") {
          const burst = Array.from({ length: 260 }, (_, index) => ({
            index,
            id: `poll-call-${index}`,
            type: "function",
            function: { name: "raid_schedule", arguments: "{}" },
          }));

          return sseReply({ role: "assistant", tool_calls: burst }, "tool_calls");
        }

        if (round === 1) {
          const firstBatch = Array.from({ length: 260 }, (_, index) => ({
            index,
            id: `uncapped-r1-${index}`,
            type: "function",
            function: { name: "raid_schedule", arguments: "{}" },
          }));

          return sseReply({ role: "assistant", tool_calls: firstBatch }, "tool_calls");
        }

        if (round === 2) {
          const secondBatch = Array.from({ length: 10 }, (_, index) => ({
            index,
            id: `uncapped-r2-${index}`,
            type: "function",
            function: { name: "raid_schedule", arguments: "{}" },
          }));

          return sseReply({ role: "assistant", tool_calls: secondBatch }, "tool_calls");
        }

        return sseReply({ role: "assistant", content: "Completed 270 tool calls." }, "stop");
      } },
      outboundService: async (request: Request) => {
        const tag = new URL(request.url).hostname.startsWith("legacy.") ? "legacy" : "uncapped";
        apiCallsByTag.set(tag, (apiCallsByTag.get(tag) ?? 0) + 1);

        return Response.json({ text: '[{"title":"Raid"}]', isError: false });
      },
    }, botCaller],
  }));

  const caller = await runtime.getWorker("caller");
  const call = async (path: string, value: Schema.Json) => decodeJson(await (await caller.fetch(`https://test/${path}`, { method: "POST", body: JSON.stringify(value) })).json());
  const tool = { name: "raid_schedule", description: "Read raids.", parameters: { type: "object", properties: {}, additionalProperties: false }, access: "read" };

  const waitDone = async (requestId: string) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const state = decodeBotRunState(await call("poll", { requestId, waitMs: 1_000 }));

      if (state.status !== "running") return state;
      await new Promise(resolve => setTimeout(resolve, 20));
    }

    throw new Error(`Run ${requestId} did not finish.`);
  };

  try {
    assert.equal(decodeReceipt(await call("start", {
      requestId: "uncapped-run",
      actorId: "member-1",
      system: "Use the raid tool.",
      prompt: "uncapped-default-run",
      mode: "agent",
      codemode: false,
      reportUsage: true,
      budget: { modelRounds: 160, elapsedMs: 60_000 },
      toolApi: { url: "http://uncapped.bot.test/agent-tools", token: "run-token-uncapped" },
      tools: [tool],
    })).status, "accepted");

    const uncapped = await waitDone("uncapped-run");
    assert.equal(uncapped.status, "done");

    if (uncapped.status !== "done") throw new Error("Expected done state.");
    assert.equal(uncapped.text, "Completed 270 tool calls.");
    assert.equal(uncapped.limit, undefined);
    assert.equal(uncapped.usage?.toolCalls, 270);
    assert.equal(uncapped.usage?.modelRounds, 3);
    assert.equal(uncapped.usage?.outcome, "reply");
    assert.equal(apiCallsByTag.get("uncapped"), 270);

    assert.equal(decodeReceipt(await call("start", {
      requestId: "poll-burst-run",
      actorId: "member-1",
      system: "Use the raid tool.",
      prompt: "poll-burst-default-run",
      mode: "agent",
      codemode: false,
      tools: [tool],
    })).status, "accepted");

    let burstState = decodeBotRunState(await call("poll", { requestId: "poll-burst-run", waitMs: 1_000 }));

    for (let attempt = 0; attempt < 200 && (burstState.status !== "running" || burstState.calls.length < 260); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 20));
      burstState = decodeBotRunState(await call("poll", { requestId: "poll-burst-run" }));
    }

    assert.equal(burstState.status, "running");

    if (burstState.status !== "running") throw new Error("Expected running state with pending calls.");
    assert.equal(burstState.calls.length, 260);
    assert.equal(burstState.calls[256]?.index, 256);
    assert.equal(burstState.calls[259]?.index, 259);
    await call("abort", { requestId: "poll-burst-run" });

    assert.equal(decodeReceipt(await call("start", {
      requestId: "legacy-run",
      actorId: "member-1",
      system: "Use the raid tool.",
      prompt: "legacy-rolling-run",
      mode: "agent",
      codemode: false,
      reportUsage: true,
      budget: { modelRounds: 160, toolCalls: 200, elapsedMs: 840_000 },
      toolApi: { url: "http://legacy.bot.test/agent-tools", token: "run-token-legacy" },
      tools: [tool],
    })).status, "accepted");

    const legacy = await waitDone("legacy-run");
    assert.equal(legacy.status, "done");

    if (legacy.status !== "done") throw new Error("Expected done state.");
    assert.equal(legacy.text, "Legacy capped reply.");
    assert.equal(legacy.limit, "tools");
    assert.equal(legacy.usage?.toolCalls, 200);
    assert.equal(legacy.usage?.outcome, "budget");
    assert.equal(apiCallsByTag.get("legacy"), 200);
    assert.equal(legacyNoticeSeen, true);

    assert.equal(decodeReceipt(await call("start", {
      requestId: "legacy-run",
      actorId: "member-1",
      system: "Use the raid tool.",
      prompt: "legacy-rolling-run",
      mode: "agent",
      codemode: false,
      reportUsage: true,
      budget: { modelRounds: 160, elapsedMs: 840_000 },
      toolApi: { url: "http://legacy.bot.test/agent-tools", token: "run-token-legacy" },
      tools: [tool],
    })).status, "accepted", "new bot retrying a legacy run without toolCalls must not conflict during rolling deploy");

    const legacyRetried = await waitDone("legacy-run");
    assert.deepEqual(legacyRetried, legacy);

    assert.equal(decodeReceipt(await call("start", {
      requestId: "legacy-run",
      actorId: "member-1",
      system: "Use the raid tool.",
      prompt: "legacy-rolling-run",
      mode: "agent",
      codemode: false,
      reportUsage: true,
      budget: { modelRounds: 160, toolCalls: 100, elapsedMs: 840_000 },
      toolApi: { url: "http://legacy.bot.test/agent-tools", token: "run-token-legacy" },
      tools: [tool],
    })).status, "conflict", "explicitly changing toolCalls still conflicts");

    assert.equal(decodeReceipt(await call("start", {
      requestId: "legacy-run",
      actorId: "member-1",
      system: "Use the raid tool.",
      prompt: "legacy-rolling-run",
      mode: "agent",
      codemode: false,
      reportUsage: true,
      budget: { modelRounds: 40, elapsedMs: 840_000 },
      toolApi: { url: "http://legacy.bot.test/agent-tools", token: "run-token-legacy" },
      tools: [tool],
    })).status, "conflict", "changing modelRounds still conflicts");

    assert.equal(decodeReceipt(await call("start", {
      requestId: "uncapped-run",
      actorId: "member-1",
      system: "Use the raid tool.",
      prompt: "uncapped-default-run",
      mode: "agent",
      codemode: false,
      reportUsage: true,
      budget: { modelRounds: 160, toolCalls: 200, elapsedMs: 60_000 },
      toolApi: { url: "http://uncapped.bot.test/agent-tools", token: "run-token-uncapped" },
      tools: [tool],
    })).status, "conflict", "adding a toolCalls cap to an uncapped run still conflicts");
  } finally {
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});
