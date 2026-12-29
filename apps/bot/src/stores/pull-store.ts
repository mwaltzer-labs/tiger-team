import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { jobSql } from "@tiger/core/lifecycle/job";
import { tryD1, type D1Failed } from "./d1.ts";

export type PullRef = { readonly scope: "raid"; readonly id: number } | { readonly scope: "member"; readonly id: string };

export type PullScope = PullRef["scope"];

export type PullState = "queued" | "running" | "posted" | "failed" | "skipped";

export interface PullGroupTimes {
  readonly starts_at: string;
  readonly ends_at: string;
  readonly instance: string;
}

export type PullGroup = PullGroupTimes & PullRef;

export type PullCandidate = PullGroup & { readonly peers: number; readonly crew_title: string };

export interface PullRow {
  readonly report_code: string;
  readonly fight: number;
  readonly group_id: number | string;
  readonly boss: string;
  readonly pull_number: number;
  readonly state: PullState;
  readonly attempts: number;
  readonly analysis: string | null;
  readonly message_ref: string | null;
  readonly updated_at: string;
}

export interface PullHeadRow {
  readonly report_code: string;
  readonly fight: number;
  readonly updated_at: string;
}

export interface LiveWatchRow {
  readonly scope: PullScope;
  readonly group_id: string;
  readonly report_code: string;
}

export interface LiveWatchEvidenceRow {
  readonly scope: PullScope;
  readonly group_id: string;
  readonly evidence_at: string;
}

export interface SaveFightStateInput {
  readonly ref: PullRef;
  readonly threadName: string;
  readonly now: string;
  readonly fightsEndAt: string;
  readonly fightLive: boolean;
}

export interface InsertPullInput {
  readonly ref: PullRef;
  readonly reportCode: string;
  readonly fight: number;
  readonly boss: string;
  readonly pullNumber: number;
  readonly state: "queued" | "skipped";
  readonly reason: string | null;
  readonly now: string;
}

export interface NightRow {
  readonly thread_id: string | null;
  readonly summary: string | null;
  readonly summary_ref: string | null;
  readonly summary_state: "queued" | "running" | "posted" | "failed" | "skipped" | null;
  readonly summary_at: string | null;
}

export interface DueNightRow {
  readonly id: number | string;
  readonly summary_state: string | null;
  readonly summary_at: string | null;
}

export interface ListDueNightsInput {
  readonly now: string;
  readonly minEndAt: string;
  readonly maxFightsEndAt: string;
  readonly freshWatchCutoff: string;
}

export interface PostedPullRefRow {
  readonly report_code: string;
  readonly fight: number;
  readonly message_ref: string;
}

export interface PostedPullAnalysisRow {
  readonly report_code: string;
  readonly fight: number;
  readonly boss: string;
  readonly pull_number: number;
  readonly analysis: string;
}

const SCOPES = ["raid", "member"] as const satisfies readonly PullScope[];

const TABLES = {
  raid: { pulls: "live_pulls", nights: "live_pull_nights", key: "raid_id", watch: "w.scope = 'raid' AND w.group_id = CAST(n.raid_id AS TEXT)", group: "JOIN raids g ON g.id = n.raid_id" },
  member: { pulls: "member_live_pulls", nights: "member_live_nights", key: "event_id", watch: "w.scope = 'member' AND w.group_id = n.event_id", group: "JOIN event_index g ON g.id = n.event_id" },
} as const;

const PEERS_OF_RAID = `((SELECT COUNT(*) FROM raids o WHERE o.id <> g.id AND o.status <> 'cancelled' AND o.held_until IS NULL AND julianday(o.starts_at) = julianday(g.starts_at))
  + (SELECT COUNT(*) FROM member_live_groups x JOIN event_index e ON e.id = x.event_id WHERE x.active = 1 AND e.status = 'published' AND julianday(e.starts_at) = julianday(g.starts_at)))`;

const PEERS_OF_MEMBER = `((SELECT COUNT(*) FROM raids o WHERE o.status <> 'cancelled' AND o.held_until IS NULL AND julianday(o.starts_at) = julianday(g.starts_at))
  + (SELECT COUNT(*) FROM member_live_groups x JOIN event_index e ON e.id = x.event_id WHERE x.event_id <> m.event_id AND x.active = 1 AND e.status = 'published' AND julianday(e.starts_at) = julianday(g.starts_at)))`;

