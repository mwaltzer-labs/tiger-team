import { READ_ACTIVE_MEMBER_RANK_SQL } from "./raid-ranks.ts";
import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { tryD1, type D1Failed } from "./d1.ts";

export interface ActivitySessionRow {
  readonly member_id: string;
  readonly expires_at: string;
}

export interface SessionAccess {
  readonly memberId: string;
  readonly activeMember: boolean;
  readonly rank: string | null;
}

const activityRateRowSchema = Schema.Struct({
  requests: Schema.Int.check(Schema.isGreaterThan(0)),
});

const sessionAccessRowSchema = Schema.Struct({
  member_id: Schema.String,
  active_member: Schema.Literals([0, 1]),
  rank: Schema.NullOr(Schema.String),
});

const decodeActivityRateRow = Schema.decodeUnknownOption(activityRateRowSchema);

const decodeSessionAccessRow = Schema.decodeUnknownSync(sessionAccessRowSchema);

const READ_SESSION_MEMBER_SQL = "SELECT member_id FROM event_sessions WHERE token_hash = ? AND expires_at > ?";

const READ_SESSION_ACCESS_SQL = `SELECT s.member_id, CASE WHEN m.id IS NOT NULL THEN 1 ELSE 0 END AS active_member, m.rank
FROM event_sessions s
LEFT JOIN members m ON m.id = s.member_id AND m.left_at IS NULL
WHERE s.token_hash = ? AND s.expires_at > ?`;

const CREATE_OAUTH_STATE_SQL = "INSERT INTO event_oauth_states (token_hash, expires_at) VALUES (?, ?)";

const CONSUME_OAUTH_STATE_SQL = "DELETE FROM event_oauth_states WHERE token_hash = ? AND expires_at > ? RETURNING token_hash";

const CREATE_SESSION_SQL = "INSERT INTO event_sessions (token_hash, member_id, expires_at) VALUES (?, ?, ?)";

const DELETE_SESSION_SQL = "DELETE FROM event_sessions WHERE token_hash = ?";

const PRUNE_EXPIRED_SESSIONS_SQL = "DELETE FROM event_sessions WHERE expires_at <= ?";

const PRUNE_EXPIRED_OAUTH_STATES_SQL = "DELETE FROM event_oauth_states WHERE expires_at <= ?";

const PRUNE_ACTIVITY_RATES_SQL = "DELETE FROM event_activity_rates WHERE expires_at <= ?";

const PRUNE_ACTIVITY_ATTEMPTS_SQL = "DELETE FROM event_activity_attempts WHERE expires_at <= ?";

const PRUNE_ACTIVITY_SESSIONS_SQL = "DELETE FROM event_activity_sessions WHERE expires_at <= ?";

const INCREMENT_ACTIVITY_RATE_SQL = "INSERT INTO event_activity_rates (bucket_hash, requests, expires_at) VALUES (?, 1, ?) ON CONFLICT(bucket_hash) DO UPDATE SET requests = requests + 1 RETURNING requests";

const CREATE_ACTIVITY_ATTEMPT_SQL = "INSERT INTO event_activity_attempts (token_hash, expires_at) VALUES (?, ?)";

const CONSUME_ACTIVITY_ATTEMPT_SQL = "DELETE FROM event_activity_attempts WHERE token_hash = ? AND expires_at > ? RETURNING token_hash";

const CREATE_ACTIVITY_SESSION_SQL = "INSERT INTO event_activity_sessions (token_hash, member_id, expires_at) VALUES (?, ?, ?)";

const READ_ACTIVITY_SESSION_SQL = "SELECT member_id, expires_at FROM event_activity_sessions WHERE token_hash = ? AND expires_at > ?";

const DELETE_ACTIVITY_SESSION_SQL = "DELETE FROM event_activity_sessions WHERE token_hash = ?";

const CONSUME_ROSTER_LAUNCH_SQL = "DELETE FROM event_roster_launches WHERE member_id = ? AND expires_at > ? RETURNING member_id";

