import { appliedReceipt, commandGuard, type AppliedCommand } from "./addon-calendar-store.ts";
import type { D1Database, D1PreparedStatement, D1Result, D1Row } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { batchRequiredError, D1Failed, d1BatchRows, d1Num, d1OptText, d1Text, runCheckedD1BatchWith, runD1BatchWith, tryD1, tryD1Sync } from "./d1.ts";
import { READ_ELIGIBLE_MEMBER_SQL } from "./raid-ranks.ts";

export type BountyRole = "recruit" | "tank" | "healer";

export type BountyRunState = "open" | "done" | "cancelled";

export interface BountyAudienceRow {
  readonly id: string;
  readonly display_name: string;
}

export interface BountyCampaignRow {
  readonly id: string;
  readonly recipients: string;
  readonly created_by: string;
}

export interface BountyWaitingRow {
  readonly member_id: string;
  readonly need_key: string;
  readonly label: string;
  readonly updated_at: string;
  readonly character: string;
}

export interface BountyOpenRunSummaryRow {
  readonly label: string;
  readonly recruits: number;
}

export interface BountyOpenRunRow {
  readonly id: string;
  readonly need_key: string;
  readonly label: string;
  readonly recruits: number;
}

export interface BountyRunSummaryRow {
  readonly id: string;
  readonly label: string;
  readonly state: BountyRunState;
  readonly revision: number;
}

export interface BountyRunMemberRow {
  readonly member_id: string;
  readonly role: BountyRole;
  readonly display_name: string;
  readonly character: string | null;
  readonly goal: string | null;
}

export interface BountyAwaitingMessageRow {
  readonly id: string;
  readonly channel_id: string;
  readonly state: string;
}

export interface BountyStaleRunRow {
  readonly id: string;
  readonly channel_id: string;
  readonly message_id: string;
  readonly revision: number;
}

export interface BountyCharacterNameRow {
  readonly first_name: string;
  readonly last_name: string;
}

export interface BountyMemberNeedRow {
  readonly need_key: string;
  readonly label: string;
}

export interface BountyActiveRecruitRunRow {
  readonly run_id: string;
  readonly need_key: string;
}

export interface BountyNeedTimestampRow {
  readonly need_key: string;
  readonly updated_at: string;
}

export interface JoinBountyRunInput {
  readonly runId: string;
  readonly memberId: string;
  readonly needKey: string;
  readonly now: string;
}

export interface CreateBountyGroupMember {
  readonly memberId: string;
  readonly needKey: string;
}

export interface CreateBountyGroupInput {
  readonly id: string;
  readonly needKey: string;
  readonly label: string;
  readonly channelId: string;
  readonly members: readonly CreateBountyGroupMember[];
  readonly now: string;
}

export interface CloseBountyRunInput {
  readonly receipt?: AppliedCommand | undefined;
  readonly id: string;
  readonly state: "done" | "cancelled";
  readonly now: string;
  readonly clearGoals: boolean;
}

export interface SaveBountyGoalInput {
  readonly key: string;
  readonly label: string;
  readonly updatedAt: string;
}

export interface SaveBountyProfileInput {
  readonly receipt?: AppliedCommand | undefined;
  readonly memberId: string;
  readonly character: string;
  readonly goals: readonly SaveBountyGoalInput[];
  readonly now: string;
}

export interface ClaimBountySeatInput {
  readonly receipt?: AppliedCommand | undefined;
  readonly runId: string;
  readonly memberId: string;
  readonly role: "tank" | "healer";
  readonly now: string;
}

export class BountyStoreError extends Data.TaggedError("BountyStoreError")<{
  readonly operation: string;
  readonly reason: string;
}> {
  override get message(): string {
    return this.reason;
  }
}

export const mapBountyError = (error: D1Failed): D1Failed =>
  error.cause instanceof BountyStoreError
    ? new D1Failed({ operation: error.operation, cause: new Error(error.cause.message) })
    : error;

const RUN_PEOPLE_OPEN_SQL = `
    SELECT r.member_id, r.role, m.display_name, p.character, (SELECT n.label FROM bounty_needs n WHERE n.member_id = r.member_id AND n.need_key = r.need_key) AS goal
    FROM bounty_run_members r JOIN members m ON m.id = r.member_id LEFT JOIN bounty_profiles p ON p.member_id = r.member_id
    WHERE r.run_id = ? AND r.ended_at IS NULL AND m.left_at IS NULL ORDER BY r.joined_at, r.id`;

