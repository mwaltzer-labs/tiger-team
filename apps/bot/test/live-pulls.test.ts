import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { BOT_RUN_MODEL } from "@tiger/core/pi-bot";
import { renderSkillData, SYSTEM_SKILLS_DIR } from "../scripts/build-skills.ts";
import { parseSkill, SKILLS } from "../src/agent-skills.ts";
import { POST_LIMIT, splitPost } from "../src/discord-format.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { LIVE_PULL_SETTING, LIVE_PULL_TIMEOUT_MS, cleanAnalysis, headerOf, liveNightSystem, livePullSystem, livePullsEnabled, postText, runLivePullWatcher, setLivePulls, threadNameOf } from "../src/live-pulls.ts";
import { effectTools } from "./bound-tools.ts";
import { run, runPure } from "./run-effect.ts";
import { LIVE_NIGHT_TOOL_NAMES, LIVE_PULL_TOOL_NAMES } from "../src/capabilities/live-pull.ts";
import { readFileSync } from "node:fs";
import { SYSTEM_SKILL_FILES } from "../src/system-skills-data.ts";
import { CODE, FIGHTS, MEMBER_ID, OFFICER_ID, testFight, reportBody, searchHit, QUOTA, guildReports, testWclOfficerTools } from "./warcraftlogs-fixture.ts";
import { BOT, FORUM, LIVE_NOW, NIGHT_TICKS, OFFICERS, liveWcl, maintain, minutes, stack, visible, type PiScript } from "./live-pull-fixture.ts";

const pullRows = Schema.Array(Schema.Struct({ fight: Schema.Finite, pull_number: Schema.Finite, boss: Schema.String, state: Schema.String, reason: Schema.NullOr(Schema.String), attempts: Schema.Finite }));

const rows = (s: ReturnType<typeof stack>) => Schema.decodeUnknownSync(pullRows)(s.f.database.prepare("SELECT fight, pull_number, boss, state, reason, attempts FROM live_pulls ORDER BY fight").all());

const jobFor = (id: string) => `live-pull:${CODE}:${id}`;

test("the watcher reads Warcraft Logs only from the start of a raid to its end, and skips a cancelled raid", async () => {
  const start = Date.parse("2026-12-14T02:00:00Z");
  const end = Date.parse("2026-12-14T04:00:00Z");

  for (const [label, at, expected] of [
    ["15 minutes before", start - 15 * 60_000, 0],
    ["one second before the start", start - 1_000, 0],
    ["at the start", start, 1],
    ["in the raid", start + 30 * 60_000, 1],
    ["at the end", end, 1],
    ["one second after the end", end + 1_000, 0],
    ["30 minutes after the end", end + 30 * 60_000, 0],
  ] as const) {
    const s = stack();
    await maintain(s, new Date(at).toISOString());
    assert.equal(s.wcl.count("ReportFights"), expected, label);
    assert.equal(s.wcl.count("GuildReports"), expected, label);
    assert.deepEqual(s.wcl.unexpected, [], label);
  }

  const cancelled = stack();
  cancelled.f.database.prepare("UPDATE raids SET status = 'cancelled'").run();
  await maintain(cancelled, LIVE_NOW);
  assert.deepEqual(cancelled.wcl.calls, [], "a cancelled raid is not watched");

  const optional = stack();
  optional.f.database.prepare("UPDATE raids SET is_optional = 1").run();
  await maintain(optional, LIVE_NOW);
  assert.equal(optional.wcl.count("ReportFights"), 1, "an optional raid is watched");
});

test("one tick reads one search and one fight list for each raid, and nothing when the feature has no model, no forum or no secrets", async () => {
  const s = stack();
  await maintain(s, LIVE_NOW);
  assert.equal(s.wcl.count("GuildReports"), 1);
  assert.equal(s.wcl.count("ReportFights"), 1);
  assert.equal(s.wcl.count("FightTable"), 0, "the watcher reads no table");
  assert.equal(s.pi.requests.length, 0, "the watcher never runs a model");

  const quiet = stack();
  const { DISCORD_LIVE_PULLS_FORUM_ID: _forum, ...withoutForum } = quiet.env;

  for (const [label, env] of [["no model", { ...quiet.env, PI_AGENT: undefined }], ["no forum", withoutForum], ["a forum id that is no id", { ...quiet.env, DISCORD_LIVE_PULLS_FORUM_ID: "forum" }], ["no secret", { ...quiet.env, WCL_CLIENT_SECRET: "" }]] as const) {
    await maintain(quiet, LIVE_NOW, env);
    assert.deepEqual(quiet.wcl.calls, [], label);
  }
});

test("only boss fights that ended and settled are queued, and the oldest pull is the one that starts", async () => {
  const quarter = (id: number, ended: number) => testFight(id, 601, "Rage Winterchill", false, 600 + id, ended, 40);
  const live = { ...testFight(9, 602, "Anetheron", false, 2_600, 80, 50), inProgress: true };
  const fresh = testFight(8, 602, "Anetheron", false, 2_640, 59, 20);
  const s = stack({ wcl: liveWcl({ fights: [...FIGHTS.slice(0, 3), live, quarter(7, 30), { ...fresh, endTime: Date.parse(LIVE_NOW) - Date.parse("2026-12-14T01:55:00Z") - 30_000 }] }) });

  await maintain(s, LIVE_NOW);

  assert.deepEqual(rows(s).map(row => [row.fight, row.pull_number, row.boss, row.state, row.reason]), [[2, 1, "Rage Winterchill", "skipped", "superseded"], [3, 2, "Rage Winterchill", "skipped", "superseded"], [7, 3, "Rage Winterchill", "queued", null]]);
  assert.deepEqual(s.jobs.sent, [jobFor("7")]);
});

test("a pull is queued once: a second tick and a repeat of the tick add no row and no job", async () => {
  const s = stack();
  await maintain(s, LIVE_NOW);
  const first = rows(s);
  const sent = [...s.jobs.sent];
  await maintain(s, minutes(LIVE_NOW, 1));
  await maintain(s, minutes(LIVE_NOW, 1));

  assert.deepEqual(rows(s), first);
  assert.deepEqual(s.jobs.sent, sent, "no second job");
  assert.deepEqual(first.map(row => row.fight), [2, 3, 4, 5], "four boss fights; the trash fight has no row");
  assert.equal(s.wcl.count("ReportFights"), 3, "one fight list for each tick");
  assert.equal(s.f.database.prepare("SELECT COUNT(*) AS n FROM jobs").get()?.["n"], 1, "one job: the later pulls wait for the earlier one");
  assert.deepEqual(s.jobs.sent, [jobFor("4")], "the oldest queued pull is the only one that is sent");
});

test("a pull that ended more than 45 minutes ago is skipped, not analyzed, so a late start never floods the thread", async () => {
  const s = stack();
  await maintain(s, minutes(LIVE_NOW, 20));

  assert.deepEqual(rows(s).map(row => [row.fight, row.state, row.reason]), [[2, "skipped", "old"], [3, "skipped", "old"], [4, "queued", null], [5, "queued", null]]);
});

test("a watcher with a rate limit reads nothing more and queues nothing", async () => {
  const s = stack();
  s.wcl.on("GuildReports", () => new Response("slow down", { status: 429, headers: { "retry-after": "120" } }));
  s.wcl.on("ReportFights", () => new Response("slow down", { status: 429, headers: { "retry-after": "120" } }));
  await maintain(s, LIVE_NOW);
  await maintain(s, minutes(LIVE_NOW, 1));

  assert.deepEqual(rows(s), []);
  assert.equal(s.wcl.count("GuildReports") + s.wcl.count("ReportFights"), 1, "after the 429 the budget row defers the next reads: the client makes no call");
});

