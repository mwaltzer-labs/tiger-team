import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import assert from "node:assert/strict";
import { test } from "node:test";
import { setEventLeaseClock } from "./event-lease-clock.ts";
import { botRunBudget } from "@tiger/core/pi-bot";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { DEFAULT_RUN_BUDGET, pinRun, runBudget, runBudgetOf } from "../src/bot-run-state.ts";
import { RunStore, RUN_LEASE_MS } from "../src/stores/run-store.ts";
import { run as runTestEffect } from "./run-effect.ts";

const decodeBotRunBudget = Schema.decodeUnknownOption(botRunBudget, { onExcessProperty: "error" });

const NOW = "2026-10-18T12:00:00.000Z";

const AT = Date.parse(NOW);

const JOBS = { async send() {} };

const MEMBER = "400000000000000001";

const CHANNEL = "300000000000000001";

function fixture() {
  const { database, d1 } = openMigratedDatabase();

  return { database, d1, env: { DB: d1, JOBS }, close: () => database.close() };
}

test("the run schema accepts 160 model rounds and refuses 161", () => {
  assert.equal(Option.isSome(decodeBotRunBudget({ ...DEFAULT_RUN_BUDGET, modelRounds: 160 })), true);
  assert.equal(Option.isSome(decodeBotRunBudget({ ...DEFAULT_RUN_BUDGET, modelRounds: 161 })), false);
});

test("the budget has no default tool-call limit, accepts explicit overrides above 256, and parses legacy and new D1 rows", () => {
  assert.equal(DEFAULT_RUN_BUDGET.toolCalls, undefined);
  assert.equal("toolCalls" in DEFAULT_RUN_BUDGET, false);
  assert.deepEqual(runBudget({}), { modelRounds: 160, elapsedMs: 840_000 });
  assert.deepEqual(runBudget({}), DEFAULT_RUN_BUDGET);
  assert.equal("toolCalls" in runBudget({}), false);
  assert.deepEqual(runBudget({ BOT_RUN_TOOL_CALLS: "500" }), { modelRounds: 160, toolCalls: 500, elapsedMs: 840_000 });
  assert.deepEqual(runBudget({ BOT_RUN_MODEL_ROUNDS: "8", BOT_RUN_TOOL_CALLS: "12", BOT_RUN_ELAPSED_MS: "90000" }), { modelRounds: 8, toolCalls: 12, elapsedMs: 90_000 });
  assert.deepEqual(runBudget({ BOT_RUN_MODEL_ROUNDS: "0", BOT_RUN_TOOL_CALLS: "many", BOT_RUN_ELAPSED_MS: "9999999" }), DEFAULT_RUN_BUDGET, "zero, text and over 14 minutes are refused");
  assert.deepEqual(runBudget({ BOT_RUN_TOOL_CALLS: "0" }), DEFAULT_RUN_BUDGET);
  assert.deepEqual(runBudget({ BOT_RUN_TOOL_CALLS: "-5" }), DEFAULT_RUN_BUDGET);
  assert.deepEqual(runBudget({ BOT_RUN_TOOL_CALLS: "" }), DEFAULT_RUN_BUDGET);

  assert.deepEqual(runBudgetOf({ budget: JSON.stringify({ modelRounds: 160, toolCalls: 200, elapsedMs: 840_000 }) }), { modelRounds: 160, toolCalls: 200, elapsedMs: 840_000 });
  assert.deepEqual(runBudgetOf({ budget: JSON.stringify({ modelRounds: 160, elapsedMs: 840_000 }) }), { modelRounds: 160, elapsedMs: 840_000 });
  assert.equal("toolCalls" in runBudgetOf({ budget: JSON.stringify({ modelRounds: 160, elapsedMs: 840_000 }) }), false);
  assert.deepEqual(runBudgetOf({ budget: JSON.stringify({ modelRounds: 160, toolCalls: 500, elapsedMs: 840_000 }) }), { modelRounds: 160, toolCalls: 500, elapsedMs: 840_000 });
  assert.deepEqual(runBudgetOf({ budget: null }), DEFAULT_RUN_BUDGET);
});

test("every new request gets a queued run of the agent loop, with no setting to read", async t => {
  const f = fixture();
  t.after(f.close);

  const run = await runTestEffect(f.d1, pinRun({}, { id: "900000000000000001", channel: CHANNEL, requester: MEMBER, now: NOW }));

  assert.deepEqual([run.owner, run.state, run.conversation_key], ["runner", "queued", `${CHANNEL}:${MEMBER}`]);
  assert.deepEqual(JSON.parse(String(run.budget)), DEFAULT_RUN_BUDGET);
});

test("pinning keeps the first run: a repeat returns the saved state", async t => {
  const f = fixture();
  t.after(f.close);
  const input = { id: "900000000000000001", channel: CHANNEL, requester: MEMBER, now: NOW };

  assert.equal((await runTestEffect(f.env, pinRun(f.env, input))).state, "queued");
  assert.deepEqual(await runTestEffect(f.d1, Effect.flatMap(RunStore, store => store.takeLease(input.id, "a", AT))), { status: "taken" });
  assert.equal((await runTestEffect(f.env, pinRun(f.env, input))).state, "running", "the repeat does not reset the run");
});

