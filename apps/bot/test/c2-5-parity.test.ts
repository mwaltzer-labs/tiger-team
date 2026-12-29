import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Exit from "effect/Exit";
import type { D1Database } from "@tiger/core/d1-types";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { signRunToken } from "@tiger/core/run-token";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { PROD_VARS } from "../prod-vars.ts";
import { runGuildProfessions, runMyProfessions, runUpdateMyProfessions } from "../src/agent-professions.ts";
import { runSetMyCharacterSpec } from "../src/agent-specs.ts";
import { runGuildTimeOff } from "../src/agent-time-off.ts";
import { runAwayDraftCreate, runAwayDraftEdit, runAwayDraftGet } from "../src/away-draft-action.ts";
import { runAwayConfirm, runAwayFile } from "../src/away-file-action.ts";
import { runAwayList } from "../src/away-list-action.ts";
import { runAwayRemove } from "../src/away-remove-action.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { characterReadToken } from "../src/character-read-token.ts";
import { signCommandId } from "../src/command-context.ts";
import { handleGearCommand, processGearCommandJob } from "../src/gear-commands.ts";
import { consumeJobs, handleRequest, type Env } from "../src/index.ts";
import { handleMemberCommand } from "../src/member-commands.ts";
import { processProfessionForumJob, queueProfessionForum, runProfessionForumMaintenance } from "../src/profession-forum.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { run } from "./run-effect.ts";
import { trackAllStores } from "./store-runtime-tracker.ts";

const NOW = "2026-12-13T15:30:00.000Z";

const SECRET = "synthetic-form-secret-at-least-32-chars";

const M1 = "100000000000000001";

const M2 = "100000000000000002";

const GUILD = "200000000000000001";

const CH = "300000000000000001";

const RUN = "710000000000000001";

const limit = createDiscordGlobalLimit();

const transport = withDiscordGlobalLimit(async () => new Response("ok", { status: 200 }), limit);

function makeEnv(d1: D1Database): Env {
  return {
    ...BOT_ENV_DEFAULTS,
    ...PROD_VARS,
    AH_FILES: new MemoryAuctionBucket(),
    DB: d1,
    PUBLIC_SITE_ORIGIN: "https://tigerteam.gg",
    ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) },
    DISCORD_PUBLIC_KEY: "00".repeat(32),
    DISCORD_CLIENT_SECRET: "s",
    DISCORD_APPLICATION_ID: "100000000000000099",
    DISCORD_GUILD_ID: GUILD,
    DISCORD_BOT_TOKEN: "t",
    DISCORD_OFFICERS_CHANNEL_ID: CH,
    DISCORD_RAID_CHANNEL_ID: CH,
    DISCORD_REVIEW_CHANNEL_ID: CH,
    DISCORD_APPLICATIONS_CHANNEL_ID: CH,
    DISCORD_APPLY_CHANNEL_ID: CH,
    DISCORD_TRIAL_ROLE_ID: "300000000000000003",
    AGENT_RUN_TOKEN_SECRET: SECRET,
    FILES: { async get() { return null; } },
    FORM_SECRET: SECRET,
    JOBS: { async send() {} },
    JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
    AI: { async run() { throw new Error("no AI"); } },
    AI_GATEWAY_NAME: "local",
    AI_REVIEW_MODEL: "local",
  };
}

function seed(db: ReturnType<typeof openMigratedDatabase>["database"]): void {
  db.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Alpha', 'raider', '[]', ?), (?, 'Beta', 'officer', '[\"loot\"]', ?)").run(M1, NOW, M2, NOW);
  db.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Alden', 'Stone', 'warrior', 'arms', 'melee', 1)").run(M1);
  db.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status, discord_thread) VALUES (1, '2026-12-05T17:00:00Z', '2026-12-05T19:00:00Z', 'Raid', 'Raid One', 10, 0, 'done', 'thread-1')").run();
  db.prepare("INSERT INTO raid_bosses (raid_id, boss, position, status) VALUES (1, 'BossOne', 1, 'killed')").run();
  db.prepare("INSERT INTO addon_raid_settlements (raid_id, state, last_upload_at, updated_at, upload_generation) VALUES (1, 'settled', ?, ?, 1)").run(NOW, NOW);
}

