import type { D1Database, D1PreparedStatement } from "@tiger/core/d1-types";
import { nonNegativeInt, strictFields } from "@tiger/core/schema";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { foldName, type CharacterRef } from "./addon-wire.ts";
import type { AddonJson } from "./addon-wire.ts";
import { likeLiteral, storeFail, tryD1, type D1Failed } from "./d1.ts";
import { liveMemberKey, runMemberBatch, runMemberWrites, type MemberUpdateKey } from "./member-key-store.ts";
import { RosterNameStore } from "./roster-name-store.ts";
import {
  professions,
  craftProfessionCodes,
  craftProfessionCode,
  CRAFT_SCAN_LIFETIME_SECONDS,
  CRAFT_REMOVAL_LIFETIME_SECONDS,
  MAX_CRAFT_JSON_BYTES,
  MAX_CRAFT_LUA_BYTES,
  utf8Size,
  craftProfessionSchema,
  itemIdSchema,
  craftSkillSchema,
  decodeReagents,
  type CraftOperation,
  type RecipeTuple,
  craftRecipeKey,
  compareBytes,
  type CraftValidationReason,
  parseCraftOperation,
} from "./craft-format.ts";

export class CraftStoreError extends Data.TaggedError("CraftStoreError")<{
  readonly operation: string;
  readonly reason: string;
}> {
  override get message(): string {
    return this.reason;
  }
}

const failStore = storeFail(input => new CraftStoreError(input));

const activeCharacter = "c.archived_at IS NULL AND m.left_at IS NULL";

const characterName = "c.first_name || ' ' || c.last_name";

const craftOwner = "JOIN characters c ON c.id = p.character_id JOIN members m ON m.id = c.member_id";

const activeRoster = `SELECT json_group_array(json_array(id, member_id, first_name, last_name)) FROM (
  SELECT c.id, c.member_id, c.first_name, c.last_name FROM characters c
  JOIN members m ON m.id = c.member_id WHERE ${activeCharacter} ORDER BY c.id
)`;

const decodeRoster = Schema.decodeUnknownSync(Schema.Array(Schema.Tuple([Schema.Finite, Schema.String, Schema.String, Schema.String])));

export type CraftCharacter = Pick<CharacterRef, "id" | "memberId" | "name">;

export type CraftCharacterResolver = (name: string) => CraftCharacter | null;

function readCraftRoster(db: D1Database, operation: string): Effect.Effect<{ readonly snapshot: string; readonly resolve: CraftCharacterResolver }, D1Failed> {
  return tryD1(operation, () => db.prepare(`SELECT (${activeRoster}) AS roster`).first<{ readonly roster: string }>()).pipe(
    Effect.flatMap(row => {
      if (row === null) return failStore(operation, "Craft roster query returned no row");

      return tryD1(operation, async () => {
        const fullNames = new Map<string, CraftCharacter | null>();
        const firstNames = new Map<string, CraftCharacter | null>();

        for (const [id, memberId, firstName, lastName] of decodeRoster(JSON.parse(row.roster))) {
          const character = { id, memberId, name: `${firstName} ${lastName}` };
          const full = foldName(character.name);
          const first = foldName(firstName);

          fullNames.set(full, fullNames.has(full) ? null : character);
          firstNames.set(first, firstNames.has(first) ? null : character);
        }

        return {
          snapshot: row.roster,
          resolve(name: string): CraftCharacter | null {
            const folded = foldName(name);
            const exact = fullNames.get(folded);

            return exact === undefined ? firstNames.get(folded) ?? null : exact;
          },
        };
      });
    }),
  );
}

export function craftProjection(event: CraftOperation, character: CraftCharacter) {
  const receipt = { op: event.op, profession: event.profession, scanned_at: event.scanned_at, hash: event.hash };
  const projection = { ...receipt, receipt, character_id: character.id, member_id: character.memberId, character: character.name };

  return Match.value(event).pipe(
    Match.discriminatorsExhaustive("op")({
      remove: () => projection,
      rank: current => ({ ...projection, skill: current.skill, max_skill: current.max_skill }),
      book: current => ({ ...projection, recipes: current.recipes.map(recipe => ({ ...recipe, recipe_key: craftRecipeKey(recipe) })) }),
    }),
  );
}

export type MemberCraftResult = { readonly index: number } & (
  | { readonly status: "applied" | "duplicate" | "superseded" }
  | { readonly status: "rejected"; readonly reason: CraftValidationReason | "unregistered" | "not_owned" | "observation_conflict" }
);

const decodeStatus = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literals(["applied", "duplicate", "superseded", "observation_conflict"]) }));

