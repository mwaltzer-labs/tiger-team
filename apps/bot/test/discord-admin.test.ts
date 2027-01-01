
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";
import { discordReadTools } from "../src/agent-discord.ts";
import { adminTools } from "../src/agent-admin.ts";
import * as admin from "../src/capabilities/admin.ts";
import { ADMIN_PERMISSIONS, AdminChangeResult, type AdminChangeDone, type AdminChangeRefusal, type AdminUndoRefusal } from "../src/capabilities/admin-contracts.ts";
import { InvalidInput, type Capability, type Contract, type FailureOf, type Operations, type Stop } from "../src/capabilities/contract.ts";
import { permissionFlags, discordAdminOperationSchema, permissionOverwrite, type DiscordAdminOperation } from "../src/discord-admin-operations.ts";
import { isRateLimit } from "../src/agent-rate-limit.ts";
import { runMemberRoleSync } from "../src/member-role-sync.ts";
import { runRoleReconciliation } from "../src/role-reconciliation.ts";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { JobsStore } from "../src/stores/jobs-store.ts";

import { SqliteD1 } from "../../../packages/core/test/data-test-adapter.ts";
import { failureResult, processDiscordAdminJob, queueApply, runDiscordAdminMaintenance } from "../src/discord-admin.ts";

import { describeDiscordAdmin, discordCaller, liveServer, readCallerServer, resolveDiscordAdmin, validateAdminStep, validateCallerAdminStep, memberRoleState } from "../src/discord-admin-plan.ts";
import { AdminHttpError } from "../src/discord-admin-http.ts";
import { signCommandId } from "../src/command-context.ts";
import { handleOfficerDiscordCommand } from "../src/officer-discord.ts";
import { levelFlags } from "../src/access-levels.ts";
import { summaryOf } from "../src/audit-outbox.ts";
import { prepareBotRequestComponent } from "../src/bot-requests.ts";
import { PROD_VARS } from "../prod-vars.ts";
import fake from "./fake-discord/api.ts";
import { CLASS_IDS, RAID_IDS, MEMBER_ROLE_SETTINGS } from "./member-role-fixtures.ts";
import { access, CHANNEL, fixture, keepBatch, MEMBER, NOW, OFFICER, REQUEST } from "./discord-admin-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runTestEffect, runPrepared, invokeCapability as invoke, runCapability as run, runPure } from "./run-effect.ts";
import { effectTools } from "./bound-tools.ts";

const decodeAdminOperation = Schema.decodeUnknownSync(discordAdminOperationSchema, strictFields);

const decodeAdminOperationOption = Schema.decodeUnknownOption(discordAdminOperationSchema, strictFields);

const decodeStringMap = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.String));

const decodeString = Schema.decodeUnknownSync(Schema.String);

const decodeReplyContent = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String }) }));

test("caller checks recognize the class and raid roles used by the deployed test stage", async () => {
  const f = fixture();
  const rankRoles = decodeStringMap(JSON.parse(PROD_VARS.DISCORD_RANK_ROLE_IDS));

  const transport: typeof fetch = async (input, init) => fake.fetch(input instanceof Request ? input : new Request(input, init), {
    FAKE_DB: new SqliteD1(f.fakeDb), ...MEMBER_ROLE_SETTINGS,
  });

  try {
    f.state(`member_roles:${OFFICER}`, [decodeString(rankRoles.officer), decodeString(CLASS_IDS.warrior), decodeString(RAID_IDS.tank)]);
    await assert.rejects(runPure(readCallerServer(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), OFFICER)), /could not check your current Discord permissions/u);

    const server = await runPure(readCallerServer({ ...f.env, ...MEMBER_ROLE_SETTINGS }, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), OFFICER));

    assert.ok(server.roles.some(role => role.id === CLASS_IDS.warrior));
    assert.ok(server.roles.some(role => role.id === RAID_IDS.tank));
    assert.ok(server.channels.some(channel => channel.name === "raid"));
  } finally { f.close(); }
});

test("each planned kind still plans and applies: access by level, name-only role, channel create, rename and move", async () => {
  const general = "820000000000000000";

  const cases = [
    { answer: { kind: "channel_access", channels: ["general"], roles: ["Trial"], level: "hide" }, text: "hide #general from Trial", check: (f: ReturnType<typeof fixture>) => JSON.parse(String(f.fakeDb.prepare("SELECT body FROM calls WHERE method = 'PUT' AND path LIKE ?").get(`/api/v10/channels/${general}/permissions/%`)?.body)).deny === "1024" },
    { answer: { kind: "role_create", name: "Guests" }, text: "create a role Guests", check: (f: ReturnType<typeof fixture>) => JSON.parse(String(f.fakeDb.prepare("SELECT body FROM calls WHERE method = 'POST' AND path LIKE '%/roles'").get()?.body)).name === "Guests" },
    { answer: { kind: "channel_create", name: "bot-test", type: "text" }, text: "create a text channel bot-test", check: (f: ReturnType<typeof fixture>) => JSON.parse(String(f.fakeDb.prepare("SELECT body FROM calls WHERE method = 'POST' AND path LIKE '%/channels'").get()?.body)).name === "bot-test" },
    { answer: { kind: "channel_rename", channel: "raid", name: "raids" }, text: "rename #raid to raids", check: (f: ReturnType<typeof fixture>) => JSON.parse(String(f.fakeDb.prepare("SELECT body FROM calls WHERE method = 'PATCH' AND path = '/api/v10/channels/820000000000000001'").get()?.body)).name === "raids" },
    { answer: { kind: "channel_move", channel: "raid", position: 3 }, text: "move #raid to position 3", check: (f: ReturnType<typeof fixture>) => f.fakeDb.prepare("SELECT count(*) AS n FROM calls WHERE method = 'PATCH' AND path LIKE '%/guilds/%/channels'").get()?.n === 1 },
  ];

  for (const item of cases) {
    const f = fixture({ response: item.answer });

    try {
      await f.mention(REQUEST, item.text); await f.flush();
      assert.equal(f.database.prepare("SELECT state FROM discord_admin_requests").get()?.state, "applied", item.text);
      assert.ok(item.check(f), item.text);
    } finally { f.close(); }
  }
});

test("correct single-level requests still apply exactly one overwrite each", async () => {
  const raid = "820000000000000001";
  const officer = JSON.parse(PROD_VARS.DISCORD_RANK_ROLE_IDS).officer;

  const cases = [
    { text: "let Trial see #raid", answer: { kind: "channel_access", channels: ["raid"], roles: ["Trial"], level: "see" }, body: { allow: "66560", deny: "0" } },
    { text: "give Officer access to #raid", answer: { kind: "channel_access", channels: ["raid"], roles: ["Officer"], level: "access" }, body: { allow: "117824", deny: "0" }, role: officer },
    { text: "hide #raid from Trial", answer: { kind: "channel_access", channels: ["raid"], roles: ["Trial"], level: "hide" }, body: { allow: "0", deny: "1024" } },
    { text: "let members see #raid", answer: { kind: "channel_access", channels: ["raid"], roles: ["Member"], level: "see" }, body: { allow: "66560", deny: "0" } },
  ];

  for (const item of cases) {
    const f = fixture({ response: item.answer });

    try {
      await f.mention(REQUEST, item.text); await f.flush();
      assert.equal(f.database.prepare("SELECT state FROM discord_admin_requests").get()?.state, "applied", item.text);
      const puts = f.fakeDb.prepare("SELECT path, body FROM calls WHERE method = 'PUT'").all();
      assert.equal(puts.length, 1, item.text);
      assert.ok(String(puts[0]?.path).startsWith(`/api/v10/channels/${raid}/permissions/`), item.text);

      if (item.role) assert.ok(String(puts[0]?.path).endsWith(`/${item.role}`), item.text);
      assert.deepEqual({ allow: JSON.parse(String(puts[0]?.body)).allow, deny: JSON.parse(String(puts[0]?.body)).deny }, item.body, item.text);
    } finally { f.close(); }
  }
});

test("a near miss of a channel name becomes a question, never a guess", async () => {
  const f = fixture();

  try {
    await assert.rejects(runTestEffect(f.env, resolveDiscordAdmin(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), [decodeAdminOperation({ ...access, channels: ["generl"] })])), /I cannot find a channel named #generl\. Did you mean #general\?/u);
    await assert.rejects(runTestEffect(f.env, resolveDiscordAdmin(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), [decodeAdminOperation({ ...access, channels: ["zzzzzz"] })])), /I cannot find a channel named #zzzzzz\. Which channel do you mean\?/u);
  } finally {
    f.close();
  }
});

test("admin schema accepts server names and rejects IDs, unknown flags and fields", () => {
  assert.ok(Option.isSome(decodeAdminOperationOption(access)));

  for (const op of [
    { ...access, roles: ["123456789012345678"] }, { ...access, permissions: ["invented_flag"] },
    { ...access, channels: ["general", "general"] }, { ...access, arbitrary: "instruction" }, [access, access],
  ]) assert.equal(Option.isSome(decodeAdminOperationOption(op)), false);
  const parsed = decodeAdminOperation({ kind: "channel_topic", channel: "general", topic: "Hello\n@everyone <@400000000000000001>" });
  assert.deepEqual(parsed, { kind: "channel_topic", channel: "general", topic: "Hello" });
  assert.equal(Option.isSome(decodeAdminOperationOption({ kind: "channel_topic", channel: "general", topic: "x".repeat(4097) })), false);
});

test("permission builders preserve other bits and remove opposite decisions", () => {
  const other = 1n << 28n;
  const view = 1n << 10n;
  assert.deepEqual(permissionOverwrite({ allow: String(other), deny: String(view) }, { permissions: ["view"], mode: "allow" }), { type: 0, allow: String(other | view), deny: "0" });
  assert.deepEqual(permissionOverwrite({ allow: String(other | view), deny: "0" }, { permissions: ["view"], mode: "deny" }), { type: 0, allow: String(other), deny: String(view) });
});

test("member roles preserve duties and founding, protect GM, and handle rank removal", () => {
  const current = { id: MEMBER, display_name: "Rowan", rank: "trial", founding: 1, duties: '[]' } as const;
  const op = { kind: "member_roles", member: "Rowan", role: "Officer", mode: "give" } as const;
  assert.deepEqual(memberRoleState(current, op), { rank: "officer", founding: 1 });
  assert.equal(memberRoleState({ ...current, rank: "gm" }, op), null);
  assert.deepEqual(memberRoleState({ ...current, rank: "member" }, { ...op, role: "Member", mode: "remove" }), { rank: "reserve", founding: 1 });
  assert.deepEqual(memberRoleState({ ...current, rank: "founding" }, { ...op, role: "Founding Member", mode: "remove" }), { rank: "founding", founding: 0 });
});

test("an officer mention applies at once and the requester gets one reply", async () => {
  const f = fixture();

  try {
    await f.mention();
    await f.mention();
    await f.flush();
    assert.equal(f.fakeDb.prepare("SELECT COUNT(*) AS count FROM calls WHERE method = 'POST' AND path = ?").get(`/api/v10/channels/${PROD_VARS.DISCORD_OFFICERS_CHANNEL_ID}/messages`)?.count, 0);
    const channel = await (await f.transport(`https://discord.com/api/v10/channels/${CHANNEL}`)).json();
    assert.equal(channel.permission_overwrites.length, 3);
    assert.ok(channel.permission_overwrites.every((item: { allow: string; deny: string }) => item.allow === "68608" && item.deny === "0"));
    const audit = f.database.prepare("SELECT state, requester_id, confirmed_by, result FROM discord_admin_requests").get();
    assert.deepEqual({ ...audit }, { state: "applied", requester_id: OFFICER, confirmed_by: OFFICER, result: "Discord settings saved." });
    const replies = f.fakeDb.prepare("SELECT body FROM calls WHERE method = 'POST' AND path = ?").all(`/api/v10/channels/${CHANNEL}/messages`);
    assert.equal(replies.length, 1);
    assert.match(JSON.parse(String(replies[0]?.body)).content, /Got it\. Making the change now\./u);
    const edits = f.fakeDb.prepare("SELECT body FROM calls WHERE method = 'PATCH' AND path LIKE ?").all(`/api/v10/channels/${CHANNEL}/messages/%`);
    assert.equal(edits.length, 1);
    const reply = JSON.parse(String(edits[0]?.body));
    assert.match(reply.content, /Done\./u);
    assert.deepEqual(reply.components.map((row: { components: { label: string }[] }) => row.components.map(button => button.label)), [["Undo"]], "an applied change has an Undo button");
    assert.equal(reply.embeds.length, 1);
  } finally { f.close(); }
});

test("member and topic requests apply only the approved operation", async () => {
  const operations: readonly DiscordAdminOperation[] = [{ kind: "member_roles", member: "Rowan", role: "Founding Member", mode: "give" }, { kind: "channel_topic", channel: "general", topic: "Raid signup is open." }];

  for (const op of operations) {
    const f = fixture({ response: op });

    try {
      await f.mention();
      await f.flush();
      assert.equal(f.database.prepare("SELECT state FROM discord_admin_requests").get()?.state, "applied");

      if (op.kind === "member_roles") {
        assert.equal(f.database.prepare("SELECT founding FROM members WHERE id = ?").get(MEMBER)?.founding, 1);
        assert.equal(f.fakeDb.prepare("SELECT COUNT(*) AS count FROM calls WHERE path LIKE '%/members/%/roles/%'").get()?.count, 0);
      } else if (op.kind === "channel_topic") assert.equal((await (await f.transport(`https://discord.com/api/v10/channels/${CHANNEL}`)).json()).topic, op.topic);
    } finally { f.close(); }
  }
});

test("a member change before the job runs cannot overwrite newer D1 state", async () => {
  const f = fixture({ response: { kind: "member_roles", member: "Rowan", role: "Raider", mode: "give" } });

  try {
    await f.mention();
    f.database.prepare("UPDATE members SET rank = 'reserve' WHERE id = ?").run(MEMBER);
    await f.flush();
    assert.equal(f.database.prepare("SELECT rank FROM members WHERE id = ?").get(MEMBER)?.rank, "reserve");
    assert.equal(f.database.prepare("SELECT state FROM discord_admin_requests").get()?.state, "failed");
  } finally { f.close(); }
});

test("a requester who leaves before the job runs cannot change channel settings", async () => {
  const f = fixture();

  try {
    await f.mention();
    f.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, OFFICER);
    await f.flush();
    assert.equal(f.database.prepare("SELECT state FROM discord_admin_requests").get()?.state, "failed");
    assert.equal(f.fakeDb.prepare("SELECT COUNT(*) AS count FROM calls WHERE method = 'PUT'").get()?.count, 0);
    const posts = f.fakeDb.prepare("SELECT body FROM calls WHERE method IN ('POST', 'PATCH') AND path LIKE ?").all(`/api/v10/channels/${CHANNEL}/messages%`).map(call => String(JSON.parse(String(call.body)).content));
    assert.ok(!posts.some(content => content.includes("Got it")));
    assert.ok(posts.some(content => content.includes("could not finish")));
  } finally { f.close(); }
});

