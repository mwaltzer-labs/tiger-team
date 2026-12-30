import { AuditOutboxStore } from "./stores/audit-outbox-store.ts";
import { findLeaseLost } from "./capabilities/lease.ts";
import type { DiscordFetch } from "@tiger/core/discord";
import type { BotOperation } from "./operation-layer.ts";
import * as Match from "effect/Match";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { AdminCallStore } from "./stores/admin-call-store.ts";
import { AdminPlanStore } from "./stores/admin-plan-store.ts";
import { AdminStore, type AdminRequestRow } from "./stores/admin-store.ts";
import { D1Failed } from "./stores/d1.ts";
import { discordAdminPlanSchema, liveServer, requirePinChannel, resolveDiscordAdmin, validateAdminStep, applyAdminStep, type DiscordAdminPlan } from "./discord-admin-plan.ts";
import { AdminHttpError, AdminPlanError, freshDiscordReads, isTransientFailure } from "./discord-admin-http.ts";
import { applyUndo, settleFailed, type DiscordAdminEnv, type DiscordAdminStores } from "./discord-admin.ts";
import { DM_NOTE, auditLine, changeStepEntry, pendingFor, postPending, summaryOf, targetsOf } from "./audit-outbox.ts";
import { failureCode } from "./audit-codes.ts";
import { logEffectRecovery, recoverEffectVoid } from "./background-failures.ts";
import { requireOfficer, permissionNames } from "./agent-discord.ts";
import { actionDeadline, isRateLimit, waitOutActionLimits } from "./agent-rate-limit.ts";
import { writeCheckReads } from "./agent-run-reads.ts";
import { rankRoleMap } from "./rank-role-sync.ts";
import { given } from "./capabilities/given.ts";
import { FencedWrite } from "./operation-journal.ts";
import type { JournalWriter } from "./stores/operation-journal-store.ts";
import {
  AdminChanges, AdminReads, AdminRefusal, channelAccess, channelCreate, channelDelete, channelUpdate, channelPermissionsSet, guildSettings, labelled,
  memberBan, memberKick, memberNickname, memberRoles, memberTimeout, pinMessage, roleCreate, roleDelete, roleUpdate, undo,
  type AdminPrepare, type AdminRefusalReason, type AdminRole, type AdminTarget, type Prepared,
} from "./capabilities/admin.ts";
import { adminTool } from "./capabilities/admin-tools.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { AdminChangeResult, AdminUndoResult, type AdminChangeDone, type AdminChangeRefusal, type AdminUndoDone, type AdminUndoRefusal, type AdminVerified } from "./capabilities/admin-contracts.ts";
import { strictFields, type Capability, type Contract, type FailureOf, type Operation, type Operations, type Stop } from "./capabilities/contract.ts";
import { Snowflake } from "./capabilities/discord-id.ts";
import { guildMembersPagePath, MEMBER_PAGE_LIMIT, nextMemberAfter } from "./capabilities/discord-member-pagination.ts";
import { adminRead } from "./discord-calls.ts";

export type AdminCallStores = AdminCallStore | DiscordAdminStores;

const failAdmin = (operation: string, cause: unknown): D1Failed =>
  cause instanceof D1Failed ? cause : new D1Failed({ operation: `agent-admin.${operation}`, cause });

const tryAdmin = <A>(operation: string, run: () => A): Effect.Effect<A, D1Failed> =>
  Effect.try({ try: run, catch: cause => failAdmin(operation, cause) });

type Target = AdminTarget;

type AdminCallContext = Omit<AdminContext, "transport">;

export interface AdminContext<R = never> {
  readonly env: DiscordAdminEnv;
  readonly transport: DiscordFetch<R>;
  readonly requestId: string;
  readonly requester: string;
  readonly channelId: string;
  readonly now: string;
}

const LOCK_MS = 120_000;

const LOCK_WAIT_MS = 70_000;

const LOCK_POLL_MS = 400;

const TRANSIENT_TRIES = 3;

const decodeMemberFields = Schema.decodeUnknownSync(Schema.Struct({ user: Schema.Struct({ id: Snowflake, username: Schema.String, global_name: Schema.optional(Schema.NullOr(Schema.String)) }), nick: Schema.optional(Schema.NullOr(Schema.String)) }));

const decodeRoleMap = Schema.decodeUnknownSync(Schema.Record(Schema.String, Snowflake));

