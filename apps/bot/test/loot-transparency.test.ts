import assert from "node:assert/strict";
import { test } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import type { D1Database } from "@tiger/core/d1-types";
import * as Effect from "effect/Effect";
import { LootRecordsStore } from "../src/stores/loot-records-store.ts";
import { assignLegendaryPositions } from "../src/domain/legendary-positions.ts";
import { recordAttendance } from "../src/domain/raid-commands.ts";
import { reviewLootItems, startSeason } from "../src/domain/quartermaster.ts";
import type { StartSeasonOutcome } from "../src/stores/quartermaster-store.ts";
import { runLegendaryMemberAction, runLegendaryOfficerAction } from "../src/domain/legendary-actions.ts";
import { LEDGERS } from "@tiger/core/quartermaster";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { interceptDatabase, DEADLINE, INSTALL_ONE, NAMES, award, given, openFixture, roster } from "./core/addon-fixture.ts";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { randomUint32 } from "./core/sim/generator.ts";
import { prepareAddonRequest } from "../src/addon-api.ts";
import { buildLedgerReply } from "../src/addon-ledger.ts";
import { lootGearTools } from "../src/cartridges/loot-gear/runtime.ts";
import type { RequestEnv } from "../src/bot-requests.ts";
import type { CommandContext, CommandInput } from "../src/command-context.ts";
import { buildLootBoard, LOOT_BOARD_KEY, runLootBoard } from "../src/loot-board.ts";
import { handleLegendaryCommand } from "../src/legendary-commands.ts";
import { prepareLootCommand } from "../src/loot-commands.ts";
import { historyReply, standingsReply } from "../src/loot-standings-commands.ts";
import { tableLines } from "../src/loot-standings-text.ts";
import { BOT_VERSION } from "../src/release-notes.ts";
import { isDue, loadLastRuns, saveRuns } from "../src/tick-schedule.ts";
import { run, type WithDbContext, type WithDb, runPrepared, runPreparedAddon, runPure } from "./run-effect.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { effectTools } from "./bound-tools.ts";

const NOW = "2026-12-09T12:00:00.000Z";

const CHANNEL = "900000000000000001";

async function seeded() {
  const f = await openFixture();
  const officer = await f.device("officer");
  const rule = await f.night();
  const shield = { slot: "transparency:1", item: "Contract Shield", itemId: 55_001 };
  const decided = rule.decide("ordinary", "main", ["m1", "m2"]);

  f.claim("m1", shield.item, "main");
  f.claim("m2", shield.item, "main");
  await f.store(officer, INSTALL_ONE, [roster(1, 0, [NAMES.m1, NAMES.m2]), award(2, 2400, { ...shield, order: 1, revision: f.revision(), ...decided.fields }), given(3, 2410, NAMES[decided.winner], shield)]);
  assert.equal((await f.settleAll(DEADLINE)).outcome, "settled");
  f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('late', 'Late', 'raider', '[]', '2026-11-01T00:00:00Z')").run();
  f.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES ('late', 'Late', 'Comer', 'mage', 'frost', 'ranged', 1)").run();
  f.database.prepare("INSERT INTO attendance (raid_id, member_id, status, minutes, recorded_by, recorded_at) VALUES (1, 'm3', 'present', 77, 'officer', ?)").run(NOW);

  return { f, winner: decided.winner, loser: decided.winner === "m1" ? "m2" : "m1" };
}

const ledgerReply = Schema.Struct({
  schema: Schema.Finite,
  revision: Schema.String,
  you: Schema.NullOr(Schema.String),
  season: Schema.NullOr(looseStruct({ name: Schema.String })),
  prized_items: Schema.Finite,
  ledgers: looseStruct({ ordinary: Schema.Array(looseStruct({ member_id: Schema.String, name: Schema.String, position: Schema.Finite, new: Schema.Boolean })), prized: Schema.Array(Schema.Unknown), offspec: Schema.Array(Schema.Unknown) }),
  awards: Schema.Array(looseStruct({ item_name: Schema.String, winner_id: Schema.NullOr(Schema.String), claimants: Schema.Array(looseStruct({ member_id: Schema.String })) })),
  awards_total: Schema.Finite,
});

const ROW_KEYS = ["class", "credit", "credit_dec", "display_name", "member_id", "name", "new", "position", "qualified", "turn", "wins"];

const AWARD_KEYS = ["at", "boss", "change", "change_dec", "claimants", "group", "id", "item_id", "item_name", "kind", "ledger", "n", "quality", "raid", "reason", "winner", "winner_class", "winner_id"];

const CLAIMANT_KEYS = ["claim", "credit_before", "in_group", "member_id", "name", "reason", "turn_before"];

const TOP_KEYS = [
  "awards", "awards_total", "bis_lists", "boss_kills", "generated_at", "ledgers", "main_alt", "my_attendance", "my_loot_incidents",
  "prized_catalog", "prized_items", "profession_shortages", "revision", "schema", "season", "worn_items", "you", "you_profile",
];

function get(token: string | undefined, extra: Record<string, string> = {}): Request {
  const headers = new Headers({ "CF-Connecting-IP": "203.0.113.9", ...extra });

  if (token !== undefined) headers.set("authorization", `Bearer ${token}`);

  return new Request("https://tigerteam.gg/api/addon/ledger", { method: "GET", headers });
}