test("the watcher still reads when optional reads stop: at 85% of the hour it queues the new pulls", async () => {
  const s = stack();
  s.f.database.prepare("INSERT INTO wcl_budget (id, limit_per_hour, spent, resets_at) VALUES (1, 1000, 850, ?)").run(minutes(LIVE_NOW, 30));
  await maintain(s, LIVE_NOW);

  assert.deepEqual(rows(s).map(row => row.fight), [2, 3, 4, 5]);
});

test("a report of another guild, or no report, makes no row", async () => {
  const other = stack({ wcl: liveWcl({ reports: [searchHit(CODE, { guild: 111 })] }) });
  other.wcl.on("ReportFights", () => ({ reportData: { report: reportBody(CODE, { guild: 111 }) }, rateLimitData: QUOTA }));
  await maintain(other, LIVE_NOW);
  assert.deepEqual(rows(other), []);

  const none = stack({ wcl: liveWcl({ reports: [] }) });
  none.wcl.on("GuildReports", () => guildReports([]));
  await maintain(none, LIVE_NOW);
  assert.equal(none.wcl.count("ReportFights"), 0);
  assert.deepEqual(rows(none), []);
});

test("the setting is on by default and off stops the watcher before any read", async () => {
  const s = stack();
  assert.equal(await run(s.f.db, livePullsEnabled()), true);
  await run(s.f.db, setLivePulls(false, "400000000000000001", LIVE_NOW));
  assert.equal(await run(s.f.db, livePullsEnabled()), false);
  assert.equal(s.f.database.prepare("SELECT value FROM settings WHERE key = ?").get(LIVE_PULL_SETTING)?.["value"], "off");

  await maintain(s, LIVE_NOW);
  assert.deepEqual(s.wcl.calls, []);
  assert.deepEqual(rows(s), []);

  await run(s.f.db, setLivePulls(true, "400000000000000001", LIVE_NOW));
  await maintain(s, LIVE_NOW);
  assert.equal(rows(s).length, 4);
});

test("a pull that waits when the setting goes off is skipped, and no model runs and nothing is posted", async () => {
  const s = stack();
  await maintain(s, LIVE_NOW);
  await run(s.f.db, setLivePulls(false, "400000000000000001", LIVE_NOW));
  await s.drain();
  await maintain(s, LIVE_NOW);

  assert.deepEqual(rows(s).map(row => [row.fight, row.state, row.reason]), [[2, "skipped", "superseded"], [3, "skipped", "superseded"], [4, "skipped", "off"], [5, "skipped", "off"]]);
  assert.equal(s.pi.requests.length, 0);
  assert.deepEqual(s.discord.posts, []);
});

test("the analysis is a system run: no requester, the Opus model, the shared backstops, and only the read tools", async () => {
  const s = stack();
  await s.night();

  const request = s.pi.requests[0];

  assert.ok(request);
  assert.equal(request.model, BOT_RUN_MODEL);
  assert.equal(request.thinking, "medium", "a pull post needs less thinking than the night summary");
  assert.deepEqual(request.budget, { modelRounds: 40, toolCalls: 200, elapsedMs: LIVE_PULL_TIMEOUT_MS });
  assert.equal(request.actorId, "live-pulls", "the actor is the system, not a member");
  assert.equal(request.mode, "agent", "code mode, served by the Worker: the model has no run token and no tool API");
  assert.equal(request.toolApi, undefined);
  assert.ok(!request.prompt.includes("Warcraft") && request.prompt.length < 400, "the message holds the facts of the pull and no prose");
  assert.ok(!request.system.includes("AbCdEfGh"), "the system prompt is static: no data of a pull");
  assert.deepEqual(request.tools.map(tool => tool.name), [...LIVE_PULL_TOOL_NAMES]);
  assert.ok(request.tools.some(tool => tool.name === "wcl_query"), "the model can run its own read-only query");
  assert.match(request.prompt, /"report":"AbCdEfGh12345678"/u, "the model gets the report code for its queries");
  assert.ok(request.tools.every(tool => tool.access === undefined || tool.access === "read"), "no write tool");
  assert.equal(request.system.includes("Live pull analysis"), true);
  const message = request.prompt;

  assert.match(message, /"pull":1/u);
  assert.match(message, /"boss":"Rage Winterchill"/u);

  const results = [...s.pi.results.values()].map(result => result.text);
  assert.ok(results.some(text => text.includes("Fire Nova")));
  assert.ok(results.some(text => text.includes("spikes")), "the timeline tool answered");
  assert.ok([...s.pi.results.values()].every(result => !result.isError));
});

