import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { tryD1, type D1Failed } from "./d1.ts";

export const OPEN_GOALS = 3;

export const GOAL_METRICS = ["cooldown_uses", "casts_per_minute", "uptime", "active_percent", "combat_potions", "overheal_percent", "seconds_low_mana", "parse"] as const;

export const GOAL_STATES = ["open", "met", "missed", "not_measured", "dropped"] as const;

export type GoalMetric = typeof GOAL_METRICS[number];

export type GoalState = typeof GOAL_STATES[number];

type ReviewRole = "damage" | "healer" | "tank";

export interface GoalRow {
  readonly id: string;
  readonly member_id: string;
  readonly character_id: number;
  readonly character: string;
  readonly encounter_id: number;
  readonly boss: string;
  readonly role: ReviewRole;
  readonly metric: GoalMetric;
  readonly metric_name: string | null;
  readonly target: number;
  readonly direction: "at_least" | "at_most";
  readonly value_then: number;
  readonly state: GoalState;
  readonly checked_value: number | null;
}

export interface NewGoal {
  readonly id: string;
  readonly memberId: string;
  readonly characterId: number;
  readonly encounter: number;
  readonly boss: string;
  readonly role: ReviewRole;
  readonly metric: GoalMetric;
  readonly name: string | null;
  readonly target: number;
  readonly direction: "at_least" | "at_most";
  readonly value: number;
  readonly raid: number;
  readonly now: string;
}

export interface Candidate {
  readonly raid_id: number;
  readonly member_id: string;
  readonly starts_at: string;
  readonly instance: string;
}

export interface Checked {
  readonly id: string;
  readonly state: "met" | "missed";
  readonly value: number;
}

export interface PendingNote {
  readonly raid_id: number;
  readonly member_id: string;
  readonly body: string;
}

export interface NoteKey {
  readonly raid: number;
  readonly member: string;
}

const SELECT_GOALS = `SELECT g.id, g.member_id, g.character_id, trim(c.first_name || ' ' || c.last_name) AS character, g.encounter_id, g.boss, g.role, g.metric, g.metric_name,
    g.target, g.direction, g.value_then, g.state, g.checked_value, g.created_at
  FROM member_goals g JOIN characters c ON c.id = g.character_id AND c.member_id = g.member_id`;

const REPLACE_OPEN_SQL = `UPDATE member_goals SET role = ?, target = ?, direction = ?, value_then = ?, source_raid_id = ?, created_at = ?
  WHERE member_id = ? AND character_id = ? AND encounter_id = ? AND metric = ? AND metric_name IS ? AND state = 'open' RETURNING id`;

const INSERT_SQL = `INSERT INTO member_goals (id, member_id, character_id, encounter_id, boss, role, metric, metric_name, target, direction, value_then, source_raid_id, created_at)
  SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13 WHERE (SELECT COUNT(*) FROM member_goals WHERE member_id = ?2 AND state = 'open') < ${OPEN_GOALS} RETURNING id`;

const RAID_HOURS_SQL = `SELECT 1 AS ok FROM raids WHERE status <> 'cancelled' AND julianday(starts_at) <= julianday(?1, '+30 minutes') AND julianday(ends_at) >= julianday(?1) LIMIT 1`;

const CANDIDATE_SQL = `SELECT r.id AS raid_id, g.member_id, r.starts_at, r.instance FROM member_goals g
  JOIN members m ON m.id = g.member_id AND m.left_at IS NULL
  JOIN raids r ON r.status <> 'cancelled' AND julianday(r.starts_at) > julianday(g.created_at)
    AND julianday(r.ends_at) <= julianday(?1, '-3 hours') AND julianday(r.ends_at) >= julianday(?1, '-7 days')
    AND (r.held_until IS NULL OR julianday(r.held_until) <= julianday(?1))
  JOIN raid_wcl_reports w ON w.raid_id = r.id
  WHERE g.state = 'open' AND NOT EXISTS (SELECT 1 FROM member_goal_checks c WHERE c.raid_id = r.id AND c.member_id = g.member_id
    AND (c.state <> 'retry' OR julianday(c.updated_at) > julianday(?1, '-30 minutes')))
  ORDER BY julianday(r.starts_at), g.member_id LIMIT 1`;

const OPEN_BEFORE_SQL = `${SELECT_GOALS} WHERE g.member_id = ? AND g.state = 'open' AND julianday(g.created_at) < julianday(?) ORDER BY g.created_at, g.id`;

const RECORD_SQL = `INSERT INTO member_goal_checks (raid_id, member_id, state, body, updated_at) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(raid_id, member_id) DO UPDATE SET state = excluded.state, body = excluded.body, attempts = 0, updated_at = excluded.updated_at WHERE member_goal_checks.state = 'retry'`;

const RETRY_SQL = `INSERT INTO member_goal_checks (raid_id, member_id, state, attempts, updated_at) VALUES (?1, ?2, 'retry', ?3, ?4)
  ON CONFLICT(raid_id, member_id) DO UPDATE SET attempts = member_goal_checks.attempts + ?3, updated_at = ?4,
    state = CASE WHEN member_goal_checks.attempts + ?3 >= ?5 THEN 'failed' ELSE 'retry' END WHERE member_goal_checks.state = 'retry'`;