test("the ledger endpoint gives every credential the same lists, names the caller in `you`, and keeps private fields out of shared records", async () => {
  const { f } = await seeded();
  const env = { DB: f.d1, JOBS: { async send() {} } };

  try {
    const installer = await f.memberInstall("m3");
    const uploader = await f.deviceToken("officer", NOW);
    const response = await runPreparedAddon(env, prepareAddonRequest(get(installer.update_key), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

    assert.equal(response?.status, 200);
    const text = await response?.text() ?? "";
    const raider = Schema.decodeUnknownSync(ledgerReply)(JSON.parse(text));

    assert.equal(raider.you, "m3", "the installer's key names its member");
    assert.equal(raider.season?.name, "Test");
    assert.equal(raider.awards.length, 1);
    assert.equal(raider.awards[0]?.item_name, "Contract Shield");
    assert.deepEqual(Object.keys(JSON.parse(text)).sort(), TOP_KEYS);

    for (const entry of [...raider.ledgers.ordinary, ...raider.ledgers.prized.map(row => Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(row)), ...raider.ledgers.offspec.map(row => Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(row))]) assert.deepEqual(Object.keys(entry).sort(), ROW_KEYS);

    for (const entry of raider.awards) {
      assert.deepEqual(Object.keys(entry).sort(), AWARD_KEYS);

      for (const claimant of entry.claimants) assert.deepEqual(Object.keys(claimant).sort(), CLAIMANT_KEYS);
    }

    assert.doesNotMatch(text, /Ash Grove|Ash|Grove/u, "an alt name is never in the file");
    assert.doesNotMatch(JSON.stringify(raider), /minutes|bench|incident|spans|install|sync|acked|"77"|:77[,}]/iu);
    assert.ok(raider.ledgers.ordinary.every(row => row.name.length > 0));
    const newcomer = raider.ledgers.ordinary.find(row => row.member_id === "late");

    assert.equal(newcomer?.new, true, "a member with no account is marked new");
    assert.equal(newcomer?.turn, raider.ledgers.ordinary.length, "and has the last turn");
    assert.equal(raider.ledgers.ordinary.filter(row => row.new).length, 1);

    const officer = Schema.decodeUnknownSync(ledgerReply)(await (await runPreparedAddon(env, prepareAddonRequest(get(uploader), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.json());

    assert.equal(officer.you, "officer", "a device token names its member");
    assert.deepEqual({ ...officer, you: null, generated_at: 0, revision: "" }, { ...raider, you: null, generated_at: 0, revision: "" }, "the lists are the same for everyone");
  } finally {
    f.database.close();
  }
});

test("the ledger endpoint refuses a bad token, answers 304 for an unchanged reply and 405 for a POST", async () => {
  const { f } = await seeded();
  const env = { DB: f.d1, JOBS: { async send() {} } };

  try {
    const { update_key: key } = await f.memberInstall("m3");

    for (const refused of [get(undefined), get("0".repeat(64)), get("not-a-token")]) {
      const response = await runPreparedAddon(env, prepareAddonRequest(refused, env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

      assert.equal(response?.status, 401);
      assert.deepEqual(await response?.json(), { error: "unauthorized" });
    }

    const first = await runPreparedAddon(env, prepareAddonRequest(get(key), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
    const etag = first?.headers.get("ETag") ?? "";

    assert.match(etag, /^"l1-[0-9a-f]{64}"$/u);
    assert.equal((await runPreparedAddon(env, prepareAddonRequest(get(key, { "If-None-Match": etag }), env, "2026-12-09T12:30:00.000Z", undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.status, 304, "the time alone changes nothing");
    f.database.exec("UPDATE qm_accounts SET credit_num = '1', credit_den = '2' WHERE ledger = 'ordinary' AND member_id = 'm4'");
    assert.equal((await runPreparedAddon(env, prepareAddonRequest(get(key, { "If-None-Match": etag }), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.status, 200, "a changed list is a new reply");
    assert.equal((await runPreparedAddon(env, prepareAddonRequest(new Request("https://tigerteam.gg/api/addon/ledger", { method: "POST", headers: { authorization: `Bearer ${key}` } }), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.status, 405);
  } finally {
    f.database.close();
  }
});

function input(actorId: string, path: readonly string[], values: Record<string, string> = {}): CommandInput {
  return { id: "1", actorId, token: "t", channelId: null, name: "qm", path, values: new Map(Object.entries(values)), users: {} };
}

async function say(response: Response): Promise<string> {
  return Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String }) }))(await response.json()).data.content;
}

test("/loot standings shows the order with the caller's place, and /loot history shows the awards that any member may read", async () => {
  const { f, winner, loser } = await seeded();
  const ctx = { env: { DB: f.d1 }, now: NOW };

  try {
    const ordinary = await say(await run(ctx.env.DB, standingsReply(input("m3", ["qm", "standings"], { ledger: "ordinary" }), ctx)));

    assert.match(ordinary, /^\*\*Ordinary\*\*\nMain-spec items\n9 members\n\n\*\*You\*\*/u);
    assert.doesNotMatch(ordinary, /`/u, "no code block and no column table");
    assert.match(ordinary, /\n\n\*\*You\*\*\nPlace \d+ · credit 0\.00 · turn \d+\n\n1\. /u);
    assert.match(ordinary, /^1\. \*\*Birch Vale\*\* · credit \+0\.50 · turn 4 · 0 wins$/mu, "the loser of the Shield gained a share and holds the first place");
    assert.match(ordinary, /^9\. \*\*Alder Stone\*\* · credit -0\.50 · turn 8 · 1 win$/mu, "the winner spent a credit, took the last turn and has one contested win");

    const newcomer = await say(await run(ctx.env.DB, standingsReply(input("late", ["qm", "standings"]), ctx)));

    assert.match(newcomer, /\*\*You\*\*\nPlace 8 · credit 0\.00 · turn 9\nNew, at the back\n/u);
    assert.match(newcomer, /^8\. \*\*Late Comer\*\* · credit 0\.00 · turn 9 · 0 wins · new$/mu, "a new member has a text label");

    const prized = await say(await run(ctx.env.DB, standingsReply(input("m3", ["qm", "standings"], { ledger: "prized" }), ctx)));

    assert.match(prized, /Qualified members claim first\.\n\n\*\*You\*\*/u, "the prized list has an item");
    assert.match(prized, /Legendary lists use this season's opening Prized Main Spec order, not live standings\. See `\/loot legendary`\./u);
    assert.doesNotMatch(ordinary, /Legendary lists use this season's opening Prized Main Spec order/u);
    assert.match(prized, /\*\*You\*\*\nPlace 6 · credit 0\.00 · turn 6\nRecruit\n/u);
    assert.doesNotMatch(prized, /\*\*Recruits\*\*/u, "nobody is qualified, so no recruits heading");

    f.database.exec("UPDATE qm_items SET status = 'ordinary'");
    assert.match(await say(await run(ctx.env.DB, standingsReply(input("m3", ["qm", "standings"], { ledger: "prized" }), ctx))), /Qualified members claim first\.\nNo item is on the prized list yet\. Legendaries always count\.\n\n/u);

    const history = await say(await run(ctx.env.DB, historyReply(input("m4", ["qm", "history"]), ctx)));

    assert.match(history, /^\*\*Loot history\*\* · Test\n\n\*\*[A-Z][a-z]{2} [A-Z][a-z]{2} \d+ · Synthetic test\*\*\n• \*\*Contract Shield\*\* → Alder Stone · Need · 2 claims · -0\.50/u);
    assert.match(await say(await run(ctx.env.DB, historyReply(input("m4", ["qm", "history"], { member: winner }), ctx))), /Contract Shield/u);
    assert.match(await say(await run(ctx.env.DB, historyReply(input("m4", ["qm", "history"], { member: loser }), ctx))), /No award matches yet\./u);
    assert.match(await say(await run(ctx.env.DB, historyReply(input("m4", ["qm", "history"], { item: "contract shield" }), ctx))), /Contract Shield/u);

    f.database.exec("UPDATE qm_seasons SET status = 'closed'");
    assert.equal(await say(await run(ctx.env.DB, standingsReply(input("m3", ["qm", "standings"]), ctx))), "The loot season hasn't started.");
  } finally {
    f.database.close();
  }
});

function crowd(f: Awaited<ReturnType<typeof seeded>>["f"], count: number): void {
  for (let index = 0; index < count; index++) {
    const id = `crowd${String(index).padStart(2, "0")}`;

    f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, 'raider', '[]', '2026-10-01T00:00:00Z')").run(id, id);
    f.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, ?, 'mage', 'frost', 'ranged', 1)").run(id, `Wanderingmage${index}`, "Longsurname");
  }
}

test("a roster of more than 55 members spreads over more messages, and each message and each row fits", async () => {
  const { f } = await seeded();

  try {
    crowd(f, 70);
    const board = await run(f.d1, buildLootBoard(NOW));
    const keys = board.map(message => message.key);

    assert.deepEqual(keys.filter(key => key.startsWith("ordinary")), ["ordinary:0", "ordinary:1", "ordinary:2", "ordinary:3"], "79 rows take four messages");
    assert.equal(keys[0], "head");
    assert.match(board[0]?.content(0) ?? "", /Legendary lists use this season's opening Prized Main Spec order, fixed for the season\. See `\/loot legendary`\./u);
    assert.equal(keys.at(-1), "recent");

    for (const message of board) {
      const content = message.content(1_796_871_600);

      assert.ok(content.length <= 2_000, `${message.key} has ${content.length} characters`);

      assert.ok(!message.key.startsWith("ordinary") || !content.includes("`"), `${message.key} has no code block`);
    }

    const total = board.filter(message => message.key.startsWith("ordinary")).map(message => ranks(message.content(0)).length);

    assert.equal(total.reduce((sum, count) => sum + count, 0), 79);
    assert.ok((total[0] ?? 0) >= 25, "a message holds at least 25 rows");
  } finally {
    f.database.close();
  }
});

const writeSchema = Schema.Struct({ content: Schema.String, flags: Schema.optional(Schema.Finite), allowed_mentions: Schema.Struct({ parse: Schema.Array(Schema.String) }) });

interface Call { readonly method: string; readonly path: string; readonly body: typeof writeSchema.Type | null }

function boardRequest(url: Parameters<typeof fetch>[0], init: RequestInit | undefined) {
  const method = init?.method ?? "GET";
  const path = String(url).replace("https://discord.com/api/v10", "");
  const body = Predicate.isString(init?.body) ? Schema.decodeUnknownSync(writeSchema)(JSON.parse(init.body)) : null;
  const id = path.split("/").at(-1) ?? "";

  return { method, path, body, id };
}

function discord() {
  const calls: Call[] = [];
  const messages = new Map<string, string>();
  let next = 1_000;

  const transport: typeof fetch = async (url, init) => {
    const { method, path, body, id } = boardRequest(url, init);

    calls.push({ method, path, body });

    if (method === "POST") {
      next += 1;
      messages.set(String(next), body?.content ?? "");

      return Response.json({ id: String(next) });
    }

    if (method === "GET") return messages.has(id) ? Response.json({ id }) : Response.json({ message: "Unknown Message" }, { status: 404 });

    if (method === "PATCH") {
      if (!messages.has(id)) return Response.json({ message: "Unknown Message" }, { status: 404 });
      messages.set(id, body?.content ?? "");

      return Response.json({ id });
    }

    messages.delete(id);

    return new Response(null, { status: 204 });
  };

  return { calls, messages, transport, writes: (method: string) => calls.filter(call => call.method === method) };
}

const at = (minutes: number) => new Date(Date.parse(NOW) + minutes * 60_000).toISOString();

function board(DB: D1Database) {
  return { api: discord(), env: { DB, DISCORD_BOT_TOKEN: "t", DISCORD_LOOT_STANDINGS_CHANNEL_ID: CHANNEL } };
}

function addRaid(db: DatabaseSync, start: number, end: number, optional = 0, status = "planned"): void {
  db.prepare("INSERT INTO raids (starts_at, ends_at, instance, size, is_optional, status) VALUES (?, ?, 'Test raid', 20, ?, ?)")
    .run(at(start), at(end), optional, status);
}

function ranks(content: string): number[] {
  return content.split("\n").flatMap(line => {
    const position = /^(\d+)\. /u.exec(line)?.[1];

    return position === undefined ? [] : [Number(position)];
  });
}

test("all 200 board ranks match LedgerData and no page has a code fence or a broken row", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());
  const addMember = f.database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, ?, 'raider', '2026-10-01T00:00:00Z')");
  const addMain = f.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, 'Surname', 'mage', 'frost', 'ranged', 1)");
  const next = randomUint32(0xdec2026);

  for (let index = 0; index < 192; index++) {
    const id = `crowd${index}`;
    const name = [`LongCharacter${index}`, `Étoile${index}`, `龍🐉${index}`, `Name\`\`\`${index}`][next() % 4] ?? assert.fail(id);

    addMember.run(id, id);
    addMain.run(id, name);
  }

  const addon = await run(f.d1, buildLedgerReply("m2", NOW));
  const board = await run(f.d1, buildLootBoard(NOW));

  for (const ledger of LEDGERS) {
    const pages = board.flatMap(message => message.key.startsWith(`${ledger}:`) ? [message.content(0)] : []);
    const exported = addon.ledgers[ledger] ?? assert.fail(ledger);

    assert.equal(exported.length, 200);
    assert.deepEqual(pages.flatMap(ranks), exported.map(row => row.position));
    assert.equal(new Set(exported.map(row => row.member_id)).size, 200);
    assert.ok(exported.every(row => row.name !== "Ash Grove"));

    for (const page of pages) {
      assert.ok(page.length <= 2000);
      assert.ok(!page.includes("\x60"), "a name with backticks is safe outside a code block");
    }
  }
});

test("the standings board keeps 200 rows, one short line each", async t => {
  const { f } = await seeded();

  t.after(() => f.database.close());
  crowd(f, 191);
  const board = await run(f.d1, buildLootBoard(NOW));
  const rows = board.filter(message => message.key.startsWith("ordinary:")).flatMap(message => message.content(0).split("\n")).filter(line => ranks(line).length > 0);

  assert.equal(rows.length, 200);
  const width = Math.max(...rows.map(row => row.length));

  assert.ok(width <= 80, `The longest row has ${width} characters.`);
});

test("/loot standings counts every row omitted from a large list", async t => {
  const { f } = await seeded();

  t.after(() => f.database.close());
  crowd(f, 191);
  const ctx = { env: { DB: f.d1 }, now: NOW };

  for (const ledger of LEDGERS) {
    const content = await say(await run(ctx.env.DB, standingsReply(input("m2", ["loot", "standings"], { ledger }), ctx)));
    const named = content.match(/\n\+(\d+) more\n/u)?.[1];
    const shown = ranks(content);

    assert.ok(content.length <= 2000);
    assert.deepEqual(shown, Array.from({ length: shown.length }, (_, index) => index + 1));
    assert.equal(Number(named ?? "0"), 200 - shown.length, ledger);
  }
});

test("the next due tick rebuilds the board after a loot edit and skips unchanged data", async t => {
  const { f } = await seeded();

  addRaid(f.database, 0, 120);
  const queries: string[] = [];

  const db = { prepare: interceptDatabase(f.d1, { onPrepare: sql => queries.push(sql) }).prepare };

  t.after(() => f.database.close());
  const { api, env } = board(db);

  async function tick(minutes: number) {
    const now = at(minutes);
    const task = "loot standings board";

    if (!isDue(task, await run(f.d1, loadLastRuns()), now)) return;
    await run(env.DB, runLootBoard(env, now, withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit())));
    await run(f.d1, saveRuns([task], now));
  }

  await tick(0);
  assert.ok(queries.some(sql => sql.includes("FROM qm_accounts")));
  const before = api.calls.length;

  queries.length = 0;
  await tick(15);
  assert.equal(api.calls.length, before, "unchanged data makes no Discord call");
  assert.equal(queries.length, 3, "only the raid window, signature, and board state are read");

  f.database.prepare("UPDATE qm_drops SET item_name = 'Corrected Shield' WHERE item_name = 'Contract Shield'").run();
  await tick(20);
  assert.equal(api.calls.length, before, "the edit waits for the next scheduled check");
  await tick(30);
  assert.ok(queries.some(sql => sql.includes("FROM qm_accounts")));
  assert.match([...api.messages.values()].join("\n"), /Corrected Shield/u);
});

test("the board checks once after a release outside a raid window", async t => {
  const { f } = await seeded();

  t.after(() => f.database.close());
  const { api, env } = board(f.d1);

  await run(env.DB, runLootBoard(env, NOW, withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit())));
  const row = f.database.prepare("SELECT json_extract(value, '$.signature') AS signature FROM settings WHERE key = ?").get(LOOT_BOARD_KEY);
  const signature = Schema.decodeUnknownSync(Schema.String)(row?.signature);

  assert.ok(BOT_VERSION && signature.startsWith(`${BOT_VERSION}:`));
  f.database.prepare(`UPDATE settings
    SET value = json_set(value, '$.code_version', '0.0.0', '$.messages[0].fingerprint', 'old-head')
    WHERE key = ?`).run(LOOT_BOARD_KEY);

  await run(env.DB, runLootBoard(env, at(15), withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit())));
  assert.equal(api.writes("PATCH").length, 1);

  const checked = api.calls.length;

  await run(env.DB, runLootBoard(env, at(30), withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit())));
  assert.equal(api.calls.length, checked);
});

test("writes during a refresh share one follow-up edit of the changed message", async t => {
  const { f } = await seeded();

  t.after(() => f.database.close());
  const { api, env } = board(f.d1);

  await run(env.DB, runLootBoard(env, NOW, withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit())));
  f.database.exec("UPDATE qm_seasons SET name = 'First edit' WHERE status = 'open'");
  let callsDuringFirstEdit: number | null = null;
  let paused = false;

  const transport: typeof fetch = async (url, init) => {
    if (!paused && init?.method === "PATCH") {
      paused = true;
      const before = api.calls.length;

      f.database.exec("UPDATE qm_seasons SET name = 'Second edit' WHERE status = 'open'");
      await run(env.DB, runLootBoard(env, at(2), withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "write"));
      f.database.exec("UPDATE qm_seasons SET name = 'Third edit' WHERE status = 'open'");
      await run(env.DB, runLootBoard(env, at(3), withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "write"));
      callsDuringFirstEdit = api.calls.length - before;
    }

    return api.transport(url, init);
  };

  await run(env.DB, runLootBoard(env, at(1), withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "write"));
  assert.equal(callsDuringFirstEdit, 0);
  assert.deepEqual(api.writes("PATCH").map(call => call.body?.content.split("\n")[0]), ["**Loot standings · First edit**", "**Loot standings · Third edit**"]);
});

test("the next tick finds a write whose refresh stopped before it took the claim", async t => {
  const { f } = await seeded();

  t.after(() => f.database.close());
  const { api, env } = board(f.d1);

  await run(env.DB, runLootBoard(env, NOW, withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit())));
  f.database.exec("UPDATE qm_seasons SET name = 'First edit' WHERE status = 'open'");

  const db = { prepare: interceptDatabase(f.d1, { onPrepare(sql) {
    if (sql.includes("json_extract(settings.value, '$.until')")) throw new Error("Claim failed");
  } }).prepare };

  let stopped = false;

  const transport: typeof fetch = async (url, init) => {
    if (!stopped && init?.method === "PATCH") {
      f.database.exec("UPDATE qm_seasons SET name = 'Second edit' WHERE status = 'open'");
      stopped = await run(db, runLootBoard(env, at(2), withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit()), "write")).then(() => false, () => true);
    }

    return api.transport(url, init);
  };

  await run(env.DB, runLootBoard(env, at(1), withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "write"));
  assert.equal(stopped, true);
  assert.doesNotMatch([...api.messages.values()].join("\n"), /Second edit/u);
  await run(env.DB, runLootBoard(env, at(15), withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit())));
  assert.match([...api.messages.values()].join("\n"), /Second edit/u);
});

