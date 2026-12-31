import { PROGRESS_AFTER_MS } from "../src/bot-progress.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as nextTurn, setTimeout as pause } from "node:timers/promises";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { D1Database } from "@tiger/core/d1-types";
import { JobsStore } from "../src/stores/jobs-store.ts";
import { MAX_JOB_ATTEMPTS } from "@tiger/core/lifecycle/job";
import { prepareDiscordMention } from "../src/bot-requests.ts";
import { failBotRun, processBotRunJob, runBotRunMaintenance } from "../src/bot-runner.ts";
import { queueReaction } from "../src/bot-effects.ts";
import { DEFAULT_RUN_BUDGET, HEARTBEAT_MS } from "../src/bot-run-state.ts";
import { plannerTrace } from "../src/bot-history.ts";
import { consumeJobs } from "../src/index.ts";
import { RunStore, runJobId, type LeaseResult } from "../src/stores/run-store.ts";
import { PRELOAD_MS } from "../src/loop-limits.ts";
import { CHANNEL, MEMBER, NOW, OTHER, REQUEST, fakePi, loopFixture, type FixtureOptions } from "./bot-loop-fixture.ts";
import { fakeClock } from "./fake-clock.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runTestEffect, runPrepared } from "./run-effect.ts";

const SECOND = "900000000000000002";

const ACTOR = { member_id: "bot-runner" };

const ANSWER = "Raids start Wednesday.";

const DAY_MS = 86_400_000;

function runnerFixture(options: FixtureOptions = {}) {
  const f = loopFixture(options);
  const sent: string[] = [];
  const delayed: { body: { id: string }; delaySeconds: number }[] = [];
  let pi = fakePi([], ANSWER);
  const deliveries: Promise<unknown>[] = [];
  const releases: (() => void)[] = [];

  f.state.dedupeNonces = true;
  Object.assign(f.env, { JOBS: { async send(message: { id: string }, options?: { delaySeconds: number }) {
    if (options === undefined) sent.push(message.id);
    else delayed.push({ body: message, delaySeconds: options.delaySeconds });
  } }, PI_AGENT: pi.service });

  const script = (...args: Parameters<typeof fakePi>) => {
    pi = fakePi(...args);
    Object.assign(f.env, { PI_AGENT: pi.service });

    return pi;
  };

  const job = async (id = REQUEST) => {
    const row = await runTestEffect(f.d1, Effect.flatMap(JobsStore, store => store.get(ACTOR, { id: runJobId(id) })));

    assert.ok(row, "the run has a job");

    return row;
  };

  const deliver = (id = REQUEST, now = new Date().toISOString()) => {
    const delivery = (async () => runTestEffect(f.env, processBotRunJob(await job(id), f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), now)))();

    deliveries.push(delivery);

    return delivery;
  };

  const close = async () => {
    for (const release of releases) release();
    await Promise.race([Promise.allSettled(deliveries), pause(5_000, undefined, { ref: false })]);
    f.close();
  };

  const run = (id = REQUEST) => f.database.prepare("SELECT * FROM bot_runs WHERE run_id = ?").get(id);
  const request = (id = REQUEST) => f.database.prepare("SELECT state, reason, reply_id FROM bot_requests WHERE message_id = ?").get(id);
  const content = (index = 0) => String(f.state.posts[index]?.body["content"]);

  const reopen = (id = REQUEST) => {
    f.database.prepare("UPDATE bot_runs SET state = 'queued', lease_owner = NULL, lease_until = NULL, finished_at = NULL WHERE run_id = ?").run(id);
    f.database.prepare("UPDATE jobs SET state = 'created', finished_at = NULL WHERE id = ?").run(runJobId(id));
  };

  return { ...f, close, releases, sent, delayed, job, deliver, run, request, content, reopen, script, started: () => pi.started };
}

const flush = async () => { for (let turn = 0; turn < 40; turn++) await nextTurn(); };

async function until(condition: () => boolean, label: string): Promise<void> {
  const deadline = performance.now() + 10_000;

  while (!condition() && performance.now() < deadline) await nextTurn();
  assert.ok(condition(), label);
}

test("the hook saves the request and a start record, queues the run ID only, signals typing, and returns before the answer", async t => {
  const f = runnerFixture();
  t.after(f.close);

  await f.mention();

  assert.deepEqual(f.sent, [`bot-run:${REQUEST}`], "the queue message holds the run ID and nothing else");
  assert.equal(f.state.posts.length, 0, "no reply yet");
  assert.equal(f.started().length, 0, "no model call in the hook");
  assert.deepEqual(f.features, [], "no model call of any feature");
  assert.ok(f.state.typing >= 1, "typing starts at once");
  assert.equal(f.run()?.["owner"], "runner");
  assert.equal(f.run()?.["state"], "queued");
  assert.equal(f.run()?.["conversation_key"], `${CHANNEL}:${MEMBER}`);
  assert.deepEqual(JSON.parse(String(f.run()?.["budget"])), { modelRounds: 160, elapsedMs: 840_000 });
  assert.equal(f.request()?.["state"], "received");
  assert.equal(f.count("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'bot_request_run'"), 1);

  assert.equal(f.count("SELECT COUNT(*) AS n FROM bot_runs"), 1);
});

test("two copies of a queued mention can send the same job ID", async t => {
  const f = runnerFixture();
  t.after(f.close);
  const requests = await Promise.all([f.mentionRequest(REQUEST, "When is raid?"), f.mentionRequest(REQUEST, "When is raid?")]);

  const replies = await Promise.all(requests.map(request => runPrepared(f.env, prepareDiscordMention(request, f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW))));

  assert.deepEqual(replies.map(reply => reply.status), [200, 200]);
  assert.deepEqual(f.sent, [runJobId(REQUEST), runJobId(REQUEST)]);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM bot_runs"), 1);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'bot_request_run'"), 1);
});

test("the relay can retry a mention after its first queue send fails", async t => {
  const f = runnerFixture();
  t.after(f.close);
  let sends = 0;

  const env = { ...f.env, JOBS: { async send() {
    if (++sends === 1) throw new Error("Queue unavailable");
  } } };

  const mention = async () => f.captured(async () => runPrepared(env, prepareDiscordMention(await f.mentionRequest(REQUEST, "When is raid?"), env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW)));

  assert.equal((await mention()).status, 503);
  assert.equal((await mention()).status, 200);
  assert.equal(sends, 2);
});

test("a relay retry sends a queued mention whose intake stopped before the queue send", async t => {
  const f = runnerFixture();
  t.after(f.close);
  await f.mention();
  f.sent.length = 0;
  f.database.prepare("UPDATE jobs SET state = 'enqueued' WHERE id = ?").run(runJobId(REQUEST));

  await f.mention();

  assert.deepEqual(f.sent, [runJobId(REQUEST)]);
  assert.equal((await f.job()).attempts, 0);
});

test("a queue delivery runs the request: one reply, one saved reply ID, one daily slot, then the run is done", async t => {
  const f = runnerFixture();
  t.after(f.close);
  await f.mention();

  assert.equal(await f.deliver(), true);

  assert.equal(f.state.posts.length, 1);
  assert.equal(f.state.posts[0]?.body["flags"], 4, "a link in the answer shows no preview card");
  assert.equal(f.content(), `<@${MEMBER}> ${ANSWER}`);
  assert.equal(f.run()?.["state"], "done");
  assert.equal(f.request()?.["reply_id"], "800000000000000100");
  assert.equal(f.count("SELECT COUNT(*) AS n FROM ai_reservations WHERE request_id = ?", REQUEST), 1);
  assert.equal((await f.job()).state, "done");
});

test("a duplicate queue delivery does not start the work twice: one reply, one model call, one daily slot", async t => {
  const f = runnerFixture();
  t.after(f.close);
  await f.mention();

  assert.deepEqual(await Promise.all([f.deliver(), f.deliver()]), [true, true]);
  assert.equal(f.state.posts.length, 1);
  assert.equal(f.started().length, 1, "one model call");
  assert.equal((await f.job()).attempts, 1);

  const copies = f.delayed.length;

  assert.equal(await f.deliver(), true);
  assert.equal(f.delayed.length, copies);
  assert.equal(f.state.posts.length, 1);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM ai_reservations WHERE request_id = ?", REQUEST), 1);
});

test("a worker that stops before the post leaves a lease; the next delivery takes it after it ends and posts once", async t => {
  const f = runnerFixture();
  t.after(f.close);
  await f.mention();

  let stopped = false;

  f.state.slow = async request => {
    if (request === `POST /channels/${CHANNEL}/messages` && !stopped) {
      stopped = true;
      throw new Error("The worker stopped.");
    }
  };

  await assert.rejects(f.deliver(), /worker stopped|fetch failed/u);
  assert.equal(f.state.posts.length, 0);
  assert.equal(f.request()?.["reason"], "answer", "the answer is saved");
  assert.equal(f.run()?.["state"], "queued", "the failed attempt gives its lease back");

  assert.equal(await f.deliver(), true);
  assert.equal(f.state.posts.length, 1);
  assert.equal(f.content(), `<@${MEMBER}> ${ANSWER}`);
  assert.equal(f.started().length, 1, "the saved answer is not asked for again");
  assert.equal(f.count("SELECT COUNT(*) AS n FROM ai_reservations WHERE request_id = ?", REQUEST), 1);
});