test("the GM's exact request opens the archive with no confirmation step", async () => {
  const f = fixture({ response: { operations: [{ kind: "channel_permissions", channels: ["application-archive"], roles: ["Officer"], permissions: ["view", "history"], mode: "allow" }] } });

  try {
    await f.mention(REQUEST, 'Allow roles with rank "Officer" to view channel #application-archive');
    await f.flush();
    const channel = await (await f.transport("https://discord.com/api/v10/channels/820000000000000008")).json();
    assert.deepEqual(channel.permission_overwrites, [{ id: JSON.parse(PROD_VARS.DISCORD_RANK_ROLE_IDS).officer, type: 0, allow: "66560", deny: "0" }]);
  } finally { f.close(); }
});

test("reset clears selected high bits and preserves unrelated decisions", () => {
  const high = 1n << 52n;
  const privateThreads = 1n << 36n;
  assert.deepEqual(permissionOverwrite({ allow: String(high | privateThreads | 1024n), deny: String(high | 2048n) }, { permissions: ["bypass_slowmode", "create_private_threads"], mode: "reset" }), { type: 0, allow: "1024", deny: "2048" });
});

test("categories, everyone, and member overwrites use live names and correct target types", async () => {
  const f = fixture({ response: { operations: [
    { kind: "channel_permissions", channels: ["Officer Rooms", "officers"], roles: ["@everyone"], permissions: ["connect", "speak"], mode: "deny" },
    { kind: "channel_permissions", channels: ["application-archive"], members: ["Rowan"], permissions: ["manage_messages"], mode: "allow" },
  ] } });

  try {
    await f.mention(REQUEST, "In Discord, deny connect and speak for everyone in Officer Rooms and officers, and let Rowan manage messages in application-archive"); await f.flush();
    const calls = f.fakeDb.prepare("SELECT body FROM calls WHERE method = 'PUT' ORDER BY seq").all();
    assert.equal(calls.length, 3);
    assert.deepEqual(JSON.parse(String(calls[0]?.body)), { type: 0, allow: "0", deny: String((1n << 20n) | (1n << 21n)) });
    assert.deepEqual(JSON.parse(String(calls[2]?.body)), { type: 1, allow: "8192", deny: "0" });
  } finally { f.close(); }
});

test("managed, GM and roles at or above the bot are refused", async () => {
  for (const role of [
    { id: "840000000000000050", name: "Target", managed: true, position: 1, permissions: "0" },
    { id: "840000000000000050", name: "Target", managed: false, position: 100, permissions: "0" },
    { id: PROD_VARS.DISCORD_GM_ROLE_ID, name: "Target", managed: false, position: 1, permissions: "0" },
  ]) {
    const f = fixture({ response: { kind: "role_delete", role: "Target" } });

    try {
      f.state("admin_roles", [role, { id: "840000000000000000", name: "Bot", managed: true, position: 100, permissions: "8" }]);
      await f.mention();
      assert.equal(f.database.prepare("SELECT state FROM bot_requests").get()?.state, "refused");
      assert.equal(f.fakeDb.prepare("SELECT count(*) AS n FROM calls WHERE method = 'DELETE'").get()?.n, 0);
    } finally { f.close(); }
  }
});

test("all operations appear in the reply and execute in order", async () => {
  const f = fixture({ response: { operations: [
    { kind: "channel_create", name: "new-room", type: "text", parent: "Officer Rooms", private_to_roles: ["Officer"] },
    { kind: "channel_rename", channel: "new-room", name: "renamed-room" },
    { kind: "channel_move", channel: "renamed-room", parent: null, position: 2 },
    { kind: "role_create", name: "New role", color: 123, hoist: true, mentionable: false, add_permissions: ["send_polls"] },
    { kind: "role_update", role: "New role", name: "New name", remove_permissions: ["send_polls"], add_permissions: ["create_private_threads"] },
    { kind: "role_delete", role: "New name" },
    { kind: "channel_delete", channel: "renamed-room" },
  ] } });

  try {
    await f.mention(); await f.flush();
    const card = JSON.parse(String(f.fakeDb.prepare("SELECT body FROM calls WHERE method = 'PATCH' AND path LIKE ? ORDER BY seq DESC").get(`/api/v10/channels/${CHANNEL}/messages/%`)?.body));
    assert.equal(card.embeds.length, 7);
    assert.match(card.embeds[6].description, /Permanently delete/u);
    assert.match(card.embeds[4].description.replaceAll("\\", ""), /create_private_threads/u);
    assert.equal(f.database.prepare("SELECT state FROM discord_admin_requests").get()?.state, "applied");
    assert.equal(f.database.prepare("SELECT count(*) AS n FROM discord_admin_steps WHERE state = 'done'").get()?.n, 7);
    const methods = f.fakeDb.prepare("SELECT method FROM calls WHERE method <> 'GET' AND path NOT LIKE '%/messages%' AND path NOT LIKE '%/typing' ORDER BY seq").all();
    assert.deepEqual(methods.map(row => row.method), ["POST", "PATCH", "PATCH", "POST", "PATCH", "DELETE", "DELETE"]);
  } finally { f.close(); }
});

test("member roles, nicknames, moderation and guild settings use the planned targets", async () => {
  const f = fixture({ response: { operations: [
    { kind: "member_roles", member: "Rowan", role: "Visitor", mode: "give" },
    { kind: "member_nickname", member: "Rowan", nickname: "Row" },
    { kind: "member_timeout", member: "Rowan", minutes: 10 },
    { kind: "member_kick", member: "Rowan" },
    { kind: "member_ban", member: "Rowan", delete_message_seconds: 3600 },
    { kind: "guild_settings", name: "Tiger Team", description: "Raid team", system_channel: "general", afk_channel: null, verification_level: 2, default_notifications: 1 },
  ] } });

  try {
    await f.mention(REQUEST, "In Discord, moderate Rowan, ban them and delete an hour of their messages, and update the server settings"); await f.flush();
    const card = JSON.parse(String(f.fakeDb.prepare("SELECT body FROM calls WHERE method = 'PATCH' AND path LIKE ? ORDER BY seq DESC").get(`/api/v10/channels/${CHANNEL}/messages/%`)?.body));
    assert.equal(card.embeds.filter((embed: { description: string }) => embed.description.includes("Moderation:")).length, 3);
    assert.equal(f.database.prepare("SELECT state FROM discord_admin_requests").get()?.state, "applied");
    const settings = f.fakeDb.prepare("SELECT body FROM calls WHERE method = 'PATCH' AND path = ?").get(`/api/v10/guilds/${PROD_VARS.DISCORD_GUILD_ID}`);
    assert.deepEqual(JSON.parse(String(settings?.body)), { name: "Tiger Team", description: "Raid team", system_channel_id: CHANNEL, afk_channel_id: null, verification_level: 2, default_message_notifications: 1 });
  } finally { f.close(); }
});

test("partial failure reports completed operations and stops later operations", async () => {
  const f = fixture({ response: { operations: [
    { kind: "channel_topic", channel: "general", topic: "First" },
    { kind: "member_roles", member: "Rowan", role: "Visitor", mode: "give" },
    { kind: "channel_topic", channel: "raid", topic: "Must not run" },
  ] } });

  try {
    await f.mention();
    f.fakeDb.prepare("INSERT INTO state(key, value) VALUES (?, 'yes')").run(`role_failure:${MEMBER}`);
    await f.flush();
    const row = f.database.prepare("SELECT state, result FROM discord_admin_requests").get();
    assert.equal(row?.state, "failed");
    assert.match(String(row?.result), /^Done: change 1\. Change 2 may have changed settings; I could not confirm the result\. The bot does not have permission for that\. Later changes did not run\. Check Discord first\. Reply undo to check which changes can be reversed\.$/u);
    assert.equal(f.fakeDb.prepare("SELECT count(*) AS n FROM calls WHERE method = 'PATCH' AND path NOT LIKE '%/messages/%' AND body LIKE '%Must not run%'").get()?.n, 0);
  } finally { f.close(); }
});

test("D1 owns duty and character-role changes through both role checks", async () => {
  const duty = Object.keys(JSON.parse(PROD_VARS.DISCORD_DUTY_ROLE_IDS))[0];
  assert.ok(duty);

  const f = fixture({ response: { operations: [
    { kind: "member_roles", member: "Rowan", role: duty, mode: "give" },
    { kind: "member_roles", member: "Rowan", role: "warrior", mode: "remove" },
    { kind: "member_roles", member: "Rowan", role: "priest", mode: "give" },
    { kind: "member_roles", member: "Rowan", role: "healer", mode: "give" },
  ] } });

  try {
    f.database.prepare("INSERT INTO characters(member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Rowan', 'Main', 'warrior', 'protection', 'tank', 1)").run(MEMBER);
    await f.mention(); await f.flush();
    assert.equal(f.database.prepare("SELECT state FROM discord_admin_requests").get()?.state, "applied");
    assert.deepEqual(JSON.parse(String(f.database.prepare("SELECT duties FROM members WHERE id = ?").get(MEMBER)?.duties)), [duty]);
    assert.equal(f.database.prepare("SELECT count(*) AS n FROM member_discord_role_overrides").get()?.n, 0);
    await runTestEffect(f.env, runMemberRoleSync(f.env, NOW, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), MEMBER));
    await runTestEffect(f.env.DB, runRoleReconciliation(f.env, NOW, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit())));
    const member = await (await f.transport(`https://discord.com/api/v10/guilds/${f.env.DISCORD_GUILD_ID}/members/${MEMBER}`)).json();
    assert.ok(member.roles.includes(JSON.parse(PROD_VARS.DISCORD_CLASS_ROLE_IDS).priest));
    assert.ok(!member.roles.includes(JSON.parse(PROD_VARS.DISCORD_CLASS_ROLE_IDS).warrior));
    assert.ok(member.roles.includes(JSON.parse(PROD_VARS.DISCORD_RAID_ROLE_IDS).healer));
    assert.deepEqual({ ...f.database.prepare("SELECT class, spec, role FROM characters WHERE is_main = 1").get() }, { class: "priest", spec: "", role: "healer" });
    assert.ok(member.roles.includes(JSON.parse(PROD_VARS.DISCORD_DUTY_ROLE_IDS)[duty]));
  } finally { f.close(); }
});

test("a role promoted above the bot before the job runs cannot be changed", async () => {
  const f = fixture({ response: { kind: "role_update", role: "Visitor", mentionable: true } });

  try {
    await f.mention();
    const roles = await (await f.transport(`https://discord.com/api/v10/guilds/${f.env.DISCORD_GUILD_ID}/roles`)).json();
    f.state("admin_roles", roles.map((role: { name: string; position: number }) => role.name === "Visitor" ? { ...role, position: 101 } : role));
    await f.flush();
    assert.equal(f.database.prepare("SELECT state FROM discord_admin_requests").get()?.state, "failed");
    assert.equal(f.fakeDb.prepare("SELECT count(*) AS n FROM calls WHERE method = 'PATCH' AND path NOT LIKE '%/messages/%'").get()?.n, 0);
    const posts = f.fakeDb.prepare("SELECT body FROM calls WHERE method IN ('POST', 'PATCH') AND path LIKE ?").all(`/api/v10/channels/${CHANNEL}/messages%`).map(call => String(JSON.parse(String(call.body)).content));
    assert.ok(!posts.some(content => content.includes("Got it")));
    assert.ok(posts.some(content => content.includes("could not finish")));
  } finally { f.close(); }
});

test("a retry skips completed operations and does not repeat a create that may have been sent", async () => {
  for (const create of [false, true]) {
    const f = fixture({ response: { operations: [
      { kind: "channel_topic", channel: "general", topic: "Saved" },
      create ? { kind: "role_create", name: "Created once" } : { kind: "channel_topic", channel: "raid", topic: "Retry" },
    ] } });

    try {
      await f.mention();
      f.database.prepare("INSERT INTO discord_admin_steps(message_id, step, state) VALUES (?, 0, 'done'), (?, 1, 'running')").run(REQUEST, REQUEST);

      if (create) f.database.prepare("INSERT INTO discord_admin_effects (message_id, step, action, snapshot, done, state) VALUES (?, 1, 0, ?, 0, 'sending')").run(REQUEST, JSON.stringify({ kind: "create", path: `/guilds/${PROD_VARS.DISCORD_GUILD_ID}/roles`, read: `/guilds/${PROD_VARS.DISCORD_GUILD_ID}/roles`, method: "POST", before: null, after: {} }));
      await f.flush();
      assert.equal(f.database.prepare("SELECT state FROM discord_admin_requests").get()?.state, create ? "failed" : "applied");
      assert.equal(f.fakeDb.prepare("SELECT count(*) AS n FROM calls WHERE method = 'PATCH' AND path NOT LIKE '%/messages/%' AND body LIKE '%Saved%'").get()?.n, 0);
      assert.equal(f.fakeDb.prepare("SELECT count(*) AS n FROM calls WHERE method = 'POST' AND path LIKE '%/roles'").get()?.n, 0);

      if (create) assert.match(String(f.database.prepare("SELECT result FROM discord_admin_requests").get()?.result), /unknown result/u);
    } finally { f.close(); }
  }
});

test("the migration converts saved plans in the old format", async () => {
  for (const operation of [access, { kind: "channel_topic", channel: "general", topic: "Old card" }, { kind: "member_roles", member: "Rowan", role: "Raider", mode: "give" }]) {
    const f = fixture({ response: operation });

    try {
      await f.mention();
      const stored = JSON.parse(String(f.database.prepare("SELECT operation FROM discord_admin_requests").get()?.operation));
      const step = stored.steps[0];

      const legacy = Match.value(operation.kind).pipe(
        Match.when("member_roles", () => ({ kind: "member_roles", member: step.owner.before, rank: step.owner.rank, founding: step.owner.founding })),
        Match.when("channel_topic", () => ({ kind: "channel_topic", channel: step.channels[0], topic: "Old card" })),
        Match.orElse(() => ({ kind: "channel_permissions", channels: step.channels, roles: step.roles, permissions: ["view", "send", "history"], mode: "allow" })),
      );

      f.database.prepare("UPDATE discord_admin_requests SET operation = ?").run(JSON.stringify(legacy));
      const migration = readFileSync(new URL("../../../packages/core/migrations/040_discord_admin_operations.sql", import.meta.url), "utf8");
      f.database.exec(migration.slice(migration.indexOf("-- Keep cards")));
      await f.flush();
      assert.equal(f.database.prepare("SELECT state FROM discord_admin_requests").get()?.state, "applied");
    } finally { f.close(); }
  }
});

async function pressRequest(f: ReturnType<typeof fixture>, action: "undo" | "cancel", actorId: string, id: string, request: string, messageId: string) {
  const reply = await runPrepared(f.env, prepareBotRequestComponent({ id, type: 3, actorId, token: "test", channelId: CHANNEL,
    customId: await signCommandId("request", action, request, f.env.FORM_SECRET), messageId, values: new Map(), selectedValues: [],
  }, { env: f.env, transport: withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), now: NOW, context: { waitUntil() {} } }));

  return decodeReplyContent(await reply.json()).data.content;
}

