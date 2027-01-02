import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { signRunToken } from "@tiger/core/run-token";
import { createDiscordGlobalLimit, discordFetchWithRetry, withDiscordGlobalLimit, type DiscordFetch } from "@tiger/core/discord";
import { BOT_ID, GUILD_ID, fixtureId } from "../corpus/world.ts";
import { prepareAgentTool } from "../src/agent-tools-api.ts";
import { toolAccess } from "../src/agent-tool-registry.ts";
import type { MemberRoleSettings } from "../src/member-roles.ts";
import { CLASS_IDS, RAID_IDS } from "./member-role-fixtures.ts";
import { processDiscordAdminJob, queueApply } from "../src/discord-admin.ts";
import { JobsStore } from "../src/stores/jobs-store.ts";
import { runReadCache, writeCheckReads } from "../src/agent-run-reads.ts";
import { quietStack } from "./quiet-stack.ts";
import { RUN_TOKEN_SECRET, Stack } from "./agent-live/stack.ts";
import { fakeClock } from "./fake-clock.ts";
import { run, withTestStores, runPrepared, runPure, runWithStores } from "./run-effect.ts";
import * as Effect from "effect/Effect";
import type { EntryRun } from "../src/stores/d1.ts";
import type { AgentRunQuotaStore } from "../src/stores/agent-run-quota-store.ts";

const fetched = (client: DiscordFetch, url: string, init: RequestInit = {}) =>
  runPure(discordFetchWithRetry(client, url, init, { retryRateLimits: false }));

const fetchedIn = (stores: EntryRun<AgentRunQuotaStore>, client: DiscordFetch<AgentRunQuotaStore>, url: string, init: RequestInit = {}) =>
  runWithStores(stores, discordFetchWithRetry(client, url, init, { retryRateLimits: false }).pipe(Effect.orDie));

const OFFICER = fixtureId("member.m02");

const GENERAL = fixtureId("channel.general");

const resultSchema = looseStruct({ ok: Schema.optional(Schema.Boolean), rateLimited: Schema.optional(Schema.Boolean), error: Schema.optional(Schema.String) });

