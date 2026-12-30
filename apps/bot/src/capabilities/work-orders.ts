import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as JsonSchema from "effect/JsonSchema";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { WorkOrderState as WorkOrderStateSchema } from "@tiger/core/lifecycle/work-order";
import type { AgentWorkOrderListsResult, CatalogRecipe, CreateRefusal, CreateWorkOrderResult, WorkOrderView } from "../stores/work-order-store.ts";
import {
  WORK_ORDER_MATERIALS,
  WORK_ORDER_NOTE_MAX,
  WORK_ORDER_QUANTITY_MAX,
  WORK_ORDER_RECIPE_MAX,
  fitsWorkOrderBytes,
  isWorkOrderText,
  workOrderRecipeRef,
} from "../stores/work-order-policy.ts";
import type { ToolAccess } from "../agent-tool-registry.ts";
import type { Chat } from "./chat-tool.ts";
import { wireTool } from "./projection.ts";
import { INTERNAL_READ_ANNOTATIONS, Refusal, RequestTime, defineContract, implement, lazyValue, refuse, strictFields, type Operation } from "./contract.ts";
import { Snowflake } from "./discord-id.ts";
import { emptyParameters, jsonInputWithMessage, orderParameters, strictParameters, trimmedResult } from "./effect-parameters.ts";
import { parseArguments, type Call } from "./tool-call.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";

export const CREATE_WORK_ORDER_ACCESS = { access: "write", who: "member", where: "anywhere", private: true } as const satisfies ToolAccess;

export const GUILD_WORK_ORDERS_ACCESS = { access: "read", who: "member", where: "anywhere", private: true, handler: "Requires active membership. Lists only orders the caller can claim, took or requested." } as const satisfies ToolAccess;

export const GUILD_WORK_ORDERS_INVALID_MESSAGE = "guild_work_orders takes no arguments.";

export const GUILD_WORK_ORDERS_NOT_MEMBER_MESSAGE = "Only active guild members can list work orders.";

export const CREATE_WORK_ORDER_CALL_ID_MAX = 256;

const CREATE_WORK_ORDER_DESCRIPTION = "Start one guild work order for the caller. It needs a recipe that a current member's shared in-game scan lists, a quantity of 1 to 20, and whether the caller has the materials. Use it only when the caller clearly asked for a craft and gave the recipe; if the recipe or the details are not clear, ask the caller first and call nothing. crafter is the Discord id of one member to aim the order at; leave it out for any crafter. Only created or duplicate means it was saved. outcome clarify lists the recipes that match and writes nothing.";

const CREATE_WORK_ORDER_FIELDS = {
  recipe: "The exact recipe name or item name from the shared guild scans.",
  quantity: "The number of crafts. Default 1.",
  materials: "have: the caller has all the materials. partial: some. none: none.",
  crafter: "The Discord id of the one member who may claim the order.",
  note: "An optional note for the crafter.",
} as const;

export const CREATE_WORK_ORDER_INVALID_MESSAGE = "Give a recipe, a quantity of 1 to 20, and materials as have, partial or none. Nothing was started.";

export const CREATE_WORK_ORDER_MISSING_CALL_ID_MESSAGE = "The tool call has no ID. Nothing was started.";

export const CREATE_WORK_ORDER_INVALID_CALL_ID_MESSAGE = "The tool call ID is not valid. Nothing was started.";

export const CREATE_WORK_ORDER_AMBIGUOUS_MESSAGE = "More than one shared recipe matches. Nothing was started. Ask the caller which one they mean, then call this tool again with that exact reference.";

export const CREATE_WORK_ORDER_CREATED_MESSAGE = "Saved. The work order is open. Trade and mail stay in the game.";

export const CREATE_WORK_ORDER_DUPLICATE_MESSAGE = "That work order was already started. Nothing was changed.";

export const CREATE_WORK_ORDER_UNAVAILABLE_MESSAGE = "The bot could not start the work order. Nothing was started.";

export const CREATE_WORK_ORDER_UNKNOWN_COMMIT_MESSAGE = "Your work order could not be confirmed. Check your work orders before trying again.";

