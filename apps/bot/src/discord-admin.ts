import * as Match from "effect/Match";
import { sha256Hex } from "@tiger/core/crypto";
import { DISCORD_SNOWFLAKE_PATTERN } from "@tiger/core/discord-id";
import * as Effect from "effect/Effect";
import { fitRows } from "./discord-format.ts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";
import { Snowflake } from "./capabilities/discord-id.ts";
import type { ApplicationAi } from "@tiger/core/application";
import { discordFetchWithRetry, type DiscordActionRow, type DiscordMessagePayload, type DiscordFetch, DISCORD_API } from "@tiger/core/discord";
import type { CrewEnv } from "./crew.ts";
import { type RankRoleEnv } from "./rank-role-sync.ts";
import { recoverEffectVoid } from "./background-failures.ts";

import { type AdminAuthority, discordAdminPlanSchema, describeDiscordAdmin, validateCharacterRoles, validateCallerAdminStep, validateAdminStep, applyAdminStep, type DiscordAdminPlan } from "./discord-admin-plan.ts";
import { adminDiscord, AdminHttpError, AdminPlanError, freshDiscordReads, isTransientFailure } from "./discord-admin-http.ts";
import { saveBotMessage } from "./bot-history.ts";
import { signCommandId } from "./command-context.ts";
import { undoAdminEffects } from "./discord-admin-snapshots.ts";
import { auditEntries, changeStepEntry, createsWithoutUndo, legacyOutcome, pendingFor, postPending, replyOf, summaryOf, sweepAuditOutbox, undoStepEntry } from "./audit-outbox.ts";
import { failureCode, type AuditCode } from "./audit-codes.ts";
import { syncCancelledRequests } from "./bot-request-cancel.ts";
import { FencedWrite } from "./operation-journal.ts";
import type { MemberRoleSettings } from "./member-roles.ts";
import { claimOrRetry } from "./job-retry.ts";
import type { AdminPlanStore } from "./stores/admin-plan-store.ts";
import { AdminStore, type AdminRequestRow } from "./stores/admin-store.ts";
import type { AuditOutboxStore } from "./stores/audit-outbox-store.ts";
import type { BotHistoryStore } from "./stores/bot-history-store.ts";
import { D1Failed, d1Failure as failAdmin, tryD1Sync as tryAdminSync, tryD1 as tryAdmin } from "./stores/d1.ts";
import type { DiscordAdminSnapshotStore } from "./stores/discord-admin-snapshot-store.ts";
import { JobsStore, type JobClaimListener, type JobRecord } from "./stores/jobs-store.ts";
import type { OperationJournalStore, JournalWriter } from "./stores/operation-journal-store.ts";
import type { RequestCancelStore } from "./stores/request-cancel-store.ts";
import type { RequestStore } from "./stores/request-store.ts";
import { discordFailed } from "./discord-calls.ts";

export type DiscordAdminStores = AdminPlanStore | AdminStore | AuditOutboxStore | BotHistoryStore | DiscordAdminSnapshotStore | JobsStore | OperationJournalStore | RequestCancelStore | RequestStore;

const decodeMessageId = Schema.decodeUnknownSync(Schema.Struct({ id: Snowflake }));

const decodePlan = Schema.decodeUnknownSync(discordAdminPlanSchema, strictFields);

const decodePlanOption = Schema.decodeUnknownOption(discordAdminPlanSchema, strictFields);

const decodeSnapshotKind = Schema.decodeUnknownSync(Schema.Struct({ kind: Schema.String }));

const messageJobPayloadSchema = Schema.Struct({ message_id: Snowflake });

const decodeMessageJobPayloadStrict = Schema.decodeUnknownSync(messageJobPayloadSchema, strictFields);

const decodeMessageJobPayload = Schema.decodeUnknownSync(messageJobPayloadSchema);

export interface DiscordAdminEnv extends RankRoleEnv, MemberRoleSettings, Pick<CrewEnv, "DISCORD_CREW_ROLE_IDS"> {
  readonly AI: ApplicationAi;
  readonly AI_GATEWAY_NAME: string;
  readonly DISCORD_APPLICATION_ID?: string;
  readonly FORM_SECRET?: string;
  readonly DISCORD_OFFICERS_CHANNEL_ID?: string;
  readonly DISCORD_BOT_LOG_CHANNEL_ID?: string;
  readonly JOBS?: { send(input: { readonly id: string }): Promise<void> };
}

const actor = { member_id: "discord-admin" };

const APPLY_KIND = "discord_admin_apply";

const CONTROLS_KIND = "discord_admin_controls";

function enqueueAdminJob(env: Pick<DiscordAdminEnv, "JOBS">, key: string, kind: string, payload: { message_id: string } | { channel_id: string; message: DiscordMessagePayload }, now: string, operation: string) {
  return Effect.gen(function* () {
    const jobs = yield* JobsStore;
    const created = yield* jobs.create(actor, { id: key, job_key: key, kind, payload: JSON.stringify(payload), now });
    const queue = env.JOBS;

    if (queue && (created.created || created.job.state === "created")) yield* tryAdmin(operation, () => queue.send({ id: key }));
  });
}

