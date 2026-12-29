import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { MemberGoalStore } from "../../src/stores/member-goal-store.ts";
import { SettingsStore } from "../../src/stores/settings-store.ts";
import { TestDatabase, TestStoresLayer } from "./store-fixture.ts";

const NOW = "2026-12-20T14:00:00.000Z";

layer(TestStoresLayer, { buildPerTest: true })("Addon feed stores", suite => {
  suite.effect("a late sync cannot overwrite a newer sequence or another member's cursor", () =>
    Effect.gen(function* () {
      const store = yield* SettingsStore;

      assert.isTrue(yield* store.advanceBundle("one", null, "first", NOW));
      assert.isFalse(yield* store.advanceBundle("one", null, "late", NOW));
      assert.isTrue(yield* store.advanceBundle("one", "first", "second", NOW));
      assert.isFalse(yield* store.advanceBundle("one", "first", "stale", NOW));
      assert.strictEqual(yield* store.read("qm:bundle:one"), "second");
      assert.isNull(yield* store.read("qm:bundle:two"));
    }));

  suite.effect("coaching reads only the last three finished guild raids with the caller's linked character", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const goals = yield* MemberGoalStore;

      database.exec(`INSERT INTO members (id,display_name,rank,joined_at) VALUES ('one','Alias','raider','2026-01-01');
        INSERT INTO characters (id,member_id,first_name,last_name,class,spec,role,is_main) VALUES (1,'one','Alder','Stone','warrior','arms','melee',1)`);

      for (let id = 1; id <= 6; id++) {
        const day = `2026-12-0${id}`;

        database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (?, ?, ?, 'Raid', 20, 'done')").run(id, `${day}T01:00:00Z`, `${day}T03:00:00Z`);
        database.prepare("INSERT INTO raid_wcl_reports VALUES (?, ?, 'manual', 'one', ?)").run(id, `report000${id}`, NOW);
        database.prepare("INSERT INTO attendance (raid_id,member_id,character_id,status,minutes,recorded_by,recorded_at) VALUES (?,'one',1,'present',120,'one',?)").run(id, NOW);
      }

      database.exec("UPDATE raids SET held_until = '2027-01-01' WHERE id = 6; UPDATE raids SET is_optional = 1 WHERE id = 5");
      const rows = yield* goals.coachingRaids("one", NOW);

      assert.deepStrictEqual(rows.map(row => row.raid_id), [4, 3, 2]);
      assert.isTrue(rows.every(row => row.character === "Alder Stone"));
      assert.deepStrictEqual(yield* goals.coachingRaids("two", NOW), []);
    }));
});
