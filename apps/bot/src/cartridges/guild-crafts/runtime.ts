import { toError } from "@tiger/core/error";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { chatTool } from "../../capabilities/chat-tool.ts";
import { InvalidInput, RequestTime, runEffect } from "../../capabilities/contract.ts";
import {
  GUILD_CRAFTS_ACCESS_UNAVAILABLE_MESSAGE,
  GUILD_CRAFTS_UNAVAILABLE_MESSAGE,
  GuildCraftsEvidenceUnavailable,
  GuildCraftsReadError,
  GuildCraftsStore,
  guildCraftsAction,
  projectGuildCraftsOutput,
  projectGuildCraftsTool,
  type GuildCraftsOutput,
  type RefusedGuildCrafts,
  type UnavailableEvidenceGuildCrafts,
} from "../../capabilities/crafts.ts";
import { findLeaseLost } from "../../capabilities/lease.ts";
import {
  CREATE_WORK_ORDER_INVALID_MESSAGE,
  CREATE_WORK_ORDER_UNAVAILABLE_MESSAGE,
  CREATE_WORK_ORDER_UNKNOWN_COMMIT_MESSAGE,
  CreateWorkOrderAccess,
  CreateWorkOrderCommitUnknown,
  CreateWorkOrderEvidenceUnavailable,
  GuildWorkOrderReads,
  createWorkOrder,
  guildWorkOrdersAction,
  projectCreateWorkOrderClarify,
  projectCreateWorkOrderRefusal,
  projectCreateWorkOrderTool,
  type ClarifyCreateWorkOrder,
  type CreateWorkOrderOutput,
  type RefusedCreateWorkOrder,
  type UnavailableEvidenceCreateWorkOrder,
  type UnknownCommitCreateWorkOrder,
} from "../../capabilities/work-orders.ts";
import { searchGuildCrafts } from "../../domain/addon-crafts.ts";
import { isActiveMember } from "../../domain/members.ts";
import { recipeMaterialsTool } from "../../game-lookup.ts";
import type { BotOperation } from "../../operation-layer.ts";
import { failureOutcome } from "../../store-effects.ts";
import { CraftStore } from "../../stores/craft-store.ts";
import { D1Failed } from "../../stores/d1.ts";
import { MembershipStore } from "../../stores/membership-store.ts";
import { WorkOrderStore } from "../../stores/work-order-store.ts";
import { defineCartridgeRuntime } from "../types.ts";
import { guildCraftsCartridge, recipeMaterialsCartridge, workOrdersCartridge } from "./definition.ts";

type GuildCraftsStores = CraftStore | MembershipStore;

interface GuildCraftsActionRequest {
  readonly memberId: string;
  readonly now: string;
  readonly input: Schema.Json;
}

type GuildCraftsActionOutcome = GuildCraftsOutput | typeof RefusedGuildCrafts.Type
  | (typeof UnavailableEvidenceGuildCrafts.Type & { readonly cause?: D1Failed });

export function runGuildCrafts(
  { memberId, now, input }: GuildCraftsActionRequest,
): Effect.Effect<GuildCraftsActionOutcome, D1Failed, GuildCraftsStores> {
  if (memberId.trim() === "") {
    return Effect.fail(new D1Failed({
      operation: "agent-crafts.runGuildCrafts",
      cause: new Error("Guild crafts actor memberId must not be empty."),
    }));
  }

  return Effect.gen(function* () {
    const storeServices = yield* Effect.context<GuildCraftsStores>();
    let cause: D1Failed | undefined;

    const read = <T>(
      reason: "access" | "read",
      work: Effect.Effect<T, D1Failed, GuildCraftsStores>,
    ): Effect.Effect<T, GuildCraftsEvidenceUnavailable> =>
      work.pipe(
        Effect.provideContext(storeServices),
        Effect.catch(error => {
          const lease = findLeaseLost(error);

          if (lease !== null) return Effect.die(lease);

          cause = error;

          return Effect.fail(new GuildCraftsEvidenceUnavailable({
            reason,
            message: reason === "access" ? GUILD_CRAFTS_ACCESS_UNAVAILABLE_MESSAGE : GUILD_CRAFTS_UNAVAILABLE_MESSAGE,
          }));
        }),
      );

    const services = Context.make(GuildCraftsStore, {
      checkAccess: () => read("access", isActiveMember(memberId)),
      search: filters => {
        const nowSeconds = Math.floor(Date.parse(now) / 1000);

        if (!Number.isFinite(nowSeconds)) {
          return Effect.die(new Error("Guild crafts request time must be a valid timestamp."));
        }

        return read("read", searchGuildCrafts({ ...filters, requester: memberId, now: nowSeconds }));
      },
    });

    const decision = yield* runEffect(guildCraftsAction, input, services).pipe(
      Effect.catch(failure => failure instanceof InvalidInput
        ? Effect.fail(new D1Failed({ operation: "agent-crafts.runGuildCrafts", cause: failure }))
        : Effect.succeed(failure)),
    );

    if (decision.outcome === "unavailable_evidence") {
      return cause?.cause === undefined ? decision : { ...decision, cause };
    }

    return decision;
  });
}

