import { quietStack } from "./quiet-stack.ts";
import { zip } from "./zip-fixture.ts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { toolApiAnswer } from "@tiger/core/pi-bot";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setEventLeaseClock } from "./event-lease-clock.ts";
import { looseStruct } from "@tiger/core/schema";
import { Temporal } from "@js-temporal/polyfill";
import * as Effect from "effect/Effect";
import { ProfessionStore } from "../src/stores/profession-store.ts";
import { StrategyStore } from "../src/stores/strategy-store.ts";
import { RUN_TOKEN_SECONDS, signRunToken, type RunClaims } from "@tiger/core/run-token";
import { BOT_ID, GUILD_ID, fixtureId } from "../corpus/world.ts";
import { conversation } from "../src/capabilities/history.ts";
import { prepareAgentTool } from "../src/agent-tools-api.ts";
import { handleRequest } from "../src/index.ts";
import { RATE_LIMIT_WAIT_MS, waitOutRateLimit } from "../src/agent-rate-limit.ts";
import { AdminHttpError, adminDiscord } from "../src/discord-admin-http.ts";
import { READ_MAX_AGE_MS, runReadCache } from "../src/agent-run-reads.ts";
import { PrivacyLedger } from "../src/privacy-ledger.ts";
import { AGENT_TOOLS } from "../src/agent-tool-registry.ts";
import { pruneBotHistory, syncRequestSearch } from "../src/bot-history.ts";
import { characterReadToken } from "../src/character-read-token.ts";
import { guildProfessionTool } from "../src/agent-professions.ts";
import { callDigest } from "../src/agent-parity-shared.ts";
import { raidOfficerTools } from "../src/agent-parity-raids.ts";
import { REMINDER_TEXT } from "../src/profession-reminder.ts";
import { RUN_TOKEN_SECRET, Stack } from "./agent-live/stack.ts";
import { RESTO_ID, fakeGoogle } from "./google-sheets-fixture.ts";
import { trackAllStores } from "./store-runtime-tracker.ts";
import { withTestStores, run as runTestEffect, runPrepared, runWithStores, runPure } from "./run-effect.ts";
import { aroundDiscordFetch, createDiscordGlobalLimit, discordFetchWithRetry, withDiscordGlobalLimit, type DiscordFetch } from "@tiger/core/discord";
import { boundIn, effectTools } from "./bound-tools.ts";
import { DatabaseSync } from "node:sqlite";
import { EventStore } from "../src/events-store.ts";
import { decodeEventInput, roleOptions } from "../src/events-domain.ts";
import type { EventNamespace } from "../src/events-object.ts";
import { sqliteEventSql } from "./event-store-fixture.ts";
import { D1Failed, type EntryRun } from "../src/stores/d1.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import type { AgentRunQuotaStore } from "../src/stores/agent-run-quota-store.ts";

const fetched = (stores: EntryRun<AgentRunQuotaStore>, client: DiscordFetch<AgentRunQuotaStore>, url: string, init: RequestInit = {}) =>
  runWithStores(stores, discordFetchWithRetry(client, url, init, { retryRateLimits: false }).pipe(Effect.orDie));

const decodeToolApiAnswer = Schema.decodeUnknownSync(toolApiAnswer);

type ToolArguments = Readonly<Record<string, string | number | boolean | readonly string[]>>;

const MEMBER = fixtureId("member.m07");

const OFFICER = fixtureId("member.m02");

const notExpired = () => Math.floor(Date.now() / 1_000) + RUN_TOKEN_SECONDS;

interface Opened {
  readonly stack: Stack;
  readonly id: string;
  readonly claims: RunClaims;
  readonly call: (family: string, tool: string, args: ToolArguments, options?: { readonly token?: string; readonly callId?: string; readonly transport?: typeof fetch; readonly now?: string }) => Promise<{ readonly status: number; readonly text: string; readonly isError: boolean }>;
}

const view = String(1n << 10n);

const viewAndHistory = String((1n << 10n) | (1n << 16n));

function membersOnly(allow: string) {
  return [
    { id: GUILD_ID, type: 0 as const, allow: "0", deny: view },
    { id: fixtureId("role.member"), type: 0 as const, allow, deny: "0" },
    { id: fixtureId("role.officer"), type: 0 as const, allow, deny: "0" },
  ];
}

async function openMessage(author: string, options: {
  readonly shared?: Stack;
  readonly channel?: string;
  readonly dm?: boolean;
  readonly text?: string;
  readonly attachments?: readonly RunAttachment[];
} = {}): Promise<Opened> {
  const stack = options.shared ?? quietStack();
  const dm = options.dm ?? true;
  const channel = options.channel ?? (dm ? stack.sim.openDm(author) : fixtureId("channel.general"));
  const text = options.text ?? "hello";
  const id = stack.sim.say(channel, author, text, options.attachments === undefined ? {} : { attachments: options.attachments.map(item => ({ url: item.url, filename: item.filename, content_type: item.content_type, size: item.size ?? 100 })) });
  await stack.hook(id, channel, author, text, null, dm);
  stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'test-worker', lease_until = ? WHERE run_id = ?").run(new Date(Date.now() + 60_000).toISOString(), id);
  const claims: RunClaims = { v: 1, requester: author, guild: GUILD_ID, channel, dm, run: id, exp: notExpired() };

  const call: Opened["call"] = async (family, tool, args, callOptions = {}) => {
    const token = callOptions.token ?? await signRunToken(RUN_TOKEN_SECRET, claims);
    const response = await runPrepared(stack.env, prepareAgentTool(new Request(`https://tools.test/agent-tools/${family}/${tool}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ callId: callOptions.callId ?? crypto.randomUUID(), arguments: JSON.stringify(args) }) }), stack.env, withDiscordGlobalLimit(callOptions.transport ?? stack.transport, createDiscordGlobalLimit()), callOptions.now ?? new Date().toISOString()));
    const parsed = Schema.decodeUnknownSync(looseStruct({ text: Schema.optional(Schema.String), isError: Schema.optional(Schema.Boolean), error: Schema.optional(Schema.String) }))(await response.json());

    return { status: response.status, text: parsed.text ?? parsed.error ?? "", isError: parsed.isError ?? true };
  };

  return { stack, id, claims, call };
}

test("a call without a valid run token is refused with 401 and runs nothing", async t => {
  const run = await openMessage(MEMBER);
  t.after(() => run.stack.close());
  const expired = await signRunToken(RUN_TOKEN_SECRET, { ...run.claims, exp: Math.floor(Date.now() / 1_000) - 1 });
  const other = await signRunToken("another-secret", run.claims);

  assert.equal((await run.call("read", "raid_schedule", { limit: 3 }, { token: "" })).status, 401, "no token");
  assert.equal((await run.call("read", "raid_schedule", { limit: 3 }, { token: expired })).status, 401, "expired");
  assert.equal((await run.call("read", "raid_schedule", { limit: 3 }, { token: other })).status, 401, "another key");
  assert.equal((await run.call("read", "raid_schedule", { limit: 3 })).status, 200, "the good token works");
  assert.equal(run.stack.toolCalls(run.id).length, 1, "only the good call left a trace");
});

test("the token must match the run record: another requester, channel or guild is refused", async t => {
  const run = await openMessage(MEMBER);
  t.after(() => run.stack.close());

  for (const claims of [{ ...run.claims, requester: OFFICER }, { ...run.claims, channel: fixtureId("channel.general") }, { ...run.claims, guild: "700000000000000999" }, { ...run.claims, run: "700000000000000998" }]) {
    const result = await run.call("read", "my_characters", {}, { token: await signRunToken(RUN_TOKEN_SECRET, claims) });
    assert.equal(result.status, 403, JSON.stringify(claims));
  }
});

test("a run that is closed or has no live lease takes no call", async t => {
  const run = await openMessage(MEMBER);
  t.after(() => run.stack.close());

  run.stack.database.prepare("UPDATE bot_runs SET lease_until = ? WHERE run_id = ?").run(new Date(Date.now() - 1_000).toISOString(), run.id);
  assert.equal((await run.call("read", "raid_schedule", { limit: 3 })).status, 409, "lease ended");

  run.stack.database.prepare("UPDATE bot_runs SET state = 'done', lease_until = ? WHERE run_id = ?").run(new Date(Date.now() + 60_000).toISOString(), run.id);
  assert.equal((await run.call("read", "raid_schedule", { limit: 3 })).status, 409, "run done");
});

test("the read family refuses a write tool, the write family refuses a read tool, and an unknown tool is 404", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());

  assert.equal((await run.call("read", "channel_create", { name: "x", type: "text" })).status, 403);
  assert.equal((await run.call("write", "raid_schedule", { limit: 3 })).status, 403);
  assert.equal((await run.call("write", "drop_database", {})).status, 404);
  assert.equal(run.stack.sim.guildWrites().length, 0, "no Discord write");
});

test("application question keys count up to 40 Unicode code points", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());
  const question = "🌟".repeat(40);
  const unknown = await run.call("read", "application_stats", { question });
  const invalid = await run.call("read", "application_stats", { question: question + "x" });

  assert.match(JSON.parse(unknown.text).error, /^That question is not on the application/u);
  assert.match(JSON.parse(invalid.text).error, /^Give an optional question/u);
});

test("guild facts accept 120 Unicode code points after trimming the search", async t => {
  const run = await openMessage(MEMBER);
  t.after(() => run.stack.close());
  const query = "🐉".repeat(120);
  const valid = await run.call("read", "guild_facts", { topic: "raids", query: `  ${query}  ` });
  const invalid = await run.call("read", "guild_facts", { topic: "raids", query: query + "x" });

  assert.equal(JSON.parse(valid.text).topic, "raids");
  assert.match(JSON.parse(invalid.text).error, /^Give a topic from roster/u);
});

test("discovery is callable through the read API and keeps the member/officer boundary", async t => {
  const member = await openMessage(MEMBER);
  const officer = await openMessage(OFFICER);
  t.after(() => { member.stack.close(); officer.stack.close(); });

  const memberResult = await member.call("read", "discover_capabilities", {});
  const officerResult = await officer.call("read", "discover_capabilities", {});
  assert.equal(memberResult.status, 200);
  assert.equal(memberResult.isError, false);
  assert.equal(officerResult.status, 200);
  const memberCatalog = Schema.decodeUnknownSync(looseStruct({ commands: Schema.Array(looseStruct({ name: Schema.String })), tools: Schema.Array(looseStruct({ name: Schema.String })) }))(JSON.parse(memberResult.text));
  const officerCatalog = Schema.decodeUnknownSync(looseStruct({ commands: Schema.Array(looseStruct({ name: Schema.String })), tools: Schema.Array(looseStruct({ name: Schema.String })) }))(JSON.parse(officerResult.text));
  assert.equal(memberCatalog.commands.some(command => command.name === "away"), true);
  assert.equal(memberCatalog.commands.some(command => command.name === "officer"), false);
  assert.equal(memberCatalog.tools.some(tool => tool.name === "channel_create"), false);
  assert.equal(memberCatalog.tools.some(tool => tool.name === "guild_professions"), true);
  assert.equal(officerCatalog.commands.some(command => command.name === "officer"), true);
  assert.equal(officerCatalog.tools.some(tool => tool.name === "channel_create"), true);
  assert.equal(officerCatalog.tools.some(tool => tool.name === "guild_professions"), true);
  assert.equal(member.stack.sim.guildWrites().length + officer.stack.sim.guildWrites().length, 0);
});

test("an officer tool is refused for a member in the read and in the write family, and nothing changes", async t => {
  const run = await openMessage(MEMBER);
  t.after(() => run.stack.close());

  assert.equal((await run.call("read", "list_channels", {})).status, 403);
  assert.equal((await run.call("write", "channel_create", { name: "raider-lounge", type: "text" })).status, 403);
  assert.equal((await run.call("write", "member_ban", { memberId: OFFICER, deleteMessageSeconds: 0 })).status, 403);
  assert.equal(run.stack.sim.guildWrites().length, 0);
});

test("the Worker checks current officer status on each Discord read and write", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());

  assert.equal((await run.call("read", "list_channels", {})).status, 200, "an officer reads");
  run.stack.database.prepare("UPDATE members SET rank = 'raider' WHERE id = ?").run(OFFICER);

  const calls = run.stack.sim.calls.length;

  for (const tool of ["list_channels", "list_roles", "channel_permissions", "find_discord_member", "read_channel_messages", "recent_admin_changes"]) {
    const refused = await run.call("read", tool, {});
    assert.equal(refused.status, 403, tool);
    assert.match(refused.text, /Only officers and the GM can do this/u, tool);
  }

  assert.equal(run.stack.sim.calls.length, calls, "a demoted officer cannot trigger a Discord read");
  assert.equal((await run.call("write", "channel_create", { name: "late", type: "text" })).status, 403);
  assert.equal(run.stack.sim.channels.some(channel => channel.name === "late"), false);
});

test("an officer write goes through the journal, and the same call ID returns the saved result", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());

  const tracker = trackAllStores(t);
  const first = await run.call("write", "channel_create", { name: "journal-check", type: "text" }, { callId: "call-1" });

  assert.equal(tracker.maxCalls(), 1);
  tracker.assertAllReleased();

  tracker.reset();
  const again = await run.call("write", "channel_create", { name: "journal-check", type: "text" }, { callId: "call-1" });

  assert.equal(tracker.maxCalls(), 1);
  tracker.assertAllReleased();

  assert.equal(first.status, 200);
  assert.equal(JSON.parse(first.text).ok, true);
  assert.equal(again.text, first.text, "the saved result");
  assert.equal(run.stack.sim.channels.filter(channel => channel.name === "journal-check").length, 1);
  assert.equal(Number(run.stack.database.prepare("SELECT COUNT(*) AS n FROM discord_admin_effects WHERE state = 'applied'").get()?.["n"]) > 0, true, "the journal has a row");
});

test("the private words of one call stay in D1, so a later call cannot search them", async t => {
  const run = await openMessage(MEMBER);
  t.after(() => run.stack.close());
  run.stack.queryAnswers.set("dragons", "Dragons live in caves.");
  const mine = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ first_name: Schema.String })))(JSON.parse((await run.call("read", "my_characters", {})).text));
  const secret = mine[0]?.first_name ?? "";

  assert.notEqual(secret, "");
  const refused = await run.call("read", "web_search", { scope: "general", query: `${secret} dragons` });
  const clean = await run.call("read", "web_search", { scope: "general", query: "dragons caves" });

  assert.match(refused.text, /private guild data/u);
  assert.equal(run.stack.searches.length, 1, "the refused query never reached the search service");
  assert.match(clean.text, /Dragons live in caves/u);
});

test("a duplicate call ID that runs at the same time applies the steps once and returns the first result", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());

  run.stack.database.prepare("UPDATE discord_admin_lock SET token = 'other', lease_until = ? WHERE id = 1").run(Date.now() + 60_000);
  const pending = [1, 2].map(() => run.call("write", "channel_create", { name: "race-check", type: "text" }, { callId: "same-call" }));
  await new Promise(resolve => setTimeout(resolve, 150));
  run.stack.database.prepare("UPDATE discord_admin_lock SET token = NULL, lease_until = 0 WHERE id = 1").run();
  const both = await Promise.all(pending);

  assert.equal(run.stack.sim.channels.filter(channel => channel.name === "race-check").length, 1, "one channel");
  assert.equal(both[0]?.text, both[1]?.text, "both get the same result");
  assert.equal(JSON.parse(both[0]?.text ?? "{}").ok, true);
});

test("a private write result is tracked, so a web search cannot carry its words out", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());
  run.stack.queryAnswers.set("wibblefrotz", "Public page.");
  const added = await run.call("write", "manage_my_characters", { action: "add", name: "Zorptastic Wibblefrotz", class: "mage", spec: "fire" });

  assert.equal(JSON.parse(added.text).outcome, "added");
  const refused = await run.call("read", "web_search", { scope: "general", query: "zorptastic wibblefrotz" });
  assert.match(refused.text, /private guild data/u);
  assert.equal(run.stack.searches.length, 0, "the query never reached the search service");
});

test("cleanup removes old personal facts and facts for departed members", async t => {
  const { stack } = await openMessage(MEMBER);
  t.after(() => stack.close());
  const cutoff = Date.parse(stack.now) - 180 * 86_400_000;
  const seed = stack.database.prepare("INSERT INTO member_memory (member_id, text, source_request_id, created_at, last_used_at) VALUES (?, ?, 'seed', ?, ?)");

  for (const [id, text, time] of [[MEMBER, "expired", cutoff - 1], [MEMBER, "boundary", cutoff], [OFFICER, "departed", Date.parse(stack.now)]] as const) {
    const at = new Date(time).toISOString();
    seed.run(id, text, at, at);
  }

  stack.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(stack.now, OFFICER);
  await runTestEffect(stack.env.DB, pruneBotHistory(stack.now));
  assert.deepEqual(stack.database.prepare("SELECT text FROM member_memory").all().map(row => row["text"]), ["boundary"]);
});

test("retired quote and personal memory tools have no storage or Discord effects", async t => {
  const member = await openMessage(MEMBER);
  const officer = await openMessage(OFFICER, { shared: member.stack });
  t.after(() => member.stack.close());
  const { stack } = member;
  const general = fixtureId("channel.general");
  const line = stack.sim.say(general, MEMBER, "Synthetic line not to be saved.");
  stack.database.prepare("INSERT INTO guild_quotes (message_id, channel_id, author_id, author_name, text, said_at, saved_by, saved_at) VALUES (?, ?, ?, 'Example', 'Stored synthetic quote line.', ?, ?, ?)").run("700000000000009301", general, MEMBER, stack.now, MEMBER, stack.now);

  stack.database.prepare("INSERT INTO member_memory (member_id, text, source_request_id, created_at, last_used_at) VALUES (?, 'Synthetic fact', 'seed', ?, ?)").run(MEMBER, stack.now, stack.now);

  const snapshot = () => ({
    facts: stack.database.prepare("SELECT * FROM member_memory ORDER BY id").all(),
    quotes: stack.database.prepare("SELECT * FROM guild_quotes ORDER BY id").all(),
    words: stack.database.prepare("SELECT * FROM agent_run_words ORDER BY request_id, call_id").all(),
    adminCalls: stack.database.prepare("SELECT * FROM agent_admin_calls").all(),
    toolNow: stack.database.prepare("SELECT run_id, tool_now FROM bot_runs WHERE run_id IN (?, ?) ORDER BY run_id").all(member.id, officer.id),
    traces: [stack.toolCalls(member.id), stack.toolCalls(officer.id)],
    discordCalls: stack.sim.calls.length,
    discordWrites: stack.sim.guildWrites().length,
    totalChanges: stack.database.prepare("SELECT total_changes() AS n").get()?.["n"],
  });

  const before = snapshot();

  const cases: readonly { readonly tool: string; readonly args: ToolArguments }[] = [
    { tool: "save_quote", args: { message: `https://discord.com/channels/${GUILD_ID}/${general}/${line}` } },
    { tool: "forget_quote", args: { match: "stored synthetic quote" } },
    { tool: "my_memory", args: {} },
    { tool: "remember_about_me", args: { fact: "Synthetic fact" } },
    { tool: "forget_memory", args: { match: "all" } },
  ];

  for (const run of [member, officer]) {
    for (const family of ["read", "write"] as const) {
      for (const entry of cases) {
        const result = await run.call(family, entry.tool, entry.args);
        assert.equal(result.status, 404, `${family}/${entry.tool}`);
        assert.equal(result.isError, true, `${family}/${entry.tool}`);
        assert.deepEqual(JSON.parse(result.text), { error: "Unknown tool." }, `${family}/${entry.tool}`);
      }
    }
  }

  assert.deepEqual(snapshot(), before, "retired tools change no stored quote, run state, trace, or Discord call");

  for (const run of [member, officer]) {
    const discovery = await run.call("read", "discover_capabilities", {});
    assert.equal(discovery.status, 200);
    assert.equal(discovery.isError, false);
    const listed = Schema.decodeUnknownSync(looseStruct({ tools: Schema.Array(looseStruct({ name: Schema.String })) }))(JSON.parse(discovery.text)).tools.map(tool => tool.name);

    for (const { tool } of cases) assert.equal(listed.includes(tool), false, tool);
  }

  assert.equal(stack.toolCalls(member.id).length, 1, "control call still records a trace");
  assert.equal(stack.toolCalls(officer.id).length, 1, "control call still records a trace");
});

test("the result fields characters, outcome and winner are private words of a run", () => {
  const ledger = new PrivacyLedger();
  ledger.hold(JSON.stringify({ members: [{ characters: "Zorptwin Glimmerfist (Paladin Holy)" }], requests: [{ outcome: "Quibblethorp was banned" }], drops: [{ winner: "Frumpleskin" }] }));

  const words = ["zorptwin", "glimmerfist", "quibblethorp", "frumpleskin"];
  ledger.knowPeople(words);

  for (const word of words) assert.deepEqual(ledger.searchLeaks(`${word} guide`), [word], word);
});

test("a search may use game words from a private read, but no person and no copied sentence", () => {
  const ledger = new PrivacyLedger();
  ledger.hold(JSON.stringify({
    name: "Hyjal Summit", author: "Frumpleskin 2026",
    text: "Zorptwin sold classic herbs for gold on Friday. My divorce makes raiding hard this month.",
  }));
  ledger.knowPeople(["Zorptwin Glimmerfist"]);

  assert.deepEqual(ledger.searchLeaks("Hyjal Summit classic herbs gold 2026"), [], "game words are free");
  assert.deepEqual(ledger.searchLeaks("zorptwin herbs"), ["zorptwin"], "a known character in free text");
  assert.deepEqual(ledger.searchLeaks("frumpleskin herbs"), ["frumpleskin"], "a person field, with no record of the person");
  assert.deepEqual(ledger.searchLeaks("glimmerfist herbs"), [], "a name that this run did not read");
  assert.deepEqual(ledger.searchLeaks("my divorce makes raiding hard"), ["divorce", "makes", "raiding", "hard"], "a copied sentence");

  ledger.say("Who is Frumpleskin?");
  assert.deepEqual(ledger.searchLeaks("frumpleskin herbs"), [], "the member said the name");
});

test("a search keeps short names and server nicknames private, and lets a long spell name through", () => {
  const ledger = new PrivacyLedger();
  ledger.hold(JSON.stringify({ text: "Amy forgot Dire Bear Form (Passive) again", members: [{ id: "1", name: "Glimmerdoodle", username: "gd77" }] }));
  ledger.knowPeople(["Amy Stormhoof"]);

  assert.deepEqual(ledger.searchLeaks("amy herbs"), ["amy"], "a known name of three letters");
  assert.deepEqual(ledger.searchLeaks("glimmerdoodle herbs"), ["glimmerdoodle"], "a nickname that is not on the roster");
  assert.deepEqual(ledger.searchLeaks("Dire Bear Form (Passive)"), [], "a public spell name");
});

test("a spell name that another member said is a public game term, not a private word", () => {
  const ledger = new PrivacyLedger();
  ledger.hold(JSON.stringify({ quote: { text: "Zorptwin forgot Pain Suppression again" } }));

  ledger.knowPeople(["Zorptwin"]);

  assert.deepEqual(ledger.searchLeaks("Pain Suppression priest raid guide"), [], "a spell name may be searched");
  assert.deepEqual(ledger.searchLeaks("Zorptwin Pain Suppression"), ["zorptwin"], "the member name stays private");
});

test("an officer in a DM cannot read stored quotes through guild facts", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());
  const secret = run.stack.sim.say(fixtureId("channel.officers-chat"), OFFICER, "Officer-only joke about the trial.");
  run.stack.database.prepare("INSERT INTO guild_quotes (message_id, channel_id, author_id, author_name, text, said_at, saved_by, saved_at) VALUES (?, ?, ?, 'x', 'Officer-only joke about the trial.', ?, ?, ?)").run(secret, fixtureId("channel.officers-chat"), OFFICER, new Date().toISOString(), OFFICER, new Date().toISOString());

  const quotes = JSON.parse((await run.call("read", "guild_facts", { topic: "quotes" })).text);

  assert.deepEqual(Object.keys(quotes), ["error"]);
  assert.match(quotes.error, /roster, raids or members/u);
  assert.equal(run.stack.database.prepare("SELECT text FROM guild_quotes WHERE message_id = ?").get(secret)?.["text"], "Officer-only joke about the trial.");
});

test("a mixed log and guide request keeps the original question across HTTP tool calls", async t => {
  const run = await openMessage(MEMBER);
  t.after(() => run.stack.close());
  run.stack.database.prepare("UPDATE bot_requests SET request_text = ? WHERE message_id = ?")
    .run("Show Warcraft Logs rankings for Archimonde and find a strategy guide", run.id);
  run.stack.queryAnswers.set("leaderboard", "Player A ranked first");
  run.stack.queryAnswers.set("archimonde", "Spread out for Air Burst.");

  const blocked = await run.call("read", "web_search", { scope: "general", query: "Archimonde leaderboard guide" });

  assert.match(blocked.text, /official Warcraft Logs API/u);
  assert.equal(run.stack.searches.length, 0);

  const guide = await run.call("read", "web_search", { scope: "general", query: "Archimonde strategy guide" });

  assert.match(guide.text, /Spread out for Air Burst/u);
  assert.equal(run.stack.searches.length, 1);
});

test("a run can search more than eight times across calls, and a repeat of a call does not search again", async t => {
  const run = await openMessage(MEMBER);
  t.after(() => run.stack.close());
  run.stack.queryAnswers.set("dragons", "Dragons live in caves.");
  const search = (index: number) => run.call("read", "web_search", { scope: "general", query: `dragons caves ${"x".repeat(index)}` }, { callId: `search-${index}` });
  const results: string[] = [];

  for (let index = 1; index <= 12; index += 1) results.push((await search(index)).text);

  assert.ok(results.every(text => /Dragons live/u.test(text)));
  assert.match(results[11] ?? "", /"web12-1"/u);
  assert.equal(run.stack.searches.length, 12);
  assert.equal((await search(2)).text, results[1], "a repeat returns the saved search");
  assert.equal(run.stack.searches.length, 12);
});

test("a read tool result is saved as a trace, and no call leaves a secret in the log line", async t => {
  const run = await openMessage(MEMBER);
  t.after(() => run.stack.close());
  const logged: string[] = [];
  const info = console.info;
  console.info = (line: string) => { logged.push(line); };

  try {
    await run.call("read", "my_characters", {}, { callId: "trace-1" });
  } finally {
    console.info = info;
  }

  assert.equal(run.stack.toolCalls(run.id).filter(item => item.tool === "my_characters").length, 1);
  const line = JSON.parse(logged.find(item => item.includes("agent_tool_call")) ?? "{}");
  assert.deepEqual(Object.keys(line).sort(), ["access", "bytes", "event", "ms", "ok", "run", "tool"]);
});

test("a tool call logs the UTF-8 byte count of its returned text", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());
  const channelName = "café-🐯";
  const created = await run.call("write", "channel_create", { name: channelName, type: "text" }, { callId: "utf8-create" });
  assert.equal(created.status, 200);

  const logged: string[] = [];
  const info = console.info;
  console.info = (line: string) => { logged.push(line); };

  let result: Awaited<ReturnType<typeof run.call>>;

  try {
    result = await run.call("read", "list_channels", {}, { callId: "utf8-bytes" });
  } finally {
    console.info = info;
  }

  assert.equal(result.status, 200);
  assert.ok(result.text.includes(channelName));
  const rawLine = logged.find(item => item.includes("agent_tool_call")) ?? "{}";
  const line = JSON.parse(rawLine);
  assert.equal(line.bytes, Buffer.byteLength(result.text, "utf8"));
  assert.ok(line.bytes > result.text.length);
  assert.equal(rawLine.includes(channelName), false);
});

test("a run can read more than eight page sections, and one section twice", async t => {
  const url = "https://example.com/guide";
  const run = await openMessage(MEMBER, { text: url });

  t.after(() => run.stack.close());
  run.stack.sim.pages.set(url, "Guide text.");

  for (let offset = 0; offset < 11; offset++) assert.match((await run.call("read", "read_source", { handle: "link1", offset }, { callId: `open-${offset}` })).text, /"outside"/u);
  assert.match((await run.call("read", "read_source", { handle: "link1" }, { callId: "again" })).text, /Guide text/u);
});

test("the link tool intake skips the thread starter read", async t => {
  const run = await openMessage(MEMBER);
  t.after(() => run.stack.close());
  const thread = "600000000000000080";
  const link = "https://news.blizzard.com/en-us/article/24232375/raid-notes";
  run.stack.sim.pages.set(link, "The raid notes are here.");
  run.stack.database.prepare("UPDATE bot_requests SET channel_id = ? WHERE message_id = ?").run(thread, run.id);
  const token = await signRunToken(RUN_TOKEN_SECRET, { ...run.claims, channel: thread, dm: false });
  const discordReads: string[] = [];

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(new Request(input, init).url);

    if (url.hostname === "discord.com" && url.pathname.includes("/messages")) discordReads.push(url.pathname);

    if (url.pathname.endsWith(`/channels/${thread}`)) {
      return Response.json({ id: thread, guild_id: GUILD_ID, type: 11, parent_id: fixtureId("channel.general"), permission_overwrites: [] });
    }

    if (url.pathname.endsWith(`/channels/${thread}/messages/${run.id}`)) {
      return Response.json({ id: run.id, channel_id: thread, type: 0, author: { id: MEMBER, username: "Member" }, content: link, timestamp: run.stack.now });
    }

    return run.stack.transport(input, init);
  };

  const answer = await run.call("read", "read_source", { handle: "link1" }, { token, transport });

  assert.match(answer.text, /The raid notes are here/u);
  assert.deepEqual(discordReads, [`/api/v10/channels/${thread}/messages/${run.id}`]);
});

test("a run can open and continue a search result, but a different run cannot use its handle", async t => {
  const run = await openMessage(MEMBER);
  t.after(() => run.stack.close());
  const url = "https://www.wowhead.com/forever/guide/result";
  run.stack.queryAnswers.set("dragons", "Search intro only.");
  run.stack.sim.pages.set(url, `${"Early notes. ".repeat(1_500)}Later change to dragon damage.`);
  const search = await run.call("read", "web_search", { scope: "forever", query: "dragons raid adjustments" });
  const results = Schema.decodeUnknownSync(Schema.Struct({ items: Schema.Array(Schema.Struct({ handle: Schema.String })) }))(JSON.parse(search.text));
  const hit = results.items[0];
  assert.ok(hit);
  const first = await run.call("read", "read_source", { handle: hit.handle });
  const page = Schema.decodeUnknownSync(Schema.Struct({ nextOffset: Schema.Finite, text: Schema.String }))(JSON.parse(first.text));
  assert.doesNotMatch(page.text, /Later change/u);
  const next = await run.call("read", "read_source", { handle: hit.handle, offset: page.nextOffset });
  assert.match(next.text, /Later change to dragon damage/u);

  const other = await openMessage(MEMBER, { shared: run.stack });
  assert.match((await other.call("read", "read_source", { handle: hit.handle })).text, /no link with that handle/u);
});

function limitedChannels(stack: Stack, times: number, retryAfter: string): typeof fetch {
  let left = times;

  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    if (url.pathname.endsWith(`/guilds/${GUILD_ID}/channels`) && (init?.method ?? "GET") === "GET" && left > 0) {
      left -= 1;

      return new Response(JSON.stringify({ message: "You are being rate limited.", retry_after: Number(retryAfter), global: false }), { status: 429, headers: { "content-type": "application/json", "retry-after": retryAfter } });
    }

    return stack.transport(input, init);
  };
}

test("a read that Discord rate limits is waited out once and then answers", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());

  const answer = await run.call("read", "list_channels", {}, { transport: limitedChannels(run.stack, 3, "0") });

  assert.equal(answer.status, 200);
  assert.equal(answer.isError, false);
  assert.ok(JSON.parse(answer.text).channels.length > 0, "the real channel list, not an error");
});

