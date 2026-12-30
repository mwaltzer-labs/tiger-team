import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";
import type { AddonJson } from "../src/stores/addon-wire.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { WorkOrderStore } from "../src/stores/work-order-store.ts";
import type { D1Database, D1PreparedStatement } from "@tiger/core/d1-types";
import { botRunRequest, unconfirmedWrite } from "@tiger/core/pi-bot";
import { RUN_TOKEN_SECONDS, signRunToken } from "@tiger/core/run-token";
import { UPLOAD } from "./core/addon-fixture.ts";
import { GUILD_ID, fixtureId } from "../corpus/world.ts";
import { toolbox } from "../src/agent-tools.ts";
import { PrivacyLedger } from "../src/privacy-ledger.ts";
import { prepareAgentTool } from "../src/agent-tools-api.ts";
import { AGENT_TOOLS } from "../src/agent-tool-registry.ts";
import { runCreateWorkOrder, workOrderTools, type CreateWorkOrderActionOutcome } from "../src/cartridges/guild-crafts/runtime.ts";
import { run as runEffect, runExit, runPrepared, invokeCapability as invoke, runCapability as run, runPure } from "./run-effect.ts";

import { LeaseLost } from "../src/capabilities/lease.ts";
import { toolDefinition } from "../src/capabilities/agent.ts";
import { InvalidInput, RequestTime } from "../src/capabilities/contract.ts";
import {
  CREATE_WORK_ORDER_AMBIGUOUS_MESSAGE,
  CREATE_WORK_ORDER_CREATED_MESSAGE,
  CREATE_WORK_ORDER_DUPLICATE_MESSAGE,
  CREATE_WORK_ORDER_INVALID_CALL_ID_MESSAGE,
  CREATE_WORK_ORDER_INVALID_MESSAGE,
  CREATE_WORK_ORDER_MISSING_CALL_ID_MESSAGE,
  CREATE_WORK_ORDER_REFUSALS,
  CREATE_WORK_ORDER_UNAVAILABLE_MESSAGE,
  CREATE_WORK_ORDER_UNKNOWN_COMMIT_MESSAGE,
  CreateWorkOrderAccess,
  CreateWorkOrderEvidenceUnavailable,
  createWorkOrder,
  createWorkOrderContract,
  projectCreateWorkOrderClarify,
  projectCreateWorkOrderRefusal,
  projectCreateWorkOrderTool,
  type CreateWorkOrderFailure,
  type CreateWorkOrderOutput,
  type CreateWorkOrderServices,
  type CreateWorkOrderWriter,
} from "../src/capabilities/work-orders.ts";
import { NO_INTAKE } from "../src/outside-content.ts";
import { quietStack } from "./quiet-stack.ts";
import { RUN_TOKEN_SECRET, Stack } from "./agent-live/stack.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { boundTools } from "./bound-tools.ts";
import { rolesOf } from "../src/agent-tool-registry.ts";

const decodeBotRunRequest = Schema.decodeUnknownSync(botRunRequest, { onExcessProperty: "error" });

const NOW = Date.parse(UPLOAD) / 1000;

const CALLER = fixtureId("member.m08");

const CRAFTER = fixtureId("member.m09");

const OTHER = fixtureId("member.m10");

const GUEST = fixtureId("member.g01");

const UNKNOWN = "990000000000000099";

const EXPECTED_INVALID_JSON = JSON.stringify({ outcome: "refused", error: CREATE_WORK_ORDER_INVALID_MESSAGE });

const EXPECTED_MISSING_CALL_ID_JSON = JSON.stringify({ outcome: "refused", error: CREATE_WORK_ORDER_MISSING_CALL_ID_MESSAGE });

const EXPECTED_INVALID_CALL_ID_JSON = JSON.stringify({ outcome: "refused", error: CREATE_WORK_ORDER_INVALID_CALL_ID_MESSAGE });

const BAGS = { key: "18405", name: "Stitch Runecloth Bag", item: "Runecloth Bag", itemId: 14046, recipeId: 18405 };

const SAME_NAME = { key: "90001", name: "Runecloth Bag", item: "Runecloth Bag", itemId: 14046, recipeId: 90001 };

const readSource = (relativePath: string): string => readFileSync(new URL(relativePath, import.meta.url), "utf8");

const orderView = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^wo_[a-f0-9]{32}$/u)), state: Schema.String, recipe: Schema.String, profession: Schema.String, quantity: Schema.Finite,
  materials: Schema.String, targeted: Schema.Boolean, created_at: Schema.String, expires_at: Schema.String,
});

const created = Schema.Struct({ outcome: Schema.Literals(["created", "duplicate"]), order: orderView, message: Schema.String });

const clarify = Schema.Struct({ outcome: Schema.Literal("clarify"), error: Schema.String, candidates: Schema.Array(Schema.Struct({ reference: Schema.String, recipe: Schema.String, item: Schema.NullOr(Schema.String), profession: Schema.String })) });

const refused = Schema.Struct({ outcome: Schema.Literal("refused"), error: Schema.String });

const outcome = Schema.Union([created, clarify, refused]);

const envelope = Schema.Struct({ text: Schema.String, isError: Schema.Boolean });

const isInsertOrder = (query: string): boolean => /^\s*INSERT\s+INTO\s+guild_work_orders\b/iu.test(query);

const isActiveMemberQuery = (query: string): boolean => query.includes("FROM members WHERE id = ? AND left_at IS NULL");

const isReplayQuery = (query: string): boolean => query.includes("o.content_digest AS content_digest FROM guild_work_orders");

const isReadOrderQuery = (query: string): boolean => query.includes("FROM guild_work_orders o WHERE o.id = ?");

const isCatalogQuery = (query: string): boolean => query.includes("FROM addon_learned_recipes");

interface DbHooks {
  readonly onPrepare?: (query: string) => void;
  readonly onBind?: (query: string) => void;
  readonly onFirst?: <T extends object>(query: string, execute: () => Promise<T | null>) => Promise<T | null>;
  readonly onAll?: <T extends object>(query: string, execute: () => Promise<{ readonly results: T[] }>) => Promise<{ readonly results: T[] }>;
}

function wrapDb(base: D1Database, hooks: DbHooks = {}): D1Database {
  const wrap = (query: string, stmt: D1PreparedStatement): D1PreparedStatement => ({
    bind: (...values) => {
      hooks.onBind?.(query);

      return wrap(query, stmt.bind(...values));
    },
    first: <T extends object>(): Promise<T | null> => {
      const execute = () => stmt.first<T>();

      return hooks.onFirst === undefined ? execute() : hooks.onFirst(query, execute);
    },
    all: <T extends object>(): Promise<{ readonly results: T[] }> => {
      const execute = () => stmt.all<T>();

      return hooks.onAll === undefined ? execute() : hooks.onAll(query, execute);
    },
    run: () => stmt.run(),
  });

  return {
    prepare: query => {
      hooks.onPrepare?.(query);

      return wrap(query, base.prepare(query));
    },
  };
}

async function requireTool(db: D1Database, requester = CALLER, requestId = "req-direct") {
  const tools = await boundTools(db, workOrderTools({ requester, requestId, now: UPLOAD }));
  assert.equal(tools.length, 2);
  const tool = tools.find(entry => entry.definition.function.name === "create_work_order");
  assert.ok(tool !== undefined);

  return tool;
}