test("the Undo button allows active officers and the GM and refuses members", async () => {
  for (const presser of ["requester", "other officer", "gm", "member"] as const) {
    const f = fixture({ response: { kind: "channel_create", name: "new-room", type: "text" } });

    const actor = Match.value(presser).pipe(
      Match.when("requester", () => OFFICER),
      Match.when("gm", () => "400000000000000077"),
      Match.orElse(() => "400000000000000078"),
    );

    try {
      if (presser !== "requester") f.database.prepare("INSERT INTO members(id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, '[]', ?)").run(actor, presser, Match.value(presser).pipe(
        Match.when("gm", () => "gm"),
        Match.when("member", () => "raider"),
        Match.orElse(() => "officer"),
      ), NOW);
      f.state(`member_roles:${actor}`, [presser === "gm" ? PROD_VARS.DISCORD_GM_ROLE_ID : JSON.parse(PROD_VARS.DISCORD_RANK_ROLE_IDS).officer]);
      await f.mention(); await f.flush();
      const created = String(f.database.prepare("SELECT resource_id FROM discord_admin_steps WHERE message_id = ?").get(REQUEST)?.resource_id);

      const text = await pressRequest(f, "undo", actor, "600000000000000009", REQUEST, f.replyOf(REQUEST));
      await f.flush();
      const deleted = f.fakeDb.prepare("SELECT count(*) AS n FROM calls WHERE method = 'DELETE' AND path = ?").get(`/api/v10/channels/${created}`)?.n;

      if (presser === "member") {
        assert.equal(text, "Only an active officer or the GM can undo a change.");
        assert.equal(deleted, 0);
        assert.equal(f.database.prepare("SELECT count(*) AS n FROM discord_admin_requests WHERE undo_of = ?").get(REQUEST)?.n, 0);
      } else {
        assert.equal(text, "I will check that Undo request and post the result here.", presser);
        assert.equal(deleted, 1, `${presser}: the created channel is deleted once`);
        assert.equal(f.database.prepare("SELECT state FROM discord_admin_requests WHERE undo_of = ?").get(REQUEST)?.state, "applied");
      }
    } finally { f.close(); }
  }
});

test("the Undo button refuses a wrong Done message, undoes once for repeated clicks, and is not shown for a change that cannot be undone", async () => {
  const f = fixture({ response: { kind: "channel_create", name: "new-room", type: "text" } });

  try {
    await f.mention(); await f.flush();
    const done = f.replyOf(REQUEST);
    const created = String(f.database.prepare("SELECT resource_id FROM discord_admin_steps WHERE message_id = ?").get(REQUEST)?.resource_id);

    assert.doesNotMatch(await pressRequest(f, "undo", OFFICER, "600000000000000011", REQUEST, "700000000000000099"), /I will check that Undo request/u, "a wrong Done message is refused");
    assert.equal(f.database.prepare("SELECT count(*) AS n FROM discord_admin_requests WHERE undo_of = ?").get(REQUEST)?.n, 0);

    for (const id of ["600000000000000012", "600000000000000012"]) {
      assert.equal(await pressRequest(f, "undo", OFFICER, id, REQUEST, done), "I will check that Undo request and post the result here.");
      await f.flush();
    }

    assert.equal(await pressRequest(f, "undo", OFFICER, "600000000000000013", REQUEST, done), "That change already has an undo request.", "a new press after the undo is refused with its reason");

    assert.equal(f.database.prepare("SELECT count(*) AS n FROM discord_admin_requests WHERE undo_of = ? AND state = 'applied'").get(REQUEST)?.n, 1, "repeated clicks undo once");
    assert.equal(f.fakeDb.prepare("SELECT count(*) AS n FROM calls WHERE method = 'DELETE' AND path = ?").get(`/api/v10/channels/${created}`)?.n, 1);
  } finally { f.close(); }

  const kick = fixture({ response: { kind: "member_kick", member: "Rowan" } });

  try {
    await kick.mention(); await kick.flush();
    const edits = kick.fakeDb.prepare("SELECT body FROM calls WHERE method = 'PATCH' AND path LIKE ?").all(`/api/v10/channels/${CHANNEL}/messages/%`);
    const reply = JSON.parse(String(edits.at(-1)?.body));
    assert.match(reply.content, /Done\./u);
    assert.deepEqual(reply.components, [], "a kick cannot be undone, so no Undo button");
  } finally { kick.close(); }
});

async function discordCommand(f: ReturnType<typeof fixture>, id: string, actorId: string, action: string, values: Record<string, string>) {
  const input = { id, actorId, token: "test", channelId: CHANNEL, name: "discord", path: ["discord", action], values: new Map(Object.entries(values)), users: {} };
  const response = await runTestEffect(f.env, handleOfficerDiscordCommand(input, { env: f.env, context: { waitUntil() {} }, transport: withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), now: NOW }));

  return decodeReplyContent(await response.json()).data.content;
}

test("/officer server access sets one role's level from the picked IDs through the normal apply, Undo and bot-log path", async () => {
  const ranks = decodeStringMap(JSON.parse(PROD_VARS.DISCORD_RANK_ROLE_IDS));
  const trial = decodeString(ranks.trial);
  const raid = "820000000000000001";
  const voice = "820000000000000099";
  const overwrite = (f: ReturnType<typeof fixture>, channel: string) => f.fakeDb.prepare("SELECT body FROM calls WHERE method = 'PUT' AND path = ? ORDER BY seq DESC").get(`/api/v10/channels/${channel}/permissions/${trial}`)?.body;

  for (const [level, allow, deny] of [["see", "66560", "0"], ["access", String(1024 + 2048 + 65536 + 64 + 16384 + 32768), "0"], ["hide", "0", "1024"]] as const) {
    const f = fixture();

    try {
      assert.equal(await discordCommand(f, "600000000000000101", OFFICER, "access", { channel: raid, role: trial, level }), "I will make that change and post the result here.", level);
      await f.flush();
      assert.equal(f.database.prepare("SELECT state FROM discord_admin_requests WHERE message_id = '600000000000000101'").get()?.state, "applied", level);
      assert.deepEqual(JSON.parse(String(overwrite(f, raid))), { type: 0, allow, deny }, level);
      const edits = f.fakeDb.prepare("SELECT body FROM calls WHERE method = 'PATCH' AND path LIKE ?").all(`/api/v10/channels/${CHANNEL}/messages/%`);
      const done = JSON.parse(String(edits.at(-1)?.body));
      assert.match(done.content, /Done\./u);
      assert.equal(done.components[0].components[0].label, "Undo");
      assert.equal(f.fakeDb.prepare("SELECT count(*) AS n FROM calls WHERE method = 'POST' AND path = ?").get(`/api/v10/channels/${PROD_VARS.DISCORD_BOT_LOG_CHANNEL_ID}/messages`)?.n, 1, `${level}: one bot-log line`);
    } finally { f.close(); }
  }

  const f = fixture();

  try {
    f.state("admin_channels", [{ id: raid, name: "raid", type: 0, parent_id: null, position: 1, permission_overwrites: [] }, { id: voice, name: "Raid Voice", type: 2, parent_id: null, position: 2, permission_overwrites: [] }]);
    await discordCommand(f, "600000000000000102", OFFICER, "access", { channel: voice, role: trial, level: "see" });
    await f.flush();
    assert.deepEqual(JSON.parse(String(overwrite(f, voice))), { type: 0, allow: String(1024 + 1048576), deny: "0" }, "voice see is view and connect");

    assert.equal(await discordCommand(f, "600000000000000103", OFFICER, "access", { channel: raid, role: PROD_VARS.DISCORD_GM_ROLE_ID, level: "see" }), "I cannot change the GM role (GM).");
    assert.equal(await discordCommand(f, "600000000000000104", OFFICER, "access", { channel: "820000000000000098", role: trial, level: "see" }), "That channel is not in this server.");
    assert.equal(await discordCommand(f, "600000000000000105", MEMBER, "access", { channel: raid, role: trial, level: "see" }), "Only an active officer or the GM can change Discord.");
    assert.equal(f.database.prepare("SELECT count(*) AS n FROM discord_admin_requests WHERE message_id IN ('600000000000000103', '600000000000000104', '600000000000000105')").get()?.n, 0, "refusals save no change");
  } finally { f.close(); }
});

test("the Undo button on an /officer server access result removes the overwrite it added", async () => {
  const f = fixture();
  const trial = decodeString(decodeStringMap(JSON.parse(PROD_VARS.DISCORD_RANK_ROLE_IDS)).trial);
  const id = "600000000000000121";

  try {
    await discordCommand(f, id, OFFICER, "access", { channel: "820000000000000001", role: trial, level: "see" });
    await f.flush();

    assert.equal(await pressRequest(f, "undo", OFFICER, "600000000000000122", id, f.replyOf(id)), "I will check that Undo request and post the result here.");
    await f.flush();
    assert.equal(f.database.prepare("SELECT state FROM discord_admin_requests WHERE undo_of = ?").get(id)?.state, "applied");
    assert.equal(f.fakeDb.prepare("SELECT count(*) AS n FROM calls WHERE method = 'DELETE' AND path = ?").get(`/api/v10/channels/820000000000000001/permissions/${trial}`)?.n, 1, "the overwrite the command added is removed");
  } finally { f.close(); }
});

test("/officer server access uses the picked IDs when two channels and two roles share names, and reset keeps unrelated bits", async () => {
  const f = fixture();
  const [firstChannel, secondChannel, firstRole, secondRole] = ["820000000000000071", "820000000000000072", "840000000000000071", "840000000000000072"];
  const puts = () => f.fakeDb.prepare("SELECT path, body FROM calls WHERE method = 'PUT' AND path LIKE '/api/v10/channels/%/permissions/%' ORDER BY seq").all().map(row => ({ path: String(row.path), body: JSON.parse(String(row.body)) }));

  try {
    f.state("admin_channels", [
      { id: firstChannel, name: "twin", type: 0, parent_id: null, position: 1, permission_overwrites: [] },
      { id: secondChannel, name: "twin", type: 0, parent_id: null, position: 2, permission_overwrites: [{ id: secondRole, type: 0, allow: String(1024 + 2048 + 8192), deny: String(64 + 1048576) }] },
    ]);
    f.state("admin_roles", [
      { id: PROD_VARS.DISCORD_GUILD_ID, name: "@everyone", managed: false, position: 0, permissions: "0" },
      { id: "840000000000000000", name: "Tiger Team", managed: true, position: 100, permissions: "8" },
      { id: JSON.parse(PROD_VARS.DISCORD_RANK_ROLE_IDS).officer, name: "Officer", managed: false, position: 90, permissions: "8" },
      { id: firstRole, name: "Twins", managed: false, position: 5, permissions: "0" },
      { id: secondRole, name: "Twins", managed: false, position: 5, permissions: "0" },
    ]);
    f.state(`overwrites:${secondChannel}`, [{ id: secondRole, type: 0, allow: String(1024 + 2048 + 8192), deny: String(64 + 1048576) }]);

    await discordCommand(f, "600000000000000131", OFFICER, "access", { channel: secondChannel, role: secondRole, level: "see" });
    await f.flush();
    assert.deepEqual(puts().map(call => call.path), [`/api/v10/channels/${secondChannel}/permissions/${secondRole}`], "only the picked channel and role get the PUT");
    assert.deepEqual(puts()[0]?.body, { type: 0, allow: String(1024 + 2048 + 8192 + 65536), deny: String(64 + 1048576) }, "see adds view and history and keeps the rest");

    await discordCommand(f, "600000000000000132", OFFICER, "access", { channel: secondChannel, role: secondRole, level: "reset" });
    await f.flush();
    assert.deepEqual(puts().map(call => call.path), Array(2).fill(`/api/v10/channels/${secondChannel}/permissions/${secondRole}`));
    assert.deepEqual(puts()[1]?.body, { type: 0, allow: "8192", deny: "0" }, "reset clears the level bits (view, post, react, voice) and keeps manage messages");
  } finally { f.close(); }
});

test("/officer server role-create makes a role with no permissions, and refuses a name a role already has", async () => {
  const f = fixture();

  try {
    assert.equal(await discordCommand(f, "600000000000000111", OFFICER, "role-create", { name: "Friends and Family" }), "I will make that change and post the result here.");
    await f.flush();
    const created = f.fakeDb.prepare("SELECT body FROM calls WHERE method = 'POST' AND path = ?").get(`/api/v10/guilds/${PROD_VARS.DISCORD_GUILD_ID}/roles`)?.body;
    assert.equal(JSON.parse(String(created)).name, "Friends and Family");
    assert.equal(JSON.parse(String(created)).permissions ?? "0", "0");
    assert.equal(await discordCommand(f, "600000000000000112", OFFICER, "role-create", { name: "raider" }), "A role named raider already exists. I did not create another one.");
  } finally { f.close(); }
});

test("levelFlags uses the live channel type", () => {
  assert.deepEqual(levelFlags("see", 0), { permissions: ["view", "history"], mode: "allow" });
  assert.deepEqual(levelFlags("see", 13), { permissions: ["view", "connect"], mode: "allow" });
  assert.deepEqual(levelFlags("access", 4), { permissions: ["view", "send", "history", "reactions", "embeds", "attachments", "connect", "speak"], mode: "allow" }, "a category gets text and voice flags");
  assert.deepEqual(levelFlags("hide", 2), { permissions: ["view"], mode: "deny" });
  assert.equal(levelFlags("reset", 0).mode, "reset");
});

test("an admin request refuses cancellation while applying or applied", async () => {
  const f = fixture();

  try {
    await f.mention();
    assert.match(await pressRequest(f, "cancel", OFFICER, "600000000000000002", REQUEST, f.replyOf(REQUEST)), /already started and cannot be cancelled/u);
    await f.flush();
    assert.match(await pressRequest(f, "cancel", OFFICER, "600000000000000002", REQUEST, f.replyOf(REQUEST)), /already started and cannot be cancelled/u);
    assert.equal(f.database.prepare("SELECT state FROM discord_admin_requests").get()?.state, "applied");
  } finally { f.close(); }
});

test("cancellation migration preserves requests, audit steps and foreign keys", async () => {
  const f = fixture();

  try {
    await f.mention(); await f.flush();
    f.database.exec("BEGIN; DROP TRIGGER cancel_discord_admin_request; DROP INDEX discord_admin_recent; DROP INDEX discord_admin_one_undo; ALTER TABLE discord_admin_requests DROP COLUMN undo_of; ALTER TABLE discord_admin_requests DROP COLUMN completed_at; ALTER TABLE discord_admin_requests DROP COLUMN log_job_id; ALTER TABLE discord_admin_requests DROP COLUMN settled_by_attempt;");
    f.database.exec(readFileSync(new URL("../../../packages/core/migrations/041_bot_request_cancel.sql", import.meta.url), "utf8"));
    f.database.exec("COMMIT");
    assert.equal(f.database.prepare("SELECT state FROM discord_admin_requests").get()?.state, "applied");
    assert.equal(f.database.prepare("SELECT count(*) AS n FROM discord_admin_steps").get()?.n, 1);
    assert.deepEqual(f.database.prepare("PRAGMA foreign_key_check").all(), []);
  } finally { f.close(); }
});

const UNDO = "500000000000000050";