async function fixture(existing?: Stack, roleSettings: Pick<MemberRoleSettings, "DISCORD_CLASS_ROLE_IDS" | "DISCORD_RAID_ROLE_IDS"> = {}) {
  const stack = existing ?? quietStack(91);
  const dm = stack.sim.openDm(OFFICER);
  const id = stack.sim.say(dm, OFFICER, "test");
  await stack.hook(id, dm, OFFICER, "test", null, true);
  stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'review', lease_until = ? WHERE run_id = ?").run(new Date(Date.now() + 120_000).toISOString(), id);
  const token = await signRunToken(RUN_TOKEN_SECRET, { v: 1, requester: OFFICER, guild: GUILD_ID, channel: dm, dm: true, run: id, exp: Math.floor(Date.now() / 1000) + 3600 });

  const callScoped = async (name: string, args: Schema.Json, transport: DiscordFetch, callId: string = crypto.randomUUID()) => {
    const response = await runPrepared(stack.env, prepareAgentTool(new Request(`https://tools.test/agent-tools/${toolAccess(name)?.access ?? "write"}/${name}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ callId, arguments: JSON.stringify(args) }) }), { ...stack.env, ...roleSettings }, transport, new Date().toISOString()));
    const body = Schema.decodeUnknownSync(Schema.Struct({ text: Schema.String }))(await response.json());

    return Schema.decodeUnknownSync(resultSchema)(JSON.parse(body.text));
  };

  const call = (name: string, args: Schema.Json, transport = stack.transport, callId: string = crypto.randomUUID()) =>
    callScoped(name, args, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), callId);

  return { stack, id, call, callScoped };
}

function addScouts(stack: Stack, id: string) {
  const role = { id, name: "Scouts", position: 2, managed: false, permissions: "0", color: 0, hoist: false, mentionable: false };
  stack.sim.roles.push(role);

  return role;
}

async function waitingFixture(t: TestContext) {
  const f = await fixture();
  const clock = fakeClock(t);

  return {
    ...f,
    clock,
    limitFirstWrite(method: "PUT" | "DELETE", path: string, change: () => void) {
      const observed = { attempts: 0, changed: false };

      const transport: typeof fetch = async (input, init) => {
        if (init?.method === method && String(input).endsWith(path) && ++observed.attempts === 1) {
          const timer = setTimeout(() => {
            change();
            observed.changed = true;
          }, 100);

          t.after(() => clearTimeout(timer));

          return Response.json({ retry_after: 1 }, { status: 429 });
        }

        return f.stack.transport(input, init);
      };

      return { observed, transport };
    },
    call: (...args: Parameters<typeof f.call>) => clock.run(() => f.call(...args)),
    callScoped: (...args: Parameters<typeof f.callScoped>) => clock.run(() => f.callScoped(...args)),
  };
}

test("a short limit during a pin is waited out", async t => {
  const f = await waitingFixture(t);
  t.after(() => f.stack.close());
  const message = f.stack.sim.say(GENERAL, BOT_ID, "Pin this message.");
  let until = 0;
  let attempts = 0;

  const transport: typeof fetch = async (input, init) => {
    if (init?.method === "PUT" && String(input).endsWith(`/messages/pins/${message}`)) {
      attempts += 1;

      if (until === 0) until = Date.now() + 16_000;

      if (Date.now() < until) return Response.json({ retry_after: 16, global: false }, { status: 429, headers: { "retry-after": "16" } });
    }

    return f.stack.transport(input, init);
  };

  const result = await f.call("pin_message", { channelId: GENERAL, messageId: message }, transport);

  assert.equal(result.ok, true, JSON.stringify({ result, attempts }));
  assert.equal(attempts, 2, "one retry after the stated wait");
  assert.equal(f.stack.sim.messages.find(entry => entry.id === message)?.pinned, true);
});

test("a long limit during a write is a rateLimited result", async t => {
  const f = await fixture();
  t.after(() => f.stack.close());
  const message = f.stack.sim.say(GENERAL, BOT_ID, "Pin this message.");

  const transport: typeof fetch = async (input, init) => init?.method === "PUT" && String(input).endsWith(`/messages/pins/${message}`)
    ? Response.json({ retry_after: 90, global: false }, { status: 429, headers: { "retry-after": "90" } })
    : f.stack.transport(input, init);

  const result = await f.call("pin_message", { channelId: GENERAL, messageId: message }, transport);

  assert.equal(result.rateLimited, true, JSON.stringify(result));
  assert.equal(result["retryAfterSeconds"], 90);
  assert.equal(f.stack.sim.messages.find(entry => entry.id === message)?.pinned, false);
});

for (const seconds of [1, 48, 90]) {
  test(`a ${seconds}-second limit after one overwrite resumes without a second completed write`, async t => {
    const f = await waitingFixture(t);
    t.after(() => f.stack.close());
    const music = fixtureId("channel.music");
    const args = { channelIds: [GENERAL, music], roleIds: [GUILD_ID], level: "see" };
    const callId = "partial-overwrites";
    let attempts = 0;
    let limitedAt = 0;

    const transport: typeof fetch = async (input, init) => {
      if (init?.method === "PUT" && String(input).includes(`/channels/${music}/permissions/`)) {
        attempts += 1;

        if (attempts === 1) {
          limitedAt = Date.now();

          return Response.json({ retry_after: seconds }, { status: 429 });
        }

        if (seconds !== 90) assert.ok(Date.now() - limitedAt >= seconds * 1_000, "wait for Retry-After before the next send");
      }

      return f.stack.transport(input, init);
    };

    const first = await f.call("channel_access", args, transport, callId);

    if (seconds === 90) {
      assert.equal(first.rateLimited, true);
      assert.equal(first["retryAfterSeconds"], 90);
      assert.equal(f.stack.database.prepare("SELECT result FROM agent_admin_calls WHERE request_id = ? AND call_id = ?").get(f.id, callId)?.["result"], null);
      assert.equal(f.stack.sim.guildWrites().length, 1, "the first overwrite is already applied");
      assert.equal((await f.call("channel_access", args, transport, callId)).ok, true);
    } else assert.equal(first.ok, true);

    const done = await f.call("channel_access", args, transport, callId);
    assert.equal(done.ok, true);
    assert.equal(attempts, 2);
    assert.equal(f.stack.sim.guildWrites().filter(write => write.path === `/channels/${GENERAL}/permissions/${GUILD_ID}`).length, 1);
    assert.equal(f.stack.sim.guildWrites().filter(write => write.path === `/channels/${music}/permissions/${GUILD_ID}`).length, 1);
  });
}

for (const { limits, applied } of [{ limits: [25, 30], applied: true }, { limits: [48, 48], applied: false }]) {
  test(`limits of ${limits.join(" and ")} seconds in one change ${applied ? "are waited out" : "go back to the model after the time of the action"}`, async t => {
    const f = await waitingFixture(t);
    t.after(() => f.stack.close());
    const pending = [...limits];

    const transport: typeof fetch = async (input, init) => {
      const seconds = init?.method === "PUT" && String(input).includes(`/channels/${GENERAL}/permissions/`) ? pending.shift() : undefined;

      return seconds === undefined ? f.stack.transport(input, init) : Response.json({ retry_after: seconds }, { status: 429 });
    };

    const started = Date.now();
    const result = await f.call("channel_access", { channelIds: [GENERAL], roleIds: [GUILD_ID], level: "see" }, transport);

    assert.equal(applied ? result.ok : result.rateLimited, true, JSON.stringify(result));
    assert.ok(Date.now() - started < 120_000, "the action answers inside the time limit of a tool call");
    assert.equal(f.stack.sim.guildWrites().length, applied ? 1 : 0);
  });
}

for (const limitedAt of ["officer check", "write"] as const) test(`an undo waits out a long limit at its ${limitedAt} and restores the old values once`, async t => {
  const f = await waitingFixture(t);
  t.after(() => f.stack.close());
  const overwrites = () => f.stack.sim.channels.find(channel => channel.id === GENERAL)?.permission_overwrites;
  const before = structuredClone(overwrites());
  assert.equal((await f.call("channel_access", { channelIds: [GENERAL], roleIds: [GUILD_ID], level: "see" })).ok, true);
  assert.notDeepEqual(overwrites(), before);
  const next = await fixture(f.stack);
  const writes = f.stack.sim.guildWrites().length;
  let limited = false;

  const transport: typeof fetch = async (input, init) => {
    const here = limitedAt === "write"
      ? (init?.method === "PUT" || init?.method === "DELETE") && String(input).includes(`/channels/${GENERAL}/permissions/`)
      : String(input).endsWith(`/members/${OFFICER}`);

    if (!limited && here) {
      limited = true;

      return Response.json({ retry_after: 48 }, { status: 429 });
    }

    return f.stack.transport(input, init);
  };

  const result = await f.clock.run(() => next.call("undo", { changeId: f.id }, transport));

  assert.equal(limited, true);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(overwrites(), before);
  assert.equal(f.stack.sim.guildWrites().length - writes, 1);
});

test("an officer who leaves the rank while the preparation waits out a limit saves no steps", async t => {
  const f = await waitingFixture(t);
  t.after(() => f.stack.close());
  const message = f.stack.sim.say(GENERAL, BOT_ID, "Pin this message.");
  let limited = false;

  const transport: typeof fetch = async (input, init) => {
    if (!limited && String(input).endsWith(`/channels/${GENERAL}/messages/${message}`)) {
      limited = true;
      f.stack.database.prepare("UPDATE members SET rank = 'raider' WHERE id = ?").run(OFFICER);

      return Response.json({ retry_after: 48 }, { status: 429 });
    }

    return f.stack.transport(input, init);
  };

  const result = await f.call("pin_message", { channelId: GENERAL, messageId: message }, transport);

  assert.equal(limited, true);
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /current officer/u);
  assert.equal(f.stack.database.prepare("SELECT COUNT(*) AS calls FROM agent_admin_calls WHERE request_id = ?").get(f.id)?.["calls"], 0);
  assert.equal(f.stack.sim.guildWrites().length, 0);
});

test("an undo that waited out a limit does not start a new full wait for the lock", async t => {
  const f = await waitingFixture(t);
  t.after(() => f.stack.close());
  assert.equal((await f.call("channel_access", { channelIds: [GENERAL], roleIds: [GUILD_ID], level: "see" })).ok, true);
  const next = await fixture(f.stack);
  const started = Date.now();
  f.stack.database.prepare("UPDATE discord_admin_lock SET token = 'holder', lease_until = ? WHERE id = 1").run(started + 600_000);
  let limited = false;

  const transport: typeof fetch = async (input, init) => {
    if (!limited && String(input).endsWith(`/members/${OFFICER}`)) {
      limited = true;

      return Response.json({ retry_after: 48 }, { status: 429 });
    }

    return f.stack.transport(input, init);
  };

  const result = await f.clock.run(() => next.call("undo", { changeId: f.id }, transport));

  assert.equal(limited, true);
  assert.match(result.error ?? "", /Another Discord change is running/u);
  assert.ok(Date.now() - started < 80_000, `the undo answered after ${Date.now() - started} ms`);
});

test("a change that starts while another change waits out a long limit runs after it", async t => {
  const f = await waitingFixture(t);
  t.after(() => f.stack.close());
  const music = fixtureId("channel.music");
  let limited = false;

  const transport: typeof fetch = async (input, init) => {
    if (!limited && init?.method === "PUT" && String(input).includes(`/channels/${GENERAL}/permissions/`)) {
      limited = true;

      return Response.json({ retry_after: 48 }, { status: 429 });
    }

    return f.stack.transport(input, init);
  };

  const results = await Promise.all([GENERAL, music].map(channel => f.call("channel_access", { channelIds: [channel], roleIds: [GUILD_ID], level: "see" }, transport)));

  assert.deepEqual(results.map(result => result.ok), [true, true], JSON.stringify(results));
});

test("a long verification limit recovers a completed create without a second post", async t => {
  const f = await fixture();
  t.after(() => f.stack.close());
  const args = { name: "recover-create", type: "text" };
  let created = false;

  const transport: typeof fetch = async (input, init) => {
    if (created && init?.method === "GET" && String(input).endsWith(`/guilds/${GUILD_ID}/channels`)) return Response.json({ retry_after: 90 }, { status: 429 });
    const response = await f.stack.transport(input, init);

    if (init?.method === "POST" && String(input).endsWith(`/guilds/${GUILD_ID}/channels`)) created = true;

    return response;
  };

  const first = await f.call("channel_create", args, transport, "verify-create");
  assert.equal(first.rateLimited, true);
  assert.equal(first["retryAfterSeconds"], 90);
  const writes = () => f.stack.sim.guildWrites().filter(write => write.method === "POST");
  assert.equal(writes().length, 1);
  assert.equal(f.stack.database.prepare("SELECT state FROM discord_admin_steps WHERE message_id = ? AND step = 0").get(f.id)?.["state"], "done");

  const officer = f.stack.sim.members.find(member => member.id === OFFICER);
  assert.ok(officer);
  const roles = officer.roles;
  officer.roles = [];
  const refused = await f.call("channel_create", args, f.stack.transport, "verify-create");
  assert.equal(refused.ok, false);
  assert.match(String(refused["note"]), /Some can already be applied/u);
  assert.equal(writes().length, 1);
  officer.roles = roles;

  const second = await f.call("channel_create", args, f.stack.transport, "verify-create");
  assert.equal(second.ok, true);
  assert.deepEqual(await f.call("channel_create", args, f.stack.transport, "verify-create"), second);
  assert.equal(writes().length, 1);
});

test("a limit that repeats for the whole time of the action returns and leaves its call open", async t => {
  const f = await waitingFixture(t);
  t.after(() => f.stack.close());
  const message = f.stack.sim.say(GENERAL, BOT_ID, "Pin this message.");
  const args = { channelId: GENERAL, messageId: message };
  let attempts = 0;

  const transport: typeof fetch = async (input, init) => {
    if (init?.method === "PUT" && String(input).endsWith(`/messages/pins/${message}`)) {
      attempts += 1;

      return Response.json({ retry_after: 16 }, { status: 429 });
    }

    return f.stack.transport(input, init);
  };

  const first = await f.call("pin_message", args, transport, "repeated-limit");
  assert.equal(first.rateLimited, true);
  assert.equal(attempts, 4, "one attempt after each wait that fits, and no repeat of the whole tool");
  assert.equal((await f.call("pin_message", args, f.stack.transport, "repeated-limit")).ok, true);
  assert.equal(f.stack.sim.writes.filter(write => write.path.includes("/messages/pins/")).length, 1);
  assert.equal(f.stack.sim.messages.find(entry => entry.id === message)?.pinned, true);
});

test("Pin Messages alone permits a pin", async t => {
  const f = await fixture();
  t.after(() => f.stack.close());
  const channel = f.stack.sim.channels.find(entry => entry.id === GENERAL);
  assert.ok(channel);
  channel.permission_overwrites.push({ id: OFFICER, type: 1, allow: String(1n << 51n), deny: String(1n << 13n) });
  const message = f.stack.sim.say(GENERAL, BOT_ID, "Pin this message.");

  assert.equal((await f.call("pin_message", { channelId: GENERAL, messageId: message })).ok, true);
});

test("Pin Messages without Read Message History cannot pin", async t => {
  const f = await fixture();
  t.after(() => f.stack.close());
  const channel = f.stack.sim.channels.find(entry => entry.id === GENERAL);
  assert.ok(channel);
  channel.permission_overwrites.push({ id: OFFICER, type: 1, allow: String(1n << 51n), deny: String(1n << 16n) });
  const message = f.stack.sim.say(GENERAL, BOT_ID, "Pin this message.");
  const result = await f.call("pin_message", { channelId: GENERAL, messageId: message });

  assert.equal(result.ok, false);
  assert.equal(f.stack.sim.calls.some(entry => entry.path === `/channels/${GENERAL}/messages/${message}`), false);
});

test("a DM cannot be used as a pin target", async t => {
  const f = await fixture();
  t.after(() => f.stack.close());
  const dm = f.stack.sim.openDm(OFFICER);
  const message = f.stack.sim.say(dm, OFFICER, "Pin this message.");

  assert.equal((await f.call("pin_message", { channelId: dm, messageId: message })).ok, false);
  assert.equal(f.stack.sim.messages.find(entry => entry.id === message)?.pinned, false);
});

test("a failed write removes a cached answer because Discord may have accepted it", async t => {
  const f = await fixture();
  t.after(() => f.stack.close());
  let state = "before";

  const transport: typeof fetch = async (_input, init) => {
    if (init?.method === "POST") {
      state = "after";
      throw new TypeError("connection closed after acceptance");
    }

    return Response.json({ state });
  };

  const url = `https://discord.com/api/v10/guilds/${GUILD_ID}/channels`;

  await withTestStores(f.stack.env.DB, async stores => {
    const client = runReadCache(f.id, GUILD_ID, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { maxAgeMs: 30_000, now: Date.now });

    assert.equal(await (await fetchedIn(stores, client, url)).text(), '{"state":"before"}');
    await assert.rejects(fetchedIn(stores, client, url, { method: "POST" }));
    assert.equal(await (await fetchedIn(stores, client, url)).text(), '{"state":"after"}');
  });
});

test("a channel renamed after a read must not be deleted with the old name", async t => {
  const f = await fixture();
  t.after(() => f.stack.close());
  const channelId = fixtureId("channel.music");
  await f.call("list_channels", {});
  const channel = f.stack.sim.channels.find(entry => entry.id === channelId);
  assert.ok(channel);
  channel.name = "karaoke";

  const result = await f.call("channel_delete", { channelId, expectedName: "music" });

  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(f.stack.sim.channels.some(entry => entry.id === channelId && entry.name === "karaoke"), true);
});

test("a role renamed after a read must not be deleted with the old name", async t => {
  const f = await fixture();
  t.after(() => f.stack.close());
  const roleId = "700000000000009901";
  const role = addScouts(f.stack, roleId);
  await f.call("list_roles", {});
  role.name = "Raid Helpers";

  const result = await f.call("role_delete", { roleId, expectedName: "Scouts" });

  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(f.stack.sim.roles.some(entry => entry.id === roleId && entry.name === "Raid Helpers"), true);
});

test("a role that gains Administrator after a read must not be given", async t => {
  const f = await fixture();
  t.after(() => f.stack.close());
  const roleId = "700000000000009902";
  const memberId = fixtureId("member.m07");
  const role = addScouts(f.stack, roleId);
  await f.call("list_roles", {});
  role.permissions = "8";

  const result = await f.call("member_roles", { roleId, memberId, mode: "give" });

  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(f.stack.sim.members.find(entry => entry.id === memberId)?.roles.includes(roleId), false);
});

test("a role moved above the bot after a read must not be given", async t => {
  const f = await fixture();
  t.after(() => f.stack.close());
  const roleId = "700000000000009907";
  const memberId = fixtureId("member.m07");
  const role = addScouts(f.stack, roleId);
  await f.call("list_roles", {});
  role.position = 1_000;

  const result = await f.call("member_roles", { roleId, memberId, mode: "give" });
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /above.*bot/u);
  assert.equal(f.stack.sim.members.find(entry => entry.id === memberId)?.roles.includes(roleId), false);
});

test("the next overwrite checks officer status again after the first write", async t => {
  const f = await fixture();
  t.after(() => f.stack.close());
  const music = fixtureId("channel.music");

  const transport: typeof fetch = async (input, init) => {
    const response = await f.stack.transport(input, init);

    if (init?.method === "PUT" && String(input).includes(`/channels/${GENERAL}/permissions/`)) {
      const officer = f.stack.sim.members.find(member => member.id === OFFICER);
      assert.ok(officer);
      officer.roles = [];
    }

    return response;
  };

  const result = await f.call("channel_access", { channelIds: [GENERAL, music], roleIds: [GUILD_ID], level: "see" }, transport);
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /Only a current officer or the GM/u);
  assert.equal(f.stack.sim.guildWrites().length, 1);
  assert.equal(f.stack.sim.guildWrites()[0]?.path, `/channels/${GENERAL}/permissions/${GUILD_ID}`);
});

for (const kind of ["channel", "role"] as const) {
  test(`a limited ${kind} deletion keeps expectedName for a later retry`, async t => {
    const f = await fixture();
    t.after(() => f.stack.close());
    const role = { id: "700000000000009908", name: "Scouts", position: 2, managed: false, permissions: "0", color: 0, hoist: false, mentionable: false };

    const target = kind === "channel"
      ? f.stack.sim.channels.find(channel => channel.id === fixtureId("channel.music"))
      : role;

    assert.ok(target);

    if (kind === "role") f.stack.sim.roles.push(role);

    const args = kind === "channel" ? { channelId: target.id, expectedName: target.name } : { roleId: target.id, expectedName: target.name };
    const path = kind === "channel" ? `/channels/${target.id}` : `/guilds/${GUILD_ID}/roles/${target.id}`;

    const transport: typeof fetch = async (input, init) => init?.method === "DELETE" && String(input).endsWith(path)
      ? Response.json({ retry_after: 90 }, { status: 429 })
      : f.stack.transport(input, init);

    assert.equal((await f.call(`${kind}_delete`, args, transport, "limited-delete")).rateLimited, true);
    const current = kind === "channel" ? f.stack.sim.channels.find(channel => channel.id === target.id) : f.stack.sim.roles.find(role => role.id === target.id);
    assert.ok(current);
    current.name = "New name";

    const result = await f.call(`${kind}_delete`, args, f.stack.transport, "limited-delete");
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /changed after you read/u);
    assert.equal(f.stack.sim.guildWrites().some(write => write.method === "DELETE"), false);
    assert.equal((kind === "channel" ? f.stack.sim.channels : f.stack.sim.roles).some(item => item.id === target.id && item.name === "New name"), true);
  });
}