const orderCount = (guild: Stack): number =>
  Number(guild.database.prepare("SELECT COUNT(*) AS n FROM guild_work_orders").get()?.["n"]);

const orderIds = (guild: Stack): string[] =>
  guild.database.prepare("SELECT id FROM guild_work_orders ORDER BY id").all().map(row => String(row["id"]));

function stack(index: number) {
  const guild = quietStack(index);

  for (const [member, first, profession, recipe] of [[CRAFTER, "Order", "tailoring", BAGS], [OTHER, "Second", "leatherworking", SAME_NAME]] as const) {
    const row = guild.database.prepare(`INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main)
      VALUES (?, ?, 'Stitcher', 'mage', 'frost', 'ranged', 0) RETURNING id`).get(member, first);

    const character = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.Finite }))(row).id;

    guild.database.prepare(`INSERT INTO addon_character_crafts (character_id, profession, recipes_scanned_at, recipes_hash, updated_at)
      VALUES (?, ?, ?, 'aabbccdd', ?)`).run(character, profession, NOW, UPLOAD);

    guild.database.prepare(`INSERT INTO addon_learned_recipes (character_id, profession, recipe_key, recipe_name, item_name, item_id, recipe_id)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(character, profession, recipe.key, recipe.name, recipe.item, recipe.itemId, recipe.recipeId);
  }

  return guild;
}

async function open(guild: Stack, requester: string) {
  const channel = guild.sim.openDm(requester);
  const message = guild.sim.say(channel, requester, "please craft me a bag");

  await guild.hook(message, channel, requester, "please craft me a bag", null, true);
  guild.database.prepare("UPDATE bot_requests SET created_at = ? WHERE message_id = ?").run(UPLOAD, message);
  guild.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'test-worker', lease_until = '2099-01-01T00:00:00Z' WHERE run_id = ?").run(message);
  const token = await signRunToken(RUN_TOKEN_SECRET, { v: 1, requester, guild: GUILD_ID, channel, dm: true, run: message, exp: NOW + RUN_TOKEN_SECONDS });

  const postRaw = async (
    family: "read" | "write",
    rawBody: string,
    options: { readonly auth?: string; readonly db?: D1Database } = {},
  ) => {
    const auth = options.auth ?? token;
    const db = options.db ?? guild.env.DB;

    const response = await runPrepared(db, prepareAgentTool(new Request(`https://tools.test/agent-tools/${family}/create_work_order`, {
      method: "POST",
      headers: { authorization: `Bearer ${auth}` },
      body: rawBody,
    }), { ...guild.env }, withDiscordGlobalLimit(guild.transport, createDiscordGlobalLimit()), UPLOAD));

    const body = Schema.decodeUnknownSync(envelope, strictFields)(await response.json());

    return { status: response.status, text: body.text, isError: body.isError };
  };

  return {
    runId: message,
    channel,
    token,
    postRaw,
    call: (
      family: "read" | "write",
      args: string,
      callId: string,
      options: { readonly auth?: string; readonly db?: D1Database } = {},
    ) => postRaw(family, JSON.stringify({ callId, arguments: args }), options),

    orders: () => runEffect(guild.env.DB, Effect.flatMap(WorkOrderStore, store => store.requestedByMe(requester, UPLOAD))),
    count: () => orderCount(guild),
  };
}

function makeStubServices(
  callId: string | undefined,
  create: CreateWorkOrderWriter,
): Context.Context<CreateWorkOrderServices> {
  return Context.make(RequestTime, { now: UPLOAD }).pipe(
    Context.add(CreateWorkOrderAccess, { callId, create }),
  );
}

test("the registered tool starts one order of the caller's run, and a repeat of the same call starts nothing new", async t => {
  const guild = stack(1);

  t.after(() => guild.close());
  assert.deepEqual(AGENT_TOOLS.create_work_order, { access: "write", who: "member", where: "anywhere", private: true });

  const runSession = await open(guild, CALLER);
  const args = JSON.stringify({ recipe: "Stitch Runecloth Bag", quantity: 2, materials: "have", note: "for the raid" });
  const sharedCallPrefix = "x".repeat(220);
  const firstCallId = `${sharedCallPrefix}-one`;

  assert.equal((await runSession.call("read", args, "call-read")).status, 403, "the tool is in the write family");

  const started = await runSession.call("write", args, firstCallId);

  assert.equal(started.status, 200);
  assert.equal(started.isError, false);
  const first = Schema.decodeUnknownSync(created)(JSON.parse(started.text));

  assert.equal(first.outcome, "created");
  assert.equal(first.order.state, "open");
  assert.equal(first.order.recipe, "Stitch Runecloth Bag");
  assert.equal(first.order.profession, "tailoring");
  assert.equal(first.order.quantity, 2);
  assert.equal(first.order.materials, "have");
  assert.equal(first.order.targeted, false);
  assert.match(first.message, /Saved/u);

  const stored = await runSession.orders();

  assert.deepEqual(stored.map(order => [order.id, order.requester_id, order.quantity, order.materials, order.note, order.state]),
    [[first.order.id, CALLER, 2, "have", "for the raid", "open"]]);

  const retried = await runSession.call("write", args, firstCallId);
  const second = Schema.decodeUnknownSync(created)(JSON.parse(retried.text));

  assert.equal(second.outcome, "duplicate");
  assert.equal(second.order.id, first.order.id);
  assert.match(second.message, /already started/u);
  assert.equal(runSession.count(), 1);

  const aimed = Schema.decodeUnknownSync(created)(JSON.parse((await runSession.call("write", JSON.stringify({ recipe: "tailoring:18405", quantity: 1, materials: "none", crafter: CRAFTER }), `${sharedCallPrefix}-two`)).text));

  assert.equal(aimed.outcome, "created");
  assert.equal(aimed.order.targeted, true);
  assert.equal(runSession.count(), 2, "another call of the same run is another order");
});

test("the tool takes the caller from the run, asks for clarity, and refuses what it cannot start", async t => {
  const guild = stack(2);

  t.after(() => guild.close());
  const runSession = await open(guild, CALLER);
  const call = async (args: Readonly<Record<string, AddonJson>>, callId: string) => Schema.decodeUnknownSync(outcome)(JSON.parse((await runSession.call("write", JSON.stringify(args), callId)).text));

  const forged = Schema.decodeUnknownSync(refused)(await call({ recipe: "Stitch Runecloth Bag", materials: "have", requester: CRAFTER }, "call-forged"));

  assert.match(forged.error, /Nothing was started/u);

  for (const [id, args] of [
    ["call-quantity", { recipe: "Stitch Runecloth Bag", materials: "have", quantity: 99 }],
    ["call-materials", { recipe: "Stitch Runecloth Bag", materials: "some" }],
    ["call-empty", { recipe: "   ", materials: "have" }],
    ["call-note-bytes", { recipe: "Stitch Runecloth Bag", materials: "have", note: "é".repeat(101) }],
    ["call-extra", { recipe: "Stitch Runecloth Bag", materials: "have", crafter: CRAFTER, state: "completed" }],
  ] as const) {
    assert.match(Schema.decodeUnknownSync(refused)(await call(args, id)).error, /Nothing was started/u, id);
  }

  const unknown = Schema.decodeUnknownSync(refused)(await call({ recipe: "Nothing At All", materials: "have" }, "call-unknown"));

  assert.match(unknown.error, /No shared guild scan lists that recipe/u);

  const unclear = Schema.decodeUnknownSync(clarify)(await call({ recipe: "Runecloth Bag", materials: "partial" }, "call-unclear"));

  assert.match(unclear.error, /Ask the caller which one they mean/u);
  assert.deepEqual(unclear.candidates.map(candidate => candidate.reference), ["leatherworking:90001", "tailoring:18405"]);

  const own = Schema.decodeUnknownSync(refused)(await call({ recipe: "Stitch Runecloth Bag", materials: "have", crafter: CALLER }, "call-own"));

  assert.match(own.error, /cannot aim a work order at themselves/u);

  const stranger = Schema.decodeUnknownSync(refused)(await call({ recipe: "Stitch Runecloth Bag", materials: "have", crafter: GUEST }, "call-stranger"));

  assert.match(stranger.error, /not an active guild member/u);
  assert.equal(runSession.count(), 0, "no refused or unclear call wrote an order");

  guild.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(UPLOAD, CALLER);
  const left = Schema.decodeUnknownSync(refused)(await call({ recipe: "Stitch Runecloth Bag", materials: "have" }, "call-left"));

  assert.match(left.error, /Only active guild members can start a work order/u);
  assert.equal(runSession.count(), 0);
});

