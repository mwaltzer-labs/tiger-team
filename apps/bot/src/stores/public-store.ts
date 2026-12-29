import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { deriveCrews, isCrewSlug, type CrewSlug } from "@tiger/core/crews";
import type { PublicRoster } from "@tiger/core/public-roster";
import type { PublicLoot, PublicPrized, PublicProgress } from "@tiger/core/public-feeds";
import type { D1Database } from "@tiger/core/d1-types";
import type { Actor } from "./jobs-store.ts";
import { D1Failed, tryD1 } from "./d1.ts";
import { isKnownDuty } from "./membership-store.ts";
import { DUTY_TITLES } from "./rank-policy.ts";
import { resolveSeatPreferences, SeatsStore } from "./seats-store.ts";
import { publicTalents, readTalentRow } from "./talent-store.ts";

export class PublicStoreError extends Data.TaggedError("PublicStoreError")<{
  readonly operation: string;
  readonly reason: string;
}> {
  override get message(): string {
    return this.reason;
  }
}

export const PUBLIC_RANK_ORDER: readonly string[] = ["gm", "officer", "founding", "raider", "member", "trial", "reserve"];

export type PublicRosterSent = { readonly [Field in keyof PublicRoster]-?: Exclude<PublicRoster[Field], undefined> };

export interface PublicSettings {
  readonly seatClassesJson?: string | undefined;
  readonly seatPreferencesJson?: string | undefined;
}

type PublicProgressRaid = PublicProgress["raids"][number];

type PublicProgressBoss = PublicProgressRaid["bosses"][number];

type PublicLootEntry = PublicLoot["loot"][number];

interface PublicRosterRow {
  readonly member_id: string;
  readonly display_name: string;
  readonly rank: string;
  readonly founding: number;
  readonly duties: string;
  readonly crew: string | null;
  readonly first_name: string;
  readonly last_name: string;
  readonly class: string;
  readonly spec: string;
  readonly role: string;
  readonly talent_class: string | null;
  readonly talent_scanned_at: number | null;
  readonly talent_active: number | null;
  readonly talent_groups: string | null;
}

interface PublicProgressRow {
  readonly id: number;
  readonly starts_at: string;
  readonly ends_at: string;
  readonly instance: string;
  readonly status: "done";
  readonly boss: string | null;
  readonly position: number | null;
  readonly boss_status: "killed" | null;
  readonly pulls: number | null;
  readonly killed_at: string | null;
}

const RAID_RANKS_SQL = ["gm", "officer", "raider", "founding", "trial", "reserve"].map(rank => `'${rank}'`).join(", ");

const PUBLIC_ROSTER_SQL = `
  SELECT m.id AS member_id, m.display_name, m.rank, m.founding, m.duties, m.crew, c.first_name, c.last_name, c.class, c.spec, c.role,
    t.class AS talent_class, t.scanned_at AS talent_scanned_at, t.active_group AS talent_active, t.groups AS talent_groups
  FROM members AS m
  JOIN characters AS c
    ON c.member_id = m.id
   AND c.is_main = 1
   AND c.archived_at IS NULL
  LEFT JOIN character_talents AS t
    ON t.character_id = c.id
  WHERE m.left_at IS NULL
    AND m.rank IN (${RAID_RANKS_SQL})
  ORDER BY CASE m.rank ${PUBLIC_RANK_ORDER.map((rank, index) => `WHEN '${rank}' THEN ${index}`).join(" ")} ELSE ${PUBLIC_RANK_ORDER.length} END, c.first_name, c.last_name
`;

const PUBLIC_ROSTER_UPDATED_SQL = `
  SELECT MAX(at) AS updated_at FROM (
    SELECT NULLIF(MAX(
      COALESCE(MAX(joined_at), ''),
      COALESCE(MAX(rank_set_at), ''),
      COALESCE(MAX(crew_set_at), ''),
      COALESCE(MAX(left_at), '')
    ), '') AS at FROM members
    UNION ALL SELECT MAX(archived_at) FROM characters WHERE archived_at IS NOT NULL
  )
`;

