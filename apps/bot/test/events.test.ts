import { setEventLeaseClock } from "./event-lease-clock.ts";
import { readiness } from "@tiger/core/raid-readiness";
import type { BotRunRequest, PiBotService } from "@tiger/core/pi-bot";
import { queueRosterLaunchers } from "../src/events-rosters.ts";
import { prepareRaidCommandComponent } from "../src/raid-commands.ts";
import { prepareActivityRequest } from "../src/events-activity.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";
import { EventStore } from "../src/events-store.ts";
import { runStoreSignupWithProjection, sqliteEventSql } from "./event-store-fixture.ts";
import { eventSignupOperation } from "../src/capabilities/event-signup.ts";
import { decodeEventInput, eventOccurrences, roleOptions, type EventChange } from "../src/events-domain.ts";
import { handleEventApi, handleEventRequest, prepareEventComponent, runEventMaintenance, type EventAppEnv } from "../src/events.ts";
import { syncRaidRecord } from "../src/events-raid-record.ts";
import { run, type WithDb, runPrepared } from "./run-effect.ts";
import { discordFailed } from "../src/discord-calls.ts";
import { runEventSignup } from "../src/events-signup-action.ts";
import { eventChannels, eventRoles, eventSettingsAllowed, loadEventActor } from "../src/events-access.ts";
import { signCommandId } from "../src/command-context.ts";
import { applicationDigest, applicationSignatures } from "../src/application-security.ts";
import { countD1, openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

const NOW = "2026-11-02T18:00:00.000Z";

const GUILD = "200000000000000001";

const MEMBER = "400000000000000001";

const OFFICER = "400000000000000002";

const BOT = "100000000000000001";

const CHANNEL = "300000000000000001";

const PRIVATE_CHANNEL = "300000000000000002";

const OFFICER_ROLE = "600000000000000001";

const SESSION = "a".repeat(32);

const SECRET = "synthetic-event-form-secret-over-32-characters";

const permissions = String((1n << 10n) | (1n << 11n) | (1n << 14n) | (1n << 16n) | (1n << 34n) | (1n << 35n) | (1n << 38n));

function settings() {
  return decodeEventInput({ title: "Dungeon night", description: "Bring potions.", startsAt: "2026-11-04T02:00:00Z", endsAt: "2026-11-04T04:00:00Z", timeZone: "America/Chicago", channelId: CHANNEL, status: "published", capacity: 1,
    options: [{ id: "tank", label: "Tank", capacity: 1 }, { id: "damage", label: "Damage", capacity: null }], reminderMinutes: [15], repeat: null });
}

function sqlStore() {
  const db = new DatabaseSync(":memory:");
  const sql = sqliteEventSql(db);

  return { store: new EventStore(sql), sql, db };
}

function eventOf(change: EventChange) {
  if ("error" in change) assert.fail(change.error);

  return change.event;
}

test("event SQLite storage keeps the final seat, promotes FIFO and survives reopen", async () => {
  const { store, sql } = sqlStore();
  store.create("abcd0123456789ab", settings(), OFFICER, NOW);
  const results = await Promise.all(Array.from({ length: 20 }, async (_, index) => store.signup(`member-${index}`, `Member ${index}`, "tank", NOW)));
  assert.equal(results.length, 20);
  assert.equal(store.read()?.attendees.filter(attendee => attendee.status === "confirmed").length, 1);
  assert.equal(store.read()?.attendees.length, 20);
  const withdrawn = eventOf(store.signup("member-0", "Member 0", null, NOW));
  assert.equal(withdrawn.attendees.find(attendee => attendee.memberId === "member-1")?.status, "confirmed");
  assert.equal(new EventStore(sql).read()?.attendees.length, 19);
  assert.equal(new EventStore(sql).read()?.attendees[0]?.memberId, "member-1");
});

test("option capacity and total capacity apply together and same RSVP does not lose its place", () => {
  const { store } = sqlStore();
  store.create("abcd0123456789ab", { ...settings(), capacity: 3 }, OFFICER, NOW);
  store.signup(MEMBER, "Member", "tank", NOW);
  store.signup(OFFICER, "Officer", "tank", NOW);
  store.signup(BOT, "Bot", "damage", NOW);
  const before = store.read();
  const retry = eventOf(store.signup(MEMBER, "Member", "tank", NOW));
  assert.equal(retry.version, before?.version);
  assert.equal(retry.attendees.find(attendee => attendee.memberId === OFFICER)?.status, "waiting");
  assert.equal(retry.attendees.find(attendee => attendee.memberId === BOT)?.status, "confirmed");
});

test("creation keys preserve the first settings, reject changed payloads and do not reset signups", () => {
  const { store } = sqlStore();
  const input = settings();
  store.create("abcd0123456789ab", input, OFFICER, NOW);
  store.signup(MEMBER, "Member", "tank", NOW);
  assert.equal(eventOf(store.create("abcd0123456789ab", input, OFFICER, NOW)).attendees.length, 1);
  assert.equal("error" in store.create("abcd0123456789ab", { ...input, capacity: 2 }, OFFICER, NOW), true);
  assert.equal(store.read()?.capacity, 1);
});

test("cancellation and cutoff refuse signup; stale edit cannot overwrite a newer signup", () => {
  const { store } = sqlStore();
  store.create("abcd0123456789ab", settings(), OFFICER, NOW);
  store.signup(MEMBER, "Member", "tank", NOW);
  assert.equal("error" in store.edit(settings(), 1, NOW), true);
  assert.equal("error" in store.signup(BOT, "Bot", "damage", "2026-11-04T02:00:00Z"), true);
  store.transition("cancelled", NOW);
  assert.equal("error" in store.signup(BOT, "Bot", "damage", NOW), true);
  assert.equal(eventOf(store.transition("cancelled", NOW)).status, "cancelled");
});

test("the event owner rejects stale publish and cancel writes but accepts a retry of the saved status", () => {
  const { store } = sqlStore();
  const draft = eventOf(store.create("abcd0123456789ab", { ...settings(), status: "draft" }, OFFICER, NOW));

  store.moveChannel(PRIVATE_CHANNEL, NOW);
  const moved = store.read() ?? assert.fail("missing draft");
  const conflict = { error: "This event changed. Reload it before saving.", status: 409 };

  assert.deepEqual(store.transition("published", NOW, draft.version), conflict);
  assert.deepEqual(store.read(), moved);
  const published = eventOf(store.transition("published", NOW, moved.version));

  assert.equal(published.status, "published");
  assert.equal(eventOf(store.transition("published", NOW, moved.version)).version, published.version);
  const joined = eventOf(store.signup(MEMBER, "Member", "tank", NOW));

  assert.deepEqual(store.transition("cancelled", NOW, published.version), conflict);
  assert.deepEqual(store.read(), joined);
  const cancelled = eventOf(store.transition("cancelled", NOW, joined.version));

  assert.equal(cancelled.status, "cancelled");
  assert.equal(eventOf(store.transition("cancelled", NOW, joined.version)).version, cancelled.version);
});

test("weekly occurrences retain local clock time over daylight saving changes", () => {
  const dates = eventOccurrences({ ...settings(), startsAt: "2026-10-28T01:00:00Z", endsAt: "2026-10-28T03:00:00Z", repeat: { frequency: "weekly", interval: 1, count: 3 } });
  assert.deepEqual(dates.map(event => event.startsAt), ["2026-10-28T01:00:00Z", "2026-11-04T02:00:00Z", "2026-11-11T02:00:00Z"]);
});

function app() {
  const { database, d1 } = openMigratedDatabase();

  setEventLeaseClock(database, () => Date.parse(NOW));

  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Officer', 'officer', '[]', ?)").run(OFFICER, NOW);
  const stores = new Map<string, ReturnType<typeof sqlStore>["store"]>();

  const env: WithDb<EventAppEnv> = {
    DB: d1, FORM_SECRET: SECRET, PUBLIC_SITE_ORIGIN: "https://tiger.test", DISCORD_APPLICATION_ID: BOT,
    DISCORD_CLIENT_SECRET: "synthetic-client-secret", DISCORD_BOT_TOKEN: "synthetic-bot-token", DISCORD_GUILD_ID: GUILD,
    DISCORD_RANK_ROLE_IDS: JSON.stringify({ officer: OFFICER_ROLE }),
    ASSETS: { async fetch() { return new Response("private event app"); } },
    EVENT_OBJECT: {
      getByName(id) {
        let store = stores.get(id);

        if (store === undefined) { store = sqlStore().store; stores.set(id, store); }

        const current = store;

        return { create: async (eventId, input, creatorId, now, seriesId) => {
          const result = current.create(eventId, input, creatorId, now, seriesId);

          if ("event" in result) await d1.prepare("INSERT OR IGNORE INTO event_index (id, channel_id, starts_at, status, created_at) VALUES (?, ?, ?, ?, ?)").bind(id, result.event.channelId, result.event.startsAt, result.event.status, result.event.createdAt).run();

          return result;
        }, read: async (forRemoval = false) => !forRemoval && current.deletion() !== null ? null : current.read(), remove: async version => {
          const result = current.beginRemoval(version);

          if (!("pending" in result)) return result;
          await d1.prepare("DELETE FROM event_index WHERE id = ?").bind(id).run();
          current.finishRemoval();

          return { removed: true };
        }, signup: async (...args) => current.signup(...args),
          edit: async (...args) => current.edit(...args), transition: async (...args) => current.transition(...args), wake: async () => {} };
      },
    },
  };

  const state = { membership: 200, guildOwner: OFFICER, actor: MEMBER, roles: true, officerRole: true, pending: false, lfgCount: 1, lfgCanPost: true, botCanThread: true, privateVisible: true };

  const transport: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;

    if (path.endsWith(`/members/${MEMBER}`) || path.endsWith(`/members/${OFFICER}`) || path.endsWith(`/members/${BOT}`)) {
      if (state.membership !== 200 && !path.endsWith(BOT)) return new Response("", { status: state.membership });
      const id = path.split("/").at(-1) ?? "";

      return Response.json({ user: { id, username: "Member" }, pending: state.pending, roles: id === BOT || id === OFFICER && state.officerRole ? [OFFICER_ROLE] : [] });
    }

    if (path.endsWith(`/guilds/${GUILD}`)) return Response.json({ owner_id: state.guildOwner });

    if (path.endsWith("/roles")) return Response.json(state.roles ? [{ id: GUILD, permissions }, { id: OFFICER_ROLE, permissions }] : [{ id: OFFICER_ROLE, permissions }]);

    if (path.endsWith("/channels")) return Response.json([
      { id: CHANNEL, guild_id: GUILD, type: 0, name: state.lfgCount === 0 ? "events" : "lfg", permission_overwrites: [...state.lfgCanPost ? [] : [{ id: GUILD, type: 0, allow: "0", deny: String(1n << 11n) }], ...state.botCanThread ? [] : [{ id: BOT, type: 1, allow: "0", deny: String(1n << 35n) }]] },
      ...(state.lfgCount > 1 ? [{ id: "300000000000000003", guild_id: GUILD, type: 0, name: "lfg", permission_overwrites: [] }] : []),
      { id: PRIVATE_CHANNEL, guild_id: GUILD, type: 0, name: "officers", permission_overwrites: [{ id: GUILD, type: 0, allow: "0", deny: String(1n << 10n) }, { id: OFFICER_ROLE, type: 0, allow: state.privateVisible ? String(1n << 10n) : "0", deny: state.privateVisible ? "0" : String(1n << 10n) }] },
    ]);

    if (path.endsWith("/oauth2/token")) return Response.json({ access_token: "synthetic-oauth-access", token_type: "Bearer", expires_in: 3600, scope: "identify" });

    if (path.endsWith("/users/@me")) return Response.json({ id: new Headers(init?.headers).get("Authorization")?.startsWith("Bearer ") === true ? state.actor : BOT });
    throw new Error(`Unexpected event transport path ${path}`);
  };

  return { database, env, state, stores, transport,
    async login(memberId = MEMBER) {
      database.prepare("DELETE FROM event_sessions").run();
      database.prepare("INSERT INTO event_sessions (token_hash, member_id, expires_at) VALUES (?, ?, ?)").run(await applicationDigest(SESSION), memberId, "2026-11-03T18:00:00.000Z");
    },
    async request(path: string, method = "GET", content?: Schema.Json, csrf = true, accept = "application/json") {
      const headers = new Headers({ Cookie: `tt_event_session=${SESSION}`, Origin: "https://tiger.test" });

      if (!path.endsWith("/signup")) headers.set("Idempotency-Key", "test-event-create-key-0001");

      headers.set("Accept", accept);

      if (csrf) headers.set("X-CSRF-Token", await applicationSignatures(SECRET).sign("csrf", `events:${SESSION}`));

      if (content !== undefined) headers.set("Content-Type", "application/json");

      const init: RequestInit = { method, headers };

      if (content !== undefined) init.body = JSON.stringify(content);

      return run(env, handleEventRequest(new Request(`https://tiger.test${path}`, init), env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), () => new Date(NOW)));
    },
  };
}

async function createdId(response: Response | null | undefined) {
  assert.equal(response?.status, 201);

  return Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(await response.json()).id;
}

test("guild-only HTTP access refuses visitors, departed members and unverifiable membership on every request", async () => {
  const f = app();
  assert.equal((await f.request("/events/api/session"))?.status, 401);
  await f.login();
  assert.equal((await f.request("/events/api/session"))?.status, 200);
  f.state.membership = 404;
  assert.equal((await f.request("/events/api/session"))?.status, 403);
  assert.equal((await f.request("/events"))?.status, 403);
  f.state.membership = 503;
  assert.equal((await f.request("/events/api/session"))?.status, 503);
  assert.equal((await f.request("/events.html"))?.status, 503);
  f.state.membership = 200;
  assert.equal((await f.request("/events"))?.status, 200);
});

test("signed-out Events entry paths serve a public front door with zero private data, while deep links and APIs stay fail-closed", async () => {
  const f = app();
  await f.login(OFFICER);
  assert.equal((await f.request("/events/api/events", "POST", { ...settings(), title: "Secret Guild Raid Title" }))?.status, 201);
  assert.equal((await f.request("/events/auth/logout", "POST"))?.status, 303);

  const anonymous = (path: string, method = "GET") =>
    run(f.env, handleEventRequest(new Request(`https://tiger.test${path}`, { method }), f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), () => new Date(NOW)));

  for (const path of ["/events", "/events.html", "/%65vents", "/events%2ehtml", "/events/index.html"]) {
    for (const response of [await anonymous(path), await f.request(path)]) {
      assert.equal(response?.status, 200, path);
      assert.equal(response?.headers.get("Cache-Control"), "private, no-store", path);
      assert.equal(response?.headers.get("Vary"), "Cookie", path);
      assert.equal(response?.headers.get("X-Frame-Options"), "DENY", path);
      assert.equal(response?.headers.get("X-Content-Type-Options"), "nosniff", path);
      const body = await response?.text() ?? "";
      assert.match(body, /href="\/events\/auth\/login"/u, `${path} offers Discord sign-in`);
      assert.match(body, /href="\/apply"/u, `${path} offers Apply to Tiger Team`);
      assert.match(body, /Event sign-ups and rosters are for current members/u, `${path} explains member gate`);
      assert.match(body, /width="1200" height="991"/u, `${path} uses intrinsic image dimensions`);
      assert.doesNotMatch(body, /Secret Guild Raid Title|private event app|data-events-bootstrap|data-events-app/u, `${path} leaks no private events or private app shell`);
    }
  }

  const headDoor = await anonymous("/events", "HEAD");
  assert.equal(headDoor?.status, 200);
  assert.equal(headDoor?.headers.get("Cache-Control"), "private, no-store");
  assert.equal(headDoor?.headers.get("X-Frame-Options"), "DENY");
  assert.equal(headDoor?.headers.get("X-Content-Type-Options"), "nosniff");

  const rosterDeepLink = await anonymous("/events?roster=1");
  assert.equal(rosterDeepLink?.status, 302);
  assert.equal(rosterDeepLink?.headers.get("Location"), "/events/auth/login?next=%2Fevents%3Froster%3D1");

  const reportDeepLink = await anonymous("/events/report?id=123456789012345678");
  assert.equal(reportDeepLink?.status, 302);
  assert.equal(reportDeepLink?.headers.get("Location"), "/events/auth/login?next=%2Fevents%2Freport%3Fid%3D123456789012345678");

  const apiSignedOut = await anonymous("/events/api/events");
  assert.equal(apiSignedOut?.status, 401);
  assert.equal(apiSignedOut?.headers.get("Cache-Control"), "private, no-store");
});

test("member cannot manage events; officer writes require CSRF and channel access", async () => {
  const f = app();
  await f.login();
  assert.equal((await f.request("/events/api/events", "POST", settings()))?.status, 403);
  await f.login(OFFICER);
  assert.equal((await f.request("/events/api/events", "POST", settings(), false))?.status, 403);
  assert.equal((await f.request("/events/api/events", "POST", settings()))?.status, 201);
  assert.equal((await f.request("/events/api/channels"))?.status, 200);
  f.state.roles = false;
  assert.equal((await f.request("/events/api/events"))?.status, 503);
});

test("private channel events stay private in list, direct reads and signups", async () => {
  const f = app();
  await f.login(OFFICER);
  const id = await createdId(await f.request("/events/api/events", "POST", { ...settings(), channelId: PRIVATE_CHANNEL }));
  await f.login();
  assert.equal(Schema.decodeUnknownSync(Schema.Struct({ events: Schema.Array(Schema.Unknown) }))(await (await f.request("/events/api/events"))?.json()).events.length, 0);
  assert.equal((await f.request(`/events/api/events/${id}`))?.status, 404);
  assert.equal((await f.request(`/events/api/events/${id}/signup`, "POST", { optionId: "tank" }))?.status, 404);
  const customId = await signCommandId("event", "w", id, SECRET);
  const reply = await runPrepared(f.env, prepareEventComponent({ actorId: MEMBER, customId, channelId: CHANNEL, token: "synthetic", id: "synthetic", type: 3, values: new Map(), selectedValues: [], messageId: null }, f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW));

  assert.ok(reply);
  const body = await reply.text();

  assert.match(body, /You cannot use this event/u);
  assert.ok(!body.includes(PRIVATE_CHANNEL) && !body.includes(id));
});

test("a held event is hidden from members in the list, the direct read and the signup, and shows to officers marked as held", async () => {
  const f = app();
  await f.login(OFFICER);
  const id = await createdId(await f.request("/events/api/events", "POST", { ...settings(), publishAt: "2026-11-03T18:00:00Z" }));
  const listed = async (period: string) => Schema.decodeUnknownSync(Schema.Struct({ events: Schema.Array(Schema.Struct({ id: Schema.String })) }))(await (await f.request(`/events/api/events?period=${period}`))?.json()).events.map(event => event.id);

  assert.deepEqual(await listed("upcoming"), [id], "an officer reads it");
  assert.deepEqual(await listed("scheduled"), [id]);
  assert.equal((await f.request(`/events/api/events/${id}`))?.status, 200);
  assert.equal(Schema.decodeUnknownSync(Schema.Struct({ cardPosted: Schema.Boolean }))(await (await f.request(`/events/api/events/${id}`))?.json()).cardPosted, false);

  await f.login();
  assert.deepEqual(await listed("upcoming"), [], "a member does not see it in the list");
  assert.equal((await f.request(`/events/api/events/${id}`))?.status, 404, "or by its id");
  assert.equal((await f.request(`/events/api/events/${id}/signup`, "POST", { optionId: "tank" }))?.status, 404);

  f.stores.get(id)?.savePostRef(`event:${id}:card`, `${CHANNEL}:900000000000000001`);
  assert.deepEqual(await listed("upcoming"), [id]);
  assert.equal((await f.request(`/events/api/events/${id}/signup`, "POST", { optionId: "tank" }))?.status, 200);
});

