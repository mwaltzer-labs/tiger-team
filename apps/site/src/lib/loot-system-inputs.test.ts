import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeContestClaimants, decodeLedgers, decodeScenarios } from "./loot-system-inputs.ts";
import { dropSeries, waterfallReadout } from "./loot-system-steps.ts";
import { awardInLedger } from "./quartermaster.ts";

const CHECK_NAMES = [
  "Check who can claim",
  "Compare credit",
  "Resolve a tie",
  "Deliver the item",
  "Record the result",
] as const;

const VALID_SCENARIOS = [
  {
    id: "ordinary",
    label: "An ordinary item",
    note: "Alex wins on turn.",
    people: [
      { name: "Alex", claim: "Need", credit: "+1/2", turn: "2", out: 0, reason: "Wins: equal credit, earlier turn" },
      { name: "Blair", claim: "Need", credit: "+1/2", turn: "4", out: 3, reason: "Equal credit, later turn" },
      { name: "Casey", claim: "Pass", credit: "—", turn: "—", out: 1, reason: "Passed" },
    ],
  },
];

const VALID_CLAIMANTS = [
  { name: "Alex", credit: { num: -1, den: 3 }, turn: 1 },
  { name: "Blair", credit: { num: 0, den: 1 }, turn: 2 },
  { name: "Casey", credit: { num: 1, den: 3 }, turn: 3 },
];

const VALID_LEDGERS = [
  {
    id: "ordinary",
    title: "Ordinary main-spec",
    body: "Items for your approved main role.",
    claimants: [
      { name: "Alex", credit: { num: 0, den: 1 }, turn: 1 },
      { name: "Blair", credit: { num: 0, den: 1 }, turn: 2 },
    ],
  },
  {
    id: "prized",
    title: "Prized main-spec",
    body: "Published prized items.",
    claimants: [
      { name: "Blair", credit: { num: 0, den: 1 }, turn: 1 },
      { name: "Alex", credit: { num: 0, den: 1 }, turn: 2 },
    ],
  },
];

test("decodeScenarios decodes valid scenarios and feeds waterfallReadout", () => {
  const decoded = decodeScenarios(JSON.stringify(VALID_SCENARIOS), CHECK_NAMES.length);

  assert.notEqual(decoded, null);
  assert.equal(decoded?.length, 1);

  const first = decoded?.[0];

  assert.ok(first);
  const readout = waterfallReadout(first.people, CHECK_NAMES, CHECK_NAMES.length);

  assert.match(readout.result, /winner Alex/u);
});

test("decodeScenarios rejects malformed JSON, missing/multiple winners, empty arrays, and out-of-range checks", () => {
  const invalidInputs: readonly [string, number][] = [
    ["not-json", 5],
    ["[]", 5],
    [JSON.stringify([{ ...VALID_SCENARIOS[0], people: [] }]), 5],
    [JSON.stringify([{ ...VALID_SCENARIOS[0], people: [{ name: "Alex", claim: "Need", credit: "0", turn: "1", out: 1, reason: "Out" }] }]), 5],
    [JSON.stringify([{
      ...VALID_SCENARIOS[0],
      people: [
        { name: "Alex", claim: "Need", credit: "0", turn: "1", out: 0, reason: "Wins" },
        { name: "Blair", claim: "Need", credit: "0", turn: "2", out: 0, reason: "Also wins" },
      ],
    }]), 5],
    [JSON.stringify([{
      ...VALID_SCENARIOS[0],
      people: [
        { name: "Alex", claim: "Need", credit: "0", turn: "1", out: 0, reason: "Wins" },
        { name: "Blair", claim: "Need", credit: "0", turn: "2", out: 6, reason: "Past last check" },
      ],
    }]), 5],
    [JSON.stringify(VALID_SCENARIOS), 0],
    [JSON.stringify(VALID_SCENARIOS), 2],
  ];

  for (const [raw, checks] of invalidInputs) {
    assert.equal(decodeScenarios(raw, checks), null, raw);
  }
});

test("decodeContestClaimants decodes valid claimants and feeds dropSeries", () => {
  const decoded = decodeContestClaimants(JSON.stringify(VALID_CLAIMANTS));

  assert.notEqual(decoded, null);
  const series = dropSeries(decoded ?? [], 3);

  assert.equal(series.length, 1 + 3 * 4 + 1);
  assert.equal(series[0]?.label, "Before the first drop");
});

test("decodeContestClaimants rejects fewer than 2 claimants, non-int num, non-positive den, and non-positive turn", () => {
  const invalidInputs = [
    "not-json",
    "[]",
    JSON.stringify([VALID_CLAIMANTS[0]]),
    JSON.stringify([{ name: "Alex", credit: { num: 0.5, den: 1 }, turn: 1 }, VALID_CLAIMANTS[1]]),
    JSON.stringify([{ name: "Alex", credit: { num: 0, den: 0 }, turn: 1 }, VALID_CLAIMANTS[1]]),
    JSON.stringify([{ name: "Alex", credit: { num: 0, den: -1 }, turn: 1 }, VALID_CLAIMANTS[1]]),
    JSON.stringify([{ name: "Alex", credit: { num: 0, den: 1 }, turn: 0 }, VALID_CLAIMANTS[1]]),
    JSON.stringify([{ name: "", credit: { num: 0, den: 1 }, turn: 1 }, VALID_CLAIMANTS[1]]),
  ];

  for (const raw of invalidInputs) {
    assert.equal(decodeContestClaimants(raw), null, raw);
  }
});

test("decodeLedgers allows Astro projection fields and feeds awardInLedger", () => {
  const decoded = decodeLedgers(JSON.stringify(VALID_LEDGERS));

  assert.notEqual(decoded, null);
  assert.equal(decoded?.length, 2);

  const award = awardInLedger(decoded ?? [], "prized");

  assert.equal(award.ledger, "prized");
  assert.equal(award.award.winner, "Blair");
});

test("decodeLedgers rejects empty arrays and invalid ledger claimants", () => {
  const invalidInputs = [
    "not-json",
    "[]",
    JSON.stringify([{ id: "", claimants: VALID_CLAIMANTS }]),
    JSON.stringify([{ id: "ordinary", claimants: [VALID_CLAIMANTS[0]] }]),
    JSON.stringify([{ id: "ordinary", claimants: [{ name: "Alex", credit: { num: 0, den: 0 }, turn: 1 }, VALID_CLAIMANTS[1]] }]),
  ];

  for (const raw of invalidInputs) {
    assert.equal(decodeLedgers(raw), null, raw);
  }
});
