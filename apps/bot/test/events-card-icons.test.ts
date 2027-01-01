import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { attendeeDetails, rosterDetails, withCharacterNames } from "../src/events-card-icons.ts";
import { run } from "./run-effect.ts";
import { decodeEventInput, roleOptions, type EventAttendee, type GuildEvent } from "../src/events-domain.ts";
import { sqliteEventSql } from "./event-store-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

const NOW = "2026-12-06T18:00:00.000Z";

const MEMBERS = ["400000000000000011", "400000000000000012", "400000000000000013", "400000000000000014"] as const;

const EMOJI = [{ id: "111111111111111111", name: "tt_druid" }, { id: "222222222222222222", name: "tt_paladin" }, { id: "333333333333333333", name: "tt_warrior" }];

function attendee(memberId: string, optionId: string, sequence: number, status: "confirmed" | "waiting" = "confirmed"): EventAttendee {
  return { memberId, displayName: memberId, optionId, status, joinedAt: NOW, sequence };
}

function raid(attendees: readonly EventAttendee[]): GuildEvent {
  return { ...decodeEventInput({ kind: "raid", title: "Karazhan", startsAt: "2026-12-08T01:00:00.000Z", endsAt: "2026-12-08T04:00:00.000Z", timeZone: "America/Chicago",
    channelId: "300000000000000002", status: "published", capacity: 10, options: roleOptions({ tank: 2, healer: 2, dps: 6 }), reminderMinutes: [30] }),
  id: "abcdef0123456789", creatorId: MEMBERS[0], createdAt: NOW, updatedAt: NOW, version: 1, attendees };
}

function world() {
  const { database, d1 } = openMigratedDatabase();

  for (const member of MEMBERS) database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, 'raider', '[]', ?)").run(member, member, NOW);

  const characters = [[1, MEMBERS[0], "Heal", "druid", "healer", 1, null], [2, MEMBERS[0], "Tank", "warrior", "tank", 0, null], [3, MEMBERS[1], "Pal", "paladin", "melee", 1, null], [4, MEMBERS[3], "Gone", "warrior", "tank", 1, NOW]] as const;

  for (const [id, member, name, className, role, main, archived] of characters) {
    database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main, archived_at) VALUES (?, ?, ?, 'Alt', ?, 'x', ?, ?, ?)").run(id, member, name, className, role, main, archived);
  }

  return { database, d1 };
}

function transport(emoji: readonly object[] | 500 = EMOJI) {
  let calls = 0;

  return { calls: () => calls, fetch: async () => {
    calls += 1;

    return emoji === 500 ? new Response("no", { status: 500 }) : Response.json(emoji);
  } };
}

const offline: typeof fetch = async () => { throw new Error("offline"); };

const bot = { DISCORD_BOT_TOKEN: "synthetic-token", DISCORD_GUILD_ID: "200000000000000001" };

test("a signup shows the class of its own saved character, else the character of its role, else the main", async () => {
  const { database, d1 } = world();
  const event = raid([attendee(MEMBERS[0], "tank", 1), attendee(MEMBERS[1], "dps", 2), attendee(MEMBERS[0], "healer", 3)]);

  database.prepare("INSERT INTO raids (starts_at, ends_at, instance, title, size, is_optional, status, event_id, event_version) VALUES (?, ?, 'Karazhan', 'Karazhan', 10, 0, 'planned', ?, 0)").run(event.startsAt, event.endsAt, event.id);
  const icons = (await run(d1, attendeeDetails(bot, { ...event, attendees: event.attendees.slice(0, 2) }, withDiscordGlobalLimit(transport().fetch, createDiscordGlobalLimit())))).icons;

  assert.equal(icons.get(MEMBERS[0]), "<:tt_warrior:333333333333333333>", "the tank role takes the warrior alt");
  assert.equal(icons.get(MEMBERS[1]), "<:tt_paladin:222222222222222222>", "a melee main signed up as DPS");

  const healer = (await run(d1, attendeeDetails(bot, raid([attendee(MEMBERS[0], "healer", 1)]), withDiscordGlobalLimit(transport().fetch, createDiscordGlobalLimit())))).icons;

  assert.equal(healer.get(MEMBERS[0]), "<:tt_druid:111111111111111111>");

  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at, event_place) VALUES (1, ?, 1, 'in', ?, 'dps:confirmed')").run(MEMBERS[0], NOW);
  const saved = (await run(d1, attendeeDetails(bot, raid([attendee(MEMBERS[0], "dps", 1)]), withDiscordGlobalLimit(transport().fetch, createDiscordGlobalLimit())))).icons;

  assert.equal(saved.get(MEMBERS[0]), "<:tt_druid:111111111111111111>", "the saved character of the raid signup wins when it fits");
});