test("contract preserves exact tool definition, schema, digests, annotations, runtime catalog, and strict wire output", async t => {
  const guild = stack(3);

  t.after(() => guild.close());
  assert.equal(createWorkOrder.contract, createWorkOrderContract);
  assert.equal(createWorkOrderContract.name, "create_work_order");
  assert.deepEqual(createWorkOrderContract.access, { access: "write", who: "member", where: "anywhere", private: true });
  assert.deepEqual(createWorkOrderContract.annotations, {
    readOnly: false,
    destructive: false,
    idempotent: true,
    openWorld: false,
  });

  const serializedParameters = JSON.stringify(createWorkOrderContract.parameters);

  assert.equal(serializedParameters.includes('"$ref"'), false);
  assert.equal(serializedParameters.includes('"$defs"'), false);

  const definition = toolDefinition(createWorkOrderContract);

  decodeBotRunRequest({
    requestId: "req-parity",
    actorId: CALLER,
    system: "test",
    prompt: "test",
    tools: [{
      name: createWorkOrderContract.name,
      description: createWorkOrderContract.description,
      parameters: Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(JSON.parse(serializedParameters)),
      access: createWorkOrderContract.access.access,
    }],
  });

  const tool = await requireTool(guild.env.DB);

  assert.deepEqual(tool.definition, definition);

  const row = { message_id: "700000000000000300", channel_id: "700000000000000301", requester_id: CALLER, request_text: "x", created_at: UPLOAD, reference_id: null };
  const parts = (officer: boolean) => ({ holds: rolesOf(officer ? "officer" : "member"), dm: false, intake: NO_INTAKE, ledger: new PrivacyLedger(), question: "x" });
  const memberEntry = (await runEffect(guild.env, toolbox(guild.env, withDiscordGlobalLimit(guild.transport, createDiscordGlobalLimit()), row, parts(false)))).find(item => item.definition.function.name === "create_work_order");
  const officerEntry = (await runEffect(guild.env, toolbox(guild.env, withDiscordGlobalLimit(guild.transport, createDiscordGlobalLimit()), row, parts(true)))).find(item => item.definition.function.name === "create_work_order");

  assert.ok(memberEntry !== undefined && officerEntry !== undefined);
  assert.equal(memberEntry.access, "write");
  assert.equal(officerEntry.access, "write");

  assert.equal(
    JSON.stringify(projectCreateWorkOrderRefusal({ outcome: "refused", reason: "missing_call_id", status: 400, message: CREATE_WORK_ORDER_MISSING_CALL_ID_MESSAGE })),
    '{"outcome":"refused","error":"The tool call has no ID. Nothing was started."}',
  );
  assert.equal(
    JSON.stringify(projectCreateWorkOrderClarify({
      outcome: "clarify",
      reason: "recipe_ambiguous",
      status: 409,
      message: CREATE_WORK_ORDER_AMBIGUOUS_MESSAGE,
      candidates: [{ reference: "tailoring:18405", recipe: "Stitch Runecloth Bag", item: null, profession: "tailoring" }],
    })),
    JSON.stringify({
      outcome: "clarify",
      error: CREATE_WORK_ORDER_AMBIGUOUS_MESSAGE,
      candidates: [{ reference: "tailoring:18405", recipe: "Stitch Runecloth Bag", item: null, profession: "tailoring" }],
    }),
  );

  const leaked: CreateWorkOrderOutput & { readonly requester_id: string } = {
    outcome: "created",
    order: {
      id: "wo_00000000000000000000000000000001",
      state: "open",
      recipe: "Stitch Runecloth Bag",
      profession: "tailoring",
      quantity: 1,
      materials: "have",
      targeted: false,
      created_at: UPLOAD,
      expires_at: UPLOAD,
    },
    message: CREATE_WORK_ORDER_CREATED_MESSAGE,
    requester_id: CALLER,
  };

  await assert.rejects(runPure(projectCreateWorkOrderTool(() => Effect.promise(async () => leaked)).run('{"recipe":"Stitch Runecloth Bag","materials":"have"}', { id: "c-leak" })));
});

