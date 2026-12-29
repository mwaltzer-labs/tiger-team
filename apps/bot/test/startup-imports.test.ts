import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import * as EffectContext from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { PROD_VARS } from "../prod-vars.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import type { Env } from "../src/index.ts";
import type { WaitUntilContext } from "../src/stores/d1.ts";
import type { RequestEnv } from "../src/bot-requests.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

const CLOUDFLARE_WORKERS_STUB = "data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkflowEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export const env = {};";

const HEAVY_MODULES = [
  "agent-tools.ts",
  "agent-skills.ts",
  "agent-eval.ts",
  "bot-runner.ts",
  "bot-requests.ts",
  "discord-report.ts",
  "events.ts",
  "events-activity.ts",
  "events-object.ts",
  "addon-api.ts",
  "addon-web.ts",
  "application-jobs.ts",
  "discord-standby.ts",
  "raid-jobs.ts",
  "loot-board.ts",
  "prep-draft-workflow.ts",
  "patchbot-feed.ts",
];

function unusedDatabase(): Env["DB"] {
  const fail = (): never => { throw new Error("unexpected database access"); };

  return {
    prepare: fail,
    batch: fail,
  };
}

function makeEnv(): Env {
  return {
    ...BOT_ENV_DEFAULTS,
    ...PROD_VARS,
    AH_FILES: new MemoryAuctionBucket(),
    DB: unusedDatabase(),
    DISCORD_BOT_TOKEN: "synthetic-token",
    DISCORD_PUBLIC_KEY: "00",
    DISCORD_CLIENT_SECRET: "synthetic-client",
    DISCORD_APPLICATION_ID: "100000000000000001",
    FORM_SECRET: "synthetic-form-secret",
    PUBLIC_SITE_ORIGIN: "https://tigerteam.gg",
    ASSETS: { fetch: async () => new Response("asset-ok", { status: 200 }) },
    FILES: { get: async () => null },
    JOBS: { send: async () => undefined },
    JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
    AI: { run: async () => ({ response: "ready" }) },
  };
}

function recordImports(blocked: readonly string[]) {
  const seen = new Set<string>();

  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "cloudflare:workers") {
        return { url: CLOUDFLARE_WORKERS_STUB, shortCircuit: true };
      }

      const resolved = next(specifier, context);

      if (blocked.some(part => resolved.url.includes(part))) {
        seen.add(resolved.url);
      }

      return resolved;
    },
  });

  return {
    seen: () => [...seen],
    restore: () => hooks.deregister(),
  };
}

test("bot entrypoints defer the heavy handler, workflow, durable object, and capability graphs", async () => {
  const mainTrace = recordImports([
    "/apps/bot/src/index.ts",
    "/apps/bot/src/operation-layer.ts",
    "/apps/bot/src/agent-tools-api.ts",
    "/apps/bot/src/capabilities/",
    "/apps/bot/src/cartridges/",
    "/apps/bot/src/cartridges.ts",
    "/apps/bot/src/cartridges-runtime.ts",
    "/packages/ui/src/data-report.ts",
    ...HEAVY_MODULES.map(name => `/apps/bot/src/${name}`),
  ]);

  try {
    const main = await import("../src/main.ts");

    assert.ok(Predicate.isFunction(main.default.fetch));
    assert.ok(Predicate.isFunction(main.RaidReviewWorkflow));
    assert.ok(Predicate.isFunction(main.PrepDraftWorkflow));
    assert.ok(Predicate.isFunction(main.DiscordGateway));
    assert.ok(Predicate.isFunction(main.EventObject));
    assert.ok(Predicate.isFunction(main.EventObject.prototype.peekCreate), "The Worker must forward creation receipt reads.");
    assert.deepEqual(mainTrace.seen(), []);
  } finally {
    mainTrace.restore();
  }

  const indexTrace = recordImports([
    "/apps/bot/src/operation-layer.ts",
    "/apps/bot/src/agent-tools-api.ts",
    "/apps/bot/src/capabilities/",
    "/apps/bot/src/cartridges/",
    "/apps/bot/src/cartridges.ts",
    "/apps/bot/src/cartridges-runtime.ts",
    "/packages/ui/src/data-report.ts",
    ...HEAVY_MODULES.map(name => `/apps/bot/src/${name}`),
  ]);

  try {
    const { handleRequest } = await import("../src/index.ts");
    const context: WaitUntilContext = { waitUntil() {} };

    const env = makeEnv();

    const redirect = await handleRequest(new Request("https://www.tigerteam.gg/about"), env, context);

    assert.equal(redirect.status, 301);
    assert.equal(redirect.headers.get("location"), "https://tigerteam.gg/about");

    const asset = await handleRequest(new Request("https://tigerteam.gg/about"), env, context);

    assert.equal(asset.status, 200);
    assert.equal(await asset.text(), "asset-ok");

    assert.deepEqual(indexTrace.seen(), []);
  } finally {
    indexTrace.restore();
  }
});