const decodePinnedMessage = Schema.decodeUnknownSync(Schema.Struct({ id: Snowflake, pinned: Schema.optional(Schema.Boolean) }));

const decodeRoleHolderPage = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ user: Schema.Struct({ id: Snowflake }), roles: Schema.Array(Snowflake) })));

const memberTarget = <R>(ctx: AdminContext<R>, id: string): Effect.Effect<Target, Error, R> =>
  adminRead(ctx.env, ctx.transport, `/guilds/${ctx.env.DISCORD_GUILD_ID}/members/${id}`, decodeMemberFields).pipe(
    Effect.map((member): Target => ({ id, name: `${(member.nick ?? member.user.global_name ?? member.user.username).slice(0, 70)} (${id})` })),
    Effect.catch(error => Effect.fail(error instanceof AdminHttpError && error.status === 404 ? new AdminPlanError(`There is no member with ID ${id} in this server.`) : error)),
  );

function rosterRoleIds(env: DiscordAdminEnv): ReadonlySet<string> {
  const read = (text: string | undefined): string[] => {
    try { return Object.values(decodeRoleMap(JSON.parse(text ?? "{}"))); } catch { return []; }
  };

  return new Set([...rankRoleMap(env)?.values() ?? [], ...read(env.DISCORD_DUTY_ROLE_IDS), ...read(env.DISCORD_CREW_ROLE_IDS), ...read(env.DISCORD_CLASS_ROLE_IDS), ...read(env.DISCORD_RAID_ROLE_IDS)]);
}

const isGmRole = (env: DiscordAdminEnv, role: AdminRole): boolean => role.id === env.DISCORD_GM_ROLE_ID || /^(?:gm|guild master)$/iu.test(role.name);

function refuseGm(env: DiscordAdminEnv, roles: readonly AdminRole[]): Effect.Effect<void, D1Failed> {
  for (const role of roles) if (isGmRole(env, role)) return Effect.fail(failAdmin("refuseGm", new AdminPlanError("I cannot change the GM role.")));

  return Effect.void;
}

const refusing = <A, R>(reason: AdminRefusalReason, read: Effect.Effect<A, Error, R>): Operation<A, AdminRefusal, R> => read.pipe(
  Effect.catch(error => error instanceof AdminPlanError ? Effect.fail(new AdminRefusal({ reason, message: error.message })) : Effect.die(error)),
);

function adminReads(ctx: AdminContext<BotOperation>): AdminReads["Service"] {
  return {
    member: id => refusing("member", memberTarget(ctx, id)),
    requirePinChannel: channelId => refusing("pin_channel", requirePinChannel(ctx.env, ctx.transport, ctx.requester, channelId)),
    message: (channelId, messageId) => refusing("message", adminRead(ctx.env, ctx.transport, `/channels/${channelId}/messages/${messageId}`, decodePinnedMessage).pipe(
      Effect.map(message => ({ pinned: message.pinned === true })),
      Effect.catch(error => Effect.fail(error instanceof AdminHttpError && error.status === 404 ? new AdminPlanError("There is no message with that ID in that channel. Read the channel messages again and use the IDs from the result.") : error)),
    )),
    roleHolders: roleId => roleHolders(ctx, roleId),
    isGmRole: role => isGmRole(ctx.env, role),
    isRosterRole: roleId => rosterRoleIds(ctx.env).has(roleId),
  };
}

function prepareWith(prepare: AdminPrepare, server: Parameters<AdminPrepare>[0], ctx: AdminContext<BotOperation>): Effect.Effect<Prepared, D1Failed, BotOperation> {
  return prepare(server).pipe(
    Effect.provideService(AdminReads, adminReads(ctx)),
    Effect.mapError((failure): D1Failed => failure instanceof D1Failed ? failure : failAdmin("prepareWith", failure instanceof AdminRefusal ? new AdminPlanError(failure.message) : failure)),
    Effect.catchDefect(defect => Effect.fail(failAdmin("prepareWith", defect))),
  );
}

const roleHolders = <R>(ctx: AdminContext<R>, roleId: string): Effect.Effect<number | null, never, R> =>
  Effect.gen(function* () {
    let count = 0;
    let after = "0";

    for (let page = 0; page < MEMBER_PAGE_LIMIT; page += 1) {
      const members = yield* adminRead(ctx.env, ctx.transport, guildMembersPagePath(ctx.env.DISCORD_GUILD_ID, after), decodeRoleHolderPage);
      count += members.filter(member => member.roles.includes(roleId)).length;
      const next = nextMemberAfter(members, after);

      if ("stalled" in next) return null;

      if (next.done) return count;
      after = next.nextAfter;
    }

    return null;
  }).pipe(
    Effect.catch(error => {
      const lease = findLeaseLost(error);

      if (lease !== null) return Effect.die(lease);

      return Effect.sync(() => {
        logEffectRecovery("agent_admin_recovery", "count_role_members", error);

        return null;
      });
    }),
  );

