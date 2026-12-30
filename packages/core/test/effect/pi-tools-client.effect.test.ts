import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import { rejects } from "./rejects.ts";
import { vi } from "vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { strictFields } from "../../src/schema.ts";
import { claudeAnswerSchema, PiRefusedError, piRequestBytes, runPiTools, withoutCodeFence } from "../../src/pi-tools-client.ts";
import { BOT_RUN_BACKSTOP, BOT_RUN_REQUEST_BYTES, botRunRequest, botRunState, botToolCall, botToolResult, boundedToolResult, TOOL_RESULT_BYTES } from "../../src/pi-bot.ts";
import type { BotRunRequest, BotToolResult, PiBotService } from "../../src/pi-bot.ts";

const readArgs = Schema.Struct({ name: Schema.String });

const decodeReadArgs = Schema.decodeUnknownSync(readArgs, strictFields);

const decodeBotRunRequestOption = Schema.decodeUnknownOption(botRunRequest, strictFields);

const decodeBotToolResultOption = Schema.decodeUnknownOption(botToolResult, strictFields);

const isBotRunRequest = (value: Parameters<typeof decodeBotRunRequestOption>[0]) => Option.isSome(decodeBotRunRequestOption(value));

it("an answer schema closes each object and drops the limits that Claude refuses, but keeps field names", () => {
  const limited = { type: "integer", minimum: 0, maximum: 8 };

  assert.deepEqual(claudeAnswerSchema({
    type: "object",
    required: ["maximum", "moves"],
    properties: { maximum: limited, moves: { type: "array", maxItems: 6, items: { anyOf: [{ type: "object", properties: { group: limited, card: { type: "string", enum: ["none"], minLength: 1 } } }] } } },
  }), {
    type: "object",
    required: ["maximum", "moves"],
    properties: { maximum: { type: "integer" }, moves: { type: "array", items: { anyOf: [{ type: "object", properties: { group: { type: "integer" }, card: { type: "string", enum: ["none"] } }, additionalProperties: false }] } } },
    additionalProperties: false,
  });
});

it.live("Pi uses the local tool validator, keeps the actor fixed, and parses a JSON plan", () => Effect.gen(function* () {
  const results: BotToolResult[] = [];
  let reads = 0;

  const service: PiBotService = {
    async startBot(input) {
      assert.equal(input.actorId, "caller-1");
      assert.equal(input.tools.length, 1);
      assert.deepEqual(input.responseFormat, { type: "json_schema", json_schema: { name: "tiger_plan", schema: { type: "object", additionalProperties: false } } });

      return { status: "accepted" };
    },
    async pollBot() {
      if (results.length) return { status: "done", text: '{"question":"Which raid?"}' };

      return { status: "running", calls: [
        { callId: "unknown", name: "delete_role", arguments: "{}", index: 0 },
        { callId: "invalid", name: "read", arguments: '{"name":"a","actor":"other"}', index: 1 },
        { callId: "valid", name: "read", arguments: '{"name":"a"}', index: 2 },
      ] };
    },
    async completeBotTool(input) { results.push(input);

 return { status: "accepted" }; },
    async abortBot() { throw new Error("A completed request must not be aborted."); },
  };

  const output = yield* runPiTools(service, "request-1", "caller-1", { messages: [], response_format: { type: "json_schema", json_schema: { type: "object" } } }, {
    tools: [{ definition: { type: "function", function: { name: "read", description: "read", parameters: Schema.toJsonSchemaDocument(readArgs, strictFields).schema } }, run: input => Effect.sync(() => {
      decodeReadArgs(JSON.parse(input));
      reads++;

      return "data";
    }) }],
  });

  assert.deepEqual(output.response, { question: "Which raid?" });
  assert.equal(output.model, undefined, "Pi does not say which model answered, so no model is reported");
  assert.equal(reads, 1);
  assert.deepEqual(results.map(result => result.isError), [true, true, false]);
}));

it.live("a usage run that throws after its deadline still aborts Pi", () => Effect.gen(function* () {
  let aborted = 0;

  const service: PiBotService = {
    async startBot() { return { status: "accepted" }; },
    async pollBot() { await new Promise(resolve => setTimeout(resolve, 20));

 throw new Error("A transient RPC error."); },
    async completeBotTool() { return { status: "accepted" }; },
    async abortBot() { aborted++;

 return true; },
  };

  yield* rejects(runPiTools(service, "request-usage", "caller-1", { messages: []}, { timeoutMs: 60_000, tools: [], reportUsage: true, budget: { modelRounds: 40, toolCalls: 200 } }), /A transient RPC error\./u);
  assert.equal(aborted, 0);

  const late = yield* runPiTools({ ...service, async pollBot() { await new Promise(resolve => setTimeout(resolve, 20));

 throw new Error("late"); } }, "request-late", "caller-1", { messages: []}, { timeoutMs: 5, tools: [], reportUsage: true });

  assert.equal(late.response, null);
  yield* Effect.sleep("50 millis");
  assert.ok(aborted >= 1);
}));

it("the private request boundary rejects duplicate tools, unknown first tools and actor changes in arguments", () => {
  const input = { requestId: "request", actorId: "caller", system: "", prompt: "Help", tools: [{ name: "read", description: "read", parameters: {} }] };
  assert.equal(isBotRunRequest(input), true);
  assert.equal(isBotRunRequest({ ...input, tools: [...input.tools, ...input.tools] }), false);
  assert.equal(isBotRunRequest({ ...input, initialTool: "write" }), false);
  assert.equal(isBotRunRequest({ ...input, token: "synthetic" }), false);
  assert.equal(isBotRunRequest({ ...input, prompt: "s".repeat(100_000) }), true, "two searches of whole sources fit");
  assert.equal(isBotRunRequest({ ...input, prompt: "s".repeat(200_000) }), false, "the whole request stays within its size limit");
  const many = Array.from({ length: 200 }, (_, index) => ({ name: `tool_${index}`, description: "read", parameters: {} }));
  assert.equal(isBotRunRequest({ ...input, tools: many }), true, "there is no tool count limit, only the size limit");
});

