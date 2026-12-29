import { type DiscordFetch } from "@tiger/core/discord";
import { LEDGERS } from "@tiger/core/quartermaster";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { recoverEffectWith, reportDefect } from "./background-failures.ts";
import * as Schema from "effect/Schema";

import { sha256Hex } from "@tiger/core/crypto";
import { readLegendaryBoard } from "./domain/legendary-actions.ts";
import { InvalidLegendaryOrderError } from "./domain/legendary-positions.ts";
import { currentSeason, ledgerStandings, prizedItemCount, seasonAwards } from "./domain/quartermaster.ts";
import { awardGroups, ledgerMessages, legendaryMessages, MESSAGE_LIMIT } from "./loot-standings-text.ts";
import { claimRun, readSetting } from "./maintenance-post.ts";
import { BOT_VERSION } from "./bot-version.ts";
import { D1Failed } from "./stores/d1.ts";
import { LegendaryActionsStore } from "./stores/legendary-actions-store.ts";
import { LegendaryPositionsStore } from "./stores/legendary-positions-store.ts";
import { LootBoardStore } from "./stores/loot-board-store.ts";
import { QuartermasterStore } from "./stores/quartermaster-store.ts";
import { SettingsStore } from "./stores/settings-store.ts";
import { sendDiscordRequest } from "./discord-rest.ts";

export type LootBoardStores = LegendaryActionsStore | LegendaryPositionsStore | LootBoardStore | QuartermasterStore | SettingsStore;

export interface LootBoardEnv {
  readonly DISCORD_BOT_TOKEN: string;
  readonly DISCORD_LOOT_STANDINGS_CHANNEL_ID?: string | undefined;
}

export const LOOT_BOARD_KEY = "loot_standings_board";

const LOOT_BOARD_RUN_KEY = "loot_standings_board_run";

const SUPPRESS_NOTIFICATIONS = 4_096;

const RECENT_AWARDS = 10;

const CODE_VERSION = BOT_VERSION;

const LOOT_SYSTEM_URL = "https://tigerteam.gg/loot-system";

const TALDRAMIR_SLUG = "taldramir";

const nullableStringDefault = Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null)));

const stateSchema = Schema.Struct({
  channel_id: nullableStringDefault,
  messages: Schema.Array(Schema.Struct({ key: Schema.String, id: Schema.String, fingerprint: Schema.String })).pipe(Schema.withDecodingDefault(Effect.sync(() => []))),
  stale: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.sync(() => []))),
  updated_at: nullableStringDefault,
  signature: nullableStringDefault,
  legendary_gate: nullableStringDefault,
  write_token: nullableStringDefault,
  code_version: nullableStringDefault,
  repaired_raid_start: Schema.NullOr(Schema.Finite).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
});

const decodeState = Schema.decodeUnknownSync(stateSchema);

type BoardState = typeof stateSchema.Type;

interface BoardMessage {
  readonly key: string;
  readonly fingerprint: string;
  readonly content: (updatedUnix: number) => string;
}

interface BoardSignature {
  readonly signature: string;
  readonly legendaryGate: string | null;
}

interface CronGate {
  readonly raidStart: number | null;
  readonly legendaryGate: string | null;
}

function report(outcome: string, detail: Record<string, string | number | boolean | null> = {}): void {
  console.error(JSON.stringify({ event: "loot_standings_board", outcome, ...detail }));
}

const fingerprintOf = (text: string): Effect.Effect<string, D1Failed> =>
  Effect.tryPromise({
    try: async () => (await sha256Hex(text)).slice(0, 32),
    catch: cause => new D1Failed({ operation: "loot-board.fingerprintOf", cause }),
  });

const fixed = (key: string, text: string): Effect.Effect<BoardMessage, D1Failed> =>
  fingerprintOf(text).pipe(Effect.map(fingerprint => ({ key, fingerprint, content: () => text })));