test("published event flow shares real signup state and invalidates logout sessions", async () => {
  const f = app();
  await f.login(OFFICER);
  const id = await createdId(await f.request("/events/api/events", "POST", settings()));
  await f.login();
  assert.equal((await f.request(`/events/api/events/${id}/signup`, "POST", { optionId: "tank" }))?.status, 200);
  assert.equal(f.stores.get(id)?.read()?.attendees[0]?.memberId, MEMBER);
  assert.equal((await f.request(`/events/api/events/${id}/signup`, "POST", { optionId: null }))?.status, 200);
  assert.equal(f.stores.get(id)?.read()?.attendees.length, 0);
  assert.equal((await f.request("/events/auth/logout", "POST"))?.status, 303);
  assert.equal((await f.request("/events/api/session"))?.status, 401);
});

test("event replies name each signup by its current character, keep saved alts, and leave the stored event alone", async () => {
  const f = app();
  f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Member', 'raider', '[]', ?)").run(MEMBER, NOW);

  for (const [id, first, role, main] of [[1, "Heal", "healer", 1], [2, "Tank", "tank", 0], [3, "Spare", "tank", 0]] as const) {
    f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, ?, 'Main', 'druid', 'x', ?, ?)").run(id, MEMBER, first, role, main);
  }

  await f.login(OFFICER);
  const id = await createdId(await f.request("/events/api/events", "POST", { ...settings(), capacity: 2 }));
  const attendees = Schema.Struct({ attendees: Schema.Array(Schema.Struct({ displayName: Schema.String })) });
  const named = async (response: Response | null | undefined): Promise<string[]> => Schema.decodeUnknownSync(attendees)(await response?.json()).attendees.map(attendee => attendee.displayName);
  const namedPage = async (path: string): Promise<string[][]> => Schema.decodeUnknownSync(Schema.Struct({ events: Schema.Array(attendees) }))(await (await f.request(path))?.json()).events.map(event => event.attendees.map(attendee => attendee.displayName));

  const signup = await f.request(`/events/api/events/${id}/signup`, "POST", { optionId: "damage" });
  const stored = (await named(signup))[0];
  assert.equal(stored, "Member", "the officer has no character and keeps the stored name");
  await f.login();
  const tank = await f.request(`/events/api/events/${id}/signup`, "POST", { optionId: "tank" });
  assert.deepEqual(await named(tank), [stored, "Tank Main"], "the signup reply names the character of the role");

  assert.deepEqual(await named(await f.request(`/events/api/events/${id}`)), [stored, "Tank Main"], "GET");
  assert.deepEqual(await namedPage("/events/api/events"), [[stored, "Tank Main"]], "list");
  assert.deepEqual(await namedPage("/events/api/bootstrap"), [[stored, "Tank Main"]], "bootstrap");
  assert.deepEqual(f.stores.get(id)?.read()?.attendees.map(attendee => attendee.displayName), [stored, "Member"], "the stored event keeps the name from signup");

  f.database.prepare("INSERT INTO raids (starts_at, ends_at, instance, title, size, is_optional, status, event_id, event_version) VALUES (?, ?, 'Karazhan', 'Karazhan', 10, 0, 'planned', ?, 0)").run("2026-11-04T02:00:00Z", "2026-11-04T04:00:00Z", id);
  f.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at, event_place) VALUES (1, ?, 3, 'in', ?, 'tank:confirmed')").run(MEMBER, NOW);
  assert.deepEqual(await named(await f.request(`/events/api/events/${id}`)), [stored, "Spare Main"], "the saved character of the role wins over the first alt, so an alt stays an alt");

  await f.login(OFFICER);
  const version = f.stores.get(id)?.read()?.version ?? 0;
  const edited = await f.request(`/events/api/events/${id}`, "PATCH", { ...settings(), capacity: 2, title: "Renamed night", expectedVersion: version });
  assert.equal(edited?.status, 200);
  assert.deepEqual(await named(edited), [stored, "Spare Main"], "the edit reply names the same character");
});

test("a failed character read keeps the stored names in event replies", async () => {
  const f = app();
  await f.login(OFFICER);
  const id = await createdId(await f.request("/events/api/events", "POST", settings()));

  await f.request(`/events/api/events/${id}/signup`, "POST", { optionId: "tank" });
  f.database.prepare("DROP TABLE signups").run();
  const reply = await f.request(`/events/api/events/${id}`);

  assert.equal(reply?.status, 200);
  assert.deepEqual(Schema.decodeUnknownSync(Schema.Struct({ attendees: Schema.Array(Schema.Struct({ displayName: Schema.String })) }))(await reply?.json()).attendees.map(attendee => attendee.displayName), ["Member"]);
});

test("a custom option named withdraw remains distinct from the signed withdrawal action", async () => {
  const f = app();
  await f.login(OFFICER);
  const id = await createdId(await f.request("/events/api/events", "POST", { ...settings(), options: [{ id: "withdraw", label: "Reserve team", capacity: null }] }));

  const press = async (interaction: string, action: string, reference: string) => {
    const result = await runPrepared(f.env, prepareEventComponent({ id: interaction, type: 3, actorId: MEMBER, token: "synthetic-interaction", channelId: CHANNEL,
      customId: await signCommandId("event", action, reference, SECRET), values: new Map(), selectedValues: [], messageId: "900000000000000002" }, f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW));

    assert.equal(result?.status, 200);

    return result.text();
  };

  const joined = await press("900000000000000001", "s", `${id}_withdraw`);
  assert.equal(f.stores.get(id)?.read()?.attendees[0]?.optionId, "withdraw");
  assert.match(joined, /You are signed up/u);
  assert.match(await press("900000000000000002", "w", id), /Your signup was removed/u);
  assert.equal(f.stores.get(id)?.read()?.attendees.length, 0);
  assert.equal(await press("900000000000000001", "s", `${id}_withdraw`), joined);
  assert.equal(f.stores.get(id)?.read()?.attendees.length, 0, "a delayed card click cannot restore a seat");
  assert.match(await press("900000000000000001", "w", id), /used for another command/u);
});


test("delivery receipts survive reopen and an old delivery never clears a newer pending version", () => {
  const { store, sql } = sqlStore();
  store.create("abcd0123456789ab", settings(), OFFICER, NOW);
  assert.equal(store.read()?.deliveryStatus, "pending");
  store.savePostRef("card", "channel:first");
  store.savePostRef("card", "channel:second");
  assert.equal(new EventStore(sql).postRef("card"), "channel:first");
  store.delivered(1);
  assert.equal(store.read()?.deliveryStatus, "posted");
  store.signup(MEMBER, "Member", "tank", NOW);
  store.delivered(1);
  assert.equal(store.read()?.deliveryStatus, "pending");
  assert.equal(store.needsDelivery(eventOf(store.signup(MEMBER, "Member", "tank", NOW))), true);
});

test("a correct CSRF signature from another origin cannot change an event", async () => {
  const f = app();
  await f.login(OFFICER);

  const response = await run(f.env, handleEventRequest(new Request("https://tiger.test/events/api/events", {
    method: "POST", headers: { Cookie: `tt_event_session=${SESSION}`, Origin: "https://other.test", "Content-Type": "application/json",
      "X-CSRF-Token": await applicationSignatures(SECRET).sign("csrf", `events:${SESSION}`) }, body: JSON.stringify(settings()),
  }), f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), () => new Date(NOW)));

  assert.equal(response?.status, 403);
  assert.equal(f.stores.size, 0);
});

test("a nonmember gets an HTML sign-in refusal and cleared cookies", async t => {
  const f = app();
  t.after(() => f.database.close());
  f.state.membership = 404;
  const get = (request: Request) => run(f.env, handleEventRequest(request, f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), () => new Date(NOW)));
  const start = await get(new Request("https://tiger.test/events/auth/login"));
  const state = new URL(start?.headers.get("Location") ?? "").searchParams.get("state");
  const reply = await get(new Request(`https://tiger.test/events/auth/callback?state=${state}&code=synthetic-code`, { headers: { Cookie: `tt_event_oauth=${state}` } }));

  assert.equal(reply?.status, 403);
  assert.match(reply?.headers.get("Content-Type") ?? "", /text\/html/u);
  assert.match(reply?.headers.get("Set-Cookie") ?? "", /tt_event_oauth=;.*Max-Age=0/u);
  assert.match((await reply?.text() ?? "").replace(/<[^>]+>/gu, ""), /current Tiger Team members/u);
});

test("OAuth requires a browser-bound one-time state and grants only a verified current member session", async () => {
  const f = app();
  const start = await run(f.env, handleEventRequest(new Request("https://tiger.test/events/auth/login"), f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), () => new Date(NOW)));
  assert.equal(start?.status, 302);
  const state = new URL(start?.headers.get("Location") ?? "").searchParams.get("state");
  assert.ok(state);
  const callback = new Request(`https://tiger.test/events/auth/callback?state=${state}&code=synthetic-code`, { headers: { Cookie: `tt_event_oauth=${state}` } });
  assert.equal((await run(f.env, handleEventRequest(new Request(callback.url), f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), () => new Date(NOW))))?.status, 400);
  const accepted = await run(f.env, handleEventRequest(callback, f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), () => new Date(NOW)));
  assert.equal(accepted?.status, 303);
  assert.match(accepted?.headers.get("Set-Cookie") ?? "", /tt_event_session=[a-f0-9]{32}/u);
  assert.equal((await run(f.env, handleEventRequest(callback, f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), () => new Date(NOW))))?.status, 400);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS count FROM event_sessions").get()?.count, 1);
});

test("missing live officer roles remove management access even when roster rank remains officer", async () => {
  const f = app();
  f.state.guildOwner = MEMBER;
  const restricted = { ...f.env, DISCORD_RANK_ROLE_IDS: "{}" };
  await f.login(OFFICER);
  const response = await run(restricted, handleEventRequest(new Request("https://tiger.test/events/api/session", { headers: { Cookie: `tt_event_session=${SESSION}` } }), restricted, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), () => new Date(NOW)));
  assert.equal(Schema.decodeUnknownSync(Schema.Struct({ canManage: Schema.Boolean }))(await response?.json()).canManage, false);
});

test("signup presets require an officer, preserve shared names and return the saved preset on retry", async () => {
  const f = app();
  await f.login();
  assert.equal((await f.request("/events/api/presets"))?.status, 403);
  await f.login(OFFICER);
  const preset = { name: "Raid roles", options: settings().options };
  const created = await f.request("/events/api/presets", "POST", preset);
  assert.equal(created?.status, 201);
  const record = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(await created?.json());
  assert.equal((await f.request("/events/api/presets", "POST", preset))?.status, 200);
  assert.equal((await f.request("/events/api/presets", "POST", { ...preset, options: [{ id: "yes", label: "Attend", capacity: null }] }))?.status, 409);
  const listed = await f.request("/events/api/presets");
  assert.equal(Schema.decodeUnknownSync(Schema.Struct({ presets: Schema.Array(Schema.Struct({ id: Schema.String })) }))(await listed?.json()).presets.length, 1);
  assert.equal((await f.request(`/events/api/presets/${record.id}`, "DELETE"))?.status, 200);
  assert.equal(f.database.prepare("SELECT count(*) AS n FROM event_signup_presets").get()?.n, 0);
});

test("repeat creation refuses an invalid DST occurrence before saving any event", async () => {
  const f = app();
  await f.login(OFFICER);
  const result = await f.request("/events/api/events", "POST", { ...settings(), startsAt: "2027-03-13T08:30:00Z", endsAt: "2027-03-13T09:00:00Z", repeat: { frequency: "daily", interval: 1, count: 2 } });
  assert.equal(result?.status, 400);
  assert.equal(f.database.prepare("SELECT count(*) AS n FROM event_index").get()?.n, 0);
  assert.equal(f.stores.size, 0);
});

test("a repeated event request retries without losing signups or creating more occurrences", async () => {
  const f = app();
  await f.login(OFFICER);
  const input = { ...settings(), repeat: { frequency: "weekly", interval: 1, count: 3 } };
  const created = await f.request("/events/api/events", "POST", input);
  assert.equal(created?.status, 201);
  const first = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(await created?.json());
  assert.equal((await f.request(`/events/api/events/${first.id}/signup`, "POST", { optionId: "tank" }))?.status, 200);
  const retry = await f.request("/events/api/events", "POST", input);
  assert.equal(retry?.status, 201);
  assert.equal(Schema.decodeUnknownSync(Schema.Struct({ attendees: Schema.Array(Schema.Json) }))(await retry?.json()).attendees.length, 1);
  assert.equal(f.database.prepare("SELECT count(*) AS n FROM event_index").get()?.n, 3);
});

test("one failed event delivery does not stop maintenance for other events", async () => {
  const f = app();
  const namespace = f.env.EVENT_OBJECT;
  assert.ok(namespace);
  const first = "abcdef0123456781";
  const second = "abcdef0123456782";
  const visited: string[] = [];
  f.database.prepare("INSERT INTO event_index (id,channel_id,starts_at,status,created_at) VALUES (?,?,?,?,?)").run(first, CHANNEL, "2026-11-04T04:00:00Z", "published", NOW);
  f.database.prepare("INSERT INTO event_index (id,channel_id,starts_at,status,created_at) VALUES (?,?,?,?,?)").run(second, CHANNEL, "2026-11-04T03:00:00Z", "published", NOW);

  const env: WithDb<EventAppEnv> = { ...f.env, EVENT_OBJECT: { getByName(id) {
    return { ...namespace.getByName(id), async wake() {
      visited.push(id);

      if (id === first) throw new Error("Synthetic delivery failure");
    } };
  } } };

  await run(env, runEventMaintenance(env, NOW, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  assert.deepEqual(visited, [first, second]);
});

test("HTTP and signed Discord signups both enforce the current event and option roles", async () => {
  const f = app();
  const eventId = "abcdef0123456789";
  const object = f.env.EVENT_OBJECT?.getByName(eventId);
  assert.ok(object);
  await object.create(eventId, { ...settings(), requiredRoleIds: [OFFICER_ROLE] }, OFFICER, NOW);
  await f.login();
  assert.equal((await f.request(`/events/api/events/${eventId}/signup`, "POST", { optionId: "tank" }))?.status, 403);
  const customId = await signCommandId("event", "s", `${eventId}_tank`, SECRET);
  const reply = await runPrepared(f.env, prepareEventComponent({ actorId: MEMBER, customId, channelId: CHANNEL, token: "synthetic", id: "synthetic", type: 3, values: new Map(), selectedValues: [], messageId: null }, f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW));
  assert.ok(reply);
  assert.ok(JSON.stringify(await reply.json()).includes("roles do not permit"));
  await f.login(OFFICER);
  assert.equal((await f.request(`/events/api/events/${eventId}/signup`, "POST", { optionId: "tank" }))?.status, 200);
});


test("attendee role settings reject managed, privileged and high roles while allowing an ordinary lower role", async () => {
  const f = app();
  const safeRole = "600000000000000003";
  const privilegedRole = "600000000000000004";
  const managedRole = "600000000000000005";
  const analyticsRole = "600000000000000007";
  const temporaryRole = "600000000000000008";
  const highRole = "600000000000000006";

  const transport: typeof fetch = async (request, init) => new URL(String(request)).pathname.endsWith("/roles") ? Response.json([
    { id: GUILD, name: "everyone", permissions, position: 0, managed: false },
    { id: OFFICER_ROLE, name: "Staff", permissions: String(BigInt(permissions) | (1n << 28n)), position: 10, managed: false },
    { id: safeRole, name: "Attendees", permissions: "0", position: 1, managed: false },
    { id: privilegedRole, name: "Admin", permissions: "8", position: 1, managed: false },
    { id: managedRole, name: "Integration", permissions: "0", position: 1, managed: true },
    { id: analyticsRole, name: "Subscription insights", permissions: String(1n << 41n), position: 1, managed: false },
    { id: temporaryRole, name: "tiger-event-abcdef0123456789", permissions: "0", position: 1, managed: false },
    { id: highRole, name: "Higher", permissions: "0", position: 11, managed: false },
  ]) : f.transport(request, init);

  const actor = await run(f.env, loadEventActor(f.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), OFFICER));
  assert.ok(!(actor instanceof Response));
  const roles = await run(f.env, eventRoles(f.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), actor).pipe(discordFailed("test")));
  assert.deepEqual(roles.filter(role => role.assignable).map(role => role.id), [safeRole]);

  for (const roleId of [OFFICER_ROLE, privilegedRole, managedRole, highRole, analyticsRole, temporaryRole]) assert.equal((await run(f.env, eventSettingsAllowed(f.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), actor, { ...settings(), attendeeRole: { mode: "existing", roleId } }).pipe(discordFailed("test"))))?.status, 403);
  assert.equal(await run(f.env, eventSettingsAllowed(f.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), actor, { ...settings(), attendeeRole: { mode: "existing", roleId: safeRole } }).pipe(discordFailed("test"))), null);
});

function runDetails() {
  const { title, description, startsAt, endsAt, timeZone } = settings();

  return { title, description, startsAt, endsAt, timeZone, reminder: true };
}

test("dungeon creation posts directly in LFG with server-owned roles and retry safety", async () => {
  const f = app();
  await f.login();
  assert.equal((await f.request("/events/api/dungeons", "POST", runDetails()))?.status, 201);
  await f.login(OFFICER);
  assert.equal((await f.request("/events/api/dungeons", "POST", runDetails(), false))?.status, 403);
  const response = await f.request("/events/api/dungeons", "POST", runDetails());
  assert.equal(response?.status, 201);
  const created = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(await response?.json());
  const event = f.stores.get(created.id)?.read();
  assert.ok(event);
  assert.equal(event.kind, "dungeon");
  assert.equal(event.createThread, true);
  assert.equal(event.status, "published");
  assert.equal(event.channelId, CHANNEL);
  assert.equal(event.capacity, 5);
  assert.deepEqual(event.options.map(option => [option.id, option.label, option.capacity]), [["tank", "Tank", 1], ["healer", "Healer", 1], ["dps", "DPS", 3]]);
  assert.deepEqual(event.reminderMinutes, [30]);
  f.stores.get(created.id)?.signup(MEMBER, "Member", "tank", NOW);
  const retry = await f.request("/events/api/dungeons", "POST", runDetails());
  assert.equal(retry?.status, 201);
  assert.equal(Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(await retry?.json()).id, event.id);
  assert.equal(f.stores.get(created.id)?.read()?.attendees.length, 1);
  assert.equal((await f.request("/events/api/dungeons", "POST", { ...runDetails(), title: "Another dungeon" }))?.status, 409);
});