test("each loot write changes the board signature", async t => {
  const { f } = await seeded();

  t.after(() => f.database.close());
  const { api, env } = board(f.d1);
  const gm = { member_id: "gm" };
  const signature = () => Schema.decodeUnknownSync(Schema.String)(f.database.prepare("SELECT json_extract(value, '$.signature') AS signature FROM settings WHERE key = ?").get(LOOT_BOARD_KEY)?.signature);

  f.database.prepare(`INSERT INTO signups (raid_id, member_id, character_id, state, updated_at)
    SELECT 1, member_id, id, 'in', ? FROM characters WHERE member_id = 'm3' AND is_main = 1`).run(NOW);

  const cases = [
    ["officer attendance", async () => {
      assert.equal(await run(f.d1, recordAttendance(gm, { raidId: 1, memberId: "m3", status: "late", minutes: 45, now: NOW })), "recorded");
    }],
    ["bench mark", async () => {
      assert.equal((await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.markBench(gm, { raidId: 1, memberId: "m4", fromMinute: 0, toMinute: 60, now: NOW })))).outcome, "marked");
    }],
    ["prized review", async () => {
      const result = await run(f.d1, reviewLootItems(gm, [{ ref: { name: "Crown" }, status: "ordinary" }], NOW));

      assert.ok(result.outcome === "ok" && result.value.changed === 1);
    }],
    ["assigned addon award", () => {
      const result = f.database.prepare(`INSERT INTO addon_awards (slot_key, raid_id, ord, item_id, item_name, boss, state, drop_id, settled_at, kind)
        SELECT 'assigned:1', raid_id, 2, item_id, item_name, boss, 'delivered', id, ?, 'assigned' FROM qm_drops WHERE state = 'delivered'`).run(NOW);

      assert.equal(result.changes, 1);
    }],
    ["award removal", () => {
      assert.equal(f.database.prepare("UPDATE qm_drops SET state = 'cancelled' WHERE state = 'delivered'").run().changes, 1);
    }],
    ["season start", async () => {
      assert.equal((await run(f.d1, startSeason(gm, { name: "Next season", seed: "fixture", now: NOW }))).outcome, "ok");
    }],
  ] as const;

  await run(env.DB, runLootBoard(env, NOW, withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit())));

  for (const [index, [name, write]] of cases.entries()) {
    await t.test(name, async () => {
      const before = signature();

      await write();
      await run(env.DB, runLootBoard(env, at((index + 1) * 15), withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit()), "write"));
      assert.notEqual(signature(), before);
    });
  }
});

for (const failure of ["Discord refusal", "database error"] as const) {
  test(`the next tick repairs an off-raid refresh after a ${failure}`, async t => {
    const { f } = await seeded();

    t.after(() => f.database.close());
    const api = discord();
    const env = { DB: f.d1, DISCORD_BOT_TOKEN: "t", DISCORD_LOOT_STANDINGS_CHANNEL_ID: CHANNEL };

    await run(env.DB, runLootBoard(env, NOW, withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit())));
    f.database.exec("UPDATE qm_drops SET item_name = 'Corrected Shield'");

    if (failure === "Discord refusal") {
      const refused: typeof fetch = (url, init) => init?.method === "PATCH"
        ? Promise.resolve(new Response(null, { status: 403 }))
        : api.transport(url, init);

      await run(env.DB, runLootBoard(env, at(1), withDiscordGlobalLimit(refused, createDiscordGlobalLimit()), "write"));
    } else {
      const db = { prepare: interceptDatabase(f.d1, { onPrepare(sql) {
        if (sql.startsWith("SELECT id, name, seed, started_at, ledger_revision FROM qm_seasons")) throw new Error("Board build failed");
      } }).prepare };

      await assert.rejects(run(db, runLootBoard(env, at(1), withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit()), "write")), /Board build failed/u);
    }

    assert.doesNotMatch([...api.messages.values()].join("\n"), /Corrected Shield/u);
    await run(env.DB, runLootBoard(env, at(15), withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit())));
    assert.match([...api.messages.values()].join("\n"), /Corrected Shield/u);
  });
}

test("the board restores an unchanged message at the start of each official raid window", async t => {
  const { f } = await seeded();

  t.after(() => f.database.close());
  const { api, env } = board(f.d1);

  addRaid(f.database, 30, 150);
  addRaid(f.database, 90, 210);
  await run(env.DB, runLootBoard(env, NOW, withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit())));

  for (const start of [30, 90]) {
    const prized = [...api.messages].find(([, text]) => text.startsWith("**Prized**"));

    assert.ok(prized);
    api.messages.delete(prized[0]);
    const before = api.calls.length;

    await run(env.DB, runLootBoard(env, at(start - 15), withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit())));
    assert.equal(api.calls.length, before);
    await run(env.DB, runLootBoard(env, at(start), withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit())));
    assert.ok([...api.messages.values()].includes(prized[1]));
  }
});