test("chat, HTTP, adapter, run, runEffect, and invoke count real handler entries and stop malformed input and bad call IDs", async t => {
  const guild = stack(4);

  t.after(() => guild.close());

  const directCore = await runEffect(guild.env.DB, Effect.flatMap(WorkOrderStore, store => store.create({
    source: "bot",
    key: "core-control:1",
    requesterId: CALLER,
    recipe: "Stitch Runecloth Bag",
    quantity: 1,
    materials: "have",
    now: UPLOAD,
  })));

  assert.equal(directCore.outcome, "created");
  guild.database.prepare("DELETE FROM guild_work_orders").run();

  let prepares = 0;
  const countedDb = wrapDb(guild.env.DB, { onPrepare: () => { prepares += 1; } });
  const countedTool = await requireTool(countedDb, CALLER, "req-count");
  const unusedServices = makeStubServices("c-unused", () => Effect.die(new Error("must not run")));

  const invalidRawInputs = [
    "",
    "{",
    "null",
    "true",
    "123",
    "[]",
    "{}",
    '{"recipe":"Stitch Runecloth Bag"}',
    '{"materials":"have"}',
    '{"recipe":"   ","materials":"have"}',
    '{"recipe":"bad\\nname","materials":"have"}',
    '{"recipe":"Stitch Runecloth Bag","materials":"have","quantity":0}',
    '{"recipe":"Stitch Runecloth Bag","materials":"have","quantity":21}',
    '{"recipe":"Stitch Runecloth Bag","materials":"have","quantity":1.5}',
    '{"recipe":"Stitch Runecloth Bag","materials":"some"}',
    '{"recipe":"Stitch Runecloth Bag","materials":"have","crafter":"123"}',
    `{"recipe":"Stitch Runecloth Bag","materials":"have","note":"${"é".repeat(101)}"}`,
    '{"recipe":"Stitch Runecloth Bag","materials":"have","note":"bad\\u0000note"}',
    `{"recipe":"Stitch Runecloth Bag","materials":"have","requester":"${OTHER}"}`,
    `{"recipe":"Stitch Runecloth Bag","materials":"have","callId":"spoof"}`,
    '{"recipe":"Stitch Runecloth Bag","materials":"have","constructor":{}}',
    '{"recipe":"Stitch Runecloth Bag","materials":"have","__proto__":{"admin":true}}',
    '{"recipe":"Stitch Runecloth Bag","materials":"have","prototype":{}}',
  ] as const;

  for (const raw of invalidRawInputs) {
    assert.equal(await countedTool.run(raw, { id: "c-bad" }), EXPECTED_INVALID_JSON, raw);
  }

  assert.equal(await countedTool.run("{}"), EXPECTED_INVALID_JSON, "invalid input with missing callId fails decode first");

  const invalidJsonInputs: readonly Schema.Json[] = [
    null,
    true,
    1,
    [],
    {},
    { recipe: "Stitch Runecloth Bag", materials: "have", quantity: 0 },
    { recipe: "Stitch Runecloth Bag", materials: "have", extra: true },
  ];

  for (const bad of invalidJsonInputs) {
    const adapterInvalid = await runEffect(countedDb, runCreateWorkOrder({ memberId: CALLER, requestId: "req-count", now: UPLOAD, callId: "c-bad" }, bad));
    assert.equal(adapterInvalid.kind, "invalid");
    assert.ok(adapterInvalid.error instanceof InvalidInput);
    assert.equal(adapterInvalid.error.message, CREATE_WORK_ORDER_INVALID_MESSAGE);
    assert.equal(adapterInvalid.error.cause, undefined);

    const runInvalid = await run(createWorkOrder, bad, unusedServices);
    assert.ok(Result.isFailure(runInvalid) && runInvalid.failure instanceof InvalidInput);
    assert.equal(runInvalid.failure.message, CREATE_WORK_ORDER_INVALID_MESSAGE);
    assert.equal(runInvalid.failure.cause, undefined);

    await assert.rejects(
      invoke(createWorkOrder, bad, unusedServices),
      err => err instanceof InvalidInput && err.message === CREATE_WORK_ORDER_INVALID_MESSAGE && err.cause === undefined,
    );
  }

  assert.equal(prepares, 0, "invalid inputs must not touch D1");

  const validRaw = '{"recipe":"Stitch Runecloth Bag","materials":"have"}';
  const validInput: Schema.Json = { recipe: "Stitch Runecloth Bag", materials: "have" };

  assert.equal(await countedTool.run(validRaw), EXPECTED_MISSING_CALL_ID_JSON);

  for (const missingId of ["", "   ", "\t\n"]) {
    assert.equal(await countedTool.run(validRaw, { id: missingId }), EXPECTED_MISSING_CALL_ID_JSON, JSON.stringify(missingId));

    const adapterMissing: CreateWorkOrderActionOutcome = await runEffect(countedDb, runCreateWorkOrder({ memberId: CALLER, requestId: "req-count", now: UPLOAD, callId: missingId }, validInput));
    assert.deepEqual(adapterMissing, {
      kind: "refused",
      decision: { outcome: "refused", reason: "missing_call_id", status: 400, message: CREATE_WORK_ORDER_MISSING_CALL_ID_MESSAGE },
    });

    const directMissing: Result.Result<CreateWorkOrderOutput, CreateWorkOrderFailure | InvalidInput> = await run(createWorkOrder, validInput, makeStubServices(missingId, () => Effect.die(new Error("must not run"))));
    assert.deepEqual(directMissing, Result.fail({ outcome: "refused", reason: "missing_call_id", status: 400, message: CREATE_WORK_ORDER_MISSING_CALL_ID_MESSAGE }));
  }

  for (const malformedId of ["bad\nid", "bad\0id", "bad\u007fid", "x".repeat(257)]) {
    assert.equal(await countedTool.run(validRaw, { id: malformedId }), EXPECTED_INVALID_CALL_ID_JSON, JSON.stringify(malformedId));

    const adapterMalformed: CreateWorkOrderActionOutcome = await runEffect(countedDb, runCreateWorkOrder({ memberId: CALLER, requestId: "req-count", now: UPLOAD, callId: malformedId }, validInput));
    assert.deepEqual(adapterMalformed, {
      kind: "refused",
      decision: { outcome: "refused", reason: "invalid_call_id", status: 400, message: CREATE_WORK_ORDER_INVALID_CALL_ID_MESSAGE },
    });
  }

  assert.equal(prepares, 0, "missing and malformed call IDs must not touch D1");

  const maxCallId = "x".repeat(256);
  const liveTool = await requireTool(guild.env.DB, CALLER, "req-count");
  const trimmedReply = Schema.decodeUnknownSync(created)(JSON.parse(await liveTool.run('{"recipe":"  Stitch Runecloth Bag  ","materials":"have","note":"  trimmed  "}', { id: maxCallId })));

  assert.equal(trimmedReply.outcome, "created");
  assert.equal(trimmedReply.order.quantity, 1);
  assert.equal(trimmedReply.message, CREATE_WORK_ORDER_CREATED_MESSAGE);

  const adapterOk = await runEffect(guild.env.DB, runCreateWorkOrder({ memberId: CALLER, requestId: "req-count", now: UPLOAD, callId: "c-adapter" }, { recipe: "Stitch Runecloth Bag", materials: "partial" }));

  assert.equal(adapterOk.kind, "applied");
  assert.equal(adapterOk.decision.outcome, "created");

  const stubAmbiguous = makeStubServices("call-amb", (request, callId) => {
    assert.deepEqual(request, { recipe: "Bag", quantity: 1, materials: "have", now: UPLOAD });
    assert.equal(callId, "call-amb");

    return Effect.succeed({ outcome: "refused", reason: "recipe_ambiguous" });
  });

  const runAmbiguous = await run(createWorkOrder, { recipe: "Bag", materials: "have" }, stubAmbiguous);

  assert.deepEqual(runAmbiguous, Result.fail({
    outcome: "clarify",
    reason: "recipe_ambiguous",
    status: 409,
    message: CREATE_WORK_ORDER_AMBIGUOUS_MESSAGE,
    candidates: [],
  }));

  const invoked = await invoke(createWorkOrder, { recipe: "Stitch Runecloth Bag", materials: "have" }, makeStubServices("call-inv", () => Effect.succeed({
    outcome: "refused",
    reason: "recipe_not_found",
  })));

  assert.deepEqual(invoked, {
    outcome: "refused",
    reason: "recipe_not_found",
    status: 404,
    message: CREATE_WORK_ORDER_REFUSALS.recipe_not_found,
  });

  const runSession = await open(guild, CALLER);

  const wrongRequesterToken = await signRunToken(RUN_TOKEN_SECRET, {
    v: 1, requester: OTHER, guild: GUILD_ID, channel: runSession.channel, dm: true, run: runSession.runId, exp: NOW + RUN_TOKEN_SECONDS,
  });

  assert.equal((await runSession.call("write", validRaw, "h-unauth", { auth: "" })).status, 401);
  assert.equal((await runSession.call("read", validRaw, "h-family")).status, 403);
  assert.equal((await runSession.call("write", validRaw, "h-wrong-req", { auth: wrongRequesterToken })).status, 403);

  for (const badBody of [
    JSON.stringify({ arguments: validRaw }),
    JSON.stringify({ callId: "", arguments: validRaw }),
    JSON.stringify({ callId: null, arguments: validRaw }),
    JSON.stringify({ callId: 123, arguments: validRaw }),
    JSON.stringify({ callId: "x".repeat(257), arguments: validRaw }),
  ]) {
    assert.equal((await runSession.postRaw("write", badBody)).status, 400, badBody);
  }

  const httpInvalid = await runSession.call("write", "{not-json", "h-bad-args");

  assert.equal(httpInvalid.status, 200);
  assert.equal(httpInvalid.isError, false);
  assert.equal(httpInvalid.text, EXPECTED_INVALID_JSON);

  const httpBlankCall = await runSession.call("write", validRaw, "   ");

  assert.equal(httpBlankCall.status, 200);
  assert.equal(httpBlankCall.isError, false);
  assert.equal(httpBlankCall.text, EXPECTED_MISSING_CALL_ID_JSON);

  const httpControlCall = await runSession.call("write", validRaw, "bad\nid");

  assert.equal(httpControlCall.status, 200);
  assert.equal(httpControlCall.isError, false);
  assert.equal(httpControlCall.text, EXPECTED_INVALID_CALL_ID_JSON);

  const httpOk = await runSession.call("write", validRaw, "h-ok");

  assert.equal(httpOk.status, 200);
  assert.equal(httpOk.isError, false);
  assert.equal(Schema.decodeUnknownSync(created)(JSON.parse(httpOk.text)).outcome, "created");

  guild.database.prepare("UPDATE bot_runs SET state = 'done' WHERE run_id = ?").run(runSession.runId);
  assert.equal((await runSession.call("write", validRaw, "h-closed")).status, 409);
});