test("dungeon creation refuses forged settings and missing, ambiguous or unwritable LFG channels", async () => {
  const f = app();
  await f.login(OFFICER);

  for (const override of [{ channelId: PRIVATE_CHANNEL }, { capacity: 20 }, { options: settings().options }, { kind: "general" }, { createThread: false }, { canManageThreads: true }]) {
    assert.equal((await f.request("/events/api/dungeons", "POST", { ...runDetails(), ...override }))?.status, 400);
  }

  for (const count of [0, 2]) {
    f.state.lfgCount = count;
    assert.equal((await f.request("/events/api/dungeons", "POST", runDetails()))?.status, 409);
  }

  f.state.lfgCount = 1;
  f.state.lfgCanPost = false;
  assert.equal((await f.request("/events/api/dungeons", "POST", runDetails()))?.status, 409);
  assert.equal(f.stores.size, 0);
});

test("dungeon edits keep their kind, channel and role limits across both API paths", async () => {
  const f = app();
  await f.login(OFFICER);
  const id = await createdId(await f.request("/events/api/dungeons", "POST", runDetails()));
  const saved = f.stores.get(id)?.read();
  assert.ok(saved);

  for (const override of [{ kind: "general" }, { channelId: PRIVATE_CHANNEL }, { capacity: 10 }, { options: settings().options }]) {
    const { id: _id, version: _version, creatorId: _creator, createdAt: _created, updatedAt: _updated, attendees: _attendees, deliveryStatus: _delivery, cardPosted: _posted, ...input } = saved;
    assert.equal((await f.request(`/events/api/events/${id}`, "PATCH", { ...input, ...override, expectedVersion: saved.version }))?.status, 400);
    assert.equal((await f.request(`/events/api/dungeons/${id}`, "PATCH", { ...runDetails(), ...override, expectedVersion: saved.version }))?.status, 400);
  }

  const updated = await f.request(`/events/api/dungeons/${id}`, "PATCH", { ...runDetails(), title: "Updated dungeon", reminder: false, expectedVersion: saved.version });
  assert.equal(updated?.status, 200);
  assert.equal(f.stores.get(id)?.read()?.title, "Updated dungeon");
  assert.deepEqual(f.stores.get(id)?.read()?.reminderMinutes, []);
  assert.equal(f.stores.get(id)?.read()?.kind, "dungeon");
  assert.deepEqual(f.stores.get(id)?.read()?.options, saved.options);
});

test("dungeon role places promote waiting members only into their selected role", async () => {
  const f = app();
  await f.login(OFFICER);
  const id = await createdId(await f.request("/events/api/dungeons", "POST", runDetails()));
  const store = f.stores.get(id);
  assert.ok(store);

  for (const [role, count] of [["tank", 2], ["healer", 2], ["dps", 4]] as const) {
    for (let index = 0; index < count; index++) store.signup(`${role}-${index}`, `${role} ${index}`, role, NOW);
  }

  assert.equal(store.read()?.attendees.filter(attendee => attendee.status === "confirmed").length, 5);
  assert.equal(store.read()?.attendees.filter(attendee => attendee.status === "waiting").length, 3);
  store.signup("tank-0", "Tank 0", null, NOW);
  assert.equal(store.read()?.attendees.find(attendee => attendee.memberId === "tank-1")?.status, "confirmed");
  assert.equal(store.read()?.attendees.find(attendee => attendee.memberId === "healer-1")?.status, "waiting");
  assert.equal(store.read()?.attendees.find(attendee => attendee.memberId === "dps-3")?.status, "waiting");
});

test("basic legacy edits preserve saved signup and automation settings", async () => {
  const f = app();
  await f.login(OFFICER);
  const input = { ...settings(), channelId: PRIVATE_CHANNEL, capacity: 7, reminderMinutes: [15, 5], reminderMessage: "Bring supplies.", repeat: { frequency: "weekly", interval: 1, count: 2 } };
  const id = await createdId(await f.request("/events/api/events", "POST", input));
  const saved = f.stores.get(id)?.read();
  assert.ok(saved);
  const updated = await f.request(`/events/api/dungeons/${id}`, "PATCH", { ...runDetails(), title: "Changed name", reminder: false, expectedVersion: saved.version });
  assert.equal(updated?.status, 200);
  const after = f.stores.get(id)?.read();
  assert.equal(after?.kind, "general");
  assert.equal(after?.channelId, PRIVATE_CHANNEL);
  assert.equal(after?.capacity, 7);
  assert.deepEqual(after?.options, saved.options);
  assert.deepEqual(after?.reminderMinutes, [15, 5]);
  assert.deepEqual(after?.repeat, saved.repeat);
  assert.equal(after?.reminderMessage, "Bring supplies.");
});

for (const action of ["publish", "cancel"]) test(`website and Activity reject ${action} from a stale screen`, async () => {
  for (const surface of ["website", "activity"] as const) {
    const f = app();

    await f.login(OFFICER);
    const input = { ...settings(), status: action === "publish" ? "draft" as const : "published" as const };
    const created = await f.request("/events/api/events", "POST", input);
    const { id, version } = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String, version: Schema.Finite }))(await created?.json());
    const store = f.stores.get(id) ?? assert.fail("missing event");
    const actor = await run(f.env, loadEventActor(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), OFFICER));

    assert.ok(!(actor instanceof Response));
    const edited = eventOf(store.edit({ ...input, title: "New plan" }, version, NOW));

    const submit = (expectedVersion: number) => run(f.env, handleEventApi(new Request(`https://tiger.test/events/api/events/${id}/${action}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ expectedVersion }),
    }), f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW, { actor, csrfToken: "checked", surface }));

    assert.equal((await submit(version)).status, 409);
    assert.equal((await submit(0)).status, 400);
    assert.equal(store.read()?.status, input.status);
    assert.equal((await submit(edited.version)).status, 200);
  }
});

test("website and Activity cancellation recover a lost owner reply without a second version change", async () => {
  for (const surface of ["website", "activity"] as const) {
    const f = app();

    await f.login(OFFICER);
    const id = await createdId(await f.request("/events/api/events", "POST", settings()));
    const store = f.stores.get(id) ?? assert.fail("missing event");
    const actor = await run(f.env, loadEventActor(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), OFFICER));

    assert.ok(!(actor instanceof Response));
    const transition = store.transition.bind(store);
    let calls = 0;

    store.transition = (...args) => {
      calls += 1;
      const saved = transition(...args);

      assert.ok("event" in saved);

      if (calls === 1) throw new Error("Lost cancellation reply");

      return saved;
    };

    const cancel = () => run(f.env, handleEventApi(new Request(`https://tiger.test/events/api/events/${id}/cancel`, { method: "POST" }),
      f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW, { actor, csrfToken: "checked", surface }));

    const lost = await cancel();

    assert.equal(lost.status, 503);
    assert.deepEqual(await lost.json(), { error: "The cancellation could not be confirmed." });
    const retry = await cancel();

    assert.equal(retry.status, 200);
    assert.equal(Schema.decodeUnknownSync(Schema.Struct({ status: Schema.String }))(await retry.json()).status, "cancelled");
    assert.equal(store.read()?.version, 2);
  }
});

test("website publish and cancel refuse a channel move after the access check", async () => {
  for (const action of ["publish", "cancel"]) {
    const f = app();

    await f.login(OFFICER);
    const id = await createdId(await f.request("/events/api/events", "POST", { ...settings(), status: action === "publish" ? "draft" : "published" }));
    const store = f.stores.get(id) ?? assert.fail("missing event");
    const before = store.read() ?? assert.fail("missing snapshot");
    const transition = store.transition.bind(store);

    store.transition = (...args) => {
      store.moveChannel(PRIVATE_CHANNEL, NOW);

      return transition(...args);
    };

    assert.equal((await f.request(`/events/api/events/${id}/${action}`, "POST", {}))?.status, 409);
    assert.equal(store.read()?.status, before.status);
    assert.equal(store.read()?.version, before.version + 1);
  }
});

test("lost channel access returns 404 for event reads, signup and both edit paths without changing the stored event", async () => {
  const f = app();
  f.state.guildOwner = MEMBER;
  await f.login(OFFICER);
  const id = await createdId(await f.request("/events/api/events", "POST", { ...settings(), channelId: PRIVATE_CHANNEL }));
  assert.equal((await f.request(`/events/api/events/${id}`))?.status, 200);
  f.state.privateVisible = false;

  assert.equal((await f.request(`/events/api/events/${id}`))?.status, 404);
  assert.equal((await f.request(`/events/api/events/${id}/signup`, "POST", { optionId: "tank" }))?.status, 404);
  assert.equal((await f.request(`/events/api/events/${id}`, "PATCH", { ...settings(), channelId: PRIVATE_CHANNEL, title: "Changed", expectedVersion: 1 }))?.status, 404);
  assert.equal((await f.request(`/events/api/dungeons/${id}`, "PATCH", { ...runDetails(), title: "Changed", expectedVersion: 1 }))?.status, 404);
  assert.equal((await f.request(`/events/api/events/${id}/publish`, "POST", {}))?.status, 404);
  assert.equal((await f.request(`/events/api/events/${id}/cancel`, "POST", {}))?.status, 404);
  assert.equal(Schema.decodeUnknownSync(Schema.Struct({ events: Schema.Array(Schema.Unknown) }))(await (await f.request("/events/api/events"))?.json()).events.length, 0);
  assert.equal(f.stores.get(id)?.read()?.title, settings().title);
  assert.equal(f.stores.get(id)?.read()?.attendees.length, 0);
});


test("dungeon thread access is checked before saving and again for a creation retry", async () => {
  const f = app();
  await f.login(OFFICER);
  f.state.botCanThread = false;
  assert.equal((await f.request("/events/api/dungeons", "POST", runDetails()))?.status, 403);
  assert.equal(f.stores.size, 0);
  assert.equal(f.database.prepare("SELECT count(*) AS count FROM event_index").get()?.count, 0);
  f.state.botCanThread = true;
  assert.equal((await f.request("/events/api/dungeons", "POST", runDetails()))?.status, 201);
  f.state.botCanThread = false;
  assert.equal((await f.request("/events/api/dungeons", "POST", runDetails()))?.status, 403);
  assert.equal(f.stores.size, 1);
});

test("old dungeon thread flags normalize without changing creation keys or signups", () => {
  const { store, db } = sqlStore();

  const input = decodeEventInput({ ...settings(), kind: "dungeon", capacity: 5, options: [
    { id: "tank", label: "Tank", capacity: 1 }, { id: "healer", label: "Healer", capacity: 1 }, { id: "dps", label: "DPS", capacity: 3 },
  ], reminderMinutes: [] });

  store.create("abcdef0123456789", input, OFFICER, NOW);
  store.signup(MEMBER, "Member", "tank", NOW);
  const saved = store.read();
  assert.ok(saved);
  const legacy = { ...input, createThread: false };
  db.prepare("UPDATE event_state SET snapshot = ?, initial_input = ? WHERE id = 1").run(JSON.stringify({ ...saved, createThread: false }), JSON.stringify(legacy));
  const retried = eventOf(store.create(saved.id, input, OFFICER, NOW));
  assert.equal(retried.createThread, true);
  assert.equal(retried.id, saved.id);
  assert.equal(retried.version, saved.version);
  assert.deepEqual(retried.attendees, saved.attendees);
  assert.equal(decodeEventInput(legacy).createThread, true);
  assert.equal(decodeEventInput(settings()).createThread, false);
});

test("failed assets, non-HTML assets and HEAD preserve their response without initial data", async () => {
  const f = app();
  await f.login();
  const marker = '<script type="application/json" data-events-bootstrap></script>';

  for (const [status, type, method] of [[404, "text/html", "GET"], [200, "text/plain", "GET"], [200, "text/html", "HEAD"]] as const) {
    f.env.ASSETS.fetch = async request => {
      for (const name of ["If-None-Match", "If-Modified-Since", "Range"]) assert.equal(request.headers.has(name), false);

      return new Response(method === "HEAD" ? null : marker, { status, headers: { "Content-Type": type, ETag: '"static"' } });
    };

    const headers = { Cookie: `tt_event_session=${SESSION}`, "If-None-Match": "*", "If-Modified-Since": "Wed, 31 Dec 2099 23:59:59 GMT", Range: "bytes=0-10" };
    const response = await run(f.env, handleEventRequest(new Request("https://tiger.test/events", { method, headers }), f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), () => new Date(NOW)));
    assert.equal(response?.status, status);
    assert.equal(await response?.text(), method === "HEAD" ? "" : marker);
    assert.equal(response?.headers.get("ETag"), null);
    assert.equal(response?.headers.get("Cache-Control"), "private, no-store");
  }
});


test("battleground creation fixes the player policy, preserves retries, and promotes FIFO after capacity edits", async () => {
  const f = app();
  await f.login();
  const details = { ...runDetails(), capacity: 1 };
  const id = await createdId(await f.request("/events/api/battlegrounds", "POST", details));
  const store = f.stores.get(id);
  assert.ok(store);
  assert.equal(store.read()?.kind, "battleground");
  assert.equal(store.read()?.createThread, true);
  assert.equal(store.read()?.channelId, CHANNEL);
  assert.deepEqual(store.read()?.options.map(option => [option.id, option.label, option.capacity]), [["player", "Player", null]]);
  store.signup(MEMBER, "First", "player", NOW);
  store.signup(OFFICER, "Second", "player", NOW);
  store.signup(BOT, "Third", "player", NOW);
  assert.equal(store.read()?.attendees[1]?.status, "waiting");
  assert.equal((await f.request("/events/api/battlegrounds", "POST", details))?.status, 201);
  assert.equal(store.read()?.attendees.length, 3);
  const edit = await f.request(`/events/api/battlegrounds/${id}`, "PATCH", { ...details, capacity: 2, expectedVersion: store.read()?.version ?? 0 });
  assert.equal(edit?.status, 200);
  assert.deepEqual(store.read()?.attendees.map(attendee => attendee.status), ["confirmed", "confirmed", "waiting"]);
  assert.equal((await f.request(`/events/api/dungeons/${id}`, "PATCH", { ...runDetails(), expectedVersion: store.read()?.version ?? 0 }))?.status, 404);

  for (const invalid of [{ ...details, capacity: 0 }, { ...details, capacity: 41 }, { ...details, capacity: 1.5 }, { ...details, channelId: PRIVATE_CHANNEL }, { ...details, createThread: false }]) {
    assert.equal((await f.request("/events/api/battlegrounds", "POST", invalid))?.status, 400);
  }

  await f.login(BOT);
  assert.equal((await f.request(`/events/api/battlegrounds/${id}`, "PATCH", { ...details, expectedVersion: store.read()?.version ?? 0 }))?.status, 403);
  assert.equal((await f.request(`/events/api/events/${id}/cancel`, "POST"))?.status, 403);
  await f.login();
  assert.equal((await f.request(`/events/api/events/${id}/cancel`, "POST"))?.status, 200);
});

function activity(f: ReturnType<typeof app>) {
  const env = { ...f.env, DISCORD_ACTIVITY_MODE: "configured" };
  const origin = `https://${BOT}.discordsays.com`;
  const state = { token: "", csrf: "" };

  return { env, origin, state,
    async request(path: string, method = "GET", content?: Schema.Json, overrides: Record<string, string> = {}, at = NOW) {
      const headers = new Headers({ Origin: origin, "Content-Type": "application/json", "Idempotency-Key": "activity-create-key-0001", ...overrides });

      if (state.token && !headers.has("Authorization")) headers.set("Authorization", `Bearer ${state.token}`);

      if (state.csrf && !headers.has("X-CSRF-Token")) headers.set("X-CSRF-Token", state.csrf);
      const init: RequestInit = { method, headers };

      if (content !== undefined) init.body = JSON.stringify(content);

      return runPrepared(env, prepareActivityRequest(new Request(`https://tiger.test${path}`, init), env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), () => new Date(at)));
    },
  };
}

const activitySessionReply = Schema.Struct({ sessionToken: Schema.String, discordAccessToken: Schema.String, expiresAt: Schema.String, bootstrap: Schema.Struct({ session: Schema.Struct({ openRosters: Schema.optional(Schema.Boolean), canManageRosters: Schema.optional(Schema.Boolean), memberId: Schema.String, canManage: Schema.Boolean, csrfToken: Schema.String }), events: Schema.Array(Schema.Json), google: Schema.Null }) });

async function connectActivity(a: ReturnType<typeof activity>) {
  const attempt = Schema.decodeUnknownSync(Schema.Struct({ attempt: Schema.String }))(await (await a.request("/activity/api/attempt", "POST", {}))?.json()).attempt;
  const response = await a.request("/activity/api/session", "POST", { attempt, code: "synthetic-code" });
  assert.equal(response?.status, 200);
  const session = Schema.decodeUnknownSync(activitySessionReply)(await response?.json());
  a.state.token = session.sessionToken;
  a.state.csrf = session.bootstrap.session.csrfToken;

  return { attempt, session };
}

test("Activity exchange is one-use, hashed, guild-checked and separate from website cookie sessions", async () => {
  const f = app();
  await f.login();
  const a = activity(f);
  const { attempt, session } = await connectActivity(a);
  assert.equal(session.bootstrap.session.memberId, MEMBER);
  assert.equal(session.bootstrap.session.canManage, false);
  assert.equal(session.expiresAt, "2026-11-02T18:30:00.000Z");
  assert.equal(f.database.prepare("SELECT token_hash FROM event_activity_sessions").get()?.["token_hash"], await applicationDigest(session.sessionToken));
  assert.equal(f.database.prepare("SELECT count(*) AS n FROM event_activity_attempts").get()?.["n"], 0);
  assert.equal((await a.request("/activity/api/session", "POST", { attempt, code: "synthetic-code" }))?.status, 401);
  const reply = await a.request("/activity/events/api/bootstrap");
  assert.equal(reply?.status, 200);
  assert.equal(reply?.headers.get("Cache-Control"), "private, no-store");
  assert.equal(reply?.headers.get("Vary"), "Authorization, Origin");
  assert.equal(reply?.headers.has("Set-Cookie"), false);
  const unauthenticated = activity(f);
  assert.equal((await unauthenticated.request("/activity/events/api/session", "GET", undefined, { Cookie: `tt_event_session=${SESSION}` }))?.status, 401);
  assert.equal((await run(f.env, handleEventRequest(new Request("https://tiger.test/events/api/session", { headers: { Authorization: `Bearer ${session.sessionToken}` } }), f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), () => new Date(NOW))))?.status, 401);
  assert.equal((await a.request("/activity/events/api/google"))?.status, 404);
  assert.equal((await a.request("/activity/events/auth/login"))?.status, 404);
  assert.equal((await a.request("/activity/apply"))?.status, 404);
  assert.equal((await a.request("/activity/%2fapply"))?.status, 400);
  assert.equal((await a.request("/activity/events/api/session", "GET", undefined, {}, "2026-11-02T18:31:00.000Z"))?.status, 401);
});