const PUBLIC_PROGRESS_SQL = `
  SELECT
    r.id,
    r.starts_at,
    r.ends_at,
    r.instance,
    r.status,
    rb.boss,
    rb.position,
    rb.status AS boss_status,
    rb.pulls,
    rb.killed_at
  FROM raids AS r
  LEFT JOIN raid_bosses AS rb
    ON rb.raid_id = r.id
   AND rb.status = 'killed'
  WHERE r.status = 'done' AND r.held_until IS NULL
  ORDER BY r.starts_at DESC, r.id DESC, rb.position ASC, rb.boss ASC
`;

const PUBLIC_LOOT_SQL = `
  SELECT
    l.item_id,
    l.item_name,
    l.boss,
    c.first_name AS character_first_name,
    c.last_name AS character_last_name,
    r.starts_at AS raid_date,
    l.reason,
    CASE
      WHEN d.id IS NULL THEN NULL
      WHEN a.kind = 'assigned' THEN 'assigned'
      WHEN json_extract(d.result, '$.ledger') = 'offspec' THEN 'offspec'
      WHEN json_extract(d.result, '$.ledger') = 'prized' THEN 'prized'
      WHEN json_extract(d.result, '$.ledger') = 'ordinary' THEN 'need'
    END AS kind
  FROM loot AS l
  INNER JOIN characters AS c ON c.id = l.character_id
  INNER JOIN raids AS r ON r.id = l.raid_id AND r.held_until IS NULL AND r.is_optional = 0
  LEFT JOIN qm_drops AS d ON l.interaction_id = 'qm-drop-' || d.id AND d.state = 'delivered'
  LEFT JOIN addon_awards AS a ON a.drop_id = d.id AND a.state = 'delivered'
  WHERE NOT EXISTS (SELECT 1 FROM qm_chain_copies AS chain, json_each(chain.decision, '$.slots') AS slot
    WHERE chain.raid_id = l.raid_id AND (chain.copy_key = d.slot_key OR slot.value = d.slot_key))
  ORDER BY r.starts_at DESC, l.id DESC
`;

const PUBLIC_PRIZED_ITEMS_SQL = `
  SELECT i.item_id, i.name, s.name AS season
  FROM qm_items AS i
  LEFT JOIN qm_seasons AS s ON s.id = i.season_id
  WHERE i.status = 'prized'
  ORDER BY i.name COLLATE NOCASE ASC, i.id ASC
`;

const PUBLIC_SEASON_COUNT_SQL = `
  SELECT COUNT(*) AS n FROM qm_seasons
`;

const PUBLIC_PRIZED_REVISION_SQL = `
  SELECT revision FROM qm_prized_revision WHERE id = 1
`;

function crewOf(row: PublicRosterRow): CrewSlug | null {
  return isCrewSlug(row.crew) ? row.crew : null;
}

const decodePublicDuties = Schema.decodeUnknownOption(Schema.Array(Schema.String));

function readDuties(value: string): Set<string> {
  try {
    const result = decodePublicDuties(JSON.parse(value));

    return Option.isSome(result) ? new Set(result.value) : new Set();
  } catch {
    return new Set();
  }
}

function dutyTitles(stored: string): string[] {
  return [...readDuties(stored)].flatMap(duty => isKnownDuty(duty) ? [DUTY_TITLES[duty]] : []);
}

function readProgress(rows: readonly PublicProgressRow[]): PublicProgress {
  const raids: (Omit<PublicProgressRaid, "bosses"> & { bosses: PublicProgressBoss[] })[] = [];

  for (const row of rows) {
    let raid = raids.at(-1);

    if (raid === undefined || raid.id !== row.id) {
      raid = {
        id: row.id,
        starts_at: row.starts_at,
        ends_at: row.ends_at,
        instance: row.instance,
        status: row.status,
        bosses: [],
      };
      raids.push(raid);
    }

    if (row.boss !== null && row.position !== null && row.boss_status !== null && row.pulls !== null) {
      raid.bosses.push({
        boss: row.boss,
        position: row.position,
        status: row.boss_status,
        pulls: row.pulls,
        killed_at: row.killed_at,
      });
    }
  }

  return { raids };
}

