import assert from "node:assert/strict";
import { test } from "node:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type { D1Database, D1PreparedStatement, D1Result } from "@tiger/core/d1-types";
import { createDiscordGlobalLimit, discordFetchWithRetry, withDiscordGlobalLimit } from "@tiger/core/discord";
import { BOT_RUN_BACKSTOP, botRunRequest } from "@tiger/core/pi-bot";
import { looseStruct } from "@tiger/core/schema";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { fixtureId, GUILD_ID } from "../corpus/world.ts";
import { AGENT_RULES } from "../src/agent-prompt.ts";
import { runAgent } from "../src/agent-request.ts";
import { requestReadDedupe } from "../src/agent-run-reads.ts";
import { resolveAgentTool, resolveAgentToolOwner } from "../src/agent-tool-dispatch.ts";
import { rolesOf } from "../src/agent-tool-registry.ts";
import { toolbox } from "../src/agent-tools.ts";
import { handleAutocomplete, autocompleteSchema } from "../src/autocomplete.ts";
import { ensureKnowledgeSynced, pruneBotHistory } from "../src/bot-history.ts";
import { DISCORD_STRING_OPTION_TYPE, DISCORD_SUBCOMMAND_GROUP_TYPE, DISCORD_SUBCOMMAND_TYPE } from "../src/capabilities/command-types.ts";
import type { CommandComponentInput, CommandInput } from "../src/command-context.ts";
import { handleGearCommand, prepareGearComponent, type GearCommandEnv } from "../src/gear-commands.ts";
import { handleRequest, type Env } from "../src/index.ts";
import { handleLegendaryCommand } from "../src/legendary-commands.ts";
import { NO_INTAKE } from "../src/outside-content.ts";
import { PrivacyLedger } from "../src/privacy-ledger.ts";
import { BotHistoryStore } from "../src/stores/bot-history-store.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { hasFreshLivePullWatches, PullStore } from "../src/stores/pull-store.ts";
import { WorkOrderStore } from "../src/stores/work-order-store.ts";
import { Stack } from "./agent-live/stack.ts";
import { deferred } from "./away-fixture.ts";
import { CHANNEL, fakePi, loopFixture, MEMBER as LOOP_MEMBER, NOW as LOOP_NOW, OFFICER as LOOP_OFFICER, OTHER, REQUEST } from "./bot-loop-fixture.ts";
import { boundTools } from "./bound-tools.ts";
import { openFixture, UPLOAD } from "./core/addon-fixture.ts";
import { createInteractionSigner, run as runEffect, runExit, runPrepared, type WithDb } from "./run-effect.ts";
import { workerEnv } from "./scheduled-env.ts";

const NOW = "2026-12-10T21:00:00.000Z";

const APP_ID = "100000000000000001";

const OFFICER_ID = "400000000000000001";

const MEMBER_ID = "400000000000000002";

const decodeInteractionReply = Schema.decodeUnknownSync(looseStruct({
  type: Schema.Finite,
  data: Schema.optional(looseStruct({
    content: Schema.optional(Schema.String),
    flags: Schema.optional(Schema.Finite),
    choices: Schema.optional(Schema.Array(looseStruct({ name: Schema.String, value: Schema.Union([Schema.String, Schema.Finite]) }))),
    components: Schema.optional(Schema.Array(looseStruct({
      components: Schema.optional(Schema.Array(looseStruct({ custom_id: Schema.optional(Schema.String), label: Schema.optional(Schema.String) }))),
    }))),
  })),
}));

function gatedD1(base: D1Database, shouldGate: (sql: string) => boolean) {
  let releaseGate: (() => void) | undefined;
  let gatedCount = 0;

  const gate = new Promise<void>(resolve => {
    releaseGate = resolve;
  });

  const wrap = (stmt: D1PreparedStatement, sql: string): D1PreparedStatement => ({
    bind: (...values) => wrap(stmt.bind(...values), sql),
    run: () => stmt.run(),
    first: async <T extends object>() => {
      if (shouldGate(sql)) {
        gatedCount += 1;
        await gate;
      }

      return stmt.first<T>();
    },
    all: async <T extends object>() => {
      if (shouldGate(sql)) {
        gatedCount += 1;
        await gate;
      }

      return stmt.all<T>();
    },
  });

  const prepare = (sql: string) => wrap(base.prepare(sql), sql);
  const d1: D1Database = base.batch === undefined ? { prepare } : { prepare, batch: base.batch.bind(base) };

  return {
    d1,
    release: () => { releaseGate?.(); },
    gatedCount: () => gatedCount,
  };
}

test("A1: /raid log and /officer raid roster/check/plan return type 5 ACK before default-raid D1 read finishes", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Officer', 'gm', '[]', ?)").run(OFFICER_ID, NOW);
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, status) VALUES (1, '2026-12-09T20:00:00.000Z', '2026-12-09T22:00:00.000Z', 'Hyjal Summit', 'Past Hyjal', 20, 'done')").run();
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, status) VALUES (2, '2026-12-12T20:00:00.000Z', '2026-12-12T22:00:00.000Z', 'Hyjal Summit', 'Next Hyjal', 20, 'planned')").run();

  const signer = await createInteractionSigner();

  const cases = [
    {
      label: "/raid log",
      data: { name: "raid", options: [{ type: DISCORD_SUBCOMMAND_TYPE, name: "log", options: [] }] },
    },
    {
      label: "/officer raid roster",
      data: { name: "officer", options: [{ type: DISCORD_SUBCOMMAND_GROUP_TYPE, name: "raid", options: [{ type: DISCORD_SUBCOMMAND_TYPE, name: "roster", options: [] }] }] },
    },
    {
      label: "/officer raid check",
      data: { name: "officer", options: [{ type: DISCORD_SUBCOMMAND_GROUP_TYPE, name: "raid", options: [{ type: DISCORD_SUBCOMMAND_TYPE, name: "check", options: [] }] }] },
    },
    {
      label: "/officer raid plan",
      data: { name: "officer", options: [{ type: DISCORD_SUBCOMMAND_GROUP_TYPE, name: "raid", options: [{ type: DISCORD_SUBCOMMAND_TYPE, name: "plan", options: [] }] }] },
    },
  ] as const;

  for (const [index, entry] of cases.entries()) {
    const gated = gatedD1(d1, sql => sql.includes("FROM raids"));
    const deferred: Promise<void>[] = [];
    const patches: string[] = [];

    const env: Env = {
      ...workerEnv(gated.d1),
      DISCORD_PUBLIC_KEY: signer.publicKey,
      DISCORD_APPLICATION_ID: APP_ID,
      DISCORD_GUILD_ID: GUILD_ID,
    };

    const transport: typeof fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);

      if ((init?.method ?? "GET") === "PATCH" && url.includes("/messages/@original")) {
        patches.push(Predicate.isString(init?.body) ? init.body : "");

        return Response.json({ id: "900000000000000001" });
      }

      return Response.json({});
    };

    const req = await signer.sign({
      id: `70000000000000010${index}`,
      type: 2,
      application_id: APP_ID,
      guild_id: GUILD_ID,
      channel_id: "300000000000000001",
      token: `tok-${index}`,
      member: { user: { id: OFFICER_ID } },
      data: entry.data,
    });

    const settled = await Promise.race([
      handleRequest(req, env, { waitUntil(task) { deferred.push(task); } }, undefined, transport, () => new Date(NOW))
        .then(response => ({ timedOut: false as const, response })),
      new Promise<{ readonly timedOut: true }>(resolve => setTimeout(() => resolve({ timedOut: true }), 150)),
    ]);

    gated.release();
    await Promise.allSettled(deferred);

    assert.equal(settled.timedOut, false, `${entry.label} must return type 5 ACK without awaiting default-raid D1 query`);
    assert.equal(settled.response.status, 200, entry.label);
    const ack = decodeInteractionReply(await settled.response.json());
    assert.equal(ack.type, 5, `${entry.label} returns deferred type 5 ACK`);
    assert.equal(patches.length, 1, `${entry.label} edits original deferred reply after D1 completes`);
  }
});