it("a web search with ten whole sources fits one tool result", () => {
  const result = { requestId: "request", callId: "call", isError: false };
  assert.equal(Option.isSome(decodeBotToolResultOption({ ...result, text: "s".repeat(30_000) })), true);
  assert.equal(Option.isSome(decodeBotToolResultOption({ ...result, text: "s".repeat(TOOL_RESULT_BYTES + 1) })), false);
});

it("boundedToolResult enforces the UTF-8 byte limit on multibyte text and marks oversized results as errors", () => {
  const exact = `${"a".repeat(TOOL_RESULT_BYTES - 3)}\u20ac`;
  const over = `${"a".repeat(TOOL_RESULT_BYTES - 2)}\u20ac`;
  const oversized = { text: JSON.stringify({ error: "The result is too large. Use a more specific query." }), isError: true };

  assert.equal(over.length < TOOL_RESULT_BYTES, true);
  assert.deepEqual(boundedToolResult(exact, false), { text: exact, isError: false });
  assert.deepEqual(boundedToolResult(exact, true), { text: exact, isError: true });
  assert.deepEqual(boundedToolResult(over, false), oversized);
  assert.deepEqual(boundedToolResult(over, true), oversized);
});

it.live("the deadline includes a slow start RPC and stops all later tool reads", () => Effect.gen(function* () {
  let aborted = 0;

  const service: PiBotService = {
    async startBot() { await new Promise(resolve => setTimeout(resolve, 30));

 return { status: "accepted" }; },
    async pollBot() { throw new Error("An expired request must not poll or read tools."); },
    async completeBotTool() { throw new Error("An expired request must not send tool data."); },
    async abortBot() { aborted++;

 return true; },
  };

  const output = yield* runPiTools(service, "request-1", "caller-1", { messages: []}, { timeoutMs: 5, tools: [] });
  assert.equal(output.response, null);
  yield* Effect.sleep("50 millis");
  assert.equal(aborted, 1);
}));

it.live("the Pi guard refuses a call at execution time: the tool never runs and Pi gets a short result that is not an error", () => Effect.gen(function* () {
  const results: BotToolResult[] = [];
  const ran: string[] = [];
  const guarded: string[] = [];

  const service: PiBotService = {
    async startBot() { return { status: "accepted" }; },
    async pollBot() {
      if (results.length === 3) return { status: "done", text: "ok" };

      return { status: "running", calls: [
        { callId: "one", name: "private", arguments: "{}", index: 0 },
        { callId: "two", name: "outside", arguments: "{}", index: 1 },
        { callId: "three", name: "missing", arguments: "{}", index: 2 },
      ].filter(call => !results.some(result => result.callId === call.callId)) };
    },
    async completeBotTool(input) { results.push(input);

      return { status: "accepted" }; },
    async abortBot() { return true; },
  };

  const tool = (name: string) => ({ definition: { type: "function" as const, function: { name, description: name, parameters: {} } }, run: (_args: string, call?: { readonly id: string }) => Effect.sync(() => { ran.push(`${name}:${call?.id}`);

    return "data"; }) });

  const output = yield* runPiTools(service, "request-1", "caller-1", { messages: []}, {
    tools: [tool("private"), tool("outside")],
    guard: name => Effect.sync(() => { guarded.push(name);

      return name === "outside" ? '{"refused":"later"}' : null; }),
  });

  assert.equal(output.response, "ok");
  assert.deepEqual(guarded, ["private", "outside"], "an unknown tool is not even checked");
  assert.deepEqual(ran, ["private:one"], "the refused tool did not run, and the other got its Pi call id");
  assert.deepEqual(results.map(result => [result.text === "data" ? "data" : result.text.startsWith("{\"refused\"") ? "refused" : "error", result.isError]), [["data", false], ["refused", false], ["error", true]]);
}));

it.live("a request that the agent refuses throws an error with the status, so a caller can tell a refusal from a failed run", () => Effect.gen(function* () {
  for (const status of ["invalid-request", "conflict"] as const) {
    const service: PiBotService = {
      async startBot() { return { status }; },
      async pollBot() { throw new Error("A refused request is not polled."); },
      async completeBotTool() { return { status: "accepted" }; },
      async abortBot() { return true; },
    };

    yield* rejects(runPiTools(service, "request-refused", "caller-1", { messages: [] }, { tools: [] }), error => error instanceof PiRefusedError && error.status === status && error.message === "Pi refused this request.");
  }
}));

it.live("Pi takes text only: an image part is refused before Pi is called", () => Effect.gen(function* () {
  let started = 0;

  const service: PiBotService = {
    async startBot() { started++;

      return { status: "accepted" }; },
    async pollBot() { return { status: "done", text: "no" }; },
    async completeBotTool() { return { status: "accepted" }; },
    async abortBot() { return true; },
  };

  const image = { type: "image_url" as const, image_url: { url: "data:image/png;base64,AAAA", detail: "low" as const } };

  yield* rejects(runPiTools(service, "request-1", "caller-1", { messages: [{ role: "user", content: [{ type: "text", text: "look" }, image] }] }, { tools: [] }), /text only/u);
  assert.equal(started, 0, "Pi never saw the request");

  const text = yield* runPiTools(service, "request-1", "caller-1", { messages: [{ role: "user", content: [{ type: "text", text: "look" }] }]}, { tools: [] });
  assert.equal(text.response, "no");
  assert.equal(started, 1, "text parts are fine");
}));