async function undo(f: ReturnType<typeof fixture>) {
  await f.mention(UNDO, "undo that", { reply: f.replyOf(REQUEST) });
  await f.flush();

  return String(f.database.prepare("SELECT result FROM discord_admin_requests WHERE message_id = ?").get(UNDO)?.result);
}

async function discordValue(f: ReturnType<typeof fixture>, path: string) {
  return (await f.transport(`https://discord.com/api/v10${path}`)).json();
}

test("undo restores every channel, role, member and guild field exactly", async () => {
  const operations: DiscordAdminOperation[] = [
    { kind: "channel_topic", channel: "general", topic: "Changed" },
    { kind: "channel_rename", channel: "general", name: "renamed" },
    { kind: "channel_move", channel: "general", parent: "Officer Rooms", position: 5 },
    { kind: "role_update", role: "Visitor", name: "Guest", color: 123, hoist: true, mentionable: true, add_permissions: ["view"], remove_permissions: ["send"] },
    { kind: "member_roles", member: "Rowan", role: "Visitor", mode: "give" },
    { kind: "member_roles", member: "Rowan", role: "Visitor", mode: "remove" },
    { kind: "member_nickname", member: "Rowan", nickname: "Row" },
    { kind: "member_timeout", member: "Rowan", minutes: 10 },
    { kind: "guild_settings", name: "New server", description: "New description", system_channel: "raid", afk_channel: "raid", verification_level: 2, default_notifications: 1 },
  ];

  for (const operation of operations) {
    const f = fixture({ response: operation });

    try {
      f.state(`member_roles:${MEMBER}`, ["840000000000000001"]);
      f.state(`member_fields:${MEMBER}`, { nick: "Before", communication_disabled_until: "2026-10-06T02:00:00.000Z" });
      f.fakeDb.prepare("INSERT INTO state(key, value) VALUES (?, ?)").run(`topic:${CHANNEL}`, "Old topic");
      const guild = `/guilds/${f.env.DISCORD_GUILD_ID}`;
      const before = { channel: await discordValue(f, `/channels/${CHANNEL}`), roles: await discordValue(f, `${guild}/roles`), member: await discordValue(f, `${guild}/members/${MEMBER}`), guild: await discordValue(f, guild) };
      await f.mention(); await f.flush();
      assert.equal(f.database.prepare("SELECT state FROM discord_admin_requests WHERE message_id = ?").get(REQUEST)?.state, "applied", operation.kind);
      assert.match(await undo(f), /Restored the old values/u, operation.kind);
      const after = { channel: await discordValue(f, `/channels/${CHANNEL}`), roles: await discordValue(f, `${guild}/roles`), member: await discordValue(f, `${guild}/members/${MEMBER}`), guild: await discordValue(f, guild) };
      before.channel.guild_id = f.env.DISCORD_GUILD_ID;
      assert.deepEqual(after, before, operation.kind);
    } finally { f.close(); }
  }
});

test("undo restores absent and existing role and member overwrites", async () => {
  for (const mode of ["allow", "deny", "reset"] as const) {
    const f = fixture({ response: { kind: "channel_permissions", channels: ["general"], roles: ["Visitor"], members: ["Rowan"], permissions: ["view"], mode } });

    try {
      const before = [{ id: "840000000000000001", type: 0, allow: "2048", deny: "1024" }];
      f.state(`overwrites:${CHANNEL}`, before);
      await f.mention(); await f.flush();
      assert.match(await undo(f), /Restored/u);
      assert.deepEqual((await discordValue(f, `/channels/${CHANNEL}`)).permission_overwrites, before);
    } finally { f.close(); }
  }
});

test("undo restores D1 ranks, founding marks, duties and main characters", async () => {
  for (const role of ["Raider", "Founding Member", "raid_lead", "Warrior"]) {
    for (const existing of role === "Warrior" ? [false] : [false, true]) {
      const f = fixture({ response: { kind: "member_roles", member: "Rowan", role, mode: "give" } });

      try {
        f.database.prepare("INSERT INTO characters(member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Rowan', 'Main', 'warrior', 'fury', 'melee', 1)").run(MEMBER);
        const characterRole = JSON.parse(PROD_VARS.DISCORD_CLASS_ROLE_IDS).warrior;

        if (existing) f.database.prepare("INSERT INTO member_discord_role_overrides (member_id, role_id, mode, set_by, set_at) VALUES (?, ?, 'remove', ?, ?)").run(MEMBER, characterRole, OFFICER, "2026-10-01T00:00:00.000Z");
        const before = f.database.prepare("SELECT rank, founding, duties, rank_set_by, rank_set_at FROM members WHERE id = ?").get(MEMBER);
        const characters = f.database.prepare("SELECT * FROM characters").all();
        const overrides = f.database.prepare("SELECT * FROM member_discord_role_overrides").all();
        await f.mention(); await f.flush();
        assert.match(await undo(f), /Restored/u, role);
        assert.deepEqual(f.database.prepare("SELECT rank, founding, duties, rank_set_by, rank_set_at FROM members WHERE id = ?").get(MEMBER), before);
        assert.deepEqual(f.database.prepare("SELECT * FROM member_discord_role_overrides").all(), overrides);
        assert.deepEqual(f.database.prepare("SELECT * FROM characters").all(), characters);
      } finally { f.close(); }
    }
  }
});

test("undo reverses steps in order, including renamed resources created by the request", async () => {
  const f = fixture({ response: { operations: [
    { kind: "channel_create", name: "new-room", type: "text" },
    { kind: "channel_rename", channel: "new-room", name: "renamed-room" },
    { kind: "role_create", name: "New role" },
    { kind: "role_update", role: "New role", name: "New name" },
    { kind: "channel_topic", channel: "general", topic: "First" },
    { kind: "channel_topic", channel: "general", topic: "Second" },
  ] } });

  try {
    await f.mention(); await f.flush();
    const result = await undo(f);
    assert.equal(result.match(/Restored the old values|Deleted the new (?:channel|role)/gu)?.length, 6, result);
    assert.match(result, /Deleted the new channel/u, "an undone create says what it deleted");
    assert.match(result, /Deleted the new role/u);
    assert.equal((await discordValue(f, `/channels/${CHANNEL}`)).topic, null);
    assert.ok(!(await discordValue(f, `/guilds/${f.env.DISCORD_GUILD_ID}/channels`)).some((channel: { name: string }) => /room/u.test(channel.name)));
    assert.ok(!(await discordValue(f, `/guilds/${f.env.DISCORD_GUILD_ID}/roles`)).some((role: { name: string }) => role.name.startsWith("New")));
    assert.equal(f.database.prepare("SELECT undo_of FROM discord_admin_requests WHERE message_id = ?").get(UNDO)?.undo_of, REQUEST);
  } finally { f.close(); }
});

test("a changed value skips its whole step and does not stop independent steps", async () => {
  const f = fixture({ response: { operations: [{ kind: "channel_topic", channel: "general", topic: "First" }, { kind: "channel_topic", channel: "raid", topic: "Second" }] } });

  try {
    await f.mention(); await f.flush();
    f.fakeDb.prepare("UPDATE state SET value = ? WHERE key = ?").run("Newer change", `topic:${CHANNEL}`);
    const result = await undo(f);
    assert.match(result, /value changed/u);
    assert.match(result, /Restored/u);
    assert.equal((await discordValue(f, `/channels/${CHANNEL}`)).topic, "Newer change");
    assert.equal((await discordValue(f, "/channels/820000000000000001")).topic, null);
  } finally { f.close(); }
});

test("undo of a given Discord role removes only that role and keeps a newer one", async () => {
  const f = fixture({ response: { kind: "member_roles", member: "Rowan", role: "Visitor", mode: "give" } });

  try {
    await f.mention(); await f.flush();
    f.state("admin_roles", [...await discordValue(f, `/guilds/${f.env.DISCORD_GUILD_ID}/roles`), { id: "840000000000000009", name: "Newer role", managed: false, position: 5, permissions: "0" }]);
    f.state(`member_roles:${MEMBER}`, ["840000000000000001", "840000000000000009"]);
    assert.match(await undo(f), /Restored/u);
    assert.deepEqual((await discordValue(f, `/guilds/${f.env.DISCORD_GUILD_ID}/members/${MEMBER}`)).roles, ["840000000000000009"]);
    assert.ok(!f.fakeDb.prepare("SELECT body FROM calls WHERE method = 'PATCH' AND path LIKE ?").all(`%/members/${MEMBER}`).length);
  } finally { f.close(); }
});

test("a role removed again after the change is not given back", async () => {
  const f = fixture({ response: { kind: "member_roles", member: "Rowan", role: "Visitor", mode: "give" } });

  try {
    await f.mention(); await f.flush();
    f.state("admin_roles", [...await discordValue(f, `/guilds/${f.env.DISCORD_GUILD_ID}/roles`), { id: "840000000000000009", name: "Newer role", managed: false, position: 5, permissions: "0" }]);
    f.state(`member_roles:${MEMBER}`, ["840000000000000009"]);
    assert.match(await undo(f), /value changed/u);
    assert.deepEqual((await discordValue(f, `/guilds/${f.env.DISCORD_GUILD_ID}/members/${MEMBER}`)).roles, ["840000000000000009"]);
  } finally { f.close(); }
});

test("new D1 role choices survive undo", async () => {
  for (const role of ["Raider", "Warrior", "raid_lead"]) {
    const f = fixture({ response: { kind: "member_roles", member: "Rowan", role, mode: "give" } });

    try {
      f.database.prepare("INSERT INTO characters(member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Rowan', 'Main', 'warrior', 'fury', 'melee', 1)").run(MEMBER);
      await f.mention(); await f.flush();

      if (role === "Raider") f.database.prepare("UPDATE members SET rank = 'reserve' WHERE id = ?").run(MEMBER);
      else if (role === "raid_lead") f.database.prepare("UPDATE members SET duties = '[]' WHERE id = ?").run(MEMBER);
      else f.database.prepare("UPDATE characters SET class = 'mage', spec = 'frost', role = 'ranged'").run();
      const before = f.database.prepare("SELECT rank, duties FROM members WHERE id = ?").get(MEMBER);
      assert.match(await undo(f), /value changed/u, role);
      assert.deepEqual(f.database.prepare("SELECT rank, duties FROM members WHERE id = ?").get(MEMBER), before);
    } finally { f.close(); }
  }
});

test("irreversible changes are skipped without Discord writes", async () => {
  for (const operation of [
    { kind: "channel_delete", channel: "barrens" }, { kind: "role_delete", role: "Visitor" },
    { kind: "member_kick", member: "Rowan" }, { kind: "member_ban", member: "Rowan", delete_message_seconds: 0 },
  ]) {
    const f = fixture({ response: operation });

    try {
      await f.mention(); await f.flush();
      const before = Number(f.fakeDb.prepare("SELECT MAX(seq) AS n FROM calls").get()?.n);
      assert.match(await undo(f), /cannot be undone|no longer exists/u);
      assert.equal(f.fakeDb.prepare("SELECT count(*) AS n FROM calls WHERE seq > ? AND method <> 'GET' AND path NOT LIKE '%/messages%' AND path NOT LIKE '%/typing'").get(before)?.n, 0);
    } finally { f.close(); }
  }
});

test("a failed undo does not block a top-level undo of the original change, and an applied undo still blocks a second one", async () => {
  const f = fixture({ response: { kind: "channel_create", name: "new-room", type: "text" } });

  try {
    await f.mention(); await f.flush();
    const created = String(f.database.prepare("SELECT resource_id FROM discord_admin_steps WHERE message_id = ?").get(REQUEST)?.resource_id);
    const deletes = () => f.fakeDb.prepare("SELECT count(*) AS n FROM calls WHERE method = 'DELETE' AND path = ?").get(`/api/v10/channels/${created}`)?.n;

    await f.mention("500000000000000061", "undo my last change", { reply: f.replyOf(REQUEST) });
    f.database.prepare("UPDATE members SET rank = 'member' WHERE id = ?").run(OFFICER);
    await f.flush();
    assert.equal(f.database.prepare("SELECT state FROM discord_admin_requests WHERE message_id = '500000000000000061'").get()?.state, "failed");
    assert.equal(deletes(), 0);

    f.database.prepare("UPDATE members SET rank = 'officer' WHERE id = ?").run(OFFICER);
    await f.mention("500000000000000062", "undo my last change", { reply: f.replyOf(REQUEST) }); await f.flush();
    const retry = f.database.prepare("SELECT state, undo_of FROM discord_admin_requests WHERE message_id = '500000000000000062'").get();
    assert.deepEqual({ ...retry }, { state: "applied", undo_of: REQUEST });
    assert.equal(deletes(), 1);

    await f.mention("500000000000000063", "undo my last change", { reply: f.replyOf(REQUEST) }); await f.flush();
    assert.equal(f.database.prepare("SELECT count(*) AS n FROM discord_admin_requests WHERE message_id = '500000000000000063'").get()?.n, 0);
    assert.equal(f.database.prepare("SELECT reason FROM bot_requests WHERE message_id = '500000000000000063'").get()?.reason, "discord_admin_reason:That change already has an undo request.");
    assert.equal(deletes(), 1);
  } finally { f.close(); }
});

test("failure and undo replies say what changed, in plain words", async () => {
  const create = fixture({ response: { kind: "channel_create", name: "new-room", type: "text" } });

  try {
    await create.mention(); await create.flush();
    assert.equal(await undo(create), "Undid the change. Deleted the new channel.", "one step: no step label, no second mention of the requester");
  } finally { create.close(); }

  const failed = fixture({ response: { kind: "member_roles", member: "Rowan", role: "Visitor", mode: "give" } });

  try {
    await failed.mention();
    failed.fakeDb.prepare("INSERT INTO state(key, value) VALUES (?, 'yes')").run(`role_failure:${MEMBER}`);
    await failed.flush();
    const uncertain = "Change 1 may have changed settings; I could not confirm the result. The bot does not have permission for that. Later changes did not run. Check Discord first. Reply undo to check which changes can be reversed.";
    assert.equal(failed.database.prepare("SELECT result FROM discord_admin_requests").get()?.result, uncertain);
    const replies = failed.fakeDb.prepare("SELECT body FROM calls WHERE method IN ('POST', 'PATCH') AND path LIKE ?").all(`/api/v10/channels/${CHANNEL}/messages%`).map(row => String(JSON.parse(String(row.body)).content));
    assert.ok(replies.some(content => content.endsWith(`I could not finish that Discord change. ${uncertain}`)), replies.join("\n"));
    assert.ok(!replies.some(content => /HTTP \d{3}|partly changed/u.test(content)), "no HTTP code and no false partial-change warning");
  } finally { failed.close(); }
});