test("Activity writes require exact proxy Origin and a separate session-bound CSRF purpose", async () => {
  const f = app();
  const a = activity(f);
  await connectActivity(a);

  for (const Origin of ["", "https://tiger.test", "https://evil.test", `https://${BOT}.discordsays.com.evil.test`]) {
    assert.equal((await a.request("/activity/api/attempt", "POST", {}, { Origin }))?.status, 403);
    assert.equal((await a.request("/activity/events/api/battlegrounds", "POST", { ...runDetails(), capacity: 10 }, { Origin }))?.status, 403);
  }

  const websiteCsrf = await applicationSignatures(SECRET).sign("csrf", `events:${a.state.token}`);
  assert.equal((await a.request("/activity/events/api/battlegrounds", "POST", { ...runDetails(), capacity: 10 }, { "X-CSRF-Token": websiteCsrf }))?.status, 403);
  assert.equal((await a.request("/activity/events/api/battlegrounds", "POST", { ...runDetails(), capacity: 10 }))?.status, 201);
  assert.equal((await a.request("/activity/api/logout", "POST", {}))?.status, 200);
  assert.equal((await a.request("/activity/events/api/session"))?.status, 401);
});

test("Activity checks current membership, pending screening and channel access on protected calls", async () => {
  const f = app();
  const a = activity(f);
  await connectActivity(a);
  f.state.membership = 404;
  assert.equal((await a.request("/activity/events/api/session"))?.status, 403);
  f.state.membership = 200;
  assert.equal((await a.request("/activity/events/api/session"))?.status, 401);
  await connectActivity(a);
  f.state.pending = true;
  assert.equal((await a.request("/activity/events/api/session"))?.status, 403);
  f.state.pending = false;
  await connectActivity(a);
  const id = await createdId(await a.request("/activity/events/api/battlegrounds", "POST", { ...runDetails(), capacity: null }));
  f.state.roles = false;
  assert.equal((await a.request(`/activity/events/api/events/${id}`))?.status, 503);
});

test("Activity attempts reject malformed, expired and excessive exchange requests", async () => {
  const f = app();
  const a = activity(f);
  assert.equal((await a.request("/activity/api/attempt", "POST", { memberId: MEMBER }))?.status, 400);
  const attempt = Schema.decodeUnknownSync(Schema.Struct({ attempt: Schema.String }))(await (await a.request("/activity/api/attempt", "POST", {}))?.json()).attempt;
  f.database.prepare("UPDATE event_activity_attempts SET expires_at = ?").run(NOW);
  assert.equal((await a.request("/activity/api/session", "POST", { attempt, code: "synthetic-code" }))?.status, 401);
  assert.equal((await a.request("/activity/api/session", "POST", { attempt, code: "x".repeat(9000) }))?.status, 400);
  assert.equal((await a.request("/activity/api/session", "POST", { attempt, code: "synthetic-code", memberId: MEMBER }))?.status, 400);

  for (let index = 0; index < 99; index++) assert.equal((await a.request("/activity/api/attempt", "POST", {}))?.status, 200);
  assert.equal((await a.request("/activity/api/attempt", "POST", {}))?.status, 429);
});


test("Activity exchanges consume one attempt atomically and reject forged identity fields", async () => {
  const f = app();
  const a = activity(f);
  const attempt = Schema.decodeUnknownSync(Schema.Struct({ attempt: Schema.String }))(await (await a.request("/activity/api/attempt", "POST", {}))?.json()).attempt;
  const replies = await Promise.all([a.request("/activity/api/session", "POST", { attempt, code: "synthetic-code" }), a.request("/activity/api/session", "POST", { attempt, code: "synthetic-code" })]);
  assert.deepEqual(replies.map(response => response?.status).toSorted(), [200, 401]);
  assert.equal(f.database.prepare("SELECT count(*) AS n FROM event_activity_sessions").get()?.["n"], 1);
  assert.equal((await a.request("/activity/events/api/session", "GET", undefined, { Authorization: "Bearer malformed" }))?.status, 401);
});

test("Activity observes officer and private-channel access loss on the next request", async () => {
  const f = app();
  f.state.guildOwner = BOT;
  f.state.actor = OFFICER;
  await f.login(OFFICER);
  const id = await createdId(await f.request("/events/api/events", "POST", { ...settings(), channelId: PRIVATE_CHANNEL }));
  const a = activity(f);
  const connected = await connectActivity(a);
  assert.equal(connected.session.bootstrap.session.canManage, true);
  assert.equal((await a.request(`/activity/events/api/events/${id}`))?.status, 200);
  f.state.privateVisible = false;
  assert.equal((await a.request(`/activity/events/api/events/${id}`))?.status, 404);
  assert.equal((await a.request(`/activity/events/api/events/${id}/signup`, "POST", { optionId: "tank" }))?.status, 404);
  f.state.officerRole = false;
  const current = Schema.decodeUnknownSync(Schema.Struct({ canManage: Schema.Boolean }))(await (await a.request("/activity/events/api/session"))?.json());
  assert.equal(current.canManage, false);
  assert.equal((await a.request("/activity/events/api/events", "POST", settings()))?.status, 403);
});

test("a departed member can revoke an Activity token and leave the website session intact", async () => {
  const f = app();
  await f.login();
  const a = activity(f);
  await connectActivity(a);
  f.state.membership = 404;
  assert.equal((await a.request("/activity/api/logout", "POST", {}))?.status, 200);
  assert.equal(f.database.prepare("SELECT count(*) AS n FROM event_activity_sessions").get()?.["n"], 0);
  assert.equal(f.database.prepare("SELECT count(*) AS n FROM event_sessions").get()?.["n"], 1);
});


test("run deletion requires current ownership, cancellation, CSRF and the current version", async () => {
  const f = app();
  await f.login();
  const created = await f.request("/events/api/dungeons", "POST", runDetails());
  const event = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(await created?.json());
  const path = `/events/api/events/${event.id}`;
  assert.equal((await f.request(path, "DELETE", { expectedVersion: 1 }))?.status, 409);
  const cancelled = eventOf(f.stores.get(event.id)?.transition("cancelled", NOW) ?? { error: "Missing", status: 404 });
  assert.equal((await f.request(path, "DELETE", { expectedVersion: cancelled.version }, false))?.status, 403);
  assert.equal((await f.request(path, "DELETE", { expectedVersion: 1 }))?.status, 409);
  assert.equal((await f.request(path, "DELETE", { expectedVersion: cancelled.version, extra: true }))?.status, 400);
  await f.login(BOT);
  assert.equal((await f.request(path, "DELETE", { expectedVersion: cancelled.version }))?.status, 403);
  await f.login();
  f.state.membership = 404;
  assert.equal((await f.request(path, "DELETE", { expectedVersion: cancelled.version }))?.status, 403);
  f.state.membership = 200;
  assert.equal((await f.request(path, "DELETE", { expectedVersion: cancelled.version }))?.status, 200);
  assert.equal((await f.request(path))?.status, 404);
  assert.equal(f.database.prepare("SELECT count(*) AS count FROM event_index WHERE id = ?").get(event.id)?.count, 0);
  assert.equal((await f.request("/events/api/dungeons", "POST", runDetails()))?.status, 410);
  assert.equal(f.database.prepare("SELECT count(*) AS count FROM event_index WHERE id = ?").get(event.id)?.count, 0);
});

test("an officer can delete a cancelled run but calendar mappings and general events refuse deletion", async () => {
  const f = app();
  await f.login();
  const created = await f.request("/events/api/dungeons", "POST", runDetails());
  const event = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(await created?.json());
  const cancelled = eventOf(f.stores.get(event.id)?.transition("cancelled", NOW) ?? { error: "Missing", status: 404 });
  await f.login(OFFICER);
  f.database.prepare("INSERT INTO event_calendar_connections (member_id, connection_id, credentials, expires_at, connected_at) VALUES (?, 'test', 'synthetic', ?, ?)").run(MEMBER, NOW, NOW);
  f.database.prepare("INSERT INTO event_calendar_sync (member_id, calendar_id, event_id, google_event_id) VALUES (?, 'calendar', ?, 'copy')").run(MEMBER, event.id);
  assert.equal((await f.request(`/events/api/events/${event.id}`, "DELETE", { expectedVersion: cancelled.version }))?.status, 409);
  assert.equal(f.stores.get(event.id)?.deletion(), null);
  f.database.prepare("DELETE FROM event_calendar_sync WHERE event_id = ?").run(event.id);
  assert.equal((await f.request(`/events/api/events/${event.id}`, "DELETE", { expectedVersion: cancelled.version }))?.status, 200);
  const general = await f.request("/events/api/events", "POST", settings());
  const saved = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(await general?.json());
  const ended = eventOf(f.stores.get(saved.id)?.transition("cancelled", NOW) ?? { error: "Missing", status: 404 });
  assert.equal((await f.request(`/events/api/events/${saved.id}`, "DELETE", { expectedVersion: ended.version }))?.status, 409);
});

test("removal survives store reopen, rejects mutation and purges private data while retaining a tombstone", () => {
  const { store, sql } = sqlStore();
  const input = decodeEventInput({ ...settings(), kind: "dungeon", capacity: 5, reminderMinutes: [], options: [{ id: "tank", label: "Tank", capacity: 1 }, { id: "healer", label: "Healer", capacity: 1 }, { id: "dps", label: "DPS", capacity: 3 }], createThread: true });
  store.create("abcd0123456789ab", input, MEMBER, NOW);
  store.signup(MEMBER, "Private name", "tank", NOW);
  const cancelled = eventOf(store.transition("cancelled", NOW));
  assert.deepEqual(store.beginRemoval(cancelled.version), { pending: true });
  const reopened = new EventStore(sql);
  assert.equal(reopened.deletion(), "pending");
  assert.equal("error" in reopened.edit(input, cancelled.version, NOW), true);
  assert.equal("error" in reopened.signup(MEMBER, "Private name", null, NOW), true);
  assert.equal("error" in reopened.transition("cancelled", NOW), true);
  reopened.savePostRef("event:abcd0123456789ab:card", `${CHANNEL}:900000000000000001`);
  reopened.finishRemoval();
  const complete = new EventStore(sql);
  assert.equal(complete.read(), null);
  assert.equal(complete.deletion(), "complete");
  assert.deepEqual(complete.beginRemoval(cancelled.version), { removed: true });
  assert.equal("error" in complete.create("abcd0123456789ab", input, MEMBER, NOW), true);
  assert.deepEqual(complete.postRefs(""), []);
  assert.equal(sql.exec<{ count: number }>("SELECT count(*) AS count FROM event_state").toArray()[0]?.count, 0);
});

test("a signed withdrawal in the old channel points to the current event and leaves the signup intact", async () => {
  const f = app();
  const id = "abcdef0123456789";
  const object = f.env.EVENT_OBJECT?.getByName(id);

  assert.ok(object);
  await object.create(id, settings(), OFFICER, NOW);
  await object.signup(MEMBER, "Member", "tank", NOW, []);
  const customId = await signCommandId("event", "w", id, SECRET);
  const reply = await runPrepared(f.env, prepareEventComponent({ actorId: MEMBER, customId, channelId: "300000000000000099", token: "synthetic", id: "synthetic", type: 3, values: new Map(), selectedValues: [], messageId: null }, f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW));

  assert.ok(reply);
  assert.ok(JSON.stringify(await reply.json()).includes(`https://tiger.test/events?event=${id}`));
  assert.equal((await object.read())?.attendees[0]?.memberId, MEMBER);
});

function lastQuestion(pi: ReturnType<typeof assistantPi>) {
  const turns = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ content: Schema.String })))(JSON.parse(pi.started.at(-1)?.prompt ?? "[]"));

  return turns.at(-1)?.content ?? "{}";
}

function rosterControls(payload: string) {
  return Schema.decodeUnknownSync(Schema.Struct({
    message: Schema.Struct({ components: Schema.Array(Schema.Struct({ components: Schema.Array(Schema.Struct({ custom_id: Schema.String, label: Schema.String })) })) }),
  }))(JSON.parse(payload)).message.components.flatMap(row => row.components);
}

function rosterFixture() {
  const f = app();
  const sent: string[] = [];

  const env = Object.assign(f.env, {
    JOBS: { async send(job: { id: string }) { sent.push(job.id); } },
    DISCORD_CHIEF_OF_STAFF_CHANNEL_ID: PRIVATE_CHANNEL, DISCORD_OFFICERS_CHANNEL_ID: CHANNEL, DISCORD_ACTIVITY_MODE: "ready",
  });

  f.database.exec(`
    INSERT INTO members (id, display_name, rank, joined_at) VALUES ('${MEMBER}', 'Example', 'raider', '${NOW}');
    INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main)
      VALUES (1, '${MEMBER}', 'Juniper', 'Reed', 'druid', 'restoration', 'healer', 1),
             (2, '${OFFICER}', 'Brook', 'Vale', 'mage', 'frost', 'ranged', 1);
    INSERT INTO raids (id, title, instance, starts_at, ends_at, size, is_optional) VALUES
      (1, 'Amber Tower', 'Tower', '2026-11-12T02:00:00.000Z', '2026-11-12T04:00:00.000Z', 10, 0),
      (2, 'Tower', 'Tower', '2026-11-12T02:00:00.000Z', '2026-11-12T04:00:00.000Z', 20, 1);
  `);

  return { ...f, env, sent };
}

async function pressRoster(f: Pick<ReturnType<typeof rosterFixture>, "env" | "transport">, customId: string, press: { readonly actorId?: string; readonly id?: string; readonly type?: 3 | 5; readonly values?: ReadonlyMap<string, string> } = {}) {
  const { actorId = OFFICER, id = "press", type = 3, values = new Map<string, string>() } = press;

  return runPrepared(f.env, prepareRaidCommandComponent({ actorId, id, type, token: "test", customId, channelId: PRIVATE_CHANNEL, messageId: null, values, selectedValues: [] },
    { env: f.env, transport: withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), now: NOW, context: { waitUntil() {} } }));
}

const rosterView = Schema.Struct({
  revision: Schema.String, source: Schema.String, needsProposal: Schema.Boolean, seats: Schema.Array(Schema.Struct({ id: Schema.Finite, group: Schema.NullOr(Schema.Finite), role: Schema.String })),
  players: Schema.Array(Schema.Struct({ id: Schema.Finite, blocked: Schema.NullOr(Schema.String) })),
});

test("Roster choices use the named crew first, then one shared signup crew for official raids", async t => {
  const f = rosterFixture();

  t.after(() => f.database.close());
  await f.login(OFFICER);
  f.database.exec(`
    UPDATE members SET crew = 'onyx' WHERE id = '${MEMBER}';
    UPDATE members SET crew = 'amber' WHERE id = '${OFFICER}';
    INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES
      (1, '${MEMBER}', 1, 'late', '${NOW}'), (2, '${MEMBER}', 1, 'in', '${NOW}'),
      (1, '${OFFICER}', 2, 'out', '${NOW}');
  `);

  const crews = async () => {
    const response = await f.request("/events/api/rosters");

    return Schema.decodeUnknownSync(Schema.Struct({ raids: Schema.Array(Schema.Struct({ crew: Schema.NullOr(Schema.String) })) }))(await response?.json()).raids.map(item => item.crew);
  };

  assert.deepEqual(await crews(), ["amber", null]);
  f.database.exec("UPDATE raids SET title = 'Tower' WHERE id = 1");
  assert.deepEqual(await crews(), ["onyx", null]);
  const pi = assistantPi(answerJson("Onyx"));
  Object.assign(f.env, { PI_AGENT: pi.service });
  const path = "/events/api/rosters/1";
  const { revision, seats } = Schema.decodeUnknownSync(rosterView)(await (await f.request(path))?.json());
  const reply = await f.request(path + "/assistant", "POST", { revision, seats, message: "Which crew?", history: [] });

  assert.equal(reply?.status, 200);
  const [turn] = Schema.decodeUnknownSync(Schema.Tuple([Schema.Struct({ content: Schema.String })]))(JSON.parse(String(pi.started[0]?.prompt)));
  const question = Schema.decodeUnknownSync(Schema.Struct({ context: Schema.Struct({ raid: Schema.Struct({ crew: Schema.String }) }) }))(JSON.parse(turn.content));

  assert.equal(question.context.raid.crew, "onyx");
  f.database.exec(`UPDATE signups SET state = 'reserve' WHERE member_id = '${OFFICER}'`);
  assert.deepEqual(await crews(), [null, null]);
});

test("Events saves one private proposal, and Discord Confirm applies the groups only to that raid", async t => {
  const f = rosterFixture();

  t.after(() => f.database.close());
  await f.login();
  assert.equal((await f.request("/events/api/rosters"))?.status, 403);
  await f.login(OFFICER);
  f.database.exec("UPDATE raids SET event_id = printf('19%014d', id)");
  const list = await f.request("/events/api/rosters");

  assert.equal(list?.headers.get("Cache-Control"), "private, no-store");
  assert.deepEqual(Schema.decodeUnknownSync(Schema.Struct({ raids: Schema.Array(Schema.Struct({ id: Schema.Finite, eventId: Schema.String, crew: Schema.NullOr(Schema.String), optional: Schema.Boolean })) }))(await list?.json()).raids,
    [{ id: 1, eventId: "1900000000000001", crew: "amber", optional: false }, { id: 2, eventId: "1900000000000002", crew: null, optional: true }]);
  const path = "/events/api/rosters/1";
  const read = async () => Schema.decodeUnknownSync(rosterView)(await (await f.request(path))?.json());
  const initial = await read();
  const seats = [{ id: 1, group: 2, role: "tank" }, { id: 2, group: null, role: "ranged" }];
  const payload = { revision: initial.revision, seats };

  assert.equal((await f.request(path, "POST", payload, false))?.status, 403);
  assert.equal((await f.request(path, "POST", payload))?.status, 200);
  assert.equal((await f.request(path, "POST", payload))?.status, 200);
  assert.equal((await f.request(path, "POST", { ...payload, seats: seats.slice(0, 1) }))?.status, 409);
  assert.equal(f.sent.length, 1);
  const draft = await read();

  assert.equal(draft.source, "draft");
  assert.deepEqual(draft.seats, seats);
  assert.equal(draft.needsProposal, false);
  assert.equal(f.database.prepare("SELECT count(*) AS n FROM signups").get()?.["n"], 0);
  const job = f.database.prepare("SELECT payload FROM jobs WHERE id = ?").get(f.sent[0] ?? "");
  const card = Schema.decodeUnknownSync(Schema.Struct({ channel_id: Schema.String, message: Schema.Struct({ components: Schema.Array(Schema.Struct({ components: Schema.Array(Schema.Struct({ custom_id: Schema.String })) })) }) }))(JSON.parse(String(job?.["payload"])));

  assert.equal(card.channel_id, PRIVATE_CHANNEL);
  assert.match(String(job?.["payload"]), /Group 2/u);
  const customId = card.message.components[0]?.components[1]?.custom_id ?? assert.fail("missing Confirm");

  const ready = card.message.components[0]?.components[2]?.custom_id ?? assert.fail("missing Readiness");

  const click = async (id: string, actorId = OFFICER) => {
    const result = await pressRoster(f, id, { actorId });

    return Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({
      content: Schema.String, flags: Schema.Literal(64),
      embeds: Schema.optional(Schema.Array(Schema.Struct({ description: Schema.String }))),
      components: Schema.optional(Schema.Array(Schema.Struct({ components: Schema.Array(Schema.Struct({ custom_id: Schema.String, label: Schema.String })) }))),
    }) }))(await result?.json()).data;
  };

  assert.match(String(job?.["payload"]), /Missing raid buffs/u);
  assert.match(String(job?.["payload"]), /Reserves/u);
  assert.match((await click(ready, MEMBER)).content, /Only current officers/u);
  const report = await click(ready);

  assert.match(report.embeds?.[0]?.description ?? "", /Group 2.*No healer/u);
  const buffs = report.components?.[0]?.components[0] ?? assert.fail("missing group buffs");

  assert.equal(buffs.label, "Group buffs");
  assert.match((await click(buffs.custom_id)).embeds?.[0]?.description ?? "", /Group 2.*19 buffs/u);
  assert.equal(f.database.prepare("SELECT count(*) AS n FROM signups").get()?.["n"], 0);
  assert.match((await click(customId)).content, /Roster confirmed/u);
  const sync = (await click(ready)).components?.[0]?.components[1] ?? assert.fail("missing sync");

  assert.equal(sync.label, "Addon sync");
  assert.match((await click(sync.custom_id)).embeds?.[0]?.description ?? "", /No receipt yet/u);
  assert.match((await click(sync.custom_id, MEMBER)).content, /Only current officers/u);
  assert.equal((await read()).source, "confirmed");
  assert.equal((await read()).needsProposal, false);
  assert.deepEqual(f.database.prepare("SELECT raid_id, state, raid_group FROM signups ORDER BY character_id").all().map(row => ({ ...row })),
    [{ raid_id: 1, state: "in", raid_group: 2 }, { raid_id: 1, state: "reserve", raid_group: null }]);
  f.database.exec("UPDATE signups SET raid_group = NULL WHERE raid_id = 1");
  assert.match((await click(sync.custom_id)).embeds?.[0]?.description ?? "", /signups changed/u);
  assert.equal((await read()).needsProposal, true, "auto-filled groups can be saved without a dummy move");
  f.database.exec("UPDATE raid_roster_proposals SET status = 'superseded' WHERE raid_id = 1");
  assert.match((await click(ready)).content, /out of date/u);
  assert.match((await click(sync.custom_id)).content, /out of date/u);
});

