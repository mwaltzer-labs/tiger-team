import assert from "node:assert/strict";
import { test } from "node:test";
import * as Predicate from "effect/Predicate";
import { run } from "../run-effect.ts";
import { setRank } from "../../src/domain/members.ts";
import type { SettableRank } from "../../src/stores/rank-policy.ts";
import { openMigratedDatabase } from "../../../../packages/core/test/data-test-adapter.ts";

const GM = { member_id: "gm-1" };

function seedGm(database: ReturnType<typeof openMigratedDatabase>["database"]): void {
  database.prepare(
    "INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, 'gm', '[]', ?)",
  ).run("gm-1", "GM", "2026-09-01T00:00:00.000Z");
}

test("a GM sets a rank and the change records who made it", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedGm(database);

  assert.deepEqual(
    await run(d1, setRank(GM, {
      characterName: "Recruiter Main", className: "priest", raidRole: "healer",
      memberId: "officer-1",
      displayName: "Recruiter",
      rank: "officer",
      duties: ["recruitment"],
      now: "2026-09-18T00:00:00.000Z",
    })),
    { duties: ["recruitment"] },
  );

  const row = database.prepare(
    "SELECT rank, duties, rank_set_by, rank_set_at FROM members WHERE id = ?",
  ).get("officer-1");

  assert.equal(row?.["rank"], "officer");
  assert.ok(Predicate.isString(row?.["duties"]));
  assert.deepEqual(JSON.parse(row["duties"]), ["recruitment"]);
  assert.equal(row?.["rank_set_by"], "gm-1");
  assert.equal(row?.["rank_set_at"], "2026-09-18T00:00:00.000Z");
  database.close();
});

test("an officer sets the ranks below officer; Officer and duties stay the GM's", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedGm(database);
  const insert = database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, ?, ?)");

  insert.run("officer-1", "Recruiter", "officer", "[\"recruitment\"]", "2026-09-01T00:00:00.000Z");
  insert.run("officer-2", "Loot", "officer", "[\"loot\"]", "2026-09-01T00:00:00.000Z");
  insert.run("trial-1", "Trial", "trial", "[\"logistics\"]", "2026-09-01T00:00:00.000Z");
  database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES ('trial-1', 'Trial', 'Main', 'mage', 'frost', 'ranged', 1)").run();
  const officer = { member_id: "officer-1" };
  const now = "2026-09-18T00:00:00.000Z";

  assert.deepEqual(await run(d1, setRank(officer, { memberId: "trial-1", displayName: "Trial", rank: "raider", now })), { duties: ["logistics"] }, "an officer promotes a trial to raider");
  const promoted = database.prepare("SELECT rank, duties FROM members WHERE id = 'trial-1'").get();
  assert.equal(promoted?.["rank"], "raider");
  assert.ok(Predicate.isString(promoted?.["duties"]));
  assert.deepEqual(JSON.parse(promoted["duties"]), ["logistics"], "an officer's rank change keeps the member's duties");
  assert.deepEqual(await run(d1, setRank(officer, { memberId: "raider-1", displayName: "New", rank: "member", now, characterName: "New Main", className: "mage", raidRole: "ranged" })), { duties: [] }, "an officer adds a new member");

  assert.equal(await run(d1, setRank(officer, { memberId: "trial-1", displayName: "Trial", rank: "officer", now })), "gm_only", "Officer is the GM's call");
  // SAFETY: this invalid input tests the runtime check for a former rank.
  assert.equal(await run(d1, setRank(officer, { memberId: "trial-1", displayName: "Trial", rank: "founding" as SettableRank, now })), "unknown_rank", "the mark is not a rank");
  assert.equal(database.prepare("SELECT rank FROM members WHERE id = 'trial-1'").get()?.["rank"], "raider");
  assert.equal(await run(d1, setRank(officer, { memberId: "officer-2", displayName: "Loot", rank: "member", now })), "gm_only", "an officer cannot demote an officer");
  assert.equal(await run(d1, setRank(officer, { memberId: "trial-1", displayName: "Trial", rank: "raider", duties: ["loot"], now })), "gm_only", "duties are the GM's call");
  assert.equal(await run(d1, setRank(officer, { memberId: "trial-1", displayName: "Trial", rank: "raider", duties: [], now })), "gm_only", "clearing duties is the GM's call");
  assert.equal(await run(d1, setRank(officer, { memberId: "gm-1", displayName: "GM", rank: "member", now })), "gm_only", "an officer cannot change the GM");

  database.prepare("UPDATE members SET left_at = ? WHERE id = 'gm-1'").run("2026-09-10T00:00:00.000Z");
  assert.equal(await run(d1, setRank(GM, { memberId: "raider-1", displayName: "Raider", rank: "raider", duties: [], now })), "not_gm", "a GM who has left cannot set ranks");
  assert.equal(await run(d1, setRank({ member_id: "trial-1" }, { memberId: "raider-1", displayName: "Raider", rank: "raider", duties: [], now })), "not_gm", "a raider cannot set ranks");
  database.close();
});

test("a GM cannot change their own rank", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedGm(database);

  assert.equal(
    await run(d1, setRank(GM, { memberId: "gm-1", displayName: "GM", rank: "member", duties: [], now: "2026-09-18T00:00:00.000Z" })),
    "self",
    "self-demotion would leave nobody able to promote anyone",
  );

  const row = database.prepare("SELECT rank FROM members WHERE id = 'gm-1'").get();

  assert.equal(row?.["rank"], "gm");
  database.close();
});