test("repair queues the run after the only worker stops and its lease expires", async t => {
  const f = runnerFixture();
  t.after(f.close);
  await f.mention();

  const live = new Date(Date.now() + 40_000).toISOString();

  f.sent.length = 0;
  f.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'dead-worker', lease_until = ?, started_ms = ? WHERE run_id = ?").run(live, Date.now() - 5_000, REQUEST);
  f.database.prepare("UPDATE jobs SET state = 'running', attempts = 1 WHERE id = ?").run(runJobId(REQUEST));
  assert.equal(await f.deliver(), true);
  assert.equal((await f.job()).attempts, 1);
  assert.equal(f.state.posts.length, 0);
  await runTestEffect(f.env, runBotRunMaintenance(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit())));
  assert.deepEqual(f.sent, []);

  const before = Number(f.run()?.["started_ms"]);

  f.database.prepare("UPDATE bot_runs SET lease_until = ? WHERE run_id = ?").run(new Date(Date.now() - 1_000).toISOString(), REQUEST);
  await runTestEffect(f.env, runBotRunMaintenance(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit())));
  assert.deepEqual(f.sent, [runJobId(REQUEST)]);
  assert.equal(await f.deliver(), true);
  assert.equal(Number(f.run()?.["started_ms"]), before);
  assert.equal(f.state.posts.length, 1);
  assert.equal(f.run()?.["state"], "done");
});

for (const [leaseOffset, delaySeconds, attempts] of [[39_500, 42, 1], [1_000, 10, 1], [39_500, 42, MAX_JOB_ATTEMPTS]] as const) {
  test(`a busy delivery with attempt count ${attempts} sends one copy with a ${delaySeconds}-second delay`, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const f = runnerFixture();
    t.after(f.close);
    await f.mention();

    const id = runJobId(REQUEST);
    const until = new Date(Date.now() + leaseOffset).toISOString();

    f.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'worker', lease_until = ? WHERE run_id = ?").run(until, REQUEST);
    f.database.prepare("UPDATE jobs SET state = 'running', attempts = ? WHERE id = ?").run(attempts, id);
    const actions: string[] = [];
    const copiesAtAck: typeof f.delayed = [];

    const message = {
      body: { id },
      ack() {
        copiesAtAck.push(...f.delayed);
        actions.push("ack");
      },
      retry() { actions.push("retry"); },
    };

    await f.captured(() => consumeJobs({ messages: [message] }, f.env, f.transport));

    assert.deepEqual(actions, ["ack"]);
    assert.deepEqual(copiesAtAck, [{ body: { id }, delaySeconds }]);
    assert.deepEqual(f.delayed, copiesAtAck);
    assert.equal((await f.job()).attempts, attempts);

    const copy = f.delayed[0];

    assert.ok(copy);
    t.mock.timers.tick(copy.delaySeconds * 1_000);
    actions.length = 0;
    await f.captured(() => consumeJobs({ messages: [{ ...message, body: copy.body }] }, f.env, f.transport));

    assert.deepEqual(actions, ["ack"]);
    assert.equal(f.run()?.["state"], "done");
    assert.equal(f.state.posts.length, 1);
    assert.match(f.content(), attempts === MAX_JOB_ATTEMPTS ? /did not go through/u : /Raids start Wednesday/u);
    assert.deepEqual(f.delayed, [{ body: { id }, delaySeconds }]);
  });
}

test("a request lease that a stopped worker left delays the next delivery until it ends and spends no attempt", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const f = runnerFixture();
  t.after(f.close);
  Object.assign(f.env, { BOT_PROGRESS_AFTER_MS: String(DAY_MS) });
  await f.mention();
  const id = runJobId(REQUEST);

  f.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'dead-worker', lease_until = ?, started_ms = ? WHERE run_id = ?").run(new Date(Date.now() - 1_000).toISOString(), Date.now() - 50_000, REQUEST);
  f.database.prepare("UPDATE bot_requests SET lease_until = ? WHERE message_id = ?").run(new Date(Date.now() + 100_000).toISOString(), REQUEST);
  f.database.prepare("UPDATE jobs SET state = 'running', attempts = ? WHERE id = ?").run(MAX_JOB_ATTEMPTS - 1, id);
  const retries: number[] = [];
  let acks = 0;

  const message = {
    body: { id },
    ack() { acks += 1; },
    retry(options?: { delaySeconds: number }) { retries.push(options?.delaySeconds ?? 0); },
  };

  for (let delivery = 0; delivery < 6 && acks === 0; delivery++) {
    await f.captured(() => consumeJobs({ messages: [message] }, f.env, f.transport));
    t.mock.timers.tick((retries[delivery] ?? 0) * 1_000);
  }

  assert.equal(acks, 1);
  assert.match(f.content(), /Raids start Wednesday/u, "the member gets the answer, not the failure reply");
  assert.equal(retries.length, 1, "one wait for the request lease");
  assert.ok((retries[0] ?? 0) >= 100, "the wait covers the rest of the request lease");
  assert.equal(f.run()?.["state"], "done");
  assert.equal((await f.job()).attempts, MAX_JOB_ATTEMPTS, "only the attempt that answered was spent");
});

test("the queue retries the delivery when the delayed send fails and the live job reaches its attempt limit", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const f = runnerFixture();
  t.after(f.close);
  await f.mention();

  const id = runJobId(REQUEST);
  const until = new Date(Date.now() + 40_000).toISOString();

  f.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'worker', lease_until = ? WHERE run_id = ?").run(until, REQUEST);
  f.database.prepare("UPDATE jobs SET state = 'running', attempts = ? WHERE id = ?").run(MAX_JOB_ATTEMPTS - 1, id);

  const env = { ...f.env, JOBS: { async send() {
    f.database.prepare("UPDATE jobs SET attempts = ? WHERE id = ?").run(MAX_JOB_ATTEMPTS, id);
    throw new Error("Queue unavailable");
  } } };

  const acknowledgments: string[] = [];
  const retryDelays: (number | undefined)[] = [];

  const message = {
    body: { id },
    ack() { acknowledgments.push(id); },
    retry(options?: { delaySeconds: number }) { retryDelays.push(options?.delaySeconds); },
  };

  await f.captured(() => consumeJobs({ messages: [message] }, env, f.transport));

  assert.deepEqual(acknowledgments, []);
  assert.deepEqual(retryDelays, [42]);
  assert.equal((await f.job()).state, "running");
  assert.equal(f.state.posts.length, 0);
});

for (const [name, leaseOffset, attempts, jobState] of [
  ["the DLQ leaves a live run to its worker and checks it again later", 40_000, 1, "running"],
  ["the DLQ closes the job of a finished run", null, 1, "done"],
  ["the DLQ fails an expired run and sends its failure reply", -1_000, 1, "failed"],
] as const) {
  test(name, async t => {
    const f = runnerFixture();
    t.after(f.close);
    await f.mention();

    if (leaseOffset === null) await f.deliver();
    else f.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'worker', lease_until = ? WHERE run_id = ?").run(new Date(Date.now() + leaseOffset).toISOString(), REQUEST);
    f.database.prepare("UPDATE jobs SET state = 'running', attempts = ? WHERE id = ?").run(attempts, runJobId(REQUEST));
    const replies = f.state.posts.length;

    const actions: string[] = [];

    const message = {
      body: { id: runJobId(REQUEST) },
      ack() { actions.push("ack"); },
      retry() { actions.push("retry"); },
    };

    await f.captured(() => consumeJobs({ queue: "tiger-team-jobs-dlq", messages: [message] }, f.env, f.transport));

    assert.deepEqual(actions, ["ack"]);
    assert.deepEqual(f.delayed.map(copy => copy.body.id), jobState === "running" ? [runJobId(REQUEST)] : []);
    const job = await f.job();
    assert.equal(job.state, jobState);
    assert.equal(job.attempts, attempts);
    assert.equal(job.error, jobState === "failed" ? "Queue delivery limit reached" : null);
    assert.equal(f.logs.some(line => line.includes("job_error")), jobState === "failed");
    assert.equal(f.state.posts.length, replies + (jobState === "failed" ? 1 : 0));

    if (jobState === "failed") {
      assert.ok(f.logs.some(line => line.includes("QueueDeliveryLimit")));
      assert.match(f.content(), /did not go through/u);
      assert.equal(f.run()?.["state"], "done");
    }
  });
}

test("a lost response on the reply post: the retry gets the same message back and posts nothing more", async t => {
  const f = runnerFixture();
  t.after(f.close);
  await f.mention();
  f.state.lostResponses.add("POST");

  await assert.rejects(f.deliver());
  assert.equal(f.state.posts.length, 1, "Discord applied the post");
  assert.equal(f.request()?.["reply_id"], null, "the reply ID is not saved yet");

  assert.equal(await f.deliver(), true);
  assert.equal(f.state.posts.length, 1, "the repeat is one message");
  assert.equal(f.request()?.["reply_id"], "800000000000000100");
  assert.equal(f.run()?.["state"], "done");
});