function guardOf(requester: string, token: string): Effect.Effect<void, D1Failed, AdminStore> {
  return Effect.gen(function* () {
    const store = yield* AdminStore;
    const nowMs = Date.now();
    const held = yield* store.renewOfficerLock(token, requester, nowMs + LOCK_MS, nowMs);

    if (!held) {
      const owned = yield* store.lockOwned(token, Date.now());

      if (!owned) return yield* Effect.fail(failAdmin("guard", new FencedWrite()));

      return yield* Effect.fail(failAdmin("guard", new AdminPlanError("I could not confirm that you are still an officer, so I stopped.")));
    }
  });
}

const monotonicMillis = Effect.map(Clock.monotonicTimeNanos, nanos => Number(nanos / 1_000_000n));

export function withLock<T, R>(work: (token: string) => Effect.Effect<T, D1Failed, R>, startedAt?: number): Effect.Effect<T, D1Failed, AdminStore | R> {
  return Effect.gen(function* () {
    const store = yield* AdminStore;
    const token = crypto.randomUUID();

    const until = (startedAt ?? (yield* monotonicMillis)) + LOCK_WAIT_MS;

    const acquired = yield* Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      const taken = yield* store.acquireLock(token, nowMs + LOCK_MS, nowMs);

      return { taken, expired: (yield* monotonicMillis) >= until };
    }).pipe(
      Effect.repeat({
        schedule: Schedule.spaced(LOCK_POLL_MS).pipe(
          Schedule.modifyDelay(() => Effect.map(monotonicMillis, nowMs => Duration.millis(Math.max(0, Math.min(LOCK_POLL_MS, until - nowMs))))),
        ),
        until: outcome => outcome.taken || outcome.expired,
      }),
    );

    if (!acquired.taken) return yield* Effect.fail(failAdmin("withLock", new AdminPlanError("Another Discord change is running. Try this again in a moment.")));

    const exit = yield* Effect.exit(work(token)).pipe(
      Effect.onInterrupt(() => recoverEffectVoid("agent_admin_recovery", "release_lock_on_interrupt", store.releaseLock(token))),
    );

    yield* store.releaseLock(token);

    return yield* exit;
  });
}

const decodePlan = Schema.decodeUnknownSync(discordAdminPlanSchema, strictFields);

const planOf = (operation: string): Effect.Effect<DiscordAdminPlan, D1Failed> =>
  tryAdmin("planOf", () => decodePlan(JSON.parse(operation)));

function appendSteps(ctx: AdminCallContext, callId: string, steps: DiscordAdminPlan["steps"]): Effect.Effect<number, D1Failed, AdminCallStore> {
  return Effect.gen(function* () {
    const store = yield* AdminCallStore;
    const existingOperation = yield* store.readRequestOperation(ctx.requestId);
    const existing = existingOperation === null ? null : { operation: existingOperation };
    const existingPlan = existing === null ? null : yield* planOf(existing.operation);
    const first = existingPlan === null ? 0 : existingPlan.steps.length;

    const shift = (target: Target): Target => target.id.startsWith("new:") ? { ...target, id: `new:${first + Number(target.id.slice(4))}` } : target;
    const placed = steps.map(step => ({ ...step, channels: step.channels.map(shift), roles: step.roles.map(shift) }));
    const plan: DiscordAdminPlan = { kind: "operations", steps: [...existingPlan === null ? [] : existingPlan.steps, ...placed] };

    if (!Schema.is(discordAdminPlanSchema)(plan)) {
      return yield* Effect.fail(failAdmin("appendSteps", new AdminPlanError("Use at most 10 changes per message and up to 20 distinct targets per list. Check the names and try again.")));
    }

    const operation = JSON.stringify(plan);

    if (existing === null) {
      const expiresAt = new Date(Date.parse(ctx.now) + 86_400_000).toISOString();
      yield* store.insertApplyingRequest({ messageId: ctx.requestId, channelId: ctx.channelId, operation, now: ctx.now, expiresAt, requesterId: ctx.requester });
    } else yield* store.appendRequestOperation(ctx.requestId, operation);

    const savedOperation = yield* store.readApplyingOperation(ctx.requestId);

    if (savedOperation === null || (yield* planOf(savedOperation)).steps.length !== plan.steps.length) {
      return yield* Effect.fail(failAdmin("appendSteps", new AdminPlanError("I could not save this change. Nothing was changed.")));
    }

    yield* store.insertCall({ requestId: ctx.requestId, callId, firstStep: first, steps: placed.length, now: ctx.now });

    return first;
  });
}

