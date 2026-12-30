import { deferred } from "./away-fixture.ts";
import { syncCard } from "../src/roster-sync.ts";
import { run, runPreparedAddon } from "./run-effect.ts";
import { readConfirmedRoster } from "../src/domain/raid-commands.ts";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Temporal } from "@js-temporal/polyfill";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { buildRosterProposal, confirmRosterProposal, createProposalAction, setSignupGroups } from "../src/domain/raid-commands.ts";
import { sha256Hex } from "@tiger/core/crypto";
import type { D1Database, D1PreparedStatement } from "@tiger/core/d1-types";
import { UPLOAD, openFixture } from "./core/addon-fixture.ts";
import { prepareAddonRequest, runAddonSettlementMaintenance } from "../src/addon-api.ts";
import { calendarText, handleCalendarRequest } from "../src/addon-calendar.ts";
import { eventSignupOperation } from "../src/capabilities/event-signup.ts";
import { dungeonOptions, decodeEventInput, roleOptions, type GuildEvent } from "../src/events-domain.ts";
import type { EventNamespace, EventObjectStub } from "../src/events-object.ts";
import { EventStore, type EventSql } from "../src/events-store.ts";
import { runStoreSignupWithProjection, sqliteEventSql } from "./event-store-fixture.ts";
import { loadEventActor, type EventActor } from "../src/events-access.ts";
import { parseEventPage, readEventPage } from "../src/events-page.ts";
import { syncRaidRecord } from "../src/events-raid-record.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

const GUILD = "200000000000000001";

const LFG = "300000000000000001";

const PRIVATE = "300000000000000003";

const EVENTS = "300000000000000004";

const RAID = "300000000000000002";

const BOT = "100000000000000001";

const ORGANIZER = "400000000000000001";

const OTHER = "400000000000000002";

const OFFICER = "400000000000000009";

const PLAIN = "400000000000000005";

const OFFICER_ROLE = "500000000000000001";

const PRIZED_ROLE = "500000000000000007";

const NOW = UPLOAD;

const START = "2026-09-20T01:00:00.000Z";

const END = "2026-09-20T03:00:00.000Z";

const permissions = String([10n, 11n, 14n, 16n, 34n, 35n, 38n].reduce((mask, bit) => mask | (1n << bit), 0n));

const CHANNELS = [
  { id: LFG, guild_id: GUILD, name: "lfg", type: 0, permission_overwrites: [] },
  { id: RAID, guild_id: GUILD, name: "raid-signups", type: 0, permission_overwrites: [] },
  { id: EVENTS, guild_id: GUILD, name: "events", type: 0, permission_overwrites: [] },
  { id: PRIVATE, guild_id: GUILD, name: "private", type: 0, permission_overwrites: [{ id: OTHER, type: 1, allow: "0", deny: String(1n << 10n) }] },
];

function dungeon(id = "abcdef0123456789", overrides: Partial<GuildEvent> = {}): GuildEvent {
  return {
    ...decodeEventInput({ kind: "dungeon", title: "Deadmines", startsAt: START, endsAt: END, timeZone: "America/Chicago", channelId: LFG,
      status: "published", capacity: 5, options: dungeonOptions, reminderMinutes: [30] }),
    id, status: "published", creatorId: ORGANIZER, createdAt: NOW, updatedAt: NOW, version: 3, attendees: [], ...overrides,
  };
}

function raid(id = "0123456789abcdef", overrides: Partial<GuildEvent> = {}): GuildEvent {
  return {
    ...decodeEventInput({ kind: "raid", title: "Karazhan", startsAt: START, endsAt: END, timeZone: "America/Chicago", channelId: RAID,
      status: "published", capacity: 10, options: roleOptions({ tank: 2, healer: 3, dps: 5 }), reminderMinutes: [30] }),
    id, status: "published", creatorId: OFFICER, createdAt: NOW, updatedAt: NOW, version: 1, attendees: [], cardPosted: true, ...overrides,
  };
}

function world(db: D1Database, index: (event: GuildEvent) => void, seed: readonly GuildEvent[]) {
  const events = new Map<string, GuildEvent>();
  const baseSet = events.set.bind(events);
  const stores = new Map<string, { readonly database: DatabaseSync; readonly sql: EventSql; store: EventStore }>();
  const calls: string[] = [];

  const writeSnapshot = (database: DatabaseSync, event: GuildEvent) => {
    const { deliveryStatus: _delivery, cardPosted, cardUnconfirmed: _unconfirmed, ...snapshot } = event;
    const { id: _id, status: _status, creatorId: _creator, organizerName: _organizer, createdAt: _created, updatedAt: _updated, version: _version, attendees: _attendees, attendeeRoleId: _role, seriesId: _series, ...initial } = snapshot;

    database.prepare("INSERT INTO event_state (id, snapshot, delivered_version, initial_input) VALUES (1, ?, 0, ?) ON CONFLICT(id) DO UPDATE SET snapshot = excluded.snapshot")
      .run(JSON.stringify(snapshot), JSON.stringify(initial));

    if (cardPosted === true) {
      database.prepare("INSERT OR REPLACE INTO event_posts (job_key, result_ref) VALUES (?, '1')").run(`event:${event.id}:card-posted`);
    } else {
      database.prepare("DELETE FROM event_posts WHERE job_key IN (?, ?)").run(`event:${event.id}:card-posted`, `event:${event.id}:card`);
    }
  };

  const ensureStore = (id: string) => {
    const existing = stores.get(id);

    if (existing !== undefined) return existing;
    const database = new DatabaseSync(":memory:");
    const sql = sqliteEventSql(database);
    const store = new EventStore(sql);
    const seeded = events.get(id);

    if (seeded !== undefined) writeSnapshot(database, seeded);
    const entry = { database, sql, store };

    stores.set(id, entry);

    return entry;
  };

  events.set = (id: string, event: GuildEvent) => {
    const entry = stores.get(id);

    if (entry !== undefined) writeSnapshot(entry.database, event);

    return baseSet(id, event);
  };

  const keep = (event: GuildEvent) => {
    baseSet(event.id, event);
    index(event);
  };

  for (const event of seed) keep(event);

  const stub = (id: string): EventObjectStub => ({
    async wake() { throw new Error("The calendar must not wake the event object."); },
    peekCreate: async (eventId, input, creatorId, seriesId) => stores.get(id)?.store.peekCreate(eventId, input, creatorId, seriesId) ?? null,
    peekEditOperation: async (eventId, operation) => stores.get(id)?.store.peekEditOperation(operation, eventId) ?? null,
    read: async () => stores.get(id)?.store.read() ?? events.get(id) ?? null,
    create: async (eventId, input, creatorId, at, seriesId) => {
      calls.push(`create ${id}`);
      const result = ensureStore(id).store.create(eventId, input, creatorId, at, seriesId);

      if ("event" in result) keep(result.event);

      return result;
    },
    signup: async (memberId, displayName, optionId, at, roles = [], reason, options) => {
      calls.push(`signup ${id}`);
      const result = await runStoreSignupWithProjection(ensureStore(id).store, db, memberId, displayName, optionId, at, roles, reason, options);

      if ("event" in result) keep(result.event);

      return result;
    },
    edit: async (input, ver, at, options) => {
      calls.push(`edit ${id}`);
      const result = ensureStore(id).store.edit(input, ver, at, options === undefined ? undefined : { editOperation: options.operation });

      if ("event" in result && result.replayed !== true) keep(result.event);

      return result;
    },
    transition: async (status, at) => {
      calls.push(`${status} ${id}`);
      const result = ensureStore(id).store.transition(status, at);

      if ("event" in result) keep(result.event);

      return result;
    },
  });

  const namespace: EventNamespace = { getByName: stub };

  const restart = (id: string) => {
    const entry = stores.get(id);

    if (entry !== undefined) entry.store = new EventStore(entry.sql);
  };

  const close = () => {
    for (const entry of stores.values()) entry.database.close();
  };

  return { namespace, events, calls, stores, restart, close };
}

type CommandBody = Readonly<Record<string, string | number | boolean | null>>;

type Body = CommandBody | readonly string[] | string;

interface Options {
  readonly seed?: readonly GuildEvent[];
  readonly discordFails?: boolean;
}

async function fixture(options: Options = {}) {
  const f = await openFixture();
  const state = { discordFails: options.discordFails === true, gone: new Set<string>(), nicks: new Map<string, string>(), reads: new Array<string>() };

  for (const [id, rank] of [[ORGANIZER, "raider"], [OTHER, "raider"], [OFFICER, "officer"], [PLAIN, "member"]] as const) {
    f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, '[]', '2026-01-01T00:00:00Z')").run(id, `Name ${id.slice(-2)}`, rank);
  }

  const index = (event: GuildEvent) => {
    f.database.prepare("INSERT OR REPLACE INTO event_index (id, channel_id, starts_at, status, created_at, ends_at, publish_at, indexed_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(event.id, event.channelId, event.startsAt, event.status, event.createdAt, event.endsAt, event.publishAt, event.version);
  };

  let failWithdrawWrite = false;

  const wrapD1 = (query: string, stmt: D1PreparedStatement): D1PreparedStatement => ({
    bind: (...values) => wrapD1(query, stmt.bind(...values)),
    first: () => stmt.first(),
    all: () => stmt.all(),
    run: async () => {
      if (failWithdrawWrite && query.includes("UPDATE signups") && query.includes("SET state = 'out'")) {
        failWithdrawWrite = false;
        throw new Error("D1 withdrawal write failed");
      }

      return stmt.run();
    },
  });

  const db: D1Database = { prepare: query => wrapD1(query, f.d1.prepare(query)) };
  const events = world(db, index, options.seed ?? []);

  const discord: typeof fetch = async input => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname.replace("/api/v10", "");
    const member = new RegExp(`^/guilds/${GUILD}/members/(\\d+)$`, "u").exec(path)?.[1];

    state.reads.push(path);

    if (state.discordFails) return new Response("{}", { status: 500 });

    if (member !== undefined && state.gone.has(member)) return new Response("{}", { status: 404 });

    if (path === `/guilds/${GUILD}/roles`) return Response.json([{ id: GUILD, permissions }, { id: OFFICER_ROLE, permissions: "0" }, { id: PRIZED_ROLE, permissions: "0" }]);

    if (path === `/guilds/${GUILD}`) return Response.json({ owner_id: "400000000000000099" });

    if (path === `/guilds/${GUILD}/channels`) return Response.json(CHANNELS);

    if (path === "/users/@me") return Response.json({ id: BOT });

    if (member !== undefined) return Response.json({ user: { id: member, username: `Name ${member.slice(-2)}` }, roles: member === OFFICER ? [OFFICER_ROLE] : [], nick: state.nicks.get(member) ?? (member === ORGANIZER ? "Org|anizer" : null) });

    return new Response("{}", { status: 404 });
  };

  const env = {
    DB: f.d1, JOBS: { async send() {} }, FORM_SECRET: "x".repeat(32), DISCORD_BOT_TOKEN: "token", DISCORD_GUILD_ID: GUILD,
    DISCORD_RANK_ROLE_IDS: JSON.stringify({ officer: OFFICER_ROLE }), EVENT_OBJECT: events.namespace,
  };

  const keys = new Map<string, string>();

  for (const id of [ORGANIZER, OTHER, OFFICER, PLAIN]) keys.set(id, (await f.memberInstall(id)).update_key);
  let address = 0;

  async function call(member: string | null, path: string, body?: Body, init: { readonly method?: string; readonly etag?: string; readonly key?: string; readonly now?: string } = {}) {
    const headers = new Headers({ "CF-Connecting-IP": `203.0.113.${++address % 250}` });
    const key = init.key ?? (member === null ? undefined : keys.get(member));

    if (key !== undefined) headers.set("authorization", `Bearer ${key}`);

    if (init.etag !== undefined) headers.set("If-None-Match", init.etag);

    if (body !== undefined) headers.set("content-type", "application/json");
    const init2: RequestInit = { method: init.method ?? (body === undefined ? "GET" : "POST"), headers };

    if (body !== undefined) init2.body = JSON.stringify(body);

    return runPreparedAddon(env, prepareAddonRequest(new Request(`https://tigerteam.gg${path}`, init2), env, init.now ?? NOW, undefined, withDiscordGlobalLimit(discord, createDiscordGlobalLimit())));
  }

  let counter = 0;
  const act = async (member: string | null, command: CommandBody, id?: string, now?: string) => call(member, "/api/addon/calendar/action", { command_id: id ?? `cmd-${++counter}-test00`, ...command }, now === undefined ? {} : { now });

  const result = Schema.Struct({ outcome: Schema.Literals(["applied", "refused"]), reason: Schema.String, message: Schema.String, event_id: Schema.String, result: Schema.String });

  const decide = async (member: string | null, command: CommandBody, id?: string, now?: string) => {
    const response = await act(member, command, id, now);

    assert.equal(response?.status, 200, `${command["op"]} must answer 200`);

    return Schema.decodeUnknownSync(result)(await response?.json());
  };

  return { f, env, events, state, call, act, decide, keys, discord, failNextWithdrawWrite: () => { failWithdrawWrite = true; } };
}

const snapshotSchema = looseStruct({
  schema: Schema.Literal(1),
  revision: Schema.String.check(Schema.isPattern(/^k1-[0-9a-f]{64}$/u)),
  viewer: Schema.Struct({ can_manage: Schema.Boolean, can_create: Schema.Array(Schema.String) }),
  away: Schema.Array(Schema.Struct({ id: Schema.String, from: Schema.String, to: Schema.String, reason: Schema.String })),
  events: Schema.Array(looseStruct({
    id: Schema.String,
    version: Schema.Finite,
    kind: Schema.String,
    title: Schema.String,
    notes: Schema.String,
    starts_at: Schema.Finite,
    ends_at: Schema.Finite,
    signup_closes_at: Schema.Finite,
    day: Schema.String,
    status: Schema.String,
    held: Schema.Boolean,
    capacity: Schema.NullOr(Schema.Finite),
    can_edit: Schema.Boolean,
    can_cancel: Schema.Boolean,
    mine_organizer: Schema.Boolean,
    unofficial: Schema.Boolean,
    optional: Schema.Boolean,
    mine: Schema.NullOr(Schema.Struct({ option: Schema.String, status: Schema.String })),
    options: Schema.Array(looseStruct({
      id: Schema.String,
      label: Schema.String,
      capacity: Schema.NullOr(Schema.Finite),
      allowed: Schema.Boolean,
      confirmed_count: Schema.Finite,
      waiting_count: Schema.Finite,
      confirmed: Schema.Array(Schema.String),
      waiting: Schema.Array(Schema.String),
      confirmed_rows: Schema.Array(Schema.Struct({ name: Schema.String, seq: Schema.Finite, class: Schema.String, seat: Schema.String, group: Schema.optional(Schema.Finite), character: Schema.optional(Schema.String) })),
      waiting_rows: Schema.Array(Schema.Struct({ name: Schema.String, seq: Schema.Finite, class: Schema.String, seat: Schema.String, group: Schema.optional(Schema.Finite), character: Schema.optional(Schema.String) })),
    })),
  })),
});

async function snapshot(response: Response | null) {
  assert.equal(response?.status, 200);

  return Schema.decodeUnknownSync(snapshotSchema)(await response?.json());
}

test("the calendar routes answer 401 without a key, with a wrong key, and with the key of a member who left", async t => {
  const { f, call } = await fixture({ seed: [dungeon()] });

  t.after(() => f.database.close());

  for (const key of [undefined, "short", "0".repeat(64), "A".repeat(64)]) {
    const read = await call(null, "/api/addon/calendar", undefined, key === undefined ? {} : { key });

    assert.equal(read?.status, 401);
    assert.deepEqual(await read?.json(), { error: "unauthorized" });
    const write = await call(null, "/api/addon/calendar/action", { op: "withdraw", command_id: "cmd-1-aaaaaa", event_id: "abcdef0123456789" }, key === undefined ? {} : { key });

    assert.equal(write?.status, 401);
  }

  assert.equal((await call(ORGANIZER, "/api/addon/calendar"))?.status, 200);
  f.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, ORGANIZER);
  assert.equal((await call(ORGANIZER, "/api/addon/calendar"))?.status, 401);
  assert.equal((await call(ORGANIZER, "/api/addon/calendar/action", { op: "withdraw", command_id: "cmd-2-aaaaaa", event_id: "abcdef0123456789" }))?.status, 401);
});

test("the methods are fixed: GET for the snapshot and POST for an action", async t => {
  const { f, call } = await fixture();

  t.after(() => f.database.close());
  const read = await call(OTHER, "/api/addon/calendar", {}, { method: "POST" });

  assert.equal(read?.status, 405);
  assert.equal(read?.headers.get("Allow"), "GET");
  const write = await call(OTHER, "/api/addon/calendar/action", undefined, { method: "GET" });

  assert.equal(write?.status, 405);
  assert.equal(write?.headers.get("Allow"), "POST");
});