const decodeGuard = Schema.decodeUnknownSync(Schema.Struct({ live: Schema.Literals([0, 1]), stable: Schema.Literals([0, 1]) }));

const memberObservation = `WITH incoming AS (
  SELECT ?4 AS payload, ?4 ->> '$.op' AS op, ?4 ->> '$.scanned_at' AS scanned_at, ?4 ->> '$.hash' AS hash,
    ?4 ->> '$.character_id' AS character_id, ?4 ->> '$.profession' AS profession
), current AS (
  SELECT i.*, COALESCE(p.removed_at, 0) AS removed_at,
    COALESCE(CASE i.op WHEN 'rank' THEN p.scanned_at WHEN 'book' THEN p.recipes_scanned_at ELSE p.removed_at END, 0) AS observed_at,
    CASE i.op WHEN 'rank' THEN p.hash WHEN 'book' THEN p.recipes_hash END AS observed_hash
  FROM incoming i LEFT JOIN addon_character_crafts p USING (character_id, profession)
), decision AS (
  SELECT *, CASE
    WHEN scanned_at > MAX(observed_at, removed_at) THEN 'applied'
    WHEN scanned_at = observed_at AND (op = 'remove' OR scanned_at > removed_at)
      THEN CASE WHEN op = 'remove' OR hash = observed_hash THEN 'duplicate' ELSE 'observation_conflict' END
    ELSE 'superseded' END AS status
  FROM current
)`;

export interface ScannedRecipeReagents {
  readonly recipeId: number;
  readonly profession: string;
  readonly recipeName: string;
  readonly itemName: string | null;
  readonly observedAt: number;
  readonly reagents: readonly { readonly item_id?: number | undefined; readonly name: string; readonly count: number }[];
}

export type ListedRecipeReagents = Pick<ScannedRecipeReagents, "recipeId" | "profession" | "recipeName" | "reagents">;

type CraftRowHeader = [character: string, profession: string, skill: number, maxSkill: number,
  rankAt: number, rankHash: string, bookAt: number, bookHash: string, removedAt: number];

type CraftStateRow = [...CraftRowHeader, references: string];

export interface AddonCraftState {
  readonly v: 1;
  readonly complete: boolean;
  readonly dictionary: readonly RecipeTuple[];
  readonly rows: readonly CraftStateRow[];
}

interface CraftHeader {
  readonly character_id: number;
  readonly character: string;
  readonly profession: string;
  readonly skill: number | null;
  readonly max_skill: number | null;
  readonly scanned_at: number;
  readonly hash: string | null;
  readonly recipes_scanned_at: number;
  readonly recipes_hash: string | null;
  readonly removed_at: number;
}

type VisibleCraftHeader = readonly [characterId: number, ...CraftRowHeader];

export type CraftHeaders = readonly [version: 1, overflow: boolean, rows: readonly VisibleCraftHeader[]];

export interface AssembledCraftState {
  readonly state: AddonCraftState;
  readonly missingBook: boolean;
}

interface BookRecipe {
  readonly position: number;
  readonly recipe_name: string | null;
  readonly item_name: string | null;
  readonly item_id: number | null;
  readonly recipe_id: number | null;
  readonly category: string | null;
}

const encoder = new TextEncoder();

const DAY = 86_400;

const STATE_ROW_CAP = 1024;

const base36RefPattern = /^[1-9a-z][0-9a-z]*$/u;

const optionalItemIdSchema = Schema.Union([Schema.Literal(0), itemIdSchema]);

const recipeTupleSchema = Schema.mutable(Schema.Tuple([
  Schema.String.check(Schema.isMinLength(1)),
  Schema.String,
  optionalItemIdSchema,
  optionalItemIdSchema,
  Schema.String,
]));

const craftStateRowSchema = Schema.mutable(Schema.Tuple([
  Schema.String.check(Schema.isMinLength(1)),
  craftProfessionSchema,
  craftSkillSchema,
  craftSkillSchema,
  nonNegativeInt,
  Schema.String,
  nonNegativeInt,
  Schema.String,
  nonNegativeInt,
  Schema.String,
])).check(Schema.makeFilter(row => row[2] <= row[3]));

function hasValidCraftReferences(state: { readonly dictionary: readonly RecipeTuple[]; readonly rows: readonly CraftStateRow[] }): boolean {
  const limit = state.dictionary.length;

  for (const row of state.rows) {
    const bookAt = row[6];
    const references = row[9];

    if (references === "-") continue;

    if (references === "") {
      if (bookAt <= 0) return false;
      continue;
    }

    if (bookAt <= 0) return false;

    for (const token of references.split(",")) {
      if (!base36RefPattern.test(token)) return false;
      const index = Number.parseInt(token, 36);

      if (!Number.isSafeInteger(index) || index < 1 || index > limit) return false;
    }
  }

  return true;
}