function withProgress(f: ReturnType<typeof runnerFixture>, messageId = "800000000000000555") {
  f.database.prepare("UPDATE bot_runs SET progress_id = ?, progress_text = 'On it.' WHERE run_id = ?").run(messageId, REQUEST);

  return messageId;
}

test("guild answers tag the requester once on both new replies and progress edits", async t => {
  for (const edit of [false, true]) {
    const f = runnerFixture();
    t.after(f.close);
    const address = edit ? `<@!${MEMBER}> <@${MEMBER}>,` : `<@${MEMBER}>`;

    f.script([], `${address} We have 43 active raiders. Ask <@${OTHER}>.`);
    await f.mention();

    if (edit) withProgress(f);
    await f.deliver();
    const body = (edit ? f.state.edits : f.state.posts).at(-1)?.body;

    assert.equal(body?.["content"], `<@${MEMBER}>${edit ? "," : ""} We have 43 active raiders. Ask <@${OTHER}>.`);
    assert.deepEqual(body?.["allowed_mentions"], edit ? { parse: [] } : { parse: [], users: [MEMBER] });
  }
});

test("the final answer replaces the progress line in the same message; a lost response on the edit gives one visible reply", async t => {
  const f = runnerFixture();
  t.after(f.close);
  await f.mention();
  const progress = withProgress(f);
  f.state.lostResponses.add("PATCH");

  await assert.rejects(f.deliver());
  assert.equal(f.state.edits.length, 1, "Discord applied the edit");
  assert.equal(f.request()?.["reply_id"], null);

  assert.equal(await f.deliver(), true);
  assert.equal(f.state.posts.length, 0, "no second message");
  assert.deepEqual(f.state.edits.map(edit => [edit.id, edit.body["content"]]), [[progress, `<@${MEMBER}> ${ANSWER}`], [progress, `<@${MEMBER}> ${ANSWER}`]], "the repeat is the same text in the same message");
  assert.equal(f.request()?.["reply_id"], progress);
  assert.ok(f.state.edits.every(edit => edit.body["flags"] === 4), "the edited answer shows no preview card either");
  assert.equal(f.run()?.["state"], "done");
});

test("a rate limit on the edit is waited out and the edit applies once", async t => {
  const f = runnerFixture();
  t.after(f.close);
  await f.mention();
  const progress = withProgress(f);
  f.state.editRateLimits = 1;

  assert.equal(await f.deliver(), true);
  assert.equal(f.state.paths.filter(path => path.startsWith(`PATCH /channels/${CHANNEL}/messages/${progress}`)).length, 2, "one 429, then the edit");
  assert.equal(f.state.edits.length, 1);
  assert.equal(f.state.posts.length, 0);
  assert.equal(f.run()?.["state"], "done");
});

test("a long answer replaces the progress line with its first part and posts the rest as replies", async t => {
  const f = runnerFixture();
  t.after(f.close);
  const long = `${"Raid word. ".repeat(250)}End.`;
  f.script([], long);
  await f.mention();
  const progress = withProgress(f);

  assert.equal(await f.deliver(), true);
  assert.equal(f.state.edits.length, 1);
  assert.equal(f.state.edits[0]?.id, progress);
  assert.equal(f.state.posts.length, 1, "the second part is a reply");
  assert.ok(String(f.state.posts[0]?.body["content"]).endsWith("End."));
});

test("typing renews every eight seconds; the progress line posts after PROGRESS_AFTER_MS, is edited when the work changes, and the final answer replaces it", async t => {
  const f = runnerFixture();
  t.after(f.close);
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });
  await f.mention();
  const typingAtIntake = f.state.typing;
  f.script([], ANSWER);
  const model = holdModel(f);
  f.database.prepare("UPDATE bot_runs SET tool_now = 'Searching the web.' WHERE run_id = ?").run(REQUEST);
  const finished = f.deliver();

  await until(() => model.waiting(), "the model waits");
  assert.equal(f.state.posts.length, 0, "fast work posts no progress line");
  t.mock.timers.tick(PROGRESS_AFTER_MS - 1_000);
  await flush();
  assert.equal(f.state.posts.length, 0, "not before PROGRESS_AFTER_MS");

  t.mock.timers.tick(1_000);
  await until(() => f.state.posts.length === 1, "the progress line is posted");
  assert.equal(f.state.posts.length, 1, "one progress line after PROGRESS_AFTER_MS");
  assert.match(f.content(), /^<@\d+> Searching the web\.$/u, "the line says what the bot does now");
  const progress = String(f.run()?.["progress_id"]);

  assert.equal(progress, "800000000000000100");
  t.mock.timers.tick(3_000);
  await until(() => f.state.typing >= typingAtIntake + 2, "typing renewed after eight seconds");

  model.open();
  await until(() => f.state.edits.length > 0, "the final answer is delivered");
  await finished;

  assert.equal(f.state.posts.length, 1, "still one message");
  assert.equal(f.state.edits.at(-1)?.id, progress);
  assert.equal(f.state.edits.at(-1)?.body["content"], `<@${MEMBER}> ${ANSWER}`);
  assert.equal(f.request()?.["reply_id"], progress);
  const before = f.state.typing;

  t.mock.timers.tick(20_000);
  await flush();
  assert.equal(f.state.typing, before, "typing stops when the run ends");
});

test("the daily limit is charged once for a request, also across duplicate deliveries; a full day gets the fixed reply once", async t => {
  const f = runnerFixture();
  t.after(f.close);
  await f.mention();
  await f.deliver();
  f.reopen();
  await f.deliver();
  f.reopen();
  await f.deliver();

  assert.equal(f.count("SELECT COUNT(*) AS n FROM ai_reservations WHERE kind = 'bot_answer' AND request_id = ?", REQUEST), 1);
  assert.equal(f.state.posts.length, 1);

  const day = NOW.slice(0, 10);

  for (let index = 0; index < 99; index++) f.database.prepare("INSERT INTO ai_reservations (kind, request_id, member_id, day, created_at) VALUES ('bot_answer', ?, ?, ?, ?)").run(`older-${index}`, MEMBER, day, NOW);
  await f.mention(SECOND);
  assert.equal(await f.deliver(SECOND), true);
  assert.equal(f.state.posts.length, 2);
  assert.match(f.content(1), /reply limit for today/u);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM ai_reservations WHERE request_id = ?", SECOND), 0);
});

test("related turns run one at a time, oldest first; a run that ends sends the next one", async t => {
  const f = runnerFixture();
  t.after(f.close);
  const texts = ["First answer.", "Second answer."];
  const started: string[] = [];
  const base = f.script([], "").service;
  let at = -1;

  Object.assign(f.env, { PI_AGENT: { ...base, async startBot(input: Parameters<typeof base.startBot>[0]) {
    started.push(input.requestId);
    at += 1;

    return base.startBot(input);
  }, async pollBot() { return { status: "done", text: texts[at] ?? "" }; } } });

  await f.mention(REQUEST);
  await f.mention(SECOND);
  f.sent.length = 0;

  assert.equal(await f.deliver(SECOND), true);
  assert.equal(f.state.posts.length, 0);
  assert.deepEqual(started, []);
  assert.equal(f.run(SECOND)?.["state"], "queued");

  assert.equal(await f.deliver(REQUEST), true);
  assert.deepEqual(f.sent, [`bot-run:${SECOND}`], "the first run sends the second");
  assert.equal(await f.deliver(SECOND), true);

  assert.deepEqual(f.state.posts.map(post => String(post.body["content"]).replace(/^<@\d+> /u, "")), ["First answer.", "Second answer."]);
  assert.equal(f.run(SECOND)?.["state"], "done");
});

test("a retry never repeats a reaction: the run record, the request and the effect ledger all say it was sent", async t => {
  const f = runnerFixture();
  t.after(f.close);
  f.script([], "Ha.");
  await f.mention();
  await runTestEffect(f.d1, queueReaction({ requestId: REQUEST, callId: "r", channelId: CHANNEL, memberId: MEMBER, messageId: REQUEST }, "😂", NOW));
  await f.deliver();

  assert.deepEqual(f.state.reactions, ["😂"]);
  assert.equal(f.state.posts.length, 1);

  f.reopen();
  await f.deliver();
  f.reopen();
  await f.deliver();

  assert.deepEqual(f.state.reactions, ["😂"]);
  assert.equal(f.state.posts.length, 1);
  assert.equal(f.run()?.["state"], "done");
});

test("repair: a start that stopped before the queue gets its job again, and a run whose job failed gets the failure reply", async t => {
  const f = runnerFixture();
  t.after(f.close);
  await f.mention();
  f.sent.length = 0;

  await runTestEffect(f.env, runBotRunMaintenance(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), new Date().toISOString()));
  assert.deepEqual(f.sent, [`bot-run:${REQUEST}`]);

  const progress = withProgress(f);
  f.database.prepare("UPDATE jobs SET state = 'failed' WHERE id = ?").run(runJobId(REQUEST));
  await runTestEffect(f.env, runBotRunMaintenance(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit())));
  assert.equal(f.state.posts.length, 0);
  assert.equal(f.state.edits.at(-1)?.id, progress);
  assert.match(String(f.state.edits.at(-1)?.body["content"]), /did not go through/u);
  assert.equal(f.run()?.["state"], "done");
  assert.equal(f.request()?.["state"], "failed");
});