test("the snapshot lists the roster of each role with the waiting list, and keeps the text safe for the game", async t => {
  const { f, call, decide } = await fixture({ seed: [dungeon()] });

  t.after(() => f.database.close());
  assert.equal((await decide(ORGANIZER, { op: "signup", event_id: "abcdef0123456789", option: "tank" })).result, "confirmed");
  assert.equal((await decide(OTHER, { op: "signup", event_id: "abcdef0123456789", option: "tank" })).result, "waiting");
  assert.equal((await decide(OFFICER, { op: "signup", event_id: "abcdef0123456789", option: "Healer" })).result, "confirmed");

  const seen = await snapshot(await call(OTHER, "/api/addon/calendar"));
  const event = seen.events[0];
  const tank = event?.options.find(option => option.id === "tank");

  assert.equal(seen.events.length, 1);
  assert.deepEqual(tank?.confirmed, ["Org||anizer"], "a single | sign is doubled, so the game shows one sign and never reads a code");
  assert.deepEqual(tank?.waiting, ["Name 02"]);
  assert.equal(tank?.confirmed_count, 1);
  assert.equal(tank?.waiting_count, 1);
  assert.deepEqual(event?.mine, { option: "tank", status: "waiting" });
  assert.equal(event?.day, "2026-09-19", "the guild day of the start, in Central time");
  assert.equal(event?.signup_closes_at, Date.parse(START) / 1_000);
  assert.equal(event?.can_edit, false);
  assert.deepEqual(seen.viewer, { can_manage: false, can_create: ["dungeon", "battleground"] });
});

test("the snapshot says who may change the event: the organizer and an officer, not another member", async t => {
  const { f, call } = await fixture({ seed: [dungeon(), raid()] });

  t.after(() => f.database.close());
  const organizer = await snapshot(await call(ORGANIZER, "/api/addon/calendar"));
  const officer = await snapshot(await call(OFFICER, "/api/addon/calendar"));
  const other = await snapshot(await call(OTHER, "/api/addon/calendar"));
  const flags = (reply: typeof organizer) => reply.events.map(event => `${event.kind}:${event.can_edit}:${event.can_cancel}`).sort();

  assert.deepEqual(flags(organizer), ["dungeon:true:true", "raid:false:false"]);
  assert.deepEqual(flags(officer), ["dungeon:true:true", "raid:true:true"]);
  assert.deepEqual(flags(other), ["dungeon:false:false", "raid:false:false"]);
  assert.deepEqual(officer.viewer, { can_manage: true, can_create: ["dungeon", "battleground", "raid", "general"] });
});

test("the snapshot marks a member raid group, so the addon does not plan it by default, and lets its organizer change it", async t => {
  const { f, call } = await fixture({ seed: [raid(), raid("fedcba9876543210", { unofficial: true, channelId: LFG, creatorId: ORGANIZER })] });

  t.after(() => f.database.close());
  const organizer = await snapshot(await call(ORGANIZER, "/api/addon/calendar"));

  assert.deepEqual(organizer.events.find(event => event.unofficial)?.options.map(option => option.capacity), [null, null, null]);
  assert.deepEqual(organizer.events.map(event => `${event.kind}:${event.unofficial}:${event.can_edit}`).sort(), ["raid:false:false", "raid:true:true"]);
});

test("a held event and a cancelled event are not in the snapshot of a member", async t => {
  const held = raid("1111111111111111", { publishAt: "2026-09-19T01:00:00.000Z", cardPosted: false });
  const gone = dungeon("2222222222222222", { status: "cancelled" });
  const { f, call } = await fixture({ seed: [dungeon(), held, gone] });

  t.after(() => f.database.close());
  assert.deepEqual((await snapshot(await call(OTHER, "/api/addon/calendar"))).events.map(event => event.id), ["abcdef0123456789"]);
  assert.deepEqual((await snapshot(await call(OFFICER, "/api/addon/calendar"))).events.map(event => event.id).sort(), ["1111111111111111", "abcdef0123456789"]);
});

test("the revision does not change when nothing changed, a matching tag answers 304, and any change gives a new revision", async t => {
  const { f, call, decide } = await fixture({ seed: [dungeon()] });

  t.after(() => f.database.close());
  const first = await call(OTHER, "/api/addon/calendar");
  const firstBody = await snapshot(first);
  const etag = first?.headers.get("ETag") ?? "";

  assert.equal(etag, `"${firstBody.revision}"`);
  assert.equal((await call(OTHER, "/api/addon/calendar", undefined, { etag }))?.status, 304);
  assert.equal((await snapshot(await call(OTHER, "/api/addon/calendar"))).revision, firstBody.revision);
  await decide(OTHER, { op: "signup", event_id: "abcdef0123456789", option: "dps" });
  assert.notEqual((await snapshot(await call(OTHER, "/api/addon/calendar"))).revision, firstBody.revision);
});

test("a signup follows the event rules: the waiting list, a role requirement, a closed signup and a repeat", async t => {
  const required = dungeon("3333333333333333", { options: dungeonOptions.map(option => ({ ...option, emoji: null, requiredRoleIds: option.id === "tank" ? [PRIZED_ROLE] : [], reminders: true })) });
  const closed = dungeon("4444444444444444", { signupClosesAt: "2026-09-18T19:00:00.000Z" });
  const { f, decide, events } = await fixture({ seed: [dungeon(), required, closed] });

  t.after(() => f.database.close());
  const first = await decide(OTHER, { op: "signup", event_id: "abcdef0123456789", option: "dps" });

  assert.deepEqual([first.outcome, first.result, first.message], ["applied", "confirmed", "You are in the group as DPS."]);
  assert.equal((await decide(OTHER, { op: "signup", event_id: "abcdef0123456789", option: "dps" })).result, "unchanged");
  const moved = await decide(OTHER, { op: "signup", event_id: "abcdef0123456789", option: "healer" });

  assert.equal(moved.result, "confirmed");
  assert.equal(events.events.get("abcdef0123456789")?.attendees.length, 1, "one member has one place");

  const gated = await decide(OTHER, { op: "signup", event_id: "3333333333333333", option: "tank" });

  assert.deepEqual([gated.outcome, gated.reason, gated.message], ["refused", "not_allowed", "Your Discord roles do not permit this signup option."]);
  const late = await decide(OTHER, { op: "signup", event_id: "4444444444444444", option: "dps" });

  assert.deepEqual([late.outcome, late.reason, late.message], ["refused", "conflict", "Signups are closed."]);
  const unknown = await decide(OTHER, { op: "signup", event_id: "abcdef0123456789", option: "bard" });

  assert.equal(unknown.outcome, "refused");
  assert.match(unknown.message, /Choose one of these options/u);
  const missing = await decide(OTHER, { op: "signup", event_id: "ffffffffffffffff", option: "dps" });

  assert.deepEqual([missing.outcome, missing.reason], ["refused", "not_found"]);
});

test("a full role puts the member on the waiting list, and a withdrawal promotes the next member", async t => {
  const { f, decide, events } = await fixture({ seed: [dungeon()] });

  t.after(() => f.database.close());
  await decide(ORGANIZER, { op: "signup", event_id: "abcdef0123456789", option: "healer" });
  const waiting = await decide(OTHER, { op: "signup", event_id: "abcdef0123456789", option: "healer" });

  assert.deepEqual([waiting.result, waiting.message], ["waiting", "That role is full. You are on the waiting list as Healer."]);
  const gone = await decide(ORGANIZER, { op: "withdraw", event_id: "abcdef0123456789" });

  assert.equal(gone.result, "withdrawn");
  assert.deepEqual(events.events.get("abcdef0123456789")?.attendees.map(attendee => [attendee.memberId, attendee.status]), [[OTHER, "confirmed"]]);
  assert.equal((await decide(ORGANIZER, { op: "withdraw", event_id: "abcdef0123456789" })).result, "unchanged", "a member with no signup withdraws with no change");
});

test("a withdrawal from a raid ends an answer that only the raid record has, and a member with no answer has nothing to withdraw", async t => {
  const { f, decide } = await fixture({ seed: [raid(), raid("fedcba9876543210", { optional: true })] });

  t.after(() => f.database.close());
  f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (901, ?, 'Leaver', 'Test', 'warrior', 'arms', 'tank', 1)").run(OTHER);

  for (const event of [raid(), raid("fedcba9876543210", { optional: true })]) await run(f.d1, syncRaidRecord(event, NOW));
  f.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) SELECT id, ?, 901, 'in', ? FROM raids").run(OTHER, NOW);
  const state = (event: string, member: string) => f.database.prepare("SELECT state FROM signups WHERE member_id = ? AND raid_id = (SELECT id FROM raids WHERE event_id = ?)").get(member, event)?.["state"];

  for (const event of ["0123456789abcdef", "fedcba9876543210"]) {
    assert.equal((await decide(OTHER, { op: "withdraw", event_id: event })).result, "withdrawn", event);
    assert.equal(state(event, OTHER), "out");
    assert.equal(f.database.prepare("SELECT source FROM raid_withdrawals WHERE raid_id = (SELECT id FROM raids WHERE event_id = ?) AND member_id = ?").get(event, OTHER)?.["source"], "addon");
    assert.equal((await decide(OTHER, { op: "withdraw", event_id: event })).result, "unchanged", "a repeat");
  }

  assert.equal((await decide(ORGANIZER, { op: "withdraw", event_id: "0123456789abcdef" })).result, "withdrawn", "a raid that counts everyone saves the opt-out");
  assert.equal(state("0123456789abcdef", ORGANIZER), "out");
  assert.equal((await decide(ORGANIZER, { op: "withdraw", event_id: "fedcba9876543210" })).result, "unchanged", "an optional raid presumes nobody");
  assert.equal(state("fedcba9876543210", ORGANIZER), undefined);
});

test("a command that comes again returns its first outcome and applies nothing a second time", async t => {
  const { f, decide, act, events } = await fixture({ seed: [dungeon()] });

  t.after(() => f.database.close());
  const command = { op: "signup", event_id: "abcdef0123456789", option: "dps" };
  const first = await decide(OTHER, command, "cmd-same-0001");

  events.calls.length = 0;
  const again = await decide(OTHER, command, "cmd-same-0001");

  assert.deepEqual(again, first);
  assert.deepEqual(events.calls, [], "the retry does not reach the event object");

  await decide(OTHER, { op: "withdraw", event_id: "abcdef0123456789" }, "cmd-same-0002");
  const late = await decide(OTHER, command, "cmd-same-0001");

  assert.deepEqual(late, first);
  assert.equal(events.events.get("abcdef0123456789")?.attendees.length, 0);

  const conflict = await decide(OTHER, { op: "signup", event_id: "abcdef0123456789", option: "healer" }, "cmd-same-0001");

  assert.deepEqual([conflict.outcome, conflict.reason], ["refused", "key_conflict"]);
  assert.equal(events.events.get("abcdef0123456789")?.attendees.length, 0);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM addon_calendar_commands").get()?.["n"], 2);
  assert.equal((await decide(ORGANIZER, command, "cmd-same-0001")).outcome, "applied");
  assert.equal((await act(OTHER, { op: "signup", event_id: "abcdef0123456789", option: "dps", extra: 1 }, "cmd-same-0009"))?.status, 400, "an unknown field is not a command");
});

test("a refusal is kept, so a retry returns the first reason after the event changed", async t => {
  const { f, decide, events } = await fixture({ seed: [dungeon("abcdef0123456789", { signupClosesAt: "2026-09-18T19:00:00.000Z" })] });

  t.after(() => f.database.close());
  const refused = await decide(OTHER, { op: "signup", event_id: "abcdef0123456789", option: "dps" }, "cmd-late-0001");

  assert.equal(refused.reason, "conflict");
  const event = events.events.get("abcdef0123456789");

  assert.ok(event);
  events.events.set(event.id, { ...event, signupClosesAt: null });
  assert.deepEqual(await decide(OTHER, { op: "signup", event_id: "abcdef0123456789", option: "dps" }, "cmd-late-0001"), refused);
  assert.equal((await decide(OTHER, { op: "signup", event_id: "abcdef0123456789", option: "dps" }, "cmd-late-0002")).outcome, "applied");
});

test("a member who is away files the same notice as /away, and the same dates again change nothing", async t => {
  const { f, decide, call } = await fixture();

  t.after(() => f.database.close());
  const filed = await decide(OTHER, { op: "away", from: "2026-09-25", to: "2026-09-27", reason: "travel" });

  assert.deepEqual([filed.outcome, filed.result], ["applied", "saved"]);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM absences WHERE member_id = ?").get(OTHER)?.["n"], 1);
  assert.equal((await decide(OTHER, { op: "away", from: "2026-09-25", to: "2026-09-27", reason: "travel" })).result, "unchanged");
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM absences WHERE member_id = ?").get(OTHER)?.["n"], 1);

  const seen = await snapshot(await call(OTHER, "/api/addon/calendar"));

  assert.deepEqual(seen.away.map(item => [item.from, item.to, item.reason]), [["2026-09-25", "2026-09-27", "travel"]]);
  const removed = await decide(OTHER, { op: "away_remove", notice_id: seen.away[0]?.id ?? "" });

  assert.deepEqual([removed.outcome, removed.result], ["applied", "removed"]);
  assert.deepEqual((await snapshot(await call(OTHER, "/api/addon/calendar"))).away, []);
});

test("away follows the rank and date rules of /away", async t => {
  const { f, decide } = await fixture();

  t.after(() => f.database.close());
  const plain = await decide(PLAIN, { op: "away", from: "2026-09-25", to: "2026-09-26", reason: "work" });

  assert.deepEqual([plain.outcome, plain.reason], ["refused", "not_allowed"]);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM absences").get()?.["n"], 0);
  const backwards = await decide(OTHER, { op: "away", from: "2026-09-27", to: "2026-09-25", reason: "work" });

  assert.deepEqual([backwards.outcome, backwards.reason], ["refused", "invalid"]);
  const past = await decide(OTHER, { op: "away", from: "2026-09-01", to: "2026-09-02", reason: "work" });

  assert.deepEqual([past.outcome, past.reason], ["refused", "invalid"]);
});

test("a member creates a dungeon run and a battleground run, and a repeat of the command makes no second event", async t => {
  const { f, decide, events } = await fixture();

  t.after(() => f.database.close());
  const made = await decide(OTHER, { op: "create", kind: "dungeon", title: "Deadmines", date: "2026-09-25", time: "19:00" }, "cmd-new-run-1");

  assert.deepEqual([made.outcome, made.result], ["applied", "created"]);
  assert.equal(events.events.get(made.event_id)?.creatorId, OTHER);
  assert.equal(events.events.get(made.event_id)?.channelId, LFG);
  const again = await decide(OTHER, { op: "create", kind: "dungeon", title: "Deadmines", date: "2026-09-25", time: "19:00" }, "cmd-new-run-1");

  assert.deepEqual(again, made);
  assert.equal(events.events.size, 1);
  await decide(OTHER, { op: "create", kind: "dungeon", title: "Deadmines", date: "2026-09-25", time: "19:00" }, "cmd-new-run-2");
  assert.equal(events.events.size, 2);

  const bg = await decide(OTHER, { op: "create", kind: "battleground", title: "Warsong Gulch", date: "2026-09-26", time: "20:00", capacity: 20 });

  assert.equal(bg.outcome, "applied");
  assert.equal(events.events.get(bg.event_id)?.capacity, 20);
  const past = await decide(OTHER, { op: "create", kind: "dungeon", title: "Stockades", date: "2026-09-01", time: "09:00" });

  assert.deepEqual([past.outcome, past.reason, past.message], ["refused", "invalid", "Choose a future start time."]);
  const limit = await decide(OTHER, { op: "create", kind: "dungeon", title: "Stockades", date: "2026-09-25", time: "09:00", capacity: 4 });

  assert.deepEqual([limit.outcome, limit.reason], ["refused", "invalid"]);
  const garbage = await decide(OTHER, { op: "create", kind: "dungeon", title: "Stockades", date: "2026-09-25", time: "09:00", time_zone: "Mars/Olympus" });

  assert.equal(garbage.outcome, "refused");
});

test("only an officer creates a raid or a guild event, and a member is refused with the reason of the website", async t => {
  const { f, decide, events } = await fixture();

  t.after(() => f.database.close());
  const refused = await decide(OTHER, { op: "create", kind: "raid", title: "Karazhan", date: "2026-09-25", time: "19:00", raid_size: 10 });

  assert.deepEqual([refused.outcome, refused.reason, refused.message], ["refused", "not_allowed", "Only a current officer can manage raid events."]);
  assert.equal(events.events.size, 0);
  const guild = await decide(OTHER, { op: "create", kind: "general", title: "Guild meeting", date: "2026-09-25", time: "19:00" });

  assert.deepEqual([guild.outcome, guild.reason], ["refused", "not_allowed"]);
  const made = await decide(OFFICER, { op: "create", kind: "raid", title: "Karazhan", date: "2026-09-25", time: "19:00", raid_size: 10 });

  assert.deepEqual([made.outcome, made.result], ["applied", "created"]);
  assert.equal(events.events.get(made.event_id)?.channelId, RAID);
  assert.equal(events.events.get(made.event_id)?.capacity, 10);
  const sizeless = await decide(OTHER, { op: "create", kind: "dungeon", title: "Stockades", date: "2026-09-25", time: "09:00", raid_size: 10 });

  assert.equal(sizeless.reason, "invalid");
});

test("the addon makes an optional raid and changes the flag, and a dungeon cannot be optional", async t => {
  const { f, call, decide, events } = await fixture();

  t.after(() => f.database.close());
  const made = await decide(OFFICER, { op: "create", kind: "raid", title: "Barrow Dens (Optional)", date: "2026-09-25", time: "19:00", raid_size: 10, optional: true });

  assert.deepEqual([made.outcome, events.events.get(made.event_id)?.optional], ["applied", true]);
  const original = await snapshot(await call(PLAIN, "/api/addon/calendar"));

  assert.equal(original.events.find(event => event.id === made.event_id)?.optional, true);
  const plain = await decide(OFFICER, { op: "edit", event_id: made.event_id, version: events.events.get(made.event_id)?.version ?? 0, optional: false });

  assert.deepEqual([plain.outcome, events.events.get(made.event_id)?.optional], ["applied", false]);
  const updated = await snapshot(await call(PLAIN, "/api/addon/calendar"));

  assert.equal(updated.events.some(event => event.id === made.event_id), false, "an unposted official raid stays private");
  assert.notEqual(updated.revision, original.revision);
  assert.equal((await decide(OTHER, { op: "create", kind: "dungeon", title: "Stockades", date: "2026-09-25", time: "09:00", optional: true })).reason, "invalid");
  assert.equal((await decide(OFFICER, { op: "create", kind: "general", title: "Guild meeting", date: "2026-09-25", time: "19:00", optional: true })).reason, "invalid");
});