test("A2: /loot bis distinguishes Protection Paladin vs Protection Warrior and prompts on ambiguous typed spec", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Tank', 'raider', '[]', ?)").run(MEMBER_ID, NOW);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Main', 'Tank', 'Warrior', 'Protection', 'tank', 1)").run(MEMBER_ID);
  database.prepare("INSERT INTO kb_docs (id, title, source, audience, body_r2_key, version) VALUES ('doc-pw', 'Prot War', 'upload', 'members', 'gear/pw.md', 1), ('doc-pp', 'Prot Pal', 'upload', 'members', 'gear/pp.md', 1), ('doc-hp', 'Holy Pal', 'upload', 'members', 'gear/hp.md', 1), ('doc-hpr', 'Holy Pri', 'upload', 'members', 'gear/hpr.md', 1)").run();
  database.prepare("INSERT INTO bis_lists (id, class, spec, phase, version, status, kb_doc_id, approved_by, created_at) VALUES (1, 'Warrior', 'Protection', 'hyjal', 1, 'approved', 'doc-pw', ?, ?), (2, 'Paladin', 'Protection', 'hyjal', 1, 'approved', 'doc-pp', ?, ?), (3, 'Paladin', 'Holy', 'hyjal', 1, 'approved', 'doc-hp', ?, ?), (4, 'Priest', 'Holy', 'hyjal', 1, 'approved', 'doc-hpr', ?, ?)").run(MEMBER_ID, NOW, MEMBER_ID, NOW, MEMBER_ID, NOW, MEMBER_ID, NOW);
  database.prepare("INSERT INTO bis_items (list_id, slot, rank, item_id, item_name, item_url, source) VALUES (1, 'shield', 1, NULL, 'Warrior Bastion', 'https://example.test/war-shield', 'Kazrogal'), (2, 'shield', 1, NULL, 'Paladin Aegis', 'https://example.test/pal-shield', 'Anetheron'), (3, 'trinket', 1, NULL, 'Paladin Libram', 'https://example.test/pal-libram', 'Azgalor'), (4, 'trinket', 1, NULL, 'Priest Chalice', 'https://example.test/pri-chalice', 'Archimonde')").run();

  const envelope = Schema.decodeUnknownSync(autocompleteSchema)({
    id: "700000000000000201",
    type: 4,
    application_id: APP_ID,
    guild_id: GUILD_ID,
    member: { user: { id: MEMBER_ID } },
    data: {
      name: "loot",
      options: [{ type: DISCORD_SUBCOMMAND_TYPE, name: "bis", options: [{ type: DISCORD_STRING_OPTION_TYPE, name: "spec", value: "prot", focused: true }] }],
    },
  });

  const acReply = decodeInteractionReply(await (await runEffect(d1, handleAutocomplete(envelope, NOW))).json());
  const choices = acReply.data?.choices ?? [];
  assert.equal(choices.length, 2, "autocomplete lists both Protection Paladin and Protection Warrior");
  const values = choices.map(item => String(item.value));
  assert.equal(new Set(values).size, 2, "Protection Paladin and Protection Warrior choices must have distinct values carrying class and spec");

  const paladinChoice = choices.find(item => item.name.includes("Paladin"));
  assert.ok(paladinChoice, "Paladin choice present");

  const gearEnv: WithDb<GearCommandEnv> = {
    DB: d1,
    JOBS: { async send() {} },
    DISCORD_APPLICATION_ID: APP_ID,
    DISCORD_GUILD_ID: GUILD_ID,
    DISCORD_BOT_TOKEN: "tok",
  };

  const ctx = {
    env: gearEnv,
    context: { waitUntil() {} },
    transport: withDiscordGlobalLimit(async () => Response.json({}), createDiscordGlobalLimit()),
    now: NOW,
  };

  const runBis = async (spec?: string) => {
    const map = new Map<string, string | number | boolean>();

    if (spec !== undefined) map.set("spec", spec);

    const input: CommandInput = { id: "700000000000000202", actorId: MEMBER_ID, token: "t", channelId: null, name: "gear", path: ["gear", "bis"], values: map, users: {} };
    const response = await runEffect(gearEnv, handleGearCommand(input, ctx));
    assert.ok(response);

    return decodeInteractionReply(await response.json()).data?.content ?? "";
  };

  const paladinText = await runBis(String(paladinChoice.value));
  assert.match(paladinText, /Paladin Aegis/u);
  assert.doesNotMatch(paladinText, /Warrior Bastion/u, "selecting Protection Paladin must not mix in Protection Warrior items");

  const mainText = await runBis(undefined);
  assert.match(mainText, /Warrior Bastion/u);
  assert.doesNotMatch(mainText, /Paladin Aegis/u, "omitted spec keeps caller's main class and spec");

  const ambiguousProt = await runBis("Protection");
  assert.match(ambiguousProt, /Paladin/u);
  assert.match(ambiguousProt, /Warrior/u);
  assert.doesNotMatch(ambiguousProt, /Paladin Aegis/u, "ambiguous bare spec asks which class instead of mixing lists");

  const ambiguousHoly = await runBis("Holy");
  assert.match(ambiguousHoly, /Paladin/u);
  assert.match(ambiguousHoly, /Priest/u);
  assert.doesNotMatch(ambiguousHoly, /Priest Chalice/u, "ambiguous bare Holy spec asks which class");
});

