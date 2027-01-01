import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { D1Database, D1PreparedStatement } from "@tiger/core/d1-types";
import { signRunToken } from "@tiger/core/run-token";
import { GUILD_ID, fixtureId } from "../corpus/world.ts";
import { discordReadTools } from "../src/agent-discord.ts";
import { runPrepared, runPure } from "./run-effect.ts";
import { effectTools } from "./bound-tools.ts";
import { prepareAgentTool } from "../src/agent-tools-api.ts";
import { toolAccess } from "../src/agent-tool-registry.ts";
import { RUN_TOKEN_SECRET, Stack } from "./agent-live/stack.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

const D1_MS = 4;

const DISCORD_MS = 12;

const PERF_OUT = process.env["PERF_OUT"];

const REPEATS = PERF_OUT === undefined ? 1 : 5;

const OFFICER = fixtureId("member.m02");

const MEMBER = fixtureId("member.m07");

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

interface Meter { d1: number; discord: number; liveD1: number; liveDiscord: number; peakD1: number; peakDiscord: number }

const newMeter = (): Meter => ({ d1: 0, discord: 0, liveD1: 0, liveDiscord: 0, peakD1: 0, peakDiscord: 0 });

const unwrapped = new WeakMap<D1PreparedStatement, D1PreparedStatement>();

function slowStatement(inner: D1PreparedStatement, meter: Meter): D1PreparedStatement {
  const wait = async <T>(work: () => Promise<T>): Promise<T> => {
    meter.d1 += 1;
    meter.liveD1 += 1;
    meter.peakD1 = Math.max(meter.peakD1, meter.liveD1);

    try {
      await sleep(D1_MS);

      return await work();
    } finally {
      meter.liveD1 -= 1;
    }
  };

  const slow: D1PreparedStatement = {
    bind: (...values) => slowStatement(inner.bind(...values), meter),
    run: () => wait(() => inner.run()),
    first: <T extends object>() => wait(() => inner.first<T>()),
    all: <T extends object>() => wait(() => inner.all<T>()),
  };

  unwrapped.set(slow, inner);

  return slow;
}

function slowDatabase(db: D1Database, meter: Meter): D1Database {
  const batch = db.batch?.bind(db);
  const prepare: D1Database["prepare"] = query => slowStatement(db.prepare(query), meter);

  if (batch === undefined) return { prepare };

  return { prepare, batch: async statements => {
    meter.d1 += 1;
    meter.liveD1 += 1;
    meter.peakD1 = Math.max(meter.peakD1, meter.liveD1);

    try {
      await sleep(D1_MS);

      return await batch(statements.map(statement => unwrapped.get(statement) ?? statement));
    } finally {
      meter.liveD1 -= 1;
    }
  } };
}

function slowTransport(transport: typeof fetch, meter: Meter): typeof fetch {
  return async (input, init) => {
    meter.discord += 1;
    meter.liveDiscord += 1;
    meter.peakDiscord = Math.max(meter.peakDiscord, meter.liveDiscord);

    try {
      await sleep(DISCORD_MS);

      return await transport(input, init);
    } finally {
      meter.liveDiscord -= 1;
    }
  };
}

const idle = { async startBot() { return { status: "accepted" as const }; }, async pollBot() { return { status: "unanswered" as const }; }, async completeBotTool() { return { status: "accepted" as const }; }, async abortBot() { return true; } };

const NOW = "2026-10-05T02:00:00.000Z";

const RUN_AT = "2026-12-15T18:00:00.000Z";

const LEASE_UNTIL = "2099-01-01T00:00:00.000Z";

function seed(stack: Stack): void {
  const db = stack.database;

  for (let n = 0; n < 8; n += 1) {
    const id = `5000000000000001${String(n).padStart(2, "0")}`;
    db.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason) VALUES (?, ?, 'Officer', ?, 'Change roles', ?, ?, 'gated', 'answer')").run(id, OFFICER, fixtureId("channel.general"), NOW, NOW.slice(0, 10));
    db.prepare("INSERT INTO discord_admin_requests (message_id, requester_id, channel_id, operation, created_at, expires_at, state, result, completed_at) VALUES (?, ?, ?, ?, ?, ?, 'failed', 'Some steps did not finish. See the log.', ?)").run(id, OFFICER, fixtureId("channel.general"), JSON.stringify({ kind: "operations", steps: [] }), NOW, NOW, `2026-10-05T02:0${n}:00.000Z`);
    db.prepare("INSERT INTO audit_outbox (id, request_id, step, kind, result, operation_id, line, created_at) VALUES (?, ?, 0, 'change', 'applied', ?, '<@officer> | Give member role | Applied: Role choices saved.', ?)").run(`line${n}`, id, `line${n}`, NOW);
    db.prepare("INSERT INTO agent_admin_calls (request_id, call_id, first_step, steps, result, created_at) VALUES (?, 'c', 0, 1, ?, ?)").run(id, JSON.stringify({ ok: false, changeId: id, applied: [], failedStep: "Set member rank", error: "x" }), NOW);
  }
}

