import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { fallbackReason, type TextModelAi } from "@tiger/core/text-model";
import * as Predicate from "effect/Predicate";
import { withAiRelay, type AiRelayBinding } from "../src/ai-relay.ts";

const OPTIONS = { gateway: { id: "default", skipCache: true, collectLog: false, metadata: { feature: "synthetic-feature" } } };

const INPUT = { messages: [{ role: "user" as const, content: "private synthetic prompt" }], max_tokens: 1 };

function relayReturning(respond: () => Response) {
  const calls: { readonly url: string; readonly init: RequestInit }[] = [];

  const binding: AiRelayBinding = {
    fetch: async (url, init) => {
      calls.push({ url, init });

      return respond();
    },
  };

  return { calls, binding };
}

function nativeAi() {
  const runs: string[] = [];

  return {
    runs,
    searches: "native-search",
    async run(...[model]: Parameters<TextModelAi["run"]>) {
      runs.push(model);

      return { response: "native" };
    },
    async websearch(this: { readonly searches: string }) {
      return Response.json({ from: this.searches });
    },
  };
}

test("without AI_RELAY the environment is unchanged", () => {
  const env = { AI: nativeAi() };

  assert.equal(withAiRelay(env), env);
});

test("with AI_RELAY a run is one relay request and web search stays on Workers AI", async () => {
  for (const result of [{ response: "relay" }, [{ label: "POSITIVE", score: 0.9 }]]) {
    const relay = relayReturning(() => Response.json(result));
    const native = nativeAi();
    const env = withAiRelay({ AI: native, AI_RELAY: relay.binding });

    assert.deepEqual(await env.AI.run("@cf/synthetic/model", INPUT, OPTIONS), result);
    assert.deepEqual(native.runs, []);

    assert.deepEqual(relay.calls.map(call => [call.url, call.init.method, call.init.redirect]), [["http://ai-relay.internal/ai/run", "POST", "manual"]]);
    assert.deepEqual(JSON.parse(String(relay.calls[0]?.init.body)), { model: "@cf/synthetic/model", input: INPUT, feature: "synthetic-feature", skipCache: true });

    const search: unknown = await (await env.AI.websearch?.())?.json();

    assert.deepEqual(search, { from: "native-search" });
  }
});

test("a failed relay run is not sent again and its error holds no prompt or answer", async () => {
  const cases = [
    [() => new Response("private synthetic answer", { status: 429 }), "rate limit"],
    [() => new Response("private synthetic answer", { status: 504 }), "timeout"],
    [() => new Response("private synthetic answer", { status: 500 }), "error"],
    [() => new Response(null, { status: 307, headers: { Location: "http://ai-relay.internal/again" } }), "error"],
    [() => new Response("private synthetic answer"), "error"],
    [() => Response.json("private synthetic answer"), "error"],
  ] as const;

  for (const [respond, reason] of cases) {
    const relay = relayReturning(respond);
    const native = nativeAi();

    await assert.rejects(withAiRelay({ AI: native, AI_RELAY: relay.binding }).AI.run("@cf/synthetic/model", INPUT, OPTIONS), error => {
      assert.ok(error instanceof Error);
      assert.doesNotMatch(`${error.message} ${error.stack}`, /private synthetic/u);
      assert.equal(fallbackReason(error.message), reason);

      return true;
    });

    assert.equal(relay.calls.length, 1);
    assert.deepEqual(native.runs, []);
  }
});

test("every production entrypoint that can call a model gets the relay", async () => {
  const runKey = Symbol.for("tiger.test.aiRelay.run");
  const seen: string[] = [];
  const relay = relayReturning(() => Response.json({ response: "relay" }));

  Reflect.set(globalThis, runKey, async (entry: string, env: { readonly AI: ReturnType<typeof nativeAi> & { run(...args: unknown[]): Promise<object> } }) => {
    await env.AI.run("@cf/synthetic/model", INPUT, OPTIONS);
    seen.push(entry);
  });

  const stub = (source: string) => ({
    url: `data:text/javascript,${encodeURIComponent(`const run = Reflect.get(globalThis, Symbol.for('tiger.test.aiRelay.run'));\n${source}`)}`,
    shortCircuit: true,
  });

  const stubs = new Map(Object.entries({
    "cloudflare:workers": "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkflowEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export const env = {};",
    "@sentry/cloudflare": "export const addBreadcrumb = () => {}, captureException = () => {}, logger = {}, startSpan = () => {}; export const withSentry = (_options, handler) => handler; export const instrumentWorkflowWithSentry = (_options, cls) => cls; export const instrumentDurableObjectWithSentry = (_options, cls) => cls;",
    "./index.ts": "export default { async fetch(_request, env) { await run('fetch', env); return new Response('ok'); }, async queue(_batch, env) { await run('queue', env); }, async scheduled(_controller, env) { await run('scheduled', env); } };",
    "./prep-draft-workflow.ts": "export const runPrepDraftWorkflow = (env) => run('prep-draft', env);",
    "./discord-gateway-object.ts": "export class DiscordGateway { constructor(_ctx, env) { this.env = env; } ensure() { return run('discord-gateway', this.env); } }",
  }));

  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const source = stubs.get(specifier);

      return source === undefined ? next(specifier, context) : stub(source);
    },
  });

  try {
    const loaded: unknown = await import(`${new URL("../src/main.ts", import.meta.url).href}?ai-relay-wiring`);

    assert.ok(Predicate.isObject(loaded) && Predicate.hasProperty(loaded, "default") && Predicate.isObject(loaded.default));
    assert.ok(Predicate.hasProperty(loaded, "PrepDraftWorkflow") && Predicate.isFunction(loaded.PrepDraftWorkflow));
    assert.ok(Predicate.hasProperty(loaded, "DiscordGateway") && Predicate.isFunction(loaded.DiscordGateway));

    const entry = loaded.default;

    assert.ok(Predicate.hasProperty(entry, "fetch") && Predicate.isFunction(entry.fetch));
    assert.ok(Predicate.hasProperty(entry, "queue") && Predicate.isFunction(entry.queue));
    assert.ok(Predicate.hasProperty(entry, "scheduled") && Predicate.isFunction(entry.scheduled));

    const env = { AI: nativeAi(), AI_RELAY: relay.binding };

    await entry.fetch(new Request("https://tigerteam.gg/about"), env, {});
    await entry.queue({ messages: [] }, env, {});
    await entry.scheduled({ scheduledTime: 0 }, env);
    await Reflect.construct(loaded.PrepDraftWorkflow, [{}, env]).run({}, {});
    await Reflect.construct(loaded.DiscordGateway, [{}, env]).ensure();

    assert.deepEqual(seen, ["fetch", "queue", "scheduled", "prep-draft", "discord-gateway"]);
    assert.equal(relay.calls.length, seen.length);
    assert.deepEqual(env.AI.runs, []);
  } finally {
    hooks.deregister();
    Reflect.deleteProperty(globalThis, runKey);
  }
});