function queuePost(env: Pick<DiscordAdminEnv, "JOBS">, key: string, channel: string, message: DiscordMessagePayload, now: string): Effect.Effect<void, D1Failed, JobsStore> {
  return enqueueAdminJob(env, key, "raid_command_post", { channel_id: channel, message }, now, "discord-admin.queuePost.send");
}

export function queueApply(env: Pick<DiscordAdminEnv, "JOBS">, id: string, now: string): Effect.Effect<void, D1Failed, JobsStore> {
  return enqueueAdminJob(env, `discord-admin:${id}`, APPLY_KIND, { message_id: id }, now, "discord-admin.queueApply.send");
}

export function approveDiscordAdminPlan(input: { readonly message_id: string; readonly requester_id: string; readonly channel_id: string; readonly created_at: string }, plan: DiscordAdminPlan): Effect.Effect<void, D1Failed, AdminStore> {
  const operation = JSON.stringify(plan);
  const expiresAt = new Date(Date.parse(input.created_at) + 86_400_000).toISOString();

  return Effect.flatMap(AdminStore, store =>
    store.approvePlan({ messageId: input.message_id, requesterId: input.requester_id, channelId: input.channel_id, operation, createdAt: input.created_at, expiresAt }));
}

export function prepareDiscordUndo(env: Pick<DiscordAdminEnv, "JOBS">, input: { message_id: string; requester_id: string; channel_id: string; created_at: string; undo_reply_id: string }): Effect.Effect<"pending" | { readonly reason: string }, D1Failed, AdminStore> {
  if (!env.JOBS) return Effect.succeed({ reason: "Discord admin is not configured. Ask the GM to check it." });

  return Effect.gen(function* () {
    const store = yield* AdminStore;

    if (!(yield* store.isActiveOfficer(input.requester_id))) return { reason: "Only an active officer or the GM can undo a change." };
    const existing = yield* store.requestExists(input.message_id);

    if (existing) return "pending";

    const original = yield* store.readRequestByReply(input.undo_reply_id, input.channel_id);

    if (!original) return { reason: "I could not find a completed Discord change to undo." };

    if (original.undo_of) return { reason: "I cannot undo an undo. Ask for the change again." };

    if (!["applied", "failed"].includes(original.state) || !original.completed_at) return { reason: "That change has not finished. Wait for its result." };

    if (Date.parse(input.created_at) - Date.parse(original.completed_at) >= 7 * 86_400_000) return { reason: "That change is more than seven days old. I cannot undo it." };

    const inserted = yield* store.insertUndoRequest({ messageId: input.message_id, requesterId: input.requester_id, channelId: input.channel_id, operation: original.operation, createdAt: input.created_at, expiresAt: new Date(Date.parse(original.completed_at ?? "") + 7 * 86_400_000).toISOString(), undoOf: original.message_id });

    return inserted ? "pending" : { reason: "That change already has an undo request." };
  });
}