function applyStep<R>(ctx: AdminContext<R>, row: AdminRequestRow, plan: DiscordAdminPlan, index: number, writer: JournalWriter, guard: Effect.Effect<void, D1Failed, AdminStore>): Effect.Effect<string | null, D1Failed, AdminCallStores | R> {
  return Effect.gen(function* () {
    const { env, transport } = ctx;
    const admin = yield* AdminStore;
    const done = yield* admin.listStartedSteps(ctx.requestId);
    const saved = done.find(item => item.step === index && item.state === "done");

    if (saved !== undefined) return saved.resource_id;
    const savedStep = plan.steps[index];

    if (savedStep === undefined) return yield* Effect.fail(failAdmin("applyStep", new AdminPlanError("The step is missing.")));

    const resolve = (target: Target) => {
      if (!target.id.startsWith("new:")) return Effect.succeed(target);
      const resource = done.find(item => item.step === Number(target.id.slice(4)) && item.state === "done")?.resource_id;

      return resource
        ? Effect.succeed({ ...target, id: resource })
        : Effect.fail(failAdmin("applyStep", new AdminPlanError("An earlier step did not create the target.")));
    };

    const channels = yield* Effect.forEach(savedStep.channels, resolve);
    const roles = yield* Effect.forEach(savedStep.roles, resolve);
    const step = { ...savedStep, channels, roles };
    yield* guard;
    yield* validateAdminStep(env, transport, step, true).pipe(Effect.mapError(cause => failAdmin("applyStep.validate", cause)));
    yield* admin.insertStepRunning(ctx.requestId, index);
    const resource = yield* applyAdminStep(env, transport, step, { message: ctx.requestId, index, officer: ctx.requester, now: ctx.now, guard, writer, authority: "officer" });
    const entry = yield* changeStepEntry({ row, plan, step: index, resource });
    const outcome = yield* admin.completeStep({ messageId: ctx.requestId, step: index, resource, entry, now: ctx.now, writer });

    if (outcome === "batch_required") return yield* Effect.fail(failAdmin("applyStep", new AdminPlanError("D1 batch support is required.")));

    if (outcome !== "completed") return yield* Effect.fail(failAdmin("applyStep", new FencedWrite()));

    return resource;
  });
}

function readRow(id: string): Effect.Effect<AdminRequestRow, D1Failed, AdminStore> {
  return Effect.gen(function* () {
    const row = yield* Effect.flatMap(AdminStore, store => store.readRequest(id));

    if (row === null) return yield* Effect.fail(failAdmin("readRow", new AdminPlanError("The change record is missing.")));

    return row;
  });
}

