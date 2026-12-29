import type { D1Database } from "@tiger/core/d1-types";
import { foldName } from "@tiger/core/name-fold";
import { strictFields } from "@tiger/core/schema";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { unixSchema } from "./addon-wire.ts";
import { CraftStore, type CraftCharacterResolver } from "./craft-store.ts";
import { craftText } from "./craft-format.ts";
import { tryD1, type D1Failed } from "./d1.ts";
import { liveMemberKeySql, MemberKeyStore, type MemberUpdateKey } from "./member-key-store.ts";

const MAX_SLOT = 18;

const largeId = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2_147_483_647 }));

const textLine = craftText(120, 1);

const itemSchema = Schema.Struct({
  slot: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_SLOT })),
  item_id: largeId.check(Schema.isGreaterThanOrEqualTo(1)),
  item_name: textLine,
  quality: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 7 })),
  enchant_id: largeId,
  enchant_name: Schema.NullOr(textLine),
  can_enchant: Schema.Boolean,
  missing_enchant: Schema.Boolean,
  equip_loc: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^INVTYPE_[A-Z0-9_]{1,30}$/u))),
}).check(Schema.makeFilter(item => item.missing_enchant === (item.can_enchant && item.enchant_id === 0) && (item.enchant_name === null || item.enchant_id > 0)));

const itemsSchema = Schema.Array(itemSchema).check(
  Schema.isMaxLength(MAX_SLOT),
  Schema.makeFilter(items => items.every((item, index) => index === 0 || item.slot > (items[index - 1]?.slot ?? 0))),
);

const resistance = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2000 }));

export const resistanceSets = Schema.Array(Schema.Struct({
  name: craftText(48, 1), fire: resistance, nature: resistance, frost: resistance, shadow: resistance,
})).check(Schema.isMaxLength(12), Schema.makeFilter(sets => new Set(sets.map(set => set.name)).size === sets.length));

const observationSchema = Schema.Struct({
  character: craftText(48, 1), scanned_at: unixSchema, rows: itemsSchema, resistance_sets: Schema.optionalKey(resistanceSets),
});

const decodeObservation = Schema.decodeUnknownOption(observationSchema, strictFields);

const decodeStoredItems = Schema.decodeUnknownSync(itemsSchema, strictFields);

type Observation = typeof observationSchema.Type;

export type GearItem = typeof itemSchema.Type;

export interface CharacterGear {
  readonly scannedAt: number;
  readonly items: readonly GearItem[];
}

export interface GearCharacter {
  readonly id: number;
  readonly name: string;
  readonly main: string | null;
  readonly className: string;
  readonly spec: string;
}

export type GearNameMatchKind = "exact" | "suggestion";

export interface GearCharacterMatch {
  readonly kind: GearNameMatchKind;
  readonly candidates: readonly GearCharacter[];
}

export type GearResult = { readonly index: number } & (
  | { readonly status: "applied" | "duplicate" | "superseded" }
  | { readonly status: "rejected"; readonly reason: "invalid_content" | "unregistered" | "not_owned" }
);

type Kept = { readonly status: "applied" | "duplicate" | "superseded" } | { readonly status: "rejected"; readonly reason: "not_owned" };

interface GearRow {
  readonly scanned_at: number;
  readonly items: string;
}

interface ActiveCharacterRow {
  readonly id: number;
  readonly first_name: string;
  readonly last_name: string;
  readonly class: string;
  readonly spec: string;
  readonly main: string | null;
}

const READ_ROW = "SELECT scanned_at, items FROM character_gear WHERE character_id = ?";

const ACTIVE_CHARACTERS = `SELECT c.id, c.first_name, c.last_name, c.class, c.spec,
  (SELECT cm.first_name || ' ' || cm.last_name FROM characters cm WHERE cm.member_id = c.member_id AND cm.is_main = 1 AND cm.archived_at IS NULL) AS main
  FROM characters c JOIN members m ON m.id = c.member_id WHERE c.archived_at IS NULL AND m.left_at IS NULL ORDER BY c.id`;

export function readGearRow(row: GearRow): CharacterGear | null {
  try {
    return { scannedAt: row.scanned_at, items: decodeStoredItems(JSON.parse(row.items)) };
  } catch {
    return null;
  }
}

interface ActiveCharacterMatch {
  readonly kind: GearNameMatchKind;
  readonly rows: readonly ActiveCharacterRow[];
}

function matchName(rows: readonly ActiveCharacterRow[], text: string): ActiveCharacterMatch {
  const wanted = foldName(text);

  if (wanted === "") return { kind: "exact", rows: [] };
  const full = (row: ActiveCharacterRow) => foldName(`${row.first_name} ${row.last_name}`);
  const exactFull = rows.filter(row => full(row) === wanted);

  if (exactFull.length > 0) return { kind: "exact", rows: exactFull };
  const exactFirst = rows.filter(row => foldName(row.first_name) === wanted);

  if (exactFirst.length > 0) return { kind: "exact", rows: exactFirst };
  const surname = rows.filter(row => foldName(row.last_name) === wanted);

  if (surname.length > 0) return { kind: "suggestion", rows: surname };

  return { kind: "suggestion", rows: rows.filter(row => full(row).includes(wanted)) };
}