const RUN_PEOPLE_CLOSED_SQL = `
    SELECT r.member_id, r.role, m.display_name, p.character, (SELECT n.label FROM bounty_needs n WHERE n.member_id = r.member_id AND n.need_key = r.need_key) AS goal
    FROM bounty_run_members r JOIN members m ON m.id = r.member_id LEFT JOIN bounty_profiles p ON p.member_id = r.member_id
    WHERE r.run_id = ? AND r.ended_at = (SELECT closed_at FROM bounty_runs WHERE id = r.run_id) AND r.role = 'recruit' ORDER BY r.joined_at, r.id`;

const WAITING_NEEDS_SQL = `
    SELECT n.member_id, n.need_key, n.label, n.updated_at, COALESCE(p.character, m.display_name) AS character
    FROM bounty_needs n
    JOIN members m ON m.id = n.member_id AND m.left_at IS NULL
    LEFT JOIN bounty_profiles p ON p.member_id = n.member_id
    WHERE NOT EXISTS (SELECT 1 FROM bounty_run_members r WHERE r.member_id = n.member_id AND r.need_key = n.need_key AND r.role = 'recruit' AND r.ended_at IS NULL)
    ORDER BY n.updated_at, n.member_id`;

const DEPARTED_RUNS_SQL = `
    SELECT DISTINCT u.id FROM bounty_runs u JOIN bounty_run_members r ON r.run_id = u.id
    JOIN members m ON m.id = r.member_id
    WHERE u.state = 'open' AND r.ended_at IS NULL AND m.left_at IS NOT NULL`;

const batchRequired = batchRequiredError(input => new BountyStoreError(input), "D1 batch is required for the Bounty Board");

const runBatch = (
  db: D1Database,
  operation: string,
  build: () => readonly D1PreparedStatement[],
): Effect.Effect<readonly D1Result[], D1Failed> => runD1BatchWith(db, operation, batchRequired, build);

export type BountyWrite = boolean | "claim_lost";

function commandBatch(
  db: D1Database, operation: string, receipt: AppliedCommand | undefined, requireChange: boolean,
  build: (guard: ReturnType<typeof commandGuard>) => readonly D1PreparedStatement[],
): Effect.Effect<BountyWrite, D1Failed> {
  const guard = commandGuard(receipt);
  const changed = requireChange ? { sql: "changes() = 1", values: [] } : undefined;

  return Effect.map(runBatch(db, operation, () => [
    ...build(guard), ...appliedReceipt(db, receipt, changed),
  ]), results => {
    const applied = results.at(-1)?.meta.changes === 1;

    if (receipt && !applied) return "claim_lost";

    return !requireChange || applied;
  });
}

export interface BountyOpenParticipantRow extends Pick<BountyRunMemberRow, "member_id" | "role" | "goal"> {
  readonly run_id: string;
}

export interface BountyBoardSnapshot {
  readonly runs: readonly BountyOpenRunRow[];
  readonly waiting: readonly BountyWaitingRow[];
  readonly mine: readonly BountyMemberNeedRow[];
  readonly participants: readonly BountyOpenParticipantRow[];
}

export interface BountyAgentRun {
  readonly text: string;
  readonly recruits: number;
  readonly missing_roles: readonly ("tank" | "healer")[];
  readonly my_role: BountyRole | null;
}

export interface BountyAgentGoal {
  readonly text: string;
}

export type BountyAgentBoardResult =
  | { readonly status: "not_member" }
  | {
      readonly status: "ok";
      readonly runs: readonly BountyAgentRun[];
      readonly truncated: boolean;
      readonly goals: readonly BountyAgentGoal[];
    };

const AGENT_OPEN_RUNS_SQL = "SELECT id, label FROM bounty_runs WHERE state = 'open' ORDER BY created_at, rowid LIMIT ?";

const AGENT_OPEN_PARTICIPANTS_SQL = `WITH picked AS (
    SELECT id FROM bounty_runs WHERE state = 'open' ORDER BY created_at, rowid LIMIT ?
  )
  SELECT r.run_id, r.member_id, r.role
  FROM picked p
  CROSS JOIN bounty_run_members r ON r.run_id = p.id AND r.ended_at IS NULL
  JOIN members m ON m.id = r.member_id AND m.left_at IS NULL`;

const AGENT_MEMBER_NEEDS_SQL = "SELECT label FROM bounty_needs WHERE member_id = ? ORDER BY slot LIMIT 2";

