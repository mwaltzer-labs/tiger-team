import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { tryD1, type D1Failed } from "./d1.ts";

export type RunClaim = "busy" | "fresh" | "legacy";

export interface SettingEntry {
  readonly key: string;
  readonly value: string;
}

const READ_SQL = "SELECT value FROM settings WHERE key = ?";

const WRITE_MAINTENANCE_SQL = `
    INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, 'maintenance')
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `;

const UPSERT_BY_ACTOR_SQL = "INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by";

const UPSERT_BY_ACTOR_IF_CHANGED_SQL = "INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by WHERE settings.value <> excluded.value";

const UPDATE_BY_ACTOR_IF_CHANGED_SQL = "UPDATE settings SET value = ?2, updated_at = ?3, updated_by = ?4 WHERE key = ?1 AND value <> ?2";

const REPLACE_IF_VALUE_MATCHES_SQL = "UPDATE settings SET value = ?2, updated_at = ?3, updated_by = ?4 WHERE key = ?1 AND value = ?5";

const UPSERT_GUILD_BANK_VAULT_SQL = `
    INSERT INTO settings (key, value, updated_at, updated_by)
    VALUES (?1, ?2, ?3, ?4)
    ON CONFLICT(key) DO UPDATE SET
      value = excluded.value,
      updated_at = excluded.updated_at,
      updated_by = excluded.updated_by
    WHERE json_valid(settings.value) = 0
       OR typeof(json_extract(settings.value, '$.scanned_at')) <> 'integer'
       OR json_extract(settings.value, '$.scanned_at') < 1
       OR (?5 IS NOT NULL AND json_extract(settings.value, '$.scanned_at') <= ?5)
  `;

const CLAIM_RUN_SQL = `
    INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, 'maintenance')
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    WHERE json_extract(settings.value, '$.run') <> json_extract(excluded.value, '$.run')
      AND json_extract(settings.value, '$.until') <= json_extract(excluded.value, '$.run')
  `;

const CLAIM_TRACKED_RUN_SQL = `
    INSERT INTO settings (key, value, updated_at, updated_by)
    VALUES (?1, json_object('run', ?2, 'until', ?3, 'tracked', json('true')), ?2, 'maintenance')
    ON CONFLICT(key) DO UPDATE SET
      value = CASE
        WHEN json_valid(settings.value) = 1
          AND json_extract(settings.value, '$.tracked') IS 1
          AND json_extract(settings.value, '$.legacy') IS NOT 1
          THEN json_object('run', ?2, 'until', ?3, 'tracked', json('true'))
        ELSE json_object('run', ?2, 'until', ?3, 'tracked', json('true'), 'legacy', json('true'))
      END,
      updated_at = ?2
    WHERE json_extract(settings.value, '$.run') <> ?2
      AND json_extract(settings.value, '$.until') <= ?2
    RETURNING json_extract(value, '$.legacy') AS legacy
  `;

const CLAIM_WELCOME_CREATION_SQL = `
    INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, 'maintenance')
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    WHERE json_extract(settings.value, '$.message_id') IS NULL AND json_extract(settings.value, '$.creation') IS NULL
  `;

const LIST_BY_PREFIX_RANGE_SQL = "SELECT key, value FROM settings WHERE key >= ? AND key < ?";

const LIST_BY_PREFIX_SQL = "SELECT key, value FROM settings WHERE substr(key, 1, ?) = ?";

export function prefixUpperBound(prefix: string): string | null {
  if (prefix.length === 0) return null;
  const last = prefix.charCodeAt(prefix.length - 1);

  if ((last >= 0xd7ff && last <= 0xdfff) || last >= 0xffff) return null;

  return `${prefix.slice(0, -1)}${String.fromCharCode(last + 1)}`;
}