test("a failed write or read clears shared live authorization", async () => {
  let state = "officer";
  let reads = 0;

  const client = writeCheckReads(withDiscordGlobalLimit(async (input, init) => {
    if (init?.method === "POST") {
      state = "member";
      throw new TypeError("response lost after write");
    }

    if (String(input).endsWith("/limited")) return new Response(null, { status: 429 });
    reads += 1;

    return Response.json({ state });
  }, createDiscordGlobalLimit()));

  const url = "https://discord.test/member";
  const read = async () => (await fetched(client, url, { cache: "no-store" })).text();
  assert.equal(await read(), '{"state":"officer"}');
  assert.equal(await read(), '{"state":"officer"}');
  assert.equal(reads, 1);
  await assert.rejects(fetched(client, url, { method: "POST" }));
  assert.equal(await read(), '{"state":"member"}');
  await fetched(client, "https://discord.test/limited", { cache: "no-store" });
  state = "revoked";
  assert.equal(await read(), '{"state":"revoked"}');
  assert.equal(reads, 3);
});

test("a live check in flight across a write cannot fill the next write's answers", async () => {
  let state = "officer";
  let reads = 0;
  let markStarted = () => {};

  let release = () => {};

  const started = new Promise<void>(resolve => { markStarted = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });

  const client = writeCheckReads(withDiscordGlobalLimit(async (_input, init) => {
    if (init?.method === "POST") {
      state = "member";

      return new Response(null, { status: 204 });
    }

    const before = state;
    reads += 1;

    if (reads === 1) {
      markStarted();
      await resume;
    }

    return Response.json({ state: before });
  }, createDiscordGlobalLimit()));

  const url = "https://discord.test/member";
  const earlier = fetched(client, url, { cache: "no-store" });
  await started;
  await fetched(client, url, { method: "POST" });
  release();
  assert.equal(await (await earlier).text(), '{"state":"officer"}');
  assert.equal(await (await fetched(client, url, { cache: "no-store" })).text(), '{"state":"member"}');
  assert.equal(reads, 2);
});

