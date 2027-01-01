import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import assert from "node:assert/strict";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { craftHash, type CraftContent } from "../../src/stores/craft-format.ts";
import type { D1Database, D1PreparedStatement, D1Value } from "@tiger/core/d1-types";
import * as syncDomain from "../../src/domain/addon-sync.ts";
import type { AddonDevice, RawEvent } from "../../src/domain/addon-sync.ts";
import * as settlementDomain from "../../src/domain/addon-settlement.ts";
import type { SettleResult } from "../../src/domain/addon-settlement.ts";
import { raidSnapshot } from "../../src/domain/raid-snapshot.ts";
import { startSeason } from "../../src/domain/quartermaster.ts";
import { run } from "../run-effect.ts";
import { LEDGERS } from "@tiger/core/quartermaster";
import { openMigratedDatabase } from "../../../../packages/core/test/data-test-adapter.ts";

export interface DatabaseHooks {
  onPrepare?: ((query: string) => void) | undefined;
  beforeBind?: ((values: readonly D1Value[]) => void) | undefined;
  beforeFirst?: ((query: string) => Promise<void>) | undefined;
  beforeAll?: ((query: string) => Promise<void>) | undefined;
  afterAll?: ((query: string) => Promise<void>) | undefined;
  beforeRun?: ((query: string) => void | Promise<void>) | undefined;
  beforeBatch?: ((queries: readonly string[]) => void | Promise<void>) | undefined;
  afterBatch?: ((queries: readonly string[]) => void | Promise<void>) | undefined;
}

export function interceptDatabase(d1: D1Database, hooks: DatabaseHooks): D1Database {
  const originals = new WeakMap<D1PreparedStatement, { readonly statement: D1PreparedStatement; readonly query: string }>();

  const wrap = (statement: D1PreparedStatement, query: string): D1PreparedStatement => {
    const wrapped: D1PreparedStatement = {
      bind(...values: D1Value[]) {
        hooks.beforeBind?.(values);

        return wrap(statement.bind(...values), query);
      },
      async run() {
        if (hooks.beforeRun !== undefined) await hooks.beforeRun(query);

        return statement.run();
      },
      async first<T extends object>() {
        if (hooks.beforeFirst !== undefined) await hooks.beforeFirst(query);

        return statement.first<T>();
      },
      async all<T extends object>() {
        if (hooks.beforeAll !== undefined) await hooks.beforeAll(query);
        const result = await statement.all<T>();

        if (hooks.afterAll !== undefined) await hooks.afterAll(query);

        return result;
      },
    };

    originals.set(wrapped, { statement, query });

    return wrapped;
  };

  return {
    prepare(query: string) {
      hooks.onPrepare?.(query);

      return wrap(d1.prepare(query), query);
    },
    async batch(statements: readonly D1PreparedStatement[]) {
      const queries = statements.map(statement => originals.get(statement)?.query ?? "");

      if (hooks.beforeBatch !== undefined) await hooks.beforeBatch(queries);
      const unwrapped = statements.map(statement => originals.get(statement)?.statement ?? statement);

      if (d1.batch === undefined) throw new Error("D1 batch is required in the test fixture");

      const results = await d1.batch(unwrapped);

      if (hooks.afterBatch !== undefined) await hooks.afterBatch(queries);

      return results;
    },
  };
}

export function beforeFirstBatch(d1: D1Database, hook: () => void | Promise<void>) {
  const hooks: DatabaseHooks = {
    beforeBatch() {
      delete hooks.beforeBatch;

      return hook();
    },
  };

  return interceptDatabase(d1, hooks);
}

export const RAID_START = Date.parse("2026-09-18T17:00:00Z") / 1000;

export const RAID_END = Date.parse("2026-09-18T19:00:00Z") / 1000;

export const UPLOAD = "2026-09-18T19:10:00.000Z";

export const SETTLE = "2026-09-18T20:40:00.000Z";

export const DEADLINE = "2026-09-19T01:00:00.000Z";

export const OFFICERS = "500000000000000001";

export const RAID_CHANNEL = "500000000000000002";

export const NAMES = { m1: "Alder Stone", m2: "Birch Vale", m3: "Cedar Moss", m4: "Dusk Fern", m5: "Elm Reed" } as const;