it.live("a loop time above 30 seconds is honored: a tool call that arrives at second 35 still runs", () => Effect.gen(function* () {
  vi.useFakeTimers({ toFake: ["Date"], now: 0 });
  yield* Effect.addFinalizer(() => Effect.sync(() => { vi.useRealTimers(); }));
  const results: BotToolResult[] = [];
  let reads = 0;

  const service: PiBotService = {
    async startBot() { return { status: "accepted" }; },
    async pollBot() {
      if (results.length) return { status: "done", text: "answer" };
      vi.setSystemTime(Date.now() + 35_000);

      return { status: "running", calls: [{ callId: "late", name: "read", arguments: "{}", index: 0 }] };
    },
    async completeBotTool(input) { results.push(input);

      return { status: "accepted" }; },
    async abortBot() { return true; },
  };

  const tool = { definition: { type: "function" as const, function: { name: "read", description: "read", parameters: {} } }, run: () => Effect.sync(() => { reads++;

    return "data"; }) };

  const output = yield* runPiTools(service, "request-long", "caller-1", { messages: []}, { timeoutMs: 120_000, tools: [tool] });

  assert.equal(output.response, "answer");
  assert.equal(reads, 1);
}));

it.live("a tool that ends after the deadline still saves its result as a trace, and Pi is not resumed", () => Effect.gen(function* () {
  const traces: string[] = [];
  let aborted = 0;
  let delivered = 0;

  const service: PiBotService = {
    async startBot() { return { status: "accepted" }; },
    async pollBot() { return { status: "running", calls: [{ callId: "slow", name: "read", arguments: "{}", index: 0 }] }; },
    async completeBotTool() { delivered++;

      return { status: "accepted" }; },
    async abortBot() { aborted++;

      return true; },
  };

  const output = yield* runPiTools(service, "request-late", "caller-1", { messages: []}, {
    timeoutMs: 5,
    trace: (_round, call, result) => Effect.sync(() => { traces.push(`${call.function.name}:${result}`); }),
    tools: [{ definition: { type: "function", function: { name: "read", description: "read", parameters: {} } }, run: () => Effect.promise(async () => { await new Promise(resolve => setTimeout(resolve, 30));

      return "late result"; }) }],
  });

  assert.equal(output.response, null);
  assert.deepEqual(traces, ["read:late result"], "the finished result is saved even after the deadline");
  yield* Effect.sleep("50 millis");
  assert.equal(aborted, 1);
  assert.equal(delivered, 0, "Pi is not resumed with a result that ends after the deadline");
}));

it.live("a Pi run with a budget sends it, and reports the limit that the agent names; a run without one sends and reports neither", () => Effect.gen(function* () {
  const started: BotRunRequest["budget"][] = [];

  const service = (state: Awaited<ReturnType<PiBotService["pollBot"]>>): PiBotService => ({
    async startBot(input) {
      started.push(input.budget);

      return { status: "accepted" };
    },
    async pollBot() { return state; },
    async completeBotTool() { return { status: "accepted" }; },
    async abortBot() { return true; },
  });

  const budget = { modelRounds: 20, toolCalls: 64 };

  const done = yield* runPiTools(service({ status: "done", text: "Partial.", limit: "tools" }), "request-1", "caller-1", { messages: [] }, { tools: [], budget, timeoutMs: 600_000 });

  assert.deepEqual(started, [{ modelRounds: 20, toolCalls: 64, elapsedMs: 600_000 }]);
  assert.equal(done.response, "Partial.");
  assert.equal(done.limit, "tools");

  const none = yield* runPiTools(service({ status: "unanswered", limit: "rounds" }), "request-2", "caller-1", { messages: [] }, { tools: [], budget });

  assert.deepEqual(none, { response: null, limit: "rounds" });

  const plain = yield* runPiTools(service({ status: "done", text: "Whole.", limit: "rounds" }), "request-3", "caller-1", { messages: [] }, { tools: [] });

  assert.equal(started.at(-1), undefined, "no budget in the request");
  assert.deepEqual(plain, { response: "Whole." });
}));

it.live("a time-limited reply returns without aborting the agent to collect usage", () => Effect.gen(function* () {
  let aborted = false;

  const service: PiBotService = {
    async startBot() { return { status: "accepted" }; },
    async pollBot() { return { status: "done", text: "Partial.", limit: "time" }; },
    async completeBotTool() { return { status: "accepted" }; },
    async abortBot() {
      aborted = true;

      return true;
    },
  };

  const result = yield* runPiTools(service, "partial", "caller-1", { messages: [] }, {
    tools: [], budget: { modelRounds: 160, toolCalls: 200 }, reportUsage: true,
  });

  assert.deepEqual(result, { response: "Partial.", limit: "time" });
  assert.equal(aborted, false);
}));

it.live("a JSON answer in a code fence is parsed, and text with no fence is left as it is", () => Effect.gen(function* () {
  assert.equal(withoutCodeFence('```json\n{"a":1}\n```'), '{"a":1}');
  assert.equal(withoutCodeFence('  ```\n{"a":1}```\n'), '{"a":1}');
  assert.equal(withoutCodeFence('{"a":"```"}'), '{"a":"```"}');

  const service: PiBotService = {
    async startBot() { return { status: "accepted" }; },
    async pollBot() { return { status: "done", text: '```json\n{"overview":"x"}\n```' }; },
    async completeBotTool() { return { status: "accepted" }; },
    async abortBot() { return true; },
  };

  const output = yield* runPiTools(service, "request-fence", "caller-1", { messages: [], response_format: { type: "json_schema", json_schema: { type: "object" } } }, { tools: [] });

  assert.deepEqual(output.response, { overview: "x" });
}));

it.live("a run that names no model sends no model key, so an older agent's strict schema accepts it", () => Effect.gen(function* () {
  const sent: BotRunRequest[] = [];

  const service: PiBotService = {
    async startBot(request) { sent.push(request);

 return { status: "accepted" }; },
    async pollBot() { return { status: "done", text: "ok" }; },
    async completeBotTool() { return { status: "accepted" }; },
    async abortBot() { return true; },
  };

  yield* runPiTools(service, "request-1", "caller-1", { messages: [] }, { timeoutMs: 1_000, tools: [] });
  yield* runPiTools(service, "request-2", "caller-1", { messages: [] }, { timeoutMs: 1_000, tools: [], model: "claude-opus-5-6" });

  assert.equal(sent[0] !== undefined && "model" in sent[0], false);
  assert.equal(sent[1]?.model, "claude-opus-5-6");
}));