test("caller binding, actor guards, crafter race, stale scans, and requestId:callId replay preserve real core rules", async t => {
  const guild = stack(5);

  t.after(() => guild.close());
  let prepares = 0;
  const countedDb = wrapDb(guild.env.DB, { onPrepare: () => { prepares += 1; } });

  for (const blank of ["", " ", "\t\n"]) {
    await assert.rejects(runEffect(countedDb, runCreateWorkOrder({ memberId: blank, requestId: "req-1", now: UPLOAD, callId: "c-1" }, { recipe: "Stitch Runecloth Bag", materials: "have" })), /memberId/u);
    await assert.rejects(runEffect(countedDb, runCreateWorkOrder({ memberId: CALLER, requestId: blank, now: UPLOAD, callId: "c-1" }, { recipe: "Stitch Runecloth Bag", materials: "have" })), /requestId/u);
    await assert.rejects((await requireTool(countedDb, blank, "req-1")).run('{"recipe":"Stitch Runecloth Bag","materials":"have"}', { id: "c-1" }), /memberId/u);
    await assert.rejects((await requireTool(countedDb, CALLER, blank)).run('{"recipe":"Stitch Runecloth Bag","materials":"have"}', { id: "c-1" }), /requestId/u);
  }

  assert.equal(prepares, 0, "blank actor context rejects before touching D1");

  const unknownCaller = await runEffect(guild.env.DB, runCreateWorkOrder({ memberId: UNKNOWN, requestId: "req-1", now: UPLOAD, callId: "c-unk" }, { recipe: "Stitch Runecloth Bag", materials: "have" }));

  assert.deepEqual(unknownCaller, {
    kind: "refused",
    decision: { outcome: "refused", reason: "not_a_member", status: 403, message: CREATE_WORK_ORDER_REFUSALS.not_a_member },
  });

  const unknownTarget = await runEffect(guild.env.DB, runCreateWorkOrder({ memberId: CALLER, requestId: "req-1", now: UPLOAD, callId: "c-unk-t" }, { recipe: "Stitch Runecloth Bag", materials: "have", crafter: UNKNOWN }));

  assert.deepEqual(unknownTarget, {
    kind: "refused",
    decision: { outcome: "refused", reason: "target_not_a_member", status: 400, message: CREATE_WORK_ORDER_REFUSALS.target_not_a_member },
  });

  const stale = await runEffect(guild.env.DB, runCreateWorkOrder(
    { memberId: CALLER, requestId: "req-1", now: new Date(Date.parse(UPLOAD) + 31 * 86_400_000).toISOString(), callId: "c-stale" },
    { recipe: "Stitch Runecloth Bag", materials: "have" },
  ));

  assert.deepEqual(stale, {
    kind: "refused",
    decision: { outcome: "refused", reason: "recipe_not_found", status: 404, message: CREATE_WORK_ORDER_REFUSALS.recipe_not_found },
  });

  const first = await runEffect(guild.env.DB, runCreateWorkOrder(
    { memberId: CALLER, requestId: "req-replay", now: UPLOAD, callId: "same-call" },
    { recipe: "Stitch Runecloth Bag", quantity: 2, materials: "have", crafter: CRAFTER, note: "raid" },
  ));

  assert.equal(first.kind, "applied");
  assert.equal(first.decision.outcome, "created");

  const trimmedReplay = await runEffect(guild.env.DB, runCreateWorkOrder(
    { memberId: CALLER, requestId: "req-replay", now: UPLOAD, callId: "same-call" },
    { recipe: "  Stitch Runecloth Bag  ", quantity: 2, materials: "have", crafter: CRAFTER, note: " raid " },
  ));

  assert.equal(trimmedReplay.kind, "applied");
  assert.equal(trimmedReplay.decision.outcome, "duplicate");
  assert.equal(trimmedReplay.decision.order.id, first.decision.order.id);
  assert.equal(trimmedReplay.decision.message, CREATE_WORK_ORDER_DUPLICATE_MESSAGE);

  const conflict = await runEffect(guild.env.DB, runCreateWorkOrder(
    { memberId: CALLER, requestId: "req-replay", now: UPLOAD, callId: "same-call" },
    { recipe: "Stitch Runecloth Bag", quantity: 3, materials: "have", crafter: CRAFTER, note: "raid" },
  ));

  assert.deepEqual(conflict, {
    kind: "refused",
    decision: { outcome: "refused", reason: "key_conflict", status: 409, message: CREATE_WORK_ORDER_REFUSALS.key_conflict },
  });

  const otherCallerSameKey = await runEffect(guild.env.DB, runCreateWorkOrder(
    { memberId: OTHER, requestId: "req-replay", now: UPLOAD, callId: "same-call" },
    { recipe: "Stitch Runecloth Bag", quantity: 1, materials: "none" },
  ));

  assert.equal(otherCallerSameKey.kind, "applied");
  assert.equal(otherCallerSameKey.decision.outcome, "created");
  assert.notEqual(otherCallerSameKey.decision.order.id, first.decision.order.id);

  guild.database.prepare("UPDATE guild_work_orders SET content_digest = NULL WHERE id = ?").run(first.decision.order.id);

  const legacySame = await runEffect(guild.env.DB, runCreateWorkOrder(
    { memberId: CALLER, requestId: "req-replay", now: UPLOAD, callId: "same-call" },
    { recipe: "stitch runecloth bag", quantity: 2, materials: "have", crafter: CRAFTER, note: "raid" },
  ));

  assert.equal(legacySame.kind, "applied");
  assert.equal(legacySame.decision.outcome, "duplicate");

  const legacyDiff = await runEffect(guild.env.DB, runCreateWorkOrder(
    { memberId: CALLER, requestId: "req-replay", now: UPLOAD, callId: "same-call" },
    { recipe: "Stitch Runecloth Bag", quantity: 2, materials: "partial", crafter: CRAFTER, note: "raid" },
  ));

  assert.equal(legacyDiff.kind, "refused");
  assert.equal(legacyDiff.decision.reason, "key_conflict");

  let departedDuringRace = false;

  const raceDb = wrapDb(guild.env.DB, {
    onAll: async (query, execute) => {
      if (isInsertOrder(query) && !departedDuringRace) {
        departedDuringRace = true;
        guild.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(UPLOAD, CRAFTER);
      }

      return execute();
    },
  });

  const raceRefused = await runEffect(raceDb, runCreateWorkOrder(
    { memberId: CALLER, requestId: "req-replay", now: UPLOAD, callId: "race-call" },
    { recipe: "Stitch Runecloth Bag", materials: "have", crafter: CRAFTER },
  ));

  assert.deepEqual(raceRefused, {
    kind: "refused",
    decision: { outcome: "refused", reason: "target_not_a_member", status: 400, message: CREATE_WORK_ORDER_REFUSALS.target_not_a_member },
  });

  const replayAfterTargetLeft = await runEffect(guild.env.DB, runCreateWorkOrder(
    { memberId: CALLER, requestId: "req-replay", now: UPLOAD, callId: "same-call" },
    { recipe: "Stitch Runecloth Bag", quantity: 2, materials: "have", crafter: CRAFTER, note: "raid" },
  ));

  assert.equal(replayAfterTargetLeft.kind, "applied");
  assert.equal(replayAfterTargetLeft.decision.outcome, "duplicate");
  assert.equal(replayAfterTargetLeft.decision.order.id, first.decision.order.id);

  guild.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(UPLOAD, CALLER);

  const replayAfterCallerLeft = await runEffect(guild.env.DB, runCreateWorkOrder(
    { memberId: CALLER, requestId: "req-replay", now: UPLOAD, callId: "same-call" },
    { recipe: "Stitch Runecloth Bag", quantity: 2, materials: "have", crafter: CRAFTER, note: "raid" },
  ));

  assert.deepEqual(replayAfterCallerLeft, {
    kind: "refused",
    decision: { outcome: "refused", reason: "not_a_member", status: 403, message: CREATE_WORK_ORDER_REFUSALS.not_a_member },
  });
  assert.equal(orderCount(guild), 2);
});

