import { assert, it, layer } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type { D1Database, D1PreparedStatement, D1Result, D1Value } from "@tiger/core/d1-types";
import { looseStruct } from "@tiger/core/schema";
import { guildFeedTools } from "../../src/agent-guild-feeds.ts";
import { workOrderTools } from "../../src/cartridges/guild-crafts/runtime.ts";
import { chatTool } from "../../src/capabilities/chat-tool.ts";
import { InvalidInput, runEffect } from "../../src/capabilities/contract.ts";
import {
  GUILD_BANK_STOCK_INVALID_MESSAGE,
  GUILD_BANK_STOCK_NOT_MEMBER_MESSAGE,
  GUILD_BOUNTIES_INVALID_MESSAGE,
  GUILD_BOUNTIES_NOT_MEMBER_MESSAGE,
  GuildBountiesOutput,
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
  GuildWorkOrdersOutput,
  guildWorkOrdersAction,
} from "../../src/capabilities/work-orders.ts";
import { readAgentOfficerUploadStatus } from "../../src/domain/addon-sync.ts";
import { botOperationLayer } from "../../src/operation-layer.ts";
import { AddonSyncStore } from "../../src/stores/addon-sync-store.ts";
import { BountyStore } from "../../src/stores/bounty-store.ts";
import { D1Failed } from "../../src/stores/d1.ts";
import { botStoresLayer } from "../../src/stores/layers.ts";
import { CONFIRMED_IDENTITY_SAFETY_LIMIT, MemberKeyStore } from "../../src/stores/member-key-store.ts";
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

const decodeGuildBountiesOutput = Schema.decodeUnknownSync(GuildBountiesOutput);

const decodeGuildWorkOrdersOutput = Schema.decodeUnknownSync(GuildWorkOrdersOutput);

interface RecordedQuery {
  readonly sql: string;
  readonly values: readonly D1Value[];
}

interface SqlRecorder {
  readonly db: D1Database;
  readonly queries: readonly RecordedQuery[];
  readonly batches: () => number;
  readonly clear: () => void;
}

function recordSqlD1(base: D1Database): SqlRecorder {
  const queries: RecordedQuery[] = [];
  let batchCount = 0;
  const meta = new WeakMap<D1PreparedStatement, { readonly raw: D1PreparedStatement; readonly sql: string; readonly values: readonly D1Value[] }>();

  const wrap = (raw: D1PreparedStatement, sql: string, values: readonly D1Value[]): D1PreparedStatement => {
    const wrapped: D1PreparedStatement = {
      bind: (...nextValues) => wrap(raw.bind(...nextValues), sql, nextValues),
      run: () => {
        queries.push({ sql, values });

        return raw.run();
      },
      first: <T extends object>() => {
        queries.push({ sql, values });

        return raw.first<T>();
      },
      all: <T extends object>() => {
        queries.push({ sql, values });

        return raw.all<T>();
      },
    };

    meta.set(wrapped, { raw, sql, values });

    return wrapped;
  };

  const runBatch = base.batch?.bind(base);

  const prepare = (sql: string): D1PreparedStatement => wrap(base.prepare(sql), sql, []);

  const db: D1Database = runBatch === undefined
    ? { prepare }
    : {
        prepare,
        batch: statements => {
          batchCount += 1;
          const unwrapped: D1PreparedStatement[] = [];

          for (const stmt of statements) {
            const info = meta.get(stmt);

            if (info !== undefined) {
              queries.push({ sql: info.sql, values: info.values });
              unwrapped.push(info.raw);
            } else {
              unwrapped.push(stmt);
            }
          }

          return runBatch(unwrapped);
        },
      };

  return {
    db,
    queries,
    batches: () => batchCount,
    clear: () => {
      queries.length = 0;
      batchCount = 0;
    },
  };
}