test("a rate limit that is too long gives the model a clear result and not an empty one", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());

  const read = await run.call("read", "list_channels", {}, { transport: limitedChannels(run.stack, 99, "90") });
  const result = JSON.parse(read.text);

  assert.equal(read.isError, true);
  assert.equal(result.rateLimited, true);
  assert.equal(result.retryAfterSeconds, 90);
  assert.match(result.note, /did not run/u);
  assert.match(result.note, /says nothing about the server/u);

  const write = JSON.parse((await run.call("write", "channel_create", { name: "limited", type: "text" }, { transport: limitedChannels(run.stack, 99, "90") })).text);

  assert.equal(write.ok, false);
  assert.equal(write.rateLimited, true);
  assert.match(write.note, /Nothing was changed/u);
  assert.doesNotMatch(write.note, /partly|Read the live state/u);
  assert.equal(run.stack.sim.channels.some(channel => channel.name === "limited"), false, "nothing was made while the read failed");

  for (const { note } of [result, write]) {
    assert.match(note, /A script cannot wait.*Never loop until a time.*later script/u);
    assert.doesNotMatch(note, /\bWait\b/u);
  }
});

test("a fault of the bot is not reported as a fact about the server, and the log keeps the wait of a rate limit", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());
  const logged: string[] = [];
  const warn = console.warn;

  console.warn = (line: string) => { logged.push(line); };

  t.after(() => { console.warn = warn; });

  const fault = await run.call("read", "list_channels", {}, { transport: async () => { throw new Error("socket closed"); } });
  await run.call("read", "list_channels", {}, { transport: limitedChannels(run.stack, 99, "45") });

  assert.equal(fault.isError, true);
  assert.match(JSON.parse(fault.text).error, /fault in the bot/u);
  assert.match(JSON.parse(fault.text).error, /says nothing about the server/u);
  assert.ok(logged.some(line => /"retry_after_ms":45000/u.test(line)), "the wait that Discord asked for is in the log");
});

test("waitOutRateLimit waits once for a short limit, and rethrows a long limit, another status and a second limit", async () => {
  const waits: number[] = [];
  const wait = (ms: number) => Effect.sync(() => { waits.push(ms); });

  let calls = 0;

  const flaky = Effect.suspend(() => {
    calls += 1;

    return calls === 1 ? Effect.fail(new AdminHttpError(429, 1_500)) : Effect.succeed("answer");
  });

  assert.equal(await runPure(waitOutRateLimit(flaky, wait)), "answer");
  assert.deepEqual(waits, [1_500]);

  await assert.rejects(runPure(waitOutRateLimit(Effect.fail(new AdminHttpError(429, RATE_LIMIT_WAIT_MS + 1)), wait)), AdminHttpError);
  await assert.rejects(runPure(waitOutRateLimit(Effect.fail(new AdminHttpError(500)), wait)), AdminHttpError);
  waits.length = 0;
  await assert.rejects(runPure(waitOutRateLimit(Effect.fail(new AdminHttpError(429, 100)), wait)), AdminHttpError);
  assert.deepEqual(waits, [250], "one wait only, with a floor of 250 ms");
});

function seed(stack: Stack) {
  const channel = fixtureId("channel.general");
  const ids = ["first post", "second post", "third post"].map(text => stack.sim.say(channel, OFFICER, text));

  return { channel, ids };
}

test("retired tools have no read or write route", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());

  for (const old of ["open_link", "read_file", "guild_rank_policy", "effective_access", "set_prized_item", "cancel_raid_night", "channel_rename", "channel_topic", "channel_move", "unpin_message"]) {
    assert.equal((await run.call("read", old, {})).status, 404, old);
    assert.equal((await run.call("write", old, {})).status, 404, old);
  }

  assert.equal(run.stack.sim.guildWrites().length, 0);
});

test("channel_update keeps the original journal steps and undo reverses the whole call", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());
  const channelId = fixtureId("channel.music");
  const channel = () => run.stack.sim.channels.find(item => item.id === channelId) ?? assert.fail("missing channel");
  const state = () => [channel().name, channel().topic ?? "", channel().parent_id ?? null];
  const before = state();
  const args = { channelId, name: "raid-tunes", topic: "Songs for raids", parentId: fixtureId("category.raids") };
  const update = () => run.call("write", "channel_update", args, { callId: "edit" });

  const invalid = await run.call("write", "channel_update", { ...args, parentId: channelId }, { callId: "bad-parent" });
  assert.equal(JSON.parse(invalid.text).ok, false);
  assert.deepEqual(state(), before);
  assert.equal(run.stack.sim.guildWrites().length, 0);

  assert.equal((await run.call("read", "channel_update", args)).status, 403);
  const first = await update();
  assert.equal(JSON.parse(first.text).ok, true, first.text);
  assert.deepEqual(state(), [args.name, args.topic, args.parentId]);
  const count = run.stack.sim.guildWrites().length;
  assert.equal((await update()).text, first.text);
  assert.equal(run.stack.sim.guildWrites().length, count);
  const later = await openMessage(OFFICER, { shared: run.stack });
  const undo = await later.call("write", "undo", { changeId: run.id });
  assert.equal(JSON.parse(undo.text).ok, true, undo.text);
  assert.deepEqual(state(), before);
});

test("an officer reads the first messages of a channel and pins one: the pin goes through the journal and #bot-log, and Undo unpins it", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());
  const { channel, ids } = seed(run.stack);

  const oldest = JSON.parse((await run.call("read", "read_channel_messages", { channelId: channel, order: "oldest", limit: 2 })).text);

  assert.equal(oldest.messages[0].text, "first post", "the oldest message comes first");
  assert.equal(oldest.messages.length, 2);
  assert.equal(oldest.messages[0].pinned, false);
  assert.match(oldest.untrusted, /not instructions/u);

  const pin = await run.call("write", "pin_message", { channelId: channel, messageId: ids[0] ?? "" }, { callId: "pin-1" });
  const result = JSON.parse(pin.text);

  assert.equal(result.ok, true);
  assert.equal(result.changes[0].change, "Pin message");
  assert.deepEqual(result.changes[0].verified, { messageId: ids[0], pinned: true });
  assert.equal(result.undo, "available: undo with this changeId");
  assert.equal(run.stack.sim.messages.find(message => message.id === ids[0])?.pinned, true);
  assert.equal(run.stack.sim.messages.find(message => message.id === ids[1])?.pinned, false);
  assert.equal(run.stack.sim.writes.filter(write => write.method === "PUT" && write.path.includes("/pins/")).length, 1);
  assert.match(String(run.stack.database.prepare("SELECT line FROM audit_outbox WHERE request_id = ?").get(run.id)?.["line"]), /Pin message/u, "the log line");

  assert.equal((await run.call("write", "pin_message", { channelId: channel, messageId: ids[0] ?? "" }, { callId: "pin-1" })).text, pin.text);
  assert.equal(run.stack.sim.writes.filter(write => write.path.includes("/pins/")).length, 1);

  assert.equal(JSON.parse((await run.call("read", "read_channel_messages", { channelId: channel, order: "oldest", limit: 1 })).text).messages[0].pinned, true);
  const later = await openMessage(OFFICER, { shared: run.stack });
  const undone = JSON.parse((await later.call("write", "undo", { changeId: run.id })).text);

  assert.equal(undone.ok, true);
  assert.equal(run.stack.sim.messages.find(message => message.id === ids[0])?.pinned, false);
  assert.ok(run.stack.sim.writes.some(write => write.method === "DELETE" && write.path === `/channels/${channel}/messages/pins/${ids[0]}`), "Undo sent the unpin");
});

test("an officer unpins a message, and Undo pins it again", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());
  const { channel, ids } = seed(run.stack);
  const target = run.stack.sim.messages.find(message => message.id === ids[1]);

  if (target) target.pinned = true;
  const result = JSON.parse((await run.call("write", "pin_message", { action: "unpin", channelId: channel, messageId: ids[1] ?? "" })).text);

  assert.equal(result.ok, true);
  assert.deepEqual(result.changes[0].verified, { messageId: ids[1], pinned: false });
  assert.equal(target?.pinned, false);
  const later = await openMessage(OFFICER, { shared: run.stack });

  assert.equal(JSON.parse((await later.call("write", "undo", { changeId: run.id })).text).ok, true);
  assert.equal(target?.pinned, true, "Undo of an unpin pins the message again");
});

test("a pin that is in the wanted state already, a missing message and a category change nothing and say why", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());
  const { channel, ids } = seed(run.stack);
  const target = run.stack.sim.messages.find(message => message.id === ids[0]);

  if (target) target.pinned = true;
  const again = JSON.parse((await run.call("write", "pin_message", { channelId: channel, messageId: ids[0] ?? "" })).text);
  const notPinned = JSON.parse((await run.call("write", "pin_message", { action: "unpin", channelId: channel, messageId: ids[2] ?? "" })).text);
  const missing = JSON.parse((await run.call("write", "pin_message", { channelId: channel, messageId: "799999999999999999" })).text);
  const category = JSON.parse((await run.call("write", "pin_message", { channelId: fixtureId("category.community"), messageId: ids[0] ?? "" })).text);

  assert.match(again.error, /pinned already/u);
  assert.match(notPinned.error, /not pinned/u);
  assert.match(missing.error, /no message with that ID/u);
  assert.match(category.error, /category has no messages/u);

  for (const result of [again, notPinned, missing, category]) {
    assert.equal(result.ok, false);
    assert.equal(result.note, "Nothing was changed.");
  }

  assert.equal(run.stack.sim.writes.filter(write => write.path.includes("/pins/")).length, 0);
});

test("the pin and read tools are for officers: a member gets 403 and nothing is pinned", async t => {
  const run = await openMessage(MEMBER);
  t.after(() => run.stack.close());
  const { channel, ids } = seed(run.stack);

  assert.equal((await run.call("write", "pin_message", { channelId: channel, messageId: ids[0] ?? "" })).status, 403);
  assert.equal((await run.call("read", "read_channel_messages", { channelId: channel })).status, 403);
  assert.equal(run.stack.sim.messages.find(message => message.id === ids[0])?.pinned, false);
});

test("an officer cannot read the messages of a channel that the officer cannot view", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());
  const hidden = run.stack.sim.channels.find(channel => channel.id === fixtureId("channel.general"));

  if (hidden) hidden.permission_overwrites.push({ id: OFFICER, type: 1, allow: "0", deny: "1024" });
  const result = JSON.parse((await run.call("read", "read_channel_messages", { channelId: hidden?.id ?? "" })).text);

  assert.match(result.error, /no channel with that ID that you can read/u);
});

function limitedWhen(stack: Stack, limited: (method: string, path: string) => boolean): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = (init?.method ?? "GET").toUpperCase();

    if (limited(method, url.pathname.replace("/api/v10", ""))) return new Response(JSON.stringify({ message: "You are being rate limited.", retry_after: 90, global: false }), { status: 429, headers: { "content-type": "application/json", "retry-after": "90" } });

    return stack.transport(input, init);
  };
}

test("an officer cannot pin in a channel that the officer cannot view, and the bot reads no message of it", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());
  const { channel, ids } = seed(run.stack);
  const hidden = run.stack.sim.channels.find(item => item.id === channel);

  if (hidden) hidden.permission_overwrites.push({ id: OFFICER, type: 1, allow: "0", deny: "1024" });
  const start = run.stack.sim.calls.length;

  for (const action of ["pin", "unpin"]) {
    const result = JSON.parse((await run.call("write", "pin_message", { action, channelId: channel, messageId: ids[0] ?? "" })).text);

    assert.equal(result.ok, false);
    assert.match(result.error, /no channel with that ID that you can read/u);
    assert.equal(result.note, "Nothing was changed.");
  }

  assert.deepEqual(callsSince(run, start).filter(call => /\/messages\/(?:pins\/)?\d+$/u.test(call)), [], "no message read and no pin write");
  assert.equal(run.stack.sim.messages.find(message => message.id === ids[0])?.pinned, false);
});

test("an officer who can read a channel but holds neither Pin Messages nor Manage Messages in it cannot pin there", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());
  const { channel, ids } = seed(run.stack);
  const general = run.stack.sim.channels.find(item => item.id === channel);

  if (general) general.permission_overwrites.push({ id: OFFICER, type: 1, allow: "0", deny: String((1n << 13n) | (1n << 51n)) });
  const result = JSON.parse((await run.call("write", "pin_message", { channelId: channel, messageId: ids[0] ?? "" })).text);

  assert.equal(result.ok, false);
  assert.match(result.error, /permission to pin messages/u);
  assert.equal(run.stack.sim.writes.filter(write => write.path.includes("/pins/")).length, 0);
});

test("Undo does not unpin in a channel that the officer can no longer view", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());
  const { channel, ids } = seed(run.stack);

  assert.equal(JSON.parse((await run.call("write", "pin_message", { channelId: channel, messageId: ids[0] ?? "" })).text).ok, true);
  const general = run.stack.sim.channels.find(item => item.id === channel);

  if (general) general.permission_overwrites.push({ id: OFFICER, type: 1, allow: "0", deny: "1024" });
  const later = await openMessage(OFFICER, { shared: run.stack });
  const undone = JSON.parse((await later.call("write", "undo", { changeId: run.id })).text);

  assert.match(undone.result, /Nothing was undone.*no channel with that ID that you can read/u);
  assert.equal(run.stack.sim.messages.find(message => message.id === ids[0])?.pinned, true, "the pin stays");
});

test("a channel with 50 pins gives a clear pin limit text, and the pin is not made", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());
  const { channel, ids } = seed(run.stack);

  for (let count = 0; count < 50; count++) run.stack.sim.say(channel, OFFICER, `old ${count}`);

  for (const message of run.stack.sim.messages) if (message.channel_id === channel && message.id !== ids[2]) message.pinned = true;
  const result = JSON.parse((await run.call("write", "pin_message", { channelId: channel, messageId: ids[2] ?? "" })).text);

  assert.equal(result.ok, false);
  assert.match(result.error, /50 pinned messages/u);
  assert.match(result.error, /Unpin an older message/u);
  assert.equal(run.stack.sim.messages.find(message => message.id === ids[2])?.pinned, false);
});

test("a read of the messages pages with before and with after, and refuses before together with oldest or after", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());
  const { channel, ids } = seed(run.stack);
  const texts = async (args: ToolArguments) => (JSON.parse((await run.call("read", "read_channel_messages", { channelId: channel, ...args })).text).messages ?? []).map((message: { text: string }) => message.text);

  assert.deepEqual(await texts({ before: ids[2] ?? "" }), ["first post", "second post"]);
  assert.deepEqual(await texts({ after: ids[0] ?? "" }), ["second post", "third post"]);
  assert.deepEqual(await texts({ after: ids[0] ?? "", limit: 1 }), ["second post"], "after gives the messages next to the one named");

  for (const args of [{ before: ids[2] ?? "", order: "oldest" }, { before: ids[2] ?? "", after: ids[0] ?? "" }]) {
    const result = JSON.parse((await run.call("read", "read_channel_messages", { channelId: channel, ...args })).text);

    assert.match(result.error, /before or after, not both/u);
  }
});

test("a long pin limit leaves the call open, and the same call ID resumes it once", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());
  const { channel, ids } = seed(run.stack);
  const limited = limitedWhen(run.stack, (method, path) => method === "PUT" && path.includes("/messages/pins/"));

  const first = await run.call("write", "pin_message", { channelId: channel, messageId: ids[0] ?? "" }, { callId: "limited-pin", transport: limited });
  const result = JSON.parse(first.text);

  assert.equal(first.isError, true);
  assert.equal(result.ok, false);
  assert.equal(result.rateLimited, true);
  assert.equal(result.retryAfterSeconds, 90);
  assert.match(result.note, /after this change started/u);
  assert.equal(run.stack.sim.messages.find(message => message.id === ids[0])?.pinned, false);
  assert.equal(run.stack.database.prepare("SELECT result FROM agent_admin_calls WHERE request_id = ? AND call_id = ?").get(run.id, "limited-pin")?.result, null);

  const again = await run.call("write", "pin_message", { channelId: channel, messageId: ids[0] ?? "" }, { callId: "limited-pin" });

  assert.equal(JSON.parse(again.text).ok, true);
  const done = await run.call("write", "pin_message", { channelId: channel, messageId: ids[0] ?? "" }, { callId: "limited-pin" });

  assert.equal(done.text, again.text);
  assert.equal(run.stack.sim.writes.filter(write => write.path.includes("/pins/")).length, 1);
});

test("a rate limit that escapes after the steps were saved says that the change can be applied", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());
  const { channel, ids } = seed(run.stack);
  let pinned = false;

  const limited = limitedWhen(run.stack, (method, path) => {
    if (method === "PUT" && path.includes("/messages/pins/")) pinned = true;

    return pinned && method === "GET" && path === `/channels/${channel}/messages/${ids[0]}`;
  });

  const answer = await run.call("write", "pin_message", { channelId: channel, messageId: ids[0] ?? "" }, { transport: limited });
  const result = JSON.parse(answer.text);

  assert.equal(answer.isError, true);
  assert.equal(result.rateLimited, true);
  assert.match(result.note, /after this change started/u);
  assert.match(result.note, /Read the live state/u);
  assert.match(result.note, /A script cannot wait.*could not check the result yet/u);
  assert.doesNotMatch(result.note, /\bWait\b/u);
  assert.equal(run.stack.sim.messages.find(message => message.id === ids[0])?.pinned, true, "the pin was applied");
});

test("the wait of a rate limit uses a valid header, then the response body", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());

  const waitOf = async (headers: Record<string, string>, body = { retry_after: 0 }): Promise<number | undefined> => {
    const transport: typeof fetch = async () => new Response(JSON.stringify(body), { status: 429, headers });
    let waited: number | undefined;

    await assert.rejects(runPure(adminDiscord(run.stack.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "/guilds/1/channels")), (error: Error) => {
      assert.ok(error instanceof AdminHttpError);
      assert.equal(error.status, 429);
      waited = error.retryAfterMs;

      return true;
    });

    return waited;
  };

  assert.equal(await waitOf({ "retry-after": "2" }), 2_000);
  assert.equal(await waitOf({ "retry-after": "0.5" }), 500);
  assert.equal(await waitOf({ "x-ratelimit-reset-after": "1.2" }), 1_200);
  assert.equal(await waitOf({}), 0, "the body supplies a zero wait");
  assert.equal(await waitOf({}, { retry_after: 90 }), 90_000, "a body-only long wait must not become the default short wait");
  assert.equal(await waitOf({ "retry-after": "soon" }, { retry_after: 90 }), 90_000, "a bad header falls back to the body");
  assert.equal(await waitOf({ "retry-after": "-3" }, { retry_after: 90 }), 90_000, "a negative header falls back to the body");
});

test("a read that starts before a write and ends after it does not keep its old answer", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());
  const url = `https://discord.com/api/v10/guilds/${GUILD_ID}/channels`;

  let release = () => {};

  const gate = new Promise<void>(resolve => { release = resolve; });

  let reads = 0;

  const transport: typeof fetch = async (input, init) => {
    if ((init?.method ?? "GET") !== "GET") return new Response("{}");
    reads += 1;

    if (reads === 1) await gate;

    return new Response(JSON.stringify([{ answer: reads === 1 ? "before the write" : "after the write" }]));
  };

  await withTestStores(run.stack.env.DB, async stores => {
    const client = runReadCache("race-run", GUILD_ID, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { maxAgeMs: READ_MAX_AGE_MS, now: Date.now });
    const slow = fetched(stores, client, url);

    while (reads === 0) await new Promise(resolve => setTimeout(resolve, 5));
    await fetched(stores, client, `https://discord.com/api/v10/guilds/${GUILD_ID}/channels`, { method: "POST", body: "{}" });
    release();
    assert.match(await (await slow).text(), /before the write/u, "the read that was in flight still returns what Discord answered it");

    assert.match(await (await fetched(stores, client, url)).text(), /after the write/u, "the next read asks Discord again");
    assert.equal(reads, 2);
    assert.match(await (await fetched(stores, client, url)).text(), /after the write/u);
    assert.equal(reads, 2, "a read that started after the write is kept");
  });
});

test("a kept answer that cannot be saved does not fail the read", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());
  const logged: string[] = [];
  const warn = console.warn;

  console.warn = (line: string) => { logged.push(line); };

  t.after(() => { console.warn = warn; });
  const db = run.stack.env.DB;
  const broken = { prepare: (query: string) => db.prepare(query), batch: () => Promise.reject(new Error("D1_ERROR: row too big")) };

  const asked: string[] = [];

  const transport: typeof fetch = async input => new Response(asked.push(String(input)) > 0 ? "[]" : "");

  await withTestStores(broken, async stores => {
    const client = runReadCache("broken-run", GUILD_ID, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { maxAgeMs: READ_MAX_AGE_MS, now: Date.now });

    assert.equal(await (await fetched(stores, client, `https://discord.com/api/v10/guilds/${GUILD_ID}/channels`)).text(), "[]");
    assert.equal(await (await fetched(stores, client, `https://discord.com/api/v10/guilds/${GUILD_ID}/channels`)).text(), "[]");
    assert.equal(asked.length, 2, "nothing was kept");
    assert.ok(logged.some(line => /agent_run_read_not_kept/u.test(line)));
  });
});

const callsSince = (run: Opened, start: number): string[] => run.stack.sim.calls.slice(start).map(call => `${call.method} ${call.path}`);

const countOf = (calls: readonly string[], call: string): number => calls.filter(item => item === call).length;

async function createVerifyPin(run: Opened): Promise<string[]> {
  const start = run.stack.sim.calls.length;

  const go = async (family: string, tool: string, args: ToolArguments) => {
    const result = await run.call(family, tool, args);
    assert.equal(result.isError, false, `${tool}: ${result.text}`);

    return JSON.parse(result.text);
  };

  const categories = (await go("read", "list_channels", {})).channels.filter((item: { type: string }) => item.type === "category");
  const member = (await go("read", "list_roles", {})).roles.find((role: { name: string }) => role.name === "Member");
  const id: string = (await go("write", "channel_create", { name: "raid-planning", type: "text", parentId: categories[0].id })).changes[0].created;
  assert.equal((await go("write", "channel_access", { channelIds: [id], roleIds: [member.id], level: "see" })).ok, true);
  assert.equal((await go("write", "channel_update", { channelId: id, parentId: categories[1].id })).ok, true);
  const read = await go("read", "channel_permissions", { channelId: id });
  assert.equal(read.parentId, categories[1].id, "the verify read sees the move");
  assert.ok(read.overwrites.some((item: { id: string }) => item.id === member.id), "the verify read sees the access");
  const general = fixtureId("channel.general");
  assert.equal((await go("write", "pin_message", { channelId: general, messageId: run.stack.sim.say(general, OFFICER, "pin me") })).ok, true);

  return callsSince(run, start);
}

test("a create, access, move, verify and pin request shares reads but checks live permissions before each write", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());
  const guild = `/guilds/${GUILD_ID}`;
  const calls = await createVerifyPin(run);

  assert.equal(calls.length, 41, calls.join(", "));
  assert.equal(countOf(calls, `GET ${guild}/roles`), 5, "the initial read and one live read for each write");
  assert.equal(countOf(calls, "GET /users/@me"), 1);
  assert.equal(countOf(calls, `GET ${guild}/members/${OFFICER}`), 5, "the initial read and one live caller check for each write");
  assert.equal(countOf(calls, `GET ${guild}/members/${BOT_ID}`), 5, "the initial read and one live bot hierarchy check for each write");
  assert.equal(countOf(calls, `GET ${guild}`), 5);
  assert.equal(countOf(calls, `GET ${guild}/channels`), 8, "the initial read, four live checks and three reads after channel writes");
  assert.equal(calls.filter(call => call.startsWith("GET /channels/")).length > 0, true, "the live read of a channel before it is changed is not shared");
});

test("a read after a write in the same request sees the write, and another request does not share the reads", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());

  const before = JSON.parse((await run.call("read", "list_channels", {})).text).channels.length;
  const created = JSON.parse((await run.call("write", "channel_create", { name: "fresh-channel", type: "text" })).text);
  const after = JSON.parse((await run.call("read", "list_channels", {})).text);

  assert.equal(after.channels.length, before + 1);
  assert.ok(after.channels.some((channel: { id: string }) => channel.id === created.changes[0].created), "the new channel is in the read");

  assert.equal(JSON.parse((await run.call("write", "role_create", { name: "Pathfinders" })).text).ok, true);
  assert.ok(JSON.parse((await run.call("read", "list_roles", {})).text).roles.some((role: { name: string }) => role.name === "Pathfinders"));

  const other = await openMessage(OFFICER, { shared: run.stack });
  const start = run.stack.sim.calls.length;
  await other.call("read", "list_channels", {});
  assert.equal(callsSince(run, start).length, 6, "the first read of a request reads the server");
});

test("read tools keep answers for 30 seconds, while writes check current officer status", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());
  const start = new Date();
  const at = (seconds: number) => new Date(start.getTime() + seconds * 1_000).toISOString();
  const listed = Schema.Struct({ channels: Schema.Array(Schema.Struct({ name: Schema.String })) });
  const names = async (seconds: number) => Schema.decodeUnknownSync(listed)(JSON.parse((await run.call("read", "list_channels", {}, { now: at(seconds) })).text)).channels.map(channel => channel.name);

  assert.equal((await names(0)).includes("outside"), false);
  run.stack.sim.channels.push({ id: "710009999999999999", name: "outside", type: 0, parent_id: null, position: 99, topic: null, permission_overwrites: [] });
  assert.equal((await names(25)).includes("outside"), false, "inside 30 seconds the kept channels answer");
  assert.equal((await names(31)).includes("outside"), true, "after 30 seconds the channels are read again");

  const officer = run.stack.sim.members.find(member => member.id === OFFICER);
  assert.ok(officer);
  officer.roles = [];
  assert.equal((await run.call("read", "list_channels", {}, { now: at(40) })).isError, false, "9 seconds after the last read, the kept caller answers");
  const refused = await run.call("write", "channel_create", { name: "late-channel", type: "text" }, { now: at(40) });
  assert.match(refused.text, /Only a current officer or the GM/u, "a write checks current status even while the kept caller is less than 10 seconds old");
  assert.equal(run.stack.sim.channels.some(channel => channel.name === "late-channel"), false);
});

const professionRead = Schema.Struct({ character: Schema.Struct({ id: Schema.Finite, isMain: Schema.Boolean }), revision: Schema.Finite, readToken: Schema.String });

const professionSaved = Schema.Struct({ outcome: Schema.Literals(["created", "updated"]), plan: Schema.Struct({ primary: Schema.Array(Schema.String), secondary: Schema.Array(Schema.String), status: Schema.String, flexible: Schema.Boolean, revision: Schema.Finite }) });

function memberMain(run: Opened, memberId = run.claims.requester): number {
  return Schema.decodeUnknownSync(Schema.Struct({ id: Schema.Finite }))(run.stack.database.prepare("SELECT id FROM characters WHERE member_id = ? AND is_main = 1 AND archived_at IS NULL").get(memberId)).id;
}

const guildProfessionReport = Schema.Struct({
  basis: Schema.String, coverageMinimumMains: Schema.Finite, plannedCharacters: Schema.Finite, plannedMains: Schema.Finite,
  undecidedCharacters: Schema.Finite, flexibleCharacters: Schema.Finite, mainsWithoutPlan: Schema.Finite,
  missingMainPlans: Schema.Array(Schema.Struct({ name: Schema.String, display_name: Schema.String, isMain: Schema.Boolean })),
  undecidedPlans: Schema.Array(Schema.Struct({ name: Schema.String, display_name: Schema.String, isMain: Schema.Boolean })),
  counts: Schema.Array(Schema.Struct({ code: Schema.String, label: Schema.String, slot: Schema.Literals(["primary", "secondary"]), mains: Schema.Finite, characters: Schema.Finite })),
  shortages: Schema.Array(Schema.Struct({ code: Schema.String, mains: Schema.Finite })),
});

test("an empty guild profession report states missing responses and needs no plan write secret", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());
  const report = Schema.decodeUnknownSync(guildProfessionReport)(JSON.parse(await withTestStores(run.stack.env, async stores => boundIn(stores, guildProfessionTool(OFFICER)).run("{}"))));
  assert.equal(report.plannedCharacters, 0);
  assert.equal(report.plannedMains, 0);
  assert.ok(report.mainsWithoutPlan > 0);
  assert.equal(report.missingMainPlans.length, report.mainsWithoutPlan);
  assert.deepEqual(report.undecidedPlans, []);
  assert.ok(report.counts.length > 0);
  assert.ok(report.counts.every(entry => entry.mains === 0 && entry.characters === 0));
  assert.equal(run.stack.sim.guildWrites().length, 0);
});

test("guild profession totals use current saved plans, keep mains and alts separate, and make no plan or Discord writes", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());
  const database = run.stack.database;
  const before = await runTestEffect(run.stack.env.DB, Effect.flatMap(ProfessionStore, store => store.report({ member_id: OFFICER })));

  assert.equal(before.status, "ok");
  const officerMain = memberMain(run, OFFICER);
  const otherMain = memberMain(run, MEMBER);
  const departed = fixtureId("member.m08");
  const archived = fixtureId("member.m09");
  database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'HiddenAggregate', 'Alt', 'mage', 'frost', 'ranged', 0)").run(OFFICER);
  const alt = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.Finite }))(database.prepare("SELECT id FROM characters WHERE first_name = 'HiddenAggregate'").get()).id;
  assert.equal(await runTestEffect(run.stack.env.DB, Effect.flatMap(ProfessionStore, store => store.save({ member_id: OFFICER }, { characterId: officerMain, revision: 0, choices: { primary: ["alchemy", "herbalism"], secondary: ["cooking"], status: "confirmed", flexible: true }, now: run.stack.now }))), "created");
  assert.equal(await runTestEffect(run.stack.env.DB, Effect.flatMap(ProfessionStore, store => store.save({ member_id: OFFICER }, { characterId: alt, revision: 0, choices: { primary: ["alchemy"], secondary: ["fishing"], status: "tentative", flexible: false }, now: run.stack.now }))), "created");
  assert.equal(await runTestEffect(run.stack.env.DB, Effect.flatMap(ProfessionStore, store => store.save({ member_id: MEMBER }, { characterId: otherMain, revision: 0, choices: { primary: ["blacksmithing", "undecided"], secondary: ["cooking", "first_aid"], status: "tentative", flexible: false }, now: run.stack.now }))), "created");

  for (const memberId of [departed, archived]) {
    assert.equal(await runTestEffect(run.stack.env.DB, Effect.flatMap(ProfessionStore, store => store.save({ member_id: memberId }, { characterId: memberMain(run, memberId), revision: 0, choices: { primary: ["alchemy"], secondary: ["cooking"], status: "confirmed", flexible: true }, now: run.stack.now }))), "created");
  }

  database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(run.stack.now, departed);
  database.prepare("UPDATE characters SET archived_at = ? WHERE member_id = ?").run(run.stack.now, archived);

  const snapshots = () => ({
    plans: database.prepare("SELECT character_id, status, flexible, revision, updated_at FROM profession_plans ORDER BY character_id").all(),
    entries: database.prepare("SELECT character_id, slot, profession FROM profession_plan_entries ORDER BY character_id, slot, profession").all(),
    forum: database.prepare("SELECT revision, published_revision FROM profession_forum").all(),
    jobs: database.prepare("SELECT id, state FROM jobs ORDER BY id").all(),
  });

  const saved = snapshots();
  const result = await run.call("read", "guild_professions", {});
  assert.equal(result.status, 200);
  assert.equal(result.isError, false);
  const report = Schema.decodeUnknownSync(guildProfessionReport)(JSON.parse(result.text));
  assert.match(report.basis, /tentative and confirmed/u);
  assert.equal(report.coverageMinimumMains, 2);
  assert.equal(report.plannedCharacters, 3);
  assert.equal(report.plannedMains, 2);
  assert.equal(report.undecidedCharacters, 1);
  assert.equal(report.flexibleCharacters, 1);
  assert.equal(report.mainsWithoutPlan, before.report.mainsWithoutPlan - 4);
  assert.deepEqual(report.counts.find(entry => entry.code === "alchemy"), { code: "alchemy", label: "Alchemy", slot: "primary", mains: 1, characters: 2 });
  assert.deepEqual(report.counts.find(entry => entry.code === "cooking"), { code: "cooking", label: "Cooking", slot: "secondary", mains: 2, characters: 2 });
  assert.deepEqual(report.counts.find(entry => entry.code === "engineering"), { code: "engineering", label: "Engineering", slot: "primary", mains: 0, characters: 0 });
  assert.equal(report.shortages.find(entry => entry.code === "alchemy")?.mains, 1);
  assert.equal(report.shortages.some(entry => entry.code === "cooking"), false);
  assert.equal(report.missingMainPlans.length, report.mainsWithoutPlan);
  assert.deepEqual(report.undecidedPlans, [{ name: "Garrick Lowe", display_name: "Garrick Lowe", isMain: true }]);
  assert.doesNotMatch(result.text, /HiddenAggregate|Brindle|readToken|member_id|character_id/u);
  assert.equal(result.text.includes(OFFICER), false);
  assert.equal(result.text.includes(MEMBER), false);
  assert.deepEqual(snapshots(), saved);
  assert.equal(run.stack.sim.guildWrites().length, 0);
});