export const WORK_ORDER_REFUSAL_TEXT = {
  not_a_member: {
    status: 403,
    agent: "Only active guild members can start a work order. Nothing was started.",
    member: "Only active guild members can start a work order. Nothing was started.",
  },
  cannot_target_self: {
    status: 400,
    agent: "The caller cannot aim a work order at themselves. Nothing was started.",
    member: "You cannot aim a work order at yourself. Nothing was started.",
  },
  target_not_a_member: {
    status: 400,
    agent: "That member is not an active guild member. Nothing was started.",
    member: "That member is not an active guild member. Nothing was started.",
  },
  recipe_not_found: {
    status: 404,
    agent: "No shared guild scan lists that recipe. Nothing was started. Ask the caller for the exact recipe or item name, or read guild_crafts for the recipes that crafters shared.",
    member: "No shared guild scan lists that recipe. Nothing was started. Try `/craft order` and pick a recipe from the list.",
  },
  key_conflict: {
    status: 409,
    agent: "That order was already started by someone else. Nothing was started.",
    member: "That order was already started by someone else. Nothing was started.",
  },
} as const satisfies Record<Exclude<CreateRefusal, "recipe_ambiguous">, { readonly status: number; readonly agent: string; readonly member: string }>;

export const CREATE_WORK_ORDER_REFUSALS = {
  not_a_member: WORK_ORDER_REFUSAL_TEXT.not_a_member.agent,
  cannot_target_self: WORK_ORDER_REFUSAL_TEXT.cannot_target_self.agent,
  target_not_a_member: WORK_ORDER_REFUSAL_TEXT.target_not_a_member.agent,
  recipe_not_found: WORK_ORDER_REFUSAL_TEXT.recipe_not_found.agent,
  key_conflict: WORK_ORDER_REFUSAL_TEXT.key_conflict.agent,
} as const satisfies Record<Exclude<CreateRefusal, "recipe_ambiguous">, string>;

export type WorkOrderDecision =
  | { readonly kind: "ambiguous"; readonly candidates: readonly CatalogRecipe[] }
  | { readonly kind: "refused"; readonly reason: Exclude<CreateRefusal, "recipe_ambiguous"> }
  | { readonly kind: "ordered"; readonly outcome: "created" | "duplicate"; readonly order: WorkOrderView };

export function decideWorkOrder(result: CreateWorkOrderResult): WorkOrderDecision {
  if (result.outcome !== "refused") return { kind: "ordered", outcome: result.outcome, order: result.order };

  if (result.reason === "recipe_ambiguous") return { kind: "ambiguous", candidates: result.candidates ?? [] };

  return { kind: "refused", reason: result.reason };
}

const omitFromJsonSchema = () => [{}, true] as const;

function plainText(max: number, min: 0 | 1) {
  return Schema.String.check(
    Schema.makeFilter(isWorkOrderText, { toJsonSchema: omitFromJsonSchema }),
  ).pipe(Schema.decodeTo(
    Schema.String.check(
      trimmedResult,
      Schema.makeFilter(text => fitsWorkOrderBytes(text, max), { toJsonSchema: omitFromJsonSchema }),
      Schema.isMinCodePoints(min),
    ),
    SchemaTransformation.trim(),
  ));
}

const CreateWorkOrderFields = Schema.Struct({
  recipe: plainText(WORK_ORDER_RECIPE_MAX, 1).annotate({ description: CREATE_WORK_ORDER_FIELDS.recipe }),
  quantity: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: WORK_ORDER_QUANTITY_MAX }))
    .annotate({ default: 1, description: CREATE_WORK_ORDER_FIELDS.quantity })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(1))),
  materials: Schema.Literals(WORK_ORDER_MATERIALS).annotate({ description: CREATE_WORK_ORDER_FIELDS.materials }),
  crafter: Schema.optionalKey(Snowflake.annotate({ description: CREATE_WORK_ORDER_FIELDS.crafter })),
  note: Schema.optionalKey(plainText(WORK_ORDER_NOTE_MAX, 0).annotate({ description: CREATE_WORK_ORDER_FIELDS.note })),
});

export type CreateWorkOrderRequest = typeof CreateWorkOrderFields.Type;

export const CreateWorkOrderInput = jsonInputWithMessage(CreateWorkOrderFields, CREATE_WORK_ORDER_INVALID_MESSAGE);