test("a thread absent from the guild channel list is refused before a message read", async t => {
  const f = await fixture();
  t.after(() => f.stack.close());
  const threadId = "700000000000009903";
  f.stack.sim.channels.push({ id: threadId, name: "raid-thread", type: 11, parent_id: GENERAL, position: 0, topic: null, permission_overwrites: [] });
  const messageId = f.stack.sim.say(threadId, OFFICER, "Thread message.");

  const transport: typeof fetch = async (input, init) => {
    const response = await f.stack.transport(input, init);

    if (String(input).endsWith(`/guilds/${GUILD_ID}/channels`)) {
      const channels = Schema.decodeUnknownSync(Schema.Array(looseStruct({ id: Schema.String })))(await response.json());

      return Response.json(channels.filter(channel => channel.id !== threadId));
    }

    return response;
  };

  const result = await f.call("pin_message", { channelId: threadId, messageId }, transport);

  assert.equal(result.ok, false);
  assert.equal(f.stack.sim.calls.some(call => call.path === `/channels/${threadId}/messages/${messageId}`), false);
});

test("a forum container with no such message changes nothing", async t => {
  const f = await fixture();
  t.after(() => f.stack.close());
  const forumId = "700000000000009904";
  const messageId = "700000000000009905";
  f.stack.sim.channels.push({ id: forumId, name: "raid-forum", type: 15, parent_id: null, position: 0, topic: null, permission_overwrites: [] });

  const transport: typeof fetch = async (input, init) => String(input).endsWith(`/channels/${forumId}/messages/${messageId}`)
    ? Response.json({ code: 10008, message: "Unknown Message" }, { status: 404 })
    : f.stack.transport(input, init);

  const result = await f.call("pin_message", { channelId: forumId, messageId }, transport);

  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /no message/u);
  assert.equal(f.stack.sim.guildWrites().length, 0);
});

test("without a cached channel, a name change blocks deletion", async t => {
  const f = await fixture();
  t.after(() => f.stack.close());
  const channelId = fixtureId("channel.music");
  const channel = f.stack.sim.channels.find(entry => entry.id === channelId);
  assert.ok(channel);
  channel.name = "karaoke";

  assert.equal((await f.call("channel_delete", { channelId, expectedName: "music" })).ok, false);
  assert.equal(f.stack.sim.guildWrites().length, 0);
});

