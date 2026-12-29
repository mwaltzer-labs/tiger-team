import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { tryD1, type D1Failed } from "./d1.ts";

export interface AddonClaim {
  readonly memberId: string;
  readonly commandId: string;
  readonly digest: string;
  readonly token: string;
  readonly claimedAt: string;
}

export interface SettleCalendarCommandInput extends AddonClaim {
  readonly outcome: "applied" | "refused";
  readonly reason: string;
  readonly message: string;
  readonly eventId: string;
  readonly result: string;
}

export interface AppliedCommand extends AddonClaim {
  readonly message: string;
}

const PENDING_CLAIM = "member_id = ? AND command_id = ? AND digest = ? AND outcome = 'pending' AND reason = ? AND created_at = ?";

function claimValues(claim: AddonClaim) {
  return [claim.memberId, claim.commandId, claim.digest, claim.token, claim.claimedAt];
}

export function commandGuard(claim: AddonClaim | undefined) {
  return claim
    ? { sql: `EXISTS (SELECT 1 FROM addon_calendar_commands WHERE ${PENDING_CLAIM})`, values: claimValues(claim) }
    : { sql: "1", values: [] };
}

export function appliedReceipt(db: D1Database, claim: AppliedCommand | undefined, guard?: { readonly sql: string; readonly values: readonly (string | number)[] }) {
  if (!claim) return [];

  return [db.prepare(`UPDATE addon_calendar_commands SET outcome = 'applied', reason = op, message = ?
    WHERE ${PENDING_CLAIM} AND ${guard?.sql ?? "1"}`)
    .bind(claim.message, ...claimValues(claim), ...guard?.values ?? [])];
}

const READ_COMMAND_SQL = "SELECT op, digest, outcome, reason, message, event_id, result, created_at FROM addon_calendar_commands WHERE member_id = ? AND command_id = ?";

const INSERT_CLAIM_SQL = `INSERT INTO addon_calendar_commands (member_id, command_id, op, digest, outcome, reason, message, event_id, result, created_at)
    VALUES (?, ?, ?, ?, 'pending', ?, '', '', '', ?) ON CONFLICT (member_id, command_id) DO NOTHING`;

const TAKEOVER_CLAIM_SQL = "UPDATE addon_calendar_commands SET reason = ?, created_at = ? WHERE member_id = ? AND command_id = ? AND digest = ? AND outcome = 'pending' AND reason = ? AND created_at = ?";

const MARK_RETRY_MOVE_SQL = "UPDATE addon_calendar_commands SET reason = 'retry_move' WHERE member_id = ? AND command_id = ? AND digest = ? AND outcome = 'pending' AND reason = ? AND created_at = ?";

const DELETE_CLAIM_SQL = "DELETE FROM addon_calendar_commands WHERE member_id = ? AND command_id = ? AND digest = ? AND outcome = 'pending' AND reason = ? AND created_at = ?";

const SETTLE_COMMAND_SQL = `UPDATE addon_calendar_commands SET outcome = ?, reason = ?, message = ?, event_id = ?, result = ?
    WHERE member_id = ? AND command_id = ? AND digest = ? AND outcome = 'pending' AND reason = ? AND created_at = ?`;

const PRUNE_COMMANDS_SQL = "DELETE FROM addon_calendar_commands WHERE created_at < ?";

export class AddonCalendarStore extends Context.Service<AddonCalendarStore, {
  readonly readCommand: (memberId: string, commandId: string) => Effect.Effect<object | null, D1Failed>;
  readonly insertCommandClaim: (memberId: string, commandId: string, op: string, digest: string, token: string, now: string) => Effect.Effect<boolean, D1Failed>;
  readonly takeoverCommandClaim: (token: string, now: string, memberId: string, commandId: string, digest: string, priorReason: string, priorCreatedAt: string) => Effect.Effect<boolean, D1Failed>;
  readonly releaseCommandClaim: (keepEditKey: boolean, memberId: string, commandId: string, digest: string, token: string, claimedAt: string) => Effect.Effect<void, D1Failed>;
  readonly settleCommand: (input: SettleCalendarCommandInput) => Effect.Effect<boolean, D1Failed>;
  readonly pruneCommands: (cutoff: string) => Effect.Effect<void, D1Failed>;
}>()("tiger/bot/AddonCalendarStore") {
  static layer(db: D1Database): Layer.Layer<AddonCalendarStore> {
    return Layer.succeed(AddonCalendarStore, AddonCalendarStore.of({
      readCommand: (memberId, commandId) => tryD1("addon-calendar.readCommand", () =>
        db.prepare(READ_COMMAND_SQL).bind(memberId, commandId).first<object>()),

      insertCommandClaim: (memberId, commandId, op, digest, token, now) => tryD1("addon-calendar.insertCommandClaim", async () =>
        (await db.prepare(INSERT_CLAIM_SQL).bind(memberId, commandId, op, digest, token, now).run()).meta.changes === 1),

      takeoverCommandClaim: (token, now, memberId, commandId, digest, priorReason, priorCreatedAt) => tryD1("addon-calendar.takeoverCommandClaim", async () =>
        (await db.prepare(TAKEOVER_CLAIM_SQL).bind(token, now, memberId, commandId, digest, priorReason, priorCreatedAt).run()).meta.changes === 1),

      releaseCommandClaim: (keepEditKey, memberId, commandId, digest, token, claimedAt) => Effect.asVoid(tryD1("addon-calendar.releaseCommandClaim", () =>
        db.prepare(keepEditKey ? MARK_RETRY_MOVE_SQL : DELETE_CLAIM_SQL).bind(memberId, commandId, digest, token, claimedAt).run())),

      settleCommand: input => tryD1("addon-calendar.settleCommand", async () =>
        (await db.prepare(SETTLE_COMMAND_SQL).bind(
          input.outcome, input.reason, input.message, input.eventId, input.result,
          input.memberId, input.commandId, input.digest, input.token, input.claimedAt,
        ).run()).meta.changes === 1),

      pruneCommands: cutoff => Effect.asVoid(tryD1("addon-calendar.pruneCommands", () =>
        db.prepare(PRUNE_COMMANDS_SQL).bind(cutoff).run())),
    }));
  }
}