function ctxOf(env: Env) {
  const { DB: _db, ...effectEnv } = env;

  return { env: effectEnv, now: NOW, transport, context: { waitUntil() {} } };
}

const commandMessage = Schema.decodeUnknownSync(Schema.Struct({
  type: Schema.Literal(4), data: Schema.Struct({ content: Schema.String }),
}));

test("C2-5 main paths run", async t => {
  const check = async (
    body: (
      db: ReturnType<typeof openMigratedDatabase>["database"],
      d1: ReturnType<typeof openMigratedDatabase>["d1"],
      env: Env,
      effectEnv: Omit<Env, "DB">,
    ) => Promise<void>,
  ) => {
    const { database, d1 } = openMigratedDatabase();
    t.after(() => { database.close(); });
    seed(database);
    const env = makeEnv(d1);
    const { DB: _db, ...effectEnv } = env;
    await body(database, d1, env, effectEnv);
  };

  await check(async (_db, d1, env) => {
    const reply = await run(d1, handleMemberCommand({
      id: "c1", name: "character", path: ["character", "set"], actorId: M1, token: "t", channelId: CH,
      values: new Map([["name", "Bryn Ash"], ["class", "mage"], ["spec", "frost"]]), users: {},
    }, ctxOf(env)));

    assert.match(commandMessage(await reply?.json()).data.content, /Bryn Ash — Mage · Frost/);
  });

  await check(async (_db, d1, env) => {
    const reply = await run(d1, handleMemberCommand({
      id: "c2", name: "profile", path: ["profile"], actorId: M1, token: "t", channelId: CH,
      values: new Map(), users: {},
    }, ctxOf(env)));

    assert.match(commandMessage(await reply?.json()).data.content, /Time zone.{0,6}Not set/);
  });

  await check(async (_db, d1, env) => {
    const reply = await run(d1, handleMemberCommand({
      id: "c3", name: "profile", path: ["profile"], actorId: M1, token: "t", channelId: CH,
      values: new Map([["timezone", "America/Chicago"]]), users: {},
    }, ctxOf(env)));

    assert.match(commandMessage(await reply?.json()).data.content, /Time zone saved: America\/Chicago/);
  });

  await check(async (_db, d1, env) => {
    const reply = await run(d1, handleMemberCommand({
      id: "c4", name: "schedule", path: ["schedule"], actorId: M1, token: "t", channelId: CH,
      values: new Map(), users: {},
    }, ctxOf(env)));

    assert.match(commandMessage(await reply?.json()).data.content, /No upcoming raids/);
  });

  await check(async (_db, d1, env) => {
    const reply = await run(d1, handleMemberCommand({
      id: "c5", name: "away", path: ["away"], actorId: M1, token: "t", channelId: CH,
      values: new Map(), users: {},
    }, ctxOf(env)));

    assert.partialDeepStrictEqual(await reply?.json(), { type: 9, data: { title: "Away notice" } });
  });

  await check(async (_db, d1, env) => {
    const reply = await run(d1, handleMemberCommand({
      id: "c6", name: "away", path: ["away"], actorId: M1, token: "t", channelId: CH,
      values: new Map([["when", "2026-12-20 to 2026-12-21 work"]]), users: {},
    }, ctxOf(env)));

    assert.match(commandMessage(await reply?.json()).data.content, /Enter the dates yourself/);
  });

  await check(async (_db, d1) => {
    const res = await run(d1, runAwayFile({ memberId: M1, source: "chat", from: "2026-12-20", to: "2026-12-21", reason: "travel", now: NOW }));

    assert.equal(res.kind, "applied");
  });

  await check(async (_db, d1) => {
    await run(d1, runAwayFile({ memberId: M1, source: "chat", from: "2026-12-20", to: "2026-12-21", reason: "travel", now: NOW }));
    const res = await run(d1, runAwayFile({ memberId: M1, source: "chat", from: "2026-12-20", to: "2026-12-21", reason: "travel", now: NOW }));

    assert.equal(res.kind, "applied");
    assert.equal(res.decision.outcome, "unchanged");
  });

  await check(async (_db, d1) => {
    await run(d1, runAwayFile({ memberId: M1, source: "chat", from: "2026-12-20", to: "2026-12-21", reason: "travel", now: NOW }));
    const res = await run(d1, runAwayList({ memberId: M1, source: "chat", now: NOW }));

    assert.equal(res.kind, "loaded");
  });

  await check(async (_db, d1) => {
    const filed = await run(d1, runAwayFile({ memberId: M1, source: "chat", from: "2026-12-20", to: "2026-12-21", reason: "travel", now: NOW }));
    assert.ok(filed.kind === "applied" && filed.decision.notice?.noticeId !== undefined);
    const res = await run(d1, runAwayRemove({ memberId: M1, source: "chat", noticeId: filed.decision.notice.noticeId }));

    assert.equal(res.kind, "applied");
  });

  await check(async (_db, d1) => {
    const created = await run(d1, runAwayDraftCreate({ memberId: M1, source: "discord", fromDate: null, toDate: null, reasonClass: null, now: NOW }));
    assert.equal(created.kind, "applied");
    const draftId = created.decision.draft.id;
    const loaded = await run(d1, runAwayDraftGet({ memberId: M1, source: "discord", draftId, now: NOW }));
    assert.equal(loaded.kind, "applied");
    const edited = await run(d1, runAwayDraftEdit({ memberId: M1, source: "discord", draftId, fromDate: "2026-12-22", toDate: "2026-12-23", reasonClass: "work", now: NOW }));

    assert.equal(edited.kind, "applied");
  });

  await check(async (_db, d1) => {
    const created = await run(d1, runAwayDraftCreate({ memberId: M1, source: "discord", fromDate: "2026-12-22", toDate: "2026-12-23", reasonClass: "work", now: NOW }));
    assert.equal(created.kind, "applied");
    const edited = await run(d1, runAwayDraftEdit({ memberId: M1, source: "discord", draftId: created.decision.draft.id, fromDate: "2026-12-22", toDate: "2026-12-23", reasonClass: "work", now: NOW }));
    assert.equal(edited.kind, "applied");
    const confirmed = await run(d1, runAwayConfirm({ memberId: M1, draftId: edited.decision.draft.id, now: NOW }));

    assert.equal(confirmed.kind, "applied");
  });

  await check(async (_db, d1) => {
    await run(d1, runAwayFile({ memberId: M1, source: "chat", from: "2026-12-20", to: "2026-12-21", reason: "travel", now: NOW }));
    const res = await run(d1, runGuildTimeOff({ memberId: M2, now: NOW }));

    assert.equal(res.kind, "loaded");
  });

  await check(async (_db, d1) => {
    const res = await run(d1, runGuildProfessions({ memberId: M1 }));

    assert.equal(res.kind, "empty");
  });

  await check(async (_db, d1, _env, effectEnv) => {
    const res = await run(d1, runMyProfessions(effectEnv, { memberId: M1, source: "chat" }));

    assert.equal(res.kind, "loaded");
  });

  await check(async (_db, d1, _env, effectEnv) => {
    const tok = await signCommandId("prof", "read", "1_0", `${SECRET}:${M1}:r1`);
    const args = { characterId: 1, revision: 0, primary: ["alchemy"], secondary: [], status: "confirmed", flexible: true };

    const res = await run(d1, runUpdateMyProfessions(effectEnv, {
      memberId: M1, source: "chat", now: NOW, requestId: "r1", readToken: tok,
      call: { id: "call1", rawArguments: JSON.stringify(args) },
    }, args));

    assert.equal(res.kind, "unknown_commit");
  });

  await check(async (_db, d1, _env, effectEnv) => {
    const tok = await characterReadToken(SECRET, M1, "r2", { id: 1, firstName: "Alden", lastName: "Stone", className: "warrior", spec: "arms", role: "melee", isMain: true });

    const res = await run(d1, runSetMyCharacterSpec(effectEnv, {
      memberId: M1, requestId: "r2", now: NOW, call: { id: "call2", rawArguments: "{}" },
    }, { characterId: 1, spec: "fury", role: "melee", readToken: tok }));

    assert.equal(res.kind, "applied");
  });

  await check(async (_db, d1, _env, effectEnv) => {
    await run(d1, queueProfessionForum(effectEnv, NOW));
  });

  await check(async (db, d1, _env, effectEnv) => {
    db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('profession_forum', ?, ?)").run(
      JSON.stringify({ enabled: true, forum_id: CH, category_id: "300000000000000002", allowed_role_ids: ["300000000000000003"], bot_user_id: "100000000000000099" }),
      NOW,
    );
    await run(d1, runProfessionForumMaintenance(effectEnv, NOW));
  });

  await check(async (db, d1, _env, effectEnv) => {
    db.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES ('profession_forum', 'profession_forum', 'profession_forum', '{}', 'created', 0, ?, ?)").run(NOW, NOW);

    const handled = await run(d1, processProfessionForumJob({
      id: "profession_forum", job_key: "profession_forum", kind: "profession_forum", payload: "{}",
      state: "created", attempts: 0, lease: 0, result_ref: null, error: null, created_at: NOW, updated_at: NOW, finished_at: null,
    }, effectEnv, transport, () => new Date(NOW)));

    assert.equal(handled, true);
  });

  await check(async (_db, d1, env) => {
    const reply = await run(d1, handleGearCommand({
      id: "g1", name: "gear", path: ["gear", "bis"], actorId: M1, token: "t", channelId: CH,
      values: new Map(), users: {},
    }, ctxOf(env)));

    assert.match(commandMessage(await reply?.json()).data.content, /No approved BiS list/);
  });

  await check(async (_db, d1, env) => {
    const reply = await run(d1, handleGearCommand({
      id: "g2", name: "loot", path: ["loot", "record"], actorId: M2, token: "t", channelId: CH,
      values: new Map([["raid", "1"], ["member", M1], ["item", "Blade"], ["boss", "BossOne"], ["reason", "Need"]]), users: {},
    }, ctxOf(env)));

    assert.equal(commandMessage(await reply?.json()).data.content, "Loot saved. The review is queued.");
  });

  const tracker = trackAllStores(t);

  await check(async (db, _d1, env) => {
    db.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state) VALUES (?, ?, 'Alpha#0', ?, 'prof', ?, '2026-12-13', 'received')").run(RUN, M1, CH, NOW);
    db.prepare("INSERT INTO bot_runs (run_id, owner, conversation_key, state, lease_until, lease_owner, created_at) VALUES (?, 'runner', 'c:1', 'running', '2026-12-13T16:00:00.000Z', 'o1', ?)").run(RUN, NOW);
    const tok = await signRunToken(SECRET, { v: 1, run: RUN, requester: M1, channel: CH, guild: GUILD, dm: false, exp: Math.floor(Date.parse("2026-12-13T16:00:00.000Z") / 1_000) });
    tracker.reset();

    const response = await handleRequest(new Request("https://tigerteam.gg/agent-tools/read/guild_professions", {
      method: "POST",
      headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
      body: JSON.stringify({ callId: "c1", arguments: "{}" }),
    }), env, { waitUntil() {} }, undefined, fetch, () => new Date(NOW));

    assert.equal(response.status, 200);
    tracker.assertAllReleased();
  });

  await check(async (_db, d1, env) => {
    await run(d1, handleGearCommand({
      id: "g3", name: "loot", path: ["loot", "record"], actorId: M2, token: "t", channelId: CH,
      values: new Map([["raid", "1"], ["member", M1], ["item", "Blade"], ["boss", "BossOne"], ["reason", "Need"]]), users: {},
    }, ctxOf(makeEnv(d1))));

    const fakeFetch: typeof fetch = async (input, init) => (
      (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase() === "GET"
        ? Response.json([])
        : Response.json({ id: "700000000000000001", channel_id: "thread-1", content: "" })
    );

    tracker.reset();
    let acked = 0;
    let retried = 0;

    await consumeJobs({
      messages: [
        { body: { id: "gear-loot-review:g3" }, ack() { acked += 1; }, retry() { retried += 1; } },
      ],
    }, env, fakeFetch);

    assert.equal(acked, 1);
    assert.equal(retried, 0);
    tracker.assertAllReleased();
  });
});

