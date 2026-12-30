import { assert, it, layer } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type { D1Database, D1Result } from "@tiger/core/d1-types";
import { looseStruct } from "@tiger/core/schema";
import { guildFeedTools } from "../../src/agent-guild-feeds.ts";
import { chatTool } from "../../src/capabilities/chat-tool.ts";
import { InvalidInput, runEffect } from "../../src/capabilities/contract.ts";
import {
  GUILD_BANK_STOCK_INVALID_MESSAGE,
  GUILD_BANK_STOCK_NOT_MEMBER_MESSAGE,
  GUILD_BOUNTIES_INVALID_MESSAGE,
  GUILD_BOUNTIES_NOT_MEMBER_MESSAGE,
  GuildFeedsReads,
  RAID_LOCKOUTS_INVALID_MESSAGE,
  RAID_LOCKOUTS_NOT_MEMBER_MESSAGE,
  guildBankStockAction,
  guildBountiesAction,
  raidLockoutsAction,
} from "../../src/capabilities/guild-feeds.ts";
import { LeaseLost } from "../../src/capabilities/lease.ts";
import {
  MY_ADDON_UPLOADS_INVALID_MESSAGE,
  OfficerUploadStatusReads,
  myAddonUploadsAction,
} from "../../src/capabilities/officer-loot-addon.ts";
import { OFFICERS_ONLY } from "../../src/capabilities/raid-common.ts";
import {
  GUILD_WORK_ORDERS_INVALID_MESSAGE,
  GUILD_WORK_ORDERS_NOT_MEMBER_MESSAGE,
  GuildWorkOrderReads,
  guildWorkOrdersAction,
} from "../../src/capabilities/work-orders.ts";
import { readAgentOfficerUploadStatus } from "../../src/domain/addon-sync.ts";
import { botOperationLayer } from "../../src/operation-layer.ts";
import { AddonSyncStore } from "../../src/stores/addon-sync-store.ts";
import { BountyStore } from "../../src/stores/bounty-store.ts";
import { D1Failed } from "../../src/stores/d1.ts";
import { botStoresLayer } from "../../src/stores/layers.ts";
import { MemberKeyStore } from "../../src/stores/member-key-store.ts";
import { WorkOrderStore } from "../../src/stores/work-order-store.ts";
import { withFakeOperation } from "../run-effect.ts";
import { expectD1Failure, measureEffect, TestDatabase, TestStoresLayer } from "./store-fixture.ts";

const NOW = "2026-12-20T18:00:00.000Z";

const NOW_SECONDS = Math.floor(Date.parse(NOW) / 1000);

function makeBrokenBatchDb(base: D1Database, mode: "truncated" | "failed-entry"): D1Database {
  return {
    prepare: sql => base.prepare(sql),
    batch: async statements => mode === "truncated"
      ? statements.slice(0, -1).map((): D1Result => ({ success: true, results: [], meta: { changes: 0, last_row_id: 0 } }))
      : statements.map((_, index): D1Result => ({ success: index !== statements.length - 1, results: [], meta: { changes: 0, last_row_id: 0 } })),
  };
}

const decodeQueryPlan = Schema.decodeUnknownSync(Schema.Array(looseStruct({ detail: Schema.String })));