test("a failure reply never claims nothing changed while a journal row is done or unconfirmed", async () => {
  const f = fixture();

  try {
    for (const id of ["700000000000000001", "700000000000000002", "700000000000000003"]) {
      f.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, 'Officer', ?, 'test', ?, ?)").run(id, OFFICER, CHANNEL, NOW, NOW.slice(0, 10));
      f.database.prepare("INSERT INTO discord_admin_requests (message_id, requester_id, channel_id, operation, created_at, expires_at) VALUES (?, ?, ?, '{}', ?, ?)").run(id, OFFICER, CHANNEL, NOW, NOW);
    }

    const effect = (id: string, step: number, action: number, done: number) => f.database.prepare("INSERT INTO discord_admin_effects (message_id, step, action, snapshot, done, state) VALUES (?, ?, ?, '{}', ?, ?)").run(id, step, action, done, done === 1 ? "applied" : "sending");
    const refused = "The bot does not have permission for that.";

    assert.equal(await runTestEffect(f.env, failureResult("700000000000000001", refused, { undo: false })), `Nothing was changed. ${refused}`, "a preflight 403 with no journal row changed nothing");

    effect("700000000000000001", 0, 0, 0);
    assert.equal(await runTestEffect(f.env, failureResult("700000000000000001", refused, { undo: false })), `Change 1 may have changed settings; I could not confirm the result. ${refused} Later changes did not run. Check Discord first. Reply undo to check which changes can be reversed.`);

    effect("700000000000000002", 0, 0, 1);
    effect("700000000000000002", 0, 1, 0);
    assert.equal(await runTestEffect(f.env, failureResult("700000000000000002", refused, { undo: false })), `Change 1 changed some settings before it stopped. Change 1 may have changed settings; I could not confirm the result. ${refused} Later changes did not run. Check Discord first. Reply undo to check which changes can be reversed.`);

    f.database.prepare("INSERT INTO discord_admin_undo_effects (message_id, step, action, state) VALUES ('700000000000000003', 0, 0, 'done')").run();
    assert.equal(await runTestEffect(f.env, failureResult("700000000000000003", refused, { undo: true })), `Change 1 changed some settings before it stopped. ${refused} Later changes did not run.`);
  } finally { f.close(); }
});

test("an undo whose second change is refused reports the change it already made", async () => {
  const f = fixture({ response: { operations: [
    { kind: "member_roles", member: "Rowan", role: "Visitor", mode: "give" },
    { kind: "channel_topic", channel: "general", topic: "New" },
  ] } });

  try {
    await f.mention(); await f.flush();
    f.fakeDb.prepare("INSERT INTO state(key, value) VALUES (?, 'yes')").run(`role_failure:${MEMBER}`);
    await f.mention(UNDO, "undo that", { reply: f.replyOf(REQUEST) }); await f.flush();
    const row = f.database.prepare("SELECT state, result FROM discord_admin_requests WHERE message_id = ?").get(UNDO);
    assert.equal(row?.state, "failed");
    assert.equal(row?.result, "Done: change 2. Change 1 may have changed settings; I could not confirm the result. The bot does not have permission for that. Later changes did not run. Check Discord first.");
  } finally { f.close(); }
});

test("an undo that skips every step does not say it undid the change", async () => {
  const f = fixture({ response: { kind: "member_kick", member: "Rowan" } });

  try {
    await f.mention(); await f.flush();
    assert.equal(await undo(f), "Nothing was undone in the change. This action cannot be undone. Skipped this step.");
  } finally { f.close(); }
});

test("created channels and roles are kept after a rename, a member message or a thread", async () => {
  for (const change of ["rename-channel", "rename-role", "message", "thread"]) {
    const role = change === "rename-role";
    const f = fixture({ response: role ? { kind: "role_create", name: "New role" } : { kind: "channel_create", name: "new-room", type: "text" } });

    try {
      await f.mention(); await f.flush();
      const resource = String(f.database.prepare("SELECT resource_id FROM discord_admin_steps WHERE message_id = ?").get(REQUEST)?.resource_id);
      const path = role ? `/guilds/${f.env.DISCORD_GUILD_ID}/roles/${resource}` : `/channels/${resource}`;

      if (change.startsWith("rename")) await f.transport(`https://discord.com/api/v10${path}`, { method: "PATCH", body: JSON.stringify({ name: "Changed by a member" }) });
      else if (change === "message") f.state(`admin_messages:${resource}`, [{ id: "700000000000000001", author: { bot: false } }]);
      else f.state("admin_threads", { threads: [{ parent_id: resource }] });
      assert.match(await undo(f), /Skipped/u);
      assert.equal(f.fakeDb.prepare("SELECT count(*) AS n FROM calls WHERE method = 'DELETE' AND path = ?").get(`/api/v10${path}`)?.n, 0);
    } finally { f.close(); }
  }
});

test("undo enforces officer access, the seven-day limit, and no undo of an undo", async () => {
  for (const condition of ["member", "expired", "undo", "left", "late-job", "demoted"]) {
    const f = fixture({ response: { kind: "channel_topic", channel: "general", topic: "New" } });

    try {
      await f.mention(); await f.flush();

      if (condition === "undo") {
        await undo(f);
        await f.mention("500000000000000051", "undo that", { reply: f.replyOf(UNDO) });
        assert.match(String(f.database.prepare("SELECT reason FROM bot_requests WHERE message_id = '500000000000000051'").get()?.reason), /Ask for the change again/u);
        await f.mention("500000000000000052", "undo that", { reply: f.replyOf(REQUEST) });
        assert.equal(f.database.prepare("SELECT reason FROM bot_requests WHERE message_id = '500000000000000052'").get()?.reason, "discord_admin_reason:That change already has an undo request.");
      } else if (condition === "left" || condition === "late-job" || condition === "demoted") {
        await f.mention(UNDO, "undo that", { reply: f.replyOf(REQUEST) });

        if (condition === "left") f.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, OFFICER);
        else if (condition === "demoted") f.database.prepare("UPDATE members SET rank = 'member' WHERE id = ?").run(OFFICER);
        await f.flush(condition === "late-job" ? "2026-10-13T02:00:00.000Z" : NOW);
        assert.equal(f.database.prepare("SELECT state FROM discord_admin_requests WHERE message_id = ?").get(UNDO)?.state, "failed");
      } else {
        await f.mention(UNDO, "undo that", condition === "member" ? { author: MEMBER, reply: f.replyOf(REQUEST) } : { now: "2026-10-12T02:00:00.000Z", reply: f.replyOf(REQUEST) });
        assert.equal(f.database.prepare("SELECT state FROM bot_requests WHERE message_id = ?").get(UNDO)?.state, "refused");
      }

      if (condition !== "undo") assert.equal((await discordValue(f, `/channels/${CHANNEL}`)).topic, "New");
    } finally { f.close(); }
  }
});

test("recent admin changes identify each requester and a duplicate cannot undo twice", async () => {
  const f = fixture({ response: { kind: "channel_topic", channel: "general", topic: "New" } });

  try {
    await f.mention(); await f.flush();
    f.database.prepare("UPDATE members SET rank = 'officer' WHERE id = ?").run(MEMBER);
    await f.mention("500000000000000002", "Change topic", { author: MEMBER }); await f.flush();
    const tools = discordReadTools(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), OFFICER);
    const history = effectTools(f.env, tools).find(tool => tool.definition.function.name === "recent_admin_changes");

    assert.ok(history);
    const { changes } = Schema.decodeUnknownSync(Schema.Struct({ changes: Schema.Array(Schema.Struct({ changeId: Schema.String, requester: Schema.String })) }))(JSON.parse(await runPure(history.run("{}"))));

    assert.deepEqual(changes, [{ changeId: "500000000000000002", requester: MEMBER }, { changeId: REQUEST, requester: OFFICER }]);
    await f.mention(UNDO, "undo my last change", { reply: f.replyOf(REQUEST) }); await f.flush();
    assert.equal(f.database.prepare("SELECT undo_of FROM discord_admin_requests WHERE message_id = ?").get(UNDO)?.undo_of, REQUEST);
    await f.mention(UNDO, "undo my last change", { reply: f.replyOf(REQUEST) }); await f.flush();
    assert.equal(f.database.prepare("SELECT count(*) AS n FROM discord_admin_requests WHERE undo_of = ?").get(REQUEST)?.n, 1);
  } finally { f.close(); }
});

test("admin log has one post per result, a reply link, no controls, and no pings", async () => {
  const f = fixture({ response: { kind: "channel_topic", channel: "general", topic: "New" } });

  try {
    await f.mention(); await f.flush(); await undo(f);
    const calls = f.fakeDb.prepare("SELECT body FROM calls WHERE method = 'POST' AND path = ?").all(`/api/v10/channels/${PROD_VARS.DISCORD_BOT_LOG_CHANNEL_ID}/messages`);
    assert.equal(calls.length, 2);

    for (const call of calls) {
      const body = JSON.parse(String(call.body));
      assert.deepEqual(body.allowed_mentions, { parse: [] });
      assert.equal(body.components, undefined);
      assert.match(body.content, /^<@\d+>\n[^\n]+\n(?:Applied|Undo finished): /u);
      assert.match(body.content, /https:\/\/discord.com\/channels\/\d+\/\d+\/\d+/u);
    }

    const job = await f.loadJob(`discord-admin:${UNDO}`);
    await f.runAdmin(job, f.transport, NOW);
    await f.flush();
    assert.equal(f.fakeDb.prepare("SELECT count(*) AS n FROM calls WHERE method = 'POST' AND path = ?").get(`/api/v10/channels/${PROD_VARS.DISCORD_BOT_LOG_CHANNEL_ID}/messages`)?.n, 2);
  } finally { f.close(); }
});

test("a failed request logs its fallback reply and can undo its completed writes", async () => {
  const f = fixture({ response: { operations: [{ kind: "channel_topic", channel: "general", topic: "New" }, { kind: "member_roles", member: "Rowan", role: "Visitor", mode: "give" }] } });

  try {
    f.fakeDb.prepare("INSERT INTO state(key, value) VALUES (?, 'yes')").run(`role_failure:${MEMBER}`);
    await f.mention(); await f.flush();
    assert.equal(f.database.prepare("SELECT state FROM discord_admin_requests WHERE message_id = ?").get(REQUEST)?.state, "failed");
    const logs = f.fakeDb.prepare("SELECT body FROM calls WHERE method = 'POST' AND path = ? ORDER BY seq").all(`/api/v10/channels/${PROD_VARS.DISCORD_BOT_LOG_CHANNEL_ID}/messages`).map(call => String(JSON.parse(String(call.body)).content));
    assert.equal(logs.length, 2);
    assert.match(logs[0] ?? "", /Applied/u);
    assert.match(logs[1] ?? "", /Failed/u);
    assert.match(await undo(f), /Restored/u);
    assert.equal((await discordValue(f, `/channels/${CHANNEL}`)).topic, null);
  } finally { f.close(); }
});

test("a failure before acknowledgment gets a log link to the posted result", async () => {
  const f = fixture();

  try {
    await f.mention();
    f.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, OFFICER);
    await f.flush();
    const reply = f.replyOf(REQUEST);
    assert.match(reply, /^\d{17,20}$/u);
    const log = JSON.parse(String(f.fakeDb.prepare("SELECT body FROM calls WHERE method = 'POST' AND path = ?").get(`/api/v10/channels/${PROD_VARS.DISCORD_BOT_LOG_CHANNEL_ID}/messages`)?.body));
    assert.ok(log.content.includes(`/${reply}`));
    assert.match(log.content, /Failed/u);
  } finally { f.close(); }
});

test("undo recovers a restore that finished before its journal marker", async () => {
  for (const create of [false, true]) {
    const f = fixture({ response: create ? { kind: "role_create", name: "New role" } : { kind: "channel_topic", channel: "general", topic: "New" } });

    try {
      await f.mention(); await f.flush(); await undo(f);
      const before = Number(f.fakeDb.prepare("SELECT MAX(seq) AS n FROM calls").get()?.n);
      f.database.prepare("UPDATE discord_admin_requests SET state = 'applying' WHERE message_id = ?").run(UNDO);
      f.database.prepare("DELETE FROM discord_admin_steps WHERE message_id = ?").run(UNDO);
      f.database.prepare("UPDATE discord_admin_undo_effects SET state = 'running' WHERE message_id = ?").run(UNDO);
      const job = await f.loadJob(`discord-admin:${UNDO}`);
      f.database.prepare("UPDATE jobs SET state = 'created' WHERE id = ?").run(job.id);
      await f.runAdmin(job, f.transport, NOW);
      assert.equal(String(f.database.prepare("SELECT result FROM discord_admin_requests WHERE message_id = ?").get(UNDO)?.result), create ? "Undid the change. Deleted the new role." : "Undid the change. Restored the old values.");
      assert.equal(f.fakeDb.prepare("SELECT count(*) AS n FROM calls WHERE seq > ? AND method <> 'GET' AND path NOT LIKE '%/messages%' AND path NOT LIKE '%/typing'").get(before)?.n, 0);
    } finally { f.close(); }
  }
});

test("a partial overwrite edit skips the complete undo step", async () => {
  const f = fixture();

  try {
    await f.mention(); await f.flush();
    const current = await discordValue(f, `/channels/${CHANNEL}`);
    const changed = current.permission_overwrites.map((item: { id: string; type: number; allow: string; deny: string }, index: number) => index === 0 ? { ...item, allow: "1" } : item);
    f.state(`overwrites:${CHANNEL}`, changed);
    assert.match(await undo(f), /value changed/u);
    assert.deepEqual((await discordValue(f, `/channels/${CHANNEL}`)).permission_overwrites, changed);
    assert.equal(f.fakeDb.prepare("SELECT count(*) AS n FROM calls WHERE method = 'DELETE' AND path LIKE '%/permissions/%'").get()?.n, 0);
  } finally { f.close(); }
});

test("old changes without saved values are skipped and empty history is refused", async () => {
  const f = fixture();

  try {
    await f.mention(UNDO, "undo that", { reply: f.replyOf(REQUEST) });
    assert.match(String(f.database.prepare("SELECT reason FROM bot_requests WHERE message_id = ?").get(UNDO)?.reason), /could not find/u);
    await f.mention(); await f.flush();
    f.database.prepare("DELETE FROM bot_requests WHERE message_id = ?").run(UNDO);
    f.database.prepare("DELETE FROM jobs WHERE id = ?").run(`bot-plan:${UNDO}`);
    f.database.prepare("DELETE FROM discord_admin_effects").run();
    assert.match(await undo(f), /No saved values/u);
  } finally { f.close(); }
});

test("a log queue send failure is recovered without a duplicate line", async () => {
  const f = fixture();

  try {
    const sending = f.env.JOBS;
    assert.ok(sending);
    let fail = true;
    Object.assign(f.env, { JOBS: { async send(job: { id: string }) {
      if (fail && job.id.startsWith("discord-admin-log:")) { fail = false; throw new Error("Synthetic queue failure"); }

      await sending.send(job);
    } } });
    await f.mention();
    await assert.rejects(f.flush(), /Synthetic queue failure/u);
    const later = "2026-10-05T02:03:00.000Z";
    await runTestEffect(f.env, runDiscordAdminMaintenance(f.env, later, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit())));
    await f.flush(later);
    assert.equal(f.fakeDb.prepare("SELECT count(*) AS n FROM calls WHERE method = 'POST' AND path = ?").get(`/api/v10/channels/${PROD_VARS.DISCORD_BOT_LOG_CHANNEL_ID}/messages`)?.n, 1);
  } finally { f.close(); }
});