const READ_RAID_GROUP_SQL = "SELECT id, starts_at, ends_at, instance FROM raids WHERE id = ? AND status <> 'cancelled' AND held_until IS NULL";

const READ_MEMBER_GROUP_SQL = "SELECT m.event_id AS id, e.starts_at, e.ends_at, m.title AS instance FROM member_live_groups m JOIN event_index e ON e.id = m.event_id WHERE m.event_id = ?";

const LIST_RAID_CANDIDATES_SQL = `SELECT g.id, g.starts_at, g.ends_at, g.instance, CASE WHEN g.title <> '' THEN g.title ELSE g.instance END AS crew_title, ${PEERS_OF_RAID} AS peers FROM raids g
    WHERE g.status <> 'cancelled' AND g.held_until IS NULL AND julianday(g.starts_at) <= julianday(?1) AND julianday(g.ends_at) >= julianday(?1) AND (?2 IS NULL OR g.id = ?2) ORDER BY g.starts_at, g.id`;

const LIST_MEMBER_CANDIDATES_SQL = `SELECT m.event_id AS id, g.starts_at, g.ends_at, m.title AS instance, m.title AS crew_title, ${PEERS_OF_MEMBER} AS peers FROM member_live_groups m
    JOIN event_index g ON g.id = m.event_id WHERE m.active = 1 AND g.status = 'published' AND julianday(g.starts_at) <= julianday(?1) AND julianday(g.ends_at) >= julianday(?1)
    AND (?2 IS NULL OR m.event_id = ?2) ORDER BY g.starts_at, m.event_id`;

const UPSERT_MEMBER_GROUP_SQL = "INSERT INTO member_live_groups (event_id, title, seen_at, active) VALUES (?, ?, ?, 1) ON CONFLICT(event_id) DO UPDATE SET title = excluded.title, seen_at = excluded.seen_at, active = 1";

const DEACTIVATE_MEMBER_GROUP_SQL = "UPDATE member_live_groups SET active = 0 WHERE event_id = ? AND active = 1";

const READ_WATCH_OWNER_SQL = "SELECT scope, group_id FROM live_watch WHERE report_code = ?";

const DROP_WATCH_SQL = "DELETE FROM live_watch WHERE scope = ? AND group_id = ?";

const UPSERT_WATCH_SQL = "INSERT INTO live_watch (scope, group_id, report_code, evidence_at) VALUES (?, ?, ?, ?) ON CONFLICT(scope, group_id) DO UPDATE SET report_code = excluded.report_code, evidence_at = excluded.evidence_at";

const LIST_WATCH_EVIDENCE_SQL = "SELECT scope, group_id, evidence_at FROM live_watch";

const LIST_WATCHES_SQL = "SELECT scope, group_id, report_code FROM live_watch";

const LIST_FRESH_WATCHES_SQL = "SELECT scope, group_id, report_code FROM live_watch WHERE julianday(evidence_at) >= julianday(?)";

export const LIVE_WATCH_FRESH_MS = 10 * 60_000;

export async function hasFreshLivePullWatches(db: D1Database, now: string): Promise<boolean> {
  const cutoff = new Date(Date.parse(now) - LIVE_WATCH_FRESH_MS).toISOString();
  const row = await db.prepare(`${LIST_FRESH_WATCHES_SQL} LIMIT 1`).bind(cutoff).first<LiveWatchRow>();

  return row !== null;
}

const UPDATE_WATCH_EVIDENCE_SQL = "UPDATE live_watch SET evidence_at = ? WHERE scope = ? AND group_id = ?";

const READ_RAID_CREW_TITLE_SQL = "SELECT CASE WHEN title <> '' THEN title ELSE instance END AS title FROM raids WHERE id = ?";