it.effect("pure capability actions enforce strict input validation, defaults, refusals, and fault propagation with zero D1 or Discord", () =>
  withFakeOperation(Effect.gen(function* () {
    const unusedFeeds = Context.make(GuildFeedsReads, {
      readBounties: () => Effect.die(new Error("readBounties must not run")),
      readBankStock: () => Effect.die(new Error("readBankStock must not run")),
      readRaidLockouts: () => Effect.die(new Error("readRaidLockouts must not run")),
    });

    const unusedOrders = Context.make(GuildWorkOrderReads, {
      lists: () => Effect.die(new Error("lists must not run")),
    });

    const unusedUploads = Context.make(OfficerUploadStatusReads, {
      read: () => Effect.die(new Error("read must not run")),
    });

    for (const bad of [{ extra: 1 }, { ["__proto__"]: {} }, Object.create({}), null, [], "x"] as const) {
      const bountyBad = yield* Effect.result(runEffect(guildBountiesAction, bad, unusedFeeds));
      assert.ok(Result.isFailure(bountyBad) && bountyBad.failure instanceof InvalidInput);

      const orderBad = yield* Effect.result(runEffect(guildWorkOrdersAction, bad, unusedOrders));
      assert.ok(Result.isFailure(orderBad) && orderBad.failure instanceof InvalidInput);

      const uploadBad = yield* Effect.result(runEffect(myAddonUploadsAction, bad, unusedUploads));
      assert.ok(Result.isFailure(uploadBad) && uploadBad.failure instanceof InvalidInput);
    }

    for (const badBank of [{ item_id: 0 }, { item_id: -5 }, { item_id: 1.5 }, { item_id: "13468" }, { extra: 1 }] as const) {
      const res = yield* Effect.result(runEffect(guildBankStockAction, badBank, unusedFeeds));
      assert.ok(Result.isFailure(res) && res.failure instanceof InvalidInput, JSON.stringify(badBank));
    }

    for (const badLockout of [{ scope: "all" }, { scope: "" }, { scope: 1 }, { extra: 1 }] as const) {
      const res = yield* Effect.result(runEffect(raidLockoutsAction, badLockout, unusedFeeds));
      assert.ok(Result.isFailure(res) && res.failure instanceof InvalidInput, JSON.stringify(badLockout));
    }

    assert.strictEqual(
      yield* chatTool(guildBountiesAction, unusedFeeds).run('{"extra":1}', { id: "c1" }),
      JSON.stringify({ error: GUILD_BOUNTIES_INVALID_MESSAGE }),
    );
    assert.strictEqual(
      yield* chatTool(guildBountiesAction, unusedFeeds).run('{"__proto__":{}}', { id: "c2" }),
      JSON.stringify({ error: GUILD_BOUNTIES_INVALID_MESSAGE }),
    );
    assert.strictEqual(
      yield* chatTool(guildBankStockAction, unusedFeeds).run('{"item_id":0}', { id: "c3" }),
      JSON.stringify({ error: GUILD_BANK_STOCK_INVALID_MESSAGE }),
    );
    assert.strictEqual(
      yield* chatTool(raidLockoutsAction, unusedFeeds).run('{"scope":"everyone"}', { id: "c4" }),
      JSON.stringify({ error: RAID_LOCKOUTS_INVALID_MESSAGE }),
    );
    assert.strictEqual(
      yield* chatTool(guildWorkOrdersAction, unusedOrders).run('{"extra":true}', { id: "c5" }),
      JSON.stringify({ error: GUILD_WORK_ORDERS_INVALID_MESSAGE }),
    );
    assert.strictEqual(
      yield* chatTool(myAddonUploadsAction, unusedUploads).run('{"member":"other"}', { id: "c6" }),
      JSON.stringify({ error: MY_ADDON_UPLOADS_INVALID_MESSAGE }),
    );

    const seenScopes: string[] = [];
    const seenItems: (number | undefined)[] = [];

    const okFeeds = Context.make(GuildFeedsReads, {
      readBounties: () => Effect.succeed({
        status: "ok",
        runs: [{ text: "Blackrock Depths key", recruits: 2, missing_roles: ["tank"], my_role: "healer" }],
        truncated: false,
        goals: [{ text: "Onyxia attunement" }],
      }),
      readBankStock: itemId => {
        seenItems.push(itemId);

        return Effect.succeed({
          status: "ok",
          items: [{ item_id: 13468, count: 14 }],
          banks: 1,
          truncated: false,
          incomplete: false,
        });
      },
      readRaidLockouts: scope => {
        seenScopes.push(scope);

        return Effect.succeed({
          status: "ok",
          scope,
          lockouts: [{ character: "Alder Stone", instance: "Karazhan", reset_at: NOW_SECONDS + 3600, max_players: 10, bosses_killed: 4 }],
          truncated: false,
        });
      },
    });

    const bountyOk = yield* Effect.result(runEffect(guildBountiesAction, {}, okFeeds));
    assert.deepStrictEqual(bountyOk, Result.succeed({
      runs: [{ text: "Blackrock Depths key", recruits: 2, missing_roles: ["tank"], my_role: "healer" }],
      truncated: false,
      goals: [{ text: "Onyxia attunement" }],
    }));

    assert.ok(Result.isSuccess(yield* Effect.result(runEffect(guildBankStockAction, {}, okFeeds))));
    assert.ok(Result.isSuccess(yield* Effect.result(runEffect(guildBankStockAction, { item_id: 13468 }, okFeeds))));
    assert.deepStrictEqual(seenItems, [undefined, 13468]);

    assert.ok(Result.isSuccess(yield* Effect.result(runEffect(raidLockoutsAction, {}, okFeeds))));
    assert.ok(Result.isSuccess(yield* Effect.result(runEffect(raidLockoutsAction, { scope: "guild" }, okFeeds))));
    assert.deepStrictEqual(seenScopes, ["mine", "guild"]);

    const deniedFeeds = Context.make(GuildFeedsReads, {
      readBounties: () => Effect.succeed({ status: "not_member" }),
      readBankStock: () => Effect.succeed({ status: "not_member" }),
      readRaidLockouts: () => Effect.succeed({ status: "not_member" }),
    });

    assert.deepStrictEqual(yield* Effect.result(runEffect(guildBountiesAction, {}, deniedFeeds)), Result.fail({ error: GUILD_BOUNTIES_NOT_MEMBER_MESSAGE }));
    assert.deepStrictEqual(yield* Effect.result(runEffect(guildBankStockAction, {}, deniedFeeds)), Result.fail({ error: GUILD_BANK_STOCK_NOT_MEMBER_MESSAGE }));
    assert.deepStrictEqual(yield* Effect.result(runEffect(raidLockoutsAction, {}, deniedFeeds)), Result.fail({ error: RAID_LOCKOUTS_NOT_MEMBER_MESSAGE }));

    const deniedOrders = Context.make(GuildWorkOrderReads, { lists: () => Effect.succeed({ status: "not_member" }) });
    assert.deepStrictEqual(yield* Effect.result(runEffect(guildWorkOrdersAction, {}, deniedOrders)), Result.fail({ error: GUILD_WORK_ORDERS_NOT_MEMBER_MESSAGE }));

    const deniedUploads = Context.make(OfficerUploadStatusReads, { read: () => Effect.succeed({ status: "not_officer" }) });
    assert.deepStrictEqual(yield* Effect.result(runEffect(myAddonUploadsAction, {}, deniedUploads)), Result.fail(OFFICERS_ONLY));

    const d1Fault = new D1Failed({ operation: "test.read", cause: new Error("D1 down") });
    const leaseFault = new LeaseLost("run closed");

    const d1Exit = yield* Effect.exit(runEffect(guildBountiesAction, {}, Context.make(GuildFeedsReads, {
      readBounties: () => Effect.fail(d1Fault),
      readBankStock: () => Effect.fail(d1Fault),
      readRaidLockouts: () => Effect.fail(d1Fault),
    })));

    assert.strictEqual(Exit.isFailure(d1Exit) && Cause.squash(d1Exit.cause) === d1Fault, true);

    const leaseExit = yield* Effect.exit(runEffect(myAddonUploadsAction, {}, Context.make(OfficerUploadStatusReads, {
      read: () => Effect.fail(leaseFault),
    })));

    assert.strictEqual(Exit.isFailure(leaseExit) && Cause.squash(leaseExit.cause) === leaseFault, true);
  })));