export const addonCraftStateSchema = Schema.Struct({
  v: Schema.Literal(1),
  complete: Schema.Boolean,
  dictionary: Schema.Array(recipeTupleSchema),
  rows: Schema.Array(craftStateRowSchema).check(Schema.isMaxLength(STATE_ROW_CAP)),
}).check(Schema.makeFilter(hasValidCraftReferences));

export const decodeCachedCraftState = Schema.decodeUnknownOption(Schema.fromJsonString(addonCraftStateSchema), strictFields);

const BOOKS_PER_READ = 16;

const CRAFT_FIELD_JSON_BYTES = utf8Size(',"crafts":');

const EMPTY_LUA_BYTES = utf8Size('  ["crafts"] = {\n    ["complete"] = false,\n    ["dictionary"] = {},\n    ["rows"] = {},\n    ["v"] = 1,\n  },\n');

function luaValueBytes(value: string | number): number {
  const encoded = JSON.stringify(value);

  if (!encoded.startsWith('"')) return encoded.length;
  let size = 2;

  for (const byte of encoder.encode(String(value))) {
    if (byte === 34 || byte === 92 || byte === 10 || byte === 13) size += 2;
    else if (byte < 32 || byte === 127) size += 4;
    else size += 1;
  }

  return size;
}

function luaTupleBytes(tuple: readonly (string | number)[]): number {
  let size = 17;

  for (const value of tuple) size += 10 + luaValueBytes(value);

  return size;
}

function matchRank(column: string): string {
  return `CASE WHEN ${column} = ?1 COLLATE NOCASE THEN 3
    WHEN ${column} LIKE ?2 ESCAPE '\\' THEN 2
    WHEN ${column} LIKE ?3 ESCAPE '\\' THEN 1 ELSE 0 END`;
}

const labels = JSON.stringify(Object.fromEntries(professions.map(({ code, label }) => [code, label])));

export const MAX_GUILD_CRAFT_LIMIT = 25;

export const DEFAULT_GUILD_CRAFT_LIMIT = 10;

export const MAX_GUILD_CRAFT_QUERY_LENGTH = 120;

export const MAX_GUILD_CRAFT_CHARACTER_LENGTH = 48;

export interface GuildCraftSearch {
  readonly requester: string;
  readonly query: string;
  readonly profession?: string | undefined;
  readonly character?: string | undefined;
  readonly limit: number;
  readonly now: number;
}

export interface GuildCraftMatch {
  readonly character: string;
  readonly main: string | null;
  readonly profession: string;
  readonly skill: number | null;
  readonly max_skill: number | null;
  readonly recipe_name: string | null;
  readonly item_name: string | null;
  readonly item_id: number | null;
  readonly recipe_id: number | null;
  readonly category: string | null;
  readonly scanned_at: number;
  readonly stale: boolean;
}

export type GuildCraftSearchResult =
  | { readonly status: "ok"; readonly matches: readonly GuildCraftMatch[]; readonly hasMore: boolean }
  | { readonly status: "denied" };

const guardedCraftRowSchema = Schema.Struct({
  authorized: Schema.Literal(1),
  character: Schema.NullOr(Schema.String.check(Schema.isMinLength(1))),
  main: Schema.NullOr(Schema.String.check(Schema.isMinLength(1))),
  profession: Schema.NullOr(craftProfessionSchema),
  skill: Schema.NullOr(craftSkillSchema),
  max_skill: Schema.NullOr(craftSkillSchema),
  recipe_name: Schema.NullOr(Schema.String.check(Schema.isMinLength(1))),
  item_name: Schema.NullOr(Schema.String),
  item_id: Schema.NullOr(itemIdSchema),
  recipe_id: Schema.NullOr(itemIdSchema),
  category: Schema.NullOr(Schema.String),
  scanned_at: Schema.NullOr(nonNegativeInt),
  stale: Schema.NullOr(Schema.Literals([0, 1])),
});

const decodeGuardedCraftRow = Schema.decodeUnknownOption(guardedCraftRowSchema, strictFields);

const recipeColumns = "r.recipe_name, r.item_name, r.item_id, r.recipe_id, r.category";

