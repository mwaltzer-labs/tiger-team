import { workerEnv } from "./scheduled-env.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { D1Database } from "@tiger/core/d1-types";
import { signRunToken } from "@tiger/core/run-token";
import * as Exit from "effect/Exit";
import { countD1, openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { runReadCache } from "../src/agent-run-reads.ts";
import { readTurns } from "../src/agent-turns.ts";
import { handleRequest, type Env } from "../src/index.ts";
import { PrivacyLedger } from "../src/privacy-ledger.ts";
import { runInOpenRuntime, runWithStores, runWithoutOpening } from "./run-effect.ts";
import { trackAllStores } from "./store-runtime-tracker.ts";
import * as Effect from "effect/Effect";
import { createDiscordGlobalLimit, discordFetchWithRetry, withDiscordGlobalLimit, type DiscordFetch } from "@tiger/core/discord";
import type { EntryRun } from "../src/stores/d1.ts";
import { AgentRunQuotaStore } from "../src/stores/agent-run-quota-store.ts";

const fetched = (stores: EntryRun<AgentRunQuotaStore>, client: DiscordFetch<AgentRunQuotaStore>, url: string, init: RequestInit = {}) =>
  runWithStores(stores, discordFetchWithRetry(client, url, init, { retryRateLimits: false }).pipe(Effect.orDie));

const NOW = "2026-12-13T16:00:00.000Z";

const GUILD = "200000000000000001";

const CHAN = "300000000000000001";

const OFF = "400000000000000001";

const MEM = "400000000000000002";

const REQ = "500000000000000010";

const REQ2 = "500000000000000020";

const SECRET = "synthetic-secret-value-at-least-32-chars";

function makeEnv(d1: D1Database): Env {
  return {
    ...workerEnv(d1),
    DISCORD_MENTION_HOOK_SECRET: "synthetic-mention-secret",
    DISCORD_OFFICERS_CHANNEL_ID: "300000000000000004",
    DISCORD_BOT_LOG_CHANNEL_ID: "300000000000000005",
    FORM_SECRET: SECRET,
    AGENT_RUN_TOKEN_SECRET: SECRET,
    JOBS: { async send() {} },
  };
}

const searchSlot = (callId: string) => Effect.flatMap(AgentRunQuotaStore, store => store.searchSlot(REQ, callId));

test("U54 search slot, read cache, privacy ledger, history tools, and /agent-tools run and runtime scope", async t => {
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  const c = countD1(d1);
  const tracker = trackAllStores(t);
  const env = makeEnv(c);

  database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Off', 'officer', ?), (?, 'Mem', 'raider', ?)").run(OFF, NOW, MEM, NOW);
  database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason, reply_id) VALUES (?, ?, 'Mem', ?, 'hello', ?, '2026-12-13', 'gated', 'answer', '500000000000000011')").run(REQ, MEM, CHAN, "2026-12-13T15:00:00.000Z");
  database.prepare("INSERT INTO bot_runs (run_id, owner, conversation_key, state, lease_owner, lease_until, created_at) VALUES (?, 'runner', 'k1', 'running', 'w1', '2026-12-13T17:00:00.000Z', ?)").run(REQ, NOW);

  const discordOk: typeof fetch = async () => Response.json([{ id: GUILD, permissions: "0", position: 0 }]);

  await runInOpenRuntime(c, tracker, stores => c.measure(() => runWithStores(stores, searchSlot("sc1"))));
  tracker.reset();

  for (const url of [`https://discord.com/api/v10/guilds/${GUILD}/roles`, `https://discord.com/api/v10/guilds/${GUILD}`]) {
    const transport = t.mock.fn(discordOk);
    await runInOpenRuntime(c, tracker, async stores => {
      const cachedFetch = runReadCache(REQ, GUILD, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { maxAgeMs: 30_000, now: () => Date.parse(NOW) });
      assert.deepEqual((await c.measure(() => fetched(stores, cachedFetch, "https://example.org/ignored"))).counts, { statements: 0, batches: 0 });
      assert.deepEqual((await c.measure(() => fetched(stores, cachedFetch, `https://discord.com/api/v10/channels/${CHAN}/typing`, { method: "POST" }))).counts, { statements: 0, batches: 0 });
      const reads = transport.mock.callCount();
      await fetched(stores, cachedFetch, url);
      await fetched(stores, cachedFetch, url);
      assert.equal(transport.mock.callCount() - reads, 1, url);
      await fetched(stores, cachedFetch, `https://discord.com/api/v10/channels/${CHAN}`, { method: "PATCH" });
    });
    tracker.reset();
  }

  const emptyChannelSave = new PrivacyLedger().save(REQ, "p0", true);
  assert.ok(Exit.isExit(emptyChannelSave));
  assert.deepEqual((await c.measure(() => runWithoutOpening(emptyChannelSave))).counts, { statements: 0, batches: 0 });
  assert.equal(tracker.opens, 0);
  assert.equal(tracker.agentRunQuota.acquisitions, 0);
  tracker.assertAllReleased();
  tracker.reset();

  const emptyPrivateSave = new PrivacyLedger().save(REQ, "p0b", false);
  assert.ok(Exit.isExit(emptyPrivateSave));
  assert.deepEqual((await c.measure(() => runWithoutOpening(emptyPrivateSave))).counts, { statements: 0, batches: 0 });
  assert.equal(tracker.opens, 0);
  assert.equal(tracker.agentRunQuota.acquisitions, 0);
  tracker.assertAllReleased();
  tracker.reset();

  const ledger = new PrivacyLedger();
  ledger.holdText("secretword", "officer");
  await runInOpenRuntime(c, tracker, stores => c.measure(() => runWithStores(stores, ledger.save(REQ, "p1", false))));
  tracker.reset();

  const dualLedger = new PrivacyLedger();
  dualLedger.holdText("memberword", "member");
  dualLedger.holdText("officerword", "officer");
  await runInOpenRuntime(c, tracker, stores => c.measure(() => runWithStores(stores, dualLedger.save(REQ, "p2", false))));
  tracker.reset();

  const loaded = new PrivacyLedger();
  await runInOpenRuntime(c, tracker, stores => c.measure(() => runWithStores(stores, loaded.load(REQ))));
  loaded.knowPeople(["secretword", "memberword", "officerword"]);
  assert.deepEqual(loaded.officerLeaks("secretword memberword officerword"), ["secretword", "officerword"]);
  assert.deepEqual(loaded.searchLeaks("memberword"), ["memberword"]);
  tracker.reset();

  const otherRunLedger = new PrivacyLedger();
  await runInOpenRuntime(c, tracker, stores => c.measure(() => runWithStores(stores, otherRunLedger.load(REQ2))));
  otherRunLedger.knowPeople(["secretword"]);
  assert.deepEqual(otherRunLedger.searchLeaks("secretword"), []);
  tracker.reset();

  const row = { message_id: REQ2, channel_id: CHAN, requester_id: MEM, request_text: "hi", created_at: NOW, reference_id: null };
  await runInOpenRuntime(env, tracker, stores => c.measure(() => runWithStores(stores, readTurns(row, REQ2, 12))));
  tracker.reset();

  const ctx = { waitUntil() {} };
  const clock = () => new Date(NOW);
  const tok = await signRunToken(SECRET, { v: 1, run: REQ, requester: MEM, channel: CHAN, guild: GUILD, dm: true, exp: Math.floor(Date.parse(NOW) / 1_000) + 300 });

  const convRes = await handleRequest(new Request("https://bot.test/agent-tools/read/conversation", { method: "POST", headers: { authorization: `Bearer ${tok}` }, body: JSON.stringify({ callId: "t0", arguments: JSON.stringify({ scope: "macros" }) }) }), env, ctx, undefined, discordOk, clock);
  assert.equal(convRes.status, 200);
  tracker.assertAllReleased();
  tracker.reset();

  assert.equal((await handleRequest(new Request("https://bot.test/agent-tools/bad/find_member", { method: "POST" }), env, ctx, undefined, discordOk, clock)).status, 404);
  assert.equal((await handleRequest(new Request("https://bot.test/agent-tools/read/find_member", { method: "GET" }), env, ctx, undefined, discordOk, clock)).status, 405);
  assert.deepEqual((await c.measure(() => handleRequest(new Request("https://bot.test/agent-tools/read/find_member", { method: "POST", body: "{}" }), env, ctx, undefined, discordOk, clock))).counts, { statements: 0, batches: 0 });
  assert.equal((await handleRequest(new Request("https://bot.test/agent-tools/read/find_member", { method: "POST", headers: { authorization: `Bearer ${tok}` }, body: "{bad" }), env, ctx, undefined, discordOk, clock)).status, 400);
  assert.equal(tracker.opens, 0);

  const denied = await c.measure(() => handleRequest(new Request("https://bot.test/agent-tools/read/list_channels", { method: "POST", headers: { authorization: `Bearer ${tok}` }, body: JSON.stringify({ callId: "t1", arguments: "{}" }) }), env, ctx, undefined, discordOk, clock));
  assert.equal(denied.value.status, 403);
  tracker.assertAllReleased();
  tracker.reset();

  const ok = await c.measure(() => handleRequest(new Request("https://bot.test/agent-tools/read/find_member", { method: "POST", headers: { authorization: `Bearer ${tok}` }, body: JSON.stringify({ callId: "t2", arguments: JSON.stringify({ name: "Off" }) }) }), env, ctx, undefined, discordOk, clock));
  assert.equal(ok.value.status, 200);
  tracker.assertAllReleased();
  tracker.reset();

  await runInOpenRuntime(c, tracker, stores => c.measure(async () => {
    await runWithStores(stores, searchSlot("sc2"));
    await runWithStores(stores, readTurns(row, REQ2, 12));
    await runWithStores(stores, loaded.load(REQ));
  }));

});