layer(TestStoresLayer, { buildPerTest: true })("Agent Guild Feeds D1 Stores", suite => {
  suite.effect("BountyStore.readAgentBoard runs in 1 checked batch, omits private IDs/names, excludes departed members, bounds at 10 runs, and fails on broken batches", () =>
    Effect.gen(function* () {
      const { database, d1, counted } = yield* TestDatabase;

      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, ?, '[]', ?, ?)").run("m1", "Active Member", "raider", NOW, null);
      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, ?, '[]', ?, ?)").run("m2", "Active Recruit", "trial", NOW, null);
      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, ?, '[]', ?, ?)").run("m-left", "Departed Tank", "raider", NOW, NOW);

      database.prepare("INSERT INTO bounty_needs (member_id, slot, need_key, label, updated_at) VALUES ('m1', 1, 'brd-key', 'Shadowforge Key', ?)").run(NOW);
      database.prepare("INSERT INTO bounty_needs (member_id, slot, need_key, label, updated_at) VALUES ('m1', 2, 'ony-key', 'Onyxia Attunement', ?)").run(NOW);

      for (let i = 1; i <= 11; i += 1) {
        const runId = `run_${String(i).padStart(8, "0")}`;
        const created = new Date(Date.parse(NOW) + i * 1_000).toISOString();
        database.prepare("INSERT INTO bounty_runs (id, need_key, label, state, channel_id, message_id, created_at, updated_at) VALUES (?, ?, ?, 'open', 'chan-secret', 'msg-secret', ?, ?)")
          .run(runId, `key-${i}`, `Bounty Run ${i}`, created, created);
      }

      database.prepare("INSERT INTO bounty_runs (id, need_key, label, state, channel_id, created_at, updated_at) VALUES ('run_closed01', 'closed', 'Closed Run', 'done', 'chan-secret', ?, ?)")
        .run(NOW, NOW);

      database.prepare("INSERT INTO bounty_needs (member_id, slot, need_key, label, updated_at) VALUES ('m2', 1, 'key-1', 'Bounty Run 1', ?)").run(NOW);
      database.prepare("INSERT INTO bounty_run_members (run_id, member_id, role, need_key, joined_at) VALUES ('run_00000001', 'm2', 'recruit', 'key-1', ?)").run(NOW);
      database.prepare("INSERT INTO bounty_run_members (run_id, member_id, role, need_key, joined_at) VALUES ('run_00000001', 'm1', 'healer', 'key-1', ?)").run(NOW);
      database.prepare("INSERT INTO bounty_run_members (run_id, member_id, role, need_key, joined_at) VALUES ('run_00000001', 'm-left', 'tank', 'key-1', ?)").run(NOW);

      const measured = yield* measureEffect(counted, Effect.flatMap(BountyStore, store => store.readAgentBoard("m1")));

      assert.deepStrictEqual(measured.counts, { statements: 4, batches: 1 });
      assert.strictEqual(measured.value.status, "ok");

      if (measured.value.status !== "ok") assert.fail("Expected ok board");
      assert.strictEqual(measured.value.runs.length, 10);
      assert.strictEqual(measured.value.truncated, true);
      assert.deepStrictEqual(measured.value.runs[0], {
        text: "Bounty Run 1",
        recruits: 1,
        missing_roles: ["tank"],
        my_role: "healer",
      });
      assert.deepStrictEqual(measured.value.goals, [{ text: "Shadowforge Key" }, { text: "Onyxia Attunement" }]);

      const rawJson = JSON.stringify(measured.value);
      assert.strictEqual(rawJson.includes("chan-secret"), false);
      assert.strictEqual(rawJson.includes("msg-secret"), false);
      assert.strictEqual(rawJson.includes("Departed Tank"), false);
      assert.strictEqual(rawJson.includes("Active Recruit"), false);
      assert.strictEqual(rawJson.includes("Closed Run"), false);

      const departed = yield* Effect.flatMap(BountyStore, store => store.readAgentBoard("m-left"));
      assert.deepStrictEqual(departed, { status: "not_member" });

      for (const mode of ["truncated", "failed-entry"] as const) {
        const exit = yield* Effect.exit(
          Effect.flatMap(BountyStore, store => store.readAgentBoard("m1")).pipe(
            Effect.provide(BountyStore.layer(makeBrokenBatchDb(d1, mode))),
          ),
        );

        expectD1Failure(exit, "bounty.readAgentBoard");
      }
    }));

  suite.effect("MemberKeyStore.readConfirmedSettings powers guild_bank_stock and raid_lockouts in 1 batch each with duplicate-owner, expiry, limit, and fail-closed safety checks", () =>
    Effect.gen(function* () {
      const { database, d1, counted } = yield* TestDatabase;

      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, ?, '[]', ?, ?)").run("off1", "Officer One", "officer", NOW, null);
      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, ?, '[]', ?, ?)").run("off2", "Officer Two", "gm", NOW, null);
      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, ?, '[]', ?, ?)").run("m1", "Raider One", "raider", NOW, null);
      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, ?, '[]', ?, ?)").run("m2", "Raider Two", "raider", NOW, null);
      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, ?, '[]', ?, ?)").run("guest1", "Guest User", "guest", NOW, null);
      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, ?, '[]', ?, ?)").run("left1", "Former Member", "officer", NOW, NOW);

      database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, 'off1', 'Bank', 'Alpha', 'warrior', 'arms', 'melee', 1)").run();
      database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (2, 'off2', 'Bank', 'Beta', 'paladin', 'holy', 'healer', 1)").run();
      database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (3, 'm1', 'Alder', 'Stone', 'priest', 'holy', 'healer', 1)").run();
      database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (4, 'm1', 'Shared', 'Twin', 'mage', 'frost', 'ranged', 0)").run();
      database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (5, 'm2', 'Shared', 'Twin', 'rogue', 'combat', 'melee', 1)").run();
      database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (6, 'm2', 'Bramble', 'Oak', 'druid', 'restoration', 'healer', 0)").run();
      database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (7, 'left1', 'Gone', 'Bank', 'warrior', 'fury', 'melee', 1)").run();

      database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at) VALUES ('dev1', 'off1', 'h1', 'PC', ?)").run(NOW);

      const rosterPayload = JSON.stringify({
        kind: "guild_roster",
        guild: "Tiger Team",
        count: 6,
        names: ["Bank Alpha", "Bank Beta", "Alder Stone", "Shared Twin", "Bramble Oak", "Gone Bank"],
      });

      database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, received_at, ambiguous) VALUES ('ev-roster', 'dev1', 'inst1', 1, 'guild_roster', ?, ?, 1, ?, 0)").run(NOW_SECONDS - 60, rosterPayload, NOW);
      database.prepare("INSERT INTO guild_roster_events (event_id, outcome, decided_at) VALUES ('ev-roster', 'applied', ?)").run(NOW);
      database.prepare("INSERT INTO guild_roster_scan (id, scan_at, event_id) VALUES (1, ?, 'ev-roster')").run(NOW_SECONDS - 60);

      const bank1Reagents = Array.from({ length: 22 }, (_, i) => ({ item_id: 1000 + i, count: i + 1 }));
      database.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, 'off1')")
        .run("qm:bank:off1:1", JSON.stringify({ character: "Bank Alpha", designated: true, reagents: bank1Reagents }), NOW);
      database.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, 'off2')")
        .run("qm:bank:off2:2", JSON.stringify({ character: "Bank Beta", designated: true, reagents: [{ item_id: 1000, count: 10 }] }), NOW);
      database.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, 'm1')")
        .run("qm:bank:m1:3", JSON.stringify({ character: "Alder Stone", designated: true, reagents: [{ item_id: 1000, count: 999 }] }), NOW);
      database.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, 'left1')")
        .run("qm:bank:left1:7", JSON.stringify({ character: "Gone Bank", designated: true, reagents: [{ item_id: 1000, count: 888 }] }), NOW);

      database.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, 'm1')")
        .run("qm:lockouts:m1:3", JSON.stringify({
          character_name: "Alder Stone",
          shared: true,
          lockouts: [
            { instance_name: "Karazhan", lockout_id: "secret-id-1", reset_at: NOW_SECONDS + 7200, max_players: 10, killed_bosses: ["Attumen", "Moroes"] },
            { instance_name: "Expired Raid", lockout_id: "secret-id-2", reset_at: NOW_SECONDS - 60, max_players: 25, killed_bosses: ["Gruul"] },
          ],
        }), NOW);
      database.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, 'm1')")
        .run("qm:lockouts:m1:4", JSON.stringify({
          character_name: "Shared Twin",
          shared: true,
          lockouts: [{ instance_name: "Ambiguous Raid", lockout_id: 99, reset_at: NOW_SECONDS + 7200, max_players: 25, killed_bosses: ["Boss"] }],
        }), NOW);
      database.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, 'm2')")
        .run("qm:lockouts:m2:6", JSON.stringify({
          character_name: "Bramble Oak",
          shared: true,
          lockouts: [{ instance_name: "Hyjal Summit", lockout_id: "secret-hyjal", reset_at: NOW_SECONDS + 3600, max_players: 25, killed_bosses: ["Rage Winterchill", "Anetheron", "Kazrogal"] }],
        }), NOW);

      const tools = guildFeedTools("m1", NOW);
      const bankTool = tools.find(t => t.definition.function.name === "guild_bank_stock");
      const lockoutTool = tools.find(t => t.definition.function.name === "raid_lockouts");
      assert.ok(bankTool !== undefined && lockoutTool !== undefined);

      const ops = botOperationLayer({ DB: counted });

      const bankAll = yield* measureEffect(counted, bankTool.run("{}", { id: "b1" }).pipe(Effect.provide(ops)));
      assert.deepStrictEqual(bankAll.counts, { statements: 4, batches: 1 });
      const parsedBank = JSON.parse(bankAll.value);
      assert.strictEqual(parsedBank.banks, 2);
      assert.strictEqual(parsedBank.items.length, 20);
      assert.strictEqual(parsedBank.truncated, true);
      assert.strictEqual(parsedBank.incomplete, false);
      assert.deepStrictEqual(parsedBank.items[0], { item_id: 1000, count: 11 });

      const bankFiltered = yield* measureEffect(counted, bankTool.run(JSON.stringify({ item_id: 1000 }), { id: "b2" }).pipe(Effect.provide(ops)));
      assert.deepStrictEqual(bankFiltered.counts, { statements: 4, batches: 1 });
      assert.deepStrictEqual(JSON.parse(bankFiltered.value), {
        items: [{ item_id: 1000, count: 11 }],
        banks: 2,
        truncated: false,
        incomplete: false,
      });

      const incompleteTool = guildFeedTools("m1", NOW, { maxSettings: 1 }).find(t => t.definition.function.name === "guild_bank_stock");
      assert.ok(incompleteTool !== undefined);
      const incompleteBank = JSON.parse(yield* incompleteTool.run("{}", { id: "b-inc" }).pipe(Effect.provide(ops)));
      assert.strictEqual(incompleteBank.incomplete, true);

      const identityLimitTool = guildFeedTools("m1", NOW, { maxIdentities: 3 }).find(t => t.definition.function.name === "guild_bank_stock");
      assert.ok(identityLimitTool !== undefined);
      const limitExit = yield* Effect.exit(identityLimitTool.run("{}", { id: "b-lim" }).pipe(Effect.provide(ops)));
      assert.strictEqual(Exit.isFailure(limitExit), true, "exceeding identity safety limit must fail closed");

      const mineLockouts = yield* measureEffect(counted, lockoutTool.run("{}", { id: "l1" }).pipe(Effect.provide(ops)));
      assert.deepStrictEqual(mineLockouts.counts, { statements: 4, batches: 1 });
      assert.deepStrictEqual(JSON.parse(mineLockouts.value), {
        scope: "mine",
        lockouts: [{ character: "Alder Stone", instance: "Karazhan", reset_at: NOW_SECONDS + 7200, max_players: 10, bosses_killed: 2 }],
        truncated: false,
      });
      assert.strictEqual(mineLockouts.value.includes("secret-id-1"), false);
      assert.strictEqual(mineLockouts.value.includes("Attumen"), false);
      assert.strictEqual(mineLockouts.value.includes("Ambiguous Raid"), false);

      const guildLockouts = yield* measureEffect(counted, lockoutTool.run(JSON.stringify({ scope: "guild" }), { id: "l2" }).pipe(Effect.provide(ops)));
      assert.deepStrictEqual(guildLockouts.counts, { statements: 4, batches: 1 });
      assert.deepStrictEqual(JSON.parse(guildLockouts.value), {
        scope: "guild",
        lockouts: [
          { character: "Bramble Oak", instance: "Hyjal Summit", reset_at: NOW_SECONDS + 3600, max_players: 25, bosses_killed: 3 },
          { character: "Alder Stone", instance: "Karazhan", reset_at: NOW_SECONDS + 7200, max_players: 10, bosses_killed: 2 },
        ],
        truncated: false,
      });

      const guestBank = guildFeedTools("guest1", NOW).find(t => t.definition.function.name === "guild_bank_stock");
      assert.ok(guestBank !== undefined);
      assert.deepStrictEqual(JSON.parse(yield* guestBank.run("{}", { id: "g1" }).pipe(Effect.provide(ops))), { error: GUILD_BANK_STOCK_NOT_MEMBER_MESSAGE });

      const leftLockouts = guildFeedTools("left1", NOW).find(t => t.definition.function.name === "raid_lockouts");
      assert.ok(leftLockouts !== undefined);
      assert.deepStrictEqual(JSON.parse(yield* leftLockouts.run("{}", { id: "g2" }).pipe(Effect.provide(ops))), { error: RAID_LOCKOUTS_NOT_MEMBER_MESSAGE });

      for (const mode of ["truncated", "failed-entry"] as const) {
        const exit = yield* Effect.exit(
          Effect.flatMap(MemberKeyStore, store => store.readConfirmedSettings({ kind: "bank", memberId: "m1" })).pipe(
            Effect.provide(MemberKeyStore.layer(makeBrokenBatchDb(d1, mode))),
          ),
        );

        expectD1Failure(exit, "member-key.readConfirmedSettings");
      }
    }));

  suite.effect("WorkOrderStore.readAgentLists runs in 1 zero-write batch, filters third-party targets, applies read-time expiry, omits notes/names, and bounds each bucket at 5", () =>
    Effect.gen(function* () {
      const { database, d1, counted } = yield* TestDatabase;

      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, 'raider', '[]', ?, ?)").run("m1", "Caller", NOW, null);
      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, 'raider', '[]', ?, ?)").run("m2", "Other", NOW, null);
      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, 'raider', '[]', ?, ?)").run("m3", "Third", NOW, null);
      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, 'raider', '[]', ?, ?)").run("m-left", "Left", NOW, NOW);

      const future = "2026-12-27T18:00:00.000Z";
      const past = "2026-12-19T18:00:00.000Z";

      const insertOrder = database.prepare(`INSERT INTO guild_work_orders
        (id, request_key, requester_id, target_member_id, crafter_id, profession, recipe_key, recipe_name, item_name, item_id, recipe_id,
          quantity, materials, note, state, created_at, updated_at, claimed_at, ready_at, closed_at, expires_at)
        VALUES (?, ?, ?, ?, ?, 'tailoring', ?, ?, ?, 14046, 18405, 1, 'have', 'secret private note', ?, ?, ?, ?, ?, NULL, ?)`);

      for (let i = 1; i <= 6; i += 1) {
        const created = new Date(Date.parse(NOW) + i * 1_000).toISOString();
        insertOrder.run(`wo_${String(i).padStart(32, "0")}`, `k-avail-${i}`, "m2", i === 1 ? "m1" : null, null, `r${i}`, `Open Bag ${i}`, `Bag ${i}`, "open", created, created, null, null, future);
      }

      insertOrder.run("wo_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "k-third", "m2", "m3", null, "r-third", "Third Party Only", "Third Bag", "open", NOW, NOW, null, null, future);
      insertOrder.run("wo_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "k-exp-open", "m2", null, null, "r-exp", "Expired Open Order", "Expired Bag", "open", NOW, NOW, null, null, past);
      insertOrder.run("wo_cccccccccccccccccccccccccccccccc", "k-claimed-ok", "m2", null, "m1", "r-claim1", "Active Claimed", "Claimed Bag", "claimed", NOW, NOW, NOW, null, future);
      insertOrder.run("wo_dddddddddddddddddddddddddddddddd", "k-claimed-exp", "m2", null, "m1", "r-claim2", "Expired Claimed", "Expired Claim Bag", "claimed", NOW, NOW, NOW, null, past);
      insertOrder.run("wo_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", "k-ready-old", "m2", null, "m1", "r-ready", "Ready Past Expiry", "Ready Bag", "ready", NOW, NOW, NOW, NOW, past);
      insertOrder.run("wo_ffffffffffffffffffffffffffffffff", "k-req-exp", "m1", null, null, "r-req1", "My Expired Request", "My Exp Bag", "open", "2026-12-20T17:00:00.000Z", NOW, null, null, past);
      insertOrder.run("wo_11111111111111111111111111111111", "k-req-ready", "m1", null, "m2", "r-req2", "My Ready Request", "My Ready Bag", "ready", "2026-12-20T17:30:00.000Z", NOW, NOW, NOW, past);

      const measured = yield* measureEffect(counted, Effect.flatMap(WorkOrderStore, store => store.readAgentLists("m1", NOW)));
      assert.deepStrictEqual(measured.counts, { statements: 4, batches: 1 });
      assert.strictEqual(measured.value.status, "ok");

      if (measured.value.status !== "ok") assert.fail("Expected ok work order lists");
      assert.strictEqual(measured.value.available.orders.length, 5);
      assert.strictEqual(measured.value.available.truncated, true);
      assert.strictEqual(measured.value.available.orders[0]?.targeted, true);
      assert.deepStrictEqual(
        measured.value.claimedByMe.orders.map(order => [order.recipe, order.state]),
        [["Active Claimed", "claimed"], ["Ready Past Expiry", "ready"]],
      );
      assert.strictEqual(measured.value.claimedByMe.truncated, false);
      assert.deepStrictEqual(
        measured.value.requestedByMe.orders.map(order => [order.recipe, order.state]),
        [["My Ready Request", "ready"], ["My Expired Request", "expired"]],
      );

      const rawJson = JSON.stringify(measured.value);
      assert.strictEqual(rawJson.includes("Third Party Only"), false);
      assert.strictEqual(rawJson.includes("Expired Open Order"), false);
      assert.strictEqual(rawJson.includes("Expired Claimed"), false);
      assert.strictEqual(rawJson.includes("secret private note"), false);
      assert.strictEqual(rawJson.includes("requester_id"), false);

      const storedExpiredState = database.prepare("SELECT state FROM guild_work_orders WHERE id = 'wo_ffffffffffffffffffffffffffffffff'").get()?.["state"];
      assert.strictEqual(storedExpiredState, "open", "readAgentLists must perform zero writes");

      const departed = yield* Effect.flatMap(WorkOrderStore, store => store.readAgentLists("m-left", NOW));
      assert.deepStrictEqual(departed, { status: "not_member" });

      for (const mode of ["truncated", "failed-entry"] as const) {
        const exit = yield* Effect.exit(
          Effect.flatMap(WorkOrderStore, store => store.readAgentLists("m1", NOW)).pipe(
            Effect.provide(WorkOrderStore.layer(makeBrokenBatchDb(d1, mode))),
          ),
        );

        expectD1Failure(exit, "work-order.readAgentLists");
      }
    }));

  suite.effect("new store SQL queries use existing indexes without full table scans on hot paths", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;

      const plan = (sql: string, ...binds: (string | number)[]) =>
        decodeQueryPlan(database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...binds)).map(r => r.detail).join(" | ");

      assert.match(
        plan("SELECT id, label FROM bounty_runs WHERE state = 'open' ORDER BY created_at, id LIMIT ?", 11),
        /USING (?:COVERING )?INDEX idx_bounty_runs_open/u,
      );
      assert.match(
        plan("SELECT label FROM bounty_needs WHERE member_id = ? ORDER BY slot LIMIT 2", "m1"),
        /USING (?:COVERING )?INDEX sqlite_autoindex_bounty_needs_1|USING PRIMARY KEY/u,
      );
      assert.match(
        plan("SELECT key, value FROM settings WHERE key >= ? AND key < ? ORDER BY key LIMIT ?", "qm:bank:", "qm:bank;", 201),
        /USING (?:COVERING )?INDEX sqlite_autoindex_settings_1|USING PRIMARY KEY/u,
      );
      assert.match(
        plan("SELECT e.received_at FROM addon_events e WHERE e.device_id = ? ORDER BY e.received_at DESC, e.seq DESC LIMIT 1", "dev1"),
        /USING (?:COVERING )?INDEX idx_addon_events_device_recent/u,
      );
      assert.match(
        plan("SELECT COUNT(*) AS count FROM addon_events e JOIN addon_devices d ON d.id = e.device_id AND d.revoked_at IS NULL WHERE e.ambiguous = 1 AND d.member_id = ?", "off1"),
        /USING (?:COVERING )?INDEX idx_addon_events_ambiguous/u,
      );
      assert.match(
        plan("SELECT o.id FROM guild_work_orders o WHERE o.state = 'open' AND o.expires_at > ? AND o.requester_id <> ? ORDER BY o.created_at, o.id LIMIT ?", NOW, "m1", 6),
        /USING (?:COVERING )?INDEX idx_guild_work_orders_state/u,
      );
      assert.match(
        plan("SELECT o.id FROM guild_work_orders o WHERE o.crafter_id = ? AND o.state IN ('claimed', 'ready') ORDER BY o.claimed_at, o.id LIMIT ?", "m1", 6),
        /USING (?:COVERING )?INDEX idx_guild_work_orders_crafter/u,
      );
      assert.match(
        plan("SELECT o.id FROM guild_work_orders o WHERE o.requester_id = ? ORDER BY o.created_at DESC, o.id DESC LIMIT ?", "m1", 6),
        /USING (?:COVERING )?INDEX idx_guild_work_orders_requester/u,
      );
    }));

  suite.effect("readAgentOfficerUploadStatus distinguishes check-ins from uploads and isolates revoked devices and other officers", () =>
    Effect.gen(function* () {
      const { database, counted } = yield* TestDatabase;

      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('off1', 'Officer One', 'officer', '[]', ?)").run(NOW);
      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('off2', 'Officer Two', 'officer', '[]', ?)").run(NOW);

      const noDev = yield* measureEffect(counted, readAgentOfficerUploadStatus("off1", NOW));
      assert.deepStrictEqual(noDev.counts, { statements: 4, batches: 1 });
      assert.deepStrictEqual(noDev.value, { status: "ok", kind: "no_devices", lastUploadAt: null, staleDays: null, heldCount: 0 });

      database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at, last_seen_at, revoked_at) VALUES ('dev-checkin', 'off1', 'h1', 'SecretLaptop', '2026-12-01T00:00:00.000Z', ?, NULL)").run(NOW);
      database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at, last_seen_at, revoked_at) VALUES ('dev-revoked', 'off1', 'h2', 'OldPC', '2026-12-01T00:00:00.000Z', ?, ?)").run(NOW, NOW);
      database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at, last_seen_at, revoked_at) VALUES ('dev-other', 'off2', 'h3', 'OtherPC', '2026-12-01T00:00:00.000Z', ?, NULL)").run(NOW);

      database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, received_at, ambiguous) VALUES ('rev:1', 'dev-revoked', 'rev', 1, 'roster', 100, '{}', 1, ?, 1)").run(NOW);
      database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, received_at, ambiguous) VALUES ('oth:1', 'dev-other', 'oth', 1, 'roster', 100, '{}', 1, '2026-12-20T17:55:00.000Z', 1)").run();

      const checkInOnly = yield* readAgentOfficerUploadStatus("off1", NOW);
      assert.deepStrictEqual(checkInOnly, { status: "ok", kind: "no_uploads_yet", lastUploadAt: null, staleDays: null, heldCount: 0 });

      database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, received_at, ambiguous) VALUES ('own:1', 'dev-checkin', 'own', 1, 'award', 100, '{}', 1, '2026-12-10T18:00:00.000Z', 1)").run();
      const stale = yield* readAgentOfficerUploadStatus("off1", NOW);
      assert.deepStrictEqual(stale, { status: "ok", kind: "uploaded", lastUploadAt: "2026-12-10T18:00:00.000Z", staleDays: 10, heldCount: 1 });
      assert.strictEqual(JSON.stringify(stale).includes("SecretLaptop"), false);
      assert.strictEqual(JSON.stringify(stale).includes("17:55"), false);

      const provided = yield* Effect.flatMap(AddonSyncStore, store => store.readOfficerUploadStatus("off1", NOW)).pipe(
        Effect.provide(botStoresLayer({ DB: counted })),
      );

      assert.strictEqual(provided.isOfficer, true);
    }));
});