export function validateGuildCraftSearch(search: GuildCraftSearch): string | null {
  if (search.requester.trim().length === 0) return "requester must be identified";
  const query = search.query.trim();

  if (query.length === 0 || query.length > MAX_GUILD_CRAFT_QUERY_LENGTH) {
    return `query must be between 1 and ${MAX_GUILD_CRAFT_QUERY_LENGTH} characters`;
  }

  if (search.profession !== undefined && !craftProfessionCodes.includes(search.profession)) {
    return "profession must be a known craft profession code";
  }

  const character = search.character?.trim() ?? null;

  if (character !== null && (character.length === 0 || character.length > MAX_GUILD_CRAFT_CHARACTER_LENGTH)) {
    return `character must be between 1 and ${MAX_GUILD_CRAFT_CHARACTER_LENGTH} characters`;
  }

  if (!Number.isInteger(search.limit) || search.limit < 1 || search.limit > MAX_GUILD_CRAFT_LIMIT) {
    return `limit must be an integer between 1 and ${MAX_GUILD_CRAFT_LIMIT}`;
  }

  if (!Number.isFinite(search.now)) return "now must be a finite Unix timestamp in seconds";

  return null;
}

function queryCraftHeaders(db: D1Database, now: number): Effect.Effect<CraftHeaders, D1Failed> {
  return tryD1("craft.readHeaders", async () => {
    const fresh = now - CRAFT_SCAN_LIFETIME_SECONDS;
    const cutoff = now - CRAFT_REMOVAL_LIFETIME_SECONDS;

    const { results: headers } = await db.prepare(`
    SELECT p.character_id, ${characterName} AS character, p.profession, p.skill, p.max_skill,
      p.scanned_at, p.hash, p.recipes_scanned_at, p.recipes_hash, p.removed_at
    FROM addon_character_crafts p ${craftOwner}
    WHERE ${activeCharacter} AND (p.scanned_at >= ?1 OR p.recipes_scanned_at >= ?1 OR p.removed_at >= ?2)
    ORDER BY MAX(p.scanned_at, p.recipes_scanned_at, p.removed_at) DESC, character, p.profession, p.character_id LIMIT ?3
  `).bind(fresh, cutoff, STATE_ROW_CAP + 1).all<CraftHeader>();

    return [1, headers.length > STATE_ROW_CAP, headers.slice(0, STATE_ROW_CAP).map(header => {
      const rankFresh = header.scanned_at >= fresh;
      const bookFresh = header.recipes_scanned_at >= fresh;

      return [
        header.character_id, header.character, header.profession, rankFresh ? header.skill ?? 0 : 0, rankFresh ? header.max_skill ?? 0 : 0,
        rankFresh ? header.scanned_at : 0, rankFresh ? header.hash ?? "" : "",
        bookFresh ? header.recipes_scanned_at : 0, bookFresh ? header.recipes_hash ?? "" : "",
        header.removed_at >= cutoff ? header.removed_at : 0,
      ];
    })];
  });
}