interface Run { readonly stack: Stack; readonly env: Stack["env"]; readonly transport: typeof fetch; readonly meter: Meter; readonly token: string }

async function open(stack: Stack, author: string): Promise<Run> {
  const meter = newMeter();
  const channel = stack.sim.openDm(author);
  const id = stack.sim.say(channel, author, "hello");
  await stack.hook(id, channel, author, "hello", null, true);
  stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'perf', lease_until = ? WHERE run_id = ?").run(LEASE_UNTIL, id);
  stack.database.prepare("UPDATE bot_requests SET created_at = ? WHERE message_id = ?").run(RUN_AT, id);
  const token = await signRunToken(RUN_TOKEN_SECRET, { v: 1, requester: author, guild: GUILD_ID, channel, dm: true, run: id, exp: Math.floor(Date.parse(RUN_AT) / 1000) + 3600 });

  return { stack, env: { ...stack.env, DB: slowDatabase(stack.env.DB, meter) }, transport: slowTransport(stack.transport, meter), meter, token };
}

interface Measure { readonly ms: number; readonly d1: number; readonly discord: number; readonly peakD1: number; readonly peakDiscord: number; readonly body: Schema.Json }

async function call(run: Run, name: string, args: Readonly<Record<string, string | number>>): Promise<Measure> {
  const request = new Request(`https://tools.test/agent-tools/${toolAccess(name)?.access ?? "read"}/${name}`, { method: "POST", headers: { authorization: `Bearer ${run.token}` }, body: JSON.stringify({ callId: crypto.randomUUID(), arguments: JSON.stringify(args) }) });
  Object.assign(run.meter, newMeter());
  const started = performance.now();
  const response = await runPrepared(run.env, prepareAgentTool(request, run.env, withDiscordGlobalLimit(run.transport, createDiscordGlobalLimit()), RUN_AT));
  const ms = performance.now() - started;
  const { text } = Schema.decodeUnknownSync(Schema.Struct({ text: Schema.String }))(await response.json());

  return { ms, d1: run.meter.d1, discord: run.meter.discord, peakD1: run.meter.peakD1, peakDiscord: run.meter.peakDiscord, body: Schema.decodeUnknownSync(Schema.Json)(JSON.parse(text)) };
}

interface Scenario { readonly key: string; readonly author: string; readonly tool: string; readonly args: Readonly<Record<string, string | number>> }

const SCENARIOS: readonly Scenario[] = [
  { key: "list_channels", author: OFFICER, tool: "list_channels", args: {} },
  { key: "channel_update", author: OFFICER, tool: "channel_update", args: { channelId: fixtureId("channel.music"), name: "music-2" } },
  { key: "guild_facts.raids", author: MEMBER, tool: "guild_facts", args: { topic: "raids" } },
  { key: "guild_facts.members", author: OFFICER, tool: "guild_facts", args: { topic: "members" } },
  { key: "loot_history.guild", author: MEMBER, tool: "loot_history", args: { scope: "guild" } },
  { key: "recent_admin_changes", author: OFFICER, tool: "recent_admin_changes", args: { limit: 8 } },
  { key: "application_stats", author: OFFICER, tool: "application_stats", args: {} },
  { key: "prized_loot_list", author: MEMBER, tool: "prized_loot_list", args: {} },
  { key: "list_loot_items", author: OFFICER, tool: "list_loot_items", args: {} },
  { key: "my_attendance", author: MEMBER, tool: "my_attendance", args: {} },
  { key: "my_loot", author: MEMBER, tool: "my_loot", args: {} },
  { key: "loot_standings", author: MEMBER, tool: "loot_standings", args: {} },
  { key: "loot_history", author: MEMBER, tool: "loot_history", args: { member: "Garrick" } },
  { key: "loot_item", author: MEMBER, tool: "loot_item", args: { item: "Fixture Blade" } },
  { key: "my_loot_incidents", author: MEMBER, tool: "my_loot_incidents", args: {} },
  { key: "loot_addon_downloads", author: MEMBER, tool: "loot_addon_downloads", args: {} },
  { key: "raid_plan", author: MEMBER, tool: "raid_plan", args: {} },
];