export const EVERYONE = [NAMES.m1, NAMES.m2, NAMES.m3, NAMES.m4, NAMES.m5];

export type Raider = keyof typeof NAMES;

export const ALT_OF_M1 = "Ash Grove";

export const INSTALL_ONE = "install-one-0123456789";

export const INSTALL_TWO = "install-two-0123456789";

const CHARACTER_IDS: Readonly<Record<Raider, number>> = { m1: 1, m2: 2, m3: 3, m4: 4, m5: 5 };

const awardEventSchema = Schema.Struct({ kind: Schema.Literal("award"), seq: Schema.Finite, at: Schema.Finite, slot_key: Schema.String, item_id: Schema.Finite, name: Schema.String, boss: Schema.String });

const seqSchema = looseStruct({ seq: Schema.Finite });

const decodeSeq = Schema.decodeUnknownOption(seqSchema);

const decodeAwardEvent = Schema.decodeUnknownOption(awardEventSchema);

const decodeRawEvent = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json));

export const OFFICER_NAMES = { officer: "Oak Warden", standin: "Stand In" } as const;

const LOCKED = "2026-09-01T00:00:00Z";

export interface ClaimIntent {
  readonly name: string;
  readonly item: string;
  readonly claim: "main" | "offspec" | "pass";
  readonly source: "addon" | "lm_self" | "lm_proxy" | "timeout";
}