test("both officer channels launch the roster Activity once, and optional seats require a signup", async t => {
  const f = rosterFixture();

  t.after(() => f.database.close());
  await run(f.env, queueRosterLaunchers(f.env, NOW));
  await run(f.env, queueRosterLaunchers(f.env, NOW));
  assert.equal(f.sent.length, 2);
  const jobs = f.database.prepare("SELECT json_extract(payload, '$.channel_id') AS channel, json_extract(payload, '$.message.components[0].components[0].custom_id') AS button FROM jobs").all();

  assert.deepEqual(new Set(jobs.map(j => j["channel"])), new Set([CHANNEL, PRIVATE_CHANNEL]));
  const launch = await runPrepared(f.env, prepareEventComponent({ id: "launch", type: 3, actorId: OFFICER, guildId: GUILD, channelId: CHANNEL, messageId: null, token: "test", selectedValues: [], values: new Map(), customId: String(jobs[0]?.["button"]) }, f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW));

  assert.deepEqual(await launch?.json(), { type: 12 });
  f.state.actor = OFFICER;
  const a = activity(f);

  assert.equal((await connectActivity(a)).session.bootstrap.session.openRosters, true);
  const path = "/activity/events/api/rosters/2";
  const view = Schema.decodeUnknownSync(rosterView)(await (await a.request(path))?.json());

  assert.ok(view.players.every(player => player.blocked === "Signup required"));
  assert.equal((await a.request(path, "POST", { revision: view.revision, seats: [{ id: 1, group: 1, role: "tank" }] }))?.status, 409);
  assert.equal(f.database.prepare("SELECT count(*) AS n FROM raid_roster_proposals").get()?.["n"], 0);
  assert.equal((await connectActivity(a)).session.bootstrap.session.openRosters, undefined);
});

test("roster editor offers the new signup character when an older draft has another character", async t => {
  const f = rosterFixture();
  t.after(() => f.database.close());
  await f.login(OFFICER);
  f.database.exec("UPDATE characters SET class = 'shaman', spec = 'restoration' WHERE id = 1");
  const path = "/events/api/rosters/1";
  const read = async () => Schema.decodeUnknownSync(rosterView)(await (await f.request(path))?.json());
  const seats = [{ id: 1, group: 1, role: "tank" }];

  assert.equal((await f.request(path, "POST", { revision: (await read()).revision, seats }))?.status, 200);
  f.database.exec(`
    INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main)
      VALUES (3, '${MEMBER}', 'Willow', 'Branch', 'mage', 'frost', 'ranged', 0);
    INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, '${MEMBER}', 3, 'in', '${NOW}');
  `);
  const changed = await read();
  assert.ok(changed.players.some(player => player.id === 3 && player.blocked === null));
  assert.ok(!changed.players.some(player => player.id === 1));
  assert.equal((await f.request(path, "POST", { revision: changed.revision, seats: [{ id: 3, group: 2, role: "ranged" }] }))?.status, 200);
});

test("only serving officers can open, read or save rosters on either Events surface", async t => {
  const f = rosterFixture();
  t.after(() => f.database.close());
  const rights = Schema.Struct({ canManage: Schema.Boolean, canManageRosters: Schema.optional(Schema.Boolean) });
  const readRights = async () => Schema.decodeUnknownSync(rights)(await (await f.request("/events/api/session"))?.json());
  const a = activity(f);

  const denied = async () => {
    for (const path of ["rosters", "rosters/1"]) {
      assert.equal((await f.request("/events/api/" + path))?.status, 403);
      assert.equal((await a.request("/activity/events/api/" + path))?.status, 403);
    }

    assert.equal((await f.request("/events/api/rosters/1", "POST", {}))?.status, 403);
    assert.equal((await a.request("/activity/events/api/rosters/1", "POST", {}))?.status, 403);
    assert.equal((await f.request("/events/api/bootstrap"))?.status, 200);
    assert.equal((await a.request("/activity/events/api/bootstrap"))?.status, 200);
  };

  await f.login();
  await connectActivity(a);
  await denied();
  f.state.guildOwner = MEMBER;
  assert.equal((await readRights()).canManage, true);
  assert.notEqual((await readRights()).canManageRosters, true);
  await denied();

  await f.login(OFFICER);
  f.state.actor = OFFICER;
  const connected = await connectActivity(a);
  assert.equal((await readRights()).canManageRosters, true);
  assert.equal(connected.session.bootstrap.session.canManageRosters, true);
  assert.equal((await a.request("/activity/events/api/rosters/1"))?.status, 200);

  f.state.officerRole = false;
  assert.notEqual((await readRights()).canManageRosters, true);
  await denied();
  f.state.officerRole = true;
  f.database.prepare("UPDATE members SET rank = 'raider' WHERE id = ?").run(OFFICER);
  assert.notEqual((await readRights()).canManageRosters, true);
  await denied();
  assert.equal(f.sent.length, 0);
});

const hasSeats = async (response: Response | null | undefined) => Schema.decodeUnknownSync(Schema.Struct({ seats: Schema.optional(Schema.Array(Schema.Json)) }))(await response?.json()).seats !== undefined;

function assistantPi(text: string, during?: () => void) {
  const started: BotRunRequest[] = [];

  let streamed = false;

  const service: PiBotService = {
    async startBot(input) {
      started.push(input);

      return { status: "accepted" };
    },
    async pollBot() {
      if (started.at(-1)?.streamReply && !streamed) {
        streamed = true;

        return { status: "running", calls: [], partial: text };
      }

      during?.();

      return { status: "done", text };
    },
    async completeBotTool() { return { status: "accepted" }; },
    async abortBot() { return true; },
  };

  return { service, started };
}

const answerJson = (reply: string, moves: { id: number; group: number }[] = [], remove: number[] = []) => JSON.stringify({ reply, moves, remove });

async function assistantFixture(text: string, during?: () => void) {
  const f = rosterFixture();
  const pi = assistantPi(text, during);

  Object.assign(f.env, { PI_AGENT: pi.service });
  await f.login(OFFICER);
  const path = "/events/api/rosters/1";
  const view = Schema.decodeUnknownSync(rosterView)(await (await f.request(path))?.json());
  const ask = (extra: Record<string, Schema.Json> = {}) => f.request(path + "/assistant", "POST", { revision: view.revision, seats: [{ id: 1, group: 1, role: "healer" }], message: "Balance this", history: [], ...extra });

  return { ...f, pi, view, ask };
}

const proposals = (f: { database: DatabaseSync }) => f.database.prepare("SELECT count(*) AS n FROM raid_roster_proposals").get()?.["n"];

test("roster assistant answers a question without seats and writes nothing", async t => {
  const f = await assistantFixture(answerJson("Add a tank before raid night."));

  t.after(() => f.database.close());
  const response = await f.ask({ history: [{ role: "user", text: "Hi" }, { role: "assistant", text: "Hello" }] });

  assert.equal(response?.status, 200);
  assert.deepEqual(await response?.json(), { reply: "Add a tank before raid night." });
  assert.equal(f.pi.started.length, 1);
  assert.deepEqual(f.pi.started[0]?.tools, []);
  assert.equal(f.pi.started[0]?.initialTool, undefined);
  assert.equal(f.pi.started[0]?.responseFormat?.["type"], "json_schema");
  const prompt = String(f.pi.started[0]?.prompt);

  assert.match(prompt, /Juniper Reed/u);
  assert.match(prompt, /raidMissing/u);
  assert.match(prompt, /Amber Tower/u);
  assert.doesNotMatch(prompt, /rank/u, "ranks stay out of the prompt");
  assert.equal(proposals(f), 0);
  assert.equal(f.sent.length, 0);
  assert.equal(f.database.prepare("SELECT count(*) AS n FROM signups").get()?.["n"], 0);
});

test("roster assistant returns the full seat list with a move and keeps manual seats", async t => {
  const f = await assistantFixture(answerJson("Brook goes to group 2.", [{ id: 2, group: 2 }]));

  t.after(() => f.database.close());
  const response = await f.ask();

  assert.deepEqual(await response?.json(), { reply: "Brook goes to group 2.", seats: [{ id: 1, group: 1, role: "healer" }, { id: 2, group: 2, role: "ranged" }] });

  const sent = await assistantFixture(answerJson("Reserve.", [{ id: 1, group: 0 }]));

  t.after(() => sent.database.close());
  assert.deepEqual(await (await sent.ask())?.json(), { reply: "Reserve.", seats: [{ id: 1, group: null, role: "healer" }] });

  const empty = await assistantFixture(answerJson("Seat Juniper.", [{ id: 1, group: 3 }]));

  t.after(() => empty.database.close());
  assert.equal((await empty.ask({ seats: [] }))?.status, 422, "group 3 does not exist in a ten player raid");

  const noop = await assistantFixture(answerJson("Already there.", [{ id: 1, group: 1 }]));

  t.after(() => noop.database.close());
  assert.deepEqual(await (await noop.ask())?.json(), { reply: "Already there." });
  const added = await assistantFixture(answerJson("Added.", [{ id: 1, group: 1 }]));

  t.after(() => added.database.close());
  assert.deepEqual(await (await added.ask({ seats: [] }))?.json(), { reply: "Added.", seats: [{ id: 1, group: 1, role: "healer" }] });
  const removed = await assistantFixture(answerJson("Dropped.", [], [1]));

  t.after(() => removed.database.close());
  assert.deepEqual(await (await removed.ask())?.json(), { reply: "Dropped.", seats: [] });
});

test("roster assistant refuses invalid, blocked, duplicate, unknown and malformed model answers", async t => {
  const cases = [
    answerJson("x", [{ id: 2, group: 2 }, { id: 2, group: 1 }]),
    answerJson("x", [{ id: 99, group: 1 }]),
    answerJson("x", [{ id: 2, group: 9 }]),
    answerJson("x", [{ id: 2, group: 2 }], [2]),
    answerJson("x", [], [2]),
    JSON.stringify({ reply: "x", moves: [{ id: 2, group: 2, role: "tank" }], remove: [] }),
    JSON.stringify({ reply: "x", moves: [{ id: 2, group: 2 }] }),
    "not json",
  ];

  for (const text of cases) {
    const f = await assistantFixture(text);

    t.after(() => f.database.close());
    const response = await f.ask();

    assert.ok([422, 503].includes(response?.status ?? 0), text);
    assert.equal(await hasSeats(response), false);
  }

  const blocked = await assistantFixture(answerJson("x", [{ id: 2, group: 2 }]));

  t.after(() => blocked.database.close());
  blocked.database.exec("INSERT INTO absences (member_id, from_date, to_date, created_at) VALUES ('" + OFFICER + "', '2026-11-01', '2026-11-30', '" + NOW + "')");
  const view = Schema.decodeUnknownSync(rosterView)(await (await blocked.request("/events/api/rosters/1"))?.json());

  assert.equal(view.players.find(player => player.id === 2)?.blocked, "Away");
  const response = await blocked.request("/events/api/rosters/1/assistant", "POST", { revision: view.revision, seats: [{ id: 1, group: 1, role: "healer" }], message: "Move Brook", history: [] });

  assert.equal(response?.status, 422);
  const withBlockedSeat = await blocked.request("/events/api/rosters/1/assistant", "POST", { revision: view.revision, seats: [{ id: 2, group: 1, role: "ranged" }], message: "Hi", history: [] });

  assert.equal(withBlockedSeat?.status, 409);
});

test("roster assistant stops when the roster or the officer role changes during the run", async t => {
  const stale = await assistantFixture(answerJson("x", [{ id: 2, group: 2 }]));

  t.after(() => stale.database.close());
  assert.equal((await stale.ask({ revision: "0".repeat(64) }))?.status, 409);
  assert.equal(stale.pi.started.length, 0, "a stale request never reaches the model");

  let f: Awaited<ReturnType<typeof assistantFixture>> | undefined;
  f = await assistantFixture(answerJson("x", [{ id: 2, group: 2 }]), () => { f?.database.exec(`INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, '${MEMBER}', 1, 'out', '${NOW}')`); });
  const changed = f;

  t.after(() => changed.database.close());
  const response = await changed.ask();

  assert.equal(response?.status, 409);
  assert.equal(await hasSeats(response), false);

  let g: Awaited<ReturnType<typeof assistantFixture>> | undefined;
  g = await assistantFixture(answerJson("x", [{ id: 2, group: 2 }]), () => { g?.database.prepare("UPDATE members SET rank = 'raider' WHERE id = ?").run(OFFICER); });
  const demoted = g;

  t.after(() => demoted.database.close());
  const lost = await demoted.ask();

  assert.equal(lost?.status, 403);
  assert.equal(await hasSeats(lost), false);
});

test("the assistant withholds the reply if the Discord officer role is removed during a turn", async t => {
  const f = await assistantFixture(answerJson("Private reply", [{ id: 2, group: 2 }]), () => {
    f.state.officerRole = false;
  });

  t.after(() => f.database.close());
  f.state.guildOwner = MEMBER;
  const response = await f.ask();

  assert.equal(response?.status, 403);
  assert.doesNotMatch(await response.text(), /Private reply|seats/u);
});

test("roster assistant checks access, payload limits and the reply length", async t => {
  const f = await assistantFixture(answerJson("a".repeat(2500)));

  t.after(() => f.database.close());
  const long = Schema.decodeUnknownSync(Schema.Struct({ reply: Schema.String }))(await (await f.ask())?.json());

  assert.equal(long.reply.length, 2000);
  assert.equal((await f.request("/events/api/rosters/1/assistant", "POST", { revision: f.view.revision, seats: [], message: "Hi", history: [] }, false))?.status, 403);
  assert.equal((await f.request("/events/api/rosters/1/assistant"))?.status, 405);
  assert.equal((await f.ask({ message: "" }))?.status, 400);
  assert.equal((await f.ask({ message: "m".repeat(1001) }))?.status, 400);
  assert.equal((await f.ask({ history: Array.from({ length: 7 }, () => ({ role: "user", text: "a" })) }))?.status, 400);
  assert.equal((await f.ask({ history: [{ role: "user", text: "a".repeat(2001) }] }))?.status, 400);
  assert.equal((await f.ask({ history: [{ role: "system", text: "a" }] }))?.status, 400);
  assert.equal((await f.ask({ extra: true }))?.status, 400);
  assert.equal((await f.ask({ seats: Array.from({ length: 101 }, (_, index) => ({ id: index + 1, group: null, role: "tank" })) }))?.status, 400);
  assert.equal((await f.ask({ history: Array.from({ length: 6 }, () => ({ role: "user", text: "€".repeat(2000) })) }))?.status, 400, "the body limit stops a request over 32 KiB");
  assert.equal(f.pi.started.length, 1);

  const none = rosterFixture();

  t.after(() => none.database.close());
  await none.login(OFFICER);
  assert.equal((await none.request("/events/api/rosters/1/assistant", "POST", { revision: f.view.revision, seats: [], message: "Hi", history: [] }))?.status, 503);

  const member = await assistantFixture(answerJson("x"));

  t.after(() => member.database.close());
  await member.login();
  assert.equal((await member.ask())?.status, 403);
  assert.equal(member.pi.started.length, 0);
});

test("Discord Activity can ask about a 40-player optional raid and save the answer separately", async t => {
  const f = rosterFixture();
  const pi = assistantPi(answerJson("Moved Juniper to group 8.", [{ id: 1, group: 8 }]));

  t.after(() => f.database.close());
  Object.assign(f.env, { PI_AGENT: pi.service });
  f.database.exec(`
    UPDATE raids SET size = 40 WHERE id = 2;
    INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (2, '${MEMBER}', 1, 'in', '${NOW}');
  `);
  f.state.actor = OFFICER;
  const a = activity(f);

  await connectActivity(a);
  const path = "/activity/events/api/rosters/2";
  const view = Schema.decodeUnknownSync(rosterView)(await (await a.request(path))?.json());

  const response = await a.request(path + "/assistant", "POST", {
    revision: view.revision, seats: view.seats, message: "Move Juniper to group 8.", history: [],
  });

  assert.equal(response?.status, 200);
  const result = await response?.json();

  assert.deepEqual(result, { reply: "Moved Juniper to group 8.", seats: [{ id: 1, group: 8, role: "healer" }] });
  assert.equal(pi.started[0]?.privateModelOnly, true);
  assert.doesNotMatch(pi.started[0]?.prompt ?? "", /Brook Vale/u);
  assert.equal(proposals(f), 0);
  assert.equal(f.sent.length, 0);
  assert.equal((await a.request(path, "POST", { revision: view.revision, seats: result.seats }))?.status, 200);
  assert.equal(proposals(f), 1);
  assert.equal(f.sent.length, 1);
  assert.equal(f.database.prepare("SELECT raid_group FROM signups WHERE raid_id = 2").get()?.["raid_group"], null);
});