const AGENT_BOUNTY_RUN_LIMIT = 10;

const OPEN_RUNS_SQL = "SELECT id, need_key, label, (SELECT COUNT(*) FROM bounty_run_members r WHERE r.run_id = u.id AND r.role = 'recruit' AND r.ended_at IS NULL) AS recruits FROM bounty_runs u WHERE state = 'open' ORDER BY created_at, id";

const MEMBER_NEEDS_SQL = "SELECT need_key, label FROM bounty_needs WHERE member_id = ? ORDER BY slot";

const OPEN_PARTICIPANTS_SQL = `SELECT r.run_id, r.member_id, r.role, n.label AS goal FROM bounty_run_members r
  JOIN bounty_runs u ON u.id = r.run_id AND u.state = 'open'
  JOIN members m ON m.id = r.member_id AND m.left_at IS NULL
  LEFT JOIN bounty_needs n ON n.member_id = r.member_id AND n.need_key = r.need_key
  WHERE r.ended_at IS NULL ORDER BY r.joined_at, r.id`;

function readBountyRole(row: D1Row): BountyRole {
  const role = d1Text(row, "role");

  if (role === "recruit" || role === "tank" || role === "healer") return role;

  throw new Error(`Unexpected bounty role: ${role}`);
}

const RECRUIT_RUNS = "SELECT run_id FROM bounty_run_members WHERE member_id = ? AND role = 'recruit' AND ended_at IS NULL";