test("A3: sequential DMs do not duplicate prior answer text across earlierTurnsWithThisMember and yourRecentReplies", async t => {
  const member = fixtureId("member.m07");

  const replies = [
    `Answer-one-marker: ${"alpha ".repeat(280)}`,
    `Answer-two-marker: ${"bravo ".repeat(280)}`,
    `Answer-three-marker: ${"charlie ".repeat(280)}`,
    "Fourth reply.",
  ];

  const started: (typeof botRunRequest.Type)[] = [];
  const texts = new Map<string, string>();
  let turn = 0;

  const service = {
    startBot: async (input: typeof botRunRequest.Type) => {
      started.push(input);
      texts.set(input.requestId, replies[turn++] ?? "ok");

      return { status: "accepted" as const };
    },
    pollBot: async ({ requestId }: { readonly requestId: string }) => ({ status: "done" as const, text: texts.get(requestId) ?? "ok" }),
    completeBotTool: async () => ({ status: "accepted" as const }),
    abortBot: async () => true,
  };

  const stack = new Stack({ service, gateway: { stats: new Map() } }, 1);
  t.after(() => stack.close());

  for (const [index, question] of ["First DM question", "Second DM question", "Third DM question", "Fourth DM question"].entries()) {
    stack.now = new Date(Date.parse("2026-12-10T19:00:00.000Z") + index * 60_000).toISOString();
    await stack.direct(member, question);
  }

  const fourthPrompt = started[3]?.prompt ?? "";
  const marker1Count = fourthPrompt.split("Answer-one-marker:").length - 1;
  const marker2Count = fourthPrompt.split("Answer-two-marker:").length - 1;
  const marker3Count = fourthPrompt.split("Answer-three-marker:").length - 1;

  assert.equal(marker1Count, 1, "first DM answer appears once, not duplicated");
  assert.equal(marker2Count, 1, "second DM answer appears once, not duplicated");
  assert.equal(marker3Count, 1, "third DM answer appears once, not duplicated");
});

test("A4: discover_capabilities supports optional command path filter after access checks and agent prompt shows code-mode filtering", async t => {
  const stack = new Stack({ service: fakePi([]).service, gateway: { stats: new Map() } }, 1);
  t.after(() => stack.close());

  const runDiscovery = async (officer: boolean, args: string) => {
    const row = { message_id: "700000000000000300", channel_id: "700000000000000301", requester_id: fixtureId(officer ? "member.m02" : "member.m07"), request_text: "help", created_at: stack.now, reference_id: null };

    const tools = boundTools(stack.env, await runEffect(stack.env, toolbox(stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), row, {
      holds: rolesOf(officer ? "gm" : "member"),
      dm: true,
      intake: NO_INTAKE,
      ledger: new PrivacyLedger(),
      question: "help",
    })));

    const discovery = tools.find(tool => tool.definition.function.name === "discover_capabilities");
    assert.ok(discovery);

    return discovery.run(args);
  };

  const gmScopedRaw = await runDiscovery(true, JSON.stringify({ command: "officer raid roster" }));
  assert.ok(gmScopedRaw.length < 15_000, `scoped GM help should stay small (got ${gmScopedRaw.length} chars)`);
  const gmScoped = Schema.decodeUnknownSync(looseStruct({ commands: Schema.Array(looseStruct({ name: Schema.String, options: Schema.optional(Schema.Array(looseStruct({ name: Schema.String, options: Schema.optional(Schema.Array(looseStruct({ name: Schema.String }))) }))) })) }))(JSON.parse(gmScopedRaw));
  assert.deepEqual(gmScoped.commands.map(c => c.name), ["officer"]);
  assert.deepEqual(gmScoped.commands[0]?.options?.map(o => o.name), ["raid"]);
  assert.deepEqual(gmScoped.commands[0]?.options?.[0]?.options?.map(o => o.name), ["roster"]);

  const memberOfficerRaw = await runDiscovery(false, JSON.stringify({ command: "officer raid roster" }));
  const memberOfficer = Schema.decodeUnknownSync(looseStruct({ commands: Schema.Array(Schema.Unknown) }))(JSON.parse(memberOfficerRaw));
  assert.deepEqual(memberOfficer.commands, [], "member filtering an officer command must receive zero commands");

  const memberRaidLogRaw = await runDiscovery(false, JSON.stringify({ command: "/raid log" }));
  const memberRaidLog = Schema.decodeUnknownSync(looseStruct({ commands: Schema.Array(looseStruct({ name: Schema.String, options: Schema.optional(Schema.Array(looseStruct({ name: Schema.String }))) })) }))(JSON.parse(memberRaidLogRaw));
  assert.deepEqual(memberRaidLog.commands.map(c => c.name), ["raid"]);
  assert.deepEqual(memberRaidLog.commands[0]?.options?.map(o => o.name), ["log"]);

  assert.match(AGENT_RULES, /discover_capabilities\(\{\s*command:/u, "agent prompt includes a filtered command help example");
});

test("A5: concurrent Discord GETs during guild intake/preload and DM reference preload are shared within a single request", async t => {
  const pi = fakePi([]);
  const f = loopFixture({ pi: pi.service });
  t.after(() => f.close());
  f.startRequest(REQUEST, LOOP_OFFICER);

  await runEffect(f.env, runAgent(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), {
    message_id: REQUEST,
    requester_id: LOOP_OFFICER,
    channel_id: CHANNEL,
    created_at: LOOP_NOW,
    request_text: "who is signed up?",
    reference_id: null,
  }, { start: Date.now(), budget: { ...BOT_RUN_BACKSTOP, elapsedMs: 120_000 } }));

  const guild = f.env.DISCORD_GUILD_ID;
  const count = (path: string) => f.state.paths.filter(entry => entry === `GET ${path}`).length;

  assert.equal(count(`/guilds/${guild}/channels`), 1, "guild channels GET shared within request");
  assert.equal(count(`/guilds/${guild}/roles`), 1, "guild roles GET shared within request");
  assert.equal(count(`/guilds/${guild}`), 1, "guild record GET shared within request");

  const req2 = "900000000000000002";
  f.startRequest(req2, LOOP_OFFICER);
  await runEffect(f.env, runAgent(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), {
    message_id: req2,
    requester_id: LOOP_OFFICER,
    channel_id: CHANNEL,
    created_at: LOOP_NOW,
    request_text: "who is signed up now?",
    reference_id: null,
  }, { start: Date.now(), budget: { ...BOT_RUN_BACKSTOP, elapsedMs: 120_000 } }));

  assert.equal(count(`/guilds/${guild}/channels`), 2, "second request reads guild channels freshly");
  assert.equal(count(`/guilds/${guild}/roles`), 2, "second request reads guild roles freshly");

  const dmFixture = loopFixture({ pi: fakePi([]).service });
  t.after(() => dmFixture.close());
  const refId = "800000000000000005";
  dmFixture.database.prepare("INSERT INTO dm_channels (channel_id, user_id, created_at) VALUES (?, ?, ?)").run(CHANNEL, LOOP_MEMBER, LOOP_NOW);
  dmFixture.startRequest(REQUEST, LOOP_MEMBER, refId);
  dmFixture.state.reference = { content: "earlier note", author: OTHER, attachments: [] };

  const dmTransport: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const path = url.pathname.replace(/^\/api\/v10/u, "");

    if (path === `/channels/${CHANNEL}`) {
      dmFixture.state.paths.push(`GET ${path}`);

      return Response.json({ id: CHANNEL, type: 1, recipients: [{ id: LOOP_MEMBER, username: "Mem" }] });
    }

    return dmFixture.transport(input, init);
  };

  await runEffect(dmFixture.env, runAgent(dmFixture.env, withDiscordGlobalLimit(dmTransport, createDiscordGlobalLimit()), {
    message_id: REQUEST,
    requester_id: LOOP_MEMBER,
    channel_id: CHANNEL,
    created_at: LOOP_NOW,
    request_text: "follow up on that",
    reference_id: refId,
  }, { start: Date.now(), budget: { ...BOT_RUN_BACKSTOP, elapsedMs: 120_000 } }));

  const refGets = dmFixture.state.paths.filter(entry => entry === `GET /channels/${CHANNEL}/messages/${refId}`).length;
  assert.equal(refGets, 1, "DM referenced message GET shared within request");
});