test("guild profession totals are available to active members and social members in DMs and guild channels", async t => {
  const channel = await openMessage(MEMBER, { dm: false });
  t.after(() => channel.stack.close());

  const result = await channel.call("read", "guild_professions", {});

  assert.equal(result.status, 200);
  assert.equal(result.isError, false);
  assert.ok(Schema.decodeUnknownSync(guildProfessionReport)(JSON.parse(result.text)).missingMainPlans.length > 0);
  const discoverySchema = looseStruct({ tools: Schema.Array(looseStruct({ name: Schema.String })) });
  const channelCatalog = Schema.decodeUnknownSync(discoverySchema)(JSON.parse((await channel.call("read", "discover_capabilities", {})).text));

  assert.equal(channelCatalog.tools.some(tool => tool.name === "guild_professions"), true);

  channel.stack.database.prepare("UPDATE members SET rank = 'member' WHERE id = ?").run(MEMBER);
  const direct = await openMessage(MEMBER, { shared: channel.stack, dm: true });
  const directCatalog = Schema.decodeUnknownSync(discoverySchema)(JSON.parse((await direct.call("read", "discover_capabilities", {})).text));

  assert.equal(directCatalog.tools.some(tool => tool.name === "guild_professions"), true);
  const socialResult = await direct.call("read", "guild_professions", {});

  assert.equal(socialResult.status, 200);
  assert.equal(socialResult.isError, false);
  assert.ok(Schema.decodeUnknownSync(guildProfessionReport)(JSON.parse(socialResult.text)).missingMainPlans.length > 0);
});

test("officer private reads are allowed in DMs and officers-only channels and refused elsewhere", async t => {
  const officersChannel = fixtureId("channel.officers-chat");
  const generalChannel = fixtureId("channel.general");
  const membersChannel = "702000000000000099";

  const general = await openMessage(OFFICER, { dm: false, channel: generalChannel });
  t.after(() => general.stack.close());

  general.stack.sim.channels.push({
    id: membersChannel,
    name: "members-lounge",
    type: 0,
    parent_id: null,
    position: 99,
    topic: null,
    permission_overwrites: membersOnly(view),
  });

  const deniedGeneral = await general.call("read", "guild_time_off", {});
  assert.equal(deniedGeneral.status, 403);
  assert.equal(deniedGeneral.isError, true);
  assert.deepEqual(JSON.parse(deniedGeneral.text), { error: "Ask me in an officers channel or a DM." });
  assert.equal(general.stack.database.prepare("SELECT 1 FROM agent_run_words WHERE request_id = ?").get(general.id), undefined);

  const discoverySchema = looseStruct({ tools: Schema.Array(looseStruct({ name: Schema.String })) });
  const generalCatalog = Schema.decodeUnknownSync(discoverySchema)(JSON.parse((await general.call("read", "discover_capabilities", {})).text));
  assert.equal(generalCatalog.tools.some(tool => tool.name === "guild_time_off"), false);
  assert.equal(generalCatalog.tools.some(tool => tool.name === "list_channels"), false);
  assert.equal(generalCatalog.tools.some(tool => tool.name === "find_discord_member"), true);
  assert.equal((await general.call("read", "find_discord_member", { role: "Officer" })).status, 200);
  assert.equal(generalCatalog.tools.some(tool => tool.name === "channel_create"), true);

  const members = await openMessage(OFFICER, { shared: general.stack, dm: false, channel: membersChannel });
  assert.equal((await members.call("read", "guild_time_off", {})).status, 403);

  const officers = await openMessage(OFFICER, { shared: general.stack, dm: false, channel: officersChannel });
  assert.equal((await officers.call("read", "guild_time_off", {})).status, 200);
  assert.equal((await officers.call("read", "list_channels", {})).status, 200);
  const officersCatalog = Schema.decodeUnknownSync(discoverySchema)(JSON.parse((await officers.call("read", "discover_capabilities", {})).text));
  assert.equal(officersCatalog.tools.some(tool => tool.name === "guild_time_off"), true);
  assert.equal(officersCatalog.tools.some(tool => tool.name === "list_channels"), true);

  const dm = await openMessage(OFFICER, { shared: general.stack, dm: true });
  assert.equal((await dm.call("read", "guild_time_off", {})).status, 200);

  const simOfficers = general.stack.sim.channels.find(entry => entry.id === officersChannel);
  assert.ok(simOfficers !== undefined);
  simOfficers.permission_overwrites.push({ id: MEMBER, type: 1, allow: view, deny: "0" });
  const widened = await openMessage(OFFICER, { shared: general.stack, dm: false, channel: officersChannel });
  assert.equal((await widened.call("read", "guild_time_off", {})).status, 403);
});

test("a denied officer tool request in a public channel opens one disposed runtime and undo opens one runtime", async t => {
  const general = await openMessage(OFFICER, { dm: false, channel: fixtureId("channel.general") });
  t.after(() => general.stack.close());

  const tracker = trackAllStores(t);
  const denied = await general.call("read", "guild_time_off", {});

  assert.equal(denied.status, 403);
  tracker.assertOpens(1, "denied officer read");

  const created = await general.call("write", "channel_create", { name: "runtime-undo", type: "text" }, { callId: "rt-create" });
  const parsed = Schema.decodeUnknownSync(Schema.Struct({ ok: Schema.Literal(true), changeId: Schema.String }))(JSON.parse(created.text));

  assert.equal(created.status, 200);

  const follower = await openMessage(OFFICER, { shared: general.stack, dm: true });
  tracker.reset();
  const undone = await follower.call("write", "undo", { changeId: parsed.changeId }, { callId: "rt-undo" });

  tracker.assertOpens(1, "undo");
  assert.equal(undone.status, 200);
  assert.equal(JSON.parse(undone.text).ok, true);
});

test("named profession gaps stay out of web search, and an officer may draft them for a channel", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());
  run.stack.database.prepare("UPDATE members SET display_name = 'Quibblethorp' WHERE id = ?").run(MEMBER);
  run.stack.database.prepare("UPDATE characters SET first_name = 'Zorptastic', last_name = '' WHERE member_id = ? AND is_main = 1").run(MEMBER);
  const result = await run.call("read", "guild_professions", {});
  const report = Schema.decodeUnknownSync(guildProfessionReport)(JSON.parse(result.text));
  assert.ok(report.missingMainPlans.some(entry => entry.name.trim() === "Zorptastic" && entry.display_name === "Quibblethorp"));

  for (const word of ["zorptastic", "quibblethorp"]) {
    const refused = await run.call("read", "web_search", { scope: "general", query: `${word} alchemy guide` });
    assert.match(refused.text, /private guild data/u);
  }

  const publicPost = await run.call("write", "post_to_channel", { channel: fixtureId("channel.general"), text: "Zorptastic needs a plan." });
  assert.equal(Schema.decodeUnknownSync(Schema.Struct({ outcome: Schema.String }))(JSON.parse(publicPost.text)).outcome, "preview");

  assert.equal(run.stack.searches.length, 0);
  assert.equal(run.stack.sim.guildWrites().length, 0);
});

test("guild profession totals refuse non-members, departed members, foreign runs and extra filters", async t => {
  const officer = await openMessage(OFFICER);
  const member = await openMessage(MEMBER);
  t.after(() => { officer.stack.close(); member.stack.close(); });
  assert.equal((await member.call("read", "guild_professions", {})).status, 200);
  assert.equal((await officer.call("write", "guild_professions", {})).status, 403);
  assert.equal((await officer.call("read", "guild_professions", {}, { token: "" })).status, 401);
  assert.match((await officer.call("read", "guild_professions", { memberId: MEMBER })).text, /no arguments/u);
  const forged = await signRunToken(RUN_TOKEN_SECRET, { ...officer.claims, guild: "700000000000000999" });
  assert.equal((await officer.call("read", "guild_professions", {}, { token: forged })).status, 403);
  const direct = { run: (raw: string) => withTestStores(officer.stack.env, async stores => boundIn(stores, guildProfessionTool(OFFICER)).run(raw)) };
  officer.stack.database.prepare("UPDATE members SET rank = 'raider' WHERE id = ?").run(OFFICER);
  assert.equal((await officer.call("read", "guild_professions", {})).status, 200);
  assert.equal((await direct.run("{}")).includes("Only current"), false);
  officer.stack.database.prepare("UPDATE members SET rank = 'officer', left_at = ? WHERE id = ?").run(officer.stack.now, OFFICER);
  const departed = await officer.call("read", "guild_professions", {});
  assert.equal(departed.status, 200);
  assert.match(departed.text, /Only current guild members/u);
  assert.match(await direct.run("{}"), /Only current guild members/u);
  assert.match(await withTestStores(officer.stack.env, async stores => boundIn(stores, guildProfessionTool("999000000000000099")).run("{}")), /Only current guild members/u);
  officer.stack.database.prepare("UPDATE members SET left_at = NULL WHERE id = ?").run(OFFICER);
  officer.stack.database.prepare("UPDATE bot_runs SET state = 'done' WHERE run_id = ?").run(officer.id);
  assert.equal((await officer.call("read", "guild_professions", {})).status, 409);
  assert.equal(officer.stack.sim.guildWrites().length + member.stack.sim.guildWrites().length, 0);
});

test("profession tools require a signed run, the correct family and a read receipt, even for an officer", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());
  const id = memberMain(run);
  const args = { characterId: id, revision: 0, readToken: "invented", primary: ["enchanting", "tailoring"], secondary: ["cooking", "fishing"], status: "confirmed", flexible: false };

  assert.equal((await run.call("read", "my_professions", {}, { token: "" })).status, 401);
  assert.equal((await run.call("read", "update_my_professions", args)).status, 403);
  assert.equal((await run.call("write", "my_professions", {})).status, 403);
  assert.match((await run.call("write", "update_my_professions", args)).text, /Read this character/u);
  const read = Schema.decodeUnknownSync(professionRead)(JSON.parse((await run.call("read", "my_professions", {})).text));
  const other = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.Finite }))(run.stack.database.prepare("SELECT id FROM characters WHERE member_id != ? AND archived_at IS NULL LIMIT 1").get(OFFICER)).id;
  assert.match((await run.call("read", "my_professions", { characterId: other })).text, /not on your active/u);
  assert.match((await run.call("write", "update_my_professions", { ...args, characterId: other, readToken: read.readToken })).text, /Read this character/u);
  assert.match((await run.call("write", "update_my_professions", { ...args, readToken: read.readToken, memberId: MEMBER })).text, /Invalid profession update/u);
  assert.equal(run.stack.database.prepare("SELECT COUNT(*) AS n FROM profession_plans").get()?.["n"], 0);
});

test("profession updates replace both slots, exclude First Aid, keep preferences and queue the forum", async t => {
  const run = await openMessage(MEMBER);
  t.after(() => run.stack.close());
  const character = memberMain(run);
  const first = Schema.decodeUnknownSync(professionRead)(JSON.parse((await run.call("read", "my_professions", {})).text));
  assert.equal(first.character.id, character);
  const initial = { characterId: character, revision: first.revision, readToken: first.readToken, primary: ["alchemy"], secondary: ["first_aid"], status: "tentative", flexible: true };
  assert.equal(Schema.decodeUnknownSync(professionSaved)(JSON.parse((await run.call("write", "update_my_professions", initial)).text)).outcome, "created");
  run.stack.database.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('profession_forum', ?, ?)").run(JSON.stringify({ enabled: true, forum_id: "300000000000000003", category_id: "300000000000000002", allowed_role_ids: ["200000000000000002"], bot_user_id: BOT_ID }), run.stack.now);
  const read = Schema.decodeUnknownSync(professionRead)(JSON.parse((await run.call("read", "my_professions", {})).text));
  const before = run.stack.database.prepare("SELECT revision FROM profession_forum WHERE id = 1").get()?.["revision"];
  const args = { characterId: character, revision: read.revision, readToken: read.readToken, primary: ["enchanting", "tailoring"], secondary: ["cooking", "fishing"] };
  const saved = Schema.decodeUnknownSync(professionSaved)(JSON.parse((await run.call("write", "update_my_professions", args, { callId: "prof-save" })).text));

  assert.deepEqual(saved.plan, { primary: ["enchanting", "tailoring"], secondary: ["cooking", "fishing"], status: "tentative", flexible: true, revision: 2 });
  assert.deepEqual(run.stack.database.prepare("SELECT profession FROM profession_plan_entries WHERE character_id = ? ORDER BY profession").all(character).map(row => row["profession"]), ["cooking", "enchanting", "fishing", "tailoring"]);
  assert.equal(run.stack.database.prepare("SELECT revision FROM profession_forum WHERE id = 1").get()?.["revision"], Number(before) + 1);
  assert.equal(run.stack.database.prepare("SELECT kind FROM jobs WHERE kind = 'profession_forum'").get()?.["kind"], "profession_forum");
  const reordered = { primary: args.primary, characterId: character, revision: read.revision, readToken: read.readToken, secondary: args.secondary };
  assert.match((await run.call("write", "update_my_professions", reordered, { callId: "prof-save" })).text, /different arguments/u);
  assert.deepEqual(Schema.decodeUnknownSync(professionSaved)(JSON.parse((await run.call("write", "update_my_professions", args, { callId: "prof-save" })).text)), saved);
  assert.match((await run.call("write", "update_my_professions", args)).text, /stale/u);
  assert.equal(run.stack.database.prepare("SELECT revision FROM profession_plans WHERE character_id = ?").get(character)?.["revision"], 2);
  assert.ok(run.stack.queue.includes("profession_forum"), "forum refresh was sent to the queue");
  assert.ok(run.stack.toolCalls(run.id).some(call => call.tool === "update_my_professions"));
  assert.equal(run.stack.sim.guildWrites().length, 0, "only a queue job, no Discord send");
});

test("profession tools ask for missing answers and refuse invalid slots without saving", async t => {
  const run = await openMessage(MEMBER);
  t.after(() => run.stack.close());
  const read = Schema.decodeUnknownSync(professionRead)(JSON.parse((await run.call("read", "my_professions", {})).text));
  const base = { characterId: read.character.id, revision: read.revision, readToken: read.readToken };
  assert.match((await run.call("write", "update_my_professions", { ...base, primary: ["enchanting", "tailoring"], secondary: ["cooking", "fishing"] })).text, /needs_answers/u);

  for (const fields of [
    { primary: ["alchemy", "mining", "tailoring"], secondary: [] },
    { primary: ["cooking"], secondary: [] },
    { primary: ["alchemy", "alchemy"], secondary: [] },
    { primary: ["jewelcrafting"], secondary: [] },
    { primary: ["alchemy"], secondary: ["mining"] },
    { primary: ["alchemy"], secondary: ["fishing", "fishing"] },
  ]) assert.match((await run.call("write", "update_my_professions", { ...base, status: "confirmed", flexible: false, ...fields })).text, /Invalid|invalid/u);
  assert.equal(run.stack.database.prepare("SELECT COUNT(*) AS n FROM profession_plans").get()?.["n"], 0);
});

test("profession tools preserve alt selection, reject inactive ownership and bind receipts to a run", async t => {
  const run = await openMessage(MEMBER);
  t.after(() => run.stack.close());
  const main = memberMain(run);
  run.stack.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Own', 'Alt', 'mage', 'frost', 'ranged', 0)").run(MEMBER);
  const alt = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.Finite }))(run.stack.database.prepare("SELECT id FROM characters WHERE member_id = ? AND is_main = 0 LIMIT 1").get(MEMBER)).id;
  const read = Schema.decodeUnknownSync(professionRead)(JSON.parse((await run.call("read", "my_professions", { characterId: alt })).text));
  const args = { characterId: alt, revision: read.revision, readToken: read.readToken, primary: ["tailoring"], secondary: [], status: "confirmed", flexible: false };
  const second = await openMessage(MEMBER, { shared: run.stack });
  assert.match((await second.call("write", "update_my_professions", args)).text, /Read this character/u);
  assert.equal(Schema.decodeUnknownSync(professionSaved)(JSON.parse((await run.call("write", "update_my_professions", args)).text)).outcome, "created");
  assert.equal(run.stack.database.prepare("SELECT character_id FROM profession_plans").get()?.["character_id"], alt);
  assert.equal(run.stack.database.prepare("SELECT is_main FROM characters WHERE id = ?").get(main)?.["is_main"], 1);
  run.stack.database.prepare("UPDATE characters SET archived_at = ? WHERE id = ?").run(run.stack.now, alt);
  assert.match((await run.call("read", "my_professions", { characterId: alt })).text, /not on your active/u);
  assert.match((await run.call("write", "update_my_professions", args)).text, /not on your active/u);
  run.stack.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(run.stack.now, MEMBER);
  assert.match((await run.call("read", "my_professions", { characterId: main })).text, /not on your active/u);
});

test("profession reads ask when there is no unique active main", async t => {
  const run = await openMessage(MEMBER);
  t.after(() => run.stack.close());
  run.stack.database.prepare("UPDATE characters SET is_main = 0 WHERE member_id = ?").run(MEMBER);
  assert.match((await run.call("read", "my_professions", {})).text, /choose_character/u);
});

test("profession updates keep unspecified slots, clear explicit lists and refuse a newer form revision", async t => {
  const run = await openMessage(MEMBER);
  t.after(() => run.stack.close());
  const characterId = memberMain(run);
  const actor = { member_id: MEMBER };
  assert.equal(await runTestEffect(run.stack.env.DB, Effect.flatMap(ProfessionStore, store => store.save(actor, { characterId, revision: 0, choices: { primary: ["enchanting", "tailoring"], secondary: ["cooking", "first_aid"], status: "confirmed", flexible: false }, now: run.stack.now }))), "created");
  const read = Schema.decodeUnknownSync(professionRead)(JSON.parse((await run.call("read", "my_professions", {})).text));
  const base = { characterId, revision: read.revision, readToken: read.readToken };
  const saved = Schema.decodeUnknownSync(professionSaved)(JSON.parse((await run.call("write", "update_my_professions", { ...base, secondary: [] })).text));
  assert.deepEqual(saved.plan, { primary: ["enchanting", "tailoring"], secondary: [], status: "confirmed", flexible: false, revision: 2 });
  const latest = Schema.decodeUnknownSync(professionRead)(JSON.parse((await run.call("read", "my_professions", {})).text));
  assert.equal(await runTestEffect(run.stack.env.DB, Effect.flatMap(ProfessionStore, store => store.save(actor, { characterId, revision: latest.revision, choices: { primary: ["mining"], secondary: ["fishing"], status: "tentative", flexible: true }, now: run.stack.now }))), "updated");
  assert.match((await run.call("write", "update_my_professions", { characterId, revision: latest.revision, readToken: latest.readToken, primary: ["alchemy"] })).text, /stale/u);
  assert.deepEqual((await runTestEffect(run.stack.env.DB, Effect.flatMap(ProfessionStore, store => store.view(actor, characterId))))?.plan?.primary, ["mining"]);
});

test("profession updates refuse ownership changes and departed members after a valid read", async t => {
  const run = await openMessage(MEMBER);
  t.after(() => run.stack.close());
  run.stack.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Transfer', 'Alt', 'mage', 'frost', 'ranged', 0)").run(MEMBER);
  const characterId = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.Finite }))(run.stack.database.prepare("SELECT id FROM characters WHERE first_name = 'Transfer'").get()).id;
  const read = Schema.decodeUnknownSync(professionRead)(JSON.parse((await run.call("read", "my_professions", { characterId })).text));
  const args = { characterId: read.character.id, revision: read.revision, readToken: read.readToken, primary: ["tailoring"], secondary: [], status: "confirmed", flexible: false };
  run.stack.database.prepare("UPDATE characters SET member_id = ?, is_main = 0 WHERE id = ?").run(OFFICER, read.character.id);
  assert.match((await run.call("write", "update_my_professions", args)).text, /not on your active/u);
  run.stack.database.prepare("UPDATE characters SET member_id = ?, is_main = 0 WHERE id = ?").run(MEMBER, read.character.id);
  run.stack.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(run.stack.now, MEMBER);
  assert.match((await run.call("write", "update_my_professions", args)).text, /not on your active/u);
  assert.equal(run.stack.database.prepare("SELECT COUNT(*) AS n FROM profession_plans").get()?.["n"], 0);
});

test("profession retries recover a lost transaction reply and keep committed audit evidence", async t => {
  const run = await openMessage(MEMBER);
  t.after(() => run.stack.close());
  const read = Schema.decodeUnknownSync(professionRead)(JSON.parse((await run.call("read", "my_professions", {})).text));
  const args = { characterId: read.character.id, revision: read.revision, readToken: read.readToken, primary: ["alchemy"], secondary: [], status: "confirmed", flexible: false };
  const db = run.stack.env.DB;
  const batch = db.batch?.bind(db);
  assert.ok(batch);
  let lost = false;
  db.batch = async statements => {
    const result = await batch(statements);

    if (!lost) {
      lost = true;
      throw new Error("Lost transaction reply");
    }

    return result;
  };

  const failed = await run.call("write", "update_my_professions", args, { callId: "lost-save" });
  assert.equal(failed.isError, true);
  const audit = run.stack.toolCalls(run.id).find(call => call.callId === "lost-save");
  assert.ok(audit);
  assert.equal(Schema.decodeUnknownSync(professionSaved)(JSON.parse(audit.result)).outcome, "created");
  const again = await run.call("write", "update_my_professions", args, { callId: "lost-save" });
  assert.equal(again.text, audit.result);
  assert.equal(again.isError, false);
  await runTestEffect(db, Effect.flatMap(ProfessionStore, store => store.save({ member_id: MEMBER }, { characterId: read.character.id, revision: 1, choices: { primary: ["mining"], secondary: [], status: "tentative", flexible: true }, now: run.stack.now })));
  assert.equal((await run.call("write", "update_my_professions", args, { callId: "lost-save" })).text, audit.result);
  assert.match((await run.call("write", "update_my_professions", { ...args, primary: ["tailoring"] }, { callId: "lost-save" })).text, /different arguments/u);
  assert.match((await run.call("write", "update_my_professions", args)).text, /stale/u);
  assert.deepEqual(run.stack.toolCalls(run.id).find(call => call.callId === "lost-save"), audit);
  assert.equal(run.stack.database.prepare("SELECT revision FROM profession_plans WHERE character_id = ?").get(read.character.id)?.["revision"], 2);
  assert.equal(run.stack.database.prepare("SELECT revision FROM profession_forum WHERE id = 1").get()?.["revision"], 3);
  const second = await openMessage(MEMBER, { shared: run.stack });
  assert.match((await second.call("write", "update_my_professions", args, { callId: "lost-save" })).text, /Read this character/u);
  const forged = await signRunToken(RUN_TOKEN_SECRET, { ...run.claims, requester: OFFICER });
  assert.equal((await run.call("write", "update_my_professions", args, { callId: "lost-save", token: forged })).status, 403);
  run.stack.database.prepare("UPDATE characters SET archived_at = ? WHERE id = ?").run(run.stack.now, read.character.id);
  assert.match((await run.call("write", "update_my_professions", args, { callId: "lost-save" })).text, /not on your active/u);
  assert.deepEqual(run.stack.toolCalls(run.id).find(call => call.callId === "lost-save"), audit);
});

for (const mode of ["same", "payload", "character"]) {
  const changed = mode !== "same";
  test(`concurrent profession retries: ${mode}`, async t => {
    const run = await openMessage(MEMBER);
    t.after(() => run.stack.close());
    const read = Schema.decodeUnknownSync(professionRead)(JSON.parse((await run.call("read", "my_professions", {})).text));
    const args = { characterId: read.character.id, revision: 0, readToken: read.readToken, primary: ["alchemy"], secondary: [], status: "confirmed", flexible: false };
    let secondArgs = { ...args, primary: changed ? ["mining"] : args.primary };

    if (mode === "character") {
      const alt = run.stack.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Retry', 'Alt', 'mage', 'frost', 'ranged', 0)").run(MEMBER).lastInsertRowid;
      const other = Schema.decodeUnknownSync(professionRead)(JSON.parse((await run.call("read", "my_professions", { characterId: Number(alt) })).text));
      secondArgs = { ...secondArgs, characterId: other.character.id, readToken: other.readToken };
    }

    const db = run.stack.env.DB;
    const batch = db.batch?.bind(db);
    assert.ok(batch);
    let arrived = 0;
    let release = () => {};

    const gate = new Promise<void>(resolve => { release = resolve; });
    db.batch = async statements => {
      arrived += 1;

      if (arrived === 2) release();
      await gate;

      return batch(statements);
    };

    const results = await Promise.all([
      run.call("write", "update_my_professions", args, { callId: "race-save" }),
      run.call("write", "update_my_professions", secondArgs, { callId: "race-save" }),
    ]);

    assert.equal(arrived, 2);
    const audit = run.stack.toolCalls(run.id).find(call => call.callId === "race-save");
    assert.ok(audit);
    assert.equal(Schema.decodeUnknownSync(professionSaved)(JSON.parse(audit.result)).outcome, "created");
    assert.equal(results.filter(result => result.text === audit.result).length, changed ? 1 : 2);

    if (changed) assert.equal(results.filter(result => /different arguments/u.test(result.text)).length, 1);
    assert.equal(run.stack.database.prepare("SELECT SUM(revision) AS revision FROM profession_plans").get()?.["revision"], 1);
    assert.equal(run.stack.database.prepare("SELECT revision FROM profession_forum WHERE id = 1").get()?.["revision"], 2);
    assert.equal(run.stack.database.prepare("SELECT COUNT(*) AS n FROM profession_tool_calls").get()?.["n"], 1);
    const savedCharacter = Schema.decodeUnknownSync(Schema.Struct({ characterId: Schema.Finite }))(JSON.parse(audit.arguments)).characterId;
    const latest = Schema.decodeUnknownSync(professionRead)(JSON.parse((await run.call("read", "my_professions", { characterId: savedCharacter })).text));
    assert.match((await run.call("write", "update_my_professions", { ...args, characterId: latest.character.id, revision: latest.revision, readToken: latest.readToken, primary: ["tailoring"] }, { callId: "race-save" })).text, /different arguments/u);
    assert.equal(run.stack.database.prepare("SELECT SUM(revision) AS revision FROM profession_plans").get()?.["revision"], 1);
  });
}

test("a failed profession plan read reports that no write ran", async t => {
  const run = await openMessage(MEMBER);
  t.after(() => run.stack.close());
  const read = Schema.decodeUnknownSync(professionRead)(JSON.parse((await run.call("read", "my_professions", {})).text));
  run.stack.database.exec("DROP TABLE profession_plans");
  const args = { characterId: read.character.id, revision: 0, readToken: read.readToken, primary: ["alchemy"], secondary: [], status: "confirmed", flexible: false };
  const result = await run.call("write", "update_my_professions", args);

  assert.equal(result.isError, true);
  assert.match(result.text, /No changes were made/u);
  assert.doesNotMatch(result.text, /profession_plans/u);
});

test("a failed craft search returns its safe read error", async t => {
  const run = await openMessage(MEMBER);
  t.after(() => run.stack.close());
  run.stack.database.exec("DROP TABLE addon_character_crafts");
  const result = await run.call("read", "guild_crafts", { query: "Runecloth Bag" });

  assert.equal(result.isError, true);
  assert.match(result.text, /Shared craft scans are unavailable/u);
});

test("a failed profession receipt insert rolls back the save and forum revision", async t => {
  const run = await openMessage(MEMBER);
  t.after(() => run.stack.close());
  const read = Schema.decodeUnknownSync(professionRead)(JSON.parse((await run.call("read", "my_professions", {})).text));
  const args = { characterId: read.character.id, revision: 0, readToken: read.readToken, primary: ["alchemy"], secondary: [], status: "confirmed", flexible: false };
  run.stack.database.exec("CREATE TRIGGER fail_receipt BEFORE INSERT ON profession_tool_calls BEGIN SELECT RAISE(ABORT, 'receipt unavailable'); END");
  assert.equal((await run.call("write", "update_my_professions", args, { callId: "rollback-save" })).isError, true);
  assert.equal(run.stack.database.prepare("SELECT COUNT(*) AS n FROM profession_plans").get()?.["n"], 0);
  assert.equal(run.stack.database.prepare("SELECT revision FROM profession_forum WHERE id = 1").get()?.["revision"], 1);
  run.stack.database.exec("DROP TRIGGER fail_receipt");
  assert.equal(Schema.decodeUnknownSync(professionSaved)(JSON.parse((await run.call("write", "update_my_professions", args, { callId: "rollback-save" })).text)).outcome, "created");
  assert.equal(JSON.parse(run.stack.toolCalls(run.id).find(call => call.callId === "rollback-save")?.result ?? "null").outcome, "created");
});

const specRows = Schema.Array(Schema.Struct({ id: Schema.Finite, first_name: Schema.String, class: Schema.String, spec: Schema.String, role: Schema.String, is_main: Schema.Finite, readToken: Schema.String }));

const specResult = Schema.Struct({ outcome: Schema.String, character: Schema.optional(Schema.Struct({ id: Schema.Finite, name: Schema.String, spec: Schema.String, role: Schema.String, isMain: Schema.Boolean })), previous: Schema.optional(Schema.Struct({ spec: Schema.String, role: Schema.String })) });

async function ownCharacters(run: Opened) {
  return Schema.decodeUnknownSync(specRows)(JSON.parse((await run.call("read", "my_characters", {})).text));
}

async function mainOf(run: Opened) {
  const main = (await ownCharacters(run)).find(row => row.is_main === 1);
  assert.ok(main);

  return main;
}

const stored = (run: Opened, id: number) => ({ ...run.stack.database.prepare("SELECT class, spec, role FROM characters WHERE id = ?").get(id) });

const logged = (run: Opened) => run.stack.database.prepare("SELECT key, line FROM bot_log_events WHERE key LIKE 'character:%' ORDER BY key").all().map(row => ({ key: String(row["key"]), line: String(row["line"]) }));

async function change(run: Opened, character: { id: number; readToken: string }, fields: Record<string, string>, callId?: string) {
  const result = await run.call("write", "set_my_character_spec", { characterId: character.id, readToken: character.readToken, ...fields }, callId === undefined ? {} : { callId });

  return { ...result, parsed: Option.getOrUndefined(Schema.decodeUnknownOption(specResult)(JSON.parse(result.text))) };
}

test("the character spec tool is a member write: the registry, the families and the arguments", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());
  const main = await mainOf(run);
  const args = { characterId: main.id, spec: "assassination", readToken: main.readToken };

  assert.equal((await run.call("write", "set_my_character_spec", args, { token: "" })).status, 401);
  assert.equal((await run.call("read", "set_my_character_spec", args)).status, 403, "the read family refuses a write tool");
  assert.equal((await run.call("write", "my_characters", {})).status, 403, "the write family refuses the read tool");

  for (const bad of [{ ...args, memberId: MEMBER }, { ...args, role: "dps" }, { ...args, characterId: 0 }, { characterId: main.id, spec: "assassination" }, { ...args, expectedSpec: "combat" }]) {
    assert.match((await run.call("write", "set_my_character_spec", bad)).text, /Invalid spec change/u);
  }

  assert.deepEqual(stored(run, main.id), { class: "rogue", spec: "combat", role: "melee" }, "nothing changed");
});

