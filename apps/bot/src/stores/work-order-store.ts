import { sha256Hex } from "@tiger/core/crypto";
import { Snowflake } from "@tiger/core/discord-id";
import type { D1Database, D1Result, D1Row } from "@tiger/core/d1-types";
import { sourcesOf, sqlStateList, targetSql } from "@tiger/core/lifecycle/table";
import {
  WORK_ORDER_CRAFTER_ACTIVE_STATES,
  WorkOrderState as WorkOrderStateSchema,
  WORK_ORDER_INITIAL_STATE,
  workOrderStates,
  type WorkOrderEventType,
} from "@tiger/core/lifecycle/work-order";
import { strictFields } from "@tiger/core/schema";
import * as Context from "effect/Context";
import { isoMillis } from "./iso-millis.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { CRAFT_SCAN_LIFETIME_SECONDS, craftProfessionCode } from "./craft-format.ts";
import type { AddonJson } from "./addon-wire.ts";
import { D1Failed, d1BatchRows, d1Num, d1OptText, d1Text, likeLiteral, runCheckedD1Batch, runCheckedD1BatchWith, tryD1, tryD1Sync } from "./d1.ts";
import { READ_ELIGIBLE_MEMBER_SQL } from "./raid-ranks.ts";
import {
  WORK_ORDER_QUANTITY_MAX,
  WORK_ORDER_RECIPE_MAX,
  WORK_ORDER_NOTE_MAX,
  WORK_ORDER_MATERIALS,
  type WorkOrderMaterials,
  isWorkOrderText,
  fitsWorkOrderBytes,
} from "./work-order-policy.ts";

export const WORK_ORDER_LIFETIME_MS = 7 * 86_400_000;

export const WORK_ORDER_READ_MAX = 50;

export const WORK_ORDER_RECEIPT_KEEP_MS = 14 * 86_400_000;

export type WorkOrderView = typeof storedViewSchema.Type;

export interface CatalogRecipe {
  readonly profession: string;
  readonly recipe_key: string;
  readonly recipe_name: string;
  readonly item_name: string | null;
  readonly item_id: number | null;
  readonly recipe_id: number | null;
}

export type CreateRefusal =
  | "not_a_member"
  | "target_not_a_member"
  | "cannot_target_self"
  | "recipe_not_found"
  | "recipe_ambiguous"
  | "key_conflict";

export type ActionRefusal = typeof actionRefusalSchema.Type;

export type WorkOrderRefusal = CreateRefusal | ActionRefusal;

export type CreateWorkOrderResult =
  | { readonly outcome: "created"; readonly order: WorkOrderView }
  | { readonly outcome: "duplicate"; readonly order: WorkOrderView }
  | { readonly outcome: "refused"; readonly reason: CreateRefusal; readonly candidates?: readonly CatalogRecipe[] };

export type WorkOrderActionResult =
  | { readonly outcome: "ok"; readonly order: WorkOrderView }
  | { readonly outcome: "refused"; readonly reason: ActionRefusal };

export type WorkOrderSource = "addon" | "discord" | "bot";

export interface CreateWorkOrderInput {
  readonly source: WorkOrderSource;
  readonly key: string;
  readonly requesterId: string;
  readonly recipe: string;
  readonly quantity: number;
  readonly materials: WorkOrderMaterials;
  readonly targetMemberId?: string | undefined;
  readonly note?: string | undefined;
  readonly now: string;
}

export interface CreateWorkOrderOptions {
  readonly onWriteDispatch?: () => void;
}

export type WorkOrderAction = "claim" | "ready" | "complete" | "cancel" | "release";

export interface WorkOrderActionInput {
  readonly orderId: string;
  readonly memberId: string;
  readonly now: string;
  readonly commandId?: string | undefined;
}

export interface WorkOrderLists {
  readonly available: readonly WorkOrderView[];
  readonly claimedByMe: readonly WorkOrderView[];
  readonly requestedByMe: readonly WorkOrderView[];
}

export interface AgentWorkOrderRow {
  readonly id: string;
  readonly state: typeof WorkOrderStateSchema.Type;
  readonly profession: string;
  readonly recipe: string;
  readonly item: string | null;
  readonly quantity: number;
  readonly materials: WorkOrderMaterials;
  readonly targeted: boolean;
  readonly created_at: string;
  readonly expires_at: string;
}

export interface AgentWorkOrderBucket {
  readonly orders: readonly AgentWorkOrderRow[];
  readonly truncated: boolean;
}

export type AgentWorkOrderListsResult =
  | { readonly status: "not_member" }
  | {
      readonly status: "ok";
      readonly available: AgentWorkOrderBucket;
      readonly claimedByMe: AgentWorkOrderBucket;
      readonly requestedByMe: AgentWorkOrderBucket;
    };

const AGENT_WORK_ORDER_LIST_LIMIT = 5;

const decodeWorkOrderMaterials = Schema.decodeUnknownSync(Schema.Literals(WORK_ORDER_MATERIALS));

function readAgentWorkOrderRow(row: D1Row): AgentWorkOrderRow {
  return {
    id: d1Text(row, "id"),
    state: decodeWorkOrderState(d1Text(row, "state")),
    profession: d1Text(row, "profession"),
    recipe: d1Text(row, "recipe_name"),
    item: d1OptText(row, "item_name"),
    quantity: d1Num(row, "quantity"),
    materials: decodeWorkOrderMaterials(d1Text(row, "materials")),
    targeted: d1Num(row, "targeted") === 1,
    created_at: d1Text(row, "created_at"),
    expires_at: d1Text(row, "expires_at"),
  };
}