test("faults separate preparation from uncertain writes, hide private causes, recover on replay, and propagate LeaseLost", async t => {
  const guild = stack(6);

  t.after(() => guild.close());
  const secretError = new Error("D1_INTERNAL_SECRET_TOKEN_999");
  const baseInput: Schema.Json = { recipe: "Stitch Runecloth Bag", materials: "have", crafter: CRAFTER };
  const baseRaw = JSON.stringify(baseInput);

  const failQuery = (match: (query: string) => boolean, error: Error) =>
    async <T>(query: string, execute: () => Promise<T>): Promise<T> => {
      if (match(query)) throw error;

      return execute();
    };

  let memberCheckCalls = 0;

  const preWriteCases: readonly (readonly [string, D1Database])[] = [
    ["requester read", wrapDb(guild.env.DB, {
      onFirst: failQuery(isActiveMemberQuery, secretError),
    })],
    ["replay read", wrapDb(guild.env.DB, {
      onFirst: failQuery(isReplayQuery, secretError),
    })],
    ["target read", wrapDb(guild.env.DB, {
      onFirst: async (query, execute) => {
        if (isActiveMemberQuery(query)) {
          memberCheckCalls += 1;

          if (memberCheckCalls % 2 === 0) throw secretError;
        }

        return execute();
      },
    })],
    ["catalog read", wrapDb(guild.env.DB, {
      onAll: failQuery(isCatalogQuery, secretError),
    })],
    ["insert prepare", wrapDb(guild.env.DB, {
      onPrepare: query => { if (isInsertOrder(query)) throw secretError; },
    })],
    ["insert bind", wrapDb(guild.env.DB, {
      onBind: query => { if (isInsertOrder(query)) throw secretError; },
    })],
  ];

  for (const [label, db] of preWriteCases) {
    memberCheckCalls = 0;
    const outcomeResult: CreateWorkOrderActionOutcome = await runEffect(db, runCreateWorkOrder({ memberId: CALLER, requestId: "req-fault", now: UPLOAD, callId: `pre-${label}` }, baseInput));

    assert.equal(outcomeResult.kind, "unavailable_evidence", label);
    assert.ok(outcomeResult.cause instanceof D1Failed, label);
    assert.equal(outcomeResult.cause.operation, "work-order.create", label);
    assert.equal(outcomeResult.cause.cause, secretError, label);
    assert.deepEqual(outcomeResult, { kind: "unavailable_evidence", decision: { outcome: "unavailable_evidence", reason: "prepare", message: CREATE_WORK_ORDER_UNAVAILABLE_MESSAGE }, cause: outcomeResult.cause }, label);
    assert.equal(outcomeResult.decision.message.includes("SECRET_TOKEN"), false, label);

    memberCheckCalls = 0;
    await assert.rejects(
      (await requireTool(db, CALLER, "req-fault")).run(baseRaw, { id: `pre-tool-${label}` }),
      err => err instanceof CreateWorkOrderEvidenceUnavailable
        && err.message === CREATE_WORK_ORDER_UNAVAILABLE_MESSAGE
        && !err.message.includes("SECRET_TOKEN"),
      `tool ${label}`,
    );
  }

  const undefinedPreDb = wrapDb(guild.env.DB, { onPrepare: () => { throw undefined; } });
  const undefinedPre = await runEffect(undefinedPreDb, runCreateWorkOrder({ memberId: CALLER, requestId: "req-fault", now: UPLOAD, callId: "pre-undef" }, baseInput));

  assert.equal(undefinedPre.kind, "unavailable_evidence");
  assert.equal("cause" in undefinedPre, false);
  await assert.rejects(
    (await requireTool(undefinedPreDb, CALLER, "req-fault")).run(baseRaw, { id: "pre-undef" }),
    err => err instanceof CreateWorkOrderEvidenceUnavailable && err.message === CREATE_WORK_ORDER_UNAVAILABLE_MESSAGE,
  );
  assert.equal(orderCount(guild), 0, "pre-write faults write nothing");

  const recoveredPre = await runEffect(guild.env.DB, runCreateWorkOrder({ memberId: CALLER, requestId: "req-fault", now: UPLOAD, callId: "pre-insert prepare" }, baseInput));

  assert.equal(recoveredPre.kind, "applied");
  assert.equal(recoveredPre.decision.outcome, "created");

  const [concurrentFail, concurrentOk] = await Promise.all([
    runEffect(wrapDb(guild.env.DB, { onPrepare: () => { throw secretError; } }), runCreateWorkOrder({ memberId: CALLER, requestId: "req-fault", now: UPLOAD, callId: "conc-a" }, baseInput)),
    runEffect(guild.env.DB, runCreateWorkOrder({ memberId: OTHER, requestId: "req-fault", now: UPLOAD, callId: "conc-b" }, { recipe: "Stitch Runecloth Bag", materials: "none" })),
  ]);

  assert.equal(concurrentFail.kind, "unavailable_evidence");
  assert.equal(concurrentOk.kind, "applied");

  const failBeforeCommitDb = wrapDb(guild.env.DB, {
    onAll: failQuery(isInsertOrder, secretError),
  });

  const beforeCommit = await runEffect(failBeforeCommitDb, runCreateWorkOrder({ memberId: CALLER, requestId: "req-fault", now: UPLOAD, callId: "post-before" }, baseInput));

  assert.equal(beforeCommit.kind, "unknown_commit");
  assert.ok(beforeCommit.cause instanceof D1Failed);
  assert.equal(beforeCommit.cause.operation, "work-order.create");
  assert.equal(beforeCommit.cause.cause, secretError);
  assert.deepEqual(beforeCommit, { kind: "unknown_commit", decision: { outcome: "unknown_commit", message: CREATE_WORK_ORDER_UNKNOWN_COMMIT_MESSAGE }, cause: beforeCommit.cause });
  assert.equal(beforeCommit.decision.message.includes("SECRET_TOKEN"), false);
  const countBeforeRecovery = orderCount(guild);
  const recoveredUncommitted = await runEffect(guild.env.DB, runCreateWorkOrder({ memberId: CALLER, requestId: "req-fault", now: UPLOAD, callId: "post-before" }, baseInput));

  assert.equal(recoveredUncommitted.kind, "applied");
  assert.equal(recoveredUncommitted.decision.outcome, "created");
  assert.equal(orderCount(guild), countBeforeRecovery + 1);

  const lostReplyDb = wrapDb(guild.env.DB, {
    onAll: async (query, execute) => {
      if (!isInsertOrder(query)) return execute();
      await execute();
      throw secretError;
    },
  });

  const idsBeforeLost = new Set(orderIds(guild));
  const lostReply = await runEffect(lostReplyDb, runCreateWorkOrder({ memberId: CALLER, requestId: "req-fault", now: UPLOAD, callId: "post-lost" }, baseInput));

  assert.equal(lostReply.kind, "unknown_commit");
  assert.equal(lostReply.decision.message.includes("SECRET_TOKEN"), false);
  assert.ok(lostReply.cause instanceof D1Failed);
  assert.equal(lostReply.cause.operation, "work-order.create");
  assert.equal(lostReply.cause.cause, secretError);
  const committedLostId = orderIds(guild).find(id => !idsBeforeLost.has(id));

  assert.ok(committedLostId !== undefined, "lost reply still committed before throwing");
  const recoveredLost = await runEffect(guild.env.DB, runCreateWorkOrder({ memberId: CALLER, requestId: "req-fault", now: UPLOAD, callId: "post-lost" }, baseInput));

  assert.equal(recoveredLost.kind, "applied");
  assert.equal(recoveredLost.decision.outcome, "duplicate");
  assert.equal(recoveredLost.decision.order.id, committedLostId);

  const lostConflict = await runEffect(guild.env.DB, runCreateWorkOrder({ memberId: CALLER, requestId: "req-fault", now: UPLOAD, callId: "post-lost" }, { recipe: "Stitch Runecloth Bag", materials: "none", crafter: CRAFTER }));

  assert.equal(lostConflict.kind, "refused");
  assert.equal(lostConflict.decision.reason, "key_conflict");

  await assert.rejects(
    (await requireTool(lostReplyDb, CALLER, "req-fault")).run(baseRaw, { id: "post-lost-tool" }),
    err => err === secretError,
  );

  const readAfterInsertDb = wrapDb(guild.env.DB, {
    onFirst: failQuery(isReadOrderQuery, secretError),
  });

  const idsBeforeReadFail = new Set(orderIds(guild));
  const readAfterInsert = await runEffect(readAfterInsertDb, runCreateWorkOrder({ memberId: CALLER, requestId: "req-fault", now: UPLOAD, callId: "post-read" }, baseInput));

  assert.equal(readAfterInsert.kind, "unknown_commit");
  const committedReadId = orderIds(guild).find(id => !idsBeforeReadFail.has(id));

  assert.ok(committedReadId !== undefined);
  const recoveredRead = await runEffect(guild.env.DB, runCreateWorkOrder({ memberId: CALLER, requestId: "req-fault", now: UPLOAD, callId: "post-read" }, baseInput));

  assert.equal(recoveredRead.kind, "applied");
  assert.equal(recoveredRead.decision.outcome, "duplicate");
  assert.equal(recoveredRead.decision.order.id, committedReadId);

  const undefinedPostDb = wrapDb(guild.env.DB, {
    onAll: async (query, execute) => {
      if (isInsertOrder(query)) throw undefined;

      return execute();
    },
  });

  const undefinedPost = await runEffect(undefinedPostDb, runCreateWorkOrder({ memberId: CALLER, requestId: "req-fault", now: UPLOAD, callId: "post-undef" }, baseInput));

  assert.equal(undefinedPost.kind, "unknown_commit");
  assert.equal("cause" in undefinedPost, false);
  await assert.rejects(
    (await requireTool(undefinedPostDb, CALLER, "req-fault")).run(baseRaw, { id: "post-undef" }),
    err => err instanceof Error && err.message === CREATE_WORK_ORDER_UNKNOWN_COMMIT_MESSAGE,
  );

  const directUnavailable = await run(createWorkOrder, baseInput, makeStubServices("d-unavail", () =>
    Effect.fail(new CreateWorkOrderEvidenceUnavailable({ reason: "prepare", message: CREATE_WORK_ORDER_UNAVAILABLE_MESSAGE })),
  ));

  assert.ok(Result.isFailure(directUnavailable) && !(directUnavailable.failure instanceof InvalidInput));
  assert.equal(directUnavailable.failure.outcome, "unavailable_evidence");

  const leaseErr = new LeaseLost("run closed");

  for (const [label, db] of [
    ["select first", wrapDb(guild.env.DB, { onFirst: failQuery(isActiveMemberQuery, leaseErr) })],
    ["insert prepare", wrapDb(guild.env.DB, { onPrepare: query => { if (isInsertOrder(query)) throw leaseErr; } })],
    ["insert bind", wrapDb(guild.env.DB, { onBind: query => { if (isInsertOrder(query)) throw leaseErr; } })],
    ["insert all", wrapDb(guild.env.DB, { onAll: failQuery(isInsertOrder, leaseErr) })],
    ["post-commit read", wrapDb(guild.env.DB, { onFirst: failQuery(isReadOrderQuery, leaseErr) })],
  ] as const) {
    await assert.rejects(
      runEffect(db, runCreateWorkOrder({ memberId: CALLER, requestId: "req-lease", now: UPLOAD, callId: `a-${label}` }, baseInput)),
      err => err === leaseErr,
      `adapter ${label}`,
    );
    await assert.rejects(
      (await requireTool(db, CALLER, "req-lease")).run(baseRaw, { id: `t-${label}` }),
      err => err === leaseErr,
      `chat ${label}`,
    );
  }

  await assert.rejects(
    run(createWorkOrder, baseInput, makeStubServices("l-run", () => Effect.die(leaseErr))),
    err => err === leaseErr,
  );

  const runSession = await open(guild, CALLER);

  const apiLeaseRead = await runSession.call("write", baseRaw, "api-lr", {
    db: wrapDb(guild.env.DB, { onFirst: failQuery(isActiveMemberQuery, leaseErr) }),
  });

  assert.equal(apiLeaseRead.status, 409);
  assert.equal(apiLeaseRead.isError, true);
  assert.equal(apiLeaseRead.text, JSON.stringify({ error: "The run is closed." }));

  const apiLeaseInsert = await runSession.call("write", baseRaw, "api-li", {
    db: wrapDb(guild.env.DB, { onAll: failQuery(isInsertOrder, leaseErr) }),
  });

  assert.equal(apiLeaseInsert.status, 409);
  assert.equal(apiLeaseInsert.isError, true);

  const countBeforeHttpPre = orderCount(guild);

  const apiPreFault = await runSession.call("write", baseRaw, "api-pre", {
    db: wrapDb(guild.env.DB, { onPrepare: query => { if (isInsertOrder(query)) throw secretError; } }),
  });

  assert.equal(apiPreFault.status, 200);
  assert.equal(apiPreFault.isError, true);
  assert.equal(apiPreFault.text, JSON.stringify({ error: CREATE_WORK_ORDER_UNAVAILABLE_MESSAGE }));
  assert.equal(apiPreFault.text.includes("SECRET_TOKEN"), false);
  assert.equal(orderCount(guild), countBeforeHttpPre);

  const apiPreRetry = await runSession.call("write", baseRaw, "api-pre");

  assert.equal(apiPreRetry.status, 200);
  assert.equal(apiPreRetry.isError, false);
  assert.equal(Schema.decodeUnknownSync(created)(JSON.parse(apiPreRetry.text)).outcome, "created");

  const idsBeforeHttpLost = new Set(orderIds(guild));

  const apiLost = await runSession.call("write", baseRaw, "api-lost", {
    db: wrapDb(guild.env.DB, {
      onAll: async (query, execute) => {
        if (!isInsertOrder(query)) return execute();
        await execute();
        throw secretError;
      },
    }),
  });

  assert.equal(apiLost.status, 200);
  assert.equal(apiLost.isError, true);
  assert.equal(apiLost.text, unconfirmedWrite.text);
  assert.equal(apiLost.text.includes("SECRET_TOKEN"), false);
  const httpLostId = orderIds(guild).find(id => !idsBeforeHttpLost.has(id));

  assert.ok(httpLostId !== undefined);
  const apiLostRetry = await runSession.call("write", baseRaw, "api-lost");
  const apiLostReplay = Schema.decodeUnknownSync(created)(JSON.parse(apiLostRetry.text));

  assert.equal(apiLostRetry.status, 200);
  assert.equal(apiLostRetry.isError, false);
  assert.equal(apiLostReplay.outcome, "duplicate");
  assert.equal(apiLostReplay.order.id, httpLostId);
});