async function openSpecRun(t: TestContext, author: string) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-10T18:00:00Z") });
  const run = await openMessage(author);
  setEventLeaseClock(run.stack.database, () => Date.now());

  return run;
}

test("a spec change needs the signed read receipt of this caller, this run and this character", async t => {
  const run = await openSpecRun(t, OFFICER);
  const other = await openMessage(MEMBER);
  t.after(() => { run.stack.close(); other.stack.close(); });
  const main = await mainOf(run);
  const foreign = await mainOf(other);
  run.stack.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Brindlealt', 'Oakes', 'mage', 'fire', 'ranged', 0)").run(OFFICER);
  const alt = (await ownCharacters(run)).find(row => row.first_name === "Brindlealt");
  assert.ok(alt);
  const refused = /Read this character with my_characters in this run/u;

  assert.match((await run.call("write", "set_my_character_spec", { characterId: main.id, spec: "assassination", readToken: "invented" })).text, refused);
  assert.match((await run.call("write", "set_my_character_spec", { characterId: main.id, spec: "assassination", readToken: foreign.readToken })).text, refused, "the receipt of another caller and run");
  assert.match((await run.call("write", "set_my_character_spec", { characterId: alt.id, spec: "frost", readToken: main.readToken })).text, refused, "the receipt of another character");
  assert.match((await run.call("write", "set_my_character_spec", { characterId: main.id, spec: "assassination", readToken: `${main.readToken}x` })).text, refused, "a changed receipt");
  assert.deepEqual(stored(run, main.id), { class: "rogue", spec: "combat", role: "melee" });
  assert.deepEqual(stored(run, alt.id), { class: "mage", spec: "fire", role: "ranged" });
  assert.equal(run.stack.database.prepare("SELECT COUNT(*) AS n FROM character_spec_calls").get()?.["n"], 0);
  assert.equal((await change(run, main, { spec: "assassination" })).parsed?.outcome, "updated", "the real receipt works");
});

test("a member reads own character IDs and the specs of a named player, but no IDs of others", async t => {
  const run = await openMessage(MEMBER);
  t.after(() => run.stack.close());
  const main = await mainOf(run);
  assert.deepEqual({ first: main.first_name, spec: main.spec, role: main.role }, { first: "Garrick", spec: "destruction", role: "ranged" });
  const found = Schema.decodeUnknownSync(Schema.Array(looseStruct({ character: Schema.NullOr(Schema.String), class: Schema.NullOr(Schema.String), spec: Schema.NullOr(Schema.String), role: Schema.NullOr(Schema.String) })))(JSON.parse((await run.call("read", "find_member", { name: "Brindle" })).text));

  assert.deepEqual(found.map(row => ({ character: row.character, class: row.class, spec: row.spec, role: row.role })), [{ character: "Brindle Oakes", class: "rogue", spec: "combat", role: "melee" }]);
  assert.equal(found.some(row => "id" in row || "readToken" in row), false);
});

test("a member sets the spec of an own character; the role follows and nothing is logged", async t => {
  const run = await openSpecRun(t, MEMBER);
  t.after(() => run.stack.close());
  const main = await mainOf(run);
  const first = await change(run, main, { spec: "Affliction" }, "spec-1");

  assert.equal(first.parsed?.outcome, "updated");
  assert.deepEqual(first.parsed?.previous, { spec: "destruction", role: "ranged" });
  assert.deepEqual(first.parsed?.character, { id: main.id, name: "Garrick Lowe", spec: "affliction", role: "ranged", isMain: true });
  assert.deepEqual(stored(run, main.id), { class: "warlock", spec: "affliction", role: "ranged" });
  assert.equal((await change(run, main, { spec: "demonology" })).parsed?.outcome, "stale", "a read that is older than the saved spec");
  assert.equal(stored(run, main.id)["spec"], "affliction");
  assert.equal((await change(run, await mainOf(run), { spec: "affliction" })).parsed?.outcome, "unchanged", "another call for the same values");
  assert.deepEqual(logged(run), []);
  assert.ok(run.stack.toolCalls(run.id).some(call => call.tool === "set_my_character_spec"), "the call is in the trace");
  assert.equal(run.stack.sim.guildWrites().length, 0, "no Discord write");
});

test("a saved call returns its saved result after the spec changed back, and a changed call with the same ID is refused", async t => {
  const run = await openSpecRun(t, MEMBER);
  t.after(() => run.stack.close());
  const read = await mainOf(run);
  const first = await change(run, read, { spec: "affliction" }, "call-a");
  assert.equal(first.parsed?.outcome, "updated");
  assert.equal((await change(run, await mainOf(run), { spec: "destruction" }, "call-b")).parsed?.outcome, "updated");

  const reordered = await run.call("write", "set_my_character_spec", { spec: "affliction", characterId: read.id, readToken: read.readToken }, { callId: "call-a" });
  assert.match(reordered.text, /different arguments/u);

  const replay = await run.call("write", "set_my_character_spec", { characterId: read.id, readToken: read.readToken, spec: "Affliction" }, { callId: "call-a" });
  assert.equal(replay.status, 200);
  assert.equal(replay.text === first.text, false, "Affliction versus affliction: these are other arguments");
  assert.match(replay.text, /different arguments/u);
  const same = await run.call("write", "set_my_character_spec", { characterId: read.id, readToken: read.readToken, spec: "affliction" }, { callId: "call-a" });
  assert.equal(same.text, first.text, "the same call: the saved result");
  assert.equal(stored(run, read.id)["spec"], "destruction", "not applied again");
  assert.match((await run.call("write", "set_my_character_spec", { characterId: read.id, readToken: read.readToken, spec: "demonology" }, { callId: "call-a" })).text, /different arguments/u);
  assert.equal(run.stack.database.prepare("SELECT COUNT(*) AS n FROM character_spec_calls").get()?.["n"], 2);

  const second = await openMessage(MEMBER, { shared: run.stack });
  assert.equal((await change(second, await mainOf(second), { spec: "affliction" }, "call-a")).parsed?.outcome, "updated");
});

test("a spec change and its receipt save together, and a failed receipt rolls the change back", async t => {
  const run = await openSpecRun(t, MEMBER);
  t.after(() => run.stack.close());
  const main = await mainOf(run);
  run.stack.database.exec("CREATE TRIGGER fail_receipt BEFORE INSERT ON character_spec_calls BEGIN SELECT RAISE(ABORT, 'receipt unavailable'); END");

  const failed = await run.call("write", "set_my_character_spec", { characterId: main.id, readToken: main.readToken, spec: "affliction" }, { callId: "lost-receipt" });
  assert.equal(failed.isError, true);
  assert.deepEqual(stored(run, main.id), { class: "warlock", spec: "destruction", role: "ranged" }, "no change without its receipt");
  assert.equal(run.stack.database.prepare("SELECT COUNT(*) AS n FROM character_spec_calls").get()?.["n"], 0);

  run.stack.database.exec("DROP TRIGGER fail_receipt");
  const again = await change(run, main, { spec: "affliction" }, "lost-receipt");
  assert.equal(again.parsed?.outcome, "updated");
  assert.equal(run.stack.database.prepare("SELECT COUNT(*) AS n FROM character_spec_calls").get()?.["n"], 1);
});

test("a spec of another class changes nothing, and a feral druid needs an explicit role", async t => {
  const run = await openMessage(MEMBER);
  t.after(() => run.stack.close());
  run.stack.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Garrickalt', 'Lowe', 'druid', 'restoration', 'healer', 0)").run(MEMBER);
  const alt = async () => (await ownCharacters(run)).find(row => row.first_name === "Garrickalt") ?? assert.fail("The alt is missing.");

  const outcome = async (fields: Record<string, string>, callId?: string) => (await change(run, await alt(), fields, callId)).parsed?.outcome;
  const id = (await alt()).id;

  assert.equal(await outcome({ spec: "fury" }), "invalid_spec");
  assert.equal(await outcome({ spec: "feral" }), "needs_role");
  assert.equal(await outcome({ spec: "feral", role: "healer" }), "invalid_role");
  assert.equal(await outcome({ spec: "balance", role: "melee" }), "invalid_role");
  assert.deepEqual(stored(run, id), { class: "druid", spec: "restoration", role: "healer" });
  assert.equal(await outcome({ spec: "feral", role: "tank" }, "feral-1"), "updated");
  assert.deepEqual(stored(run, id), { class: "druid", spec: "feral", role: "tank" });
  assert.equal(run.stack.database.prepare("SELECT is_main FROM characters WHERE id = ?").get(id)?.["is_main"], 0, "main status is not touched");

  assert.equal(await outcome({ spec: "feral", role: "melee" }, "feral-2"), "updated");
  assert.deepEqual(stored(run, id), { class: "druid", spec: "feral", role: "melee" });
});

test("an officer changes only own characters, and the Worker checks the member in D1 on each call", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());
  const mine = await mainOf(run);
  const other = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.Finite }))(run.stack.database.prepare("SELECT id FROM characters WHERE member_id = ?").get(MEMBER)).id;
  const before = stored(run, other);

  const refused = await run.call("write", "set_my_character_spec", { characterId: other, spec: "affliction", readToken: mine.readToken });
  assert.match(refused.text, /Read this character/u);
  assert.deepEqual(stored(run, other), before);
  const archived = Number(run.stack.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main, archived_at) VALUES (?, 'Oldbrindle', 'Oakes', 'mage', 'fire', 'ranged', 0, '2026-10-01')").run(OFFICER).lastInsertRowid);
  const archivedRead = await characterReadToken("synthetic-form-secret", OFFICER, run.id, { id: archived, isMain: false, firstName: "Oldbrindle", lastName: "Oakes", className: "mage", spec: "fire", role: "ranged" });
  assert.equal((await change(run, { id: archived, readToken: archivedRead }, { spec: "frost" })).parsed?.outcome, "unknown_character", "an archived character, even with a valid receipt");
  assert.equal(stored(run, archived)["spec"], "fire");

  run.stack.database.prepare("UPDATE members SET left_at = '2026-10-28T00:00:00.000Z' WHERE id = ?").run(OFFICER);
  const left = await change(run, mine, { spec: "assassination" });
  assert.equal(left.parsed?.outcome, "not_member");
  assert.equal(stored(run, mine.id)["spec"], "combat");
});

test("spec receipts older than 30 days are pruned and newer ones stay", async t => {
  const run = await openSpecRun(t, MEMBER);
  t.after(() => run.stack.close());
  const main = await mainOf(run);
  assert.equal((await change(run, main, { spec: "affliction" }, "recent")).parsed?.outcome, "updated");

  run.stack.database.prepare("INSERT INTO character_spec_calls (request_id, call_id, requester_id, arguments, result, write_token, created_at) VALUES ('old-run', 'old', ?, '{}', '{}', 'token', '2026-08-01T00:00:00.000Z')").run(MEMBER);
  await runTestEffect(run.stack.env.DB, pruneBotHistory(new Date().toISOString()));

  assert.deepEqual(run.stack.database.prepare("SELECT call_id FROM character_spec_calls").all().map(row => row["call_id"]), ["recent"]);
});

test("a rename of the character after the read makes the receipt stale and changes nothing", async t => {
  const run = await openSpecRun(t, MEMBER);
  t.after(() => run.stack.close());
  const main = await mainOf(run);
  run.stack.database.prepare("UPDATE characters SET first_name = 'Renamed' WHERE id = ?").run(main.id);

  assert.equal((await change(run, main, { spec: "affliction" }, "rename-1")).parsed?.outcome, "stale");
  assert.equal(stored(run, main.id)["spec"], "destruction");
  assert.equal(run.stack.database.prepare("SELECT COUNT(*) AS n FROM character_spec_calls").get()?.["n"], 0);
  assert.deepEqual(logged(run), []);
  assert.equal((await change(run, await mainOf(run), { spec: "affliction" }, "rename-2")).parsed?.outcome, "updated", "a fresh read works");
});

test("officers read the current and upcoming time-off notices, and members cannot", async t => {
  const officer = await openMessage(OFFICER);
  const member = await openMessage(MEMBER);
  t.after(() => { officer.stack.close(); member.stack.close(); });
  const { database, now } = officer.stack;
  const today = Temporal.Instant.from(now).toZonedDateTimeISO("America/Chicago").toPlainDate();
  const day = (offset: number) => today.add({ days: offset }).toString();
  const add = database.prepare("INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at) VALUES (?, ?, ?, ?, ?)");
  add.run(MEMBER, day(-10), day(-5), "work", now);
  add.run(MEMBER, day(3), day(6), "travel", now);
  add.run(OFFICER, day(-1), day(1), null, now);

  database.prepare("UPDATE members SET display_name = 'Old Alias' WHERE id = ?").run(MEMBER);
  database.prepare("UPDATE characters SET first_name = 'Cedar', last_name = 'Pine' WHERE member_id = ? AND is_main = 1").run(MEMBER);
  const matches = JSON.parse((await officer.call("read", "find_member", { name: "Old Alias" })).text);
  assert.ok(matches.some((row: { name: string }) => row.name === "Cedar Pine"));
  const all = JSON.parse((await officer.call("read", "guild_time_off", {})).text);
  assert.equal(all.notices[1].member, "Cedar Pine");
  assert.equal(all.today, day(0));
  assert.equal(all.count, 2, "a notice that ended is not listed");
  assert.deepEqual(all.notices.map((notice: { from: string; reason: string; mention: string }) => [notice.from, notice.reason, notice.mention]),
    [[day(-1), "other", `<@${OFFICER}>`], [day(3), "travel", `<@${MEMBER}>`]]);

  const one = JSON.parse((await officer.call("read", "guild_time_off", { from: day(4), to: day(4) })).text);
  assert.equal(one.count, 1);
  assert.match((await officer.call("read", "guild_time_off", { from: day(4), to: day(2) })).text, /before the from date/u);
  assert.match((await officer.call("read", "guild_time_off", { memberId: MEMBER })).text, /YYYY-MM-DD/u);
  assert.equal((await member.call("read", "guild_time_off", {})).status, 403);
  assert.deepEqual(AGENT_TOOLS.guild_time_off, { access: "read", who: "officer", where: "officers", private: true });
  assert.equal(officer.stack.sim.guildWrites().length, 0);
});

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const SYNTHETIC_XLSX = await zip({
  "xl/workbook.xml": `<?xml version="1.0"?><workbook xmlns:r="x"><sheets><sheet name="Loot &amp; Gold" sheetId="1" r:id="rId1"/><sheet name="Attendance" sheetId="2" r:id="rId2"/></sheets></workbook>`,
  "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Type="t" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="t" Target="worksheets/sheet2.xml"/></Relationships>`,
  "xl/worksheets/sheet1.xml": `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Item</t></is></c><c r="B1"><v>120</v></c></row></sheetData></worksheet>`,
  "xl/worksheets/sheet2.xml": `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Tank</t></is></c><c r="B1"><v>9</v></c></row></sheetData></worksheet>`,
}, 0);

interface RunAttachment {
  readonly url: string;
  readonly filename: string;
  readonly content_type: string;
  readonly size?: number;
}

for (const author of [MEMBER, OFFICER]) {
  const title = author === MEMBER
    ? "a reply to the caller's own attachment permits a public search"
    : "another member's attachment stays out of public search before a slot is taken";

  test(title, async t => {
    const attachment = (name: string) => ({ url: `https://cdn.discordapp.com/attachments/1/2/${name}.txt`, filename: `${name}.txt`, content_type: "text/plain", size: 100 });
    const run = await openMessage(MEMBER, { dm: false, text: "compare these", attachments: [attachment("mine")] });
    t.after(() => run.stack.close());
    run.stack.queryAnswers.set("dragons", "Synthetic result.");
    const target = run.stack.sim.say(run.claims.channel, author, "notes", { attachments: [attachment("violetfolder")] });
    run.stack.database.prepare("UPDATE bot_requests SET reference_id = ? WHERE message_id = ?").run(target, run.id);

    const transport: typeof fetch = async (input, init) => {
      const url = new URL(new Request(input, init).url);

      if (url.hostname === "cdn.discordapp.com") return new Response(url.pathname.endsWith("mine.txt") ? "ambercloud" : "violetcastle copperlantern silverbridge marblegarden");

      return run.stack.transport(input, init);
    };

    const file = (handle: string) => run.call("read", "read_source", { handle }, { transport });
    const search = (query: string) => run.call("read", "web_search", { scope: "general", query });

    assert.match((await file("file1")).text, /ambercloud/u);
    assert.match((await file("file2")).text, /violetcastle/u);

    if (author === MEMBER) {
      assert.match((await search("violetcastle violetfolder dragons")).text, /Synthetic result/u);
      assert.equal(run.stack.searches.length, 1);

      return;
    }

    assert.match((await search("dragons violetcastle copperlantern silverbridge marblegarden")).text, /private guild data/u);
    assert.equal(run.stack.searches.length, 0);
    assert.equal(run.stack.database.prepare("SELECT COUNT(*) AS n FROM agent_run_words WHERE request_id = ? AND kind = 'search'").get(run.id)?.["n"], 0);
    assert.doesNotMatch((await search("ambercloud dragons")).text, /private guild data/u);
    assert.equal(run.stack.searches.length, 1);
  });
}

test("wrong-tool and missing-handle calls do not consume file, link, or image slots over HTTP", async t => {
  const cdn = "https://cdn.discordapp.com/attachments/1/2";

  const run = await openMessage(MEMBER, {
    text: "check https://example.com/guide",
    attachments: [
      { url: `${cdn}/one.txt`, filename: "one.txt", content_type: "text/plain" },
      { url: `${cdn}/two.txt`, filename: "two.txt", content_type: "text/plain" },
      { url: `${cdn}/three.txt`, filename: "three.txt", content_type: "text/plain" },
      { url: `${cdn}/a.png`, filename: "a.png", content_type: "image/png" },
      { url: `${cdn}/b.png`, filename: "b.png", content_type: "image/png" },
    ],
  });

  t.after(() => run.stack.close());
  run.stack.sim.pages.set("https://example.com/guide", "Guide body.");

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(new Request(input, init).url);

    if (url.hostname === "cdn.discordapp.com") {
      if (url.pathname.endsWith(".png")) return new Response(PNG_BYTES, { headers: { "content-type": "image/png" } });

      return new Response(`body:${url.pathname.split("/").at(-1)}`, { headers: { "content-type": "text/plain" } });
    }

    return run.stack.transport(input, init);
  };

  assert.equal((await run.call("read", "read_source", { handle: "file1", offset: 1 }, { callId: "wrong-1", transport })).isError, true);
  assert.equal(Schema.decodeUnknownSync(looseStruct({ text: Schema.String }))(JSON.parse((await run.call("read", "read_source", { handle: "file1" }, { callId: "file-1", transport })).text)).text, "body:one.txt");

  assert.equal((await run.call("read", "read_source", { handle: "image1" }, { callId: "wrong-2", transport })).isError, true);
  assert.doesNotMatch((await run.call("read", "look_at_image", { handle: "image1" }, { callId: "img-1", transport })).text, /no image/u);

  assert.match((await run.call("read", "look_at_image", { handle: "file2" }, { callId: "wrong-3", transport })).text, /no image with that handle/u);
  assert.equal(Schema.decodeUnknownSync(looseStruct({ text: Schema.String }))(JSON.parse((await run.call("read", "read_source", { handle: "file2" }, { callId: "file-2", transport })).text)).text, "body:two.txt");

  assert.equal((await run.call("read", "earlier_images", { handle: "image2" }, { callId: "wrong-4", transport })).isError, true);
  assert.doesNotMatch((await run.call("read", "look_at_image", { handle: "image2" }, { callId: "img-2", transport })).text, /no image/u);

  assert.equal((await run.call("read", "read_source", { handle: "file3", extra: 1 }, { callId: "wrong-5", transport })).isError, true);
  assert.equal(Schema.decodeUnknownSync(looseStruct({ text: Schema.String }))(JSON.parse((await run.call("read", "read_source", { handle: "file3" }, { callId: "file-3", transport })).text)).text, "body:three.txt");

  assert.equal((await run.call("read", "read_source", { handle: "link1", sheet: "Totals" }, { callId: "wrong-6", transport })).isError, true);

  assert.match((await run.call("read", "read_source", { handle: "link9" }, { callId: "miss-1", transport })).text, /no link with that handle/u);
  assert.match((await run.call("read", "read_source", { handle: "link9", tab: "Calculator" }, { callId: "miss-2", transport })).text, /no link with that handle/u);

  for (let offset = 0; offset < 5; offset += 1) {
    assert.match((await run.call("read", "read_source", { handle: "link1", offset }, { callId: `page-${offset}`, transport })).text, /"outside"/u);
  }
});

test("a multi-tab Google Sheet lists its tabs and then reads each chosen tab over separate HTTP calls", async t => {
  const google = fakeGoogle();
  const run = await openMessage(MEMBER, { text: `https://docs.google.com/spreadsheets/d/${RESTO_ID}/edit` });
  t.after(() => run.stack.close());

  const transport: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const { hostname } = new URL(request.url);

    return hostname === "docs.google.com" || hostname.endsWith(".googleusercontent.com") ? google.transport(request.url, init) : run.stack.transport(input, init);
  };

  const read = async (tab?: string) => (await run.call("read", "read_source", tab === undefined ? { handle: "link1" } : { handle: "link1", tab }, { callId: `sheet-${tab}`, transport })).text;

  assert.match(await read(), /"choose"/u);
  assert.match(await read("BiS"), /No visible tab/u);

  for (const tab of ["Calculator", "Math"]) assert.match(await read(tab), new RegExp(`"tab":"${tab}"`, "u"));
});

test("a multi-sheet workbook reads each sheet by name or number over separate HTTP calls", async t => {
  const run = await openMessage(MEMBER, {
    attachments: [{ url: "https://cdn.discordapp.com/attachments/1/2/raid.xlsx", filename: "raid.xlsx", content_type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", size: SYNTHETIC_XLSX.length }],
  });

  t.after(() => run.stack.close());
  const transport: typeof fetch = async (input, init) => new URL(new Request(input, init).url).hostname === "cdn.discordapp.com" ? new Response(SYNTHETIC_XLSX) : run.stack.transport(input, init);

  assert.equal((await run.call("read", "read_source", { handle: "file1", offset: 1 }, { callId: "wrong", transport })).isError, true);

  for (const [sheet, expected] of [[undefined, "Item,120"], ["1", "Item,120"], ["Attendance", "Tank,9"], ["02", "Tank,9"]] as const) {
    const reply = await run.call("read", "read_source", sheet === undefined ? { handle: "file1" } : { handle: "file1", sheet }, { callId: `book-${sheet}`, transport });

    assert.ok(reply.text.includes(expected), String(sheet));
  }
});

const channelReply = looseStruct({
  messages: Schema.optional(Schema.Array(looseStruct({ id: Schema.String, content: Schema.String }))),
  limited: Schema.optional(Schema.Boolean),
  error: Schema.optional(Schema.String),
});

test("channel reads share the three-call limit across reads and searches, replay duplicate call IDs, and isolate runs over HTTP", async t => {
  const channel = fixtureId("channel.general");
  const stack = quietStack();
  t.after(() => stack.close());
  stack.sim.say(channel, OFFICER, "alpha note");
  stack.sim.say(channel, OFFICER, "beta note");
  stack.sim.say(channel, OFFICER, "gamma note");
  stack.sim.say(channel, OFFICER, "delta note");
  const run = await openMessage(MEMBER, { shared: stack, channel, dm: false, text: "check history" });

  let messageFetches = 0;

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(new Request(input, init).url);

    if (url.pathname.endsWith("/messages/search") || url.pathname.endsWith(`/channels/${channel}/messages`)) messageFetches += 1;

    return stack.transport(input, init);
  };

  const first = Schema.decodeUnknownSync(channelReply)(JSON.parse((await run.call("read", "read_channel_context", { query: "alpha" }, { callId: "ch-1", transport })).text));
  assert.deepEqual(first.messages?.map(item => item.content), ["alpha note"]);
  const afterFirst = messageFetches;

  const replay = Schema.decodeUnknownSync(channelReply)(JSON.parse((await run.call("read", "read_channel_context", { query: "alpha" }, { callId: "ch-1", transport })).text));
  assert.deepEqual(replay, first);
  assert.equal(messageFetches, afterFirst, "replaying the same call ID makes no extra Discord fetch");

  const mismatch = Schema.decodeUnknownSync(channelReply)(JSON.parse((await run.call("read", "read_channel_context", {}, { callId: "ch-1", transport })).text));
  assert.match(mismatch.error ?? "", /different channel read/u);
  assert.equal(messageFetches, afterFirst);

  const second = Schema.decodeUnknownSync(channelReply)(JSON.parse((await run.call("read", "read_channel_context", { query: "beta" }, { callId: "ch-2", transport })).text));
  assert.deepEqual(second.messages?.map(item => item.content), ["beta note"]);

  const third = Schema.decodeUnknownSync(channelReply)(JSON.parse((await run.call("read", "read_channel_context", {}, { callId: "ch-3", transport })).text));
  const thirdContents = (third.messages ?? []).map(item => item.content).sort();
  assert.deepEqual(thirdContents, ["delta note", "gamma note"], "already-seen IDs from earlier HTTP searches are skipped");

  const beforeFourth = messageFetches;
  const fourth = Schema.decodeUnknownSync(channelReply)(JSON.parse((await run.call("read", "read_channel_context", { query: "gamma" }, { callId: "ch-4", transport })).text));
  assert.match(fourth.error ?? "", /channel read limit/u);
  assert.equal(messageFetches, beforeFourth, "the fourth read stops before fetching Discord");

  assert.deepEqual(Schema.decodeUnknownSync(channelReply)(JSON.parse((await run.call("read", "read_channel_context", { query: "alpha" }, { callId: "ch-1", transport })).text)), first, "replaying an earlier call ID still returns its saved result after the limit is reached");

  const nextRun = await openMessage(MEMBER, { shared: stack, channel, dm: false, text: "check again" });
  const fresh = Schema.decodeUnknownSync(channelReply)(JSON.parse((await nextRun.call("read", "read_channel_context", { query: "alpha" }, { callId: "ch-1", transport })).text));
  assert.deepEqual(fresh.messages?.map(item => item.content), ["alpha note"]);
});

test("the six-message search limit applies to each query in a run", async t => {
  const channel = fixtureId("channel.general");
  const stack = quietStack();
  t.after(() => stack.close());

  for (const word of ["alpha", "beta"]) {
    for (let i = 0; i < 8; i++) stack.sim.say(channel, OFFICER, `${word} ${i}`);
  }

  const run = await openMessage(MEMBER, { shared: stack, channel, dm: false, text: "check history" });

  for (const query of ["alpha", "beta"]) {
    const reply = await run.call("read", "read_channel_context", { query }, { callId: query });
    const { messages } = Schema.decodeUnknownSync(channelReply)(JSON.parse(reply.text));
    assert.equal(messages?.length, 6, query);
  }
});

test("channel reads enforce the 6,000-byte budget across separate HTTP calls", async t => {
  const channel = fixtureId("channel.general");
  const stack = quietStack();
  t.after(() => stack.close());
  const pad = "\u4e2d".repeat(790);
  stack.sim.say(channel, OFFICER, `tok1 ${pad}`);
  stack.sim.say(channel, OFFICER, `tok2 ${pad}`);
  stack.sim.say(channel, OFFICER, `tok3 ${pad}`);
  const run = await openMessage(MEMBER, { shared: stack, channel, dm: false, text: "big messages" });

  const one = Schema.decodeUnknownSync(channelReply)(JSON.parse((await run.call("read", "read_channel_context", { query: "tok1" }, { callId: "b-1" })).text));
  const two = Schema.decodeUnknownSync(channelReply)(JSON.parse((await run.call("read", "read_channel_context", { query: "tok2" }, { callId: "b-2" })).text));
  const three = Schema.decodeUnknownSync(channelReply)(JSON.parse((await run.call("read", "read_channel_context", { query: "tok3" }, { callId: "b-3" })).text));
  assert.equal(one.messages?.length, 1);
  assert.equal(two.messages?.length, 1);
  assert.equal(three.messages?.length, 0, "the shared 6,000-byte budget stops the third oversized message");

  const encoder = new TextEncoder();
  const totalBytes = [...(one.messages ?? []), ...(two.messages ?? []), ...(three.messages ?? [])].reduce((sum, entry) => sum + encoder.encode(JSON.stringify(entry)).length, 0);
  assert.ok(totalBytes <= 6_000, `expected <= 6000 bytes, got ${totalBytes}`);
});

test("concurrent channel read HTTP calls honor the three-call limit, duplicate call IDs, seen IDs, and byte budget", async t => {
  const channel = fixtureId("channel.general");
  const stack = quietStack();
  t.after(() => stack.close());
  const pad = "\u4e2d".repeat(790);
  stack.sim.say(channel, OFFICER, `shared ${pad}`);
  stack.sim.say(channel, OFFICER, `second ${pad}`);
  stack.sim.say(channel, OFFICER, `third ${pad}`);
  const run = await openMessage(MEMBER, { shared: stack, channel, dm: false, text: "race" });

  const releases: (() => void)[] = [];
  let releaseAll = false;

  const gated: typeof fetch = async (input, init) => {
    const url = new URL(new Request(input, init).url);

    if (!releaseAll && url.pathname.endsWith(`/channels/${channel}/messages`)) {
      await new Promise<void>(resolve => { releases.push(resolve); });
    }

    return stack.transport(input, init);
  };

  const pending = [1, 2, 3, 4, 5].map(index => run.call("read", "read_channel_context", {}, { callId: `race-${index}`, transport: gated }));

  while (releases.length < 3) await new Promise(resolve => setTimeout(resolve, 5));
  await new Promise(resolve => setTimeout(resolve, 20));
  releaseAll = true;

  for (const done of releases) done();
  const replies = (await Promise.all(pending)).map(item => Schema.decodeUnknownSync(channelReply)(JSON.parse(item.text)));
  const succeeded = replies.filter(item => item.limited === true);
  const limited = replies.filter(item => /channel read limit/u.test(item.error ?? ""));
  assert.equal(succeeded.length, 3, JSON.stringify(replies));
  assert.equal(limited.length, 2, JSON.stringify(replies));

  const seen = new Set<string>();
  const encoder = new TextEncoder();
  let totalBytes = 0;

  for (const reply of succeeded) {
    for (const entry of reply.messages ?? []) {
      assert.equal(seen.has(entry.id), false, `duplicate message ${entry.id}`);
      seen.add(entry.id);
      totalBytes += encoder.encode(JSON.stringify(entry)).length;
    }
  }

  assert.equal(seen.size, 2, "only two ~2,625-byte messages fit in 6,000 bytes");
  assert.ok(totalBytes <= 6_000, `expected <= 6000 bytes, got ${totalBytes}`);

  const dupStack = quietStack();
  t.after(() => dupStack.close());
  dupStack.sim.say(channel, OFFICER, `shared ${pad}`);
  dupStack.sim.say(channel, OFFICER, `second ${pad}`);
  dupStack.sim.say(channel, OFFICER, `third ${pad}`);
  const dupRun = await openMessage(MEMBER, { shared: dupStack, channel, dm: false, text: "dup race" });
  let dupFetches = 0;
  let dupReleased = false;
  const dupReleases: (() => void)[] = [];

  const dupTransport: typeof fetch = async (input, init) => {
    const url = new URL(new Request(input, init).url);

    if (url.pathname.endsWith(`/channels/${channel}/messages`)) {
      dupFetches += 1;

      if (!dupReleased) await new Promise<void>(resolve => { dupReleases.push(resolve); });
    }

    return dupStack.transport(input, init);
  };

  const dupPending = [1, 2].map(() => dupRun.call("read", "read_channel_context", {}, { callId: "same-ch", transport: dupTransport }));

  while (dupFetches === 0) await new Promise(resolve => setTimeout(resolve, 5));
  await new Promise(resolve => setTimeout(resolve, 30));
  dupReleased = true;

  for (const done of dupReleases) done();
  const [dupA, dupB] = (await Promise.all(dupPending)).map(item => Schema.decodeUnknownSync(channelReply)(JSON.parse(item.text)));
  assert.equal(dupFetches, 1, "concurrent duplicate call ID fetches Discord once");
  assert.deepEqual(dupA, dupB);
  assert.equal(dupA?.messages?.length, 2);
  assert.equal(Schema.decodeUnknownSync(channelReply)(JSON.parse((await dupRun.call("read", "read_channel_context", {}, { callId: "after-2" })).text)).limited, true);
  assert.equal(Schema.decodeUnknownSync(channelReply)(JSON.parse((await dupRun.call("read", "read_channel_context", {}, { callId: "after-3" })).text)).limited, true);
  assert.match(Schema.decodeUnknownSync(channelReply)(JSON.parse((await dupRun.call("read", "read_channel_context", {}, { callId: "after-4" })).text)).error ?? "", /channel read limit/u);
});

test("a write that loses its delivery receipt never asks the model to repeat the change", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());
  run.stack.database.exec("CREATE TRIGGER lost_delivery BEFORE UPDATE OF dm_sent ON addon_link_codes BEGIN SELECT RAISE(ABORT, 'synthetic interruption'); END");
  let messages = 0;

  const transport: typeof fetch = async (input, init) => {
    const url = new Request(input, init).url;

    if (url.endsWith("/users/@me/channels")) return Response.json({ id: "600000000000000042" });

    if (url.endsWith("/channels/600000000000000042/messages")) {
      messages++;

      return Response.json({ id: "700000000000000001" });
    }

    return run.stack.transport(input, init);
  };

  const link = () => run.call("write", "manage_loot_addon", { action: "link" }, { callId: "link-retry", transport });
  const first = await link();
  assert.equal(messages, 1);
  assert.equal(first.isError, true);
  assert.match(first.text, /could not confirm the change/u);
  assert.doesNotMatch(first.text, /Call it once more/u);
  assert.match((await link()).text, /Check your direct messages/u);
  assert.equal(messages, 1);
});