function readAgentBucket(result: D1Result | undefined, limit: number): AgentWorkOrderBucket {
  const rows = d1BatchRows(result);

  return {
    orders: rows.slice(0, limit).map(readAgentWorkOrderRow),
    truncated: rows.length > limit,
  };
}

const storeFailure = (operation: string, reason: string): D1Failed =>
  new D1Failed({ operation, cause: new Error(reason) });

const snowflake = Snowflake;

const plainText = (max: number, min = 0) => Schema.String.check(Schema.makeFilter(isWorkOrderText)).pipe(
  Schema.decodeTo(
    Schema.String.check(
      Schema.isMinLength(min),
      Schema.makeFilter((text: string) => fitsWorkOrderBytes(text, max)).annotate({ toJsonSchema: () => [{ maxLength: max }, true] as const }),
    ),
    SchemaTransformation.trim(),
  ),
);

const orderIdSchema = Schema.String.check(Schema.isPattern(/^wo_[a-f0-9]{32}$/u));

const requestKeySchema = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9:_-]{8,120}$/u));

export const workOrderRecipeSchema = plainText(WORK_ORDER_RECIPE_MAX, 1);

export const workOrderNoteSchema = plainText(WORK_ORDER_NOTE_MAX);

export const workOrderCreateSchema = Schema.Struct({
  request_key: requestKeySchema,
  recipe: workOrderRecipeSchema,
  quantity: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(WORK_ORDER_QUANTITY_MAX)).pipe(Schema.withDecodingDefault(Effect.succeed(1))),
  materials: Schema.Literals(WORK_ORDER_MATERIALS),
  target_member_id: Schema.optional(snowflake),
  note: Schema.optional(workOrderNoteSchema),
});

const actionBodySchema = Schema.Struct({ order_id: orderIdSchema, command_id: Schema.optional(requestKeySchema) });

const decodeWorkOrderCreate = Schema.decodeUnknownOption(workOrderCreateSchema, strictFields);

const decodeActionBody = Schema.decodeUnknownOption(actionBodySchema, strictFields);

export function parseWorkOrderCreate(json: AddonJson) {
  const parsed = decodeWorkOrderCreate(json);

  return Option.isSome(parsed) ? parsed.value : null;
}

export function parseWorkOrderAction(json: AddonJson) {
  const parsed = decodeActionBody(json);

  return Option.isSome(parsed) ? parsed.value : null;
}

type PersonColumn = "requester_id" | "target_member_id" | "crafter_id";

function nameOf(column: PersonColumn): string {
  return `COALESCE((SELECT c.first_name FROM characters c WHERE c.member_id = o.${column} AND c.is_main = 1 AND c.archived_at IS NULL ORDER BY c.id LIMIT 1),
    (SELECT m.display_name FROM members m WHERE m.id = o.${column}))`;
}

const ORDER_FIELDS = ["id", "state", "requester_id", "target_member_id", "crafter_id", "profession", "recipe_key", "recipe_name", "item_name", "item_id", "recipe_id", "quantity", "materials", "note", "created_at", "updated_at", "claimed_at", "ready_at", "closed_at", "expires_at"] as const;

const NAME_FIELDS = [["requester_name", "requester_id"], ["target_name", "target_member_id"], ["crafter_name", "crafter_id"]] as const;

const COLUMNS = `${ORDER_FIELDS.map(field => `o.${field}`).join(", ")},
  ${NAME_FIELDS.map(([alias, column]) => `${nameOf(column)} AS ${alias}`).join(", ")}`;

const ORDER_JSON = `json_object(${[...ORDER_FIELDS.map(field => `'${field}', o.${field}`), ...NAME_FIELDS.map(([alias, column]) => `'${alias}', ${nameOf(column)}`)].join(", ")})`;

const NAME_MAX = 64;

export function cleanWorkOrderName(name: string | null): string | null {
  if (name === null) return null;

  const text = name.replaceAll(/[\p{Cc}\p{Cs}]/gu, " ").replaceAll(/\s+/gu, " ").trim();
  const bytes = new TextEncoder().encode(text);

  if (bytes.length === 0) return null;

  if (bytes.length <= NAME_MAX) return text;
  let end = NAME_MAX;

  while (end > 0 && (bytes[end] ?? 0) >= 0x80 && (bytes[end] ?? 0) < 0xc0) end -= 1;

  return new TextDecoder().decode(bytes.slice(0, end)).trim() || null;
}

const decodeWorkOrderState = Schema.decodeUnknownSync(WorkOrderStateSchema);

function cleanView(row: WorkOrderView): WorkOrderView {
  return {
    ...row,
    state: decodeWorkOrderState(row.state),
    requester_name: cleanWorkOrderName(row.requester_name),
    target_name: cleanWorkOrderName(row.target_name),
    crafter_name: cleanWorkOrderName(row.crafter_name),
  };
}

function contentDigest(input: CreateWorkOrderInput): Promise<string> {
  const content = JSON.stringify([input.recipe, input.quantity, input.materials, input.targetMemberId ?? "", input.note ?? ""]);

  return sha256Hex(content);
}