test("work-orders capability and adapter remove serviceAction and keep D1 out of capabilities", () => {
  const capabilitySource = readSource("../src/capabilities/work-orders.ts");
  const agentSource = readSource("../src/cartridges/guild-crafts/runtime.ts");

  assert.equal(capabilitySource.includes("D1Database"), false);
  assert.equal(/\bINSERT\s+INTO\s+guild_work_orders\b/iu.test(agentSource), false);
});

test("createWorkOrder keeps pre-trim control checks, UTF-8 byte limits, and fixed InvalidInput message", async () => {
  const unused = makeStubServices("c-unused", () => Effect.die(new Error("must not run")));

  for (const bad of [
    { recipe: "\tStitch Runecloth Bag", materials: "have" },
    { recipe: "\nStitch Runecloth Bag", materials: "have" },
    { recipe: "Stitch Runecloth Bag\r", materials: "have" },
    { recipe: "bad\ud800name", materials: "have" },
    { recipe: "é".repeat(101), materials: "have" },
    { recipe: "😀".repeat(51), materials: "have" },
    { recipe: "Stitch Runecloth Bag", materials: "have", note: "\t" },
    { recipe: "Stitch Runecloth Bag", materials: "have", note: "\n" },
    { recipe: "Stitch Runecloth Bag", materials: "have", note: "bad\udc00note" },
    { recipe: "Stitch Runecloth Bag", materials: "have", note: "😀".repeat(51) },
    Object.assign(Object.create({ extra: 1 }), { recipe: "Stitch Runecloth Bag", materials: "have" }),
  ] as const) {
    const failed = await run(createWorkOrder, bad, unused);

    assert.ok(Result.isFailure(failed) && failed.failure instanceof InvalidInput);
    assert.equal(failed.failure.message, CREATE_WORK_ORDER_INVALID_MESSAGE);
    assert.equal(failed.failure.cause, undefined);
  }

  for (const [input, expectedRecipe, expectedNote] of [
    [{ recipe: "é".repeat(100), materials: "have" }, "é".repeat(100), undefined],
    [{ recipe: `  ${"😀".repeat(50)}  `, materials: "have" }, "😀".repeat(50), undefined],
    [{ recipe: "Stitch Runecloth Bag", materials: "have", note: "" }, "Stitch Runecloth Bag", ""],
    [{ recipe: "Stitch Runecloth Bag", materials: "have", note: "   " }, "Stitch Runecloth Bag", ""],
    [{ recipe: "Stitch Runecloth Bag", materials: "have", note: `  ${"😀".repeat(50)}  ` }, "Stitch Runecloth Bag", "😀".repeat(50)],
  ] as const) {
    const seen: { readonly recipe: string; readonly note: string | undefined }[] = [];

    const result = await run(createWorkOrder, input, makeStubServices("c-ok", request => {
      seen.push({ recipe: request.recipe, note: request.note });

      return Effect.succeed({ outcome: "refused", reason: "recipe_not_found" });
    }));

    assert.ok(Result.isFailure(result) && !(result.failure instanceof InvalidInput));
    assert.deepEqual(seen, [{ recipe: expectedRecipe, note: expectedNote }]);
  }
});