export const WorkOrderSummary = Schema.Struct({
  id: Schema.String,
  state: Schema.String,
  recipe: Schema.String,
  profession: Schema.String,
  quantity: Schema.Int,
  materials: Schema.Literals(WORK_ORDER_MATERIALS),
  targeted: Schema.Boolean,
  created_at: Schema.String,
  expires_at: Schema.String,
});

export const CreateWorkOrderOutput = Schema.Struct({
  outcome: Schema.Literals(["created", "duplicate"]),
  order: WorkOrderSummary,
  message: Schema.String,
});

export type CreateWorkOrderOutput = typeof CreateWorkOrderOutput.Type;

export const WorkOrderRecipeCandidate = Schema.Struct({
  reference: Schema.String,
  recipe: Schema.String,
  item: Schema.NullOr(Schema.String),
  profession: Schema.String,
});

export const CreateWorkOrderRefusalReason = Schema.Literals([
  "missing_call_id",
  "invalid_call_id",
  "not_a_member",
  "cannot_target_self",
  "target_not_a_member",
  "recipe_not_found",
  "key_conflict",
]);

export type CreateWorkOrderRefusalReason = typeof CreateWorkOrderRefusalReason.Type;

export const CreateWorkOrderRefusalStatus = Schema.Literals([400, 403, 404, 409]);

export type CreateWorkOrderRefusalStatus = typeof CreateWorkOrderRefusalStatus.Type;

export const ClarifyCreateWorkOrder = Schema.Struct({
  outcome: Schema.Literal("clarify"),
  reason: Schema.Literal("recipe_ambiguous"),
  status: Schema.Literal(409),
  message: Schema.String,
  candidates: Schema.Array(WorkOrderRecipeCandidate),
});

export const RefusedCreateWorkOrder = Schema.Struct({
  outcome: Schema.Literal("refused"),
  reason: CreateWorkOrderRefusalReason,
  status: CreateWorkOrderRefusalStatus,
  message: Schema.String,
});

export const UnavailableEvidenceCreateWorkOrder = Schema.Struct({
  outcome: Schema.Literal("unavailable_evidence"),
  reason: Schema.Literal("prepare"),
  message: Schema.String,
});

export const UnknownCommitCreateWorkOrder = Schema.Struct({
  outcome: Schema.Literal("unknown_commit"),
  message: Schema.String,
});

export const CreateWorkOrderFailure = Schema.Union([
  ClarifyCreateWorkOrder,
  RefusedCreateWorkOrder,
  UnavailableEvidenceCreateWorkOrder,
  UnknownCommitCreateWorkOrder,
]);

export type CreateWorkOrderFailure = typeof CreateWorkOrderFailure.Type;

export class CreateWorkOrderEvidenceUnavailable extends Schema.TaggedError<CreateWorkOrderEvidenceUnavailable>()("CreateWorkOrderEvidenceUnavailable", {
  reason: Schema.Literal("prepare"),
  message: Schema.String,
}) {}

export class CreateWorkOrderCommitUnknown extends Schema.TaggedError<CreateWorkOrderCommitUnknown>()("CreateWorkOrderCommitUnknown", {
  message: Schema.Literal(CREATE_WORK_ORDER_UNKNOWN_COMMIT_MESSAGE),
}) {}

export type CreateWorkOrderSaveInput = CreateWorkOrderRequest & { readonly now: string };

export type CreateWorkOrderWriter = (
  request: CreateWorkOrderSaveInput,
  callId: string,
) => Effect.Effect<CreateWorkOrderResult, CreateWorkOrderEvidenceUnavailable | CreateWorkOrderCommitUnknown>;

export class CreateWorkOrderAccess extends Context.Service<CreateWorkOrderAccess, {
  readonly callId?: string | undefined;
  readonly create: CreateWorkOrderWriter;
}>()("tiger/capabilities/CreateWorkOrderAccess") {}

export type CreateWorkOrderServices = CreateWorkOrderAccess | RequestTime;

export interface CreateWorkOrderClarifyReply {
  readonly outcome: "clarify";
  readonly error: string;
  readonly candidates: readonly (typeof WorkOrderRecipeCandidate.Type)[];
}