for (const [name, optional, status] of [["optional", 1, "planned"], ["cancelled", 0, "cancelled"]] as const) {
  test(`a ${name} raid does not start board checks`, async t => {
    const { f } = await seeded();

    t.after(() => f.database.close());
    addRaid(f.database, 15, 120, optional, status);
    const api = discord();
    const env = { DB: f.d1, DISCORD_BOT_TOKEN: "t", DISCORD_LOOT_STANDINGS_CHANNEL_ID: CHANNEL };

    await run(env.DB, runLootBoard(env, NOW, withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit())));
    f.database.exec("UPDATE qm_drops SET item_name = 'Corrected Shield'");
    const queries: string[] = [];

    const db = { prepare: interceptDatabase(f.d1, { onPrepare: sql => queries.push(sql) }).prepare };

    const before = api.calls.length;

    await run(db, runLootBoard(env, at(15), withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit())));
    assert.equal(api.calls.length, before);
    assert.equal(queries.length, 2);
    assert.ok(queries.every(sql => !sql.includes("FROM loot_board_revision")));
  });
}

test("the raid window includes the start and 12 hours after the recorded end", async t => {
  const { f } = await seeded();

  t.after(() => f.database.close());
  addRaid(f.database, 0, 120);
  f.database.prepare("UPDATE raids SET starts_at = ? WHERE starts_at = ?").run(NOW.replace(".000Z", "Z"), NOW);
  const { api, env } = board(f.d1);

  await run(env.DB, runLootBoard(env, at(-15), withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit())));
  f.database.exec("UPDATE qm_drops SET item_name = 'Corrected Shield'");
  await run(env.DB, runLootBoard(env, NOW, withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit())));
  assert.match([...api.messages.values()].join("\n"), /Corrected Shield/u);

  f.database.exec("UPDATE qm_drops SET item_name = 'Final Shield'");
  await run(env.DB, runLootBoard(env, at(840), withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit())));
  assert.match([...api.messages.values()].join("\n"), /Final Shield/u);

  f.database.exec("UPDATE qm_drops SET item_name = 'Later Shield'");
  const before = api.calls.length;

  await run(env.DB, runLootBoard(env, at(841), withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit())));
  assert.equal(api.calls.length, before);
});

for (const [name, statement] of [["raid window", "AS raid_start"], ["signature", "FROM loot_board_revision"]] as const) {
  test(`if the ${name} query fails, the board still checks its messages`, async t => {
    const { f } = await seeded();

    t.after(() => f.database.close());
    t.mock.method(console, "error", () => undefined);
    const api = discord();
    const env = { DB: f.d1, DISCORD_BOT_TOKEN: "t", DISCORD_LOOT_STANDINGS_CHANNEL_ID: CHANNEL };

    await run(env.DB, runLootBoard(env, NOW, withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit())));
    const [first] = api.messages.keys();

    assert.ok(first);
    api.messages.delete(first);

    const db = { prepare: interceptDatabase(f.d1, { onPrepare(sql) {
      if (sql.includes(statement)) throw new Error("Query failed");
    } }).prepare };

    if (name === "raid window") f.database.exec("UPDATE qm_drops SET item_name = 'Corrected Shield'");
    else addRaid(f.database, 15, 120);
    await run(db, runLootBoard(env, at(15), withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit())));
    assert.equal(api.messages.size, 5);
    assert.ok(!api.messages.has(first));
    assert.match([...api.messages.values()][0] ?? "", /^\*\*Loot standings/u);
  });
}

test("LedgerData keeps the season name, standings, and award count on one season at rollover", async t => {
  const { f } = await seeded();

  t.after(() => f.database.close());
  const before = await run(f.d1, buildLedgerReply("m2", NOW));
  let transition: Promise<StartSeasonOutcome> | undefined;

  const db = interceptDatabase(f.d1, {
    async beforeFirst(query) {
      if (query.includes("FROM qm_seasons WHERE status = 'open'") && transition === undefined) {
        transition = run(f.d1, startSeason({ member_id: "gm" }, { name: "Next", seed: "unused", now: NOW }));
        await transition;
      }
    },
  });

  const result = await run(db, buildLedgerReply("m2", NOW));
  const after = await run(f.d1, buildLedgerReply("m2", NOW));

  const snapshot = (reply: typeof result) => ({
    season: reply.season?.name,
    ordinary: reply.ledgers["ordinary"]?.map(row => `${row.name}: ${row.credit}`),
    items: reply.awards.map(row => row.item_name),
    total: reply.awards_total,
  });

  assert.equal((await transition)?.outcome, "ok");
  assert.deepEqual(snapshot(result), snapshot(result.season?.name === before.season?.name ? before : after));
});

test("the addon and history keep the newest delivered awards in order after edits and removals", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());
  const add = f.database.prepare("INSERT INTO qm_drops (id, season_id, raid_id, boss, item_name, prized, state, opened_by, opened_at, winner_id) VALUES (?, 1, 1, 'Boss', ?, 0, 'delivered', 'gm', ?, 'm1')");
  const next = randomUint32(0xdec2026);

  const awards = Array.from({ length: 513 }, (_, index) => ({
    id: index + 1, name: `Item ${index + 1}`, when: new Date(Date.parse("2026-09-18T18:00:00Z") + next() % 30 * 1000).toISOString(),
  }));

  for (const entry of awards) add.run(entry.id, entry.name, entry.when);
  const expected = awards.toSorted((left, right) => right.when.localeCompare(left.when) || right.id - left.id);
  const removed = expected.shift() ?? assert.fail("No award to delete");
  const edited = expected[0] ?? assert.fail("No award to edit");

  f.database.prepare("DELETE FROM qm_drops WHERE id = ?").run(removed.id);
  edited.name += " revised";
  f.database.prepare("UPDATE qm_drops SET item_name = ? WHERE id = ?").run(edited.name, edited.id);
  const addon = await run(f.d1, buildLedgerReply("m2", NOW));
  const slash = await say(await run(f.d1, historyReply(input("m2", ["loot", "history"]), { now: NOW })));

  assert.equal(addon.awards_total, expected.length);
  assert.deepEqual(addon.awards.map(row => row.id), expected.slice(0, 500).map(row => row.id));
  assert.deepEqual([...slash.matchAll(/^• \*\*(.*?)\*\*/gmu)].map(match => match[1]), expected.slice(0, 10).map(row => row.name));
});

test("the latest award stays visible when its raid started before another raid", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());
  f.database.exec(`
    INSERT INTO raids (id, season_id, starts_at, ends_at, instance, size, status)
    VALUES (2, 1, '2026-09-18T18:00:00Z', '2026-09-18T20:00:00Z', 'Second raid', 10, 'done');
  `);
  const add = f.database.prepare("INSERT INTO qm_drops (season_id, raid_id, boss, item_name, prized, state, opened_by, opened_at, winner_id) VALUES (1, ?, 'Boss', ?, 0, 'delivered', 'gm', ?, 'm1')");

  add.run(1, "Newest Shield", "2026-09-18T18:45:00Z");

  for (let index = 0; index < 10; index++) add.run(2, `Earlier item ${index}`, "2026-09-18T18:10:00Z");
  const addon = await run(f.d1, buildLedgerReply("m2", NOW));
  const history = await say(await run(f.d1, historyReply(input("m2", ["loot", "history"]), { now: NOW })));
  const board = await run(f.d1, buildLootBoard(NOW));
  const recent = board.find(message => message.key === "recent")?.content(0) ?? assert.fail("No recent drops page");

  assert.deepEqual({
    firstInAddon: addon.awards[0]?.item_name, visibleInHistory: history.includes("Newest Shield"), visibleInBoard: recent.includes("Newest Shield"),
  }, { firstInAddon: "Newest Shield", visibleInHistory: true, visibleInBoard: true });
});

test("history keeps raw backticks in a raid title from opening a code fence", async t => {
  const { f } = await seeded();

  t.after(() => f.database.close());
  f.database.prepare("UPDATE raids SET title = ? WHERE id = 1").run("Raid\n\x60\x60\x60\nSecond line");
  const content = await say(await run(f.d1, historyReply(input("m2", ["loot", "history"]), { now: NOW })));

  assert.match(content, /Contract Shield/u);
  assert.doesNotMatch(content, /^\x60{3}/mu);
});

test("the board does nothing without a channel, posts once in order, and edits a message only when its text changed", async () => {
  const { f } = await seeded();

  try {
    const quiet = discord();

    await run(f.d1, runLootBoard({ DISCORD_BOT_TOKEN: "t" }, NOW, withDiscordGlobalLimit(quiet.transport, createDiscordGlobalLimit())));
    assert.equal(quiet.calls.length, 0, "no channel id, no call");

    const api = discord();
    const env = { DB: f.d1, DISCORD_BOT_TOKEN: "t", DISCORD_LOOT_STANDINGS_CHANNEL_ID: CHANNEL };

    await run(env.DB, runLootBoard(env, NOW, withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit())));
    assert.deepEqual(api.writes("POST").map(call => call.path), Array.from({ length: 5 }, () => `/channels/${CHANNEL}/messages`));
    assert.deepEqual(readBoardState(f.database).messages.map(entry => entry.key), ["head", "ordinary:0", "prized:0", "offspec:0", "recent"]);
    assert.ok(api.writes("POST").every(call => call.body?.flags === 4_096 && call.body.allowed_mentions.parse.length === 0), "silent and no mention");
    assert.match(String(api.writes("POST").at(-1)?.body?.content), /Contract Shield\*\* → [^·]+ · Need · 2 claims · -0\.50/u);

    const written = () => api.calls.filter(call => call.method !== "GET");
    const before = written().length;

    await run(env.DB, runLootBoard(env, at(5), withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit()), "write"));
    await run(env.DB, runLootBoard(env, at(10), withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit()), "write"));
    assert.equal(written().length, before, "the same lists change nothing");

    f.database.exec("UPDATE qm_accounts SET credit_num = '1', credit_den = '2' WHERE ledger = 'offspec' AND member_id = 'm4'");
    await run(env.DB, runLootBoard(env, at(15), withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit()), "write"));
    const edited = written().slice(before);

    assert.deepEqual(edited.map(call => call.method), ["PATCH", "PATCH"], "the offspec list and the head, no other message");
    assert.deepEqual(edited.map(call => call.path.split("/").at(-1)), [readBoardState(f.database).messages[0]?.id, readBoardState(f.database).messages[3]?.id], "the head, then the offspec list");
    assert.match(String(edited[0]?.body?.content), /Last change: <t:\d+:f>/u);

    const later = api.calls.length;

    f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('m6', 'Newcomer', 'trial', '[]', ?)").run(at(16));
    await run(env.DB, runLootBoard(env, at(20), withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit()), "write"));
    assert.ok(api.calls.length > later, "a new member with a raid rank is on the board");
    assert.match([...api.messages.values()].join("\n"), /Newcomer/u);
  } finally {
    f.database.close();
  }
});