export function buildLootBoard(now: string): Effect.Effect<BoardMessage[], D1Failed, LootBoardStores> {
  return Effect.gen(function* () {
    const season = yield* currentSeason();

    if (season === null) return [yield* fixed("head", "**Loot standings**\nThe loot season hasn't started yet. The lists show up here when it does.")];
    const standings = yield* ledgerStandings(season.id, now);
    const prizedItems = yield* prizedItemCount();
    const awards = yield* seasonAwards({ seasonId: season.id, limit: RECENT_AWARDS });
    const rest: BoardMessage[] = [];

    for (const ledger of LEDGERS) {
      for (const [index, text] of ledgerMessages(ledger, standings[ledger], prizedItems).entries()) rest.push(yield* fixed(`${ledger}:${index}`, text));
    }

    let lines = awardGroups(awards);
    const foot = "Want to know why someone won? `/loot why` with the item name.";
    const recent = () => `**Recent drops**\n\n${lines.length === 0 ? "No drops yet this season. They show up here after the first raid." : `${lines.join("\n")}\n\n${foot}`}`;

    while (recent().length > MESSAGE_LIMIT && lines.length > 1) lines = lines.slice(0, -1);
    rest.push(yield* fixed("recent", recent()));

    const qualifiedMembers = new Set(standings.prized.flatMap(row => row.qualified ? [row.memberId] : []));

    const taldramir = yield* readLegendaryBoard(TALDRAMIR_SLUG, season.id, now, qualifiedMembers).pipe(
      Effect.catch(error => {
        if (!(error.cause instanceof InvalidLegendaryOrderError)) return Effect.fail(error);
        report("invalid_legendary_order");

        return Effect.succeed(null);
      }),
    );

    if (taldramir !== null) {
      for (const [index, text] of legendaryMessages(taldramir).entries()) rest.push(yield* fixed(`${TALDRAMIR_SLUG}:${index}`, text));
    }

    const body = (stamp: number) => [
      `**Loot standings · ${season.name}**`,
      "Who is next on each list, and what dropped lately. This updates when loot records change.",
      "",
      "**How to read it**",
      "• More credit wins a contested item.",
      "• Same credit? The earlier turn wins.",
      "• Win a contested item and you go to the back of the turns on that list.",
      "• ✓ means qualified for prized priority.",
      "• New members have no loot record yet and start at the back.",
      "• Legendary lists use this season's opening Prized Main Spec order, fixed for the season. See `/loot legendary`.",
      "",
      "Your own numbers: `/loot me` · One list: `/loot standings` · Past drops: `/loot history`",
      "In game: Standings and History in the Tiger Team addon.",
      `All the rules: ${LOOT_SYSTEM_URL}`,
      "",
      `Last change: <t:${stamp}:f>`,
    ].join("\n");

    const headFingerprint = yield* fingerprintOf(`${body(0)}\n${rest.map(message => message.fingerprint).join("\n")}`);

    return [{ key: "head", fingerprint: headFingerprint, content: body }, ...rest];
  });
}

function readState(): Effect.Effect<BoardState, D1Failed, SettingsStore> {
  return Effect.gen(function* () {
    const value = yield* readSetting(LOOT_BOARD_KEY);

    if (value === null) return decodeState({});

    return yield* Effect.try({
      try: () => decodeState(JSON.parse(value)),
      catch: cause => new D1Failed({ operation: "loot-board.readState", cause }),
    }).pipe(Effect.catch(() => {
      report("state_unreadable");

      return Effect.succeed(decodeState({}));
    }));
  });
}

function readSignature(now: string): Effect.Effect<BoardSignature | null, never, LootBoardStore> {
  return Effect.gen(function* () {
    const row = yield* Effect.flatMap(LootBoardStore, store => store.readSignature(now));

    if (row === null) return null;

    const data = row.signature === null ? "no-season" : yield* fingerprintOf(row.signature);
    const legendaryGate = row.legendary_gate === null ? null : yield* fingerprintOf(row.legendary_gate);

    return { signature: `${CODE_VERSION}:${data}`, legendaryGate };
  }).pipe(Effect.catch(() => {
    report("signature_failed");

    return Effect.succeed(null);
  }));
}