it.live("an invalid request is refused once and is never sent again with fewer fields", () => Effect.gen(function* () {
  const attempts: BotRunRequest[] = [];

  const service: PiBotService = {
    async startBot(request) {
      attempts.push({ ...request });

      return { status: "invalid-request" };
    },
    async pollBot() { throw new Error("A refused request must not be polled."); },
    async completeBotTool() { throw new Error("No tool was requested."); },
    async abortBot() { return true; },
  };

  const skills = [{ name: "raid-and-roster", description: "Find the next raid.", tools: ["raid_schedule"] }];
  const messages = [{ role: "user" as const, content: "When do we raid?" }];

  const normal = { tools: [], reportUsage: true as const, agent: { skills } };

  for (const loop of [normal, { ...normal, privateModelOnly: true as const }]) {
    attempts.length = 0;

    yield* rejects(runPiTools(service, "run-1", "actor", { messages }, loop), error => error instanceof PiRefusedError && error.status === "invalid-request");
    assert.deepEqual(attempts.map(({ requestId, reportUsage, skills: sent }) => [requestId, reportUsage, sent]), [["run-1", true, skills]]);
  }
}));

it.live("a tool that ends after the deadline saves its trace before the operation scope closes", () => Effect.gen(function* () {
  const events: string[] = [];

  const service: PiBotService = {
    async startBot() { return { status: "accepted" }; },
    async pollBot() { return { status: "running", calls: [{ callId: "slow", name: "read", arguments: "{}", index: 0 }] }; },
    async completeBotTool() { events.push("resumed");

      return { status: "accepted" }; },
    async abortBot() { return true; },
  };

  const tool = { definition: { type: "function" as const, function: { name: "read", description: "read", parameters: {} } }, run: () => Effect.promise(async () => { await new Promise(resolve => setTimeout(resolve, 30));

    return "late result"; }) };

  const output = yield* Effect.scoped(Effect.gen(function* () {
    yield* Effect.addFinalizer(() => Effect.sync(() => { events.push("closed"); }));

    return yield* runPiTools(service, "request-scope", "caller-1", { messages: [] }, {
      timeoutMs: 5,
      tools: [tool],
      trace: (_round, _call, result) => Effect.sync(() => { events.push(`trace:${result}`); }),
    });
  }));

  assert.equal(output.response, null);
  assert.deepEqual(events, ["trace:late result", "closed"]);
}));

it.live("the request size limit counts UTF-8 bytes and agrees with piRequestBytes", () => Effect.gen(function* () {
  const service: PiBotService = { async startBot() { throw new Error("A request that is too large must not start."); }, async pollBot() { throw new Error("unused"); }, async completeBotTool() { throw new Error("unused"); }, async abortBot() { return true; } };
  const input = (letters: number) => ({ messages: [{ role: "user" as const, content: "日".repeat(letters) }] });
  const loop = { tools: [] };
  const fits = piRequestBytes("request-1", "caller-1", input(60_000), loop);
  const over = piRequestBytes("request-1", "caller-1", input(65_000), loop);

  assert.ok(fits <= BOT_RUN_REQUEST_BYTES && over > BOT_RUN_REQUEST_BYTES);
  assert.ok(fits > 180_000, "a byte count, not a letter count");
  yield* rejects(runPiTools(service, "request-1", "caller-1", input(65_000), loop), /The request is too large\./u);
}));

it.live("usage reporting counts toward the exact request boundary before Pi starts", () => Effect.gen(function* () {
  const input = (size: number) => ({ messages: [{ role: "user" as const, content: "a".repeat(size) }] });
  const loop = { tools: [], reportUsage: true as const };
  const measure = (size: number) => piRequestBytes("request-1", "caller-1", input(size), loop);
  const size = BOT_RUN_REQUEST_BYTES - measure(0);

  const service: PiBotService = {
    async startBot(request) {
      assert.equal(request.reportUsage, true);
      assert.equal(Buffer.byteLength(JSON.stringify(request)), BOT_RUN_REQUEST_BYTES);

      return { status: "accepted" };
    },
    async pollBot() { return { status: "done", text: "ok" }; },
    async completeBotTool() { throw new Error("unused"); },
    async abortBot() { return true; },
  };

  yield* runPiTools(service, "request-1", "caller-1", input(size), loop);
  yield* rejects(runPiTools(service, "request-1", "caller-1", input(size + 1), loop), /The request is too large/u);
}));

it("partial replies require a private structured request without tools", () => {
  const input = {
    requestId: "roster-123", actorId: "officer", system: "", prompt: "Check", tools: [],
    streamReply: true, privateModelOnly: true, responseFormat: { type: "json_schema" },
  };

  assert.ok(isBotRunRequest(input));

  for (const change of [{ privateModelOnly: undefined }, { responseFormat: undefined }, { mode: "agent" }, { tools: [{ name: "get", description: "Get", parameters: {} }] }]) {
    assert.equal(isBotRunRequest({ ...input, ...change }), false);
  }
});

