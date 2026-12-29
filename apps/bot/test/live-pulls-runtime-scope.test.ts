import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import { effectTools } from "./bound-tools.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Exit from "effect/Exit";
import type { D1Database } from "@tiger/core/d1-types";
import { PROD_VARS } from "../prod-vars.ts";
import worker, { consumeJobs, type Env } from "../src/index.ts";
import { livePullsEnabled, processLivePullJob, runLivePullMinute, runLivePullWatcher, setLivePulls } from "../src/live-pulls.ts";
import * as Effect from "effect/Effect";
import { type JobRecord, JobsStore } from "../src/stores/jobs-store.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { FORUM, GUILD_ID, LIVE_NOW, NIGHT_TICKS, stack } from "./live-pull-fixture.ts";
import { trackAllStores } from "./store-runtime-tracker.ts";
import { run, runPure } from "./run-effect.ts";
import { CODE, ENV_SECRETS, OFFICER_ID, testWclOfficerTools } from "./warcraftlogs-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

function makeWorkerEnv(d1: D1Database, base: ReturnType<typeof stack>["env"]): Env {
  const env: Env = {
    ...BOT_ENV_DEFAULTS,
    ...PROD_VARS,
    AH_FILES: new MemoryAuctionBucket(),
    DB: d1,
    PUBLIC_SITE_ORIGIN: "https://tigerteam.gg",
    ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) },
    DISCORD_PUBLIC_KEY: "00".repeat(32),
    DISCORD_CLIENT_SECRET: "synthetic-client-secret",
    DISCORD_APPLICATION_ID: base.DISCORD_APPLICATION_ID,
    DISCORD_GUILD_ID: GUILD_ID,
    DISCORD_BOT_TOKEN: base.DISCORD_BOT_TOKEN,
    DISCORD_OFFICERS_CHANNEL_ID: "300000000000000002",
    DISCORD_RAID_CHANNEL_ID: "300000000000000002",
    DISCORD_REVIEW_CHANNEL_ID: "300000000000000002",
    DISCORD_APPLICATIONS_CHANNEL_ID: "300000000000000002",
    DISCORD_APPLY_CHANNEL_ID: "300000000000000002",
    DISCORD_TRIAL_ROLE_ID: "300000000000000003",
    DISCORD_LIVE_PULLS_FORUM_ID: FORUM,
    FILES: { async get() { return null; } },
    FORM_SECRET: "synthetic-form-secret-at-least-32-chars",
    JOBS: base.JOBS ?? { async send() {} },
    JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
    AI: { async run() { throw new Error("Test must not call AI"); } },
    AI_GATEWAY_NAME: "local",
    AI_REVIEW_MODEL: "local",
    ...ENV_SECRETS,
  };

  if (base.PI_AGENT !== undefined) {
    return { ...env, PI_AGENT: base.PI_AGENT };
  }

  return env;
}

