import type { D1Database, D1PreparedStatement, D1Result } from "@tiger/core/d1-types";
import { foldName, plainName } from "@tiger/core/name-fold";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { batchRequiredError, d1BatchRows, d1Num, d1OptNum, d1OptText, d1Text, requireD1Batch, runCheckedD1BatchWith, runD1Batch, storeFail, tryD1, tryD1Sync, type D1Failed } from "./d1.ts";
import { GUILD_MEMBER_RANK_SQL, READ_ELIGIBLE_MEMBER_SQL } from "./raid-ranks.ts";
import { prefixUpperBound, type SettingEntry } from "./settings-store.ts";

export interface MemberUpdateKey {
  readonly memberId: string;
  readonly keyHash: string;
}

export class MemberKeyStoreError extends Data.TaggedError("MemberKeyStoreError")<{
  readonly operation: string;
  readonly reason: string;
}> {
  override get message(): string {
    return this.reason;
  }
}

const failStore = storeFail(input => new MemberKeyStoreError(input));

const memberBatchRequired = batchRequiredError(input => new MemberKeyStoreError(input), "D1 batch is required for member updates");

const rosterBatchRequired = batchRequiredError(input => new MemberKeyStoreError(input), "D1 batch is required for the guild roster review");

const liveKeySchema = Schema.Struct({ live: Schema.Literals([0, 1]) });

const decodeLiveKey = Schema.decodeUnknownSync(liveKeySchema);

export function liveMemberKeySql(keyHashParam = 1, memberIdParam = 2): string {
  return `EXISTS (SELECT 1 FROM addon_update_keys k JOIN members m ON m.id = k.member_id
  WHERE k.key_hash = ?${keyHashParam} AND k.member_id = ?${memberIdParam} AND m.left_at IS NULL AND m.rank IN (${GUILD_MEMBER_RANK_SQL}))`;
}

export const liveMemberKey = liveMemberKeySql(1, 2);

export function runMemberBatch(
  db: D1Database,
  statements: readonly D1PreparedStatement[],
  operation = "member-key.runMemberBatch",
): Effect.Effect<readonly D1Result[], D1Failed> {
  return runD1Batch(db, operation, memberBatchRequired, statements).pipe(
    Effect.flatMap(batch =>
      batch.length !== statements.length || batch.some(result => !result.success)
        ? failStore(operation, "Member update batch failed")
        : Effect.succeed(batch),
    ),
  );
}

export function runMemberWrites(
  db: D1Database,
  key: MemberUpdateKey,
  statements: readonly D1PreparedStatement[],
  operation = "member-key.runMemberWrites",
): Effect.Effect<boolean, D1Failed> {
  const check = db.prepare(`SELECT ${liveMemberKey} AS live`).bind(key.keyHash, key.memberId);

  return runMemberBatch(db, [...statements, check], operation).pipe(
    Effect.flatMap(batch => tryD1(operation, async () => decodeLiveKey(batch.at(-1)?.results?.[0]).live === 1)),
  );
}

export const GUILD_NAME = "Tiger Team";

export const GUILD_ROSTER_MAX_AGE_SECONDS = 12 * 3600;

export const GUILD_ROSTER_RETRY_HOURS = 48;

const MIN_COVERAGE = 0.5;

const COVERAGE_FROM = 4;

const levelsSchema = Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 60 })));

const guildRosterBaseFields = {
  kind: Schema.Literal("guild_roster"),
  guild: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(60)),
  count: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 })),
  names: Schema.Array(Schema.String.check(Schema.isPattern(/^\p{L}{2,24}(?: \p{L}{2,12})?$/u))).check(Schema.isMinLength(1), Schema.isMaxLength(1000)),
};

const guildRosterInputSchema = Schema.Struct({
  ...guildRosterBaseFields,
  levels: Schema.optional(Schema.UndefinedOr(levelsSchema).pipe(Schema.catchDecoding(() => Effect.succeedSome(undefined)))),
}).check(Schema.makeFilter(event => event.count === event.names.length, { message: "count must match names" }));

const guildRosterOutputSchema = Schema.Struct({
  ...guildRosterBaseFields,
  levels: Schema.optional(levelsSchema),
});

export const guildRosterEventSchema = guildRosterInputSchema.pipe(
  Schema.decodeTo(
    guildRosterOutputSchema,
    SchemaTransformation.transform({
      decode: event => event.levels?.length === event.names.length ? event : { ...event, levels: undefined },
      encode: event => event,
    }),
  ),
);