test("a server error on the edit of the progress line keeps the saved answer for the next repair", async t => {
  const f = runnerFixture();
  t.after(f.close);
  await f.mention();
  const progress = withProgress(f);
  f.database.prepare("UPDATE jobs SET state = 'failed' WHERE id = ?").run(runJobId(REQUEST));
  f.database.prepare("UPDATE bot_requests SET state = 'gated', reason = 'answer', conversation_text = 'The saved answer.' WHERE message_id = ?").run(REQUEST);
  let down = true;
  const transport: typeof fetch = async (input, init) => down && new Request(input, init).method === "PATCH" ? new Response("{}", { status: 503 }) : f.transport(input, init);
  const repair = () => f.captured(() => runTestEffect(f.env, runBotRunMaintenance(f.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))));

  await repair();
  assert.equal(f.database.prepare("SELECT conversation_text FROM bot_requests WHERE message_id = ?").get(REQUEST)?.["conversation_text"], "The saved answer.");
  assert.notEqual(f.run()?.["state"], "done");

  down = false;
  await repair();
  assert.equal(f.state.edits.at(-1)?.id, progress);
  assert.match(String(f.state.edits.at(-1)?.body["content"]), /The saved answer\.$/u);
  assert.equal(f.run()?.["state"], "done");
});

test("a long saved answer whose progress line was deleted is completed by the next repair, without a second first part", async t => {
  const f = runnerFixture();
  t.after(f.close);
  await f.mention();
  withProgress(f);
  f.database.prepare("UPDATE jobs SET state = 'failed' WHERE id = ?").run(runJobId(REQUEST));
  f.database.prepare("UPDATE bot_requests SET state = 'gated', reason = 'answer', conversation_text = ? WHERE message_id = ?").run(`First. ${"Raid word. ".repeat(250)}End.`, REQUEST);
  let down = true;

  const transport: typeof fetch = async (input, init) => {
    const request = new Request(input, init);

    if (down && request.method === "PATCH") return new Response("{}", { status: 404 });

    if (down && request.method === "POST" && request.url.endsWith("/messages") && f.state.posts.length === 1) return new Response("{}", { status: 503 });

    return f.transport(request);
  };

  const repair = () => f.captured(() => runTestEffect(f.env, runBotRunMaintenance(f.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))));

  await repair();
  assert.equal(f.state.posts.length, 1);
  assert.equal(f.request()?.["reply_id"], null);
  assert.notEqual(f.run()?.["state"], "done");

  down = false;
  await repair();
  assert.equal(f.state.posts.length, 2);
  assert.match(f.content(0), /First\./u);
  assert.ok(f.content(1).endsWith("End."));
  assert.equal(f.run()?.["state"], "done");
});

test("a refused failure reply leaves the pending reactions to the worker that took the lease and sent the answer", async t => {
  const f = runnerFixture();
  t.after(f.close);
  await f.mention();
  f.database.prepare("UPDATE bot_requests SET state = 'gated', reason = 'answer', conversation_text = 'The saved answer.' WHERE message_id = ?").run(REQUEST);
  await runTestEffect(f.env, queueReaction({ requestId: REQUEST, callId: "react-1", channelId: CHANNEL, memberId: MEMBER, messageId: REQUEST }, "😂", NOW));
  const effects = () => f.database.prepare("SELECT status FROM bot_effects WHERE request_id = ?").all(REQUEST);
  const before = effects();

  const transport: typeof fetch = async (input, init) => {
    const request = new Request(input, init);

    if (request.method !== "POST" || !request.url.endsWith("/messages")) return f.transport(request);
    stealLease(f);
    f.database.prepare("UPDATE bot_requests SET reply_id = '800000000000000777' WHERE message_id = ?").run(REQUEST);

    return Response.json({ code: 50035 }, { status: 400 });
  };

  await f.captured(async () => runTestEffect(f.env, failBotRun(f.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), await f.job())));

  assert.equal(before.length, 1);
  assert.deepEqual(effects(), before);
  assert.deepEqual(f.state.reactions, []);
});

test("a failure reply that a repair starts late has a full lease, renews it, and stops the renewal at the end", async t => {
  const f = runnerFixture();
  t.after(f.close);
  await f.mention();
  f.database.prepare("UPDATE jobs SET state = 'failed' WHERE id = ?").run(runJobId(REQUEST));
  const passStarted = new Date(Date.now() - 60_000).toISOString();
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });
  const lease = () => Date.parse(String(f.run()?.["lease_until"]));
  let limited = false;

  const transport: typeof fetch = async (input, init) => {
    const request = new Request(input, init);

    if (limited || request.method !== "POST" || !request.url.endsWith("/messages")) return f.transport(request);
    limited = true;

    return Response.json({ retry_after: 12 }, { status: 429 });
  };

  const repairing = runTestEffect(f.env, runBotRunMaintenance(f.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), passStarted));
  await until(() => limited, "the failure reply meets a limit");
  await flush();
  const first = lease();
  assert.ok(first > Date.now());
  t.mock.timers.tick(HEARTBEAT_MS);
  await until(() => lease() === first + HEARTBEAT_MS, "the heartbeat renews the lease");
  t.mock.timers.tick(3_000);
  await repairing;
  assert.equal(f.run()?.["state"], "done");
  t.mock.timers.tick(HEARTBEAT_MS * 2);
  await flush();
  assert.equal(f.run()?.["lease_until"], null);
});

test("repair continues after a failure reply throws", async t => {
  const f = runnerFixture();
  t.after(f.close);
  const now = new Date().toISOString();

  await f.mention();
  await f.mention(SECOND);
  f.sent.length = 0;
  f.database.prepare("UPDATE bot_runs SET created_at = ? WHERE run_id = ?").run(now, REQUEST);
  f.database.prepare("UPDATE jobs SET state = 'failed' WHERE id = ?").run(runJobId(REQUEST));
  f.database.prepare("UPDATE bot_runs SET conversation_key = ?, state = 'running', lease_owner = 'dead-worker', lease_until = ? WHERE run_id = ?").run(`${CHANNEL}:${OTHER}`, now, SECOND);
  f.state.slow = async request => {
    if (request === `POST /channels/${CHANNEL}/messages`) throw new Error("Discord unavailable");
  };

  await f.captured(() => runTestEffect(f.env, runBotRunMaintenance(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), now)));

  assert.deepEqual(f.sent, [runJobId(SECOND)]);
  assert.equal(f.run()?.["state"], "queued");
  assert.equal(f.request()?.["reply_id"], null);
  assert.ok(f.logs.some(line => line.includes("bot_run_repair_failed") && line.includes(REQUEST)));
});

test("repair keeps an old run open when its job failed less than an hour ago", async t => {
  const f = runnerFixture();
  t.after(f.close);
  const now = new Date();
  const hourAgo = new Date(now.getTime() - 3_600_000).toISOString();

  await f.mention();
  f.sent.length = 0;
  f.database.prepare("UPDATE bot_runs SET created_at = ? WHERE run_id = ?").run(hourAgo, REQUEST);
  f.database.prepare("UPDATE jobs SET state = 'failed', finished_at = ? WHERE id = ?").run(now.toISOString(), runJobId(REQUEST));
  f.state.slow = async request => {
    if (request === `POST /channels/${CHANNEL}/messages`) throw new Error("Discord unavailable");
  };

  await f.captured(() => runTestEffect(f.env, runBotRunMaintenance(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), now.toISOString())));

  assert.notEqual(f.run()?.["state"], "done");
  assert.ok(!f.logs.some(line => line.includes("bot_run_failure_reply_abandoned")));
});

test("repair ends a run after its failure reply throws an hour after the job failed", async t => {
  const f = runnerFixture();
  t.after(f.close);
  const now = new Date();
  const hourAgo = new Date(now.getTime() - 3_600_000).toISOString();

  await f.mention();
  await f.mention(SECOND);
  f.sent.length = 0;
  f.database.prepare("UPDATE bot_runs SET created_at = ? WHERE run_id = ?").run(hourAgo, REQUEST);
  f.database.prepare("UPDATE jobs SET state = 'failed', finished_at = ? WHERE id = ?").run(hourAgo, runJobId(REQUEST));

  const denied: typeof fetch = async (input, init) => {
    const request = new Request(input, init);

    if (request.method === "POST" && new URL(request.url).pathname === `/api/v10/channels/${CHANNEL}/messages`) {
      return Response.json({ code: 50013 }, { status: 403 });
    }

    return f.transport(request);
  };

  await f.captured(() => runTestEffect(f.env, runBotRunMaintenance(f.env, withDiscordGlobalLimit(denied, createDiscordGlobalLimit()), now.toISOString())));

  assert.equal(f.run()?.["state"], "done");
  assert.equal(f.run()?.["lease_owner"], null);
  assert.equal(f.request()?.["reply_id"], null);
  assert.ok(f.logs.some(line => line.includes("bot_run_failure_reply_abandoned") && line.includes(REQUEST)));
  assert.deepEqual(f.sent, [runJobId(SECOND)]);
});

