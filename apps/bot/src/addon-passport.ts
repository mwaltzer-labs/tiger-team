import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SettingsStore } from "./stores/settings-store.ts";
import * as Effect from "effect/Effect";
import { CREW_NAMES } from "@tiger/core/crews";
import { QUALIFYING_RAIDS } from "@tiger/core/quartermaster";
import { escapeWowText } from "./addon-strategies.ts";
import { CharacterGearStore, readGearRow, resistanceSets } from "./stores/character-gear-store.ts";
import { tryD1 } from "./stores/d1.ts";
import { GearStore } from "./stores/gear-store.ts";
import { LootRecordsStore } from "./stores/loot-records-store.ts";
import { MemberCommandStore } from "./stores/member-command-store.ts";
import { MemberKeyStore, type ConfirmedCharacter } from "./stores/member-key-store.ts";
import { characterVersion } from "./stores/member-policy.ts";
import { ProfessionStore } from "./stores/profession-store.ts";
import { QmItemsStore } from "./stores/qm-items-store.ts";
import { QuartermasterStore } from "./stores/quartermaster-store.ts";
import { RaidStore } from "./stores/raid-store.ts";
import { TalentStore, talentView } from "./stores/talent-store.ts";

function crewName(crew: string | null | undefined) {
  return crew === "onyx" || crew === "amber" ? CREW_NAMES[crew] : null;
}

function directory(rows: readonly ConfirmedCharacter[]) {
  const mains = new Map<string, string>();
  const byId = new Map<number, ConfirmedCharacter>();

  for (const row of rows) {
    byId.set(row.id, row);

    if (row.is_main === 1) mains.set(row.member_id, escapeWowText(row.name));
  }

  const ownership = new Map<number, Set<string>>();
  const mainAlt: { readonly character: string; readonly main: string; readonly crew: string | null }[] = [];

  for (const row of rows) {
    const main = mains.get(row.member_id);
    const character = escapeWowText(row.name);
    const worn = row.items === null || row.scanned_at === null ? null : readGearRow({ items: row.items, scanned_at: row.scanned_at });

    if (worn !== null) {
      for (const item of worn.items) {
        let names = ownership.get(item.item_id);

        if (names === undefined) {
          names = new Set<string>();
          ownership.set(item.item_id, names);
        }

        names.add(character);
      }
    }

    if (main !== undefined) mainAlt.push({ character, main, crew: crewName(row.crew) });
  }

  return {
    byId,
    main_alt: mainAlt,
    worn_items: Object.fromEntries(Array.from(ownership, ([id, names]) => [id, [...names]])),
  };
}

const decodeSets = Schema.decodeUnknownOption(Schema.fromJsonString(resistanceSets));

function memberProfile(memberId: string, confirmedById: ReadonlyMap<number, ConfirmedCharacter>) {
  return Effect.gen(function* () {
    const main = yield* (yield* MemberCommandStore).mainCharacter({ member_id: memberId });

    if (main === null) return null;
    const confirmed = confirmedById.get(main.id);

    const readGear = confirmed !== undefined
      ? Effect.succeed(confirmed.items === null || confirmed.scanned_at === null ? null : readGearRow({ items: confirmed.items, scanned_at: confirmed.scanned_at }))
      : Effect.flatMap(CharacterGearStore, store => store.read(main.id));

    const [gear, talentsMap, sets, version] = yield* Effect.all([
      readGear,
      Effect.flatMap(TalentStore, store => store.forCharacters([main.id])),
      confirmed !== undefined
        ? Effect.flatMap(SettingsStore, store => store.read(`qm:resist:${memberId}:${main.id}`))
        : Effect.succeed(null),
      tryD1("addon.profile.version", () => characterVersion(main)),
    ], { concurrency: "unbounded" });

    const talents = talentsMap.get(main.id);
    const observed = talents === undefined ? null : talentView(main, talents);

    const missingEnchants: { readonly slot: number; readonly item_id: number }[] = [];

    for (const item of gear?.items ?? []) {
      if (item.missing_enchant) missingEnchants.push({ slot: item.slot, item_id: item.item_id });
    }

    return {
      resistance_sets: sets === null ? [] : Option.getOrElse(decodeSets(sets), () => []).map(set => ({ ...set, name: escapeWowText(set.name) })),
      character_id: main.id, character: escapeWowText(`${main.firstName} ${main.lastName}`.trim()), version,
      spec: escapeWowText(main.spec), role: escapeWowText(main.role), crew: crewName(confirmed?.crew),
      active_spec: observed?.activeSpec ?? null, differs_from_me: observed?.specDiffers ?? false,
      missing_enchants: missingEnchants,
    };
  });
}

export function passport(memberId: string, now: string, snapshot?: readonly ConfirmedCharacter[], creditedCount?: number) {
  return Effect.gen(function* () {
    const actor = { member_id: memberId };
    const rows = snapshot ?? (yield* (yield* MemberKeyStore).confirmedCharacters());
    const dir = directory(rows);

    const [attendance, credited, incidents, prized, bis, professions, profile] = yield* Effect.all([
      Effect.flatMap(RaidStore, store => store.addonAttendance(actor)),
      creditedCount !== undefined
        ? Effect.succeed(creditedCount)
        : Effect.map(
          Effect.flatMap(QuartermasterStore, store => store.readMemberStanding(actor, now, true)),
          standing => standing.status === "ok" ? standing.standing?.creditedRaids ?? 0 : 0,
        ),
      Effect.flatMap(LootRecordsStore, store => store.readMemberLootIncidents(actor, 10, true)),
      Effect.flatMap(QmItemsStore, store => store.listItems("prized")),
      Effect.flatMap(GearStore, store => store.approvedLists()),
      Effect.flatMap(ProfessionStore, store => store.report(actor)),
      memberProfile(memberId, dir.byId),
    ], { concurrency: "unbounded" });

    return {
      main_alt: dir.main_alt,
      worn_items: dir.worn_items,
      you_profile: profile,
      prized_items: prized.length,
      prized_catalog: prized.map(item => ({ item_id: item.item_id, name: escapeWowText(item.name) })),
      bis_lists: bis.map(item => ({
        list_id: item.list_id, class: escapeWowText(item.class), spec: escapeWowText(item.spec), phase: escapeWowText(item.phase),
        slot: escapeWowText(item.item_slot), rank: item.rank, item_id: item.item_id, item_name: escapeWowText(item.item_name), source: escapeWowText(item.item_source),
      })),
      profession_shortages: professions.status === "ok" ? professions.report.shortages.map(entry => ({
        code: escapeWowText(entry.code), label: escapeWowText(entry.label), mains: entry.mains, characters: entry.characters,
      })) : [],
      my_attendance: {
        credited_count: credited,
        required_count: QUALIFYING_RAIDS,
        raids: attendance.map(raid => ({ ...raid, title: escapeWowText(raid.title), status: escapeWowText(raid.status), starts_at: escapeWowText(raid.starts_at) })),
      },
      my_loot_incidents: incidents.status === "ok" ? incidents.incidents.map(item => ({
        id: item.id, kind: item.kind, raid_id: item.raidId, item_name: escapeWowText(item.itemName), resolved: item.resolvedAt !== null,
      })) : [],
    };
  });
}