const decodeGuildRoster = Schema.decodeUnknownOption(guildRosterEventSchema);

const decodeMissing = Schema.decodeUnknownSync(Schema.Array(Schema.String));

export type GuildRosterEvent = typeof guildRosterEventSchema.Type;

export type GuildRosterOutcome = "applied" | "older" | "stale" | "wrong_guild" | "incomplete" | "not_allowed";

export interface PendingGuildRoster {
  readonly memberId: string;
  readonly eventId: string;
  readonly at: number;
  readonly roster: GuildRosterEvent;
}

export interface ApplyGuildRosterInput {
  readonly eventId: string;
  readonly memberId: string;
  readonly at: number;
  readonly roster: GuildRosterEvent;
  readonly now: string;
}

interface ActiveCharacter {
  readonly member_id: string;
  readonly first_name: string;
  readonly last_name: string;
}

export interface GuildRosterResult {
  readonly outcome: GuildRosterOutcome;
  readonly opened: number;
  readonly resolved: number;
}

const refused = (outcome: GuildRosterOutcome): GuildRosterResult => ({ outcome, opened: 0, resolved: 0 });

export interface FlagNotice {
  readonly flagId: number;
  readonly member: string;
  readonly names: readonly string[];
}

export interface FlagNoticeGroup {
  readonly eventId: string;
  readonly flags: readonly FlagNotice[];
}

function groupNotices(rows: readonly { readonly id: number; readonly event_id: string; readonly display_name: string; readonly missing: string }[]): readonly FlagNoticeGroup[] {
  const groups = new Map<string, FlagNotice[]>();

  for (const row of rows) {
    const group = groups.get(row.event_id) ?? [];
    group.push({ flagId: row.id, member: plainName(row.display_name), names: decodeMissing(JSON.parse(row.missing)) });
    groups.set(row.event_id, group);
  }

  return [...groups].map(([eventId, flags]) => ({ eventId, flags }));
}

export const TRUSTED_GUILD_SCAN = `FROM guild_roster_scan s CROSS JOIN addon_events e ON e.event_id = s.event_id
    CROSS JOIN guild_roster_events d ON d.event_id = s.event_id AND d.outcome = 'applied'
    CROSS JOIN addon_devices a ON a.id = e.device_id AND a.revoked_at IS NULL
    CROSS JOIN members o ON o.id = a.member_id AND o.left_at IS NULL AND o.rank IN ('gm', 'officer')
    WHERE s.id = 1 AND e.kind = 'guild_roster' AND e.valid = 1`;

export interface RosterLevel {
  readonly level: number;
  readonly observedAt: string;
}

function parseStoredLevels(payload: string): ReadonlyMap<string, number | null> | null {
  let event;

  try {
    event = decodeGuildRoster(JSON.parse(payload));
  } catch {
    return null;
  }

  if (Option.isNone(event) || event.value.guild !== GUILD_NAME || event.value.levels === undefined) return null;

  const { names, levels: stored } = event.value;
  const levels = new Map<string, number | null>();

  for (let index = 0; index < names.length; index += 1) {
    const name = names[index];

    if (name === undefined) continue;

    const key = foldName(name);

    levels.set(key, levels.has(key) ? null : stored[index] ?? null);
  }

  return levels;
}

function rosterMatches<T extends { readonly first_name: string; readonly last_name: string }>(
  rows: readonly T[], roster: ReadonlySet<string> | ReadonlyMap<string, unknown>,
) {
  const owners = new Map<string, number>();
  const candidates: { readonly row: T; readonly key: string }[] = [];

  for (const row of rows) {
    const first = foldName(row.first_name);
    const full = foldName(`${row.first_name} ${row.last_name}`);

    owners.set(first, (owners.get(first) ?? 0) + 1);

    if (full !== first) owners.set(full, (owners.get(full) ?? 0) + 1);

    const hasFirst = roster.has(first);
    const hasFull = full !== first && roster.has(full);

    if (hasFirst !== hasFull) candidates.push({ row, key: hasFirst ? first : full });
  }

  return candidates.filter(({ key }) => owners.get(key) === 1);
}

export interface ConfirmedCharacter {
  readonly class: string;
  readonly role: string;
  readonly id: number;
  readonly member_id: string;
  readonly name: string;
  readonly crew: string | null;
  readonly is_main: number;
  readonly items: string | null;
  readonly scanned_at: number | null;
  readonly officer: number;
}

