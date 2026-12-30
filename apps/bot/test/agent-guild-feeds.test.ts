import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import type { D1Database, D1Result } from "@tiger/core/d1-types";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { RUN_TOKEN_SECONDS, signRunToken } from "@tiger/core/run-token";
import { strictFields } from "@tiger/core/schema";
import { GUILD_ID, fixtureId } from "../corpus/world.ts";
import { prepareAgentTool } from "../src/agent-tools-api.ts";
import { PrivacyLedger } from "../src/privacy-ledger.ts";
import { quietStack } from "./quiet-stack.ts";
import { RUN_TOKEN_SECRET, type Stack } from "./agent-live/stack.ts";
import { run as runTestEffect, runPrepared } from "./run-effect.ts";

const MEMBER = fixtureId("member.m07");

const OTHER_MEMBER = fixtureId("member.m08");

const THIRD_MEMBER = fixtureId("member.m09");

const OFFICER = fixtureId("member.m02");

const OTHER_OFFICER = fixtureId("member.m01");

const OFFICERS_CHANNEL = fixtureId("channel.officers-chat");

const GENERAL_CHANNEL = fixtureId("channel.general");

const NOW = "2026-12-20T18:00:00.000Z";

const NOW_SECONDS = Math.floor(Date.parse(NOW) / 1000);

const envelope = Schema.Struct({ text: Schema.String, isError: Schema.Boolean });

interface ToolCallArgs {
  readonly item_id?: number;
  readonly scope?: string;
  readonly extra?: boolean;
}