export interface CreateWorkOrderRefusalReply {
  readonly outcome: "refused";
  readonly error: string;
}

export type CreateWorkOrderWireReply =
  | CreateWorkOrderOutput
  | CreateWorkOrderClarifyReply
  | CreateWorkOrderRefusalReply;

function buildParameters(): JsonSchema.JsonSchema {
  const base = orderParameters(strictParameters(CreateWorkOrderFields));
  const properties = Predicate.isObject(base.properties) && !Array.isArray(base.properties) ? base.properties : {};

  return {
    ...base,
    properties: {
      ...properties,
      recipe: { minLength: 1, maxLength: WORK_ORDER_RECIPE_MAX, type: "string", description: CREATE_WORK_ORDER_FIELDS.recipe },
      note: { minLength: 0, maxLength: WORK_ORDER_NOTE_MAX, type: "string", description: CREATE_WORK_ORDER_FIELDS.note },
    },
  };
}

const createWorkOrderParameters = lazyValue(buildParameters);

export const createWorkOrderContract = defineContract({
  name: "create_work_order",
  description: CREATE_WORK_ORDER_DESCRIPTION,
  access: CREATE_WORK_ORDER_ACCESS,
  get parameters(): JsonSchema.JsonSchema {
    return createWorkOrderParameters();
  },
  input: CreateWorkOrderInput,
  decodeOptions: strictFields,
  output: CreateWorkOrderOutput,
  failure: CreateWorkOrderFailure,
  annotations: { readOnly: false, destructive: false, idempotent: true, openWorld: false },
});

function refuseCreateWorkOrder(
  status: CreateWorkOrderRefusalStatus,
  reason: CreateWorkOrderRefusalReason,
  message: string,
): Effect.Effect<never, CreateWorkOrderFailure> {
  return Effect.fail<CreateWorkOrderFailure>({ outcome: "refused", reason, status, message });
}

export const createWorkOrder = implement(createWorkOrderContract, request => Effect.gen(function*() {
  const { callId, create } = yield* CreateWorkOrderAccess;
  const { now } = yield* RequestTime;

  if (callId === undefined || callId.trim() === "") {
    return yield* refuseCreateWorkOrder(400, "missing_call_id", CREATE_WORK_ORDER_MISSING_CALL_ID_MESSAGE);
  }

  if (callId.length > CREATE_WORK_ORDER_CALL_ID_MAX || !isWorkOrderText(callId)) {
    return yield* refuseCreateWorkOrder(400, "invalid_call_id", CREATE_WORK_ORDER_INVALID_CALL_ID_MESSAGE);
  }

  const result = yield* create({ ...request, now }, callId).pipe(Effect.catchTags({
    CreateWorkOrderEvidenceUnavailable: missing => Effect.fail<CreateWorkOrderFailure>({
      outcome: "unavailable_evidence",
      reason: missing.reason,
      message: missing.message,
    }),
    CreateWorkOrderCommitUnknown: unknown => Effect.fail<CreateWorkOrderFailure>({
      outcome: "unknown_commit",
      message: unknown.message,
    }),
  }));

  const decision = decideWorkOrder(result);

  if (decision.kind === "ambiguous") {
    return yield* Effect.fail<CreateWorkOrderFailure>({
      outcome: "clarify",
      reason: "recipe_ambiguous",
      status: 409,
      message: CREATE_WORK_ORDER_AMBIGUOUS_MESSAGE,
      candidates: decision.candidates.map(recipe => ({
        reference: workOrderRecipeRef(recipe),
        recipe: recipe.recipe_name,
        item: recipe.item_name,
        profession: recipe.profession,
      })),
    });
  }

  if (decision.kind === "refused") {
    return yield* refuseCreateWorkOrder(WORK_ORDER_REFUSAL_TEXT[decision.reason].status, decision.reason, WORK_ORDER_REFUSAL_TEXT[decision.reason].agent);
  }

  const { order, outcome } = decision;

  return {
    outcome,
    order: {
      id: order.id,
      state: order.state,
      recipe: order.recipe_name,
      profession: order.profession,
      quantity: order.quantity,
      materials: order.materials,
      targeted: order.target_member_id !== null,
      created_at: order.created_at,
      expires_at: order.expires_at,
    },
    message: outcome === "created" ? CREATE_WORK_ORDER_CREATED_MESSAGE : CREATE_WORK_ORDER_DUPLICATE_MESSAGE,
  };
}));