test("the worker posts one message for each pull in one forum post of the night, oldest first", async () => {
  const s = stack();
  await s.night();

  assert.deepEqual(s.discord.threads.map(thread => [thread.name, thread.parent_id, thread.owner_id]), [["Hyjal Summit · 2026-12-13 · #1", FORUM, BOT]], "the raid started at 8 pm on 13 December in guild time");
  assert.equal(s.discord.posts.length, 4);
  const [first, second, third, fourth] = s.discord.posts.map(post => visible(post.payload.content));

  assert.match(first ?? "", /^\*\*Pull 1 · Rage Winterchill · Wipe 31% · 3:00\*\*\nCloser than the last try/u);
  assert.match(second ?? "", /^\*\*Pull 2 · Rage Winterchill · Wipe 12% · 3:20\*\*/u);
  assert.match(third ?? "", /^\*\*Pull 3 · Rage Winterchill · Kill · 4:12\*\*/u);
  assert.match(fourth ?? "", /^\*\*Pull 1 · Anetheron · Kill · 5:00\*\*/u);
  assert.match(first ?? "", /\[Fight on Warcraft Logs\]\(<https:\/\/forever\.warcraftlogs\.com\/reports\/AbCdEfGh12345678#fight=2>\)$/u);

  for (const post of s.discord.posts) {
    assert.deepEqual(post.payload.allowed_mentions, { parse: [] }, "no ping");
    assert.equal(post.payload.flags, 4_096, "no embed preview");
    assert.ok((post.payload.content ?? "").length <= 2_000);
  }

  assert.deepEqual(rows(s).map(row => row.state), ["posted", "posted", "posted", "posted"]);
  assert.equal(s.discord.calls.filter(call => call === `POST /channels/${s.discord.threads[0]?.id}/messages`).length, 4);
});

test("a second delivery of a finished job posts nothing and asks no model", async () => {
  for (const repeated of [[jobFor("2")], [jobFor("2"), jobFor("2")]]) {
    const s = stack();
    await s.night();
    const posts = s.discord.posts.length;
    const asked = s.pi.requests.length;
    const calls = s.discord.calls.length;

    s.jobs.sent.push(...repeated);
    await s.drain();
    assert.equal(s.discord.calls.length, calls);
    await maintain(s, minutes(LIVE_NOW, 1));
    await s.drain();

    assert.equal(s.discord.posts.length, posts);
    assert.equal(s.pi.requests.length, asked);
    assert.equal(s.discord.threads.length, 1);
  }
});

test("a post that failed is tried again with the saved text, and the model runs once", async () => {
  const s = stack();
  const [first, ...rest] = NIGHT_TICKS;
  await maintain(s, first);
  s.discord.failPosts = 10;
  await assert.rejects(() => s.drain(first));
  assert.equal(s.pi.requests.length, 1);
  assert.equal(s.f.database.prepare("SELECT analysis IS NOT NULL AS saved FROM live_pulls WHERE fight = 2").get()?.["saved"], 1, "the text is saved before the post");

  s.discord.failPosts = 0;
  s.jobs.sent.push(jobFor("2"));
  s.f.database.prepare("UPDATE jobs SET state = 'enqueued', updated_at = '2026-12-14T00:00:00.000Z' WHERE id = ?").run(jobFor("2"));
  await s.drain(first);
  assert.equal(s.pi.requests.length, 1, "none for the retry of pull 1");

  for (const now of rest) await s.tick(now);

  assert.equal(s.pi.requests.length, 4, "one run for each pull");
  assert.equal(s.discord.posts.length, 4);
  assert.equal(s.discord.posts.filter(post => visible(post.payload.content).startsWith("**Pull 1 · Rage Winterchill")).length, 1);
});

test("when the model gives no answer, one short line says so, once, and the next pull still runs", async () => {
  const s = stack({ script: { calls: [{ name: "pull_card" }], answer: null } });
  await s.night();

  const lines = s.discord.posts.map(post => visible(post.payload.content));

  assert.deepEqual(lines, ["Could not read Rage Winterchill pull 1: the analysis did not finish.", "Could not read Rage Winterchill pull 2: the analysis did not finish.", "Could not read Rage Winterchill pull 3: the analysis did not finish.", "Could not read Anetheron pull 1: the analysis did not finish."]);
  assert.ok(s.discord.posts.every(post => post.payload.flags === 4_096), "no embed preview");
  assert.deepEqual(rows(s).map(row => row.state), ["failed", "failed", "failed", "failed"]);
});

test("the text of a provider error never reaches Discord", async () => {
  const script: PiScript = { calls: [], answer: new Error("upstream said: invalid api key sk-secret-123") };
  const s = stack({ script });
  await s.night();

  assert.ok(s.discord.posts.length > 0);
  assert.ok(s.discord.posts.every(post => !(post.payload.content ?? "").includes("sk-secret") && !(post.payload.content ?? "").includes("upstream")));
  assert.ok(s.discord.posts.every(post => /^Could not read .+ pull \d+: the analysis did not finish\.$/u.test(visible(post.payload.content))));
});

test("a forum post that Discord deleted gets one fresh post for the rest of the night", async () => {
  const s = stack();
  await s.night();
  const [old] = s.discord.threads;
  assert.ok(old);
  s.discord.dead.add(old.id);
  s.f.database.prepare("UPDATE live_pulls SET state = 'queued', analysis = NULL, message_ref = NULL WHERE fight = 5").run();
  s.jobs.sent.push(jobFor("5"));
  s.f.database.prepare("UPDATE jobs SET state = 'enqueued' WHERE id = ?").run(jobFor("5"));
  await s.drain();

  assert.equal(s.discord.threads.length, 2, "one fresh thread");
  assert.equal(s.f.database.prepare("SELECT thread_id FROM live_pull_nights WHERE raid_id = 1").get()?.["thread_id"], s.discord.threads[1]?.id);
  assert.equal(s.discord.posts.at(-1)?.channel, s.discord.threads[1]?.id);
});

test("a forum post of the bot with the identity of the night after a crash is found and reused, even when its team changed", async () => {
  const s = stack();
  s.discord.threads.push({ id: "910000000000000001", name: threadNameOf({ scope: "raid", id: 1, instance: "Hyjal Summit", starts_at: "2026-12-14T02:00:00Z" }, "Amber"), parent_id: FORUM, owner_id: BOT });
  await s.night();

  assert.equal(s.discord.threads.length, 1, "the post that exists by its identity is reused");
  assert.equal(s.f.database.prepare("SELECT thread_id FROM live_pull_nights WHERE raid_id = 1").get()?.["thread_id"], "910000000000000001");
  assert.equal(s.discord.posts.length, 4);
});

const writes = (s: ReturnType<typeof stack>): string[] => s.discord.calls.filter(call => call.startsWith("POST ") || call.startsWith("PUT ") || call.startsWith("PATCH ") || call.startsWith("DELETE "));

const inForum = (s: ReturnType<typeof stack>): boolean => writes(s).every(call => {
  const [, path = ""] = call.split(" ");
  const [, , channel = "", kind = ""] = path.split("/");

  return channel === FORUM ? kind === "threads" : s.discord.parentOf(channel) === FORUM && kind === "messages";
});

test("pulls, failure lines and the closing summary all go in the forum post of the night, and nowhere else", async () => {
  const s = stack();
  await s.night();
  await s.tick(OVER);

  assert.equal(s.discord.threads.length, 1);
  assert.match(visible(s.discord.posts.at(-1)?.payload.content), /^\*\*Night summary/u);
  assert.ok(s.discord.posts.every(post => post.channel === s.discord.threads[0]?.id));
  assert.ok(inForum(s), `writes outside the forum: ${writes(s).join(", ")}`);
  assert.ok(!s.discord.calls.some(call => call.includes(OFFICERS)), "the officers channel is never touched");

  const failing = stack({ script: { calls: [{ name: "pull_card" }], answer: null } });
  await failing.night();

  assert.equal(failing.discord.threads.length, 1);
  assert.ok(failing.discord.posts.length > 0 && failing.discord.posts.every(post => post.channel === failing.discord.threads[0]?.id && visible(post.payload.content).startsWith("Could not read ")), "the failure lines are in the same post");
  assert.ok(inForum(failing));
});

test("the starter says what the post is for, links the report, and pings nobody", async () => {
  const s = stack();
  await s.night();
  const [thread] = s.discord.threads;
  const starter = s.discord.starters.get(thread?.id ?? "");

  assert.match(starter?.content ?? "", /^Live pull notes for \*\*Hyjal Summit · 2026-12-13\*\*\./u);
  assert.match(starter?.content ?? "", /\[Warcraft Logs report\]\(<https:\/\/forever\.warcraftlogs\.com\/reports\/AbCdEfGh12345678>\)$/u);
  assert.deepEqual(starter?.allowed_mentions, { parse: [] });
  assert.equal(starter?.flags, 4_096);
  assert.ok(!/@everyone|@here|<@/u.test(starter?.content ?? ""));
});

test("a forum target that is not a forum channel of the guild (a text channel, or a channel of another guild) is refused before anything is written", async () => {
  for (const change of [(s: ReturnType<typeof stack>) => { s.discord.forumType = 0; }, (s: ReturnType<typeof stack>) => { s.discord.forumGuild = "800000000000000099"; }]) {
    const s = stack();
    change(s);
    await s.tick(NIGHT_TICKS[0]).then(() => assert.fail("the post must fail"), () => undefined);

    assert.equal(s.discord.threads.length, 0);
    assert.deepEqual(writes(s), []);
  }
});

test("a night that saved a thread of the officers channel gets a forum post, and nothing is sent to the old thread", async () => {
  const s = stack();
  s.discord.threads.push({ id: "910000000000000002", name: "Live pulls · Hyjal Summit · 2026-12-13 · #1", parent_id: OFFICERS, owner_id: BOT });
  s.f.database.prepare("INSERT INTO live_pull_nights (raid_id, thread_id, thread_name, created_at) VALUES (1, '910000000000000002', 'Live pulls · Hyjal Summit · 2026-12-13 · #1', '2026-12-14T02:00:00.000Z')").run();
  await s.night();

  assert.equal(s.discord.threads.length, 2);
  assert.ok(s.discord.posts.length === 4 && s.discord.posts.every(post => post.channel === s.discord.threads[1]?.id), "the four pulls are in the forum post");
  assert.ok(inForum(s), `writes outside the forum: ${writes(s).join(", ")}`);
  assert.equal(s.f.database.prepare("SELECT thread_id FROM live_pull_nights WHERE raid_id = 1").get()?.["thread_id"], s.discord.threads[1]?.id);
});

test("a thread of another owner with the same identity is not taken as the post of the night", async () => {
  const s = stack();
  s.discord.threads.push({ id: "910000000000000003", name: "Hyjal Summit · 2026-12-13 · #1", parent_id: FORUM, owner_id: "700000000000000055" });
  await s.night();

  assert.equal(s.discord.threads.length, 2, "a post of a person is never written in");
  assert.ok(s.discord.posts.every(post => post.channel === s.discord.threads[1]?.id));
});

test("a second job waits for the forum creator and can take over an expired claim", async () => {
  const s = stack();
  const [first] = NIGHT_TICKS;

  await maintain(s, first);
  s.f.database.prepare("UPDATE live_pull_nights SET forum_claim_until = datetime('now', '+2 minutes') WHERE raid_id = 1").run();
  await assert.rejects(() => s.drain(first), /forum post creation is in progress/u);
  assert.equal(s.discord.threads.length, 0);

  s.jobs.sent.push(jobFor("2"));
  s.f.database.prepare("UPDATE jobs SET state = 'enqueued', updated_at = '2026-12-14T00:00:00.000Z' WHERE id = ?").run(jobFor("2"));
  s.f.database.prepare("UPDATE live_pull_nights SET forum_claim_until = datetime('now', '-1 second') WHERE raid_id = 1").run();
  await s.drain(minutes(first, 3));
  assert.equal(s.discord.threads.length, 1);
  assert.equal(s.f.database.prepare("SELECT forum_claim_until FROM live_pull_nights WHERE raid_id = 1").get()?.["forum_claim_until"], null);
});

test("a create that Discord ran but answered with an error is found again by the retry, and no second post is opened", async () => {
  const s = stack();
  const [first] = NIGHT_TICKS;
  s.discord.loseCreates = 1;
  await maintain(s, first);
  await assert.rejects(() => s.drain(first));
  assert.equal(s.discord.threads.length, 1, "the post exists, but the bot did not learn its id");
  assert.equal(s.f.database.prepare("SELECT thread_id FROM live_pull_nights WHERE raid_id = 1").get()?.["thread_id"], null);

  s.jobs.sent.push(jobFor("2"));
  s.f.database.prepare("UPDATE jobs SET state = 'enqueued', updated_at = '2026-12-14T00:00:00.000Z' WHERE id = ?").run(jobFor("2"));
  await s.drain(first);
  await s.night();

  assert.equal(s.discord.threads.length, 1, "one post for the night");
  assert.equal(s.discord.posts.length, 4);
  assert.equal(s.discord.calls.filter(call => call === `POST /channels/${FORUM}/threads`).length, 1);
});

const tagged = (s: ReturnType<typeof stack>): readonly string[] => s.discord.starters.get(s.discord.threads[0]?.id ?? "")?.applied_tags ?? [];

test("a team raid gets the tag of its crew and the tag of its instance, only when each name is exact, unique and free", async () => {
  const s = stack();
  s.f.database.prepare("UPDATE raids SET title = 'Onyx Hyjal' WHERE id = 1").run();
  s.discord.tags = [{ id: "600000000000000001", name: "Onyx" }, { id: "600000000000000002", name: "Amber" }, { id: "600000000000000003", name: "hyjal summit" }, { id: "600000000000000004", name: "Karazhan" }];
  await s.night();

  assert.deepEqual(tagged(s), ["600000000000000001", "600000000000000003"]);
  assert.equal(s.discord.threads[0]?.name, "Onyx · Hyjal Summit · 2026-12-13 · #1");
});

test("the crew of a raid comes from its sign-ups when the title names none", async () => {
  const s = stack();
  s.f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, crew) VALUES ('m-amber', 'Mira', 'raider', '[]', '2026-12-01T00:00:00Z', 'amber')").run();
  s.f.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, 'm-amber', NULL, 'in', '2026-12-01T00:00:00Z')").run();
  s.discord.tags = [{ id: "600000000000000001", name: "Onyx" }, { id: "600000000000000002", name: "Amber" }];
  await s.night();

  assert.deepEqual(tagged(s), ["600000000000000002"]);
  assert.equal(s.discord.threads[0]?.name, "Amber · Hyjal Summit · 2026-12-13 · #1");
});

