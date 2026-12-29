import { CHARACTER_CLASSES } from "@tiger/core/character-classes";
import { RAID_RANKS, RAID_RANK_SQL } from "./raid-ranks.ts";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { D1Database, D1PreparedStatement } from "@tiger/core/d1-types";
import { prepareSelectJobInsertStatement, type Actor } from "./jobs-store.ts";
import { storedStrings } from "./stored-strings.ts";
import { D1Failed, tryD1 } from "./d1.ts";
import type { PostOnceFence } from "./post-once-store.ts";
import { RAID_UPLOAD_SECONDS } from "./quartermaster-store.ts";

export const gearDeliveryPostOnceFence = (key: string): PostOnceFence => ({
  existsSql: "SELECT 1 FROM gear_deliveries WHERE key = ? AND result_ref IS NULL",
  bindings: [key],
  errorMessage: "Gear delivery result was not stored",
});

export class GearStoreError extends Data.TaggedError("GearStoreError")<{
  readonly code: "invalid_actor" | "invalid_text" | "batch_required";
  readonly reason: string;
}> {}

export const mapGearError = (error: D1Failed): D1Failed =>
  error.cause instanceof GearStoreError
    ? new D1Failed({ operation: error.operation, cause: new Error(error.cause.reason) })
    : error;

const DELIVERY_KINDS = ["candidate", "loot-review", "deploy"] as const;

const DELIVERY_STATES = ["pending", "waiting", "sent"] as const;

export type GearDeliveryKind = typeof DELIVERY_KINDS[number];

export type GearDeliveryState = typeof DELIVERY_STATES[number];

export type GearOutcome =
  | "ok" | "not_authorized" | "missing_main" | "invalid" | "not_found"
  | "not_approved" | "missing_raid" | "raid_not_current" | "raid_open" | "addon_booked"
  | "target_not_eligible" | "target_archived" | "already_recorded" | "duplicate";

export interface GearBisRow {
  readonly list_id: number;
  readonly class: string;
  readonly spec: string;
  readonly phase: string;
  readonly version: number;
  readonly item_slot: string;
  readonly rank: number;
  readonly item_id: number | null;
  readonly item_name: string;
  readonly item_url: string | null;
  readonly item_source: string;
  readonly kb_doc_id: string;
  readonly kb_title: string;
  readonly kb_source: string;
}