test("another officer can undo after an earlier undo lost access before it ran", async () => {
  const f = fixture({ response: { kind: "channel_topic", channel: "general", topic: "New" } });

  try {
    await f.mention(); await f.flush();
    await f.mention(UNDO, "undo that", { reply: f.replyOf(REQUEST) });
    f.database.prepare("UPDATE members SET rank = 'member' WHERE id = ?").run(OFFICER);
    f.database.prepare("UPDATE members SET rank = 'officer' WHERE id = ?").run(MEMBER);
    f.state(`member_roles:${MEMBER}`, [JSON.parse(PROD_VARS.DISCORD_RANK_ROLE_IDS).officer]);
    await f.flush();
    await f.mention("500000000000000051", "undo", { author: MEMBER, reply: f.replyOf(REQUEST) }); await f.flush();
    assert.equal(f.database.prepare("SELECT state FROM discord_admin_requests WHERE message_id = '500000000000000051'").get()?.state, "applied");
    assert.equal((await discordValue(f, `/channels/${CHANNEL}`)).topic, null);
  } finally { f.close(); }
});

test("maintenance adds no late log line for older changes and edits no reply again", async () => {
  for (const setting of ["older", "no-log-channel"]) {
    const f = fixture({ response: { kind: "channel_topic", channel: "general", topic: "New" } });

    try {
      if (setting === "no-log-channel") Object.assign(f.env, { DISCORD_BOT_LOG_CHANNEL_ID: undefined });
      await f.mention(); await f.flush();

      if (setting === "older") f.database.prepare("UPDATE discord_admin_requests SET completed_at = NULL, log_job_id = NULL").run();
      const before = Number(f.fakeDb.prepare("SELECT MAX(seq) AS n FROM calls").get()?.n);

      for (const later of ["2026-10-05T02:03:00.000Z", "2026-10-05T02:06:00.000Z"]) {
        await runTestEffect(f.env, runDiscordAdminMaintenance(f.env, later, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit())));
        await f.flush(later);
      }

      assert.equal(f.fakeDb.prepare("SELECT count(*) AS n FROM calls WHERE seq > ?").get(before)?.n, 0, setting);
    } finally { f.close(); }
  }
});

test("Undo controls are cleared once after an Undo or after seven days", async () => {
  for (const end of ["undo", "expired"] as const) {
    const f = fixture({ response: { kind: "channel_topic", channel: "general", topic: "New" } });

    try {
      await f.mention(); await f.flush();
      const reply = f.replyOf(REQUEST);
      const now = end === "expired" ? "2026-10-13T02:00:00.000Z" : NOW;

      if (end === "undo") { await f.mention(UNDO, "undo that", { reply: f.replyOf(REQUEST) }); await f.flush(); }
      else { await runTestEffect(f.env, runDiscordAdminMaintenance(f.env, now, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()))); await f.flush(now); }

      const cleared = () => f.fakeDb.prepare("SELECT body FROM calls WHERE method = 'PATCH' AND path = ? ORDER BY seq DESC LIMIT 1").get(`/api/v10/channels/${CHANNEL}/messages/${reply}`);
      const payload = JSON.parse(String(cleared()?.body));
      assert.deepEqual(payload.components, [], end);
      assert.equal(payload.content, undefined, "the Done text is kept");
      assert.equal(f.database.prepare("SELECT state FROM jobs WHERE id = ?").get(`discord-admin-controls:${REQUEST}`)?.state, "done");
      const before = f.fakeDb.prepare("SELECT COUNT(*) AS n FROM calls WHERE method = 'PATCH' AND path = ?").get(`/api/v10/channels/${CHANNEL}/messages/${reply}`)?.n;
      await runTestEffect(f.env, runDiscordAdminMaintenance(f.env, now, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()))); await f.flush(now);
      assert.equal(f.fakeDb.prepare("SELECT COUNT(*) AS n FROM calls WHERE method = 'PATCH' AND path = ?").get(`/api/v10/channels/${CHANNEL}/messages/${reply}`)?.n, before);
    } finally { f.close(); }
  }
});

test("a created role is kept when its settings changed or a member has it", async () => {
  for (const change of ["permissions", "member"]) {
    const f = fixture({ response: { kind: "role_create", name: "New role" } });

    try {
      await f.mention(); await f.flush();
      const resource = String(f.database.prepare("SELECT resource_id FROM discord_admin_steps WHERE message_id = ?").get(REQUEST)?.resource_id);
      const path = `/guilds/${f.env.DISCORD_GUILD_ID}/roles/${resource}`;

      if (change === "permissions") await f.transport(`https://discord.com/api/v10${path}`, { method: "PATCH", body: JSON.stringify({ permissions: "8192" }) });
      else f.state("admin_members", [{ user: { id: OFFICER, username: "Officer" }, roles: [] }, { user: { id: MEMBER, username: "Rowan" }, roles: [resource] }]);
      assert.match(await undo(f), change === "member" ? /Members have the new role/u : /value changed/u);
      assert.equal(f.fakeDb.prepare("SELECT count(*) AS n FROM calls WHERE method = 'DELETE' AND path = ?").get(`/api/v10${path}`)?.n, 0);
    } finally { f.close(); }
  }
});

test("undo of a failed request says which changes did not run", async () => {
  const f = fixture({ response: { operations: [{ kind: "channel_topic", channel: "general", topic: "New" }, { kind: "channel_topic", channel: "general", topic: "Newer" }] } });

  try {
    await f.mention(); await f.flush();
    f.database.prepare("DELETE FROM discord_admin_steps WHERE message_id = ? AND step = 1").run(REQUEST);
    f.database.prepare("DELETE FROM discord_admin_effects WHERE message_id = ? AND step = 1").run(REQUEST);
    f.database.prepare("UPDATE discord_admin_requests SET state = 'failed'").run();
    f.fakeDb.prepare("UPDATE state SET value = ? WHERE key = ?").run("New", `topic:${CHANNEL}`);
    const result = await undo(f);
    assert.match(result, /Change 2: This change did not run\./u);
    assert.match(result, /Change 1: Restored/u);
  } finally { f.close(); }
});

const retryAfterStaleWindow = { name: "JobRetryError", delaySeconds: 120 };

test("an apply delivery for a running job inside its stale window is retried, not acknowledged", async () => {
  const f = fixture();

  try {
    await runTestEffect(f.env, queueApply(f.env, REQUEST, NOW));
    const key = `discord-admin:${REQUEST}`;
    const job = await runTestEffect(f.env.DB, Effect.flatMap(JobsStore, store => store.claim({ member_id: "test" }, { id: key, now: NOW, stale_after_ms: 120_000 })));
    assert.ok(job);
    await assert.rejects(runTestEffect(f.env, processDiscordAdminJob(job, f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), () => new Date(Date.parse(NOW) + 60_000))), retryAfterStaleWindow);
    const current = await f.loadJob(key);
    assert.equal(current.state, "running");
    assert.equal(current.attempts, 1, "the retry is not a failed attempt");
  } finally { f.close(); }
});

test("an apply delivery for a done job is acknowledged", async () => {
  const f = fixture();

  try {
    await f.mention(); await f.flush();
    const job = await f.loadJob(`discord-admin:${REQUEST}`);
    assert.equal(job.state, "done");
    assert.equal(await f.runAdmin(job, f.transport, NOW), true);
  } finally { f.close(); }
});

test("bot Administrator does not grant the caller permission to change a channel", async t => {
  const f = fixture({ response: { kind: "channel_topic", channel: "general", topic: "Denied" } });
  t.after(f.close);
  await f.mention();
  const roles = (await runPure(liveServer(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit())))).roles;
  const officerId = JSON.parse(PROD_VARS.DISCORD_RANK_ROLE_IDS).officer;
  f.state("admin_roles", roles.map(role => role.id === officerId ? { ...role, permissions: "1024" } : role));
  await f.flush();
  assert.equal(f.database.prepare("SELECT state FROM discord_admin_requests").get()?.state, "failed");
  assert.equal(f.fakeDb.prepare("SELECT count(*) n FROM calls WHERE method = 'PATCH' AND path = ?").get(`/api/v10/channels/${CHANNEL}`)?.n, 0);
});

test("live officer role removal stops an approved change even before D1 sync", async t => {
  const f = fixture({ response: { kind: "channel_topic", channel: "general", topic: "Denied" } });
  t.after(f.close);
  await f.mention();
  f.state(`member_roles:${OFFICER}`, []);
  await f.flush();
  assert.equal(f.database.prepare("SELECT rank FROM members WHERE id = ?").get(OFFICER)?.rank, "officer");
  assert.equal(f.database.prepare("SELECT state FROM discord_admin_requests").get()?.state, "failed");
  assert.equal(f.fakeDb.prepare("SELECT count(*) n FROM calls WHERE method = 'PATCH' AND path = ?").get(`/api/v10/channels/${CHANNEL}`)?.n, 0);
});

test("caller permission removal between writes stops the remaining overwrite", async t => {
  const f = fixture();
  t.after(f.close);
  await f.mention();
  const roles = (await runPure(liveServer(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit())))).roles;
  const officerId = JSON.parse(PROD_VARS.DISCORD_RANK_ROLE_IDS).officer;
  let writes = 0;

  const transport: typeof fetch = async (input, init) => {
    const result = await f.transport(input, init);

    if (init?.method === "PUT" && ++writes === 1) f.state("admin_roles", roles.map(role => role.id === officerId ? { ...role, permissions: "1024" } : role));

    return result;
  };

  const job = await f.loadJob(`discord-admin:${REQUEST}`);
  await f.runAdmin(job, transport, NOW);
  assert.equal(writes, 1);
  assert.equal(f.database.prepare("SELECT state FROM discord_admin_requests").get()?.state, "failed");
  assert.equal(f.database.prepare("SELECT count(*) n FROM discord_admin_effects WHERE done = 1").get()?.n, 1);
});

test("an approval from another actor cannot execute the caller's plan", async t => {
  const f = fixture({ response: { kind: "channel_topic", channel: "general", topic: "Denied" } });
  t.after(f.close);
  await f.mention();
  f.database.prepare("UPDATE members SET rank = 'officer' WHERE id = ?").run(MEMBER);
  f.database.prepare("UPDATE discord_admin_requests SET confirmed_by = ?").run(MEMBER);
  await f.flush();
  assert.equal(f.database.prepare("SELECT state FROM discord_admin_requests").get()?.state, "failed");
  assert.equal(f.fakeDb.prepare("SELECT count(*) n FROM calls WHERE method = 'PATCH' AND path = ?").get(`/api/v10/channels/${CHANNEL}`)?.n, 0);
});

test("caller views honor overwrites, member denies, owner access, and role hierarchy", async t => {
  const f = fixture();
  t.after(f.close);
  const server = await runPure(liveServer(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit())));
  const officerId = JSON.parse(PROD_VARS.DISCORD_RANK_ROLE_IDS).officer;
  f.state("admin_roles", server.roles.map(role => role.id === officerId ? { ...role, permissions: String(1024n | 65536n | (1n << 4n) | (1n << 28n)) } : role));
  f.state("admin_channels", server.channels.map(channel => ({ id: channel.id, name: channel.name, type: channel.type, parent_id: channel.parent_id ?? null, permission_overwrites: channel.id === CHANNEL ? [{ id: OFFICER, type: 1, allow: "0", deny: "1024" }] : [...channel.permission_overwrites] })));
  assert.ok(!(await runPure(readCallerServer(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), OFFICER))).channels.some(channel => channel.id === CHANNEL));
  const step = { operation: { kind: "channel_topic" as const, channel: "general", topic: "Denied" }, channels: [{ id: CHANNEL, name: "general" }], roles: [], members: [] };
  await assert.rejects(runTestEffect(f.env, validateCallerAdminStep(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), step, OFFICER)), /do not have/u);
  const officer = server.roles.find(role => role.id === officerId);
  assert.ok(officer);
  await assert.rejects(runTestEffect(f.env, validateCallerAdminStep(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), { operation: { kind: "role_update", role: officer.name, name: "Changed" }, channels: [], roles: [{ id: officer.id, name: officer.name }], members: [] }, OFFICER)), /highest Discord role/u);
  f.state("admin_settings", { owner_id: OFFICER });
  assert.ok((await runPure(readCallerServer(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), OFFICER))).channels.some(channel => channel.id === CHANNEL));
  await runTestEffect(f.env, validateCallerAdminStep(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), step, OFFICER));
  const caller = await runPure(discordCaller(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), OFFICER, server.roles));
  assert.equal(caller.owner, true);
});

test("a caller pins only with Pin Messages or Manage Messages in the channel, and the step reads in words", async t => {
  const f = fixture();
  t.after(f.close);
  const server = await runPure(liveServer(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit())));
  const officerId = JSON.parse(PROD_VARS.DISCORD_RANK_ROLE_IDS).officer;
  const grant = (permissions: bigint) => f.state("admin_roles", server.roles.map(role => role.id === officerId ? { ...role, permissions: String(permissions) } : role));
  const pin = { operation: { kind: "message_pin" as const, channel: "general", message: "810000000000000001", mode: "pin" as const }, channels: [{ id: CHANNEL, name: "general" }], roles: [], members: [] };

  grant(1024n | 65536n);
  await assert.rejects(runTestEffect(f.env, validateCallerAdminStep(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), pin, OFFICER)), /permission to pin messages/u);
  grant(1024n | 65536n | (1n << 13n));
  await runTestEffect(f.env, validateCallerAdminStep(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), pin, OFFICER));
  grant(1024n | 65536n | (1n << 51n));
  await runTestEffect(f.env, validateCallerAdminStep(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), pin, OFFICER));

  assert.equal(describeDiscordAdmin({ kind: "operations", steps: [pin] }), "1. Pin message 810000000000000001 in #general.");
  assert.equal(describeDiscordAdmin({ kind: "operations", steps: [{ ...pin, operation: { ...pin.operation, mode: "unpin" } }] }), "1. Unpin message 810000000000000001 in #general.");
  assert.equal(summaryOf(pin), "Pin message");
  assert.equal(summaryOf({ ...pin, operation: { ...pin.operation, mode: "unpin" } }), "Unpin message");
});

test("Undo rechecks the caller's current Discord permissions", async t => {
  const f = fixture({ response: { kind: "channel_topic", channel: "general", topic: "Changed" } });
  t.after(f.close);
  await f.mention(); await f.flush();
  const server = await runPure(liveServer(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit())));
  const officerId = JSON.parse(PROD_VARS.DISCORD_RANK_ROLE_IDS).officer;
  f.state("admin_roles", server.roles.map(role => role.id === officerId ? { ...role, permissions: "1024" } : role));
  assert.match(await undo(f), /do not have/u);
  assert.equal((await discordValue(f, `/channels/${CHANNEL}`)).topic, "Changed");
});

const DEFINITION_HASHES = {
  channel_create: "72c516e4d8630759",
  channel_update: "abb90341b7b817bc",
  pin_message: "df0764fdadb2e8c1",
  channel_access: "4a6dc8b8f59c53cc",
  channel_permissions_set: "75f346a8166d705e",
  role_create: "53fec19e16ae23c5",
  role_update: "5061f4040134e336",
  member_roles: "681e0d645f575da0",
  member_nickname: "3a8d2ab61ee182fe",
  member_timeout: "9cea49a3ded38f92",
  guild_settings: "e5b06671d3e6a478",
  channel_delete: "4d8fa9c389c6ddc6",
  role_delete: "e8cd250719ddfd53",
  member_kick: "482f196ca440c202",
  member_ban: "3a2a6b8e67c9162d",
  undo: "1f49dfe1fb9388f5",
};