test("a run that a live worker holds is not failed or started by repair", async t => {
  const f = runnerFixture();
  t.after(f.close);
  await f.mention();
  f.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'w', lease_until = ? WHERE run_id = ?").run(new Date(Date.now() + 30_000).toISOString(), REQUEST);
  f.sent.length = 0;

  await runTestEffect(f.env, runBotRunMaintenance(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), new Date().toISOString()));
  await runTestEffect(f.env, failBotRun(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), await f.job()));

  assert.deepEqual(f.sent, []);
  assert.equal(f.state.posts.length + f.state.edits.length, 0);
  assert.equal((await runTestEffect(f.d1, Effect.flatMap(RunStore, store => store.readRun(REQUEST))))?.state, "running");
});

function holdModel(f: ReturnType<typeof runnerFixture>) {
  let polls = 0;
  let waiting = false;
  let release: () => void = () => undefined;
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.releases.push(release);
  const inner = f.env.PI_AGENT;
  assert.ok(inner);

  Object.assign(f.env, { PI_AGENT: { ...inner, async pollBot(...args: Parameters<typeof inner.pollBot>) {
    if (++polls === 1) {
      waiting = true;
      await gate;
    }

    return inner.pollBot(...args);
  } } });

  return { waiting: () => waiting, open: release };
}

const stealLease = (f: ReturnType<typeof runnerFixture>, owner = "other-worker") => f.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = ?, lease_until = ? WHERE run_id = ?").run(owner, new Date(Date.now() + 40_000).toISOString(), REQUEST);

test("a worker that lost the lease before the delivery sends nothing and ends nothing; the run and its job stay open for the owner", async t => {
  const f = runnerFixture();
  t.after(f.close);
  await f.mention();
  const model = holdModel(f);
  const stale = f.deliver();

  await until(() => model.waiting(), "the model call waits");
  stealLease(f);
  model.open();

  assert.equal(await stale, true, "the delivery is handled; the owner ends the run");
  assert.equal(f.state.posts.length + f.state.edits.length, 0, "a stale worker writes nothing to Discord");
  assert.equal(f.run()?.["state"], "running");
  assert.equal(f.run()?.["lease_owner"], "other-worker", "the lease of the owner is not touched");
  assert.notEqual((await f.job()).state, "done", "the job is not complete while the run is open");
});

test("a worker whose lease changes during the delivery does not complete the job or wake the next run", async t => {
  const f = runnerFixture();
  t.after(f.close);
  await f.mention(REQUEST);
  await f.mention(SECOND);
  f.sent.length = 0;

  f.state.slow = async request => {
    if (request === `POST /channels/${CHANNEL}/messages`) stealLease(f);
  };

  assert.equal(await f.deliver(REQUEST), true);
  assert.equal(f.run()?.["state"], "running", "the run is not ended by a worker without the lease");
  assert.notEqual((await f.job()).state, "done", "the job is not complete while the run is open");
  assert.deepEqual(f.sent, [], "the next run of the conversation is not sent");
});

test("repair opens the job of a run that is open while its job is done, so the consumer does not skip it", async t => {
  const f = runnerFixture();
  t.after(f.close);
  await f.mention();
  await f.deliver();

  f.database.prepare("UPDATE bot_runs SET state = 'queued', finished_at = NULL WHERE run_id = ?").run(REQUEST);
  assert.equal((await f.job()).state, "done");
  f.sent.length = 0;

  await runTestEffect(f.env, runBotRunMaintenance(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), new Date().toISOString()));
  assert.deepEqual(f.sent, [`bot-run:${REQUEST}`]);
  assert.equal((await f.job()).state, "created", "the consumer can claim the job");

  assert.equal(await f.deliver(), true);
  assert.equal(f.run()?.["state"], "done", "the next delivery ends the run");
  assert.equal(f.state.posts.length, 1);
  assert.equal((await f.job()).state, "done");
});

test("a progress post whose response is lost is found again: the final answer edits that message and posts nothing new", async t => {
  const f = runnerFixture();
  t.after(f.close);
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });
  f.script([], ANSWER);
  await f.mention();
  const model = holdModel(f);
  const finished = f.deliver();

  await until(() => model.waiting(), "the model waits");
  f.state.lostResponses.add("POST");
  t.mock.timers.tick(PROGRESS_AFTER_MS);
  await until(() => f.state.posts.length === 1, "Discord applied the progress post");
  await flush();
  assert.equal(f.run()?.["progress_id"], null, "the response was lost, so the run kept no message ID");

  model.open();
  await finished;

  assert.equal(f.state.posts.length, 1, "no second message");
  assert.equal(f.state.edits.at(-1)?.id, "800000000000000100", "the answer went into the message that the lost post made");
  assert.equal(f.state.edits.at(-1)?.body["content"], `<@${MEMBER}> ${ANSWER}`);
  assert.equal(f.request()?.["reply_id"], "800000000000000100");
});

test("a retry after Discord forgot the nonce does not post the final answer twice", async t => {
  const f = runnerFixture();
  t.after(f.close);
  await f.mention();
  f.state.lostResponses.add("POST");

  await assert.rejects(f.deliver());
  assert.equal(f.state.posts.length, 1, "Discord applied the post");
  f.state.expireNonces();

  assert.equal(await f.deliver(), true);
  assert.equal(f.state.posts.length, 1, "the retry found the message by its place in the channel");
  assert.equal(f.state.edits.at(-1)?.id, "800000000000000100");
  assert.equal(f.request()?.["reply_id"], "800000000000000100");
  assert.equal(f.run()?.["state"], "done");
});

test("a retry after the nonce window does not post a later part of a long answer twice", async t => {
  const f = runnerFixture();
  t.after(f.close);
  f.script([], `${"Raid word. ".repeat(250)}End.`);
  await f.mention();
  let posts = 0;

  f.state.slow = async request => {
    if (request === `POST /channels/${CHANNEL}/messages` && ++posts === 2) f.state.lostResponses.add("POST");
  };

  await assert.rejects(f.deliver());
  assert.equal(f.state.posts.length, 2, "the first part and the later part");
  f.state.expireNonces();

  assert.equal(await f.deliver(), true);
  assert.equal(f.state.posts.length, 2, "the later part is not posted again");
  assert.equal(f.run()?.["state"], "done");
});

test("failure repair claims the run with its own lease: a worker that starts during the reply finds a live lease", async t => {
  const f = runnerFixture();
  t.after(f.close);
  await f.mention();
  const attempts: LeaseResult[] = [];

  f.state.slow = async request => {
    if (request === `POST /channels/${CHANNEL}/messages`) attempts.push(await runTestEffect(f.d1, Effect.flatMap(RunStore, store => store.takeLease(REQUEST, "new-worker", Date.now()))));
  };

  await runTestEffect(f.env, failBotRun(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), await f.job()));

  assert.equal(attempts[0]?.status, "busy", "the claim of the repair is a live lease");
  assert.match(f.content(), /did not go through/u);
  assert.equal(f.run()?.["state"], "done");
  assert.equal(f.run()?.["lease_owner"], null);
});

test("failure repair that lost its lease ends nothing and wakes nothing", async t => {
  const f = runnerFixture();
  t.after(f.close);
  await f.mention(REQUEST);
  await f.mention(SECOND);
  f.sent.length = 0;
  f.state.slow = async request => {
    if (request === `POST /channels/${CHANNEL}/messages`) stealLease(f);
  };

  await runTestEffect(f.env, failBotRun(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), await f.job()));

  assert.equal(f.run()?.["state"], "running", "a live lease of another worker is not cleared");
  assert.equal(f.run()?.["lease_owner"], "other-worker");
  assert.deepEqual(f.sent, []);
});

test("a run that hit its limit is final: the reply says what stopped it and claims no answer", async t => {
  const f = runnerFixture();
  t.after(f.close);
  f.script([], "", "tools");
  await f.mention();

  assert.equal(await f.deliver(), true);

  assert.equal(f.started().length, 1, "one run of the agent runtime, no second loop");
  assert.equal(f.content(), `<@${MEMBER}> I used all of my tool calls for this request and I have no answer. Ask me again, or ask for a smaller part of it.`);
  assert.equal(f.run()?.["state"], "done");
});

const reply = (f: ReturnType<typeof runnerFixture>) => f.content().replace(`<@${MEMBER}> `, "");

test("an answer that a limit cut short is posted with one line that says what stopped it", async t => {
  const lines = { rounds: "-# I used all of my thinking steps, so this answer can be incomplete.", tools: "-# I used all of my tool calls, so this answer can be incomplete.", time: "-# I ran out of time, so this answer can be incomplete." } as const;

  for (const limit of ["rounds", "tools", "time"] as const) {
    const f = runnerFixture();
    t.after(f.close);
    const inner = f.script([], ANSWER).service;
    Object.assign(f.env, { PI_AGENT: { ...inner, async pollBot() { return { status: "done", text: "Wednesday, I think.", limit }; } } });
    await f.mention();

    assert.equal(await f.deliver(), true);
    assert.equal(reply(f), `Wednesday, I think.\n\n${lines[limit]}`, limit);
  }
});

test("a run with no answer says which limit it hit: thinking steps, tool calls, or time", async t => {
  const f = runnerFixture();
  t.after(f.close);
  f.script([], "", "rounds");
  await f.mention();
  assert.equal(await f.deliver(), true);
  assert.equal(reply(f), "I used all of my thinking steps for this request and I have no answer. Ask me again, or ask for a smaller part of it.");
});