export async function openFixture(options: { readonly db?: (d1: D1Database) => D1Database } = {}) {
  const { database, d1: raw } = openMigratedDatabase();
  const d1 = options.db?.(raw) ?? raw;

  for (const [id, rank, duties] of [["gm", "gm", "[]"], ["officer", "officer", '["loot"]'], ["standin", "officer", "[]"], ["m1", "raider", "[]"], ["m2", "raider", "[]"], ["m3", "raider", "[]"], ["m4", "raider", "[]"], ["plain", "member", "[]"]] as const) {
    database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, ?, ?)").run(id, id, rank, duties, "2026-01-01T00:00:00Z");
  }

  for (const member of ["m1", "m2", "m3", "m4"] as const) addMain(member);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (9, 'm1', 'Ash', 'Grove', 'priest', 'holy', 'healer', 0)").run();
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (20, 'officer', 'Oak', 'Warden', 'paladin', 'holy', 'healer', 1)").run();
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (21, 'standin', 'Stand', 'In', 'mage', 'frost', 'ranged', 1)").run();
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (1, '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Synthetic test', 10, 'done')").run();
  database.prepare("INSERT INTO qm_items (name, status, first_seen_at, reviewed_by, reviewed_at) VALUES ('Crown', 'prized', ?, 'gm', ?)").run(LOCKED, LOCKED);
  assert.equal((await run(raw, startSeason({ member_id: "gm" }, { name: "Test", seed: "fixed", now: "2026-09-01T00:00:00Z" }))).outcome, "ok");
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('m5', 'm5', 'raider', '[]', '2026-09-10T00:00:00Z')").run();
  addMain("m5");

  function addMain(member: Raider) {
    const [first = "", last = ""] = NAMES[member].split(" ");

    database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, ?, ?, 'warrior', 'arms', 'melee', 1)").run(CHARACTER_IDS[member], member, first, last);
  }

  const data = {
    issueLinkCode: (memberId: string, now: string, callKey: string | null = null) => run(d1, syncDomain.issueLinkCode(memberId, now, callKey)),
    recordLinkDelivery: (memberId: string, callKey: string, sent: boolean) => run(d1, syncDomain.recordLinkDelivery(memberId, callKey, sent)),
    allowLinkAttempt: (clientAddress: string, now: string) => run(d1, syncDomain.allowLinkAttempt(clientAddress, now)),
    allowLinkStart: (clientAddress: string, now: string) => run(d1, syncDomain.allowLinkStart(clientAddress, now)),
    allowInstallStart: (clientAddress: string, now: string) => run(d1, syncDomain.allowInstallStart(clientAddress, now)),
    startInstallRequest: (installName: string, now: string) => run(d1, syncDomain.startInstallRequest(installName, now)),
    confirmInstallRequest: (requestId: string, memberId: string, now: string) => run(d1, syncDomain.confirmInstallRequest(requestId, memberId, now)),
    pollInstallRequest: (requestId: string, pollSecret: string, now: string) => run(d1, syncDomain.pollInstallRequest(requestId, pollSecret, now)),
    forgetUpdateKey: (key: string) => run(d1, syncDomain.forgetUpdateKey(key)),
    startLinkRequest: (installName: string, now: string) => run(d1, syncDomain.startLinkRequest(installName, now)),
    linkRequest: (requestId: string, viewerId: string, now: string) => run(d1, syncDomain.readLinkRequest(requestId, viewerId, now)),
    confirmLinkRequest: (requestId: string, memberId: string, now: string) => run(d1, syncDomain.confirmLinkRequest(requestId, memberId, now)),
    pollLinkRequest: (requestId: string, pollSecret: string, now: string) => run(d1, syncDomain.pollLinkRequest(requestId, pollSecret, now)),
    redeemLinkCode: (rawCode: string, installName: string, now: string) => run(d1, syncDomain.redeemLinkCode(rawCode, installName, now)),
    revokeDevices: (memberId: string, now: string) => run(d1, syncDomain.revokeDevices(memberId, now)),
    authenticate: (token: string) => run(d1, syncDomain.authenticateAddonDevice(token)),
    storeEvents: (...args: Parameters<typeof syncDomain.storeAddonEvents>) => run(d1, syncDomain.storeAddonEvents(...args)),
    importLegendaryRaid: (...args: Parameters<typeof syncDomain.importLegendaryRaid>) => run(d1, syncDomain.importLegendaryRaid(...args)),
    heldEvents: (...args: Parameters<typeof syncDomain.heldEvents>) => run(d1, syncDomain.heldEvents(...args)),
    assignAmbiguousEvents: (...args: Parameters<typeof syncDomain.assignAmbiguousEvents>) => run(d1, syncDomain.assignAmbiguousEvents(...args)),
    ackedSeq: (installId: string) => run(d1, syncDomain.ackedSeq(installId)),
    state: (...args: Parameters<typeof syncDomain.readAddonState>) => run(d1, syncDomain.readAddonState(...args)),
  };

  const settlement = {
    recountBench: (...args: Parameters<typeof settlementDomain.recountBench>) => run(d1, settlementDomain.recountBench(...args)),
    benchRemovalRecount: (...args: Parameters<typeof settlementDomain.benchRemovalRecount>) => run(d1, settlementDomain.benchRemovalRecount(...args)),
    dueRaids: (...args: Parameters<typeof settlementDomain.dueRaids>) => run(d1, settlementDomain.dueRaids(...args)),
    settle: (...args: Parameters<typeof settlementDomain.settle>) => run(d1, settlementDomain.settle(...args)),
    dueAt: (...args: Parameters<typeof settlementDomain.dueAt>) => run(d1, settlementDomain.dueAt(...args)),
    awards: (...args: Parameters<typeof settlementDomain.awards>) => run(d1, settlementDomain.awards(...args)),
    notes: (...args: Parameters<typeof settlementDomain.notes>) => run(d1, settlementDomain.notes(...args)),
  };

  const intents: ClaimIntent[] = [];
  const rows = (sql: string, ...values: readonly (string | number)[]) => database.prepare(sql).all(...values).map(row => ({ ...row }));

  async function deviceToken(memberId: string, now = UPLOAD, name = "Test PC") {
    const issued = await data.issueLinkCode(memberId, now);

    if (issued.outcome !== "ok") throw new Error("No link code");
    const linked = await data.redeemLinkCode(issued.code, name, now);

    if (linked.outcome !== "ok") throw new Error("No token");

    return linked.token;
  }

  return {
    database,
    d1,
    data,
    deviceToken,
    settlement,
    authenticateUpdateKey: (key: string, now: string) => run(d1, syncDomain.authenticateAddonUpdateKey(key, now)),

    claim(member: Raider, item: string, claim: ClaimIntent["claim"], fields: { readonly name?: string; readonly source?: ClaimIntent["source"] } = {}) {
      intents.push({ name: fields.name ?? NAMES[member], item, claim, source: fields.source ?? "addon" });
    },

    async device(memberId: string, now = UPLOAD): Promise<AddonDevice> {
      const auth = await data.authenticate(await deviceToken(memberId, now));

      if (auth.outcome !== "ok") throw new Error("No device");

      return auth.device;
    },

    async memberInstall(memberId: string, name = "Test PC") {
      const request = await data.startInstallRequest(name, UPLOAD);

      assert.equal(await data.confirmInstallRequest(request.requestId, memberId, UPLOAD), "ok");
      const ready = await data.pollInstallRequest(request.requestId, request.pollSecret, UPLOAD);

      if (ready.status !== "ready") throw new Error("No member update key");

      return ready;
    },

    async store(device: AddonDevice, installId: string, events: readonly RawEvent[], now = UPLOAD) {
      const scaled = events.map(event => {
        const sequence = decodeSeq(event);

        return Option.isSome(sequence) ? { ...event, seq: sequence.value.seq * 10 } : event;
      });

      const decisions = scaled.flatMap(event => {
        const parsed = decodeAwardEvent(event);

        return Option.isSome(parsed) ? [parsed.value] : [];
      });

      const lootWindows = events.some(event => event["kind"] === "loot_seen") ? [] : decisions.map(({ seq, at, slot_key: slot, item_id: itemId, name, boss }) => lootSeen(seq - 2, at - RAID_START - 60, boss, [{ slot, item: name, itemId }]));

      const windows = events.some(event => event["kind"] === "claims") ? [] : decisions.map(({ seq, at, slot_key: slot, item_id: itemId, name }) => {
        const entries = intents.flatMap(intent => (intent.item.toLowerCase() === name.toLowerCase() ? [{ name: intent.name, claim: intent.claim, source: intent.source }] : []));

        return claims(seq - 1, at - RAID_START - 1, { slot, item: name, itemId, entries });
      });

      return data.storeEvents(device, installId, [...lootWindows, ...windows, ...scaled], now);
    },

    async settle(now = SETTLE): Promise<SettleResult> {
      return settlement.settle(1, now, { officers: OFFICERS, raid: RAID_CHANNEL });
    },

    async settleAll(now = SETTLE): Promise<SettleResult> {
      for (;;) {
        const result = await settlement.settle(1, now, { officers: OFFICERS, raid: RAID_CHANNEL });

        if (result.outcome !== "more") return result;
      }
    },

    rows,

    accounts(): readonly string[] {
      return rows("SELECT ledger, member_id, credit_num || '/' || credit_den AS credit, turn FROM qm_accounts ORDER BY ledger, member_id")
        .map(row => `${String(row["ledger"])} ${String(row["member_id"])} ${String(row["credit"])} ${String(row["turn"])}`);
    },

    revision(): number {
      return Number(database.prepare("SELECT ledger_revision FROM qm_seasons WHERE status = 'open'").get()?.["ledger_revision"]);
    },

    maxTurn(ledger: string): number {
      return Number(database.prepare("SELECT MAX(turn) AS turn FROM qm_accounts WHERE ledger = ?").get(ledger)?.["turn"]);
    },

    firstInLine(ledger: string, ...members: readonly Raider[]): Raider {
      const order = rows("SELECT member_id FROM qm_accounts WHERE ledger = ? ORDER BY turn", ledger).map(row => String(row["member_id"]));
      const first = order.find(member => members.some(candidate => candidate === member));
      const winner = members.find(member => member === first);

      if (winner === undefined) throw new Error("None of the members has an account");

      return winner;
    },

    awardStates(): readonly string[] {
      return rows("SELECT slot_key, state FROM addon_awards ORDER BY ord, slot_key").map(row => `${String(row["slot_key"])} ${String(row["state"])}`);
    },

    count(sql: string): number {
      return Number(database.prepare(sql).get()?.["n"]);
    },

    async night(at = UPLOAD): Promise<AddonNight> {
      const state = await data.state(null, at);
      const books = new Map(LEDGERS.map(ledger => [ledger, new Map(state.ledgers[ledger].map(row => [row.name, { credit: parseFraction(row.credit), turn: row.turn }]))]));
      const next = { ...state.next_turns };

      return {
        decide(ledger, group, members, options = {}) {
          const book = books.get(ledger);

          if (book === undefined) throw new Error("No such ledger");

          const standings = members.map(member => {
            const record = book.get(NAMES[member]);

            if (record === undefined) throw new Error(`${member} has no ${ledger} record in the state`);

            return { member, ...record };
          });

          const ranked = [...standings].sort((left, right) => compareFraction(right.credit, left.credit) || left.turn - right.turn);
          const winner = ranked[0];

          if (winner === undefined) throw new Error("An award needs a claimant");
          const contested = ranked.length > 1;
          const share = { num: 1n, den: BigInt(ranked.length) };
          const winnerTurn = contested ? next[ledger] : winner.turn;

          const claimants = ranked.map(standing => {
            const won = standing === winner;
            const after = contested ? addFraction(standing.credit, won ? addFraction(share, { num: -1n, den: 1n }) : share) : standing.credit;

            return { name: NAMES[standing.member], claim: ledger === "offspec" ? "offspec" : "main", group, included: true, reason: won ? "Wins." : "Loses.", credit_before: fractionText(standing.credit), turn_before: standing.turn, credit_after: fractionText(after), turn_after: won ? winnerTurn : standing.turn, after };
          });

          if (options.deliver !== false && contested) {
            for (const claimant of claimants) book.set(claimant.name, { credit: claimant.after, turn: claimant.turn_after });
            next[ledger] += 1;
          }

          return {
            winner: winner.member,
            fields: { winner: NAMES[winner.member], ledger, selectedGroup: group, contested, claimants: [...claimants.map(({ after: _after, ...claimant }) => claimant), ...options.outside ?? []] },
          };
        },
      };
    },
  };
}