async function adminToolsOf(f: ReturnType<typeof fixture>, requestId = REQUEST) {
  f.database.prepare("INSERT OR IGNORE INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason) VALUES (?, ?, 'Officer', ?, 'Rename', ?, ?, 'gated', 'answer')").run(requestId, OFFICER, CHANNEL, NOW, NOW.slice(0, 10));
  const tools = effectTools(f.env, adminTools({ env: f.env, transport: withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), requestId, requester: OFFICER, channelId: CHANNEL, now: NOW }));

  const tool = (name: string) => {
    const found = tools.find(item => item.definition.function.name === name);
    assert.ok(found, name);

    return found;
  };

  return { tools, tool };
}

test("the Discord change tools keep their model definitions, and only the contract names them", async t => {
  const f = fixture();
  t.after(f.close);
  const { tools } = await adminToolsOf(f);

  assert.deepEqual(tools.map(tool => [tool.definition.function.name, createHash("sha256").update(JSON.stringify(tool.definition)).digest("hex").slice(0, 16)]), Object.entries(DEFINITION_HASHES));
  assert.deepEqual([...ADMIN_PERMISSIONS], Object.keys(permissionFlags).filter(key => key !== "administrator"));
});

test("an eleventh Discord change leaves the first ten available for undo", async t => {
  const f = fixture();
  t.after(f.close);
  const { tool } = await adminToolsOf(f);
  const rename = (i: number) => runPure(tool("channel_update").run(JSON.stringify({ channelId: "820000000000000001", name: `raid-${i}` }), { id: `rename-${i}` }));

  for (let i = 1; i <= 10; i++) assert.equal(JSON.parse(await rename(i)).ok, true);
  const saved = () => f.database.prepare("SELECT state, operation FROM discord_admin_requests WHERE message_id = ?").get(REQUEST);
  const before = saved();

  assert.equal(before?.state, "applied");
  assert.match(await rename(11), /10 changes/u);
  assert.deepEqual(saved(), before);
});

test("a Discord change tool refuses arguments that do not fit before it reads or writes, and keeps its receipts", async t => {
  const f = fixture();
  t.after(f.close);
  const { tool } = await adminToolsOf(f);
  const calls = () => f.fakeDb.prepare("SELECT count(*) AS n FROM calls").get()?.n;
  const before = calls();
  const raid = "820000000000000001";
  const invalid = { ok: false, error: "The arguments do not fit this tool. Check the schema. Nothing was changed." };

  assert.deepEqual(JSON.parse(await runPure(tool("pin_message").run(JSON.stringify({ channelId: raid, messageId: raid, action: "toggle" }), { id: "bad" }))), invalid);

  for (const args of [`{"channelId":"${raid}","name":"raids","extra":1}`, "not json", "[]", "null", `{"channelId":"1","name":"raids"}`, `{"channelId":"${raid}","name":"   "}`, `{"channelId":"${raid}"}`]) {
    assert.deepEqual(JSON.parse(await runPure(tool("channel_update").run(args, { id: "bad" }))), invalid, args);
  }

  assert.deepEqual(JSON.parse(await runPure(tool("undo").run('{"changeId":"12"}', { id: "bad" }))), { ok: false, error: "Give the change ID from recent_admin_changes." });
  assert.equal(calls(), before);
  assert.equal(f.database.prepare("SELECT count(*) AS n FROM discord_admin_requests").get()?.n, 0);

  const unknown = JSON.parse(await runPure(tool("channel_update").run(JSON.stringify({ channelId: "820000000000999999", name: "raids" }), { id: "unknown" })));
  assert.deepEqual(unknown, { ok: false, error: "There is no channel with ID 820000000000999999. Read list_channels again.", note: "Nothing was changed." });
  assert.equal(f.database.prepare("SELECT count(*) AS n FROM discord_admin_steps").get()?.n, 0);

  const first = await runPure(tool("channel_update").run(JSON.stringify({ channelId: raid, name: "  raids  " }), { id: "rename-1" }));
  assert.equal(Schema.decodeUnknownSync(Schema.fromJsonString(AdminChangeResult))(first).ok, true, first);
  assert.deepEqual(JSON.parse(first), { ok: true, changeId: REQUEST, changes: [{ change: "Rename channel", verified: { exists: true, id: raid, name: "raids", parentId: null } }], undo: "available: undo with this changeId" });
  assert.equal(await runPure(tool("channel_update").run(JSON.stringify({ channelId: raid, name: "raids" }), { id: "rename-1" })), first);
});

test("a Discord fault in a read of a change rejects with its own error and saves nothing", async t => {
  const f = fixture();
  t.after(f.close);

  const limited: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    return url.pathname.endsWith(`/members/${MEMBER}`) ? new Response(JSON.stringify({ message: "You are being rate limited.", retry_after: 90, global: false }), { status: 429, headers: { "content-type": "application/json", "retry-after": "90" } }) : f.transport(input, init);
  };

  f.database.prepare("INSERT OR IGNORE INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason) VALUES (?, ?, 'Officer', ?, 'Nick', ?, ?, 'gated', 'answer')").run(REQUEST, OFFICER, CHANNEL, NOW, NOW.slice(0, 10));
  const nickname = (effectTools(f.env, adminTools({ env: f.env, transport: withDiscordGlobalLimit(limited, createDiscordGlobalLimit()), requestId: REQUEST, requester: OFFICER, channelId: CHANNEL, now: NOW }))).find(tool => tool.definition.function.name === "member_nickname");
  assert.ok(nickname);
  await assert.rejects(runPure(nickname.run(JSON.stringify({ memberId: MEMBER, nickname: "Kael" }), { id: "limited" })), error => isRateLimit(error));
  assert.equal(f.database.prepare("SELECT count(*) AS n FROM discord_admin_steps").get()?.n, 0);
  assert.equal(f.database.prepare("SELECT count(*) AS n FROM agent_admin_calls").get()?.n, 0);
});

const SERVER = {
  channels: [
    { id: "820000000000000001", name: "raid", type: 0 },
    { id: "820000000000000002", name: "raid", type: 0 },
    { id: "820000000000000003", name: "Raids", type: 4 },
    { id: "820000000000000004", name: "voice", type: 2 },
  ],
  roles: [{ id: "830000000000000001", name: "Raider" }, { id: "830000000000000002", name: "GM" }],
};

const TEXT_A = "820000000000000001";

const CATEGORY = "820000000000000003";

const VOICE = "820000000000000004";

const RAIDER = "830000000000000001";

const GM = "830000000000000002";

const REFUSED = (error: string): AdminChangeRefusal & AdminUndoRefusal => ({ ok: false, error, note: "Nothing was changed." });

function reads(overrides: Partial<admin.AdminReads["Service"]> = {}): admin.AdminReads["Service"] {
  return {
    member: id => Effect.succeed({ id, name: `Rowan (${id})` }),
    requirePinChannel: () => Effect.void,
    message: () => Effect.succeed({ pinned: false }),
    roleHolders: () => Effect.succeed(3),
    isGmRole: role => role.name === "GM",
    isRosterRole: () => false,
    ...overrides,
  };
}

function prepared<C extends Contract, E extends FailureOf<C> | Stop>(capability: Capability<C, admin.AdminChanges | Operations, E>, input: C["input"]["Encoded"], services = reads()) {
  const seen: admin.Prepared[] = [];
  const done: AdminChangeDone = { ok: true, changeId: REQUEST, changes: [], undo: "not available" };

  const job = admin.AdminChanges.of({
    change: prepare => prepare(SERVER).pipe(
      Effect.provideService(admin.AdminReads, services),
      Effect.map(value => {
        seen.push(value);

        return done;
      }),
      Effect.catchTag("AdminRefusal", refusal => Effect.fail(REFUSED(refusal.message))),
    ),
    undo: () => Effect.fail(REFUSED("unused")),
  });

  return invoke(capability, input, Context.make(admin.AdminChanges, job)).then(result => ({ result, change: seen[0] }));
}

test("a role delete refuses in order: the name, the GM role, the roster, and says how many members lose it", async () => {
  const input = { roleId: RAIDER, expectedName: "Raider" };
  let holders = 0;

  const counting = {
    roleHolders: () => {
      holders += 1;

      return Effect.succeed(1);
    },
  };

  assert.deepEqual((await prepared(admin.roleDelete, { ...input, expectedName: "Other" }, reads({ ...counting, isGmRole: () => true, isRosterRole: () => true }))).result, REFUSED("The role is now named Raider, not Other. It changed after you read it. I did not delete anything. Tell the officer and ask again."));
  assert.deepEqual((await prepared(admin.roleDelete, input, reads({ ...counting, isGmRole: () => true, isRosterRole: () => true }))).result, REFUSED("I cannot change the GM role."));
  assert.deepEqual((await prepared(admin.roleDelete, input, reads({ ...counting, isRosterRole: () => true }))).result, REFUSED("That role belongs to the roster (rank, duty, crew, class or raid). Change a member with member roles (crew: set_member_crew), or ask the GM."));
  assert.equal(holders, 0);
  assert.deepEqual((await prepared(admin.roleDelete, { roleId: "830000000000009999", expectedName: "Raider" })).result, REFUSED("There is no role with ID 830000000000009999. Read list_roles again."));

  const one = await prepared(admin.roleDelete, { roleId: RAIDER, expectedName: " raider " }, reads(counting));
  assert.deepEqual(one.change, { expectedName: "raider", ops: [{ kind: "role_delete", role: "Raider" }], lost: "The role Raider is deleted and 1 member lost it. Undo cannot give it back with the same members." });
  assert.match(String((await prepared(admin.roleDelete, input, reads({ roleHolders: () => Effect.succeed(null) }))).change?.lost), /^The role Raider is deleted and every member who had it lost it\./u);
});

test("a member role refuses the GM role before it reads the member, and the member before the role", async () => {
  let reading = 0;

  const member = {
    member: (id: string) => {
      reading += 1;

      return Effect.succeed({ id, name: `Rowan (${id})` });
    },
  };

  const memberId = "400000000000000002";

  assert.deepEqual((await prepared(admin.memberRoles, { memberId, roleId: GM, mode: "give" }, reads(member))).result, REFUSED("I cannot change the GM role."));
  assert.equal(reading, 0);

  const missing = reads({ member: () => Effect.fail(new admin.AdminRefusal({ reason: "member", message: "There is no member with ID 400000000000000002 in this server." })) });
  assert.deepEqual((await prepared(admin.memberRoles, { memberId, roleId: "830000000000009999", mode: "give" }, missing)).result, REFUSED("There is no member with ID 400000000000000002 in this server."));
  assert.deepEqual((await prepared(admin.memberRoles, { memberId, roleId: "830000000000009999", mode: "give" })).result, REFUSED("There is no role with ID 830000000000009999. Read list_roles again."));

  const ok = await prepared(admin.memberRoles, { memberId, roleId: RAIDER, mode: "remove" });
  assert.deepEqual(ok.change?.ops, [{ kind: "member_roles", member: `Rowan (${memberId})`, role: "Raider", mode: "remove" }]);
  assert.deepEqual([...ok.change?.members ?? []], [[`Rowan (${memberId})`, { id: memberId, name: `Rowan (${memberId})` }]]);
});

test("a channel create names its category, then its roles in the order see, interact, hide", async () => {
  const input = { name: "notes", type: "text" as const, parentId: CATEGORY, access: [{ roleId: RAIDER, level: "hide" as const }, { roleId: GM, level: "see" as const }, { roleId: RAIDER, level: "interact" as const }] };

  assert.deepEqual((await prepared(admin.channelCreate, { ...input, parentId: "820000000000009999", access: [{ roleId: "830000000000009999", level: "see" }] })).result, REFUSED("There is no category with ID 820000000000009999. Read list_channels again."));
  assert.deepEqual((await prepared(admin.channelCreate, { ...input, parentId: TEXT_A })).result, REFUSED(`There is no category with ID ${TEXT_A}. Read list_channels again.`));
  assert.deepEqual((await prepared(admin.channelCreate, { ...input, access: [{ roleId: "830000000000009999", level: "hide" }, { roleId: "830000000000009998", level: "see" }] })).result, REFUSED("There is no role with ID 830000000000009998. Read list_roles again."));

  const made = await prepared(admin.channelCreate, input);

  assert.deepEqual(made.change, {
    created: ["notes"],
    ops: [
      { kind: "channel_create", name: "notes", type: "text", parent: "Raids" },
      { kind: "channel_access", channels: ["notes"], roles: ["GM"], level: "see" },
      { kind: "channel_permissions", channels: ["notes"], roles: ["Raider"], members: [], permissions: ["view_channel", "send_messages", "read_message_history", "add_reactions", "attach_files", "embed_links", "use_external_emojis", "send_messages_in_threads", "create_public_threads"], mode: "allow" },
      { kind: "channel_access", channels: ["notes"], roles: ["Raider"], level: "hide" },
    ],
  });

  assert.deepEqual((await prepared(admin.channelCreate, { name: "voice-2", type: "stage" })).change?.ops, [{ kind: "channel_create", name: "voice-2", type: "stage" }]);
  assert.deepEqual((await prepared(admin.channelCreate, { name: "top", type: "category", parentId: null })).change?.ops, [{ kind: "channel_create", name: "top", type: "category", parent: null }]);
});

test("a channel access by interact groups the channels by type, and a duplicate channel name carries its ID", async () => {
  const both = await prepared(admin.channelAccess, { channelIds: [TEXT_A, VOICE], roleIds: [RAIDER], level: "interact" });

  assert.deepEqual(both.change?.ops, [
    { kind: "channel_permissions", channels: [`raid (${TEXT_A})`], roles: ["Raider"], members: [], permissions: ["view_channel", "send_messages", "read_message_history", "add_reactions", "attach_files", "embed_links", "use_external_emojis", "send_messages_in_threads", "create_public_threads"], mode: "allow" },
    { kind: "channel_permissions", channels: ["voice"], roles: ["Raider"], members: [], permissions: ["view_channel", "connect", "speak", "stream", "use_vad", "send_messages", "read_message_history"], mode: "allow" },
  ]);

  assert.deepEqual((await prepared(admin.channelAccess, { channelIds: [VOICE], roleIds: [RAIDER], level: "reset" })).change?.ops, [{ kind: "channel_access", channels: ["voice"], roles: ["Raider"], level: "reset" }]);
  assert.deepEqual((await prepared(admin.channelAccess, { channelIds: ["820000000000009999"], roleIds: ["830000000000009999"], level: "hide" })).result, REFUSED("There is no role with ID 830000000000009999. Read list_roles again."));
});