test("live-pulls entry points open zero runtimes when skipped and one when active, including worker.scheduled and consumeJobs", async t => {
  const s = stack();
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; s.f.database.close(); });
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});

  const tracker = trackAllStores(t);

  assert.equal(Exit.isExit(runLivePullMinute({ ...s.env, PI_AGENT: undefined }, LIVE_NOW, s.transport)), true);
  const { DISCORD_LIVE_PULLS_FORUM_ID: _forum, ...noForumEnv } = s.env;
  assert.equal(Exit.isExit(runLivePullMinute(noForumEnv, LIVE_NOW, s.transport)), true);
  assert.equal(Exit.isExit(runLivePullMinute({ ...s.env, WCL_CLIENT_ID: undefined }, LIVE_NOW, s.transport)), true);

  const otherJob: JobRecord = {
    id: "other:1",
    job_key: "other:1",
    kind: "raid_command_post",
    payload: "{}",
    state: "created",
    attempts: 0,
    lease: 0,
    error: null,
    result_ref: null,
    created_at: LIVE_NOW,
    updated_at: LIVE_NOW,
    finished_at: null,
  };

  const skippedOther = processLivePullJob(otherJob, s.env, withDiscordGlobalLimit(s.transport, createDiscordGlobalLimit()), LIVE_NOW);
  assert.equal(Exit.isExit(skippedOther) && Exit.isSuccess(skippedOther) && skippedOther.value === false, true);
  tracker.assertAllReleased();

  const officerTools = effectTools(s.env, testWclOfficerTools(s.env, withDiscordGlobalLimit(s.transport, createDiscordGlobalLimit()), { requester: OFFICER_ID, channelId: "300000000000000002", now: LIVE_NOW }));
  const toggleTool = officerTools.find(item => item.definition.function.name === "live_pull_analysis");
  assert.ok(toggleTool !== undefined);
  await runPure(toggleTool.run(JSON.stringify({ enabled: false }), { id: "t1" }));
  tracker.assertAllReleased();
  tracker.reset();

  await run(s.f.db, runLivePullWatcher(s.env, LIVE_NOW, withDiscordGlobalLimit(s.transport, createDiscordGlobalLimit())));
  tracker.assertAllReleased();
  tracker.reset();

  await run(s.f.db, setLivePulls(true, OFFICER_ID, LIVE_NOW));
  tracker.assertAllReleased();
  tracker.reset();

  s.wcl.clock = Date.parse(NIGHT_TICKS[0]);
  await run(s.f.db, runLivePullWatcher(s.env, NIGHT_TICKS[0], withDiscordGlobalLimit(s.transport, createDiscordGlobalLimit())));
  tracker.assertAllReleased();
  tracker.reset();

  const minuteAt = "2026-12-14T02:11:00.000Z";
  s.wcl.clock = Date.parse(minuteAt);
  globalThis.fetch = s.transport;
  const workerEnv = makeWorkerEnv(s.f.db, s.env);
  await worker.scheduled({ scheduledTime: Date.parse(minuteAt) }, workerEnv);
  tracker.assertAllReleased();
  tracker.reset();

  const firstJobId = s.jobs.sent[0];
  assert.ok(firstJobId !== undefined);
  let acked = 0;

  await consumeJobs({
    queue: "tiger-team-jobs",
    messages: [{ body: { id: firstJobId }, ack() { acked += 1; }, retry() {} }],
  }, workerEnv, s.transport);

  assert.equal(acked, 1);
  tracker.assertAllReleased();
  tracker.reset();

  const fullTickAt = "2026-12-14T02:15:00.000Z";
  s.wcl.clock = Date.parse(fullTickAt);
  s.f.database.prepare("INSERT OR REPLACE INTO live_watch (scope, group_id, report_code, evidence_at) VALUES ('raid', '1', ?, ?)").run(CODE, "2026-12-14T02:14:00.000Z");

  await worker.scheduled({ scheduledTime: Date.parse(fullTickAt) }, workerEnv).catch(() => undefined);
  tracker.assertAllReleased();
});

test("live-pulls paths keep their results", async t => {
  const s = stack();
  t.after(() => { s.f.database.close(); });
  t.mock.method(console, "warn", () => {});
  const { db } = s.f;
  const { env } = s;
  const transport = withDiscordGlobalLimit(s.transport, createDiscordGlobalLimit());
  assert.equal(await run(db, livePullsEnabled()), true);
  await run(db, setLivePulls(false, OFFICER_ID, LIVE_NOW));
  await run(db, runLivePullWatcher(env, LIVE_NOW, transport));
  assert.equal(s.jobs.sent.length, 0);
  await run(db, setLivePulls(true, OFFICER_ID, LIVE_NOW));
  await run(db, runLivePullMinute(env, LIVE_NOW, s.transport));

  s.wcl.clock = Date.parse(NIGHT_TICKS[0]);
  await run(db, runLivePullWatcher(env, NIGHT_TICKS[0], transport));
  await run(db, runLivePullMinute(env, "2026-12-14T02:11:00.000Z", s.transport));

  let checkedFirstPull = false;

  for (const now of NIGHT_TICKS) {
    s.wcl.clock = Date.parse(now);
    await run(db, runLivePullWatcher(env, now, transport));

    for (const id of s.jobs.sent.splice(0)) {
      const job = await run(db, Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id })));
      assert.ok(job);
      assert.equal(await run(db, processLivePullJob(job, env, transport, now)), true);

      if (id.endsWith(":2")) checkedFirstPull = true;
    }
  }

  assert.equal(checkedFirstPull, true);
  assert.equal(s.discord.posts.length, 4);

  const summaryAt = "2026-12-14T04:05:00.000Z";
  s.wcl.clock = Date.parse(summaryAt);
  await run(db, runLivePullWatcher(env, summaryAt, transport));

  const nightId = s.jobs.sent.splice(0)[0];
  assert.ok(nightId !== undefined);
  const nightJob = await run(db, Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id: nightId })));
  assert.ok(nightJob);
  assert.equal(await run(db, processLivePullJob(nightJob, env, transport, summaryAt)), true);
  assert.match(s.discord.posts.at(-1)?.payload.content ?? "", /Night summary/);
});
