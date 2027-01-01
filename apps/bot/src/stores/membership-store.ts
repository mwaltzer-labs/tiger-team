import { CHARACTER_CLASSES } from "@tiger/core/character-classes";
import type { CrewSlug } from "@tiger/core/crews";
import type { D1Database, D1PreparedStatement, D1Value } from "@tiger/core/d1-types";
import { KNOWN_DUTIES, type KnownDuty } from "@tiger/core/duties";
import { plainName } from "@tiger/core/name-fold";
import { isoDateString } from "@tiger/core/schema";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { storedStrings } from "./stored-strings.ts";
import { batchRequiredError, requireD1Batch, storeFail, tryD1, type D1Failed } from "./d1.ts";
import type { Actor } from "./jobs-store.ts";
import { SETTABLE_RANKS, type SettableRank, OFFICER_SETTABLE_RANKS } from "./rank-policy.ts";

export class MembershipStoreError extends Data.TaggedError("MembershipStoreError")<{
  readonly operation: string;
  readonly reason: string;
}> {
  override get message(): string {
    return this.reason;
  }
}

const failStore = storeFail(input => new MembershipStoreError(input));

const batchRequired = batchRequiredError(input => new MembershipStoreError(input), "Rank and character changes need a D1 batch");

interface StoredRankTarget {
  readonly display_name: string;
  readonly rank: string;
  readonly founding: number;
  readonly duties: string;
}

export interface RankTarget {
  readonly displayName: string;
  readonly rank: string;
  readonly founding: boolean;
  readonly duties: readonly string[];
}

const decodeIsoDate = Schema.decodeUnknownOption(isoDateString);

export const MAX_GUILD_TIME_OFF_NOTICES = 100;

export interface GuildTimeOffRow {
  readonly memberId: string;
  readonly displayName: string;
  readonly character: string | null;
  readonly fromDate: string;
  readonly toDate: string;
  readonly reasonClass: string | null;
}

export interface GuildTimeOffQuery {
  readonly fromDate: string;
  readonly toDate: string;
  readonly limit?: number | undefined;
}

export type GuildTimeOffReadResult =
  | { readonly status: "ok"; readonly notices: readonly GuildTimeOffRow[]; readonly truncated: boolean }
  | { readonly status: "denied" };

interface GuardedGuildTimeOffRow {
  readonly authorized: number;
  readonly notice_id: number | null;
  readonly member_id: string | null;
  readonly display_name: string | null;
  readonly character: string | null;
  readonly from_date: string | null;
  readonly to_date: string | null;
  readonly reason_class: string | null;
}

export function servingOfficerSql(alias?: string): string {
  const prefix = alias === undefined ? "" : `${alias}.`;

  return `${prefix}rank IN ('gm', 'officer') AND ${prefix}left_at IS NULL`;
}

export function validateGuildTimeOffQuery(actor: Actor, input: GuildTimeOffQuery): string | null {
  if (actor.member_id.trim().length === 0) return "actor must be identified";

  if (Option.isNone(decodeIsoDate(input.fromDate)) || Option.isNone(decodeIsoDate(input.toDate))) {
    return "fromDate and toDate must be YYYY-MM-DD";
  }

  if (input.toDate < input.fromDate) return "toDate must not be before fromDate";
  const limit = input.limit ?? MAX_GUILD_TIME_OFF_NOTICES;

  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_GUILD_TIME_OFF_NOTICES) {
    return `limit must be an integer between 1 and ${MAX_GUILD_TIME_OFF_NOTICES}`;
  }

  return null;
}

export function isKnownDuty(value: string): value is KnownDuty {
  return KNOWN_DUTIES.some(duty => duty === value);
}

export interface SetRankInput {
  readonly memberId: string;
  readonly displayName: string;
  readonly rank: SettableRank;
  readonly duties?: readonly string[] | undefined;
  readonly now: string;
  readonly founding?: boolean | undefined;
  readonly characterName?: string | undefined;
  readonly className?: string | undefined;
  readonly raidRole?: string | undefined;
}