test("the organizer edits, moves and cancels their run, another member cannot, and an officer can", async t => {
  const { f, decide, events } = await fixture({ seed: [dungeon()] });

  t.after(() => f.database.close());
  const id = "abcdef0123456789";
  const denied = await decide(OTHER, { op: "edit", event_id: id, version: 3, title: "Hijacked" });

  assert.deepEqual([denied.outcome, denied.reason, denied.message], ["refused", "not_allowed", "Only the run organizer or a current officer can change this run."]);
  assert.equal(events.events.get(id)?.title, "Deadmines");
  const stale = await decide(ORGANIZER, { op: "edit", event_id: id, version: 2, title: "Deadmines speed run" });

  assert.deepEqual([stale.outcome, stale.reason], ["refused", "stale"]);
  const edited = await decide(ORGANIZER, { op: "edit", event_id: id, version: 3, title: "Deadmines speed run", notes: "Bring food" });

  assert.deepEqual([edited.outcome, edited.result], ["applied", "edited"]);
  assert.equal(events.events.get(id)?.version, 4);
  assert.equal(events.events.get(id)?.description, "Bring food");
  const noLimit = await decide(ORGANIZER, { op: "edit", event_id: id, version: 4, capacity: 4 });

  assert.deepEqual([noLimit.outcome, noLimit.reason], ["refused", "invalid"]);
  const moved = await decide(ORGANIZER, { op: "reschedule", event_id: id, version: 4, date: "2026-09-19", time: "20:30" });

  assert.equal(moved.result, "moved");
  assert.equal(events.events.get(id)?.startsAt, "2026-09-20T01:30:00.000Z");
  const past = await decide(ORGANIZER, { op: "reschedule", event_id: id, version: 5, date: "2026-09-01", time: "20:30" });

  assert.deepEqual([past.outcome, past.reason], ["refused", "invalid"]);
  const refusedCancel = await decide(OTHER, { op: "cancel", event_id: id, version: 5 });

  assert.equal(refusedCancel.reason, "not_allowed");
  const cancelled = await decide(OFFICER, { op: "cancel", event_id: id, version: 5 });

  assert.deepEqual([cancelled.outcome, cancelled.result], ["applied", "cancelled"]);
  assert.equal(events.events.get(id)?.status, "cancelled");
  const repeat = await decide(ORGANIZER, { op: "cancel", event_id: id, version: 5 });

  assert.equal(repeat.outcome, "applied", "a cancelled event stays cancelled, so a new command is the same success");
  const afterCancel = await decide(ORGANIZER, { op: "edit", event_id: id, version: 6, title: "Back again" });

  assert.equal(afterCancel.outcome, "refused");
});

test("only an officer changes or cancels a raid, also for the member who is its organizer on paper", async t => {
  const { f, decide, events } = await fixture({ seed: [raid("0123456789abcdef", { creatorId: ORGANIZER })] });

  t.after(() => f.database.close());
  const denied = await decide(ORGANIZER, { op: "cancel", event_id: "0123456789abcdef", version: 1 });

  assert.deepEqual([denied.outcome, denied.reason, denied.message], ["refused", "not_allowed", "Only a current officer can manage raid events."]);
  assert.equal(events.events.get("0123456789abcdef")?.status, "published");
  assert.equal((await decide(OFFICER, { op: "edit", event_id: "0123456789abcdef", version: 1, notes: "Bring flasks" })).outcome, "applied");
});

test("a failed Discord check is retryable and writes no outcome, and the retry then succeeds", async t => {
  const { f, act, decide, state } = await fixture({ seed: [dungeon()] });

  t.after(() => f.database.close());
  state.discordFails = true;
  const failed = await act(OTHER, { op: "signup", event_id: "abcdef0123456789", option: "dps" }, "cmd-down-0001");

  assert.equal(failed?.status, 503);
  assert.deepEqual(await failed?.json(), { error: "retryable" });
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM addon_calendar_commands").get()?.["n"], 0);
  state.discordFails = false;
  assert.equal((await decide(OTHER, { op: "signup", event_id: "abcdef0123456789", option: "dps" }, "cmd-down-0001")).result, "confirmed");
});

test("a stage without the event objects answers 503 and keeps no outcome", async t => {
  const { f, env, act } = await fixture({ seed: [dungeon()] });

  t.after(() => f.database.close());
  Reflect.deleteProperty(env, "EVENT_OBJECT");
  const response = await act(OTHER, { op: "withdraw", event_id: "abcdef0123456789" });

  assert.equal(response?.status, 503);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM addon_calendar_commands").get()?.["n"], 0);
});

test("calendar commands cancel an oversized stream before reading the rest", async t => {
  const { f, env, keys, discord } = await fixture({ seed: [dungeon()] });
  t.after(() => f.database.close());
  let cancelled = false;
  let pulls = 0;

  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (++pulls > 4) controller.close();
      else controller.enqueue(new Uint8Array(8193));
    },
    cancel() { cancelled = true; },
  });

  const init = { method: "POST", body, duplex: "half", headers: { authorization: `Bearer ${keys.get(OTHER)}` } };
  const request = new Request("https://tigerteam.gg/api/addon/calendar/action", init);
  const response = await runPreparedAddon(env, prepareAddonRequest(request, env, NOW, undefined, withDiscordGlobalLimit(discord, createDiscordGlobalLimit())));

  assert.equal(response?.status, 400);
  assert.equal(cancelled, true);
});

test("a bad body is 400, and the member never comes from the body", async t => {
  const { f, call } = await fixture({ seed: [dungeon()] });

  t.after(() => f.database.close());

  for (const body of ["not an object", [], {}, { op: "signup" }, { op: "signup", command_id: "short", event_id: "abcdef0123456789", option: "dps" },
    { op: "signup", command_id: "cmd-1-aaaaaa", event_id: "ABCDEF0123456789", option: "dps" },
    { op: "signup", command_id: "cmd-1-aaaaaa", event_id: "abcdef0123456789", option: "dps", member_id: OFFICER },
    { op: "edit", command_id: "cmd-1-aaaaaa", event_id: "abcdef0123456789", version: 3 },
    { op: "away", command_id: "cmd-1-aaaaaa", from: "2026-09-25", to: "2026-09-26", reason: "party" },
    { op: "orders", command_id: "cmd-1-aaaaaa" }]) {
    const response = await call(OTHER, "/api/addon/calendar/action", body);

    assert.equal(response?.status, 400, JSON.stringify(body));
    assert.deepEqual(await response?.json(), { error: "bad_request" });
  }

  const large = await call(OTHER, "/api/addon/calendar/action", { op: "signup", command_id: "cmd-1-aaaaaa", event_id: "abcdef0123456789", option: "x".repeat(20_000) });

  assert.equal(large?.status, 400);
});

test("the maintenance run drops outcomes that no retry can ask for any more", async t => {
  const { f, env, decide } = await fixture({ seed: [dungeon()] });

  t.after(() => f.database.close());
  await decide(OTHER, { op: "withdraw", event_id: "abcdef0123456789" }, "cmd-old-00001");
  f.database.prepare("UPDATE addon_calendar_commands SET created_at = '2026-09-01T00:00:00.000Z'").run();
  await decide(OTHER, { op: "withdraw", event_id: "abcdef0123456789" }, "cmd-new-00001");
  await run(env, runAddonSettlementMaintenance(env, NOW));
  assert.deepEqual(f.database.prepare("SELECT command_id FROM addon_calendar_commands").all().map(row => row["command_id"]), ["cmd-new-00001"]);
});

test("the actor is the member of the key: an officer key gets the officer rules, a member key does not", async t => {
  const { f, decide } = await fixture({ seed: [raid()] });

  t.after(() => f.database.close());
  assert.equal((await decide(OTHER, { op: "cancel", event_id: "0123456789abcdef", version: 1 })).reason, "not_allowed");
  assert.equal((await decide(OFFICER, { op: "cancel", event_id: "0123456789abcdef", version: 1 })).outcome, "applied");
});

const ATTENDEE_AT = "2026-09-18T19:00:00.000Z";

const attendee = (memberId: string, displayName: string, sequence: number, optionId = "dps", status: "confirmed" | "waiting" = "confirmed") => ({ memberId, displayName, optionId, status, joinedAt: ATTENDEE_AT, sequence });

const hex = (index: number): string => index.toString(16).padStart(16, "0");

test("two requests with one command id run the command once, and the other one gets the stored outcome or a retryable answer", async t => {
  const { f, env, act, decide, events } = await fixture({ seed: [dungeon()] });

  t.after(() => f.database.close());
  const command = { op: "signup", event_id: "abcdef0123456789", option: "dps" };
  const real = events.namespace;
  let release: () => void = () => undefined;
  const gate = new Promise<void>(resolve => { release = resolve; });

  const slow = async (id: string, ...args: Parameters<ReturnType<typeof real.getByName>["signup"]>) => {
    await gate;

    return real.getByName(id).signup(...args);
  };

  Reflect.set(env, "EVENT_OBJECT", { getByName: (id: string) => ({ ...real.getByName(id), signup: (...args: Parameters<ReturnType<typeof real.getByName>["signup"]>) => slow(id, ...args) }) });
  const first = act(OTHER, command, "cmd-race-0001");
  const second = act(OTHER, command, "cmd-race-0001");

  await new Promise(resolve => setTimeout(resolve, 50));
  release();
  const [one, two] = await Promise.all([first, second]);

  assert.equal(events.calls.filter(call => call.startsWith("signup")).length, 1, "only one request reaches the event object");
  assert.deepEqual([one?.status, two?.status].sort(), [200, 503]);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM addon_calendar_commands WHERE outcome = 'pending'").get()?.["n"], 0);
  Reflect.set(env, "EVENT_OBJECT", real);
  assert.equal((await decide(OTHER, command, "cmd-race-0001")).result, "confirmed");
  assert.equal(events.calls.filter(call => call.startsWith("signup")).length, 1);
});

test("a command id that is claimed answers retryable while it runs, key_conflict for another body, and a dead claim is taken over", async t => {
  const { f, act, decide, events } = await fixture({ seed: [dungeon()] });

  t.after(() => f.database.close());
  const command = { op: "signup", event_id: "abcdef0123456789", option: "dps" };

  f.database.prepare("INSERT INTO addon_calendar_commands (member_id, command_id, op, digest, outcome, reason, message, event_id, result, created_at) VALUES (?, 'cmd-busy-0001', 'signup', ?, 'pending', '', '', '', '', ?)")
    .run(OTHER, await sha256Hex(JSON.stringify({ op: "signup", command_id: "cmd-busy-0001", event_id: "abcdef0123456789", option: "dps" })), NOW);

  const waiting = await act(OTHER, command, "cmd-busy-0001");

  assert.equal(waiting?.status, 503);
  assert.deepEqual(await waiting?.json(), { error: "retryable" });
  assert.deepEqual(events.calls, [], "a command that another request runs is not run twice");
  const conflict = await decide(OTHER, { op: "signup", event_id: "abcdef0123456789", option: "healer" }, "cmd-busy-0001");

  assert.deepEqual([conflict.outcome, conflict.reason], ["refused", "key_conflict"]);
  f.database.prepare("UPDATE addon_calendar_commands SET created_at = '2026-09-18T19:00:00.000Z'").run();
  assert.equal((await decide(OTHER, command, "cmd-busy-0001")).result, "confirmed", "a claim that nobody settled for two minutes is taken over");
});

test("a command that fails with a retryable error gives its claim back, so the next request runs it", async t => {
  const { f, env, act, decide, events } = await fixture({ seed: [dungeon()] });

  t.after(() => f.database.close());
  const command = { op: "signup", event_id: "abcdef0123456789", option: "dps" };
  const real = events.namespace;
  let down = true;

  const flaky = async (id: string) => {
    if (down) throw new Error("object down");

    return real.getByName(id).signup(OTHER, "Other", "dps", NOW);
  };

  Reflect.set(env, "EVENT_OBJECT", { getByName: (id: string) => ({ ...real.getByName(id), signup: () => flaky(id) }) });
  const failed = await act(OTHER, command, "cmd-fail-0001");

  assert.equal(failed?.status, 503);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM addon_calendar_commands").get()?.["n"], 0, "the claim is given back");
  down = false;
  Reflect.set(env, "EVENT_OBJECT", real);
  assert.equal((await decide(OTHER, command, "cmd-fail-0001")).result, "confirmed");
});

const AFTER_TAKEOVER = "2026-09-18T19:13:00.000Z";

function gateSignup(env: Awaited<ReturnType<typeof fixture>>["env"], real: EventNamespace) {
  const firstEntered = deferred();
  const secondEntered = deferred();
  const firstDone = deferred<Awaited<ReturnType<EventObjectStub["signup"]>>>();
  const secondDone = deferred();
  let attempt = 0;

  const getByName = (id: string): EventObjectStub => ({
    ...real.getByName(id),
    async signup(...args) {
      attempt += 1;

      if (attempt === 1) {
        firstEntered.resolve();

        return firstDone.promise;
      }

      if (attempt === 2) {
        secondEntered.resolve();
        await secondDone.promise;
      }

      return real.getByName(id).signup(...args);
    },
  });

  Reflect.set(env, "EVENT_OBJECT", { getByName });

  return { firstEntered, firstDone, secondEntered, secondDone, attempts: () => attempt };
}

test("a stale worker that fails after takeover does not release the newer claim", async t => {
  const { f, env, act, decide, events } = await fixture({ seed: [dungeon()] });

  t.after(() => f.database.close());
  const command = { op: "signup", event_id: "abcdef0123456789", option: "dps" };
  const real = events.namespace;
  const gate = gateSignup(env, real);
  const stale = act(OTHER, command, "cmd-stale-rel-1", NOW);

  await gate.firstEntered.promise;
  const owner = act(OTHER, command, "cmd-stale-rel-1", AFTER_TAKEOVER);

  await gate.secondEntered.promise;
  gate.firstDone.reject(new Error("stale worker failed"));
  const staleResponse = await stale;

  assert.equal(staleResponse?.status, 503);
  assert.deepEqual(await staleResponse?.json(), { error: "retryable" });
  const pending = f.database.prepare("SELECT outcome, created_at FROM addon_calendar_commands WHERE command_id = 'cmd-stale-rel-1'").get();

  assert.deepEqual(pending === undefined ? null : { ...pending }, { outcome: "pending", created_at: AFTER_TAKEOVER });
  const concurrent = await act(OTHER, command, "cmd-stale-rel-1", AFTER_TAKEOVER);

  assert.equal(concurrent?.status, 503, "the newer claim stays held so a third request cannot start");
  const conflict = await decide(OTHER, { op: "signup", event_id: "abcdef0123456789", option: "healer" }, "cmd-stale-rel-1", AFTER_TAKEOVER);

  assert.deepEqual([conflict.outcome, conflict.reason], ["refused", "key_conflict"]);
  gate.secondDone.resolve();
  const ownerResponse = await owner;

  assert.equal(ownerResponse?.status, 200);
  const ownerBody = Schema.decodeUnknownSync(Schema.Struct({ outcome: Schema.String, reason: Schema.String, result: Schema.String }))(await ownerResponse?.json());

  assert.deepEqual(ownerBody, { outcome: "applied", reason: "", result: "confirmed" });
  const settled = f.database.prepare("SELECT outcome, reason, result FROM addon_calendar_commands WHERE command_id = 'cmd-stale-rel-1'").get();

  assert.deepEqual(settled === undefined ? null : { ...settled }, { outcome: "applied", reason: "", result: "confirmed" });
  Reflect.set(env, "EVENT_OBJECT", real);
  const replay = await decide(OTHER, command, "cmd-stale-rel-1", AFTER_TAKEOVER);

  assert.deepEqual([replay.outcome, replay.result], ["applied", "confirmed"]);
  assert.equal(gate.attempts(), 2, "only the first worker and the takeover owner ran the command");
});

test("a stale worker that finishes after takeover does not settle over the newer claim", async t => {
  const { f, env, act, decide, events } = await fixture({ seed: [dungeon()] });

  t.after(() => f.database.close());
  const command = { op: "signup", event_id: "abcdef0123456789", option: "dps" };
  const real = events.namespace;
  const gate = gateSignup(env, real);
  const stale = act(OTHER, command, "cmd-stale-set-1", NOW);

  await gate.firstEntered.promise;
  const owner = act(OTHER, command, "cmd-stale-set-1", AFTER_TAKEOVER);

  await gate.secondEntered.promise;
  gate.firstDone.resolve({ error: "Signups are closed.", status: 409 });
  const staleResponse = await stale;

  assert.equal(staleResponse?.status, 503, "the stale worker does not guess while the newer claim is pending");
  assert.deepEqual(await staleResponse?.json(), { error: "retryable" });
  const pending = f.database.prepare("SELECT outcome, created_at FROM addon_calendar_commands WHERE command_id = 'cmd-stale-set-1'").get();

  assert.deepEqual(pending === undefined ? null : { ...pending }, { outcome: "pending", created_at: AFTER_TAKEOVER });
  gate.secondDone.resolve();
  const ownerResponse = await owner;

  assert.equal(ownerResponse?.status, 200);
  const ownerBody = Schema.decodeUnknownSync(Schema.Struct({ outcome: Schema.String, result: Schema.String }))(await ownerResponse?.json());

  assert.deepEqual(ownerBody, { outcome: "applied", result: "confirmed" });
  Reflect.set(env, "EVENT_OBJECT", real);
  const replay = await decide(OTHER, command, "cmd-stale-set-1", AFTER_TAKEOVER);

  assert.deepEqual([replay.outcome, replay.result], ["applied", "confirmed"]);
  assert.equal(gate.attempts(), 2);
});