function verify<R>(ctx: AdminContext<R>, step: DiscordAdminPlan["steps"][number], resource: string | null): Effect.Effect<AdminVerified, D1Failed, AdminPlanStore | R> {
  return Effect.gen(function* () {
    const op = step.operation;

    if (step.owner?.kind === "member_create") {
      const memberId = step.owner.member.id;
      const rank = yield* Effect.flatMap(AdminPlanStore, store => store.readActiveMemberRank(memberId));

      return { memberRecordCreated: rank !== null, ...given({ rosterRank: rank ?? undefined }), discordRolePending: true };
    }

    if (op.kind === "message_pin") {
      const message = yield* adminRead(ctx.env, ctx.transport, `/channels/${step.channels[0]?.id}/messages/${op.message}`, decodePinnedMessage).pipe(Effect.mapError(cause => failAdmin("verify.pin", cause)));

      return { messageId: op.message, pinned: message.pinned === true };
    }

    const server = yield* liveServer(ctx.env, ctx.transport).pipe(Effect.mapError(cause => failAdmin("verify.server", cause)));
    const channel = (id: string | null | undefined) => server.channels.find(item => item.id === id);
    const role = (id: string | null | undefined) => server.roles.find(item => item.id === id);

    return Match.value(op).pipe(
      Match.discriminator("kind")("channel_rename", "channel_topic", "channel_move", () => {
        const found = channel(step.channels[0]?.id);

        return found === undefined ? { exists: false as const } : { exists: true as const, id: found.id, name: found.name, parentId: found.parent_id ?? null };
      }),
      Match.discriminator("kind")("role_create", "role_update", current => {
        const found = role(current.kind === "role_create" ? resource : step.roles[0]?.id);

        return found === undefined ? { exists: false as const } : { exists: true as const, id: found.id, name: found.name, permissions: permissionNames(found.permissions) };
      }),
      Match.discriminators("kind")({
        channel_create: () => {
          const made = channel(resource);

          return made === undefined ? { exists: false as const } : { exists: true as const, id: made.id, name: made.name, type: made.type, parentId: made.parent_id ?? null };
        },
        channel_permissions: () => ({ overwrites: step.channels.flatMap(target => {
          const found = channel(target.id);

          return [...step.roles, ...step.members].map(who => {
            const item = found?.permission_overwrites.find(entry => entry.id === who.id);

            return { channelId: target.id, targetId: who.id, allow: item === undefined ? [] : permissionNames(item.allow), deny: item === undefined ? [] : permissionNames(item.deny) };
          });
        }) }),
        channel_delete: () => ({ stillExists: channel(step.channels[0]?.id) !== undefined }),
        role_delete: () => ({ stillExists: role(step.roles[0]?.id) !== undefined }),
        guild_settings: () => ({ applied: true as const }),
      }),
      Match.orElse(() => ({})),
    );
  });
}

function settle(ctx: AdminCallContext, row: AdminRequestRow, plan: DiscordAdminPlan, writer: JournalWriter): Effect.Effect<{ readonly allDone: boolean; readonly undoable: boolean }, D1Failed, AdminCallStore> {
  return Effect.gen(function* () {
    const store = yield* AdminCallStore;
    const { doneSteps, effectKinds } = yield* store.readSettleFacts(row.message_id);
    const allDone = plan.steps.every((_, index) => doneSteps.includes(index));
    const undoable = effectKinds.some(kind => kind !== "irreversible");
    const saved = plan.steps.some(step => step.owner !== undefined) ? "Role choices saved. Discord will match on the next role check." : "Discord settings saved.";

    const state = allDone ? "applied" : "failed";

    if (row.state === state) return { allDone, undoable };

    const settled = yield* store.settleRequest({
      messageId: row.message_id,
      state,
      result: allDone ? saved : "Some steps did not finish. See the log.",
      now: ctx.now,
      writer,
    });

    if (!settled) return yield* Effect.fail(failAdmin("settle", new FencedWrite()));

    return { allDone, undoable };
  });
}

function finishCall(ctx: AdminCallContext, callId: string, result: string, writer: JournalWriter): Effect.Effect<void, D1Failed, AdminCallStore> {
  return Effect.gen(function* () {
    const saved = yield* Effect.flatMap(AdminCallStore, store => store.finishCall({ requestId: ctx.requestId, callId, result, writer }));

    if (!saved) return yield* Effect.fail(failAdmin("finishCall", new FencedWrite()));
  });
}

function logPending(ctx: AdminCallContext): Effect.Effect<void, never, DiscordAdminStores> {
  return Effect.gen(function* () {
    yield* postPending(ctx.env, yield* pendingFor(ctx.requestId), null, ctx.now);
  }).pipe(
    Effect.catch(error => Effect.sync(() => {
      console.warn(JSON.stringify({
        event: "agent_admin_log_failed",
        operation: error.operation,
        failure: error.cause instanceof Error
          ? failureCode(error.cause)
          : "blocked",
      }));
    })),
  );
}

const changeText = Schema.fromJsonString(AdminChangeResult);

const undoText = Schema.fromJsonString(AdminUndoResult);

const decodeChangeText = Schema.decodeUnknownSync(changeText);

const encodeChangeText = Schema.encodeSync(changeText);

const decodeUndoText = Schema.decodeUnknownSync(undoText);

const encodeUndoText = Schema.encodeSync(undoText);

const STILL_OPEN = "This call is still open. Retry with the same call ID.";

export function stepFailureDecision(failure: D1Failed): "stop" | "retry" | "report" {
  const cause = failure.cause;

  if (isRateLimit(cause) || cause instanceof FencedWrite || findLeaseLost(failure) !== null) return "stop";

  return cause instanceof Error && isTransientFailure(cause) ? "retry" : "report";
}