test("officer chat sees Away for the selected raid and keeps optional withdrawals separate", async t => {
  const f = await assistantFixture(answerJson("Juniper is away."));

  t.after(() => f.database.close());
  f.database.exec(`
    INSERT INTO members (id, display_name, rank, joined_at) VALUES ('example-omitted', 'Omitted', 'raider', '${NOW}');
    INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main)
      VALUES (3, 'example-omitted', 'Willow', 'Leaf', 'mage', 'frost', 'ranged', 1);
    INSERT INTO signups (raid_id, member_id, character_id, state, updated_at, roster_omitted_at)
      VALUES (1, 'example-omitted', 3, 'out', '${NOW}', '${NOW}');
    INSERT INTO absences (member_id, from_date, to_date, created_at)
      VALUES ('${MEMBER}', '2026-11-11', '2026-11-11', '${NOW}');
    INSERT INTO signups (raid_id, member_id, character_id, state, updated_at)
      VALUES (1, '${OFFICER}', 2, 'out', '${NOW}'), (2, '${OFFICER}', 2, 'out', '${NOW}');
  `);

  for (const raid of [1, 2]) {
    const path = "/events/api/rosters/" + raid;
    const view = Schema.decodeUnknownSync(rosterView)(await (await f.request(path))?.json());
    const result = await f.request(path + "/assistant", "POST", { revision: view.revision, seats: [], message: "Who is away?", history: [] });

    assert.equal(result?.status, 200);

    const data = Schema.decodeUnknownSync(Schema.Struct({ context: Schema.Struct({
      away: Schema.Array(Schema.String), withdrawn: Schema.Array(Schema.String), players: Schema.Array(Schema.Unknown),
    }) }))(JSON.parse(lastQuestion(f.pi)));

    assert.deepEqual(data.context.away.toSorted(), raid === 1 ? ["Brook Vale", "Juniper Reed"] : ["Juniper Reed"]);
    assert.deepEqual(data.context.withdrawn, raid === 1 ? [] : ["Brook Vale"]);
    assert.equal(data.context.players.length, raid === 1 ? 1 : 0);
  }
});

test("the roster stream sends only reply text before the server confirms a card", async t => {
  const f = await assistantFixture(JSON.stringify({ reply: "Ready?", card: "RaidReadiness", moves: [{ id: 2, group: 1 }], remove: [] }));

  t.after(() => f.database.close());

  const response = await f.request("/events/api/rosters/1/assistant", "POST", {
    revision: f.view.revision, seats: [], message: "Check the lineup", history: [],
  }, true, "application/x-ndjson");

  assert.ok(response);
  assert.match(response.headers.get("Content-Type") ?? "", /ndjson/u);
  assert.deepEqual((await response.text()).trim().split("\n").map(line => JSON.parse(line)), [
    { delta: "Ready?" },
    { status: 200, result: { reply: "Ready?", card: "RaidReadiness" } },
  ]);
  assert.equal(proposals(f), 0);
});

const customSections = [
  { type: "Groups", props: { title: "Compare groups", groups: [2, 1] } },
  { type: "Players", props: { title: "Look here", ids: [1, 1, 999] } },
  { type: "Metrics", props: { title: "Places", metrics: ["healers", "open"] } },
  { type: "Buffs", props: { title: "Group 1 buffs", group: 1, show: "provided" } },
  { type: "Note", props: { title: "Next step", text: "Check the healers." } },
  { type: "Checklist", props: { title: "Before invites", items: ["Check groups", "Review reserves"] } },
];

test("the model orders a custom report while the server fills player, seat and buff values", async t => {
  const f = await assistantFixture(JSON.stringify({
    reply: "Review these groups.", sections: customSections, card: "none", moves: [{ id: 2, group: 1 }], remove: [],
  }));

  t.after(() => f.database.close());
  const response = await f.ask();

  const body = Schema.decodeUnknownSync(Schema.Struct({
    reply: Schema.String,
    sections: Schema.Array(Schema.Struct({ type: Schema.String, title: Schema.String, rows: Schema.Array(Schema.Struct({ label: Schema.String, value: Schema.String })) })),
  }), strictFields)(await response?.json());

  assert.deepEqual(body.sections.map(section => section.type), customSections.map(section => section.type));
  assert.equal(body.sections[0]?.rows[0]?.label, "Group 2 · 0/5");
  assert.deepEqual(body.sections[1]?.rows, [{ label: "Juniper Reed", value: "healer · Group 1" }]);
  assert.deepEqual(body.sections[2]?.rows, [{ label: "Healers", value: "1" }, { label: "Open", value: "9" }]);
  assert.equal(body.sections[4]?.rows[0]?.label, "Check the healers.");
  assert.equal(body.sections[5]?.rows.length, 2);
  assert.equal(proposals(f), 0);
  assert.match(JSON.stringify(f.pi.started[0]?.responseFormat), /Checklist/u);
});

test("an unknown report component cannot submit a move or install a control", async t => {
  const f = await assistantFixture(JSON.stringify({
    reply: "Check the roster.", sections: [{ type: "Confirm", props: { url: "https://example.test" } }], moves: [{ id: 1, group: 2 }], remove: [],
  }));

  t.after(() => f.database.close());
  assert.deepEqual(await (await f.ask())?.json(), { reply: "Check the roster." });
  assert.equal(proposals(f), 0);
});

test("Discord Ask opens a modal and sends a private report only for the same roster and officer", async t => {
  const f = rosterFixture();

  t.after(() => f.database.close());
  await f.login(OFFICER);
  f.database.exec("UPDATE characters SET class = 'shaman', spec = 'restoration' WHERE id = 1");
  const path = "/events/api/rosters/1";
  const view = Schema.decodeUnknownSync(rosterView)(await (await f.request(path))?.json());
  const saved = await f.request(path, "POST", { revision: view.revision, seats: [{ id: 1, group: 1, role: "healer" }] });
  assert.equal(saved?.status, 200);
  const job = f.database.prepare("SELECT json_extract(payload, '$.message.components[0].components[3].custom_id') AS ask FROM jobs WHERE id = ?").get(f.sent[0] ?? "");
  const customId = Schema.decodeUnknownSync(Schema.String)(job?.["ask"]);
  assert.match(customId, /:raid:ask:/u);

  const submit = async (type: 3 | 5, actorId = OFFICER) => {
    const result = await pressRoster(f, customId, { type, actorId, id: "question", values: new Map([["question", "Compare the groups"]]) });

    return result?.json();
  };

  const answer = JSON.stringify({ reply: "Here are the groups.", sections: customSections });
  const pi = assistantPi(answer);
  Object.assign(f.env, { PI_AGENT: pi.service });

  assert.equal(Schema.decodeUnknownSync(Schema.Struct({ type: Schema.Literal(9) }))(await submit(3)).type, 9);
  assert.match(JSON.stringify(await submit(5, MEMBER)), /Only current officers/u);
  assert.equal(pi.started.length, 0);

  const result = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({
    flags: Schema.Literal(64), embeds: Schema.Array(Schema.Struct({ description: Schema.String, fields: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })) })),
  }) }))(await submit(5));

  assert.equal(result.data.embeds[0]?.fields[0]?.name, "Compare groups");
  assert.match(result.data.embeds[0]?.fields[1]?.value ?? "", /Juniper Reed/u);
  assert.deepEqual(pi.started[0]?.tools, []);
  assert.equal(pi.started[0]?.privateModelOnly, true);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM signups").get()?.["n"], 0);

  Object.assign(f.env, { PI_AGENT: assistantPi(answer, () => { f.state.guildOwner = MEMBER; f.state.officerRole = false; }).service });
  assert.doesNotMatch(JSON.stringify(await submit(5)), /Here are the groups/u);
  f.state.officerRole = true;
  Object.assign(f.env, { PI_AGENT: assistantPi(answer, () => { f.database.exec("UPDATE raid_roster_proposals SET status = 'superseded'"); }).service });
  assert.match(JSON.stringify(await submit(5)), /roster changed/u);
});

test("a report can compare alternatives and repeat a block without inventing a group", async t => {
  const sections = [
    { type: "Groups", props: { title: "First", groups: [1] } },
    { type: "Options", props: { title: "Two plans", choices: [
      { label: "Stay", tradeoff: "Keep the healer." }, { label: "Move", tradeoff: "Cover the second group." },
    ] } },
    { type: "Groups", props: { title: "Second", groups: [2, 8] } },
  ];

  const f = await assistantFixture(JSON.stringify({ reply: "Compare the plans.", sections, moves: [], remove: [] }));

  t.after(() => f.database.close());

  const body = Schema.decodeUnknownSync(Schema.Struct({ sections: Schema.Array(Schema.Struct({ title: Schema.String, rows: Schema.Array(Schema.Struct({ label: Schema.String, value: Schema.String })) })) }))(await (await f.ask())?.json());

  assert.deepEqual(body.sections.map(section => section.title), ["First", "Two plans", "Second"]);
  assert.deepEqual(body.sections[1]?.rows[1], { label: "Move", value: "Cover the second group." });
  assert.deepEqual(body.sections[2]?.rows.map(row => row.label), ["Group 2 · 0/5"]);
});

test("readiness excludes unavailable and missing reserves from reserve counts", () => {
  const report = readiness({
    title: "Amber Tower", size: 10, optional: false,
    players: [
      { id: 1, name: "Juniper Reed", class: "druid", spec: "restoration", blocked: null },
      { id: 2, name: "Brook Vale", class: "mage", spec: "frost", blocked: null },
      { id: 3, name: "Rowan Ash", class: "priest", spec: "holy", blocked: "Away" },
      { id: 4, name: "Cedar Moss", class: "rogue", spec: "combat", blocked: "Signed out" },
      { id: 5, name: "Willow Leaf", class: "warlock", spec: "affliction", blocked: "Unavailable" },
    ],
    seats: [
      { id: 1, group: 1, role: "healer" },
      { id: 2, group: null, role: "ranged" },
      { id: 3, group: null, role: "healer" },
      { id: 4, group: null, role: "melee" },
      { id: 5, group: null, role: "ranged" },
      { id: 99, group: null, role: "tank" },
    ],
  });

  assert.equal(report.filled, 1);
  assert.equal(report.healers, 1);
  assert.equal(report.reserves, 1);
  assert.deepEqual(report.away, ["Rowan Ash", "Cedar Moss"]);
});

test("confirmed Discord readiness stops counting a main who switched to reserve, flags signup drift and excludes unavailable reserves", async t => {
  const f = rosterFixture();

  t.after(() => f.database.close());
  await f.login(OFFICER);
  f.database.exec("UPDATE characters SET class = 'shaman', spec = 'restoration' WHERE id = 1");
  const path = "/events/api/rosters/1";
  const initial = Schema.decodeUnknownSync(rosterView)(await (await f.request(path))?.json());

  assert.equal((await f.request(path, "POST", {
    revision: initial.revision,
    seats: [{ id: 1, group: 1, role: "healer" }, { id: 2, group: null, role: "ranged" }],
  }))?.status, 200);

  const job = f.database.prepare("SELECT payload FROM jobs WHERE id = ?").get(f.sent[0] ?? "");

  const controls = rosterControls(String(job?.["payload"]));

  const button = (label: string) => controls.find(item => item.label === label)?.custom_id ?? assert.fail(`missing ${label}`);

  const press = async (customId: string, type: 3 | 5 = 3, values = new Map<string, string>()) => {
    const result = await pressRoster(f, customId, { type, values });

    return Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({
      content: Schema.String,
      embeds: Schema.optional(Schema.Array(Schema.Struct({ description: Schema.String, footer: Schema.optional(Schema.Struct({ text: Schema.String })) }))),
      components: Schema.optional(Schema.Array(Schema.Struct({ components: Schema.Array(Schema.Struct({ custom_id: Schema.String, label: Schema.String })) }))),
    }) }))(await result?.json()).data;
  };

  assert.match((await press(button("Confirm"))).content, /Roster confirmed/u);
  const before = await press(button("Readiness"));
  const beforeText = before.embeds?.[0]?.description ?? "";

  assert.match(beforeText, /\*\*1\/10 seated\*\* · 9 open/u);
  assert.match(beforeText, /Healers 1 · DPS 0 · Reserves 1/u);
  assert.doesNotMatch(beforeText, /Fire Resistance Totem/u, "confirmed shaman supplies Fire Resistance Totem");
  assert.doesNotMatch(beforeText, /signups changed/iu);

  const buffsId = before.components?.[0]?.components.find(item => item.label === "Group buffs")?.custom_id ?? assert.fail("missing Group buffs");
  const beforeBuffs = (await press(buffsId)).embeds?.[0]?.description ?? "";

  assert.match(beforeBuffs, /Group 1\*\* · 1\/5 · [1-9]\d*\/19 buffs/u);
  assert.match(beforeBuffs, /Windfury Totem/u);
  assert.doesNotMatch(beforeBuffs, /signups changed/iu);

  f.database.exec(`UPDATE signups SET state = 'reserve', raid_group = NULL WHERE raid_id = 1 AND member_id = '${MEMBER}'`);
  const signupsSnapshot = f.database.prepare("SELECT raid_id, member_id, character_id, state, raid_group FROM signups ORDER BY member_id").all();
  const after = await press(button("Readiness"));
  const afterText = after.embeds?.[0]?.description ?? "";

  assert.match(afterText, /\*\*0\/10 seated\*\* · 10 open/u);
  assert.match(afterText, /Tanks 0 · Healers 0 · DPS 0 · Reserves 2/u);
  assert.match(afterText, /Missing raid buffs.*Fire Resistance Totem/u);
  assert.match(afterText, /Group 1\*\* · 0\/5/u);
  assert.match(afterText, /signups changed after confirmation/iu);
  assert.match(after.embeds?.[0]?.footer?.text ?? "", /signups changed/iu);

  const afterBuffs = (await press(buffsId)).embeds?.[0]?.description ?? "";

  assert.match(afterBuffs, /Group 1\*\* · 0\/5 · 0\/19 buffs\nNone/u);
  assert.doesNotMatch(afterBuffs, /Windfury Totem/u);
  assert.match(afterBuffs, /signups changed after confirmation/iu);

  const pi = assistantPi(JSON.stringify({ reply: "Juniper moved to reserve.", sections: [] }));

  Object.assign(f.env, { PI_AGENT: pi.service });
  const asked = await press(button("Ask"), 5, new Map([["question", "Who is seated?"]]));

  assert.match(asked.embeds?.[0]?.description ?? "", /signups changed after confirmation/iu);
  const askUser = lastQuestion(pi);

  const askData = Schema.decodeUnknownSync(Schema.Struct({ context: Schema.Struct({
    roster: Schema.Struct({ filled: Schema.Finite, healers: Schema.Finite, reserves: Schema.Finite, provided: Schema.Array(Schema.String) }),
    seats: Schema.Array(Schema.Struct({ id: Schema.Finite, group: Schema.NullOr(Schema.Finite) })),
  }) }))(JSON.parse(askUser));

  assert.equal(askData.context.roster.filled, 0);
  assert.equal(askData.context.roster.healers, 0);
  assert.equal(askData.context.roster.reserves, 2);
  assert.equal(askData.context.roster.provided.includes("Fire Resistance Totem"), false);
  assert.equal(askData.context.seats.find(seat => seat.id === 1)?.group, null);

  f.database.exec(`INSERT INTO absences (member_id, from_date, to_date, created_at) VALUES ('${OFFICER}', '2026-11-11', '2026-11-11', '${NOW}')`);
  const withAwayReserve = (await press(button("Readiness"))).embeds?.[0]?.description ?? "";

  assert.match(withAwayReserve, /Reserves 1/u);
  assert.match(withAwayReserve, /Away · Brook Vale/u);

  f.database.exec(`UPDATE signups SET state = 'tentative' WHERE raid_id = 1 AND member_id = '${MEMBER}'`);
  const withTentativeMain = (await press(button("Readiness"))).embeds?.[0]?.description ?? "";

  assert.match(withTentativeMain, /\*\*0\/10 seated\*\* · 10 open/u);
  assert.match(withTentativeMain, /Tanks 0 · Healers 0 · DPS 0 · Reserves 0/u);
  assert.match(withTentativeMain, /signups changed after confirmation/iu);
  await press(button("Ask"), 5, new Map([["question", "Which seats remain?"]]));
  const latest = lastQuestion(pi);

  assert.deepEqual(Schema.decodeUnknownSync(Schema.Struct({ context: Schema.Struct({ seats: Schema.Array(Schema.Json) }) }))(JSON.parse(latest)).context.seats, []);


  f.database.exec(`UPDATE signups SET state = 'in', raid_group = 1 WHERE raid_id = 1 AND member_id = '${MEMBER}'`);
  f.database.exec(`DELETE FROM absences WHERE member_id = '${OFFICER}'`);
  assert.doesNotMatch((await press(button("Readiness"))).embeds?.[0]?.description ?? "", /signups changed/iu);

  f.database.exec(`UPDATE signups SET state = 'in' WHERE raid_id = 1 AND member_id = '${OFFICER}'`);
  const withPromotedReserve = (await press(button("Readiness"))).embeds?.[0]?.description ?? "";

  assert.match(withPromotedReserve, /\*\*1\/10 seated\*\* · 9 open/u);
  assert.match(withPromotedReserve, /Reserves 0/u);
  assert.match(withPromotedReserve, /signups changed after confirmation/iu);

  f.database.exec(`UPDATE signups SET state = 'reserve' WHERE raid_id = 1 AND member_id = '${OFFICER}'`);
  f.database.exec(`
    INSERT INTO members (id, display_name, rank, joined_at) VALUES ('late-joiner', 'Late', 'raider', '${NOW}');
    INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main)
      VALUES (3, 'late-joiner', 'Alder', 'Pine', 'warrior', 'arms', 'melee', 1);
    INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, 'late-joiner', 3, 'in', '${NOW}');
  `);
  assert.match((await press(button("Readiness"))).embeds?.[0]?.description ?? "", /signups changed after confirmation/iu);
  assert.deepEqual(
    f.database.prepare("SELECT raid_id, member_id, character_id, state, raid_group FROM signups WHERE member_id <> 'late-joiner' ORDER BY member_id").all().map(row => ({ ...row })),
    signupsSnapshot.map(row => row["member_id"] === MEMBER ? { ...row, state: "in", raid_group: 1 } : { ...row }),
  );
});