test("a stale worker cannot release or settle a takeover that reuses the same claim timestamp", async t => {
  for (const mode of ["release", "settle"] as const) {
    const { f, env, act, events } = await fixture({ seed: [dungeon()] });

    t.after(() => f.database.close());
    const id = `cmd-aba-${mode}-1`;
    const command = { op: "signup", event_id: "abcdef0123456789", option: "dps" };
    const real = events.namespace;
    const gate = gateSignup(env, real);
    const stale = act(OTHER, command, id, NOW);

    await gate.firstEntered.promise;
    f.database.prepare("UPDATE addon_calendar_commands SET created_at = '2026-09-18T19:00:00.000Z' WHERE command_id = ?").run(id);
    const owner = act(OTHER, command, id, NOW);

    await gate.secondEntered.promise;

    if (mode === "release") gate.firstDone.reject(new Error("stale worker failed"));
    else gate.firstDone.resolve({ error: "Signups are closed.", status: 409 });

    const staleResponse = await stale;

    assert.equal(staleResponse?.status, 503, mode);
    const pending = f.database.prepare("SELECT outcome, created_at FROM addon_calendar_commands WHERE command_id = ?").get(id);

    assert.deepEqual(pending === undefined ? null : { ...pending }, { outcome: "pending", created_at: NOW }, mode);
    gate.secondDone.resolve();
    const ownerResponse = await owner;

    assert.equal(ownerResponse?.status, 200, mode);
    assert.equal(Schema.decodeUnknownSync(Schema.Struct({ result: Schema.String }))(await ownerResponse?.json()).result, "confirmed", mode);
  }
});

test("a stale worker that finishes after the takeover owner already settled returns the stored outcome", async t => {
  const { f, env, act, decide, events } = await fixture({ seed: [dungeon()] });

  t.after(() => f.database.close());
  const command = { op: "signup", event_id: "abcdef0123456789", option: "dps" };
  const real = events.namespace;
  const firstEntered = deferred();
  const firstDone = deferred<Awaited<ReturnType<ReturnType<typeof real.getByName>["signup"]>>>();
  let attempt = 0;

  type SignupArgs = Parameters<ReturnType<typeof real.getByName>["signup"]>;

  const gatedSignup = async (id: string, ...args: SignupArgs) => {
    attempt += 1;

    if (attempt === 1) {
      firstEntered.resolve();

      return firstDone.promise;
    }

    return real.getByName(id).signup(...args);
  };

  Reflect.set(env, "EVENT_OBJECT", { getByName: (id: string) => ({ ...real.getByName(id), signup: (...args: SignupArgs) => gatedSignup(id, ...args) }) });
  const stale = act(OTHER, command, "cmd-after-set-1", NOW);

  await firstEntered.promise;
  const owner = await decide(OTHER, command, "cmd-after-set-1", AFTER_TAKEOVER);

  assert.deepEqual([owner.outcome, owner.result], ["applied", "confirmed"]);
  firstDone.resolve({ error: "Signups are closed.", status: 409 });
  const staleResponse = await stale;

  assert.equal(staleResponse?.status, 200);
  const staleBody = Schema.decodeUnknownSync(Schema.Struct({ outcome: Schema.String, result: Schema.String }))(await staleResponse?.json());

  assert.deepEqual(staleBody, { outcome: "applied", result: "confirmed" });
  const replay = await decide(OTHER, command, "cmd-after-set-1", AFTER_TAKEOVER);

  assert.deepEqual([replay.outcome, replay.result], ["applied", "confirmed"]);
});

test("a stale create worker cannot release a takeover claim and the idempotent event key keeps one event", async t => {
  const { f, env, act, decide, events } = await fixture();

  t.after(() => f.database.close());
  const command = { op: "create", kind: "dungeon", title: "Deadmines", date: "2026-09-25", time: "19:00" };
  const real = events.namespace;
  const firstEntered = deferred();
  const secondEntered = deferred();
  const firstDone = deferred();
  const secondDone = deferred();
  let attempt = 0;

  type CreateArgs = Parameters<ReturnType<typeof real.getByName>["create"]>;

  const gatedCreate = async (id: string, ...args: CreateArgs) => {
    attempt += 1;
    const saved = await real.getByName(id).create(...args);

    if (attempt === 1) {
      firstEntered.resolve();
      await firstDone.promise;
    }

    if (attempt === 2) {
      secondEntered.resolve();
      await secondDone.promise;
    }

    return saved;
  };

  Reflect.set(env, "EVENT_OBJECT", { getByName: (id: string) => ({ ...real.getByName(id), create: (...args: CreateArgs) => gatedCreate(id, ...args) }) });
  const stale = act(OTHER, command, "cmd-stale-crt-1", NOW);

  await firstEntered.promise;
  const owner = act(OTHER, command, "cmd-stale-crt-1", AFTER_TAKEOVER);

  await secondEntered.promise;
  firstDone.reject(new Error("stale reply dropped"));
  const staleResponse = await stale;

  assert.equal(staleResponse?.status, 503);
  secondDone.resolve();
  const ownerResponse = await owner;

  assert.equal(ownerResponse?.status, 200);
  const ownerBody = Schema.decodeUnknownSync(Schema.Struct({ outcome: Schema.String, result: Schema.String, event_id: Schema.String }))(await ownerResponse?.json());

  assert.deepEqual([ownerBody.outcome, ownerBody.result], ["applied", "created"]);
  assert.equal(events.events.size, 1);
  Reflect.set(env, "EVENT_OBJECT", real);
  const replay = await decide(OTHER, command, "cmd-stale-crt-1", AFTER_TAKEOVER);

  assert.deepEqual([replay.outcome, replay.result, replay.event_id], ["applied", "created", ownerBody.event_id]);
  assert.equal(attempt, 2);
});

test("a conflicting body does not take over a stale pending claim", async t => {
  const { f, env, act, decide, events } = await fixture({ seed: [dungeon()] });

  t.after(() => f.database.close());
  const command = { op: "signup", event_id: "abcdef0123456789", option: "dps" };
  const real = events.namespace;
  const entered = deferred();
  const done = deferred();

  type SignupArgs = Parameters<ReturnType<typeof real.getByName>["signup"]>;

  Reflect.set(env, "EVENT_OBJECT", {
    getByName: (id: string) => ({
      ...real.getByName(id),
      signup: async (...args: SignupArgs) => {
        entered.resolve();
        await done.promise;

        return real.getByName(id).signup(...args);
      },
    }),
  });

  const owner = act(OTHER, command, "cmd-stale-kc-01", NOW);

  await entered.promise;
  const conflict = await decide(OTHER, { op: "signup", event_id: "abcdef0123456789", option: "healer" }, "cmd-stale-kc-01", AFTER_TAKEOVER);

  assert.deepEqual([conflict.outcome, conflict.reason], ["refused", "key_conflict"]);
  done.resolve();
  const ownerResponse = await owner;

  assert.equal(ownerResponse?.status, 200);
  assert.equal(Schema.decodeUnknownSync(Schema.Struct({ result: Schema.String }))(await ownerResponse?.json()).result, "confirmed");
});

test("a stale worker whose takeover owner released returns retryable and does not record a stale outcome", async t => {
  const { f, env, act, decide, events } = await fixture({ seed: [dungeon()] });

  t.after(() => f.database.close());
  const command = { op: "signup", event_id: "abcdef0123456789", option: "dps" };
  const real = events.namespace;
  const firstEntered = deferred();
  const firstDone = deferred<Awaited<ReturnType<ReturnType<typeof real.getByName>["signup"]>>>();
  let attempt = 0;

  type SignupArgs = Parameters<ReturnType<typeof real.getByName>["signup"]>;

  const gatedSignup = async (id: string, ...args: SignupArgs) => {
    attempt += 1;

    if (attempt === 1) {
      firstEntered.resolve();

      return firstDone.promise;
    }

    if (attempt === 2) throw new Error("takeover failed transiently");

    return real.getByName(id).signup(...args);
  };

  Reflect.set(env, "EVENT_OBJECT", { getByName: (id: string) => ({ ...real.getByName(id), signup: (...args: SignupArgs) => gatedSignup(id, ...args) }) });
  const stale = act(OTHER, command, "cmd-stale-gap-1", NOW);

  await firstEntered.promise;
  const takeover = await act(OTHER, command, "cmd-stale-gap-1", AFTER_TAKEOVER);

  assert.equal(takeover?.status, 503);
  firstDone.resolve({ error: "Signups are closed.", status: 409 });
  const staleResponse = await stale;

  assert.equal(staleResponse?.status, 503);
  assert.deepEqual(await staleResponse?.json(), { error: "retryable" });
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM addon_calendar_commands WHERE command_id = 'cmd-stale-gap-1'").get()?.["n"], 0);
  Reflect.set(env, "EVENT_OBJECT", real);
  const retried = await decide(OTHER, command, "cmd-stale-gap-1", AFTER_TAKEOVER);

  assert.deepEqual([retried.outcome, retried.result], ["applied", "confirmed"]);
});

test("two away requests for the same dates file one notice", async t => {
  const { f, act, decide } = await fixture();

  t.after(() => f.database.close());
  const away = { op: "away", from: "2026-09-25", to: "2026-09-27", reason: "travel" };
  const [one, two] = await Promise.all([act(OTHER, away, "cmd-away-0001"), act(OTHER, away, "cmd-away-0002")]);

  assert.deepEqual([one?.status, two?.status], [200, 200]);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM absences WHERE member_id = ?").get(OTHER)?.["n"], 1, "the write refuses a second notice with the same dates");
  const results = [await one?.json(), await two?.json()].map(body => Schema.decodeUnknownSync(Schema.Struct({ result: Schema.String }))(body).result).sort();

  assert.deepEqual(results, ["saved", "unchanged"]);
  assert.equal((await decide(OTHER, away, "cmd-away-0003")).result, "unchanged");
});

test("a draft that runs out is a retryable 503 that records nothing, and the same command then succeeds", async t => {
  const { f, env, act, decide } = await fixture();

  t.after(() => f.database.close());
  const real = f.d1;
  let breaks = true;

  const broken = {
    prepare(query: string) {
      if (breaks && query.includes("UPDATE member_command_actions SET payload")) {
        const noop = { bind: () => noop, run: async () => ({ success: true, meta: { changes: 0, last_row_id: 0 } }), first: async () => null, all: async () => ({ results: [] }) };

        return noop;
      }

      return real.prepare(query);
    },
    batch: real.batch?.bind(real),
  };

  Reflect.set(env, "DB", broken);
  const away = { op: "away", from: "2026-09-25", to: "2026-09-27", reason: "travel" };
  const failed = await act(OTHER, away, "cmd-away-9001");

  assert.equal(failed?.status, 503);
  assert.deepEqual(await failed?.json(), { error: "retryable" });
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM addon_calendar_commands").get()?.["n"], 0, "nothing is recorded");
  breaks = false;
  assert.equal((await decide(OTHER, away, "cmd-away-9001")).result, "saved");
});

test("a member who left Discord gets no stored receipt for a command that has an outcome", async t => {
  const { f, act, decide, state } = await fixture({ seed: [dungeon()] });

  t.after(() => f.database.close());
  const command = { op: "signup", event_id: "abcdef0123456789", option: "dps" };

  assert.equal((await decide(OTHER, command, "cmd-left-0001")).outcome, "applied");
  state.gone.add(OTHER);
  const again = await act(OTHER, command, "cmd-left-0001");

  assert.equal(again?.status, 401);
  assert.deepEqual(await again?.json(), { error: "unauthorized" });
});

test("a nickname that is empty or only spaces never makes an empty name in the snapshot", async t => {
  const blank = dungeon("abcdef0123456789", { attendees: [attendee(OTHER, "   ", 1, "tank"), attendee(ORGANIZER, "", 2, "tank", "waiting"), attendee(OFFICER, "\u0007\u0007", 3, "healer")] });
  const { f, call } = await fixture({ seed: [blank] });

  t.after(() => f.database.close());
  const seen = await snapshot(await call(PLAIN, "/api/addon/calendar"));
  const names = seen.events[0]?.options.flatMap(option => [...option.confirmed, ...option.waiting]);

  assert.deepEqual(names, ["Guild member", "Guild member", "Guild member"]);
});

test("a member who cannot view the channel of an event does not see it", async t => {
  const hidden = dungeon("1111111111111111", { channelId: PRIVATE });
  const { f, call } = await fixture({ seed: [dungeon(), hidden] });

  t.after(() => f.database.close());
  assert.deepEqual((await snapshot(await call(OTHER, "/api/addon/calendar"))).events.map(event => event.id), ["abcdef0123456789"]);
  assert.deepEqual((await snapshot(await call(ORGANIZER, "/api/addon/calendar"))).events.map(event => event.id).sort(), ["1111111111111111", "abcdef0123456789"]);
});

test("the routes answer 429 with Retry-After when a member sends too many requests", async t => {
  const { f, call } = await fixture({ seed: [dungeon()] });

  t.after(() => f.database.close());
  let read: Response | null = null;

  for (let count = 0; count < 70 && read?.status !== 429; count += 1) read = await call(PLAIN, "/api/addon/calendar");
  assert.equal(read?.status, 429);
  assert.ok(Number(read?.headers.get("Retry-After")) > 0);
  assert.deepEqual(await read?.json(), { error: "too_many_requests" });
  const write = await call(PLAIN, "/api/addon/calendar/action", { op: "withdraw", command_id: "cmd-429-0001", event_id: "abcdef0123456789" });

  assert.equal(write?.status, 429, "the member limit is shared by both routes");
  assert.ok(Number(write?.headers.get("Retry-After")) > 0);
  const fresh = await call(ORGANIZER, "/api/addon/calendar/action", { op: "withdraw", command_id: "cmd-429-0002", event_id: "abcdef0123456789" });

  assert.equal(fresh?.status, 200, "another member is not limited");
});

test("an officer makes, edits and cancels a guild event", async t => {
  const { f, decide, events } = await fixture();

  t.after(() => f.database.close());
  const made = await decide(OFFICER, { op: "create", kind: "general", title: "Guild meeting", notes: "Talk", date: "2026-09-25", time: "19:00", capacity: 12 });

  assert.deepEqual([made.outcome, made.result, made.message], ["applied", "created", made.message]);
  const id = made.event_id;

  assert.equal(events.events.get(id)?.kind, "general");
  assert.equal(events.events.get(id)?.capacity, 12);
  const edited = await decide(OFFICER, { op: "edit", event_id: id, version: 1, title: "Guild meeting 2", notes: "More talk" });

  assert.deepEqual([edited.outcome, edited.result], ["applied", "edited"]);
  assert.equal(events.events.get(id)?.title, "Guild meeting 2");
  const denied = await decide(OTHER, { op: "edit", event_id: id, version: 2, title: "Hijacked" });

  assert.deepEqual([denied.outcome, denied.reason], ["refused", "not_allowed"]);
  const cancelled = await decide(OFFICER, { op: "cancel", event_id: id, version: 2 });

  assert.deepEqual([cancelled.outcome, cancelled.result], ["applied", "cancelled"]);
  assert.equal(events.events.get(id)?.status, "cancelled");
});

test("an edit with a group limit of null takes the limit away", async t => {
  const { f, decide, events } = await fixture();

  t.after(() => f.database.close());
  const made = await decide(OTHER, { op: "create", kind: "battleground", title: "Warsong Gulch", date: "2026-09-26", time: "20:00", capacity: 20 });

  assert.equal(events.events.get(made.event_id)?.capacity, 20);
  const edited = await decide(OTHER, { op: "edit", event_id: made.event_id, version: 1, capacity: null });

  assert.deepEqual([edited.outcome, edited.result], ["applied", "edited"]);
  assert.equal(events.events.get(made.event_id)?.capacity, null);
});

test("a member who is not the organizer cannot move an event, and an officer can", async t => {
  const { f, decide, events } = await fixture({ seed: [dungeon()] });

  t.after(() => f.database.close());
  const denied = await decide(OTHER, { op: "reschedule", event_id: "abcdef0123456789", version: 3, date: "2026-09-19", time: "20:30" });

  assert.deepEqual([denied.outcome, denied.reason, denied.message], ["refused", "not_allowed", "Only the run organizer or a current officer can change this run."]);
  assert.equal(events.events.get("abcdef0123456789")?.startsAt, START);
  assert.equal((await decide(OFFICER, { op: "reschedule", event_id: "abcdef0123456789", version: 3, date: "2026-09-19", time: "20:30" })).result, "moved");
});

function loseEditReply(real: EventNamespace): EventNamespace {
  return {
    getByName(name) {
      const stub = real.getByName(name);

      return {
        ...stub,
        async edit(...args) {
          await stub.edit(...args);
          throw new Error("Lost the reply after the event store saved the change.");
        },
      };
    },
  };
}

