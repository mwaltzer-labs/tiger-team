import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { runPersistentRequest } from "../src/bot-requests.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { resolveChannelAudience, resolveChannelAudienceStrict } from "../src/channel-posts.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { run } from "./run-effect.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { DEFAULT_RUN_BUDGET } from "../src/bot-run-state.ts";
import { failBotRun } from "../src/bot-runner.ts";
import { RUN_JOB_KIND, runJobId } from "../src/stores/run-store.ts";
import { PrivacyLedger } from "../src/privacy-ledger.ts";
import { NOW, OFFICER, loopFixture, type LoopFixture } from "./bot-loop-fixture.ts";
import { keepBatch } from "./discord-admin-fixture.ts";
import { fakeClock } from "./fake-clock.ts";

const OFFICER_CHAT = "300000000000000077";

const PUBLIC_CHAT = "300000000000000078";

const DM_CHANNEL = "300000000000000079";

const REQUEST = "900000000000000077";

const VIEW = 1n << 10n;

const ANSWER = "Created the optional raid for Wednesday.";

interface Post { readonly channel: string; readonly content: string }

interface Control { readonly failReads: () => boolean; readonly posts: Post[] }

const decodeRoles = Schema.decodeUnknownSync(Schema.Struct({ officer: Schema.String }));

const decodeBody = Schema.decodeUnknownSync(looseStruct({ content: Schema.String }));

function guild(f: LoopFixture, control: Control): typeof fetch {
  const guildId = f.env.DISCORD_GUILD_ID;
  assert.ok(f.env.DISCORD_RANK_ROLE_IDS);
  const { officer } = decodeRoles(JSON.parse(f.env.DISCORD_RANK_ROLE_IDS));
  const gm = f.env.DISCORD_GM_ROLE_ID;
  assert.ok(gm);
  const hidden = { id: guildId, type: 0, allow: "0", deny: String(VIEW) };

  const channels = [
    { id: OFFICER_CHAT, type: 0, name: "officers", permission_overwrites: [hidden, { id: officer, type: 0, allow: String(VIEW), deny: "0" }, { id: gm, type: 0, allow: String(VIEW), deny: "0" }] },
    { id: PUBLIC_CHAT, type: 0, name: "general", permission_overwrites: [] },
  ];

  const roles = [
    { id: guildId, permissions: String(VIEW), managed: false },
    { id: officer, permissions: "0", managed: false },
    { id: gm, permissions: "0", managed: false },
  ];

  return async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const path = url.pathname.replace("/api/v10", "");

    if (request.method === "GET" && path === `/guilds/${guildId}/roles`) return control.failReads() ? new Response("{}", { status: 500 }) : Response.json(roles);

    if (request.method === "GET" && path === `/guilds/${guildId}/channels`) return Response.json(channels);

    if (request.method === "GET" && path === `/guilds/${guildId}`) return Response.json({ id: guildId, owner_id: "400000000000000099" });

    if (request.method === "GET" && path.endsWith("/messages") && url.searchParams.has("after")) return Response.json([]);

    if (request.method === "POST" && path === "/users/@me/channels") return Response.json({ id: DM_CHANNEL });

    if (request.method === "POST" && path.endsWith("/messages")) {
      const body = decodeBody(await request.json());
      control.posts.push({ channel: path.split("/")[2] ?? "", content: body.content });

      return Response.json({ id: String(800000000000000200n + BigInt(control.posts.length)) });
    }

    return f.transport(input, init);
  };
}

async function start(f: LoopFixture, channel: string, tools: readonly ("read" | "write")[] = ["read"], privacy: "member" | "officer" = "member") {
  f.database.prepare("INSERT INTO bot_requests(message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason, conversation_text) VALUES (?, ?, 'Officer', ?, 'create the optional raid', ?, ?, 'gated', 'answer', ?)")
    .run(REQUEST, OFFICER, channel, NOW, NOW.slice(0, 10), ANSWER);

  for (const [index, tool] of tools.entries()) {
    const ledger = new PrivacyLedger();
    ledger.hold(JSON.stringify({ name: "summit" }), privacy);
    await run(f.env, ledger.save(REQUEST, `call-${index}`, false, tool === "write"));
  }
}