export function projectCreateWorkOrderClarify(decision: typeof ClarifyCreateWorkOrder.Type): CreateWorkOrderClarifyReply {
  return {
    outcome: "clarify",
    error: decision.message,
    candidates: decision.candidates,
  };
}

export function projectCreateWorkOrderRefusal(decision: typeof RefusedCreateWorkOrder.Type): CreateWorkOrderRefusalReply {
  return {
    outcome: "refused",
    error: decision.message,
  };
}

const CreateWorkOrderClarifyWire = Schema.Struct({
  outcome: Schema.Literal("clarify"),
  error: Schema.String,
  candidates: Schema.Array(WorkOrderRecipeCandidate),
});

const CreateWorkOrderRefusalWire = Schema.Struct({
  outcome: Schema.Literal("refused"),
  error: Schema.String,
});

const CreateWorkOrderWireFailure = Schema.Union([
  CreateWorkOrderClarifyWire,
  CreateWorkOrderRefusalWire,
]);

export function projectCreateWorkOrderTool<R>(
  create: (input: Schema.Json, call: Call) => Effect.Effect<CreateWorkOrderWireReply, Error, R>,
): ReadOnlyTextTool<Error, R> {
  return wireTool(createWorkOrderContract, { output: CreateWorkOrderOutput, failure: CreateWorkOrderWireFailure }, (raw, call) => create(parseArguments(raw, "plain"), call));
}

const GuildWorkOrdersFields = Schema.Record(Schema.String, Schema.Never);

const GuildWorkOrdersInput = jsonInputWithMessage(GuildWorkOrdersFields, GUILD_WORK_ORDERS_INVALID_MESSAGE);

const AgentWorkOrderSummary = Schema.Struct({
  id: Schema.String,
  state: WorkOrderStateSchema,
  profession: Schema.String,
  recipe: Schema.String,
  item: Schema.NullOr(Schema.String),
  quantity: Schema.Int,
  materials: Schema.Literals(WORK_ORDER_MATERIALS),
  targeted: Schema.Boolean,
  created_at: Schema.String,
  expires_at: Schema.String,
});

const AgentWorkOrderBucketSchema = Schema.Struct({
  orders: Schema.Array(AgentWorkOrderSummary),
  truncated: Schema.Boolean,
});

export const GuildWorkOrdersOutput = Schema.Struct({
  available: AgentWorkOrderBucketSchema,
  claimedByMe: AgentWorkOrderBucketSchema,
  requestedByMe: AgentWorkOrderBucketSchema,
});

export type GuildWorkOrdersOutput = typeof GuildWorkOrdersOutput.Type;

export class GuildWorkOrderReads extends Context.Service<GuildWorkOrderReads, {
  readonly lists: () => Operation<AgentWorkOrderListsResult>;
}>()("tiger/capabilities/GuildWorkOrderReads") {}

export const guildWorkOrdersContract = defineContract({
  name: "guild_work_orders",
  description: "List orders I can claim, took or requested.",
  access: GUILD_WORK_ORDERS_ACCESS,
  parameters: emptyParameters(),
  chat: { arguments: "required", json: "plain", invalid: GUILD_WORK_ORDERS_INVALID_MESSAGE } as const satisfies Chat,
  input: GuildWorkOrdersInput,
  decodeOptions: strictFields,
  output: GuildWorkOrdersOutput,
  failure: Refusal,
  annotations: INTERNAL_READ_ANNOTATIONS,
});

export const guildWorkOrdersAction = implement(guildWorkOrdersContract, () =>
  Effect.flatMap(GuildWorkOrderReads, reads => reads.lists()).pipe(
    Effect.flatMap(result =>
      result.status === "not_member"
        ? refuse(GUILD_WORK_ORDERS_NOT_MEMBER_MESSAGE)
        : Effect.succeed({
            available: result.available,
            claimedByMe: result.claimedByMe,
            requestedByMe: result.requestedByMe,
          }),
    ),
  ));