test("without a cached role, Administrator blocks a role grant", async t => {
  const f = await fixture();
  t.after(() => f.stack.close());
  const roleId = "700000000000009906";
  f.stack.sim.roles.push({ id: roleId, name: "Scouts", position: 2, managed: false, permissions: "8", color: 0, hoist: false, mentionable: false });

  assert.equal((await f.call("member_roles", { roleId, memberId: fixtureId("member.m07"), mode: "give" })).ok, false);
  assert.equal(f.stack.sim.guildWrites().length, 0);
});

for (const change of ["Administrator", "role hierarchy", "member hierarchy"] as const) {
  test(`a role grant checks ${change} again after a short limit`, async t => {
    const f = await waitingFixture(t);
    t.after(() => f.stack.close());
    const role = addScouts(f.stack, "700000000000009910");
    const member = f.stack.sim.members.find(entry => entry.id === fixtureId("member.m07"));
    assert.ok(member);

    const limit = f.limitFirstWrite("PUT", `/members/${member.id}/roles/${role.id}`, () => {
      if (change === "Administrator") role.permissions = "8";
      else if (change === "role hierarchy") role.position = 1_000;
      else {
        const bot = f.stack.sim.members.find(entry => entry.id === BOT_ID);
        assert.ok(bot);
        member.roles = [...bot.roles];
      }
    });

    const result = await f.call("member_roles", { roleId: role.id, memberId: member.id, mode: "give" }, limit.transport);
    assert.equal(limit.observed.changed, true, "the external change occurred during the wait");
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.match(result.error ?? "", change === "Administrator" ? /Administrator/u : /at or above/u);
    assert.equal(limit.observed.attempts, 1, "the next send was blocked by current checks");
    assert.equal(member.roles.includes(role.id), false);
    assert.equal(f.stack.sim.guildWrites().length, 0);
  });
}

for (const change of ["officer membership", "pin permission", "roster rank"] as const) {
  test(`a pin checks ${change} again after a short limit`, async t => {
    const f = await waitingFixture(t);
    t.after(() => f.stack.close());
    const message = f.stack.sim.say(GENERAL, BOT_ID, "Pin this message.");

    const limit = f.limitFirstWrite("PUT", `/messages/pins/${message}`, () => {
      if (change === "officer membership") {
        const officer = f.stack.sim.members.find(entry => entry.id === OFFICER);
        assert.ok(officer);
        officer.roles = [];
      } else if (change === "roster rank") {
        f.stack.database.prepare("UPDATE members SET rank = 'member' WHERE id = ?").run(OFFICER);
      } else {
        const channel = f.stack.sim.channels.find(entry => entry.id === GENERAL);
        assert.ok(channel);
        channel.permission_overwrites.push({ id: OFFICER, type: 1, allow: "0", deny: String((1n << 13n) | (1n << 51n)) });
      }
    });

    const callId = "pin-refusal";
    const result = await f.call("pin_message", { channelId: GENERAL, messageId: message }, limit.transport, callId);
    assert.equal(limit.observed.changed, true);
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.match(result.error ?? "", Match.value(change).pipe(
      Match.when("officer membership", () => /current officer/u),
      Match.when("roster rank", () => /still an officer/u),
      Match.orElse(() => /permission to pin/u),
    ));
    assert.equal(limit.observed.attempts, 1);
    assert.equal(f.stack.sim.messages.find(entry => entry.id === message)?.pinned, false);
    assert.equal(f.stack.database.prepare("SELECT state FROM discord_admin_requests WHERE message_id = ?").get(f.id)?.["state"], "failed");
    assert.deepEqual(JSON.parse(String(f.stack.database.prepare("SELECT result FROM agent_admin_calls WHERE request_id = ? AND call_id = ?").get(f.id, callId)?.["result"])), result);
  });
}

for (const kind of ["channel", "role"] as const) {
  test(`a ${kind} deletion checks its name again after a short limit`, async t => {
    const f = await waitingFixture(t);
    t.after(() => f.stack.close());
    const role = addScouts(f.stack, "700000000000009911");
    const target = kind === "channel" ? f.stack.sim.channels.find(entry => entry.id === fixtureId("channel.music")) : role;
    assert.ok(target);
    const args = kind === "channel" ? { channelId: target.id, expectedName: target.name } : { roleId: target.id, expectedName: target.name };
    const path = kind === "channel" ? `/channels/${target.id}` : `/guilds/${GUILD_ID}/roles/${target.id}`;

    const limit = f.limitFirstWrite("DELETE", path, () => {
      target.name = "New name";
    });

    const result = await f.call(`${kind}_delete`, args, limit.transport);
    assert.equal(limit.observed.changed, true);
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.match(result.error ?? "", /changed after you read/u);
    assert.equal(limit.observed.attempts, 1);
    assert.equal((kind === "channel" ? f.stack.sim.channels : f.stack.sim.roles).some(entry => entry.id === target.id && entry.name === "New name"), true);
    assert.equal(f.stack.sim.guildWrites().length, 0);
  });
}

test("a limit during a journal read repeats earlier permission checks", async t => {
  const f = await waitingFixture(t);
  t.after(() => f.stack.close());
  const channel = f.stack.sim.channels.find(entry => entry.id === GENERAL);
  assert.ok(channel);
  const message = f.stack.sim.say(GENERAL, BOT_ID, "Pin this message.");
  let reads = 0;
  let changed = false;

  const transport: typeof fetch = async (input, init) => {
    if (init?.method === "GET" && String(input).endsWith(`/channels/${GENERAL}/messages/${message}`)) {
      reads += 1;

      if (reads === 2) {
        const timer = setTimeout(() => {
          channel.permission_overwrites.push({ id: OFFICER, type: 1, allow: "0", deny: String((1n << 13n) | (1n << 51n)) });
          changed = true;
        }, 100);

        t.after(() => clearTimeout(timer));

        return Response.json({ retry_after: 1 }, { status: 429 });
      }
    }

    return f.stack.transport(input, init);
  };

  const result = await f.call("pin_message", { channelId: GENERAL, messageId: message }, transport);
  assert.equal(changed, true);
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.match(result.error ?? "", /permission to pin/u);
  assert.equal(f.stack.sim.messages.find(entry => entry.id === message)?.pinned, false);
});

for (const change of ["none", "officer membership"] as const) {
  test(`a short limit in a later create step recovers with ${change} changed`, async t => {
    const f = await waitingFixture(t);
    t.after(() => f.stack.close());
    const args = { name: "retry-create", type: "text", access: [{ roleId: GUILD_ID, level: "hide" }] };
    let attempts = 0;
    let limitedAt = 0;

    const transport: typeof fetch = async (input, init) => {
      if (init?.method === "PUT" && String(input).includes("/permissions/")) {
        attempts += 1;

        if (attempts === 1) {
          limitedAt = Date.now();

          if (change === "officer membership") {
            const timer = setTimeout(() => {
              const officer = f.stack.sim.members.find(entry => entry.id === OFFICER);
              assert.ok(officer);
              officer.roles = [];
            }, 100);

            t.after(() => clearTimeout(timer));
          }

          return Response.json({ retry_after: 1 }, { status: 429 });
        }

        assert.ok(Date.now() - limitedAt >= 1_000);
      }

      return f.stack.transport(input, init);
    };

    const result = await f.call("channel_create", args, transport, "create-with-access");
    assert.equal(result.ok, change === "none", JSON.stringify(result));
    assert.equal(attempts, change === "none" ? 2 : 1);
    assert.equal(f.stack.sim.guildWrites().filter(write => write.method === "POST").length, 1);
    assert.equal(f.stack.sim.guildWrites().filter(write => write.method === "PUT").length, change === "none" ? 1 : 0);
    assert.deepEqual(await f.call("channel_create", args, transport, "create-with-access"), result);
    assert.equal(f.stack.sim.guildWrites().filter(write => write.method === "POST").length, 1);
  });
}