test("agent-tools-api rejects invalid requests without loading the toolbox or capability schemas", async () => {
  const trace = recordImports([
    "/apps/bot/src/operation-layer.ts",
    "/apps/bot/src/agent-tools.ts",
    "/apps/bot/src/agent-skills.ts",
    "/apps/bot/src/capabilities/",
    "/apps/bot/src/cartridges/",
    "/apps/bot/src/cartridges.ts",
    "/apps/bot/src/cartridges-runtime.ts",
    "/packages/ui/src/data-report.ts",
  ]);

  try {
    const { prepareAgentTool } = await import("../src/agent-tools-api.ts");
    const noopFetch: typeof fetch = async () => new Response(null, { status: 500 });

    const statusOf = async (request: Request, env: RequestEnv): Promise<number> => {
      const program = await prepareAgentTool(request, env, withDiscordGlobalLimit(noopFetch, createDiscordGlobalLimit()), "2026-12-16T00:00:00Z");

      assert.ok(Exit.isExit(program) && Exit.isSuccess(program));
      assert.ok(program.value instanceof Response);

      return program.value.status;
    };

    const unconfigured: RequestEnv = makeEnv();

    assert.equal(await statusOf(new Request("https://tigerteam.gg/agent-tools/bad", { method: "POST" }), unconfigured), 404);
    assert.equal(await statusOf(new Request("https://tigerteam.gg/agent-tools/read/find_member", { method: "GET" }), unconfigured), 405);
    assert.equal(await statusOf(new Request("https://tigerteam.gg/agent-tools/read/find_member", { method: "POST" }), unconfigured), 503);

    const configured: RequestEnv = { ...makeEnv(), AGENT_RUN_TOKEN_SECRET: "test-secret-for-invalid-token-check" };

    assert.equal(await statusOf(new Request("https://tigerteam.gg/agent-tools/read/find_member", {
      method: "POST",
      headers: { Authorization: "Bearer not-a-valid-token" },
    }), configured), 401);

    assert.deepEqual(trace.seen(), []);
  } finally {
    trace.restore();
  }
});

test("native contracts defer JSON schema generation and cache parameters and tool definitions", async () => {
  const { strictParameters } = await import("../src/capabilities/effect-parameters.ts");
  const { toolDefinition } = await import("../src/capabilities/agent.ts");
  const { chatTool } = await import("../src/capabilities/chat-tool.ts");
  const { defineContract, implement } = await import("../src/capabilities/contract.ts");
  const { runCapability: run } = await import("./run-effect.ts");

  const querySchema = Schema.Struct({ query: Schema.String });

  {
    const webSearchContract = defineContract({
      name: "web_search",
      description: "Deferred parameters.",
      input: querySchema,
      get parameters() {
        return strictParameters(Schema.String);
      },
      output: Schema.Struct({ ok: Schema.Boolean }),
      failure: Schema.Never,
      annotations: { readOnly: true },
    });

    const deferred = implement(webSearchContract, input => Effect.succeed({ ok: input.query.length > 0 }));
    const executed = await run(deferred, { query: "ore" }, EffectContext.empty());

    assert.ok(Result.isSuccess(executed));
    assert.deepEqual(executed.success, { ok: true });
    assert.throws(() => deferred.contract.parameters, /Tool parameters require an object Effect schema/u);
    assert.throws(() => toolDefinition(deferred.contract), /Tool parameters require an object Effect schema/u);
  }

  {
    const webSearchContract = defineContract({
      name: "web_search",
      description: "Cached parameters.",
      input: querySchema,
      get parameters() {
        return strictParameters(querySchema);
      },
      chat: { arguments: "required", invalid: "Bad query." } as const,
      output: Schema.Struct({ query: Schema.String }),
      failure: Schema.Never,
      annotations: { readOnly: true },
    });

    const cached = implement(webSearchContract, input => Effect.succeed(input));

    assert.ok(Result.isSuccess(await run(cached, { query: "ore" }, EffectContext.empty())));

    const firstDefinition = toolDefinition(webSearchContract);

    assert.deepEqual((await chatTool(cached, EffectContext.empty())).definition, firstDefinition);
    assert.deepEqual(firstDefinition.function.parameters, strictParameters(querySchema));
  }
});