test("the time budget counts from the first start of the run, so a restart does not give the time back", async t => {
  const f = runnerFixture();
  t.after(f.close);
  const model = holdModel(f);
  await f.mention();
  f.database.prepare("UPDATE bot_runs SET started_ms = ? WHERE run_id = ?").run(Date.now() - DEFAULT_RUN_BUDGET.elapsedMs - 1, REQUEST);

  assert.equal(await f.deliver(), true);
  const final = String((f.state.edits.at(-1) ?? f.state.posts.at(-1))?.body["content"]).replace(`<@${MEMBER}> `, "");
  assert.equal(final, "I ran out of time for this request and I have no answer. Ask me again, or ask for a smaller part of it.");
  assert.equal(f.run()?.["state"], "done");
  model.open();
});

test("a legacy memory record, tool trace, and pending remember intent stay inactive with no notice", async t => {
  const f = runnerFixture();
  t.after(f.close);
  f.database.prepare("INSERT INTO member_memory (member_id, text, source_request_id, created_at, last_used_at) VALUES (?, 'I raid on Sundays.', 'seed', ?, ?)").run(MEMBER, NOW, NOW);
  await f.mention();
  await runTestEffect(f.d1, Effect.flatMap(plannerTrace(REQUEST), trace => trace(0, { id: "memory-read", type: "function", function: { name: "my_memory", arguments: "{}" } }, JSON.stringify({ facts: ["I raid on Sundays."] }))));
  f.database.prepare("INSERT INTO bot_effects (effect_key, request_id, call_id, kind, channel_id, member_id, target_message_id, payload, reserved_at) VALUES (?, ?, 'm1', 'remember', ?, ?, ?, ?, ?)")
    .run(`${REQUEST}:m1`, REQUEST, CHANNEL, MEMBER, REQUEST, JSON.stringify({ fact: "I main a rogue" }), NOW);

  assert.equal(await f.deliver(), true);
  assert.equal(reply(f), ANSWER);
  assert.equal(f.database.prepare("SELECT memory_notice_at FROM members WHERE id = ?").get(MEMBER)?.["memory_notice_at"], null);
  assert.deepEqual(f.database.prepare("SELECT text FROM member_memory ORDER BY id").all().map(row => row["text"]), ["I raid on Sundays."]);
  assert.equal(f.database.prepare("SELECT status FROM bot_effects WHERE effect_key = ?").get(`${REQUEST}:m1`)?.["status"], "pending");
  assert.equal(f.run()?.["state"], "done");
});

test("a retry uses the channel text that the first try saved, even when the channel changed", async t => {
  const f = runnerFixture();
  t.after(f.close);
  f.state.history.push({ id: "800000000000000007", author: OTHER, content: "the plan is the east gate", edited: null });
  await f.mention();
  assert.equal(await f.deliver(), true);
  assert.match(f.started()[0]?.prompt ?? "", /the plan is the east gate/u);

  f.state.history[0] = { id: "800000000000000007", author: OTHER, content: "never mind, the west gate", edited: null };
  f.database.prepare("DELETE FROM agent_prompts").run();
  f.database.prepare("UPDATE bot_requests SET state = 'received', conversation_text = NULL, reply_id = NULL WHERE message_id = ?").run(REQUEST);
  f.reopen();
  f.script([], ANSWER);
  assert.equal(await f.deliver(), true);

  const prompt = f.started()[0]?.prompt ?? "";
  assert.match(prompt, /the plan is the east gate/u, "the prompt shows the saved text");
  assert.doesNotMatch(prompt, /west gate/u);
});

test("a channel read that does not answer in time gives the prompt an error field, and the request goes on", async t => {
  const f = runnerFixture();
  t.after(f.close);
  Object.assign(f.env, { BOT_PROGRESS_AFTER_MS: String(PRELOAD_MS / 2) });
  f.state.slow = async request => {
    if (request === `GET /channels/${CHANNEL}/messages`) await new Promise(resolve => setTimeout(resolve, PRELOAD_MS * 3));
  };

  await f.mention();
  const clock = fakeClock(t);

  assert.equal(await clock.run(() => f.deliver()), true);
  assert.match(f.started()[0]?.prompt ?? "", /I could not read channel messages\. Check access or try again later\./u);
  assert.match(String(f.state.edits.at(-1)?.body["content"]), /Raids start Wednesday\./u, "the answer replaces the progress line");
});

test("while the model works, the heartbeat renews the lease; when another worker took the lease, the stale worker sends nothing and ends nothing", async t => {
  const f = runnerFixture();
  t.after(f.close);
  const model = holdModel(f);
  await f.mention();
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });

  const working = f.deliver();
  t.after(() => model.open());
  await until(() => model.waiting(), "the model call waits");
  const before = new Date(Date.now() + 1000).toISOString();
  f.database.prepare("UPDATE bot_runs SET lease_until = ? WHERE run_id = ?").run(before, REQUEST);

  t.mock.timers.tick(HEARTBEAT_MS);
  await until(() => String(f.run()?.["lease_until"]) > before, "the heartbeat renewed the lease");

  stealLease(f);
  t.mock.timers.tick(HEARTBEAT_MS);
  await flush();
  model.open();

  assert.equal(await working, true, "the delivery is handled");
  assert.equal(f.state.posts.length + f.state.edits.length, 0, "a worker that lost its lease sends nothing");
  assert.equal(f.run()?.["lease_owner"], "other-worker");
  assert.equal(f.run()?.["state"], "running");
});

function scriptCard(f: ReturnType<typeof runnerFixture>, compose: string, card: string, source?: string) {
  return f.script([], JSON.stringify({ compose, source }), undefined, card);
}

test("a dungeon plan stays readable in history and has private controls on both sends and progress edits", async t => {
  const plan = JSON.stringify({
    discord: { title: "Blackrock Depths", blocks: [
      { type: "Comparison", props: { title: "Turnout", options: [
        { label: "Five", benefit: "Easy to start", drawback: "No spare seats" },
        { label: "Six to nine", benefit: "Everyone plays", drawback: "Some wait" },
        { label: "Ten", benefit: "No wait", drawback: "Two leaders" },
      ] } },
      { type: "Metrics", props: { title: "Groups", rows: [{ label: "players each", value: "5" }] } },
      { type: "Agenda", props: { title: "Start", rows: [{ label: "8 pm", value: "Meet" }] } },
      { type: "Recommendation", props: { title: "Plan", text: "Start with five." } },
      { type: "Checklist", props: { title: "Prep", items: ["Repair", "Bring food"] } },
      { type: "Draft", props: { title: "Announcement", text: "Meet at the entrance." } },
    ] },
    answer: "Start with five.",
  });

  for (const edit of [false, true]) {
    const f = runnerFixture();
    t.after(f.close);
    scriptCard(f, "Start with five.", plan);
    await f.mention();

    if (edit) withProgress(f);

    await f.deliver();
    const body = (edit ? f.state.edits : f.state.posts).at(-1)?.body;

    assert.equal(body?.["content"], `<@${MEMBER}> Start with five.`);
    assert.equal(body?.["flags"], 0);
    assert.deepEqual(body?.["allowed_mentions"], edit ? { parse: [] } : { parse: [], users: [MEMBER] });
    assert.match(JSON.stringify(body?.["components"]), /My checklist.*Draft to copy/u);
    assert.match(JSON.stringify(body?.["embeds"]), /Five.*Six to nine.*Ten.*☐ Repair.*Meet at the entrance/u);
    const saved = f.database.prepare("SELECT conversation_text FROM bot_requests WHERE message_id = ?").get(REQUEST);

    assert.match(String(saved?.["conversation_text"]), /^Start with five.*# Blackrock Depths.*Turnout.*Repair.*Meet at the entrance/su);
  }
});

test("a plan survives a lost Discord response without another model call or duplicate post", async t => {
  const f = runnerFixture();
  t.after(f.close);

  const runs = scriptCard(f, "Repair before you go.", JSON.stringify({
    answer: "Repair before you leave town.",
    discord: { title: "Guild night", blocks: [{ type: "Checklist", props: { title: "Before you go", items: ["Repair"] } }] },
    fallback: "Repair before you go.",
  }));

  await f.mention();
  f.state.lostResponses.add("POST");
  await assert.rejects(f.deliver());
  f.state.expireNonces();
  await f.deliver();

  assert.deepEqual(runs.started.map(run => run.requestId), ["agent-" + REQUEST, "card-" + REQUEST]);
  assert.equal(f.state.posts.length, 1);
  const original = f.state.posts[0]?.body;
  const retry = f.state.edits.at(-1)?.body;

  assert.equal(original?.["content"], `<@${MEMBER}> Repair before you leave town.`);
  assert.equal(retry?.["content"], original?.["content"]);
  assert.ok(original?.["components"]);
  assert.deepEqual(retry?.["components"], original["components"]);
  assert.deepEqual(retry?.["embeds"], original["embeds"]);
});

test("auction reports use recorded prices for posts and progress edits and refuse missing data", async t => {
  for (const mode of ["post", "edit", "rejected", "missing"]) {
    const f = runnerFixture();
    t.after(f.close);
    scriptCard(f, "Prices for Lotus", JSON.stringify({ answer: "The cheapest listing is below the usual price.", discord: { source: "ah_price", kind: "StatGrid" }, fallback: "Guess 999g" }), "ah_price");
    await f.mention();

    if (mode === "edit") withProgress(f);

    if (mode !== "missing") {
      const result = { status: "ok", itemId: 1, name: "Lotus", minPrice: 12300, medianPrice: 13500, quantity: 14, listings: 6, syncedAt: "2026-12-07T15:00:00.000Z", history: null };
      f.database.prepare("INSERT INTO planner_tool_traces(request_id, round, call_id, tool, arguments, result, created_at) VALUES (?, 0, 'price', 'ah_price', '{}', ?, ?)").run(REQUEST, JSON.stringify(result), result.syncedAt);
    }

    let cancelled = false;
    let uploads = 0;
    Object.assign(f.env, { BROWSER: { quickAction: async () => new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), { headers: { "Content-Type": "image/png" } }) } });

    const transport: typeof fetch = async (url, init) => {
      if (!(init?.body instanceof FormData)) return f.transport(url, init);
      uploads++;
      const image = init.body.get("files[0]");
      const payload = String(init.body.get("payload_json"));
      assert.ok(image instanceof Blob);
      assert.match(JSON.parse(payload).attachments[0].description, /Cheapest now/u);
      assert.equal(JSON.parse(payload).embeds[0].fields, undefined);
      assert.match(payload, /attachment:\/\/report.png/u);

      if (mode === "rejected") return new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status: 403 });

      return f.transport(url, { ...init, body: payload });
    };

    await runTestEffect(f.env, processBotRunJob(await f.job(), f.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), new Date().toISOString()));
    assert.equal(uploads, mode === "missing" ? 0 : 1);
    assert.equal(cancelled, mode === "rejected");
    const body = (mode === "edit" ? f.state.edits : f.state.posts).at(-1)?.body;

    if (mode === "rejected") assert.doesNotMatch(JSON.stringify(body), /attachment:/u);
    assert.doesNotMatch(JSON.stringify(body), /999g/u);

    if (mode === "missing") assert.doesNotMatch(String(body?.["content"]), /cheapest listing/u);
    else {
      assert.equal(body?.["content"], `<@${MEMBER}> The cheapest listing is below the usual price.`);
      const saved = f.database.prepare("SELECT conversation_text FROM bot_requests WHERE message_id = ?").get(REQUEST);
      assert.match(String(saved?.["conversation_text"]), /^The cheapest listing.*Lotus.*1g 23s/su);
    }

    assert.match(JSON.stringify(body), mode === "missing" ? /verify the figures/u : /Lotus.*1g 23s/u);
  }
});