it.live("Pi catches tool and guard Error failures while keeping trace errors independent", () => Effect.gen(function* () {
  const results: BotToolResult[] = [];
  const ran: string[] = [];

  const service: PiBotService = {
    async startBot() { return { status: "accepted" }; },
    async pollBot() {
      if (results.length === 4) return { status: "done", text: "done" };

      return {
        status: "running",
        calls: [
          { callId: "fail-tool", name: "broken", arguments: "{}", index: 0 },
          { callId: "fail-guard", name: "guarded", arguments: "{}", index: 1 },
          { callId: "refuse-guard", name: "refused", arguments: "{}", index: 2 },
          { callId: "unknown-tool", name: "ghost", arguments: "{}", index: 3 },
        ].filter(call => !results.some(result => result.callId === call.callId)),
      };
    },
    async completeBotTool(input) {
      results.push(input);

      return { status: "accepted" };
    },
    async abortBot() { return true; },
  };

  const output = yield* runPiTools(service, "request-errors", "caller-1", { messages: [] }, {
    tools: [
      {
        definition: { type: "function", function: { name: "broken", description: "broken", parameters: {} } },
        run: () => Effect.fail(new Error("tool boom")),
      },
      {
        definition: { type: "function", function: { name: "guarded", description: "guarded", parameters: {} } },
        run: () => Effect.sync(() => { ran.push("guarded");

          return "ok"; }),
      },
      {
        definition: { type: "function", function: { name: "refused", description: "refused", parameters: {} } },
        run: () => Effect.sync(() => { ran.push("refused");

          return "ok"; }),
      },
    ],
    guard: name => name === "guarded"
      ? Effect.fail(new Error("guard boom"))
      : Effect.succeed(name === "refused" ? '{"refused":"no"}' : null),
  });

  assert.equal(output.response, "done");
  assert.deepEqual(ran, []);
  assert.deepEqual(results.map(result => [result.callId, result.isError]), [
    ["fail-tool", true],
    ["fail-guard", true],
    ["refuse-guard", false],
    ["unknown-tool", true],
  ]);

  class TraceFailure {
    readonly _tag = "TraceFailure";
  }

  const traceService: PiBotService = {
    async startBot() { return { status: "accepted" }; },
    async pollBot() { return { status: "running", calls: [{ callId: "c1", name: "ok", arguments: "{}", index: 0 }] }; },
    async completeBotTool() { return { status: "accepted" }; },
    async abortBot() { return true; },
  };

  const traceError = yield* Effect.flip(runPiTools(traceService, "request-trace", "caller-1", { messages: [] }, {
    tools: [{ definition: { type: "function", function: { name: "ok", description: "ok", parameters: {} } }, run: () => Effect.succeed("data") }],
    trace: () => Effect.fail(new TraceFailure()),
  }));

  assert.equal(traceError instanceof TraceFailure, true);
}));

it.live("a failed usage abort still runs bounded cleanup", () => Effect.gen(function* () {
  let aborts = 0;

  const service: PiBotService = {
    async startBot() { return { status: "accepted" }; },
    async pollBot() {
      await new Promise(resolve => setTimeout(resolve, 20));

      return { status: "running", calls: [] };
    },
    async completeBotTool() { return { status: "accepted" }; },
    async abortBot() {
      aborts++;

      if (aborts === 1) throw new Error("abort failed");

      return true;
    },
  };

  const output = yield* runPiTools(service, "request-failed-abort", "caller-1", { messages: [] }, {
    timeoutMs: 5,
    tools: [],
    reportUsage: true,
  });

  assert.equal(output.response, null);
  assert.equal(aborts, 2);
}));

it.live("a false abort receipt still runs cleanup", () => Effect.gen(function* () {
  let aborts = 0;

  const service: PiBotService = {
    async startBot() { return { status: "accepted" }; },
    async pollBot() {
      await new Promise(resolve => setTimeout(resolve, 20));

      return { status: "running", calls: [] };
    },
    async completeBotTool() { return { status: "accepted" }; },
    async abortBot() {
      aborts++;

      return aborts > 1;
    },
  };

  const output = yield* runPiTools(service, "request-false-abort", "caller-1", { messages: [] }, {
    timeoutMs: 5,
    tools: [],
    reportUsage: true,
  });

  assert.equal(output.response, null);
  assert.equal(aborts, 2);
}));

it.live("a failed usage poll does not repeat an acknowledged abort", () => Effect.gen(function* () {
  let aborts = 0;
  let polls = 0;

  const service: PiBotService = {
    async startBot() { return { status: "accepted" }; },
    async pollBot() {
      polls++;

      if (polls === 1) {
        await new Promise(resolve => setTimeout(resolve, 20));

        return { status: "running", calls: [] };
      }

      throw new Error("poll failed");
    },
    async completeBotTool() { return { status: "accepted" }; },
    async abortBot() {
      aborts++;

      return true;
    },
  };

  const output = yield* runPiTools(service, "request-failed-poll", "caller-1", { messages: [] }, {
    timeoutMs: 5,
    tools: [],
    reportUsage: true,
  });

  assert.equal(output.response, null);
  assert.equal(aborts, 1);
}));

it.effect("a stalled cleanup abort cannot hold the caller", () => Effect.gen(function* () {
  let aborts = 0;

  const service: PiBotService = {
    async startBot() { return { status: "accepted" }; },
    async pollBot() { return await new Promise(() => {}); },
    async completeBotTool() { return { status: "accepted" }; },
    async abortBot() {
      aborts++;

      return await new Promise(() => {});
    },
  };

  const fiber = yield* Effect.forkChild(runPiTools(service, "request-stalled-cleanup", "caller-1", { messages: [] }, {
    timeoutMs: 5,
    tools: [],
  }));

  yield* TestClock.adjust("10 millis");
  yield* TestClock.adjust("2 seconds");
  const output = yield* Fiber.join(fiber);

  assert.equal(output.response, null);
  assert.equal(aborts, 1);
}));

it.live("an early time limit retries a failed usage abort", () => Effect.gen(function* () {
  let aborts = 0;

  const service: PiBotService = {
    async startBot() { return { status: "accepted" }; },
    async pollBot() { return { status: "unanswered", limit: "time" }; },
    async completeBotTool() { return { status: "accepted" }; },
    async abortBot() {
      aborts++;

      if (aborts === 1) throw new Error("abort failed");

      return true;
    },
  };

  const output = yield* runPiTools(service, "request-early-limit", "caller-1", { messages: [] }, {
    timeoutMs: 60_000,
    tools: [],
    reportUsage: true,
    budget: { modelRounds: 40, toolCalls: 200 },
  });

  assert.equal(output.response, null);
  assert.equal(output.limit, "time");
  assert.equal(aborts, 2);
}));