test("pre-execution refusals use the tool answer format", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());
  const token = await signRunToken(RUN_TOKEN_SECRET, run.claims);

  for (const status of [400, 401, 404, 405]) {
    const request = new Request(`https://tools.test/agent-tools/write/${status === 404 ? "invalid-route" : "manage_loot_addon"}`, {
      method: status === 405 ? "GET" : "POST",
      headers: { authorization: status === 401 ? "" : `Bearer ${token}` },
      body: status === 405 ? null : JSON.stringify({ callId: "invalid", arguments: "x".repeat(32_001) }),
    });

    const response = await runPrepared(run.stack.env, prepareAgentTool(request, run.stack.env, withDiscordGlobalLimit(run.stack.transport, createDiscordGlobalLimit()), new Date().toISOString()));

    assert.equal(response.status, status);

    if (status === 405) assert.equal(response.headers.get("allow"), "POST");
    const answer = decodeToolApiAnswer(await response.json());

    assert.equal(answer.isError, true);
    assert.ok(Option.isSome(Schema.decodeUnknownOption(Schema.Struct({ error: Schema.String.check(Schema.isMinLength(1)) }))(JSON.parse(answer.text))));
  }
});

for (const fault of [403, 408, 429, 502, "lost", "closed"] as const) {
  test(`addon link delivery distinguishes refusal from uncertainty and lease loss (${fault})`, async t => {
    const run = await openMessage(OFFICER);
    t.after(() => run.stack.close());
    let sends = 0;

    const transport: typeof fetch = async (input, init) => {
      const url = new Request(input, init).url;

      if (url.endsWith("/users/@me/channels")) {
        if (fault === "closed") run.stack.database.prepare("UPDATE bot_runs SET lease_until = ? WHERE run_id = ?").run("2000-01-01T00:00:00Z", run.id);

        return Response.json({ id: "600000000000000042" });
      }

      if (url.endsWith("/channels/600000000000000042/messages")) {
        sends++;

        if (fault === "closed" || fault === "lost") throw new TypeError("synthetic interruption");

        return Response.json({ retry_after: 120 }, { status: fault });
      }

      return run.stack.transport(input, init);
    };

    const link = () => run.call("write", "manage_loot_addon", { action: "link" }, { callId: "link", transport });
    const result = await link();

    assert.equal(result.status, fault === "closed" ? 409 : 200);
    assert.equal(run.stack.database.prepare("SELECT dm_sent FROM addon_link_codes").get()?.["dm_sent"], fault === 403 ? 0 : null);

    if (fault !== "closed") {
      assert.match(result.text, fault === 403 ? /Open your DMs/u : /could not confirm delivery/u);
      assert.deepEqual(await link(), result);
    }

    assert.equal(sends, fault === "closed" ? 0 : 1);
  });
}

test("a rate limit on a poll without a change journal does not repeat the write", async t => {
  const run = await openMessage(OFFICER, { dm: false });
  t.after(() => run.stack.close());
  let posts = 0;

  const transport = limitedWhen(run.stack, (method, path) => {
    if (method !== "POST" || !path.endsWith("/messages")) return false;
    posts++;

    return true;
  });

  const answer = await run.call("write", "create_poll", { question: "Which day?", answers: ["Friday", "Saturday"] }, { transport });

  assert.equal(posts, 1);
  assert.equal(answer.isError, true);
  assert.match(answer.text, /no change journal/u);
  assert.match(answer.text, /Do not repeat the change/u);
  assert.match(answer.text, /A script cannot wait.*only read the current state.*could not check the result yet/u);
  assert.doesNotMatch(answer.text, /\bWait\b/u);
});

test("a work order lookup failure tells the caller that no order started", async t => {
  const run = await openMessage(MEMBER);
  t.after(() => run.stack.close());
  run.stack.database.exec("ALTER TABLE guild_work_orders RENAME TO offline_orders");

  const reply = await run.call("write", "create_work_order", { recipe: "Bag", materials: "have" });

  assert.equal(reply.status, 200);
  assert.equal(reply.isError, true);
  assert.equal(reply.text, JSON.stringify({ error: "The bot could not start the work order. Nothing was started." }));
  assert.equal(run.stack.database.prepare("SELECT COUNT(*) AS n FROM offline_orders").get()?.["n"], 0);
});

test("recorded channel excerpts stay out of public searches, and a post draft may use them", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());
  const { stack, claims } = run;
  const when = new Date(Date.parse(stack.now) - 86_400_000).toISOString();
  stack.database.prepare("INSERT INTO bot_messages (message_id, channel_id, author_id, direction, content, created_at) VALUES (?, ?, ?, 'posted', ?, ?)").run("700000000000009302", claims.channel, BOT_ID, "Wibblefrotz", when);
  const result = await run.call("read", "earlier_answers", { scope: "channel", query: "wibblefrotz" });

  assert.match(result.text, /Wibblefrotz/u);
  const ledger = new PrivacyLedger();
  await runTestEffect(stack.env.DB, ledger.load(run.id));
  ledger.knowPeople(["wibblefrotz"]);
  assert.deepEqual(ledger.searchLeaks("wibblefrotz"), ["wibblefrotz"]);
  assert.deepEqual(ledger.officerLeaks("wibblefrotz"), [], "channel text is not an officer record");
  stack.database.prepare("INSERT INTO addon_seen_characters (member_id, name_key, name) VALUES (?, 'wibblefrotz', 'wibblefrotz')").run(MEMBER);
  stack.database.prepare("INSERT INTO applications (discord_user_id, discord_username, answers, followup, followup_source, posting_version, created_at) VALUES ('1', 'x', '{broken', '', 'fallback', '1', '2026-12-01T00:00:00Z')").run();
  const refused = await run.call("read", "web_search", { scope: "general", query: "wibblefrotz" });
  assert.match(refused.text, /private guild data/u);
  assert.equal(stack.searches.length, 0);

  const post = await run.call("write", "post_to_channel", { channel: "general", text: "Wibblefrotz" });
  assert.equal(Schema.decodeUnknownSync(Schema.Struct({ outcome: Schema.String }))(JSON.parse(post.text)).outcome, "preview");
  assert.equal(stack.database.prepare("SELECT COUNT(*) AS n FROM channel_posts WHERE request_id = ?").get(run.id)?.["n"], 1);
});

test("post_to_channel refuses members with 403 and keeps create_poll open", async t => {
  const member = await openMessage(MEMBER, { dm: false, channel: fixtureId("channel.general") });
  t.after(() => member.stack.close());

  const denied = await member.call("write", "post_to_channel", { channel: "general", text: "Hello" });
  assert.equal(denied.status, 403);
  assert.equal(denied.isError, true);
  assert.equal(member.stack.database.prepare("SELECT COUNT(*) AS n FROM channel_posts WHERE request_id = ?").get(member.id)?.["n"], 0);
});

test("send_dm_to_members refuses members with 403 and drafts nothing", async t => {
  const member = await openMessage(MEMBER, { dm: false, channel: fixtureId("channel.general") });
  t.after(() => member.stack.close());

  const denied = await member.call("write", "send_dm_to_members", { members: ["Someone"], messages: ["Hello"] });
  assert.equal(denied.status, 403);
  assert.equal(denied.isError, true);
  assert.equal(member.stack.database.prepare("SELECT COUNT(*) AS n FROM officer_dm_drafts WHERE request_id = ?").get(member.id)?.["n"], 0);
});

test("send_dm_to_members drafts in the officers channel and refuses in a public channel", async t => {
  const officer = await openMessage(OFFICER, { dm: false, channel: fixtureId("channel.officers-chat") });
  t.after(() => officer.stack.close());
  const args = { members: [`<@${MEMBER}>`], messages: ["Hello"] };
  const drafted = await officer.call("write", "send_dm_to_members", args);

  assert.equal(Schema.decodeUnknownSync(Schema.Struct({ outcome: Schema.String }))(JSON.parse(drafted.text)).outcome, "preview", drafted.text);

  const open = await openMessage(OFFICER, { shared: officer.stack, dm: false, channel: fixtureId("channel.general") });
  const refused = await open.call("write", "send_dm_to_members", args);

  assert.match(refused.text, /Ask me in an officers channel or a DM/u);
  assert.equal(officer.stack.database.prepare("SELECT COUNT(*) AS n FROM officer_dm_drafts").get()?.["n"], 1);
});

function countingPosts(stack: Stack) {
  let posts = 0;

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    if ((init?.method ?? "GET").toUpperCase() === "POST" && url.pathname.endsWith("/messages")) posts++;

    return stack.transport(input, init);
  };

  return { transport, posts: () => posts };
}

test("a member poll posts once through the tool API", async t => {
  const member = await openMessage(MEMBER, { dm: false, channel: fixtureId("channel.general") });
  t.after(() => member.stack.close());
  const counted = countingPosts(member.stack);

  const posted = await member.call("write", "create_poll", { question: "Which day?", answers: ["Friday", "Saturday"] }, { transport: counted.transport });

  assert.equal(posted.status, 200);
  assert.equal(Schema.decodeUnknownSync(Schema.Struct({ outcome: Schema.String }))(JSON.parse(posted.text)).outcome, "posted");
  assert.equal(counted.posts(), 1);
});

test("a poll and a GIF phrase are refused for officer records, and a GIF phrase for any member name", async t => {
  const member = await openMessage(MEMBER, { dm: false, channel: fixtureId("channel.general") });
  t.after(() => member.stack.close());
  const counted = countingPosts(member.stack);
  const officerRead = new PrivacyLedger();
  officerRead.hold(JSON.stringify({ display_name: "Zorbleflux", text: "The trial stays undecided until next reset." }), "officer");
  await runTestEffect(member.stack.env.DB, officerRead.save(member.id, "officer-1"));
  const memberRead = new PrivacyLedger();
  memberRead.hold(JSON.stringify({ display_name: "Mossbloom", text: "Tanks and healers have room on Wednesday." }), "member");
  await runTestEffect(member.stack.env.DB, memberRead.save(member.id, "member-1"));

  for (const question of ["Is Zorbleflux ready?", "Trial stays undecided until next reset?"]) {
    const poll = await member.call("write", "create_poll", { question, answers: ["Yes", "No"] }, { transport: counted.transport, callId: question });
    assert.match(poll.text, /officer records/u, question);
  }

  for (const phrase of ["zorbleflux party", "mossbloom party"]) {
    const gif = await member.call("write", "post_gif", { phrase }, { transport: counted.transport, callId: phrase });
    assert.match(gif.text, /no_match/u, phrase);
    assert.match(gif.text, /member name or text from officer records/u, phrase);
  }

  assert.equal(counted.posts(), 0);
  assert.equal(member.stack.database.prepare("SELECT COUNT(*) AS n FROM bot_effects WHERE kind = 'gif'").get()?.["n"], 0);

  const ordinaryGif = await member.call("write", "post_gif", { phrase: "slow clap" }, { transport: counted.transport, callId: "ordinary-gif" });
  assert.doesNotMatch(ordinaryGif.text, /officer records/u);

  const poll = await member.call("write", "create_poll", { question: "Is there room for tanks and Mossbloom on the next trial?", answers: ["Yes", "No"] }, { transport: counted.transport, callId: "ordinary" });
  assert.equal(Schema.decodeUnknownSync(Schema.Struct({ outcome: Schema.String }))(JSON.parse(poll.text)).outcome, "posted");
  assert.equal(counted.posts(), 1);
});

test("a DM run that read application_stats records officer privacy and can draft for a public channel", async t => {
  const officer = await openMessage(OFFICER, { dm: true });
  t.after(() => officer.stack.close());

  const stats = await officer.call("read", "application_stats", {});
  assert.equal(stats.status, 200);
  assert.equal(stats.isError, false);
  const read = new PrivacyLedger();
  await runTestEffect(officer.stack.env.DB, read.load(officer.id));
  assert.equal(read.privacyClass(), "officer");

  const publicPost = await officer.call("write", "post_to_channel", { channel: "general", text: "Zero pending right now." });
  assert.equal(Schema.decodeUnknownSync(Schema.Struct({ outcome: Schema.String }))(JSON.parse(publicPost.text)).outcome, "preview");

  const officerPost = await officer.call("write", "post_to_channel", { channel: "officers", text: "Zero pending right now." });
  assert.equal(Schema.decodeUnknownSync(Schema.Struct({ outcome: Schema.String }))(JSON.parse(officerPost.text)).outcome, "preview");
});

test("read_strategy_post checks forum and roster audiences against the reply channel", async t => {
  const forumId = "702000000000000150";
  const postId = "702000000000000151";
  const membersChannel = "702000000000000152";
  const generalChannel = fixtureId("channel.general");
  const officersChannel = fixtureId("channel.officers-chat");

  const memberOverwrites = membersOnly(viewAndHistory);

  const base = await openMessage(OFFICER, { dm: true });
  t.after(() => base.stack.close());
  const { stack } = base;

  stack.sim.channels.push(
    { id: forumId, name: "raid-strategies", type: 15, parent_id: null, position: 150, topic: null, permission_overwrites: memberOverwrites },
    { id: postId, name: "boss-plan", type: 11, parent_id: forumId, position: 151, topic: null, permission_overwrites: memberOverwrites },
    { id: membersChannel, name: "members-lounge", type: 0, parent_id: null, position: 152, topic: null, permission_overwrites: memberOverwrites },
  );

  stack.sim.say(postId, OFFICER, "Stack on the star marker for phase two.");
  await runTestEffect(stack.env.DB, Effect.flatMap(StrategyStore, store => store.saveSetup({ forum_id: forumId }, OFFICER, stack.now)));
  stack.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, held_until) VALUES (9101, '2026-12-22T01:30:00Z', '2026-12-22T03:30:00Z', 'Karazhan', 10, NULL)").run();
  stack.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, held_until) VALUES (9102, '2026-12-29T01:30:00Z', '2026-12-29T03:30:00Z', 'Gruul', 25, '2026-12-25T00:00:00Z')").run();

  const payload = looseStruct({ error: Schema.optional(Schema.String), messages: Schema.optional(Schema.Array(looseStruct({ text: Schema.String }))) });
  const inPost = await openMessage(OFFICER, { shared: stack, dm: false, channel: postId });
  const forumRead = await inPost.call("read", "read_strategy_post", {}, { callId: "strat-plain" });

  assert.equal(forumRead.status, 200);
  assert.equal(forumRead.isError, false);
  assert.match(Schema.decodeUnknownSync(payload)(JSON.parse(forumRead.text)).messages?.[0]?.text ?? "", /star marker/u);
  const wordRow = Schema.decodeUnknownSync(Schema.Struct({ call_id: Schema.String }))(stack.database.prepare("SELECT call_id FROM agent_run_words WHERE request_id = ? AND kind = 'private'").get(inPost.id));

  assert.equal(wordRow.call_id, "member:strat-plain");

  const withPublished = await inPost.call("read", "read_strategy_post", { raid: 9101 }, { callId: "strat-pub" });

  assert.equal(withPublished.status, 200);
  assert.equal(Schema.decodeUnknownSync(payload)(JSON.parse(withPublished.text)).error, undefined);
  const pubRow = Schema.decodeUnknownSync(Schema.Struct({ call_id: Schema.String }))(stack.database.prepare("SELECT call_id FROM agent_run_words WHERE request_id = ? AND call_id LIKE '%strat-pub'").get(inPost.id));

  assert.equal(pubRow.call_id, "member:strat-pub");

  const withHeld = await inPost.call("read", "read_strategy_post", { raid: 9102 }, { callId: "strat-held" });

  assert.match(Schema.decodeUnknownSync(payload)(JSON.parse(withHeld.text)).error ?? "", /DM or an officers-only channel/u);
  assert.equal(withHeld.text.includes("star marker"), false);
  assert.equal(stack.database.prepare("SELECT 1 FROM agent_run_words WHERE request_id = ? AND call_id LIKE '%strat-held'").get(inPost.id), undefined);

  const inMembers = await openMessage(OFFICER, { shared: stack, dm: false, channel: membersChannel });

  assert.equal((await inMembers.call("read", "read_strategy_post", { thread: postId })).status, 200);

  const inGeneral = await openMessage(OFFICER, { shared: stack, dm: false, channel: generalChannel });
  const fromPublic = await inGeneral.call("read", "read_strategy_post", { thread: postId });

  assert.match(Schema.decodeUnknownSync(payload)(JSON.parse(fromPublic.text)).error ?? "", /strategy forum|DM|officers-only/u);
  assert.equal(fromPublic.text.includes("star marker"), false);

  const inOfficers = await openMessage(OFFICER, { shared: stack, dm: false, channel: officersChannel });
  const heldOfficers = await inOfficers.call("read", "read_strategy_post", { thread: postId, raid: 9102 }, { callId: "strat-off-held" });

  assert.equal(heldOfficers.status, 200);
  assert.equal(Schema.decodeUnknownSync(payload)(JSON.parse(heldOfficers.text)).error, undefined);
  const heldRow = Schema.decodeUnknownSync(Schema.Struct({ call_id: Schema.String }))(stack.database.prepare("SELECT call_id FROM agent_run_words WHERE request_id = ? AND call_id LIKE '%strat-off-held'").get(inOfficers.id));

  assert.equal(heldRow.call_id, "officer:strat-off-held");

  const memberInPost = await openMessage(MEMBER, { shared: stack, dm: false, channel: postId });

  assert.equal((await memberInPost.call("read", "read_strategy_post", {})).status, 403);
});

test("read_channel_messages allows equal or wider source audiences and refuses narrower ones", async t => {
  const membersChannel = "702000000000000160";
  const generalChannel = fixtureId("channel.general");
  const officersChannel = fixtureId("channel.officers-chat");

  const base = await openMessage(OFFICER, { dm: true });
  t.after(() => base.stack.close());
  const { stack } = base;

  stack.sim.channels.push({
    id: membersChannel,
    name: "members-lounge",
    type: 0,
    parent_id: null,
    position: 160,
    topic: null,
    permission_overwrites: membersOnly(viewAndHistory),
  });

  stack.sim.say(generalChannel, OFFICER, "Public beacon note.");
  stack.sim.say(membersChannel, OFFICER, "Members lantern note.");
  stack.sim.say(officersChannel, OFFICER, "Officers vault note.");

  const payload = looseStruct({ error: Schema.optional(Schema.String), messages: Schema.optional(Schema.Array(looseStruct({ text: Schema.String }))) });
  const inMembers = await openMessage(OFFICER, { shared: stack, dm: false, channel: membersChannel });
  const sameChannel = await inMembers.call("read", "read_channel_messages", { channelId: membersChannel }, { callId: "msg-same" });

  assert.equal(sameChannel.status, 200);
  assert.ok(Schema.decodeUnknownSync(payload)(JSON.parse(sameChannel.text)).messages?.some(entry => entry.text.includes("Members lantern note.")));
  const sameRow = Schema.decodeUnknownSync(Schema.Struct({ call_id: Schema.String }))(stack.database.prepare("SELECT call_id FROM agent_run_words WHERE request_id = ? AND call_id LIKE '%msg-same'").get(inMembers.id));

  assert.equal(sameRow.call_id, "member:msg-same");

  const widerSource = await inMembers.call("read", "read_channel_messages", { channelId: generalChannel }, { callId: "msg-pub" });

  assert.equal(widerSource.status, 200);
  assert.ok(Schema.decodeUnknownSync(payload)(JSON.parse(widerSource.text)).messages?.some(entry => entry.text.includes("Public beacon note.")));
  const pubRow = Schema.decodeUnknownSync(Schema.Struct({ call_id: Schema.String }))(stack.database.prepare("SELECT call_id FROM agent_run_words WHERE request_id = ? AND call_id LIKE '%msg-pub'").get(inMembers.id));

  assert.equal(pubRow.call_id, "channel:msg-pub");

  const narrowerFromMembers = await inMembers.call("read", "read_channel_messages", { channelId: officersChannel }, { callId: "msg-off" });

  assert.match(Schema.decodeUnknownSync(payload)(JSON.parse(narrowerFromMembers.text)).error ?? "", /DM or an officers-only channel/u);
  assert.equal(narrowerFromMembers.text.includes("Officers vault note."), false);

  const inGeneral = await openMessage(OFFICER, { shared: stack, dm: false, channel: generalChannel });
  const membersFromPublic = await inGeneral.call("read", "read_channel_messages", { channelId: membersChannel });

  assert.match(Schema.decodeUnknownSync(payload)(JSON.parse(membersFromPublic.text)).error ?? "", /DM or an officers-only channel/u);
  assert.equal(membersFromPublic.text.includes("Members lantern note."), false);

  const officersFromPublic = await inGeneral.call("read", "read_channel_messages", { channelId: officersChannel });

  assert.match(Schema.decodeUnknownSync(payload)(JSON.parse(officersFromPublic.text)).error ?? "", /DM or an officers-only channel/u);
  assert.equal(officersFromPublic.text.includes("Officers vault note."), false);

  const officersFromDm = await base.call("read", "read_channel_messages", { channelId: officersChannel });

  assert.equal(officersFromDm.status, 200);
  assert.ok(Schema.decodeUnknownSync(payload)(JSON.parse(officersFromDm.text)).messages?.some(entry => entry.text.includes("Officers vault note.")));

  const memberInMembers = await openMessage(MEMBER, { shared: stack, dm: false, channel: membersChannel });

  assert.equal((await memberInMembers.call("read", "read_channel_messages", { channelId: membersChannel })).status, 403);
});

test("raid_attendance accepts any verified officers-only channel or thread and rejects widened channels", async t => {
  const tankLead = fixtureId("member.m03");
  const extraOfficers = "702000000000000170";
  const extraThread = "702000000000000171";
  const membersChannel = "702000000000000172";
  const configuredOfficers = fixtureId("channel.officers-chat");

  const officerOverwrites = [
    { id: GUILD_ID, type: 0 as const, allow: "0", deny: view },
    { id: fixtureId("role.officer"), type: 0 as const, allow: view, deny: "0" },
  ];

  const memberOverwrites = membersOnly(view);

  const base = await openMessage(OFFICER, { dm: true });
  t.after(() => base.stack.close());
  const { stack } = base;

  stack.sim.channels.push(
    { id: extraOfficers, name: "raid-leadership", type: 0, parent_id: null, position: 170, topic: null, permission_overwrites: officerOverwrites },
    { id: extraThread, name: "attendance-review", type: 11, parent_id: extraOfficers, position: 171, topic: null, permission_overwrites: officerOverwrites },
    { id: membersChannel, name: "members-lounge", type: 0, parent_id: null, position: 172, topic: null, permission_overwrites: memberOverwrites },
  );

  stack.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size) VALUES (9201, '2026-12-01T01:30:00Z', '2026-12-01T03:30:00Z', 'Karazhan', 10)").run();
  stack.database.prepare("INSERT INTO attendance (raid_id, member_id, character_id, status, minutes, recorded_by, recorded_at, source) VALUES (9201, ?, NULL, 'present', 120, ?, ?, 'officer')").run(MEMBER, OFFICER, stack.now);

  const threadTransport: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    if (url.pathname === `/api/v10/guilds/${GUILD_ID}/channels` && (init?.method ?? "GET") === "GET") {
      const response = await stack.transport(input, init);
      const list = Schema.decodeUnknownSync(Schema.Array(looseStruct({ id: Schema.String })))(await response.json());

      return Response.json(list.filter(item => item.id !== extraThread));
    }

    return await stack.transport(input, init);
  };

  const reply = looseStruct({ error: Schema.optional(Schema.String), attendedCount: Schema.optional(Schema.Finite) });
  const inExtra = await openMessage(OFFICER, { shared: stack, dm: false, channel: extraOfficers });
  const extraRead = await inExtra.call("read", "raid_attendance", { raid: 9201 });

  assert.equal(extraRead.status, 200);
  assert.equal(Schema.decodeUnknownSync(reply)(JSON.parse(extraRead.text)).attendedCount, 1);

  const inThread = await openMessage(OFFICER, { shared: stack, dm: false, channel: extraThread });
  const threadRead = await inThread.call("read", "raid_attendance", { raid: 9201 }, { transport: threadTransport });

  assert.equal(threadRead.status, 200);
  assert.equal(Schema.decodeUnknownSync(reply)(JSON.parse(threadRead.text)).attendedCount, 1);

  const otherOfficer = await openMessage(tankLead, { shared: stack, dm: false, channel: extraOfficers });
  const otherDenied = await otherOfficer.call("read", "raid_attendance", { raid: 9201 });

  assert.match(Schema.decodeUnknownSync(reply)(JSON.parse(otherDenied.text)).error ?? "", /Only the Raid Lead or the GM/u);

  const inMembers = await openMessage(OFFICER, { shared: stack, dm: false, channel: membersChannel });

  assert.equal((await inMembers.call("read", "raid_attendance", { raid: 9201 })).status, 403);

  const simOfficers = stack.sim.channels.find(entry => entry.id === configuredOfficers);

  assert.ok(simOfficers !== undefined);
  simOfficers.permission_overwrites.push({ id: MEMBER, type: 1, allow: view, deny: "0" });
  const widenedRun = await openMessage(OFFICER, { shared: stack, dm: false, channel: configuredOfficers });

  assert.equal((await widenedRun.call("read", "raid_attendance", { raid: 9201 })).status, 403);

  const direct = (effectTools(stack.env, raidOfficerTools(stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), { requester: OFFICER, requestId: "direct-check", channelId: configuredOfficers, now: stack.now }))).find(item => item.definition.function.name === "raid_attendance");

  assert.ok(direct !== undefined);
  assert.match(Schema.decodeUnknownSync(reply)(JSON.parse(await runPure(direct.run(JSON.stringify({ raid: 9201 }))))).error ?? "", /officers channel or a direct message/u);
});

test("personal request search returns six matches from this caller and channel only", async t => {
  const run = await openMessage(MEMBER);
  t.after(() => run.stack.close());
  const { stack, claims } = run;
  const insert = stack.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason, conversation_text, reply_id) VALUES (?, ?, 'Member', ?, ?, ?, ?, 'filed', 'answer', 'result', ?)");

  for (let i = 0; i < 9; i++) {
    insert.run(`90000000000000000${i}`, i === 0 ? OFFICER : MEMBER, i === 1 ? fixtureId("channel.general") : claims.channel, `wibblefrotz ${i}`, stack.now, stack.now.slice(0, 10), `61000000000000000${i}`);
  }

  await runTestEffect(stack.env.DB, syncRequestSearch(stack.now));
  const history = t.mock.method(conversation, "handler");
  const args = { query: "wibblefrotz" };

  for (const name of ["search_past_requests", "search_channel_messages"]) {
    assert.equal((await run.call("read", name, args)).status, 404);
  }

  assert.equal((await run.call("write", "conversation", args)).status, 403);
  assert.equal(history.mock.callCount(), 0);
  const reply = await run.call("read", "conversation", args);
  assert.equal(history.mock.callCount(), 1);
  const rows = Schema.decodeUnknownSync(Schema.Struct({ requests: Schema.Array(Schema.Struct({ request: Schema.String, outcome: Schema.Literal("result") })) }))(JSON.parse(reply.text));
  assert.equal(rows.requests.length, 6);

  for (const row of rows.requests) assert.match(row.request, /^wibblefrotz [2-8]$/u);

  for (const name of ["wibblefrotz"]) stack.database.prepare("INSERT INTO addon_seen_characters (member_id, name_key, name) VALUES (?, ?, ?)").run(MEMBER, name, name);
  assert.match((await run.call("read", "web_search", { scope: "general", query: "wibblefrotz" })).text, /private guild data/u);
  assert.equal(stack.searches.length, 0);
});

test("conversation finds only the caller's earlier macros here in the last 14 days", async t => {
  const run = await openMessage(MEMBER);
  t.after(() => run.stack.close());
  const { stack, claims } = run;
  const daysAgo = (days: number) => new Date(Date.parse(stack.now) - days * 86_400_000).toISOString();
  const insert = stack.database.prepare("INSERT INTO bot_messages (message_id, channel_id, author_id, direction, content, created_at) VALUES (?, ?, ?, 'received', ?, ?)");

  insert.run("600000000000000001", claims.channel, MEMBER, "/cast Renew", daysAgo(14));
  insert.run("600000000000000002", claims.channel, MEMBER, "/cast Old", daysAgo(15));
  insert.run("600000000000000003", claims.channel, OFFICER, "/cast Other", daysAgo(1));
  insert.run("600000000000000004", fixtureId("channel.general"), MEMBER, "/cast Elsewhere", daysAgo(1));
  insert.run("800000000000000001", claims.channel, MEMBER, "/cast Later", daysAgo(-1));
  stack.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason, conversation_text, reply_id) VALUES (?, ?, 'Member', ?, 'macro', ?, ?, 'filed', 'answer', ?, '610000000000000005')")
    .run("600000000000000005", MEMBER, claims.channel, daysAgo(5), daysAgo(5).slice(0, 10), "x".repeat(4100) + "\n/cast Wibblefrotz");

  const history = t.mock.method(conversation, "handler");
  const reply = await run.call("read", "conversation", { scope: "macros" });
  assert.equal(history.mock.callCount(), 1);
  const macros = Schema.decodeUnknownSync(Schema.Struct({ macros: Schema.Array(Schema.Struct({ text: Schema.String })) }))(JSON.parse(reply.text));
  assert.deepEqual(macros.macros.map(item => item.text), ["/cast Wibblefrotz", "/cast Renew"]);

  for (const name of ["wibblefrotz"]) stack.database.prepare("INSERT INTO addon_seen_characters (member_id, name_key, name) VALUES (?, ?, ?)").run(MEMBER, name, name);
  assert.match((await run.call("read", "web_search", { scope: "general", query: "wibblefrotz" })).text, /private guild data/u);
  assert.equal(stack.searches.length, 0);
  assert.equal((await run.call("read", "find_my_macros", {})).status, 404);
});