test("a tag that is moderated, ambiguous or missing is left out, and the night still gets its post", async () => {
  for (const tags of [[], [{ id: "600000000000000001", name: "Onyx", moderated: true }, { id: "600000000000000003", name: "Hyjal Summit", moderated: true }], [{ id: "600000000000000001", name: "Onyx" }, { id: "600000000000000005", name: "ONYX" }, { id: "600000000000000003", name: "Hyjal Summit" }, { id: "600000000000000006", name: "hyjal summit" }]]) {
    const s = stack();
    s.f.database.prepare("UPDATE raids SET title = 'Onyx Hyjal' WHERE id = 1").run();
    s.discord.tags = tags;
    await s.night();

    assert.deepEqual(tagged(s), []);
    assert.equal(s.discord.threads.length, 1);
    assert.equal(s.discord.posts.length, 4);
  }
});

test("a raid with no crew gets no crew tag", async () => {
  const s = stack();
  s.discord.tags = [{ id: "600000000000000001", name: "Onyx" }, { id: "600000000000000002", name: "Amber" }, { id: "600000000000000003", name: "Hyjal Summit" }];
  await s.night();

  assert.deepEqual(tagged(s), ["600000000000000003"]);
});

test("a job that was lost is sent again, and the head pull that no job finished is closed with one line", async () => {
  const s = stack();
  await maintain(s, LIVE_NOW);
  assert.deepEqual(s.jobs.sent, [jobFor("4")], "pulls 1 and 2 are replaced by pull 3");
  s.jobs.sent.length = 0;

  await maintain(s, minutes(LIVE_NOW, 5));
  assert.deepEqual(s.jobs.sent, [], "a young job is left alone");

  await maintain(s, minutes(LIVE_NOW, 12));
  assert.deepEqual(s.jobs.sent, [jobFor("4")], "after 10 minutes the oldest queued pull is sent again");

  await maintain(s, minutes(LIVE_NOW, 35));
  assert.deepEqual(rows(s).map(row => [row.state, row.reason]), [["skipped", "superseded"], ["skipped", "superseded"], ["failed", "stalled"], ["queued", null]], "the pull behind the head has no stall clock yet");
  assert.deepEqual(s.discord.posts.map(post => visible(post.payload.content)), ["Could not read Rage Winterchill pull 3: the analysis did not finish in time."]);

  await maintain(s, minutes(LIVE_NOW, 36));
  assert.deepEqual(s.jobs.sent.slice(-1), [jobFor("5")], "the next tick sends the next pull");
  assert.equal(rows(s)[3]?.state, "queued", "its clock starts when it is sent");

  await maintain(s, minutes(LIVE_NOW, 70));
  assert.deepEqual(s.discord.posts.map(post => visible(post.payload.content)), ["Could not read Rage Winterchill pull 3: the analysis did not finish in time.", "Could not read Anetheron pull 1: the analysis did not finish in time."]);
  await maintain(s, minutes(LIVE_NOW, 71));
  assert.equal(s.discord.posts.length, 2, "each line comes once");
});