test("the work order tool fails with a typed error when the evidence is unavailable or the commit is uncertain, and never repeats the write", async t => {
  const guild = stack(6);

  t.after(() => guild.close());
  const secretError = new Error("D1_INTERNAL_SECRET_TOKEN_999");
  const raw = JSON.stringify({ recipe: "Stitch Runecloth Bag", materials: "have", crafter: CRAFTER });
  const [tool] = workOrderTools({ requester: CALLER, requestId: "req-typed", now: UPLOAD });

  assert.ok(tool);

  const unavailable = wrapDb(guild.env.DB, { onPrepare: query => { if (isInsertOrder(query)) throw secretError; } });

  const lostReply = wrapDb(guild.env.DB, {
    onAll: async (query, execute) => {
      if (!isInsertOrder(query)) return execute();
      await execute();
      throw secretError;
    },
  });

  const before = orderCount(guild);
  const first = await runExit(unavailable, tool.run(raw, { id: "typed-pre" }));

  assert.ok(Exit.isFailure(first));
  assert.equal(Cause.hasDies(first.cause), false, "no defect");
  assert.ok(Cause.squash(first.cause) instanceof CreateWorkOrderEvidenceUnavailable);
  assert.equal(orderCount(guild), before);

  const second = await runExit(lostReply, tool.run(raw, { id: "typed-post" }));

  assert.ok(Exit.isFailure(second));
  assert.equal(Cause.hasDies(second.cause), false, "no defect");
  assert.equal(Cause.squash(second.cause), secretError);
  assert.equal(orderCount(guild), before + 1, "the uncertain write ran once");
});