function makeMyAddonUploadsTool(requester: string, now: string) {
  return chatTool(myAddonUploadsAction, Context.make(OfficerUploadStatusReads, {
    read: () => readAgentOfficerUploadStatus(requester, now),
  }));
}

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
      assert.deepStrictEqual(bankAll.counts, { statements: 5, batches: 1 });
      const parsedBank = JSON.parse(bankAll.value);
      assert.strictEqual(parsedBank.banks, 2);
      assert.strictEqual(parsedBank.items.length, 20);
      assert.strictEqual(parsedBank.truncated, true);
      assert.strictEqual(parsedBank.incomplete, false);
      assert.deepStrictEqual(parsedBank.items[0], { item_id: 1000, count: 11 });

      const bankFiltered = yield* measureEffect(counted, bankTool.run(JSON.stringify({ item_id: 1000 }), { id: "b2" }).pipe(Effect.provide(ops)));
      assert.deepStrictEqual(bankFiltered.counts, { statements: 5, batches: 1 });
      assert.deepStrictEqual(JSON.parse(bankFiltered.value), {
        items: [{ item_id: 1000, count: 11 }],
        banks: 2,
        truncated: false,
        incomplete: false,
      });

      database.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, 'off1')")
        .run("qm:bank:guild", JSON.stringify({
          character: "Bank Alpha",
          designated: true,
          reagents: [{ item_id: 13512, count: 12 }, { item_id: 1000, count: 5 }],
        }), NOW);
      const sharedBank = yield* measureEffect(counted, bankTool.run("{}", { id: "b-shared" }).pipe(Effect.provide(ops)));
      assert.deepStrictEqual(sharedBank.counts, { statements: 5, batches: 1 });
      assert.deepStrictEqual(JSON.parse(sharedBank.value), {
        items: [{ item_id: 1000, count: 5 }, { item_id: 13512, count: 12 }],
        banks: 1,
        truncated: false,
        incomplete: false,
      });
      const sharedFiltered = JSON.parse(yield* bankTool.run(JSON.stringify({ item_id: 13512 }), { id: "b-shared-item" }).pipe(Effect.provide(ops)));
      assert.deepStrictEqual(sharedFiltered, {
        items: [{ item_id: 13512, count: 12 }],
        banks: 1,
        truncated: false,
        incomplete: false,
      });

      database.exec("BEGIN");
      const insLegacyBank = database.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, 'off1')");

      for (let i = 0; i < 210; i += 1) {
        insLegacyBank.run(
          `qm:bank:${String(i).padStart(3, "0")}:1`,
          JSON.stringify({ character: "Bank Alpha", designated: true, reagents: [{ item_id: 1000, count: 99 }] }),
          NOW,
        );
      }

      database.exec("COMMIT");

      const crowdedShared = JSON.parse(yield* bankTool.run("{}", { id: "b-crowded-shared" }).pipe(Effect.provide(ops)));
      assert.deepStrictEqual(crowdedShared, {
        items: [{ item_id: 1000, count: 5 }, { item_id: 13512, count: 12 }],
        banks: 1,
        truncated: false,
        incomplete: false,
      });

      database.prepare("UPDATE settings SET value = '{}' WHERE key = 'qm:bank:guild'").run();
      const malformedShared = JSON.parse(yield* bankTool.run("{}", { id: "b-malformed-shared" }).pipe(Effect.provide(ops)));
      assert.deepStrictEqual(malformedShared, {
        items: [],
        banks: 0,
        truncated: false,
        incomplete: false,
      });

      database.prepare("DELETE FROM settings WHERE key = 'qm:bank:guild' OR key LIKE 'qm:bank:0%' OR key LIKE 'qm:bank:1%' OR key LIKE 'qm:bank:2%'").run();

      const incompleteTool = guildFeedTools("m1", NOW, { maxSettings: 1 }).find(t => t.definition.function.name === "guild_bank_stock");
      assert.ok(incompleteTool !== undefined);
      const incompleteBank = JSON.parse(yield* incompleteTool.run("{}", { id: "b-inc" }).pipe(Effect.provide(ops)));
      assert.strictEqual(incompleteBank.incomplete, true);

      assert.strictEqual(CONFIRMED_IDENTITY_SAFETY_LIMIT, 2_000);
      const identityLimitTool = guildFeedTools("m1", NOW, { maxIdentities: 3 }).find(t => t.definition.function.name === "guild_bank_stock");
      assert.ok(identityLimitTool !== undefined);
      const limitExit = yield* Effect.exit(identityLimitTool.run("{}", { id: "b-lim" }).pipe(Effect.provide(ops)));
      assert.strictEqual(Exit.isFailure(limitExit), true, "exceeding identity safety limit must fail closed");

      const lockoutLimitExit = yield* Effect.exit(
        Effect.flatMap(MemberKeyStore, store => store.readConfirmedSettings({ kind: "guild_lockouts", memberId: "m1" }, { maxIdentities: 3 })),
      );

      expectD1Failure(lockoutLimitExit, "member-key.readConfirmedSettings");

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

  suite.effect("guild_work_orders orders claimedByMe by claimed_at ASC, id ASC matching WorkOrderStore.claimedByMe when 6 orders are claimed in reverse creation order", () =>
    Effect.gen(function* () {
      const { database, counted } = yield* TestDatabase;
      const future = "2026-12-27T18:00:00.000Z";

      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, 'raider', '[]', ?, NULL)").run("m1", "Crafter", NOW);
      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, 'raider', '[]', ?, NULL)").run("m2", "Requester", NOW);

      const insertOrder = database.prepare(`INSERT INTO guild_work_orders
        (id, request_key, requester_id, target_member_id, crafter_id, profession, recipe_key, recipe_name, item_name, item_id, recipe_id,
          quantity, materials, note, state, created_at, updated_at, claimed_at, ready_at, closed_at, expires_at)
        VALUES (?, ?, 'm2', NULL, 'm1', 'tailoring', ?, ?, ?, 14046, 18405, 1, 'have', NULL, 'claimed', ?, ?, ?, NULL, NULL, ?)`);

      for (let i = 1; i <= 6; i += 1) {
        const created = new Date(Date.parse(NOW) + i * 1_000).toISOString();
        const claimed = new Date(Date.parse(NOW) + (7 - i) * 60_000).toISOString();
        insertOrder.run(
          `wo_${String(i).padStart(32, "0")}`,
          `k-rev-claim-${i}`,
          `r-rev-${i}`,
          `Claimed Order ${i}`,
          `Item ${i}`,
          created,
          claimed,
          claimed,
          future,
        );
      }

      const ops = botOperationLayer({ DB: counted });
      const orderTool = workOrderTools({ requester: "m1", requestId: "req-rev-claim", now: NOW }).find(t => t.definition.function.name === "guild_work_orders");
      assert.ok(orderTool !== undefined);

      const parsed = decodeGuildWorkOrdersOutput(JSON.parse(yield* orderTool.run("{}", { id: "c-rev-claim" }).pipe(Effect.provide(ops))));

      assert.strictEqual(parsed.claimedByMe.truncated, true);
      assert.deepStrictEqual(
        parsed.claimedByMe.orders.map(order => order.recipe),
        ["Claimed Order 6", "Claimed Order 5", "Claimed Order 4", "Claimed Order 3", "Claimed Order 2"],
      );

      const storeClaimed = yield* Effect.flatMap(WorkOrderStore, store => store.claimedByMe("m1", NOW, 5));
      assert.deepStrictEqual(
        parsed.claimedByMe.orders.map(order => order.id),
        storeClaimed.map(order => order.id),
      );
    }));

  suite.effect("guild_bounties breaks equal created_at ties by id ASC for both runs and participants matching BountyStore.listOpenRuns", () =>
    Effect.gen(function* () {
      const { database, counted } = yield* TestDatabase;

      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, 'raider', '[]', ?, NULL)").run("m1", "Raider One", NOW);
      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, 'raider', '[]', ?, NULL)").run("m2", "Recruit Two", NOW);

      const insRun = database.prepare("INSERT INTO bounty_runs (id, need_key, label, state, channel_id, created_at, updated_at) VALUES (?, ?, ?, 'open', 'ch1', ?, ?)");

      for (let i = 11; i >= 1; i -= 1) {
        insRun.run(`run_${String(i).padStart(8, "0")}`, `eq-key-${i}`, `Equal Time Run ${i}`, NOW, NOW);
      }

      database.prepare("INSERT INTO bounty_needs (member_id, slot, need_key, label, updated_at) VALUES ('m2', 1, 'eq-key-1', 'Equal Time Run 1', ?)").run(NOW);
      database.prepare("INSERT INTO bounty_run_members (run_id, member_id, role, need_key, joined_at) VALUES ('run_00000001', 'm2', 'recruit', 'eq-key-1', ?)").run(NOW);
      database.prepare("INSERT INTO bounty_run_members (run_id, member_id, role, need_key, joined_at) VALUES ('run_00000001', 'm1', 'healer', 'eq-key-1', ?)").run(NOW);

      const ops = botOperationLayer({ DB: counted });
      const bountyTool = guildFeedTools("m1", NOW).find(t => t.definition.function.name === "guild_bounties");
      assert.ok(bountyTool !== undefined);

      const parsed11 = decodeGuildBountiesOutput(JSON.parse(yield* bountyTool.run("{}", { id: "c-eq-11" }).pipe(Effect.provide(ops))));
      assert.strictEqual(parsed11.truncated, true);
      assert.deepStrictEqual(
        parsed11.runs.map(run => run.text),
        Array.from({ length: 10 }, (_, idx) => `Equal Time Run ${idx + 1}`),
      );
      assert.deepStrictEqual(parsed11.runs[0], {
        text: "Equal Time Run 1",
        recruits: 1,
        missing_roles: ["tank"],
        my_role: "healer",
      });

      insRun.run("run_00000000", "eq-key-0", "Equal Time Run 0", NOW, NOW);
      database.prepare("INSERT INTO bounty_needs (member_id, slot, need_key, label, updated_at) VALUES ('m2', 2, 'eq-key-0', 'Equal Time Run 0', ?)").run(NOW);
      database.prepare("INSERT INTO bounty_run_members (run_id, member_id, role, need_key, joined_at) VALUES ('run_00000000', 'm2', 'recruit', 'eq-key-0', ?)").run(NOW);
      database.prepare("INSERT INTO bounty_run_members (run_id, member_id, role, need_key, joined_at) VALUES ('run_00000000', 'm1', 'tank', 'eq-key-0', ?)").run(NOW);

      const parsed12 = decodeGuildBountiesOutput(JSON.parse(yield* bountyTool.run("{}", { id: "c-eq-12" }).pipe(Effect.provide(ops))));
      assert.strictEqual(parsed12.truncated, true);
      assert.deepStrictEqual(
        parsed12.runs.map(run => run.text),
        Array.from({ length: 10 }, (_, idx) => `Equal Time Run ${idx}`),
      );
      assert.deepStrictEqual(parsed12.runs[0], {
        text: "Equal Time Run 0",
        recruits: 1,
        missing_roles: ["healer"],
        my_role: "tank",
      });

      const storeRuns = yield* Effect.flatMap(BountyStore, store => store.listOpenRuns());
      assert.deepStrictEqual(
        parsed12.runs.map(run => run.text),
        storeRuns.slice(0, 10).map(run => run.label),
      );
    }));

  suite.effect("guest and non-eligible rank members are refused by all 5 tools while eligible member rank succeeds on the 4 member tools", () =>
    Effect.gen(function* () {
      const { database, counted } = yield* TestDatabase;

      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, ?, '[]', ?, NULL)").run("off1", "Officer One", "officer", NOW);
      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, ?, '[]', ?, NULL)").run("mem1", "Plain Member", "member", NOW);
      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, ?, '[]', ?, NULL)").run("guest1", "Guest Person", "guest", NOW);
      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, ?, '[]', ?, NULL)").run("app1", "Applicant Person", "applicant", NOW);

      database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, 'off1', 'Bank', 'Chief', 'warrior', 'arms', 'melee', 1)").run();
      database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at) VALUES ('dev1', 'off1', 'h1', 'PC', ?)").run(NOW);
      database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, received_at, ambiguous) VALUES ('ev-r', 'dev1', 'i1', 1, 'guild_roster', ?, ?, 1, ?, 0)")
        .run(NOW_SECONDS - 60, JSON.stringify({ kind: "guild_roster", guild: "Tiger Team", count: 1, names: ["Bank Chief"] }), NOW);
      database.prepare("INSERT INTO guild_roster_events (event_id, outcome, decided_at) VALUES ('ev-r', 'applied', ?)").run(NOW);
      database.prepare("INSERT INTO guild_roster_scan (id, scan_at, event_id) VALUES (1, ?, 'ev-r')").run(NOW_SECONDS - 60);

      database.prepare("INSERT INTO bounty_runs (id, need_key, label, state, channel_id, created_at, updated_at) VALUES ('run_00000001', 'k1', 'Open Bounty', 'open', 'ch1', ?, ?)").run(NOW, NOW);
      database.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('qm:bank:off1:1', ?, ?, 'off1')")
        .run(JSON.stringify({ character: "Bank Chief", designated: true, reagents: [{ item_id: 13468, count: 5 }] }), NOW);
      database.prepare(`INSERT INTO guild_work_orders
        (id, request_key, requester_id, target_member_id, crafter_id, profession, recipe_key, recipe_name, item_name, item_id, recipe_id,
          quantity, materials, note, state, created_at, updated_at, expires_at)
        VALUES ('wo_00000000000000000000000000000001', 'rk-1', 'off1', NULL, NULL, 'tailoring', 'r1', 'Open Bag', 'Bag', 14046, 18405,
          1, 'have', NULL, 'open', ?, ?, '2026-12-27T18:00:00.000Z')`).run(NOW, NOW);

      const ops = botOperationLayer({ DB: counted });

      for (const nonEligible of ["guest1", "app1"] as const) {
        const feedTools = guildFeedTools(nonEligible, NOW);
        const bountyTool = feedTools.find(t => t.definition.function.name === "guild_bounties");
        const bankTool = feedTools.find(t => t.definition.function.name === "guild_bank_stock");
        const lockoutTool = feedTools.find(t => t.definition.function.name === "raid_lockouts");
        const orderTool = workOrderTools({ requester: nonEligible, requestId: `req-${nonEligible}`, now: NOW }).find(t => t.definition.function.name === "guild_work_orders");
        const uploadTool = makeMyAddonUploadsTool(nonEligible, NOW);

        assert.ok(bountyTool !== undefined && bankTool !== undefined && lockoutTool !== undefined && orderTool !== undefined);

        assert.deepStrictEqual(JSON.parse(yield* bountyTool.run("{}", { id: `b-${nonEligible}` }).pipe(Effect.provide(ops))), { error: GUILD_BOUNTIES_NOT_MEMBER_MESSAGE }, `${nonEligible} refused by guild_bounties`);
        assert.deepStrictEqual(JSON.parse(yield* bankTool.run("{}", { id: `k-${nonEligible}` }).pipe(Effect.provide(ops))), { error: GUILD_BANK_STOCK_NOT_MEMBER_MESSAGE }, `${nonEligible} refused by guild_bank_stock`);
        assert.deepStrictEqual(JSON.parse(yield* lockoutTool.run("{}", { id: `l-${nonEligible}` }).pipe(Effect.provide(ops))), { error: RAID_LOCKOUTS_NOT_MEMBER_MESSAGE }, `${nonEligible} refused by raid_lockouts`);
        assert.deepStrictEqual(JSON.parse(yield* orderTool.run("{}", { id: `w-${nonEligible}` }).pipe(Effect.provide(ops))), { error: GUILD_WORK_ORDERS_NOT_MEMBER_MESSAGE }, `${nonEligible} refused by guild_work_orders`);
        assert.deepStrictEqual(JSON.parse(yield* uploadTool.run("{}", { id: `u-${nonEligible}` }).pipe(Effect.provide(ops))), { error: OFFICERS_ONLY.error }, `${nonEligible} refused by my_addon_uploads`);
      }

      const memberFeeds = guildFeedTools("mem1", NOW);
      const memberBounties = memberFeeds.find(t => t.definition.function.name === "guild_bounties");
      const memberBank = memberFeeds.find(t => t.definition.function.name === "guild_bank_stock");
      const memberLockouts = memberFeeds.find(t => t.definition.function.name === "raid_lockouts");
      const memberOrders = workOrderTools({ requester: "mem1", requestId: "req-mem1", now: NOW }).find(t => t.definition.function.name === "guild_work_orders");
      const memberUploads = makeMyAddonUploadsTool("mem1", NOW);

      assert.ok(memberBounties !== undefined && memberBank !== undefined && memberLockouts !== undefined && memberOrders !== undefined);
      assert.strictEqual(JSON.parse(yield* memberBounties.run("{}", { id: "bm1" }).pipe(Effect.provide(ops))).runs.length, 1);
      assert.strictEqual(JSON.parse(yield* memberBank.run("{}", { id: "km1" }).pipe(Effect.provide(ops))).banks, 1);
      assert.deepStrictEqual(JSON.parse(yield* memberLockouts.run("{}", { id: "lm1" }).pipe(Effect.provide(ops))).lockouts, []);
      assert.strictEqual(JSON.parse(yield* memberOrders.run("{}", { id: "wm1" }).pipe(Effect.provide(ops))).available.orders.length, 1);
      assert.deepStrictEqual(JSON.parse(yield* memberUploads.run("{}", { id: "um1" }).pipe(Effect.provide(ops))), { error: OFFICERS_ONLY.error });
    }));

  suite.effect("my_addon_uploads bounds 300 active devices to 10 rows with truncated, totalActiveDevices, compact payload, zero raid settlement reads, and officer isolation", () =>
    Effect.gen(function* () {
      const { database, d1 } = yield* TestDatabase;

      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('off1', 'Officer One', 'officer', '[]', ?)").run(NOW);
      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('off2', 'Officer Two', 'officer', '[]', ?)").run(NOW);
      database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status) VALUES (1, '2026-12-19T01:00:00Z', '2026-12-19T03:00:00Z', 'Karazhan', 'Karazhan', 10, 0, 'done')").run();
      database.prepare("INSERT INTO addon_raid_settlements (raid_id, state, last_upload_at, settled_at, updated_at) VALUES (1, 'settled', ?, ?, ?)").run(NOW, NOW, NOW);

      database.exec("BEGIN");
      const insDev = database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at, last_seen_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?)");

      for (let i = 0; i < 300; i += 1) {
        const createdAt = new Date(Date.parse("2026-11-01T00:00:00.000Z") + i * 60_000).toISOString();
        insDev.run(`dev-off1-${String(i).padStart(3, "0")}`, "off1", `h-off1-${i}`, `SecretPC-${i}`, createdAt, i === 299 ? NOW : null, null);
      }

      for (let i = 0; i < 25; i += 1) {
        insDev.run(`dev-rev-${i}`, "off1", `h-rev-${i}`, `RevokedPC-${i}`, NOW, NOW, NOW);
      }

      for (let i = 0; i < 20; i += 1) {
        insDev.run(`dev-off2-${i}`, "off2", `h-off2-${i}`, `OtherOfficerPC-${i}`, NOW, NOW, null);
      }

      database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, received_at, ambiguous) VALUES ('own:1', 'dev-off1-000', 'own-i', 1, 'award', 100, '{}', 1, '2026-12-10T18:00:00.000Z', 1)").run();
      database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, received_at, ambiguous) VALUES ('rev:1', 'dev-rev-0', 'rev-i', 1, 'award', 100, '{}', 1, '2026-12-20T17:50:00.000Z', 1)").run();
      database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, received_at, ambiguous) VALUES ('oth:1', 'dev-off2-0', 'oth-i', 1, 'award', 100, '{}', 1, '2026-12-20T17:55:00.000Z', 1)").run();
      database.exec("COMMIT");

      const recorder = recordSqlD1(d1);
      const ops = botOperationLayer({ DB: recorder.db });
      const uploadTool = makeMyAddonUploadsTool("off1", NOW);

      const raw = yield* uploadTool.run("{}", { id: "u-300" }).pipe(Effect.provide(ops));

      assert.strictEqual(recorder.batches(), 1, "my_addon_uploads runs in 1 D1 batch");
      assert.ok(recorder.queries.length <= 4, `expected <= 4 SELECTs, got ${recorder.queries.length}`);
      assert.strictEqual(
        recorder.queries.some(q => /addon_raid_settlements|\bFROM\s+raids\b/iu.test(q.sql)),
        false,
        "my_addon_uploads must perform zero addon_raid_settlements or raids reads",
      );
      assert.strictEqual(
        recorder.queries.some(q => /^\s*(?:INSERT|UPDATE|DELETE|REPLACE)\b/iu.test(q.sql)),
        false,
        "my_addon_uploads must perform zero writes",
      );

      const parsed = JSON.parse(raw);
      assert.strictEqual(parsed.status, "uploaded");
      assert.strictEqual(parsed.lastUploadAt, "2026-12-10T18:00:00.000Z");
      assert.strictEqual(parsed.staleDays, 10);
      assert.strictEqual(parsed.heldCount, 1);
      assert.strictEqual(parsed.totalActiveDevices, 300);
      assert.strictEqual(parsed.truncated, true);
      assert.ok(Array.isArray(parsed.devices), "devices array present");
      assert.strictEqual(parsed.devices.length, 10, "bounded to at most 10 active device rows");
      assert.ok(Buffer.byteLength(raw, "utf8") < 4_096, `expected compact payload (< 4 KiB), got ${Buffer.byteLength(raw, "utf8")} bytes`);
      assert.strictEqual(raw.includes("dev-off1-"), false, "no device IDs exposed");
      assert.strictEqual(raw.includes("SecretPC-"), false, "no install names exposed");
      assert.strictEqual(raw.includes("OtherOfficerPC-"), false, "no other officer install names exposed");
      assert.strictEqual(raw.includes("17:55"), false, "no other officer upload timestamp exposed");
      assert.strictEqual(raw.includes("17:50"), false, "no revoked device upload timestamp exposed");
    }));

  suite.effect("MemberKeyStore.readConfirmedSettings avoids SCAN c on 5,000 characters (4,200 archived) after ANALYZE while preserving exact duplicate character detection", () =>
    Effect.gen(function* () {
      const { database, d1 } = yield* TestDatabase;

      database.exec("BEGIN");
      const insMember = database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, ?, '[]', ?, ?)");
      insMember.run("off1", "Officer One", "officer", NOW, null);
      insMember.run("m1", "Raider One", "raider", NOW, null);
      insMember.run("m2", "Raider Two", "raider", NOW, null);
      insMember.run("guest1", "Active Guest", "guest", NOW, null);
      insMember.run("left1", "Departed Member", "raider", NOW, NOW);

      for (let i = 0; i < 146; i += 1) {
        insMember.run(`act-${i}`, `Active ${i}`, "raider", NOW, null);
      }

      for (let i = 0; i < 49; i += 1) {
        insMember.run(`dep-${i}`, `Departed ${i}`, "raider", NOW, NOW);
      }

      const insChar = database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main, archived_at) VALUES (?, ?, ?, ?, 'warrior', 'arms', 'melee', ?, ?)");
      let cid = 1;
      insChar.run(cid++, "off1", "Vault", "Keeper", 1, null);
      insChar.run(cid++, "off1", "Shared", "Bank", 0, null);
      insChar.run(cid++, "m1", "Shared", "Bank", 1, null);
      insChar.run(cid++, "m1", "Guest", "Clash", 0, null);
      insChar.run(cid++, "guest1", "Guest", "Clash", 1, null);
      insChar.run(cid++, "m1", "Archived", "Twin", 0, null);
      insChar.run(cid++, "m2", "Archived", "Twin", 0, NOW);
      insChar.run(cid++, "m1", "Departed", "Twin", 0, null);
      insChar.run(cid++, "left1", "Departed", "Twin", 1, null);

      for (let i = 0; i < 792; i += 1) {
        insChar.run(cid++, `act-${i % 146}`, `Filler${i}`, `Name${i}`, 0, null);
      }

      for (let i = 0; i < 4_199; i += 1) {
        const owner = i < 2_100 ? `act-${i % 146}` : `dep-${i % 49}`;
        insChar.run(cid++, owner, `Old${i}`, `Arch${i}`, 0, NOW);
      }

      database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at) VALUES ('dev-scan', 'off1', 'h-scan', 'PC', ?)").run(NOW);
      database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, received_at, ambiguous) VALUES ('ev-scan', 'dev-scan', 'inst-scan', 1, 'guild_roster', ?, ?, 1, ?, 0)")
        .run(NOW_SECONDS - 60, JSON.stringify({
          kind: "guild_roster",
          guild: "Tiger Team",
          count: 5,
          names: ["Vault Keeper", "Shared Bank", "Guest Clash", "Archived Twin", "Departed Twin"],
        }), NOW);
      database.prepare("INSERT INTO guild_roster_events (event_id, outcome, decided_at) VALUES ('ev-scan', 'applied', ?)").run(NOW);
      database.prepare("INSERT INTO guild_roster_scan (id, scan_at, event_id) VALUES (1, ?, 'ev-scan')").run(NOW_SECONDS - 60);
      database.exec("COMMIT");
      database.exec("ANALYZE");

      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM characters").get()?.["n"], 5_000);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM characters WHERE archived_at IS NOT NULL").get()?.["n"], 4_200);

      const recorder = recordSqlD1(d1);

      const read = yield* Effect.flatMap(MemberKeyStore, store =>
        store.readConfirmedSettings({ kind: "guild_lockouts", memberId: "m1" }),
      ).pipe(Effect.provide(MemberKeyStore.layer(recorder.db)));

      assert.strictEqual(read.status, "ok");

      if (read.status !== "ok") assert.fail("Expected ok readConfirmedSettings");
      assert.deepStrictEqual(
        read.confirmed.map(row => [row.member_id, row.name, row.officer]),
        [
          ["off1", "Vault Keeper", 1],
          ["m1", "Archived Twin", 0],
          ["m1", "Departed Twin", 0],
        ],
        "duplicate active names across eligible or active guest members are excluded while archived and departed collisions stay confirmed",
      );

      const charQuery = recorder.queries.find(q => /\bcharacters\b/u.test(q.sql));
      assert.ok(charQuery !== undefined, "captured real characters query");
      const plan = decodeQueryPlan(database.prepare(`EXPLAIN QUERY PLAN ${charQuery.sql}`).all(...charQuery.values)).map(r => r.detail).join(" | ");

      assert.strictEqual(/\bSCAN c\b/u.test(plan), false, `characters query must not SCAN c: ${plan}`);
      assert.match(plan, /SEARCH c USING INDEX idx_characters_member/u, `characters query must use idx_characters_member: ${plan}`);
    }));

  suite.effect("all 5 tools execute only indexed SQL plans with zero growing-table SCANs and only the two bounded index-backed sorts after ANALYZE", () =>
    Effect.gen(function* () {
      const { database, d1 } = yield* TestDatabase;
      const future = "2026-12-27T18:00:00.000Z";

      database.exec("BEGIN");
      const insMember = database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, ?, '[]', ?, ?)");

      for (let i = 0; i < 300; i += 1) {
        const rank = i < 10 ? "officer" : i < 290 ? "raider" : "guest";
        insMember.run(`m${i}`, `Member ${i}`, rank, NOW, null);
      }

      for (let i = 300; i < 500; i += 1) {
        insMember.run(`m${i}`, `Former ${i}`, "raider", NOW, NOW);
      }

      const insChar = database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main, archived_at) VALUES (?, ?, ?, ?, 'warrior', 'arms', 'melee', ?, ?)");
      let cid = 1;

      for (let i = 0; i < 800; i += 1) {
        insChar.run(cid++, `m${i % 300}`, `Active${i}`, `Char${i}`, i < 300 ? 1 : 0, null);
      }

      for (let i = 0; i < 4_200; i += 1) {
        const owner = i < 1_000 ? `m${i % 300}` : `m${300 + (i % 200)}`;
        insChar.run(cid++, owner, `Arch${i}`, `Old${i}`, 0, NOW);
      }

      const insRun = database.prepare("INSERT INTO bounty_runs (id, need_key, label, state, channel_id, created_at, updated_at) VALUES (?, ?, ?, 'open', 'ch1', ?, ?)");
      const insNeed = database.prepare("INSERT INTO bounty_needs (member_id, slot, need_key, label, updated_at) VALUES (?, ?, ?, ?, ?)");
      const insRunMember = database.prepare("INSERT INTO bounty_run_members (run_id, member_id, role, need_key, joined_at, ended_at) VALUES (?, ?, ?, ?, ?, ?)");
      const closeRun = database.prepare("UPDATE bounty_runs SET state = 'done', closed_at = ? WHERE id = ?");

      for (let i = 0; i < 200; i += 1) {
        const rid = `run_${String(i).padStart(8, "0")}`;
        const created = new Date(Date.parse(NOW) + i * 1_000).toISOString();
        insRun.run(rid, `key-${i}`, `Run ${i}`, created, created);

        if (i < 100) {
          insNeed.run(`m${i}`, 1, `key-${i}`, `Goal ${i}`, NOW);
          insRunMember.run(rid, `m${i}`, "recruit", `key-${i}`, created, i < 25 ? null : NOW);
        }

        if (i >= 25) closeRun.run(NOW, rid);
      }

      const insWo = database.prepare(`INSERT INTO guild_work_orders
        (id, request_key, requester_id, target_member_id, crafter_id, profession, recipe_key, recipe_name, item_name, item_id, recipe_id,
          quantity, materials, note, state, created_at, updated_at, claimed_at, ready_at, closed_at, expires_at)
        VALUES (?, ?, ?, ?, ?, 'tailoring', ?, ?, ?, 14046, 18405, 1, 'have', 'note', ?, ?, ?, ?, ?, ?, ?)`);

      for (let i = 0; i < 500; i += 1) {
        const id = `wo_${String(i).padStart(32, "0")}`;
        let state: "open" | "claimed" | "ready" | "completed" = "completed";

        if (i < 50) state = "open";
        else if (i < 80) state = "claimed";
        else if (i < 100) state = "ready";

        const requester = `m${i % 200}`;
        const crafter = state === "open" ? null : `m${(i + 1) % 200}`;
        insWo.run(id, `rk-${i}`, requester, null, crafter, `r${i}`, `Recipe ${i}`, `Item ${i}`, state, NOW, NOW, crafter ? NOW : null, state === "ready" ? NOW : null, state === "completed" ? NOW : null, future);
      }

      const insSet = database.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, 'm0')");

      for (let i = 0; i < 500; i += 1) {
        let key = `other:${i}`;

        if (i === 0) key = "qm:bank:guild";
        else if (i < 50) key = `qm:bank:m${i % 10}:${i + 1}`;
        else if (i < 200) key = `qm:lockouts:m${i % 100}:${i + 1}`;

        const value = i < 50
          ? JSON.stringify({ character: `Active${i} Char${i}`, designated: true, reagents: [{ item_id: 13468, count: 5 }] })
          : i < 200
            ? JSON.stringify({ character_name: `Active${i} Char${i}`, shared: true, lockouts: [{ instance_name: "Karazhan", lockout_id: `l-${i}`, reset_at: NOW_SECONDS + 3600, max_players: 10, killed_bosses: ["Attumen"] }] })
            : "{}";

        insSet.run(key, value, NOW);
      }

      const insDev = database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at, last_seen_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?)");

      for (let i = 0; i < 300; i += 1) insDev.run(`dev-m0-${i}`, "m0", `hm0-${i}`, `PC-${i}`, NOW, NOW, null);

      for (let i = 0; i < 200; i += 1) insDev.run(`dev-m0-rev-${i}`, "m0", `hm0r-${i}`, `OLD-${i}`, NOW, NOW, NOW);

      for (let i = 0; i < 300; i += 1) insDev.run(`dev-m1-${i}`, `m${1 + (i % 9)}`, `hm1-${i}`, `OTH-${i}`, NOW, NOW, null);

      const insRaid = database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status) VALUES (?, ?, ?, 'Karazhan', 'Karazhan', 10, 0, 'done')");
      const insSettlement = database.prepare("INSERT INTO addon_raid_settlements (raid_id, state, last_upload_at, settled_at, updated_at) VALUES (?, 'settled', ?, ?, ?)");

      for (let i = 1; i <= 50; i += 1) {
        const start = new Date(Date.parse("2026-01-01T01:00:00.000Z") + i * 86_400_000).toISOString();
        const end = new Date(Date.parse("2026-01-01T03:00:00.000Z") + i * 86_400_000).toISOString();
        insRaid.run(i, start, end);
        insSettlement.run(i, NOW, NOW, NOW);
      }

      const insEv = database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, received_at, ambiguous) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)");
      const insRosterEv = database.prepare("INSERT INTO guild_roster_events (event_id, outcome, decided_at) VALUES (?, 'applied', ?)");

      for (let i = 0; i < 100; i += 1) {
        const eid = `ev-roster-${i}`;
        insEv.run(eid, "dev-m0-0", "inst-roster", i + 1, "guild_roster", NOW_SECONDS - 6_000 + i * 60, JSON.stringify({ kind: "guild_roster", guild: "Tiger Team", count: 1, names: ["Active0 Char0"] }), NOW, 0);
        insRosterEv.run(eid, NOW);
      }

      database.prepare("INSERT INTO guild_roster_scan (id, scan_at, event_id) VALUES (1, ?, 'ev-roster-99')").run(NOW_SECONDS - 60);

      for (let i = 0; i < 2_000; i += 1) {
        const dev = i < 1_000 ? `dev-m0-${i % 300}` : `dev-m1-${i % 300}`;
        insEv.run(`ev-${i}`, dev, `inst-${i % 100}`, i + 1_000, "award", NOW_SECONDS - i, "{}", NOW, i % 50 === 0 ? 1 : 0);
      }

      database.exec("COMMIT");
      database.exec("ANALYZE");

      const recorder = recordSqlD1(d1);
      const ops = botOperationLayer({ DB: recorder.db });
      const feedTools = guildFeedTools("m10", NOW);
      const bountyTool = feedTools.find(t => t.definition.function.name === "guild_bounties");
      const bankTool = feedTools.find(t => t.definition.function.name === "guild_bank_stock");
      const lockoutTool = feedTools.find(t => t.definition.function.name === "raid_lockouts");
      const orderTool = workOrderTools({ requester: "m10", requestId: "req-plan", now: NOW }).find(t => t.definition.function.name === "guild_work_orders");
      const uploadTool = makeMyAddonUploadsTool("m0", NOW);

      assert.ok(bountyTool !== undefined && bankTool !== undefined && lockoutTool !== undefined && orderTool !== undefined);

      const runs: readonly (readonly [string, () => Effect.Effect<string, Error | D1Failed, never>])[] = [
        ["guild_bounties", () => bountyTool.run("{}", { id: "p-bounty" }).pipe(Effect.provide(ops))],
        ["guild_bank_stock(all)", () => bankTool.run("{}", { id: "p-bank-all" }).pipe(Effect.provide(ops))],
        ["guild_bank_stock(item)", () => bankTool.run('{"item_id":13468}', { id: "p-bank-item" }).pipe(Effect.provide(ops))],
        ["raid_lockouts(mine)", () => lockoutTool.run("{}", { id: "p-lock-mine" }).pipe(Effect.provide(ops))],
        ["raid_lockouts(guild)", () => lockoutTool.run('{"scope":"guild"}', { id: "p-lock-guild" }).pipe(Effect.provide(ops))],
        ["guild_work_orders", () => orderTool.run("{}", { id: "p-orders" }).pipe(Effect.provide(ops))],
        ["my_addon_uploads", () => uploadTool.run("{}", { id: "p-uploads" }).pipe(Effect.provide(ops))],
      ];

      const allowedSingletonOrBoundedCteScan = /^SCAN (?:p|s)$/u;

      let totalChecked = 0;
      let sharedBankPkLookupCount = 0;
      let crafterClaimSortCount = 0;
      let bountyTieBreakSortCount = 0;

      for (const [label, runTool] of runs) {
        recorder.clear();
        const raw = yield* runTool();
        const parsed = JSON.parse(raw);

        assert.strictEqual("error" in parsed, false, `${label} must succeed: ${raw}`);
        const maxStatements = label.startsWith("guild_bank_stock(") ? 5 : 4;
        assert.ok(recorder.queries.length > 0 && recorder.queries.length <= maxStatements, `${label} expected 1..${maxStatements} statements, got ${recorder.queries.length}`);
        totalChecked += recorder.queries.length;

        for (const query of recorder.queries) {
          assert.strictEqual(
            /addon_raid_settlements|\bFROM\s+raids\b/iu.test(query.sql),
            false,
            `${label} must not query addon_raid_settlements or raids: ${query.sql}`,
          );

          const details = decodeQueryPlan(database.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.values)).map(r => r.detail);
          const joined = details.join(" | ");

          if (query.sql === "SELECT key, value FROM settings WHERE key = ?") {
            assert.match(joined, /SEARCH settings USING INDEX sqlite_autoindex_settings_1 \(key=\?\)/u, `direct guild bank lookup must use primary key index: ${joined}`);
            sharedBankPkLookupCount += 1;
          }

          const tempBtrees = details.filter(detail => /USE TEMP B-TREE/u.test(detail));

          if (tempBtrees.length > 0) {
            const isBoundedCrafterClaimSort = label === "guild_work_orders"
              && tempBtrees.length === 1
              && tempBtrees[0] === "USE TEMP B-TREE FOR ORDER BY"
              && details.some(detail => /SEARCH o USING INDEX idx_guild_work_orders_crafter \(crafter_id=\?\)/u.test(detail));

            const isBoundedBountyTieBreakSort = label === "guild_bounties"
              && tempBtrees.length === 1
              && tempBtrees[0] === "USE TEMP B-TREE FOR LAST TERM OF ORDER BY"
              && details.some(detail => /SEARCH bounty_runs USING (?:COVERING )?INDEX idx_bounty_runs_open \(state=\?\)/u.test(detail));

            assert.strictEqual(
              isBoundedCrafterClaimSort || isBoundedBountyTieBreakSort,
              true,
              `${label} used disallowed TEMP B-TREE (${joined}) for SQL: ${query.sql}`,
            );

            if (isBoundedCrafterClaimSort) crafterClaimSortCount += 1;

            if (isBoundedBountyTieBreakSort) bountyTieBreakSortCount += 1;
          }

          const forbiddenScans = details.filter(detail => /\bSCAN\b/u.test(detail) && !allowedSingletonOrBoundedCteScan.test(detail.trim()));
          assert.deepStrictEqual(
            forbiddenScans,
            [],
            `${label} must not full-table SCAN growing tables (${joined}) for SQL: ${query.sql}`,
          );

          const correlatedCount = details.filter(detail => detail.includes("CORRELATED SCALAR SUBQUERY")).length;
          assert.ok(
            correlatedCount <= 1,
            `${label} must not inline multiple correlated subqueries (got ${correlatedCount}: ${joined}) for SQL: ${query.sql}`,
          );
        }
      }

      assert.strictEqual(totalChecked, 30, "every statement across all 7 tool invocations (5 for bank, 4 for others) must be plan-checked");
      assert.strictEqual(sharedBankPkLookupCount, 2, "both guild_bank_stock queries perform direct indexed primary-key lookup of qm:bank:guild");
      assert.strictEqual(crafterClaimSortCount, 1, "only single-crafter claimedByMe uses bounded TEMP B-TREE FOR ORDER BY");
      assert.strictEqual(bountyTieBreakSortCount, 2, "only open bounty runs and participants use bounded TEMP B-TREE FOR LAST TERM OF ORDER BY");
    }));

  suite.effect("readAgentOfficerUploadStatus distinguishes check-ins from uploads and isolates revoked devices and other officers", () =>
    Effect.gen(function* () {
      const { database, counted } = yield* TestDatabase;

      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('off1', 'Officer One', 'officer', '[]', ?)").run(NOW);
      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('off2', 'Officer Two', 'officer', '[]', ?)").run(NOW);

      const noDev = yield* measureEffect(counted, readAgentOfficerUploadStatus("off1", NOW));
      assert.deepStrictEqual(noDev.counts, { statements: 4, batches: 1 });
      assert.deepStrictEqual(noDev.value, {
        status: "ok",
        kind: "no_devices",
        lastUploadAt: null,
        staleDays: null,
        heldCount: 0,
        totalActiveDevices: 0,
        truncated: false,
        devices: [],
      });

      database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at, last_seen_at, revoked_at) VALUES ('dev-checkin', 'off1', 'h1', 'SecretLaptop', '2026-12-01T00:00:00.000Z', ?, NULL)").run(NOW);
      database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at, last_seen_at, revoked_at) VALUES ('dev-revoked', 'off1', 'h2', 'OldPC', '2026-12-01T00:00:00.000Z', ?, ?)").run(NOW, NOW);
      database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at, last_seen_at, revoked_at) VALUES ('dev-other', 'off2', 'h3', 'OtherPC', '2026-12-01T00:00:00.000Z', ?, NULL)").run(NOW);

      database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, received_at, ambiguous) VALUES ('rev:1', 'dev-revoked', 'rev', 1, 'roster', 100, '{}', 1, ?, 1)").run(NOW);
      database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, received_at, ambiguous) VALUES ('oth:1', 'dev-other', 'oth', 1, 'roster', 100, '{}', 1, '2026-12-20T17:55:00.000Z', 1)").run();

      const checkInOnly = yield* readAgentOfficerUploadStatus("off1", NOW);
      assert.deepStrictEqual(checkInOnly, {
        status: "ok",
        kind: "no_uploads_yet",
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

      database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, received_at, ambiguous) VALUES ('own:1', 'dev-checkin', 'own', 1, 'award', 100, '{}', 1, '2026-12-10T18:00:00.000Z', 1)").run();
      const stale = yield* readAgentOfficerUploadStatus("off1", NOW);
      assert.deepStrictEqual(stale, {
        status: "ok",
        kind: "uploaded",
        lastUploadAt: "2026-12-10T18:00:00.000Z",
        staleDays: 10,
        heldCount: 1,
        totalActiveDevices: 1,
        truncated: false,
        devices: [{
          state: "stale",
          linkedAt: "2026-12-01T00:00:00.000Z",
          lastSeenAt: NOW,
          lastUploadAt: "2026-12-10T18:00:00.000Z",
          staleDays: 10,
        }],
      });
      assert.strictEqual(JSON.stringify(stale).includes("SecretLaptop"), false);
      assert.strictEqual(JSON.stringify(stale).includes("17:55"), false);

      const provided = yield* Effect.flatMap(AddonSyncStore, store => store.readAgentOfficerUploadStatus("off1")).pipe(
        Effect.provide(botStoresLayer({ DB: counted })),
      );

      assert.strictEqual(provided.isOfficer, true);
    }));
});