export class PullStore extends Context.Service<PullStore, {
  readonly readGroup: (ref: PullRef) => Effect.Effect<PullGroup | null, D1Failed>;
  readonly listGroupsInTime: (now: string, only: PullRef | null) => Effect.Effect<readonly PullCandidate[], D1Failed>;
  readonly readPull: (scope: PullScope, reportCode: string, fight: number) => Effect.Effect<PullRow | null, D1Failed>;
  readonly touchQueuedPull: (scope: PullScope, reportCode: string, fight: number, now: string) => Effect.Effect<void, D1Failed>;
  readonly supersedeQueuedPulls: (now: string, only?: LiveWatchRow) => Effect.Effect<void, D1Failed>;
  readonly listDispatchHeads: (scope: PullScope, reportCode: string | null) => Effect.Effect<readonly PullHeadRow[], D1Failed>;
  readonly listStalledPulls: (scope: PullScope, cutoff: string) => Effect.Effect<readonly PullRow[], D1Failed>;
  readonly listActiveMemberEventIds: (now: string, limit: number) => Effect.Effect<readonly string[], D1Failed>;
  readonly upsertMemberGroup: (eventId: string, title: string, now: string) => Effect.Effect<void, D1Failed>;
  readonly deactivateMemberGroup: (eventId: string) => Effect.Effect<void, D1Failed>;
  readonly findPullOwner: (reportCode: string) => Effect.Effect<PullRef | null, D1Failed>;
  readonly findWatchOwner: (reportCode: string) => Effect.Effect<{ readonly scope: PullScope; readonly group_id: string } | null, D1Failed>;
  readonly dropWatch: (scope: PullScope, groupId: string) => Effect.Effect<void, D1Failed>;
  readonly upsertWatch: (scope: PullScope, groupId: string, reportCode: string, evidenceAt: string) => Effect.Effect<void, D1Failed>;
  readonly listWatchEvidence: () => Effect.Effect<readonly LiveWatchEvidenceRow[], D1Failed>;
  readonly listWatches: () => Effect.Effect<readonly LiveWatchRow[], D1Failed>;
  readonly listFreshWatches: (cutoff: string) => Effect.Effect<readonly LiveWatchRow[], D1Failed>;
  readonly skipAllQueuedPullsOff: (now: string) => Effect.Effect<void, D1Failed>;
  readonly saveFightState: (input: SaveFightStateInput) => Effect.Effect<void, D1Failed>;
  readonly updateWatchEvidence: (scope: PullScope, groupId: string, evidenceAt: string) => Effect.Effect<void, D1Failed>;
  readonly listKnownFights: (scope: PullScope, reportCode: string) => Effect.Effect<readonly number[], D1Failed>;
  readonly insertPull: (input: InsertPullInput) => Effect.Effect<boolean, D1Failed>;
  readonly savePullMessageRef: (scope: PullScope, reportCode: string, fight: number, refs: string) => Effect.Effect<void, D1Failed>;
  readonly failPull: (scope: PullScope, reportCode: string, fight: number, reason: string, now: string) => Effect.Effect<boolean, D1Failed>;
  readonly skipPull: (scope: PullScope, reportCode: string, fight: number, reason: string, now: string, job: { readonly id: string; readonly lease: number }) => Effect.Effect<void, D1Failed>;
  readonly startPull: (scope: PullScope, reportCode: string, fight: number, now: string) => Effect.Effect<boolean, D1Failed>;
  readonly savePullAnalysis: (scope: PullScope, reportCode: string, fight: number, analysis: string) => Effect.Effect<void, D1Failed>;
  readonly markPullPosted: (scope: PullScope, reportCode: string, fight: number, now: string) => Effect.Effect<void, D1Failed>;
  readonly listStalledNightIds: (scope: PullScope, cutoff: string) => Effect.Effect<readonly (number | string)[], D1Failed>;
  readonly listDueNights: (scope: PullScope, input: ListDueNightsInput) => Effect.Effect<readonly DueNightRow[], D1Failed>;
  readonly queueNightSummary: (ref: PullRef, now: string) => Effect.Effect<void, D1Failed>;
  readonly readRaidCrewTitle: (raidId: number) => Effect.Effect<string | null, D1Failed>;
  readonly readNightThreadId: (ref: PullRef) => Effect.Effect<string | null, D1Failed>;
  readonly readFirstPullReportCode: (ref: PullRef) => Effect.Effect<string | null, D1Failed>;
  readonly claimNightForumThread: (ref: PullRef, threadName: string, now: string, expectedThreadId: string | null) => Effect.Effect<boolean, D1Failed>;
  readonly saveNightForumThread: (ref: PullRef, threadId: string, threadName: string, now: string) => Effect.Effect<void, D1Failed>;
  readonly readNightSummaryRef: (ref: PullRef) => Effect.Effect<string | null, D1Failed>;
  readonly saveNightSummaryRef: (ref: PullRef, refs: string) => Effect.Effect<void, D1Failed>;
  readonly listPostedPullRefs: (ref: PullRef) => Effect.Effect<readonly PostedPullRefRow[], D1Failed>;
  readonly savePullReactions: (scope: PullScope, reportCode: string, fight: number, up: number, down: number) => Effect.Effect<void, D1Failed>;
  readonly listPostedPullAnalyses: (ref: PullRef) => Effect.Effect<readonly PostedPullAnalysisRow[], D1Failed>;
  readonly failNight: (ref: PullRef, now: string) => Effect.Effect<boolean, D1Failed>;
  readonly readNight: (ref: PullRef) => Effect.Effect<NightRow | null, D1Failed>;
  readonly skipNight: (ref: PullRef, now: string) => Effect.Effect<void, D1Failed>;
  readonly startNight: (ref: PullRef, now: string) => Effect.Effect<void, D1Failed>;
  readonly saveNightSummary: (ref: PullRef, summary: string) => Effect.Effect<void, D1Failed>;
  readonly markNightPosted: (ref: PullRef, now: string) => Effect.Effect<void, D1Failed>;
}>()("tiger/bot/PullStore") {
  static layer(db: D1Database): Layer.Layer<PullStore> {
    const updateNight = (ref: PullRef, now: string, state: "skipped" | "running") =>
      Effect.asVoid(tryD1(state === "skipped" ? "pull.skipNight" : "pull.startNight", () => {
        const { nights, key } = TABLES[ref.scope];

        return db.prepare(`UPDATE ${nights} SET summary_state = ?, summary_at = ? WHERE ${key} = ? AND summary_state IN ('queued', 'running')`).bind(state, now, ref.id).run();
      }));

    return Layer.succeed(PullStore, PullStore.of({
      readGroup: ref => tryD1("pull.readGroup", async () => {
        if (ref.scope === "raid") {
          const row = await db.prepare(READ_RAID_GROUP_SQL).bind(ref.id).first<PullGroupTimes & { readonly id: number }>();

          return row === null ? null : { ...row, scope: "raid" as const };
        }

        const row = await db.prepare(READ_MEMBER_GROUP_SQL).bind(ref.id).first<PullGroupTimes & { readonly id: string }>();

        return row === null ? null : { ...row, scope: "member" as const };
      }),

      listGroupsInTime: (now, only) => tryD1("pull.listGroupsInTime", async () => {
        const raids = only?.scope === "member"
          ? []
          : (await db.prepare(LIST_RAID_CANDIDATES_SQL).bind(now, only?.id ?? null).all<PullGroupTimes & { readonly id: number; readonly crew_title: string; readonly peers: number }>()).results.map(row => ({ ...row, scope: "raid" as const }));

        const members = only?.scope === "raid"
          ? []
          : (await db.prepare(LIST_MEMBER_CANDIDATES_SQL).bind(now, only?.id ?? null).all<PullGroupTimes & { readonly id: string; readonly crew_title: string; readonly peers: number }>()).results.map(row => ({ ...row, scope: "member" as const }));

        return [...raids, ...members];
      }),

      readPull: (scope, reportCode, fight) => tryD1("pull.readPull", () =>
        db.prepare(`SELECT *, ${TABLES[scope].key} AS group_id FROM ${TABLES[scope].pulls} WHERE report_code = ? AND fight = ?`)
          .bind(reportCode, fight).first<PullRow>()),

      touchQueuedPull: (scope, reportCode, fight, now) => Effect.asVoid(tryD1("pull.touchQueuedPull", () =>
        db.prepare(`UPDATE ${TABLES[scope].pulls} SET updated_at = ? WHERE report_code = ? AND fight = ? AND state = 'queued'`)
          .bind(now, reportCode, fight).run())),

      supersedeQueuedPulls: (now, only) => tryD1("pull.supersedeQueuedPulls", async () => {
        for (const { pulls } of only ? [TABLES[only.scope]] : Object.values(TABLES)) {
          await db.prepare(`UPDATE ${pulls} SET state = 'skipped', reason = 'superseded', updated_at = ?1 WHERE state = 'queued' AND (?2 IS NULL OR report_code = ?2) AND EXISTS (
      SELECT 1 FROM ${pulls} newer WHERE newer.report_code = ${pulls}.report_code AND newer.boss = ${pulls}.boss AND newer.fight > ${pulls}.fight AND newer.state <> 'skipped')`)
            .bind(now, only?.report_code ?? null).run();
        }
      }),

      listDispatchHeads: (scope, reportCode) => tryD1("pull.listDispatchHeads", async () => {
        const { pulls } = TABLES[scope];

        const heads = await db.prepare(`SELECT report_code, fight, updated_at FROM ${pulls} p WHERE state = 'queued' AND (?1 IS NULL OR report_code = ?1)
      AND fight = (SELECT MIN(fight) FROM ${pulls} WHERE report_code = p.report_code AND state = 'queued')
      AND NOT EXISTS (SELECT 1 FROM ${pulls} WHERE report_code = p.report_code AND state = 'running')`)
          .bind(reportCode).all<PullHeadRow>();

        return heads.results;
      }),

      listStalledPulls: (scope, cutoff) => tryD1("pull.listStalledPulls", async () => {
        const { pulls, key } = TABLES[scope];

        const stalled = await db.prepare(`SELECT *, ${key} AS group_id FROM ${pulls} p WHERE state IN ('queued', 'running') AND updated_at <= ?
      AND NOT EXISTS (SELECT 1 FROM ${pulls} WHERE report_code = p.report_code AND fight < p.fight AND state IN ('queued', 'running')) ORDER BY fight LIMIT 20`)
          .bind(cutoff).all<PullRow>();

        return stalled.results;
      }),

      listActiveMemberEventIds: (now, limit) => tryD1("pull.listActiveMemberEventIds", async () => {
        const events = await db.prepare(`SELECT id FROM event_index WHERE status = 'published' AND ends_at IS NOT NULL AND julianday(starts_at) <= julianday(?1) AND julianday(ends_at) >= julianday(?1)
    ORDER BY starts_at, id LIMIT ${limit}`).bind(now).all<{ readonly id: string }>();

        return events.results.map(row => row.id);
      }),

      upsertMemberGroup: (eventId, title, now) => Effect.asVoid(tryD1("pull.upsertMemberGroup", () =>
        db.prepare(UPSERT_MEMBER_GROUP_SQL).bind(eventId, title, now).run())),

      deactivateMemberGroup: eventId => Effect.asVoid(tryD1("pull.deactivateMemberGroup", () =>
        db.prepare(DEACTIVATE_MEMBER_GROUP_SQL).bind(eventId).run())),

      findPullOwner: reportCode => tryD1("pull.findPullOwner", async () => {
        for (const scope of SCOPES) {
          const row = await db.prepare(`SELECT ${TABLES[scope].key} AS id FROM ${TABLES[scope].pulls} WHERE report_code = ? LIMIT 1`)
            .bind(reportCode).first<{ readonly id: number | string }>();

          if (row !== null) return scope === "raid" ? { scope, id: Number(row.id) } : { scope, id: String(row.id) };
        }

        return null;
      }),

      findWatchOwner: reportCode => tryD1("pull.findWatchOwner", () =>
        db.prepare(READ_WATCH_OWNER_SQL).bind(reportCode).first<{ readonly scope: PullScope; readonly group_id: string }>()),

      dropWatch: (scope, groupId) => Effect.asVoid(tryD1("pull.dropWatch", () =>
        db.prepare(DROP_WATCH_SQL).bind(scope, groupId).run())),

      upsertWatch: (scope, groupId, reportCode, evidenceAt) => Effect.asVoid(tryD1("pull.upsertWatch", () =>
        db.prepare(UPSERT_WATCH_SQL).bind(scope, groupId, reportCode, evidenceAt).run())),

      listWatchEvidence: () => tryD1("pull.listWatchEvidence", async () =>
        (await db.prepare(LIST_WATCH_EVIDENCE_SQL).all<LiveWatchEvidenceRow>()).results),

      listWatches: () => tryD1("pull.listWatches", async () =>
        (await db.prepare(LIST_WATCHES_SQL).all<LiveWatchRow>()).results),

      listFreshWatches: cutoff => tryD1("pull.listFreshWatches", async () =>
        (await db.prepare(LIST_FRESH_WATCHES_SQL).bind(cutoff).all<LiveWatchRow>()).results),

      skipAllQueuedPullsOff: now => tryD1("pull.skipAllQueuedPullsOff", async () => {
        for (const { pulls } of Object.values(TABLES)) {
          await db.prepare(`UPDATE ${pulls} SET state = 'skipped', reason = 'off', updated_at = ? WHERE state = 'queued'`).bind(now).run();
        }
      }),

      saveFightState: input => Effect.asVoid(tryD1("pull.saveFightState", () => {
        const { nights, key } = TABLES[input.ref.scope];

        return db.prepare(`INSERT INTO ${nights} (${key}, thread_name, created_at, fights_end_at, fight_live) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(${key}) DO UPDATE SET fights_end_at = excluded.fights_end_at, fight_live = excluded.fight_live`)
          .bind(input.ref.id, input.threadName, input.now, input.fightsEndAt, input.fightLive ? 1 : 0).run();
      })),

      updateWatchEvidence: (scope, groupId, evidenceAt) => Effect.asVoid(tryD1("pull.updateWatchEvidence", () =>
        db.prepare(UPDATE_WATCH_EVIDENCE_SQL).bind(evidenceAt, scope, groupId).run())),

      listKnownFights: (scope, reportCode) => tryD1("pull.listKnownFights", async () => {
        const rows = await db.prepare(`SELECT fight FROM ${TABLES[scope].pulls} WHERE report_code = ?`).bind(reportCode).all<{ readonly fight: number }>();

        return rows.results.map(row => row.fight);
      }),

      insertPull: input => tryD1("pull.insertPull", async () => {
        const { pulls, key } = TABLES[input.ref.scope];

        const inserted = await db.prepare(`INSERT INTO ${pulls} (report_code, fight, ${key}, boss, pull_number, state, reason, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(report_code, fight) DO NOTHING`)
          .bind(input.reportCode, input.fight, input.ref.id, input.boss, input.pullNumber, input.state, input.reason, input.now, input.now).run();

        return inserted.meta.changes === 1;
      }),

      savePullMessageRef: (scope, reportCode, fight, refs) => Effect.asVoid(tryD1("pull.savePullMessageRef", () =>
        db.prepare(`UPDATE ${TABLES[scope].pulls} SET message_ref = ? WHERE report_code = ? AND fight = ?`)
          .bind(refs, reportCode, fight).run())),

      failPull: (scope, reportCode, fight, reason, now) => tryD1("pull.failPull", async () => {
        const closed = await db.prepare(`UPDATE ${TABLES[scope].pulls} SET state = 'failed', reason = ?, updated_at = ? WHERE report_code = ? AND fight = ? AND state IN ('queued', 'running')`)
          .bind(reason, now, reportCode, fight).run();

        return closed.meta.changes === 1;
      }),

      skipPull: (scope, reportCode, fight, reason, now, job) => Effect.asVoid(tryD1("pull.skipPull", () =>
        db.prepare(`UPDATE ${TABLES[scope].pulls} SET state = 'skipped', reason = ?, updated_at = ? WHERE report_code = ? AND fight = ? AND state IN ('queued', 'running')
          AND EXISTS (SELECT 1 FROM jobs WHERE id = ? AND state IN (${jobSql.from("complete")}) AND attempt_base + attempts = ?)`)
          .bind(reason, now, reportCode, fight, job.id, job.lease).run())),

      startPull: (scope, reportCode, fight, now) => tryD1("pull.startPull", async () => {
        const started = await db.prepare(`UPDATE ${TABLES[scope].pulls} SET state = 'running', attempts = attempts + 1, updated_at = ? WHERE report_code = ? AND fight = ? AND state IN ('queued', 'running')`)
          .bind(now, reportCode, fight).run();

        return started.meta.changes === 1;
      }),

      savePullAnalysis: (scope, reportCode, fight, analysis) => Effect.asVoid(tryD1("pull.savePullAnalysis", () =>
        db.prepare(`UPDATE ${TABLES[scope].pulls} SET analysis = ? WHERE report_code = ? AND fight = ?`)
          .bind(analysis, reportCode, fight).run())),

      markPullPosted: (scope, reportCode, fight, now) => Effect.asVoid(tryD1("pull.markPullPosted", () =>
        db.prepare(`UPDATE ${TABLES[scope].pulls} SET state = 'posted', updated_at = ? WHERE report_code = ? AND fight = ? AND state = 'running'`)
          .bind(now, reportCode, fight).run())),

      listStalledNightIds: (scope, cutoff) => tryD1("pull.listStalledNightIds", async () => {
        const { nights, key } = TABLES[scope];
        const rows = await db.prepare(`SELECT ${key} AS id FROM ${nights} WHERE summary_state IN ('queued', 'running') AND summary_at <= ?`).bind(cutoff).all<{ readonly id: number | string }>();

        return rows.results.map(row => row.id);
      }),

      listDueNights: (scope, input) => tryD1("pull.listDueNights", async () => {
        const { nights, pulls, key, watch, group } = TABLES[scope];

        const due = await db.prepare(`SELECT n.${key} AS id, n.summary_state, n.summary_at FROM ${nights} n ${group}
      WHERE (n.summary_state IS NULL OR n.summary_state = 'queued') AND n.thread_id IS NOT NULL
      AND julianday(g.ends_at) <= julianday(?1) AND julianday(g.ends_at) >= julianday(?2)
      AND EXISTS (SELECT 1 FROM ${pulls} p WHERE p.${key} = n.${key} AND p.state = 'posted')
      AND NOT EXISTS (SELECT 1 FROM ${pulls} p WHERE p.${key} = n.${key} AND p.state IN ('queued', 'running'))
      AND n.fights_end_at IS NOT NULL AND julianday(n.fights_end_at) <= julianday(?3)
      AND (n.fight_live = 0 OR NOT EXISTS (SELECT 1 FROM live_watch w WHERE ${watch} AND julianday(w.evidence_at) >= julianday(?4)))`)
          .bind(input.now, input.minEndAt, input.maxFightsEndAt, input.freshWatchCutoff)
          .all<DueNightRow>();

        return due.results;
      }),

      queueNightSummary: (ref, now) => Effect.asVoid(tryD1("pull.queueNightSummary", () => {
        const { nights, key } = TABLES[ref.scope];

        return db.prepare(`UPDATE ${nights} SET summary_state = 'queued', summary_at = CASE WHEN summary_state IS NULL THEN ? ELSE summary_at END WHERE ${key} = ? AND (summary_state IS NULL OR summary_state = 'queued')`)
          .bind(now, ref.id).run();
      })),

      readRaidCrewTitle: raidId => tryD1("pull.readRaidCrewTitle", async () => {
        const row = await db.prepare(READ_RAID_CREW_TITLE_SQL).bind(raidId).first<{ readonly title: string }>();

        return row?.title ?? null;
      }),

      readNightThreadId: ref => tryD1("pull.readNightThreadId", async () => {
        const { nights, key } = TABLES[ref.scope];

        return (await db.prepare(`SELECT thread_id FROM ${nights} WHERE ${key} = ?`).bind(ref.id).first<{ readonly thread_id: string | null }>())?.thread_id ?? null;
      }),

      readFirstPullReportCode: ref => tryD1("pull.readFirstPullReportCode", async () => {
        const { pulls, key } = TABLES[ref.scope];

        return (await db.prepare(`SELECT report_code FROM ${pulls} WHERE ${key} = ? ORDER BY created_at, fight LIMIT 1`).bind(ref.id).first<{ readonly report_code: string }>())?.report_code ?? null;
      }),

      claimNightForumThread: (ref, threadName, now, expectedThreadId) => tryD1("pull.claimNightForumThread", async () => {
        const { nights, key } = TABLES[ref.scope];

        const claim = await db.prepare(`INSERT INTO ${nights} (${key}, thread_name, created_at, forum_claim_until) VALUES (?1, ?2, ?3, datetime('now', '+2 minutes'))
      ON CONFLICT(${key}) DO UPDATE SET forum_claim_until = excluded.forum_claim_until
      WHERE thread_id IS ?4 AND (forum_claim_until IS NULL OR julianday(forum_claim_until) <= julianday('now'))`)
          .bind(ref.id, threadName, now, expectedThreadId).run();

        return claim.meta.changes === 1;
      }),

      saveNightForumThread: (ref, threadId, threadName, now) => Effect.asVoid(tryD1("pull.saveNightForumThread", () => {
        const { nights, key } = TABLES[ref.scope];

        return db.prepare(`INSERT INTO ${nights} (${key}, thread_id, thread_name, created_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(${key}) DO UPDATE SET thread_id = excluded.thread_id, thread_name = excluded.thread_name, forum_claim_until = NULL`)
          .bind(ref.id, threadId, threadName, now).run();
      })),

      readNightSummaryRef: ref => tryD1("pull.readNightSummaryRef", async () => {
        const { nights, key } = TABLES[ref.scope];

        return (await db.prepare(`SELECT summary_ref FROM ${nights} WHERE ${key} = ?`).bind(ref.id).first<{ readonly summary_ref: string | null }>())?.summary_ref ?? null;
      }),

      saveNightSummaryRef: (ref, refs) => Effect.asVoid(tryD1("pull.saveNightSummaryRef", () => {
        const { nights, key } = TABLES[ref.scope];

        return db.prepare(`UPDATE ${nights} SET summary_ref = ? WHERE ${key} = ?`).bind(refs, ref.id).run();
      })),

      listPostedPullRefs: ref => tryD1("pull.listPostedPullRefs", async () => {
        const { pulls, key } = TABLES[ref.scope];

        return (await db.prepare(`SELECT report_code, fight, message_ref FROM ${pulls} WHERE ${key} = ? AND state = 'posted' AND message_ref IS NOT NULL`)
          .bind(ref.id).all<PostedPullRefRow>()).results;
      }),

      savePullReactions: (scope, reportCode, fight, up, down) => Effect.asVoid(tryD1("pull.savePullReactions", () =>
        db.prepare(`UPDATE ${TABLES[scope].pulls} SET up = ?, down = ? WHERE report_code = ? AND fight = ?`)
          .bind(up, down, reportCode, fight).run())),

      listPostedPullAnalyses: ref => tryD1("pull.listPostedPullAnalyses", async () => {
        const { pulls, key } = TABLES[ref.scope];

        return (await db.prepare(`SELECT report_code, fight, boss, pull_number, analysis FROM ${pulls} WHERE ${key} = ? AND state = 'posted' AND analysis IS NOT NULL ORDER BY created_at, fight`)
          .bind(ref.id).all<PostedPullAnalysisRow>()).results;
      }),

      failNight: (ref, now) => tryD1("pull.failNight", async () => {
        const { nights, key } = TABLES[ref.scope];
        const closed = await db.prepare(`UPDATE ${nights} SET summary_state = 'failed', summary_at = ? WHERE ${key} = ? AND summary_state IN ('queued', 'running')`).bind(now, ref.id).run();

        return closed.meta.changes === 1;
      }),

      readNight: ref => tryD1("pull.readNight", () => {
        const { nights, key } = TABLES[ref.scope];

        return db.prepare(`SELECT thread_id, summary, summary_ref, summary_state, summary_at FROM ${nights} WHERE ${key} = ?`).bind(ref.id).first<NightRow>();
      }),

      skipNight: (ref, now) => updateNight(ref, now, "skipped"),
      startNight: (ref, now) => updateNight(ref, now, "running"),
      saveNightSummary: (ref, summary) => Effect.asVoid(tryD1("pull.saveNightSummary", () => {
        const { nights, key } = TABLES[ref.scope];

        return db.prepare(`UPDATE ${nights} SET summary = ? WHERE ${key} = ?`).bind(summary, ref.id).run();
      })),

      markNightPosted: (ref, now) => Effect.asVoid(tryD1("pull.markNightPosted", () => {
        const { nights, key } = TABLES[ref.scope];

        return db.prepare(`UPDATE ${nights} SET summary_state = 'posted', summary_at = ? WHERE ${key} = ? AND summary_state = 'running'`).bind(now, ref.id).run();
      })),
    }));
  }
}