test("a member with no character or an archived character gets no icon, and a waiting place gets its icon", async () => {
  const { d1 } = world();
  const net = transport();
  const icons = (await run(d1, attendeeDetails(bot, raid([attendee(MEMBERS[2], "dps", 1), attendee(MEMBERS[3], "tank", 2), attendee(MEMBERS[1], "dps", 3, "waiting")]), withDiscordGlobalLimit(net.fetch, createDiscordGlobalLimit())))).icons;

  assert.deepEqual([...icons.keys()], [MEMBERS[1]], "the waiting list shows class icons like the confirmed list");
});

test("a missing class emoji or an unreadable emoji list gives no icon and no error", async () => {
  const { d1 } = world();
  const event = raid([attendee(MEMBERS[0], "healer", 1), attendee(MEMBERS[1], "dps", 2)]);

  assert.deepEqual([...(await run(d1, attendeeDetails(bot, event, withDiscordGlobalLimit(transport([{ id: "222222222222222222", name: "tt_paladin" }]).fetch, createDiscordGlobalLimit())))).icons], [[MEMBERS[1], "<:tt_paladin:222222222222222222>"]]);
  assert.equal((await run(d1, attendeeDetails(bot, event, withDiscordGlobalLimit(transport(500).fetch, createDiscordGlobalLimit())))).icons.size, 0);
  assert.equal((await run(d1, attendeeDetails(bot, event, withDiscordGlobalLimit(offline, createDiscordGlobalLimit())))).icons.size, 0);
});

test("a card names each signup by the character it signs up with, and keeps the stored name when the member has no active character", async () => {
  const { database, d1 } = world();
  const stale = (memberId: string, optionId: string, sequence: number): EventAttendee => ({ ...attendee(memberId, optionId, sequence), displayName: "Old alias" });
  const event = raid([stale(MEMBERS[0], "tank", 1), stale(MEMBERS[1], "dps", 2), stale(MEMBERS[2], "dps", 3), stale(MEMBERS[3], "tank", 4)]);

  database.prepare("INSERT INTO raids (starts_at, ends_at, instance, title, size, is_optional, status, event_id, event_version) VALUES (?, ?, 'Karazhan', 'Karazhan', 10, 0, 'planned', ?, 0)").run(event.startsAt, event.endsAt, event.id);
  const tank = await run(d1, attendeeDetails(bot, event, withDiscordGlobalLimit(transport().fetch, createDiscordGlobalLimit())));

  assert.deepEqual([...tank.names], [[MEMBERS[0], "Tank Alt"], [MEMBERS[1], "Pal Alt"]], "the tank role takes the alt; no character, or an archived one, has no name");
  assert.deepEqual(withCharacterNames(event, tank.names).attendees.map(item => item.displayName), ["Tank Alt", "Pal Alt", "Old alias", "Old alias"]);

  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at, event_place) VALUES (1, ?, 1, 'in', ?, 'dps:confirmed')").run(MEMBERS[0], NOW);
  const saved = await run(d1, attendeeDetails(bot, raid([stale(MEMBERS[0], "dps", 1)]), withDiscordGlobalLimit(transport().fetch, createDiscordGlobalLimit())));

  assert.equal(saved.names.get(MEMBERS[0]), "Heal Alt", "the saved character of the signup wins when it fits");
  database.prepare("UPDATE characters SET first_name = 'Renamed' WHERE id = 1").run();
  assert.equal((await run(d1, attendeeDetails(bot, raid([stale(MEMBERS[0], "dps", 1)]), withDiscordGlobalLimit(transport().fetch, createDiscordGlobalLimit())))).names.get(MEMBERS[0]), "Renamed Alt", "a rename shows at the next draw");
  assert.equal((await run(d1, attendeeDetails(bot, event, withDiscordGlobalLimit(offline, createDiscordGlobalLimit())))).names.size, 2, "an unreadable emoji list does not hide the names");
});