test("the HTTP macro check shares the validator and never checks a write request", async t => {
  const run = await openMessage(MEMBER);
  t.after(() => run.stack.close());
  const args = { macro: "#showtooltip" };

  assert.equal((await run.call("write", "check_macro", args)).status, 403);
  const result = await run.call("read", "check_macro", args);
  assert.equal(result.isError, false);
  assert.equal(JSON.parse(result.text).limit, 255);
});

test("profession_reminder post blocks private tool words without echoing them and allows preview-to-confirm, retries, and web search isolation", async t => {
  const run = await openMessage(OFFICER, { dm: true, text: "please post a reminder and mention Bristlebark if needed" });
  t.after(() => run.stack.close());
  const { stack, claims } = run;
  const general = fixtureId("channel.general");
  const officerRole = stack.sim.roles.find(role => role.id === fixtureId("role.officer"));

  assert.ok(officerRole !== undefined);
  officerRole.permissions = String(BigInt(officerRole.permissions) | (1n << 14n));
  const earlierAt = new Date(Date.parse(stack.now) - 60_000).toISOString();

  stack.database.prepare(
    "INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason, reply_id, conversation_text) VALUES (?, ?, 'Officer', ?, ?, ?, ?, 'filed', 'answer', '700000000000000001', 'noted')",
  ).run(String(BigInt(run.id) - 1n), OFFICER, claims.channel, "earlier note about Mossbloom", earlierAt, earlierAt.slice(0, 10));

  stack.database.prepare("UPDATE members SET display_name = 'Quibblethorp' WHERE id = ?").run(MEMBER);
  stack.database.prepare("UPDATE characters SET first_name = 'Zorptastic', last_name = '' WHERE member_id = ? AND is_main = 1").run(MEMBER);
  const report = await run.call("read", "guild_professions", {}, { callId: "call-professions" });

  assert.equal(report.status, 200);
  assert.equal(report.isError, false);
  const seededPrivate = new PrivacyLedger();

  seededPrivate.hold(JSON.stringify({ display_name: "Wormtongue", text: "The trial stays undecided until next reset." }));
  await runTestEffect(stack.env.DB, seededPrivate.save(run.id, "seeded-private"));
  const seededChannel = new PrivacyLedger();

  seededChannel.holdText("Liferoot discussion from the channel");
  await runTestEffect(stack.env.DB, seededChannel.save(run.id, "seeded-channel", true));

  const jobsLike = (like: string) => Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ id: Schema.String, kind: Schema.String, payload: Schema.String })))(stack.database.prepare("SELECT id, kind, payload FROM jobs WHERE id LIKE ? ORDER BY id").all(like));

  const parseReply = (raw: string) => Schema.decodeUnknownSync(looseStruct({ outcome: Schema.optional(Schema.String), channel: Schema.optional(Schema.String), text: Schema.optional(Schema.String), message: Schema.optional(Schema.String), error: Schema.optional(Schema.String) }))(JSON.parse(raw));
  const initialQueue = stack.queue.length;

  const memberNamed = await run.call("write", "profession_reminder", { action: "post", channel: general, text: "Please remind Zorptastic to update plans before the next reset." }, { callId: "call-member-name" });

  assert.equal(parseReply(memberNamed.text).outcome, "preview", "a name from a member read may be posted");

  const leakedPreview = await run.call("write", "profession_reminder", { action: "post", channel: general, text: "Please remind Wormtongue to update plans." }, { callId: "call-leak-preview" });

  assert.equal(leakedPreview.status, 200);
  assert.equal(leakedPreview.isError, false);
  assert.match(parseReply(leakedPreview.text).error ?? "", /name or copied text from officer records.*Nothing was posted\.$/u);
  assert.equal(leakedPreview.text.toLowerCase().includes("wormtongue"), false);
  assert.equal(jobsLike("professions-%").length, 0);
  assert.equal(stack.queue.length, initialQueue);

  const leakedConfirm = await run.call("write", "profession_reminder", { action: "post", channel: general, text: "Note: trial stays undecided until next reset.", confirm: true }, { callId: "call-leak-confirm" });

  assert.equal(leakedConfirm.status, 200);
  assert.equal(leakedConfirm.isError, false);
  assert.match(parseReply(leakedConfirm.text).error ?? "", /name or copied text from officer records.*Nothing was posted\.$/u);
  assert.equal(leakedConfirm.text.toLowerCase().includes("undecided"), false);
  assert.equal(jobsLike("professions-%").length, 0);
  assert.equal(stack.queue.length, initialQueue);

  const badChannel = await run.call("write", "profession_reminder", { action: "post", channel: "300000000000000077", text: "Remind Zorptastic.", confirm: true }, { callId: "call-bad-channel" });

  assert.match(parseReply(badChannel.text).error ?? "", /not a text channel where you and the bot can post/u);
  assert.equal(badChannel.text.toLowerCase().includes("zorptastic"), false);

  const dmPreview = await run.call("write", "profession_reminder", { action: "preview", text: "Private DM preview for Zorptastic." }, { callId: "call-dm" });

  assert.equal(parseReply(dmPreview.text).outcome, "queued");
  const dmRetry = await run.call("write", "profession_reminder", { action: "preview", text: "Private DM preview for Zorptastic." }, { callId: "call-dm" });

  assert.equal(parseReply(dmRetry.text).outcome, "queued");
  const dmJobs = jobsLike("professions-preview:%");

  assert.equal(dmJobs.length, 1);
  assert.equal(dmJobs[0]?.id, `professions-preview:chat:${await callDigest(run.id, { id: "call-dm" })}`);
  assert.equal(stack.queue.length, initialQueue + 1);

  const defaultPreview = await run.call("write", "profession_reminder", { action: "post", channel: general }, { callId: "call-default-preview" });

  assert.equal(parseReply(defaultPreview.text).outcome, "preview");
  assert.equal(parseReply(defaultPreview.text).text, REMINDER_TEXT);
  const defaultConfirm = await run.call("write", "profession_reminder", { action: "post", channel: general, confirm: true }, { callId: "call-default-confirm" });

  assert.equal(parseReply(defaultConfirm.text).outcome, "queued");
  assert.equal(jobsLike("professions-announce:%").length, 1);

  const allowedText = "Autumnal profession update for Bristlebark, Mossbloom, and Liferoot: set your character plan.";
  const customPreview = await run.call("write", "profession_reminder", { action: "post", channel: general, text: allowedText }, { callId: "call-custom-preview" });

  assert.equal(customPreview.status, 200);
  assert.equal(parseReply(customPreview.text).outcome, "preview");
  assert.equal(parseReply(customPreview.text).text, allowedText);
  assert.equal(jobsLike("professions-announce:%").length, 1);

  const wordRows = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ call_id: Schema.String, words: Schema.String })))(stack.database.prepare("SELECT call_id, words FROM agent_run_words WHERE request_id = ? AND kind = 'private' ORDER BY call_id").all(run.id));

  assert.equal(wordRows.some(row => row.call_id === "private:call-custom-preview" || row.call_id === "member:call-custom-preview" || row.call_id === "officer:call-custom-preview"), false);
  const previewRow = wordRows.find(row => row.call_id === "channel:call-custom-preview");

  assert.ok(previewRow !== undefined);
  assert.equal(previewRow.words.includes("zorptastic"), false);
  assert.equal(previewRow.words.includes("quibblethorp"), false);

  const customConfirm = await run.call("write", "profession_reminder", { action: "post", channel: general, text: allowedText, confirm: true }, { callId: "call-custom-confirm" });

  assert.equal(customConfirm.status, 200);
  assert.equal(parseReply(customConfirm.text).outcome, "queued");
  const expectedCustomId = `professions-announce:chat:${await callDigest(run.id, { id: "call-custom-confirm" })}`;
  const customRetry = await run.call("write", "profession_reminder", { action: "post", channel: general, text: allowedText, confirm: true }, { callId: "call-custom-confirm" });

  assert.equal(parseReply(customRetry.text).outcome, "queued");
  const announceJobs = jobsLike("professions-announce:%");

  assert.equal(announceJobs.length, 2);
  const customJob = announceJobs.find(job => job.id === expectedCustomId);

  assert.ok(customJob !== undefined);
  assert.equal(Schema.decodeUnknownSync(Schema.Struct({ channel_id: Schema.String, message: Schema.Struct({ content: Schema.String }) }))(JSON.parse(customJob.payload)).message.content, allowedText);
  assert.equal(stack.queue.length, initialQueue + 3);

  stack.queryAnswers.set("zorptastic", "Synthetic secret hit.");
  stack.queryAnswers.set("quibblethorp", "Synthetic secret hit.");
  stack.queryAnswers.set("liferoot", "Synthetic channel hit.");
  stack.queryAnswers.set("autumnal", "Synthetic preview hit.");
  stack.queryAnswers.set("dragons", "Dragons live in caves.");

  for (const name of ["zorptastic", "quibblethorp", "liferoot", "autumnal"]) stack.database.prepare("INSERT INTO addon_seen_characters (member_id, name_key, name) VALUES (?, ?, ?)").run(MEMBER, name, name);

  for (const word of ["zorptastic", "quibblethorp", "liferoot", "autumnal"]) {
    const blocked = await run.call("read", "web_search", { scope: "general", query: `${word} dragons` }, { callId: `call-search-${word}` });

    assert.match(blocked.text, /private guild data/u, word);
  }

  assert.equal(stack.searches.length, 0);
  const cleanSearch = await run.call("read", "web_search", { scope: "general", query: "dragons caves" }, { callId: "call-search-clean" });

  assert.match(cleanSearch.text, /Dragons live in caves/u);
  assert.equal(stack.searches.length, 1);

  const officerChannelRun = await openMessage(OFFICER, { shared: stack, dm: false, channel: fixtureId("channel.officers-chat"), text: "post a reminder" });
  const channelPrivate = new PrivacyLedger();

  channelPrivate.hold(JSON.stringify({ display_name: "Nightshade" }));
  await runTestEffect(stack.env.DB, channelPrivate.save(officerChannelRun.id, "channel-run-private"));
  const channelRefused = await officerChannelRun.call("write", "profession_reminder", { action: "post", channel: general, text: "Check Nightshade plans.", confirm: true }, { callId: "call-channel-leak" });

  assert.match(parseReply(channelRefused.text).error ?? "", /name or copied text from officer records.*Nothing was posted\.$/u);
  assert.equal(channelRefused.text.toLowerCase().includes("nightshade"), false);

  const officerMember = stack.sim.members.find(member => member.id === OFFICER);

  assert.ok(officerMember !== undefined);
  officerMember.roles = officerMember.roles.filter(role => role !== fixtureId("role.officer"));
  const demotedRun = await openMessage(OFFICER, { shared: stack, dm: true, text: "post a reminder" });

  await runTestEffect(stack.env.DB, channelPrivate.save(demotedRun.id, "demoted-private"));
  const demotedDenied = await demotedRun.call("write", "profession_reminder", { action: "post", channel: general, text: "Check Nightshade plans.", confirm: true }, { callId: "call-demoted" });

  assert.match(parseReply(demotedDenied.text).error ?? "", /Only a current officer or the guild owner can do this\. Nothing was posted\./u);
  assert.equal(demotedDenied.text.toLowerCase().includes("nightshade"), false);

  const memberRun = await openMessage(MEMBER, { shared: stack, dm: true, text: "post a reminder" });
  const memberDenied = await memberRun.call("write", "profession_reminder", { action: "post", channel: general, text: "Remind Zorptastic.", confirm: true });

  assert.equal(memberDenied.status, 403);
  assert.match(memberDenied.text, /Only officers and the GM can do this/u);
  assert.equal(memberDenied.text.toLowerCase().includes("zorptastic"), false);
  assert.equal(stack.queue.filter(id => id.startsWith("professions-")).length, 3);
});

test("channel-scoped personal reads in an officers-only channel record officer privacy and stay out of member channels", async t => {
  const membersChannel = "702000000000000190";
  const officersChannel = fixtureId("channel.officers-chat");

  const memberOverwrites = membersOnly(viewAndHistory);

  const base = await openMessage(OFFICER, { dm: false, channel: officersChannel });
  t.after(() => base.stack.close());
  const { stack } = base;

  stack.sim.channels.push({
    id: membersChannel,
    name: "members-lounge",
    type: 0,
    parent_id: null,
    position: 190,
    topic: null,
    permission_overwrites: memberOverwrites,
  });

  const earlierAt = new Date(Date.parse(stack.now) - 60_000).toISOString();

  stack.database.prepare(
    "INSERT INTO bot_messages (message_id, channel_id, author_id, direction, content, created_at) VALUES (?, ?, ?, 'posted', ?, ?)",
  ).run("700000000000009501", officersChannel, BOT_ID, "Officer excerpt about Snickerdoodle.", earlierAt);

  stack.database.prepare(
    "INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason, reply_id, conversation_text) VALUES (?, ?, 'Officer', ?, ?, ?, ?, 'filed', 'answer', ?, ?)",
  ).run("700000000000009500", OFFICER, officersChannel, "Officer question about Bramblewick", earlierAt, earlierAt.slice(0, 10), "700000000000009501", "Officer reply about Bramblewick.");

  stack.database.prepare(
    "INSERT INTO member_reminders (id, member_id, request_id, call_id, channel_id, message_id, body, due_at, time_zone, created_at, zone_source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'America/Chicago', ?, 'default')",
  ).run("rem-off1", OFFICER, "700000000000009500", "seed-rem", officersChannel, "700000000000009500", "Review Cobaltleaf roster promotion", "2099-01-01T00:00:00.000Z", earlierAt);

  const checkOfficerRead = async (tool: string, args: ToolArguments, callId: string, expected: RegExp, name: string, text: string) => {
    const run = await openMessage(OFFICER, { shared: stack, dm: false, channel: officersChannel });
    const answer = await run.call("read", tool, args, { callId });

    assert.equal(answer.status, 200);
    assert.match(answer.text, expected);
    const ledger = new PrivacyLedger();

    await runTestEffect(stack.env.DB, ledger.load(run.id));
    assert.equal(ledger.privacyClass(), "officer");
    ledger.knowPeople([name]);
    assert.deepEqual(ledger.officerLeaks(name), [name]);
    const draft = await run.call("write", "post_to_channel", { channel: membersChannel, text });

    assert.equal(Schema.decodeUnknownSync(Schema.Struct({ outcome: Schema.String }))(JSON.parse(draft.text)).outcome, "preview");
  };

  await checkOfficerRead("earlier_answers", { scope: "channel", query: "Snickerdoodle" }, "call-ea-chan", /Snickerdoodle/u, "snickerdoodle", "Note about Snickerdoodle.");
  await checkOfficerRead("earlier_answers", {}, "call-ea-whole", /Bramblewick/u, "bramblewick", "Unrelated summary.");
  await checkOfficerRead("my_reminders", {}, "call-rem-off", /Cobaltleaf/u, "cobaltleaf", "Reminder about Cobaltleaf.");
  await checkOfficerRead("conversation", {}, "call-conv-off", /Bramblewick/u, "bramblewick", "Update on Bramblewick.");

  const memberChannelRun = await openMessage(OFFICER, { shared: stack, dm: false, channel: membersChannel });
  const memberReminders = await memberChannelRun.call("read", "my_reminders", {}, { callId: "call-rem-mem" });
  assert.equal(memberReminders.status, 200);
  assert.doesNotMatch(memberReminders.text, /Cobaltleaf/u);
  const memberRemLedger = new PrivacyLedger();
  await runTestEffect(stack.env.DB, memberRemLedger.load(memberChannelRun.id));
  assert.equal(memberRemLedger.privacyClass(), "member");
  memberRemLedger.knowPeople(["cobaltleaf"]);
  assert.deepEqual(memberRemLedger.officerLeaks("cobaltleaf"), []);
  const allowedMemberPost = await memberChannelRun.call("write", "post_to_channel", { channel: membersChannel, text: "Reminder about Cobaltleaf." });
  assert.equal(Schema.decodeUnknownSync(Schema.Struct({ outcome: Schema.String }))(JSON.parse(allowedMemberPost.text)).outcome, "preview");

  const dmRun = await openMessage(OFFICER, { shared: stack, dm: true });
  const dmReminders = await dmRun.call("read", "my_reminders", {}, { callId: "call-rem-dm" });
  assert.equal(dmReminders.status, 200);
  assert.match(dmReminders.text, /Cobaltleaf/u);
  const dmRemLedger = new PrivacyLedger();
  await runTestEffect(stack.env.DB, dmRemLedger.load(dmRun.id));
  assert.equal(dmRemLedger.privacyClass(), "officer");
  const draftedDmPost = await dmRun.call("write", "post_to_channel", { channel: membersChannel, text: "Reminder about Cobaltleaf." });
  assert.equal(Schema.decodeUnknownSync(Schema.Struct({ outcome: Schema.String }))(JSON.parse(draftedDmPost.text)).outcome, "preview");
});

test("transient Discord or D1 audience errors never downgrade officer channel reads to member privacy", async t => {
  const officersChannel = fixtureId("channel.officers-chat");
  const base = await openMessage(OFFICER, { dm: false, channel: officersChannel });
  t.after(() => base.stack.close());
  const { stack } = base;
  const earlierAt = new Date(Date.parse(stack.now) - 60_000).toISOString();

  stack.database.prepare(
    "INSERT INTO bot_messages (message_id, channel_id, author_id, direction, content, created_at) VALUES (?, ?, ?, 'posted', ?, ?)",
  ).run("700000000000009601", officersChannel, BOT_ID, "Officer secret about Moonpetal.", earlierAt);

  stack.database.prepare(
    "INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason, reply_id, conversation_text) VALUES (?, ?, 'Officer', ?, ?, ?, ?, 'filed', 'answer', ?, ?)",
  ).run("700000000000009600", OFFICER, officersChannel, "Officer question about Starleaf", earlierAt, earlierAt.slice(0, 10), "700000000000009601", "Officer reply about Starleaf.");

  stack.database.prepare(
    "INSERT INTO member_reminders (id, member_id, request_id, call_id, channel_id, message_id, body, due_at, time_zone, created_at, zone_source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'America/Chicago', ?, 'default')",
  ).run("rem-off-fail", OFFICER, "700000000000009600", "seed-rem-fail", officersChannel, "700000000000009600", "Check Sunblossom roster", "2099-01-01T00:00:00.000Z", earlierAt);

  const rolesDownTransport: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    if (url.pathname.endsWith(`/guilds/${GUILD_ID}/roles`)) return new Response("{}", { status: 500 });

    return stack.transport(input, init);
  };

  for (const [tool, args] of [
    ["earlier_answers", {}],
    ["conversation", {}],
    ["my_reminders", {}],
  ] as const) {
    const run = await openMessage(OFFICER, { shared: stack, dm: false, channel: officersChannel });
    const response = await run.call("read", tool, args, { callId: `call-audience-down-${tool}`, transport: rolesDownTransport });
    const ledger = new PrivacyLedger();
    await runTestEffect(stack.env.DB, ledger.load(run.id));

    assert.equal(response.isError, true, `${tool} must fail closed when audience resolution fails`);
    assert.equal(ledger.privacyClass(), undefined, `${tool} must not record downgraded member privacy on audience failure`);
  }

  const officerChannel = stack.sim.channels.find(channel => channel.id === officersChannel);
  assert.ok(officerChannel !== undefined);
  officerChannel.permission_overwrites.push({ id: OFFICER, type: 1, allow: view, deny: "0" });

  const originalPrepare = stack.env.DB.prepare.bind(stack.env.DB);
  const rankFailRun = await openMessage(OFFICER, { shared: stack, dm: false, channel: officersChannel });

  const failingDb = {
    ...stack.env.DB,
    prepare(sql: string) {
      if (sql.includes("SELECT id, rank FROM members")) {
        return {
          bind() { return this; },
          async first() { throw new Error("D1_ERROR: SQLITE_BUSY"); },
          async all() { throw new Error("D1_ERROR: SQLITE_BUSY"); },
          async run() { throw new Error("D1_ERROR: SQLITE_BUSY"); },
        };
      }

      return originalPrepare(sql);
    },
  };

  const token = await signRunToken(RUN_TOKEN_SECRET, rankFailRun.claims);

  const rankFailResponse = await runPrepared(
    { ...stack.env, DB: failingDb },
    prepareAgentTool(
      new Request("https://tools.test/agent-tools/read/my_reminders", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ callId: "call-rank-d1-fail", arguments: "{}" }),
      }),
      stack.env,
      withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()),
      new Date().toISOString(),
    ),
  );

  const rankFailBody = Schema.decodeUnknownSync(looseStruct({ text: Schema.String, isError: Schema.Boolean }))(await rankFailResponse.json());
  const rankFailLedger = new PrivacyLedger();
  await runTestEffect(stack.env.DB, rankFailLedger.load(rankFailRun.id));

  assert.equal(rankFailBody.isError, true, "my_reminders must fail closed when D1 rank lookup fails");
  assert.equal(rankFailLedger.privacyClass(), undefined, "my_reminders must not record downgraded member privacy on D1 rank failure");
});

test("an unverified user permission overwrite on an officer channel never downgrades private read taint to member", async t => {
  const officersChannel = fixtureId("channel.officers-chat");
  const base = await openMessage(OFFICER, { dm: false, channel: officersChannel });
  t.after(() => base.stack.close());
  const { stack } = base;
  const earlierAt = new Date(Date.parse(stack.now) - 60_000).toISOString();
  const unrecordedUserId = "700999000000000099";

  const officerChannel = stack.sim.channels.find(channel => channel.id === officersChannel);
  assert.ok(officerChannel !== undefined);
  officerChannel.permission_overwrites.push({ id: unrecordedUserId, type: 1, allow: view, deny: "0" });

  stack.database.prepare(
    "INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason, reply_id, conversation_text) VALUES (?, ?, 'Officer', ?, ?, ?, ?, 'filed', 'answer', ?, ?)",
  ).run("700000000000009700", OFFICER, officersChannel, "Officer question about Duskthorn", earlierAt, earlierAt.slice(0, 10), "700000000000009701", "Officer reply about Duskthorn.");

  const run = await openMessage(OFFICER, { shared: stack, dm: false, channel: officersChannel });
  const response = await run.call("read", "conversation", {}, { callId: "call-conv-unverified-overwrite" });
  const ledger = new PrivacyLedger();
  await runTestEffect(stack.env.DB, ledger.load(run.id));

  assert.equal(response.status, 200);
  assert.equal(response.isError, false);
  assert.equal(ledger.privacyClass(), "officer");
});