it.live("a failed cleanup abort logs a controlled recovery code without leaking raw error text", () => Effect.gen(function* () {
  const warnings: string[] = [];
  const spy = vi.spyOn(console, "warn").mockImplementation(line => { warnings.push(String(line)); });
  const secret = "SECRET_MARKER_PI_ABORT_88";

  try {
    const service: PiBotService = {
      async startBot() { return { status: "accepted" }; },
      async pollBot() {
        await new Promise(resolve => setTimeout(resolve, 25));

        return { status: "running", calls: [] };
      },
      async completeBotTool() { return { status: "accepted" }; },
      async abortBot() { throw new Error(`abort failed ${secret}`); },
    };

    const output = yield* runPiTools(service, "request-abort-fail", "caller-1", { messages: [] }, {
      timeoutMs: 5,
      tools: [],
    });

    assert.equal(output.response, null);
    assert.equal(output.limit, undefined);
    assert.equal(warnings.length, 1);
    assert.deepEqual(JSON.parse(warnings[0] ?? "{}"), {
      event: "pi_tools_client_recovery",
      operation: "abort_bot",
      code: "unknown",
    });
    assert.equal(warnings.join("\n").includes(secret), false);
  } finally {
    spy.mockRestore();
  }
}));

it.live("interrupting the caller aborts an accepted remote run once and blocks later tool delivery", () => Effect.gen(function* () {
  let aborts = 0;
  let deliveries = 0;
  let pollOpened: () => void = () => {};

  const firstPoll = new Promise<void>(resolve => { pollOpened = resolve; });

  const service: PiBotService = {
    async startBot() { return { status: "accepted" }; },
    async pollBot() {
      pollOpened();

      return await new Promise(() => {});
    },
    async completeBotTool() {
      deliveries++;

      return { status: "accepted" };
    },
    async abortBot() {
      aborts++;

      return true;
    },
  };

  const fiber = yield* Effect.forkChild(runPiTools(service, "request-interrupt", "caller-1", { messages: [] }, {
    timeoutMs: 60_000,
    tools: [],
  }));

  yield* Effect.promise(() => firstPoll);
  yield* Fiber.interrupt(fiber);

  assert.equal(aborts, 1);
  assert.equal(deliveries, 0);

  let toolAborts = 0;
  let toolDeliveries = 0;
  const traces: string[] = [];
  let toolStarted: () => void = () => {};

  const toolRunning = new Promise<void>(resolve => { toolStarted = resolve; });
  let releaseTool: () => void = () => {};

  const toolDone = new Promise<void>(resolve => { releaseTool = resolve; });
  let toolPolls = 0;

  const toolService: PiBotService = {
    async startBot() { return { status: "accepted" }; },
    async pollBot() {
      toolPolls++;

      if (toolPolls === 1) return { status: "running", calls: [{ callId: "call-1", name: "read", arguments: "{}", index: 0 }] };

      return await new Promise(() => {});
    },
    async completeBotTool() {
      toolDeliveries++;

      return { status: "accepted" };
    },
    async abortBot() {
      toolAborts++;

      return true;
    },
  };

  const toolFiber = yield* Effect.forkChild(runPiTools(toolService, "request-interrupt-tool", "caller-1", { messages: [] }, {
    timeoutMs: 60_000,
    trace: (_round, call, result) => Effect.sync(() => { traces.push(`${call.function.name}:${result}`); }),
    tools: [{
      definition: { type: "function", function: { name: "read", description: "read", parameters: {} } },
      run: () => Effect.promise(async () => {
        toolStarted();
        await toolDone;

        return "late trace";
      }),
    }],
  }));

  yield* Effect.promise(() => toolRunning);
  const interrupting = yield* Effect.forkChild(Fiber.interrupt(toolFiber));
  yield* Effect.sleep("20 millis");
  releaseTool();
  yield* Fiber.join(interrupting);

  assert.equal(toolAborts, 1);
  assert.equal(toolDeliveries, 0);
  assert.deepEqual(traces, ["read:late trace"]);
}));

it.live("mixed string and text-part messages preserve exact system text, prompt order, and separators in normal and agent modes", () => Effect.gen(function* () {
  const sent: BotRunRequest[] = [];

  const service: PiBotService = {
    async startBot(request) {
      sent.push(request);

      return { status: "accepted" };
    },
    async pollBot() { return { status: "done", text: "ok" }; },
    async completeBotTool() { return { status: "accepted" }; },
    async abortBot() { return true; },
  };

  const messages = [
    { role: "system" as const, content: "System A." },
    { role: "system" as const, content: [{ type: "text" as const, text: "System B1." }, { type: "text" as const, text: "System B2." }] },
    { role: "user" as const, content: [{ type: "text" as const, text: "User 1a." }, { type: "text" as const, text: "User 1b." }] },
    { role: "assistant" as const, content: "Assistant 2." },
    { role: "user" as const, content: "User 3." },
  ];

  yield* runPiTools(service, "request-normal-parts", "caller-1", { messages }, { tools: [] });
  yield* runPiTools(service, "request-agent-parts", "caller-1", { messages }, { tools: [], agent: {} });

  const [normal, agent] = sent;
  assert.ok(normal && agent);
  assert.equal(normal.system, "System A.\nSystem B1.\nSystem B2.");
  assert.equal(normal.prompt, JSON.stringify(messages.slice(2)));
  assert.equal(agent.system, "System A.\nSystem B1.\nSystem B2.");
  assert.equal(agent.prompt, "User 1a.\nUser 1b.\n\nAssistant 2.\n\nUser 3.");
}));