export function runStepWithRetry<R>(attempt: Effect.Effect<string | null, D1Failed, R>): Effect.Effect<{ readonly resource: string | null } | { readonly error: D1Failed }, D1Failed, R> {
  return attempt.pipe(
    Effect.map(resource => ({ resource })),
    Effect.retry({
      schedule: Schedule.max([Schedule.exponential(300), Schedule.recurs(TRANSIENT_TRIES - 1)]),
      while: failure => stepFailureDecision(failure) === "retry",
    }),
    Effect.catch(failure => stepFailureDecision(failure) === "stop" ? Effect.fail(failure) : Effect.succeed({ error: failure })),
  );
}

function runChange(initialCtx: AdminContext<BotOperation>, callId: string, prepare: AdminPrepare): Effect.Effect<AdminChangeDone | AdminChangeRefusal, D1Failed, BotOperation> {
  return Effect.gen(function* () {
    const calls = yield* AdminCallStore;
    const { env } = initialCtx;
    const saved = () => calls.readCall(initialCtx.requestId, callId);

    const finished = yield* saved();

    if (finished?.result) return yield* tryAdmin("decodeChange", () => decodeChangeText(finished.result, strictFields));

    const deadline = yield* actionDeadline;

    const execute = withLock(token => Effect.gen(function* () {
      const earlier = yield* saved();

      if (earlier?.result) return yield* tryAdmin("decodeChange", () => decodeChangeText(earlier.result, strictFields));
      const checks = writeCheckReads(initialCtx.transport);
      const ctx: AdminContext<BotOperation> = { ...initialCtx, transport: checks };

      const waitForDiscord = <T>(work: Effect.Effect<T, D1Failed, BotOperation>): Effect.Effect<T, D1Failed, BotOperation> =>
        waitOutActionLimits(Effect.tapCause(work, () => Effect.sync(() => checks.clear())), deadline);

      const authorize = requireOfficer(env, freshDiscordReads(ctx.transport), ctx.requester);
      const writer: JournalWriter = { token };
      const guard = guardOf(ctx.requester, token);
      let first: number;
      let count: number;
      let lost: string | undefined;

      if (earlier === null) {
        const { prepared, plan } = yield* waitForDiscord(Effect.gen(function* () {
          const server = yield* authorize;
          const prepared = yield* prepareWith(prepare, server, ctx);
          const view = labelled(server, prepared.created ?? []);
          const plan = yield* resolveDiscordAdmin(env, ctx.transport, prepared.ops, view.server, prepared.members, true);

          return { prepared, plan };
        }));

        yield* refuseGm(env, plan.steps.flatMap(step => step.operation.kind === "channel_permissions" || step.operation.kind === "channel_create" ? [] : step.roles));
        yield* guard;
        first = yield* appendSteps(ctx, callId, plan.steps.map(step => ({ ...step, ...given({ expectedName: prepared.expectedName }) })));
        count = plan.steps.length;
        lost = prepared.lost;
      } else {
        yield* waitForDiscord(authorize);
        first = earlier.first_step;
        count = earlier.steps;
      }

      const row = yield* readRow(ctx.requestId);
      const plan = yield* planOf(row.operation);
      const changes: AdminChangeDone["changes"][number][] = [];
      let failure: { readonly index: number; readonly message: string; readonly uncertain: boolean } | null = null;

      for (let index = first; index < first + count && failure === null; index++) {
        const step = plan.steps[index];

        if (step === undefined) break;

        const outcome = yield* runStepWithRetry(waitForDiscord(applyStep(ctx, row, plan, index, writer, guard)));

        if ("error" in outcome) {
          const error = outcome.error.cause;
          const open = yield* calls.hasOpenStepEffect(ctx.requestId, index);
          const message = error instanceof AdminPlanError ? error.message : error instanceof AdminHttpError ? error.plain : "That change did not finish.";
          failure = { index, message, uncertain: open };
          const result = open ? "uncertain" : "failed";
          const code = error instanceof Error ? failureCode(error) : "blocked";
          const dm = yield* Effect.flatMap(AuditOutboxStore, outbox => outbox.isFromDm(ctx.requestId));

          yield* calls.closeFailedStep({
            messageId: ctx.requestId,
            step: index,
            entry: { requestId: ctx.requestId, step: index, kind: "change", result, line: auditLine({ requester: ctx.requester, kind: "change", summary: summaryOf(step), result, code, extra: [open ? "The result is not known. Check Discord." : "Later steps of this call did not run.", ...dm ? [DM_NOTE] : []], operation: `${ctx.requestId}.${index}`, targets: targetsOf(step, null), undo: false }) },
            now: ctx.now,
            writer,
          });
          break;
        }

        const resource = outcome.resource;
        changes.push({ change: summaryOf(step), ...given({ created: resource ?? undefined }), verified: yield* waitForDiscord(verify(ctx, step, resource)) });
      }

      const settled = yield* settle(ctx, row, plan, writer);
      yield* logPending(ctx);

      const owner = plan.steps.some(step => step.owner !== undefined);

      const undoNote = [plan.steps.some(step => step.owner?.kind === "member_create") ? "Automatic undo is not available for a new roster record. Ask the GM to manage that record." : "", lost === undefined ? "" : "A delete, kick or ban cannot be undone. Tell the user what was lost."].filter(Boolean).join(" ");

      const result: AdminChangeDone | AdminChangeRefusal = failure === null
        ? { ok: true, changeId: ctx.requestId, changes, undo: settled.undoable ? "available: undo with this changeId" : "not available", ...given({ lost, undoNote: undoNote || undefined, note: owner ? "Rank, duty, class and raid roles are saved in the roster. Discord matches within minutes." : undefined }) }
        : { ok: false, changeId: ctx.requestId, applied: changes, failedStep: summaryOf(plan.steps[failure.index] ?? plan.steps[first] ?? { operation: { kind: "channel_delete", channel: "" }, channels: [], roles: [], members: [] }), error: failure.message, ...given({ uncertain: failure.uncertain || undefined }), note: failure.uncertain ? "The result of that step is not known. Do not repeat it. Tell the user to check Discord." : "Steps after the failed one did not run. Say exactly what changed and what did not." };

      yield* finishCall(ctx, callId, yield* tryAdmin("encodeChange", () => encodeChangeText(result)), writer);

      return result;
    }));

    return yield* execute.pipe(
      Effect.catch(failure => {
        const error = failure.cause;

        if (error instanceof FencedWrite) return Effect.succeed<AdminChangeDone | AdminChangeRefusal>({ ok: false, error: error.message, note: STILL_OPEN });

        if (error instanceof AdminPlanError || error instanceof AdminHttpError && !isTransientFailure(error)) {
          return Effect.map(saved(), current => ({
            ok: false as const,
            error: error instanceof AdminPlanError ? error.message : error.plain,
            note: current !== null ? "This call has saved steps. Some can already be applied. Read the live state before you report the result." : "Nothing was changed.",
          }));
        }

        return Effect.fail(failure);
      }),
    );
  });
}