test("a message that was deleted by hand is posted again with the rest, in order, and the old ones go", async () => {
  const { f } = await seeded();

  try {
    const api = discord();
    const env = { DB: f.d1, DISCORD_BOT_TOKEN: "t", DISCORD_LOOT_STANDINGS_CHANNEL_ID: CHANNEL };

    await run(env.DB, runLootBoard(env, NOW, withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit())));
    const first = [...api.messages.keys()];

    api.messages.delete(first[2] ?? "");
    f.database.exec("UPDATE qm_accounts SET credit_num = '1', credit_den = '2' WHERE ledger = 'prized' AND member_id = 'm4'");
    await run(env.DB, runLootBoard(env, at(5), withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit()), "write"));

    const now = [...api.messages.keys()];

    assert.equal(now.length, 5);
    assert.ok(now.every(id => !first.includes(id)), "all five are new messages");
    assert.equal(api.writes("POST").length, 10);
    assert.equal(api.writes("DELETE").length, 5, "the old five are deleted, also the one that was gone");
    assert.match([...api.messages.values()][2] ?? "", /^\*\*Prized\*\*/u, "the order is the same");
    assert.equal(readBoardState(f.database).stale.length, 0);
  } finally {
    f.database.close();
  }
});

test("with no season the board is one message, and the lists are posted when the season starts", async () => {
  const { f } = await seeded();

  try {
    f.database.exec("UPDATE qm_seasons SET status = 'closed'");
    const api = discord();
    const env = { DB: f.d1, DISCORD_BOT_TOKEN: "t", DISCORD_LOOT_STANDINGS_CHANNEL_ID: CHANNEL };

    await run(env.DB, runLootBoard(env, NOW, withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit())));
    assert.deepEqual([...api.messages.values()].map(text => text.split("\n")[0]), ["**Loot standings**"]);
    f.database.exec("UPDATE qm_seasons SET status = 'open'");
    await run(env.DB, runLootBoard(env, at(5), withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit()), "write"));
    assert.equal(api.messages.size, 5);
    assert.equal(api.writes("POST").length, 5, "the head is edited in place and four are added");
    assert.equal(api.writes("PATCH").length, 1);
    assert.equal(api.writes("DELETE").length, 0);
  } finally {
    f.database.close();
  }
});

type Fault = "none" | "post-lost" | "post-failed" | "patch-failed" | "rate-limit" | "hand-delete" | "stall";

const BOT_ID = "800000000000000001";

function channelWithFaults() {
  const messages = new Map<string, { readonly content: string; readonly author: string }>();
  const writes: { readonly method: string; readonly body: typeof writeSchema.Type | null }[] = [];
  let next = 5_000;
  let fault: Fault = "none";
  let stall: (() => Promise<void>) | null = null;

  const transport: typeof fetch = async (url, init) => {
    const { method, path, body, id } = boardRequest(url, init);

    if (method !== "GET") writes.push({ method, body });

    if (path === "/users/@me") return Response.json({ id: BOT_ID });

    if (method === "GET" && path.includes("?limit=")) return Response.json([...messages].reverse().map(([key, message]) => ({ id: key, content: message.content, author: { id: message.author } })));

    if (method === "GET") return messages.has(id) ? Response.json({ id }) : Response.json({ message: "Unknown Message" }, { status: 404 });

    if (fault === "rate-limit" && method !== "DELETE") {
      fault = "none";

      throw new Error("Discord rate limit");
    }

    if (method === "POST") {
      if (fault === "post-failed") {
        fault = "none";

        return new Response(null, { status: 500 });
      }

      if (stall !== null) {
        const other = stall;

        stall = null;
        await other();
      }

      next += 1;
      messages.set(String(next), { content: body?.content ?? "", author: BOT_ID });

      if (fault === "post-lost") {
        fault = "none";

        throw new Error("The answer was lost");
      }

      return Response.json({ id: String(next) });
    }

    if (method === "PATCH") {
      if (fault === "patch-failed") {
        fault = "none";

        return new Response(null, { status: 500 });
      }

      if (!messages.has(id)) return Response.json({ message: "Unknown Message" }, { status: 404 });
      messages.set(id, { content: body?.content ?? "", author: BOT_ID });

      return Response.json({ id });
    }

    messages.delete(id);

    return new Response(null, { status: 204 });
  };

  return {
    messages, writes, transport,
    inject(next: Fault) { fault = next; },
    onNextPost(task: () => Promise<void>) { stall = task; },
  };
}

for (const seed of [0x4201, 0x4202, 0x4203]) {
  test(`the board ends as one ordered set of short messages with no mention after lost posts, failed edits, rate limits, deleted messages and a stalled writer, seed ${seed}`, async () => {
    const { f } = await seeded();

    try {
      const random = randomUint32(seed);
      const channel = channelWithFaults();
      const env = { DB: f.d1, DISCORD_BOT_TOKEN: "t", DISCORD_LOOT_STANDINGS_CHANNEL_ID: CHANNEL };
      const faults: Fault[] = ["post-lost", "post-failed", "patch-failed", "rate-limit", "hand-delete", "stall"];
      let minutes = 0;

      addRaid(f.database, 0, 120);

      for (let round = 0; round < 14; round++) {
        const fault = faults[random() % faults.length] ?? "none";

        if (round % 2 === 1) f.database.exec(`UPDATE qm_accounts SET credit_num = '${1 + round}', credit_den = '3' WHERE ledger = 'prized' AND member_id = 'm4'`);

        if (round === 0 || fault === "post-lost" || fault === "post-failed") f.database.exec("DELETE FROM settings WHERE key = 'loot_standings_board'");

        if (fault === "hand-delete") {
          const ids = [...channel.messages.keys()];
          const gone = ids[random() % Math.max(ids.length, 1)];

          if (gone !== undefined) channel.messages.delete(gone);
        } else if (fault === "stall") {
          const later = minutes + 5;

          channel.onNextPost(async () => { await run(env.DB, runLootBoard(env, at(later), withDiscordGlobalLimit(channel.transport, createDiscordGlobalLimit()))); });
          f.database.exec("DELETE FROM settings WHERE key = 'loot_standings_board'");
        } else channel.inject(fault);

        await run(env.DB, runLootBoard(env, at(minutes), withDiscordGlobalLimit(channel.transport, createDiscordGlobalLimit()))).catch(() => undefined);
        minutes += 10;
      }

      await run(env.DB, runLootBoard(env, at(minutes), withDiscordGlobalLimit(channel.transport, createDiscordGlobalLimit())));
      await run(env.DB, runLootBoard(env, at(minutes + 15), withDiscordGlobalLimit(channel.transport, createDiscordGlobalLimit())));

      minutes += 24 * 60 + 15;
      addRaid(f.database, minutes, minutes + 120);
      await run(env.DB, runLootBoard(env, at(minutes), withDiscordGlobalLimit(channel.transport, createDiscordGlobalLimit())));

      const layout = await run(f.d1, buildLootBoard(at(minutes)));
      const shown = [...channel.messages.values()].map(message => message.content);

      assert.equal(shown.length, layout.length, "one set");
      assert.deepEqual(shown.slice(1), layout.slice(1).map(message => message.content(0)), "in the order of the layout");
      assert.match(shown[0] ?? "", /^\*\*Loot standings/u);
      assert.ok(shown.every(text => text.length < 2_000), "every message fits");
      assert.ok(channel.writes.every(write => write.body === null || write.body.allowed_mentions.parse.length === 0), "no write mentions anyone");
      assert.equal(readBoardState(f.database).stale.length, 0, "nothing is left to delete");
    } finally {
      f.database.close();
    }
  });
}