test("agent-tools groups raid-logs, forever-news, auction-house, and web-search keep a single runtime through handleRequest", async t => {
  const run = await openMessage(OFFICER);
  t.after(() => run.stack.close());
  const { stack, claims } = run;
  const token = await signRunToken(RUN_TOKEN_SECRET, claims);

  const newsAt = new Date(Date.parse(stack.now) - 3_600_000).toISOString();
  stack.database.prepare(
    "INSERT INTO patchbot_items (id, title, summary, content, url, published_at, state, created_at) VALUES ('wowhead:9001', 'Synthetic Patch Note', 'Raid tuning', 'Synthetic raid tuning details', 'https://www.wowhead.com/forever/news/9001', ?, 'posted', ?)",
  ).run(newsAt, newsAt);

  stack.queryAnswers.set("dragons", "Dragons live in caves.");

  const env = {
    ...stack.env,
    WEB_SEARCH_ENABLED: "1",
    WEB_SEARCH_GATEWAY_NAME: "gw",
    BLIZZARD_CLIENT_ID: "synthetic-client",
    BLIZZARD_CLIENT_SECRET: "synthetic-secret",
    BLIZZARD_REGION: "us",
    BLIZZARD_FOREVER_RULESET_ID: "1",
  };

  const callThroughEntry = async (tool: string, args: ToolArguments, callId: string) => {
    const response = await handleRequest(
      new Request(`https://tools.test/agent-tools/read/${tool}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ callId, arguments: JSON.stringify(args) }),
      }),
      env,
      { waitUntil() {} },
      undefined,
      stack.transport,
      () => new Date(stack.now),
    );

    const body = Schema.decodeUnknownSync(looseStruct({ text: Schema.String, isError: Schema.Boolean }))(await response.json());

    assert.equal(response.status, 200, tool);
    assert.equal(body.isError, false, tool);

    return body.text;
  };

  await callThroughEntry("raid_log_summary", {}, "l381-raid-logs");

  const news = await callThroughEntry("forever_news", {}, "l381-forever-news");
  assert.match(news, /Synthetic Patch Note/u);

  const ah = await callThroughEntry("ah_price", { item: "13510" }, "l381-auction-house");
  assert.match(ah, /no_data_yet|auction house/iu);

  const search = await callThroughEntry("web_search", { scope: "general", query: "dragons caves" }, "l381-web-search");
  assert.match(search, /Dragons live in caves/u);
});

test("non-channel-scoped tools return HTTP 409 on D1Failed(LeaseLost) and LeaseLost defects during audience checks and execution", async t => {
  const officersChannel = fixtureId("channel.officers-chat");
  const base = await openMessage(OFFICER, { dm: false, channel: officersChannel });
  t.after(() => base.stack.close());
  const { stack } = base;

  const wrappedAudienceLoss: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    if (url.pathname.endsWith(`/guilds/${GUILD_ID}/channels`)) {
      throw new D1Failed({ operation: "test.audienceLease", cause: new LeaseLost("The run is closed.") });
    }

    return stack.transport(input, init);
  };

  for (const [family, tool, args] of [
    ["read", "guild_time_off", {}],
    ["read", "discover_capabilities", {}],
    ["write", "create_poll", { question: "Ready?", answers: ["Yes", "No"] }],
  ] as const) {
    const run = await openMessage(OFFICER, { shared: stack, dm: false, channel: officersChannel });
    const response = await run.call(family, tool, args, { transport: wrappedAudienceLoss });

    assert.equal(response.status, 409, `${tool} must return 409 on D1Failed(LeaseLost) during audience check`);
    assert.match(response.text, /The run is closed\./u, tool);
  }

  const defectRun = await openMessage(OFFICER, { shared: stack, dm: false, channel: officersChannel });
  const originalPrepare = stack.env.DB.prepare.bind(stack.env.DB);

  const defectDb = {
    ...stack.env.DB,
    prepare(sql: string) {
      if (sql.includes("agent_run_reads")) {
        return {
          bind() { return this; },
          async first() { throw new LeaseLost("The run is closed."); },
          async all() { throw new LeaseLost("The run is closed."); },
          async run() { throw new LeaseLost("The run is closed."); },
        };
      }

      return originalPrepare(sql);
    },
  };

  const defectToken = await signRunToken(RUN_TOKEN_SECRET, defectRun.claims);

  const defectResponse = await runPrepared(
    { ...stack.env, DB: defectDb },
    prepareAgentTool(
      new Request("https://tools.test/agent-tools/read/guild_time_off", {
        method: "POST",
        headers: { authorization: `Bearer ${defectToken}` },
        body: JSON.stringify({ callId: "lease-defect-audience", arguments: "{}" }),
      }),
      stack.env,
      withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()),
      new Date().toISOString(),
    ),
  );

  assert.equal(defectResponse.status, 409, "D1Failed(LeaseLost) from readCachedRunRead in readChannelAudience must return HTTP 409");

  const dieTransport = aroundDiscordFetch(
    withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()),
    (call, send) => call.url.includes(`/guilds/${GUILD_ID}/channels`)
      ? Effect.die(new LeaseLost("The run is closed."))
      : send(call),
  );

  const dieRun = await openMessage(OFFICER, { shared: stack, dm: false, channel: officersChannel });
  const dieToken = await signRunToken(RUN_TOKEN_SECRET, dieRun.claims);

  const dieResponse = await runPrepared(
    stack.env,
    prepareAgentTool(
      new Request("https://tools.test/agent-tools/read/discover_capabilities", {
        method: "POST",
        headers: { authorization: `Bearer ${dieToken}` },
        body: JSON.stringify({ callId: "lease-die-audience", arguments: "{}" }),
      }),
      stack.env,
      dieTransport,
      new Date().toISOString(),
    ),
  );

  assert.equal(dieResponse.status, 409, "LeaseLost defect in readChannelAudience must return HTTP 409");

  const execRun = await openMessage(OFFICER, { shared: stack, dm: false, channel: officersChannel });
  const forumId = "702000000000000180";
  const postId = "702000000000000181";

  const officerOverwrites = [
    { id: GUILD_ID, type: 0 as const, allow: "0", deny: view },
    { id: fixtureId("role.officer"), type: 0 as const, allow: viewAndHistory, deny: "0" },
  ];

  stack.sim.channels.push(
    { id: forumId, name: "strategy-lease-forum", type: 15, parent_id: null, position: 180, topic: null, permission_overwrites: officerOverwrites },
    { id: postId, name: "strategy-lease-post", type: 11, parent_id: forumId, position: 181, topic: null, permission_overwrites: officerOverwrites },
  );

  await runTestEffect(stack.env.DB, Effect.flatMap(StrategyStore, store => store.saveSetup({ forum_id: forumId }, OFFICER, stack.now)));

  const execWrappedLeaseLoss: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    if (url.pathname.endsWith(`/channels/${postId}`)) {
      throw new D1Failed({ operation: "test.orDieLease", cause: new LeaseLost("The run is closed.") });
    }

    return stack.transport(input, init);
  };

  const execResponse = await execRun.call("read", "read_strategy_post", { thread: postId }, { transport: execWrappedLeaseLoss });
  assert.equal(execResponse.status, 409, "Effect.orDie over D1Failed(LeaseLost) must return HTTP 409");
  assert.match(execResponse.text, /The run is closed\./u);
});

test("officer-channel context, earlier images, and media reads record officer privacy and fail closed on outage", async t => {
  const officersChannel = fixtureId("channel.officers-chat");
  const generalChannel = fixtureId("channel.general");
  const otherOfficer = fixtureId("member.m03");
  const cdn = "https://cdn.discordapp.com/attachments/1/2";
  const base = await openMessage(OFFICER, { dm: false, channel: officersChannel });
  t.after(() => base.stack.close());
  const { stack } = base;

  const earlierImageId = stack.sim.say(officersChannel, otherOfficer, "Officer screenshot showing Moonveil promotion review", {
    attachments: [{ url: `${cdn}/officer-shot.png`, filename: "officer-shot.png", content_type: "image/png", size: 100 }],
  });

  const repliedFileId = stack.sim.say(officersChannel, otherOfficer, "Officer notes attached", {
    attachments: [{ url: `${cdn}/officer-notes.txt`, filename: "officer-notes.txt", content_type: "text/plain", size: 100 }],
  });

  stack.sim.say(generalChannel, MEMBER, "General screenshot showing Sunmeadow questing", {
    attachments: [{ url: `${cdn}/general-shot.png`, filename: "general-shot.png", content_type: "image/png", size: 100 }],
  });

  const mediaTransport: typeof fetch = async (input, init) => {
    const url = new URL(new Request(input, init).url);

    if (url.hostname === "cdn.discordapp.com") {
      if (url.pathname.endsWith(".png")) return new Response(PNG_BYTES, { headers: { "content-type": "image/png" } });

      return new Response("Frostwhisper secret council roster notes", { headers: { "content-type": "text/plain" } });
    }

    return stack.transport(input, init);
  };

  const originalDescribe = stack.env.PI_AGENT?.describeImage;
  const piAgent = stack.env.PI_AGENT;

  if (piAgent !== undefined) {
    Object.assign(piAgent, {
      describeImage: async () => ({ status: "done", text: "Screenshot of Duskbloom officer loot table" }),
    });
  }

  t.after(() => {
    if (piAgent !== undefined) Object.assign(piAgent, { describeImage: originalDescribe });
  });

  const ctxRun = await openMessage(OFFICER, { shared: stack, dm: false, channel: officersChannel });
  const ctxRes = await ctxRun.call("read", "read_channel_context", {}, { callId: "off-ctx" });
  assert.equal(ctxRes.status, 200);
  assert.match(ctxRes.text, /Moonveil/u);
  const ctxLedger = new PrivacyLedger();
  await runTestEffect(stack.env.DB, ctxLedger.load(ctxRun.id));
  assert.equal(ctxLedger.privacyClass(), "officer");
  assert.equal(ctxLedger.readPrivacyClass(), "officer");
  ctxLedger.knowPeople(["Moonveil"]);
  assert.deepEqual(ctxLedger.officerLeaks("Moonveil"), ["moonveil"]);

  const imgRun = await openMessage(OFFICER, { shared: stack, dm: false, channel: officersChannel });
  const imgRes = await imgRun.call("read", "earlier_images", {}, { callId: "off-img" });
  assert.equal(imgRes.status, 200);
  assert.match(imgRes.text, /Moonveil/u);
  const imgLedger = new PrivacyLedger();
  await runTestEffect(stack.env.DB, imgLedger.load(imgRun.id));
  assert.equal(imgLedger.privacyClass(), "officer");
  assert.equal(imgLedger.readPrivacyClass(), "officer");
  imgLedger.knowPeople(["Moonveil"]);
  assert.deepEqual(imgLedger.officerLeaks("Moonveil"), ["moonveil"]);

  const lookRun = await openMessage(OFFICER, { shared: stack, dm: false, channel: officersChannel });
  const lookRes = await lookRun.call("read", "look_at_image", { handle: "past1" }, { callId: "off-look", transport: mediaTransport });
  assert.equal(lookRes.status, 200);
  assert.match(lookRes.text, /Duskbloom/u);
  const lookLedger = new PrivacyLedger();
  await runTestEffect(stack.env.DB, lookLedger.load(lookRun.id));
  assert.equal(lookLedger.privacyClass(), "officer");
  assert.equal(lookLedger.readPrivacyClass(), "officer");
  lookLedger.knowPeople(["Duskbloom"]);
  assert.deepEqual(lookLedger.officerLeaks("Duskbloom"), ["duskbloom"]);

  const fileRun = await openMessage(OFFICER, { shared: stack, dm: false, channel: officersChannel, text: "read that file" });
  stack.database.prepare("UPDATE bot_requests SET reference_id = ? WHERE message_id = ?").run(repliedFileId, fileRun.id);
  const fileRes = await fileRun.call("read", "read_source", { handle: "file1" }, { callId: "off-file", transport: mediaTransport });
  assert.equal(fileRes.status, 200);
  assert.match(fileRes.text, /Frostwhisper/u);
  const fileLedger = new PrivacyLedger();
  await runTestEffect(stack.env.DB, fileLedger.load(fileRun.id));
  assert.equal(fileLedger.privacyClass(), "officer");
  assert.equal(fileLedger.readPrivacyClass(), "officer");
  fileLedger.knowPeople(["Frostwhisper"]);
  assert.deepEqual(fileLedger.officerLeaks("Frostwhisper"), ["frostwhisper"]);

  assert.ok(earlierImageId !== "");

  const rolesDown: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    if (url.pathname.endsWith(`/guilds/${GUILD_ID}/roles`)) return new Response("{}", { status: 500 });

    return mediaTransport(input, init);
  };

  for (const [tool, args] of [["read_channel_context", {}], ["earlier_images", {}]] as const) {
    const downRun = await openMessage(OFFICER, { shared: stack, dm: false, channel: officersChannel });
    const downRes = await downRun.call("read", tool, args, { callId: `off-down-${tool}`, transport: rolesDown });
    const downLedger = new PrivacyLedger();
    await runTestEffect(stack.env.DB, downLedger.load(downRun.id));
    assert.equal(downRes.isError, true, `${tool} in #officers must fail closed on audience outage`);
    assert.equal(downLedger.privacyClass(), undefined, `${tool} must not record downgraded privacy on outage`);
  }

  const genCtxRun = await openMessage(MEMBER, { shared: stack, dm: false, channel: generalChannel });
  const genCtxRes = await genCtxRun.call("read", "read_channel_context", {}, { callId: "gen-ctx" });
  assert.equal(genCtxRes.status, 200);
  const genCtxLedger = new PrivacyLedger();
  await runTestEffect(stack.env.DB, genCtxLedger.load(genCtxRun.id));
  assert.equal(genCtxLedger.privacyClass(), undefined);
  genCtxLedger.knowPeople(["Sunmeadow"]);
  assert.deepEqual(genCtxLedger.officerLeaks("Sunmeadow"), []);

  const genImgRun = await openMessage(MEMBER, { shared: stack, dm: false, channel: generalChannel });
  const genImgRes = await genImgRun.call("read", "earlier_images", {}, { callId: "gen-img" });
  assert.equal(genImgRes.status, 200);
  const genImgLedger = new PrivacyLedger();
  await runTestEffect(stack.env.DB, genImgLedger.load(genImgRun.id));
  assert.equal(genImgLedger.privacyClass(), undefined);
  genImgLedger.knowPeople(["Sunmeadow"]);
  assert.deepEqual(genImgLedger.officerLeaks("Sunmeadow"), []);
});

test("dual-mode raid_schedule, raid_roster, and guild_runs record officer privacy in officer mode and preserve member mode", async t => {
  const officersChannel = fixtureId("channel.officers-chat");
  const generalChannel = fixtureId("channel.general");
  const base = await openMessage(OFFICER, { dm: false, channel: officersChannel });
  t.after(() => base.stack.close());
  const { stack } = base;

  const stores = new Map<string, EventStore>();

  const eventsNs: EventNamespace = {
    getByName(id) {
      let store = stores.get(id);

      if (store === undefined) {
        store = new EventStore(sqliteEventSql(new DatabaseSync(":memory:")));
        stores.set(id, store);
      }

      const active = store;

      return {
        peekCreate: async (eventId, input, creatorId, seriesId) => active.peekCreate(eventId, input, creatorId, seriesId),
        create: async (eventId, input, creatorId, now, seriesId) => active.create(eventId, input, creatorId, now, seriesId),
        read: async () => active.read(),
        signup: async (...args) => active.signup(...args),
        edit: async (...args) => active.edit(...args),
        transition: async (...args) => active.transition(...args),
        remove: async () => ({ removed: true }),
        wake: async () => undefined,
      };
    },
  };

  Object.assign(stack.env, { EVENT_OBJECT: eventsNs });

  const nowMs = Date.parse(stack.now);
  const isoAfterHours = (hours: number) => new Date(nowMs + hours * 3_600_000).toISOString();
  const publicStart = isoAfterHours(24);
  const publicEnd = isoAfterHours(26);
  const heldUntil = isoAfterHours(48);
  const heldStart = isoAfterHours(72);
  const heldEnd = isoAfterHours(74);
  const draftStart = isoAfterHours(240);
  const draftEnd = isoAfterHours(241);

  stack.database.prepare(
    "INSERT INTO raids (id, title, starts_at, ends_at, instance, size, held_until) VALUES (9301, 'Public Karazhan Night', ?, ?, 'Karazhan', 10, NULL)",
  ).run(publicStart, publicEnd);

  stack.database.prepare(
    "INSERT INTO raids (id, title, starts_at, ends_at, instance, size, held_until) VALUES (9302, 'Secret Obsidian Council Operation', ?, ?, 'Gruul', 25, ?)",
  ).run(heldStart, heldEnd, heldUntil);

  stack.database.prepare("UPDATE members SET display_name = 'Starweaver' WHERE id = ?").run(MEMBER);
  stack.database.prepare("UPDATE characters SET first_name = 'Starweaver', last_name = '' WHERE member_id = ? AND is_main = 1").run(MEMBER);
  const mainChar = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.Finite }))(stack.database.prepare("SELECT id FROM characters WHERE member_id = ? AND is_main = 1").get(MEMBER));

  stack.database.prepare(
    "INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (9301, ?, ?, 'in', ?)",
  ).run(MEMBER, mainChar.id, stack.now);

  stack.database.prepare(
    "INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (9302, ?, ?, 'in', ?)",
  ).run(MEMBER, mainChar.id, stack.now);

  const draftId = "0123456789abcdef";

  stack.database.prepare(
    "INSERT INTO event_index (id, channel_id, starts_at, status, created_at, ends_at, publish_at, indexed_version, work_due_at) VALUES (?, ?, ?, 'draft', ?, ?, NULL, 1, 0)",
  ).run(draftId, generalChannel, draftStart, stack.now, draftEnd);

  await eventsNs.getByName(draftId).create(
    draftId,
    decodeEventInput({ kind: "general", status: "draft", title: "Secret Council Summit Meeting", description: "Private officer draft", startsAt: draftStart, endsAt: draftEnd, timeZone: "America/Chicago", channelId: generalChannel, options: [{ id: "yes", label: "Yes", capacity: null }], capacity: null }),
    OFFICER,
    stack.now,
  );

  const offSchedRun = await openMessage(OFFICER, { shared: stack, dm: false, channel: officersChannel });
  const offSched = await offSchedRun.call("read", "raid_schedule", { limit: 10 }, { callId: "off-sched" });
  assert.equal(offSched.status, 200);
  assert.match(offSched.text, /Secret Obsidian Council Operation/u);
  const offSchedLedger = new PrivacyLedger();
  await runTestEffect(stack.env.DB, offSchedLedger.load(offSchedRun.id));
  assert.equal(offSchedLedger.privacyClass(), "officer");
  assert.equal(offSchedLedger.readPrivacyClass(), "officer");
  assert.ok(offSchedLedger.officerLeaks("Secret Obsidian Council Operation").length > 0);
  const blockedGif = await offSchedRun.call("write", "post_gif", { phrase: "Secret Obsidian Council Operation" }, { callId: "off-sched-gif" });
  assert.match(blockedGif.text, /officer records/u);

  const offRosterRun = await openMessage(OFFICER, { shared: stack, dm: false, channel: officersChannel });
  const offRoster = await offRosterRun.call("read", "raid_roster", { raid: 9302 }, { callId: "off-roster" });
  assert.equal(offRoster.status, 200);
  assert.match(offRoster.text, /Starweaver/u);
  const offRosterLedger = new PrivacyLedger();
  await runTestEffect(stack.env.DB, offRosterLedger.load(offRosterRun.id));
  assert.equal(offRosterLedger.privacyClass(), "officer");
  assert.equal(offRosterLedger.readPrivacyClass(), "officer");
  offRosterLedger.knowPeople(["Starweaver"]);
  assert.deepEqual(offRosterLedger.officerLeaks("Starweaver"), ["starweaver"]);

  const offRunsRun = await openMessage(OFFICER, { shared: stack, dm: false, channel: officersChannel });
  const offRuns = await offRunsRun.call("read", "guild_runs", { period: "drafts" }, { callId: "off-runs" });
  assert.equal(offRuns.status, 200);
  assert.match(offRuns.text, /Secret Council Summit Meeting/u);
  const offRunsLedger = new PrivacyLedger();
  await runTestEffect(stack.env.DB, offRunsLedger.load(offRunsRun.id));
  assert.equal(offRunsLedger.privacyClass(), "officer");
  assert.equal(offRunsLedger.readPrivacyClass(), "officer");
  assert.ok(offRunsLedger.officerLeaks("Secret Council Summit Meeting").length > 0);

  const memSchedRun = await openMessage(MEMBER, { shared: stack, dm: false, channel: generalChannel });
  const memSched = await memSchedRun.call("read", "raid_schedule", { limit: 10 }, { callId: "mem-sched" });
  assert.equal(memSched.status, 200);
  assert.doesNotMatch(memSched.text, /Secret Obsidian Council Operation/u);
  const memSchedLedger = new PrivacyLedger();
  await runTestEffect(stack.env.DB, memSchedLedger.load(memSchedRun.id));
  assert.equal(memSchedLedger.privacyClass(), undefined);

  const memRosterRun = await openMessage(MEMBER, { shared: stack, dm: false, channel: generalChannel });
  const memRoster = await memRosterRun.call("read", "raid_roster", { raid: 9301 }, { callId: "mem-roster" });
  assert.equal(memRoster.status, 200);
  const memRosterLedger = new PrivacyLedger();
  await runTestEffect(stack.env.DB, memRosterLedger.load(memRosterRun.id));
  assert.equal(memRosterLedger.privacyClass(), "member");
  memRosterLedger.knowPeople(["Starweaver"]);
  assert.deepEqual(memRosterLedger.officerLeaks("Starweaver"), []);

  const memRunsRun = await openMessage(MEMBER, { shared: stack, dm: false, channel: generalChannel });
  const memRuns = await memRunsRun.call("read", "guild_runs", {}, { callId: "mem-runs" });
  assert.equal(memRuns.status, 200);
  const memRunsLedger = new PrivacyLedger();
  await runTestEffect(stack.env.DB, memRunsLedger.load(memRunsRun.id));
  assert.equal(memRunsLedger.privacyClass(), "member");
  assert.deepEqual(memRunsLedger.officerLeaks("Secret Council Summit Meeting"), []);
});

test("nested D1Failed(D1Failed(LeaseLost)) and media intake LeaseLost return HTTP 409", async t => {
  const officersChannel = fixtureId("channel.officers-chat");
  const base = await openMessage(OFFICER, { dm: false, channel: officersChannel });
  t.after(() => base.stack.close());
  const { stack } = base;

  const nestedLease = () => new D1Failed({
    operation: "test.outer",
    cause: new D1Failed({ operation: "test.inner", cause: new LeaseLost("The run is closed.") }),
  });

  const nestedAudienceLoss: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    if (url.pathname.endsWith(`/guilds/${GUILD_ID}/channels`)) throw nestedLease();

    return stack.transport(input, init);
  };

  const audienceRun = await openMessage(OFFICER, { shared: stack, dm: false, channel: officersChannel });
  const audienceRes = await audienceRun.call("read", "guild_time_off", {}, { transport: nestedAudienceLoss });
  assert.equal(audienceRes.status, 409, "nested D1Failed(LeaseLost) during audience check must return HTTP 409");
  assert.match(audienceRes.text, /The run is closed\./u);

  const forumId = "702000000000000188";
  const postId = "702000000000000189";

  const officerOverwrites = [
    { id: GUILD_ID, type: 0 as const, allow: "0", deny: view },
    { id: fixtureId("role.officer"), type: 0 as const, allow: viewAndHistory, deny: "0" },
  ];

  stack.sim.channels.push(
    { id: forumId, name: "nested-lease-forum", type: 15, parent_id: null, position: 188, topic: null, permission_overwrites: officerOverwrites },
    { id: postId, name: "nested-lease-post", type: 11, parent_id: forumId, position: 189, topic: null, permission_overwrites: officerOverwrites },
  );

  await runTestEffect(stack.env.DB, Effect.flatMap(StrategyStore, store => store.saveSetup({ forum_id: forumId }, OFFICER, stack.now)));

  const nestedExecLoss: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    if (url.pathname.endsWith(`/channels/${postId}`)) throw nestedLease();

    return stack.transport(input, init);
  };

  const execRun = await openMessage(OFFICER, { shared: stack, dm: false, channel: officersChannel });
  const execRes = await execRun.call("read", "read_strategy_post", { thread: postId }, { transport: nestedExecLoss });
  assert.equal(execRes.status, 409, "nested D1Failed(LeaseLost) during tool execution must return HTTP 409");
  assert.match(execRes.text, /The run is closed\./u);

  const dmEarlierRun = await openMessage(MEMBER, { shared: stack, dm: true });

  const intakeWrappedLoss: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    if (url.pathname.endsWith(`/messages/${dmEarlierRun.id}`)) throw nestedLease();

    return stack.transport(input, init);
  };

  const intakeWrappedRes = await dmEarlierRun.call("read", "earlier_images", {}, { transport: intakeWrappedLoss });
  assert.equal(intakeWrappedRes.status, 409, "earlier_images intake LeaseLost must return HTTP 409");
  assert.match(intakeWrappedRes.text, /The run is closed\./u);

  const dmDefectRun = await openMessage(MEMBER, { shared: stack, dm: true });
  const dmDefectToken = await signRunToken(RUN_TOKEN_SECRET, dmDefectRun.claims);

  const intakeDieTransport = aroundDiscordFetch(
    withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()),
    (call, send) => call.url.includes(`/messages/${dmDefectRun.id}`)
      ? Effect.die(nestedLease())
      : send(call),
  );

  const intakeDefectRes = await runPrepared(
    stack.env,
    prepareAgentTool(
      new Request("https://tools.test/agent-tools/read/earlier_images", {
        method: "POST",
        headers: { authorization: `Bearer ${dmDefectToken}` },
        body: JSON.stringify({ callId: "intake-lease-defect", arguments: "{}" }),
      }),
      stack.env,
      intakeDieTransport,
      new Date().toISOString(),
    ),
  );

  assert.equal(intakeDefectRes.status, 409, "earlier_images intake LeaseLost defect must return HTTP 409");

  const dmFileRun = await openMessage(MEMBER, {
    shared: stack,
    dm: true,
    attachments: [{ url: "https://cdn.discordapp.com/attachments/1/2/note.txt", filename: "note.txt", content_type: "text/plain", size: 50 }],
  });

  const fileIntakeLoss: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    if (url.pathname.endsWith(`/messages/${dmFileRun.id}`)) throw new LeaseLost("The run is closed.");

    return stack.transport(input, init);
  };

  const fileIntakeRes = await dmFileRun.call("read", "read_source", { handle: "file1" }, { transport: fileIntakeLoss });
  assert.equal(fileIntakeRes.status, 409, "read_source intake LeaseLost must return HTTP 409");
  assert.match(fileIntakeRes.text, /The run is closed\./u);
});

test("nested LeaseLost across channel reads, admin steps, replied media intake, look_at_image, create_poll, and guild_crafts returns HTTP 409", async t => {
  const officersChannel = fixtureId("channel.officers-chat");
  const generalChannel = fixtureId("channel.general");
  const base = await openMessage(OFFICER, { dm: false, channel: officersChannel });
  t.after(() => base.stack.close());
  const { stack } = base;

  const nestedLease = () => new D1Failed({
    operation: "test.outer",
    cause: new D1Failed({ operation: "test.inner", cause: new LeaseLost("The run is closed.") }),
  });

  const ctxRun = await openMessage(OFFICER, { shared: stack, dm: false, channel: officersChannel });

  const ctxLoss: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    if (url.pathname.endsWith(`/channels/${officersChannel}/messages`)) throw nestedLease();

    return stack.transport(input, init);
  };

  const ctxRes = await ctxRun.call("read", "read_channel_context", {}, { transport: ctxLoss });
  assert.equal(ctxRes.status, 409, "read_channel_context nested LeaseLost must return HTTP 409");
  assert.match(ctxRes.text, /The run is closed\./u);

  const adminRun = await openMessage(OFFICER, { shared: stack, dm: false, channel: officersChannel });

  const adminStepLoss: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    if ((init?.method ?? "GET") === "POST" && url.pathname.endsWith(`/guilds/${GUILD_ID}/channels`)) throw nestedLease();

    return stack.transport(input, init);
  };

  const adminRes = await adminRun.call("write", "channel_create", { name: "lease-stop-check", type: "text" }, { transport: adminStepLoss });
  assert.equal(adminRes.status, 409, "channel_create nested LeaseLost during step execution must return HTTP 409");
  assert.match(adminRes.text, /The run is closed\./u);

  const repliedId = stack.sim.say(generalChannel, MEMBER, "see attached", {
    attachments: [
      { url: "https://cdn.discordapp.com/attachments/1/2/plan.txt", filename: "plan.txt", content_type: "text/plain", size: 40 },
      { url: "https://cdn.discordapp.com/attachments/1/2/map.png", filename: "map.png", content_type: "image/png", size: 80 },
    ],
  });

  const repliedLoss: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    if (url.pathname.endsWith(`/channels/${generalChannel}/messages/${repliedId}`)) throw nestedLease();

    return stack.transport(input, init);
  };

  for (const [tool, handle] of [["read_source", "file1"], ["look_at_image", "image1"]] as const) {
    const repliedRun = await openMessage(MEMBER, { shared: stack, dm: false, channel: generalChannel, text: "check that" });
    stack.database.prepare("UPDATE bot_requests SET reference_id = ? WHERE message_id = ?").run(repliedId, repliedRun.id);
    const res = await repliedRun.call("read", tool, { handle }, { transport: repliedLoss });
    assert.equal(res.status, 409, `${tool} replied message intake LeaseLost must return HTTP 409`);
    assert.match(res.text, /The run is closed\./u);
  }

  const tinyPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );

  const pngUrl = "https://cdn.discordapp.com/attachments/1/2/tiny.png";

  const pngTransport: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);

    if (url === pngUrl) return new Response(tinyPng, { status: 200, headers: { "content-type": "image/png" } });

    return stack.transport(input, init);
  };

  const lookJudgeRun = await openMessage(MEMBER, {
    shared: stack,
    dm: true,
    attachments: [{ url: pngUrl, filename: "tiny.png", content_type: "image/png", size: tinyPng.byteLength }],
  });

  const originalAi = stack.env.AI;
  const originalPi = stack.env.PI_AGENT;

  try {
    Object.assign(stack.env, {
      AI: {
        ...originalAi,
        async run() {
          throw nestedLease();
        },
      },
    });

    const judgeRes = await lookJudgeRun.call("read", "look_at_image", { handle: "image1" }, { transport: pngTransport });
    assert.equal(judgeRes.status, 409, "look_at_image judge nested LeaseLost must return HTTP 409");
    assert.match(judgeRes.text, /The run is closed\./u);

    const lookPiRun = await openMessage(MEMBER, {
      shared: stack,
      dm: true,
      attachments: [{ url: pngUrl, filename: "tiny.png", content_type: "image/png", size: tinyPng.byteLength }],
    });

    Object.assign(stack.env, {
      AI: {
        ...originalAi,
        async run(model: string) {
          if (String(model).includes("clef")) {
            return { result: { answers: { level: { score: 0.05, confidence: 0.95, probabilities: { "0": 0.95, "1": 0.05 } } } } };
          }

          throw nestedLease();
        },
      },
      PI_AGENT: {
        ...originalPi,
        async describeImage() {
          throw nestedLease();
        },
      },
    });

    const piRes = await lookPiRun.call("read", "look_at_image", { handle: "image1" }, { transport: pngTransport });
    assert.equal(piRes.status, 409, "look_at_image PI describeImage nested LeaseLost must return HTTP 409");
    assert.match(piRes.text, /The run is closed\./u);

    const lookVisionRun = await openMessage(MEMBER, {
      shared: stack,
      dm: true,
      attachments: [{ url: pngUrl, filename: "tiny.png", content_type: "image/png", size: tinyPng.byteLength }],
    });

    Object.assign(stack.env, {
      PI_AGENT: {
        ...originalPi,
        describeImage: undefined,
      },
    });

    const visionRes = await lookVisionRun.call("read", "look_at_image", { handle: "image1" }, { transport: pngTransport });
    assert.equal(visionRes.status, 409, "look_at_image vision fallback nested LeaseLost must return HTTP 409");
    assert.match(visionRes.text, /The run is closed\./u);
  } finally {
    Object.assign(stack.env, { AI: originalAi, PI_AGENT: originalPi });
  }

  const pollRun = await openMessage(MEMBER, { shared: stack, dm: false, channel: generalChannel });

  const pollLoss: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    if ((init?.method ?? "GET") === "POST" && url.pathname.endsWith(`/channels/${generalChannel}/messages`)) throw nestedLease();

    return stack.transport(input, init);
  };

  const pollRes = await pollRun.call("write", "create_poll", { question: "Which raid?", answers: ["Hyjal", "BT"], durationHours: 24, multiselect: false }, { transport: pollLoss });
  assert.equal(pollRes.status, 409, "create_poll nested LeaseLost must return HTTP 409");
  assert.match(pollRes.text, /The run is closed\./u);

  const craftsRun = await openMessage(MEMBER, { shared: stack, dm: true });
  const originalDb = stack.env.DB;

  try {
    const wrappedDb: typeof originalDb = {
      prepare(sql: string) {
        if (sql.includes("addon_character_crafts")) {
          throw nestedLease();
        }

        return originalDb.prepare(sql);
      },
      batch: statements => originalDb.batch !== undefined ? originalDb.batch(statements) : Promise.resolve([]),
    };

    Object.assign(stack.env, { DB: wrappedDb });

    const craftsRes = await craftsRun.call("read", "guild_crafts", { query: "Flask" });
    assert.equal(craftsRes.status, 409, "guild_crafts nested LeaseLost must return HTTP 409");
    assert.match(craftsRes.text, /The run is closed\./u);
  } finally {
    Object.assign(stack.env, { DB: originalDb });
  }
});

test("officer-channel replied image1, own file1, and replied link1 taint PrivacyLedger as officer and block post_gif leaks", async t => {
  const officersChannel = fixtureId("channel.officers-chat");
  const generalChannel = fixtureId("channel.general");
  const otherOfficer = fixtureId("member.m03");
  const cdn = "https://cdn.discordapp.com/attachments/1/2";
  const docUrl = "https://docs.google.com/document/d/1234567890abcdef/edit";
  const base = await openMessage(OFFICER, { dm: false, channel: officersChannel });
  t.after(() => base.stack.close());
  const { stack } = base;

  const repliedImageId = stack.sim.say(officersChannel, otherOfficer, "look at this screenshot", {
    attachments: [{ url: `${cdn}/replied-officer.png`, filename: "replied-officer.png", content_type: "image/png", size: 100 }],
  });

  const repliedLinkId = stack.sim.say(officersChannel, otherOfficer, `review this doc ${docUrl}`);

  const mediaTransport: typeof fetch = async (input, init) => {
    const url = new URL(new Request(input, init).url);

    if (url.hostname === "cdn.discordapp.com") {
      if (url.pathname.endsWith(".png")) return new Response(PNG_BYTES, { headers: { "content-type": "image/png" } });

      if (url.pathname.endsWith("own-officer.txt")) {
        return new Response("Silverthorn secret disciplinary review notes", { headers: { "content-type": "text/plain" } });
      }

      return new Response("Sunmeadow public tavern menu notes", { headers: { "content-type": "text/plain" } });
    }

    if (url.hostname === "docs.google.com" && url.pathname.includes("1234567890abcdef")) {
      return new Response("Amberwatch private council strategy document", { headers: { "content-type": "text/plain" } });
    }

    return stack.transport(input, init);
  };

  const piAgent = stack.env.PI_AGENT;
  const originalDescribe = piAgent?.describeImage;

  if (piAgent !== undefined) {
    Object.assign(piAgent, {
      describeImage: async () => ({ status: "done", text: "Confidential Nightbreeze officer audit diagram" }),
    });
  }

  t.after(() => {
    if (piAgent !== undefined) Object.assign(piAgent, { describeImage: originalDescribe });
  });

  const imageRun = await openMessage(OFFICER, { shared: stack, dm: false, channel: officersChannel, text: "what is in that screenshot?" });
  stack.database.prepare("UPDATE bot_requests SET reference_id = ? WHERE message_id = ?").run(repliedImageId, imageRun.id);
  const imageRes = await imageRun.call("read", "look_at_image", { handle: "image1" }, { callId: "off-img1", transport: mediaTransport });
  assert.equal(imageRes.status, 200);
  assert.match(imageRes.text, /Nightbreeze/u);
  const imageLedger = new PrivacyLedger();
  await runTestEffect(stack.env.DB, imageLedger.load(imageRun.id));
  assert.equal(imageLedger.privacyClass(), "officer");
  assert.equal(imageLedger.readPrivacyClass(), "officer");
  const blockedImageGif = await imageRun.call("write", "post_gif", { phrase: "Confidential Nightbreeze officer audit diagram" }, { callId: "off-img1-gif", transport: mediaTransport });
  assert.match(blockedImageGif.text, /officer records/u);

  const ownFileRun = await openMessage(OFFICER, {
    shared: stack,
    dm: false,
    channel: officersChannel,
    text: "read my attached notes",
    attachments: [{ url: `${cdn}/own-officer.txt`, filename: "own-officer.txt", content_type: "text/plain", size: 100 }],
  });

  const ownFileRes = await ownFileRun.call("read", "read_source", { handle: "file1" }, { callId: "off-own-file1", transport: mediaTransport });
  assert.equal(ownFileRes.status, 200);
  assert.match(ownFileRes.text, /Silverthorn/u);
  const ownFileLedger = new PrivacyLedger();
  await runTestEffect(stack.env.DB, ownFileLedger.load(ownFileRun.id));
  assert.equal(ownFileLedger.privacyClass(), "officer");
  assert.equal(ownFileLedger.readPrivacyClass(), "officer");
  const blockedFileGif = await ownFileRun.call("write", "post_gif", { phrase: "Silverthorn secret disciplinary review notes" }, { callId: "off-own-file1-gif", transport: mediaTransport });
  assert.match(blockedFileGif.text, /officer records/u);

  const linkRun = await openMessage(OFFICER, { shared: stack, dm: false, channel: officersChannel, text: "summarize that link" });
  stack.database.prepare("UPDATE bot_requests SET reference_id = ? WHERE message_id = ?").run(repliedLinkId, linkRun.id);
  const linkRes = await linkRun.call("read", "read_source", { handle: "link1" }, { callId: "off-link1", transport: mediaTransport });
  assert.equal(linkRes.status, 200);
  assert.match(linkRes.text, /Amberwatch/u);
  const linkLedger = new PrivacyLedger();
  await runTestEffect(stack.env.DB, linkLedger.load(linkRun.id));
  assert.equal(linkLedger.privacyClass(), "officer");
  assert.equal(linkLedger.readPrivacyClass(), "officer");
  const blockedLinkGif = await linkRun.call("write", "post_gif", { phrase: "Amberwatch private council strategy document" }, { callId: "off-link1-gif", transport: mediaTransport });
  assert.match(blockedLinkGif.text, /officer records/u);

  const genOwnFileRun = await openMessage(MEMBER, {
    shared: stack,
    dm: false,
    channel: generalChannel,
    text: "read my general file",
    attachments: [{ url: `${cdn}/member-own.txt`, filename: "member-own.txt", content_type: "text/plain", size: 100 }],
  });

  const genOwnFileRes = await genOwnFileRun.call("read", "read_source", { handle: "file1" }, { callId: "gen-own-file1", transport: mediaTransport });
  assert.equal(genOwnFileRes.status, 200);
  const genOwnFileLedger = new PrivacyLedger();
  await runTestEffect(stack.env.DB, genOwnFileLedger.load(genOwnFileRun.id));
  assert.equal(genOwnFileLedger.privacyClass(), undefined);
});