const PENDING_SQL = `SELECT raid_id, member_id, body FROM member_goal_checks WHERE state = 'pending'
  AND EXISTS (SELECT 1 FROM members m WHERE m.id = member_goal_checks.member_id AND m.left_at IS NULL)
  AND (attempts = 0 OR julianday(updated_at) <= julianday(?, '-10 minutes')) ORDER BY updated_at, raid_id, member_id LIMIT 1`;

const SEND_FAILED_SQL = `UPDATE member_goal_checks SET attempts = attempts + 1, updated_at = ?, state = CASE WHEN ? OR attempts + 1 >= ? THEN 'failed' ELSE 'pending' END
  WHERE raid_id = ? AND member_id = ? AND state = 'pending'`;


export class MemberGoalStore extends Context.Service<MemberGoalStore, {
  readonly coachingGoals: (member: string, now: string) => Effect.Effect<readonly (GoalRow & { readonly created_at: string })[], D1Failed>;
  readonly coachingRaids: (member: string, now: string) => Effect.Effect<readonly { readonly raid_id: number; readonly character: string }[], D1Failed>;
  readonly save: (goal: NewGoal) => Effect.Effect<string | null, D1Failed>;
  readonly list: (memberId: string) => Effect.Effect<readonly GoalRow[], D1Failed>;
  readonly drop: (memberId: string, id: string) => Effect.Effect<boolean, D1Failed>;
  readonly muted: (memberId: string) => Effect.Effect<boolean, D1Failed>;
  readonly setMuted: (memberId: string, muted: boolean, now: string) => Effect.Effect<boolean, D1Failed>;
  readonly expire: (before: string) => Effect.Effect<void, D1Failed>;
  readonly raidHours: (now: string) => Effect.Effect<boolean, D1Failed>;
  readonly candidate: (now: string) => Effect.Effect<Candidate | null, D1Failed>;
  readonly openBefore: (memberId: string, before: string) => Effect.Effect<readonly GoalRow[], D1Failed>;
  readonly record: (key: NoteKey, body: string | null, checked: readonly Checked[], now: string) => Effect.Effect<void, D1Failed>;
  readonly retry: (key: NoteKey, counted: boolean, limit: number, now: string) => Effect.Effect<void, D1Failed>;
  readonly pending: (now: string) => Effect.Effect<PendingNote | null, D1Failed>;
  readonly messageRef: (key: NoteKey) => Effect.Effect<string | null, D1Failed>;
  readonly setMessageRef: (key: NoteKey, ref: string) => Effect.Effect<void, D1Failed>;
  readonly sent: (key: NoteKey, now: string) => Effect.Effect<void, D1Failed>;
  readonly skip: (key: NoteKey, now: string) => Effect.Effect<void, D1Failed>;
  readonly sendFailed: (key: NoteKey, final: boolean, limit: number, now: string) => Effect.Effect<void, D1Failed>;
}>()("tiger/bot/MemberGoalStore") {
  static layer(db: D1Database): Layer.Layer<MemberGoalStore> {
    const run = (operation: string, sql: string, ...values: readonly (string | number | null)[]) =>
      Effect.asVoid(tryD1(operation, () => db.prepare(sql).bind(...values).run()));

    return Layer.succeed(MemberGoalStore, MemberGoalStore.of({
      coachingGoals: (member, now) => tryD1("member-goals.coachingGoals", async () =>
        (await db.prepare(`${SELECT_GOALS} JOIN raids r ON r.id = g.source_raid_id
          WHERE g.member_id = ?1 AND c.archived_at IS NULL AND g.state <> 'dropped' AND r.held_until IS NULL
            AND julianday(g.created_at) BETWEEN julianday(?2, '-28 days') AND julianday(?2)
            AND NOT EXISTS (SELECT 1 FROM member_goal_mutes WHERE member_id = ?1)
          ORDER BY g.state <> 'open', g.created_at DESC, g.id LIMIT 8`)
          .bind(member, now).all<GoalRow & { readonly created_at: string }>()).results),
      coachingRaids: (member, now) => tryD1("member-goals.coachingRaids", async () =>
        (await db.prepare(`SELECT r.id AS raid_id, trim(c.first_name || ' ' || c.last_name) AS character
          FROM attendance a JOIN characters c ON c.id = a.character_id AND c.member_id = a.member_id AND c.archived_at IS NULL
          JOIN raids r ON r.id = a.raid_id AND r.is_optional = 0 AND r.status = 'done' AND r.held_until IS NULL
          JOIN raid_wcl_reports w ON w.raid_id = r.id
          WHERE a.member_id = ? AND a.status IN ('present', 'late', 'left_early')
            AND NOT EXISTS (SELECT 1 FROM addon_raid_settlements s WHERE s.raid_id = r.id AND s.state <> 'settled')
            AND julianday(r.ends_at) <= julianday(?, '-3 hours')
          ORDER BY r.starts_at DESC, r.id DESC LIMIT 3`).bind(member, now).all<{ readonly raid_id: number; readonly character: string }>()).results),
      save: goal => tryD1("member-goals.save", async () => {
        const replaced = await db.prepare(REPLACE_OPEN_SQL)
          .bind(goal.role, goal.target, goal.direction, goal.value, goal.raid, goal.now, goal.memberId, goal.characterId, goal.encounter, goal.metric, goal.name)
          .first<{ readonly id: string }>();

        if (replaced !== null) return replaced.id;

        const added = await db.prepare(INSERT_SQL)
          .bind(goal.id, goal.memberId, goal.characterId, goal.encounter, goal.boss, goal.role, goal.metric, goal.name, goal.target, goal.direction, goal.value, goal.raid, goal.now)
          .first<{ readonly id: string }>();

        return added?.id ?? null;
      }),

      list: memberId => tryD1("member-goals.list", async () =>
        (await db.prepare(`${SELECT_GOALS} WHERE g.member_id = ? AND g.state <> 'dropped' ORDER BY g.state <> 'open', g.created_at DESC, g.id LIMIT 8`).bind(memberId).all<GoalRow>()).results),

      drop: (memberId, id) => tryD1("member-goals.drop", async () =>
        (await db.prepare("UPDATE member_goals SET state = 'dropped' WHERE id = ? AND member_id = ? AND state = 'open'").bind(id, memberId).run()).meta.changes > 0),

      muted: memberId => tryD1("member-goals.muted", async () =>
        await db.prepare("SELECT 1 AS ok FROM member_goal_mutes WHERE member_id = ?").bind(memberId).first() !== null),

      setMuted: (memberId, muted, now) => tryD1(muted ? "member-goals.mute" : "member-goals.unmute", async () =>
        (await (muted
          ? db.prepare("INSERT OR IGNORE INTO member_goal_mutes (member_id, muted_at) VALUES (?, ?)").bind(memberId, now)
          : db.prepare("DELETE FROM member_goal_mutes WHERE member_id = ?").bind(memberId)).run()).meta.changes > 0),

      expire: before => run("member-goals.expire", "UPDATE member_goals SET state = 'not_measured' WHERE state = 'open' AND julianday(created_at) <= julianday(?)", before),

      raidHours: now => tryD1("member-goals.raidHours", async () => await db.prepare(RAID_HOURS_SQL).bind(now).first() !== null),

      candidate: now => tryD1("member-goals.candidate", () => db.prepare(CANDIDATE_SQL).bind(now).first<Candidate>()),

      openBefore: (memberId, before) => tryD1("member-goals.openBefore", async () =>
        (await db.prepare(OPEN_BEFORE_SQL).bind(memberId, before).all<GoalRow>()).results),

      record: (key, body, checked, now) => tryD1("member-goals.record", async () => {
        const statements = [
          ...checked.map(goal => db.prepare("UPDATE member_goals SET state = ?, checked_value = ?, checked_raid_id = ? WHERE id = ? AND member_id = ? AND state = 'open'")
            .bind(goal.state, goal.value, key.raid, goal.id, key.member)),
          db.prepare(RECORD_SQL).bind(key.raid, key.member, body === null ? "none" : "pending", body, now),
        ];

        if (db.batch) await db.batch(statements);
        else for (const statement of statements) await statement.run();
      }),

      retry: (key, counted, limit, now) => run("member-goals.retry", RETRY_SQL, key.raid, key.member, counted ? 1 : 0, now, limit),

      pending: now => tryD1("member-goals.pending", () => db.prepare(PENDING_SQL).bind(now).first<PendingNote>()),

      messageRef: key => tryD1("member-goals.messageRef", async () =>
        (await db.prepare("SELECT message_ref AS ref FROM member_goal_checks WHERE raid_id = ? AND member_id = ?").bind(key.raid, key.member).first<{ readonly ref: string | null }>())?.ref ?? null),

      setMessageRef: (key, ref) => run("member-goals.setMessageRef", "UPDATE member_goal_checks SET message_ref = ? WHERE raid_id = ? AND member_id = ? AND message_ref IS NULL", ref, key.raid, key.member),

      sent: (key, now) => tryD1("member-goals.sent", async () => {
        const statements = [
          db.prepare("UPDATE member_goal_checks SET state = 'sent', updated_at = ? WHERE raid_id = ? AND member_id = ?").bind(now, key.raid, key.member),
          db.prepare("UPDATE member_goals SET told_at = ? WHERE member_id = ? AND checked_raid_id = ? AND told_at IS NULL").bind(now, key.member, key.raid),
        ];

        if (db.batch) await db.batch(statements);
        else for (const statement of statements) await statement.run();
      }),

      skip: (key, now) => run("member-goals.skip", "UPDATE member_goal_checks SET state = 'none', updated_at = ? WHERE raid_id = ? AND member_id = ? AND state = 'pending'", now, key.raid, key.member),

      sendFailed: (key, final, limit, now) => run("member-goals.sendFailed", SEND_FAILED_SQL, now, final ? 1 : 0, limit, key.raid, key.member),
    }));
  }
}