test("A6: guild chat skips name-only member lookup and DMs do not reload unchanged kb.json on every turn", async t => {
  const f = loopFixture({ pi: fakePi([]).service });
  t.after(() => f.close());

  const sqlLog: string[] = [];
  const origPrepare = f.env.DB.prepare.bind(f.env.DB);

  const prepareTracked = (sql: string) => {
    sqlLog.push(sql);

    return origPrepare(sql);
  };

  const trackedDb: D1Database = f.env.DB.batch === undefined
    ? { prepare: prepareTracked }
    : { prepare: prepareTracked, batch: f.env.DB.batch.bind(f.env.DB) };

  let kbFetches = 0;

  const assets = {
    fetch: async () => {
      kbFetches += 1;

      return Response.json([{ title: "Rule", url: "/rule", text: "Guild rule text" }]);
    },
  };

  const env = { ...f.env, DB: trackedDb, ASSETS: assets, RELEASE_ID: "rel-1" };
  f.startRequest(REQUEST, LOOP_MEMBER);

  await runEffect(env, runAgent(env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), {
    message_id: REQUEST,
    requester_id: LOOP_MEMBER,
    channel_id: CHANNEL,
    created_at: LOOP_NOW,
    request_text: "when is raid?",
    reference_id: null,
  }, { start: Date.now(), budget: { ...BOT_RUN_BACKSTOP, elapsedMs: 120_000 } }));

  assert.equal(sqlLog.filter(sql => sql.includes("SELECT display_name AS name FROM members")).length, 0, "guild request must skip name-only member query");
  assert.equal(kbFetches, 1, "first use populates empty knowledge table");

  const req2 = "800000000000000099";
  f.startRequest(req2, LOOP_MEMBER);

  await runEffect(env, runAgent(env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), {
    message_id: req2,
    requester_id: LOOP_MEMBER,
    channel_id: CHANNEL,
    created_at: LOOP_NOW,
    request_text: "and tomorrow?",
    reference_id: null,
  }, { start: Date.now(), budget: { ...BOT_RUN_BACKSTOP, elapsedMs: 120_000 } }));

  assert.equal(kbFetches, 1, "subsequent request with same release does not re-fetch kb.json");

  const req3 = "800000000000000105";
  f.startRequest(req3, LOOP_MEMBER);
  const nextReleaseEnv = { ...env, RELEASE_ID: "rel-2" };

  await runEffect(nextReleaseEnv, runAgent(nextReleaseEnv, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), {
    message_id: req3,
    requester_id: LOOP_MEMBER,
    channel_id: CHANNEL,
    created_at: LOOP_NOW,
    request_text: "anything new?",
    reference_id: null,
  }, { start: Date.now(), budget: { ...BOT_RUN_BACKSTOP, elapsedMs: 120_000 } }));

  assert.equal(kbFetches, 2, "new release refreshes kb.json once");
});