export function guildCraftsTool(requester: string, now: string): ReadOnlyTextTool<Error, GuildCraftsStores> {
  return projectGuildCraftsTool(raw => Effect.map(runGuildCrafts({ memberId: requester, now, input: raw }), result =>
    Match.value(result).pipe(
      Match.discriminator("outcome")("loaded", "empty", projectGuildCraftsOutput),
      Match.discriminatorsExhaustive("outcome")({
        refused: current => ({ error: current.message }),
        unavailable_evidence: current => {
          throw new GuildCraftsReadError(
            current.reason,
            current.cause?.cause === undefined ? undefined : { cause: current.cause.cause },
          );
        },
      }),
    ),
  ));
}

export interface CreateWorkOrderActionRequest {
  readonly memberId: string;
  readonly requestId: string;
  readonly now: string;
  readonly callId?: string | undefined;
}

export type CreateWorkOrderActionOutcome =
  | { readonly kind: "applied"; readonly decision: CreateWorkOrderOutput }
  | { readonly kind: "clarify"; readonly decision: typeof ClarifyCreateWorkOrder.Type }
  | { readonly kind: "refused"; readonly decision: typeof RefusedCreateWorkOrder.Type }
  | { readonly kind: "unavailable_evidence"; readonly decision: typeof UnavailableEvidenceCreateWorkOrder.Type; readonly cause?: D1Failed }
  | { readonly kind: "unknown_commit"; readonly decision: typeof UnknownCommitCreateWorkOrder.Type; readonly cause?: D1Failed }
  | { readonly kind: "invalid"; readonly error: InvalidInput };

const decodeCreateWorkOrderInput = Schema.decodeUnknownResult(createWorkOrder.contract.input);

export function runCreateWorkOrder(
  request: CreateWorkOrderActionRequest,
  input: Schema.Json,
): Effect.Effect<CreateWorkOrderActionOutcome, D1Failed, WorkOrderStore> {
  if (request.memberId.trim() === "") {
    return Effect.fail(new D1Failed({ operation: "work-orders.create", cause: new Error("Work order actor memberId must not be empty.") }));
  }

  if (request.requestId.trim() === "") {
    return Effect.fail(new D1Failed({ operation: "work-orders.create", cause: new Error("Work order requestId must not be empty.") }));
  }

  const decoded = decodeCreateWorkOrderInput(input, createWorkOrder.contract.decodeOptions);

  if (Result.isFailure(decoded)) {
    const { issue, message } = decoded.failure;
    const cause = Predicate.isTagged(issue, "InvalidValue") ? issue.annotations?.cause : undefined;

    return Effect.succeed({
      kind: "invalid",
      error: new InvalidInput({ capability: createWorkOrder.contract.name, message, cause }),
    });
  }

  const parsed = decoded.success;

  return Effect.gen(function* () {
    const store = yield* WorkOrderStore;
    let cause: D1Failed | undefined;

    const services = Context.make(RequestTime, { now: request.now }).pipe(
      Context.add(CreateWorkOrderAccess, {
        callId: request.callId,
        create: ({ recipe, quantity, materials, crafter, note, now }, callId) => Effect.suspend(() => {
          let dispatched = false;
          cause = undefined;

          return store.create({
            source: "bot",
            key: `${request.requestId}:${callId}`,
            requesterId: request.memberId,
            recipe,
            quantity,
            materials,
            targetMemberId: crafter,
            note,
            now,
          }, { onWriteDispatch: () => { dispatched = true; } }).pipe(
            Effect.catch((failed): Effect.Effect<never, CreateWorkOrderEvidenceUnavailable | CreateWorkOrderCommitUnknown> => {
              const lease = findLeaseLost(failed);

              if (lease !== null) return Effect.die(lease);

              cause = failed;

              if (!dispatched) {
                return Effect.fail(new CreateWorkOrderEvidenceUnavailable({
                  reason: "prepare",
                  message: CREATE_WORK_ORDER_UNAVAILABLE_MESSAGE,
                }));
              }

              return Effect.fail(new CreateWorkOrderCommitUnknown({
                message: CREATE_WORK_ORDER_UNKNOWN_COMMIT_MESSAGE,
              }));
            }),
          );
        }),
      }),
    );

    const result = yield* Effect.result(createWorkOrder.handler(parsed).pipe(Effect.provideContext(services)));

    if (Result.isSuccess(result)) return { kind: "applied", decision: result.success };

    const failure = cause?.cause === undefined ? undefined : cause;

    return Match.value(result.failure).pipe(
      Match.discriminatorsExhaustive("outcome")({
        clarify: current => ({ kind: "clarify" as const, decision: current }),
        refused: current => ({ kind: "refused" as const, decision: current }),
        unavailable_evidence: current => failureOutcome("unavailable_evidence", current, failure),
        unknown_commit: current => failureOutcome("unknown_commit", current, failure),
      }),
    );
  });
}