const median = (values: readonly number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;

type Result = { readonly ms: number; readonly msRange: readonly [number, number]; readonly d1: number; readonly discord: number; readonly peakD1: number; readonly peakDiscord: number; readonly serialMs: number };

const measured = new Map<string, Result>();

test("measure: every scenario, a fresh run for each repeat", async t => {
  const stack = new Stack({ service: idle, gateway: { stats: new Map() } }, 5);
  t.after(() => stack.close());
  seed(stack);

  for (const scenario of SCENARIOS) {
    const samples: Measure[] = [];

    for (let repeat = 0; repeat < REPEATS; repeat += 1) {
      const run = await open(stack, scenario.author);
      const args = scenario.key === "channel_update" ? { ...scenario.args, name: `music-${repeat}` } : scenario.args;
      samples.push(await call(run, scenario.tool, args));
    }

    const first = samples[0];
    assert.ok(first);
    const errors = samples.filter(sample => Option.isSome(Schema.decodeUnknownOption(Schema.Struct({ error: Schema.String }))(sample.body)) || Option.isSome(Schema.decodeUnknownOption(Schema.Struct({ ok: Schema.Literal(false) }))(sample.body)));
    assert.deepEqual(errors.map(sample => sample.body), [], `${scenario.key}: the call must do its work`);
    const times = samples.map(sample => sample.ms);
    measured.set(scenario.key, { ms: Math.round(median(times)), msRange: [Math.round(Math.min(...times)), Math.round(Math.max(...times))], d1: first.d1, discord: first.discord, peakD1: first.peakD1, peakDiscord: first.peakDiscord, serialMs: first.d1 * D1_MS + first.discord * DISCORD_MS });
  }


  if (PERF_OUT !== undefined) writeFileSync(PERF_OUT, JSON.stringify({ d1Ms: D1_MS, discordMs: DISCORD_MS, repeats: REPEATS, results: Object.fromEntries(measured) }, null, 2));
  console.table(Object.fromEntries(measured));
});

function result(key: string): Result {
  const found = measured.get(key);
  assert.ok(found, `${key} was measured`);

  return found;
}

test("independent D1 reads of the guild tools run together", () => {
  assert.ok(result("guild_facts.raids").peakD1 >= 4, "the four raid reads overlap");
  assert.ok(result("guild_facts.members").peakD1 >= 6, "the member reads overlap");
  assert.ok(result("loot_history.guild").peakD1 >= 2, "the two loot reads overlap");
  assert.ok(result("application_stats").peakD1 >= 2, "the application reads and the funnel reads overlap");
  assert.ok(result("prized_loot_list").peakD1 >= 2, "the member check and the list reads overlap");
  assert.ok(result("my_loot").peakD1 >= 2, "the member check and the season read overlap");
  assert.ok(result("loot_addon_downloads").peakD1 >= 3, "the member check, the install check and the uploader check overlap");
  assert.ok(result("raid_plan").peakD1 >= 3, "the brief, the duties and the boss threads overlap");
});

test("the Discord reads of an officer tool run together", () => {
  assert.ok(result("list_channels").peakDiscord >= 3, "the channels, the roles and the bot identity are asked together");
  assert.ok(result("recent_admin_changes").peakDiscord >= 1 && result("recent_admin_changes").peakD1 >= 2, "the saved changes are read while Discord answers");
});

test("the prized list uses one read", () => {
  assert.ok(result("my_attendance").d1 <= 6, `my_attendance used ${result("my_attendance").d1} statements`);
  assert.ok(result("prized_loot_list").d1 <= 10, `prized_loot_list used ${result("prized_loot_list").d1} statements`);
  assert.ok(result("list_loot_items").d1 <= 11, `list_loot_items used ${result("list_loot_items").d1} statements`);
});

function failingRead(db: D1Database, pattern: RegExp): D1Database {
  return {
    ...db,
    prepare: query => {
      if (!pattern.test(query)) return db.prepare(query);
      const fault = () => Promise.reject(new Error("synthetic read fault"));
      const statement: D1PreparedStatement = { bind: () => statement, run: fault, first: fault, all: fault };

      return statement;
    },
  };
}

test("a member who has left gets the refusal alone, also when the read of the tool would fail", async t => {
  const stack = new Stack({ service: idle, gateway: { stats: new Map() } }, 6);
  t.after(() => stack.close());
  const gone = fixtureId("member.m08");
  const run = await open(stack, gone);
  stack.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, gone);
  const refusal = { error: "This is for active members." };

  assert.deepEqual((await call(run, "my_attendance", {})).body, refusal);
  assert.deepEqual((await call(run, "prized_loot_list", {})).body, refusal);
  assert.deepEqual((await call(run, "my_loot", {})).body, refusal);
  assert.deepEqual((await call({ ...run, env: { ...run.env, DB: failingRead(run.env.DB, /FROM attendance a JOIN raids/u) } }, "my_attendance", {})).body, refusal, "the refusal wins over the fault");

  const active = await open(stack, MEMBER);
  const fault = await call({ ...active, env: { ...active.env, DB: failingRead(active.env.DB, /FROM attendance a JOIN raids/u) } }, "my_attendance", {});

  assert.match(Schema.decodeUnknownSync(Schema.Struct({ error: Schema.String }))(fault.body).error, /fault in the bot/u, "an active member still sees the fault of the read");
});

test("the Discord history of changes asks the D1 officer check before it asks Discord", async t => {
  const stack = new Stack({ service: idle, gateway: { stats: new Map() } }, 7);
  t.after(() => stack.close());
  const run = await open(stack, MEMBER);
  const tool = (effectTools(run.env, discordReadTools(run.env, withDiscordGlobalLimit(run.transport, createDiscordGlobalLimit()), MEMBER))).find(item => item.definition.function.name === "recent_admin_changes");
  assert.ok(tool);

  assert.deepEqual(Schema.decodeUnknownSync(Schema.Json)(JSON.parse(await runPure(tool.run("{}")))), { error: "Only a current officer or the GM can use this Discord tool." });
  assert.equal(run.meter.discord, 0, "a caller who is not an officer in D1 costs no Discord read");
});