const limited = (transport: typeof fetch) => withDiscordGlobalLimit(transport, createDiscordGlobalLimit());

const finish = (f: LoopFixture, transport: typeof fetch) => run(f.env, runPersistentRequest(f.env, limited(transport), REQUEST, { start: Date.now(), budget: DEFAULT_RUN_BUDGET, around: work => work }));

const strict = (f: LoopFixture, transport: typeof fetch, channel: string) => run(f.env, resolveChannelAudienceStrict(f.env, limited(transport), channel).pipe(Effect.mapError(cause => cause instanceof LeaseLost ? cause : new D1Failed({ operation: "test.audience", cause }))));

const fallback = (f: LoopFixture, transport: typeof fetch, channel: string) => run(f.env, resolveChannelAudience(f.env, limited(transport), channel));

const failedWith500 = { message: "Discord returned HTTP 500.", status: 500 };

test("an officers channel answer stays in the channel when the audience read works", async t => {
  const f = loopFixture();
  t.after(f.close);
  await start(f, OFFICER_CHAT);
  const control: Control = { failReads: () => false, posts: [] };

  assert.equal(await finish(f, guild(f, control)), "done");
  assert.deepEqual(control.posts.map(post => post.channel), [OFFICER_CHAT]);
  assert.ok(control.posts[0]?.content.endsWith(ANSWER));
});

test("a member answer stays in a public channel, and needs no audience read", async t => {
  const f = loopFixture();
  t.after(f.close);
  await start(f, PUBLIC_CHAT, ["write", "read"]);
  const control: Control = { failReads: () => true, posts: [] };

  assert.equal(await finish(f, guild(f, control)), "done");
  assert.deepEqual(control.posts.map(post => post.channel), [PUBLIC_CHAT]);
  assert.ok(control.posts[0]?.content.endsWith(ANSWER));
});

test("a reply that rests only on write tools is posted in the public channel", async t => {
  for (const privacy of ["member", "officer"] as const) {
    const f = loopFixture();
    t.after(f.close);
    await start(f, PUBLIC_CHAT, ["write"], privacy);
    const control: Control = { failReads: () => false, posts: [] };

    assert.equal(await finish(f, guild(f, control)), "done", privacy);
    assert.deepEqual(control.posts.map(post => post.channel), [PUBLIC_CHAT], `${privacy} write: one post, in the channel`);
    assert.ok(control.posts[0]?.content.endsWith(ANSWER), privacy);
  }
});

test("a write reply posts in the channel without reading the channel audience", async t => {
  const f = loopFixture();
  t.after(f.close);
  await start(f, OFFICER_CHAT, ["write"]);
  const control: Control = { failReads: () => true, posts: [] };

  assert.equal(await finish(f, guild(f, control)), "done");
  assert.deepEqual(control.posts.map(post => post.channel), [OFFICER_CHAT]);
});