it.live("interruption during pending startBot aborts a late accepted run and does not abort a refused run", () => Effect.gen(function* () {
  let resolveAccepted: (value: { status: "accepted" | "conflict" }) => void = () => {};

  const acceptedStart = new Promise<{ status: "accepted" | "conflict" }>(resolve => { resolveAccepted = resolve; });
  let startCalled = false;
  let acceptedAborts = 0;

  const acceptedService: PiBotService = {
    async startBot() {
      startCalled = true;

      return await acceptedStart;
    },
    async pollBot() { return await new Promise(() => {}); },
    async completeBotTool() { return { status: "accepted" }; },
    async abortBot() {
      acceptedAborts++;

      return true;
    },
  };

  const acceptedFiber = yield* Effect.forkChild(runPiTools(acceptedService, "request-late-accept", "caller-1", { messages: [] }, { timeoutMs: 60_000, tools: [] }));

  while (!startCalled) yield* Effect.sleep("5 millis");
  const interruptingAccepted = yield* Effect.forkChild(Fiber.interrupt(acceptedFiber));
  yield* Effect.sleep("10 millis");
  resolveAccepted({ status: "accepted" });
  yield* Fiber.join(interruptingAccepted);
  assert.equal(acceptedAborts, 1);

  let resolveRefused: (value: { status: "accepted" | "conflict" }) => void = () => {};

  const refusedStart = new Promise<{ status: "accepted" | "conflict" }>(resolve => { resolveRefused = resolve; });
  let refusedStartCalled = false;
  let refusedAborts = 0;

  const refusedService: PiBotService = {
    async startBot() {
      refusedStartCalled = true;

      return await refusedStart;
    },
    async pollBot() { return await new Promise(() => {}); },
    async completeBotTool() { return { status: "accepted" }; },
    async abortBot() {
      refusedAborts++;

      return true;
    },
  };

  const refusedFiber = yield* Effect.forkChild(runPiTools(refusedService, "request-late-refuse", "caller-1", { messages: [] }, { timeoutMs: 60_000, tools: [] }));

  while (!refusedStartCalled) yield* Effect.sleep("5 millis");
  const interruptingRefused = yield* Effect.forkChild(Fiber.interrupt(refusedFiber));
  yield* Effect.sleep("10 millis");
  resolveRefused({ status: "conflict" });
  yield* Fiber.join(interruptingRefused);
  assert.equal(refusedAborts, 0);
}));

it.live("interruption during a pending usage abort shares the in-flight abort without sending a second abort", () => Effect.gen(function* () {
  let resolveAbort: (value: boolean) => void = () => {};

  const abortPending = new Promise<boolean>(resolve => { resolveAbort = resolve; });
  let abortStarted: () => void = () => {};

  const abortCalled = new Promise<void>(resolve => { abortStarted = resolve; });
  let aborts = 0;

  const service: PiBotService = {
    async startBot() { return { status: "accepted" }; },
    async pollBot() { return await new Promise(() => {}); },
    async completeBotTool() { return { status: "accepted" }; },
    async abortBot() {
      aborts++;
      abortStarted();

      return await abortPending;
    },
  };

  const fiber = yield* Effect.forkChild(runPiTools(service, "request-pending-abort", "caller-1", { messages: [] }, {
    timeoutMs: 20,
    reportUsage: true,
    tools: [],
  }));

  yield* Effect.promise(() => abortCalled);
  const interrupting = yield* Effect.forkChild(Fiber.interrupt(fiber));
  yield* Effect.sleep("10 millis");
  resolveAbort(true);
  yield* Fiber.join(interrupting);
  assert.equal(aborts, 1);
}));

it.live("long-poll passes bounded waitMs, wakes immediately on tool call and completion with minimal RPCs, and falls back smoothly for non-waiting peers", () => Effect.gen(function* () {
  const seenWaitMs: (number | undefined)[] = [];
  let phase: "thinking-1" | "tool" | "thinking-2" | "done" = "thinking-1";
  let notify: (() => void) | undefined;

  const trigger = () => {
    const wake = notify;
    notify = undefined;
    wake?.();
  };

  const service: PiBotService = {
    async startBot() {
      setTimeout(() => {
        phase = "tool";
        trigger();
      }, 60);

      return { status: "accepted" };
    },
    async pollBot(input) {
      seenWaitMs.push(input.waitMs);

      if (phase === "thinking-1" || phase === "thinking-2") {
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, input.waitMs ?? 0);

          notify = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      }

      if (phase === "tool") return { status: "running", calls: [{ callId: "c-1", name: "read", arguments: "{}", index: 0 }] };

      if (phase === "done") return { status: "done", text: "answered" };

      return { status: "running", calls: [] };
    },
    async completeBotTool() {
      phase = "thinking-2";
      setTimeout(() => {
        phase = "done";
        trigger();
      }, 60);

      return { status: "accepted" };
    },
    async abortBot() { return true; },
  };

  const startedAt = performance.now();

  const output = yield* runPiTools(service, "request-long-poll", "caller-1", { messages: [] }, {
    timeoutMs: 60_000,
    tools: [{
      definition: { type: "function", function: { name: "read", description: "read", parameters: {} } },
      run: () => Effect.succeed("data"),
    }],
  });

  const elapsedMs = performance.now() - startedAt;
  assert.equal(output.response, "answered");
  assert.deepEqual(seenWaitMs, [5_000, 5_000]);
  assert.ok(elapsedMs < 400, `long-poll run took ${elapsedMs}ms`);

  const shortWaits: (number | undefined)[] = [];
  let usagePolls = 0;

  const shortService: PiBotService = {
    async startBot() { return { status: "accepted" }; },
    async pollBot(input) {
      shortWaits.push(input.waitMs);
      usagePolls += 1;

      if (usagePolls === 1) {
        await new Promise(resolve => setTimeout(resolve, 150));

        return { status: "running", calls: [] };
      }

      return { status: "unanswered", limit: "time" };
    },
    async completeBotTool() { return { status: "accepted" }; },
    async abortBot() { return true; },
  };

  const timed = yield* runPiTools(shortService, "request-clamped", "caller-1", { messages: [] }, {
    timeoutMs: 80,
    reportUsage: true,
    tools: [],
  });

  assert.equal(timed.response, null);
  assert.ok(shortWaits[0] !== undefined && shortWaits[0] > 0 && shortWaits[0] <= 80, `first waitMs=${shortWaits[0]}`);
  assert.equal(shortWaits[1], undefined, "post-abort usage poll omits waitMs");
}));