export interface ConfirmedIdentity {
  readonly id: number;
  readonly member_id: string;
  readonly name: string;
  readonly officer: number;
}

export type ConfirmedSettingsQuery =
  | { readonly kind: "bank"; readonly memberId: string }
  | { readonly kind: "my_lockouts"; readonly memberId: string }
  | { readonly kind: "guild_lockouts"; readonly memberId: string };

export interface ConfirmedSettingsLimits {
  readonly maxIdentities?: number | undefined;
  readonly maxSettings?: number | undefined;
}

export type ConfirmedSettingsRead =
  | { readonly status: "not_member" }
  | {
      readonly status: "ok";
      readonly confirmed: readonly ConfirmedIdentity[];
      readonly settings: readonly SettingEntry[];
      readonly settingsTruncated: boolean;
    };

export const CONFIRMED_IDENTITY_SAFETY_LIMIT = 2_000;

export const CONFIRMED_SETTINGS_SOURCE_LIMIT = 200;

const SHARED_GUILD_BANK_KEY = "qm:bank:guild";

function confirmedSettingsPrefix(query: ConfirmedSettingsQuery): string {
  if (query.kind === "bank") return "qm:bank:";

  if (query.kind === "my_lockouts") return `qm:lockouts:${query.memberId}:`;

  return "qm:lockouts:";
}

