import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { withLock } from "../../src/agent-admin.ts";
import { d1ChannelStore } from "../../src/channel-context.ts";
import { AdminStore } from "../../src/stores/admin-store.ts";
import { botOperationLayer } from "../../src/operation-layer.ts";
import { openMigratedDatabase } from "../../../../packages/core/test/data-test-adapter.ts";

const REQUEST = "900000000000000020";

const pendingSleeps = Effect.flatMap(
  TestClock.testClockWith(clock => Effect.succeed(clock)),
  clock => Effect.succeed(clock.stateUnsafe().sleeps.map(([at]) => at)),
);

it.effect("a channel read that waits for another owner never sleeps past that lease", () =>
  Effect.gen(function* () {
    const { database, d1 } = openMigratedDatabase();

    database.prepare("INSERT INTO agent_channel_reads (request_id, call_id, request_key, slot, owner, lease_until, used_bytes, seen_ids, created_at) VALUES (?, 'call-1', 'context', 1, 'other-owner', 120, 0, '[]', '2026-12-14T02:30:00.000Z')").run(REQUEST);
    const fiber = yield* Effect.forkChild(d1ChannelStore(REQUEST).run("call-1", undefined, () => Effect.never).pipe(Effect.provide(botOperationLayer({ DB: d1 }))));

    yield* TestClock.adjust(0);
    assert.deepStrictEqual(yield* pendingSleeps, [50]);
    yield* TestClock.adjust(50);
    assert.deepStrictEqual(yield* pendingSleeps, [120]);
    yield* Fiber.interrupt(fiber);
    database.close();
  }));

const lockStore = (db: ReturnType<typeof openMigratedDatabase>["d1"], acquireMs: number, counts: { started: number; finished: number }) =>
  Layer.effect(AdminStore, Effect.map(AdminStore, real => AdminStore.of({
    ...real,
    acquireLock: (token, leaseUntilMs, nowMs) => Effect.gen(function* () {
      counts.started += 1;
      yield* Effect.sleep(acquireMs);
      const taken = yield* real.acquireLock(token, leaseUntilMs, nowMs);
      counts.finished += 1;

      return taken;
    }),
  })).pipe(Effect.provide(AdminStore.layer(db))));

it.effect("the admin lock is taken once the holder lets go, and polls at the set pace", () =>
  Effect.gen(function* () {
    const { database, d1 } = openMigratedDatabase();
    database.prepare("UPDATE discord_admin_lock SET token = 'holder', lease_until = 1000 WHERE id = 1").run();
    const counts = { started: 0, finished: 0 };
    const fiber = yield* Effect.forkChild(withLock(() => Effect.succeed("worked")).pipe(Effect.provide(lockStore(d1, 0, counts))));

    yield* TestClock.adjust(1_000);
    assert.strictEqual(counts.started, 3);
    assert.isUndefined(fiber.pollUnsafe());
    yield* TestClock.adjust(200);
    assert.strictEqual(yield* Fiber.join(fiber), "worked");
    assert.strictEqual(counts.started, 4);
    database.close();
  }));

it.effect("an admin lock that never frees fails at the wait limit and lets a pending acquisition finish first", () =>
  Effect.gen(function* () {
    const { database, d1 } = openMigratedDatabase();
    database.prepare("UPDATE discord_admin_lock SET token = 'holder', lease_until = 1000000 WHERE id = 1").run();
    const counts = { started: 0, finished: 0 };
    const fiber = yield* Effect.forkChild(Effect.exit(withLock(() => Effect.succeed("worked")).pipe(Effect.provide(lockStore(d1, 300, counts)))));

    yield* TestClock.adjust(69_999);
    assert.isUndefined(fiber.pollUnsafe());
    yield* TestClock.adjust(1);
    assert.isUndefined(fiber.pollUnsafe(), "the acquisition that started at the limit is still pending");
    yield* TestClock.adjust(300);
    const exit = yield* Fiber.join(fiber);

    assert.isTrue(Exit.isFailure(exit));
    assert.strictEqual(counts.started, counts.finished, "no acquisition was cut short");
    assert.deepStrictEqual(yield* pendingSleeps, []);
    database.close();
  }));

it.effect("withLock waits on monotonic time while using wall time for lease timestamps when wall clock jumps", () =>
  Effect.gen(function* () {
    const baseClock = yield* Clock.Clock;
    let wallOffsetMs = 1_700_000_000_000;

    const splitClock: Clock.Clock = {
      ...baseClock,
      currentTimeMillisUnsafe: () => baseClock.currentTimeMillisUnsafe() + wallOffsetMs,
      currentTimeMillis: Effect.map(baseClock.currentTimeMillis, ms => ms + wallOffsetMs),
    };

    const { database, d1 } = openMigratedDatabase();
    const initialWall = wallOffsetMs;
    database.prepare("UPDATE discord_admin_lock SET token = 'holder', lease_until = ? WHERE id = 1").run(initialWall + 200_000);
    const seenNow: number[] = [];

    const observedStore = Layer.effect(
      AdminStore,
      Effect.map(AdminStore, real => AdminStore.of({
        ...real,
        acquireLock: (token, leaseUntilMs, nowMs) => Effect.sync(() => { seenNow.push(nowMs); }).pipe(
          Effect.andThen(real.acquireLock(token, leaseUntilMs, nowMs)),
        ),
      })).pipe(Effect.provide(AdminStore.layer(d1))),
    );

    const fiber = yield* Effect.forkChild(
      withLock(() => Effect.succeed("acquired-after-jump")).pipe(
        Effect.provide(observedStore),
        Effect.provideService(Clock.Clock, splitClock),
      ),
    );

    yield* TestClock.adjust(0);
    assert.strictEqual(seenNow.length, 1);
    assert.strictEqual(seenNow[0], initialWall);

    wallOffsetMs += 120_000;
    yield* TestClock.adjust(400);
    assert.isUndefined(fiber.pollUnsafe());
    assert.isTrue(seenNow.at(-1) === initialWall + 120_000 + 400);

    database.prepare("UPDATE discord_admin_lock SET token = NULL, lease_until = 0 WHERE id = 1").run();
    yield* TestClock.adjust(400);
    assert.strictEqual(yield* Fiber.join(fiber), "acquired-after-jump");
    database.close();
  }));