it.live("a poll rejected by an older strict agent falls back to legacy polling without waitMs and recovers the full answer", () => Effect.gen(function* () {
  const seenInputs: Array<{ readonly requestId: string; readonly hasWaitMs: boolean }> = [];
  const pollTimes: number[] = [];
  const toolResults: BotToolResult[] = [];
  let legacyPolls = 0;

  const oldAgent: PiBotService = {
    async startBot() { return { status: "accepted" }; },
    async pollBot(input) {
      seenInputs.push({ requestId: input.requestId, hasWaitMs: "waitMs" in input });
      pollTimes.push(performance.now());

      if ("waitMs" in input) return { status: "unanswered" };
      legacyPolls += 1;

      if (legacyPolls === 1) return { status: "running", calls: [] };

      if (legacyPolls === 2) return { status: "running", calls: [{ callId: "old-call-1", name: "read", arguments: "{}", index: 0 }] };

      if (toolResults.length === 0) return { status: "running", calls: [] };

      return { status: "done", text: "Legacy agent answer." };
    },
    async completeBotTool(input) {
      toolResults.push(input);

      return { status: "accepted" };
    },
    async abortBot() { return true; },
  };

  const output = yield* runPiTools(oldAgent, "request-mixed-version", "caller-1", { messages: [] }, {
    timeoutMs: 60_000,
    tools: [{
      definition: { type: "function", function: { name: "read", description: "read", parameters: {} } },
      run: () => Effect.succeed("tool-data"),
    }],
  });

  assert.equal(output.response, "Legacy agent answer.");
  assert.equal(toolResults.length, 1);
  assert.deepEqual(seenInputs, [
    { requestId: "request-mixed-version", hasWaitMs: true },
    { requestId: "request-mixed-version", hasWaitMs: false },
    { requestId: "request-mixed-version", hasWaitMs: false },
    { requestId: "request-mixed-version", hasWaitMs: false },
  ]);
  const legacyDelayMs = (pollTimes[2] ?? 0) - (pollTimes[1] ?? 0);
  assert.ok(legacyDelayMs >= 80, `legacy idle poll waited ${legacyDelayMs}ms instead of ~100ms`);
}));

it.live("budgets omit toolCalls by default, accept legacy and uncapped toolCalls, and serve tool call indices at and past 256", () => Effect.gen(function* () {
  const decodeBotToolCallOption = Schema.decodeUnknownOption(botToolCall, strictFields);
  const decodeBotRunStateOption = Schema.decodeUnknownOption(botRunState, strictFields);
  const base = { requestId: "request", actorId: "caller", system: "", prompt: "Help", tools: [] };

  assert.deepEqual(BOT_RUN_BACKSTOP, { modelRounds: 40 });
  assert.equal("toolCalls" in BOT_RUN_BACKSTOP, false);
  assert.equal(isBotRunRequest({ ...base, budget: { modelRounds: 160, elapsedMs: 840_000 } }), true);
  assert.equal(isBotRunRequest({ ...base, budget: { modelRounds: 160, toolCalls: 200, elapsedMs: 840_000 } }), true);
  assert.equal(isBotRunRequest({ ...base, budget: { modelRounds: 160, toolCalls: 500, elapsedMs: 840_000 } }), true);
  assert.equal(isBotRunRequest({ ...base, budget: { modelRounds: 160, toolCalls: 0, elapsedMs: 840_000 } }), false);
  assert.equal(isBotRunRequest({ ...base, budget: { modelRounds: 161, elapsedMs: 840_000 } }), false);
  assert.equal(isBotRunRequest({ ...base, budget: { modelRounds: 160, elapsedMs: 840_001 } }), false);

  assert.equal(Option.isSome(decodeBotToolCallOption({ callId: "c-256", name: "read", arguments: "{}", index: 256 })), true);
  assert.equal(Option.isSome(decodeBotToolCallOption({ callId: "c-300", name: "read", arguments: "{}", index: 300 })), true);
  assert.equal(Option.isSome(decodeBotToolCallOption({ callId: "c-neg", name: "read", arguments: "{}", index: -1 })), false);

  const burst = Array.from({ length: 301 }, (_, index) => ({ callId: `call-${index}`, name: "read", arguments: "{}", index }));
  assert.equal(Option.isSome(decodeBotRunStateOption({ status: "running", calls: burst })), true);

  const sentBudgets: BotRunRequest["budget"][] = [];
  const completed: string[] = [];
  const tracedIndices: number[] = [];

  const service: PiBotService = {
    async startBot(request) {
      sentBudgets.push(request.budget);

      return { status: "accepted" };
    },
    async pollBot() {
      if (completed.length === burst.length) return { status: "done", text: "All 301 read." };

      return { status: "running", calls: burst.filter(item => !completed.includes(item.callId)) };
    },
    async completeBotTool(input) {
      completed.push(input.callId);

      return { status: "accepted" };
    },
    async abortBot() { return true; },
  };

  const output = yield* runPiTools(service, "request-301", "caller-1", { messages: [] }, {
    timeoutMs: 60_000,
    budget: { modelRounds: 40 },
    trace: (_round, _call, _result, index) => Effect.sync(() => {
      if (index !== undefined) tracedIndices.push(index);
    }),
    tools: [{
      definition: { type: "function", function: { name: "read", description: "read", parameters: {} } },
      run: () => Effect.succeed("ok"),
    }],
  });

  assert.equal(output.response, "All 301 read.");
  assert.equal(completed.length, 301);
  assert.equal(sentBudgets[0] !== undefined && "toolCalls" in sentBudgets[0], false);
  assert.deepEqual(sentBudgets[0], { modelRounds: 40, elapsedMs: 60_000 });
  assert.equal(tracedIndices.includes(256), true);
  assert.equal(tracedIndices.includes(300), true);
}));