test("a member name outside a code block cannot start markdown, and the prized recruits get a heading", () => {
  const base = { memberId: "m", displayName: "x", class: null, credit: "0", creditDecimal: 0, turn: 1, wins: 0, isNew: false, qualified: true };
  const rows = [{ ...base, position: 1, name: "*Bold* _it_ ~s~ a|b" }, { ...base, position: 2, name: "Back`tick", qualified: false, turn: 2 }];
  const lines = tableLines("prized", rows);

  const name = "[Name](https://example.invalid) <@123456789012345678> <#123456789012345678> <t:0:R>";
  const line = tableLines("ordinary", [{ ...base, name, position: 1 }])[0] ?? "";

  assert.ok(line.includes("\\[Name\\]\\("));
  assert.doesNotMatch(line, /https:\/\/|<[@#]|<t:/u);
  assert.equal(lines[0], "1. **\\*Bold\\* \\_it\\_ \\~s\\~ a\\|b** · credit 0.00 · turn 1 · 0 wins · ✓");
  assert.equal(lines[1], "**Recruits**\n2. **Back'tick** · credit 0.00 · turn 2 · 0 wins");
  assert.equal(tableLines("ordinary", rows)[1], "2. **Back'tick** · credit 0.00 · turn 2 · 0 wins");
});

test("a held sixth raid stays out of the loot board, slash command, chat tools, and exported ledger until publication", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());

  for (let id = 2; id <= 7; id++) {
    const heldUntil = id === 7 ? "2026-12-20T00:00:00.000Z" : null;

    f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status, is_optional, held_until) VALUES (?, ?, ?, 'Past', 10, 'done', 0, ?)").run(id, `2026-09-0${id}T17:00:00Z`, `2026-09-0${id}T19:00:00Z`, heldUntil);
    f.database.prepare("INSERT INTO attendance (raid_id, member_id, status, minutes, recorded_by, recorded_at) VALUES (?, 'm4', 'present', 60, 'officer', ?)").run(id, `2026-09-0${id}T19:00:00Z`);
  }

  f.database.exec("UPDATE qm_accounts SET credit_num = '-3', credit_den = '1' WHERE ledger = 'prized' AND member_id = 'm4'");

  // SAFETY: synthetic RequestEnv supplies only the D1 binding read by lootGearTools and /qm read handlers.
  const env = { DB: f.d1 } as WithDb<RequestEnv>;
  // SAFETY: synthetic CommandContext carries the D1 env and request clock required by /qm me, item, and standings.
  const ctx = { env, now: NOW } as WithDbContext<CommandContext>;

  const exportedRow = Schema.Struct({ member_id: Schema.String, position: Schema.Finite, qualified: Schema.Boolean });
  const chatStandings = Schema.Struct({ you: Schema.NullOr(Schema.Struct({ position: Schema.Finite, qualified: Schema.Boolean })) });
  const chatMyLoot = Schema.Struct({ qualified: Schema.Boolean, creditedRaids: Schema.Finite });
  const chatItem = Schema.Struct({ ifYouClaimNeed: Schema.NullOr(Schema.Struct({ group: Schema.String, ledger: Schema.String })) });

  const runTool = async (requester: string, name: "loot_standings" | "my_loot" | "loot_item", args: Readonly<Record<string, string>>): Promise<string> => {
    const tool = (effectTools(env, lootGearTools(env, { requester, requestId: "held-check", now: NOW }))).find(entry => entry.definition.function.name === name);

    assert.ok(tool, name);

    return runPure(tool.run(JSON.stringify(args)));
  };

  async function assertVisibility(published: boolean) {
    const board = (await run(f.d1, buildLootBoard(NOW))).find(message => message.key === "prized:0")?.content(0) ?? "";
    const boardLine = board.split("\n").find(line => line.includes("Dusk Fern")) ?? "";
    const memberSlash = await say(await run(ctx.env.DB, standingsReply(input("m3", ["qm", "standings"], { ledger: "prized" }), ctx)));
    const officerSlash = await say(await run(ctx.env.DB, standingsReply(input("officer", ["qm", "standings"], { ledger: "prized" }), ctx)));
    const meReply = await runPrepared(ctx.env, prepareLootCommand(input("m4", ["qm", "me"]), ctx));
    const itemReply = await runPrepared(ctx.env, prepareLootCommand(input("m4", ["qm", "item"], { item: "Crown" }), ctx));
    const meText = meReply === null ? "" : await say(meReply);
    const itemText = itemReply === null ? "" : await say(itemReply);
    const chatList = Schema.decodeUnknownSync(chatStandings)(JSON.parse(await runTool("m4", "loot_standings", { ledger: "prized" })));
    const chatMe = Schema.decodeUnknownSync(chatMyLoot)(JSON.parse(await runTool("m4", "my_loot", {})));
    const chatCrown = Schema.decodeUnknownSync(chatItem)(JSON.parse(await runTool("m4", "loot_item", { item: "Crown" })));
    const memberExport = await run(f.d1, buildLedgerReply("m3", NOW));
    const officerExport = await run(f.d1, buildLedgerReply("officer", NOW));
    const exportedM4 = Schema.decodeUnknownSync(Schema.Array(exportedRow))(memberExport.ledgers["prized"]).find(entry => entry.member_id === "m4");

    assert.equal(boardLine.includes("✓"), published);
    assert.equal(boardLine.startsWith("1. "), published);
    assert.equal((memberSlash.split("\n").find(line => line.includes("Dusk Fern")) ?? "").includes("✓"), published);
    assert.equal((officerSlash.split("\n").find(line => line.includes("Dusk Fern")) ?? "").includes("✓"), published);
    assert.match(meText, published ? /Qualified for prized priority \(6 credited raids\)/u : /Recruit: 5 of 6 credited raids/u);
    assert.match(itemText, published ? /qualified main/iu : /recruit/iu);
    assert.equal(chatList.you?.qualified, published);
    assert.equal(chatList.you?.position === 1, published);
    assert.equal(chatMe.qualified, published);
    assert.equal(chatMe.creditedRaids, published ? 6 : 5);
    assert.equal(chatCrown.ifYouClaimNeed?.group, published ? "qualified main" : "recruit main");
    assert.equal(exportedM4?.qualified, published);
    assert.equal(exportedM4?.position === 1, published);
    assert.deepEqual(officerExport.ledgers, memberExport.ledgers);
  }

  await assertVisibility(false);
  f.database.exec("UPDATE raids SET held_until = NULL WHERE id = 7");
  await assertVisibility(true);
});

const TALDRAMIR_CHECKS = { F1: "ok", F2: "ok", F3: "ok", F4: "ok" } as const;

function readBoardState(db: DatabaseSync) {
  return Schema.decodeUnknownSync(Schema.Struct({
    messages: Schema.Array(Schema.Struct({ key: Schema.String, id: Schema.String })),
    stale: Schema.Array(Schema.String),
    signature: Schema.NullOr(Schema.String),
  }))(JSON.parse(String(db.prepare("SELECT value FROM settings WHERE key = ?").get(LOOT_BOARD_KEY)?.["value"])));
}

test("the live Taldramir section stays absent before publication, appends in place, and edits through activation without private data", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());
  const { api, env } = board(f.d1);

  await run(env.DB, runLootBoard(env, NOW, withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit())));
  const initial = readBoardState(f.database).messages;

  assert.deepEqual(initial.map(entry => entry.key), ["head", "ordinary:0", "prized:0", "offspec:0", "recent"]);
  const beforePublishPosts = api.writes("POST").length;

  await run(f.d1, runLegendaryOfficerAction(undefined, { memberId: "gm", now: NOW, key: "pub" }, "taldramir", {
    action: "publish", reason: "Private launch reason", classes: ["WARRIOR"], roles: ["dps"], components: [],
  }));
  await run(env.DB, runLootBoard(env, at(1), withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit()), "write"));

  const afterPublish = readBoardState(f.database).messages;

  assert.deepEqual(afterPublish.map(entry => entry.key), ["head", "ordinary:0", "prized:0", "offspec:0", "recent", "taldramir:0"]);
  assert.deepEqual(afterPublish.slice(0, 5).map(entry => entry.id), initial.map(entry => entry.id), "existing board messages stay in place");
  assert.equal(api.writes("POST").length, beforePublishPosts + 1);
  assert.equal(api.writes("DELETE").length, 0);

  const emptySection = api.messages.get(afterPublish[5]?.id ?? "") ?? "";

  assert.match(emptySection, /^\*\*Taldramir, the Whispering Wood\*\*/u);
  assert.match(emptySection, /Not active yet/u);
  assert.match(emptySection, /`\/me legendary` \(`action: join`\)/u);
  assert.match(emptySection, /No eligible members are opted in yet\./u);
  assert.doesNotMatch(emptySection, /Private launch reason/u);

  f.database.prepare("UPDATE characters SET first_name = ? WHERE member_id = 'm1' AND is_main = 1").run("*Alder* <@999>");
  f.database.prepare("UPDATE members SET display_name = 'SecretDiscordAlias' WHERE id = 'm2'").run();

  for (const memberId of ["m1", "m2", "m3", "m4", "m5", "officer"]) {
    await run(f.d1, runLegendaryMemberAction({ memberId, now: at(2), key: `join-${memberId}` }, "taldramir", { action: "join" }));
  }

  f.database.prepare("INSERT INTO qm_chain_events (chain_id, member_id, kind, source, by, at) VALUES (1, 'm3', 'holder', 'member', 'm3', ?)").run(at(2));
  f.database.prepare("INSERT INTO qm_chain_copies (copy_key, raid_id, chain_id, first_slot_key, decision, recorded_at) VALUES ('1:s:266151:1', 1, 1, 's', ?, ?)")
    .run(JSON.stringify({ winner: "m4", unresolved: true }), at(2));
  f.database.prepare("UPDATE qm_chain_member_history SET at = '2026-09-10T00:00:00.000Z' WHERE member_id = 'm5'").run();
  await run(f.d1, assignLegendaryPositions(at(2), at(2), 1));

  for (let day = 1; day <= 6; day++) {
    const raidId = 10 + day;
    const held = day === 6 ? "2026-12-20T00:00:00.000Z" : null;

    f.database.prepare("INSERT INTO raids (id, season_id, starts_at, ends_at, instance, size, status, is_optional, held_until) VALUES (?, 1, ?, ?, 'Past', 20, 'done', 0, ?)")
      .run(raidId, `2026-10-0${day}T17:00:00Z`, `2026-10-0${day}T19:00:00Z`, held);
    f.database.prepare("INSERT INTO attendance (raid_id, member_id, status, minutes, recorded_by, recorded_at) VALUES (?, 'm2', 'present', 60, 'gm', ?)").run(raidId, NOW);
    f.database.prepare("INSERT INTO attendance (raid_id, member_id, status, minutes, recorded_by, recorded_at) VALUES (?, 'm5', 'present', 60, 'gm', ?)").run(raidId, NOW);
  }

  f.database.prepare("INSERT INTO raids (id, season_id, starts_at, ends_at, instance, size, status, is_optional) VALUES (17, 1, '2026-10-07T17:00:00Z', '2026-10-07T19:00:00Z', 'Past', 20, 'done', 0)").run();
  f.database.prepare("INSERT INTO attendance (raid_id, member_id, status, minutes, recorded_by, recorded_at) VALUES (17, 'm5', 'present', 60, 'gm', ?)").run(NOW);

  const postsBeforeEdit = api.writes("POST").length;

  await run(env.DB, runLootBoard(env, at(3), withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit()), "write"));
  const afterOptIn = readBoardState(f.database).messages;

  assert.deepEqual(afterOptIn.map(entry => entry.id), afterPublish.map(entry => entry.id), "opt-in edits in place");
  assert.equal(api.writes("POST").length, postsBeforeEdit);
  assert.equal(api.writes("DELETE").length, 0);

  const populated = api.messages.get(afterOptIn[5]?.id ?? "") ?? "";

  assert.match(populated, /1\. \*\*Elm Reed\*\* · #\d+ · ✓\n\*\*Recruits\*\*\n2\. /u);
  assert.ok(populated.includes("\\*Alder\\* \\<\u200b@\u200b999\\> Stone"));
  assert.doesNotMatch(populated, /Cedar Moss|Dusk Fern|Oak Warden|Ash Grove|SecretDiscordAlias|<@999>|Private launch reason/u);

  f.database.prepare("INSERT INTO qm_chain_activation (chain_id, by, at, game_evidence) VALUES (1, 'gm', ?, ?)").run(at(4), JSON.stringify(TALDRAMIR_CHECKS));
  await run(env.DB, runLootBoard(env, at(4), withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit()), "write"));
  const activated = api.messages.get(afterOptIn[5]?.id ?? "") ?? "";

  assert.match(activated, /Active in raids\./u);
  assert.doesNotMatch(activated, /Not active yet/u);
});