test("Discord readiness and Ask match Events away and withdrawn lists without adding unrelated eligible players to model input", async t => {
  const f = rosterFixture();

  t.after(() => f.database.close());
  await f.login(OFFICER);
  f.database.exec(`
    INSERT INTO members (id, display_name, rank, joined_at, left_at) VALUES
      ('away-out', 'Away', 'raider', '${NOW}', NULL),
      ('withdrawn-out', 'Withdrawn', 'raider', '${NOW}', NULL),
      ('omitted-out', 'Omitted', 'raider', '${NOW}', NULL),
      ('eligible-out', 'Eligible', 'raider', '${NOW}', NULL),
      ('social-out', 'Social', 'member', '${NOW}', NULL),
      ('departed-out', 'Departed', 'raider', '${NOW}', '${NOW}');
    INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES
      (3, 'away-out', 'Rowan', 'Ash', 'priest', 'holy', 'healer', 1),
      (4, 'withdrawn-out', 'Cedar', 'Moss', 'rogue', 'combat', 'melee', 1),
      (5, 'omitted-out', 'Willow', 'Leaf', 'warlock', 'affliction', 'ranged', 1),
      (6, 'eligible-out', 'Alder', 'Pine', 'warrior', 'arms', 'melee', 1),
      (7, 'social-out', 'Birch', 'Fern', 'hunter', 'survival', 'ranged', 1),
      (8, 'departed-out', 'Hazel', 'Glen', 'paladin', 'holy', 'healer', 1);
    INSERT INTO absences (member_id, from_date, to_date, created_at) VALUES
      ('away-out', '2026-11-11', '2026-11-11', '${NOW}'),
      ('social-out', '2026-11-11', '2026-11-11', '${NOW}'),
      ('departed-out', '2026-11-11', '2026-11-11', '${NOW}');
    INSERT INTO signups (raid_id, member_id, character_id, state, updated_at, roster_omitted_at) VALUES
      (1, 'withdrawn-out', 4, 'out', '${NOW}', NULL),
      (1, 'omitted-out', 5, 'out', '${NOW}', '${NOW}'),
      (1, 'eligible-out', 6, 'in', '${NOW}', NULL),
      (2, '${MEMBER}', 1, 'in', '${NOW}', NULL),
      (2, 'withdrawn-out', 4, 'out', '${NOW}', NULL),
      (2, 'omitted-out', 5, 'out', '${NOW}', '${NOW}'),
      (2, 'eligible-out', 6, 'in', '${NOW}', NULL);
  `);

  const eventsPi = assistantPi(answerJson("Checked absences."));
  const askPi = assistantPi(JSON.stringify({ reply: "Checked absences.", sections: [] }));

  for (const raid of [1, 2] as const) {
    const path = "/events/api/rosters/" + raid;
    const view = Schema.decodeUnknownSync(rosterView)(await (await f.request(path))?.json());

    Object.assign(f.env, { PI_AGENT: eventsPi.service });
    assert.equal((await f.request(path + "/assistant", "POST", { revision: view.revision, seats: [{ id: 1, group: 1, role: "healer" }], message: "Who is away?", history: [] }))?.status, 200);
    const eventsPrompt = lastQuestion(eventsPi);

    const eventsAbsences = Schema.decodeUnknownSync(Schema.Struct({ context: Schema.Struct({
      away: Schema.Array(Schema.String), withdrawn: Schema.Array(Schema.String),
    }) }))(JSON.parse(eventsPrompt)).context;

    assert.equal((await f.request(path, "POST", { revision: view.revision, seats: [{ id: 1, group: 1, role: "healer" }] }))?.status, 200);
    const job = f.database.prepare("SELECT payload FROM jobs WHERE id = ?").get(f.sent.at(-1) ?? "");

    const controls = rosterControls(String(job?.["payload"]));

    const readyId = controls.find(item => item.label === "Readiness")?.custom_id ?? assert.fail("missing Readiness");
    const askId = controls.find(item => item.label === "Ask")?.custom_id ?? assert.fail("missing Ask");

    const invoke = async (customId: string, type: 3 | 5, values = new Map<string, string>()) => {
      const result = await pressRoster(f, customId, { id: `press-${raid}-${type}`, type, values });

      return Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ embeds: Schema.optional(Schema.Array(Schema.Struct({ description: Schema.String }))) }) }))(await result?.json()).data;
    };

    const reportText = (await invoke(readyId, 3)).embeds?.[0]?.description ?? "";

    if (raid === 1) {
      assert.match(reportText, /Away · Cedar Moss, Rowan Ash/u);
      assert.doesNotMatch(reportText, /Withdrawn ·/u);
    } else {
      assert.match(reportText, /Away · Birch Fern, Rowan Ash/u);
      assert.match(reportText, /Withdrawn · Cedar Moss/u);
    }

    assert.doesNotMatch(reportText, /Willow Leaf|Alder Pine|Hazel Glen|Brook Vale/u);

    if (raid === 1) assert.doesNotMatch(reportText, /Birch Fern/u);

    Object.assign(f.env, { PI_AGENT: askPi.service });
    await invoke(askId, 5, new Map([["question", "Who is away?"]]));
    const askPrompt = lastQuestion(askPi);

    const askContext = Schema.decodeUnknownSync(Schema.Struct({ context: Schema.Struct({
      roster: Schema.Struct({ away: Schema.Array(Schema.String), withdrawn: Schema.Array(Schema.String) }),
      players: Schema.Array(Schema.Struct({ id: Schema.Finite, name: Schema.String })),
    }) }))(JSON.parse(askPrompt)).context;

    assert.deepEqual(askContext.roster.away, eventsAbsences.away);
    assert.deepEqual(askContext.roster.withdrawn, eventsAbsences.withdrawn);
    assert.deepEqual(askContext.players.map(player => player.name), ["Juniper Reed"]);
  }
});

test("draft Discord readiness keeps proposed seats for reserve signups and writes nothing", async t => {
  const f = rosterFixture();

  t.after(() => f.database.close());
  await f.login(OFFICER);
  f.database.exec(`INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, '${MEMBER}', 1, 'reserve', '${NOW}')`);
  const path = "/events/api/rosters/1";
  const view = Schema.decodeUnknownSync(rosterView)(await (await f.request(path))?.json());

  assert.equal((await f.request(path, "POST", {
    revision: view.revision,
    seats: [{ id: 1, group: 1, role: "healer" }, { id: 2, group: null, role: "ranged" }],
  }))?.status, 200);

  const job = f.database.prepare("SELECT payload FROM jobs WHERE id = ?").get(f.sent[0] ?? "");

  const controls = rosterControls(String(job?.["payload"]));

  const readyId = controls.find(item => item.label === "Readiness")?.custom_id ?? assert.fail("missing Readiness");
  const signupsBefore = f.database.prepare("SELECT * FROM signups ORDER BY member_id").all();
  const proposalsBefore = f.database.prepare("SELECT * FROM raid_roster_proposals ORDER BY id").all();

  const result = await pressRoster(f, readyId, { id: "draft-ready" });

  const embed = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ embeds: Schema.Array(Schema.Struct({ description: Schema.String, footer: Schema.optional(Schema.Struct({ text: Schema.String })) })) }) }))(await result?.json()).data.embeds[0];

  assert.match(embed?.description ?? "", /\*\*1\/10 seated\*\* · 9 open/u);
  assert.match(embed?.description ?? "", /Healers 1 · DPS 0 · Reserves 1/u);
  assert.doesNotMatch(embed?.description ?? "", /Gift of the Wild/u);
  assert.doesNotMatch(embed?.description ?? "", /signups changed/iu);
  assert.equal(embed?.footer?.text, "Draft roster");

  f.database.exec(`INSERT INTO absences (member_id, from_date, to_date, created_at) VALUES ('${OFFICER}', '2026-11-11', '2026-11-11', '${NOW}')`);

  const awayResult = await pressRoster(f, readyId, { id: "draft-ready-away" });

  const awayEmbed = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ embeds: Schema.Array(Schema.Struct({ description: Schema.String })) }) }))(await awayResult?.json()).data.embeds[0];

  assert.match(awayEmbed?.description ?? "", /Healers 1 · DPS 0 · Reserves 0/u);
  assert.match(awayEmbed?.description ?? "", /Away · Brook Vale/u);
  assert.deepEqual(f.database.prepare("SELECT * FROM signups ORDER BY member_id").all(), signupsBefore);
  assert.deepEqual(f.database.prepare("SELECT * FROM raid_roster_proposals ORDER BY id").all(), proposalsBefore);
});

test("only the requester can open a delivered report through Events", async t => {
  const f = app();
  t.after(() => f.database.close());
  const id = "900000000000000045";
  const path = "/events/api/reports/" + id;

  for (const alias of ["/report", "/report.html", "/report/"]) assert.equal((await f.request(alias))?.status, 404);

  const report = { source: "ah_price", kind: "DataTable", title: "Prices", subtitle: "", stats: [],
    columns: [{ label: "Item", format: "text" }, { label: "Lowest", format: "copper" }], rows: [{ cells: ["Lotus", 123] }] };

  f.database.prepare(`INSERT INTO bot_requests(message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, reason, answer_card)
    VALUES (?, ?, 'member', ?, 'prices', ?, ?, 'answer', ?)`).run(id, MEMBER, CHANNEL, NOW, NOW.slice(0, 10), JSON.stringify(report));
  assert.equal((await f.request(path))?.status, 401);
  assert.match(decodeURIComponent((await f.request("/events/report?id=" + id))?.headers.get("Location") ?? ""), /next=\/events\/report\?id=900000000000000045/u);
  await f.login();
  assert.equal((await f.request(path))?.status, 404);
  f.database.prepare("UPDATE bot_requests SET reply_id = ? WHERE message_id = ?").run(BOT, id);
  const response = await f.request(path);
  assert.equal(response?.headers.get("Cache-Control"), "private, no-store");
  assert.deepEqual(await response?.json(), report);

  const canvas = { title: "Shopping", answer: "Check the price.", kind: "Canvas", sections: [
    { type: "Report", report }, { type: "Checklist", props: { title: "Prep", items: ["Check stock"] } },
  ] };

  f.database.prepare("UPDATE bot_requests SET answer_card = ? WHERE message_id = ?").run(JSON.stringify(canvas), id);
  assert.deepEqual(await (await f.request(path))?.json(), canvas);
  await f.login(OFFICER);
  assert.equal((await f.request(path))?.status, 404);
});

test("keyed website, Activity, and signed card signups reuse verified access, enforce exact option IDs, and separate unknown commits from refusals", async t => {
  const f = app();
  const a = activity(f);
  const eventDbs = new Map<string, DatabaseSync>();

  t.after(() => {
    for (const db of eventDbs.values()) db.close();
    f.database.close();
  });

  const counts = { members: 0, guilds: 0, channels: 0, reads: 0, signups: 0 };
  let dropAfterSignup = false;
  let throwBeforeSignup = false;

  const countedTransport: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;

    if (path.includes("/members/")) counts.members += 1;
    else if (path.endsWith(`/guilds/${GUILD}`)) counts.guilds += 1;
    else if (path.endsWith("/channels")) counts.channels += 1;

    return f.transport(input, init);
  };

  const resetCounts = () => {
    counts.members = 0;
    counts.guilds = 0;
    counts.channels = 0;
    counts.reads = 0;
    counts.signups = 0;
  };

  const baseObjects = f.env.EVENT_OBJECT ?? assert.fail("missing EVENT_OBJECT");

  const env: WithDb<EventAppEnv> = {
    ...f.env,
    DISCORD_ACTIVITY_MODE: "configured",
    EVENT_OBJECT: {
      getByName(id) {
        let db = eventDbs.get(id);
        let store = f.stores.get(id);

        if (db === undefined || store === undefined) {
          const created = sqlStore();
          db = created.db;
          store = created.store;
          eventDbs.set(id, db);
          f.stores.set(id, store);
        }

        const active = store;
        const inner = baseObjects.getByName(id);

        return {
          ...inner,
          read: async (forRemoval = false) => {
            counts.reads += 1;

            return inner.read(forRemoval);
          },
          signup: async (...args) => {
            counts.signups += 1;

            if (throwBeforeSignup) {
              throwBeforeSignup = false;
              throw new Error("owner unreachable");
            }

            const result = await runStoreSignupWithProjection(active, f.env.DB, ...args);

            if (dropAfterSignup) {
              dropAfterSignup = false;
              throw new Error("owner reply dropped");
            }

            return result;
          },
        };
      },
    },
  };

  const receipts = (id: string) => {
    const db = eventDbs.get(id);

    if (db === undefined) return [];

    return Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ member_id: Schema.String, operation_id: Schema.String, digest: Schema.String, outcome: Schema.String })))(db.prepare("SELECT member_id, operation_id, digest, outcome FROM event_signup_receipts ORDER BY decision_seq").all());
  };

  const eventId = "1234567890abcdef";
  const created = await env.EVENT_OBJECT?.getByName(eventId).create(eventId, { ...settings(), capacity: 1 }, OFFICER, NOW);

  assert.ok(created && "event" in created);
  await f.login(MEMBER);
  const csrf = await applicationSignatures(SECRET).sign("csrf", `events:${SESSION}`);
  const session = await connectActivity(a);
  const activityToken = session.session.sessionToken;
  const activityCsrf = session.session.bootstrap.session.csrfToken;

  const webSignup = (path: string, optionId: string | null, key?: string) => {
    const headers = new Headers({
      Cookie: `tt_event_session=${SESSION}`,
      Origin: "https://tiger.test",
      "X-CSRF-Token": csrf,
      "Content-Type": "application/json",
    });

    if (key !== undefined) headers.set("Idempotency-Key", key);

    return run(env, handleEventRequest(new Request(`https://tiger.test${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ optionId }),
    }), env, withDiscordGlobalLimit(countedTransport, createDiscordGlobalLimit()), () => new Date(NOW)));
  };

  const activitySignup = (optionId: string | null, key?: string, targetId = eventId) => {
    const headers = new Headers({
      Origin: a.origin,
      Authorization: `Bearer ${activityToken}`,
      "X-CSRF-Token": activityCsrf,
      "Content-Type": "application/json",
    });

    if (key !== undefined) headers.set("Idempotency-Key", key);

    return runPrepared(env, prepareActivityRequest(new Request(`https://tiger.test/activity/events/api/events/${targetId}/signup`, {
      method: "POST",
      headers,
      body: JSON.stringify({ optionId }),
    }), env, withDiscordGlobalLimit(countedTransport, createDiscordGlobalLimit()), () => new Date(NOW)));
  };

  resetCounts();
  assert.equal((await webSignup(`/events/api/events/${eventId}/signup`, "tank"))?.status, 200);
  assert.equal(receipts(eventId).length, 0);
  assert.equal(counts.members, 1);
  assert.equal(counts.reads, 1);
  assert.equal((await webSignup(`/events/api/events/${eventId}/signup`, null))?.status, 200);

  resetCounts();
  const webJoined = await webSignup(`/events/api/events/${eventId}/signup`, "tank", "web-key-1");

  assert.equal(webJoined?.status, 200);
  assert.deepEqual(counts, { members: 1, guilds: 1, channels: 1, reads: 1, signups: 1 });
  const expectedWebOp = await eventSignupOperation(MEMBER, "website", { operationId: "web-key-1", eventId, choice: { kind: "signup", option: "tank" } });

  assert.deepEqual(receipts(eventId), [{ member_id: MEMBER, operation_id: expectedWebOp.id, digest: expectedWebOp.digest, outcome: "applied" }]);

  resetCounts();
  const paddedReplay = await webSignup(`/events/api/events/${eventId}/signup`, " tank ", "web-key-1");

  assert.equal(paddedReplay?.status, 409);
  assert.deepEqual(await paddedReplay?.json(), { error: "This command id was used for another command." });
  assert.equal(counts.signups, 1);
  assert.equal(receipts(eventId).length, 1);

  const oldOperation = await eventSignupOperation(MEMBER, "activity", {
    operationId: "old-refusal", eventId, choice: { kind: "signup", option: " tank " },
  });

  const oldRefusal = await env.EVENT_OBJECT?.getByName(eventId).signup(MEMBER, "Member", " tank ", NOW, [], undefined, { operation: oldOperation });

  assert.ok(oldRefusal && "error" in oldRefusal);
  const oldReplay = await activitySignup(" tank ", "old-refusal");

  assert.equal(oldReplay?.status, oldRefusal.status);
  assert.deepEqual(await oldReplay?.json(), { error: oldRefusal.error });
  assert.equal((await activitySignup(" healer ", "old-refusal"))?.status, 409);
  assert.equal(receipts(eventId).length, 2);

  for (const [index, badOption] of ["Tank", "Damage", " tank ", "", "x".repeat(61), "tank\nhealer"].entries()) {
    const refused = await webSignup(`/events/api/events/${eventId}/signup`, badOption, `bad-opt-${index}`);

    assert.equal(refused?.status, 400, badOption);
    assert.deepEqual(await refused?.json(), { error: "Choose an event option." }, badOption);
  }

  assert.equal((await webSignup(`/events/api/events/${eventId}/signup`, "tank", "bad_key"))?.status, 400);
  assert.equal((await webSignup(`/events/api/raids/${eventId}/signup`, "tank", "wrong-kind-1"))?.status, 404);

  assert.equal((await webSignup(`/events/api/events/${eventId}/signup`, "damage", "web-key-1"))?.status, 409);

  resetCounts();
  const actJoined = await activitySignup("damage", "web-key-1");

  assert.equal(actJoined?.status, 200);
  assert.deepEqual(counts, { members: 1, guilds: 1, channels: 1, reads: 1, signups: 1 });
  const expectedActOp = await eventSignupOperation(MEMBER, "activity", { operationId: "web-key-1", eventId, choice: { kind: "signup", option: "damage" } });

  assert.ok(receipts(eventId).some(row => row.operation_id === expectedActOp.id && row.digest === expectedActOp.digest));

  dropAfterSignup = true;
  const lostWeb = await webSignup(`/events/api/events/${eventId}/signup`, null, "web-lost-1");

  assert.equal(lostWeb?.status, 503);
  assert.deepEqual(await lostWeb?.json(), { error: "The signup change could not be confirmed." });
  const receiptsAfterLost = receipts(eventId).length;
  const recoveredWeb = await webSignup(`/events/api/events/${eventId}/signup`, null, "web-lost-1");

  assert.equal(recoveredWeb?.status, 200);
  assert.equal(receipts(eventId).length, receiptsAfterLost);
  assert.equal(Schema.decodeUnknownSync(Schema.Struct({ attendees: Schema.Array(Schema.Unknown) }))(await recoveredWeb?.json()).attendees.length, 0);

  const verifiedActor = await run(env, loadEventActor(env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), MEMBER));

  assert.ok(!(verifiedActor instanceof Response));
  throwBeforeSignup = true;

  const directUnknown = await run(env, handleEventApi(new Request(`https://tiger.test/events/api/events/${eventId}/signup`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": "direct-unk-1" },
    body: JSON.stringify({ optionId: "tank" }),
  }), env, withDiscordGlobalLimit(countedTransport, createDiscordGlobalLimit()), NOW, { actor: verifiedActor, csrfToken: csrf, surface: "website" }));

  assert.equal(directUnknown.status, 503);
  assert.deepEqual(await directUnknown.json(), { error: "The signup change could not be confirmed." });

  const noSecret = await run(env, handleEventApi(new Request(`https://tiger.test/events/api/events/${eventId}/signup`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": "no-secret-1" },
    body: JSON.stringify({ optionId: "tank" }),
  }), { ...env, FORM_SECRET: "" }, withDiscordGlobalLimit(countedTransport, createDiscordGlobalLimit()), NOW, { actor: verifiedActor, csrfToken: csrf, surface: "website" }));

  assert.equal(noSecret.status, 503);
  assert.deepEqual(await noSecret.json(), { error: "Events are not available here." });

  const press = async (actorId: string, interactionId: string, action: string, reference: string, channelId = CHANNEL) => {
    const reply = await runPrepared(env, prepareEventComponent({
      id: interactionId,
      type: 3,
      actorId,
      token: "synthetic",
      channelId,
      customId: await signCommandId("event", action, reference, SECRET),
      values: new Map(),
      selectedValues: [],
      messageId: null,
    }, env, withDiscordGlobalLimit(countedTransport, createDiscordGlobalLimit()), NOW));

    assert.ok(reply);

    return Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String }) }))(await reply.json()).data.content;
  };

  assert.equal(await press(OFFICER, "card-off-1", "s", `${eventId}_tank`), "You are signed up.");
  resetCounts();
  assert.equal(await press(MEMBER, "card-wait-1", "s", `${eventId}_tank`), "You are on the waiting list.");
  assert.deepEqual(counts, { members: 1, guilds: 1, channels: 1, reads: 1, signups: 1 });
  const expectedCardOp = await eventSignupOperation(MEMBER, "raid_card", { operationId: "card-wait-1", eventId, choice: { kind: "signup", option: "tank" } });

  assert.ok(receipts(eventId).some(row => row.operation_id === expectedCardOp.id && row.digest === expectedCardOp.digest));
  assert.equal(await press(OFFICER, "card-off-2", "w", eventId), "Your signup was removed.");
  assert.equal(f.stores.get(eventId)?.read()?.attendees.find(item => item.memberId === MEMBER)?.status, "confirmed");
  assert.equal(await press(MEMBER, "card-wait-1", "s", `${eventId}_tank`), "You are on the waiting list.");
  assert.equal(await press(MEMBER, "card-case-1", "s", `${eventId}_Tank`), "Choose an event option.");

  resetCounts();
  assert.equal(await press(MEMBER, "bad id", "s", `${eventId}_tank`), "This event button is not available.");
  assert.equal(counts.signups, 0);

  dropAfterSignup = true;
  assert.equal(await press(MEMBER, "card-lost-1", "w", eventId), "The signup change could not be confirmed.");
  assert.equal(await press(MEMBER, "card-lost-1", "w", eventId), "Your signup was removed.");

  const heldId = "fedcba0987654321";

  await env.EVENT_OBJECT?.getByName(heldId).create(heldId, { ...settings(), publishAt: "2026-11-03T18:00:00Z" }, OFFICER, NOW);
  assert.equal((await webSignup(`/events/api/events/${heldId}/signup`, "tank", "held-mem-1"))?.status, 404);
  assert.equal(await press(MEMBER, "held-card-1", "s", `${heldId}_tank`), "You cannot use this event.");
  await f.login(OFFICER);
  assert.equal((await webSignup(`/events/api/events/${heldId}/signup`, "tank", "held-off-1"))?.status, 409);
  assert.equal(await press(OFFICER, "held-card-2", "s", `${heldId}_tank`), "Signups are closed.");

  const raidEventId = "aaaa1111bbbb2222";

  const raidCreated = await env.EVENT_OBJECT?.getByName(raidEventId).create(raidEventId, decodeEventInput({
    ...settings(),
    kind: "raid",
    optional: true,
    capacity: 10,
    createThread: true,
    reminderMinutes: [30],
    options: roleOptions({ tank: 2, healer: 3, dps: 5 }),
  }), OFFICER, NOW);

  assert.ok(raidCreated && "event" in raidCreated);
  f.stores.get(raidEventId)?.applyCard(raidEventId, { type: "answered" });
  f.database.prepare("INSERT OR IGNORE INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Member', 'raider', '[]', ?)").run(MEMBER, NOW);
  f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Main', 'One', 'warrior', 'arms', 'melee', 1)").run(MEMBER);
  await run(f.env.DB, syncRaidRecord(f.stores.get(raidEventId)?.read() ?? raidCreated.event, NOW));
  const raidId = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.Finite }))(f.database.prepare("SELECT id FROM raids WHERE event_id = ?").get(raidEventId)).id;

  f.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (?, ?, 1, 'reserve', ?)").run(raidId, MEMBER, NOW);
  assert.equal(await press(MEMBER, "card-d1-out-1", "w", raidEventId), "Your signup was removed.");
  assert.equal(await press(MEMBER, "card-d1-rejoin-1", "s", `${raidEventId}_dps`), "You are signed up.");
  assert.equal(await press(MEMBER, "card-d1-out-1", "w", raidEventId), "Your signup was removed.");
  assert.equal(f.stores.get(raidEventId)?.read()?.attendees.length, 1);

  const morphId = "cccc3333dddd4444";

  await env.EVENT_OBJECT?.getByName(morphId).create(morphId, decodeEventInput({
    ...settings(),
    kind: "dungeon",
    capacity: 5,
    createThread: true,
    reminderMinutes: [30],
    options: roleOptions({ tank: 1, healer: 1, dps: 3 }),
  }), OFFICER, NOW);
  await f.login(MEMBER);

  const officialId = "dddd5555eeee6666";

  await env.EVENT_OBJECT?.getByName(officialId).create(officialId, decodeEventInput({
    ...settings(),
    kind: "raid",
    capacity: 10,
    createThread: true,
    reminderMinutes: [30],
    options: roleOptions({ tank: 2, healer: 3, dps: 5 }),
  }), OFFICER, NOW);
  f.stores.get(officialId)?.applyCard(officialId, { type: "answered" });
  f.database.prepare("UPDATE members SET rank = 'member' WHERE id = ?").run(MEMBER);
  assert.equal((await webSignup(`/events/api/raids/${officialId}/signup`, "tank"))?.status, 403);
  assert.equal((await webSignup(`/events/api/raids/${officialId}/signup`, "tank", "official-rank-1"))?.status, 403);
  assert.equal((await webSignup(`/events/api/raids/${raidEventId}/signup`, "tank"))?.status, 200);
  f.database.prepare("UPDATE members SET rank = 'raider' WHERE id = ?").run(MEMBER);
  assert.equal((await webSignup(`/events/api/events/${morphId}/signup`, "tank", "morph-1"))?.status, 200);

  assert.equal((await activitySignup("tank", "morph-1", morphId))?.status, 200);
  const savedChoices = receipts(morphId);

  assert.equal(savedChoices.length, 2);

  const morphed = await env.EVENT_OBJECT?.getByName(morphId).edit(decodeEventInput({
    ...settings(),
    kind: "battleground",
    capacity: 10,
    createThread: true,
    reminderMinutes: [30],
    options: [{ id: "player", label: "Player", capacity: null }],
  }), 2, NOW);

  assert.ok(morphed && "event" in morphed);
  const morphReplay = await webSignup(`/events/api/events/${morphId}/signup`, "tank", "morph-1");

  assert.equal(morphReplay?.status, 200);
  const current = Schema.Struct({ kind: Schema.Literal("battleground"), version: Schema.Literal(morphed.event.version), attendees: Schema.Array(Schema.Struct({ memberId: Schema.String, optionId: Schema.String })) });
  const activityReplay = await activitySignup("tank", "morph-1", morphId);

  assert.equal(activityReplay?.status, 200);
  assert.deepEqual(Schema.decodeUnknownSync(current)(await activityReplay?.json()), Schema.decodeUnknownSync(current)(await morphReplay?.json()));
  assert.deepEqual(receipts(morphId), savedChoices);

  const stub = env.EVENT_OBJECT?.getByName(eventId) ?? assert.fail("missing stub");
  const snapshot = await stub.read() ?? assert.fail("missing event");

  await assert.rejects(
    run(env, runEventSignup(env, withDiscordGlobalLimit(countedTransport, createDiscordGlobalLimit()), {
      memberId: OFFICER,
      eventId,
      choice: { kind: "withdraw" },
      operationId: "mismatch-actor",
      source: "website",
      now: NOW,
      verified: { actor: verifiedActor, stub, event: snapshot },
      optionMode: "exact",
    })),
    /does not match memberId/u,
  );

  await assert.rejects(
    run(env, runEventSignup(env, withDiscordGlobalLimit(countedTransport, createDiscordGlobalLimit()), {
      memberId: MEMBER,
      eventId: heldId,
      choice: { kind: "withdraw" },
      operationId: "mismatch-event",
      source: "website",
      now: NOW,
      verified: { actor: verifiedActor, stub, event: snapshot },
      optionMode: "exact",
    })),
    /does not match eventId/u,
  );
});