test("a shared global limit on a second tool call keeps the remaining wait and resumes the journal", async t => {
  const f = await fixture();
  t.after(() => f.stack.close());
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let monotonicNanos = 1_000_000_000n;
  t.mock.method(process.hrtime, "bigint", () => monotonicNanos);
  const started = Date.now();
  const music = fixtureId("channel.music");
  const args = { channelIds: [GENERAL, music], roleIds: [GUILD_ID], level: "see" };
  const callId = "global-overwrites";
  let attempts = 0;

  const transport: typeof fetch = async (input, init) => {
    if (init?.method === "PUT" && String(input).includes(`/channels/${music}/permissions/`)) {
      attempts += 1;

      if (attempts === 1) return Response.json({ retry_after: 100, global: true }, { status: 429 });
    }

    return f.stack.transport(input, init);
  };

  const shared = withDiscordGlobalLimit(transport, createDiscordGlobalLimit());
  const first = await f.callScoped("channel_access", args, shared, callId);
  assert.equal(first.rateLimited, true);
  assert.equal(first["retryAfterSeconds"], 100);
  assert.equal(f.stack.sim.guildWrites().length, 1);
  const calls = f.stack.sim.calls.length;
  monotonicNanos += 10_000_000_000n;
  t.mock.timers.setTime(started + 10_000);
  const second = await f.callScoped("channel_access", args, shared, callId);
  assert.equal(second.rateLimited, true, JSON.stringify(second));
  assert.equal(second["retryAfterSeconds"], 90);
  assert.equal(f.stack.sim.calls.length, calls, "the active global limit prevents any Discord request");
  assert.equal(f.stack.database.prepare("SELECT result FROM agent_admin_calls WHERE request_id = ? AND call_id = ?").get(f.id, callId)?.["result"], null);
  assert.equal(f.stack.database.prepare("SELECT state FROM discord_admin_requests WHERE message_id = ?").get(f.id)?.["state"], "applying");
  monotonicNanos += 90_000_000_000n;
  t.mock.timers.setTime(started + 100_000);
  const recovered = await f.callScoped("channel_access", args, shared, callId);
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(attempts, 2);
  assert.equal(f.stack.sim.guildWrites().filter(write => write.path === `/channels/${GENERAL}/permissions/${GUILD_ID}`).length, 1);
  assert.equal(f.stack.sim.guildWrites().filter(write => write.path === `/channels/${music}/permissions/${GUILD_ID}`).length, 1);
  assert.deepEqual(await f.call("channel_access", args, transport, callId), recovered);
});

test("a short wait leaves the request and call open after lock loss", async t => {
  const f = await waitingFixture(t);
  t.after(() => f.stack.close());
  const message = f.stack.sim.say(GENERAL, BOT_ID, "Pin this message.");
  let attempts = 0;
  let changed = false;
  const callId = "lost-pin-lock";
  const args = { channelId: GENERAL, messageId: message };

  const state = () => ({
    request: f.stack.database.prepare("SELECT * FROM discord_admin_requests WHERE message_id = ?").get(f.id),
    call: f.stack.database.prepare("SELECT * FROM agent_admin_calls WHERE request_id = ? AND call_id = ?").get(f.id, callId),
    effects: f.stack.database.prepare("SELECT * FROM discord_admin_effects WHERE message_id = ?").all(f.id),
  });

  let before: ReturnType<typeof state> | undefined;

  const transport: typeof fetch = async (input, init) => {
    if (init?.method === "PUT" && String(input).endsWith(`/messages/pins/${message}`)) {
      attempts += 1;

      if (attempts === 1) {
        const timer = setTimeout(() => {
          f.stack.database.prepare("UPDATE discord_admin_lock SET token = 'next-writer' WHERE id = 1").run();
          before = state();
          changed = true;
        }, 100);

        t.after(() => clearTimeout(timer));

        return Response.json({ retry_after: 1 }, { status: 429 });
      }
    }

    return f.stack.transport(input, init);
  };

  const result = await f.call("pin_message", args, transport, callId);
  assert.equal(changed, true);
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(attempts, 1);
  assert.equal(f.stack.sim.messages.find(entry => entry.id === message)?.pinned, false);
  assert.equal(f.stack.database.prepare("SELECT token FROM discord_admin_lock WHERE id = 1").get()?.["token"], "next-writer");
  assert.deepEqual(state(), before, "the stale worker must not close the journal, request, or call");
  f.stack.database.prepare("UPDATE discord_admin_lock SET token = NULL, lease_until = 0 WHERE id = 1").run();
  const recovered = await f.call("pin_message", args, transport, callId);
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.deepEqual(await f.call("pin_message", args, transport, callId), recovered);
  assert.equal(attempts, 2);
  assert.equal(f.stack.sim.writes.filter(write => write.path.endsWith(`/messages/pins/${message}`)).length, 1);
  assert.equal(f.stack.sim.messages.find(entry => entry.id === message)?.pinned, true);
});

for (const change of ["Administrator", "hierarchy", "none"] as const) {
  test(`Undo checks a removed role before restoring it: ${change}`, async t => {
    const f = await fixture();
    t.after(() => f.stack.close());
    const role = addScouts(f.stack, "700000000000009913");
    const member = f.stack.sim.members.find(entry => entry.id === fixtureId("member.m07"));
    assert.ok(member);
    member.roles.push(role.id);
    assert.equal((await f.call("member_roles", { memberId: member.id, roleId: role.id, mode: "remove" })).ok, true);
    assert.equal(member.roles.includes(role.id), false);
    const next = await fixture(f.stack);
    await next.call("list_roles", {});

    if (change === "Administrator") role.permissions = "8";

    if (change === "hierarchy") role.position = 1_000;
    const result = await next.call("undo", { changeId: f.id });
    assert.equal(member.roles.includes(role.id), change === "none", JSON.stringify(result));
    assert.equal(f.stack.sim.guildWrites().filter(write => write.method === "PUT" && write.path.endsWith(`/roles/${role.id}`)).length, change === "none" ? 1 : 0);
    assert.match(String(result["result"]), Match.value(change).pipe(
      Match.when("Administrator", () => /Administrator/u),
      Match.when("hierarchy", () => /at or above/u),
      Match.orElse(() => /Restored the old values/u),
    ));
  });
}