test("a general comparison can add a table to an answer without auction or log tools", async t => {
  const f = runnerFixture();
  t.after(f.close);
  f.state.content = "Compare the train (80 minutes, $19) and bus (110 minutes, $12).";
  const answer = "Take the train if saving half an hour is worth $7 to you.";
  scriptCard(f, f.state.content, JSON.stringify({ answer, discord: {
    title: "Getting there", kind: "ComparisonTable", columns: ["Route", { label: "Minutes", format: "number" }, "Fare"],
    rows: [["Train", 80, "$19"], ["Bus", 110, "$12"]],
  } }));
  await f.mention();
  await f.deliver();
  const body = f.state.posts.at(-1)?.body;
  assert.equal(body?.["content"], `<@${MEMBER}> ${answer}`);
  assert.match(JSON.stringify(body?.["embeds"]), /Getting there.*Train.*80.*Bus.*110.*Chat summary/u);
  assert.doesNotMatch(JSON.stringify(body), /Auction House|Warcraft Logs/u);
  const stored = f.database.prepare("SELECT conversation_text, answer_card FROM bot_requests WHERE message_id = ?").get(REQUEST);
  assert.match(String(stored?.["conversation_text"]), /Take the train.*Route.*Train.*Bus/su);
  assert.match(String(stored?.["answer_card"]), /"source":"custom"/u);
});

test("a research handoff sends Opus the public draft and posts one answer with its sources and custom table", async t => {
  const f = runnerFixture();
  t.after(f.close);
  const citations = "[Wowhead](https://www.wowhead.com/forever/item=123) · [Discussion](https://example.org/forum/12)";
  const draft = "The database lists the item. The cave route is only a suggestion. " + citations;
  const answer = "The cave route is a player suggestion. " + citations;

  const runs = scriptCard(f, draft, JSON.stringify({ answer, discord: {
    kind: "ComparisonTable", title: "Where the claims come from", columns: ["Source", "Claim"],
    rows: [["Database", "Item exists"], ["Forum", "Try the cave"]],
  } }));

  f.state.content = "Which parts of this guide are confirmed and which are opinions?";
  await f.mention();
  await f.deliver();
  assert.equal(runs.started.length, 2);
  assert.equal(runs.started[1]?.model, "claude-opus-5-6");
  assert.equal(f.state.posts.length, 1);
  const body = f.state.posts[0]?.body;
  assert.equal(body?.["content"], `<@${MEMBER}> ${answer}`);
  assert.match(JSON.stringify(body?.["embeds"]), /Database.*Forum.*Chat summary/u);
});

test("plain price history and recipe replies reach Opus and post reports from this request", async t => {
  const syncedAt = "2026-12-11T10:00:00.000Z";

  const price = { status: "ok", itemId: 1, name: "Test herb", minPrice: 400, medianPrice: 500, quantity: 8, listings: 3, syncedAt,
    history: { window: "14d", low: 200, high: 400, average: 300, trendPercent: 100, series: [
      { at: "2026-12-10T10:00:00.000Z", minPrice: 200, medianPrice: 300, quantity: 12 },
      { at: syncedAt, minPrice: 400, medianPrice: 500, quantity: 8 },
    ] } };

  const recipe = { status: "ok", recipe: "Test tonic", count: 1, syncedAt, reagentCost: 800, unpriced: [], complete: true,
    finished: { name: "Test tonic", total: 1000 }, savesByCrafting: 200,
    reagents: [{ item: "Test herb", total: 2, unitPrice: 400, cost: 800, enoughForSale: true }] };

  for (const [source, kind, data, answer, draft] of [
    ["ah_price", "TrendChart", price, "The price doubled in two days of available history.", "Wait.\n• Low 2s\n• High 4s\n• Average 3s"],
    ["craft_cost", "Breakdown", recipe, "Crafting saves 2s.", "Craft it.\n- Two herbs cost 8s\n- Buying costs 10s"],
  ] as const) {
    const f = runnerFixture();
    t.after(f.close);
    f.state.content = source === "ah_price" ? "What changed over two weeks?" : "Break down the cost of the tonic by reagent.";
    const pi = f.script([], draft, undefined, JSON.stringify({ answer, discord: { source, kind } }));
    await f.mention();
    f.database.prepare("INSERT INTO planner_tool_traces(request_id, round, call_id, tool, arguments, result, created_at) VALUES (?, 0, 'read', ?, '{}', ?, ?)").run(REQUEST, source, JSON.stringify(data), syncedAt);
    await f.deliver();
    assert.equal(pi.started[1]?.model, "claude-opus-5-6");
    assert.ok(pi.started[1].prompt.includes(source));
    assert.ok(pi.started[1].prompt.includes(kind));
    assert.equal(f.state.posts.length, 1);
    assert.equal(f.content(), `<@${MEMBER}> ${answer}`);
    assert.match(JSON.stringify(f.state.posts[0]?.body["embeds"]), /Test herb/u);
    const saved = f.database.prepare("SELECT json_extract(answer_card, '$.kind') AS kind FROM bot_requests WHERE message_id = ?").get(REQUEST);
    assert.equal(saved?.["kind"], kind);
  }
});

test("a Discord trend attachment replaces the repeated rows and keeps text on upload failure", async t => {
  for (const rejected of [false, true]) {
    const f = runnerFixture();
    t.after(f.close);
    const answer = "The price doubled.";
    scriptCard(f, answer, JSON.stringify({ answer, discord: { kind: "TrendChart", title: "Herb prices",
      columns: ["Day", { label: "Price", format: "copper" }], rows: [["Monday", 10000], ["Tuesday", 20000]],
    } }));
    await f.mention();
    Object.assign(f.env, { BROWSER: { quickAction: async () => new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), { headers: { "Content-Type": "image/png" } }) } });

    const transport: typeof fetch = async (url, init) => {
      if (!(init?.body instanceof FormData)) return f.transport(url, init);
      const payload = String(init.body.get("payload_json"));
      const image = JSON.parse(payload);
      assert.match(image.attachments[0].description, /Herb prices.*Tuesday.*2g/su);
      assert.equal(image.embeds[0].description, undefined);
      assert.equal(image.embeds[0].fields, undefined);
      assert.equal(image.embeds[0].footer, undefined);

      return rejected ? new Response(null, { status: 413 }) : f.transport(url, { ...init, body: payload });
    };

    await runTestEffect(f.env, processBotRunJob(await f.job(), f.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), new Date().toISOString()));
    const post = f.state.posts[0]?.body;
    assert.match(JSON.stringify(post?.["components"]), /Browse rows/u);
    assert.match(JSON.stringify(post?.["embeds"]), rejected ? /Tuesday.*2g/u : /attachment:\/\/report.png/u);
    assert.equal(post?.["content"], `<@${MEMBER}> ${answer}`);
  }
});