function runUndo<R>(ctx: AdminContext<R>, callId: string, changeId: string): Effect.Effect<AdminUndoDone | AdminUndoRefusal, D1Failed, AdminCallStores | R> {
  return Effect.gen(function* () {
    const calls = yield* AdminCallStore;
    const admin = yield* AdminStore;
    const { env } = ctx;
    const startedAt = yield* monotonicMillis;
    const deadline = yield* actionDeadline;
    const earlier = yield* calls.readCallResult(ctx.requestId, callId);

    if (earlier !== null && earlier !== "") return yield* tryAdmin("decodeUndo", () => decodeUndoText(earlier, strictFields));

    const execute = Effect.gen(function* () {
      yield* waitOutActionLimits(requireOfficer(env, freshDiscordReads(ctx.transport), ctx.requester), deadline);
      const original = yield* admin.readRequest(changeId);

      if (original === null || original.undo_of !== null || !["applied", "failed"].includes(original.state) || original.completed_at === null) {
        return yield* Effect.fail(failAdmin("runUndo", new AdminPlanError("I cannot find a finished change with that ID to undo.")));
      }

      if (original.message_id === ctx.requestId) {
        return yield* Effect.fail(failAdmin("runUndo", new AdminPlanError("A change cannot be undone in the message that made it. Ask again in a new message.")));
      }

      if (Date.parse(ctx.now) - Date.parse(original.completed_at) >= 7 * 86_400_000) {
        return yield* Effect.fail(failAdmin("runUndo", new AdminPlanError("That change is more than seven days old. I cannot undo it.")));
      }

      const existing = yield* calls.readRequestUndoOf(ctx.requestId);

      if (existing !== null && existing.undo_of !== changeId) {
        return yield* Effect.fail(failAdmin("runUndo", new AdminPlanError("This message already made another change. Ask for the undo in a new message.")));
      }

      const taken = yield* calls.hasOtherUndo(changeId, ctx.requestId);

      if (taken) return yield* Effect.fail(failAdmin("runUndo", new AdminPlanError("That change was undone already.")));

      const expiresAt = new Date(Date.parse(original.completed_at) + 7 * 86_400_000).toISOString();
      yield* calls.insertApplyingUndoRequest({ messageId: ctx.requestId, channelId: ctx.channelId, operation: original.operation, now: ctx.now, expiresAt, changeId, requesterId: ctx.requester });
      yield* calls.insertCall({ requestId: ctx.requestId, callId, firstStep: 0, steps: 0, now: ctx.now });
      const row = yield* readRow(ctx.requestId);

      return yield* withLock(token => Effect.gen(function* () {
        const done = yield* calls.readCallResult(ctx.requestId, callId);

        if (done !== null && done !== "") return yield* tryAdmin("decodeUndo", () => decodeUndoText(done, strictFields));
        const rowPlan = yield* planOf(row.operation);

        yield* waitOutActionLimits(applyUndo(env, ctx.transport, row, rowPlan, ctx.now, guardOf(ctx.requester, token), { token }, { quiet: true, authority: "officer" }), deadline).pipe(
          Effect.catch(failure => {
            const error = failure.cause;

            if (!(error instanceof AdminPlanError || error instanceof AdminHttpError) || (error instanceof Error && isTransientFailure(error))) return Effect.fail(failure);

            return Effect.flatMap(settleFailed(row, { result: error instanceof AdminPlanError ? error.message : error.plain, code: failureCode(error), now: ctx.now, writer: { token } }), ok =>
              ok ? Effect.void : Effect.fail(failAdmin("runUndo", new FencedWrite())));
          }),
        );

        const settled = yield* readRow(ctx.requestId);
        yield* logPending(ctx);
        const summary = given({ result: settled.result ?? undefined });
        const result: AdminUndoDone | AdminUndoRefusal = settled.state === "applied" ? { ok: true, changeId, ...summary, state: settled.state } : { ok: false, changeId, ...summary, state: settled.state };
        yield* finishCall(ctx, callId, yield* tryAdmin("encodeUndo", () => encodeUndoText(result)), { token });

        return result;
      }), startedAt);
    });

    return yield* execute.pipe(
      Effect.catch(failure => {
        const error = failure.cause;

        if (error instanceof FencedWrite) return Effect.succeed<AdminUndoDone | AdminUndoRefusal>({ ok: false, error: error.message, note: STILL_OPEN });

        if (error instanceof AdminPlanError) return Effect.succeed<AdminUndoDone | AdminUndoRefusal>({ ok: false, error: error.message, note: "Nothing was undone." });

        return Effect.fail(failure);
      }),
    );
  });
}