const VISIBLE = "(o.target_member_id IS NULL OR o.target_member_id = ? OR o.requester_id = ?)";

const ACTIVE_MEMBER = "EXISTS (SELECT 1 FROM members m WHERE m.id = ? AND m.left_at IS NULL)";

const CATALOG_FROM = `
  FROM addon_learned_recipes r
  JOIN addon_character_crafts p USING (character_id, profession)
  JOIN characters c ON c.id = p.character_id
  JOIN members m ON m.id = c.member_id
  WHERE c.archived_at IS NULL AND m.left_at IS NULL AND p.recipes_scanned_at >= ?`;

const CATALOG_PICK = `SELECT profession, recipe_key, recipe_name, item_name, item_id, recipe_id FROM (
  SELECT r.profession, r.recipe_key, r.recipe_name, r.item_name, r.item_id, r.recipe_id,
    ROW_NUMBER() OVER (PARTITION BY r.profession, r.recipe_key ORDER BY p.recipes_scanned_at DESC, r.character_id) AS pick
  ${CATALOG_FROM}`;

const actionRefusalSchema = Schema.Literals(["not_a_member", "unknown_order", "not_visible", "stale", "already_claimed", "cannot_claim_own", "not_the_crafter", "not_the_requester", "wrong_state", "key_conflict"]);

const storedViewSchema = Schema.Struct({
  id: Schema.String, state: WorkOrderStateSchema, requester_id: Schema.String, target_member_id: Schema.NullOr(Schema.String), crafter_id: Schema.NullOr(Schema.String),
  profession: Schema.String, recipe_key: Schema.String, recipe_name: Schema.String, item_name: Schema.NullOr(Schema.String), item_id: Schema.NullOr(Schema.Finite), recipe_id: Schema.NullOr(Schema.Finite),
  quantity: Schema.Finite, materials: Schema.Literals(WORK_ORDER_MATERIALS), note: Schema.NullOr(Schema.String),
  created_at: Schema.String, updated_at: Schema.String, claimed_at: Schema.NullOr(Schema.String), ready_at: Schema.NullOr(Schema.String), closed_at: Schema.NullOr(Schema.String), expires_at: Schema.String,
  requester_name: Schema.NullOr(Schema.String), target_name: Schema.NullOr(Schema.String), crafter_name: Schema.NullOr(Schema.String),
});

const actionRecordSchema = Schema.Struct({
  action: Schema.String, order_id: Schema.String, outcome: Schema.Literals(["ok", "refused"]), reason: Schema.NullOr(Schema.String), response: Schema.NullOr(Schema.String),
});

const decodeActionRefusal = Schema.decodeUnknownSync(actionRefusalSchema);

const decodeStoredView = Schema.decodeUnknownSync(storedViewSchema, strictFields);

const decodeActionRecord = Schema.decodeUnknownSync(actionRecordSchema, strictFields);

type ActionRecord = typeof actionRecordSchema.Type;

const foldAscii = (text: string) => text.replaceAll(/[A-Z]/gu, letter => letter.toLowerCase());

function namesRecipe(order: WorkOrderView, recipe: string): boolean {
  const separator = recipe.indexOf(":");
  const byRef = separator > 0 && craftProfessionCode(recipe.slice(0, separator)) === order.profession && recipe.slice(separator + 1) === order.recipe_key;

  return byRef || foldAscii(recipe) === foldAscii(order.recipe_name) || (order.item_name !== null && foldAscii(recipe) === foldAscii(order.item_name));
}

function sameFields(order: WorkOrderView, input: CreateWorkOrderInput): boolean {
  return namesRecipe(order, input.recipe) && order.quantity === input.quantity && order.materials === input.materials
    && order.target_member_id === (input.targetMemberId ?? null) && order.note === (input.note ?? null);
}

function sameRequest(prior: { readonly order: WorkOrderView; readonly digest: string | null }, input: CreateWorkOrderInput, digest: string): CreateWorkOrderResult {
  const same = prior.digest === null ? sameFields(prior.order, input) : prior.digest === digest;

  return same ? { outcome: "duplicate", order: prior.order } : { outcome: "refused", reason: "key_conflict" };
}

const sqlTarget = (eventType: WorkOrderEventType) => targetSql(workOrderStates, eventType, "Work order");

function sqlSourcesMatch(column: string, eventType: WorkOrderEventType): string {
  const sources = sourcesOf(workOrderStates, eventType);

  return sources.length === 1
    ? `${column} = ${sqlStateList(sources)}`
    : `${column} IN (${sqlStateList(sources)})`;
}

const WORK_ORDER_INITIAL_SQL = sqlStateList([WORK_ORDER_INITIAL_STATE]);

const WORK_ORDER_CRAFTER_ACTIVE_SQL = sqlStateList(WORK_ORDER_CRAFTER_ACTIVE_STATES);