function buildCraftState(db: D1Database, [v, overflow, headers]: CraftHeaders, replyRoom: number): Effect.Effect<AssembledCraftState | undefined, D1Failed> {
  return tryD1("craft.assembleState", async () => {
    const maxJsonBytes = Math.min(MAX_CRAFT_JSON_BYTES, replyRoom) - CRAFT_FIELD_JSON_BYTES;
    const dictionary: RecipeTuple[] = [];
    const rows: CraftStateRow[] = [];
    const state = { v, complete: !overflow, dictionary, rows } satisfies AddonCraftState;
    let jsonBytes = utf8Size(JSON.stringify({ ...state, complete: false }));
    let luaBytes = EMPTY_LUA_BYTES;
    let missingBook = false;

    if (jsonBytes > maxJsonBytes) return undefined;
    const selected: { row: CraftStateRow; characterId: number }[] = [];

    for (const [characterId, ...header] of headers) {
      const row: CraftStateRow = [...header, "-"];
      const extraJson = utf8Size(JSON.stringify(row)) + (rows.length === 0 ? 0 : 1);
      const extraLua = luaTupleBytes(row) + (rows.length === 0 ? 5 : 0);

      if (jsonBytes + extraJson > maxJsonBytes || luaBytes + extraLua > MAX_CRAFT_LUA_BYTES) {
        state.complete = false;
        break;
      }

      jsonBytes += extraJson;
      luaBytes += extraLua;
      rows.push(row);

      if (row[6] > 0) selected.push({ row, characterId });
    }

    selected.sort((left, right) => right.row[6] - left.row[6]
      || compareBytes(encoder.encode(left.row[0]), encoder.encode(right.row[0]))
      || compareBytes(encoder.encode(left.row[1]), encoder.encode(right.row[1]))
      || left.characterId - right.characterId);
    const refsByTuple = new Map<string, string>();

    for (let start = 0; start < selected.length; start += BOOKS_PER_READ) {
      const page = selected.slice(start, start + BOOKS_PER_READ);
      const keys = page.map(({ characterId, row }) => [characterId, row[1], row[6], row[7]]);

      const { results } = await db.prepare(`
      SELECT k.key AS position, ${recipeColumns}
      FROM json_each(?) k JOIN addon_character_crafts p
        ON (p.character_id, p.profession, p.recipes_scanned_at, p.recipes_hash)
          = (k.value ->> '$[0]', k.value ->> '$[1]', k.value ->> '$[2]', k.value ->> '$[3]')
      ${craftOwner} LEFT JOIN addon_learned_recipes r USING (character_id, profession) WHERE ${activeCharacter}
      ORDER BY k.key, r.recipe_key
    `).bind(JSON.stringify(keys)).all<BookRecipe>();

      const byPosition = new Map<number, BookRecipe[]>();

      for (const recipe of results) {
        const book = byPosition.get(recipe.position);

        if (book === undefined) byPosition.set(recipe.position, [recipe]);
        else book.push(recipe);
      }

      for (const [position, { row }] of page.entries()) {
        const book = byPosition.get(position);

        if (book === undefined) {
          state.complete = false;
          missingBook = true;
          continue;
        }

        const newEntries = new Map<string, { tuple: RecipeTuple; ref: string }>();
        const refs: string[] = [];
        let bookJson = 0;
        let bookLua = 0;

        for (const recipe of book) {
          if (recipe.recipe_name === null) continue;
          const tuple: RecipeTuple = [recipe.recipe_name, recipe.item_name ?? "", recipe.item_id ?? 0, recipe.recipe_id ?? 0, recipe.category ?? ""];
          const key = JSON.stringify(tuple);
          const ref = refsByTuple.get(key) ?? newEntries.get(key)?.ref;

          if (ref !== undefined) {
            refs.push(ref);
            continue;
          }

          const index = dictionary.length + newEntries.size;
          const newRef = (index + 1).toString(36);

          newEntries.set(key, { tuple, ref: newRef });
          refs.push(newRef);
          bookJson += utf8Size(key) + (index === 0 ? 0 : 1);
          bookLua += luaTupleBytes(tuple) + (index === 0 ? 5 : 0);
        }

        const references = refs.join(",");
        const extraJson = bookJson + references.length - 1;
        const extraLua = bookLua + references.length - 1;

        if (jsonBytes + extraJson > maxJsonBytes || luaBytes + extraLua > MAX_CRAFT_LUA_BYTES) {
          state.complete = false;
          continue;
        }

        row[9] = references;
        jsonBytes += extraJson;
        luaBytes += extraLua;

        for (const [key, { tuple, ref }] of newEntries) {
          dictionary.push(tuple);
          refsByTuple.set(key, ref);
        }
      }
    }

    return { state, missingBook };
  });
}

function saveRecipeReagents(db: D1Database, key: MemberUpdateKey, operations: readonly CraftOperation[]): Effect.Effect<boolean, D1Failed> {
  return Effect.gen(function* () {
    const statements = yield* tryD1("craft.saveRecipeReagents", async () =>
      operations.flatMap(operation => operation.op !== "book" ? [] : operation.recipes.flatMap(recipe =>
        recipe.recipe_id === undefined || recipe.reagents === undefined ? [] : [db.prepare(`INSERT INTO addon_recipe_reagents (recipe_id, profession, recipe_name, item_name, reagents, observed_at, member_id)
      SELECT ?3, ?4, ?5, ?6, ?7, ?8, ?2 WHERE ${liveMemberKey}
      ON CONFLICT (recipe_id) DO UPDATE SET profession = excluded.profession, recipe_name = excluded.recipe_name, item_name = excluded.item_name,
        reagents = excluded.reagents, observed_at = excluded.observed_at, member_id = excluded.member_id
      WHERE excluded.observed_at >= addon_recipe_reagents.observed_at`)
          .bind(key.keyHash, key.memberId, recipe.recipe_id, operation.profession, recipe.recipe_name, recipe.item_name ?? null, JSON.stringify(recipe.reagents), operation.scanned_at)])),
    );

    if (statements.length === 0) return true;

    return yield* runMemberWrites(db, key, statements, "craft.saveRecipeReagents");
  });
}

