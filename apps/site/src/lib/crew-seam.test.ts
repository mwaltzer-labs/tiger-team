import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { crewCopy, crewSeam, crewSideEntries, crewSideSummary, crewSideTally, say } from "./crew-seam.ts";
import { loadCopy } from "./copy.ts";
import { publicRosterSchema } from "@tiger/core/public-roster";

const decodePublicRoster = Schema.decodeUnknownSync(publicRosterSchema);

const member = { first_name: "Test", last_name: "Player", class: "shaman", spec: "restoration", role: "healer", rank: "raider" };

const base = { characters: [member] };

const words = crewCopy(await loadCopy());

test("older rosters show fixed open seats only for tanks and healers while melee and ranged stay flexible", () => {
  const view = crewSeam(decodePublicRoster(base), words);

  assert.equal(view.unassigned.length, 0);
  assert.deepEqual(view.rows.map(row => row.onyx.target), [2, 5, null, null]);
  assert.deepEqual(view.rows.map(row => row.onyx.open), [2, 5, 0, 0]);
  assert.deepEqual(view.rows.map(row => row.amber.open), [2, 5, 0, 0]);
});

test("assigned members keep fixed healer targets while melee and ranged omit denominators and open boxes", () => {
  const roster = decodePublicRoster({
    ...base,
    characters: [
      { ...member, crew: "amber", display_name: "Friend" },
      { first_name: "Blade", last_name: "One", class: "rogue", spec: "combat", role: "melee", rank: "raider", crew: "onyx" },
      { first_name: "Spark", last_name: "Two", class: "mage", spec: "frost", role: "ranged", rank: "raider", crew: "amber" },
    ],
    crews: [
      {
        slug: "onyx",
        name: "Onyx",
        seats: [
          { role: "tank", raid_seats: 2, filled: 2, open_raid_seats: 0 },
          { role: "healer", raid_seats: 5, filled: 5, open_raid_seats: 0 },
          { role: "melee", raid_seats: 8, filled: 7, open_raid_seats: 1 },
          { role: "ranged", raid_seats: 5, filled: 5, open_raid_seats: 0 },
        ],
      },
      {
        slug: "amber",
        name: "Amber",
        seats: [
          { role: "healer", raid_seats: 5, filled: 1, open_raid_seats: 4 },
          { role: "melee", raid_seats: 8, filled: 5, open_raid_seats: 3 },
          { role: "ranged", raid_seats: 5, filled: 8, open_raid_seats: 0 },
        ],
      },
    ],
  });

  const view = crewSeam(roster, words);
  const tanks = view.rows[0];
  const healers = view.rows[1];
  const melee = view.rows[2];
  const ranged = view.rows[3];

  assert.ok(tanks && healers && melee && ranged);
  assert.equal(crewSideTally(tanks.onyx), "2/2");
  assert.equal(crewSideTally(healers.amber), "1/5");
  assert.equal(healers.amber.members[0]?.name, "Friend");
  assert.equal(healers.amber.open, 4);
  assert.equal(crewSideTally(melee.onyx), "7");
  assert.equal(crewSideTally(melee.amber), "5");
  assert.equal(crewSideTally(ranged.onyx), "5");
  assert.equal(crewSideTally(ranged.amber), "8");
  assert.equal(melee.onyx.open, 0);
  assert.equal(melee.amber.open, 0);
  assert.equal(ranged.onyx.open, 0);
  assert.equal(ranged.amber.open, 0);
  assert.equal(crewSideEntries(melee.onyx, true).includes(null), false);
  assert.equal(crewSideEntries(ranged.amber, true).includes(null), false);
  assert.equal(crewSideSummary("Onyx", tanks.onyx, words), "Onyx 2 of 2");
  assert.equal(crewSideSummary("Onyx", melee.onyx, words), "Onyx 7");
  assert.equal(view.unassigned.length, 0);
});

test("keeps assigned non-raid roles visible outside the crew rows", () => {
  const roster = decodePublicRoster({ ...base, characters: [{ ...member, role: "social", crew: "onyx" }] });
  const view = crewSeam(roster, words);

  assert.equal(view.placed, true);
  assert.equal(view.unassigned[0]?.name, "Test Player");
  assert.equal(view.crews[0]?.count, 1);
});

test("orders non-seat members after seat holders without counting them as filled", () => {
  const roster = decodePublicRoster({ ...base, characters: [{ ...member, rank: "reserve", crew: "onyx" }, { ...member, first_name: "Raid", crew: "onyx" }] });
  const side = crewSeam(roster, words).rows[1]?.onyx;

  assert.equal(side?.filled, 1);
  assert.equal(side?.open, 4);
  assert.deepEqual(side?.members.map(entry => entry.seat), [true, false]);
});

test("launch view places only members without a raid role in unassigned", () => {
  const roster = decodePublicRoster({ characters: [member, { ...member, first_name: "Social", role: "social" }] });
  const view = crewSeam(roster, words);

  assert.deepEqual(view.unassigned.map(entry => entry.name), ["Social Player"]);
  assert.deepEqual(view.rows[1]?.onyx.members.map(entry => entry.name), ["Test Player"]);
});

test("crew text and duties use commas without middots", () => {
  const roster = decodePublicRoster({
    ...base,
    characters: [
      { ...member, crew: "onyx", duties: ["Raid Lead", "Healing Lead"] },
      { ...member, first_name: "Bench", rank: "reserve", crew: "amber" },
    ],
  });

  const view = crewSeam(roster, words);

  assert.equal(say(words, "team.crews.count", { count: 1 }), "1 member");
  assert.equal(say(words, "team.crews.count", { count: 3 }), "3 members");
  assert.equal(say(words, "team.crews.intro", { members: "3 members" }), "3 members, one guild");
  assert.equal(view.rows[1]?.onyx.members[0]?.duty, "Raid Lead, Healing Lead");
  assert.equal(view.rows[1]?.onyx.members[0]?.label, "Test Player, Shaman, Onyx");
  assert.equal(view.rows[1]?.amber.members[0]?.label, "Bench Player, Shaman, Amber, reserve");
  assert.equal(view.rows[0]?.label, "Tanks");
});