function refusalCase(action: WorkOrderAction): string {
  const own = action === "claim" ? "WHEN o.requester_id = ?1 THEN 'cannot_claim_own'"
    : action === "ready" || action === "release" ? "WHEN o.crafter_id IS NOT ?1 THEN 'not_the_crafter'"
      : "WHEN o.requester_id <> ?1 THEN 'not_the_requester'";

  const claimed = action === "claim" ? `WHEN o.state = ${sqlTarget("claim")} THEN 'already_claimed'` : "";

  return `CASE
      WHEN NOT EXISTS (SELECT 1 FROM members m WHERE m.id = ?1 AND m.left_at IS NULL) THEN 'not_a_member'
      WHEN o.id IS NULL THEN 'unknown_order'
      WHEN o.target_member_id IS NOT NULL AND o.target_member_id <> ?1 AND o.requester_id <> ?1 THEN 'not_visible'
      ${own}
      WHEN ${sqlSourcesMatch("o.state", "expire")} AND o.expires_at <= ?6 THEN 'stale'
      ${claimed}
      ELSE 'wrong_state'
    END`;
}

interface ActionSpec {
  readonly set: string;
  readonly setValues: readonly (string | number)[];
  readonly where: string;
  readonly whereValues: readonly (string | number)[];
}

function actionSpec(action: WorkOrderAction, input: WorkOrderActionInput): ActionSpec {
  const { orderId, memberId, now } = input;

  const specs = {
    claim: {
      set: `state = ${sqlTarget("claim")}, crafter_id = ?, claimed_at = ?, updated_at = ?`, setValues: [memberId, now, now],
      where: `id = ? AND ${sqlSourcesMatch("state", "claim")} AND expires_at > ? AND requester_id <> ? AND (target_member_id IS NULL OR target_member_id = ?) AND ${ACTIVE_MEMBER}`,
      whereValues: [orderId, now, memberId, memberId, memberId],
    },
    ready: {
      set: `state = ${sqlTarget("ready")}, ready_at = ?, updated_at = ?`, setValues: [now, now],
      where: `id = ? AND ${sqlSourcesMatch("state", "ready")} AND expires_at > ? AND crafter_id = ? AND ${ACTIVE_MEMBER}`,
      whereValues: [orderId, now, memberId, memberId],
    },
    complete: {
      set: `state = ${sqlTarget("complete")}, closed_at = ?, updated_at = ?`, setValues: [now, now],
      where: `id = ? AND ${sqlSourcesMatch("state", "complete")} AND requester_id = ? AND ${ACTIVE_MEMBER}`,
      whereValues: [orderId, memberId, memberId],
    },
    cancel: {
      set: `state = ${sqlTarget("cancel")}, closed_at = ?, updated_at = ?`, setValues: [now, now],
      where: `id = ? AND ${sqlSourcesMatch("state", "cancel")} AND expires_at > ? AND requester_id = ? AND ${ACTIVE_MEMBER}`,
      whereValues: [orderId, now, memberId, memberId],
    },
    release: {
      set: `state = ${sqlTarget("release")}, crafter_id = NULL, claimed_at = NULL, updated_at = ?`, setValues: [now],
      where: `id = ? AND ${sqlSourcesMatch("state", "release")} AND expires_at > ? AND crafter_id = ? AND ${ACTIVE_MEMBER}`,
      whereValues: [orderId, now, memberId, memberId],
    },
  } satisfies Record<WorkOrderAction, ActionSpec>;

  return specs[action];
}

const readLimit = (limit: number) => Math.max(1, Math.min(WORK_ORDER_READ_MAX, limit));