test("a heartbeat sent before expiry cannot restore a lease when SQL runs at expiry", async t => {
  const f = fixture();
  t.after(f.close);
  const id = "900000000000000001";
  const expiry = AT + RUN_LEASE_MS;
  setEventLeaseClock(f.database, () => expiry);
  await runTestEffect(f.env, pinRun(f.env, { id, channel: CHANNEL, requester: MEMBER, now: NOW }));
  assert.deepEqual(await runTestEffect(f.d1, Effect.flatMap(RunStore, store => store.takeLease(id, "a", AT))), { status: "taken" });
  assert.equal(await runTestEffect(f.d1, Effect.flatMap(RunStore, store => store.renewLease(id, "a", expiry - 1))), false);
  assert.deepEqual(await runTestEffect(f.d1, Effect.flatMap(RunStore, store => store.takeLease(id, "b", expiry))), { status: "taken" });
});

test("one worker holds a run; a live lease blocks others, a renewal needs the owner, and an ended lease can be taken", async t => {
  const f = fixture();
  t.after(f.close);
  setEventLeaseClock(f.database, () => AT);
  await runTestEffect(f.env, pinRun(f.env, { id: "900000000000000001", channel: CHANNEL, requester: MEMBER, now: NOW }));

  assert.deepEqual(await runTestEffect(f.d1, Effect.flatMap(RunStore, store => store.takeLease("900000000000000001", "a", AT))), { status: "taken" });
  const busy = await runTestEffect(f.d1, Effect.flatMap(RunStore, store => store.takeLease("900000000000000001", "b", AT + 1_000)));

  assert.equal(busy.status, "busy");
  assert.equal(await runTestEffect(f.d1, Effect.flatMap(RunStore, store => store.renewLease("900000000000000001", "b", AT + 1_000))), false);
  assert.equal(await runTestEffect(f.d1, Effect.flatMap(RunStore, store => store.renewLease("900000000000000001", "a", AT + RUN_LEASE_MS - 1))), true);
  assert.equal((await runTestEffect(f.d1, Effect.flatMap(RunStore, store => store.takeLease("900000000000000001", "b", AT + RUN_LEASE_MS)))).status, "busy", "the renewal moved the end");
  assert.deepEqual(await runTestEffect(f.d1, Effect.flatMap(RunStore, store => store.takeLease("900000000000000001", "b", AT + 2 * RUN_LEASE_MS))), { status: "taken" });
  assert.equal(await runTestEffect(f.d1, Effect.flatMap(RunStore, store => store.renewLease("900000000000000001", "a", AT + 2 * RUN_LEASE_MS))), false, "the old worker lost its lease");
  assert.equal(f.database.prepare("SELECT started_ms FROM bot_runs").get()?.["started_ms"], AT, "the first start stays");

  await runTestEffect(f.d1, Effect.flatMap(RunStore, store => store.releaseLease("900000000000000001", "a")));
  assert.equal(f.database.prepare("SELECT lease_owner FROM bot_runs").get()?.["lease_owner"], "b", "only the holder gives the lease back");
  assert.equal(await runTestEffect(f.d1, Effect.flatMap(RunStore, store => store.finishRun("900000000000000001", "a", NOW))), false);
  assert.equal(await runTestEffect(f.d1, Effect.flatMap(RunStore, store => store.finishRun("900000000000000001", "b", NOW))), true);
  assert.deepEqual(await runTestEffect(f.d1, Effect.flatMap(RunStore, store => store.takeLease("900000000000000001", "c", AT + 9 * RUN_LEASE_MS))), { status: "gone" });
});

test("runs of one conversation go one at a time, oldest first; other conversations do not wait", async t => {
  const f = fixture();
  t.after(f.close);
  const pin = (id: string, requester = MEMBER) => runTestEffect(f.env, pinRun(f.env, { id, channel: CHANNEL, requester, now: NOW }));

  await pin("900000000000000001");
  await pin("900000000000000003");
  await pin("900000000000000002");
  await pin("900000000000000009", "400000000000000002");

  assert.deepEqual(await runTestEffect(f.d1, Effect.flatMap(RunStore, store => store.takeLease("900000000000000002", "b", AT))), { status: "blocked" });
  assert.deepEqual(await runTestEffect(f.d1, Effect.flatMap(RunStore, store => store.takeLease("900000000000000009", "z", AT))), { status: "taken" }, "another conversation");
  assert.deepEqual(await runTestEffect(f.d1, Effect.flatMap(RunStore, store => store.takeLease("900000000000000001", "a", AT))), { status: "taken" });
  assert.equal(await runTestEffect(f.d1, Effect.flatMap(RunStore, store => store.nextRun({ run_id: "900000000000000001", conversation_key: `${CHANNEL}:${MEMBER}` }))), "900000000000000002");
  await runTestEffect(f.d1, Effect.flatMap(RunStore, store => store.finishRun("900000000000000001", "a", NOW)));
  assert.deepEqual(await runTestEffect(f.d1, Effect.flatMap(RunStore, store => store.takeLease("900000000000000003", "c", AT))), { status: "blocked" }, "run 2 is still open");
  assert.deepEqual(await runTestEffect(f.d1, Effect.flatMap(RunStore, store => store.takeLease("900000000000000002", "b", AT))), { status: "taken" });
});