test("unknown ranks and duties are refused before any write", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedGm(database);

  // SAFETY: the cast is the point of the test. Types reject "gm" at compile time; this checks the runtime guard that a Discord payload has to pass.
  const gmRank = "gm" as SettableRank;

  assert.equal(
    await run(d1, setRank(GM, { memberId: "x", displayName: "X", rank: gmRank, duties: [], now: "2026-09-18T00:00:00.000Z" })),
    "unknown_rank",
    "GM is not transferable through this command",
  );
  assert.equal(
    await run(d1, setRank(GM, { memberId: "x", displayName: "X", rank: "raider", duties: ["treasurer"], now: "2026-09-18T00:00:00.000Z" })),
    "unknown_duty",
    "a duty the roster cannot count would be invisible",
  );

  const left = database.prepare("SELECT COUNT(*) AS n FROM members WHERE id = 'x'").get();

  assert.equal(left?.["n"], 0);
  database.close();
});

test("setting a rank restores a member who had left", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedGm(database);
  database.prepare(
    "INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, 'member', '[]', ?, ?)",
  ).run("back-1", "Returner", "2026-01-01T00:00:00.000Z", "2026-05-01T00:00:00.000Z");

  await run(d1, setRank(GM, { memberId: "back-1", displayName: "Returner", rank: "raider", duties: [], characterName: "Returner Main", className: "mage", raidRole: "ranged", now: "2026-09-18T00:00:00.000Z" }));

  const row = database.prepare("SELECT rank, left_at FROM members WHERE id = 'back-1'").get();

  assert.equal(row?.["rank"], "raider");
  assert.equal(row?.["left_at"], null);
  database.close();
});

test("a rank change needs complete main character data before it writes", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedGm(database);
  const input = { memberId: "new", displayName: "New", rank: "trial" as const, duties: [], now: "2026-10-03T20:00:00.000Z" };

  assert.equal(await run(d1, setRank(GM, input)), "missing_character");
  assert.deepEqual(await run(d1, setRank(GM, { ...input, rank: "member", memberId: "basic-member", displayName: "Basic" })), { duties: [] });
  assert.equal(database.prepare("SELECT rank FROM members WHERE id = 'basic-member'").get()?.["rank"], "member");
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM characters WHERE member_id = 'basic-member'").get()?.["n"], 0);
  assert.deepEqual(await run(d1, setRank(GM, { ...input, rank: "member", memberId: "basic-member", displayName: "Basic", founding: true })), { duties: [] });
  assert.equal(database.prepare("SELECT founding FROM members WHERE id = 'basic-member'").get()?.["founding"], 1);
  assert.equal(await run(d1, setRank(GM, { ...input, rank: "member", memberId: "basic-member", displayName: "Basic", className: "mage" })), "missing_character");
  assert.equal(await run(d1, setRank(GM, { ...input, characterName: "New Main", className: "wizard", raidRole: "ranged" })), "invalid_character");
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM members WHERE id = 'new'").get()?.["n"], 0);
  assert.deepEqual(await run(d1, setRank(GM, { ...input, characterName: "New Main", className: "mage", raidRole: "ranged" })), { duties: [] });
  assert.equal(database.prepare("SELECT class FROM characters WHERE member_id = 'new' AND is_main = 1").get()?.["class"], "mage");
  assert.deepEqual(await run(d1, setRank(GM, { ...input, rank: "officer" })), { duties: [] });
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM characters WHERE member_id = 'new'").get()?.["n"], 1);
  database.close();
});

test("rank and main character changes roll back together on a name conflict", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedGm(database);
  database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES ('target', 'Target', 'trial', '2026-01-01')").run();
  database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES ('target', 'First', 'Main', 'mage', 'frost', 'ranged', 1), ('target', 'Second', 'Alt', 'priest', 'holy', 'healer', 0)").run();

  await assert.rejects(run(d1, setRank(GM, { memberId: "target", displayName: "Target", rank: "officer", duties: [], characterName: "Second Alt", now: "2026-10-03T20:00:00.000Z" })));
  assert.equal(database.prepare("SELECT rank FROM members WHERE id = 'target'").get()?.["rank"], "trial");
  assert.equal(database.prepare("SELECT first_name FROM characters WHERE member_id = 'target' AND is_main = 1").get()?.["first_name"], "First");
  database.close();
});

test("the founding mark is set, kept when omitted, and cleared without changing the rank", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedGm(database);
  const input = { memberId: "marked", displayName: "Marked", rank: "trial" as const, duties: [], now: "2026-10-04T14:00:00Z", characterName: "Marked Main", className: "hunter", raidRole: "melee" };

  assert.deepEqual(await run(d1, setRank(GM, { ...input, founding: true })), { duties: [] });
  assert.equal(database.prepare("SELECT founding FROM members WHERE id = 'marked'").get()?.["founding"], 1);
  assert.deepEqual(await run(d1, setRank(GM, input)), { duties: [] });
  assert.equal(database.prepare("SELECT founding FROM members WHERE id = 'marked'").get()?.["founding"], 1);
  assert.deepEqual(await run(d1, setRank(GM, { ...input, founding: false })), { duties: [] });
  assert.equal(database.prepare("SELECT founding FROM members WHERE id = 'marked'").get()?.["founding"], 0);
  assert.equal(database.prepare("SELECT rank FROM members WHERE id = 'marked'").get()?.["rank"], "trial");
  database.close();
});