test("a pin refuses the officer check first, then a category, then a pin that is already in the wanted state", async () => {
  let messages = 0;

  const watching = reads({
    message: () => {
      messages += 1;

      return Effect.succeed({ pinned: true });
    },
  });

  const hidden = reads({ requirePinChannel: () => Effect.fail(new admin.AdminRefusal({ reason: "pin_channel", message: "You cannot pin in that channel." })) });
  const ids = { channelId: VOICE, messageId: "810000000000000001" };

  assert.deepEqual((await prepared(admin.pinMessage, { channelId: "820000000000009999", messageId: ids.messageId }, hidden)).result, REFUSED("You cannot pin in that channel."));
  assert.deepEqual((await prepared(admin.pinMessage, { channelId: CATEGORY, messageId: ids.messageId }, watching)).result, REFUSED("A category has no messages to pin. Use the ID of a text channel."));
  assert.equal(messages, 0);
  assert.deepEqual((await prepared(admin.pinMessage, ids, watching)).result, REFUSED("That message is pinned already. Nothing was changed."));
  assert.deepEqual((await prepared(admin.pinMessage, { ...ids, action: "unpin" })).result, REFUSED("That message is not pinned. Nothing was changed."));
  assert.deepEqual((await prepared(admin.pinMessage, ids)).change?.ops, [{ kind: "message_pin", channel: "voice", message: ids.messageId, mode: "pin" }]);
  assert.deepEqual((await prepared(admin.pinMessage, { ...ids, action: "unpin" }, watching)).change?.ops, [{ kind: "message_pin", channel: "voice", message: ids.messageId, mode: "unpin" }]);
});

test("the other change handlers keep only the fields that were given, and say what a ban loses", async () => {
  const settings = await prepared(admin.guildSettings, { name: " Forever ", systemChannelId: null, afkChannelId: VOICE, defaultNotifications: 1 });
  assert.deepEqual(settings.change?.ops, [{ kind: "guild_settings", name: "Forever", system_channel: null, afk_channel: "voice", default_notifications: 1 }]);

  const update = await prepared(admin.roleUpdate, { roleId: RAIDER, hoist: false, add: ["view", "view", "send"] });
  assert.deepEqual(update.change?.ops, [{ kind: "role_update", role: "Raider", hoist: false, add_permissions: ["view", "send"] }]);
  assert.deepEqual((await prepared(admin.roleUpdate, { roleId: GM, name: "Chief" })).result, REFUSED("I cannot change the GM role."));
  assert.deepEqual((await prepared(admin.roleCreate, { name: "Guests", permissions: ["view", "view"] })).change?.ops, [{ kind: "role_create", name: "Guests", add_permissions: ["view"] }]);
  assert.deepEqual((await prepared(admin.channelUpdate, { channelId: VOICE, parentId: null })).change?.ops, [{ kind: "channel_move", channel: "voice", parent: null }]);
  assert.deepEqual((await prepared(admin.channelUpdate, { channelId: VOICE, position: 0 })).change?.ops, [{ kind: "channel_move", channel: "voice", position: 0 }]);

  const quiet = await prepared(admin.memberBan, { memberId: "400000000000000002" });
  assert.deepEqual(quiet.change?.ops, [{ kind: "member_ban", member: "Rowan (400000000000000002)", delete_message_seconds: 0 }]);
  assert.equal(quiet.change?.lost, "Rowan (400000000000000002) is banned and cannot join again until the ban is lifted. Undo cannot lift it.");
  assert.match(String((await prepared(admin.memberBan, { memberId: "400000000000000002", deleteMessageSeconds: 60 })).change?.lost), / The messages that were deleted cannot be restored\.$/u);

  const mismatch = await prepared(admin.channelDelete, { channelId: VOICE, expectedName: "Voice 2" });
  assert.deepEqual(mismatch.result, REFUSED("The channel is now named voice, not Voice 2. It changed after you read it. I did not delete anything. Tell the officer and ask again."));
  assert.deepEqual((await prepared(admin.channelDelete, { channelId: VOICE, expectedName: "#Voice" })).change, { expectedName: "#Voice", ops: [{ kind: "channel_delete", channel: "voice" }], lost: "The channel voice and all of its messages are gone for good. Undo cannot restore them." });
});

test("the Discord change contracts refuse arguments that the old schemas refused", async () => {
  const services = Context.make(admin.AdminChanges, admin.AdminChanges.of({ change: () => Effect.die("A refused input must not reach the job."), undo: () => Effect.die("A refused input must not reach the job.") }));
  const id = "820000000000000001";
  const many = Array.from({ length: 21 }, (_, index) => String(820000000000000001n + BigInt(index)));

  const refuses = async <C extends Contract, E extends FailureOf<C> | Stop>(capability: Capability<C, admin.AdminChanges | Operations, E>, input: Schema.Json) => {
    const result = await run(capability, input, services);

    return Result.isFailure(result) && result.failure instanceof InvalidInput;
  };

  const refused = await Promise.all([
    refuses(admin.channelUpdate, { channelId: id }),
    refuses(admin.channelUpdate, { channelId: id, name: "raids", extra: true }),
    refuses(admin.channelCreate, { name: "raids", type: "text", access: [{ roleId: id, level: "see", extra: true }] }),
    refuses(admin.undo, { changeId: id, extra: true }),
    refuses(admin.roleUpdate, { roleId: id }),
    refuses(admin.guildSettings, {}),
    refuses(admin.guildSettings, { defaultNotifications: 2 }),
    refuses(admin.channelPermissionsSet, { channelIds: [id], targets: [{ type: "role", id }] }),
    refuses(admin.channelPermissionsSet, { channelIds: [id], targets: [{ type: "role", id }], allow: ["administrator"] }),
    refuses(admin.channelAccess, { channelIds: [id, id], roleIds: [id], level: "see" }),
    refuses(admin.channelCreate, { name: "raids", type: "text", access: many.map(roleId => ({ roleId, level: "see" })) }),
    refuses(admin.channelCreate, { name: "raids", type: "text", access: [{ roleId: id, level: "see" }, { roleId: id, level: "see" }] }),
    refuses(admin.channelPermissionsSet, { channelIds: [id], targets: many.map(target => ({ type: "role", id: target })), allow: ["view"] }),
    refuses(admin.channelPermissionsSet, { channelIds: [id], targets: [{ type: "role", id }, { type: "role", id }], allow: ["view"] }),
    refuses(admin.channelAccess, { channelIds: many, roleIds: [id], level: "see" }),
    refuses(admin.channelAccess, { channelIds: [id], roleIds: [id], level: "access" }),
    refuses(admin.channelUpdate, { channelId: id, topic: "x".repeat(1025) }),
    refuses(admin.memberTimeout, { memberId: id, minutes: 40321 }),
    refuses(admin.memberBan, { memberId: id, deleteMessageSeconds: 604801 }),
    refuses(admin.channelDelete, { channelId: id, expectedName: "  " }),
    refuses(admin.undo, { changeId: "1234" }),
  ]);

  assert.deepEqual(refused, refused.map(() => true));
  assert.equal(refused.length, 21);
});

test("every kind of verified state decodes from the saved result without loss", () => {
  const text = Schema.fromJsonString(AdminChangeResult);

  const drifted = { ok: true, changeId: REQUEST, changes: [{ change: "Step", verified: { unknownField: 1 } }], undo: "not available" };

  assert.throws(() => Schema.decodeUnknownSync(text)(JSON.stringify(drifted)), { name: "SchemaError" });

  const verified = [
    { memberRecordCreated: true, rosterRank: "member", discordRolePending: true },
    { memberRecordCreated: false, discordRolePending: true },
    { messageId: "810000000000000001", pinned: true },
    { exists: true, id: "1", name: "raid", type: 0, parentId: null },
    { exists: true, id: "1", name: "raid", parentId: "2" },
    { exists: true, id: "3", name: "Raider", permissions: ["view_channel"] },
    { exists: false },
    { overwrites: [{ channelId: "1", targetId: "3", allow: ["view_channel"], deny: [] }] },
    { stillExists: false },
    { applied: true },
    {},
  ] as const;

  for (const state of verified) {
    const change = { ok: true, changeId: REQUEST, changes: [{ change: "Step", created: "9", verified: state }], undo: "not available", lost: "Gone.", undoNote: "None.", note: "Saved." };
    const failed = { ok: false, changeId: REQUEST, applied: [{ change: "Step", verified: state }], failedStep: "Next", error: "No.", uncertain: true, note: "Check Discord." };

    for (const result of [change, failed, { ok: false, error: "No.", note: "Nothing was changed." }]) {
      assert.deepEqual(JSON.parse(Schema.encodeSync(text)(Schema.decodeUnknownSync(text)(JSON.stringify(result)))), result);
    }
  }
});

test("validateAdminStep skips a deleted channel only for channel_delete and keeps the Discord refusal otherwise", async t => {
  const f = fixture();
  t.after(f.close);
  const gone = { id: "799999999999999999", name: "gone" };
  const transport = withDiscordGlobalLimit(async (input, init) => String(input).endsWith(`/channels/${gone.id}`) ? new Response(null, { status: 404 }) : f.transport(input, init), createDiscordGlobalLimit());

  await runPure(validateAdminStep(f.env, transport, { operation: { kind: "channel_delete", channel: "gone" }, channels: [gone], roles: [], members: [] }));

  const refusal = await runPure(Effect.flip(validateAdminStep(f.env, transport, { operation: { kind: "channel_topic", channel: "gone", topic: "x" }, channels: [gone], roles: [], members: [] })));

  assert.ok(refusal instanceof AdminHttpError);
  assert.equal(refusal.status, 404);
});

test("a cancelled reply that the bot may not edit does not stop admin maintenance", async () => {
  const f = fixture();

  try {
    f.database.prepare(`INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reply_id, cancelled_by, cancelled_at)
      VALUES ('500000000000000090', ?, 'Officer', ?, 'Synthetic request', ?, ?, 'cancelled', '900000000000000090', ?, ?)`)
      .run(OFFICER, CHANNEL, NOW, NOW.slice(0, 10), OFFICER, NOW);
    f.database.prepare(`INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason)
      VALUES ('500000000000000091', ?, 'Officer', ?, 'Synthetic request', ?, ?, 'filed', 'discord_admin')`).run(OFFICER, CHANNEL, NOW, NOW.slice(0, 10));
    f.database.prepare(`INSERT INTO discord_admin_requests (message_id, requester_id, channel_id, operation, created_at, expires_at, state)
      VALUES ('500000000000000091', ?, ?, '{}', ?, ?, 'pending')`).run(OFFICER, CHANNEL, NOW, NOW);
    let edits = 0;

    const forbidden: typeof fetch = async (input, init) => {
      if (!String(input).endsWith("/messages/900000000000000090")) return f.transport(input, init);
      edits += 1;

      return Response.json({ code: 50013, message: "Missing Permissions" }, { status: 403 });
    };

    for (let pass = 0; pass < 2; pass += 1) await runTestEffect(f.env, runDiscordAdminMaintenance(f.env, "2026-10-05T03:00:00.000Z", withDiscordGlobalLimit(forbidden, createDiscordGlobalLimit())));

    assert.equal(f.database.prepare("SELECT state FROM discord_admin_requests WHERE message_id = '500000000000000091'").get()?.["state"], "expired");
    assert.equal(edits, 1, "the refused edit is not tried again");
  } finally { f.close(); }
});

for (const { name, operations, lostAt, status } of [
  { name: "before its next step", operations: [{ kind: "channel_topic", channel: "general", topic: "First" }, { kind: "channel_topic", channel: "raid", topic: "Second" }], lostAt: "write", status: 200 },
  { name: "before it saves its last step", operations: [{ kind: "channel_topic", channel: "general", topic: "Only" }], lostAt: "write", status: 200 },
  { name: "before it records a refusal", operations: [{ kind: "channel_topic", channel: "general", topic: "Refused" }], lostAt: "read", status: 403 },
]) {
  test(`a worker that lost the admin lease ${name} leaves the request to its replacement`, async () => {
    const f = fixture({ response: { operations } });

    try {
      await f.mention();
      const job = await f.loadJob(`discord-admin:${REQUEST}`);
      let lost = false;

      const paused: typeof fetch = async (input, init) => {
        const read = (init?.method ?? "GET") === "GET";

        if (lost || String(input).includes("/messages") || read !== (lostAt === "read")) return f.transport(input, init);
        const response = status === 200 ? await f.transport(input, init) : Response.json({ code: 50013 }, { status });
        f.database.prepare("UPDATE discord_admin_lock SET token = 'replacement', lease_until = ? WHERE id = 1").run(Date.now() + 60_000);
        lost = true;

        return response;
      };

      await assert.rejects(f.runAdmin(job, paused, NOW));
      assert.equal(f.database.prepare("SELECT state FROM discord_admin_requests").get()?.["state"], "applying");
      assert.equal(f.database.prepare("SELECT token FROM discord_admin_lock").get()?.["token"], "replacement");
    } finally { f.close(); }
  });
}

test("a failed read of the step state is retried and is not reported as a change in authorization", async () => {
  const f = fixture();

  try {
    await f.mention();
    const job = await f.loadJob(`discord-admin:${REQUEST}`);
    const stored = f.env.DB;
    let failures = 1;

    const env = { ...f.env, DB: { ...keepBatch(stored), prepare(query: string) {
      if (failures > 0 && query.startsWith("SELECT state FROM discord_admin_steps")) {
        failures -= 1;
        throw new Error("D1_ERROR: synthetic outage");
      }

      return stored.prepare(query);
    } } };

    const attempt = (at: string) => runTestEffect(env, processDiscordAdminJob(job, env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), () => new Date(at)));

    await assert.rejects(attempt(NOW));
    assert.equal(f.database.prepare("SELECT state FROM discord_admin_requests").get()?.["state"], "applying");
    await attempt("2026-10-05T02:05:00.000Z");
    assert.equal(f.database.prepare("SELECT state FROM discord_admin_requests").get()?.["state"], "applied");
  } finally { f.close(); }
});

test("an incomplete member scan cannot authorize role-delete holder counts or undo of a created role", async t => {
  const f = fixture();
  t.after(() => { f.close(); });
  f.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason) VALUES (?, ?, 'Officer', ?, 'Delete role', ?, ?, 'gated', 'answer')").run(REQUEST, OFFICER, CHANNEL, NOW, NOW.slice(0, 10));

  const fullPage = Array.from({ length: 1_000 }, (_, index) => ({
    user: { id: String(800_000_000_000_000_000n + BigInt(index)), username: `m${index}` },
    roles: [],
  }));

  let pageCalls = 0;

  const endlessTransport: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);

    if (url.includes("/members?limit=1000")) {
      pageCalls += 1;

      return Response.json(fullPage);
    }

    return f.transport(input, init);
  };

  const tools = effectTools(f.env, adminTools({ env: f.env, transport: withDiscordGlobalLimit(endlessTransport, createDiscordGlobalLimit()), requestId: REQUEST, requester: OFFICER, channelId: CHANNEL, now: NOW }));
  const roleDelete = tools.find(candidate => candidate.definition.function.name === "role_delete");
  assert.ok(roleDelete !== undefined);

  const deleted = JSON.parse(await runPure(roleDelete.run(JSON.stringify({ roleId: "840000000000000001", expectedName: "Visitor" }), { id: "del-1" })));
  assert.equal(deleted.ok, true);
  assert.match(String(deleted.lost), /^The role Visitor is deleted and every member who had it lost it\./u);
  assert.ok(pageCalls <= 2, "a stalled member page stops immediately and leaves holder count unknown");
});