for (const { op, change, later, result } of [
  { op: "reschedule", change: { date: "2026-09-19", time: "20:30" }, later: { time: "21:30" }, result: "moved" },
  { op: "edit", change: { title: "First title" }, later: { title: "Second title" }, result: "edited" },
]) {
  const id = "abcdef0123456789";
  const first = { op, event_id: id, version: 3, ...change };

  test(`an installer retry confirms a saved ${op} after a later change and a restart`, async t => {
    const { f, env, events, act, decide, state } = await fixture({ seed: [dungeon()] });

    t.after(() => events.close());
    t.after(() => f.database.close());
    const key = "cmd-first-edit";
    const real = events.namespace;

    Reflect.set(env, "EVENT_OBJECT", loseEditReply(real));

    assert.equal((await act(ORGANIZER, first, key))?.status, 503);
    Reflect.set(env, "EVENT_OBJECT", real);
    events.restart(id);
    assert.equal((await real.getByName(id).read())?.version, 4);
    Reflect.set(env, "EVENT_OBJECT", {
      getByName: () => ({ read: async () => { throw new Error("Event unavailable"); } }),
    });
    assert.equal((await act(ORGANIZER, first, key))?.status, 503);
    Reflect.set(env, "EVENT_OBJECT", real);
    const otherId = "1122334455667788";

    events.events.set(otherId, dungeon(otherId));
    const reused = await decide(ORGANIZER, { ...first, event_id: otherId }, key);

    assert.equal(reused.reason, "key_conflict");
    assert.equal((await real.getByName(otherId).read())?.version, 3);
    assert.equal((await decide(ORGANIZER, { op: "cancel", event_id: id, version: 4 }, key)).reason, "key_conflict");
    const second = await decide(OFFICER, { ...first, version: 4, ...later }, key);

    assert.equal(second.result, result);
    events.restart(id);
    const latest = await real.getByName(id).read();

    assert.equal(latest?.version, 5);

    if (later.title !== undefined) assert.equal(latest?.title, later.title);
    state.gone.add(ORGANIZER);
    assert.equal((await act(ORGANIZER, first, key))?.status, 401);
    state.gone.delete(ORGANIZER);
    Reflect.set(env, "EVENT_OBJECT", { getByName: () => ({ read: async () => null }) });
    assert.equal((await decide(ORGANIZER, first, key)).reason, "not_found");
    Reflect.set(env, "EVENT_OBJECT", real);
    assert.equal((await decide(ORGANIZER, first)).reason, "stale");
    assert.equal((await decide(ORGANIZER, { ...first, ...later }, key)).reason, "key_conflict");
    const retry = await decide(ORGANIZER, first, key);

    assert.deepEqual([retry.outcome, retry.result], ["applied", result]);
    assert.deepEqual(await decide(ORGANIZER, first, key), retry);
    assert.deepEqual(await real.getByName(id).read(), latest);
    f.database.prepare("DELETE FROM addon_calendar_commands WHERE member_id = ? AND command_id = ?").run(ORGANIZER, key);
    assert.equal((await decide(ORGANIZER, { ...first, ...later }, key)).reason, "key_conflict");
    assert.deepEqual(await decide(ORGANIZER, first, key), retry);
    assert.deepEqual(await real.getByName(id).read(), latest);
  });

  test(`a pending ${op} checks access on the receipt snapshot and waits for an older owner after cancellation`, async t => {
    const { f, env, events, act, decide } = await fixture({ seed: [dungeon()] });

    t.after(() => events.close());
    t.after(() => f.database.close());
    const key = "cmd-access-race";
    const real = events.namespace;
    const stub = real.getByName(id);

    Reflect.set(env, "EVENT_OBJECT", loseEditReply(real));
    assert.equal((await act(ORGANIZER, first, key))?.status, 503);
    const saved = await stub.read();

    assert.ok(saved);

    for (const phase of ["peek", "edit", "hidden channel", "hidden channel at edit"]) {
      const hidden = phase.startsWith("hidden");
      events.events.set(id, dungeon(id, { version: 5 }));

      const raced: EventNamespace = {
        getByName: () => ({
          ...stub,
          async peekEditOperation(eventId, operation) {
            events.events.set(id, hidden
              ? dungeon(id, { channelId: "999999999999999999", version: 6 })
              : raid(id, { creatorId: ORGANIZER, version: 6 }));

            return phase.endsWith("edit") ? null : await stub.peekEditOperation?.(eventId, operation) ?? null;
          },
        }),
      };

      Reflect.set(env, "EVENT_OBJECT", raced);
      const denied = await decide(ORGANIZER, first, key);

      assert.deepEqual([denied.outcome, denied.reason, denied.result], ["refused", hidden ? "not_found" : "not_allowed", ""], phase);
    }

    const { peekEditOperation: _peek, ...legacy } = stub;

    Reflect.set(env, "EVENT_OBJECT", { getByName: () => legacy });
    const late = "2026-09-21T12:00:00.000Z";

    events.events.set(id, { ...saved, version: 7, status: "cancelled" });
    assert.equal((await act(ORGANIZER, first, key))?.status, 503);
    events.events.set(id, { ...saved, version: 8 });
    assert.equal((await act(ORGANIZER, first, key, late))?.status, 503);
    events.events.set(id, { ...saved, version: 9, status: "cancelled" });
    assert.equal((await act(ORGANIZER, first, key, late))?.status, 503);
    Reflect.set(env, "EVENT_OBJECT", real);
    assert.equal((await decide(ORGANIZER, first, key, late)).result, result);
    assert.equal((await stub.read())?.status, "cancelled");
  });

  test(`a settled ${op} receipt requires current event access on every retry`, async t => {
    const { f, env, events, decide } = await fixture({ seed: [dungeon()] });

    t.after(() => events.close());
    t.after(() => f.database.close());
    const retry = () => decide(OFFICER, first, "cmd-settled-edit");
    const saved = await retry();

    assert.equal(saved.result, result);
    const roles = env.DISCORD_RANK_ROLE_IDS;

    Reflect.set(env, "DISCORD_RANK_ROLE_IDS", JSON.stringify({ officer: "500000000000000099" }));
    const denied = await retry();

    assert.deepEqual([denied.outcome, denied.reason, denied.result], ["refused", "not_allowed", ""]);
    Reflect.set(env, "DISCORD_RANK_ROLE_IDS", roles);
    assert.deepEqual(await retry(), saved);
    assert.equal(events.calls.filter(entry => entry.startsWith("edit ")).length, 1);
  });
}

test("an older owner cannot settle a lost move after its requested time but before the later start", async t => {
  const { f, env, events, act, decide } = await fixture({ seed: [dungeon()] });

  t.after(() => events.close());
  t.after(() => f.database.close());
  const id = "abcdef0123456789";
  const first = { op: "reschedule", event_id: id, version: 3, date: "2026-09-19", time: "20:30" };
  const key = "cmd-late-move";
  const real = events.namespace;

  Reflect.set(env, "EVENT_OBJECT", loseEditReply(real));
  assert.equal((await act(ORGANIZER, first, key))?.status, 503);
  Reflect.set(env, "EVENT_OBJECT", real);
  assert.equal((await decide(OFFICER, { ...first, version: 4, time: "21:30" })).result, "moved");
  const { peekEditOperation: _peek, ...legacy } = real.getByName(id);
  const between = "2026-09-20T02:00:00.000Z";

  Reflect.set(env, "EVENT_OBJECT", { getByName: () => legacy });
  assert.equal((await act(ORGANIZER, first, key, between))?.status, 503);
  Reflect.set(env, "EVENT_OBJECT", real);
  assert.equal((await decide(ORGANIZER, first, key, between)).result, "moved");
  assert.equal((await legacy.read())?.startsAt, "2026-09-20T02:30:00.000Z");
});

test("installer reschedule replay covers A/B/A, cancel, past time, conflicts, revoked access, unchanged, and failed commits", async t => {
  const { f, env, events, act, decide, call, state } = await fixture({ seed: [dungeon()] });

  t.after(() => events.close());
  t.after(() => f.database.close());
  const id = "abcdef0123456789";
  const real = events.namespace;
  const first = { op: "reschedule", event_id: id, version: 3, date: "2026-09-19", time: "20:30" };
  const key = "cmd-aba-move-1";

  const sameTarget = await decide(ORGANIZER, { op: "reschedule", event_id: id, version: 3, date: "2026-09-19", time: "20:00" }, "cmd-unchanged-1");

  assert.deepEqual([sameTarget.outcome, sameTarget.result], ["applied", "moved"]);
  assert.equal(events.calls.length, 0);

  const pending = () => f.database.prepare("SELECT outcome FROM addon_calendar_commands WHERE member_id = ? AND command_id = ?").get(ORGANIZER, key)?.["outcome"];
  Reflect.set(env, "EVENT_OBJECT", {
    getByName: (name: string) => ({
      ...real.getByName(name),
      edit: async () => { throw new Error("Failed before committing the move."); },
    }),
  });
  assert.equal((await act(ORGANIZER, first, key))?.status, 503);
  Reflect.set(env, "EVENT_OBJECT", real);
  assert.equal((await real.getByName(id).read())?.version, 3);
  assert.equal(pending(), "pending");
  assert.equal(events.stores.get(id)?.database.prepare("SELECT COUNT(*) AS n FROM event_edit_receipts").get()?.["n"] ?? 0, 0);

  Reflect.set(env, "EVENT_OBJECT", loseEditReply(real));
  assert.equal((await act(ORGANIZER, first, key))?.status, 503);
  Reflect.set(env, "EVENT_OBJECT", real);
  events.restart(id);
  assert.equal((await real.getByName(id).read())?.version, 4);

  const backToA = await decide(OFFICER, { op: "reschedule", event_id: id, version: 4, date: "2026-09-19", time: "20:00" }, key);

  assert.equal(backToA.result, "moved");
  events.restart(id);
  const afterBackToA = await real.getByName(id).read();

  assert.equal(afterBackToA?.version, 5);
  assert.equal(afterBackToA?.startsAt, START);

  state.discordFails = true;
  assert.equal((await act(ORGANIZER, first, key))?.status, 503);
  state.discordFails = false;
  assert.equal(pending(), "pending");

  const editsBeforeConflict = events.calls.filter(entry => entry.startsWith("edit ")).length;

  for (const conflicting of [
    { op: "reschedule", event_id: id, version: 3, date: "2026-09-19", time: "20:00" },
    { op: "reschedule", event_id: id, version: 5, date: "2026-09-19", time: "20:30" },
    { op: "reschedule", event_id: id, version: 3, date: "2026-09-20", time: "20:30" },
  ]) {
    const conflict = await decide(ORGANIZER, conflicting, key);

    assert.deepEqual(conflict, { outcome: "refused", reason: "key_conflict", message: "This command id was used for another command.", event_id: "", result: "" });
    assert.equal(pending(), "pending");
  }

  assert.equal(events.calls.filter(entry => entry.startsWith("edit ")).length, editsBeforeConflict);

  const reorderedResponse = await call(ORGANIZER, "/api/addon/calendar/action", {
    time: "20:30",
    date: "2026-09-19",
    version: 3,
    event_id: id,
    command_id: key,
    op: "reschedule",
  });

  assert.equal(reorderedResponse?.status, 200);
  assert.deepEqual(await reorderedResponse?.json(), { outcome: "applied", reason: "", message: "The new time is saved.", event_id: id, result: "moved" });
  assert.equal(events.calls.filter(entry => entry.startsWith("edit ")).length, editsBeforeConflict);
  assert.deepEqual(await real.getByName(id).read(), afterBackToA);

  const cancelled = await decide(OFFICER, { op: "cancel", event_id: id, version: 5 }, "cmd-cancel-after-aba");

  assert.equal(cancelled.result, "cancelled");
  f.database.prepare("DELETE FROM addon_calendar_commands WHERE member_id = ? AND command_id = ?").run(ORGANIZER, key);
  const lateRetry = await decide(ORGANIZER, first, key, "2026-09-21T12:00:00.000Z");

  assert.deepEqual(lateRetry, { outcome: "applied", reason: "", message: "The new time is saved.", event_id: id, result: "moved" });
  assert.equal((await real.getByName(id).read())?.status, "cancelled");
  assert.equal((await real.getByName(id).read())?.version, 6);

  const otherId = "1122334455667788";
  const otherKey = "cmd-officer-lost-1";

  events.events.set(otherId, dungeon(otherId, { creatorId: ORGANIZER }));
  Reflect.set(env, "EVENT_OBJECT", loseEditReply(real));
  const officerMove = { op: "reschedule", event_id: otherId, version: 3, date: "2026-09-19", time: "21:00" };
  const roles = env.DISCORD_RANK_ROLE_IDS;

  assert.equal((await act(OFFICER, officerMove, otherKey))?.status, 503);
  Reflect.set(env, "EVENT_OBJECT", real);
  Reflect.set(env, "DISCORD_RANK_ROLE_IDS", JSON.stringify({ officer: "500000000000000099" }));
  const demoted = await decide(OFFICER, officerMove, otherKey);

  assert.deepEqual([demoted.outcome, demoted.reason, demoted.event_id, demoted.result], ["refused", "not_allowed", "", ""]);
  const deniedFirst = await decide(OFFICER, officerMove, "cmd-new-denied");

  assert.equal(deniedFirst.reason, "not_allowed");
  Reflect.set(env, "DISCORD_RANK_ROLE_IDS", roles);
  assert.deepEqual(await decide(OFFICER, officerMove, "cmd-new-denied"), deniedFirst);
  assert.equal((await decide(OFFICER, { ...officerMove, time: "21:15" }, otherKey)).reason, "key_conflict");
  Reflect.set(env, "EVENT_OBJECT", { getByName: () => ({ read: async () => null }) });
  assert.equal((await decide(OFFICER, officerMove, otherKey)).reason, "not_found");
  Reflect.set(env, "EVENT_OBJECT", real);
  events.restart(otherId);
  const restored = await decide(OFFICER, officerMove, otherKey);

  assert.deepEqual([restored.outcome, restored.result, restored.event_id], ["applied", "moved", otherId]);
  assert.equal((await real.getByName(otherId).read())?.version, 4);
  assert.equal(events.calls.filter(entry => entry === `edit ${otherId}`).length, 1);

  const failId = "8877665544332211";
  const failKey = "cmd-fail-then-move";

  events.events.set(failId, dungeon(failId));
  Reflect.set(env, "EVENT_OBJECT", {
    getByName: (name: string) => ({
      ...real.getByName(name),
      edit: async () => { throw new Error("Failed before write."); },
    }),
  });
  assert.equal((await act(ORGANIZER, { op: "reschedule", event_id: failId, version: 3, date: "2026-09-19", time: "20:30" }, failKey))?.status, 503);
  Reflect.set(env, "EVENT_OBJECT", real);
  assert.equal((await decide(ORGANIZER, { op: "reschedule", event_id: failId, version: 3, date: "2026-09-19", time: "21:30" }, "cmd-real-move-1")).result, "moved");
  const staleRetry = await decide(ORGANIZER, { op: "reschedule", event_id: failId, version: 3, date: "2026-09-19", time: "20:30" }, failKey);

  assert.deepEqual([staleRetry.outcome, staleRetry.reason], ["refused", "stale"]);
});

test("away_remove with the token of another member removes nothing", async t => {
  const { f, decide, call } = await fixture();

  t.after(() => f.database.close());
  await decide(OTHER, { op: "away", from: "2026-09-25", to: "2026-09-27", reason: "travel" });
  const token = (await snapshot(await call(OTHER, "/api/addon/calendar"))).away[0]?.id ?? "";

  assert.ok(token);
  const stolen = await decide(ORGANIZER, { op: "away_remove", notice_id: token });

  assert.deepEqual([stolen.outcome, stolen.reason], ["refused", "not_found"]);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM absences WHERE member_id = ?").get(OTHER)?.["n"], 1);
  assert.equal((await decide(OTHER, { op: "away_remove", notice_id: token })).result, "removed");
});

test("each option has roster rows with the signup number, the class and the seat, in the order and the cap of the names", async t => {
  const rows = dungeon("abcdef0123456789", {
    attendees: [attendee(OTHER, "Ana", 4, "dps"), attendee(ORGANIZER, "Org|anizer", 2, "dps"), attendee(OFFICER, "Cy", 7, "dps", "waiting"), attendee(PLAIN, "Dee", 9, "tank")],
  });

  const { f, call } = await fixture({ seed: [rows] });

  t.after(() => f.database.close());
  const insert = f.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, 'X', ?, 'spec', ?, 1)");

  insert.run(OTHER, "Ana", "Warrior", "melee");
  insert.run(ORGANIZER, "Orgy", "Mage", "ranged");
  insert.run(OFFICER, "Cyd", "Rogue", "melee");
  const seen = await snapshot(await call(PLAIN, "/api/addon/calendar"));
  const dps = seen.events[0]?.options.find(option => option.id === "dps");
  const tank = seen.events[0]?.options.find(option => option.id === "tank");

  assert.deepEqual(dps?.confirmed, ["Orgy X", "Ana X"], "the names come in order of signup, and they are the characters, not the stored aliases");
  assert.deepEqual(dps?.confirmed_rows, [
    { name: "Orgy X", seq: 2, class: "mage", seat: "ranged", character: "Orgy X" },
    { name: "Ana X", seq: 4, class: "warrior", seat: "melee", character: "Ana X" },
  ]);
  assert.deepEqual(dps?.waiting_rows, [{ name: "Cyd X", seq: 7, class: "rogue", seat: "melee", character: "Cyd X" }]);
  assert.deepEqual(tank?.confirmed_rows, [{ name: "Dee", seq: 9, class: "", seat: "" }], "a member with no character has no class");
});

