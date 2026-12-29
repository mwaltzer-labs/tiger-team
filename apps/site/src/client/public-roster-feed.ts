import * as Predicate from "effect/Predicate";
import {
  isClassSlug,
  isCrewSlug,
  isSeatRole,
  type ClassSlug,
  type CrewSlug,
  type PublicCrew,
  type PublicRoster,
  type SeatRole,
} from "@tiger/core/contracts";
import type { PublicFeedClient } from "./public-feed.ts";

function isNonNegativeInt(value: unknown): value is number {
  return Predicate.isNumber(value) && Number.isSafeInteger(value) && value >= 0;
}

function decodeStringArray<Input>(input: Input): readonly string[] | null {
  if (!Array.isArray(input)) return null;
  const result: string[] = [];

  for (const item of input) {
    if (!Predicate.isString(item)) return null;
    result.push(item);
  }

  return result;
}

function decodeClassSlugArray<Input>(input: Input): readonly ClassSlug[] | null {
  if (!Array.isArray(input)) return null;
  const result: ClassSlug[] = [];

  for (const item of input) {
    if (!Predicate.isString(item) || !isClassSlug(item)) return null;
    result.push(item);
  }

  return result;
}

function decodeNonNegativeIntArray<Input>(input: Input): readonly number[] | null {
  if (!Array.isArray(input)) return null;
  const result: number[] = [];

  for (const item of input) {
    if (!isNonNegativeInt(item)) return null;
    result.push(item);
  }

  return result;
}

type RosterCharacter = PublicRoster["characters"][number];

type RosterTalent = NonNullable<RosterCharacter["talents"]>[number];

type RosterClassesByRole = NonNullable<PublicRoster["classes_by_role"]>;

type RosterPreferredByRole = NonNullable<PublicRoster["preferred_by_role"]>;

interface MutableRosterCharacter {
  display_name?: string | null | undefined;
  crew?: CrewSlug | null | undefined;
  first_name: string;
  last_name: string;
  class: string;
  spec: string;
  role: string;
  rank: string;
  founding: boolean;
  duties?: readonly string[] | undefined;
  talents?: readonly RosterTalent[] | undefined;
}

interface MutablePreferredByRole {
  tank?: string | undefined;
  healer?: string | undefined;
  melee?: string | undefined;
  ranged?: string | undefined;
}

interface MutablePublicRoster {
  characters: readonly RosterCharacter[];
  crews?: readonly PublicCrew[] | undefined;
  classes_by_role?: RosterClassesByRole | undefined;
  preferred_by_role?: RosterPreferredByRole | undefined;
  updated_at?: string | null | undefined;
}

function decodeTalent<Input>(input: Input): RosterTalent | null {
  if (!Predicate.isReadonlyObject(input)) return null;
  const spec = Object.hasOwn(input, "spec") ? input["spec"] : undefined;
  const active = Object.hasOwn(input, "active") ? input["active"] : undefined;
  const points = decodeNonNegativeIntArray(Object.hasOwn(input, "points") ? input["points"] : undefined);

  if ((spec !== null && !Predicate.isString(spec)) || !Predicate.isBoolean(active) || points === null) {
    return null;
  }

  return { spec, points, active };
}

function decodeCharacter<Input>(input: Input): RosterCharacter | null {
  if (!Predicate.isReadonlyObject(input)) return null;

  const firstName = Object.hasOwn(input, "first_name") ? input["first_name"] : undefined;
  const lastName = Object.hasOwn(input, "last_name") ? input["last_name"] : undefined;
  const className = Object.hasOwn(input, "class") ? input["class"] : undefined;
  const spec = Object.hasOwn(input, "spec") ? input["spec"] : undefined;
  const role = Object.hasOwn(input, "role") ? input["role"] : undefined;
  const rank = Object.hasOwn(input, "rank") ? input["rank"] : undefined;
  const foundingRaw = Object.hasOwn(input, "founding") ? input["founding"] : undefined;

  if (
    !Predicate.isString(firstName) ||
    !Predicate.isString(lastName) ||
    !Predicate.isString(className) ||
    !Predicate.isString(spec) ||
    !Predicate.isString(role) ||
    !Predicate.isString(rank) ||
    rank.length < 1
  ) {
    return null;
  }

  if (foundingRaw !== undefined && !Predicate.isBoolean(foundingRaw)) return null;
  const founding = foundingRaw ?? false;

  const character: MutableRosterCharacter = {
    first_name: firstName,
    last_name: lastName,
    class: className,
    spec,
    role,
    rank,
    founding,
  };

  if (Object.hasOwn(input, "display_name")) {
    const raw = input["display_name"];

    if (raw !== undefined && raw !== null && !Predicate.isString(raw)) return null;
    character.display_name = raw;
  }

  if (Object.hasOwn(input, "crew")) {
    const raw = input["crew"];

    if (raw === undefined || raw === null) character.crew = raw;
    else if (Predicate.isString(raw) && isCrewSlug(raw)) character.crew = raw;
    else return null;
  }

  if (Object.hasOwn(input, "duties")) {
    const raw = input["duties"];

    if (raw === undefined) {
      character.duties = undefined;
    } else {
      const duties = decodeStringArray(raw);

      if (duties === null) return null;
      character.duties = duties;
    }
  }

  if (Object.hasOwn(input, "talents")) {
    const raw = input["talents"];

    if (raw === undefined) {
      character.talents = undefined;
    } else {
      if (!Array.isArray(raw)) return null;
      const talents: RosterTalent[] = [];

      for (const item of raw) {
        const talent = decodeTalent(item);

        if (talent === null) return null;
        talents.push(talent);
      }

      character.talents = talents;
    }
  }

  return character;
}