function adminCardEmbeds(plan: DiscordAdminPlan) {
  return plan.steps.map((step, index) => ({ title: `Change ${index + 1}`, description: describeDiscordAdmin({ kind: "operations", steps: [step] }).slice(3).replace(/[\\`*_~|<>]/gu, "\\$&") }));
}

function acknowledge<R>(env: DiscordAdminEnv, transport: DiscordFetch<R>, row: AdminRequestRow): Effect.Effect<void, D1Failed, AdminStore | BotHistoryStore | R> {
  return Effect.gen(function* () {
    const store = yield* AdminStore;
    const currentReplyId = yield* store.readBotRequestReplyId(row.message_id);

    if (currentReplyId !== null && DISCORD_SNOWFLAKE_PATTERN.test(currentReplyId)) return;

    const nonce = yield* tryAdmin("discord-admin.acknowledge", () => sha256Hex(`discord-admin-ack:${row.message_id}`, 12));

    const response = yield* discordFetchWithRetry(transport, `${DISCORD_API}/channels/${row.channel_id}/messages`, {
      method: "POST", headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ content: `<@${row.requester_id}> Got it. Making the change now.`, allowed_mentions: { parse: [], users: [row.requester_id] }, nonce, enforce_nonce: true, message_reference: { message_id: row.message_id, fail_if_not_exists: false } }),
    }).pipe(discordFailed("discord-admin.acknowledge"));

    if (!response.ok) return yield* Effect.fail(failAdmin("discord-admin.acknowledge", new AdminHttpError(response.status)));
    const posted = yield* tryAdmin("discord-admin.acknowledge", async () => decodeMessageId(await response.json()));

    yield* saveBotMessage({ id: posted.id, channel: row.channel_id, author: env.DISCORD_APPLICATION_ID ?? "bot", direction: "posted", content: "Got it. Making the change now.", reference: row.message_id, now: new Date().toISOString() });
    yield* store.setBotRequestReplyId(row.message_id, posted.id);
  });
}

const recoveryAuthority = (id: string, step: DiscordAdminPlan["steps"][number], index: number): Effect.Effect<AdminAuthority, D1Failed, AdminStore> =>
  step.operation.kind === "channel_permissions"
    ? Effect.flatMap(AdminStore, store => Effect.map(store.isAgentStep(id, index), agent => agent ? "officer" : "caller"))
    : Effect.succeed("caller");

function applyPlan(env: DiscordAdminEnv, transport: DiscordFetch, row: AdminRequestRow, plan: DiscordAdminPlan, now: string, token: string): Effect.Effect<void, D1Failed, DiscordAdminStores> {
  return Effect.gen(function* () {
    const store = yield* AdminStore;
    const writer: JournalWriter = { token };

    const guard: Effect.Effect<void, D1Failed, AdminStore> =
      Effect.gen(function* () {
        if (!row.confirmed_by || row.confirmed_by !== row.requester_id) {
          return yield* Effect.fail(failAdmin("discord-admin.guard", new AdminPlanError("The approval does not belong to the requester.")));
        }

        const confirmedBy = row.confirmed_by;
        const nowMs = Date.now();
        const held = yield* store.renewOfficerLock(token, confirmedBy, nowMs + 120_000, nowMs);

        if (held) return;

        if (!(yield* store.lockOwned(token, Date.now()))) return yield* Effect.fail(failAdmin("discord-admin.guard", new FencedWrite()));

        return yield* Effect.fail(failAdmin("discord-admin.guard", new AdminPlanError("I could not confirm that you are still an officer, so I stopped.")));
      });

    if (row.undo_of) {
      yield* applyUndo(env, transport, row, plan, now, guard, writer, {});

      return;
    }

    yield* guard;

    for (const [index, step] of plan.steps.entries()) {
      const fresh = [...step.channels, ...step.roles].every(target => !target.id.startsWith("new:"));
      const previous = yield* store.readStepState(row.message_id, index);

      if (fresh && previous !== "done") {
        const authority = yield* recoveryAuthority(row.message_id, step, index);

        yield* validateAdminStep(env, transport, step, authority === "officer").pipe(discordFailed("discord-admin.validateAdminStep"));
        yield* validateCallerAdminStep(env, transport, step, row.requester_id, authority);
      }
    }

    yield* acknowledge(env, transport, row);

    for (const [index, savedStep] of plan.steps.entries()) {
      const completed = yield* store.listDoneSteps(row.message_id);

      const resolveTarget = (target: { id: string; name: string }) => {
        if (!target.id.startsWith("new:")) return target;
        const resource = completed.find(done => done.step === Number(target.id.slice(4)))?.resource_id;

        if (!resource) throw new AdminPlanError("An earlier operation did not create the target.");

        return { ...target, id: resource };
      };

      const step = yield* tryAdminSync("discord-admin.resolveStepTargets", () => ({ ...savedStep, channels: savedStep.channels.map(resolveTarget), roles: savedStep.roles.map(resolveTarget) }));
      const previous = yield* store.readStepState(row.message_id, index);

      if (previous === "done") continue;
      const once = step.operation.kind === "channel_create" || step.operation.kind === "role_create";

      const authority = yield* recoveryAuthority(row.message_id, step, index);

      yield* guard;
      yield* validateAdminStep(env, transport, step, authority === "officer").pipe(discordFailed("discord-admin.validateAdminStep"));
      yield* validateCallerAdminStep(env, transport, step, row.requester_id, authority);
      yield* store.insertStepRunning(row.message_id, index);

      const resource = yield* applyAdminStep(env, transport, step, { message: row.message_id, index, officer: row.confirmed_by ?? "", now: row.decided_at ?? now, guard, writer, authority }).pipe(
        Effect.catch(failure => Effect.gen(function* () {
          if (once && failure.cause instanceof AdminHttpError && failure.cause.status === 429) yield* store.deleteStep(row.message_id, index);

          return yield* Effect.fail(failure);
        })),
      );

      const entry = yield* changeStepEntry({ row, plan, step: index, resource });
      const outcome = yield* store.completeStep({ messageId: row.message_id, step: index, resource, entry, now, writer });

      if (outcome === "batch_required") return yield* Effect.fail(failAdmin("discord-admin.completeStep", new AdminPlanError("D1 batch support is required.")));

      if (outcome !== "completed") return yield* Effect.fail(failAdmin("discord-admin.completeStep", new FencedWrite()));
    }

    const { entries } = yield* auditEntries({ row, plan, undo: false });

    const saved = plan.steps.some(step => step.owner !== undefined) ? "Role choices saved. Discord will match on the next role check." : "Discord settings saved.";
    const unchecked = (yield* createsWithoutUndo(row.message_id, plan)) ? " I found a new channel or role again after a lost answer, and I could not confirm its first state. Undo is not available for it." : "";

    const settled = yield* store.settleApplied({ messageId: row.message_id, result: `${saved}${unchecked}`, now, entries, writer });

    if (settled === "batch_required") return yield* Effect.fail(failAdmin("discord-admin.settleApplied", new AdminPlanError("D1 batch support is required.")));

    if (settled !== "completed") return yield* Effect.fail(failAdmin("discord-admin.settleApplied", new FencedWrite()));
  });
}

export function settleFailed(row: Pick<AdminRequestRow, "message_id" | "requester_id" | "operation" | "undo_of">, input: { readonly result: string; readonly code: AuditCode; readonly now: string; readonly writer?: JournalWriter }): Effect.Effect<boolean, D1Failed, AdminStore | AuditOutboxStore> {
  return Effect.gen(function* () {
    const plan = yield* tryAdminSync("discord-admin.decodePlan", () => decodePlanOption(JSON.parse(row.operation)));
    const batch = Option.isSome(plan) ? yield* auditEntries({ row, plan: plan.value, undo: row.undo_of !== null, failure: input.code }) : { entries: [], markFailures: false };

    const outcome = yield* Effect.flatMap(AdminStore, store =>
      store.settleFailed({ messageId: row.message_id, result: input.result, now: input.now, writer: input.writer, entries: batch.entries, markFailures: batch.markFailures }));

    if (outcome === "batch_required") return yield* Effect.fail(failAdmin("discord-admin.settleFailed", new AdminPlanError("D1 batch support is required.")));

    return outcome === "completed";
  });
}

export interface UndoOptions {
  readonly quiet?: boolean;
  readonly authority?: AdminAuthority;
}

export function applyUndo<R>(env: DiscordAdminEnv, transport: DiscordFetch<R>, row: AdminRequestRow, plan: DiscordAdminPlan, now: string, guard: Effect.Effect<void, D1Failed, AdminStore>, writer: JournalWriter, options: UndoOptions = {}): Effect.Effect<void, D1Failed, DiscordAdminStores | R> {
  return Effect.gen(function* () {
    const store = yield* AdminStore;
    const fresh = freshDiscordReads(transport);
    const original = yield* store.readUndoOriginal(row.undo_of);

    if (!original || original.undo_of) return yield* Effect.fail(failAdmin("discord-admin.applyUndo", new AdminPlanError("I cannot undo an undo. Ask for the change again.")));

    if (!original.completed_at || Date.parse(now) - Date.parse(original.completed_at) >= 7 * 86_400_000) {
      return yield* Effect.fail(failAdmin("discord-admin.applyUndo", new AdminPlanError("That change is more than seven days old. I cannot undo it.", "too_old")));
    }

    yield* guard;

    if (options.quiet !== true) yield* acknowledge(env, fresh, row);
    const results: string[] = [];
    const started = yield* store.listStartedSteps(row.undo_of);
    const doneSteps = started.filter(step => step.state === "done");

    for (let index = plan.steps.length - 1; index >= 0; index--) {
      const effects = yield* store.listStepEffects(row.undo_of, index);
      const saved = yield* store.readDoneStepResult(row.message_id, index);

      if (saved) { results.push(saved.result ?? ""); continue; }

      const stepOutcome = yield* Effect.gen(function* () {
        if (!started.some(step => step.step === index)) return yield* Effect.fail(failAdmin("discord-admin.applyUndo", new AdminPlanError("This change did not run.", "not_run")));

        if (effects.length === 0) return yield* Effect.fail(failAdmin("discord-admin.applyUndo", new AdminPlanError("No saved values are available. Skipped this step.", "no_saved_values")));
        const originalStep = plan.steps[index];

        if (!originalStep) return yield* Effect.fail(failAdmin("discord-admin.applyUndo", new AdminPlanError("The old step is missing.")));
        const resolve = (target: { id: string; name: string }) => ({ ...target, id: target.id.startsWith("new:") ? doneSteps.find(done => done.step === Number(target.id.slice(4)))?.resource_id ?? target.id : target.id });
        yield* guard;
        let undoStep = { ...originalStep, channels: originalStep.channels.map(resolve), roles: originalStep.roles.map(resolve) };

        if (originalStep.operation.kind !== "member_roles") yield* validateAdminStep(env, fresh, undoStep, options.authority === "officer").pipe(discordFailed("discord-admin.validateAdminStep"));

        if (originalStep.operation.kind === "channel_create" || originalStep.operation.kind === "role_create") {
          const resource = doneSteps.find(done => done.step === index)?.resource_id;

          if (!resource) return yield* Effect.fail(failAdmin("discord-admin.applyUndo", new AdminPlanError("The created resource has an unknown result. Skipped this step.", "unknown_result")));
          undoStep = { ...originalStep, operation: originalStep.operation.kind === "channel_create" ? { kind: "channel_delete", channel: originalStep.operation.name } : { kind: "role_delete", role: originalStep.operation.name }, channels: originalStep.operation.kind === "channel_create" ? [{ id: resource, name: originalStep.operation.name }] : [], roles: originalStep.operation.kind === "role_create" ? [{ id: resource, name: originalStep.operation.name }] : [] };
          yield* validateAdminStep(env, fresh, undoStep).pipe(discordFailed("discord-admin.validateAdminStep"));
        }

        const undoGuard = (roleMode?: "give" | "remove", character?: { readonly class: string; readonly role: string }): Effect.Effect<void, D1Failed, AdminPlanStore | AdminStore | R> =>
          Effect.gen(function* () {
            yield* guard;
            const restore = roleMode !== undefined && undoStep.operation.kind === "member_roles" ? { ...undoStep, operation: { ...undoStep.operation, mode: roleMode } } : undoStep;
            yield* validateAdminStep(env, fresh, restore, options.authority === "officer").pipe(discordFailed("discord-admin.validateAdminStep"));
            yield* validateCallerAdminStep(env, fresh, restore, row.requester_id, options.authority);

            if (character !== undefined) yield* validateCharacterRoles(env, fresh, restore, character, row.requester_id, options.authority);
          });

        return yield* undoAdminEffects(env, fresh, row.message_id, effects, undoGuard, writer);
      }).pipe(
        Effect.catch(failure => {
          const error = failure.cause;

          if (error instanceof AdminPlanError || (error instanceof AdminHttpError && error.status === 404)) {
            return Effect.succeed({
              text: error instanceof AdminPlanError ? error.message : "The target no longer exists. Skipped this step.",
              code: failureCode(error),
            });
          }

          return Effect.fail(failure);
        }),
      );

      const { text: result, code } = stepOutcome;
      const line = `Change ${index + 1}: ${result}`;

      if (!store.supportsBatch) return yield* Effect.fail(failAdmin("discord-admin.applyUndo", new AdminPlanError("D1 batch support is required.")));
      const entry = yield* undoStepEntry({ row, plan, step: index, code });
      const marked = yield* store.completeUndoStep({ messageId: row.message_id, step: index, line, entry, now, writer });

      if (marked === "batch_required") return yield* Effect.fail(failAdmin("discord-admin.applyUndo", new AdminPlanError("D1 batch support is required.")));

      if (marked !== "completed") return yield* Effect.fail(failAdmin("discord-admin.applyUndo", new FencedWrite()));
      results.push(line);
    }

    const summary = results.length === 1 ? (results[0] ?? "").replace(/^Change 1: /u, "") : results.join("\n");
    const whose = original.requester_id === row.requester_id ? "" : ` by <@${original.requester_id}>`;
    const undone = yield* store.hasAnyUndoneEffect(row.message_id);
    const { entries } = yield* auditEntries({ row, plan, undo: true });
    const settled = yield* store.settleApplied({ messageId: row.message_id, result: `${undone ? "Undid" : "Nothing was undone in"} the change${whose}. ${summary}`, now, entries, writer });

    if (settled === "batch_required") return yield* Effect.fail(failAdmin("discord-admin.applyUndo", new AdminPlanError("D1 batch support is required.")));

    if (settled !== "completed") return yield* Effect.fail(failAdmin("discord-admin.applyUndo", new FencedWrite()));
  });
}

function adminResultMessage(env: Pick<DiscordAdminEnv, "FORM_SECRET">, row: Pick<AdminRequestRow, "message_id" | "requester_id" | "state" | "result" | "undo_of" | "operation">): Effect.Effect<{ readonly content: string; readonly components: readonly DiscordActionRow[]; readonly embeds: readonly { readonly title: string; readonly description: string }[]; readonly allowed_mentions: { readonly parse: readonly never[]; readonly users: readonly string[] } }, D1Failed, AdminStore> {
  return Effect.gen(function* () {
    const store = yield* AdminStore;
    const plan = yield* tryAdminSync("discord-admin.decodePlan", () => decodePlan(JSON.parse(row.operation)));

    const content = Match.value(row.state).pipe(
      Match.when("applied", () => row.undo_of ? row.result ?? "The Undo check finished." : `Done. ${row.result ?? ""}`),
      Match.when("rejected", () => "An officer rejected that Discord request."),
      Match.when("expired", () => "That Discord request expired after 24 hours. Ask again if it is still needed."),
      Match.orElse(() => `I could not finish that Discord change. ${row.result ?? "Some settings may have changed."}`),
    );

    const snapshots = yield* store.listDoneEffectSnapshots(row.message_id);
    const reversible = yield* tryAdminSync("discord-admin.decodeSnapshots", () => snapshots.some(snapshot => decodeSnapshotKind(JSON.parse(snapshot)).kind !== "irreversible"));
    const ended = yield* store.jobExists(`discord-admin-controls:${row.message_id}`);

    const secret = env.FORM_SECRET;

    const components: DiscordActionRow[] = row.state === "applied" && !row.undo_of && reversible && !ended && secret
      ? [{ type: 1, components: [{ type: 2, style: 2, label: "Undo", custom_id: yield* tryAdmin("discord-admin.signUndo", () => signCommandId("request", "undo", row.message_id, secret)) }] }]
      : [];

    return { components, content: `<@${row.requester_id}> ${content}`.trim(), embeds: ["applied", "failed"].includes(row.state) && !row.undo_of ? adminCardEmbeds(plan) : [], allowed_mentions: { parse: [], users: [row.requester_id] } };
  });
}

function deliverResult(env: DiscordAdminEnv, transport: DiscordFetch, row: AdminRequestRow, now: string): Effect.Effect<void, D1Failed, AdminStore | BotHistoryStore | JobsStore> {
  return Effect.gen(function* () {
    const store = yield* AdminStore;
    const key = `discord-admin-reply:${row.message_id}`;
    const message = yield* adminResultMessage(env, row);
    const content = message.content.replace(`<@${row.requester_id}> `, "");
    const ackReplyId = yield* store.readBotRequestReplyId(row.message_id);

    const edited = ackReplyId !== null && DISCORD_SNOWFLAKE_PATTERN.test(ackReplyId)
      ? yield* discordFetchWithRetry(transport, `${DISCORD_API}/channels/${row.channel_id}/messages/${ackReplyId}`, {
        method: "PATCH", headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify(message),
      }).pipe(discordFailed("discord-admin.deliverResult.patch"))
      : null;

    if (edited !== null && !edited.ok && edited.status !== 404) return yield* Effect.fail(failAdmin("discord-admin.deliverResult", new AdminHttpError(edited.status)));

    if (edited?.ok && ackReplyId !== null) yield* saveBotMessage({ id: ackReplyId, channel: row.channel_id, author: env.DISCORD_APPLICATION_ID ?? "bot", direction: "posted", content, reference: row.message_id, now });

    if (edited === null || !edited.ok) yield* queuePost(env, key, row.channel_id, message, now);
    yield* store.setReplyJobId(row.message_id, key);
    yield* queueAdminLog(env, row, now);
  });
}

function queueAdminLog(env: Pick<DiscordAdminEnv, "DISCORD_BOT_LOG_CHANNEL_ID" | "JOBS">, row: AdminRequestRow, now: string): Effect.Effect<void, D1Failed, AdminStore | JobsStore> {
  if (!env.DISCORD_BOT_LOG_CHANNEL_ID || row.completed_at === null || (row.state !== "applied" && row.state !== "failed")) return Effect.void;

  return Effect.gen(function* () {
    const key = `discord-admin-log:${row.message_id}`;
    yield* enqueueAdminJob(env, key, "discord_admin_log", { message_id: row.message_id }, now, "discord-admin.queueAdminLog.send");
    yield* Effect.flatMap(AdminStore, store => store.setLogJobId(row.message_id, key));
  });
}

export function failureResult(id: string, detail: string, options: { readonly undo: boolean }): Effect.Effect<string, D1Failed, AdminStore> {
  return Effect.map(Effect.flatMap(AdminStore, store => store.readFailureSteps(id)), counts => {
    const done = new Set(counts.done);
    const confirmed = new Set(counts.confirmed);
    const unconfirmed = new Set(counts.unconfirmed);

    const changed = [...confirmed].filter(step => !done.has(step)).sort((x, y) => x - y);
    const unknown = [...unconfirmed].filter(step => !done.has(step)).sort((x, y) => x - y);

    if (done.size === 0 && changed.length === 0 && unknown.length === 0) return `Nothing was changed. ${detail}`;
    const list = (values: readonly number[]) => values.map(step => step + 1).join(", ");

    return [
      done.size > 0 ? `Done: change ${list([...done].sort((x, y) => x - y))}.` : "",
      changed.length > 0 ? `Change ${list(changed)} changed some settings before it stopped.` : "",
      unknown.length > 0 ? `Change ${list(unknown)} may have changed settings; I could not confirm the result.` : "",
      detail,
      "Later changes did not run.",
      unknown.length > 0 ? "Check Discord first." : "",
      options.undo ? "" : "Reply undo to check which changes can be reversed.",
    ].filter(Boolean).join(" ");
  });
}

export function processDiscordAdminJob(job: JobRecord, env: DiscordAdminEnv, transport: DiscordFetch, clock: () => Date = () => new Date(), onClaim?: JobClaimListener): Effect.Effect<boolean, D1Failed, DiscordAdminStores> {
  if (job.kind === CONTROLS_KIND) return clearUndoControls(job, env, transport, clock, onClaim);

  if (job.kind === "discord_admin_log") return processAdminLog(job, env, clock, onClaim);

  if (job.kind !== APPLY_KIND) return Effect.succeed(false);

  return Effect.gen(function* () {
    const store = yield* AdminStore;
    const jobs = yield* JobsStore;
    const now = yield* tryAdminSync("discord-admin.clock", () => clock().toISOString());
    const working = yield* claimOrRetry(actor, { id: job.id, now, stale_after_ms: 120_000 }, onClaim);

    if (working === null) return true;
    const { message_id: id } = yield* tryAdminSync("discord-admin.decodeJobPayload", () => decodeMessageJobPayloadStrict(JSON.parse(working.payload)));
    const token = crypto.randomUUID();
    const lockNow = Date.now();
    const locked = yield* store.acquireLock(token, lockNow + 120_000, lockNow);

    if (!locked) return yield* Effect.fail(failAdmin("discord-admin.acquireLock", new Error("Another Discord admin request is running")));

    const bodyExit = yield* Effect.exit(Effect.gen(function* () {
      const row = yield* store.readRequest(id);

      if (row === null) return yield* Effect.fail(failAdmin("discord-admin.readRequest", new Error("Admin audit row is missing")));

      if (row.state === "applying") {
        yield* Effect.gen(function* () {
          const plan = yield* tryAdminSync("discord-admin.decodePlan", () => decodePlan(JSON.parse(row.operation)));
          yield* applyPlan(env, transport, row, plan, now, token);
        }).pipe(
          Effect.catch(failure => Effect.gen(function* () {
            const error = failure.cause;

            if (!(error instanceof AdminPlanError || error instanceof AdminHttpError) || isTransientFailure(error)) return yield* Effect.fail(failure);

            const reason = error instanceof AdminHttpError ? error.plain : error.message;
            const closed = yield* settleFailed(row, { result: yield* failureResult(id, reason, { undo: row.undo_of !== null }), code: failureCode(error), now, writer: { token } });

            if (!closed) return yield* Effect.fail(failAdmin("discord-admin.settleFailed", new FencedWrite()));
          })),
        );
      }

      const final = yield* store.readRequest(id);

      if (final !== null && final.state !== "pending" && final.state !== "applying") yield* deliverResult(env, transport, final, now);

      if (final?.undo_of && final.state === "applied") yield* queueEndedUndoControls(env, now, final.undo_of);
      yield* jobs.complete(actor, { id: working.id, attempt: working.lease, now });
    }).pipe(Effect.onInterrupt(() => recoverEffectVoid("discord_admin_recovery", "release_lock_on_interrupt", store.releaseLock(token)))));

    yield* store.releaseLock(token);
    yield* bodyExit;

    return true;
  });
}

function queueEndedUndoControls(env: Pick<DiscordAdminEnv, "JOBS">, now: string, original: string | undefined): Effect.Effect<void, D1Failed, AdminStore | JobsStore> {
  return Effect.gen(function* () {
    const before = new Date(Date.parse(now) - 7 * 86_400_000).toISOString();
    const messageIds = yield* Effect.flatMap(AdminStore, store => store.listEndedUndoControlIds(original ?? null, before));

    for (const messageId of messageIds) {
      const key = `discord-admin-controls:${messageId}`;
      yield* enqueueAdminJob(env, key, CONTROLS_KIND, { message_id: messageId }, now, "discord-admin.queueEndedUndoControls.send");
    }
  });
}

function clearUndoControls(job: JobRecord, env: DiscordAdminEnv, transport: DiscordFetch, clock: () => Date, onClaim?: JobClaimListener): Effect.Effect<boolean, D1Failed, AdminStore | JobsStore> {
  return Effect.gen(function* () {
    const jobs = yield* JobsStore;
    const now = yield* tryAdminSync("discord-admin.clock", () => clock().toISOString());
    const working = yield* jobs.claim(actor, { id: job.id, now, stale_after_ms: 120_000 }, onClaim);

    if (!working) return true;
    const id = (yield* tryAdminSync("discord-admin.decodeJobPayload", () => decodeMessageJobPayload(JSON.parse(working.payload)))).message_id;
    const row = yield* Effect.flatMap(AdminStore, store => store.readBotRequestChannelAndReply(id));

    if (row?.reply_id && DISCORD_SNOWFLAKE_PATTERN.test(row.reply_id)) {
      yield* adminDiscord(env, transport, `/channels/${row.channel_id}/messages/${row.reply_id}`, "PATCH", { components: [], allowed_mentions: { parse: [] } }).pipe(
        discordFailed("discord-admin.clearUndoControls"),
        Effect.catch(failure => failure.cause instanceof AdminHttpError && failure.cause.status === 404 ? Effect.void : Effect.fail(failure)),
      );
    }

    yield* jobs.complete(actor, { id: working.id, attempt: working.lease, now });

    return true;
  });
}

export function runDiscordAdminMaintenance(env: DiscordAdminEnv, now: string, transport: DiscordFetch): Effect.Effect<void, D1Failed, DiscordAdminStores> {
  return Effect.gen(function* () {
    const store = yield* AdminStore;
    const jobs = yield* JobsStore;
    yield* syncCancelledRequests(env, transport, null);
    yield* queueEndedUndoControls(env, now, undefined);
    yield* store.expirePendingRequests(now);
    yield* sweepAuditOutbox(env, now);

    const rows = yield* store.listPendingDeliveryRequests(env.DISCORD_BOT_LOG_CHANNEL_ID ?? null);

    for (const row of rows) {
      if (row.reply_job_id !== null) {
        yield* queueAdminLog(env, row, now);
        continue;
      }

      const key = `discord-admin:${row.message_id}`;
      const job = yield* jobs.get(actor, { id: key });

      if (job?.state === "failed") {
        yield* settleFailed(row, { result: "Queue delivery limit reached; some settings may have changed.", code: "unknown_result", now });
        const final = yield* store.readRequest(row.message_id);

        if (final !== null) yield* deliverResult(env, transport, final, now);
        continue;
      }

      yield* queueApply(env, row.message_id, now);

      if (env.JOBS && job !== null && (job.state === "created" || job.state === "enqueued" || (job.state === "running" && Date.parse(job.updated_at) <= Date.parse(now) - 120_000))) {
        const queue = env.JOBS;
        yield* tryAdmin("discord-admin.maintenance.send", () => queue.send({ id: key }));
      }
    }

    yield* recoverLegacyAdminLogs(env, now);
  });
}

const ADMIN_LOG_LEASE_MS = 120_000;

function recoverLegacyAdminLogs(env: Pick<DiscordAdminEnv, "DISCORD_BOT_LOG_CHANNEL_ID" | "JOBS">, now: string): Effect.Effect<void, D1Failed, AdminStore | JobsStore> {
  if (!env.DISCORD_BOT_LOG_CHANNEL_ID) return Effect.void;

  return Effect.gen(function* () {
    const staleBefore = new Date(Date.parse(now) - ADMIN_LOG_LEASE_MS).toISOString();
    const jobs = yield* JobsStore;
    const rows = yield* Effect.flatMap(AdminStore, store => store.listLegacyAdminLogRecovery());

    for (const row of rows) {
      if (row.post_id !== null && row.post_kind === "raid_command_post" && row.post_state === "failed" && (row.post_result_ref === null || row.post_result_ref.length === 0)) {
        const reopened = yield* jobs.reopen(actor, { id: row.post_id, now, notBefore: staleBefore });

        if (reopened !== null && env.JOBS) {
          const queue = env.JOBS;
          const postId = row.post_id;
          yield* tryAdmin("discord-admin.recoverLegacy.send", () => queue.send({ id: postId }));
        }

        continue;
      }

      if (row.post_id === null && row.log_id !== null && env.JOBS && row.log_updated_at !== null && Date.parse(row.log_updated_at) <= Date.parse(staleBefore)) {
        const queue = env.JOBS;
        const logId = row.log_id;
        yield* tryAdmin("discord-admin.recoverLegacy.send", () => queue.send({ id: logId }));
      }
    }
  });
}

function queueLegacySummary(env: Pick<DiscordAdminEnv, "DISCORD_BOT_LOG_CHANNEL_ID" | "JOBS">, row: AdminRequestRow, logJobId: string, replyLink: string | null, now: string): Effect.Effect<void, D1Failed, AdminStore | JobsStore> {
  if (!env.DISCORD_BOT_LOG_CHANNEL_ID) return Effect.void;
  const channelId = env.DISCORD_BOT_LOG_CHANNEL_ID;

  return Effect.gen(function* () {
    const plan = yield* tryAdminSync("discord-admin.decodePlan", () => decodePlan(JSON.parse(row.operation)));
    const summary = fitRows(plan.steps.map((step, index) => `${index + 1}. ${summaryOf(step)}`), 600);
    const restored = row.undo_of !== null && (yield* Effect.flatMap(AdminStore, store => store.hasAnyUndoneEffect(row.message_id)));
    const outcome = legacyOutcome({ kind: row.undo_of === null ? "change" : "undo", failed: row.state === "failed", restored, ownerChange: plan.steps.some(step => step.owner !== undefined) });

    yield* queuePost(env, `${logJobId}:post`, channelId, {
      content: `<@${row.requester_id}> · ${outcome}\n${row.undo_of ? "**Undo**\n" : ""}${summary}${replyLink === null ? "" : `\n${replyLink}`}`,
      allowed_mentions: { parse: [] },
    }, now);
  });
}

function processAdminLog(job: JobRecord, env: DiscordAdminEnv, clock: () => Date, onClaim?: JobClaimListener): Effect.Effect<boolean, D1Failed, AdminStore | AuditOutboxStore | JobsStore | RequestStore> {
  return Effect.gen(function* () {
    const store = yield* AdminStore;
    const jobs = yield* JobsStore;
    const now = yield* tryAdminSync("discord-admin.clock", () => clock().toISOString());
    const working = yield* jobs.claim(actor, { id: job.id, now, stale_after_ms: ADMIN_LOG_LEASE_MS }, onClaim);

    if (!working) return true;
    const id = (yield* tryAdminSync("discord-admin.decodeJobPayload", () => decodeMessageJobPayload(JSON.parse(working.payload)))).message_id;
    const row = yield* store.readRequest(id);

    if (!row || !env.DISCORD_BOT_LOG_CHANNEL_ID) return yield* Effect.fail(failAdmin("discord-admin.processAdminLog", new AdminPlanError("The admin log is not configured.")));

    const reply = yield* replyOf(env, id);

    if (reply === "wait") return yield* Effect.fail(failAdmin("discord-admin.processAdminLog", new Error("The admin reply is not available yet")));
    const link = reply?.link ?? null;

    if (reply !== null) yield* store.setBotRequestReplyId(id, reply.id);
    const entries = yield* pendingFor(id);
    const written = yield* store.hasAuditOutboxRow(id);

    if (written) yield* postPending(env, entries, link, now);
    else yield* queueLegacySummary(env, row, job.id, link, now);

    yield* jobs.complete(actor, { id: working.id, attempt: working.lease, now });

    return true;
  });
}