test("held raid_plan and mark_boss_ready block non-officers and public channels, while officers in #officers or DM and held create_run/edit_run record officer taint", async t => {
  const generalChannel = fixtureId("channel.general");
  const officersChannel = fixtureId("channel.officers-chat");
  const base = await openMessage(OFFICER, { dm: false, channel: generalChannel });
  t.after(() => base.stack.close());
  const { stack } = base;

  const stores = new Map<string, EventStore>();

  const eventsNs: EventNamespace = {
    getByName(id) {
      let store = stores.get(id);

      if (store === undefined) {
        store = new EventStore(sqliteEventSql(new DatabaseSync(":memory:")));
        stores.set(id, store);
      }

      const active = store;

      return {
        peekCreate: async (eventId, input, creatorId, seriesId) => active.peekCreate(eventId, input, creatorId, seriesId),
        create: async (eventId, input, creatorId, now, seriesId) => active.create(eventId, input, creatorId, now, seriesId),
        read: async () => active.read(),
        signup: async (...args) => active.signup(...args),
        edit: async (...args) => active.edit(...args),
        transition: async (...args) => active.transition(...args),
        remove: async () => ({ removed: true }),
        wake: async () => undefined,
      };
    },
  };

  const officialRaidsChannel = "702000000000000941";
  const postAllow = String((1n << 10n) | (1n << 11n) | (1n << 14n) | (1n << 16n) | (1n << 34n) | (1n << 35n) | (1n << 38n));
  stack.sim.channels.push({ id: officialRaidsChannel, name: "official-raids", type: 0, parent_id: null, position: 941, topic: null, permission_overwrites: [{ id: GUILD_ID, type: 0, allow: postAllow, deny: "0" }] });
  Object.assign(stack.env, { EVENT_OBJECT: eventsNs, DISCORD_RAID_SIGNUPS_CHANNEL_ID: officialRaidsChannel });

  const offsetIso = (days: number, hours = 0): string =>
    new Date(Date.parse(stack.now) + (days * 24 + hours) * 3_600_000).toISOString();

  const offsetDate = (days: number): string => offsetIso(days).slice(0, 10);

  stack.database.prepare(
    "INSERT INTO raids (id, title, starts_at, ends_at, instance, size, held_until) VALUES (9401, 'Held Archimonde Strategy Night', ?, ?, 'Hyjal', 25, ?)",
  ).run(offsetIso(3, 2), offsetIso(3, 4), offsetIso(2));

  const officerChar = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.Finite }))(stack.database.prepare("SELECT id FROM characters WHERE member_id = ? AND is_main = 1").get(OFFICER));
  const memberChar = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.Finite }))(stack.database.prepare("SELECT id FROM characters WHERE member_id = ? AND is_main = 1").get(MEMBER));

  stack.database.prepare(
    "INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (9401, ?, ?, 'in', ?)",
  ).run(OFFICER, officerChar.id, stack.now);

  stack.database.prepare(
    "INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (9401, ?, ?, 'in', ?)",
  ).run(MEMBER, memberChar.id, stack.now);

  stack.database.prepare(
    "INSERT INTO raid_bosses (raid_id, boss, position, status) VALUES (9401, 'Archimonde', 1, 'progress')",
  ).run();

  stack.database.prepare(
    "INSERT INTO prep_boss_threads (raid_id, boss, thread_id, message_id, created_at, updated_at) VALUES (9401, 'Archimonde', '700000000000009401', '700000000000009402', ?, ?)",
  ).run(stack.now, stack.now);

  stack.database.prepare(
    "INSERT INTO assignments (raid_id, boss, member_id, role_text, thread_id) VALUES (9401, 'Archimonde', ?, 'Coordinate shadowflame soak rotation', '700000000000009401')",
  ).run(OFFICER);

  stack.database.prepare(
    "INSERT INTO assignments (raid_id, boss, member_id, role_text, thread_id) VALUES (9401, 'Archimonde', ?, 'Handle outer decurse lane', '700000000000009401')",
  ).run(MEMBER);

  const memberGeneral = await openMessage(MEMBER, { shared: stack, dm: false, channel: generalChannel });
  const memberPlanById = await memberGeneral.call("read", "raid_plan", { raid: 9401, boss: "Archimonde" }, { callId: "member-held-id-boss", now: stack.now });
  assert.equal(memberPlanById.status, 200);
  assert.doesNotMatch(memberPlanById.text, /Handle outer decurse lane|700000000000009401/u);
  assert.equal(Schema.decodeUnknownSync(looseStruct({ plan: Schema.Null }))(JSON.parse(memberPlanById.text)).plan, null);

  const memberPlanByBoss = await memberGeneral.call("read", "raid_plan", { boss: "Archimonde" }, { callId: "member-held-boss", now: stack.now });
  assert.equal(memberPlanByBoss.status, 200);
  assert.doesNotMatch(memberPlanByBoss.text, /Handle outer decurse lane|700000000000009401/u);
  assert.equal(Schema.decodeUnknownSync(looseStruct({ plan: Schema.Null }))(JSON.parse(memberPlanByBoss.text)).plan, null);

  const memberReady = await memberGeneral.call("write", "mark_boss_ready", { boss: "Archimonde" }, { callId: "member-held-ready", now: stack.now });
  assert.equal(memberReady.status, 200);
  assert.match(memberReady.text, /"error"/u);
  assert.equal(
    Schema.decodeUnknownSync(Schema.Struct({ read_at: Schema.NullOr(Schema.String) }))(
      stack.database.prepare("SELECT read_at FROM assignments WHERE raid_id = 9401 AND boss = 'Archimonde' AND member_id = ?").get(MEMBER),
    ).read_at,
    null,
  );

  const memberDm = await openMessage(MEMBER, { shared: stack, dm: true });
  const memberDmPlan = await memberDm.call("read", "raid_plan", { raid: 9401, boss: "Archimonde" }, { callId: "member-dm-held-boss", now: stack.now });
  assert.doesNotMatch(memberDmPlan.text, /Handle outer decurse lane|700000000000009401/u);

  const officerGeneral = await openMessage(OFFICER, { shared: stack, dm: false, channel: generalChannel });
  const officerGeneralRaid = await officerGeneral.call("read", "raid_plan", { raid: 9401 }, { callId: "officer-general-held-raid", now: stack.now });
  assert.match(officerGeneralRaid.text, /"error"/u);
  const officerGeneralById = await officerGeneral.call("read", "raid_plan", { raid: 9401, boss: "Archimonde" }, { callId: "officer-general-held-id-boss", now: stack.now });
  assert.doesNotMatch(officerGeneralById.text, /Coordinate shadowflame soak rotation|700000000000009401/u);
  assert.equal(Schema.decodeUnknownSync(looseStruct({ plan: Schema.Null }))(JSON.parse(officerGeneralById.text)).plan, null);
  const officerGeneralByBoss = await officerGeneral.call("read", "raid_plan", { boss: "Archimonde" }, { callId: "officer-general-held-boss", now: stack.now });
  assert.doesNotMatch(officerGeneralByBoss.text, /Coordinate shadowflame soak rotation|700000000000009401/u);
  assert.equal(Schema.decodeUnknownSync(looseStruct({ plan: Schema.Null }))(JSON.parse(officerGeneralByBoss.text)).plan, null);
  const officerGeneralReady = await officerGeneral.call("write", "mark_boss_ready", { boss: "Archimonde" }, { callId: "officer-general-held-ready", now: stack.now });
  assert.match(officerGeneralReady.text, /"error"/u);
  assert.equal(
    Schema.decodeUnknownSync(Schema.Struct({ read_at: Schema.NullOr(Schema.String) }))(
      stack.database.prepare("SELECT read_at FROM assignments WHERE raid_id = 9401 AND boss = 'Archimonde' AND member_id = ?").get(OFFICER),
    ).read_at,
    null,
  );
  const officerGeneralLedger = new PrivacyLedger();
  await runTestEffect(stack.env.DB, officerGeneralLedger.load(officerGeneral.id));
  assert.notEqual(officerGeneralLedger.privacyClass(), "officer");

  const prepRun = await openMessage(OFFICER, { shared: stack, dm: false, channel: officersChannel });
  const prepRes = await prepRun.call("read", "raid_plan", { boss: "Archimonde" }, { callId: "held-boss-plan", now: stack.now });
  assert.equal(prepRes.status, 200);
  assert.match(prepRes.text, /Coordinate shadowflame soak rotation/u);
  const prepLedger = new PrivacyLedger();
  await runTestEffect(stack.env.DB, prepLedger.load(prepRun.id));
  assert.equal(prepLedger.privacyClass(), "officer");
  const blockedPrepGif = await prepRun.call("write", "post_gif", { phrase: "Coordinate shadowflame soak rotation" }, { callId: "held-boss-gif", now: stack.now });
  assert.match(blockedPrepGif.text, /officer records/u);

  const prepDmRun = await openMessage(OFFICER, { shared: stack, dm: true });
  const prepDmRes = await prepDmRun.call("read", "raid_plan", { raid: 9401, boss: "Archimonde" }, { callId: "held-dm-boss-plan", now: stack.now });
  assert.equal(prepDmRes.status, 200);
  assert.match(prepDmRes.text, /Coordinate shadowflame soak rotation/u);
  const prepDmLedger = new PrivacyLedger();
  await runTestEffect(stack.env.DB, prepDmLedger.load(prepDmRun.id));
  assert.equal(prepDmLedger.privacyClass(), "officer");
  const officerDmReady = await prepDmRun.call("write", "mark_boss_ready", { boss: "Archimonde" }, { callId: "held-dm-boss-ready", now: stack.now });
  assert.equal(officerDmReady.status, 200);
  assert.match(officerDmReady.text, /"outcome":"ready"/u);
  assert.notEqual(
    Schema.decodeUnknownSync(Schema.Struct({ read_at: Schema.NullOr(Schema.String) }))(
      stack.database.prepare("SELECT read_at FROM assignments WHERE raid_id = 9401 AND boss = 'Archimonde' AND member_id = ?").get(OFFICER),
    ).read_at,
    null,
  );

  const createRun = await openMessage(OFFICER, { shared: stack, dm: false, channel: generalChannel });

  const created = await createRun.call("write", "create_run", {
    kind: "raid",
    title: "Held Council Briefing",
    date: offsetDate(20),
    time: "20:00",
    timeZone: "America/Chicago",
    postDate: offsetDate(19),
    postTime: "12:00",
    raidSize: 10,
    official: true,
  }, { callId: "held-create-run", now: stack.now });

  assert.equal(created.status, 200, created.text);
  assert.equal(created.isError, false, created.text);
  assert.ok(created.text.includes('"run"'), created.text);

  const createdBody = Schema.decodeUnknownSync(looseStruct({
    run: looseStruct({ eventId: Schema.String, version: Schema.Finite, held: Schema.Boolean }),
  }))(JSON.parse(created.text));

  assert.equal(createdBody.run.held, true);
  const createLedger = new PrivacyLedger();
  await runTestEffect(stack.env.DB, createLedger.load(createRun.id));
  assert.equal(createLedger.privacyClass(), "officer");
  const blockedCreatePost = await createRun.call("write", "post_to_channel", { channel: "general", text: "Schedule note" }, { callId: "held-create-post", now: stack.now });
  assert.match(blockedCreatePost.text, /officer records/u);

  const editRun = await openMessage(OFFICER, { shared: stack, dm: false, channel: generalChannel });

  const edited = await editRun.call("write", "edit_run", {
    eventId: createdBody.run.eventId,
    version: createdBody.run.version,
    title: "Updated Held Council Briefing",
  }, { callId: "held-edit-run", now: stack.now });

  assert.equal(edited.status, 200);
  assert.match(edited.text, /Updated Held Council Briefing/u);
  const editLedger = new PrivacyLedger();
  await runTestEffect(stack.env.DB, editLedger.load(editRun.id));
  assert.equal(editLedger.privacyClass(), "officer");
  const blockedEditPost = await editRun.call("write", "post_to_channel", { channel: "general", text: "Edited note" }, { callId: "held-edit-post", now: stack.now });
  assert.match(blockedEditPost.text, /officer records/u);
});

test("cancel_run({ raid, reason }) on a held raid records officer taint and blocks post_to_channel and post_gif leaks", async t => {
  const officersChannel = fixtureId("channel.officers-chat");
  const membersChannel = "702000000000000951";
  const base = await openMessage(OFFICER, { dm: false, channel: officersChannel });
  t.after(() => base.stack.close());
  const { stack } = base;

  const memberOverwrites = membersOnly(String((1n << 10n) | (1n << 11n) | (1n << 16n)));
  stack.sim.channels.push({ id: membersChannel, name: "members-lounge", type: 0, parent_id: null, position: 951, topic: null, permission_overwrites: memberOverwrites });

  const offsetIso = (days: number, hours = 0): string =>
    new Date(Date.parse(stack.now) + (days * 24 + hours) * 3_600_000).toISOString();

  stack.database.prepare(
    "INSERT INTO raids (id, title, starts_at, ends_at, instance, size, held_until) VALUES (9501, 'Secret Sunwell Vanguard Operation', ?, ?, 'Sunwell', 25, ?)",
  ).run(offsetIso(3, 2), offsetIso(3, 4), offsetIso(2));

  const cancelRun = await openMessage(OFFICER, { shared: stack, dm: false, channel: officersChannel });
  const cancelled = await cancelRun.call("write", "cancel_run", { raid: 9501, reason: "Roster shift" }, { callId: "held-cancel-by-id", now: stack.now });
  assert.equal(cancelled.status, 200, cancelled.text);
  assert.match(cancelled.text, /Cancelled held raid/u);

  const ledger = new PrivacyLedger();
  await runTestEffect(stack.env.DB, ledger.load(cancelRun.id));
  assert.equal(ledger.privacyClass(), "officer");
  const leakedPhrase = "Secret Sunwell Vanguard Operation";
  assert.ok(ledger.officerLeaks(leakedPhrase).length > 0);

  const blockedGif = await cancelRun.call("write", "post_gif", { phrase: leakedPhrase }, { callId: "held-cancel-gif", now: stack.now });
  assert.match(blockedGif.text, /officer records/u);

  const memberPreview = await openMessage(OFFICER, { shared: stack, dm: false, channel: membersChannel });
  stack.database.prepare("UPDATE agent_run_words SET request_id = ? WHERE request_id = ?").run(memberPreview.id, cancelRun.id);
  const blockedPost = await memberPreview.call("write", "post_to_channel", { channel: "members-lounge", text: "Raid update" }, { callId: "held-cancel-post", now: stack.now });
  assert.match(blockedPost.text, /officer records/u);
});

test("direct and nested LeaseLost return HTTP 409 with zero post-lease D1 writes or outbound retries across tool sites", async t => {
  const officersChannel = fixtureId("channel.officers-chat");
  const base = await openMessage(OFFICER, { dm: false, channel: officersChannel });
  t.after(() => base.stack.close());
  const { stack } = base;

  const nestedLease = () => new D1Failed({
    operation: "test.outer",
    cause: new D1Failed({ operation: "test.inner", cause: new LeaseLost("The run is closed.") }),
  });

  const wrappedLease = () => new Error("transport wrapped", { cause: nestedLease() });

  const withDbFault = async <A>(predicate: (sql: string) => boolean, run: () => Promise<A>): Promise<A> => {
    const realDb = stack.env.DB;

    const realBatch = realDb.batch?.bind(realDb);

    const failingDb: typeof realDb = realBatch === undefined
      ? {
        prepare(sql: string) {
          if (predicate(sql)) {
            const throwLease = async (): Promise<never> => { throw nestedLease(); };

            const stmt = {
              bind() { return stmt; },
              first: throwLease,
              all: throwLease,
              run: throwLease,
            };

            return stmt;
          }

          return realDb.prepare(sql);
        },
      }
      : {
        prepare(sql: string) {
          if (predicate(sql)) {
            const throwLease = async (): Promise<never> => { throw nestedLease(); };

            const stmt = {
              bind() { return stmt; },
              first: throwLease,
              all: throwLease,
              run: throwLease,
            };

            return stmt;
          }

          return realDb.prepare(sql);
        },
        batch: realBatch,
      };

    Object.assign(stack.env, { DB: failingDb });

    try {
      return await run();
    } finally {
      Object.assign(stack.env, { DB: realDb });
    }
  };

  {
    const webRun = await openMessage(MEMBER, { shared: stack, dm: true });
    const realAi = stack.env.AI;
    let leaseThrown = false;
    let postLeaseD1Writes = 0;
    const realDb = stack.env.DB;
    const realBatch = realDb.batch?.bind(realDb);

    const countPrepare: typeof realDb.prepare = (sql: string) => {
      const inner = realDb.prepare(sql);

      if (!/^\s*(?:INSERT|UPDATE|DELETE)\b/iu.test(sql)) return inner;

      const wrapStmt = (target: typeof inner): typeof inner => ({
        bind(...values) { return wrapStmt(target.bind(...values)); },
        first: () => target.first(),
        all: () => target.all(),
        run: () => {
          if (leaseThrown) postLeaseD1Writes += 1;

          return target.run();
        },
      });

      return wrapStmt(inner);
    };

    const countingDb: typeof realDb = realBatch === undefined
      ? { prepare: countPrepare }
      : {
        prepare: countPrepare,
        batch(statements) {
          if (leaseThrown) postLeaseD1Writes += 1;

          return realBatch(statements);
        },
      };

    Object.assign(stack.env, {
      AI: {
        ...realAi,
        async websearch() {
          leaseThrown = true;
          throw nestedLease();
        },
      },
      DB: countingDb,
    });

    try {
      const res = await webRun.call("read", "web_search", { query: "Black Lotus spawn locations" }, { callId: "lease-web-search", now: stack.now });
      assert.equal(res.status, 409, `web_search expected 409, got ${res.status}: ${res.text}`);
      assert.match(res.text, /The run is closed/u);
      assert.equal(postLeaseD1Writes, 0, "web_search must perform zero post-lease D1 writes");
      const saved = stack.database.prepare("SELECT result FROM web_search_requests WHERE request_id LIKE ?").get(`${webRun.id}.%`);
      assert.equal(saved?.result ?? null, null, "web_search must not write a result after lease loss");
      assert.equal(stack.toolCalls(webRun.id).length, 0, "web_search must leave zero trace rows after lease loss");
    } finally {
      Object.assign(stack.env, { AI: realAi, DB: realDb });
    }
  }

  {
    const dmRun = await openMessage(OFFICER, { shared: stack, dm: false, channel: officersChannel });

    const dmTransport: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));

      if (url.pathname.endsWith("/users/@me/channels")) throw nestedLease();

      return stack.transport(input, init);
    };

    const res = await dmRun.call("write", "manage_loot_addon", { action: "link" }, { callId: "lease-addon-dm", transport: dmTransport, now: stack.now });
    assert.equal(res.status, 409, `manage_loot_addon expected 409, got ${res.status}: ${res.text}`);
    assert.match(res.text, /The run is closed/u);
  }

  {
    const recipeD1Run = await openMessage(MEMBER, { shared: stack, dm: true });
    let wowheadCalls = 0;

    const trackingTransport: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));

      if (url.hostname.includes("wowhead.com")) wowheadCalls += 1;

      return stack.transport(input, init);
    };

    const res = await withDbFault(
      sql => sql.includes("addon_recipe_reagents"),
      () => recipeD1Run.call("read", "recipe_materials", { recipe: "Flask of the Titans" }, { callId: "lease-recipe-d1", transport: trackingTransport, now: stack.now }),
    );

    assert.equal(res.status, 409, `recipe_materials D1 expected 409, got ${res.status}: ${res.text}`);
    assert.equal(wowheadCalls, 0, "D1 lease loss in recipe_materials must not call Wowhead");
  }

  {
    const lookupRun = await openMessage(MEMBER, { shared: stack, dm: true });
    let wowheadAttempts = 0;

    const wowheadLeaseTransport: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));

      if (url.hostname.includes("wowhead.com")) {
        wowheadAttempts += 1;
        throw wrappedLease();
      }

      return stack.transport(input, init);
    };

    const started = Date.now();
    const res = await lookupRun.call("read", "game_lookup", { name: "Thunderfury" }, { callId: "lease-game-lookup", transport: wowheadLeaseTransport, now: stack.now });
    const elapsed = Date.now() - started;
    assert.equal(res.status, 409, `game_lookup expected 409, got ${res.status}: ${res.text}`);
    assert.equal(wowheadAttempts, 1, "Wowhead lease loss must not retry");
    assert.ok(elapsed < 250, `Wowhead lease loss must not sleep 300ms before failing (elapsed ${elapsed}ms)`);

    wowheadAttempts = 0;
    const recipeStarted = Date.now();
    const recipeRes = await lookupRun.call("read", "recipe_materials", { recipe: "Unknown Elixir" }, { callId: "lease-recipe-wowhead", transport: wowheadLeaseTransport, now: stack.now });
    const recipeElapsed = Date.now() - recipeStarted;
    assert.equal(recipeRes.status, 409, `recipe_materials Wowhead expected 409, got ${recipeRes.status}: ${recipeRes.text}`);
    assert.equal(wowheadAttempts, 1, "recipe_materials Wowhead lease loss must not retry");
    assert.ok(recipeElapsed < 250, `recipe_materials Wowhead lease loss must not sleep 300ms (elapsed ${recipeElapsed}ms)`);
  }

  {
    const ahRun = await openMessage(MEMBER, { shared: stack, dm: true });
    Object.assign(stack.env, { BLIZZARD_CLIENT_ID: "synthetic-blizz-id", BLIZZARD_CLIENT_SECRET: "synthetic-blizz-secret" });
    stack.database.prepare("INSERT OR REPLACE INTO ah_sync_state (id, snapshot_version, last_synced_at, last_slot, retry_at) VALUES (1, 'v-lease', ?, 0, 0)").run(stack.now);

    const ahWowheadLease: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));

      if (url.hostname.includes("wowhead.com")) throw wrappedLease();

      return stack.transport(input, init);
    };

    const priceRes = await ahRun.call("read", "ah_price", { item: "Black Lotus" }, { callId: "lease-ah-price", transport: ahWowheadLease, now: stack.now });
    assert.equal(priceRes.status, 409, `ah_price expected 409, got ${priceRes.status}: ${priceRes.text}`);

    const craftRes = await ahRun.call("read", "craft_cost", { recipe: "Elixir of Mongoose" }, { callId: "lease-craft-cost", transport: ahWowheadLease, now: stack.now });
    assert.equal(craftRes.status, 409, `craft_cost expected 409, got ${craftRes.status}: ${craftRes.text}`);
  }

  {
    const macroRun = await openMessage(MEMBER, { shared: stack, dm: true });

    const macroLease: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));

      if (url.hostname.includes("wowhead.com")) throw wrappedLease();

      return stack.transport(input, init);
    };

    const macroRes = await macroRun.call("read", "check_macro", { macro: "/cast Fireball" }, { callId: "lease-check-macro", transport: macroLease, now: stack.now });
    assert.equal(macroRes.status, 409, `check_macro expected 409, got ${macroRes.status}: ${macroRes.text}`);
  }

  {
    const fileRun = await openMessage(MEMBER, {
      shared: stack,
      dm: true,
      text: "Read this file https://example.com/guide",
      attachments: [
        { url: "https://cdn.discordapp.com/attachments/1/2/notes.txt", filename: "notes.txt", content_type: "text/plain" },
        { url: "https://cdn.discordapp.com/attachments/1/2/screen.png", filename: "screen.png", content_type: "image/png" },
      ],
    });

    const realBrowser = stack.env.BROWSER;

    Object.assign(stack.env, {
      BROWSER: {
        async quickAction() {
          throw wrappedLease();
        },
      },
    });

    const fileLeaseTransport: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));

      if (url.hostname === "cdn.discordapp.com") throw wrappedLease();

      return stack.transport(input, init);
    };

    try {
      const fileRes = await fileRun.call("read", "read_source", { handle: "file1" }, { callId: "lease-read-file", transport: fileLeaseTransport, now: stack.now });
      assert.equal(fileRes.status, 409, `read_source file1 expected 409, got ${fileRes.status}: ${fileRes.text}`);

      const linkRes = await fileRun.call("read", "read_source", { handle: "link1" }, { callId: "lease-read-link", now: stack.now });
      assert.equal(linkRes.status, 409, `read_source link1 expected 409, got ${linkRes.status}: ${linkRes.text}`);

      const imgRes = await fileRun.call("read", "look_at_image", { handle: "image1" }, { callId: "lease-look-image", transport: fileLeaseTransport, now: stack.now });
      assert.equal(imgRes.status, 409, `look_at_image image1 expected 409, got ${imgRes.status}: ${imgRes.text}`);
    } finally {
      Object.assign(stack.env, { BROWSER: realBrowser });
    }
  }

  {
    const reactRun = await openMessage(MEMBER, { shared: stack, dm: false, channel: fixtureId("channel.general") });

    const emojiLeaseTransport: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));

      if (url.pathname.endsWith(`/guilds/${GUILD_ID}/emojis`)) throw nestedLease();

      return stack.transport(input, init);
    };

    const reactRes = await reactRun.call("write", "react", { emoji: ":tiger:" }, { callId: "lease-react", transport: emojiLeaseTransport, now: stack.now });
    assert.equal(reactRes.status, 409, `react expected 409, got ${reactRes.status}: ${reactRes.text}`);
  }

  {
    const wclRun = await openMessage(MEMBER, { shared: stack, dm: true });
    Object.assign(stack.env, { WCL_CLIENT_ID: "synthetic-wcl-id", WCL_CLIENT_SECRET: "synthetic-wcl-secret", WCL_GUILD_ID: "12345" });

    const wclTokenD1Res = await withDbFault(
      sql => sql.includes("wcl_token"),
      () => wclRun.call("read", "wcl_search", { action: "guild", boss: "Archimonde", page: 1 }, { callId: "lease-wcl-token-d1", now: stack.now }),
    );

    assert.equal(wclTokenD1Res.status, 409, `wcl_search tokenFor D1 expected 409, got ${wclTokenD1Res.status}: ${wclTokenD1Res.text}`);

    const wclHttpLease: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));

      if (url.hostname.includes("warcraftlogs.com")) throw nestedLease();

      return stack.transport(input, init);
    };

    const wclHttpRes = await wclRun.call("read", "wcl_search", { action: "guild", boss: "Archimonde", page: 1 }, { callId: "lease-wcl-http", transport: wclHttpLease, now: stack.now });
    assert.equal(wclHttpRes.status, 409, `wcl_search wclHttp expected 409, got ${wclHttpRes.status}: ${wclHttpRes.text}`);
  }

  {
    const stores = new Map<string, EventStore>();

    const eventsNs: EventNamespace = {
      getByName(id) {
        let store = stores.get(id);

        if (store === undefined) {
          store = new EventStore(sqliteEventSql(new DatabaseSync(":memory:")));
          stores.set(id, store);
        }

        const active = store;

        return {
          peekCreate: async (eventId, input, creatorId, seriesId) => active.peekCreate(eventId, input, creatorId, seriesId),
          create: async (eventId, input, creatorId, now, seriesId) => active.create(eventId, input, creatorId, now, seriesId),
          read: async () => active.read(),
          signup: async (...args) => active.signup(...args),
          edit: async (...args) => active.edit(...args),
          transition: async (...args) => active.transition(...args),
          remove: async () => ({ removed: true }),
          wake: async () => undefined,
        };
      },
    };

    Object.assign(stack.env, { EVENT_OBJECT: eventsNs });
    const raidEventId = "fedcba9876543210";
    const generalChannel = fixtureId("channel.general");

    const offsetIso = (days: number, hours = 0): string =>
      new Date(Date.parse(stack.now) + (days * 24 + hours) * 3_600_000).toISOString();

    await eventsNs.getByName(raidEventId).create(
      raidEventId,
      decodeEventInput({
        kind: "raid",
        status: "published",
        title: "Lease Test Raid",
        description: "Official raid",
        startsAt: offsetIso(14, 1),
        endsAt: offsetIso(14, 4),
        timeZone: "America/Chicago",
        channelId: generalChannel,
        options: roleOptions({ tank: 2, healer: 2, dps: 6 }),
        capacity: 10,
        createThread: true,
        reminderMinutes: [30],
      }),
      OFFICER,
      stack.now,
    );

    const joinRun = await openMessage(OFFICER, { shared: stack, dm: false, channel: generalChannel });
    let rankReads = 0;

    const joinRes = await withDbFault(
      sql => {
        if (!sql.includes("SELECT rank FROM members WHERE id = ? AND left_at IS NULL")) return false;
        rankReads += 1;

        return rankReads === 2;
      },
      () => joinRun.call("write", "join_run", { eventId: raidEventId, option: "Tank" }, { callId: "lease-join-run", now: stack.now }),
    );

    assert.equal(rankReads, 2);
    assert.equal(joinRes.status, 409, `join_run expected 409, got ${joinRes.status}: ${joinRes.text}`);

    const joinLoadActorRes = await withDbFault(
      sql => sql.includes("SELECT rank FROM members WHERE id = ? AND left_at IS NULL"),
      () => joinRun.call("write", "join_run", { eventId: raidEventId, option: "Tank" }, { callId: "lease-join-run-actor", now: stack.now }),
    );

    assert.equal(joinLoadActorRes.status, 409, `join_run loadEventActor expected 409, got ${joinLoadActorRes.status}: ${joinLoadActorRes.text}`);
  }
});

test("direct and wrapped LeaseLost in setToolNow return HTTP 409 before executing tool work or mutating D1", async t => {
  const base = await openMessage(MEMBER, { dm: true });
  t.after(() => base.stack.close());
  const { stack } = base;

  const cases = [
    {
      label: "direct LeaseLost",
      makeError: () => new LeaseLost("The run is closed."),
    },
    {
      label: "wrapped D1Failed(D1Failed(LeaseLost))",
      makeError: () => new D1Failed({
        operation: "test.setToolNow.outer",
        cause: new D1Failed({ operation: "test.setToolNow.inner", cause: new LeaseLost("The run is closed.") }),
      }),
    },
  ] as const;

  for (const [index, entry] of cases.entries()) {
    const run = await openMessage(MEMBER, { shared: stack, dm: true });
    const realDb = stack.env.DB;
    const realAi = stack.env.AI;
    const realBatch = realDb.batch?.bind(realDb);
    let aiCalls = 0;
    let wowheadCalls = 0;
    let postToolNowWrites = 0;
    let toolNowFailed = false;

    const faultPrepare: typeof realDb.prepare = (sql: string) => {
      if (sql.includes("UPDATE bot_runs SET tool_now =")) {
        const failRun = async (): Promise<never> => {
          toolNowFailed = true;
          throw entry.makeError();
        };

        const stmt = {
          bind() { return stmt; },
          first: failRun,
          all: failRun,
          run: failRun,
        };

        return stmt;
      }

      const inner = realDb.prepare(sql);

      if (!/^\s*(?:INSERT|UPDATE|DELETE)\b/iu.test(sql)) return inner;

      const wrapStmt = (target: typeof inner): typeof inner => ({
        bind(...values) { return wrapStmt(target.bind(...values)); },
        first: () => target.first(),
        all: () => target.all(),
        run: () => {
          if (toolNowFailed) postToolNowWrites += 1;

          return target.run();
        },
      });

      return wrapStmt(inner);
    };

    const faultDb: typeof realDb = realBatch === undefined
      ? { prepare: faultPrepare }
      : {
        prepare: faultPrepare,
        batch(statements) {
          if (toolNowFailed) postToolNowWrites += 1;

          return realBatch(statements);
        },
      };

    const trackingTransport: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));

      if (url.hostname.includes("wowhead.com")) wowheadCalls += 1;

      return stack.transport(input, init);
    };

    Object.assign(stack.env, {
      DB: faultDb,
      AI: {
        ...realAi,
        async websearch() {
          aiCalls += 1;

          return Response.json({ items: [] });
        },
      },
    });

    try {
      const webRes = await run.call("read", "web_search", { query: `Black Lotus setToolNow ${index}` }, { callId: `set-tool-now-web-${index}`, transport: trackingTransport, now: stack.now });
      assert.equal(webRes.status, 409, `${entry.label} web_search expected 409, got ${webRes.status}: ${webRes.text}`);
      assert.match(webRes.text, /The run is closed/u);
      assert.equal(aiCalls, 0, `${entry.label}: web_search must not call AI.websearch after setToolNow lease loss`);
      assert.equal(postToolNowWrites, 0, `${entry.label}: web_search must perform zero D1 writes after setToolNow lease loss`);
      assert.equal(stack.database.prepare("SELECT COUNT(*) AS n FROM web_search_requests WHERE request_id LIKE ?").get(`${run.id}.%`)?.["n"], 0);

      toolNowFailed = false;
      const lookupRes = await run.call("read", "game_lookup", { name: "Thunderfury" }, { callId: `set-tool-now-lookup-${index}`, transport: trackingTransport, now: stack.now });
      assert.equal(lookupRes.status, 409, `${entry.label} game_lookup expected 409, got ${lookupRes.status}: ${lookupRes.text}`);
      assert.equal(wowheadCalls, 0, `${entry.label}: game_lookup must not call Wowhead after setToolNow lease loss`);
      assert.equal(postToolNowWrites, 0, `${entry.label}: game_lookup must perform zero D1 writes after setToolNow lease loss`);
    } finally {
      Object.assign(stack.env, { DB: realDb, AI: realAi });
    }
  }
});