function writeState(state: BoardState, now: string): Effect.Effect<void, D1Failed, LootBoardStore> {
  return Effect.flatMap(LootBoardStore, store => store.writeState(LOOT_BOARD_KEY, JSON.stringify({ ...state, updated_at: now }), now));
}

interface MessageWrite {
  readonly content: string;
  readonly allowed_mentions: { readonly parse: readonly never[] };
  readonly flags?: number;
}

function request(env: LootBoardEnv, transport: DiscordFetch, method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: MessageWrite): Effect.Effect<Response, D1Failed> {
  return sendDiscordRequest(env, transport, method, path, body).pipe(
    Effect.mapError(cause => new D1Failed({ operation: `loot-board.discord.${method}`, cause: cause })),
  );
}

function readJson(response: Response): Effect.Effect<unknown, D1Failed> {
  return Effect.tryPromise({
    try: () => response.json(),
    catch: cause => new D1Failed({ operation: "loot-board.discord.json", cause }),
  });
}

const decodeCreated = Schema.decodeUnknownOption(Schema.Struct({ id: Schema.String }));

const NO_MENTIONS = { parse: [] } as const satisfies MessageWrite["allowed_mentions"];

function holdsRun(now: string): Effect.Effect<boolean, D1Failed, LootBoardStore> {
  return Effect.flatMap(LootBoardStore, store => store.readRunOwner(LOOT_BOARD_RUN_KEY)).pipe(Effect.map(owner => owner === now));
}

const authorSchema = Schema.Struct({ id: Schema.String });

const decodeAuthor = Schema.decodeUnknownOption(authorSchema);

const decodeRecent = Schema.decodeUnknownOption(Schema.Array(Schema.Struct({ id: Schema.String, content: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))), author: Schema.optional(authorSchema) })));

function strayMessages(env: LootBoardEnv, transport: DiscordFetch, base: string, known: ReadonlySet<string>, heads: ReadonlySet<string>): Effect.Effect<string[], never> {
  return Effect.gen(function* () {
    const me = yield* request(env, transport, "GET", "/users/@me");
    const bot = me.ok ? decodeAuthor(yield* readJson(me)) : Option.none();

    if (Option.isNone(bot)) return [];
    const listed = yield* request(env, transport, "GET", `${base}?limit=100`);
    const found = listed.ok ? decodeRecent(yield* readJson(listed)) : Option.none();

    if (Option.isNone(found)) return [];

    return found.value.filter(message => message.author?.id === bot.value.id && !known.has(message.id) && heads.has(message.content.split("\n")[0] ?? "")).map(message => message.id);
  }).pipe(Effect.catch(() => {
    report("scan_failed");

    return Effect.succeed<string[]>([]);
  }));
}

function readCronGate(now: string): Effect.Effect<CronGate, D1Failed, LootBoardStore> {
  return Effect.gen(function* () {
    const row = yield* Effect.flatMap(LootBoardStore, store => store.readCronGate(now));

    return {
      raidStart: row?.raid_start ?? null,
      legendaryGate: row?.legendary_gate == null ? null : yield* fingerprintOf(row.legendary_gate),
    };
  });
}

function needsRefresh(state: BoardState, channel: string, signature: string | null, raidStart: number | null): boolean {
  return state.channel_id !== channel || state.code_version !== CODE_VERSION
    || (raidStart !== null && (state.repaired_raid_start === null || state.repaired_raid_start < raidStart))
    || signature === null || state.signature !== signature;
}

function claimRefresh(now: string, source: "cron" | "write"): Effect.Effect<boolean, D1Failed, LootBoardStore | SettingsStore> {
  return Effect.gen(function* () {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (yield* claimRun(LOOT_BOARD_RUN_KEY, now)) return true;

      if (source === "cron") return false;

      if (yield* Effect.flatMap(LootBoardStore, store => store.markRefreshPending(LOOT_BOARD_RUN_KEY, now))) return false;
    }

    return false;
  });
}