export interface AddonNight {
  decide(ledger: "ordinary" | "prized" | "offspec", group: string, members: readonly Raider[], options?: { readonly deliver?: boolean; readonly outside?: readonly Claimant[] }): { readonly winner: Raider; readonly fields: Pick<AwardFields, "winner" | "ledger" | "selectedGroup" | "contested" | "claimants"> };
}

interface Fraction {
  readonly num: bigint;
  readonly den: bigint;
}

function reduce(num: bigint, den: bigint): Fraction {
  let [a, b] = [num < 0n ? -num : num, den];

  while (b !== 0n) [a, b] = [b, a % b];

  return a === 0n ? { num: 0n, den: 1n } : { num: num / a, den: den / a };
}

function parseFraction(text: string): Fraction {
  const [num = "0", den = "1"] = text.split("/");

  return reduce(BigInt(num), BigInt(den));
}

function addFraction(left: Fraction, right: Fraction): Fraction {
  return reduce(left.num * right.den + right.num * left.den, left.den * right.den);
}

function compareFraction(left: Fraction, right: Fraction): number {
  const difference = left.num * right.den - right.num * left.den;

  return difference === 0n ? 0 : difference < 0n ? -1 : 1;
}

function fractionText(value: Fraction): string {
  return `${value.num}/${value.den}`;
}

