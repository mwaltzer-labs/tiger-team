import * as Predicate from "effect/Predicate";
import type { Raider } from "./loot-system-steps.ts";
import type { Claimant, Ledger } from "./quartermaster.ts";

export interface Scenario {
  readonly id: string;
  readonly label: string;
  readonly note: string;
  readonly people: readonly Raider[];
}

function isNonEmptyString(value: unknown): value is string {
  return Predicate.isString(value) && value.length >= 1;
}

function isSafeInt(value: unknown): value is number {
  return Predicate.isNumber(value) && Number.isSafeInteger(value);
}

function isNonNegativeInt(value: unknown): value is number {
  return isSafeInt(value) && value >= 0;
}

function isPositiveInt(value: unknown): value is number {
  return isSafeInt(value) && value > 0;
}

function decodeRaider<Input>(input: Input): Raider | null {
  if (!Predicate.isReadonlyObject(input)) return null;
  const name = Object.hasOwn(input, "name") ? input["name"] : undefined;
  const claim = Object.hasOwn(input, "claim") ? input["claim"] : undefined;
  const credit = Object.hasOwn(input, "credit") ? input["credit"] : undefined;
  const turn = Object.hasOwn(input, "turn") ? input["turn"] : undefined;
  const out = Object.hasOwn(input, "out") ? input["out"] : undefined;
  const reason = Object.hasOwn(input, "reason") ? input["reason"] : undefined;

  if (
    !isNonEmptyString(name) ||
    !isNonEmptyString(claim) ||
    !isNonEmptyString(credit) ||
    !isNonEmptyString(turn) ||
    !isNonNegativeInt(out) ||
    !isNonEmptyString(reason)
  ) {
    return null;
  }

  return { name, claim, credit, turn, out, reason };
}

function decodeScenario<Input>(input: Input): Scenario | null {
  if (!Predicate.isReadonlyObject(input)) return null;
  const id = Object.hasOwn(input, "id") ? input["id"] : undefined;
  const label = Object.hasOwn(input, "label") ? input["label"] : undefined;
  const note = Object.hasOwn(input, "note") ? input["note"] : undefined;
  const peopleRaw = Object.hasOwn(input, "people") ? input["people"] : undefined;

  if (!isNonEmptyString(id) || !isNonEmptyString(label) || !isNonEmptyString(note) || !Array.isArray(peopleRaw) || peopleRaw.length < 1) {
    return null;
  }

  const people: Raider[] = [];
  let winners = 0;

  for (const item of peopleRaw) {
    const parsed = decodeRaider(item);

    if (parsed === null) return null;

    if (parsed.out === 0) winners += 1;
    people.push(parsed);
  }

  if (winners !== 1) return null;

  return { id, label, note, people };
}

function decodeClaimant<Input>(input: Input): Claimant | null {
  if (!Predicate.isReadonlyObject(input)) return null;
  const name = Object.hasOwn(input, "name") ? input["name"] : undefined;
  const creditRaw = Object.hasOwn(input, "credit") ? input["credit"] : undefined;
  const turn = Object.hasOwn(input, "turn") ? input["turn"] : undefined;

  if (!isNonEmptyString(name) || !Predicate.isReadonlyObject(creditRaw) || !isPositiveInt(turn)) {
    return null;
  }

  const num = Object.hasOwn(creditRaw, "num") ? creditRaw["num"] : undefined;
  const den = Object.hasOwn(creditRaw, "den") ? creditRaw["den"] : undefined;

  if (!isSafeInt(num) || !isPositiveInt(den)) return null;

  return { name, credit: { num, den }, turn };
}

function decodeClaimantsArray<Input>(input: Input): readonly Claimant[] | null {
  if (!Array.isArray(input) || input.length < 2) return null;
  const claimants: Claimant[] = [];

  for (const item of input) {
    const parsed = decodeClaimant(item);

    if (parsed === null) return null;
    claimants.push(parsed);
  }

  return claimants;
}

export function decodeContestClaimants(input: string): readonly Claimant[] | null {
  try {
    const parsed: unknown = JSON.parse(input);

    return decodeClaimantsArray(parsed);
  } catch {
    return null;
  }
}

export function decodeLedgers(input: string): readonly Ledger[] | null {
  try {
    const parsed: unknown = JSON.parse(input);

    if (!Array.isArray(parsed) || parsed.length < 1) return null;
    const ledgers: Ledger[] = [];

    for (const item of parsed) {
      if (!Predicate.isReadonlyObject(item)) return null;
      const id = Object.hasOwn(item, "id") ? item["id"] : undefined;
      const claimants = decodeClaimantsArray(Object.hasOwn(item, "claimants") ? item["claimants"] : undefined);

      if (!isNonEmptyString(id) || claimants === null) return null;
      ledgers.push({ id, claimants });
    }

    return ledgers;
  } catch {
    return null;
  }
}

export function decodeScenarios(input: string, checkCount: number): readonly Scenario[] | null {
  if (!Number.isSafeInteger(checkCount) || checkCount < 1) return null;

  try {
    const parsed: unknown = JSON.parse(input);

    if (!Array.isArray(parsed) || parsed.length < 1) return null;
    const scenarios: Scenario[] = [];

    for (const item of parsed) {
      const scenario = decodeScenario(item);

      if (scenario === null) return null;

      if (!scenario.people.every(person => person.out <= checkCount)) return null;
      scenarios.push(scenario);
    }

    return scenarios;
  } catch {
    return null;
  }
}