function releaseRefresh(now: string): Effect.Effect<boolean, D1Failed, LootBoardStore> {
  return Effect.flatMap(LootBoardStore, store => store.releaseRefresh(LOOT_BOARD_RUN_KEY, now));
}

function refreshMessages(env: LootBoardEnv, now: string, transport: DiscordFetch, channel: string, previous: BoardState, snapshot: BoardSignature | null, raidStart: number | null): Effect.Effect<void, D1Failed, LootBoardStores> {
  return Effect.gen(function* () {
    let state: BoardState = { ...previous, signature: null };
    const messages = yield* buildLootBoard(now);
    const stamp = Math.floor(Date.parse(now) / 1_000);
    const base = `/channels/${encodeURIComponent(channel)}/messages`;

    if (state.channel_id !== null && state.channel_id !== channel) {
      report("channel_changed");
      state = decodeState({ write_token: state.write_token });
    }

    const shared = Math.min(state.messages.length, messages.length);
    const aligned = state.messages.slice(0, shared).every((posted, index) => messages[index]?.key === posted.key);

    if (!aligned || state.messages.length > messages.length) {
      if (!(yield* holdsRun(now))) return report("lease_lost");

      const keep = aligned ? state.messages.slice(0, messages.length) : [];
      const drop = aligned ? state.messages.slice(messages.length) : state.messages;

      state = { ...state, messages: keep, stale: [...state.stale, ...drop.map(posted => posted.id)] };
      yield* writeState({ ...state, channel_id: channel }, now);
    }

    const posted = [...state.messages];
    let missing = false;
    let checked = true;

    for (const [index, current] of posted.entries()) {
      const message = messages[index];

      if (message === undefined) continue;

      if (message.fingerprint === current.fingerprint) {
        const existing = yield* request(env, transport, "GET", `${base}/${encodeURIComponent(current.id)}`).pipe(
          Effect.catch(() => {
            checked = false;
            report("check_failed", { key: current.key });

            return Effect.succeed(null);
          }),
        );

        if (existing !== null) {
          if (existing.status === 404) missing = true;
          else if (!existing.ok) checked = false;
        }

        continue;
      }

      if (!(yield* holdsRun(now))) return report("lease_lost");

      const edited = yield* request(env, transport, "PATCH", `${base}/${encodeURIComponent(current.id)}`, { content: message.content(stamp), allowed_mentions: NO_MENTIONS }).pipe(
        Effect.catch(() => {
          checked = false;
          report("edit_failed", { key: current.key, status: 0 });

          return Effect.succeed(null);
        }),
      );

      if (edited !== null) {
        if (edited.ok) {
          posted[index] = { ...current, fingerprint: message.fingerprint };
        } else if (edited.status === 404) {
          missing = true;
        } else {
          checked = false;
          report("edit_failed", { key: current.key, status: edited.status });
        }
      }
    }

    if (missing) {
      state = { ...state, messages: [], stale: [...state.stale, ...posted.map(entry => entry.id)] };
      posted.length = 0;
    }

    if (!(yield* holdsRun(now))) return report("lease_lost");
    state = { ...state, channel_id: channel, messages: posted };
    yield* writeState(state, now);

    const known = new Set([...posted.map(entry => entry.id), ...state.stale]);
    const strays = yield* strayMessages(env, transport, base, known, new Set(messages.map(message => message.content(stamp).split("\n")[0] ?? "")));

    if (strays.length > 0) {
      if (!(yield* holdsRun(now))) return report("lease_lost");
      state = { ...state, stale: [...state.stale, ...strays] };
      yield* writeState(state, now);
    }

    for (const message of messages.slice(posted.length)) {
      if (!(yield* holdsRun(now))) return report("lease_lost");

      const created = yield* Effect.gen(function* () {
        const res = yield* request(env, transport, "POST", base, { content: message.content(stamp), allowed_mentions: NO_MENTIONS, flags: SUPPRESS_NOTIFICATIONS });
        const parsed = res.ok ? decodeCreated(yield* readJson(res)) : Option.none();

        if (Option.isNone(parsed)) {
          report("create_failed", { key: message.key, status: res.status });

          return null;
        }

        posted.push({ key: message.key, id: parsed.value.id, fingerprint: message.fingerprint });
        state = { ...state, messages: posted };

        if (!(yield* holdsRun(now))) return "lease_lost" as const;
        yield* writeState(state, now);

        return "ok" as const;
      }).pipe(Effect.catch(() => {
        report("create_failed", { key: message.key, status: 0 });

        return Effect.succeed(null);
      }));

      if (created === "lease_lost") return report("lease_lost");

      if (created === null) break;
    }

    if (posted.length < messages.length) return;
    const left: string[] = [];

    for (const id of state.stale) {
      if (!(yield* holdsRun(now))) return report("lease_lost");

      const removed = yield* recoverEffectWith("loot_board_recovery", "delete_stale_message", () => null, request(env, transport, "DELETE", `${base}/${encodeURIComponent(id)}`));

      if (removed === null || (!removed.ok && removed.status !== 404)) left.push(id);
    }

    if (!(yield* holdsRun(now))) return report("lease_lost");
    const complete = checked && left.length === 0;

    yield* writeState({
      ...state,
      stale: left,
      signature: complete ? (snapshot?.signature ?? null) : null,
      legendary_gate: complete && snapshot !== null ? snapshot.legendaryGate : state.legendary_gate,
      code_version: complete ? CODE_VERSION : state.code_version,
      repaired_raid_start: complete && raidStart !== null ? Math.max(raidStart, state.repaired_raid_start ?? raidStart) : state.repaired_raid_start,
    }, now);
  });
}