function decodeCrew<Input>(input: Input): PublicCrew | null {
  if (!Predicate.isReadonlyObject(input)) return null;
  const slug = Object.hasOwn(input, "slug") ? input["slug"] : undefined;
  const name = Object.hasOwn(input, "name") ? input["name"] : undefined;
  const seatsRaw = Object.hasOwn(input, "seats") ? input["seats"] : undefined;

  if (!Predicate.isString(slug) || !isCrewSlug(slug) || !Predicate.isString(name) || !Array.isArray(seatsRaw)) {
    return null;
  }

  const seats: { readonly role: SeatRole; readonly raid_seats: number; readonly filled: number; readonly open_raid_seats: number }[] = [];

  for (const item of seatsRaw) {
    if (!Predicate.isReadonlyObject(item)) return null;
    const role = Object.hasOwn(item, "role") ? item["role"] : undefined;
    const raidSeats = Object.hasOwn(item, "raid_seats") ? item["raid_seats"] : undefined;
    const filled = Object.hasOwn(item, "filled") ? item["filled"] : undefined;
    const openRaidSeats = Object.hasOwn(item, "open_raid_seats") ? item["open_raid_seats"] : undefined;

    if (
      !Predicate.isString(role) ||
      !isSeatRole(role) ||
      !isNonNegativeInt(raidSeats) ||
      !isNonNegativeInt(filled) ||
      !isNonNegativeInt(openRaidSeats)
    ) {
      return null;
    }

    seats.push({ role, raid_seats: raidSeats, filled, open_raid_seats: openRaidSeats });
  }

  return { slug, name, seats };
}

function decodeClassesByRole<Input>(input: Input): RosterClassesByRole | null {
  if (!Predicate.isReadonlyObject(input)) return null;
  const tank = decodeClassSlugArray(Object.hasOwn(input, "tank") ? input["tank"] : undefined);
  const healer = decodeClassSlugArray(Object.hasOwn(input, "healer") ? input["healer"] : undefined);
  const melee = decodeClassSlugArray(Object.hasOwn(input, "melee") ? input["melee"] : undefined);
  const ranged = decodeClassSlugArray(Object.hasOwn(input, "ranged") ? input["ranged"] : undefined);

  if (tank === null || healer === null || melee === null || ranged === null) return null;

  return { tank, healer, melee, ranged };
}

function decodePreferredByRole<Input>(input: Input): RosterPreferredByRole | null {
  if (!Predicate.isReadonlyObject(input)) return null;
  const result: MutablePreferredByRole = {};

  for (const key of ["tank", "healer", "melee", "ranged"] as const) {
    if (!Object.hasOwn(input, key)) continue;
    const value = input[key];

    if (value !== undefined && !Predicate.isString(value)) return null;
    result[key] = value;
  }

  return result;
}

export function decodePublicRoster<Input>(input: Input): PublicRoster | null {
  if (!Predicate.isReadonlyObject(input)) return null;
  const charactersRaw = Object.hasOwn(input, "characters") ? input["characters"] : undefined;

  if (!Array.isArray(charactersRaw)) return null;
  const characters: RosterCharacter[] = [];

  for (const item of charactersRaw) {
    const parsed = decodeCharacter(item);

    if (parsed === null) return null;
    characters.push(parsed);
  }

  const roster: MutablePublicRoster = { characters };

  if (Object.hasOwn(input, "crews")) {
    const crewsRaw = input["crews"];

    if (crewsRaw === undefined) {
      roster.crews = undefined;
    } else {
      if (!Array.isArray(crewsRaw)) return null;
      const crews: PublicCrew[] = [];

      for (const item of crewsRaw) {
        const parsed = decodeCrew(item);

        if (parsed === null) return null;
        crews.push(parsed);
      }

      roster.crews = crews;
    }
  }

  if (Object.hasOwn(input, "classes_by_role")) {
    const raw = input["classes_by_role"];

    if (raw === undefined) {
      roster.classes_by_role = undefined;
    } else {
      const parsed = decodeClassesByRole(raw);

      if (parsed === null) return null;
      roster.classes_by_role = parsed;
    }
  }

  if (Object.hasOwn(input, "preferred_by_role")) {
    const raw = input["preferred_by_role"];

    if (raw === undefined) {
      roster.preferred_by_role = undefined;
    } else {
      const parsed = decodePreferredByRole(raw);

      if (parsed === null) return null;
      roster.preferred_by_role = parsed;
    }
  }

  if (Object.hasOwn(input, "updated_at")) {
    const raw = input["updated_at"];

    if (raw !== undefined && raw !== null && !Predicate.isString(raw)) return null;
    roster.updated_at = raw;
  }

  return roster;
}

export const publicRosterFeed: PublicFeedClient<PublicRoster> = {
  path: "/public/roster.json",
  decode: decodePublicRoster,
};