export class SettingsStore extends Context.Service<SettingsStore, {
  readonly remove: (key: string) => Effect.Effect<void, D1Failed>;
  readonly advanceBundle: (member: string, previous: string | null, next: string, now: string) => Effect.Effect<boolean, D1Failed>;
  readonly read: (key: string) => Effect.Effect<string | null, D1Failed>;
  readonly writeMaintenance: (key: string, value: string, now: string) => Effect.Effect<void, D1Failed>;
  readonly upsertMaintenance: (key: string, value: string, now: string) => Effect.Effect<void, D1Failed>;
  readonly upsertStandbyStatus: (key: string, value: string, now: string) => Effect.Effect<void, D1Failed>;
  readonly upsertByActor: (key: string, value: string, now: string, actor: string, defaultValue?: string) => Effect.Effect<boolean, D1Failed>;
  readonly replaceIfValueMatches: (key: string, expectedValue: string, value: string, now: string, actor: string) => Effect.Effect<boolean, D1Failed>;
  readonly upsertGuildBankVault: (key: string, value: string, scannedAt: number | null, now: string, actor: string) => Effect.Effect<boolean, D1Failed>;
  readonly claimRun: (key: string, value: string, now: string) => Effect.Effect<boolean, D1Failed>;
  readonly claimTrackedRun: (key: string, now: string, until: string) => Effect.Effect<RunClaim, D1Failed>;
  readonly claimWelcomeCreation: (key: string, value: string, now: string) => Effect.Effect<boolean, D1Failed>;
  readonly listByPrefix: (prefix: string) => Effect.Effect<readonly SettingEntry[], D1Failed>;
}>()("tiger/bot/SettingsStore") {
  static layer(db: D1Database): Layer.Layer<SettingsStore> {
    return Layer.succeed(SettingsStore, SettingsStore.of({
      remove: key => Effect.asVoid(tryD1("settings.remove", () => db.prepare("DELETE FROM settings WHERE key = ?").bind(key).run())),
      advanceBundle: (member, previous, next, now) => tryD1("settings.advanceBundle", async () => {
        const key = `qm:bundle:${member}`;

        const write = previous === null
          ? db.prepare("INSERT OR IGNORE INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)").bind(key, next, now, member)
          : db.prepare("UPDATE settings SET value = ?, updated_at = ? WHERE key = ? AND value = ?").bind(next, now, key, previous);

        return (await write.run()).meta.changes === 1;
      }),
      read: key => tryD1("settings.read", async () =>
        (await db.prepare(READ_SQL).bind(key).first<{ readonly value: string }>())?.value ?? null),

      writeMaintenance: (key, value, now) => Effect.asVoid(tryD1("settings.writeMaintenance", () =>
        db.prepare(WRITE_MAINTENANCE_SQL).bind(key, value, now).run())),

      upsertMaintenance: (key, value, now) => Effect.asVoid(tryD1("settings.upsertMaintenance", () =>
        db.prepare(UPSERT_BY_ACTOR_SQL).bind(key, value, now, "maintenance").run())),

      upsertStandbyStatus: (key, value, now) => Effect.asVoid(tryD1("settings.upsertStandbyStatus", () =>
        db.prepare(UPSERT_BY_ACTOR_SQL).bind(key, value, now, "discord-standby").run())),

      upsertByActor: (key, value, now, actor, defaultValue) => tryD1("settings.upsertByActor", async () => {
        const sql = defaultValue !== undefined && value === defaultValue ? UPDATE_BY_ACTOR_IF_CHANGED_SQL : UPSERT_BY_ACTOR_IF_CHANGED_SQL;

        return (await db.prepare(sql).bind(key, value, now, actor).run()).meta.changes === 1;
      }),

      replaceIfValueMatches: (key, expectedValue, value, now, actor) => tryD1("settings.replaceIfValueMatches", async () =>
        (await db.prepare(REPLACE_IF_VALUE_MATCHES_SQL).bind(key, value, now, actor, expectedValue).run()).meta.changes === 1),

      upsertGuildBankVault: (key, value, scannedAt, now, actor) => tryD1("settings.upsertGuildBankVault", async () =>
        (await db.prepare(UPSERT_GUILD_BANK_VAULT_SQL).bind(key, value, now, actor, scannedAt).run()).meta.changes === 1),

      claimRun: (key, value, now) => tryD1("settings.claimRun", async () =>
        (await db.prepare(CLAIM_RUN_SQL).bind(key, value, now).run()).meta.changes === 1),

      claimTrackedRun: (key, now, until) => tryD1("settings.claimTrackedRun", async () => {
        const row = await db.prepare(CLAIM_TRACKED_RUN_SQL).bind(key, now, until).first<{ readonly legacy: number | null }>();

        if (row === null) return "busy";

        return row.legacy === 1 ? "legacy" : "fresh";
      }),

      claimWelcomeCreation: (key, value, now) => tryD1("settings.claimWelcomeCreation", async () =>
        (await db.prepare(CLAIM_WELCOME_CREATION_SQL).bind(key, value, now).run()).meta.changes === 1),

      listByPrefix: prefix => tryD1("settings.listByPrefix", async () => {
        const upper = prefixUpperBound(prefix);

        const stmt = upper === null
          ? db.prepare(LIST_BY_PREFIX_SQL).bind([...prefix].length, prefix)
          : db.prepare(LIST_BY_PREFIX_RANGE_SQL).bind(prefix, upper);

        return (await stmt.all<SettingEntry>()).results;
      }),
    }));
  }
}