test("C2-5 converted catch blocks preserve retry, fallback reply, and LeaseLost behavior", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  seed(database);
  const env = makeEnv(d1);
  const { DB: _db, ...effectEnv } = env;

  database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES ('bad-gear', 'bad-gear', 'gear_deploy_delivery', '{', 'created', 0, ?, ?)").run(NOW, NOW);

  await assert.rejects(() => run(d1, processGearCommandJob({
    id: "bad-gear", job_key: "bad-gear", kind: "gear_deploy_delivery", payload: "{",
    state: "created", attempts: 0, lease: 0, result_ref: null, error: null, created_at: NOW, updated_at: NOW, finished_at: null,
  }, effectEnv, transport, () => new Date(NOW))));

  const retriedGear = database.prepare("SELECT state, attempts FROM jobs WHERE id = 'bad-gear'").get();
  assert.deepEqual(retriedGear && { ...retriedGear }, { state: "created", attempts: 1 });

  database.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('profession_forum', ?, ?)").run(
    JSON.stringify({ enabled: true, forum_id: CH, category_id: "300000000000000002", allowed_role_ids: ["300000000000000003"], bot_user_id: "100000000000000099" }),
    NOW,
  );
  database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES ('profession_forum', 'profession_forum', 'profession_forum', '{}', 'created', 0, ?, ?)").run(NOW, NOW);

  const missingTransport = withDiscordGlobalLimit(async () => new Response("missing", { status: 404 }), limit);

  await assert.rejects(
    () => run(d1, processProfessionForumJob({
      id: "profession_forum", job_key: "profession_forum", kind: "profession_forum", payload: "{}",
      state: "created", attempts: 0, lease: 0, result_ref: null, error: null, created_at: NOW, updated_at: NOW, finished_at: null,
    }, effectEnv, missingTransport, () => new Date(NOW))),
    /operator review required/u,
  );

  const retriedForum = database.prepare("SELECT state, attempts FROM jobs WHERE id = 'profession_forum'").get();
  assert.deepEqual(retriedForum && { ...retriedForum }, { state: "created", attempts: 1 });

  const failingDb = (error: Error): D1Database => ({
    prepare() { throw error; },
  });

  const gearReply = await run(failingDb(new Error("boom")), handleGearCommand({
    id: "g-fail", name: "gear", path: ["gear", "bis"], actorId: M1, token: "t", channelId: CH,
    values: new Map(), users: {},
  }, ctxOf(env)));

  assert.ok(gearReply !== null);
  assert.equal(gearReply.status, 200);
  assert.match(await gearReply.text(), /couldn't load the BiS list/iu);

  const memberReply = await run(failingDb(new Error("boom")), handleMemberCommand({
    id: "m-fail", name: "schedule", path: ["schedule"], actorId: M1, token: "t", channelId: CH,
    values: new Map(), users: {},
  }, ctxOf(env)));

  assert.ok(memberReply !== null);
  assert.equal(memberReply.status, 200);
  assert.match(await memberReply.text(), /try again/iu);

  await assert.rejects(
    () => run(failingDb(new LeaseLost("closed")), handleMemberCommand({
      id: "m-lease", name: "profile", path: ["profile"], actorId: M1, token: "t", channelId: CH,
      values: new Map(), users: {},
    }, ctxOf(env))),
    LeaseLost,
  );

  const syncGuard = handleGearCommand({
    id: "g-other", name: "other", path: ["other"], actorId: M1, token: "t", channelId: CH,
    values: new Map(), users: {},
  }, ctxOf(env));

  assert.equal(Exit.isExit(syncGuard) && Exit.isSuccess(syncGuard), true);
  assert.equal(await run(failingDb(new Error("unused")), syncGuard.pipe(Effect.as(null))), null);
});