test("Taldramir signature and cron invalidate across eligibility, role, opt-in, holder, qualification, activation, version, and retirement while staying cheap outside raids", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());
  const queries: string[] = [];

  assert.ok(f.d1.batch);

  const db = interceptDatabase(f.d1, { onPrepare: sql => queries.push(sql) });

  const { api, env } = board(db);
  const sig = () => readBoardState(f.database).signature;

  await run(f.d1, runLegendaryOfficerAction(undefined, { memberId: "gm", now: NOW, key: "pub" }, "taldramir", {
    action: "publish", reason: "Launch", classes: ["WARRIOR"], roles: ["dps"], components: [],
  }));
  await run(env.DB, runLootBoard(env, NOW, withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit())));
  const preservedPrefix = readBoardState(f.database).messages.slice(0, 5).map(entry => entry.id);

  await run(f.d1, runLegendaryOfficerAction(undefined, { memberId: "gm", now: at(1), key: "chg-2" }, "taldramir", {
    action: "change", reason: "Paladin healers", classes: ["PALADIN"], roles: ["healer"], components: [],
  }));
  f.database.prepare("INSERT INTO qm_chain_events (chain_id, member_id, kind, source, by, at) VALUES (1, 'm4', 'invite', 'officer', 'gm', ?)").run(at(1));
  queries.length = 0;
  const callsBeforeIdle = api.calls.length;

  await run(env.DB, runLootBoard(env, at(15), withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit()), "cron"));
  assert.equal(queries.length, 2, "unchanged off-raid cron reads only state and cron gate");
  assert.ok(queries.every(sql => !sql.includes("FROM loot_board_revision")));
  assert.equal(api.calls.length, callsBeforeIdle);

  const cronCases = [
    ["opt-in", () => {
      f.database.prepare("INSERT INTO qm_chain_events (chain_id, member_id, kind, source, by, at) VALUES (1, 'm1', 'opt_in', 'member', 'm1', ?)").run(at(20));
    }],
    ["holder", () => {
      f.database.prepare("INSERT INTO qm_chain_events (chain_id, member_id, kind, source, by, at) VALUES (1, 'm1', 'holder', 'member', 'm1', ?)").run(at(25));
    }],
    ["pending winner", () => {
      f.database.prepare("INSERT INTO qm_chain_copies (copy_key, raid_id, chain_id, first_slot_key, decision, recorded_at) VALUES ('1:p:266151:1', 1, 1, 'p', ?, ?)")
        .run(JSON.stringify({ winner: "m2", unresolved: true }), at(30));
    }],
    ["activation", () => {
      f.database.prepare("INSERT INTO qm_chain_activation (chain_id, by, at, game_evidence) VALUES (1, 'gm', ?, ?)").run(at(35), JSON.stringify(TALDRAMIR_CHECKS));
    }],
    ["late position", async () => {
      f.database.prepare("UPDATE qm_chain_member_history SET at = '2026-09-10T00:00:00.000Z' WHERE member_id = 'm5'").run();
      await run(f.d1, assignLegendaryPositions(at(40), at(40), 1));
    }],
  ] as const;

  let minute = 30;

  for (const [label, mutate] of cronCases) {
    const before = sig();

    await mutate();
    await run(env.DB, runLootBoard(env, at(minute), withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit()), "cron"));
    assert.notEqual(sig(), before, `off-raid cron must invalidate on ${label}`);
    minute += 15;
  }

  const writeCases = [
    ["role change", () => {
      f.database.prepare("UPDATE characters SET role = 'tank' WHERE member_id = 'm2' AND is_main = 1").run();
    }],
    ["class change", () => {
      f.database.prepare("UPDATE characters SET class = 'mage' WHERE member_id = 'm2' AND is_main = 1").run();
    }],
    ["rank eligibility change", () => {
      f.database.prepare("UPDATE members SET rank = 'member' WHERE id = 'm3'").run();
    }],
    ["qualification attendance", () => {
      f.database.prepare("INSERT INTO attendance (raid_id, member_id, status, minutes, recorded_by, recorded_at) VALUES (1, 'm2', 'present', 60, 'gm', ?)").run(at(minute));
    }],
  ] as const;

  for (const [label, mutate] of writeCases) {
    const before = sig();

    mutate();
    await run(env.DB, runLootBoard(env, at(minute), withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit()), "write"));
    assert.notEqual(sig(), before, `write signature must invalidate on ${label}`);
    minute += 5;
  }

  addRaid(f.database, minute, minute + 30);
  await run(env.DB, runLootBoard(env, at(minute), withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit()), "cron"));
  const beforeInRaidRole = sig();

  f.database.prepare("UPDATE characters SET role = 'melee' WHERE member_id = 'm2' AND is_main = 1").run();
  await run(env.DB, runLootBoard(env, at(minute + 15), withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit()), "cron"));
  assert.notEqual(sig(), beforeInRaidRole, "in-raid cron must invalidate on role change");
  const beforeRaidEnd = sig();

  await run(env.DB, runLootBoard(env, at(minute + 30), withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit()), "cron"));
  assert.notEqual(sig(), beforeRaidEnd, "in-raid cron must invalidate when raid ends_at crosses now");
  minute += 30;

  await run(f.d1, runLegendaryMemberAction({ memberId: "officer", now: at(minute), key: "join-off" }, "taldramir", { action: "join" }));
  await run(env.DB, runLootBoard(env, at(minute), withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit()), "write"));
  const beforeV2 = sig();

  await run(env.DB, runLootBoard(env, at(72 * 60 + 1), withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit()), "cron"));
  assert.notEqual(sig(), beforeV2);
  const v2State = readBoardState(f.database).messages;

  assert.match(api.messages.get(v2State[5]?.id ?? "") ?? "", /Oak Warden/u);

  await run(f.d1, runLegendaryOfficerAction(undefined, { memberId: "gm", now: at(2), key: "ret-3" }, "taldramir", {
    action: "retire", reason: "Done",
  }));
  const beforeRetire = sig();
  const deletesBeforeRetire = api.writes("DELETE").length;

  await run(env.DB, runLootBoard(env, at(72 * 60 + 2), withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit()), "cron"));
  assert.notEqual(sig(), beforeRetire);
  const retiredState = readBoardState(f.database);

  assert.deepEqual(retiredState.messages.map(entry => entry.id), preservedPrefix, "retiring keeps head..recent in place");
  assert.equal(retiredState.stale.length, 0);
  assert.equal(api.writes("DELETE").length, deletesBeforeRetire + 1);
  assert.doesNotMatch([...api.messages.values()].join("\n"), /\*\*Taldramir, the Whispering Wood\*\*/u);

  queries.length = 0;
  await run(env.DB, runLootBoard(env, at(72 * 60 + 17), withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit()), "cron"));
  assert.equal(queries.length, 2);
});

test("a long Taldramir list splits safely across pages, recovers from a lost post without duplicates, and trims back in place", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());

  for (let index = 0; index < 80; index++) {
    const id = `tald${String(index).padStart(2, "0")}`;

    f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, 'raider', '[]', ?)").run(id, id, `2026-09-1${String(1 + (index % 9))}T00:00:00Z`);
    f.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, 'Longsurname', 'warrior', 'arms', 'melee', 1)").run(id, `Leafbearer${String(index).padStart(2, "0")}`);
    f.database.prepare("INSERT INTO qm_legendary_positions (season_id, member_id, seq, basis, recorded_at) VALUES (1, ?, ?, 'raid_rank', '2026-10-01T00:00:00Z')").run(id, index + 1);
    f.database.prepare("INSERT INTO qm_chain_events (chain_id, member_id, kind, source, by, at) VALUES (1, ?, 'opt_in', 'member', ?, '2026-10-02T00:00:00Z')").run(id, id);
  }

  await run(f.d1, runLegendaryOfficerAction(undefined, { memberId: "gm", now: NOW, key: "pub" }, "taldramir", {
    action: "publish", reason: "Launch", classes: ["WARRIOR"], roles: ["dps"], components: [],
  }));

  const channel = channelWithFaults();
  const env = { DB: f.d1, DISCORD_BOT_TOKEN: "t", DISCORD_LOOT_STANDINGS_CHANNEL_ID: CHANNEL };

  const layout = await run(f.d1, buildLootBoard(NOW));
  const taldramirKeys = layout.map(message => message.key).filter(key => key.startsWith("taldramir:"));

  assert.ok(taldramirKeys.length >= 2, `expected multiple pages, got ${taldramirKeys.length}`);
  assert.ok(layout.every(message => message.content(0).length <= 2_000));
  assert.deepEqual(
    layout.filter(message => message.key.startsWith("taldramir:")).flatMap(message => ranks(message.content(0))),
    Array.from({ length: 80 }, (_, index) => index + 1),
  );

  let posts = 0;

  const flaky: typeof fetch = (url, init) => {
    if (init?.method === "POST") {
      posts += 1;

      if (posts === layout.length) channel.inject("post-lost");
    }

    return channel.transport(url, init);
  };

  await run(env.DB, runLootBoard(env, NOW, withDiscordGlobalLimit(flaky, createDiscordGlobalLimit())));
  assert.ok(channel.messages.size === layout.length);
  assert.equal(readBoardState(f.database).messages.length, layout.length - 1);

  await run(env.DB, runLootBoard(env, at(1), withDiscordGlobalLimit(channel.transport, createDiscordGlobalLimit())));
  const recovered = readBoardState(f.database);

  assert.equal(recovered.stale.length, 0);
  assert.equal(channel.messages.size, layout.length, "stray page is removed with no duplicates");

  const keptPrefix = recovered.messages.slice(0, recovered.messages.length - taldramirKeys.length + 1).map(entry => entry.id);

  for (let index = 1; index < 80; index++) {
    const id = `tald${String(index).padStart(2, "0")}`;

    f.database.prepare("INSERT INTO qm_chain_events (chain_id, member_id, kind, source, by, at) VALUES (1, ?, 'leave', 'member', ?, ?)").run(id, id, at(2));
  }

  await run(env.DB, runLootBoard(env, at(3), withDiscordGlobalLimit(channel.transport, createDiscordGlobalLimit()), "write"));
  const shrunk = readBoardState(f.database);

  assert.deepEqual(shrunk.messages.map(entry => entry.id), keptPrefix, "shrinking preserves earlier messages and trims only extra trailing pages");
  assert.equal(shrunk.stale.length, 0);
  assert.equal(channel.messages.size, keptPrefix.length);
});