function fnv1a(text: string): bigint {
  let hash = 2_166_136_261n;

  for (const byte of new TextEncoder().encode(text)) hash = ((hash ^ BigInt(byte)) * 16_777_619n) % 4_294_967_296n;

  return hash;
}

export function savedOrder(boss: string, items: readonly { readonly slot: string; readonly prized?: boolean }[], revision: number, raidId = 1): readonly string[] {
  const keyed = items.map(item => ({ slot: item.slot, prized: item.prized === true, key: fnv1a(`${raidId}:${revision}:${boss}:${item.slot}`) }));

  return keyed.sort((left, right) => {
    if (left.prized !== right.prized) return left.prized ? -1 : 1;

    if (left.key !== right.key) return left.key < right.key ? -1 : 1;

    return left.slot < right.slot ? -1 : 1;
  }).map(item => item.slot);
}

export function roster(seq: number, offset: number, names: readonly string[], offline: readonly string[] = []) {
  return { seq, kind: "roster", at: RAID_START + offset, members: names.map(name => ({ name, class: "WARRIOR", online: !offline.includes(name), zone: "Test" })) };
}

export type Claimant = {
  readonly name: string;
  readonly claim?: string;
  readonly group?: string;
  readonly included?: boolean;
  readonly reason?: string;
  readonly credit_before?: string;
  readonly turn_before?: number;
  readonly credit_after?: string;
  readonly turn_after?: number;
};