export class EventAccessStore extends Context.Service<EventAccessStore, {
  readonly readActiveMemberRank: (memberId: string) => Effect.Effect<string | null, D1Failed>;
  readonly readSessionMember: (tokenHash: string, now: string) => Effect.Effect<string | null, D1Failed>;
  readonly readSessionAccess: (tokenHash: string, now: string) => Effect.Effect<SessionAccess | null, D1Failed>;
  readonly createOAuthState: (tokenHash: string, expiresAt: string) => Effect.Effect<void, D1Failed>;
  readonly consumeOAuthState: (tokenHash: string, now: string) => Effect.Effect<boolean, D1Failed>;
  readonly createSession: (tokenHash: string, memberId: string, expiresAt: string) => Effect.Effect<void, D1Failed>;
  readonly deleteSession: (tokenHash: string) => Effect.Effect<void, D1Failed>;
  readonly pruneExpiredSessions: (now: string) => Effect.Effect<void, D1Failed>;
  readonly pruneExpiredOAuthStates: (now: string) => Effect.Effect<void, D1Failed>;
  readonly pruneActivityExpired: (now: string) => Effect.Effect<void, D1Failed>;
  readonly incrementActivityRate: (bucketHash: string, expiresAt: string) => Effect.Effect<number | null, D1Failed>;
  readonly createActivityAttempt: (tokenHash: string, expiresAt: string) => Effect.Effect<void, D1Failed>;
  readonly consumeActivityAttempt: (tokenHash: string, now: string) => Effect.Effect<boolean, D1Failed>;
  readonly createActivitySession: (tokenHash: string, memberId: string, expiresAt: string) => Effect.Effect<void, D1Failed>;
  readonly readActivitySession: (tokenHash: string, now: string) => Effect.Effect<ActivitySessionRow | null, D1Failed>;
  readonly deleteActivitySession: (tokenHash: string) => Effect.Effect<void, D1Failed>;
  readonly consumeRosterLaunch: (memberId: string, now: string) => Effect.Effect<boolean, D1Failed>;
}>()("tiger/bot/EventAccessStore") {
  static layer(db: D1Database): Layer.Layer<EventAccessStore> {
    return Layer.succeed(EventAccessStore, EventAccessStore.of({
      readActiveMemberRank: memberId => tryD1("event-access.readActiveMemberRank", async () =>
        (await db.prepare(READ_ACTIVE_MEMBER_RANK_SQL).bind(memberId).first<{ readonly rank: string }>())?.rank ?? null),

      readSessionMember: (tokenHash, now) => tryD1("event-access.readSessionMember", async () =>
        (await db.prepare(READ_SESSION_MEMBER_SQL).bind(tokenHash, now).first<{ readonly member_id: string }>())?.member_id ?? null),

      readSessionAccess: (tokenHash, now) => tryD1("event-access.readSessionAccess", async () => {
        const row = await db.prepare(READ_SESSION_ACCESS_SQL).bind(tokenHash, now).first();

        if (row === null) return null;
        const parsed = decodeSessionAccessRow(row);

        return {
          memberId: parsed.member_id,
          activeMember: parsed.active_member === 1,
          rank: parsed.active_member === 1 ? parsed.rank : null,
        };
      }),

      createOAuthState: (tokenHash, expiresAt) => Effect.asVoid(tryD1("event-access.createOAuthState", () =>
        db.prepare(CREATE_OAUTH_STATE_SQL).bind(tokenHash, expiresAt).run())),

      consumeOAuthState: (tokenHash, now) => tryD1("event-access.consumeOAuthState", async () =>
        await db.prepare(CONSUME_OAUTH_STATE_SQL).bind(tokenHash, now).first() !== null),

      createSession: (tokenHash, memberId, expiresAt) => Effect.asVoid(tryD1("event-access.createSession", () =>
        db.prepare(CREATE_SESSION_SQL).bind(tokenHash, memberId, expiresAt).run())),

      deleteSession: tokenHash => Effect.asVoid(tryD1("event-access.deleteSession", () =>
        db.prepare(DELETE_SESSION_SQL).bind(tokenHash).run())),

      pruneExpiredSessions: now => Effect.asVoid(tryD1("event-access.pruneExpiredSessions", () =>
        db.prepare(PRUNE_EXPIRED_SESSIONS_SQL).bind(now).run())),

      pruneExpiredOAuthStates: now => Effect.asVoid(tryD1("event-access.pruneExpiredOAuthStates", () =>
        db.prepare(PRUNE_EXPIRED_OAUTH_STATES_SQL).bind(now).run())),

      pruneActivityExpired: now => tryD1("event-access.pruneActivityExpired", async () => {
        await db.prepare(PRUNE_ACTIVITY_RATES_SQL).bind(now).run();
        await db.prepare(PRUNE_ACTIVITY_ATTEMPTS_SQL).bind(now).run();
        await db.prepare(PRUNE_ACTIVITY_SESSIONS_SQL).bind(now).run();
      }),

      incrementActivityRate: (bucketHash, expiresAt) => tryD1("event-access.incrementActivityRate", async () => {
        const row = await db.prepare(INCREMENT_ACTIVITY_RATE_SQL).bind(bucketHash, expiresAt).first();
        const parsed = decodeActivityRateRow(row);

        return Option.isSome(parsed) ? parsed.value.requests : null;
      }),

      createActivityAttempt: (tokenHash, expiresAt) => Effect.asVoid(tryD1("event-access.createActivityAttempt", () =>
        db.prepare(CREATE_ACTIVITY_ATTEMPT_SQL).bind(tokenHash, expiresAt).run())),

      consumeActivityAttempt: (tokenHash, now) => tryD1("event-access.consumeActivityAttempt", async () =>
        await db.prepare(CONSUME_ACTIVITY_ATTEMPT_SQL).bind(tokenHash, now).first() !== null),

      createActivitySession: (tokenHash, memberId, expiresAt) => Effect.asVoid(tryD1("event-access.createActivitySession", () =>
        db.prepare(CREATE_ACTIVITY_SESSION_SQL).bind(tokenHash, memberId, expiresAt).run())),

      readActivitySession: (tokenHash, now) => tryD1("event-access.readActivitySession", () =>
        db.prepare(READ_ACTIVITY_SESSION_SQL).bind(tokenHash, now).first<ActivitySessionRow>()),

      deleteActivitySession: tokenHash => Effect.asVoid(tryD1("event-access.deleteActivitySession", () =>
        db.prepare(DELETE_ACTIVITY_SESSION_SQL).bind(tokenHash).run())),

      consumeRosterLaunch: (memberId, now) => tryD1("event-access.consumeRosterLaunch", async () =>
        await db.prepare(CONSUME_ROSTER_LAUNCH_SQL).bind(memberId, now).first() !== null),
    }));
  }
}