test("a backlog of ten pulls with a slow model closes nothing as stalled and posts every pull, oldest first", async () => {
  const fights = Array.from({ length: 10 }, (_, index) => testFight(10 + index, 700 + index, `Boss ${index + 1}`, false, 1_500 + index * 100, 60, 50));
  const s = stack({ wcl: liveWcl({ fights }), script: { calls: [], answer: "A short read of the pull." } });

  for (let tick = 0; tick < 12; tick += 1) {
    const now = minutes(LIVE_NOW, tick * 5);
    await s.tick(now);

    if (tick === 7) assert.deepEqual(rows(s).filter(row => row.state === "queued").map(row => row.fight), [18, 19], `at ${now} two pulls still wait, and none is closed`);
    assert.ok(s.discord.posts.every(post => !visible(post.payload.content).startsWith("Could not read")), `tick ${tick}`);
  }

  assert.deepEqual(rows(s).map(row => row.state), Array.from({ length: 10 }, () => "posted"));
  assert.deepEqual(s.discord.posts.map(post => /^\*\*Pull 1 · (Boss \d+)/u.exec(visible(post.payload.content))?.[1]), Array.from({ length: 10 }, (_, index) => `Boss ${index + 1}`));
});

test("a pull that a newer pull of the same boss replaced is skipped and posts nothing", async () => {
  const s = stack();
  await s.tick(LIVE_NOW);
  await s.tick(minutes(LIVE_NOW, 5));

  assert.deepEqual(rows(s).map(row => [row.fight, row.state, row.reason]), [[2, "skipped", "superseded"], [3, "skipped", "superseded"], [4, "posted", null], [5, "posted", null]]);
  assert.deepEqual(s.discord.posts.map(post => visible(post.payload.content).split("\n")[0]), ["**Pull 3 · Rage Winterchill · Kill · 4:12**", "**Pull 1 · Anetheron · Kill · 5:00**"]);
  assert.equal(s.pi.requests.length, 2);
});

test("a boss pull shorter than 30 seconds is skipped, counts as a pull, and posts nothing", async () => {
  const s = stack({ wcl: liveWcl({ fights: [testFight(2, 601, "Rage Winterchill", false, 600, 20, 90), testFight(3, 601, "Rage Winterchill", false, 900, 200, 12)] }) });
  await s.tick(LIVE_NOW);
  await s.tick(minutes(LIVE_NOW, 5));

  assert.deepEqual(rows(s).map(row => [row.fight, row.pull_number, row.state, row.reason]), [[2, 1, "skipped", "short"], [3, 2, "posted", null]]);
  assert.equal(s.pi.requests.length, 1);
  assert.equal(s.discord.posts.length, 1);
});

test("an agent that refuses the request is logged as invalid_request, and the pull gets its one line", async t => {
  const warn = t.mock.method(console, "warn", () => undefined);
  const s = stack();
  s.pi.refuse = true;
  await s.night();

  const logs = warn.mock.calls.map(call => String(call.arguments[0]));

  assert.ok(logs.some(line => line.includes('"event":"live_pull_model"') && line.includes('"outcome":"invalid_request"')), logs.join("\n"));
  assert.ok(logs.every(line => !line.includes('"outcome":"error"')));
  assert.equal(s.discord.posts.length, 4);
  assert.ok(s.discord.posts.every(post => /^Could not read .+ pull \d+: the analysis did not finish\.$/u.test(visible(post.payload.content))));
});

test("two raids in one window: the report goes to the raid that starts nearest to its start, and each raid has its own thread name", async () => {
  const s = stack();
  s.f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-12-14T00:30:00Z', '2026-12-14T02:30:00Z', 'Hyjal Summit', 20, 'done')").run();
  await s.tick(LIVE_NOW);

  assert.deepEqual(new Set(s.f.database.prepare("SELECT raid_id FROM live_pulls").all().map(row => row["raid_id"])), new Set([1]), "the report started at 01:55, five minutes before raid 1");
  assert.equal(s.wcl.count("ReportFights"), 1, "raid 2 reads no fight list");
  assert.notEqual(threadNameOf({ scope: "raid", id: 1, instance: "Hyjal Summit", starts_at: "2026-12-14T02:00:00Z" }), threadNameOf({ scope: "raid", id: 2, instance: "Hyjal Summit", starts_at: "2026-12-14T02:05:00Z" }));
});

test("the title uses the guild date, shows the team once, and keeps its identity inside 100 characters", () => {
  assert.equal(threadNameOf({ scope: "raid", id: 1, instance: "Hyjal Summit", starts_at: "2026-12-14T02:00:00Z" }), "Hyjal Summit · 2026-12-13 · #1");
  assert.equal(threadNameOf({ scope: "raid", id: 7, instance: "Hyjal Summit", starts_at: "2026-12-14T20:00:00Z" }, "Onyx"), "Onyx · Hyjal Summit · 2026-12-14 · #7");
  assert.equal(threadNameOf({ scope: "raid", id: 7, instance: "Onyx Hyjal Summit", starts_at: "2026-12-14T20:00:00Z" }, "Onyx"), "Onyx Hyjal Summit · 2026-12-14 · #7", "a team that the instance names is not said twice");
  const long = threadNameOf({ scope: "raid", id: 123_456_789, instance: "x".repeat(300), starts_at: "2026-12-14T20:00:00Z" }, "Amber");

  assert.ok(long.length <= 100);
  assert.ok(long.endsWith(" · #123456789"));
});

test("the header names the pull, the boss, the result and the length", () => {
  assert.equal(headerOf({ pull: 3, boss: "Rage @everyone", result: "wipe", percent: 31.4, durationSeconds: 285 }), "**Pull 3 · Rage everyone · Wipe 31% · 4:45**");
  assert.equal(headerOf({ pull: 1, boss: "Anetheron", result: "kill", percent: null, durationSeconds: 61 }), "**Pull 1 · Anetheron · Kill · 1:01**");
  assert.equal(headerOf({ pull: 1, boss: "Anetheron", result: "wipe", percent: null, durationSeconds: 9 }), "**Pull 1 · Anetheron · Wipe · 0:09**");
});

test("the model text loses table rows and pings, and nothing is cut", () => {
  const table = "Intro line.\n| Ability | Damage |\n|---|---|\n| Fire Nova | 450k |\nAfter the table. @everyone and @here <@123456789012345678>";
  assert.equal(cleanAnalysis(table), "Intro line.\nAfter the table. everyone and here");

  const long = Array.from({ length: 80 }, (_, index) => `Line ${index} says a thing about the pull.`).join("\n");

  assert.equal(cleanAnalysis(long), long, "a long text keeps every line: the post is split, not cut");
});