test("one canvas preserves block order, private controls and per-chart fallback on post and edit", async t => {
  for (const mode of ["post", "edit", "partial", "rejected", "text"]) {
    const f = runnerFixture();
    t.after(f.close);
    const answer = "Check the price before you craft.";
    const columns = ["Day", { label: "Price", format: "copper" }];
    const rows = [["Monday", 10000], ["Tuesday", 20000]];

    const sections = [
      { type: "Report", report: { title: "Prices", kind: "TrendChart", columns, rows } },
      { type: "Recommendation", props: { title: "Plan", text: "Wait until Friday." } },
      { type: "Report", report: { title: "Costs", kind: "ComparisonTable", columns, rows } },
      { type: "Checklist", props: { title: "Prep", items: ["Check stock"] } },
    ];

    scriptCard(f, answer, JSON.stringify({ answer, discord: { title: "Shopping", kind: "Canvas", sections } }));
    await f.mention();

    if (mode === "edit") withProgress(f);
    let renders = 0;

    if (mode !== "text") Object.assign(f.env, { BROWSER: { quickAction: async () => {
      renders++;

      if (mode === "partial" && renders === 1) return new Response(null, { status: 503 });

      return new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), { headers: { "Content-Type": "image/png" } });
    } } });

    const transport: typeof fetch = async (url, init) => {
      if (!(init?.body instanceof FormData)) return f.transport(url, init);
      const payload = String(init.body.get("payload_json"));
      const image = JSON.parse(payload);
      assert.equal(image.attachments.length, mode === "partial" ? 1 : 2);
      assert.equal(image.embeds[1].fields[0].name, "Plan");
      assert.equal(image.embeds[2].image.url, mode === "partial" ? "attachment://report.png" : "attachment://report-1.png");
      assert.ok(init.body.get("files[0]") instanceof Blob);

      if (mode === "rejected") return new Response(null, { status: 413 });

      return f.transport(url, { ...init, body: payload });
    };

    await runTestEffect(f.env, processBotRunJob(await f.job(), f.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), new Date().toISOString()));
    const body = (mode === "edit" ? f.state.edits : f.state.posts).at(-1)?.body;
    assert.equal(renders, mode === "text" ? 0 : 2);
    assert.match(String(body?.["content"]), /Shopping.*Check the price/su);
    assert.match(JSON.stringify(body?.["components"]), /Prices.*Costs.*My checklist/u);
    assert.match(JSON.stringify(body?.["embeds"]), /Wait until Friday.*Check stock/u);

    if (mode === "text" || mode === "rejected") assert.match(JSON.stringify(body?.["embeds"]), /Prices.*Tuesday.*Costs.*Monday/u);
    const saved = f.database.prepare("SELECT answer_card, conversation_text FROM bot_requests WHERE message_id = ?").get(REQUEST);
    assert.equal(JSON.parse(String(saved?.["answer_card"])).kind, "Canvas");
    assert.match(String(saved?.["conversation_text"]), /Prices.*Wait until Friday.*Costs.*Check stock/su);
  }
});

test("a slow queue wake after a successful run cannot report a lost heartbeat", async t => {
  const f = runnerFixture();
  t.after(f.close);
  await f.mention();
  await f.mention(SECOND);
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let woke = false;

  Object.assign(f.env, { JOBS: { async send(message: { id: string }) {
    if (message.id !== runJobId(SECOND)) return;
    woke = true;
    t.mock.timers.tick(HEARTBEAT_MS);
    await flush();
  } } });

  await f.captured(() => f.deliver());
  assert.equal(woke, true);
  assert.equal(f.run()?.["state"], "done");
  assert.ok(!f.logs.some(line => line.includes("bot_run_heartbeat") && line.includes("lost")));
});

test("a repair that loses its lease does not report a failure reply as sent", async t => {
  const f = runnerFixture();
  t.after(f.close);
  await f.mention();
  f.database.prepare("UPDATE jobs SET state = 'failed' WHERE id = ?").run(runJobId(REQUEST));
  f.state.slow = async request => {
    if (request === `POST /channels/${CHANNEL}/messages`) stealLease(f);
  };

  await f.captured(() => runTestEffect(f.env, runBotRunMaintenance(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()))));
  assert.ok(f.logs.some(line => line.includes("bot_run_failure_reply") && line.includes("lease_lost")));
  assert.ok(!f.logs.some(line => line.includes("bot_run_repair") && line.includes("failure_reply")));
});

test("a supplied delivery time uses the same clock for the start and elapsed duration", async t => {
  const f = runnerFixture();
  t.after(f.close);
  await f.mention();
  const now = new Date(Date.now() + 60_000).toISOString();
  await f.captured(() => f.deliver(REQUEST, now));
  const line = f.logs.find(item => item.includes("bot_run_delivery") && item.includes("elapsed_ms"));

  assert.ok(line);
  assert.doesNotMatch(line, /"elapsed_ms":-/u);
});

test("the runner reads the clock on each heartbeat and passes finish time to RunStore.finishRun", async t => {
  const f = runnerFixture();
  t.after(f.close);
  const model = holdModel(f);
  await f.mention();
  const baseMs = Date.now() + 600_000;
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: baseMs });

  const originalLayer = RunStore.layer.bind(RunStore);
  const renewTimes: number[] = [];
  const finishTimes: string[] = [];

  t.mock.method(RunStore, "layer", (db: D1Database) =>
    Layer.effect(
      RunStore,
      Effect.map(RunStore, base => RunStore.of({
        ...base,
        renewLease: (runId, owner, nowMs) => Effect.tap(
          base.renewLease(runId, owner, nowMs),
          () => Effect.sync(() => { renewTimes.push(nowMs); }),
        ),
        finishRun: (runId, owner, now) => Effect.suspend(() => {
          finishTimes.push(now);

          return base.finishRun(runId, owner, now);
        }),
      })),
    ).pipe(Layer.provide(originalLayer(db))));

  const working = f.deliver(REQUEST, new Date(baseMs).toISOString());
  t.after(() => model.open());
  await until(() => model.waiting(), "the model call waits");
  t.mock.timers.tick(HEARTBEAT_MS);
  await until(() => renewTimes.length === 1, "first heartbeat renewed the lease");
  await flush();
  t.mock.timers.tick(HEARTBEAT_MS);
  await until(() => renewTimes.length === 2, "second heartbeat renewed the lease");
  t.mock.timers.tick(2_500);
  model.open();

  assert.equal(await working, true);
  assert.deepEqual(renewTimes, [baseMs + HEARTBEAT_MS, baseMs + HEARTBEAT_MS * 2]);
  assert.deepEqual(finishTimes, [new Date(baseMs + HEARTBEAT_MS * 2 + 2_500).toISOString()]);
});

for (const [label, status, attempts] of [["a persistent 500", 500, MAX_JOB_ATTEMPTS - 1], ["a terminal 403", 403, 0]] as const) {
  test(`${label} on the audience read ends the run and leaves no private answer to read later`, async t => {
    const f = runnerFixture();
    t.after(f.close);
    await f.mention();
    const secret = "Zorblax holds the only copy of the roster.";
    const roles = `/guilds/${f.env.DISCORD_GUILD_ID}/roles`;

    f.database.prepare("UPDATE bot_requests SET state = 'gated', reason = 'answer', conversation_text = ?, answer_card = '{\"cells\":[\"Zorblax\"]}' WHERE message_id = ?").run(secret, REQUEST);
    f.database.prepare("INSERT INTO agent_run_words (request_id, call_id, kind, words) VALUES (?, 'officer:call-1', 'private', 'zorblax')").run(REQUEST);
    f.database.prepare("UPDATE jobs SET attempts = ? WHERE id = ?").run(attempts, runJobId(REQUEST));

    const transport: typeof fetch = async (input, init) => new URL(new Request(input, init).url).pathname.endsWith(roles) ? new Response("{}", { status }) : f.transport(input, init);
    const actions: string[] = [];

    await f.captured(() => consumeJobs({ messages: [{ body: { id: runJobId(REQUEST) }, ack() { actions.push("ack"); }, retry() { actions.push("retry"); } }] }, f.env, transport));

    const row = f.database.prepare("SELECT reply_id, conversation_text, answer_card FROM bot_requests WHERE message_id = ?").get(REQUEST);
    const later = f.database.prepare("SELECT COALESCE(r.conversation_text, (SELECT content FROM bot_messages WHERE message_id = r.reply_id AND direction = 'posted')) AS text FROM bot_requests r WHERE r.message_id = ?").get(REQUEST);

    assert.deepEqual(actions, ["ack"]);
    assert.notEqual(row?.["reply_id"], null, "the member gets the failure reply");
    assert.ok(f.state.posts.every(post => !String(post.body["content"]).includes("Zorblax")), "no post carries the private answer");
    assert.equal(row?.["conversation_text"], null);
    assert.equal(row?.["answer_card"], null);
    assert.ok(!String(later?.["text"] ?? "").includes("Zorblax"), "a later request reads no private text");
  });
}
