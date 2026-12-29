import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { positiveInt, strictFields } from "@tiger/core/schema";
import { benchStampRecount } from "./domain/addon-settlement.ts";
import { commandId, runAddonCommand } from "./addon-command.ts";
import { refusal, reply } from "./addon-http.ts";
import { escapeWowText } from "./addon-strategies.ts";
import type { AddonJson } from "./stores/addon-wire.ts";
import { LootRecordsStore } from "./stores/loot-records-store.ts";
import { MemberKeyStore, type ConfirmedCharacter } from "./stores/member-key-store.ts";
import { SettingsStore } from "./stores/settings-store.ts";

const name = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(120), Schema.isPattern(/^[^\p{Cc}]+$/u));

const sharing = Schema.Struct({
  character_name: name,
  shared: Schema.Boolean,
  lockouts: Schema.Array(Schema.Struct({
    instance_name: name,
    lockout_id: Schema.Union([positiveInt, name]),
    reset_at: positiveInt,
    max_players: positiveInt.check(Schema.isLessThanOrEqualTo(100)),
    killed_bosses: Schema.Array(name).check(Schema.isMaxLength(100)),
  })).check(Schema.isMaxLength(100)),
});

const parseSharing = Schema.decodeUnknownOption(sharing, strictFields);

const savedSharing = Schema.decodeUnknownOption(Schema.fromJsonString(sharing), strictFields);

export function shareLockouts(member: string, body: AddonJson, now: string) {
  return Effect.gen(function* () {
    const parsed = parseSharing(body);

    if (Option.isNone(parsed)) return refusal("bad_request", 400);
    const input = parsed.value;
    const store = yield* SettingsStore;
    const prefix = `qm:lockouts:${member}:`;

    if (!input.shared) {
      const ids = yield* (yield* MemberKeyStore).characterIdsByName(member, input.character_name);
      const keys = new Set(ids.map(id => prefix + id));

      for (const entry of yield* store.listByPrefix(prefix)) {
        const saved = savedSharing(entry.value);

        if (keys.has(entry.key) || (Option.isSome(saved) && saved.value.character_name === input.character_name)) yield* store.remove(entry.key);
      }

      return reply({ ok: true });
    }

    const roster = yield* (yield* MemberKeyStore).confirmedCharacters(now);
    const character = roster.find(row => row.member_id === member && row.name === input.character_name);

    if (!character) return refusal("not_owned", 403);
    yield* store.upsertByActor(prefix + character.id, JSON.stringify(input), now, member);

    return reply({ ok: true });
  });
}

export function lockouts(now: string, snapshot?: readonly ConfirmedCharacter[]) {
  return Effect.gen(function* () {
    const [roster, entries] = yield* Effect.all([
      snapshot !== undefined ? Effect.succeed(snapshot) : Effect.flatMap(MemberKeyStore, store => store.confirmedCharacters()),
      Effect.flatMap(SettingsStore, store => store.listByPrefix("qm:lockouts:")),
    ], { concurrency: "unbounded" });

    const saved = new Map(entries.map(entry => [entry.key, entry.value]));
    const seconds = Date.parse(now) / 1000;

    return {
      lockouts: roster.flatMap(row => {
        const parsed = savedSharing(saved.get(`qm:lockouts:${row.member_id}:${row.id}`));

        if (Option.isNone(parsed) || !parsed.value.shared || parsed.value.character_name !== row.name) return [];

        const active = [];

        for (const lock of parsed.value.lockouts) {
          if (lock.reset_at <= seconds) continue;
          active.push({
            character_name: escapeWowText(row.name), class: escapeWowText(row.class), role: escapeWowText(row.role),
            instance_name: escapeWowText(lock.instance_name),
            lockout_id: Predicate.isString(lock.lockout_id) ? escapeWowText(lock.lockout_id) : lock.lockout_id,
            reset_at: lock.reset_at, max_players: lock.max_players, killed_bosses: lock.killed_bosses.map(escapeWowText),
          });
        }

        return active;
      }),
    };
  });
}

const parseBench = Schema.decodeUnknownOption(Schema.Struct({
  command_id: commandId, raid_id: Schema.optionalKey(positiveInt), character_name: name,
  from_minute: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)), to_minute: Schema.Int.check(Schema.isLessThanOrEqualTo(600)),
}).check(Schema.makeFilter(span => span.from_minute < span.to_minute)), strictFields);

export function stampBench(officer: string, body: AddonJson, now: string) {
  return Effect.gen(function* () {
    const parsed = parseBench(body);

    if (Option.isNone(parsed)) return refusal("bad_request", 400);
    const span = parsed.value;

    return yield* runAddonCommand(officer, `bench:${span.command_id}`, "bench", span, now, claim => Effect.gen(function* () {
      const roster = yield* (yield* MemberKeyStore).confirmedCharacters(now);
      const target = roster.find(row => row.name === span.character_name);

      if (!target) return refusal("unconfirmed_character", 403);
      const store = yield* LootRecordsStore;
      const receipt = { ...claim, message: "Bench mark saved." };
      const mark = { memberId: target.member_id, fromMinute: span.from_minute, toMinute: span.to_minute };
      const applied = yield* store.stampBench(receipt, span.raid_id ?? null, mark, raid => benchStampRecount(raid, mark, now));

      return { applied, message: applied === true ? receipt.message : "Select one official raid." };
    }));
  });
}

export function benchNights(now: string) {
  return Effect.gen(function* () {
    const [rows, counts] = yield* Effect.all([
      Effect.flatMap(MemberKeyStore, store => store.confirmedCharacters()),
      Effect.flatMap(LootRecordsStore, store => store.benchNights(now)),
    ], { concurrency: "unbounded" });

    return Object.fromEntries(rows.flatMap(row => {
      const count = counts.get(row.member_id);

      return row.is_main === 1 && count !== undefined ? [[escapeWowText(row.name), count]] : [];
    }));
  });
}