function requireActor(actor: Actor, operation: string): Effect.Effect<void, D1Failed> {
  return actor.member_id.trim().length === 0
    ? Effect.fail(new D1Failed({ operation, cause: new PublicStoreError({ operation, reason: "Actor member_id is required" }) }))
    : Effect.void;
}

export class PublicStore extends Context.Service<PublicStore, {
  readonly publicRoster: (actor: Actor, settings?: PublicSettings) => Effect.Effect<PublicRosterSent, D1Failed>;
  readonly publicProgress: (actor: Actor) => Effect.Effect<PublicProgress, D1Failed>;
  readonly publicLoot: (actor: Actor) => Effect.Effect<PublicLoot, D1Failed>;
  readonly publicPrized: (actor: Actor) => Effect.Effect<PublicPrized, D1Failed>;
}>()("tiger/bot/PublicStore") {
  static layer(db: D1Database): Layer.Layer<PublicStore, never, SeatsStore> {
    return Layer.effect(PublicStore, Effect.gen(function* () {
      const seats = yield* SeatsStore;

      return PublicStore.of({
        publicRoster: (actor, settings = {}) => Effect.gen(function* () {
          yield* requireActor(actor, "public.publicRoster");

          const [roster, seatClasses, updated] = yield* Effect.all([
            tryD1("public.publicRoster", () => db.prepare(PUBLIC_ROSTER_SQL).all<PublicRosterRow>()),
            seats.readSeatClasses(settings.seatClassesJson),
            tryD1("public.publicRoster", () => db.prepare(PUBLIC_ROSTER_UPDATED_SQL).first<{ readonly updated_at: string | null }>()),
          ], { concurrency: "unbounded" });

          for (const problem of seatClasses.invalid) console.warn(JSON.stringify({ event: "seat_classes_invalid", ...problem }));

          const characters = roster.results.map(row => {
            const talents = row.talent_class === null || row.talent_scanned_at === null || row.talent_active === null || row.talent_groups === null ? null
              : readTalentRow({ class: row.talent_class, scanned_at: row.talent_scanned_at, active_group: row.talent_active, groups: row.talent_groups });

            const character = {
              display_name: row.display_name,
              first_name: row.first_name,
              last_name: row.last_name,
              class: row.class,
              spec: row.spec,
              role: row.role,
              rank: row.rank,
              founding: row.founding === 1,
              duties: dutyTitles(row.duties),
              crew: crewOf(row),
            };

            return talents === null ? character : { ...character, talents: publicTalents(talents) };
          });

          return {
            characters,
            crews: deriveCrews(characters),
            classes_by_role: seatClasses.classes,
            preferred_by_role: resolveSeatPreferences(settings.seatPreferencesJson),
            updated_at: updated?.updated_at ?? null,
          };
        }),

        publicProgress: actor => Effect.gen(function* () {
          yield* requireActor(actor, "public.publicProgress");
          const rows = yield* tryD1("public.publicProgress", () => db.prepare(PUBLIC_PROGRESS_SQL).all<PublicProgressRow>());

          return readProgress(rows.results);
        }),

        publicLoot: actor => Effect.gen(function* () {
          yield* requireActor(actor, "public.publicLoot");
          const rows = yield* tryD1("public.publicLoot", () => db.prepare(PUBLIC_LOOT_SQL).all<PublicLootEntry>());

          return { loot: rows.results };
        }),

        publicPrized: actor => Effect.gen(function* () {
          yield* requireActor(actor, "public.publicPrized");

          const [revision, items, seasons] = yield* tryD1("public.publicPrized", () => Promise.all([
            db.prepare(PUBLIC_PRIZED_REVISION_SQL).first<{ readonly revision: number }>(),
            db.prepare(PUBLIC_PRIZED_ITEMS_SQL).all<{ readonly item_id: number | null; readonly name: string; readonly season: string | null }>(),
            db.prepare(PUBLIC_SEASON_COUNT_SQL).first<{ readonly n: number }>(),
          ]));

          const showSeason = (seasons?.n ?? 0) > 1;

          return {
            revision: revision?.revision ?? 0,
            prized: items.results.map(item => (showSeason ? { item_id: item.item_id, name: item.name, season: item.season } : { item_id: item.item_id, name: item.name })),
          };
        }),
      });
    }));
  }
}