export interface AwardFields {
  readonly slot: string;
  readonly item: string;
  readonly itemId: number;
  readonly order: number;
  readonly winner: string | null;
  readonly revision: number;
  readonly ledger?: "ordinary" | "prized" | "offspec" | null;
  readonly selectedGroup?: string | null;
  readonly contested?: boolean;
  readonly passes?: readonly string[];
  readonly claimants?: readonly Claimant[];
  readonly season?: number;
  readonly boss?: string;
  readonly corrected?: number;
}

export function award(seq: number, offset: number, fields: AwardFields) {
  const event = {
    seq, kind: "award", at: RAID_START + offset, slot_key: fields.slot, item_id: fields.itemId, name: fields.item, boss: fields.boss ?? "One", order: fields.order,
    season_id: fields.season ?? 1, ledger_revision: fields.revision, claimants: [...fields.claimants ?? []], passes: [...fields.passes ?? []], winner: fields.winner,
    ledger: fields.ledger === undefined ? (fields.winner === null ? null : "ordinary") : fields.ledger,
    selected_group: fields.selectedGroup ?? null,
    contested: fields.contested ?? false,
  };

  return fields.corrected === undefined ? event : { ...event, revision: fields.corrected };
}

export type ClaimsEntry = { readonly name: string; readonly claim: "main" | "offspec" | "pass"; readonly source?: ClaimIntent["source"]; readonly at?: number; readonly reason?: string; readonly guest?: boolean };

export function claims(seq: number, offset: number, fields: { readonly slot: string; readonly item: string; readonly itemId: number; readonly batch?: string; readonly multiSlot?: boolean; readonly revision?: number; readonly entries: readonly ClaimsEntry[] }) {
  const event = {
    seq, kind: "claims", at: RAID_START + offset, slot_key: fields.slot, batch_id: fields.batch ?? "batch-1", item_id: fields.itemId, name: fields.item,
    opened_at: RAID_START + offset - 30, closed_at: RAID_START + offset, closed_by: "timer", multi_slot: fields.multiSlot ?? false,
    entries: fields.entries.map(entry => {
      const written = { name: entry.name, claim: entry.claim, source: entry.source ?? "addon", at: RAID_START + (entry.at ?? offset - 10), reason: entry.reason ?? "" };

      return entry.guest === true ? { ...written, guest: true } : written;
    }),
  };

  return fields.revision === undefined ? event : { ...event, revision: fields.revision };
}

export function handoff(seq: number, offset: number, to: string, from: string | null = null) {
  return { seq, kind: "handoff", at: RAID_START + offset, to, from };
}

export function lootSeen(seq: number, offset: number, boss: string, items: readonly { readonly slot: string; readonly item: string; readonly itemId: number; readonly quality?: number }[]) {
  return { seq, kind: "loot_seen", at: RAID_START + offset, boss, items: items.map(item => ({ item_id: item.itemId, name: item.item, quality: item.quality ?? 4, slot_key: item.slot })) };
}

export function given(seq: number, offset: number, to: string, fields: { readonly slot: string | null; readonly item: string; readonly itemId: number | null }) {
  return { seq, kind: "given", at: RAID_START + offset, item_id: fields.itemId, name: fields.item, to, how: "trade", slot_key: fields.slot };
}

export function craftEvent(seq: number, character: string, scanned_at: number, content: CraftContent): RawEvent {
  return { kind: "crafts", seq, at: RAID_START + 2400, ...memberCraftOperation(character, scanned_at, content) };
}

export function memberCraftOperation(character: string, scanned_at: number, content: CraftContent): RawEvent {
  const event = { character, scanned_at, ...content, hash: craftHash(content) };

  return decodeRawEvent(event);
}