for (const alreadyHeld of [false, true]) {
  test(`Undo checks the saved role membership when the original grant changed nothing: ${alreadyHeld}`, async t => {
    const f = await fixture();
    t.after(() => f.stack.close());
    const role = addScouts(f.stack, "700000000000009914");
    const member = f.stack.sim.members.find(entry => entry.id === fixtureId("member.m07"));
    assert.ok(member);

    if (alreadyHeld) member.roles.push(role.id);
    assert.equal((await f.call("member_roles", { memberId: member.id, roleId: role.id, mode: "give" })).ok, true);
    role.permissions = "8";
    const next = await fixture(f.stack);
    const writes = f.stack.sim.guildWrites().length;
    const result = await next.call("undo", { changeId: f.id });
    assert.equal(member.roles.includes(role.id), alreadyHeld, JSON.stringify(result));
    assert.equal(f.stack.sim.guildWrites().length - writes, alreadyHeld ? 0 : 1);
    assert.match(String(result["result"]), alreadyHeld ? /Administrator/u : /Restored the old values/u);
  });
}

test("Undo can keep an Administrator role absent when the original removal changed nothing", async t => {
  const f = await fixture();
  t.after(() => f.stack.close());
  const role = addScouts(f.stack, "700000000000009915");
  const member = f.stack.sim.members.find(entry => entry.id === fixtureId("member.m07"));
  assert.ok(member);
  assert.equal((await f.call("member_roles", { memberId: member.id, roleId: role.id, mode: "remove" })).ok, true);
  role.permissions = "8";
  const next = await fixture(f.stack);
  const result = await next.call("undo", { changeId: f.id });
  assert.equal(member.roles.includes(role.id), false);
  assert.equal(f.stack.sim.guildWrites().filter(write => write.method === "PUT" && write.path.endsWith(`/roles/${role.id}`)).length, 0);
  assert.match(String(result["result"]), /Restored the old values/u);
});

test("lock loss after request settlement leaves the call open for recovery", async t => {
  const f = await fixture();
  t.after(() => f.stack.close());
  const message = f.stack.sim.say(GENERAL, BOT_ID, "Pin this message.");
  const args = { channelId: GENERAL, messageId: message };
  const callId = "lost-final-result";
  f.stack.database.exec(`CREATE TRIGGER lose_lock_after_settlement AFTER UPDATE OF state ON discord_admin_requests
    WHEN NEW.state = 'applied' BEGIN UPDATE discord_admin_lock SET token = 'next-writer' WHERE id = 1; END`);
  const first = await f.call("pin_message", args, f.stack.transport, callId);
  assert.equal(first.ok, false);
  assert.match(first.error ?? "", /Another attempt/u);
  assert.equal(f.stack.database.prepare("SELECT state FROM discord_admin_requests WHERE message_id = ?").get(f.id)?.["state"], "applied");
  assert.equal(f.stack.database.prepare("SELECT result FROM agent_admin_calls WHERE request_id = ? AND call_id = ?").get(f.id, callId)?.["result"], null);
  f.stack.database.exec("DROP TRIGGER lose_lock_after_settlement");
  f.stack.database.prepare("UPDATE discord_admin_lock SET token = NULL, lease_until = 0 WHERE id = 1").run();

  const recovered = await f.call("pin_message", args, f.stack.transport, callId);
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.deepEqual(await f.call("pin_message", args, f.stack.transport, callId), recovered);
  assert.equal(f.stack.sim.writes.filter(write => write.path.endsWith(`/messages/pins/${message}`)).length, 1);
});

test("a Discord refusal after lock loss does not settle the stale request or call", async t => {
  const f = await fixture();
  t.after(() => f.stack.close());
  const message = f.stack.sim.say(GENERAL, BOT_ID, "Pin this message.");
  const args = { channelId: GENERAL, messageId: message };
  const callId = "lost-refused-pin";

  const transport: typeof fetch = async (input, init) => {
    if (init?.method === "PUT" && String(input).endsWith(`/messages/pins/${message}`)) {
      f.stack.database.prepare("UPDATE discord_admin_lock SET token = 'next-writer' WHERE id = 1").run();

      return Response.json({ code: 50013, message: "Missing Permissions" }, { status: 403 });
    }

    return f.stack.transport(input, init);
  };

  const result = await f.call("pin_message", args, transport, callId);
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /Another attempt/u);
  assert.equal(f.stack.database.prepare("SELECT state FROM discord_admin_requests WHERE message_id = ?").get(f.id)?.["state"], "applying");
  assert.equal(f.stack.database.prepare("SELECT result FROM agent_admin_calls WHERE request_id = ? AND call_id = ?").get(f.id, callId)?.["result"], null);
  assert.equal(f.stack.sim.messages.find(entry => entry.id === message)?.pinned, false);
  f.stack.database.prepare("UPDATE discord_admin_lock SET token = NULL, lease_until = 0 WHERE id = 1").run();
  assert.equal((await f.call("pin_message", args, f.stack.transport, callId)).ok, true);
  assert.equal(f.stack.sim.writes.filter(write => write.path.endsWith(`/messages/pins/${message}`)).length, 1);
});

test("lock loss during a short wait preserves a completed overwrite for later recovery", async t => {
  const f = await waitingFixture(t);
  t.after(() => f.stack.close());
  const music = fixtureId("channel.music");
  const args = { channelIds: [GENERAL, music], roleIds: [GUILD_ID], level: "see" };
  const callId = "lost-overwrite-lock";
  let attempts = 0;

  const transport: typeof fetch = async (input, init) => {
    if (init?.method === "PUT" && String(input).includes(`/channels/${music}/permissions/`)) {
      attempts += 1;

      if (attempts === 1) {
        const timer = setTimeout(() => f.stack.database.prepare("UPDATE discord_admin_lock SET token = 'next-writer' WHERE id = 1").run(), 100);
        t.after(() => clearTimeout(timer));

        return Response.json({ retry_after: 1 }, { status: 429 });
      }
    }

    return f.stack.transport(input, init);
  };

  assert.equal((await f.call("channel_access", args, transport, callId)).ok, false);
  assert.equal(attempts, 1);
  assert.equal(f.stack.database.prepare("SELECT state FROM discord_admin_requests WHERE message_id = ?").get(f.id)?.["state"], "applying");
  assert.equal(f.stack.database.prepare("SELECT result FROM agent_admin_calls WHERE request_id = ? AND call_id = ?").get(f.id, callId)?.["result"], null);
  assert.equal(f.stack.sim.guildWrites().length, 1);
  f.stack.database.prepare("UPDATE discord_admin_lock SET token = NULL, lease_until = 0 WHERE id = 1").run();
  const recovered = await f.call("channel_access", args, transport, callId);
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.deepEqual(await f.call("channel_access", args, transport, callId), recovered);
  assert.equal(attempts, 2);
  assert.equal(f.stack.sim.guildWrites().filter(write => write.path === `/channels/${GENERAL}/permissions/${GUILD_ID}`).length, 1);
  assert.equal(f.stack.sim.guildWrites().filter(write => write.path === `/channels/${music}/permissions/${GUILD_ID}`).length, 1);
});