export const workOrderTools = (
  context: { readonly requester: string; readonly requestId: string; readonly now: string },
): ReadOnlyTextTool<Error | D1Failed, BotOperation>[] => [
  projectCreateWorkOrderTool((input, call) => Effect.flatMap(runCreateWorkOrder({
    memberId: context.requester,
    requestId: context.requestId,
    now: context.now,
    callId: call?.id,
  }, input), result =>
    Match.value(result).pipe(
      Match.discriminatorsExhaustive("kind")({
        applied: current => Effect.succeed(current.decision),
        clarify: current => Effect.succeed(projectCreateWorkOrderClarify(current.decision)),
        refused: current => Effect.succeed(projectCreateWorkOrderRefusal(current.decision)),
        invalid: () => Effect.succeed({ outcome: "refused" as const, error: CREATE_WORK_ORDER_INVALID_MESSAGE }),
        unavailable_evidence: current => Effect.fail(new CreateWorkOrderEvidenceUnavailable({ reason: current.decision.reason, message: current.decision.message })),
        unknown_commit: current => Effect.fail(toError(current.cause?.cause ?? new Error(current.decision.message))),
      }),
    ))),
  chatTool(guildWorkOrdersAction, Context.make(GuildWorkOrderReads, {
    lists: () => Effect.flatMap(WorkOrderStore, store => store.readAgentLists(context.requester, context.now)),
  })),
];

export const guildCraftsRuntime = defineCartridgeRuntime({
  id: guildCraftsCartridge.id,
  audience: guildCraftsCartridge.audience,
  placement: guildCraftsCartridge.placement,
  buildTools: ({ requester, now }: { readonly requester: string; readonly now: string }): readonly ReadOnlyTextTool<Error, BotOperation>[] =>
    [guildCraftsTool(requester, now)],
});

export const workOrdersRuntime = defineCartridgeRuntime({
  id: workOrdersCartridge.id,
  audience: workOrdersCartridge.audience,
  placement: workOrdersCartridge.placement,
  buildTools: ({ id, requester, now }: { readonly id: string; readonly requester: string; readonly now: string }): readonly ReadOnlyTextTool<Error, BotOperation>[] =>
    workOrderTools({ requester, requestId: id, now }),
});

export const recipeMaterialsRuntime = defineCartridgeRuntime({
  id: recipeMaterialsCartridge.id,
  audience: recipeMaterialsCartridge.audience,
  placement: recipeMaterialsCartridge.placement,
  buildTools: ({ transport }: { readonly transport: typeof fetch }): Effect.Effect<readonly ReadOnlyTextTool<Error, BotOperation>[], never, BotOperation> =>
    Effect.map(recipeMaterialsTool(transport), tool => [tool]),
});