export function runLootBoard(
  env: LootBoardEnv,
  now: string,
  transport: DiscordFetch,
  source: "cron" | "write" = "cron",
): Effect.Effect<void, D1Failed, LootBoardStores> {
  const channel = env.DISCORD_LOOT_STANDINGS_CHANNEL_ID;

  if (channel === undefined || channel === "") return Effect.succeed(undefined);

  return Effect.gen(function* () {
    const state = yield* readState();

    const gate = source === "write"
      ? null
      : yield* readCronGate(now).pipe(Effect.catch(() => {
          report("raid_window_failed");

          return Effect.succeed(undefined);
        }));

    if (source === "cron" && gate !== undefined && gate !== null && gate.raidStart === null && gate.legendaryGate === state.legendary_gate && state.code_version === CODE_VERSION && state.signature !== null) return;

    const raidStart = gate?.raidStart ?? null;
    const snapshot = yield* readSignature(now);

    if (!needsRefresh(state, channel, snapshot?.signature ?? null, raidStart)) return;

    if (source === "write") {
      yield* Effect.flatMap(LootBoardStore, store => store.invalidateSignature({
        key: LOOT_BOARD_KEY,
        writeToken: crypto.randomUUID(),
        signature: snapshot?.signature ?? null,
        channel,
      }));
    }

    if (!(yield* claimRefresh(now, source))) return;

    yield* Effect.gen(function* () {
      for (;;) {
        const current = yield* readState();
        const latest = yield* readSignature(now);

        if (needsRefresh(current, channel, latest?.signature ?? null, raidStart)) {
          yield* refreshMessages(env, now, transport, channel, current, latest, raidStart);
        }

        if (yield* releaseRefresh(now)) return;

        if (!(yield* Effect.flatMap(LootBoardStore, store => store.clearRefreshPending(LOOT_BOARD_RUN_KEY, now)))) return;
      }
    }).pipe(Effect.catchCause(cause =>
      releaseRefresh(now).pipe(
        Effect.catchCause(releaseCause => Cause.hasInterruptsOnly(releaseCause) ? Effect.void : Effect.map(reportDefect("loot_board_release", releaseCause), () => {
          report("release_failed");
        })),
        Effect.andThen(Effect.failCause(cause)),
      ),
    ));
  });
}