test("/events/api/session runs one combined D1 session query, overlaps Discord lookups, preserves owner semantics, and keeps error precedence", async t => {
  const f = app();

  t.after(() => f.database.close());
  await f.login(MEMBER);
  f.state.guildOwner = MEMBER;

  const counted = countD1(f.env.DB);
  let inFlight = 0;
  let peakDiscord = 0;
  let arrived = 0;
  let releaseBoth: (() => void) | undefined;
  let bothStarted = new Promise<void>(resolve => { releaseBoth = resolve; });
  let guildStatus = 200;

  const resetBarrier = () => {
    inFlight = 0;
    peakDiscord = 0;
    arrived = 0;
    bothStarted = new Promise<void>(resolve => { releaseBoth = resolve; });
  };

  const transport: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    const isAuth = path.includes("/members/") || path.endsWith(`/guilds/${GUILD}`);

    if (isAuth) {
      inFlight += 1;
      peakDiscord = Math.max(peakDiscord, inFlight);
      arrived += 1;

      if (arrived === 2) releaseBoth?.();
      await Promise.race([bothStarted, new Promise(resolve => setTimeout(resolve, 100))]);
    }

    try {
      if (path.endsWith(`/guilds/${GUILD}`) && guildStatus !== 200) {
        return new Response("unavailable", { status: guildStatus });
      }

      return await f.transport(input, init);
    } finally {
      if (isAuth) inFlight -= 1;
    }
  };

  const env = { ...f.env, DB: counted };

  const ask = () => run(
    env,
    handleEventRequest(
      new Request("https://tiger.test/events/api/session", { headers: { Cookie: `tt_event_session=${SESSION}` } }),
      env,
      withDiscordGlobalLimit(transport, createDiscordGlobalLimit()),
      () => new Date(NOW),
    ),
  );

  const ok = await counted.measure(ask);
  assert.equal(ok.value?.status, 200);
  assert.deepEqual(ok.counts, { statements: 1, batches: 0 }, "eventSession executes one combined D1 query");
  assert.equal(peakDiscord, 2, "member and guild Discord lookups overlap concurrently");

  const sessionBody = Schema.decodeUnknownSync(Schema.Struct({
    canManage: Schema.Boolean,
    canManageRosters: Schema.optional(Schema.Boolean),
  }))(await ok.value?.json());

  assert.equal(sessionBody.canManage, true, "guild owner without officer rank keeps Events management");
  assert.equal(sessionBody.canManageRosters ?? false, false, "guild owner without officer rank cannot manage rosters");

  resetBarrier();
  f.state.membership = 404;
  guildStatus = 503;
  assert.equal((await ask())?.status, 403, "member 404 keeps 403 precedence when guild fails with 503");

  resetBarrier();
  f.state.membership = 200;
  f.state.pending = true;
  guildStatus = 503;
  assert.equal((await ask())?.status, 403, "pending member keeps 403 precedence when guild fails with 503");

  resetBarrier();
  f.state.pending = false;
  guildStatus = 503;
  assert.equal((await ask())?.status, 503, "guild 503 returns 503 when member check succeeds");
});

test("OAuth callback checks Discord membership only without guild owner or D1 rank queries", async t => {
  const f = app();

  t.after(() => f.database.close());

  const queries: string[] = [];
  const discordPaths: string[] = [];

  const env = {
    ...f.env,
    DB: {
      ...f.env.DB,
      prepare(sql: string) {
        queries.push(sql);

        return f.env.DB.prepare(sql);
      },
    },
  };

  const trackedTransport: typeof fetch = async (input, init) => {
    discordPaths.push(new URL(String(input)).pathname);

    return f.transport(input, init);
  };

  const go = (request: Request) => run(env, handleEventRequest(request, env, withDiscordGlobalLimit(trackedTransport, createDiscordGlobalLimit()), () => new Date(NOW)));

  const start = await go(new Request("https://tiger.test/events/auth/login"));
  const state = new URL(start?.headers.get("Location") ?? "").searchParams.get("state");
  assert.ok(state);

  queries.length = 0;
  discordPaths.length = 0;

  const callback = await go(new Request(`https://tiger.test/events/auth/callback?state=${state}&code=synthetic-code`, { headers: { Cookie: `tt_event_oauth=${state}` } }));
  assert.equal(callback?.status, 303);
  assert.deepEqual(discordPaths, ["/api/v10/oauth2/token", "/api/v10/users/@me", `/api/v10/guilds/${GUILD}/members/${MEMBER}`], "OAuth callback skips GET /guilds/{id}");
  assert.equal(queries.some(sql => sql.includes("FROM members")), false, "OAuth callback skips D1 rank lookup");

  const startPending = await go(new Request("https://tiger.test/events/auth/login"));
  const pendingState = new URL(startPending?.headers.get("Location") ?? "").searchParams.get("state");
  assert.ok(pendingState);
  f.state.pending = true;
  const refused = await go(new Request(`https://tiger.test/events/auth/callback?state=${pendingState}&code=synthetic-code`, { headers: { Cookie: `tt_event_oauth=${pendingState}` } }));
  assert.equal(refused?.status, 403, "pending Discord member is still refused during OAuth callback");
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM event_sessions").get()?.["n"], 1, "refused pending login creates no session");
});

test("eventChannels overlaps /users/@me with /roles and /channels for manage purpose and skips it for view", async t => {
  const f = app();

  t.after(() => f.database.close());
  const actor = { memberId: OFFICER, displayName: "Officer", roles: [OFFICER_ROLE], canManage: true, canManageRosters: true, isOwner: false };

  const viewPaths: string[] = [];

  const viewTransport: typeof fetch = async (input, init) => {
    viewPaths.push(new URL(String(input)).pathname);

    return f.transport(input, init);
  };

  const viewChannels = await run(f.env, eventChannels(f.env, withDiscordGlobalLimit(viewTransport, createDiscordGlobalLimit()), actor, "view").pipe(discordFailed("test")));
  assert.ok(viewChannels.length > 0);
  assert.equal(viewPaths.includes("/api/v10/users/@me"), false, "view purpose never calls /users/@me");

  let inFlight = 0;
  let peakFirstStage = 0;
  let arrived = 0;
  let releaseStage1: (() => void) | undefined;
  const stage1Barrier = new Promise<void>(resolve => { releaseStage1 = resolve; });
  const managePaths: string[] = [];

  const manageTransport: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    managePaths.push(path);
    const isStage1 = path.endsWith("/roles") || path.endsWith("/channels") || path === "/api/v10/users/@me";

    if (isStage1) {
      inFlight += 1;
      peakFirstStage = Math.max(peakFirstStage, inFlight);
      arrived += 1;

      if (arrived === 3) releaseStage1?.();
      await Promise.race([stage1Barrier, new Promise(resolve => setTimeout(resolve, 100))]);
    }

    try {
      return await f.transport(input, init);
    } finally {
      if (isStage1) inFlight -= 1;
    }
  };

  const manageChannels = await run(f.env, eventChannels(f.env, withDiscordGlobalLimit(manageTransport, createDiscordGlobalLimit()), actor, "manage").pipe(discordFailed("test")));
  assert.ok(manageChannels.length > 0);
  assert.equal(peakFirstStage, 3, "roles, channels, and /users/@me run concurrently in stage 1");
  assert.equal(managePaths.at(-1), `/api/v10/guilds/${GUILD}/members/${BOT}`, "bot member lookup runs in stage 2 after /users/@me");
});

test("/events/api/events runs character, saved-signup, and creator display-name D1 reads concurrently and preserves fallback on character errors", async t => {
  const f = app();

  t.after(() => f.database.close());
  await f.login(OFFICER);

  f.database.prepare("UPDATE members SET display_name = 'Raid Organizer' WHERE id = ?").run(OFFICER);
  f.database.prepare("INSERT OR IGNORE INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Member', 'raider', '[]', ?)").run(MEMBER, NOW);
  f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (10, ?, 'Shield', 'Bearer', 'warrior', 'protection', 'tank', 1)").run(MEMBER);

  const eventId = "aabbccddeeff0011";

  const created = await f.env.EVENT_OBJECT?.getByName(eventId).create(eventId, decodeEventInput({
    ...settings(),
    kind: "raid",
    capacity: 10,
    createThread: true,
    reminderMinutes: [30],
    options: roleOptions({ tank: 2, healer: 2, dps: 6 }),
  }), OFFICER, NOW);

  assert.ok(created && "event" in created);
  f.stores.get(eventId)?.applyCard(eventId, { type: "answered" });
  assert.ok("event" in (f.stores.get(eventId)?.signup(MEMBER, "Member", "tank", NOW) ?? {}));
  await f.login(MEMBER);

  let inFlight = 0;
  let peak = 0;
  let arrived = 0;
  let releaseAll: (() => void) | undefined;
  const barrier = new Promise<void>(resolve => { releaseAll = resolve; });

  const barrierDb = {
    ...f.env.DB,
    prepare(sql: string) {
      const inner = f.env.DB.prepare(sql);
      const tracked = sql.includes("FROM characters") || sql.includes("FROM signups") || sql.includes("SELECT id, display_name FROM members");

      const wrap = (stmt: typeof inner): typeof inner => ({
        bind(...values) { return wrap(stmt.bind(...values)); },
        run: () => stmt.run(),
        first: () => stmt.first(),
        async all() {
          if (!tracked) return stmt.all();
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          arrived += 1;

          if (arrived === 3) releaseAll?.();
          await Promise.race([barrier, new Promise(resolve => setTimeout(resolve, 100))]);

          try {
            return await stmt.all();
          } finally {
            inFlight -= 1;
          }
        },
      });

      return wrap(inner);
    },
  };

  const barrierEnv = { ...f.env, DB: barrierDb };
  const listResponse = await run(barrierEnv, handleEventRequest(new Request("https://tiger.test/events/api/events?period=upcoming", { headers: { Cookie: `tt_event_session=${SESSION}` } }), barrierEnv, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), () => new Date(NOW)));

  assert.equal(listResponse?.status, 200);
  assert.equal(peak, 3, "characters, saved signups, and creator display names overlap concurrently");

  const pageSchema = Schema.Struct({
    events: Schema.Array(Schema.Struct({
      id: Schema.String,
      organizerName: Schema.optional(Schema.NullOr(Schema.String)),
      attendees: Schema.Array(Schema.Struct({ memberId: Schema.String, displayName: Schema.String })),
    })),
  });

  const listed = Schema.decodeUnknownSync(pageSchema)(await listResponse?.json());
  const raidRow = listed.events.find(item => item.id === eventId);
  assert.equal(raidRow?.organizerName, "Raid Organizer");
  assert.equal(raidRow?.attendees[0]?.displayName, "Shield Bearer");

  const brokenRosterEnv = {
    ...f.env,
    DB: {
      ...f.env.DB,
      prepare(sql: string) {
        if (sql.includes("FROM characters")) throw new Error("characters unavailable");

        return f.env.DB.prepare(sql);
      },
    },
  };

  const fallbackResponse = await run(brokenRosterEnv, handleEventRequest(new Request("https://tiger.test/events/api/events?period=upcoming", { headers: { Cookie: `tt_event_session=${SESSION}` } }), brokenRosterEnv, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), () => new Date(NOW)));

  assert.equal(fallbackResponse?.status, 200, "character enrichment error falls back without failing the event list");
  const fallbackListed = Schema.decodeUnknownSync(pageSchema)(await fallbackResponse?.json());
  const fallbackRaid = fallbackListed.events.find(item => item.id === eventId);
  assert.equal(fallbackRaid?.organizerName, "Raid Organizer", "creator display names still load when roster enrichment falls back");
  assert.equal(fallbackRaid?.attendees[0]?.displayName, "Member", "attendee falls back to stored Discord display name");
});