export class MemberKeyStore extends Context.Service<MemberKeyStore, {
  readonly characterIdsByName: (member: string, name: string) => Effect.Effect<readonly number[], D1Failed>;
  readonly confirmedCharacters: (uploadAt?: string) => Effect.Effect<readonly ConfirmedCharacter[], D1Failed>;
  readonly readConfirmedSettings: (query: ConfirmedSettingsQuery, limits?: ConfirmedSettingsLimits) => Effect.Effect<ConfirmedSettingsRead, D1Failed>;
  readonly isLive: (key: MemberUpdateKey) => Effect.Effect<boolean, D1Failed>;
  readonly listPendingGuildRosters: (now: string, limit: number) => Effect.Effect<readonly PendingGuildRoster[], D1Failed>;
  readonly recordGuildRosterOutcome: (eventId: string, outcome: GuildRosterOutcome, now: string) => Effect.Effect<void, D1Failed>;
  readonly applyGuildRoster: (input: ApplyGuildRosterInput) => Effect.Effect<GuildRosterResult, D1Failed>;
  readonly listFlagsToAnnounce: () => Effect.Effect<readonly FlagNoticeGroup[], D1Failed>;
  readonly listFlagsToClear: () => Effect.Effect<readonly FlagNoticeGroup[], D1Failed>;
  readonly markFlagsAnnounced: (kind: "open" | "clear", flagIds: readonly number[], now: string) => Effect.Effect<void, D1Failed>;
  readonly readPendingReconciledEventId: () => Effect.Effect<string | null, D1Failed>;
  readonly markReconciledEventId: (eventId: string) => Effect.Effect<void, D1Failed>;
  readonly readGuildRosterLevels: () => Effect.Effect<ReadonlyMap<number, RosterLevel>, D1Failed>;
}>()("tiger/bot/MemberKeyStore") {
  static layer(db: D1Database): Layer.Layer<MemberKeyStore> {
    return Layer.succeed(MemberKeyStore, MemberKeyStore.of({
      characterIdsByName: (member, name) => tryD1("member-key.characterIdsByName", async () => {
        const rows = await db.prepare("SELECT id FROM characters WHERE member_id = ? AND trim(first_name || ' ' || last_name) = ?")
          .bind(member, name).all<{ id: number }>();

        return rows.results.map(row => row.id);
      }),
      confirmedCharacters: uploadAt => Effect.gen(function* () {
        const scanSql = `SELECT e.payload, s.scan_at ${TRUSTED_GUILD_SCAN}`;

        const charsSql = `SELECT c.id, c.member_id, c.first_name, c.last_name, c.class, c.role,
          trim(c.first_name || ' ' || c.last_name) AS name, m.crew, c.is_main, g.items, g.scanned_at,
          m.rank IN ('gm', 'officer') AS officer, m.rank IN (${GUILD_MEMBER_RANK_SQL}) AS eligible
          FROM characters c JOIN members m ON m.id = c.member_id
          LEFT JOIN character_gear g ON g.character_id = c.id
          WHERE c.archived_at IS NULL AND m.left_at IS NULL ORDER BY c.id`;

        type ScanRow = { readonly payload: string; readonly scan_at: number };

        type CharRow = ConfirmedCharacter & { first_name: string; last_name: string; eligible: number };

        const matchConfirmed = (scan: ScanRow | null, charRows: readonly CharRow[]): readonly ConfirmedCharacter[] => {
          if (scan === null) return [];

          if (uploadAt !== undefined) {
            const age = Date.parse(uploadAt) / 1000 - scan.scan_at;

            if (age < -300 || age > GUILD_ROSTER_MAX_AGE_SECONDS) return [];
          }

          const roster = decodeGuildRoster(JSON.parse(scan.payload));

          if (Option.isNone(roster) || roster.value.guild !== GUILD_NAME) return [];
          const names = new Set(roster.value.names.map(foldName));

          return rosterMatches(charRows, names).flatMap(({ row }) => row.eligible === 1 ? [row] : []);
        };

        if (db.batch !== undefined) {
          const [scanResult, charsResult] = yield* runCheckedD1BatchWith(db, "member-key.confirmedCharacters", () => [
            db.prepare(scanSql),
            db.prepare(charsSql),
          ]);

          return yield* tryD1Sync("member-key.confirmedCharacters", () => {
            const firstScan = d1BatchRows(scanResult)[0];
            const scan = firstScan === undefined ? null : { payload: d1Text(firstScan, "payload"), scan_at: d1Num(firstScan, "scan_at") };

            const charRows: readonly CharRow[] = d1BatchRows(charsResult).map(row => ({
              id: d1Num(row, "id"),
              member_id: d1Text(row, "member_id"),
              first_name: d1Text(row, "first_name"),
              last_name: d1Text(row, "last_name"),
              class: d1Text(row, "class"),
              role: d1Text(row, "role"),
              name: d1Text(row, "name"),
              crew: d1OptText(row, "crew"),
              is_main: d1Num(row, "is_main"),
              items: d1OptText(row, "items"),
              scanned_at: d1OptNum(row, "scanned_at"),
              officer: d1Num(row, "officer"),
              eligible: d1Num(row, "eligible"),
            }));

            return matchConfirmed(scan, charRows);
          });
        }

        return yield* tryD1("member-key.confirmedCharacters", async () => {
          const scan = await db.prepare(scanSql).first<ScanRow>();

          if (scan === null) return [];
          const charRows = (await db.prepare(charsSql).all<CharRow>()).results;

          return matchConfirmed(scan, charRows);
        });
      }),
      readConfirmedSettings: (query, limits) => Effect.gen(function* () {
        const operation = "member-key.readConfirmedSettings";
        const maxIdentities = Math.max(1, limits?.maxIdentities ?? CONFIRMED_IDENTITY_SAFETY_LIMIT);
        const maxSettings = Math.max(1, limits?.maxSettings ?? CONFIRMED_SETTINGS_SOURCE_LIMIT);
        const prefix = confirmedSettingsPrefix(query);
        const upper = prefixUpperBound(prefix);

        const batchResults = yield* runCheckedD1BatchWith(db, operation, () => [
          db.prepare(READ_ELIGIBLE_MEMBER_SQL).bind(query.memberId),
          db.prepare(`SELECT e.payload, s.scan_at ${TRUSTED_GUILD_SCAN}`),
          db.prepare(`SELECT c.id, c.member_id, c.first_name, c.last_name,
            trim(c.first_name || ' ' || c.last_name) AS name,
            m.rank IN ('gm', 'officer') AS officer,
            m.rank IN (${GUILD_MEMBER_RANK_SQL}) AS eligible
            FROM members m CROSS JOIN characters c
            WHERE m.left_at IS NULL AND m.rank >= '' AND c.member_id = m.id AND c.archived_at IS NULL
            LIMIT ?`).bind(maxIdentities + 1),
          upper === null
            ? db.prepare("SELECT key, value FROM settings WHERE substr(key, 1, ?) = ? ORDER BY key LIMIT ?").bind([...prefix].length, prefix, maxSettings + 1)
            : db.prepare("SELECT key, value FROM settings WHERE key >= ? AND key < ? ORDER BY key LIMIT ?").bind(prefix, upper, maxSettings + 1),
          ...(query.kind === "bank"
            ? [db.prepare("SELECT key, value FROM settings WHERE key = ?").bind(SHARED_GUILD_BANK_KEY)]
            : []),
        ]);

        const [memberRes, scanRes, charsRes, settingsRes, sharedRes] = batchResults;

        const decoded = yield* tryD1Sync(operation, () => {
          if (d1BatchRows(memberRes).length === 0) return { kind: "not_member" as const };

          const charRows = d1BatchRows(charsRes).map(row => ({
            id: d1Num(row, "id"),
            member_id: d1Text(row, "member_id"),
            first_name: d1Text(row, "first_name"),
            last_name: d1Text(row, "last_name"),
            name: d1Text(row, "name"),
            officer: d1Num(row, "officer"),
            eligible: d1Num(row, "eligible"),
          }));

          if (charRows.length > maxIdentities) return { kind: "identity_limit" as const };

          const rawSettings = d1BatchRows(settingsRes).map(row => ({
            key: d1Text(row, "key"),
            value: d1Text(row, "value"),
          }));

          const settingsTruncated = rawSettings.length > maxSettings;
          const prefixSettings = rawSettings.slice(0, maxSettings);

          const sharedRows = sharedRes === undefined
            ? []
            : d1BatchRows(sharedRes).map(row => ({
                key: d1Text(row, "key"),
                value: d1Text(row, "value"),
              }));

          const settings = sharedRows.length === 0
            ? prefixSettings
            : [...sharedRows, ...prefixSettings.filter(entry => entry.key !== SHARED_GUILD_BANK_KEY)];

          const firstScan = d1BatchRows(scanRes)[0];
          const emptyConfirmed: readonly ConfirmedIdentity[] = [];

          if (firstScan === undefined) {
            return { kind: "ok" as const, confirmed: emptyConfirmed, settings, settingsTruncated };
          }

          const roster = decodeGuildRoster(JSON.parse(d1Text(firstScan, "payload")));

          if (Option.isNone(roster) || roster.value.guild !== GUILD_NAME) {
            return { kind: "ok" as const, confirmed: emptyConfirmed, settings, settingsTruncated };
          }

          const names = new Set(roster.value.names.map(foldName));

          const confirmed: readonly ConfirmedIdentity[] = rosterMatches(charRows, names)
            .flatMap(({ row }) =>
              row.eligible === 1
                ? [{ id: row.id, member_id: row.member_id, name: row.name, officer: row.officer }]
                : [],
            )
            .sort((left, right) => left.id - right.id);

          return { kind: "ok" as const, confirmed, settings, settingsTruncated };
        });

        if (decoded.kind === "identity_limit") {
          return yield* failStore(operation, "Active character identity limit exceeded");
        }

        if (decoded.kind === "not_member") return { status: "not_member" };

        return {
          status: "ok",
          confirmed: decoded.confirmed,
          settings: decoded.settings,
          settingsTruncated: decoded.settingsTruncated,
        };
      }),
      isLive: key => tryD1("member-key.isLive", () =>
        db.prepare(`SELECT ${liveMemberKey} AS live`).bind(key.keyHash, key.memberId)
          .first<{ readonly live: 0 | 1 }>(),
      ).pipe(
        Effect.flatMap(row => row === null
          ? failStore("member-key.isLive", "Member key check returned no row")
          : tryD1("member-key.isLive", async () => decodeLiveKey(row).live === 1)),
      ),

      listPendingGuildRosters: (now, limit) => tryD1("member-key.listPendingGuildRosters", async () => {
        const since = new Date(Date.parse(now) - GUILD_ROSTER_RETRY_HOURS * 3_600_000).toISOString();

        const rows = await db.prepare(`SELECT e.event_id, e.at, e.payload, a.member_id FROM addon_events e
    JOIN addon_devices a ON a.id = e.device_id AND a.revoked_at IS NULL
    LEFT JOIN guild_roster_events d ON d.event_id = e.event_id
    WHERE e.kind = 'guild_roster' AND e.valid = 1 AND d.event_id IS NULL AND e.received_at >= ?
    ORDER BY e.at DESC, e.seq DESC LIMIT ?`).bind(since, limit).all<{ readonly member_id: string; readonly event_id: string; readonly at: number; readonly payload: string }>();

        return rows.results.flatMap(row => {
          try {
            const parsed = decodeGuildRoster(JSON.parse(row.payload));

            return Option.isSome(parsed) ? [{ memberId: row.member_id, eventId: row.event_id, at: row.at, roster: parsed.value }] : [];
          } catch {
            return [];
          }
        });
      }),

      recordGuildRosterOutcome: (eventId, outcome, now) => Effect.asVoid(tryD1("member-key.recordGuildRosterOutcome", () =>
        db.prepare("INSERT INTO guild_roster_events (event_id, outcome, decided_at) VALUES (?, ?, ?) ON CONFLICT (event_id) DO NOTHING").bind(eventId, outcome, now).run(),
      )),

      applyGuildRoster: input => Effect.flatMap(
        requireD1Batch(db, "member-key.applyGuildRoster", rosterBatchRequired),
        executeBatch => tryD1("member-key.applyGuildRoster", async () => {
          const { eventId, roster, now } = input;

          const authorized = `SELECT 1 FROM addon_events e JOIN addon_devices a ON a.id = e.device_id AND a.revoked_at IS NULL
    JOIN members m ON m.id = a.member_id AND m.left_at IS NULL AND m.rank IN ('gm', 'officer')
    WHERE e.event_id = ? AND a.member_id = ? AND e.kind = 'guild_roster' AND e.valid = 1`;

          const officer = await db.prepare(authorized).bind(eventId, input.memberId).first();

          if (officer === null) return refused("not_allowed");

          if (roster.guild !== GUILD_NAME) return refused("wrong_guild");
          const nowSeconds = Math.floor(Date.parse(now) / 1000);

          if (input.at > nowSeconds + 300 || nowSeconds - input.at > GUILD_ROSTER_MAX_AGE_SECONDS) return refused("stale");

          const rows = (await db.prepare(`SELECT c.member_id, c.first_name, c.last_name FROM characters c JOIN members m ON m.id = c.member_id
    WHERE c.archived_at IS NULL AND m.left_at IS NULL ORDER BY c.member_id, c.id`).all<ActiveCharacter>()).results;

          const onRoster = new Set(roster.names.map(foldName));
          const byMember = new Map<string, ActiveCharacter[]>();

          for (const row of rows) {
            const own = byMember.get(row.member_id);

            if (own) own.push(row);
            else byMember.set(row.member_id, [row]);
          }

          const seen: string[] = [];
          const absent: { readonly memberId: string; readonly names: readonly string[] }[] = [];

          for (const [memberId, characters] of byMember) {
            const here = characters.some(character => onRoster.has(foldName(character.first_name)) || onRoster.has(foldName(`${character.first_name} ${character.last_name}`)));

            if (here) seen.push(memberId);
            else absent.push({ memberId, names: characters.slice(0, 8).map(character => plainName(character.first_name)) });
          }

          if (byMember.size >= COVERAGE_FROM && seen.length < byMember.size * MIN_COVERAGE) return refused("incomplete");

          const claim = db.prepare(`INSERT INTO guild_roster_scan (id, scan_at, event_id) SELECT 1, ?, ?
    WHERE EXISTS (${authorized}) AND NOT EXISTS (SELECT 1 FROM guild_roster_events WHERE event_id = ?)
    ON CONFLICT (id) DO UPDATE SET scan_at = excluded.scan_at, event_id = excluded.event_id WHERE guild_roster_scan.scan_at < excluded.scan_at`).bind(input.at, eventId, eventId, input.memberId, eventId);

          const active = JSON.stringify([...byMember.keys()]);

          const current = `EXISTS (SELECT 1 FROM guild_roster_scan s LEFT JOIN guild_roster_events e ON e.event_id = s.event_id
    WHERE s.id = 1 AND s.event_id = ? AND e.event_id IS NULL)`;

          const close = (by: "seen" | "gone", members: string, negate: boolean): D1PreparedStatement => db.prepare(`UPDATE guild_roster_flags SET resolved_at = ?, resolved_event_id = ?, resolved_by = ?
    WHERE ${current} AND resolved_at IS NULL AND member_id ${negate ? "NOT IN" : "IN"} (SELECT value FROM json_each(?))`).bind(now, eventId, by, eventId, members);

          const [won, ...results] = await executeBatch([
            claim,
            close("seen", JSON.stringify(seen), false),
            close("gone", active, true),
            ...absent.map(member => db.prepare(`INSERT OR IGNORE INTO guild_roster_flags (member_id, missing, opened_at, opened_event_id) SELECT ?, ?, ?, ? WHERE ${current}`)
              .bind(member.memberId, JSON.stringify(member.names), now, eventId, eventId)),
            db.prepare(`INSERT INTO guild_roster_events (event_id, outcome, decided_at) SELECT ?, 'applied', ? WHERE ${current}`).bind(eventId, now, eventId),
          ]);

          if (won?.meta.changes !== 1) return refused("older");
          const opened = results.slice(2, -1).reduce((total, result) => total + (result.meta.changes ?? 0), 0);

          return { outcome: "applied", opened, resolved: (results[0]?.meta.changes ?? 0) + (results[1]?.meta.changes ?? 0) };
        }),
      ),

      listFlagsToAnnounce: () => tryD1("member-key.listFlagsToAnnounce", async () => {
        const rows = await db.prepare(`SELECT f.id, f.opened_event_id AS event_id, m.display_name, f.missing FROM guild_roster_flags f JOIN members m ON m.id = f.member_id
    WHERE f.resolved_at IS NULL AND f.noticed_at IS NULL AND m.left_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM guild_roster_scan WHERE reconciled_event_id IS NOT event_id)
    ORDER BY f.opened_event_id, f.id`).all<{ readonly id: number; readonly event_id: string; readonly display_name: string; readonly missing: string }>();

        return groupNotices(rows.results);
      }),

      listFlagsToClear: () => tryD1("member-key.listFlagsToClear", async () => {
        const rows = await db.prepare(`SELECT f.id, f.resolved_event_id AS event_id, m.display_name, f.missing FROM guild_roster_flags f JOIN members m ON m.id = f.member_id
    WHERE f.resolved_by = 'seen' AND f.noticed_at IS NOT NULL AND f.resolved_noticed_at IS NULL AND m.left_at IS NULL ORDER BY f.resolved_event_id, f.id`).all<{ readonly id: number; readonly event_id: string; readonly display_name: string; readonly missing: string }>();

        return groupNotices(rows.results);
      }),

      markFlagsAnnounced: (kind, flagIds, now) => Effect.asVoid(tryD1("member-key.markFlagsAnnounced", () => {
        const ids = JSON.stringify(flagIds);

        return db.prepare(kind === "open"
          ? "UPDATE guild_roster_flags SET noticed_at = ? WHERE noticed_at IS NULL AND id IN (SELECT value FROM json_each(?))"
          : "UPDATE guild_roster_flags SET resolved_noticed_at = ? WHERE resolved_noticed_at IS NULL AND id IN (SELECT value FROM json_each(?))").bind(now, ids).run();
      })),

      readGuildRosterLevels: () => tryD1("member-key.readGuildRosterLevels", async () => {
        const [scan, activeCharacters] = await Promise.all([
          db.prepare(`SELECT e.payload, s.scan_at ${TRUSTED_GUILD_SCAN}`).first<{ readonly payload: string; readonly scan_at: number }>(),
          db.prepare(`SELECT c.id, c.first_name, c.last_name FROM characters c JOIN members m ON m.id = c.member_id
      WHERE c.archived_at IS NULL AND m.left_at IS NULL
        AND EXISTS (SELECT 1 ${TRUSTED_GUILD_SCAN})`).all<{ readonly id: number; readonly first_name: string; readonly last_name: string }>(),
        ]);

        if (scan === null) return new Map();

        const levels = parseStoredLevels(scan.payload);

        if (levels === null) return new Map();

        const observedAt = new Date(scan.scan_at * 1000).toISOString();
        const result = new Map<number, RosterLevel>();

        for (const { row: character, key } of rosterMatches(activeCharacters.results, levels)) {
          const level = levels.get(key) ?? 0;

          if (level > 0) result.set(character.id, { level, observedAt });
        }

        return result;
      }),

      readPendingReconciledEventId: () => tryD1("member-key.readPendingReconciledEventId", async () => {
        const row = await db.prepare("SELECT event_id FROM guild_roster_scan WHERE reconciled_event_id IS NOT event_id").first<{ readonly event_id: string }>();

        return row?.event_id ?? null;
      }),

      markReconciledEventId: eventId => Effect.asVoid(tryD1("member-key.markReconciledEventId", () =>
        db.prepare("UPDATE guild_roster_scan SET reconciled_event_id = event_id WHERE event_id = ?").bind(eventId).run())),
    }));
  }
}