export type SetRankOutcome =
  | { readonly duties: readonly string[] }
  | "not_gm"
  | "gm_only"
  | "self"
  | "unknown_rank"
  | "unknown_duty"
  | "missing_character"
  | "invalid_character";

export interface SetCrewInput {
  readonly memberId: string;
  readonly crew: CrewSlug | null;
  readonly now: string;
}

export type SetCrewOutcome = "set" | "not_officer" | "unknown_member";

const characterSchema = Schema.Struct({
  firstName: Schema.String.check(Schema.isPattern(/^\p{L}{2,12}$/u)),
  lastName: Schema.String.check(Schema.isPattern(/^\p{L}{2,12}$/u)),
  className: Schema.Literals(CHARACTER_CLASSES),
  raidRole: Schema.Literals(["tank", "healer", "melee", "ranged"]),
});

const decodeCharacter = Schema.decodeUnknownOption(characterSchema);

function isSettableRank(value: string): value is SettableRank {
  return SETTABLE_RANKS.some(rank => rank === value);
}

export type SetRankPrecheck =
  | { readonly kind: "ok" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "outcome"; readonly outcome: "unknown_rank" | "unknown_duty" | "self" };

export function precheckSetRank(actor: Actor, input: SetRankInput): SetRankPrecheck {
  if (actor.member_id.length === 0 || input.memberId.length === 0) {
    return { kind: "error", message: "actor and member must be identified" };
  }

  if (!isSettableRank(input.rank)) return { kind: "outcome", outcome: "unknown_rank" };

  if (input.duties !== undefined) {
    for (const duty of input.duties) {
      if (!isKnownDuty(duty)) return { kind: "outcome", outcome: "unknown_duty" };
    }
  }

  if (actor.member_id === input.memberId) return { kind: "outcome", outcome: "self" };

  return { kind: "ok" };
}