test("an officer read in a public channel is refused, with a write beside it", async t => {
  const f = loopFixture();
  t.after(f.close);
  await start(f, PUBLIC_CHAT, ["write", "read"], "officer");
  const control: Control = { failReads: () => false, posts: [] };

  assert.equal(await finish(f, guild(f, control)), "done");
  assert.deepEqual(control.posts.map(post => post.channel), [PUBLIC_CHAT]);
  assert.match(control.posts[0]?.content ?? "", /can't post that here/u);
  assert.ok(!(control.posts[0]?.content ?? "").endsWith(ANSWER));
});

test("an officer read in an officers channel answers there, and a failed audience read retries it", async t => {
  const f = loopFixture();
  t.after(f.close);
  await start(f, OFFICER_CHAT, ["read"], "officer");
  let failing = true;
  const control: Control = { failReads: () => failing, posts: [] };
  const transport = guild(f, control);

  await assert.rejects(finish(f, transport), failedWith500);
  assert.equal(control.posts.length, 0);
  failing = false;
  assert.equal(await finish(f, transport), "done");
  assert.deepEqual(control.posts.map(post => post.channel), [OFFICER_CHAT]);
  assert.ok(control.posts[0]?.content.endsWith(ANSWER));
});

test("an officer read in a public channel is refused after a failed audience read recovers", async t => {
  const f = loopFixture();
  t.after(f.close);
  await start(f, PUBLIC_CHAT, ["read"], "officer");
  let failing = true;
  const control: Control = { failReads: () => failing, posts: [] };
  const transport = guild(f, control);

  await assert.rejects(finish(f, transport), failedWith500);
  assert.equal(control.posts.length, 0, "no direct message or refusal while the audience is unknown");
  failing = false;
  assert.equal(await finish(f, transport), "done");
  assert.deepEqual(control.posts.map(post => post.channel), [PUBLIC_CHAT]);
  assert.match(control.posts[0]?.content ?? "", /can't post that here/u);
});

for (const { channel, seconds, reply, outcome } of [
  { channel: OFFICER_CHAT, seconds: 28, reply: /Created the optional raid for Wednesday\.$/u, outcome: "is waited out, then the officers channel gets the answer" },
  { channel: PUBLIC_CHAT, seconds: 28, reply: /can't post that here/u, outcome: "is waited out, then the public channel gets the refusal" },
  { channel: OFFICER_CHAT, seconds: 90, reply: null, outcome: "fails the attempt and posts nothing" },
]) {
  test(`a ${seconds}-second limit on the audience read ${outcome}`, async t => {
    const f = loopFixture();
    t.after(f.close);
    await start(f, channel, ["read"], "officer");
    const clock = fakeClock(t);
    const control: Control = { failReads: () => false, posts: [] };
    const working = guild(f, control);
    let limitedAt: number | null = null;

    const transport: typeof fetch = async (input, init) => {
      if (new URL(new Request(input, init).url).pathname.endsWith(`/guilds/${f.env.DISCORD_GUILD_ID}/roles`)) {
        if (limitedAt === null) {
          limitedAt = Date.now();

          return Response.json({ retry_after: seconds }, { status: 429 });
        }

        assert.ok(Date.now() - limitedAt >= seconds * 1_000, "wait for the limit before the next read");
      }

      return working(input, init);
    };

    const finished = clock.run(() => finish(f, transport));

    if (reply === null) {
      await assert.rejects(finished, { status: 429 });
      assert.equal(control.posts.length, 0);

      return;
    }

    assert.equal(await finished, "done");
    assert.deepEqual(control.posts.map(post => post.channel), [channel]);
    assert.match(control.posts[0]?.content ?? "", reply);
  });
}

const failedJob = { id: runJobId(REQUEST), kind: RUN_JOB_KIND, payload: JSON.stringify({ message_id: REQUEST }) };

const failRun = (f: LoopFixture, transport: typeof fetch) => run(f.env, failBotRun(f.env, limited(transport), failedJob));

async function startFailedRun(f: LoopFixture) {
  await start(f, OFFICER_CHAT, ["read"], "officer");
  f.database.prepare("INSERT INTO bot_runs (run_id, owner, conversation_key, state, budget, loop, created_at) VALUES (?, 'runner', ?, 'queued', ?, 'agent', ?)")
    .run(REQUEST, `${OFFICER_CHAT}:${OFFICER}`, JSON.stringify(DEFAULT_RUN_BUDGET), NOW);
}

test("the failure reply of a run does not wait out a 28-second limit, and leaves the answer for the next repair", async t => {
  const f = loopFixture();
  t.after(f.close);
  await startFailedRun(f);
  const clock = fakeClock(t);
  const control: Control = { failReads: () => false, posts: [] };
  const working = guild(f, control);
  const started = Date.now();
  let reads = 0;

  const transport: typeof fetch = async (input, init) => {
    if (new URL(new Request(input, init).url).pathname.endsWith(`/guilds/${f.env.DISCORD_GUILD_ID}/roles`)) {
      reads += 1;

      return Response.json({ retry_after: 28 }, { status: 429 });
    }

    return working(input, init);
  };

  await assert.rejects(clock.run(() => failRun(f, transport)), { status: 429 });

  assert.equal(reads, 1);
  assert.ok(Date.now() - started < 28_000);
  assert.equal(control.posts.length, 0, "nothing is sent while the audience is unknown");
  assert.equal(savedAnswer(f), ANSWER);
});

const savedAnswer = (f: LoopFixture) => f.database.prepare("SELECT conversation_text FROM bot_requests WHERE message_id = ?").get(REQUEST)?.["conversation_text"];

const posts = (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init);

  return request.method === "POST" && request.url.endsWith("/messages");
};

for (const { name, broken } of [
  { name: "a 28-second Discord limit", broken: () => Response.json({ retry_after: 28 }, { status: 429 }) },
  { name: "a Discord server error", broken: () => new Response("{}", { status: 503 }) },
  { name: "a lost connection", broken: () => { throw new TypeError("fetch failed"); } },
]) {
  test(`a failed run keeps the saved answer through ${name}, then the next repair posts it`, async t => {
    const f = loopFixture();
    t.after(f.close);
    await startFailedRun(f);
    const clock = fakeClock(t);
    const control: Control = { failReads: () => false, posts: [] };
    const working = guild(f, control);
    let down = true;
    const transport: typeof fetch = async (input, init) => down && posts(input, init) ? broken() : working(input, init);

    await assert.rejects(clock.run(() => failRun(f, transport)));
    assert.equal(savedAnswer(f), ANSWER);
    assert.equal(control.posts.length, 0);

    down = false;
    await clock.run(() => failRun(f, transport));
    assert.deepEqual(control.posts.map(post => post.channel), [OFFICER_CHAT]);
    assert.ok(control.posts[0]?.content.endsWith(ANSWER));
  });
}

test("a failed run keeps the saved answer when the waits for a limit use up the retry budget", async t => {
  const f = loopFixture();
  t.after(f.close);
  await startFailedRun(f);
  const clock = fakeClock(t, 1_000);
  const control: Control = { failReads: () => false, posts: [] };
  const working = guild(f, control);
  const transport: typeof fetch = async (input, init) => posts(input, init) ? Response.json({ retry_after: 14.5 }, { status: 429 }) : working(input, init);

  await assert.rejects(clock.run(() => failRun(f, transport)), /retry budget/u);
  assert.equal(savedAnswer(f), ANSWER);
});

for (const age of [0, 3_600_000]) test(`a failed run that loses its lease ${age / 60_000} minutes after the job failed keeps the saved answer for the new worker`, async t => {
  const f = loopFixture();
  t.after(f.close);
  await startFailedRun(f);
  const control: Control = { failReads: () => false, posts: [] };
  const working = guild(f, control);
  const job = { ...failedJob, finished_at: new Date(Date.now() - age).toISOString() };

  const transport: typeof fetch = async (input, init) => {
    f.database.prepare("UPDATE bot_runs SET lease_owner = 'other-worker', lease_until = ? WHERE run_id = ?").run(new Date(Date.now() + 40_000).toISOString(), REQUEST);

    return working(input, init);
  };

  await run(f.env, failBotRun(f.env, limited(transport), job));

  assert.equal(control.posts.length, 0);
  assert.equal(savedAnswer(f), ANSWER);
});

test("a refused answer is dropped only while the worker holds the lease", async t => {
  for (const stolen of [false, true]) {
    const f = loopFixture();
    t.after(f.close);
    await startFailedRun(f);
    const control: Control = { failReads: () => false, posts: [] };
    const working = guild(f, control);
    let refusals = 1;

    const transport: typeof fetch = async (input, init) => {
      if (refusals === 0 || !posts(input, init)) return working(input, init);
      refusals -= 1;

      if (stolen) f.database.prepare("UPDATE bot_runs SET lease_owner = 'other-worker' WHERE run_id = ?").run(REQUEST);

      return Response.json({ code: 50035 }, { status: 400 });
    };

    await failRun(f, transport);

    assert.equal(savedAnswer(f), stolen ? ANSWER : null);
    assert.equal(control.posts.length, stolen ? 0 : 1);

    if (!stolen) assert.match(control.posts[0]?.content ?? "", /did not go through/u);
  }
});

test("a worker that loses the lease while it drops an answer leaves the reply and the reaction of the new worker alone", async t => {
  const f = loopFixture();
  t.after(f.close);
  await startFailedRun(f);
  f.database.prepare(`INSERT INTO bot_effects (effect_key, request_id, call_id, kind, channel_id, member_id, target_message_id, payload, reserved_at)
    VALUES ('react-1', ?, 'react-1', 'react', ?, ?, ?, '{"emoji":"👍"}', ?)`).run(REQUEST, OFFICER_CHAT, OFFICER, REQUEST, NOW);
  const control: Control = { failReads: () => false, posts: [] };
  const working = guild(f, control);
  const refusing: typeof fetch = async (input, init) => posts(input, init) ? Response.json({ code: 50035 }, { status: 400 }) : working(input, init);
  const stored = f.env.DB;

  const env = { ...f.env, DB: { ...keepBatch(stored), prepare(query: string) {
    if (query.startsWith("UPDATE bot_requests SET conversation_text = NULL")) {
      f.database.prepare("UPDATE bot_runs SET lease_owner = 'other-worker' WHERE run_id = ?").run(REQUEST);
      f.database.prepare("UPDATE bot_requests SET reply_id = '900000000000000001' WHERE message_id = ?").run(REQUEST);
    }

    return stored.prepare(query);
  } } };

  await run(env, failBotRun(env, limited(refusing), failedJob));

  assert.equal(savedAnswer(f), ANSWER);
  assert.equal(f.database.prepare("SELECT status FROM bot_effects WHERE effect_key = 'react-1'").get()?.["status"], "pending");
});

test("an hour after the job failed, a run that still meets a limit on the audience read sends the failure text", async t => {
  const f = loopFixture();
  t.after(f.close);
  await startFailedRun(f);
  const control: Control = { failReads: () => false, posts: [] };
  const working = guild(f, control);
  const transport: typeof fetch = async (input, init) => new Request(input, init).url.endsWith("/roles") ? Response.json({ retry_after: 28 }, { status: 429 }) : working(input, init);
  const job = { ...failedJob, finished_at: new Date(Date.now() - 3_600_000).toISOString() };

  await run(f.env, failBotRun(f.env, limited(transport), job));

  assert.equal(savedAnswer(f), null);
  assert.equal(control.posts.length, 1);
  assert.match(control.posts[0]?.content ?? "", /did not go through/u);
});

test("the strict audience reader throws on a Discord HTTP failure, a thread lookup failure and a lost lease", async t => {
  const f = loopFixture();
  t.after(f.close);
  const control: Control = { failReads: () => true, posts: [] };
  const down = guild(f, control);

  await assert.rejects(strict(f, down, OFFICER_CHAT), failedWith500);
  assert.equal(await fallback(f, down, OFFICER_CHAT), "public", "the shared resolver keeps its public fallback");

  const working = guild(f, { failReads: () => false, posts: [] });
  const threadId = "300000000000000090";

  const threadDown: typeof fetch = async (input, init) => new URL(new Request(input, init).url).pathname.endsWith(`/channels/${threadId}`) ? new Response("{}", { status: 500 }) : working(input, init);

  await assert.rejects(strict(f, threadDown, threadId), failedWith500);
  assert.equal(await strict(f, working, OFFICER_CHAT), "officers");

  const lost: typeof fetch = async () => { throw new LeaseLost("lease lost"); };

  await assert.rejects(strict(f, lost, OFFICER_CHAT), LeaseLost);
  await assert.rejects(fallback(f, lost, OFFICER_CHAT), LeaseLost);
});