test("main.ts passes sentryTelemetry into fetch, queue, and scheduled worker entrypoints", async () => {
  const sinkKey = Symbol.for("tiger.test.l601.sentrySink");

  const captured: { readonly area: string; readonly step: string; readonly failure: string }[] = [];
  const logged: string[] = [];
  const received = { fetch: false, queue: false, scheduled: false };

  const sink = {
    captureException(_error: Error, hint?: { readonly tags?: Readonly<Record<string, string>> }) {
      if (hint?.tags !== undefined) {
        captured.push({ area: hint.tags["area"] ?? "", step: hint.tags["step"] ?? "", failure: hint.tags["failure"] ?? "" });
      }
    },
    logInfo(name: string) {
      logged.push(name);
    },
    mark(kind: "fetch" | "queue" | "scheduled", hasTelemetry: boolean) {
      received[kind] = hasTelemetry;
    },
  };

  Reflect.set(globalThis, sinkKey, sink);

  const sentryStub = [
    "const sink = Reflect.get(globalThis, Symbol.for('tiger.test.l601.sentrySink'));",
    "export const withSentry = (_opts, handler) => handler;",
    "export const instrumentWorkflowWithSentry = (_opts, cls) => cls;",
    "export const instrumentDurableObjectWithSentry = (_opts, cls) => cls;",
    "export const captureException = (error, hint) => sink.captureException(error, hint);",
    "export const addBreadcrumb = () => {};",
    "export const logger = { info(name) { sink.logInfo(name); } };",
    "export const startSpan = (_opts, run) => run();",
  ].join("\n");

  const indexStub = [
    "const sink = Reflect.get(globalThis, Symbol.for('tiger.test.l601.sentrySink'));",
    "export default {",
    "  async fetch(_req, _env, _ctx, report) { sink.mark('fetch', report !== undefined); report?.event('l601_fetch'); report?.failure('http', 'l601_fetch', 'code', new Error('boom')); return new Response('ok'); },",
    "  async queue(_batch, _env, _ctx, report) { sink.mark('queue', report !== undefined); report?.event('l601_queue'); report?.failure('queue', 'l601_queue', 'code', new Error('boom')); },",
    "  async scheduled(_ctrl, _env, report) { sink.mark('scheduled', report !== undefined); report?.event('l601_scheduled'); report?.failure('scheduled', 'l601_scheduled', 'code', new Error('boom')); },",
    "};",
  ].join("\n");

  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "cloudflare:workers") return { url: CLOUDFLARE_WORKERS_STUB, shortCircuit: true };

      if (specifier === "@sentry/cloudflare") return { url: `data:text/javascript,${encodeURIComponent(sentryStub)}`, shortCircuit: true };

      if (specifier === "./index.ts" && context.parentURL?.includes("l601-telemetry-wiring")) {
        return { url: `data:text/javascript,${encodeURIComponent(indexStub)}`, shortCircuit: true };
      }

      return next(specifier, context);
    },
  });

  try {
    const mainUrl = `${new URL("../src/main.ts", import.meta.url).href}?l601-telemetry-wiring`;
    const loaded: unknown = await import(mainUrl);

    assert.ok(Predicate.isObject(loaded) && Predicate.hasProperty(loaded, "default") && Predicate.isObject(loaded.default));
    const entry = loaded.default;
    assert.ok(Predicate.hasProperty(entry, "fetch") && Predicate.isFunction(entry.fetch));
    assert.ok(Predicate.hasProperty(entry, "queue") && Predicate.isFunction(entry.queue));
    assert.ok(Predicate.hasProperty(entry, "scheduled") && Predicate.isFunction(entry.scheduled));

    const workerEnv = makeEnv();
    const ctx: WaitUntilContext = { waitUntil() {} };

    const fetchRes: unknown = await entry.fetch(new Request("https://tigerteam.gg/about"), workerEnv, ctx);
    assert.ok(fetchRes instanceof Response);
    assert.equal(fetchRes.status, 200);
    await entry.queue({ messages: [] }, workerEnv, ctx);
    await entry.scheduled({ scheduledTime: Date.parse("2026-12-18T18:00:00.000Z") }, workerEnv);

    assert.deepEqual(received, { fetch: true, queue: true, scheduled: true });
    assert.deepEqual(logged, ["l601_fetch", "l601_queue", "l601_scheduled"]);
    assert.deepEqual(captured, [
      { area: "http", step: "l601_fetch", failure: "code" },
      { area: "queue", step: "l601_queue", failure: "code" },
      { area: "scheduled", step: "l601_scheduled", failure: "code" },
    ]);
  } finally {
    hooks.deregister();
    Reflect.deleteProperty(globalThis, sinkKey);
  }
});