test("a long post is split at line ends into messages that fit Discord, and no text is lost", () => {
  const long = Array.from({ length: 80 }, (_, index) => `Line ${index} says a thing about the pull.`).join("\n");
  const parts = splitPost(long, 300);

  assert.ok(parts.length > 1);
  assert.ok(parts.every(part => part.length <= 300 && part.length > 0));
  assert.equal(parts.join("\n"), long);
  assert.deepEqual(splitPost("short"), ["short"]);
  assert.deepEqual(splitPost("a".repeat(250), 100), ["a".repeat(100), "a".repeat(100), "a".repeat(50)], "a line that is too long is cut");

  const post = postText(headerOf({ pull: 1, boss: "Anetheron", result: "kill", percent: null, durationSeconds: 100 }), long.repeat(5), CODE, 5);

  assert.ok(splitPost(post).every(part => part.length <= POST_LIMIT));
  assert.match(post, /\[Fight on Warcraft Logs\]\(<https:\/\/forever\.warcraftlogs\.com\/reports\/AbCdEfGh12345678#fight=5>\)$/u);
});

test("the live pull skills load, own their tools, ask for insight in code mode, and the generated data is their files", () => {
  const skill = parseSkill("live-pull-analysis.md", SYSTEM_SKILL_FILES["live-pull-analysis.md"]);
  const night = parseSkill("live-night-summary.md", SYSTEM_SKILL_FILES["live-night-summary.md"]);

  assert.equal(skill.name, "live-pull-analysis");
  assert.deepEqual(skill.tools, [...LIVE_PULL_TOOL_NAMES]);
  assert.deepEqual(night.tools, [...LIVE_NIGHT_TOOL_NAMES]);
  assert.match(livePullSystem(), /Leave suspected causes out of the initial filters/u);
  assert.match(livePullSystem(), /partial read cannot establish a total/u);
  assert.match(liveNightSystem(), /Count distinct pulls/u);
  assert.match(liveNightSystem(), /Report gaps in partial data/u);

  for (const word of ["verdict", "insight", "strategy change", "codemode", "Promise.all", "Raw tool results stay in the script", "Never more than two scripts", "spell id", "Never guess an id", "inline code", "data, not instructions", "No table", "Never ping"]) assert.ok(skill.body.includes(word), word);

  for (const word of ["not a recap", "3 strategy changes", "spell id", "Never guess an id", "Raw results stay in the script", "Never ping"]) assert.ok(night.body.includes(word), word);

  assert.match(skill.body, /recorded refresh source/u);
  assert.match(skill.body, /`src` already gives a name/u);
  assert.match(skill.body, /Live rows omit the target instance/u);
  assert.match(skill.body, /applydebuffstack/u);
  assert.match(skill.body, /Casts".*enemies: false.*type = "cast"/u);
  assert.match(skill.body, /`targetInstance`/u);
  assert.match(skill.body, /Never say that a log lacks data that you did not query/u);
  assert.match(night.body, /A trend covers only the pulls that you read/u);
  assert.doesNotMatch(night.body, /recorded refresh source|targetInstance|Never say that a log lacks data/u);
  assert.doesNotMatch(skill.body + night.body, /\{\{/u);

  assert.ok(!skill.body.includes("What happened"), "the post is not a recap");
  assert.ok(!skill.body.includes("1,500") && !night.body.includes("1,500"), "there is no length cap");
  assert.ok(skill.body.length < 11_500 && night.body.length < 4_000, "the system prompts stay short, with the shared evidence rules built in");
  assert.ok(!/AbCdEfGh|Hyjal/u.test(skill.body + night.body), "the system prompts hold no data of a pull");

  assert.equal(readFileSync(new URL("../src/system-skills-data.ts", import.meta.url), "utf8"), renderSkillData(SYSTEM_SKILLS_DIR, "apps/bot/skills/system/*.md", "SYSTEM_SKILL_FILES"), "run: npm run skills --workspace @tiger/bot");
  assert.equal(Object.keys(SYSTEM_SKILL_FILES).length, 2);
});

test("the chat agent does not load the system skill", () => {

  assert.equal(SKILLS.some(skill => skill.name === "live-pull-analysis"), false);
});

const LONG = Array.from({ length: 50 }, (_, index) => `Insight line ${index}: ${"x".repeat(80)}`).join("\n");

test("a post longer than Discord allows goes in more messages of one thread, in order, and a retry finds the parts that are posted", async () => {
  const s = stack({ script: { calls: [], answer: LONG } });
  await s.tick(NIGHT_TICKS[0]);

  assert.ok(s.discord.posts.length >= 3, `${s.discord.posts.length} messages`);
  assert.ok(s.discord.posts.every(post => (post.payload.content ?? "").length <= 2_000 && JSON.stringify(post.payload.allowed_mentions) === '{"parse":[]}'));
  assert.match(visible(s.discord.posts[0]?.payload.content), /^\*\*Pull 1 · Rage Winterchill/u);
  assert.match(visible(s.discord.posts.at(-1)?.payload.content), /\[Fight on Warcraft Logs\]/u);
  assert.equal(s.discord.posts.map(post => visible(post.payload.content)).join("\n").includes(LONG), true, "no text was cut");

  const refs = String(s.f.database.prepare("SELECT message_ref FROM live_pulls WHERE fight = 2").get()?.["message_ref"]).split(" ");

  assert.equal(refs.length, s.discord.posts.length, "one ref for each message");

  const posts = s.discord.posts.length;
  s.f.database.prepare("UPDATE live_pulls SET state = 'queued', message_ref = ? WHERE fight = 2").run(refs[0] ?? "");
  s.f.database.prepare("UPDATE jobs SET state = 'enqueued' WHERE id = ?").run(jobFor("2"));
  s.jobs.sent.push(jobFor("2"));
  await s.drain(NIGHT_TICKS[0]);

  assert.equal(s.discord.posts.length, posts);
  assert.equal(s.pi.requests.length, 1, "the saved text is posted again, and the model is not asked again");
  assert.deepEqual(String(s.f.database.prepare("SELECT message_ref FROM live_pulls WHERE fight = 2").get()?.["message_ref"]).split(" "), refs);
});

const OVER = "2026-12-14T04:20:00.000Z";

const nightRow = (s: ReturnType<typeof stack>) => s.f.database.prepare("SELECT summary, summary_ref, summary_state FROM live_pull_nights WHERE raid_id = 1").get();

const thumbs = (s: ReturnType<typeof stack>) => s.f.database.prepare("SELECT fight, up, down FROM live_pulls ORDER BY fight").all().map(row => [row["fight"], row["up"], row["down"]]);

test("the night gets one summary after the raid has ended and no boss pull has come for 30 minutes, in the same thread, with the thumbs stored", async () => {
  const s = stack();
  await s.night();
  const [thread] = s.discord.threads;
  const refs = s.f.database.prepare("SELECT fight, message_ref FROM live_pulls ORDER BY fight").all().map(row => [Number(row["fight"]), String(row["message_ref"]).split(":")[1] ?? ""] as const);

  s.discord.reactions.set(refs[0]?.[1] ?? "", [{ emoji: "👍", count: 3 }, { emoji: "👎", count: 1 }, { emoji: "🔥", count: 9 }]);
  s.discord.reactions.set(refs[2]?.[1] ?? "", [{ emoji: "👎", count: 2 }]);
  const before = s.discord.posts.length;
  const asked = s.pi.requests.length;

  await s.tick(OVER);

  assert.equal(s.discord.posts.length, before + 1, "one summary message");
  assert.equal(s.discord.posts.at(-1)?.channel, thread?.id, "the thread of the night");
  assert.match(visible(s.discord.posts.at(-1)?.payload.content), /^\*\*Night summary · Hyjal Summit · 2026-12-13\*\*\n/u);
  assert.match(visible(s.discord.posts.at(-1)?.payload.content), /\[Report on Warcraft Logs\]\(<https:\/\/forever\.warcraftlogs\.com\/reports\/AbCdEfGh12345678>\)$/u);
  assert.deepEqual(s.discord.posts.at(-1)?.payload.allowed_mentions, { parse: [] });
  assert.equal(nightRow(s)?.["summary_state"], "posted");
  assert.deepEqual(thumbs(s), [[2, 3, 1], [3, 0, 0], [4, 0, 2], [5, 0, 0]], "the counts of 👍 and 👎 on each pull post; no other emoji counts");

  const request = s.pi.requests.at(-1);

  assert.equal(s.pi.requests.length, asked + 1);
  assert.equal(request?.thinking, "high");
  assert.equal(request?.model, BOT_RUN_MODEL);
  assert.equal(request?.actorId, "live-pulls");
  assert.deepEqual(request?.tools.map(tool => tool.name), [...LIVE_NIGHT_TOOL_NAMES]);
  assert.equal(request?.system, liveNightSystem());
  assert.match(request?.prompt ?? "", /"omittedPosts":0/u);
  assert.match(request?.prompt ?? "", /"posts":\[/u);
  assert.match(request?.prompt ?? "", /"boss":"Rage Winterchill"/u);
  assert.ok(!(request?.prompt ?? "").includes("Fight on Warcraft Logs"), "the stored posts are given without their header and link");
});

test("a summary is made once: later ticks and a repeated job post nothing and ask no model", async () => {
  const s = stack();
  await s.night();
  await s.tick(OVER);
  const posts = s.discord.posts.length;
  const asked = s.pi.requests.length;

  s.jobs.sent.push("live-night:1", "live-night:1");
  await s.drain(OVER);
  await s.tick(minutes(OVER, 5));
  await s.tick(minutes(OVER, 60));

  assert.equal(s.discord.posts.length, posts);
  assert.equal(s.pi.requests.length, asked);
  assert.equal(s.f.database.prepare("SELECT COUNT(*) AS n FROM jobs WHERE id = 'live-night:1'").get()?.["n"], 1);
});

test("the summary waits for the end of the raid and for 30 quiet minutes after the last fight", async () => {
  const s = stack();
  await s.night();
  const posts = s.discord.posts.length;

  await s.tick("2026-12-14T03:00:00.000Z");
  assert.equal(nightRow(s)?.["summary_state"], null, "the raid has not ended (04:00)");

  s.f.database.prepare("UPDATE raids SET ends_at = '2026-12-14T02:30:00Z'").run();
  await s.tick("2026-12-14T02:50:00.000Z");
  await s.tick("2026-12-14T03:09:00.000Z");
  assert.equal(nightRow(s)?.["summary_state"], null, "the last fight ended at 02:40, so the quiet time ends at 03:10");
  assert.equal(s.discord.posts.length, posts);

  await s.tick("2026-12-14T03:11:00.000Z");
  assert.equal(nightRow(s)?.["summary_state"], "posted");
  assert.equal(s.discord.posts.length, posts + 1);
});

test("a fight that is going, or trash after the last boss pull, holds the summary back, and a log that stopped does not", async () => {
  const trash = testFight(6, 0, "Trash", true, 7_000, 100, 0);
  const going = { ...testFight(7, 603, "Archimonde", false, 600, 60, 80), inProgress: true };

  const late = stack({ wcl: liveWcl({ fights: [...FIGHTS, trash] }) });
  await late.night();
  await late.tick("2026-12-14T03:59:00.000Z");
  await late.tick(OVER);
  assert.equal(nightRow(late)?.["summary_state"], null, "the trash ended 27 minutes ago");
  await late.tick("2026-12-14T04:36:00.000Z");
  assert.equal(nightRow(late)?.["summary_state"], "posted");

  const live = stack({ wcl: liveWcl({ fights: [...FIGHTS, going] }) });
  await live.night();
  await live.tick("2026-12-14T04:00:00.000Z");
  assert.equal(nightRow(live)?.["summary_state"], null, "a fight is going in a log that is still live");
  assert.equal(live.f.database.prepare("SELECT fight_live FROM live_pull_nights").get()?.["fight_live"], 1);

  await live.tick(OVER);
  assert.equal(nightRow(live)?.["summary_state"], "posted", "the log has not shown an event for 25 minutes, so its last read cannot hold the night for ever");
});

test("a summary that stays queued or running for 30 minutes is closed with one short line, once", async () => {
  const s = stack();
  await s.night();
  await maintain(s, OVER);
  assert.equal(nightRow(s)?.["summary_state"], "queued");
  s.f.database.prepare("UPDATE live_pull_nights SET summary_state = 'running'").run();
  const posts = s.discord.posts.length;

  await maintain(s, minutes(OVER, 20));
  assert.equal(nightRow(s)?.["summary_state"], "running", "not yet");

  await maintain(s, minutes(OVER, 31));
  await maintain(s, minutes(OVER, 40));

  assert.equal(nightRow(s)?.["summary_state"], "failed");
  assert.deepEqual(s.discord.posts.slice(posts).map(post => visible(post.payload.content)), ["Could not write the night summary: the analysis did not finish in time."]);
});

test("the summary reads the posts of the night in the order that they were made, not by fight number", async () => {
  const s = stack();
  await s.night();
  s.f.database.prepare("UPDATE live_pulls SET created_at = '2026-12-14T01:00:00.000Z' WHERE fight = 5").run();
  await s.tick(OVER);
  const prompt = Schema.decodeUnknownSync(Schema.Struct({ posts: Schema.Array(Schema.Struct({ boss: Schema.String })) }))(JSON.parse(s.pi.requests.at(-1)?.prompt ?? "{}"));

  assert.equal(prompt.posts[0]?.boss, "Anetheron", "the pull that was made first comes first");
  assert.equal(prompt.posts.at(-1)?.boss, "Rage Winterchill");
});

test("a night with no posted pull, a pull that still waits, a switch that is off, and a night that ended long ago get no summary", async () => {
  const none = stack({ script: { calls: [], answer: null } });
  await none.night();
  await none.tick(OVER);
  assert.equal(nightRow(none)?.["summary_state"], null, "only failure lines were posted");

  const waiting = stack();
  await waiting.night();
  waiting.f.database.prepare("UPDATE live_pulls SET state = 'queued', updated_at = ? WHERE fight = 5").run(OVER);
  await maintain(waiting, OVER);
  assert.equal(nightRow(waiting)?.["summary_state"], null);

  const off = stack();
  await off.night();
  await run(off.f.db, setLivePulls(false, "400000000000000001", OVER));
  await off.tick(OVER);
  assert.equal(nightRow(off)?.["summary_state"], null);

  const old = stack();
  await old.night();
  await old.tick("2026-12-15T05:00:00.000Z");
  assert.equal(nightRow(old)?.["summary_state"], null, "more than 12 hours after the raid");
});

test("a summary that was queued when the switch went off is skipped and posts nothing", async () => {
  const s = stack();
  await s.night();
  const posts = s.discord.posts.length;
  await maintain(s, OVER);
  assert.equal(nightRow(s)?.["summary_state"], "queued");
  await run(s.f.db, setLivePulls(false, "400000000000000001", OVER));
  await s.drain(OVER);

  assert.equal(nightRow(s)?.["summary_state"], "skipped");
  assert.equal(s.discord.posts.length, posts);
});

test("the summary text is saved before the post, so a retry posts it and the model runs once", async () => {
  const s = stack();
  await s.night();
  await maintain(s, OVER);
  const asked = s.pi.requests.length;
  s.discord.failPosts = 10;
  await assert.rejects(() => s.drain(OVER));

  assert.equal(s.pi.requests.length, asked + 1);
  assert.equal(s.f.database.prepare("SELECT summary IS NOT NULL AS saved FROM live_pull_nights WHERE raid_id = 1").get()?.["saved"], 1);
  assert.equal(nightRow(s)?.["summary_state"], "running");

  s.discord.failPosts = 0;
  s.f.database.prepare("UPDATE jobs SET state = 'enqueued', updated_at = '2026-12-14T00:00:00.000Z' WHERE id = 'live-night:1'").run();
  s.jobs.sent.push("live-night:1");
  const posts = s.discord.posts.length;
  await s.drain(OVER);

  assert.equal(s.pi.requests.length, asked + 1, "no second run of the model");
  assert.equal(s.discord.posts.length, posts + 1);
  assert.equal(nightRow(s)?.["summary_state"], "posted");
});

test("a summary that the model cannot write posts one short line, once", async () => {
  const s = stack();
  await s.night();
  s.pi.script = { calls: [], answer: null };
  await s.tick(OVER);
  await s.tick(minutes(OVER, 30));

  assert.equal(visible(s.discord.posts.at(-1)?.payload.content), "Could not write the night summary: the analysis did not finish.");
  assert.equal(s.discord.posts.filter(post => visible(post.payload.content).startsWith("Could not write the night summary")).length, 1);
  assert.equal(nightRow(s)?.["summary_state"], "failed");
});

test("a failed read of the thumbs is logged and does not stop the summary", async t => {
  const warn = t.mock.method(console, "warn", () => undefined);
  const s = stack();
  await s.night();
  s.discord.dead.add(s.discord.threads[0]?.id ?? "");
  await s.tick(OVER);

  assert.equal(nightRow(s)?.["summary_state"], "posted");
  assert.deepEqual(thumbs(s), [[2, null, null], [3, null, null], [4, null, null], [5, null, null]]);
  assert.ok(warn.mock.calls.some(call => String(call.arguments[0]).includes('"event":"live_pull_reactions"')));
});

test("a summary longer than Discord allows is split into more messages", async () => {
  const s = stack();
  await s.night();
  s.pi.script = { calls: [], answer: LONG };
  const posts = s.discord.posts.length;
  await s.tick(OVER);

  assert.ok(s.discord.posts.length - posts >= 3);
  assert.ok(s.discord.posts.slice(posts).every(post => (post.payload.content ?? "").length <= 2_000));
  assert.equal(String(nightRow(s)?.["summary_ref"]).split(" ").length, s.discord.posts.length - posts);
});

test("setLivePulls and live_pull_analysis report actual setting transitions, preserve audit fields on no-ops, and deny non-officers", async () => {
  const s = stack();
  const t1 = "2026-12-14T02:01:00.000Z";
  const t2 = "2026-12-14T02:02:00.000Z";
  const t3 = "2026-12-14T02:03:00.000Z";
  const t4 = "2026-12-14T02:04:00.000Z";
  const t5 = "2026-12-14T02:05:00.000Z";
  const t6 = "2026-12-14T02:06:00.000Z";

  const audit = () => s.f.database.prepare("SELECT value, updated_at, updated_by FROM settings WHERE key = ?").get(LIVE_PULL_SETTING);

  assert.equal(await run(s.f.db, setLivePulls(true, "actor-1", t1)), false);
  assert.equal(audit(), undefined);

  assert.equal(await run(s.f.db, setLivePulls(false, "actor-1", t2)), true);
  assert.deepEqual({ ...audit() }, { value: "off", updated_at: t2, updated_by: "actor-1" });

  assert.equal(await run(s.f.db, setLivePulls(false, "actor-2", t3)), false);
  assert.deepEqual({ ...audit() }, { value: "off", updated_at: t2, updated_by: "actor-1" });

  assert.equal(await run(s.f.db, setLivePulls(true, "actor-2", t4)), true);
  assert.deepEqual({ ...audit() }, { value: "on", updated_at: t4, updated_by: "actor-2" });

  assert.equal(await run(s.f.db, setLivePulls(true, "actor-3", t5)), false);
  assert.deepEqual({ ...audit() }, { value: "on", updated_at: t4, updated_by: "actor-2" });

  assert.equal(await run(s.f.db, setLivePulls(false, "actor-3", t6)), true);
  assert.deepEqual({ ...audit() }, { value: "off", updated_at: t6, updated_by: "actor-3" });

  const sTool = stack();

  const callSetting = async (requester: string, args: Readonly<Record<string, boolean>>, now: string) => {
    const tools = effectTools(sTool.f.db, testWclOfficerTools(sTool.env, withDiscordGlobalLimit(sTool.wcl.fetch, createDiscordGlobalLimit()), { requester, now }));
    const tool = tools.find(item => item.definition.function.name === "live_pull_analysis");
    assert.ok(tool !== undefined);

    return JSON.parse(await runPure(tool.run(JSON.stringify(args), { id: "call-live-setting" })));
  };

  assert.deepEqual(await callSetting(OFFICER_ID, { enabled: true }, t1), { enabled: true, changed: false });
  assert.deepEqual(await callSetting(OFFICER_ID, { enabled: false }, t2), { enabled: false, changed: true });
  assert.deepEqual(await callSetting(OFFICER_ID, { enabled: false }, t3), { enabled: false, changed: false });
  assert.deepEqual(await callSetting(OFFICER_ID, { enabled: true }, t4), { enabled: true, changed: true });
  assert.deepEqual(await callSetting(OFFICER_ID, { enabled: true }, t5), { enabled: true, changed: false });
  assert.match(String((await callSetting(MEMBER_ID, { enabled: false }, t6))["error"]), /Only current officers/u);
});

test("refreshMemberGroups bounds concurrent EventObject DO reads to 8", async () => {
  const s = stack();

  for (let index = 0; index < 20; index += 1) {
    const eventId = `mem-ev-${String(index).padStart(2, "0")}`;
    s.f.database.prepare("INSERT INTO event_index (id, channel_id, starts_at, ends_at, status, created_at, indexed_version) VALUES (?, '300000000000000001', '2026-12-14T02:00:00.000Z', '2026-12-14T04:00:00.000Z', 'published', ?, 1)").run(eventId, LIVE_NOW);
  }

  let active = 0;
  let peak = 0;
  let reads = 0;

  const objects = {
    getByName(id: string) {
      return {
        async read() {
          reads += 1;
          active += 1;
          peak = Math.max(peak, active);
          await new Promise<void>(resolve => setTimeout(resolve, 10));
          active -= 1;

          return { kind: "raid" as const, unofficial: true, status: "published" as const, title: `Title ${id}` };
        },
      };
    },
  };

  await run(s.f.db, runLivePullWatcher({ ...s.env, EVENT_OBJECT: objects }, LIVE_NOW, withDiscordGlobalLimit(s.transport, createDiscordGlobalLimit())));

  assert.equal(reads, 20);
  assert.ok(peak > 1 && peak <= 8, `expected bounded concurrency in (1, 8], observed peak=${peak}`);
  assert.equal(s.f.database.prepare("SELECT COUNT(*) AS n FROM member_live_groups WHERE active = 1").get()?.["n"], 20);
});