export interface GearDeliveryRecord {
  readonly key: string;
  readonly interaction_id: string;
  readonly kind: GearDeliveryKind;
  readonly actor_id: string;
  readonly loot_id: number | null;
  readonly payload: string;
  readonly thread_ref: string | null;
  readonly result_ref: string | null;
  readonly state: GearDeliveryState;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface GearLootRecord {
  readonly id: number;
  readonly raid_id: number;
  readonly character_id: number;
  readonly member_id: string;
  readonly character_first_name: string;
  readonly character_last_name: string;
  readonly item_id: number | null;
  readonly item_name: string;
  readonly boss: string | null;
  readonly awarded_by: string;
  readonly reason: string | null;
  readonly awarded_at: string;
  readonly interaction_id: string | null;
  readonly review_post_ref: string | null;
}

export interface BisInput {
  readonly spec?: string | undefined;
  readonly className?: string | undefined;
}

interface BisSelector {
  readonly className: string;
  readonly spec: string;
}

function parseBisSelector(rawSpec: string, rawClass?: string): BisSelector {
  const trimmedSpec = rawSpec.trim();
  const trimmedClass = rawClass?.trim() ?? "";

  if (trimmedClass !== "") return { className: trimmedClass, spec: trimmedSpec };

  const colon = trimmedSpec.indexOf(":");

  if (colon > 0 && colon < trimmedSpec.length - 1) {
    const classPart = trimmedSpec.slice(0, colon).trim();
    const specPart = trimmedSpec.slice(colon + 1).trim();

    if (classPart !== "" && specPart !== "") return { className: classPart, spec: specPart };
  }

  const lower = trimmedSpec.toLowerCase();

  for (const cls of CHARACTER_CLASSES) {
    if (lower.endsWith(` ${cls}`)) {
      const specPart = trimmedSpec.slice(0, trimmedSpec.length - cls.length - 1).trim();

      if (specPart !== "") return { className: cls, spec: specPart };
    }

    if (lower.startsWith(`${cls} `)) {
      const specPart = trimmedSpec.slice(cls.length + 1).trim();

      if (specPart !== "") return { className: cls, spec: specPart };
    }
  }

  return { className: "", spec: trimmedSpec };
}

export interface RecordLootInput {
  readonly raidId: number;
  readonly memberId: string;
  readonly itemName: string;
  readonly boss: string;
  readonly reason: string;
  readonly interactionId: string;
  readonly now: string;
  readonly secondCopy?: boolean | undefined;
}

export interface LootRecordWrite extends RecordLootInput {
  readonly characterId: number;
  readonly commitToken: string | null;
  readonly anyOfficer?: boolean;
  readonly mainAt?: "now" | "start";
}

interface MemberRow { readonly id: string; readonly rank: string; readonly duties: string; readonly left_at: string | null; }

interface CharacterRow { readonly id: number; readonly member_id: string; readonly first_name: string; readonly last_name: string; readonly class: string; readonly spec: string; readonly role: string; }

interface RaidRow { readonly id: number; readonly starts_at: string; readonly ends_at: string; readonly instance: string; readonly status: string; readonly discord_thread: string | null; }

const LOOT_COLUMNS = `
  l.id, l.raid_id, l.character_id, c.member_id,
  c.first_name AS character_first_name, c.last_name AS character_last_name,
  l.item_id, l.item_name, l.boss, l.awarded_by, l.reason, l.awarded_at, l.interaction_id, l.review_post_ref
`;

const DELIVERY_COLUMNS = `key, interaction_id, kind, actor_id, loot_id, payload, thread_ref, result_ref, state, created_at, updated_at`;

const DELIVERY_KIND_NAMES: ReadonlySet<string> = new Set(DELIVERY_KINDS);

const DELIVERY_STATE_NAMES: ReadonlySet<string> = new Set(DELIVERY_STATES);

const MANUAL_MARGIN_SECONDS = 600;

const RAID_OPEN_SQL = `EXISTS (SELECT 1 FROM raids AS r WHERE r.id = ? AND (r.status = 'live' OR CAST(strftime('%s', r.ends_at) AS INTEGER) > CAST(strftime('%s', ?) AS INTEGER)
  OR (CAST(strftime('%s', r.ends_at) AS INTEGER) + ${RAID_UPLOAD_SECONDS + MANUAL_MARGIN_SECONDS} >= CAST(strftime('%s', ?) AS INTEGER) AND NOT EXISTS (SELECT 1 FROM addon_raid_settlements AS s WHERE s.raid_id = r.id AND s.state = 'settled'))))`;

const SETTLEMENT_OPEN_SQL = "EXISTS (SELECT 1 FROM addon_raid_settlements WHERE raid_id = ? AND state <> 'settled')";

const COPY_BOOKED_SQL = "EXISTS (SELECT 1 FROM addon_awards WHERE raid_id = ? AND state = 'delivered' AND lower(boss) = lower(?) AND lower(item_name) = lower(?))";

const DUPLICATE_COPY_SQL = `EXISTS (
  SELECT 1
  FROM loot AS l
  JOIN characters AS c ON c.id = l.character_id
  WHERE l.raid_id = ?
    AND c.member_id = ?
    AND lower(trim(l.item_name)) = lower(trim(?))
)`;

export const MANUAL_COPY_WHERE = "raid_id = ? AND lower(boss) = lower(?) AND lower(item_name) = lower(?) AND COALESCE(interaction_id, '') NOT LIKE 'qm-drop-%'";

export const MANUAL_COPY_SQL = `EXISTS (SELECT 1 FROM loot WHERE ${MANUAL_COPY_WHERE})`;

const storeFailure = (operation: string, code: GearStoreError["code"], reason: string): D1Failed =>
  new D1Failed({ operation, cause: new GearStoreError({ code, reason }) });

function hasLootDuty(member: MemberRow): boolean {
  return member.rank === "gm" || member.rank === "officer" && storedStrings(member.duties).includes("loot");
}

function isDeliveryKind(value: string): value is GearDeliveryKind {
  return DELIVERY_KIND_NAMES.has(value);
}

function isDeliveryState(value: string): value is GearDeliveryState {
  return DELIVERY_STATE_NAMES.has(value);
}

function toDelivery(row: GearDeliveryRecord): GearDeliveryRecord | null {
  return isDeliveryKind(row.kind) && isDeliveryState(row.state) ? row : null;
}

function checkActor(operation: string, actor: Actor): D1Failed | null {
  return actor.member_id.trim() === "" ? storeFailure(operation, "invalid_actor", "actor.member_id must not be empty") : null;
}

function normalizeText(value: string, max = 200): string | null {
  const result = value.trim();

  return result === "" || result.length > max ? null : result;
}

function manualBinds(input: Pick<RecordLootInput, "raidId" | "now" | "boss" | "itemName">): readonly (string | number)[] {
  return [input.raidId, input.now, input.now, input.raidId, input.raidId, input.boss, input.itemName];
}

export function lootRecordStatements(db: D1Database, actor: Actor, input: LootRecordWrite): readonly D1PreparedStatement[] {
  const { interactionId, now, commitToken } = input;
  const reviewJobId = `gear-loot-review:${interactionId}`;
  const gate = "(? IS NULL OR EXISTS (SELECT 1 FROM qm_drops WHERE delivery_token = ? AND state = 'delivered'))";
  const recorderSql = input.anyOfficer === true ? "rank IN ('gm', 'officer')" : `(rank = 'gm' OR (rank = 'officer' AND json_valid(duties) = 1 AND EXISTS (SELECT 1 FROM json_each(duties) WHERE value = 'loot')))`;
  const mainSql = input.mainAt === "start" ? "" : "AND is_main = 1";
  const manual = commitToken === null;

  const manualSql = manual
    ? `AND NOT (${RAID_OPEN_SQL} OR ${SETTLEMENT_OPEN_SQL} OR ${COPY_BOOKED_SQL}) AND (? = 1 OR NOT ${DUPLICATE_COPY_SQL})`
    : `AND NOT ${MANUAL_COPY_SQL}`;

  const guardBinds = manual
    ? [...manualBinds(input), input.secondCopy === true ? 1 : 0, input.raidId, input.memberId, input.itemName]
    : [input.raidId, input.boss, input.itemName];

  return [
    db.prepare(`INSERT INTO loot (raid_id, character_id, item_id, item_name, boss, awarded_by, reason, awarded_at, interaction_id)
      SELECT ?, ?, NULL, ?, ?, ?, ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM raids WHERE id = ? AND status <> 'cancelled' AND starts_at <= ?)
        AND EXISTS (SELECT 1 FROM members WHERE id = ? AND left_at IS NULL AND rank IN (${RAID_RANK_SQL}))
        AND EXISTS (SELECT 1 FROM characters WHERE id = ? AND member_id = ? ${mainSql} AND archived_at IS NULL)
        AND EXISTS (SELECT 1 FROM members WHERE id = ? AND left_at IS NULL AND ${recorderSql})
        AND ${gate}
        ${manualSql}
      ON CONFLICT(interaction_id) WHERE interaction_id IS NOT NULL DO NOTHING`)
      .bind(input.raidId, input.characterId, input.itemName, input.boss, actor.member_id, input.reason, now, interactionId, input.raidId, now, input.memberId, input.characterId, input.memberId, actor.member_id, commitToken, commitToken, ...guardBinds),
    db.prepare(`INSERT OR IGNORE INTO gear_deliveries (key, interaction_id, kind, actor_id, loot_id, payload, state, created_at, updated_at) SELECT ?, ?, 'loot-review', ?, id, '{}', 'pending', ?, ? FROM loot WHERE interaction_id = ? AND ${gate}`).bind(reviewJobId, interactionId, actor.member_id, now, now, interactionId, commitToken, commitToken),
    prepareSelectJobInsertStatement(db, {
      id: reviewJobId,
      jobKey: reviewJobId,
      kind: "gear_review_delivery",
      payload: JSON.stringify({ delivery_key: reviewJobId }),
      now,
      whereSql: `EXISTS (SELECT 1 FROM loot WHERE interaction_id = ?) AND ${gate}`,
      whereValues: [interactionId, commitToken, commitToken],
    }),
  ];
}

const approvedBis = (membersOnly: boolean) => `SELECT bl.id AS list_id, bl.class, bl.spec, bl.phase, bl.version, bi.slot AS item_slot, bi.rank, bi.item_id, bi.item_name, bi.item_url, bi.source AS item_source, kd.id AS kb_doc_id, kd.title AS kb_title, kd.source AS kb_source
        FROM bis_lists AS bl INNER JOIN bis_items AS bi ON bi.list_id = bl.id INNER JOIN kb_docs AS kd ON kd.id = bl.kb_doc_id
        WHERE bl.status = 'approved' AND (? = '' OR lower(bl.spec) = lower(?)) AND (? = '' OR lower(bl.class) = lower(?)) AND trim(kd.body_r2_key) <> '' AND trim(kd.source) <> '' AND trim(bi.source) <> ''
        ${membersOnly ? "AND kd.audience IN ('members', 'public')" : ""}
        ORDER BY bl.class, bl.phase, bl.spec, bl.id, bi.slot, bi.rank
      `;

export class GearStore extends Context.Service<GearStore, {
  readonly approvedLists: () => Effect.Effect<readonly GearBisRow[], D1Failed>;
  readonly bis: (actor: Actor, input: BisInput) => Effect.Effect<{ outcome: GearOutcome; rows: readonly GearBisRow[] }, D1Failed>;
  readonly bisForListSpec: (actor: Actor, listId: number) => Effect.Effect<{ outcome: GearOutcome; rows: readonly GearBisRow[] }, D1Failed>;
  readonly recordLoot: (actor: Actor, input: RecordLootInput) => Effect.Effect<{
    outcome: GearOutcome; record: GearLootRecord | null; created: boolean; reviewJobId: string | null;
  }, D1Failed>;
  readonly getDelivery: (key: string) => Effect.Effect<GearDeliveryRecord | null, D1Failed>;
  readonly getLoot: (id: number) => Effect.Effect<GearLootRecord | null, D1Failed>;
  readonly setDeliveryThread: (key: string, threadRef: string, now: string) => Effect.Effect<boolean, D1Failed>;
  readonly setDeliveryResult: (key: string, resultRef: string, now: string) => Effect.Effect<boolean, D1Failed>;
  readonly setDeliveryWaiting: (key: string, now: string) => Effect.Effect<boolean, D1Failed>;
  readonly readRaidDiscordThread: (raidId: number) => Effect.Effect<{ readonly discord_thread: string | null } | null, D1Failed>;
  readonly listPendingDeliveries: () => Effect.Effect<readonly { readonly key: string }[], D1Failed>;
}>()("tiger/bot/GearStore") {
  static layer(db: D1Database): Layer.Layer<GearStore> {
    const readMember = (id: string) =>
      tryD1("gear.readMember", () =>
        db.prepare("SELECT id, rank, duties, left_at FROM members WHERE id = ?").bind(id).first<MemberRow>());

    const readActiveMember = (id: string) =>
      Effect.map(readMember(id), row => (row?.left_at === null ? row : null));

    const readMain = (memberId: string) =>
      tryD1("gear.readMain", () =>
        db.prepare("SELECT id, member_id, first_name, last_name, class, spec, role FROM characters WHERE member_id = ? AND is_main = 1 AND archived_at IS NULL").bind(memberId).first<CharacterRow>());

    const readRaid = (id: number) =>
      tryD1("gear.readRaid", () =>
        db.prepare("SELECT id, starts_at, ends_at, instance, status, discord_thread FROM raids WHERE id = ?").bind(id).first<RaidRow>());

    const readLoot = (interactionId: string) =>
      tryD1("gear.readLoot", () =>
        db.prepare(`SELECT ${LOOT_COLUMNS} FROM loot AS l INNER JOIN characters AS c ON c.id = l.character_id WHERE l.interaction_id = ?`).bind(interactionId).first<GearLootRecord>());

    const readLootById = (id: number) =>
      tryD1("gear.readLootById", () =>
        db.prepare(`SELECT ${LOOT_COLUMNS} FROM loot AS l INNER JOIN characters AS c ON c.id = l.character_id WHERE l.id = ?`).bind(id).first<GearLootRecord>());

    const readDelivery = (key: string) =>
      tryD1("gear.readDelivery", async () => {
        const row = await db.prepare(`SELECT ${DELIVERY_COLUMNS} FROM gear_deliveries WHERE key = ?`).bind(key).first<GearDeliveryRecord>();

        return row === null ? null : toDelivery(row);
      });

    const manualRefusal = (input: Pick<RecordLootInput, "raidId" | "now" | "boss" | "itemName">) =>
      tryD1("gear.manualRefusal", async (): Promise<"raid_open" | "addon_booked" | null> => {
        const row = await db.prepare(`SELECT ${RAID_OPEN_SQL} AS open, ${SETTLEMENT_OPEN_SQL} AS unsettled, ${COPY_BOOKED_SQL} AS booked`).bind(...manualBinds(input)).first<{ readonly open: number; readonly unsettled: number; readonly booked: number }>();

        if (row === null || row.open === 1 || row.unsettled === 1) return "raid_open";

        return row.booked === 1 ? "addon_booked" : null;
      });

    const hasDuplicateCopy = (input: Pick<RecordLootInput, "raidId" | "memberId" | "itemName">) =>
      tryD1("gear.hasDuplicateCopy", async () =>
        await db.prepare(`SELECT 1 AS found WHERE ${DUPLICATE_COPY_SQL}`).bind(input.raidId, input.memberId, input.itemName).first() !== null);

    const setDeliveryResult = (key: string, resultRef: string, now: string) => Effect.gen(function* () {
      const normalizedKey = normalizeText(key, 200);

      if (normalizedKey === null) return yield* Effect.fail(storeFailure("gear.setDeliveryResult", "invalid_text", "delivery is invalid"));
      const normalizedResult = normalizeText(resultRef, 500);

      if (normalizedResult === null) return yield* Effect.fail(storeFailure("gear.setDeliveryResult", "invalid_text", "result is invalid"));

      const result = yield* tryD1("gear.setDeliveryResult", () =>
        db.prepare("UPDATE gear_deliveries SET result_ref = ?, state = 'sent', updated_at = ? WHERE key = ? AND result_ref IS NULL").bind(normalizedResult, now, normalizedKey).run());

      if (result.meta.changes === 1 && normalizedKey.startsWith("gear-loot-review:")) {
        yield* tryD1("gear.setDeliveryResult.loot", () =>
          db.prepare("UPDATE loot SET review_post_ref = ? WHERE interaction_id = (SELECT interaction_id FROM gear_deliveries WHERE key = ?)").bind(resultRef, normalizedKey).run());
      }

      return result.meta.changes === 1;
    });

    return Layer.succeed(GearStore, GearStore.of({
      approvedLists: () => tryD1("gear.approvedLists", async () =>
        (await db.prepare(approvedBis(true)).bind("", "", "", "").all<GearBisRow>()).results),
      bis: (actor, input) => Effect.gen(function* () {
        const actorError = checkActor("gear.bis", actor);

        if (actorError !== null) return yield* Effect.fail(actorError);
        const member = yield* readActiveMember(actor.member_id);

        if (member === null || !RAID_RANKS.has(member.rank)) return { outcome: "not_authorized", rows: [] };
        let spec = input.spec?.trim() ?? "";
        let className = input.className?.trim() ?? "";

        if (spec === "" && className === "") {
          const main = yield* readMain(actor.member_id);

          if (main === null) return { outcome: "missing_main", rows: [] };
          spec = main.spec;
          className = main.class;
        } else {
          const parsed = parseBisSelector(spec, className);
          spec = parsed.spec;
          className = parsed.className;
        }

        if (spec.length === 0 || spec.length > 100 || className.length > 100) return { outcome: "invalid", rows: [] };

        const rows = yield* tryD1("gear.bis", () => db.prepare(approvedBis(false)).bind(spec, spec, className, className).all<GearBisRow>());

        return rows.results.length === 0 ? { outcome: "not_approved", rows: [] } : { outcome: "ok", rows: rows.results };
      }),
      bisForListSpec: (actor, listId) => Effect.gen(function* () {
        const actorError = checkActor("gear.bisForListSpec", actor);

        if (actorError !== null) return yield* Effect.fail(actorError);
        const member = yield* readActiveMember(actor.member_id);

        if (member === null || !RAID_RANKS.has(member.rank)) return { outcome: "not_authorized", rows: [] };

        if (!Number.isSafeInteger(listId) || listId < 1) return { outcome: "invalid", rows: [] };

        const rows = yield* tryD1("gear.bisForListSpec", () => db.prepare(`
        SELECT bl.id AS list_id, bl.class, bl.spec, bl.phase, bl.version, bi.slot AS item_slot, bi.rank, bi.item_id, bi.item_name, bi.item_url, bi.source AS item_source, kd.id AS kb_doc_id, kd.title AS kb_title, kd.source AS kb_source
        FROM bis_lists AS seed
        INNER JOIN bis_lists AS bl ON lower(bl.class) = lower(seed.class) AND lower(bl.spec) = lower(seed.spec)
        INNER JOIN bis_items AS bi ON bi.list_id = bl.id
        INNER JOIN kb_docs AS kd ON kd.id = bl.kb_doc_id
        WHERE seed.id = ? AND bl.status = 'approved' AND trim(kd.body_r2_key) <> '' AND trim(kd.source) <> '' AND trim(bi.source) <> ''
        ORDER BY bl.class, bl.phase, bl.id, bi.slot, bi.rank
      `).bind(listId).all<GearBisRow>());

        return rows.results.length === 0 ? { outcome: "not_approved", rows: [] } : { outcome: "ok", rows: rows.results };
      }),
      recordLoot: (actor, input) => Effect.gen(function* () {
        const actorError = checkActor("gear.recordLoot", actor);

        if (actorError !== null) return yield* Effect.fail(actorError);
        const member = yield* readActiveMember(actor.member_id);

        if (member === null || !hasLootDuty(member)) return { outcome: "not_authorized", record: null, created: false, reviewJobId: null };
        const itemName = normalizeText(input.itemName);
        const boss = normalizeText(input.boss);
        const reason = normalizeText(input.reason, 500);
        const interactionId = normalizeText(input.interactionId, 100);

        if (itemName === null || boss === null || reason === null || interactionId === null) {
          return { outcome: "invalid", record: null, created: false, reviewJobId: null };
        }

        const reviewJobId = `gear-loot-review:${interactionId}`;
        const existingInteraction = yield* readLoot(interactionId);

        if (existingInteraction !== null) {
          return { outcome: "already_recorded", record: existingInteraction, created: false, reviewJobId };
        }

        const raid = yield* readRaid(input.raidId);

        if (raid === null) return { outcome: "missing_raid", record: null, created: false, reviewJobId };

        if (raid.status === "cancelled" || Date.parse(raid.starts_at) > Date.parse(input.now)) return { outcome: "raid_not_current", record: null, created: false, reviewJobId };
        const refusal = yield* manualRefusal({ raidId: input.raidId, now: input.now, boss, itemName });

        if (refusal !== null) return { outcome: refusal, record: null, created: false, reviewJobId };

        const bossRow = yield* tryD1("gear.recordLoot.boss", () =>
          db.prepare("SELECT 1 AS ok FROM raid_bosses WHERE raid_id = ? AND lower(boss) = lower(?)").bind(input.raidId, boss).first<{ readonly ok: number }>());

        if (bossRow === null) return { outcome: "invalid", record: null, created: false, reviewJobId };
        const target = yield* readMember(input.memberId);
        const main = yield* readMain(input.memberId);

        if (target === null || target.left_at !== null || main === null) return { outcome: "target_archived", record: null, created: false, reviewJobId };

        if (!RAID_RANKS.has(target.rank)) return { outcome: "target_not_eligible", record: null, created: false, reviewJobId };

        const statements = yield* tryD1("gear.recordLoot.prepare", async () =>
          lootRecordStatements(db, actor, { ...input, characterId: main.id, itemName, boss, reason, interactionId, commitToken: null }));

        const batch = db.batch;

        if (batch === undefined) return yield* Effect.fail(storeFailure("gear.recordLoot", "batch_required", "D1 batch is required for gear writes"));
        const results = yield* tryD1("gear.recordLoot.batch", () => batch.call(db, statements));
        const record = yield* readLoot(interactionId);
        const created = results[0]?.meta.changes === 1;

        if (record === null) {
          const postRefusal = yield* manualRefusal({ raidId: input.raidId, now: input.now, boss, itemName });

          if (postRefusal !== null) return { outcome: postRefusal, record: null, created: false, reviewJobId };

          if (input.secondCopy !== true && (yield* hasDuplicateCopy({ raidId: input.raidId, memberId: input.memberId, itemName }))) {
            return { outcome: "duplicate", record: null, created: false, reviewJobId };
          }

          return { outcome: "invalid", record: null, created: false, reviewJobId };
        }

        return { outcome: created ? "ok" : "already_recorded", record, created, reviewJobId };
      }),
      getDelivery: key => {
        const normalized = normalizeText(key, 200);

        return normalized === null ? Effect.fail(storeFailure("gear.getDelivery", "invalid_text", "delivery is invalid")) : readDelivery(normalized);
      },
      getLoot: readLootById,
      setDeliveryThread: (key, threadRef, now) => Effect.gen(function* () {
        const normalizedThread = normalizeText(threadRef, 200);

        if (normalizedThread === null) return yield* Effect.fail(storeFailure("gear.setDeliveryThread", "invalid_text", "thread is invalid"));
        const normalizedKey = normalizeText(key, 200);

        if (normalizedKey === null) return yield* Effect.fail(storeFailure("gear.setDeliveryThread", "invalid_text", "delivery is invalid"));

        const result = yield* tryD1("gear.setDeliveryThread", () =>
          db.prepare("UPDATE gear_deliveries SET thread_ref = ?, state = 'pending', updated_at = ? WHERE key = ? AND thread_ref IS NULL").bind(normalizedThread, now, normalizedKey).run());

        return result.meta.changes === 1;
      }),
      setDeliveryResult,
      setDeliveryWaiting: (key, now) => Effect.gen(function* () {
        const normalizedKey = normalizeText(key, 200);

        if (normalizedKey === null) return yield* Effect.fail(storeFailure("gear.setDeliveryWaiting", "invalid_text", "delivery is invalid"));

        const result = yield* tryD1("gear.setDeliveryWaiting", () =>
          db.prepare("UPDATE gear_deliveries SET state = 'waiting', updated_at = ? WHERE key = ? AND result_ref IS NULL").bind(now, normalizedKey).run());

        return result.meta.changes === 1;
      }),
      readRaidDiscordThread: raidId => tryD1("gear.readRaidDiscordThread", () =>
        db.prepare("SELECT discord_thread FROM raids WHERE id = ?").bind(raidId).first<{ readonly discord_thread: string | null }>()),
      listPendingDeliveries: () => tryD1("gear.listPendingDeliveries", async () => (await db.prepare(`
    SELECT gear_deliveries.key
    FROM gear_deliveries
    LEFT JOIN loot ON loot.id = gear_deliveries.loot_id
    LEFT JOIN raids ON raids.id = loot.raid_id
    WHERE (gear_deliveries.state = 'pending' AND gear_deliveries.kind <> 'deploy')
       OR (gear_deliveries.state = 'waiting' AND gear_deliveries.kind = 'loot-review' AND raids.discord_thread IS NOT NULL)
    ORDER BY gear_deliveries.updated_at LIMIT 100
  `).all<{ readonly key: string }>()).results),
    }));
  }
}