export class MembershipStore extends Context.Service<MembershipStore, {
  readonly readRankTarget: (memberId: string) => Effect.Effect<RankTarget | null, D1Failed>;
  readonly readMemberDisplayName: (memberId: string) => Effect.Effect<string | null, D1Failed>;
  readonly readMemberFounding: (memberId: string) => Effect.Effect<boolean, D1Failed>;
  readonly isActiveMember: (memberId: string) => Effect.Effect<boolean, D1Failed>;
  readonly isServingOfficer: (memberId: string) => Effect.Effect<boolean, D1Failed>;
  readonly readGuildTimeOff: (actor: Actor, input: GuildTimeOffQuery) => Effect.Effect<GuildTimeOffReadResult, D1Failed>;
  readonly setRank: (actor: Actor, input: SetRankInput) => Effect.Effect<SetRankOutcome, D1Failed>;
  readonly setCrew: (actor: Actor, input: SetCrewInput) => Effect.Effect<SetCrewOutcome, D1Failed>;
}>()("tiger/bot/MembershipStore") {
  static layer(db: D1Database): Layer.Layer<MembershipStore> {
    const checkServingOfficer = (memberId: string): Effect.Effect<boolean, D1Failed> =>
      tryD1("membership.isServingOfficer", async () => {
        const row = await db.prepare(`SELECT 1 AS ok FROM members WHERE id = ? AND ${servingOfficerSql()}`)
          .bind(memberId).first<{ readonly ok: number }>();

        return row !== null;
      });

    return Layer.succeed(MembershipStore, MembershipStore.of({
      readRankTarget: memberId => tryD1("membership.readRankTarget", async () => {
        const row = await db.prepare("SELECT display_name, rank, founding, duties FROM members WHERE id = ? AND left_at IS NULL")
          .bind(memberId).first<StoredRankTarget>();

        return row === null ? null : { displayName: row.display_name, rank: row.rank, founding: row.founding === 1, duties: storedStrings(row.duties) };
      }),

      readMemberDisplayName: memberId => tryD1("membership.readMemberDisplayName", async () =>
        (await db.prepare("SELECT display_name FROM members WHERE id = ?").bind(memberId).first<{ readonly display_name: string }>())?.display_name ?? null),

      readMemberFounding: memberId => tryD1("membership.readMemberFounding", async () =>
        (await db.prepare("SELECT founding FROM members WHERE id = ?").bind(memberId).first<{ readonly founding: number }>())?.founding === 1),

      isActiveMember: memberId => tryD1("membership.isActiveMember", async () =>
        await db.prepare("SELECT 1 AS ok FROM members WHERE id = ? AND left_at IS NULL").bind(memberId).first() !== null),

      isServingOfficer: checkServingOfficer,

      readGuildTimeOff: (actor, input) => Effect.gen(function* () {
        const invalid = validateGuildTimeOffQuery(actor, input);

        if (invalid !== null) return yield* failStore("membership.readGuildTimeOff", invalid);
        const limit = input.limit ?? MAX_GUILD_TIME_OFF_NOTICES;

        const rows = yield* tryD1("membership.readGuildTimeOff", () => db.prepare(`
    SELECT
      1 AS authorized,
      row.notice_id,
      row.member_id,
      row.display_name,
      row.character,
      row.from_date,
      row.to_date,
      row.reason_class
    FROM (
      SELECT 1 AS ok
      FROM members
      WHERE id = ? AND ${servingOfficerSql()}
    ) AS caller
    LEFT JOIN (
      SELECT
        a.id AS notice_id,
        a.member_id,
        m.display_name,
        c.first_name || ' ' || c.last_name AS character,
        a.from_date,
        a.to_date,
        a.reason_class
      FROM absences AS a
      JOIN members AS m ON m.id = a.member_id
      LEFT JOIN characters AS c ON c.member_id = m.id AND c.is_main = 1 AND c.archived_at IS NULL
      WHERE m.left_at IS NULL
        AND a.to_date >= ?
        AND a.from_date <= ?
        AND EXISTS (SELECT 1 FROM members AS viewer WHERE viewer.id = ? AND ${servingOfficerSql("viewer")})
      ORDER BY a.from_date, m.display_name, a.id
      LIMIT ?
    ) AS row ON 1 = 1
    ORDER BY row.from_date, row.display_name, row.notice_id
  `).bind(actor.member_id, input.fromDate, input.toDate, actor.member_id, limit + 1).all<GuardedGuildTimeOffRow>());

        if (rows.results.length === 0) return { status: "denied" as const };

        const notices: GuildTimeOffRow[] = [];

        for (const row of rows.results) {
          if (row.authorized !== 1) return yield* failStore("membership.readGuildTimeOff", "Guild time-off read returned an unverified row");

          if (row.notice_id === null) {
            if (rows.results.length !== 1) {
              return yield* failStore("membership.readGuildTimeOff", "Guild time-off read returned an incomplete sentinel row");
            }

            return { status: "ok" as const, notices: [], truncated: false };
          }

          if (row.member_id === null || row.display_name === null || row.from_date === null || row.to_date === null) {
            return yield* failStore("membership.readGuildTimeOff", "Guild time-off read returned an incomplete notice row");
          }

          notices.push({
            memberId: row.member_id,
            displayName: row.display_name,
            character: row.character,
            fromDate: row.from_date,
            toDate: row.to_date,
            reasonClass: row.reason_class,
          });
        }

        const truncated = notices.length > limit;

        return {
          status: "ok" as const,
          notices: truncated ? notices.slice(0, limit) : notices,
          truncated,
        };
      }),

      setRank: (actor, input) => Effect.gen(function* () {
        const check = precheckSetRank(actor, input);

        if (check.kind === "error") return yield* failStore("membership.setRank", check.message);

        if (check.kind === "outcome") return check.outcome;

        const caller = yield* tryD1("membership.setRank", () => db
          .prepare("SELECT rank FROM members WHERE id = ? AND rank IN ('gm', 'officer') AND left_at IS NULL")
          .bind(actor.member_id)
          .first<{ readonly rank: string }>());

        if (caller === null) return "not_gm" as const;

        if (caller.rank === "officer") {
          const current = yield* tryD1("membership.setRank", () => db
            .prepare("SELECT rank, duties FROM members WHERE id = ?")
            .bind(input.memberId)
            .first<{ readonly rank: string; readonly duties: string }>());

          if (!OFFICER_SETTABLE_RANKS.includes(input.rank) || current?.rank === "gm" || current?.rank === "officer" || input.duties !== undefined) {
            return "gm_only" as const;
          }
        }

        const hasDuties = input.duties !== undefined;
        const suppliedDuties: readonly string[] = input.duties ?? [];

        const main = yield* tryD1("membership.setRank", () => db.prepare(`
        SELECT id, first_name, last_name, class, role FROM characters
        WHERE member_id = ? AND is_main = 1 AND archived_at IS NULL
      `).bind(input.memberId).first<{ readonly id: number; readonly first_name: string; readonly last_name: string; readonly class: string; readonly role: string }>());

        const hasCharacterInput = input.characterName !== undefined || input.className !== undefined || input.raidRole !== undefined;
        const allowsNoCharacter = input.rank === "member" && main === null && !hasCharacterInput;
        const parts = input.characterName === undefined ? undefined : plainName(input.characterName).split(/\s+/u);
        const firstName = parts?.[0] ?? main?.first_name;
        const lastName = parts?.[1] ?? main?.last_name;
        const className = input.className?.trim().toLowerCase() ?? main?.class.trim().toLowerCase();
        const raidRole = input.raidRole ?? main?.role;

        let chosen: {
          readonly firstName: string;
          readonly lastName: string;
          readonly className: string;
          readonly raidRole: "tank" | "healer" | "melee" | "ranged";
        } | null = null;

        if (!allowsNoCharacter) {
          if (!firstName || !lastName || !className || !raidRole) return "missing_character" as const;

          if (parts !== undefined && parts.length !== 2) return "invalid_character" as const;
          const character = decodeCharacter({ firstName, lastName, className, raidRole });

          if (Option.isNone(character)) return "invalid_character" as const;
          chosen = character.value;
        }

        const fullRoleChoice = input.className !== undefined && input.raidRole !== undefined;

        if (
          !fullRoleChoice
          && (input.className !== undefined || input.raidRole !== undefined)
          && (yield* tryD1("membership.setRank", () => db.prepare("SELECT 1 FROM member_discord_role_overrides WHERE member_id = ? LIMIT 1").bind(input.memberId).first())) !== null
        ) {
          return "missing_character" as const;
        }

        const executeBatch = yield* requireD1Batch(db, "membership.setRank", batchRequired);
        const writesCharacter = chosen !== null && (main === null || hasCharacterInput);

        const sameMain = !writesCharacter
          ? { sql: "1", values: [] }
          : main === null
            ? { sql: "NOT EXISTS (SELECT 1 FROM characters WHERE member_id = ? AND is_main = 1 AND archived_at IS NULL)", values: [input.memberId] }
            : { sql: "EXISTS (SELECT 1 FROM characters WHERE id = ? AND member_id = ? AND is_main = 1 AND archived_at IS NULL)", values: [main.id, input.memberId] };

        const written = yield* tryD1("membership.setRank", async () => {
          const memberWrite = db.prepare(`
          INSERT INTO members (id, display_name, rank, duties, rank_set_by, rank_set_at, joined_at, founding)
          SELECT ?, ?, ?, ?, ?, ?, ?, COALESCE(?, 0) WHERE ${sameMain.sql}
          ON CONFLICT(id) DO UPDATE SET
            display_name = excluded.display_name,
            rank = excluded.rank,
            founding = COALESCE(?, members.founding),
            duties = CASE WHEN ? THEN excluded.duties ELSE members.duties END,
            rank_set_by = excluded.rank_set_by,
            rank_set_at = excluded.rank_set_at,
            left_at = NULL
        `)
            .bind(
              input.memberId,
              input.displayName,
              input.rank,
              JSON.stringify([...suppliedDuties]),
              actor.member_id,
              input.now,
              input.now,
              input.founding === undefined ? null : Number(input.founding),
              ...sameMain.values,
              input.founding === undefined ? null : Number(input.founding),
              hasDuties ? 1 : 0,
            );

          const characterWrites: D1PreparedStatement[] = main === null && chosen !== null
            ? [db.prepare(`
            INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main, qm_changed_by, qm_changed_at)
            SELECT ?, ?, ?, ?, '', ?, 1, ?, ? WHERE changes() = 1
            ON CONFLICT(member_id, first_name, last_name) DO UPDATE SET
              class = excluded.class, spec = '', role = excluded.role, is_main = 1, archived_at = NULL,
              qm_changed_by = excluded.qm_changed_by, qm_changed_at = excluded.qm_changed_at, qm_change_seq = characters.qm_change_seq + 1
          `).bind(input.memberId, chosen.firstName, chosen.lastName, chosen.className, chosen.raidRole, actor.member_id, input.now)] : [];

          if (main !== null && chosen !== null) {
            const fields: string[] = [];
            const values: D1Value[] = [];

            if (input.characterName !== undefined) {
              fields.push("first_name = ?", "last_name = ?");
              values.push(chosen.firstName, chosen.lastName);
            }

            if (input.className !== undefined || input.raidRole !== undefined) {
              const requestedClass = input.className === undefined ? null : chosen.className;
              const requestedRole = input.raidRole === undefined ? null : chosen.raidRole;
              fields.push("spec = CASE WHEN (? IS NOT NULL AND lower(trim(class)) <> ?) OR (? IS NOT NULL AND role <> ?) THEN '' ELSE spec END");
              values.push(requestedClass, requestedClass, requestedRole, requestedRole);
            }

            if (input.className !== undefined) {
              fields.push("class = ?");
              values.push(chosen.className);
            }

            if (input.raidRole !== undefined) {
              fields.push("role = ?");
              values.push(chosen.raidRole);
            }

            if (fields.length > 0) {
              characterWrites.push(db.prepare(`UPDATE characters SET ${fields.join(", ")}, qm_changed_by = ?, qm_changed_at = ?, qm_change_seq = characters.qm_change_seq + 1
          WHERE id = ? AND member_id = ? AND archived_at IS NULL AND changes() = 1`).bind(...values, actor.member_id, input.now, main.id, input.memberId));
            }
          }

          const retireOverrides = fullRoleChoice
            ? [db.prepare("DELETE FROM member_discord_role_overrides WHERE member_id = ? AND changes() = 1").bind(input.memberId)] : [];

          return executeBatch([memberWrite, ...characterWrites, ...retireOverrides]);
        });

        if ((written[0]?.meta.changes ?? 0) === 0) return yield* failStore("membership.setRank", "The main character changed during this edit. Try again.");

        if (hasDuties) return { duties: suppliedDuties };

        const saved = yield* tryD1("membership.setRank.readDuties", () =>
          db.prepare("SELECT duties FROM members WHERE id = ?").bind(input.memberId).first<{ readonly duties: string }>());

        return { duties: saved === null ? [] : storedStrings(saved.duties) };
      }),

      setCrew: (actor, input) => Effect.gen(function* () {
        if (!(yield* checkServingOfficer(actor.member_id))) return "not_officer" as const;

        const changed = yield* tryD1("membership.setCrew", () =>
          db.prepare("UPDATE members SET crew_set_at = CASE WHEN crew IS ? THEN crew_set_at ELSE ? END, crew = ? WHERE id = ? AND left_at IS NULL")
            .bind(input.crew, input.now, input.crew, input.memberId).run());

        return changed.meta.changes === 1 ? "set" as const : "unknown_member" as const;
      }),
    }));
  }
}