export function seedCraftBooks(f: Awaited<ReturnType<typeof openFixture>>, books: number, recipes: number, overlap: boolean): void {
  const create = f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'plain', ?, 'Crafter', 'mage', 'frost', 'ranged', 0)");
  const header = f.database.prepare("INSERT INTO addon_character_crafts (character_id, profession, recipes_scanned_at, recipes_hash, updated_at) VALUES (?, 'tailoring', ?, 'aabbccdd', ?)");
  const recipe = f.database.prepare("INSERT INTO addon_learned_recipes (character_id, profession, recipe_key, recipe_name, item_name, item_id, recipe_id, category) VALUES (?, 'tailoring', ?, ?, ?, ?, ?, ?)");
  const name = overlap ? 'Étoffe \\"' + "x".repeat(14) : 'Tissu \\"' + "y".repeat(49);

  f.database.exec("BEGIN");

  for (let i = 0; i < books; i += 1) {
    const character = 1000 + i;

    create.run(character, "Craft" + String(i).padStart(4, "0"));
    header.run(character, RAID_START + 600 - i, UPLOAD);

    for (let j = 0; j < recipes; j += 1) {
      const id = 100_000 + j + (overlap ? 0 : i * recipes);

      recipe.run(character, String(id), name + id, "Cloth " + id, id, id, "Bags");
    }
  }

  f.database.exec("COMMIT");
}

export async function legacyAssignment(db: D1Database, input: {
  readonly itemId?: number; readonly itemName: string; readonly memberId: string; readonly raidId?: number;
}) {
  const raidId = input.raidId ?? 1;
  const raid = await db.prepare("SELECT starts_at FROM raids WHERE id = ?").bind(raidId).first<{ readonly starts_at: string }>();
  assert.ok(raid);
  assert.ok(await run(db, raidSnapshot({ id: raidId, startsAt: raid.starts_at }, raid.starts_at)));

  const main = await db.prepare("SELECT first_name || ' ' || last_name AS name FROM characters WHERE member_id = ? AND is_main = 1")
    .bind(input.memberId).first<{ readonly name: string }>();

  await db.prepare(`UPDATE raid_loot_snapshots SET payload = json_insert(payload, '$.assignments[#]', json(?)) WHERE raid_id = ?`)
    .bind(JSON.stringify({ item_id: input.itemId ?? null, item_name: input.itemName, member_id: input.memberId, member: main?.name ?? input.memberId, crew: null }), raidId).run();
}

const chainMembers = ["m1", "m2", "m3", "m4"] as const;

type ChainRaider = (typeof chainMembers)[number];

export function pickChainWinner(opening: readonly string[]): ChainRaider {
  const first = opening.find((id): id is ChainRaider => chainMembers.some(member => member === id));
  assert.ok(first !== undefined, "opening order contained no fixture raider");

  return first;
}

export function activateTestChain(f: Awaited<ReturnType<typeof openFixture>>, before: string): void {
  f.database.prepare(`INSERT INTO qm_chain_versions (chain_id, version, active, classes, roles, components, by, reason, at, effective_at)
    VALUES (1, 1, 1, '["WARRIOR"]', '["dps"]', '[]', 'gm', 'Test only', ?, '2026-09-15T00:00:00.000Z')`).run(before);
  f.database.prepare("INSERT INTO qm_chain_activation VALUES (1, 'gm', ?, 'Synthetic check records')").run(before);

  for (const member of chainMembers) {
    f.database.prepare("INSERT INTO qm_chain_events (chain_id, member_id, kind, source, by, at) VALUES (1, ?, 'opt_in', 'member', ?, ?)")
      .run(member, member, before);
  }
}

export function readLegendaryUpload(payload: string, installId: string, version: string | null) {
  const encoding = readFileSync(`${payload}.encoding`, "utf8");
  assert.ok(encoding === "" || encoding === "gzip");
  const body = readFileSync(payload);
  const upload = syncDomain.parseSyncBody(syncDomain.parseAddonJson((encoding === "gzip" ? gunzipSync(body) : body).toString("utf8")));
  assert.ok(upload.ok);
  assert.equal(upload.addonVersion, version ?? undefined);
  assert.equal(upload.installId, installId);

  return upload;
}