test("Quartermaster gets the confirmed groups on the next sync and never sees a draft", async t => {
  const event = raid(undefined, { attendees: [attendee(OTHER, "Ana", 1, "dps")] });
  const { f, call } = await fixture({ seed: [event] });

  t.after(() => f.database.close());
  f.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Ana', 'Vale', 'Warrior', 'Arms', 'melee', 1)").run(OTHER);
  await run(f.d1, syncRaidRecord(event, NOW));
  const raidId = Number(f.database.prepare("SELECT id FROM raids WHERE event_id = ?").get(event.id)?.["id"]);
  const read = async () => snapshot(await call(PLAIN, "/api/addon/calendar"));
  const before = await read();
  const lead = { member_id: OFFICER };
  const proposal = { proposalId: "groups", now: NOW, expiresAt: START };

  const saved = await run(f.d1, buildRosterProposal(lead, {
    ...proposal, raidId, localDate: "2026-09-19", seats: [{ character: "Ana Vale", group: 2 }],
  }));

  assert.equal(saved.kind, "created");
  assert.equal((await read()).revision, before.revision);
  assert.equal(await run(f.d1, createProposalAction(lead, { ...proposal, id: "approve", actorId: OFFICER, action: "confirm", payload: "" })), "created");
  assert.equal(await run(f.d1, confirmRosterProposal(lead, { ...proposal, actionId: "approve" })), "updated");
  await run(f.d1, syncRaidRecord(event, NOW));
  const after = await read();

  assert.notEqual(after.revision, before.revision);
  assert.equal(after.events[0]?.options.find(option => option.id === "dps")?.confirmed_rows[0]?.group, 2);
  const approved = await run(f.d1, readConfirmedRoster(raidId));
  assert.ok(approved);

  const status = async (member: string) => (await run(f.d1, syncCard(approved, member, "Test raid"))).description;
  const check = (etag: string) => call(OFFICER, "/api/addon/calendar", undefined, { etag });
  const current = await call(OFFICER, "/api/addon/calendar");
  const tag = current?.headers.get("ETag") ?? assert.fail("no calendar tag");

  assert.match(await status(OFFICER), /No receipt yet/u);
  f.database.prepare("UPDATE signups SET raid_group = 3 WHERE raid_id = ?").run(raidId);
  const changed = await call(OFFICER, "/api/addon/calendar");

  assert.equal((await check(changed?.headers.get("ETag") ?? ""))?.status, 304);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM roster_calendar_receipts").get()?.["n"], 0);
  f.database.prepare("UPDATE signups SET raid_group = 2 WHERE raid_id = ?").run(raidId);
  await check("*");
  await check(`"${before.revision}"`);
  await call(PLAIN, "/api/addon/calendar", undefined, { etag: `"${after.revision}"` });
  assert.match(await status(OFFICER), /No receipt yet/u);
  assert.equal((await check(tag))?.status, 304);
  assert.equal((await check(tag))?.status, 304);
  assert.match(await status(OFFICER), /Your uploader received/u);
  assert.match(await status(OTHER), /No receipt yet/u);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM roster_calendar_receipts").get()?.["n"], 1);
});

test("a saved raid group is carried on the confirmed row, and a row with no group has none", async t => {
  const rows = dungeon("abcdef0123456789", { attendees: [attendee(OTHER, "Ana", 4, "dps"), attendee(ORGANIZER, "Orgy", 2, "dps"), attendee(PLAIN, "Dee", 9, "tank")] });
  const { f, call } = await fixture({ seed: [rows] });

  t.after(() => f.database.close());
  const insert = f.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, 'X', ?, 'spec', ?, 1)");

  insert.run(OTHER, "Ana", "Warrior", "melee");
  insert.run(ORGANIZER, "Orgy", "Mage", "ranged");
  insert.run(PLAIN, "Dee", "Priest", "healer");
  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, status, event_id) VALUES (700, ?, ?, 'Barrow Deeps', 'Barrow Deeps', 10, 'planned', 'abcdef0123456789')").run(START, START);

  for (const id of [OTHER, ORGANIZER, PLAIN]) f.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (700, ?, NULL, 'in', ?)").run(id, UPLOAD);
  assert.deepEqual(await run(f.d1, setSignupGroups(700, [{ memberId: OTHER, group: 3 }, { memberId: PLAIN, group: 8 }])), { outcome: "saved", updated: 2 });
  const seen = await snapshot(await call(PLAIN, "/api/addon/calendar"));
  const option = (id: string) => seen.events[0]?.options.find(entry => entry.id === id);

  assert.deepEqual(option("dps")?.confirmed_rows, [
    { name: "Orgy X", seq: 2, class: "mage", seat: "ranged", character: "Orgy X" },
    { name: "Ana X", seq: 4, class: "warrior", seat: "melee", character: "Ana X", group: 3 },
  ]);
  assert.deepEqual(option("tank")?.confirmed_rows, [{ name: "Dee X", seq: 9, class: "priest", seat: "", character: "Dee X", group: 8 }]);
  assert.ok(!("group" in (option("dps")?.confirmed_rows[0] ?? {})), "the key is left out when no group is saved");
  assert.deepEqual(await run(f.d1, setSignupGroups(700, [{ memberId: OTHER, group: null }])), { outcome: "saved", updated: 1 });
  assert.ok(!("group" in ((await snapshot(await call(PLAIN, "/api/addon/calendar"))).events[0]?.options.find(entry => entry.id === "dps")?.confirmed_rows[1] ?? {})), "a cleared group is left out");
});

test("setSignupGroups allows swapping two full 5-player groups, clear plus fill, and unchanged repeats, and addon receives the saved layout", async t => {
  const extras = Array.from({ length: 11 }, (_, idx) => ({
    id: `9000000000000000${String(idx + 10)}`,
    name: `Player${idx + 1}`,
    seq: idx + 1,
  }));

  const rows = dungeon("abcdef0123456789", {
    attendees: extras.map(player => attendee(player.id, player.name, player.seq, "dps")),
  });

  const { f, call } = await fixture({ seed: [rows] });

  t.after(() => f.database.close());
  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, status, event_id) VALUES (701, ?, ?, 'Barrow Deeps', 'Barrow Deeps', 20, 'planned', 'abcdef0123456789')").run(START, START);

  for (const player of extras) {
    f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, 'raider', '[]', ?)").run(player.id, player.name, UPLOAD);
    f.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, 'Hero', 'Mage', 'Frost', 'ranged', 1)").run(player.id, player.name);
    f.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (701, ?, NULL, 'in', ?)").run(player.id, UPLOAD);
  }

  const group1 = extras.slice(0, 5).map(player => player.id);
  const group2 = extras.slice(5, 10).map(player => player.id);
  const bench = extras[10]?.id ?? assert.fail("missing eleventh player");

  assert.deepEqual(
    await run(f.d1, setSignupGroups(701, [
      ...group1.map(memberId => ({ memberId, group: 1 })),
      ...group2.map(memberId => ({ memberId, group: 2 })),
    ])),
    { outcome: "saved", updated: 10 },
  );

  assert.deepEqual(
    await run(f.d1, setSignupGroups(701, [
      { memberId: group1[0] ?? "", group: 2 },
      { memberId: group2[0] ?? "", group: 1 },
    ])),
    { outcome: "saved", updated: 2 },
  );

  assert.deepEqual(
    await run(f.d1, setSignupGroups(701, [
      { memberId: group2[0] ?? "", group: 1 },
    ])),
    { outcome: "unchanged", updated: 0 },
  );

  assert.deepEqual(
    await run(f.d1, setSignupGroups(701, [
      { memberId: group1[1] ?? "", group: null },
      { memberId: bench, group: 1 },
    ])),
    { outcome: "saved", updated: 2 },
  );

  const seen = await snapshot(await call(PLAIN, "/api/addon/calendar"));
  const confirmed = seen.events[0]?.options.find(entry => entry.id === "dps")?.confirmed_rows ?? [];
  const byName = new Map(confirmed.map(row => [row.name, row.group]));

  assert.equal(byName.get("Player1 Hero"), 2);
  assert.equal(byName.get("Player6 Hero"), 1);
  assert.equal(byName.get("Player2 Hero"), undefined);
  assert.equal(byName.get("Player11 Hero"), 1);
});

test("a saved raid group stays on the row of a member with no character, and a character name is escaped for the game", async t => {
  const rows = dungeon("abcdef0123456789", { attendees: [attendee(OTHER, "Ana", 4, "dps"), attendee(PLAIN, "Dee", 9, "tank")] });
  const { f, call } = await fixture({ seed: [rows] });

  t.after(() => f.database.close());
  f.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Ana|r', 'X', 'Warrior', 'spec', 'melee', 1)").run(OTHER);
  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, status, event_id) VALUES (700, ?, ?, 'Barrow Deeps', 'Barrow Deeps', 10, 'planned', 'abcdef0123456789')").run(START, START);

  for (const id of [OTHER, PLAIN]) f.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (700, ?, NULL, 'in', ?)").run(id, UPLOAD);
  assert.deepEqual(await run(f.d1, setSignupGroups(700, [{ memberId: PLAIN, group: 5 }])), { outcome: "saved", updated: 1 });
  const seen = await snapshot(await call(PLAIN, "/api/addon/calendar"));
  const option = (id: string) => seen.events[0]?.options.find(entry => entry.id === id);

  assert.deepEqual(option("tank")?.confirmed_rows, [{ name: "Dee", seq: 9, class: "", seat: "", group: 5 }], "no character: no character key, the group stays");
  assert.deepEqual(option("dps")?.confirmed_rows, [{ name: "Ana||r X", seq: 4, class: "warrior", seat: "melee", character: "Ana||r X" }]);
});

test("each event has its start on the clock of its own time zone", async t => {
  const { f, call } = await fixture({ seed: [dungeon("abcdef0123456789", { timeZone: "America/New_York" }), dungeon("1111111111111111", { timeZone: "Mars/Olympus" })] });

  t.after(() => f.database.close());
  const seen = (await snapshot(await call(OTHER, "/api/addon/calendar"))).events;
  const clocks = Object.fromEntries(seen.map(event => [event.id, [event["day"], event["local_date"], event["local_time"]]]));

  assert.deepEqual(clocks["abcdef0123456789"], ["2026-09-19", "2026-09-19", "21:00"], "01:00 UTC is 21:00 in New York and 20:00 in Central time");
  assert.deepEqual(clocks["1111111111111111"], ["2026-09-19", "2026-09-19", "20:00"], "a zone that does not work falls back to the guild zone");
});

test("the snapshot says which guild days it covers, and a month that was not cut is complete", async t => {
  const early = dungeon("2222222222222222", { startsAt: "2026-09-05T23:00:00.000Z", endsAt: "2026-09-06T01:00:00.000Z" });
  const august = dungeon("3333333333333333", { startsAt: "2026-08-20T23:00:00.000Z", endsAt: "2026-08-21T01:00:00.000Z" });
  const far = dungeon("4444444444444444", { startsAt: "2026-11-25T23:00:00.000Z", endsAt: "2026-11-26T01:00:00.000Z" });
  const near = dungeon("5555555555555555", { startsAt: "2026-11-15T23:00:00.000Z", endsAt: "2026-11-16T01:00:00.000Z" });
  const { f, call } = await fixture({ seed: [dungeon(), early, august, far, near] });

  t.after(() => f.database.close());
  const seen = await snapshot(await call(OTHER, "/api/addon/calendar"));

  assert.deepEqual(seen.events.map(event => event.id), ["2222222222222222", "abcdef0123456789", "5555555555555555"], "an event earlier this month stays, and one beyond 62 days or before the month goes");
  assert.deepEqual([seen["covers_from"], seen["covers_to"], seen["more"]], ["2026-09-01", "2026-11-19", false]);
});

test("the snapshot holds 80 events at most, says that it was cut, and covers only the days that it holds in full", async t => {
  const many = Array.from({ length: 85 }, (_, index) => dungeon(hex(index + 1), { startsAt: new Date(Date.parse(START) + index * 12 * 3_600_000).toISOString(), endsAt: new Date(Date.parse(START) + index * 12 * 3_600_000 + 3_600_000).toISOString() }));
  const { f, call } = await fixture({ seed: many });

  t.after(() => f.database.close());
  const seen = await snapshot(await call(OTHER, "/api/addon/calendar"));
  const last = seen.events.at(-1);

  assert.equal(seen.events.length, 80);
  assert.deepEqual(seen.events.map(event => event.starts_at), seen.events.map(event => event.starts_at).toSorted((a, b) => a - b));
  assert.equal(seen["more"], true);
  const lastDay = Temporal.Instant.fromEpochMilliseconds((last?.starts_at ?? 0) * 1_000).toZonedDateTimeISO("America/Chicago").toPlainDate().subtract({ days: 1 }).toString();

  assert.equal(seen["covers_to"], lastDay, "the last day of the cut is partly cut, so it is not covered");
});

test("the names of one snapshot stop at the budget, and the counts still tell the true sizes", async t => {
  const busy = Array.from({ length: 30 }, (_, index) => dungeon(hex(index + 1), {
    startsAt: new Date(Date.parse(START) + index * 3_600_000).toISOString(), endsAt: new Date(Date.parse(START) + index * 3_600_000 + 1_800_000).toISOString(),
    attendees: Array.from({ length: 60 }, (_, at) => attendee(`${index}${String(at).padStart(3, "0")}`.padStart(18, "5"), `Name ${index} ${at}`, at + 1)),
  }));

  const { f, call } = await fixture({ seed: busy });

  t.after(() => f.database.close());
  const seen = await snapshot(await call(OTHER, "/api/addon/calendar"));
  const options = seen.events.flatMap(event => event.options);
  const listed = options.reduce((sum, option) => sum + option.confirmed.length + option.waiting.length, 0);
  const counted = options.reduce((sum, option) => sum + option.confirmed_count + option.waiting_count, 0);

  assert.equal(listed, 1_500);
  assert.equal(counted, 30 * 60);
  assert.ok(options.every(option => option.confirmed.length === option.confirmed_rows.length && option.confirmed.length <= 50));
});

test("the events page still reads 20 events and hands out a cursor for the next page", async t => {
  const many = Array.from({ length: 25 }, (_, index) => dungeon(hex(index + 1), { startsAt: new Date(Date.parse(START) + index * 3_600_000).toISOString(), endsAt: new Date(Date.parse(START) + index * 3_600_000 + 1_800_000).toISOString() }));
  const { f, env, events, discord } = await fixture({ seed: many });

  t.after(() => f.database.close());
  const actor = await run(env, loadEventActor(env, withDiscordGlobalLimit(discord, createDiscordGlobalLimit()), OTHER));

  assert.ok(!(actor instanceof Response));
  const member: EventActor = actor;
  const first = await run(env, readEventPage(env, withDiscordGlobalLimit(discord, createDiscordGlobalLimit()), member, events.namespace, { period: "upcoming", at: NOW, after: null }));

  assert.deepEqual(first.events.map(event => event.id), many.slice(0, 20).map(event => event.id));
  assert.ok(first.nextCursor !== null);
  const next = await parseEventPage(new URL(`https://tigerteam.gg/x?cursor=${first.nextCursor}`), NOW, env, member);

  assert.ok(next !== null);
  const second = await run(env, readEventPage(env, withDiscordGlobalLimit(discord, createDiscordGlobalLimit()), member, events.namespace, next));

  assert.deepEqual(second.events.map(event => event.id), many.slice(20).map(event => event.id));
  assert.equal(second.nextCursor, null);
});

test("text for the game has no character that the game font shows as a box: styled letters become plain, emoji and symbols go", () => {
  assert.equal(calendarText("𝔞𝔩𝔡𝔢𝔯 𝔰𝔱𝔬𝔫𝔢", 32), "alder stone");
  assert.equal(calendarText("𝐁𝐨𝐥𝐝 Ｆｕｌｌ", 32), "Bold Full");
  assert.equal(calendarText("Tank 🛡️ night 🐯", 60), "Tank night");
  assert.equal(calendarText("Bramwell Möss, We’ll run LBRS – UBRS", 60), "Bramwell Möss, We’ll run LBRS – UBRS");
  assert.equal(calendarText("👍🏽‍", 32), "", "a name of only emoji is empty, and the roster then shows Guild member");
  assert.equal(calendarText("a|b", 32), "a||b");
});

test("a delayed signup replay after takeover and withdrawal keeps the member withdrawn across equal timestamps and restart", async t => {
  for (const sameTimestamp of [false, true]) {
    const { f, env, act, decide, events } = await fixture({ seed: [dungeon()] });

    t.after(() => {
      events.close();
      f.database.close();
    });

    const id = "abcdef0123456789";
    const command = { op: "signup", event_id: id, option: "dps" };
    const real = events.namespace;
    const entered = deferred();
    const resume = deferred();
    let calls = 0;

    type SignupArgs = Parameters<EventObjectStub["signup"]>;

    Reflect.set(env, "EVENT_OBJECT", {
      getByName: (key: string) => ({
        ...real.getByName(key),
        signup: async (...args: SignupArgs) => {
          if (++calls === 1) {
            entered.resolve();
            await resume.promise;
          }

          return real.getByName(key).signup(...args);
        },
      }),
    });

    const withdrawAt = sameTimestamp ? AFTER_TAKEOVER : "2026-09-18T19:14:00.000Z";
    const first = act(OTHER, command, "cmd-replay-0001", NOW);

    await entered.promise;
    const owner = await decide(OTHER, command, "cmd-replay-0001", AFTER_TAKEOVER);

    assert.equal(owner.result, "confirmed");
    const withdrawal = await decide(OTHER, { op: "withdraw", event_id: id }, "cmd-replay-0002", withdrawAt);

    assert.equal(withdrawal.result, "withdrawn");
    const versionAfterWithdraw = (await real.getByName(id).read())?.version;

    events.restart(id);
    resume.resolve();
    const stale = await first;

    assert.equal(stale?.status, 200);
    assert.deepEqual(await stale?.json(), owner);
    const saved = await real.getByName(id).read();

    assert.equal(saved?.attendees.some(person => person.memberId === OTHER), false, `sameTimestamp=${sameTimestamp}`);
    assert.equal(saved?.version, versionAfterWithdraw, "replay must not advance the event version");
  }
});