test("a missing opening order hides Taldramir and keeps the other standings current", async t => {
  const f = await openFixture();
  t.after(() => f.database.close());
  await run(f.d1, runLegendaryOfficerAction(undefined, { memberId: "gm", now: NOW, key: "publish" }, "taldramir", {
    action: "publish", reason: "Launch", classes: ["PRIEST", "SHAMAN", "DRUID"], roles: ["healer"], components: [],
  }));
  const env = { DB: f.d1, DISCORD_BOT_TOKEN: "t", DISCORD_LOOT_STANDINGS_CHANNEL_ID: CHANNEL };
  const api = discord();
  const saved = Schema.decodeUnknownSync(Schema.String)(f.database.prepare("SELECT opening_order FROM qm_seasons WHERE id = 1").get()?.["opening_order"]);
  f.database.exec("UPDATE qm_seasons SET opening_order = NULL WHERE id = 1");
  await run(env.DB, runLootBoard(env, NOW, withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit())));
  const board = readBoardState(f.database).messages;
  assert.deepEqual(board.map(row => row.key), ["head", "ordinary:0", "prized:0", "offspec:0", "recent"]);
  f.database.prepare("UPDATE qm_seasons SET opening_order = ? WHERE id = 1").run(saved);
  await run(env.DB, runLootBoard(env, at(15), withDiscordGlobalLimit(api.transport, createDiscordGlobalLimit()), "cron"));
  const repaired = readBoardState(f.database).messages;
  assert.equal(repaired.at(-1)?.key, "taldramir:0");
  assert.deepEqual(repaired.slice(0, -1).map(row => row.id), board.map(row => row.id));
});

test("slash commands, board, and chat tools agree on compacted active season position and live turns when members are hidden", async t => {
  const { database, d1 } = openMigratedDatabase();

  t.after(() => database.close());

  const ids = Array.from({ length: 18 }, (_, index) => `r${index + 1}`);

  for (const [index, id] of ids.entries()) {
    database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, '[]', '2026-01-01T00:00:00Z')")
      .run(id, `Alias-${id}`, index === 0 ? "gm" : "raider");
    database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Healer', ?, 'priest', 'holy', 'healer', 1)")
      .run(id, `Unit${index + 1}`);
  }

  database.prepare("INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at, opening_order) VALUES (1, 'Season 1', 'open', 'fixed', 'r1', '2026-09-01T00:00:00Z', ?)")
    .run(JSON.stringify({ ordinary: ids, prized: ids, offspec: ids }));
  database.prepare("INSERT INTO qm_items (name, status, first_seen_at, reviewed_by, reviewed_at) VALUES ('Crown', 'prized', '2026-09-01T00:00:00Z', 'r1', '2026-09-01T00:00:00Z')").run();

  for (const [index, id] of ids.entries()) {
    for (const ledger of LEDGERS) {
      database.prepare("INSERT INTO qm_accounts (season_id, ledger, member_id, turn) VALUES (1, ?, ?, ?)").run(ledger, id, index + 1);
    }
  }

  await run(d1, runLegendaryOfficerAction(undefined, { memberId: "r1", now: "2026-10-01T00:00:00.000Z", key: "pub" }, "taldramir", {
    action: "publish", reason: "Synthetic", classes: ["PRIEST", "SHAMAN", "DRUID"], roles: ["healer"], components: [],
  }));
  database.prepare("INSERT INTO qm_chain_activation (chain_id, by, at, game_evidence) VALUES (1, 'r1', '2026-10-01T00:05:00.000Z', ?)")
    .run(JSON.stringify(TALDRAMIR_CHECKS));

  for (const id of ["r1", "r18"]) {
    await run(d1, runLegendaryMemberAction({ memberId: id, now: "2026-10-02T00:00:00.000Z", key: `join-${id}` }, "taldramir", { action: "join" }));
  }

  database.prepare("UPDATE members SET left_at = '2026-10-15T00:00:00Z' WHERE id IN ('r2', 'r7')").run();
  database.prepare("UPDATE members SET rank = 'member' WHERE id = 'r11'").run();
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('r19', 'Alias-r19', 'trial', '[]', '2026-10-20T00:00:00Z')").run();
  database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES ('r19', 'Healer', 'Unit19', 'priest', 'holy', 'healer', 1)").run();

  const db: D1Database = d1;
  // SAFETY: synthetic RequestEnv supplies only the D1 binding read by lootGearTools and /qm read handlers.
  const env = { DB: db } as WithDb<RequestEnv>;
  // SAFETY: synthetic CommandContext supplies env and request clock for /qm slash commands.
  const ctx = { env, now: NOW } as WithDbContext<CommandContext>;
  const legendaryCtx = { env: { DB: d1, DISCORD_BOT_TOKEN: "t", FORM_SECRET: "s", JOBS: { send: async () => undefined } }, now: NOW };

  const legendaryMe = await run(legendaryCtx.env, handleLegendaryCommand({
    id: "leg-me", actorId: "r18", token: "t", channelId: null, name: "legendary", path: ["legendary", "member"], values: new Map([["action", "status"]]), users: {},
  }, legendaryCtx));

  const legendaryList = await run(legendaryCtx.env, handleLegendaryCommand({
    id: "leg-list", actorId: "r18", token: "t", channelId: null, name: "legendary", path: ["legendary", "list"], values: new Map(), users: {},
  }, legendaryCtx));

  assert.ok(legendaryMe !== null && legendaryList !== null);
  assert.equal(await say(legendaryMe), "Season position #15\nYour main is eligible. You're on the list.");
  const listText = await say(legendaryList);

  assert.match(listText, /#15 Healer Unit18\b/u);
  assert.doesNotMatch(listText, /Healer Unit(2|7|11)\b/u);

  const board = await run(d1, buildLootBoard(NOW));
  const taldramirBoard = board.find(message => message.key === "taldramir:0")?.content(0) ?? "";
  const prizedBoard = board.find(message => message.key === "prized:0")?.content(0) ?? "";

  assert.match(taldramirBoard, /\*\*Healer Unit18\*\* · #15\b/u);
  assert.match(prizedBoard, /\*\*Healer Unit18\*\* · credit 0\.00 · turn 15 · 0 wins/u);

  const qmMe = await runPrepared(ctx.env, prepareLootCommand(input("r18", ["qm", "me"]), ctx));
  const qmItem = await runPrepared(ctx.env, prepareLootCommand(input("r18", ["qm", "item"], { item: "Crown" }), ctx));

  assert.ok(qmMe !== null && qmItem !== null);
  assert.match(await say(qmMe), /Prized main-spec ledger: credit 0 · turn 15 of 16/u);
  assert.match(await say(qmItem), /turn 15 of 16/u);

  const runTool = async (name: string, args: Readonly<Record<string, string>>) => {
    const tool = (effectTools(env, lootGearTools(env, { requester: "r18", requestId: `req-${name}`, now: NOW }))).find(entry => entry.definition.function.name === name);

    assert.ok(tool, name);

    return JSON.parse(await runPure(tool.run(JSON.stringify(args))));
  };

  const chatLegMe = Schema.decodeUnknownSync(looseStruct({ text: Schema.String, status: looseStruct({ position: looseStruct({ position: Schema.Finite }) }) }))(await runTool("my_legendary", { action: "status" }));
  const chatLegList = Schema.decodeUnknownSync(looseStruct({ list: Schema.Array(looseStruct({ id: Schema.String, position: Schema.Finite })) }))(await runTool("legendary_chains", {}));
  const chatMyLoot = Schema.decodeUnknownSync(looseStruct({ ledgers: Schema.Array(looseStruct({ ledger: Schema.String, turn: Schema.Finite, of: Schema.Finite })) }))(await runTool("my_loot", {}));
  const chatLootItem = Schema.decodeUnknownSync(looseStruct({ ifYouClaimNeed: looseStruct({ yourRecord: looseStruct({ turn: Schema.Finite, of: Schema.Finite }) }) }))(await runTool("loot_item", { item: "Crown" }));
  const chatStandings = Schema.decodeUnknownSync(looseStruct({ members: Schema.Finite, you: looseStruct({ turn: Schema.Finite }) }))(await runTool("loot_standings", { ledger: "prized" }));

  assert.equal(chatLegMe.text, "Season position #15\nYour main is eligible. You're on the list.");
  assert.equal(chatLegMe.status.position.position, 15);
  assert.equal(chatLegList.list.find(row => row.id === "r18")?.position, 15);
  assert.equal(chatLegList.list.some(row => row.id === "r2" || row.id === "r7" || row.id === "r11"), false);
  assert.deepEqual(chatMyLoot.ledgers.find(row => row.ledger === "prized"), { ledger: "prized", credit: "0", turn: 15, of: 16 });
  assert.deepEqual(chatLootItem.ifYouClaimNeed.yourRecord, { credit: "0", turn: 15, of: 16 });
  assert.deepEqual({ turn: chatStandings.you.turn, of: chatStandings.members }, { turn: 15, of: 16 });
});