test("A7: /loot bis fits whole entries with pagination, fixes read-failure copy, Legendary fits whole lines, and autocomplete respects deadline", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Tank', 'raider', '[]', ?)").run(MEMBER_ID, NOW);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Main', 'Tank', 'Warrior', 'Protection', 'tank', 1)").run(MEMBER_ID);
  database.prepare("INSERT INTO kb_docs (id, title, source, audience, body_r2_key, version) VALUES ('doc-big', 'Big list', 'upload', 'members', 'gear/big.md', 1)").run();
  database.prepare("INSERT INTO bis_lists (id, class, spec, phase, version, status, kb_doc_id, approved_by, created_at) VALUES (1, 'Warrior', 'Protection', 'hyjal', 1, 'approved', 'doc-big', ?, ?)").run(MEMBER_ID, NOW);

  const insertItem = database.prepare("INSERT INTO bis_items (list_id, slot, rank, item_id, item_name, item_url, source) VALUES (1, ?, ?, NULL, ?, ?, ?)");

  for (let i = 1; i <= 32; i++) {
    insertItem.run(`slot_${String(i).padStart(2, "0")}`, i, `Long Named Shield Item Number ${i}`, `https://example.test/items/long-bis-item-url-${String(i).padStart(2, "0")}`, `Boss Encounter ${i}`);
  }

  const gearEnv: WithDb<GearCommandEnv> = {
    DB: d1,
    JOBS: { async send() {} },
    DISCORD_APPLICATION_ID: APP_ID,
    DISCORD_GUILD_ID: GUILD_ID,
    DISCORD_BOT_TOKEN: "tok",
    FORM_SECRET: "synthetic-secret-value-at-least-32-chars",
  };

  const ctx = {
    env: gearEnv,
    context: { waitUntil() {} },
    transport: withDiscordGlobalLimit(async () => Response.json({}), createDiscordGlobalLimit()),
    now: NOW,
  };

  const input: CommandInput = { id: "700000000000000401", actorId: MEMBER_ID, token: "t", channelId: null, name: "gear", path: ["gear", "bis"], values: new Map(), users: {} };
  const page1Res = await runEffect(gearEnv, handleGearCommand(input, ctx));
  assert.ok(page1Res);
  const page1 = decodeInteractionReply(await page1Res.json());
  const text1 = page1.data?.content ?? "";

  assert.ok(text1.length <= 2_000, "page 1 fits Discord 2,000 char limit");
  assert.doesNotMatch(text1, /…$/u, "page 1 must not cut mid-line/mid-URL with ellipsis");
  assert.match(text1, /Page 1 of \d+/u, "page 1 shows pagination count");
  const buttons = page1.data?.components?.flatMap(row => row.components ?? []) ?? [];
  const nextButton = buttons.find(button => button.label === "Next" && button.custom_id?.includes(":bis:"));
  assert.ok(nextButton?.custom_id, "page 1 includes signed BiS Next pagination button");

  for (const line of text1.split("\n").filter(entry => entry.includes("https://"))) {
    assert.match(line, /https:\/\/example\.test\/items\/long-bis-item-url-\d{2}$/u, `URL stayed whole: ${line}`);
  }

  const seenItems = new Set<string>();
  let currentContent = text1;
  let currentNext = nextButton.custom_id;

  for (let guard = 0; guard < 10; guard++) {
    for (const match of currentContent.matchAll(/slot_(\d{2}):/gu)) seenItems.add(match[1] ?? "");

    if (currentNext === "") break;

    const click: CommandComponentInput = {
      id: `70000000000000045${guard}`,
      type: 3,
      actorId: MEMBER_ID,
      token: "t",
      channelId: null,
      customId: currentNext,
      values: new Map(),
      selectedValues: [],
      messageId: "700000000000000440",
    };

    const nextRes = await runPrepared(gearEnv, prepareGearComponent(click, ctx));
    assert.ok(nextRes);
    const nextBody = decodeInteractionReply(await nextRes.json());
    assert.equal(nextBody.type, 7, "BiS pagination click updates message in place");
    currentContent = nextBody.data?.content ?? "";
    assert.ok(currentContent.length <= 2_000);
    assert.doesNotMatch(currentContent, /…$/u);
    const pageButtons = nextBody.data?.components?.flatMap(row => row.components ?? []) ?? [];
    const nextBtn = pageButtons.find(button => button.label === "Next");
    const isLast = currentContent.includes(`Page ${guard + 2} of ${guard + 2}`);
    currentNext = isLast ? "" : (nextBtn?.custom_id ?? "");
  }

  assert.equal(seenItems.size, 32, "all 32 BiS items appear across pages with zero missing entries");

  const deniedClick: CommandComponentInput = {
    id: "700000000000000499",
    type: 3,
    actorId: "999000000000000999",
    token: "t",
    channelId: null,
    customId: nextButton.custom_id,
    values: new Map(),
    selectedValues: [],
    messageId: "700000000000000440",
  };

  const deniedRes = await runPrepared(gearEnv, prepareGearComponent(deniedClick, ctx));
  assert.ok(deniedRes);
  assert.match(decodeInteractionReply(await deniedRes.json()).data?.content ?? "", /don't have access/u);

  const brokenDb: D1Database = {
    prepare: () => ({
      bind: () => { throw new Error("D1 down"); },
      run: async () => { throw new Error("D1 down"); },
      first: async () => { throw new Error("D1 down"); },
      all: async () => { throw new Error("D1 down"); },
    }),
  };

  const brokenEnv: WithDb<GearCommandEnv> = { ...gearEnv, DB: brokenDb };
  const brokenRes = await runEffect(brokenEnv, handleGearCommand(input, { ...ctx, env: brokenEnv }));
  assert.ok(brokenRes);
  const brokenText = decodeInteractionReply(await brokenRes.json()).data?.content ?? "";
  assert.equal(brokenText, "I couldn't load the BiS list. Try again in a minute.");

  const leg = await openFixture();
  t.after(() => leg.database.close());
  const bigCopy = "1:Big-audit:266151:1";

  const auditEntries = Array.from({ length: 18 }, (_, index) => ({
    position: index + 1,
    member: `RaiderNameLong${String(index + 1).padStart(2, "0")}`,
    tier: "qualified",
    reason: `Very detailed eligibility note for raid audit line number ${String(index + 1).padStart(2, "0")} with extra context so eighteen lines exceed two thousand characters`,
  }));

  leg.database.prepare("INSERT INTO qm_chain_copies (copy_key, raid_id, chain_id, first_slot_key, recorded_at, decision) VALUES (?, 1, 1, 'Big-audit:1', ?, ?)").run(bigCopy, UPLOAD, JSON.stringify({
    state: "delivered",
    main: "RaiderNameLong01",
    unreported: [],
    record: { loot_open_at: null, lootMaster: "officer", skipped: {}, receipts: [], custody: [], transfers: [], audit: auditEntries },
  }));

  const legEnv = { DB: leg.d1, DISCORD_BOT_TOKEN: "tok", FORM_SECRET: "synthetic-secret-value-at-least-32-chars", JOBS: { async send() {} } };

  const legRes = await runEffect(legEnv, handleLegendaryCommand({
    id: "700000000000000402", actorId: "m1", token: "t", channelId: null, name: "legendary", path: ["legendary", "list"],
    values: new Map<string, string | number | boolean>([["copy", bigCopy], ["raid", 1]]), users: {},
  }, { env: legEnv, now: UPLOAD }));

  assert.ok(legRes);
  const legText = decodeInteractionReply(await legRes.json()).data?.content ?? "";
  assert.ok(legText.length <= 2_000);
  const auditLines = legText.split("\n").filter(line => line.startsWith("#"));
  assert.ok(auditLines.length >= 1);

  for (const line of auditLines) {
    assert.match(line, /two thousand characters$/u, `legendary line stayed whole: ${line}`);
  }

  const hangingDb: D1Database = {
    prepare: () => {
      const stmt: D1PreparedStatement = {
        bind: () => stmt,
        run: () => new Promise(() => {}),
        first: () => new Promise(() => {}),
        all: () => new Promise(() => {}),
      };

      return stmt;
    },
  };

  const hangEnvelope = Schema.decodeUnknownSync(autocompleteSchema)({
    id: "700000000000000403",
    type: 4,
    application_id: APP_ID,
    guild_id: GUILD_ID,
    member: { user: { id: MEMBER_ID } },
    data: {
      name: "loot",
      options: [{ type: DISCORD_SUBCOMMAND_TYPE, name: "bis", options: [{ type: DISCORD_STRING_OPTION_TYPE, name: "spec", value: "", focused: true }] }],
    },
  });

  const started = Date.now();

  const acTimed = await Promise.race([
    runEffect(hangingDb, handleAutocomplete(hangEnvelope, NOW)).then(res => ({ done: true as const, res })),
    new Promise<{ readonly done: false }>(resolve => setTimeout(() => resolve({ done: false }), 2_800)),
  ]);

  assert.equal(acTimed.done, true, `autocomplete must return empty choices before Discord 3s timeout (waited ${Date.now() - started}ms)`);
  const acBody = decodeInteractionReply(await acTimed.res.json());
  assert.deepEqual(acBody.data?.choices, []);
});

test("P2/A8: single-group resolveAgentTool matches full toolbox for every member and GM tool", async t => {
  const stack = new Stack({ service: fakePi([]).service, gateway: { stats: new Map() } }, 1);
  t.after(() => stack.close());

  const transport = withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit());

  for (const [label, rank, memberKey] of [["member", "member", "member.m07"], ["gm", "gm", "member.m02"]] as const) {
    const row = {
      message_id: "700000000000000500",
      channel_id: "700000000000000501",
      requester_id: fixtureId(memberKey),
      request_text: "check tools",
      created_at: stack.now,
      reference_id: null,
    };

    const parts = {
      holds: rolesOf(rank),
      dm: true,
      intake: NO_INTAKE,
      ledger: new PrivacyLedger(),
      question: "check tools",
    };

    const allTools = await runEffect(stack.env, toolbox(stack.env, transport, row, parts));

    for (const fullTool of allTools) {
      const name = fullTool.definition.function.name;
      assert.ok(resolveAgentToolOwner(name) !== null, `${label} tool ${name} has a single-group dispatch owner`);
      const single = await runEffect(stack.env, resolveAgentTool(name, stack.env, transport, row, parts));
      assert.ok(single !== undefined, `${label} tool ${name} resolves via resolveAgentTool`);
      assert.deepEqual(single.definition, fullTool.definition, `${label} tool ${name} definition matches toolbox()`);
      assert.equal(single.access, fullTool.access, `${label} tool ${name} access matches toolbox()`);
    }

    assert.equal(resolveAgentToolOwner("not_a_real_tool"), undefined);
    assert.equal(await runEffect(stack.env, resolveAgentTool("not_a_real_tool", stack.env, transport, row, parts)), undefined);
  }
});