function adminChanges(ctx: AdminContext<BotOperation>, callId: string): AdminChanges["Service"] {
  return {
    change: prepare => runChange(ctx, callId, prepare).pipe(Effect.flatMap(result => result.ok ? Effect.succeed(result) : Effect.fail(result))),
    undo: changeId => runUndo(ctx, callId, changeId).pipe(Effect.flatMap(result => result.ok ? Effect.succeed(result) : Effect.fail(result))),
  };
}

const CHANGE_INVALID = JSON.stringify({ ok: false, error: "The arguments do not fit this tool. Check the schema. Nothing was changed." });

const UNDO_INVALID = JSON.stringify({ ok: false, error: "Give the change ID from recent_admin_changes." });

export function adminTools(ctx: AdminContext<BotOperation>): ReadOnlyTextTool<Error | D1Failed, BotOperation>[] {
  const forCall = (callId: string) => Context.make(AdminChanges, adminChanges(ctx, callId));
  const change = <C extends Contract, E extends FailureOf<C> | Stop>(capability: Capability<C, AdminChanges | Operations, E>) => adminTool(capability, forCall, CHANGE_INVALID);

  return [
    change(channelCreate), change(channelUpdate), change(pinMessage), change(channelAccess),
    change(channelPermissionsSet), change(roleCreate), change(roleUpdate), change(memberRoles), change(memberNickname), change(memberTimeout), change(guildSettings),
    change(channelDelete), change(roleDelete), change(memberKick), change(memberBan), adminTool(undo, forCall, UNDO_INVALID),
  ];
}