test("when the D1 command row is missing after restart, the event owner replays the original outcome and rejects conflicting content without poisoning D1", async t => {
  const { f, decide, events } = await fixture({ seed: [dungeon()] });

  t.after(() => {
    events.close();
    f.database.close();
  });

  const id = "abcdef0123456789";
  const signup = { op: "signup", event_id: id, option: "dps" };
  const first = await decide(OTHER, signup, "cmd-pruned-0001", NOW);

  assert.equal(first.result, "confirmed");
  await decide(OTHER, { op: "withdraw", event_id: id }, "cmd-pruned-0002", NOW);
  f.database.prepare("DELETE FROM addon_calendar_commands WHERE command_id = 'cmd-pruned-0001'").run();
  events.restart(id);

  const conflict = await decide(OTHER, { op: "signup", event_id: id, option: "healer" }, "cmd-pruned-0001", NOW);

  assert.deepEqual(conflict, { outcome: "refused", reason: "key_conflict", message: "This command id was used for another command.", event_id: "", result: "" });
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM addon_calendar_commands WHERE command_id = 'cmd-pruned-0001'").get()?.["n"], 0, "conflict must not settle a conflicting digest in D1");
  assert.equal(events.events.get(id)?.attendees.length, 0);

  const recovered = await decide(OTHER, signup, "cmd-pruned-0001", AFTER_TAKEOVER);

  assert.deepEqual(recovered, first, "original outcome is preserved even after withdrawal");
  assert.equal(events.events.get(id)?.attendees.length, 0, "recovered replay must not restore the withdrawn seat");
  assert.equal(f.database.prepare("SELECT outcome, result FROM addon_calendar_commands WHERE command_id = 'cmd-pruned-0001'").get()?.["result"], "confirmed");
});

test("after a crash and option label rename, retrying replays the original receipt, conflicts on digest mismatch, isolates members, and enforces access checks first", async t => {
  const id = "abcdef0123456780";

  const initial = {
    ...decodeEventInput({
      kind: "general",
      title: "Guild Event",
      startsAt: START,
      endsAt: END,
      timeZone: "America/Chicago",
      channelId: EVENTS,
      status: "published",
      capacity: 10,
      options: [
        { id: "opt1", label: "Melee DPS", capacity: 2 },
        { id: "opt2", label: "Healer", capacity: 2 },
      ],
      reminderMinutes: [],
    }),
    id,
    creatorId: OFFICER,
    createdAt: NOW,
    updatedAt: NOW,
    version: 1,
    attendees: [],
  };

  const { f, decide, act, events, state } = await fixture({ seed: [initial] });

  t.after(() => {
    events.close();
    f.database.close();
  });

  const command = { op: "signup", event_id: id, option: "Melee DPS" };
  const first = await decide(OTHER, command, "cmd-rename-0001", NOW);

  assert.deepEqual(first, {
    outcome: "applied",
    reason: "",
    message: "You are in the group as Melee DPS.",
    event_id: id,
    result: "confirmed",
  });

  f.database.prepare("DELETE FROM addon_calendar_commands WHERE command_id = 'cmd-rename-0001'").run();
  const saved = events.events.get(id) ?? assert.fail("missing event");

  events.events.set(id, {
    ...saved,
    version: saved.version + 1,
    options: saved.options.map(option => (option.id === "opt1" ? { ...option, label: "Frontline" } : option)),
  });
  events.restart(id);

  const conflict = await decide(OTHER, { op: "signup", event_id: id, option: "Bogus" }, "cmd-rename-0001", NOW);

  assert.deepEqual(conflict, {
    outcome: "refused",
    reason: "key_conflict",
    message: "This command id was used for another command.",
    event_id: "",
    result: "",
  });

  const otherMember = await decide(ORGANIZER, command, "cmd-rename-0001", NOW);

  assert.equal(otherMember.outcome, "refused");
  assert.equal(otherMember.reason, "invalid");

  state.gone.add(OTHER);
  assert.equal((await act(OTHER, { ...command }, "cmd-rename-0001", NOW))?.status, 401);
  state.gone.delete(OTHER);

  const recovered = await decide(OTHER, command, "cmd-rename-0001", AFTER_TAKEOVER);

  assert.deepEqual(recovered, first, "renamed option label retry must return the original confirmed reply");

  const privateEvent = events.events.get(id) ?? assert.fail("missing event");

  f.database.prepare("DELETE FROM addon_calendar_commands WHERE command_id = 'cmd-rename-0001'").run();
  events.events.set(id, { ...privateEvent, channelId: PRIVATE });
  const hidden = await decide(OTHER, command, "cmd-rename-0001", AFTER_TAKEOVER);

  assert.equal(hidden.outcome, "refused");
  assert.equal(hidden.reason, "not_found");
  f.database.prepare("DELETE FROM addon_calendar_commands WHERE command_id = 'cmd-rename-0001'").run();
  events.events.set(id, { ...privateEvent, channelId: EVENTS });

  const digest = await sha256Hex(JSON.stringify({ op: "signup", command_id: "cmd-rename-0001", event_id: id, option: "Melee DPS" }));

  f.database.prepare("INSERT INTO addon_calendar_commands (member_id, command_id, op, digest, outcome, reason, message, event_id, result, created_at) VALUES (?, 'cmd-rename-0001', 'signup', ?, 'pending', 'claim:old', '', '', '', ?)").run(OTHER, digest, NOW);
  const takenOver = await decide(OTHER, command, "cmd-rename-0001", AFTER_TAKEOVER);

  assert.deepEqual(takenOver, first, "stale pending takeover with renamed option label must replay the original reply");

  const ownerDb = events.stores.get(id)?.database ?? assert.fail("missing owner db");
  const receiptsBeforeInvalid = ownerDb.prepare("SELECT COUNT(*) AS n FROM event_signup_receipts").get()?.["n"];
  const seqBeforeInvalid = ownerDb.prepare("SELECT last_seq FROM event_signup_sequence WHERE id = 1").get()?.["last_seq"];
  const brandNew = await decide(OTHER, command, "cmd-rename-0002", AFTER_TAKEOVER);

  assert.equal(brandNew.outcome, "refused");
  assert.equal(brandNew.reason, "invalid");
  assert.equal(ownerDb.prepare("SELECT COUNT(*) AS n FROM event_signup_receipts").get()?.["n"], receiptsBeforeInvalid, "brand-new invalid option must not write an owner receipt");
  assert.equal(ownerDb.prepare("SELECT last_seq FROM event_signup_sequence WHERE id = 1").get()?.["last_seq"], seqBeforeInvalid, "brand-new invalid option must not advance owner sequence");
});

test("after a crash and restart, retrying a D1-only raid withdrawal returns the original withdrawn reply without duplicate evidence, and a pending D1 failure stays retryable", async t => {
  const id = "fedcba9876543219";
  const seeded = raid(id, { optional: true });
  const { f, act, decide, events, failNextWithdrawWrite } = await fixture({ seed: [seeded] });

  t.after(() => {
    events.close();
    f.database.close();
  });

  f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (902, ?, 'D1', 'Only', 'warrior', 'arms', 'tank', 1)").run(OTHER);
  await run(f.d1, syncRaidRecord(seeded, NOW));
  f.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) SELECT id, ?, 902, 'in', ? FROM raids WHERE event_id = ?").run(OTHER, NOW, id);

  failNextWithdrawWrite();
  const pending = await act(OTHER, { op: "withdraw", event_id: id }, "cmd-d1out-0001", NOW);

  assert.equal(pending?.status, 503, "D1-only withdrawal with pending projection must stay retryable");
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM addon_calendar_commands WHERE command_id = 'cmd-d1out-0001'").get()?.["n"], 0, "pending failure must not settle unchanged in D1");
  events.restart(id);

  const first = await decide(OTHER, { op: "withdraw", event_id: id }, "cmd-d1out-0001", AFTER_TAKEOVER);

  assert.deepEqual(first, {
    outcome: "applied",
    reason: "",
    message: "You are off this event.",
    event_id: id,
    result: "withdrawn",
  });
  assert.equal(f.database.prepare("SELECT source FROM raid_withdrawals WHERE member_id = ?").get(OTHER)?.["source"], "addon");
  const ownerDb = events.stores.get(id)?.database ?? assert.fail("missing owner db");
  const receiptDigest = ownerDb.prepare("SELECT digest FROM event_signup_receipts WHERE member_id = ? AND operation_id = ?").get(OTHER, "addon:cmd-d1out-0001")?.["digest"];
  const expectedDigest = await sha256Hex(JSON.stringify({ op: "withdraw", command_id: "cmd-d1out-0001", event_id: id }));

  assert.equal(receiptDigest, expectedDigest, "D1-only withdrawal keeps the exact addon JSON command digest");

  f.database.prepare("DELETE FROM addon_calendar_commands WHERE command_id = 'cmd-d1out-0001'").run();
  f.database.prepare("DELETE FROM raid_withdrawals WHERE member_id = ?").run(OTHER);
  events.restart(id);

  const recovered = await decide(OTHER, { op: "withdraw", event_id: id }, "cmd-d1out-0001", AFTER_TAKEOVER);

  assert.deepEqual(recovered, first, "replayed D1-only withdrawal must keep original withdrawn reply");
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM raid_withdrawals WHERE member_id = ?").get(OTHER)?.["n"], 0);

  const noop = await decide(ORGANIZER, { op: "withdraw", event_id: id }, "cmd-d1noop-0001", NOW);

  assert.equal(noop.result, "unchanged");
  f.database.prepare("DELETE FROM addon_calendar_commands WHERE command_id = 'cmd-d1noop-0001'").run();
  events.restart(id);
  assert.deepEqual(await decide(ORGANIZER, { op: "withdraw", event_id: id }, "cmd-d1noop-0001", AFTER_TAKEOVER), noop);
});

test("installer signup and withdrawal keep exact addon command ids and sha256 JSON digests without a second write", async t => {
  const dungeonId = "abcdef0123456789";
  const raidId = "fedcba9876543210";

  const fullUnofficial = raid(raidId, {
    unofficial: true,
    channelId: LFG,
    creatorId: ORGANIZER,
    attendees: Array.from({ length: 10 }, (_, index) => attendee(`5000000000000000${String(index).padStart(2, "0")}`, `Member ${index}`, index + 1, "dps")),
  });

  const { f, decide, events } = await fixture({ seed: [dungeon(dungeonId), fullUnofficial] });

  t.after(() => {
    events.close();
    f.database.close();
  });

  const joined = await decide(OTHER, { op: "signup", event_id: dungeonId, option: "  dps\n" }, "cmd-compat-0001", NOW);

  assert.deepEqual(joined, { outcome: "applied", reason: "", message: "You are in the group as DPS.", event_id: dungeonId, result: "confirmed" });

  const unchanged = await decide(OTHER, { op: "signup", event_id: dungeonId, option: "dps" }, "cmd-compat-0002", NOW);

  assert.deepEqual(unchanged, { outcome: "applied", reason: "", message: "You are signed up already as DPS.", event_id: dungeonId, result: "unchanged" });

  const withdrew = await decide(OTHER, { op: "withdraw", event_id: dungeonId }, "cmd-compat-0003", NOW);

  assert.deepEqual(withdrew, { outcome: "applied", reason: "", message: "You are off this event.", event_id: dungeonId, result: "withdrawn" });

  const dungeonDb = events.stores.get(dungeonId)?.database ?? assert.fail("missing dungeon owner db");
  const expectedSignupDigest = await sha256Hex(JSON.stringify({ op: "signup", command_id: "cmd-compat-0001", event_id: dungeonId, option: "dps" }));
  const expectedWithdrawDigest = await sha256Hex(JSON.stringify({ op: "withdraw", command_id: "cmd-compat-0003", event_id: dungeonId }));
  const v1Signup = await eventSignupOperation(OTHER, "addon", { operationId: "cmd-compat-0001", eventId: dungeonId, choice: { kind: "signup", option: "dps" } });
  const v1Withdraw = await eventSignupOperation(OTHER, "addon", { operationId: "cmd-compat-0003", eventId: dungeonId, choice: { kind: "withdraw" } });

  assert.notEqual(expectedSignupDigest, v1Signup.digest);
  assert.notEqual(expectedWithdrawDigest, v1Withdraw.digest);
  assert.equal(dungeonDb.prepare("SELECT digest FROM event_signup_receipts WHERE member_id = ? AND operation_id = ?").get(OTHER, "addon:cmd-compat-0001")?.["digest"], expectedSignupDigest);
  assert.equal(dungeonDb.prepare("SELECT digest FROM event_signup_receipts WHERE member_id = ? AND operation_id = ?").get(OTHER, "addon:cmd-compat-0003")?.["digest"], expectedWithdrawDigest);
  assert.equal(f.database.prepare("SELECT digest FROM addon_calendar_commands WHERE member_id = ? AND command_id = ?").get(OTHER, "cmd-compat-0001")?.["digest"], expectedSignupDigest);

  const dungeonReceipts = dungeonDb.prepare("SELECT COUNT(*) AS n FROM event_signup_receipts").get()?.["n"];
  const dungeonSeq = dungeonDb.prepare("SELECT last_seq FROM event_signup_sequence WHERE id = 1").get()?.["last_seq"];
  f.database.prepare("DELETE FROM addon_calendar_commands WHERE command_id = 'cmd-compat-0002'").run();
  events.restart(dungeonId);
  assert.deepEqual(await decide(OTHER, { op: "signup", event_id: dungeonId, option: "dps" }, "cmd-compat-0002", AFTER_TAKEOVER), unchanged);
  assert.equal(events.events.get(dungeonId)?.attendees.length, 0);
  assert.equal(dungeonDb.prepare("SELECT COUNT(*) AS n FROM event_signup_receipts").get()?.["n"], dungeonReceipts);
  assert.equal(dungeonDb.prepare("SELECT last_seq FROM event_signup_sequence WHERE id = 1").get()?.["last_seq"], dungeonSeq);

  const legacyDigest = await sha256Hex(JSON.stringify({ op: "signup", command_id: "cmd-legacy-wait", event_id: raidId, option: "dps" }));
  const legacySeed = await events.namespace.getByName(raidId).signup(OTHER, "Name 02", "dps", NOW, [], undefined, { operation: { id: "addon:cmd-legacy-wait", digest: legacyDigest } });

  assert.ok("event" in legacySeed);
  const legacyWithdrawDigest = await sha256Hex(JSON.stringify({ op: "withdraw", command_id: "cmd-legacy-out1", event_id: raidId }));

  await events.namespace.getByName(raidId).signup(OTHER, "Name 02", null, NOW, [], undefined, { operation: { id: "addon:cmd-legacy-out1", digest: legacyWithdrawDigest }, source: "addon" });
  const currentRaid = events.events.get(raidId) ?? assert.fail("missing raid");

  events.events.set(raidId, { ...currentRaid, unofficial: false, channelId: RAID, version: currentRaid.version + 1 });
  events.restart(raidId);

  const raidDb = events.stores.get(raidId)?.database ?? assert.fail("missing raid owner db");
  const receiptsBefore = raidDb.prepare("SELECT COUNT(*) AS n FROM event_signup_receipts").get()?.["n"];
  const seqBefore = raidDb.prepare("SELECT last_seq FROM event_signup_sequence WHERE id = 1").get()?.["last_seq"];
  const versionBefore = (await events.namespace.getByName(raidId).read())?.version;

  f.database.prepare("INSERT INTO addon_calendar_commands (member_id, command_id, op, digest, outcome, reason, message, event_id, result, created_at) VALUES (?, 'cmd-legacy-wait', 'signup', ?, 'pending', 'claim:old', '', '', '', ?)")
    .run(OTHER, legacyDigest, NOW);

  const replayedWait = await decide(OTHER, { op: "signup", event_id: raidId, option: "dps" }, "cmd-legacy-wait", AFTER_TAKEOVER);

  assert.deepEqual(replayedWait, {
    outcome: "applied",
    reason: "",
    message: "The group is full. You are on the waiting list as DPS.",
    event_id: raidId,
    result: "waiting",
  });
  assert.equal(raidDb.prepare("SELECT COUNT(*) AS n FROM event_signup_receipts").get()?.["n"], receiptsBefore);
  assert.equal(raidDb.prepare("SELECT last_seq FROM event_signup_sequence WHERE id = 1").get()?.["last_seq"], seqBefore);
  assert.equal((await events.namespace.getByName(raidId).read())?.version, versionBefore);
  assert.equal((await events.namespace.getByName(raidId).read())?.attendees.some(person => person.memberId === OTHER), false);

  f.database.prepare("DELETE FROM addon_calendar_commands WHERE command_id = 'cmd-legacy-wait'").run();
  const conflict = await decide(OTHER, { op: "withdraw", event_id: raidId }, "cmd-legacy-wait", AFTER_TAKEOVER);

  assert.deepEqual(conflict, { outcome: "refused", reason: "key_conflict", message: "This command id was used for another command.", event_id: "", result: "" });
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM addon_calendar_commands WHERE command_id = 'cmd-legacy-wait'").get()?.["n"], 0);
  assert.equal(raidDb.prepare("SELECT COUNT(*) AS n FROM event_signup_receipts").get()?.["n"], receiptsBefore);
});