test("P3: migration 204 indexes eliminate hot full-table SCANs and pruneBotHistory batches deletes into one D1 batch", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  const decodePlan = Schema.decodeUnknownSync(Schema.Array(looseStruct({ detail: Schema.String })));

  const plan = (sql: string, ...binds: (string | number)[]) =>
    decodePlan(database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...binds)).map(r => r.detail).join(" | ");

  assert.match(plan("SELECT message_id FROM bot_requests WHERE state = 'cancelled' AND cancel_edit_done = 0 LIMIT 20"), /USING (?:COVERING )?INDEX idx_bot_requests_cancel_pending/u);
  assert.match(plan("SELECT run_id FROM bot_runs WHERE owner = 'runner' AND state != 'done' ORDER BY CAST(run_id AS INTEGER) LIMIT 20"), /USING (?:COVERING )?INDEX idx_bot_runs_runner_active/u);
  assert.match(plan("SELECT r.message_id FROM bot_requests r WHERE r.requester_id = ? AND r.channel_id = ? AND CAST(r.message_id AS INTEGER) < CAST(? AS INTEGER) AND r.created_at >= ? AND r.reply_id IS NOT NULL AND r.state != 'cancelled' ORDER BY CAST(r.message_id AS INTEGER) DESC LIMIT 12", "u1", "c1", "999", "2026-01-01"), /USING (?:COVERING )?INDEX idx_bot_requests_member_channel_turns/u);
  assert.match(plan("SELECT report_code FROM live_watch WHERE julianday(evidence_at) >= julianday(?)", "2026-01-01T00:00:00Z"), /USING (?:COVERING )?INDEX idx_live_watch_evidence_jd/u);
  assert.match(plan("SELECT id FROM raids WHERE status <> 'cancelled' AND held_until IS NULL AND julianday(starts_at) <= julianday(?) ORDER BY julianday(starts_at) DESC, id DESC LIMIT 1", NOW), /USING (?:COVERING )?INDEX idx_raids_active_starts_jd/u);
  assert.match(plan("SELECT id FROM raids WHERE status <> 'cancelled' AND unixepoch(ends_at) >= ? AND unixepoch(starts_at) <= ?", 1_700_000_000, 1_800_000_000), /USING (?:COVERING )?INDEX idx_raids_active_ends_unix/u);
  assert.match(plan("SELECT 1 FROM addon_events WHERE valid = 1 AND raid_id IS NOT NULL AND kind IN ('award', 'claims', 'given') AND json_extract(payload, '$.slot_key') = ?", "slot-1"), /USING (?:COVERING )?INDEX idx_addon_events_slot_key/u);
  assert.match(plan("SELECT 1 FROM qm_drops WHERE item_name = ? COLLATE NOCASE", "Bulwark"), /USING (?:COVERING )?INDEX idx_qm_drops_item/u);
  assert.match(plan("SELECT incident_key FROM qm_chain_incidents WHERE notified_at IS NULL AND superseded_at IS NULL AND resolved_at IS NULL AND pending = 0 ORDER BY incident_key LIMIT 20"), /USING (?:COVERING )?INDEX idx_qm_chain_incidents_notify/u);
  assert.match(plan("SELECT 1 FROM bounty_runs WHERE message_id IS NOT NULL AND revision > posted_revision ORDER BY updated_at LIMIT 20"), /USING (?:COVERING )?INDEX idx_bounty_runs_dirty_post/u);
  assert.match(plan("SELECT 1 FROM member_goal_checks WHERE state = 'pending' ORDER BY updated_at LIMIT 20"), /USING (?:COVERING )?INDEX idx_member_goal_checks_pending/u);

  let batchCalls = 0;
  let batchedStatements = 0;
  let directRuns = 0;

  const rawStatements = new WeakMap<D1PreparedStatement, D1PreparedStatement>();

  const countedD1: D1Database = {
    prepare: sql => {
      const stmt = d1.prepare(sql);

      const wrap = (inner: D1PreparedStatement): D1PreparedStatement => {
        const proxy: D1PreparedStatement = {
          bind: (...vals) => wrap(inner.bind(...vals)),
          first: () => inner.first(),
          all: () => inner.all(),
          run: () => {
            directRuns += 1;

            return inner.run();
          },
        };

        rawStatements.set(proxy, inner);

        return proxy;
      };

      return wrap(stmt);
    },
    batch: async statements => {
      batchCalls += 1;
      batchedStatements += statements.length;
      const innerBatch = d1.batch;
      assert.ok(innerBatch);

      return innerBatch.call(d1, statements.map(statement => rawStatements.get(statement) ?? statement));
    },
  };

  await runEffect(countedD1, pruneBotHistory(NOW));
  assert.equal(batchCalls, 1, "pruneBotHistory uses a single D1 batch");
  assert.equal(batchedStatements, 19, "all 19 cleanup DELETEs execute in one batch");
  assert.equal(directRuns, 0, "no unbatched sequential DELETE runs");
});

test("Astra 1: interleaved knowledge releases never stamp release r2 onto another release's content", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  const kbA = [{ title: "Release A", url: "/a", text: "Content A" }] as const;
  const kbB = [{ title: "Release B", url: "/b", text: "Content B" }] as const;
  const assetsA = { fetch: async () => Response.json(kbA) };
  const assetsB = { fetch: async () => Response.json(kbB) };

  await runEffect(d1, ensureKnowledgeSynced({ ASSETS: assetsA, RELEASE_ID: "r1" }));

  let interleaved = false;
  const rawStatements = new WeakMap<D1PreparedStatement, D1PreparedStatement>();

  const wrap = (stmt: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const proxy: D1PreparedStatement = {
      bind: (...values) => wrap(stmt.bind(...values), sql),
      run: () => stmt.run(),
      first: <T extends object>() => stmt.first<T>(),
      all: async <T extends object>() => {
        const result = await stmt.all<T>();

        if (!interleaved && sql.includes("FROM knowledge_sections ORDER BY id")) {
          interleaved = true;
          await runEffect(d1, ensureKnowledgeSynced({ ASSETS: assetsB, RELEASE_ID: "r1-intervening" }));
        }

        return result;
      },
    };

    rawStatements.set(proxy, stmt);

    return proxy;
  };

  const baseBatch = d1.batch;
  assert.ok(baseBatch !== undefined);

  const racingD1: D1Database = {
    prepare: sql => wrap(d1.prepare(sql), sql),
    batch: statements => baseBatch.call(d1, statements.map(statement => rawStatements.get(statement) ?? statement)),
  };

  await runEffect(racingD1, ensureKnowledgeSynced({ ASSETS: assetsA, RELEASE_ID: "r2" }));

  const afterRaceRelease = database.prepare("SELECT value FROM settings WHERE key = 'knowledge_sync_release'").get()?.["value"];
  const afterRaceFirst = database.prepare("SELECT title, text FROM knowledge_sections WHERE id = 1").get();

  if (afterRaceRelease === "r2") {
    assert.equal(afterRaceFirst?.["text"], "Content A", "stamped release r2 must match content A, never intervening content B");
  }

  await runEffect(d1, ensureKnowledgeSynced({ ASSETS: assetsA, RELEASE_ID: "r2" }));
  const finalFirst = database.prepare("SELECT title, text FROM knowledge_sections WHERE id = 1").get();
  const finalRelease = database.prepare("SELECT value FROM settings WHERE key = 'knowledge_sync_release'").get()?.["value"];
  assert.equal(finalRelease, "r2");
  assert.equal(finalFirst?.["title"], "Release A");
  assert.equal(finalFirst?.["text"], "Content A", "next r2 request must serve content A");
});