export class CharacterGearStore extends Context.Service<CharacterGearStore, {
  readonly applyMember: (key: MemberUpdateKey, observations: readonly unknown[], nowSeconds: number, receivedAt: string) => Effect.Effect<readonly GearResult[] | null, D1Failed>;
  readonly findActive: (name: string) => Effect.Effect<GearCharacterMatch, D1Failed>;
  readonly read: (characterId: number) => Effect.Effect<CharacterGear | null, D1Failed>;
}>()("tiger/bot/CharacterGearStore") {
  static layer(db: D1Database): Layer.Layer<CharacterGearStore, never, MemberKeyStore | CraftStore> {
    return Layer.effect(CharacterGearStore, Effect.gen(function* () {
      const memberKey = yield* MemberKeyStore;
      const crafts = yield* CraftStore;
      const readRow = (characterId: number) => tryD1("character-gear.applyMember", () => db.prepare(READ_ROW).bind(characterId).first<GearRow>());

      const keep = (
        key: MemberUpdateKey,
        characterId: number,
        row: Observation,
        nowSeconds: number,
        receivedAt: string,
        getConfirmed: () => Effect.Effect<readonly { readonly id: number; readonly member_id: string }[], D1Failed>,
      ): Effect.Effect<Kept | null, D1Failed> =>
        Effect.gen(function* () {
          const items = JSON.stringify(row.rows);
          const stamp = Math.min(row.scanned_at, nowSeconds);

          const sets = row.resistance_sets !== undefined && (yield* getConfirmed())
            .some(entry => entry.id === characterId && entry.member_id === key.memberId) ? row.resistance_sets : undefined;

          const saved = yield* readRow(characterId);

          if (saved !== null && saved.scanned_at > row.scanned_at) return { status: "superseded" as const };

          if (saved !== null && saved.scanned_at === row.scanned_at) return { status: saved.items === items ? "duplicate" as const : "superseded" as const };

          const write = db.prepare(`INSERT INTO character_gear (character_id, scanned_at, items, received_at)
      SELECT c.id, ?2, ?3, ?4 FROM characters c JOIN members m ON m.id = c.member_id
      WHERE c.id = ?1 AND c.member_id = ?5 AND c.archived_at IS NULL AND m.left_at IS NULL AND ${liveMemberKeySql(6, 5)}
      ON CONFLICT (character_id) DO UPDATE SET scanned_at = excluded.scanned_at, items = excluded.items, received_at = excluded.received_at
      WHERE ?7 > character_gear.scanned_at`)
            .bind(characterId, stamp, items, receivedAt, key.memberId, key.keyHash, row.scanned_at);

          const written = yield* tryD1("character-gear.applyMember", async () => {
            if (sets === undefined) return write.run();

            if (db.batch === undefined) throw new Error("Gear sets require a D1 batch.");

            const snapshot = db.prepare(`INSERT INTO settings (key, value, updated_at, updated_by)
              SELECT ?, ?, ?, ? WHERE changes() = 1
              ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`)
              .bind(`qm:resist:${key.memberId}:${characterId}`, JSON.stringify(sets), receivedAt, key.memberId);

            const [result] = await db.batch([write, snapshot]);

            if (result === undefined || !result.success) throw new Error("Gear write failed.");

            return result;
          });

          if (written.meta.changes > 0) return { status: "applied" as const };

          if (!(yield* memberKey.isLive(key))) return null;
          const latest = yield* readRow(characterId);

          if (latest !== null && latest.scanned_at >= stamp && latest.items === items) return { status: "duplicate" as const };

          return latest !== null && latest.scanned_at >= stamp ? { status: "superseded" as const } : { status: "rejected" as const, reason: "not_owned" as const };
        });

      const decide = (
        key: MemberUpdateKey,
        row: Observation,
        nowSeconds: number,
        receivedAt: string,
        resolve: CraftCharacterResolver,
        getConfirmed: () => Effect.Effect<readonly { readonly id: number; readonly member_id: string }[], D1Failed>,
      ): Effect.Effect<Kept | { readonly status: "rejected"; readonly reason: "unregistered" } | null, D1Failed> => {
        const character = resolve(row.character);

        if (character === null) return Effect.succeed({ status: "rejected" as const, reason: "unregistered" as const });

        return character.memberId === key.memberId
          ? keep(key, character.id, row, nowSeconds, receivedAt, getConfirmed)
          : Effect.succeed({ status: "rejected" as const, reason: "not_owned" as const });
      };

      return CharacterGearStore.of({
        applyMember: (key, observations, nowSeconds, receivedAt) => Effect.gen(function* () {
          if (!(yield* memberKey.isLive(key))) return null;
          const resolve = yield* crafts.characters();
          const results: GearResult[] = [];
          let confirmed: readonly { readonly id: number; readonly member_id: string }[] | undefined;

          const getConfirmed = (): Effect.Effect<readonly { readonly id: number; readonly member_id: string }[], D1Failed> =>
            confirmed !== undefined
              ? Effect.succeed(confirmed)
              : Effect.tap(memberKey.confirmedCharacters(receivedAt), rows => Effect.sync(() => { confirmed = rows; }));

          for (const [index, raw] of observations.entries()) {
            const parsed = decodeObservation(raw);

            if (Option.isNone(parsed)) {
              results.push({ index, status: "rejected", reason: "invalid_content" });
              continue;
            }

            const outcome = yield* decide(key, parsed.value, nowSeconds, receivedAt, resolve, getConfirmed);

            if (outcome === null) return null;
            results.push({ index, ...outcome });
          }

          return results;
        }),

        findActive: name => tryD1("character-gear.findActive", async () => {
          const rows = await db.prepare(ACTIVE_CHARACTERS).all<ActiveCharacterRow>();
          const matched = matchName(rows.results, name);

          return {
            kind: matched.kind,
            candidates: matched.rows.map(row => ({ id: row.id, name: `${row.first_name} ${row.last_name}`, main: row.main, className: row.class, spec: row.spec })),
          };
        }),

        read: characterId => tryD1("character-gear.read", async () => {
          const row = await db.prepare(READ_ROW).bind(characterId).first<GearRow>();

          return row === null ? null : readGearRow(row);
        }),
      });
    }));
  }
}