async function openRun(guild: Stack, requester: string, options: { readonly dm: boolean; readonly channel?: string }) {
  const channel = options.dm ? guild.sim.openDm(requester) : (options.channel ?? GENERAL_CHANNEL);
  const message = guild.sim.say(channel, requester, "check guild data");

  await guild.hook(message, channel, requester, "check guild data", null, options.dm);
  guild.database.prepare("UPDATE bot_requests SET created_at = ? WHERE message_id = ?").run(NOW, message);
  guild.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'test-worker', lease_until = '2099-01-01T00:00:00Z' WHERE run_id = ?").run(message);

  const token = await signRunToken(RUN_TOKEN_SECRET, {
    v: 1,
    requester,
    guild: GUILD_ID,
    channel,
    dm: options.dm,
    run: message,
    exp: NOW_SECONDS + RUN_TOKEN_SECONDS,
  });

  return {
    id: message,
    call: async (
      family: "read" | "write",
      tool: string,
      args: ToolCallArgs,
      callId: string,
      dbOverride?: D1Database,
    ) => {
      const env = dbOverride === undefined ? guild.env : { ...guild.env, DB: dbOverride };
      const body = JSON.stringify({ callId, arguments: JSON.stringify(args) });

      const response = await runPrepared(
        env,
        prepareAgentTool(
          new Request(`https://tools.test/agent-tools/${family}/${tool}`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}` },
            body,
          }),
          env,
          withDiscordGlobalLimit(guild.transport, createDiscordGlobalLimit()),
          NOW,
        ),
      );

      const parsed = Schema.decodeUnknownSync(envelope, strictFields)(await response.json());

      return { status: response.status, ...parsed };
    },
  };
}

function seedRosterScan(guild: Stack, officerId: string, names: readonly string[]): void {
  guild.database.prepare("INSERT OR REPLACE INTO addon_devices (id, member_id, token_hash, install_name, created_at) VALUES ('dev-scan', ?, 'h-scan', 'OfficerScanPC', ?)").run(officerId, NOW);
  const payload = JSON.stringify({ kind: "guild_roster", guild: "Tiger Team", count: names.length, names });
  guild.database.prepare("INSERT OR REPLACE INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, received_at, ambiguous) VALUES ('ev-scan', 'dev-scan', 'inst-scan', 1, 'guild_roster', ?, ?, 1, ?, 0)").run(NOW_SECONDS - 60, payload, NOW);
  guild.database.prepare("INSERT OR REPLACE INTO guild_roster_events (event_id, outcome, decided_at) VALUES ('ev-scan', 'applied', ?)").run(NOW);
  guild.database.prepare("INSERT OR REPLACE INTO guild_roster_scan (id, scan_at, event_id) VALUES (1, ?, 'ev-scan')").run(NOW_SECONDS - 60);
}

test("HTTP /agent-tools/read serves all four member feed tools with privacy ledger enforcement, strict validation, and write-family refusal", async t => {
  const guild = quietStack(10);
  t.after(() => guild.close());

  guild.database.prepare("UPDATE characters SET first_name = 'Cinder', last_name = 'Bank' WHERE member_id = ? AND is_main = 1").run(OFFICER);
  guild.database.prepare("UPDATE characters SET first_name = 'Linden', last_name = 'Sage' WHERE member_id = ? AND is_main = 1").run(MEMBER);
  guild.database.prepare("UPDATE characters SET first_name = 'Rowan', last_name = 'Flint' WHERE member_id = ? AND is_main = 1").run(OTHER_MEMBER);

  const officerCharId = Number(guild.database.prepare("SELECT id FROM characters WHERE member_id = ? AND is_main = 1").get(OFFICER)?.["id"]);
  const memberCharId = Number(guild.database.prepare("SELECT id FROM characters WHERE member_id = ? AND is_main = 1").get(MEMBER)?.["id"]);
  const otherCharId = Number(guild.database.prepare("SELECT id FROM characters WHERE member_id = ? AND is_main = 1").get(OTHER_MEMBER)?.["id"]);

  seedRosterScan(guild, OFFICER, ["Cinder Bank", "Linden Sage", "Rowan Flint"]);

  guild.database.prepare("INSERT INTO bounty_needs (member_id, slot, need_key, label, updated_at) VALUES (?, 1, 'secret-bounty', 'Crimson Vault Private Expedition', ?)").run(MEMBER, NOW);
  guild.database.prepare("INSERT INTO bounty_runs (id, need_key, label, state, channel_id, created_at, updated_at) VALUES ('run_http0001', 'secret-bounty', 'Crimson Vault Private Expedition', 'open', ?, ?, ?)").run(GENERAL_CHANNEL, NOW, NOW);
  guild.database.prepare("INSERT INTO bounty_run_members (run_id, member_id, role, need_key, joined_at) VALUES ('run_http0001', ?, 'recruit', 'secret-bounty', ?)").run(MEMBER, NOW);

  guild.database.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)")
    .run(`qm:bank:${OFFICER}:${officerCharId}`, JSON.stringify({ character: "Cinder Bank", designated: true, reagents: [{ item_id: 13468, count: 9 }] }), NOW, OFFICER);

  guild.database.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)")
    .run(`qm:lockouts:${MEMBER}:${memberCharId}`, JSON.stringify({
      character_name: "Linden Sage",
      shared: true,
      lockouts: [{ instance_name: "Karazhan", lockout_id: "hid-1", reset_at: NOW_SECONDS + 3600, max_players: 10, killed_bosses: ["Attumen"] }],
    }), NOW, MEMBER);

  guild.database.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)")
    .run(`qm:lockouts:${OTHER_MEMBER}:${otherCharId}`, JSON.stringify({
      character_name: "Rowan Flint",
      shared: true,
      lockouts: [{ instance_name: "Hyjal Summit", lockout_id: "hid-2", reset_at: NOW_SECONDS + 3600, max_players: 25, killed_bosses: ["Rage Winterchill", "Anetheron"] }],
    }), NOW, OTHER_MEMBER);

  guild.database.prepare(`INSERT INTO guild_work_orders
    (id, request_key, requester_id, target_member_id, crafter_id, profession, recipe_key, recipe_name, item_name, item_id, recipe_id,
      quantity, materials, note, state, created_at, updated_at, expires_at)
    VALUES ('wo_00000000000000000000000000000001', 'rk-1', ?, NULL, NULL, 'tailoring', '18405', 'Stitch Runecloth Bag', 'Runecloth Bag', 14046, 18405,
      2, 'have', 'private note hidden', 'open', ?, ?, '2026-12-27T18:00:00.000Z')`).run(OTHER_MEMBER, NOW, NOW);

  guild.database.prepare(`INSERT INTO guild_work_orders
    (id, request_key, requester_id, target_member_id, crafter_id, profession, recipe_key, recipe_name, item_name, item_id, recipe_id,
      quantity, materials, note, state, created_at, updated_at, expires_at)
    VALUES ('wo_00000000000000000000000000000002', 'rk-2', ?, ?, NULL, 'tailoring', '18405', 'Hidden Third Party Bag', 'Hidden Bag', 14046, 18405,
      1, 'none', 'secret', 'open', ?, ?, '2026-12-27T18:00:00.000Z')`).run(OTHER_MEMBER, THIRD_MEMBER, NOW, NOW);

  const memberRun = await openRun(guild, MEMBER, { dm: false, channel: GENERAL_CHANNEL });

  for (const tool of ["guild_bounties", "guild_bank_stock", "raid_lockouts", "guild_work_orders"] as const) {
    assert.equal((await memberRun.call("write", tool, {}, `w-${tool}`)).status, 403, `${tool} must reject write family`);
  }

  const bountyRes = await memberRun.call("read", "guild_bounties", {}, "c-bounty");
  assert.equal(bountyRes.status, 200);
  assert.equal(bountyRes.isError, false);
  assert.deepEqual(JSON.parse(bountyRes.text), {
    runs: [{ text: "Crimson Vault Private Expedition", recruits: 1, missing_roles: ["tank", "healer"], my_role: "recruit" }],
    truncated: false,
    goals: [{ text: "Crimson Vault Private Expedition" }],
  });

  const bankRes = await memberRun.call("read", "guild_bank_stock", { item_id: 13468 }, "c-bank");
  assert.equal(bankRes.status, 200);
  assert.equal(bankRes.isError, false);
  assert.deepEqual(JSON.parse(bankRes.text), {
    items: [{ item_id: 13468, count: 9 }],
    banks: 1,
    truncated: false,
    incomplete: false,
  });

  const lockoutRes = await memberRun.call("read", "raid_lockouts", { scope: "guild" }, "c-lock");
  assert.equal(lockoutRes.status, 200);
  assert.equal(lockoutRes.isError, false);
  assert.deepEqual(JSON.parse(lockoutRes.text), {
    scope: "guild",
    lockouts: [
      { character: "Rowan Flint", instance: "Hyjal Summit", reset_at: NOW_SECONDS + 3600, max_players: 25, bosses_killed: 2 },
      { character: "Linden Sage", instance: "Karazhan", reset_at: NOW_SECONDS + 3600, max_players: 10, bosses_killed: 1 },
    ],
    truncated: false,
  });

  const ordersRes = await memberRun.call("read", "guild_work_orders", {}, "c-orders");
  assert.equal(ordersRes.status, 200);
  assert.equal(ordersRes.isError, false);
  const parsedOrders = JSON.parse(ordersRes.text);
  assert.equal(parsedOrders.available.orders.length, 1);
  assert.equal(parsedOrders.available.orders[0]?.recipe, "Stitch Runecloth Bag");
  assert.equal(ordersRes.text.includes("Hidden Third Party Bag"), false);
  assert.equal(ordersRes.text.includes("private note hidden"), false);

  const ledger = new PrivacyLedger();
  await runTestEffect(guild.env.DB, ledger.load(memberRun.id));
  assert.equal(ledger.privacyClass(), "member");
  assert.equal(ledger.readPrivacyClass(), "member");
  assert.ok(ledger.searchLeaks("Crimson Vault Private Expedition").length > 0, "bounty text field is tracked by PrivacyLedger.searchLeaks");
  assert.ok(ledger.searchLeaks("Rowan Flint").length > 0, "lockout character name is tracked by PrivacyLedger.searchLeaks");
  assert.ok(ledger.outsideLeaks("Rowan Flint").length > 0, "lockout character name is tracked by PrivacyLedger.outsideLeaks");
  assert.deepEqual(ledger.officerLeaks("Rowan Flint"), [], "member reads never classify as officer privacy");

  const extraRejected = await memberRun.call("read", "guild_bounties", { extra: true }, "c-extra");
  assert.equal(extraRejected.status, 200);
  assert.equal(extraRejected.isError, false);
  assert.match(JSON.parse(extraRejected.text).error, /takes no arguments/u);

  const officerBlocked = await memberRun.call("read", "my_addon_uploads", {}, "c-officer-blocked");
  assert.equal(officerBlocked.status, 403);
  assert.equal(officerBlocked.isError, true);
});

test("HTTP /agent-tools/read/my_addon_uploads enforces officer channel/DM access, isolates uploads across officers, and records officer privacy", async t => {
  const guild = quietStack(11);
  t.after(() => guild.close());

  guild.database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at, last_seen_at) VALUES ('dev-off', ?, 'h-off', 'OfficerPrivatePC', '2026-12-01T00:00:00.000Z', ?)").run(OFFICER, NOW);
  guild.database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at, last_seen_at) VALUES ('dev-other', ?, 'h-oth', 'OtherOfficerPC', '2026-12-01T00:00:00.000Z', ?)").run(OTHER_OFFICER, NOW);
  guild.database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, received_at, ambiguous) VALUES ('oth-ev:1', 'dev-other', 'oth-i', 1, 'award', 100, '{}', 1, '2026-12-20T17:42:00.000Z', 1)").run();

  const publicOfficerRun = await openRun(guild, OFFICER, { dm: false, channel: GENERAL_CHANNEL });
  const placeBlocked = await publicOfficerRun.call("read", "my_addon_uploads", {}, "c-place");
  assert.equal(placeBlocked.status, 403);
  assert.match(placeBlocked.text, /officers channel or a DM/u);

  const officerRun = await openRun(guild, OFFICER, { dm: false, channel: OFFICERS_CHANNEL });
  assert.equal((await officerRun.call("write", "my_addon_uploads", {}, "c-write")).status, 403);

  const res = await officerRun.call("read", "my_addon_uploads", {}, "c-read");
  assert.equal(res.status, 200);
  assert.equal(res.isError, false);
  assert.deepEqual(JSON.parse(res.text), {
    status: "no_uploads_yet",
    lastUploadAt: null,
    staleDays: null,
    heldCount: 0,
    totalActiveDevices: 1,
    truncated: false,
    devices: [{
      state: "no_uploads_yet",
      linkedAt: "2026-12-01T00:00:00.000Z",
      lastSeenAt: NOW,
      lastUploadAt: null,
      staleDays: null,
    }],
  });
  assert.equal(res.text.includes("OfficerPrivatePC"), false);
  assert.equal(res.text.includes("17:42"), false);

  const ledger = new PrivacyLedger();
  await runTestEffect(guild.env.DB, ledger.load(officerRun.id));
  assert.equal(ledger.privacyClass(), "officer");
  assert.equal(ledger.readPrivacyClass(), "officer");
});

test("HTTP /agent-tools/read refuses departed members and reports isError on failed D1 batches without leaking raw errors", async t => {
  const guild = quietStack(12);
  t.after(() => guild.close());

  const runSession = await openRun(guild, MEMBER, { dm: true });
  guild.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, MEMBER);

  for (const tool of ["guild_bounties", "guild_bank_stock", "raid_lockouts", "guild_work_orders"] as const) {
    const refused = await runSession.call("read", tool, {}, `left-${tool}`);
    assert.equal(refused.status, 200, tool);
    assert.equal(refused.isError, false, tool);
    assert.match(JSON.parse(refused.text).error, /active guild members/u, tool);
  }

  guild.database.prepare("UPDATE members SET left_at = NULL, rank = 'guest' WHERE id = ?").run(MEMBER);

  for (const tool of ["guild_bounties", "guild_bank_stock", "raid_lockouts", "guild_work_orders"] as const) {
    const refused = await runSession.call("read", tool, {}, `guest-${tool}`);
    assert.equal(refused.status, 200, `${tool} refuses guest rank`);
    assert.equal(refused.isError, false, `${tool} guest refusal is a clean tool refusal`);
    assert.match(JSON.parse(refused.text).error, /active guild members/u, tool);
  }

  const guestUploads = await runSession.call("read", "my_addon_uploads", {}, "guest-my_addon_uploads");
  assert.equal(guestUploads.status, 403, "my_addon_uploads refuses guest rank");

  guild.database.prepare("UPDATE members SET rank = 'raider' WHERE id = ?").run(MEMBER);

  const failingBatchDb: D1Database = {
    prepare: sql => guild.env.DB.prepare(sql),
    batch: async statements => statements.map((): D1Result => ({ success: false, results: [], meta: { changes: 0, last_row_id: 0 } })),
  };

  for (const tool of ["guild_bounties", "guild_bank_stock", "raid_lockouts", "guild_work_orders"] as const) {
    const fault = await runSession.call("read", tool, {}, `fault-${tool}`, failingBatchDb);
    assert.equal(fault.status, 200, tool);
    assert.equal(fault.isError, true, `${tool} must set isError: true on failed D1 batch`);
    assert.match(JSON.parse(fault.text).error, /fault in the bot/u, tool);
  }
});