test("Astra 2: legendary copy audit pagination renders all 18 long entries across pages 1..N with zero empty pages", async t => {
  const leg = await openFixture();
  t.after(() => leg.database.close());

  const bigCopy = "1:Big-audit-all-pages:266151:1";

  const auditEntries = Array.from({ length: 18 }, (_, index) => ({
    position: index + 1,
    member: `RaiderNameLong${String(index + 1).padStart(2, "0")}`,
    tier: "qualified",
    reason: `Very detailed eligibility note for raid audit line number ${String(index + 1).padStart(2, "0")} with extra context so eighteen lines exceed two thousand characters`,
  }));

  leg.database.prepare("INSERT INTO qm_chain_copies (copy_key, raid_id, chain_id, first_slot_key, recorded_at, decision) VALUES (?, 1, 1, 'Big-audit-all-pages:1', ?, ?)").run(bigCopy, UPLOAD, JSON.stringify({
    state: "delivered",
    main: "RaiderNameLong01",
    unreported: [],
    record: { loot_open_at: null, lootMaster: "officer", skipped: {}, receipts: [], custody: [], transfers: [], audit: auditEntries },
  }));

  const legEnv = { DB: leg.d1, DISCORD_BOT_TOKEN: "tok", FORM_SECRET: "synthetic-secret-value-at-least-32-chars", JOBS: { async send() {} } };

  const readPage = async (page: number) => {
    const res = await runEffect(legEnv, handleLegendaryCommand({
      id: `70000000000000060${page}`,
      actorId: "m1",
      token: "t",
      channelId: null,
      name: "legendary",
      path: ["legendary", "list"],
      values: new Map<string, string | number | boolean>([["copy", bigCopy], ["raid", 1], ["page", page]]),
      users: {},
    }, { env: legEnv, now: UPLOAD }));

    assert.ok(res);

    return decodeInteractionReply(await res.json()).data?.content ?? "";
  };

  const seen = new Set<number>();
  let page = 1;

  for (let guard = 0; guard < 10; guard++) {
    const text = await readPage(page);
    assert.ok(text.length <= 2_000, `page ${page} fits Discord 2,000 char limit`);
    const lines = text.split("\n").filter(line => /^#\d+ /u.test(line));
    assert.ok(lines.length > 0, `page ${page} must contain audit entries, not an empty page`);

    for (const line of lines) {
      assert.match(line, /two thousand characters$/u, `page ${page} line stayed whole: ${line}`);
      const num = Number(/^#(\d+) /u.exec(line)?.[1]);
      assert.equal(seen.has(num), false, `entry #${num} must not repeat across pages`);
      seen.add(num);
    }

    const nextMatch = /use page:\s*(\d+)/u.exec(text);

    if (nextMatch === null) break;
    page = Number(nextMatch[1]);
  }

  assert.equal(seen.size, 18, "all 18 audit entries must be reachable across pages 1..N");

  for (let pos = 1; pos <= 18; pos++) {
    assert.ok(seen.has(pos), `audit entry #${pos} must appear`);
  }
});

test("Astra 3: BiS pagination visits all 33 approved items across two phases when clicking Next", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Tank', 'raider', '[]', ?)").run(MEMBER_ID, NOW);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Main', 'Tank', 'Warrior', 'Protection', 'tank', 1)").run(MEMBER_ID);
  database.prepare("INSERT INTO kb_docs (id, title, source, audience, body_r2_key, version) VALUES ('doc-p1', 'Phase 1', 'upload', 'members', 'gear/p1.md', 1), ('doc-p2', 'Phase 2', 'upload', 'members', 'gear/p2.md', 1), ('doc-pal', 'Paladin', 'upload', 'members', 'gear/pal.md', 1)").run();
  database.prepare("INSERT INTO bis_lists (id, class, spec, phase, version, status, kb_doc_id, approved_by, created_at) VALUES (1, 'Warrior', 'Protection', 'phase-1', 1, 'approved', 'doc-p1', ?, ?), (2, 'Warrior', 'Protection', 'phase-2', 1, 'approved', 'doc-p2', ?, ?), (3, 'Paladin', 'Protection', 'phase-1', 1, 'approved', 'doc-pal', ?, ?)").run(MEMBER_ID, NOW, MEMBER_ID, NOW, MEMBER_ID, NOW);

  const insertItem = database.prepare("INSERT INTO bis_items (list_id, slot, rank, item_id, item_name, item_url, source) VALUES (?, ?, ?, NULL, ?, ?, ?)");

  for (let i = 1; i <= 32; i++) {
    insertItem.run(1, `slot_${String(i).padStart(2, "0")}`, i, `Phase One Shield Item ${i}`, `https://example.test/items/phase1-bis-item-${String(i).padStart(2, "0")}`, `Hyjal Boss ${i}`);
  }

  insertItem.run(2, "slot_33", 1, "Phase Two Final Relic 33", "https://example.test/items/phase2-bis-item-33", "Black Temple Boss");
  insertItem.run(3, "slot_99", 1, "Paladin Exclusive Shield", "https://example.test/items/paladin-shield", "Paladin Boss");

  const gearEnv: WithDb<GearCommandEnv> = {
    DB: d1,
    JOBS: { async send() {} },
    DISCORD_APPLICATION_ID: APP_ID,
    DISCORD_GUILD_ID: GUILD_ID,
    DISCORD_BOT_TOKEN: "tok",
    FORM_SECRET: "synthetic-secret-value-at-least-32-chars",
  };

  const ctx = {
    env: gearEnv,
    context: { waitUntil() {} },
    transport: withDiscordGlobalLimit(async () => Response.json({}), createDiscordGlobalLimit()),
    now: NOW,
  };

  const input: CommandInput = { id: "700000000000000701", actorId: MEMBER_ID, token: "t", channelId: null, name: "gear", path: ["gear", "bis"], values: new Map(), users: {} };
  const page1Res = await runEffect(gearEnv, handleGearCommand(input, ctx));
  assert.ok(page1Res);
  const page1 = decodeInteractionReply(await page1Res.json());
  const text1 = page1.data?.content ?? "";
  assert.match(text1, /\(33 items\)/u, "initial header reports all 33 items across both approved phases");

  const decodeButtons = Schema.decodeUnknownSync(looseStruct({
    data: Schema.optional(looseStruct({
      content: Schema.optional(Schema.String),
      components: Schema.optional(Schema.Array(looseStruct({
        components: Schema.optional(Schema.Array(looseStruct({
          custom_id: Schema.optional(Schema.String),
          label: Schema.optional(Schema.String),
          disabled: Schema.optional(Schema.Boolean),
        }))),
      }))),
    })),
  }));

  const seenItems = new Set<string>();
  let currentBody = decodeButtons(page1);

  for (let guard = 0; guard < 10; guard++) {
    const content = currentBody.data?.content ?? "";
    assert.ok(content.length <= 2_000);
    assert.match(content, /\(33 items\)/u, `page ${guard + 1} header keeps exact 33-item count`);
    assert.doesNotMatch(content, /Paladin Exclusive Shield/u, "must not include another class's BiS list");

    for (const match of content.matchAll(/slot_(\d{2}):/gu)) seenItems.add(match[1] ?? "");

    const nextBtn = (currentBody.data?.components ?? [])
      .flatMap(row => row.components ?? [])
      .find(button => button.label === "Next");

    if (nextBtn === undefined || nextBtn.disabled === true || nextBtn.custom_id === undefined) break;

    const click: CommandComponentInput = {
      id: `70000000000000075${guard}`,
      type: 3,
      actorId: MEMBER_ID,
      token: "t",
      channelId: null,
      customId: nextBtn.custom_id,
      values: new Map(),
      selectedValues: [],
      messageId: "700000000000000740",
    };

    const nextRes = await runPrepared(gearEnv, prepareGearComponent(click, ctx));
    assert.ok(nextRes);
    currentBody = decodeButtons(await nextRes.json());
  }

  assert.equal(seenItems.size, 33, "following Next buttons must visit all 33 approved items across both phases");
  assert.ok(seenItems.has("33"), "second approved phase item slot_33 must appear");
});