export class WorkOrderStore extends Context.Service<WorkOrderStore, {
  readonly create: (input: CreateWorkOrderInput, options?: CreateWorkOrderOptions) => Effect.Effect<CreateWorkOrderResult, D1Failed>;
  readonly expireStale: (now: string) => Effect.Effect<number, D1Failed>;
  readonly expireOrders: (now: string) => Effect.Effect<number, D1Failed>;
  readonly catalogRecipes: (query: string, nowSeconds: number, limit?: number) => Effect.Effect<readonly CatalogRecipe[], D1Failed>;
  readonly read: (orderId: string) => Effect.Effect<WorkOrderView | null, D1Failed>;
  readonly available: (memberId: string, now: string, limit?: number) => Effect.Effect<readonly WorkOrderView[], D1Failed>;
  readonly claimedByMe: (memberId: string, now: string, limit?: number) => Effect.Effect<readonly WorkOrderView[], D1Failed>;
  readonly requestedByMe: (memberId: string, now: string, limit?: number) => Effect.Effect<readonly WorkOrderView[], D1Failed>;
  readonly lists: (memberId: string, now: string, limit?: number) => Effect.Effect<WorkOrderLists, D1Failed>;
  readonly readAgentLists: (memberId: string, now: string, limit?: number) => Effect.Effect<AgentWorkOrderListsResult, D1Failed>;
  readonly expireAndLists: (memberId: string, now: string, limit?: number) => Effect.Effect<WorkOrderLists, D1Failed>;
  readonly action: (action: WorkOrderAction, input: WorkOrderActionInput) => Effect.Effect<WorkOrderActionResult, D1Failed>;
}>()("tiger/bot/WorkOrderStore") {
  static layer(db: D1Database): Layer.Layer<WorkOrderStore> {
    const activeMember = async (memberId: string): Promise<boolean> =>
      await db.prepare("SELECT 1 AS ok FROM members WHERE id = ? AND left_at IS NULL").bind(memberId).first() !== null;

    const readOrder = async (where: string, ...values: readonly (string | number)[]): Promise<WorkOrderView | null> => {
      const row = await db.prepare(`SELECT ${COLUMNS} FROM guild_work_orders o WHERE ${where}`).bind(...values).first<WorkOrderView>();

      return row === null ? null : cleanView(row);
    };

    const lookupRecipe = async (recipe: string, nowSeconds: number): Promise<readonly CatalogRecipe[]> => {
      const separator = recipe.indexOf(":");
      const profession = separator > 0 ? craftProfessionCode(recipe.slice(0, separator)) : null;
      const fresh = nowSeconds - CRAFT_SCAN_LIFETIME_SECONDS;

      if (profession !== null) {
        const exact = await db.prepare(`${CATALOG_PICK} AND r.profession = ? AND r.recipe_key = ?) WHERE pick = 1 LIMIT 6`)
          .bind(fresh, profession, recipe.slice(separator + 1)).all<CatalogRecipe>();

        return exact.results;
      }

      const byName = await db.prepare(`${CATALOG_PICK} AND (r.recipe_name = ? COLLATE NOCASE OR r.item_name = ? COLLATE NOCASE)) WHERE pick = 1 ORDER BY profession, recipe_key LIMIT 6`)
        .bind(fresh, recipe, recipe).all<CatalogRecipe>();

      return byName.results;
    };

    const replay = async (requestKey: string): Promise<{ readonly order: WorkOrderView; readonly digest: string | null } | null> => {
      const row = await db.prepare(`SELECT ${COLUMNS}, o.content_digest AS content_digest FROM guild_work_orders o WHERE o.request_key = ?`)
        .bind(requestKey).first<WorkOrderView & { readonly content_digest: string | null }>();

      if (row === null) return null;
      const { content_digest: digest, ...order } = row;

      return { order: cleanView(order), digest };
    };

    const expireDueStmt = (now: string) =>
      db.prepare(`SELECT 1 AS due FROM guild_work_orders WHERE ${sqlSourcesMatch("state", "expire")} AND expires_at <= ? LIMIT 1`).bind(now);

    const prepareExpireOrders = (now: string) =>
      db.prepare(`UPDATE guild_work_orders SET state = ${sqlTarget("expire")}, closed_at = ?, updated_at = ?
      WHERE ${sqlSourcesMatch("state", "expire")} AND expires_at <= ?`).bind(now, now, now);

    const runExpireOrders = async (now: string): Promise<number> => {
      const due = await expireDueStmt(now).first();

      if (due === null) return 0;

      return (await prepareExpireOrders(now).run()).meta.changes;
    };

    const expireStale = (now: string): Effect.Effect<number, D1Failed> =>
      isoMillis("work-order.expireStale", Date.parse(now) - WORK_ORDER_RECEIPT_KEEP_MS).pipe(
        Effect.flatMap(cutoff => tryD1("work-order.expireStale", async () => {
          const expireStmt = prepareExpireOrders(now);
          const pruneStmt = db.prepare("DELETE FROM guild_work_order_actions WHERE created_at < ?").bind(cutoff);

          if (db.batch !== undefined) {
            const [expired] = await runCheckedD1Batch(db, "work-order.expireStale", [expireStmt, pruneStmt]);

            return expired?.meta.changes ?? 0;
          }

          const expired = await expireStmt.run();

          if (expired.success !== true) throw new Error("work-order.expireStale expire statement did not succeed");
          const pruned = await pruneStmt.run();

          if (pruned.success !== true) throw new Error("work-order.expireStale prune statement did not succeed");

          return expired.meta.changes;
        })),
      );

    const availableStmt = (memberId: string, now: string, limit: number) =>
      db.prepare(`SELECT ${COLUMNS} FROM guild_work_orders o
      WHERE ${sqlSourcesMatch("o.state", "claim")} AND o.expires_at > ? AND o.requester_id <> ? AND ${VISIBLE} AND ${ACTIVE_MEMBER}
      ORDER BY o.created_at, o.id LIMIT ?`).bind(now, memberId, memberId, memberId, memberId, readLimit(limit));

    const claimedByMeStmt = (memberId: string, limit: number) =>
      db.prepare(`SELECT ${COLUMNS} FROM guild_work_orders o
      WHERE o.state IN (${WORK_ORDER_CRAFTER_ACTIVE_SQL}) AND o.crafter_id = ? AND ${ACTIVE_MEMBER}
      ORDER BY o.claimed_at, o.id LIMIT ?`).bind(memberId, memberId, readLimit(limit));

    const requestedByMeStmt = (memberId: string, limit: number) =>
      db.prepare(`SELECT ${COLUMNS} FROM guild_work_orders o
      WHERE o.requester_id = ? AND ${ACTIVE_MEMBER}
      ORDER BY o.created_at DESC, o.id DESC LIMIT ?`).bind(memberId, memberId, readLimit(limit));

    const cleanBatchList = (result: D1Result | undefined): readonly WorkOrderView[] =>
      d1BatchRows(result).map(row => cleanView(decodeStoredView(row)));

    const listAvailable = async (memberId: string, now: string, limit: number) =>
      (await availableStmt(memberId, now, limit).all<WorkOrderView>()).results.map(cleanView);

    const listClaimedByMe = async (memberId: string, limit: number) =>
      (await claimedByMeStmt(memberId, limit).all<WorkOrderView>()).results.map(cleanView);

    const listRequestedByMe = async (memberId: string, limit: number) =>
      (await requestedByMeStmt(memberId, limit).all<WorkOrderView>()).results.map(cleanView);

    const readLists = (operation: string, memberId: string, now: string, limit: number): Effect.Effect<WorkOrderLists, D1Failed> => {
      if (db.batch !== undefined) {
        return Effect.flatMap(
          runCheckedD1BatchWith(db, operation, () => [
            availableStmt(memberId, now, limit),
            claimedByMeStmt(memberId, limit),
            requestedByMeStmt(memberId, limit),
          ]),
          ([available, claimedByMe, requestedByMe]) => tryD1Sync(operation, () => ({
            available: cleanBatchList(available),
            claimedByMe: cleanBatchList(claimedByMe),
            requestedByMe: cleanBatchList(requestedByMe),
          })),
        );
      }

      return tryD1(operation, async () => {
        const [available, claimedByMe, requestedByMe] = await Promise.all([listAvailable(memberId, now, limit), listClaimedByMe(memberId, limit), listRequestedByMe(memberId, limit)]);

        return { available, claimedByMe, requestedByMe };
      });
    };

    const recordedAction = async (memberId: string, commandId: string): Promise<ActionRecord | null> => {
      const row = await db.prepare("SELECT action, order_id, outcome, reason, response FROM guild_work_order_actions WHERE member_id = ? AND command_id = ?")
        .bind(memberId, commandId).first<object>();

      return row === null ? null : decodeActionRecord(row);
    };

    const refusal = async (action: WorkOrderAction, input: WorkOrderActionInput): Promise<ActionRefusal> => {
      const row = await db.prepare(`SELECT ${refusalCase(action)} AS reason FROM (SELECT 1) LEFT JOIN guild_work_orders o ON o.id = ?4`)
        .bind(input.memberId, null, null, input.orderId, null, input.now).first<{ readonly reason: string }>();

      return decodeActionRefusal(row?.reason);
    };

    const readChanged = (operation: string, input: WorkOrderActionInput): Effect.Effect<WorkOrderActionResult, D1Failed> =>
      tryD1(operation, () => readOrder("o.id = ?", input.orderId)).pipe(
        Effect.flatMap(order =>
          order === null
            ? Effect.fail(storeFailure(operation, "The changed work order could not be read"))
            : Effect.succeed({ outcome: "ok" as const, order })),
      );

    const replayedAction = (operation: string, recorded: ActionRecord, action: WorkOrderAction, input: WorkOrderActionInput): Effect.Effect<WorkOrderActionResult, D1Failed> => {
      if (recorded.action !== action || recorded.order_id !== input.orderId) return Effect.succeed({ outcome: "refused", reason: "key_conflict" });

      if (recorded.outcome === "refused") {
        return tryD1(operation, async () => ({ outcome: "refused" as const, reason: decodeActionRefusal(recorded.reason) }));
      }

      if (recorded.response === null) return readChanged(operation, input);
      const rawResponse = recorded.response;

      return tryD1(operation, async () => ({ outcome: "ok" as const, order: cleanView(decodeStoredView(JSON.parse(rawResponse))) }));
    };

    return Layer.succeed(WorkOrderStore, WorkOrderStore.of({
      create: (input, options) => tryD1("work-order.create", async () => {
        if (!await activeMember(input.requesterId)) return { kind: "done" as const, result: { outcome: "refused" as const, reason: "not_a_member" as const } };

        const requestKey = `${input.source}:${input.requesterId}:${input.key}`;
        const digest = await contentDigest(input);
        const prior = await replay(requestKey);

        if (prior !== null) return { kind: "done" as const, result: sameRequest(prior, input, digest) };

        if (input.targetMemberId !== undefined) {
          if (input.targetMemberId === input.requesterId) return { kind: "done" as const, result: { outcome: "refused" as const, reason: "cannot_target_self" as const } };

          if (!await activeMember(input.targetMemberId)) return { kind: "done" as const, result: { outcome: "refused" as const, reason: "target_not_a_member" as const } };
        }

        const found = await lookupRecipe(input.recipe, Math.floor(Date.parse(input.now) / 1000));

        if (found.length === 0) return { kind: "done" as const, result: { outcome: "refused" as const, reason: "recipe_not_found" as const } };

        if (found.length > 1) return { kind: "done" as const, result: { outcome: "refused" as const, reason: "recipe_ambiguous" as const, candidates: found.slice(0, 5) } };

        const recipe = found[0];

        return { kind: "insert" as const, requestKey, digest, recipe };
      }).pipe(Effect.flatMap(step => {
        if (step.kind === "done") return Effect.succeed(step.result);

        if (step.recipe === undefined) return Effect.fail(storeFailure("work-order.create", "The catalog lookup returned no recipe"));
        const recipe = step.recipe;
        const id = `wo_${crypto.randomUUID().replaceAll("-", "")}`;
        const targetMemberId = input.targetMemberId ?? null;

        return isoMillis("work-order.create", Date.parse(input.now) + WORK_ORDER_LIFETIME_MS).pipe(
          Effect.flatMap(expiresAt => tryD1("work-order.create", async () => {
            const stmt = db.prepare(`INSERT INTO guild_work_orders
      (id, request_key, requester_id, target_member_id, profession, recipe_key, recipe_name, item_name, item_id, recipe_id,
        quantity, materials, note, state, created_at, updated_at, expires_at, content_digest)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${WORK_ORDER_INITIAL_SQL}, ?, ?, ?, ?
      WHERE ${ACTIVE_MEMBER} AND (? IS NULL OR ${ACTIVE_MEMBER})
      ON CONFLICT (request_key) DO NOTHING RETURNING id`)
              .bind(id, step.requestKey, input.requesterId, targetMemberId, recipe.profession, recipe.recipe_key, recipe.recipe_name,
                recipe.item_name, recipe.item_id, recipe.recipe_id, input.quantity, input.materials, input.note ?? null,
                input.now, input.now, expiresAt, step.digest, input.requesterId, targetMemberId, targetMemberId);

            options?.onWriteDispatch?.();
            const inserted = await stmt.all<{ readonly id: string }>();

            if (inserted.results.length > 0) {
              const created = await readOrder("o.id = ?", id);

              return { kind: "created" as const, order: created };
            }

            const existing = await replay(step.requestKey);

            if (existing !== null) {
              return {
                kind: "done" as const,
                result: existing.order.requester_id === input.requesterId ? sameRequest(existing, input, step.digest) : { outcome: "refused" as const, reason: "key_conflict" as const },
              };
            }

            if (targetMemberId !== null && await activeMember(input.requesterId)) return { kind: "done" as const, result: { outcome: "refused" as const, reason: "target_not_a_member" as const } };

            return { kind: "done" as const, result: { outcome: "refused" as const, reason: "not_a_member" as const } };
          })),
          Effect.flatMap(outcome => {
            if (outcome.kind === "done") return Effect.succeed(outcome.result);

            return outcome.order === null
              ? Effect.fail(storeFailure("work-order.create", "The created work order could not be read"))
              : Effect.succeed({ outcome: "created" as const, order: outcome.order });
          }),
        );
      })),

      expireStale,

      expireOrders: now => tryD1("work-order.expireOrders", () => runExpireOrders(now)),

      catalogRecipes: (query, nowSeconds, limit = 25) => tryD1("work-order.catalogRecipes", async () => {
        const escaped = `%${likeLiteral(query.trim())}%`;

        const rows = await db.prepare(`${CATALOG_PICK} AND (r.recipe_name LIKE ? ESCAPE '\\' OR r.item_name LIKE ? ESCAPE '\\')) WHERE pick = 1 ORDER BY recipe_name COLLATE NOCASE, profession, recipe_key LIMIT ?`)
          .bind(nowSeconds - CRAFT_SCAN_LIFETIME_SECONDS, escaped, escaped, Math.max(1, Math.min(WORK_ORDER_READ_MAX, limit))).all<CatalogRecipe>();

        return rows.results;
      }),

      read: orderId => tryD1("work-order.read", () => readOrder("o.id = ?", orderId)),

      available: (memberId, now, limit = 25) =>
        expireStale(now).pipe(Effect.flatMap(() => tryD1("work-order.available", () => listAvailable(memberId, now, limit)))),

      claimedByMe: (memberId, now, limit = 25) =>
        expireStale(now).pipe(Effect.flatMap(() => tryD1("work-order.claimedByMe", () => listClaimedByMe(memberId, limit)))),

      requestedByMe: (memberId, now, limit = 25) =>
        expireStale(now).pipe(Effect.flatMap(() => tryD1("work-order.requestedByMe", () => listRequestedByMe(memberId, limit)))),

      lists: (memberId, now, limit = 25) => readLists("work-order.lists", memberId, now, limit),

      readAgentLists: (memberId, now, limit = AGENT_WORK_ORDER_LIST_LIMIT) => {
        const capped = Math.max(1, Math.min(20, limit));
        const fetchLimit = capped + 1;

        return Effect.flatMap(
          runCheckedD1BatchWith(db, "work-order.readAgentLists", () => [
            db.prepare(READ_ELIGIBLE_MEMBER_SQL).bind(memberId),
            db.prepare(`SELECT o.id, o.state, o.profession, o.recipe_name, o.item_name, o.quantity, o.materials,
              (o.target_member_id IS NOT NULL) AS targeted, o.created_at, o.expires_at
              FROM guild_work_orders o
              WHERE ${sqlSourcesMatch("o.state", "claim")} AND o.expires_at > ? AND o.requester_id <> ? AND ${VISIBLE}
              ORDER BY o.created_at, o.id
              LIMIT ?`).bind(now, memberId, memberId, memberId, fetchLimit),
            db.prepare(`SELECT o.id, o.state, o.profession, o.recipe_name, o.item_name, o.quantity, o.materials,
              (o.target_member_id IS NOT NULL) AS targeted, o.created_at, o.expires_at
              FROM guild_work_orders o
              WHERE o.crafter_id = ? AND o.state IN (${WORK_ORDER_CRAFTER_ACTIVE_SQL})
                AND (NOT (${sqlSourcesMatch("o.state", "expire")}) OR o.expires_at > ?)
              ORDER BY o.claimed_at, o.id
              LIMIT ?`).bind(memberId, now, fetchLimit),
            db.prepare(`SELECT o.id,
              CASE WHEN ${sqlSourcesMatch("o.state", "expire")} AND o.expires_at <= ? THEN ${sqlTarget("expire")} ELSE o.state END AS state,
              o.profession, o.recipe_name, o.item_name, o.quantity, o.materials,
              (o.target_member_id IS NOT NULL) AS targeted, o.created_at, o.expires_at
              FROM guild_work_orders o
              WHERE o.requester_id = ?
              ORDER BY o.created_at DESC, o.id DESC
              LIMIT ?`).bind(now, memberId, fetchLimit),
          ]),
          ([memberRes, availableRes, claimedRes, requestedRes]) => tryD1Sync("work-order.readAgentLists", (): AgentWorkOrderListsResult => {
            if (d1BatchRows(memberRes).length === 0) return { status: "not_member" };

            return {
              status: "ok",
              available: readAgentBucket(availableRes, capped),
              claimedByMe: readAgentBucket(claimedRes, capped),
              requestedByMe: readAgentBucket(requestedRes, capped),
            };
          }),
        );
      },

      expireAndLists: (memberId, now, limit = 25) => Effect.gen(function* () {
        if (db.batch === undefined) {
          yield* tryD1("work-order.expireAndLists", () => runExpireOrders(now));

          return yield* readLists("work-order.expireAndLists", memberId, now, limit);
        }

        const [due, available, claimedByMe, requestedByMe] = yield* runCheckedD1BatchWith(db, "work-order.expireAndLists", () => [
          expireDueStmt(now),
          availableStmt(memberId, now, limit),
          claimedByMeStmt(memberId, limit),
          requestedByMeStmt(memberId, limit),
        ]);

        if (yield* tryD1Sync("work-order.expireAndLists", () => d1BatchRows(due).length === 0)) {
          return yield* tryD1Sync("work-order.expireAndLists", () => ({
            available: cleanBatchList(available),
            claimedByMe: cleanBatchList(claimedByMe),
            requestedByMe: cleanBatchList(requestedByMe),
          }));
        }

        const [, freshAvailable, freshClaimed, freshRequested] = yield* runCheckedD1BatchWith(db, "work-order.expireAndLists", () => [
          prepareExpireOrders(now),
          availableStmt(memberId, now, limit),
          claimedByMeStmt(memberId, limit),
          requestedByMeStmt(memberId, limit),
        ]);

        return yield* tryD1Sync("work-order.expireAndLists", () => ({
          available: cleanBatchList(freshAvailable),
          claimedByMe: cleanBatchList(freshClaimed),
          requestedByMe: cleanBatchList(freshRequested),
        }));
      }),

      action: (action, input) => {
        const operation = `work-order.${action}`;
        const { commandId } = input;

        if (commandId === undefined || db.batch === undefined) {
          return tryD1(operation, async () => {
            if (!await activeMember(input.memberId)) return { kind: "refused" as const, reason: "not_a_member" as const };
            const spec = actionSpec(action, input);

            const written = await db.prepare(`UPDATE guild_work_orders SET ${spec.set} WHERE ${spec.where} RETURNING id`)
              .bind(...spec.setValues, ...spec.whereValues).all<{ readonly id: string }>();

            return written.results.length === 0
              ? { kind: "refused" as const, reason: await refusal(action, input) }
              : { kind: "changed" as const };
          }).pipe(Effect.flatMap(result =>
            result.kind === "refused"
              ? Effect.succeed({ outcome: "refused" as const, reason: result.reason })
              : readChanged(operation, input)));
        }

        return tryD1(operation, async () => {
          const recorded = await recordedAction(input.memberId, commandId);

          if (recorded !== null) return recorded;

          const spec = actionSpec(action, input);
          const token = crypto.randomUUID();

          const success = db.prepare(`INSERT INTO guild_work_order_actions (member_id, command_id, action, order_id, outcome, token, created_at)
      SELECT ?, ?, ?, ?, 'ok', ?, ? WHERE EXISTS (SELECT 1 FROM guild_work_orders WHERE ${spec.where})
      ON CONFLICT (member_id, command_id) DO NOTHING`)
            .bind(input.memberId, commandId, action, input.orderId, token, input.now, ...spec.whereValues);

          const change = db.prepare(`UPDATE guild_work_orders SET ${spec.set} WHERE ${spec.where}
      AND EXISTS (SELECT 1 FROM guild_work_order_actions a WHERE a.member_id = ? AND a.command_id = ? AND a.token = ?)`)
            .bind(...spec.setValues, ...spec.whereValues, input.memberId, commandId, token);

          const answer = db.prepare(`UPDATE guild_work_order_actions
      SET response = (SELECT ${ORDER_JSON} FROM guild_work_orders o WHERE o.id = guild_work_order_actions.order_id)
      WHERE member_id = ? AND command_id = ? AND token = ? AND outcome = 'ok'`)
            .bind(input.memberId, commandId, token);

          const refused = db.prepare(`INSERT INTO guild_work_order_actions (member_id, command_id, action, order_id, outcome, reason, token, created_at)
      SELECT ?1, ?2, ?3, ?4, 'refused', ${refusalCase(action)}, ?5, ?6
      FROM (SELECT 1) LEFT JOIN guild_work_orders o ON o.id = ?4
      WHERE NOT EXISTS (SELECT 1 FROM guild_work_order_actions a WHERE a.member_id = ?1 AND a.command_id = ?2)`)
            .bind(input.memberId, commandId, action, input.orderId, token, input.now);

          await runCheckedD1Batch(db, operation, [success, change, answer, refused]);

          return recordedAction(input.memberId, commandId);
        }).pipe(Effect.flatMap(first =>
          first === null
            ? Effect.fail(storeFailure(operation, "The work order command left no record"))
            : replayedAction(operation, first, action, input)));
      },
    }));
  }
}