export class CraftStore extends Context.Service<CraftStore, {
  readonly readRecipeReagents: (name: string) => Effect.Effect<ScannedRecipeReagents | null, D1Failed>;
  readonly listRecipeReagents: (profession: string | null) => Effect.Effect<readonly ListedRecipeReagents[], D1Failed>;
  readonly characters: () => Effect.Effect<CraftCharacterResolver, D1Failed>;
  readonly state: (now: number, replyRoom: number) => Effect.Effect<AddonCraftState | undefined, D1Failed>;
  readonly readHeaders: (now: number) => Effect.Effect<CraftHeaders, D1Failed>;
  readonly assembleState: (headers: CraftHeaders) => Effect.Effect<AssembledCraftState | undefined, D1Failed>;
  readonly applyMemberCrafts: (key: MemberUpdateKey, operations: readonly AddonJson[], now: string, nowSeconds: number) => Effect.Effect<readonly MemberCraftResult[] | null, D1Failed>;
  readonly searchGuildCrafts: (search: GuildCraftSearch) => Effect.Effect<GuildCraftSearchResult, D1Failed>;
}>()("tiger/bot/CraftStore") {
  static layer(db: D1Database): Layer.Layer<CraftStore, never, RosterNameStore> {
    return Layer.effect(CraftStore, Effect.gen(function* () {
      const rosterNames = yield* RosterNameStore;

      return CraftStore.of({
        readRecipeReagents: name => tryD1("craft.readRecipeReagents", async () => {
          const row = await db.prepare(`SELECT recipe_id, profession, recipe_name, item_name, reagents, observed_at FROM (
      SELECT recipe_id, profession, recipe_name, item_name, reagents, observed_at, 0 AS match_rank
      FROM addon_recipe_reagents WHERE recipe_name = ?1 COLLATE NOCASE
      UNION ALL
      SELECT recipe_id, profession, recipe_name, item_name, reagents, observed_at, 1 AS match_rank
      FROM addon_recipe_reagents WHERE item_name = ?1 COLLATE NOCASE
    ) ORDER BY match_rank ASC, observed_at DESC LIMIT 1`)
            .bind(name.trim()).first<{ readonly recipe_id: number; readonly profession: string; readonly recipe_name: string; readonly item_name: string | null; readonly reagents: string; readonly observed_at: number }>();

          if (row === null) return null;
          const reagents = decodeReagents(JSON.parse(row.reagents));

          return Option.isSome(reagents) ? { recipeId: row.recipe_id, profession: row.profession, recipeName: row.recipe_name, itemName: row.item_name, observedAt: row.observed_at, reagents: reagents.value } : null;
        }),

        listRecipeReagents: profession => tryD1("craft.listRecipeReagents", async () => {
          const rows = await db.prepare(`SELECT recipe_id, profession, recipe_name, reagents FROM addon_recipe_reagents
    WHERE item_name IS NOT NULL AND (?1 IS NULL OR profession = ?1)`)
            .bind(profession).all<{ readonly recipe_id: number; readonly profession: string; readonly recipe_name: string; readonly reagents: string }>();

          return rows.results.flatMap(row => {
            const reagents = decodeReagents(JSON.parse(row.reagents));

            return Option.isSome(reagents) ? [{ recipeId: row.recipe_id, profession: row.profession, recipeName: row.recipe_name, reagents: reagents.value }] : [];
          });
        }),

        characters: () => Effect.map(readCraftRoster(db, "craft.characters"), roster => roster.resolve),

        state: (now, replyRoom) => queryCraftHeaders(db, now).pipe(
          Effect.flatMap(headers => headers[2].length === 0
            ? Effect.succeed(undefined)
            : Effect.map(buildCraftState(db, headers, replyRoom), assembled => assembled?.state)),
        ),

        readHeaders: now => queryCraftHeaders(db, now),

        assembleState: headers => buildCraftState(db, headers, MAX_CRAFT_JSON_BYTES),

        applyMemberCrafts: (key, operations, now, nowSeconds) => Effect.gen(function* () {
          const results: MemberCraftResult[] = [];

          const valid = operations.flatMap((raw, index) => {
            const parsed = parseCraftOperation(raw, nowSeconds);

            if (parsed.ok) return [{ index, operation: parsed.event }];
            results.push({ index, status: "rejected", reason: parsed.reason });

            return [];
          });

          if (valid.length === 0) return results;

          const originalIds = new Map<number, number>();
          const rosterIsStable = `(${activeRoster}) = ?3`;

          for (let attempt = 0; attempt < 2; attempt++) {
            const roster = yield* readCraftRoster(db, "craft.applyMemberCrafts");
            const guard = [key.keyHash, key.memberId, roster.snapshot];
            const rejected: MemberCraftResult[] = [];
            const owned: typeof valid = [];

            const statements = yield* tryD1("craft.applyMemberCrafts", async () => {
              const built: D1PreparedStatement[] = [
                db.prepare(`SELECT ${liveMemberKey} AS live, ${rosterIsStable} AS stable`).bind(...guard),
              ];

              for (const { index, operation } of valid) {
                const character = roster.resolve(operation.character);
                const originalId = originalIds.get(index);

                if (character === null || (originalId !== undefined && originalId !== character.id)) {
                  rejected.push({ index, status: "rejected", reason: "unregistered" });
                  continue;
                }

                originalIds.set(index, character.id);

                if (character.memberId !== key.memberId) {
                  rejected.push({ index, status: "rejected", reason: "not_owned" });
                  continue;
                }

                const payload = JSON.stringify(craftProjection(operation, character));

                owned.push({ index, operation });
                built.push(
                  db.prepare(`${memberObservation} SELECT status FROM decision`).bind(null, null, null, payload),
                  db.prepare(`${memberObservation}
          INSERT INTO addon_craft_projection (payload, received_at)
          SELECT d.payload, ?5 FROM decision d WHERE d.status = 'applied' AND ${liveMemberKey} AND ${rosterIsStable}
            AND EXISTS (SELECT 1 FROM characters c JOIN members m ON m.id = c.member_id
              WHERE c.id = d.character_id AND c.member_id = ?2 AND ${activeCharacter}
                AND (${characterName}) = d.payload ->> '$.character')`).bind(...guard, payload, now),
                );
              }

              return built;
            });

            const batch = yield* runMemberBatch(db, statements, "craft.applyMemberCrafts");
            const checked = yield* tryD1("craft.applyMemberCrafts", async () => decodeGuard(batch[0]?.results?.[0]));

            if (checked.live === 0) return null;

            if (checked.stable === 0) continue;

            const accepted: CraftOperation[] = [];

            const statuses = yield* tryD1("craft.applyMemberCrafts", async () =>
              owned.map((_, position) => decodeStatus(batch[1 + position * 2]?.results?.[0]).status),
            );

            for (const [position, { index, operation }] of owned.entries()) {
              const status = statuses[position];

              if (status === undefined) continue;

              results.push(status === "observation_conflict"
                ? { index, status: "rejected", reason: status }
                : { index, status });

              if (status !== "observation_conflict") accepted.push(operation);
            }

            if (!(yield* saveRecipeReagents(db, key, accepted))) return null;

            const foreign = new Set(rejected.flatMap(result => result.status === "rejected" && result.reason === "not_owned" ? [result.index] : []));

            if (!(yield* rosterNames.observeMemberRosterNames(key, valid.flatMap(({ index, operation }) => foreign.has(index) ? [] : [{ name: operation.character }]), now))) return null;

            return [...results, ...rejected].sort((left, right) => left.index - right.index);
          }

          return yield* failStore("craft.applyMemberCrafts", "Craft roster changed during member sync");
        }),

        searchGuildCrafts: search => Effect.gen(function* () {
          const invalid = validateGuildCraftSearch(search);

          if (invalid !== null) return yield* failStore("craft.searchGuildCrafts", invalid);

          const query = search.query.trim();
          const character = search.character?.trim() ?? null;
          const { limit } = search;
          const escaped = likeLiteral(query);
          const idQuery = /^(item|recipe):(\d+)$/iu.exec(query);
          const id = idQuery === null ? null : Number(idQuery[2]);
          const idColumn = idQuery?.[1]?.toLowerCase() === "item" ? "item_id" : "recipe_id";
          const recipeScore = `MAX(${matchRank("r.recipe_name")}, ${matchRank("r.item_name")})`;

          const summaryScore = `MAX(${[matchRank("b.character"), matchRank("b.first_name"), matchRank("b.profession"),
            matchRank("json_extract(?9, '$.' || b.profession)"), "CASE WHEN b.profession = ?12 THEN 3 ELSE 0 END"].join(", ")})`;

          const summaries = id === null ? `UNION ALL SELECT b.*, NULL, NULL, NULL, NULL, NULL,
    CASE WHEN b.rank_at > 0 THEN b.rank_at ELSE b.recipes_scanned_at END, '', ${summaryScore} FROM caller CROSS JOIN base b` : "";

          const idFilter = id === null ? "" : `AND r.${idColumn} = ?10`;

          const args = [query, escaped + "%", "%" + escaped + "%", search.now - CRAFT_SCAN_LIFETIME_SECONDS, search.requester,
            search.profession ?? null, character, search.now - 7 * DAY, labels, id, limit + 1];

          if (id === null) args.push(craftProfessionCode(query));

          const result = yield* tryD1("craft.searchGuildCrafts", () => db.prepare(`
    WITH caller AS (
      SELECT 1 AS ok FROM members WHERE id = ?5 AND left_at IS NULL
    ), base AS (
      SELECT p.character_id, ${characterName} AS character, c.first_name, p.profession,
        (SELECT cm.first_name || ' ' || cm.last_name FROM characters cm WHERE cm.member_id = m.id
          AND cm.is_main = 1 AND cm.archived_at IS NULL) AS main,
        CASE WHEN p.scanned_at >= ?4 THEN p.skill END AS skill,
        CASE WHEN p.scanned_at >= ?4 THEN p.max_skill END AS max_skill,
        CASE WHEN p.scanned_at >= ?4 THEN p.scanned_at ELSE 0 END AS rank_at,
        p.recipes_scanned_at
      FROM addon_character_crafts p ${craftOwner}
      WHERE ${activeCharacter} AND (p.scanned_at >= ?4 OR p.recipes_scanned_at >= ?4)
        AND (?6 IS NULL OR p.profession = ?6)
        AND (?7 IS NULL OR (${characterName}) = ?7 COLLATE NOCASE OR c.first_name = ?7 COLLATE NOCASE)
    ), matches AS (
      SELECT b.*, ${recipeColumns}, b.recipes_scanned_at AS scanned_at, r.recipe_key, ${id === null ? recipeScore : "3"} AS score
      FROM caller CROSS JOIN addon_learned_recipes r JOIN base b USING (character_id, profession)
      WHERE b.recipes_scanned_at >= ?4 ${idFilter}
      ${summaries}
    ), ranked AS (
      SELECT character, main, profession, skill, max_skill, recipe_name, item_name, item_id, recipe_id, category,
        scanned_at, scanned_at < ?8 AS stale, score, recipe_key, character_id
      FROM matches WHERE score > 0
      ORDER BY score DESC, scanned_at DESC, character COLLATE NOCASE, profession, recipe_key, character_id LIMIT ?11
    )
    SELECT 1 AS authorized, r.character, r.main, r.profession, r.skill, r.max_skill,
      r.recipe_name, r.item_name, r.item_id, r.recipe_id, r.category, r.scanned_at, r.stale
    FROM caller
    LEFT JOIN ranked r ON 1 = 1
    ORDER BY r.score DESC, r.scanned_at DESC, r.character COLLATE NOCASE, r.profession, r.recipe_key, r.character_id
  `).bind(...args).all<typeof guardedCraftRowSchema.Encoded>());

          if (result.results.length === 0) return { status: "denied" };

          if (result.results.length > limit + 1) {
            return yield* failStore("craft.searchGuildCrafts", "Guild craft search returned more rows than requested");
          }

          const matches: GuildCraftMatch[] = [];

          for (const raw of result.results) {
            const parsed = decodeGuardedCraftRow(raw);

            if (Option.isNone(parsed)) {
              return yield* failStore("craft.searchGuildCrafts", "Guild craft search returned an unverified row");
            }

            const row = parsed.value;

            if (row.character === null) {
              if (
                result.results.length !== 1
                || row.main !== null
                || row.profession !== null
                || row.skill !== null
                || row.max_skill !== null
                || row.recipe_name !== null
                || row.item_name !== null
                || row.item_id !== null
                || row.recipe_id !== null
                || row.category !== null
                || row.scanned_at !== null
                || row.stale !== null
              ) {
                return yield* failStore("craft.searchGuildCrafts", "Guild craft search returned an incomplete sentinel row");
              }

              return { status: "ok", matches: [], hasMore: false };
            }

            if (
              row.profession === null
              || row.scanned_at === null
              || row.stale === null
              || (row.skill === null) !== (row.max_skill === null)
              || (row.skill !== null && row.max_skill !== null && row.skill > row.max_skill)
              || (row.recipe_name === null && (row.item_name !== null || row.item_id !== null || row.recipe_id !== null || row.category !== null))
            ) {
              return yield* failStore("craft.searchGuildCrafts", "Guild craft search returned an incomplete match row");
            }

            matches.push({
              character: row.character,
              main: row.main,
              profession: row.profession,
              skill: row.skill,
              max_skill: row.max_skill,
              recipe_name: row.recipe_name,
              item_name: row.item_name,
              item_id: row.item_id,
              recipe_id: row.recipe_id,
              category: row.category,
              scanned_at: row.scanned_at,
              stale: row.stale === 1,
            });
          }

          return {
            status: "ok",
            matches: matches.slice(0, limit),
            hasMore: matches.length > limit,
          };
        }),
      });
    }));
  }
}