test("renamed option replays an original refusal receipt and releases the claim when replay lookup fails", async t => {
  const id = "abcdef0123456781";

  const initial = {
    ...decodeEventInput({
      kind: "general",
      title: "Closed Event",
      startsAt: START,
      endsAt: END,
      signupClosesAt: "2026-09-18T19:00:00.000Z",
      timeZone: "America/Chicago",
      channelId: EVENTS,
      status: "published",
      capacity: 10,
      options: [{ id: "opt1", label: "Melee DPS", capacity: 2 }],
      reminderMinutes: [],
    }),
    id,
    creatorId: OFFICER,
    createdAt: NOW,
    updatedAt: NOW,
    version: 1,
    attendees: [],
  };

  const { f, env, act, decide, events } = await fixture({ seed: [initial] });

  t.after(() => {
    events.close();
    f.database.close();
  });

  const command = { op: "signup", event_id: id, option: "Melee DPS" };
  const initialRefusal = await decide(OTHER, command, "cmd-renref-0001", NOW);

  assert.deepEqual(initialRefusal, { outcome: "refused", reason: "conflict", message: "Signups are closed.", event_id: id, result: "" });

  const saved = events.events.get(id) ?? assert.fail("missing event");

  events.events.set(id, {
    ...saved,
    version: saved.version + 1,
    signupClosesAt: null,
    options: [{ ...saved.options[0] ?? assert.fail("missing option"), label: "Frontline" }],
  });
  events.restart(id);

  const ownerDb = events.stores.get(id)?.database ?? assert.fail("missing owner db");
  const receiptsBefore = ownerDb.prepare("SELECT COUNT(*) AS n FROM event_signup_receipts").get()?.["n"];
  const seqBefore = ownerDb.prepare("SELECT last_seq FROM event_signup_sequence WHERE id = 1").get()?.["last_seq"];
  f.database.prepare("DELETE FROM addon_calendar_commands WHERE command_id = 'cmd-renref-0001'").run();

  const real = events.namespace;
  const expectedRefusalDigest = await sha256Hex(JSON.stringify({ op: "signup", command_id: "cmd-renref-0001", event_id: id, option: "Melee DPS" }));
  let observedReplay: { readonly optionId: string | null; readonly options: Parameters<EventObjectStub["signup"]>[6] } | undefined;
  let failReplay = true;

  Reflect.set(env, "EVENT_OBJECT", {
    getByName: (key: string) => ({
      ...real.getByName(key),
      signup: async (...args: Parameters<EventObjectStub["signup"]>) => {
        observedReplay = { optionId: args[2], options: args[6] };

        if (failReplay) {
          failReplay = false;
          throw new Error("replay read unavailable");
        }

        return real.getByName(key).signup(...args);
      },
    }),
  });

  const unavailable = await act(OTHER, command, "cmd-renref-0001", AFTER_TAKEOVER);

  assert.equal(unavailable?.status, 503);
  assert.deepEqual(await unavailable?.json(), { error: "retryable" });
  assert.deepEqual(observedReplay, { optionId: "", options: { operation: { id: "addon:cmd-renref-0001", digest: expectedRefusalDigest }, replayOnly: true } });
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM addon_calendar_commands WHERE command_id = 'cmd-renref-0001'").get()?.["n"], 0);

  Reflect.set(env, "EVENT_OBJECT", real);
  const replayed = await decide(OTHER, command, "cmd-renref-0001", AFTER_TAKEOVER);

  assert.deepEqual(replayed, initialRefusal);
  assert.equal(ownerDb.prepare("SELECT COUNT(*) AS n FROM event_signup_receipts").get()?.["n"], receiptsBefore);
  assert.equal(ownerDb.prepare("SELECT last_seq FROM event_signup_sequence WHERE id = 1").get()?.["last_seq"], seqBefore);
  assert.equal((await real.getByName(id).read())?.attendees.length, 0);
});

test("legacy installer labels recover saved decisions from either receipt store without a new signup", async t => {
  const id = "abcdef0123456782";
  const { f, events, decide, act } = await fixture({ seed: [dungeon(id)] });

  t.after(() => {
    events.close();
    f.database.close();
  });

  const stub = events.namespace.getByName(id);

  for (const [option, role, key] of [["Old\tDPS", "dps", "legacy-tab"], ["Old\nTank", "removed", "legacy-line"]] as const) {
    const digest = await sha256Hex(JSON.stringify({ op: "signup", command_id: key, event_id: id, option }));
    const operation = { id: `addon:${key}`, digest };
    const prior = await stub.signup(OTHER, "Member", role, NOW, [], undefined, { operation });

    assert.equal("event" in prior, role === "dps");
    await stub.signup(OTHER, "Member", null, NOW);
    events.restart(id);
    const command = { op: "signup", event_id: id, option } as const;
    const recovered = await decide(OTHER, command, key, AFTER_TAKEOVER);

    if ("event" in prior) assert.equal(recovered.result, "confirmed");
    else assert.equal(recovered.message, prior.error);
    const count = events.calls.length;

    assert.deepEqual(await decide(OTHER, command, key, AFTER_TAKEOVER), recovered);
    assert.equal(events.calls.length, count);
    assert.equal((await stub.read())?.attendees.length, 0);
  }

  const missing = await act(OTHER, { op: "signup", event_id: id, option: "New\tDPS" }, "legacy-miss", NOW);

  assert.equal(missing?.status, 400);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM addon_calendar_commands WHERE command_id = 'legacy-miss'").get()?.["n"], 0);
  assert.equal(events.stores.get(id)?.database.prepare("SELECT COUNT(*) AS n FROM event_signup_receipts").get()?.["n"], 2);
});

test("signup refuses control characters as 400, hides private events, and releases claims on pre-commit read or access failures", async t => {
  const openId = "abcdef0123456782";
  const privateId = "abcdef0123456783";
  const { f, env, act, decide, events, keys, discord } = await fixture({ seed: [dungeon(openId), dungeon(privateId, { channelId: PRIVATE })] });

  t.after(() => {
    events.close();
    f.database.close();
  });

  for (const eventId of [privateId, "abcdef0123456784"]) {
    const key = `cmd-bad-${eventId}`;
    const malformed = await act(OTHER, { op: "signup", event_id: eventId, option: "Old\tDPS" }, key, NOW);

    assert.equal(malformed?.status, 400);
    assert.deepEqual(await malformed?.json(), { error: "bad_request" });
    assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM addon_calendar_commands WHERE command_id = ?").get(key)?.["n"], 0);
    const corrected = await decide(OTHER, { op: "signup", event_id: openId, option: "tank" }, key, NOW);

    assert.equal(corrected.outcome, "applied");
  }

  const first = await decide(OTHER, { op: "signup", event_id: openId, option: "dps" }, "cmd-ctrl-0001", NOW);

  assert.equal(first.result, "confirmed");
  f.database.prepare("DELETE FROM addon_calendar_commands WHERE command_id = 'cmd-ctrl-0001'").run();

  const db = events.stores.get(openId)?.database ?? assert.fail("missing store");
  const before = db.prepare("SELECT last_seq FROM event_signup_sequence").get();

  for (const badOption of ["tank\nhealer", "dps\u0007", "tank\u2028healer", "tank\u2029healer"]) {
    const response = await act(OTHER, { op: "signup", event_id: openId, option: badOption }, "cmd-ctrl-0001", AFTER_TAKEOVER);

    assert.equal(response?.status, 200, JSON.stringify(badOption));
    assert.equal(Schema.decodeUnknownSync(Schema.Struct({ reason: Schema.String }))(await response?.json()).reason, "key_conflict");
    const fresh = await act(OTHER, { op: "signup", event_id: openId, option: badOption }, "cmd-ctrl-0002", AFTER_TAKEOVER);

    assert.equal(fresh?.status, 400);
    assert.deepEqual(await fresh?.json(), { error: "bad_request" });
  }

  assert.deepEqual(db.prepare("SELECT last_seq FROM event_signup_sequence").get(), before);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM addon_calendar_commands WHERE command_id = 'cmd-ctrl-0001'").get()?.["n"], 0);

  for (const command of [{ op: "signup", event_id: privateId, option: "dps" }, { op: "withdraw", event_id: privateId }]) {
    const hidden = await decide(OTHER, command);

    assert.deepEqual(hidden, { outcome: "refused", reason: "not_found", message: "Event not found.", event_id: privateId, result: "" });
  }

  assert.equal(events.calls.includes(`signup ${privateId}`), false);

  const real = events.namespace;
  let failRead = true;

  Reflect.set(env, "EVENT_OBJECT", {
    getByName: (key: string) => ({
      ...real.getByName(key),
      read: async () => {
        if (failRead) {
          failRead = false;
          throw new Error("read timeout");
        }

        return real.getByName(key).read();
      },
    }),
  });

  const readFailed = await act(ORGANIZER, { op: "signup", event_id: openId, option: "tank" }, "cmd-read-fail1", NOW);

  assert.equal(readFailed?.status, 503);
  assert.deepEqual(await readFailed?.json(), { error: "retryable" });
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM addon_calendar_commands WHERE command_id = 'cmd-read-fail1'").get()?.["n"], 0);
  Reflect.set(env, "EVENT_OBJECT", real);

  const channelOutage: typeof fetch = async (input, init) => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname;

    if (path.endsWith("/channels")) return new Response("{}", { status: 500 });

    return discord(input, init);
  };

  const token = keys.get(ORGANIZER) ?? assert.fail("missing organizer key");

  const accessFailed = await run(env, handleCalendarRequest(
    new Request("https://tigerteam.gg/api/addon/calendar/action", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "CF-Connecting-IP": "203.0.113.249" },
      body: JSON.stringify({ op: "signup", command_id: "cmd-read-fail1", event_id: openId, option: "tank" }),
    }),
    env,
    NOW,
    withDiscordGlobalLimit(channelOutage, createDiscordGlobalLimit()),
  ));

  assert.equal(accessFailed.status, 503);
  assert.deepEqual(await accessFailed.json(), { error: "retryable" });
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM addon_calendar_commands WHERE command_id = 'cmd-read-fail1'").get()?.["n"], 0);
  assert.equal((await decide(ORGANIZER, { op: "signup", event_id: openId, option: "tank" }, "cmd-read-fail1", NOW)).result, "confirmed");
});

test("a settled installer creation receipt requires current access to the original channel", async t => {
  const { f, decide, events } = await fixture();

  t.after(() => f.database.close());
  const repeat = () => decide(OTHER, { op: "create", kind: "dungeon", title: "Deadmines", date: "2026-09-25", time: "19:00" }, "cmd-moved-run-1");
  const made = await repeat();
  const saved = events.events.get(made.event_id);

  assert.ok(saved);
  events.events.set(saved.id, { ...saved, channelId: PRIVATE });
  const moved = await repeat();

  assert.deepEqual([moved.outcome, moved.event_id, moved.result], ["refused", "", ""]);
  assert.equal(moved.message.includes(saved.title), false);
  events.events.set(saved.id, saved);
  assert.deepEqual(await repeat(), made);
  assert.equal(events.events.size, 1);
});

test("a Discord outage omits the calendar while other bundle data stays available", async t => {
  const { f, call, state } = await fixture({ seed: [dungeon()] });

  t.after(() => f.database.close());
  const first = await call(OTHER, "/api/addon/sync-bundle");

  assert.match(await first?.text() ?? "", /"calendar":\{/u);
  state.discordFails = true;
  const down = await call(OTHER, "/api/addon/sync-bundle");

  assert.equal(down?.status, 200);
  const text = await down?.text() ?? "";

  assert.match(text, /"ledger":\{/u);
  assert.match(text, /"unavailable":\["calendar"\]/u);
  assert.doesNotMatch(text, /"calendar":/u);
  state.discordFails = false;
  assert.match(await (await call(OTHER, "/api/addon/sync-bundle?seq=1"))?.text() ?? "", /"calendar":\{/u);
});

const minutesLater = (minutes: number): string => new Date(Date.parse(NOW) + minutes * 60_000).toISOString();

test("one-minute bundle polls check membership each time but read the calendar channels once in five minutes", async t => {
  const { f, call, state } = await fixture({ seed: [dungeon()] });

  t.after(() => f.database.close());
  const first = await call(OTHER, "/api/addon/sync-bundle");

  assert.match(await first?.text() ?? "", /"calendar":\{/u);
  const etag = (await call(OTHER, "/api/addon/sync-bundle?seq=1", undefined, { now: minutesLater(1) }))?.headers.get("etag") ?? "";
  const count = (path: string) => state.reads.filter(read => read === path).length;

  state.reads.length = 0;

  for (const minute of [2, 3, 4]) assert.equal((await call(OTHER, "/api/addon/sync-bundle?seq=1", undefined, { etag, now: minutesLater(minute) }))?.status, 304);

  assert.deepEqual(state.reads, Array.from({ length: 3 }, () => `/guilds/${GUILD}/members/${OTHER}`));
  assert.equal((await call(OTHER, "/api/addon/sync-bundle?seq=1", undefined, { etag, now: minutesLater(5) }))?.status, 304);
  assert.deepEqual([count(`/guilds/${GUILD}/channels`), count(`/guilds/${GUILD}/roles`)], [1, 1]);
  assert.equal((await call(OTHER, "/api/addon/sync-bundle?seq=1", undefined, { etag, now: minutesLater(6) }))?.status, 304);
  assert.equal(count(`/guilds/${GUILD}/channels`), 1);
});

test("a bundle between calendar reads still refuses a departed member and sends the calendar to a PC without it", async t => {
  const { f, call, events, state } = await fixture({ seed: [dungeon()] });

  t.after(() => f.database.close());
  await call(OTHER, "/api/addon/sync-bundle");
  events.events.set("abcdef0123456789", dungeon("abcdef0123456789", { title: "Stratholme", version: 4 }));
  assert.doesNotMatch(await (await call(OTHER, "/api/addon/sync-bundle?seq=1", undefined, { now: minutesLater(2) }))?.text() ?? "", /calendar/u);
  assert.match(await (await call(OTHER, "/api/addon/sync-bundle", undefined, { now: minutesLater(3) }))?.text() ?? "", /Stratholme/u);
  assert.match(await (await call(OTHER, "/api/addon/sync-bundle?seq=1", undefined, { now: minutesLater(4) }))?.text() ?? "", /Stratholme/u);
  state.gone.add(OTHER);
  assert.equal((await call(OTHER, "/api/addon/sync-bundle?seq=2", undefined, { now: minutesLater(5) }))?.status, 401);
});

test("a Discord outage between calendar reads lists the calendar as unavailable and the next poll sends it again", async t => {
  const { f, call, state } = await fixture({ seed: [dungeon()] });

  t.after(() => f.database.close());
  await call(OTHER, "/api/addon/sync-bundle");
  state.discordFails = true;
  const down = await call(OTHER, "/api/addon/sync-bundle?seq=1", undefined, { now: minutesLater(1) });

  assert.equal(down?.status, 200);
  assert.match(await down?.text() ?? "", /"unavailable":\["calendar"\]/u);
  state.discordFails = false;
  assert.match(await (await call(OTHER, "/api/addon/sync-bundle?seq=1", undefined, { now: minutesLater(2) }))?.text() ?? "", /"calendar":\{/u);
});

test("changed news between calendar reads is sent alone and does not delay the next calendar read", async t => {
  const { f, call, state } = await fixture({ seed: [dungeon()] });

  t.after(() => f.database.close());
  await call(OTHER, "/api/addon/sync-bundle");
  f.database.prepare("INSERT INTO patchbot_items (id, title, summary, content, url, published_at, state, created_at) VALUES ('held-1', 'Held note', 'Held note', '', '', ?, 'posted', ?)").run(NOW, NOW);
  const changed = await (await call(OTHER, "/api/addon/sync-bundle?seq=1", undefined, { now: minutesLater(4) }))?.text() ?? "";

  assert.match(changed, /"seq":2/u);
  assert.doesNotMatch(changed, /calendar/u);
  state.reads.length = 0;
  await call(OTHER, "/api/addon/sync-bundle?seq=2", undefined, { now: minutesLater(5) });
  assert.ok(state.reads.includes(`/guilds/${GUILD}/channels`));
});

for (const [name, at] of [["no", undefined], ["an invalid", "not a time"], ["a future", minutesLater(60)]] as const) {
  test(`a saved bundle with ${name} calendar time reads the calendar`, async t => {
    const { f, call, state } = await fixture({ seed: [dungeon()] });

    t.after(() => f.database.close());
    await call(OTHER, "/api/addon/sync-bundle");
    const key = `qm:bundle:${OTHER}`;
    const saved = String(f.database.prepare("SELECT value FROM settings WHERE key = ?").get(key)?.["value"]);

    f.database.prepare("UPDATE settings SET value = ? WHERE key = ?").run(JSON.stringify({ ...JSON.parse(saved), calendar_at: at }), key);
    state.reads.length = 0;
    await call(OTHER, "/api/addon/sync-bundle?seq=1", undefined, { now: minutesLater(1) });
    assert.ok(state.reads.includes(`/guilds/${GUILD}/channels`));
  });
}