for (const { source, state, writes } of [
  { source: "agent", state: "applied", writes: 1 },
  { source: "unknown", state: "failed", writes: 0 },
]) {
  test(`recovery of an interrupted channel permission change with the GM role ends as ${state} when its source is ${source}`, async t => {
    const f = await fixture();
    t.after(() => f.stack.close());
    const gm = fixtureId("role.gm");
    const music = fixtureId("channel.music");
    const now = new Date().toISOString();

    const interrupted: typeof fetch = async (input, init) => {
      const response = await f.stack.transport(input, init);

      if (init?.method === "PUT" && String(input).includes(`/channels/${GENERAL}/permissions/`)) {
        f.stack.database.prepare("UPDATE discord_admin_lock SET token = 'next-writer' WHERE id = 1").run();
      }

      return response;
    };

    assert.equal((await f.call("channel_access", { channelIds: [GENERAL, music], roleIds: [gm], level: "see" }, interrupted)).ok, false);
    assert.equal(f.stack.sim.guildWrites().length, 1);
    f.stack.database.prepare("UPDATE discord_admin_lock SET token = NULL, lease_until = 0 WHERE id = 1").run();

    if (source === "unknown") f.stack.database.prepare("DELETE FROM agent_admin_calls WHERE request_id = ?").run(f.id);

    await run(f.stack.env, queueApply(f.stack.env, f.id, now));
    const job = await run(f.stack.env, Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id: `discord-admin:${f.id}` })));
    assert.ok(job);
    await run(f.stack.env, processDiscordAdminJob(job, f.stack.env, withDiscordGlobalLimit(f.stack.transport, createDiscordGlobalLimit())));

    const saved = f.stack.database.prepare("SELECT state, result FROM discord_admin_requests WHERE message_id = ?").get(f.id);
    assert.equal(saved?.["state"], state, String(saved?.["result"]));
    assert.equal(f.stack.sim.guildWrites().filter(write => write.path === `/channels/${music}/permissions/${gm}`).length, writes);

    if (source === "unknown") assert.match(String(saved?.["result"]), /I cannot change the GM role/u);
  });
}

for (const point of ["write", "verification"] as const) {
  test(`lock loss after a completed ${point} does not settle the request`, async t => {
    const f = await fixture();
    t.after(() => f.stack.close());
    const message = f.stack.sim.say(GENERAL, BOT_ID, "Pin this message.");
    const args = { channelId: GENERAL, messageId: message };
    const callId = "lost-completed-pin";
    let pinned = false;
    let changed = false;

    const transport: typeof fetch = async (input, init) => {
      const response = await f.stack.transport(input, init);

      if (init?.method === "PUT" && String(input).endsWith(`/messages/pins/${message}`)) pinned = true;

      if (pinned && !changed && (point === "write" || init?.method === "GET" && String(input).endsWith(`/messages/${message}`))) {
        changed = true;
        f.stack.database.prepare("UPDATE discord_admin_lock SET token = 'next-writer' WHERE id = 1").run();
      }

      return response;
    };

    assert.equal((await f.call("pin_message", args, transport, callId)).ok, false);
    assert.equal(changed, true);
    assert.equal(f.stack.database.prepare("SELECT state FROM discord_admin_requests WHERE message_id = ?").get(f.id)?.["state"], "applying");
    assert.equal(f.stack.database.prepare("SELECT result FROM agent_admin_calls WHERE request_id = ? AND call_id = ?").get(f.id, callId)?.["result"], null);
    f.stack.database.prepare("UPDATE discord_admin_lock SET token = NULL, lease_until = 0 WHERE id = 1").run();
    const recovered = await f.call("pin_message", args, transport, callId);
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    assert.deepEqual(await f.call("pin_message", args, transport, callId), recovered);
    assert.equal(f.stack.sim.writes.filter(write => write.path.endsWith(`/messages/pins/${message}`)).length, 1);
  });
}

test("a global limit raised by another call clears earlier write checks", async t => {
  const f = await waitingFixture(t);
  t.after(() => f.stack.close());
  const role = addScouts(f.stack, "700000000000009912");
  const memberId = fixtureId("member.m07");
  let limited = false;
  let changed = false;

  const globalLimitUntil = createDiscordGlobalLimit();

  const transport: typeof fetch = async (input, init) => {
    const response = await f.stack.transport(input, init);

    if (!limited && init?.method === "GET" && String(input).endsWith(`/members/${memberId}`)) {
      limited = true;
      await fetched(withDiscordGlobalLimit(async () => Response.json({ retry_after: 1, global: true }, { status: 429 }), globalLimitUntil), "https://discord.test/other-call");
      const timer = setTimeout(() => { role.permissions = "8"; changed = true; }, 100);
      t.after(() => clearTimeout(timer));
    }

    return response;
  };

  const result = await f.callScoped("member_roles", { roleId: role.id, memberId, mode: "give" }, withDiscordGlobalLimit(transport, globalLimitUntil));
  assert.equal(limited, true);
  assert.equal(changed, true);
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.match(result.error ?? "", /Administrator/u);
  assert.equal(f.stack.sim.members.find(entry => entry.id === memberId)?.roles.includes(role.id), false);
  assert.equal(f.stack.sim.guildWrites().length, 0);
});

test("the agent role tool updates the main once, removes the old class safely, and keeps later character edits", async t => {
  const f = await fixture(undefined, { DISCORD_CLASS_ROLE_IDS: JSON.stringify(CLASS_IDS), DISCORD_RAID_ROLE_IDS: JSON.stringify(RAID_IDS) });
  t.after(() => f.stack.close());
  const memberId = fixtureId("member.m07");

  for (const [name, id] of Object.entries({ ...CLASS_IDS, ...RAID_IDS })) {
    f.stack.sim.roles.push({ id, name, position: 1, managed: false, permissions: "0", color: 0, hoist: false, mentionable: false });
  }

  const classes = CLASS_IDS;
  const mage = classes.mage;
  const warrior = classes.warrior;
  assert.ok(mage);
  assert.ok(warrior);
  f.stack.database.prepare("UPDATE characters SET class = 'warrior', spec = 'fury', role = 'melee' WHERE member_id = ? AND is_main = 1").run(memberId);
  const args = { memberId, roleId: mage, mode: "give" };
  const result = await f.call("member_roles", args, f.stack.transport, "set-mage");
  assert.equal(result.ok, true, JSON.stringify(result));
  const main = () => ({ ...f.stack.database.prepare("SELECT class, spec, role FROM characters WHERE member_id = ? AND is_main = 1").get(memberId) });
  assert.deepEqual(main(), { class: "mage", spec: "", role: "ranged" });
  assert.equal((await f.call("member_roles", { memberId, roleId: warrior, mode: "remove" })).ok, true);
  assert.deepEqual(main(), { class: "mage", spec: "", role: "ranged" });
  f.stack.database.prepare("UPDATE characters SET class = 'druid', spec = 'balance', role = 'ranged' WHERE member_id = ? AND is_main = 1").run(memberId);
  assert.equal((await f.call("member_roles", args, f.stack.transport, "set-mage")).ok, true);
  assert.deepEqual(main(), { class: "druid", spec: "balance", role: "ranged" });
  const next = await fixture(f.stack);
  await next.call("undo", { changeId: f.id });
  assert.deepEqual(main(), { class: "druid", spec: "balance", role: "ranged" });
});