test("EventObject passes its class emoji cache across separate DO calls", async t => {
  const stub = "data:text/javascript,export class DurableObject{constructor(c,e){this.ctx=c;this.env=e;}}";

  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "cloudflare:workers") return { url: stub, shortCircuit: true };

      return next(specifier, context);
    },
  });

  const realFetch = globalThis.fetch;
  const { database, d1 } = world();
  const sql = sqliteEventSql();
  t.after(() => {
    globalThis.fetch = realFetch;
    hooks.deregister();
    database.close();
  });

  let emojiFetches = 0;
  const postedBodies: string[] = [];

  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");

    if (url.endsWith("/users/@me")) return Response.json({ id: "100000000000000099" });

    if (url.endsWith(`/guilds/${bot.DISCORD_GUILD_ID}/emojis`)) {
      emojiFetches += 1;

      return Response.json(EMOJI);
    }

    if (url.includes("/channels/300000000000000002/messages") && (method === "POST" || method === "PATCH")) {
      if (url.endsWith("/threads")) return Response.json({ id: "710000000000000051" });
      postedBodies.push(String(init?.body ?? ""));

      return Response.json({ id: "710000000000000050", channel_id: "300000000000000002" });
    }

    if (url.endsWith("/channels/300000000000000002/messages/710000000000000050")) {
      return Response.json({ id: "710000000000000050", channel_id: "300000000000000002", thread: { id: "710000000000000051" } });
    }

    if (url.includes("/channels/300000000000000002/messages")) return Response.json([]);

    return Response.json({});
  };

  const { EventObject } = await import("../src/events-object.ts");
  const pending: Promise<void>[] = [];
  let alarm: number | null = null;

  const storage = {
    sql,
    async getAlarm() { return alarm; },
    async setAlarm(value: number | Date) { alarm = value instanceof Date ? value.getTime() : value; },
    async deleteAlarm() { alarm = null; },
  };

  const env = {
    DB: d1,
    DISCORD_BOT_TOKEN: bot.DISCORD_BOT_TOKEN,
    DISCORD_GUILD_ID: bot.DISCORD_GUILD_ID,
    DISCORD_APPLICATION_ID: "100000000000000099",
    FORM_SECRET: "synthetic-form-secret-at-least-32-chars",
    PUBLIC_SITE_ORIGIN: "https://tigerteam.gg",
  };

  const obj: InstanceType<typeof EventObject> = Reflect.construct(EventObject, [{ storage, waitUntil(work: Promise<void>) { pending.push(work); } }, env]);

  const input = decodeEventInput({
    kind: "raid",
    title: "Karazhan",
    startsAt: "2027-02-10T01:00:00.000Z",
    endsAt: "2027-02-10T04:00:00.000Z",
    timeZone: "America/Chicago",
    channelId: "300000000000000002",
    status: "published",
    optional: true,
    capacity: 10,
    options: roleOptions({ tank: 2, healer: 2, dps: 6 }),
    reminderMinutes: [30],
  });

  await obj.create("abcdef0123456790", input, MEMBERS[0], NOW);
  await Promise.all(pending.splice(0));
  await obj.signup(MEMBERS[0], "Tank", "tank", NOW);
  await Promise.all(pending.splice(0));
  await obj.alarm();
  await Promise.all(pending.splice(0));

  assert.equal(emojiFetches, 1);
  assert.ok(postedBodies.some(body => body.includes("<:tt_warrior:333333333333333333>")));

  await obj.signup(MEMBERS[1], "Pal", "dps", "2026-12-06T18:01:00.000Z");
  await Promise.all(pending.splice(0));
  await obj.alarm();
  await Promise.all(pending.splice(0));

  assert.equal(emojiFetches, 1);
  assert.ok(postedBodies.at(-1)?.includes("<:tt_paladin:222222222222222222>"));
});

test("rosterDetails runs character and saved-signup D1 reads concurrently and falls back cleanly on D1 errors", async t => {
  const { database, d1 } = world();

  t.after(() => database.close());
  const event = raid([attendee(MEMBERS[0], "tank", 1), attendee(MEMBERS[1], "dps", 2)]);

  database.prepare("INSERT INTO raids (starts_at, ends_at, instance, title, size, is_optional, status, event_id, event_version) VALUES (?, ?, 'Karazhan', 'Karazhan', 10, 0, 'planned', ?, 0)").run(event.startsAt, event.endsAt, event.id);
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at, event_place, raid_group) VALUES (1, ?, 1, 'in', ?, 'dps:confirmed', 2)").run(MEMBERS[0], NOW);

  let inFlight = 0;
  let peak = 0;
  let arrived = 0;
  let releaseBoth: (() => void) | undefined;
  const bothStarted = new Promise<void>(resolve => { releaseBoth = resolve; });

  const barrierDb = {
    prepare(sql: string) {
      const inner = d1.prepare(sql);
      const tracked = sql.includes("FROM characters") || sql.includes("FROM signups");

      const wrap = (stmt: typeof inner): typeof inner => ({
        bind(...values) { return wrap(stmt.bind(...values)); },
        run: () => stmt.run(),
        first: () => stmt.first(),
        async all() {
          if (!tracked) return stmt.all();
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          arrived += 1;

          if (arrived === 2) releaseBoth?.();
          await Promise.race([bothStarted, new Promise(resolve => setTimeout(resolve, 100))]);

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

  const entries = [
    { eventId: event.id, memberId: MEMBERS[0], optionId: "dps" },
    { eventId: event.id, memberId: MEMBERS[1], optionId: "dps" },
  ] as const;

  const details = await run(barrierDb, rosterDetails(entries));

  assert.equal(peak, 2, "characters and saved signups queries overlap concurrently");
  assert.equal(details.get(`${event.id}\t${MEMBERS[0]}`)?.character, "Heal Alt");
  assert.equal(details.get(`${event.id}\t${MEMBERS[0]}`)?.group, 2);
  assert.equal(details.get(`${event.id}\t${MEMBERS[1]}`)?.character, "Pal Alt");

  const failingDb = {
    prepare(sql: string) {
      if (sql.includes("FROM signups")) throw new Error("signups unavailable");

      return d1.prepare(sql);
    },
  };

  const fallback = await run(failingDb, rosterDetails(entries));

  assert.equal(fallback.size, 0, "rosterDetails falls back to an empty map when a query fails");
});