export class BountyStore extends Context.Service<BountyStore, {
  readonly listAudience: (since: string) => Effect.Effect<readonly BountyAudienceRow[], D1Failed>;
  readonly listInvitedIds: () => Effect.Effect<readonly string[], D1Failed>;
  readonly recordInvite: (memberId: string, invitedBy: string, now: string) => Effect.Effect<void, D1Failed>;
  readonly listPendingCampaigns: () => Effect.Effect<readonly BountyCampaignRow[], D1Failed>;
  readonly completeCampaign: (id: string, sent: number, now: string) => Effect.Effect<void, D1Failed>;
  readonly listWaitingNeeds: () => Effect.Effect<readonly BountyWaitingRow[], D1Failed>;
  readonly listOpenRunSummaries: () => Effect.Effect<readonly BountyOpenRunSummaryRow[], D1Failed>;
  readonly listOpenRuns: () => Effect.Effect<readonly BountyOpenRunRow[], D1Failed>;
  readonly joinRun: (input: JoinBountyRunInput) => Effect.Effect<void, D1Failed>;
  readonly createGroup: (input: CreateBountyGroupInput) => Effect.Effect<void, D1Failed>;
  readonly listRunsAwaitingMessage: () => Effect.Effect<readonly BountyAwaitingMessageRow[], D1Failed>;
  readonly setRunMessageId: (id: string, messageId: string) => Effect.Effect<void, D1Failed>;
  readonly listStaleRuns: () => Effect.Effect<readonly BountyStaleRunRow[], D1Failed>;
  readonly markPostedRevision: (id: string, revision: number) => Effect.Effect<void, D1Failed>;
  readonly listRunsWithDepartedMembers: () => Effect.Effect<readonly string[], D1Failed>;
  readonly releaseDeparturesFromRun: (id: string, now: string, minRecruits: number) => Effect.Effect<void, D1Failed>;
  readonly readActiveMember: (id: string) => Effect.Effect<{ readonly display_name: string } | null, D1Failed>;
  readonly readProfileCharacter: (memberId: string) => Effect.Effect<string | null, D1Failed>;
  readonly readPrimaryCharacter: (memberId: string) => Effect.Effect<BountyCharacterNameRow | null, D1Failed>;
  readonly listMemberNeeds: (memberId: string) => Effect.Effect<readonly BountyMemberNeedRow[], D1Failed>;
  readonly findOpenRunForRecruitNeed: (memberId: string, needKey: string) => Effect.Effect<string | null, D1Failed>;
  readonly listActiveRecruitRuns: (memberId: string) => Effect.Effect<readonly BountyActiveRecruitRunRow[], D1Failed>;
  readonly dropRecruitFromRun: (runId: string, memberId: string, now: string) => Effect.Effect<void, D1Failed>;
  readonly countActiveRecruits: (runId: string) => Effect.Effect<number, D1Failed>;
  readonly closeRun: (input: CloseBountyRunInput) => Effect.Effect<BountyWrite, D1Failed>;
  readonly listNeedTimestamps: (memberId: string) => Effect.Effect<readonly BountyNeedTimestampRow[], D1Failed>;
  readonly saveProfileAndNeeds: (input: SaveBountyProfileInput) => Effect.Effect<BountyWrite, D1Failed>;
  readonly deleteMemberNeeds: (memberId: string, now: string, minRecruits: number, receipt?: AppliedCommand) => Effect.Effect<BountyWrite, D1Failed>;
  readonly readRunState: (id: string) => Effect.Effect<string | null, D1Failed>;
  readonly readRunSummary: (id: string) => Effect.Effect<BountyRunSummaryRow | null, D1Failed>;
  readonly openParticipants: () => Effect.Effect<readonly BountyOpenParticipantRow[], D1Failed>;
  readonly readBoard: (memberId: string) => Effect.Effect<BountyBoardSnapshot, D1Failed>;
  readonly readAgentBoard: (memberId: string, limit?: number) => Effect.Effect<BountyAgentBoardResult, D1Failed>;
  readonly listRunPeople: (id: string, closed: boolean) => Effect.Effect<readonly BountyRunMemberRow[], D1Failed>;
  readonly hasActiveRoleCharacter: (memberId: string, role: "tank" | "healer") => Effect.Effect<boolean, D1Failed>;
  readonly claimSeat: (input: ClaimBountySeatInput) => Effect.Effect<BountyWrite, D1Failed>;
  readonly releaseSeat: (runId: string, memberId: string, now: string) => Effect.Effect<boolean, D1Failed>;
  readonly bumpRunRevision: (runId: string, now: string) => Effect.Effect<void, D1Failed>;
}>()("tiger/bot/BountyStore") {
  static layer(db: D1Database): Layer.Layer<BountyStore> {
    return Layer.succeed(BountyStore, BountyStore.of({
      listAudience: since => tryD1("bounty.listAudience", async () =>
        (await db.prepare("SELECT id, display_name FROM members WHERE left_at IS NULL AND (rank = 'trial' OR julianday(joined_at) >= julianday(?)) ORDER BY id").bind(since).all<BountyAudienceRow>()).results),

      listInvitedIds: () => tryD1("bounty.listInvitedIds", async () =>
        (await db.prepare("SELECT member_id FROM bounty_invites").all<{ readonly member_id: string }>()).results.map(row => row.member_id)),

      recordInvite: (memberId, invitedBy, now) => tryD1("bounty.recordInvite", async () => {
        await db.prepare("INSERT OR IGNORE INTO bounty_invites (member_id, invited_by, invited_at) VALUES (?, ?, ?)").bind(memberId, invitedBy, now).run();
      }),

      listPendingCampaigns: () => tryD1("bounty.listPendingCampaigns", async () =>
        (await db.prepare("SELECT id, recipients, created_by FROM bounty_campaigns WHERE state = 'pending' ORDER BY created_at, id").all<BountyCampaignRow>()).results),

      completeCampaign: (id, sent, now) => tryD1("bounty.completeCampaign", async () => {
        await db.prepare("UPDATE bounty_campaigns SET state = 'done', sent = ?, done_at = ? WHERE id = ? AND state = 'pending'").bind(sent, now, id).run();
      }),

      listWaitingNeeds: () => tryD1("bounty.listWaitingNeeds", async () =>
        (await db.prepare(WAITING_NEEDS_SQL).all<BountyWaitingRow>()).results),

      listOpenRunSummaries: () => tryD1("bounty.listOpenRunSummaries", async () =>
        (await db.prepare("SELECT label, (SELECT COUNT(*) FROM bounty_run_members r WHERE r.run_id = u.id AND r.role = 'recruit' AND r.ended_at IS NULL) AS recruits FROM bounty_runs u WHERE state = 'open' ORDER BY created_at").all<BountyOpenRunSummaryRow>()).results),

      listOpenRuns: () => tryD1("bounty.listOpenRuns", async () =>
        (await db.prepare(OPEN_RUNS_SQL).all<BountyOpenRunRow>()).results),

      joinRun: input => Effect.asVoid(runBatch(db, "bounty.joinRun", () => [
        db.prepare("INSERT INTO bounty_run_members (run_id, member_id, role, need_key, joined_at) VALUES (?, ?, 'recruit', ?, ?)").bind(input.runId, input.memberId, input.needKey, input.now),
        db.prepare("UPDATE bounty_runs SET revision = revision + 1, updated_at = ? WHERE id = ? AND state = 'open'").bind(input.now, input.runId),
      ])),

      createGroup: input => Effect.asVoid(runBatch(db, "bounty.createGroup", () => [
        db.prepare("INSERT INTO bounty_runs (id, need_key, label, channel_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").bind(input.id, input.needKey, input.label, input.channelId, input.now, input.now),
        ...input.members.map(member => db.prepare("INSERT INTO bounty_run_members (run_id, member_id, role, need_key, joined_at) VALUES (?, ?, 'recruit', ?, ?)").bind(input.id, member.memberId, member.needKey, input.now)),
      ])),

      listRunsAwaitingMessage: () => tryD1("bounty.listRunsAwaitingMessage", async () =>
        (await db.prepare("SELECT id, channel_id, state FROM bounty_runs WHERE message_id IS NULL AND (state = 'open' OR EXISTS (SELECT 1 FROM jobs WHERE id = 'bounty-run:' || bounty_runs.id AND (result_ref IS NOT NULL OR state = 'failed')))").all<BountyAwaitingMessageRow>()).results),

      setRunMessageId: (id, messageId) => tryD1("bounty.setRunMessageId", async () => {
        await db.prepare("UPDATE bounty_runs SET message_id = ? WHERE id = ? AND message_id IS NULL").bind(messageId, id).run();
      }),

      listStaleRuns: () => tryD1("bounty.listStaleRuns", async () =>
        (await db.prepare("SELECT id, channel_id, message_id, revision FROM bounty_runs WHERE message_id IS NOT NULL AND revision > posted_revision ORDER BY updated_at LIMIT 10").all<BountyStaleRunRow>()).results),

      markPostedRevision: (id, revision) => tryD1("bounty.markPostedRevision", async () => {
        await db.prepare("UPDATE bounty_runs SET posted_revision = ? WHERE id = ? AND posted_revision < ?").bind(revision, id, revision).run();
      }),

      listRunsWithDepartedMembers: () => tryD1("bounty.listRunsWithDepartedMembers", async () =>
        (await db.prepare(DEPARTED_RUNS_SQL).all<{ readonly id: string }>()).results.map(row => row.id)),

      releaseDeparturesFromRun: (id, now, minRecruits) => Effect.asVoid(runBatch(db, "bounty.releaseDeparturesFromRun", () => [
        db.prepare(`UPDATE bounty_run_members SET ended_at = ? WHERE run_id = ? AND ended_at IS NULL
        AND member_id IN (SELECT id FROM members WHERE left_at IS NOT NULL)`).bind(now, id),
        db.prepare("UPDATE bounty_runs SET revision = revision + 1, updated_at = ? WHERE id = ? AND state = 'open'").bind(now, id),
        db.prepare(`UPDATE bounty_runs SET state = 'cancelled', closed_at = ? WHERE id = ? AND state = 'open'
        AND (SELECT COUNT(*) FROM bounty_run_members WHERE run_id = ? AND role = 'recruit' AND ended_at IS NULL) < ?`).bind(now, id, id, minRecruits),
        db.prepare(`UPDATE bounty_run_members SET ended_at = ? WHERE run_id = ? AND ended_at IS NULL
        AND EXISTS (SELECT 1 FROM bounty_runs WHERE id = ? AND state = 'cancelled')`).bind(now, id, id),
      ])),

      readActiveMember: id => tryD1("bounty.readActiveMember", () =>
        db.prepare("SELECT display_name FROM members WHERE id = ? AND left_at IS NULL").bind(id).first<{ readonly display_name: string }>()),

      readProfileCharacter: memberId => tryD1("bounty.readProfileCharacter", async () =>
        (await db.prepare("SELECT character FROM bounty_profiles WHERE member_id = ?").bind(memberId).first<{ readonly character: string }>())?.character ?? null),

      readPrimaryCharacter: memberId => tryD1("bounty.readPrimaryCharacter", () =>
        db.prepare("SELECT first_name, last_name FROM characters WHERE member_id = ? AND archived_at IS NULL ORDER BY is_main DESC, id LIMIT 1").bind(memberId).first<BountyCharacterNameRow>()),

      listMemberNeeds: memberId => tryD1("bounty.listMemberNeeds", async () =>
        (await db.prepare(MEMBER_NEEDS_SQL).bind(memberId).all<BountyMemberNeedRow>()).results),

      findOpenRunForRecruitNeed: (memberId, needKey) => tryD1("bounty.findOpenRunForRecruitNeed", async () =>
        (await db.prepare("SELECT u.id FROM bounty_runs u JOIN bounty_run_members r ON r.run_id = u.id WHERE u.state = 'open' AND r.member_id = ? AND r.need_key = ? AND r.role = 'recruit' AND r.ended_at IS NULL").bind(memberId, needKey).first<{ readonly id: string }>())?.id ?? null),

      listActiveRecruitRuns: memberId => tryD1("bounty.listActiveRecruitRuns", async () =>
        (await db.prepare("SELECT r.run_id, r.need_key FROM bounty_run_members r JOIN bounty_runs u ON u.id = r.run_id WHERE r.member_id = ? AND r.role = 'recruit' AND r.ended_at IS NULL AND u.state = 'open'").bind(memberId).all<BountyActiveRecruitRunRow>()).results),

      dropRecruitFromRun: (runId, memberId, now) => Effect.asVoid(runBatch(db, "bounty.dropRecruitFromRun", () => [
        db.prepare("UPDATE bounty_run_members SET ended_at = ? WHERE run_id = ? AND member_id = ? AND role = 'recruit' AND ended_at IS NULL AND EXISTS (SELECT 1 FROM bounty_runs WHERE id = ? AND state = 'open')").bind(now, runId, memberId, runId),
        db.prepare("UPDATE bounty_runs SET revision = revision + 1, updated_at = ? WHERE id = ? AND state = 'open' AND changes() = 1").bind(now, runId),
      ])),

      countActiveRecruits: runId => tryD1("bounty.countActiveRecruits", async () =>
        (await db.prepare("SELECT COUNT(*) AS n FROM bounty_run_members WHERE run_id = ? AND role = 'recruit' AND ended_at IS NULL").bind(runId).first<{ readonly n: number }>())?.n ?? 0),

      closeRun: input => commandBatch(db, "bounty.closeRun", input.receipt, true, guard => [
        ...(input.clearGoals ? [db.prepare(`DELETE FROM bounty_needs
          WHERE EXISTS (SELECT 1 FROM bounty_runs WHERE id = ? AND state = 'open' AND need_key = bounty_needs.need_key)
          AND member_id IN (SELECT member_id FROM bounty_run_members WHERE run_id = ? AND role = 'recruit' AND ended_at IS NULL)
          AND ${guard.sql}`).bind(input.id, input.id, ...guard.values)] : []),
        db.prepare(`UPDATE bounty_run_members SET ended_at = ? WHERE run_id = ? AND ended_at IS NULL
          AND EXISTS (SELECT 1 FROM bounty_runs WHERE id = ? AND state = 'open') AND ${guard.sql}`)
          .bind(input.now, input.id, input.id, ...guard.values),
        db.prepare(`UPDATE bounty_runs SET state = ?, closed_at = ?, revision = revision + 1, updated_at = ?
          WHERE id = ? AND state = 'open' AND ${guard.sql}`).bind(input.state, input.now, input.now, input.id, ...guard.values),
      ]),

      listNeedTimestamps: memberId => tryD1("bounty.listNeedTimestamps", async () =>
        (await db.prepare("SELECT need_key, updated_at FROM bounty_needs WHERE member_id = ?").bind(memberId).all<BountyNeedTimestampRow>()).results),

      saveProfileAndNeeds: input => commandBatch(db, "bounty.saveProfileAndNeeds", input.receipt, false, guard => [
        db.prepare(`INSERT INTO bounty_profiles (member_id, character, updated_at) SELECT ?, ?, ? WHERE ${guard.sql}
          ON CONFLICT (member_id) DO UPDATE SET character = excluded.character, updated_at = excluded.updated_at`)
          .bind(input.memberId, input.character, input.now, ...guard.values),
        db.prepare(`DELETE FROM bounty_needs WHERE member_id = ? AND ${guard.sql}`).bind(input.memberId, ...guard.values),
        ...input.goals.map((goal, index) => db.prepare(`INSERT INTO bounty_needs (member_id, slot, need_key, label, updated_at)
          SELECT ?, ?, ?, ?, ? WHERE ${guard.sql}`).bind(input.memberId, index + 1, goal.key, goal.label, goal.updatedAt, ...guard.values)),
        db.prepare(`UPDATE bounty_runs SET revision = revision + 1, updated_at = ?
          WHERE state = 'open' AND id IN (${RECRUIT_RUNS}) AND ${guard.sql}`).bind(input.now, input.memberId, ...guard.values),
      ]),

      deleteMemberNeeds: (memberId, now, minRecruits, receipt) => commandBatch(db, "bounty.deleteMemberNeeds", receipt, false, guard => [
        db.prepare(`UPDATE bounty_runs SET revision = revision + 1, updated_at = ?
          WHERE state = 'open' AND id IN (${RECRUIT_RUNS}) AND ${guard.sql}`).bind(now, memberId, ...guard.values),
        db.prepare(`UPDATE bounty_runs SET state = 'cancelled', closed_at = ?
          WHERE state = 'open' AND id IN (${RECRUIT_RUNS}) AND ${guard.sql}
          AND (SELECT COUNT(*) FROM bounty_run_members WHERE run_id = bounty_runs.id AND role = 'recruit' AND ended_at IS NULL) <= ?`)
          .bind(now, memberId, ...guard.values, minRecruits),
        db.prepare(`UPDATE bounty_run_members SET ended_at = ? WHERE ended_at IS NULL AND ${guard.sql}
          AND run_id IN (${RECRUIT_RUNS}) AND ((member_id = ? AND role = 'recruit')
            OR EXISTS (SELECT 1 FROM bounty_runs WHERE id = run_id AND state = 'cancelled'))`)
          .bind(now, ...guard.values, memberId, memberId),
        db.prepare(`DELETE FROM bounty_needs WHERE member_id = ? AND ${guard.sql}`).bind(memberId, ...guard.values),
      ]),

      readRunState: id => tryD1("bounty.readRunState", async () =>
        (await db.prepare("SELECT state FROM bounty_runs WHERE id = ?").bind(id).first<{ readonly state: string }>())?.state ?? null),

      readRunSummary: id => tryD1("bounty.readRunSummary", () =>
        db.prepare("SELECT id, label, state, revision FROM bounty_runs WHERE id = ?").bind(id).first<BountyRunSummaryRow>()),

      openParticipants: () => tryD1("bounty.openParticipants", async () =>
        (await db.prepare(OPEN_PARTICIPANTS_SQL).all<BountyOpenParticipantRow>()).results),

      readBoard: memberId => db.batch !== undefined
        ? Effect.flatMap(
          runCheckedD1BatchWith(db, "bounty.readBoard", () => [
            db.prepare(OPEN_RUNS_SQL),
            db.prepare(WAITING_NEEDS_SQL),
            db.prepare(MEMBER_NEEDS_SQL).bind(memberId),
            db.prepare(OPEN_PARTICIPANTS_SQL),
          ]),
          ([runs, waiting, mine, participants]) => tryD1Sync("bounty.readBoard", () => ({
            runs: d1BatchRows(runs).map(row => ({
              id: d1Text(row, "id"),
              need_key: d1Text(row, "need_key"),
              label: d1Text(row, "label"),
              recruits: d1Num(row, "recruits"),
            })),
            waiting: d1BatchRows(waiting).map(row => ({
              member_id: d1Text(row, "member_id"),
              need_key: d1Text(row, "need_key"),
              label: d1Text(row, "label"),
              updated_at: d1Text(row, "updated_at"),
              character: d1Text(row, "character"),
            })),
            mine: d1BatchRows(mine).map(row => ({
              need_key: d1Text(row, "need_key"),
              label: d1Text(row, "label"),
            })),
            participants: d1BatchRows(participants).map(row => ({
              run_id: d1Text(row, "run_id"),
              member_id: d1Text(row, "member_id"),
              role: readBountyRole(row),
              goal: d1OptText(row, "goal"),
            })),
          })),
        )
        : tryD1("bounty.readBoard", async () => {
          const [runs, waiting, mine, participants] = await Promise.all([
            db.prepare(OPEN_RUNS_SQL).all<BountyOpenRunRow>(),
            db.prepare(WAITING_NEEDS_SQL).all<BountyWaitingRow>(),
            db.prepare(MEMBER_NEEDS_SQL).bind(memberId).all<BountyMemberNeedRow>(),
            db.prepare(OPEN_PARTICIPANTS_SQL).all<BountyOpenParticipantRow>(),
          ]);

          return { runs: runs.results, waiting: waiting.results, mine: mine.results, participants: participants.results };
        }),

      readAgentBoard: (memberId, limit = AGENT_BOUNTY_RUN_LIMIT) => {
        const capped = Math.max(1, Math.min(20, limit));
        const fetchLimit = capped + 1;

        return Effect.flatMap(
          runCheckedD1BatchWith(db, "bounty.readAgentBoard", () => [
            db.prepare(READ_ELIGIBLE_MEMBER_SQL).bind(memberId),
            db.prepare(AGENT_OPEN_RUNS_SQL).bind(fetchLimit),
            db.prepare(AGENT_OPEN_PARTICIPANTS_SQL).bind(fetchLimit),
            db.prepare(AGENT_MEMBER_NEEDS_SQL).bind(memberId),
          ]),
          ([memberRes, runsRes, participantsRes, needsRes]) => tryD1Sync("bounty.readAgentBoard", (): BountyAgentBoardResult => {
            if (d1BatchRows(memberRes).length === 0) return { status: "not_member" };

            const allRuns = d1BatchRows(runsRes).map(row => ({
              id: d1Text(row, "id"),
              label: d1Text(row, "label"),
            }));

            const truncated = allRuns.length > capped;
            const visibleRuns = allRuns.slice(0, capped);
            const visibleIds = new Set(visibleRuns.map(run => run.id));

            const peopleByRun = new Map<string, { readonly member_id: string; readonly role: BountyRole }[]>();

            for (const row of d1BatchRows(participantsRes)) {
              const runId = d1Text(row, "run_id");

              if (!visibleIds.has(runId)) continue;
              const entry = { member_id: d1Text(row, "member_id"), role: readBountyRole(row) };
              const list = peopleByRun.get(runId);

              if (list === undefined) peopleByRun.set(runId, [entry]);
              else list.push(entry);
            }

            const runs: BountyAgentRun[] = visibleRuns.map(run => {
              const people = peopleByRun.get(run.id) ?? [];
              let recruits = 0;
              let hasTank = false;
              let hasHealer = false;
              let myRole: BountyRole | null = null;

              for (const person of people) {
                if (person.role === "recruit") recruits += 1;
                else if (person.role === "tank") hasTank = true;
                else hasHealer = true;

                if (person.member_id === memberId) myRole = person.role;
              }

              const missingRoles: ("tank" | "healer")[] = [];

              if (!hasTank) missingRoles.push("tank");

              if (!hasHealer) missingRoles.push("healer");

              return {
                text: run.label,
                recruits,
                missing_roles: missingRoles,
                my_role: myRole,
              };
            });

            const goals: BountyAgentGoal[] = d1BatchRows(needsRes).map(row => ({
              text: d1Text(row, "label"),
            }));

            return { status: "ok", runs, truncated, goals };
          }),
        );
      },

      listRunPeople: (id, closed) => tryD1("bounty.listRunPeople", async () =>
        (await db.prepare(closed ? RUN_PEOPLE_CLOSED_SQL : RUN_PEOPLE_OPEN_SQL).bind(id).all<BountyRunMemberRow>()).results),

      hasActiveRoleCharacter: (memberId, role) => tryD1("bounty.hasActiveRoleCharacter", async () =>
        await db.prepare("SELECT 1 AS ok FROM characters c JOIN members m ON m.id = c.member_id WHERE c.member_id = ? AND c.role = ? AND c.archived_at IS NULL AND m.left_at IS NULL LIMIT 1").bind(memberId, role).first<{ readonly ok: number }>() !== null),

      claimSeat: input => commandBatch(db, "bounty.claimSeat", input.receipt, true, guard => [
        db.prepare(`INSERT INTO bounty_run_members (run_id, member_id, role, need_key, joined_at)
          SELECT id, ?, ?, need_key, ? FROM bounty_runs WHERE id = ? AND state = 'open' AND ${guard.sql}`)
          .bind(input.memberId, input.role, input.now, input.runId, ...guard.values),
        db.prepare(`UPDATE bounty_runs SET revision = revision + 1, updated_at = ?
          WHERE id = ? AND state = 'open' AND changes() = 1 AND ${guard.sql}`).bind(input.now, input.runId, ...guard.values),
      ]),

      releaseSeat: (runId, memberId, now) => tryD1("bounty.releaseSeat", async () =>
        (await db.prepare("UPDATE bounty_run_members SET ended_at = ? WHERE run_id = ? AND member_id = ? AND role IN ('tank', 'healer') AND ended_at IS NULL").bind(now, runId, memberId).run()).meta.changes === 1),

      bumpRunRevision: (runId, now) => tryD1("bounty.bumpRunRevision", async () => {
        await db.prepare("UPDATE bounty_runs SET revision = revision + 1, updated_at = ? WHERE id = ?").bind(now, runId).run();
      }),

    }));
  }
}