test("Astra 4: checked D1 batch fails on success: false and truncated result arrays in BotHistoryStore and WorkOrderStore", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  const makeFakeBatchDb = (mode: "truncated" | "failed-entry"): D1Database => ({
    prepare: sql => d1.prepare(sql),
    batch: async statements => {
      if (mode === "truncated") {
        return statements.slice(0, -1).map((): D1Result => ({ success: true, meta: { changes: 0, last_row_id: 0 } }));
      }

      return statements.map((_, index): D1Result => ({
        success: index !== statements.length - 1,
        meta: { changes: 0, last_row_id: 0 },
      }));
    },
  });

  for (const mode of ["truncated", "failed-entry"] as const) {
    const db = makeFakeBatchDb(mode);

    const pruneExit = await runExit(db, pruneBotHistory(NOW));
    assert.equal(Exit.isFailure(pruneExit), true, `pruneBotHistory must fail on ${mode} batch`);

    if (Exit.isFailure(pruneExit)) {
      const pruneErr = Cause.squash(pruneExit.cause);
      assert.ok(pruneErr instanceof D1Failed && pruneErr.operation === "bot-history.pruneHistory", `pruneBotHistory returns D1Failed on ${mode}`);
    }

    const knowledgeExit = await runExit(db, Effect.flatMap(BotHistoryStore, store =>
      store.syncKnowledgeSections([{ title: "T", url: "/t", text: "Body" }], "r1")));

    assert.equal(Exit.isFailure(knowledgeExit), true, `syncKnowledgeSections must fail on ${mode} batch`);

    if (Exit.isFailure(knowledgeExit)) {
      const knowledgeErr = Cause.squash(knowledgeExit.cause);
      assert.ok(knowledgeErr instanceof D1Failed && knowledgeErr.operation === "bot-history.syncKnowledgeSections", `syncKnowledgeSections returns D1Failed on ${mode}`);
    }

    const expireExit = await runExit(db, Effect.flatMap(WorkOrderStore, store => store.expireStale(NOW)));
    assert.equal(Exit.isFailure(expireExit), true, `WorkOrderStore.expireStale must fail on ${mode} batch`);

    if (Exit.isFailure(expireExit)) {
      const expireErr = Cause.squash(expireExit.cause);
      assert.ok(expireErr instanceof D1Failed && expireErr.operation === "work-order.expireStale", `expireStale returns D1Failed on ${mode}`);
    }
  }
});

test("Astra 5: requestReadDedupe drops in-flight GETs on PATCH so a post-PATCH GET hits the transport freshly", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  const url = `https://discord.com/api/v10/guilds/${GUILD_ID}/channels`;
  const get1Started = deferred();
  const releaseGet1 = deferred();
  let getCalls = 0;

  const transport = requestReadDedupe(withDiscordGlobalLimit(async (_input, init) => {
    const method = init?.method ?? "GET";

    if (method === "PATCH") {
      return Response.json({ version: "patched" });
    }

    getCalls += 1;

    if (getCalls === 1) {
      get1Started.resolve();
      await releaseGet1.promise;

      return Response.json({ version: "stale" });
    }

    return Response.json({ version: "fresh" });
  }, createDiscordGlobalLimit()));

  const decodeVersion = Schema.decodeUnknownSync(Schema.Struct({ version: Schema.String }));

  const get1Promise = runEffect(d1, discordFetchWithRetry(transport, url, { method: "GET" }, { retryRateLimits: false }));
  await get1Started.promise;

  const patchRes = await runEffect(d1, discordFetchWithRetry(transport, url, { method: "PATCH", body: "{}" }, { retryRateLimits: false }));
  assert.equal(patchRes.status, 200);

  const get2Promise = runEffect(d1, discordFetchWithRetry(transport, url, { method: "GET" }, { retryRateLimits: false }));
  releaseGet1.resolve();

  const [, get2Res] = await Promise.all([get1Promise, get2Promise]);
  assert.equal(getCalls, 2, "post-PATCH GET must hit the transport instead of reusing pre-PATCH in-flight GET");
  assert.equal(decodeVersion(await get2Res.json()).version, "fresh", "post-PATCH GET must return post-PATCH data");

  const get3Res = await runEffect(d1, discordFetchWithRetry(transport, url, { method: "GET" }, { retryRateLimits: false }));
  assert.equal(decodeVersion(await get3Res.json()).version, "fresh", "stale GET1 completion must not poison settled cache");
});

test("Astra 6: live_watch fresh queries preserve offset-timestamp equivalence (12:00-06:00 matches 18:00Z cutoff)", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  database.prepare("INSERT INTO live_watch (scope, group_id, report_code, evidence_at) VALUES ('raid', '1', 'AbCdEfGh12345678', '2026-12-18T12:00:00-06:00')").run();

  const exactZ = await runEffect(d1, Effect.flatMap(PullStore, store => store.listFreshWatches("2026-12-18T18:00:00Z")));
  assert.equal(exactZ.length, 1, "12:00-06:00 must match 18:00:00Z cutoff");
  assert.equal(exactZ[0]?.report_code, "AbCdEfGh12345678");

  const exactMillisZ = await runEffect(d1, Effect.flatMap(PullStore, store => store.listFreshWatches("2026-12-18T18:00:00.000Z")));
  assert.equal(exactMillisZ.length, 1, "12:00-06:00 must match 18:00:00.000Z cutoff");

  const hasFresh = await hasFreshLivePullWatches(d1, "2026-12-18T18:10:00.000Z");
  assert.equal(hasFresh, true, "hasFreshLivePullWatches at 18:10Z (18:00Z cutoff) must match 12:00-06:00");

  const pastCutoff = await runEffect(d1, Effect.flatMap(PullStore, store => store.listFreshWatches("2026-12-18T18:00:01Z")));
  assert.equal(pastCutoff.length, 0, "12:00-06:00 must not match a later 18:00:01Z cutoff");
  assert.equal(await hasFreshLivePullWatches(d1, "2026-12-18T18:10:01.000Z"), false);
});
