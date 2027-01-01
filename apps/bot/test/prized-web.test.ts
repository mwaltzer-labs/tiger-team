import assert from "node:assert/strict";
import { test } from "node:test";
import { countD1, openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { applicationDigest, applicationSignatures } from "../src/application-security.ts";
import { eventAuth, eventSetCookie } from "../src/events-access.ts";
import { handlePrizedWebRequest, type PrizedWebEnv } from "../src/prized-web.ts";
import { testBrowser } from "./test-browser.ts";
import type { D1Database } from "@tiger/core/d1-types";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runEffect, type WithDb } from "./run-effect.ts";
import { interceptDatabase } from "./core/addon-fixture.ts";

const NOW = "2026-11-02T18:00:00.000Z";

const GUILD = "200000000000000001";

const BOT = "100000000000000001";

const LOOT_OFFICER = "400000000000000002";

const OTHER_OFFICER = "400000000000000003";

const RAIDER = "400000000000000001";

const OFFICER_ROLE = "600000000000000001";

const SESSION_LOOT = "a".repeat(32);

const SESSION_OTHER = "b".repeat(32);

const SESSION_RAIDER = "c".repeat(32);

const SECRET = "synthetic-prized-form-secret-over-32-characters";

const ORIGIN = "https://tiger.test";

function fixture() {
  const { database, d1 } = openMigratedDatabase();

  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, ?, ?)").run(LOOT_OFFICER, "Loot Officer", "officer", '["loot"]', NOW);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, ?, ?)").run(OTHER_OFFICER, "Logistics Officer", "officer", '["logistics"]', NOW);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, ?, ?)").run(RAIDER, "Alder Stone", "raider", "[]", NOW);

  const env: WithDb<PrizedWebEnv> = {
    DB: d1,
    FORM_SECRET: SECRET,
    PUBLIC_SITE_ORIGIN: ORIGIN,
    DISCORD_APPLICATION_ID: BOT,
    DISCORD_CLIENT_SECRET: "synthetic-client-secret",
    DISCORD_BOT_TOKEN: "synthetic-bot-token",
    DISCORD_GUILD_ID: GUILD,
    DISCORD_RANK_ROLE_IDS: JSON.stringify({ officer: OFFICER_ROLE }),
  };

  const transport: typeof fetch = async (input) => {
    const path = new URL(String(input)).pathname;

    if (path.includes("/members/")) {
      const id = path.split("/").at(-1) ?? "";
      const roles = id === LOOT_OFFICER || id === OTHER_OFFICER ? [OFFICER_ROLE] : [];

      return Response.json({ user: { id, username: "Synthetic" }, pending: false, roles });
    }

    if (path.endsWith(`/guilds/${GUILD}`)) return Response.json({ owner_id: "999999999999999999" });

    throw new Error(`Unexpected transport path ${path}`);
  };

  function browser(token: string | undefined, referrerPolicy?: string) {
    const site = async (request: Request) => {
      const response = await runEffect(env, handlePrizedWebRequest(request, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), NOW));

      if (response === null || referrerPolicy === undefined) return response;
      const replayed = new Response(response.body, response);

      replayed.headers.set("Referrer-Policy", referrerPolicy);

      return replayed;
    };

    const browser = testBrowser(site, ORIGIN);

    if (token !== undefined) browser.storeCookie(eventSetCookie("tt_event_session", token, 86_400, "/officers"), "/officers");

    return browser;
  }

  return {
    database,
    d1,
    env,
    transport,
    browser,
    async session(memberId: string, token: string) {
      database.prepare("INSERT INTO event_sessions (token_hash, member_id, expires_at) VALUES (?, ?, ?)")
        .run(await applicationDigest(token), memberId, "2026-11-03T18:00:00.000Z");
    },
    get(path = "/officers/prized", token?: string) {
      return browser(token).navigate(path);
    },
    async post(fields: Record<string, string>, token: string, origin = ORIGIN) {
      const visitor = browser(token);

      await visitor.navigate("/officers/prized");
      const signed = visitor.form("/officers/prized", fields) === null ? { _csrf: await applicationSignatures(SECRET).sign("csrf", `officer-prized:${token}`) } : {};

      return visitor.submitForm("/officers/prized", { ...signed, ...fields }, { headers: origin === ORIGIN ? undefined : { Origin: origin } });
    },
  };
}

test("signed-out visitors redirect to Discord login with /officers/prized return path, and raiders get 403", async () => {
  const f = fixture();

  try {
    await f.session(RAIDER, SESSION_RAIDER);
    const anon = await f.get();

    assert.equal(anon?.status, 302);
    assert.equal(anon?.headers.get("Location"), "/events/auth/login?next=%2Fofficers%2Fprized");

    const login = await runEffect(f.env, eventAuth(new Request(`${ORIGIN}/events/auth/login?next=%2Fofficers%2Fprized`), f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW));
    assert.equal(login?.status, 302);
    assert.match(login?.headers.get("Set-Cookie") ?? "", /tt_event_next=\/officers\/prized/u);

    const denied = await f.get("/officers/prized", SESSION_RAIDER);
    assert.equal(denied?.status, 403);
    assert.match(await denied?.text() ?? "", /officers and the GM/u);
  } finally {
    f.database.close();
  }
});

test("an officer without loot duty sees a read-only view and cannot write", async () => {
  const f = fixture();

  try {
    await f.session(OTHER_OFFICER, SESSION_OTHER);
    f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, first_boss) VALUES (50123, 'Blade of Forever', 4, 'unreviewed', 'Anetheron')").run();

    const page = await f.get("/officers/prized", SESSION_OTHER);
    assert.equal(page?.status, 200);
    const html = await page?.text() ?? "";
    assert.match(html, /<main class="page page-wide page-portal"/u, "prized page shares the portal heading class");
    assert.match(html, /viewing read-only/u);
    assert.match(html, /Blade of Forever/u);
    assert.match(html, /Legendary items count as prized\./u, "the review section says how Legendary items count");
    assert.equal(html.includes('name="action" value="review"'), false);

    const refused = await f.post({ action: "review", item_id: "50123", status: "prized" }, SESSION_OTHER);
    assert.equal(refused?.status, 303);
    assert.equal(refused?.headers.get("Location"), "/officers/prized?msg=not_authorized");

    const row = await f.d1.prepare("SELECT status FROM qm_items WHERE item_id = 50123").first<{ readonly status: string }>();
    assert.equal(row?.status, "unreviewed");
  } finally {
    f.database.close();
  }
});

test("prized page reads qm_items once and renders unreviewed, ordinary, and prized sections in order", async t => {
  const f = fixture();

  t.after(() => f.database.close());
  await f.session(LOOT_OFFICER, SESSION_LOOT);
  f.database.prepare("INSERT INTO qm_seasons (name, seed, status, started_at, started_by) VALUES ('Season 1', 'seed-1', 'closed', ?, ?), ('Season 2', 'seed-2', 'open', ?, ?)").run(NOW, LOOT_OFFICER, NOW, LOOT_OFFICER);
  f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, first_seen_at) VALUES (101, 'Alpha Drop', 4, 'unreviewed', '2026-11-01T00:00:00Z'), (102, 'Beta Drop', 4, 'ordinary', '2026-11-01T01:00:00Z'), (103, 'Gamma Chase', 4, 'prized', '2026-11-01T02:00:00Z')").run();

  let itemReads = 0;

  const counted: D1Database = {
    prepare(sql: string) {
      if (/FROM qm_items\b/u.test(sql)) itemReads += 1;

      return f.d1.prepare(sql);
    },
    batch: statements => f.d1.batch(statements),
  };

  const env = { ...f.env, DB: counted };
  const response = await runEffect(env, handlePrizedWebRequest(new Request(`${ORIGIN}/officers/prized`, { headers: { Cookie: `tt_event_session=${SESSION_LOOT}` } }), env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW));
  const html = await response?.text() ?? "";

  assert.equal(response?.status, 200);
  assert.equal(itemReads, 1, "prized page reads qm_items only once");
  assert.match(html, /Needs review \(1\)[\s\S]*Alpha Drop/u);
  assert.match(html, /Ordinary items \(1\)[\s\S]*Beta Drop/u);
  assert.match(html, /Published prized list[\s\S]*Gamma Chase/u);
});

test("the Loot & Gear Officer reviews unreviewed drops, marks the rest ordinary, and pre-seeds or removes prized items", async () => {
  const f = fixture();

  try {
    await f.session(LOOT_OFFICER, SESSION_LOOT);
    f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, first_boss) VALUES (50123, 'Blade of Forever', 4, 'unreviewed', 'Anetheron'), (50124, 'Band of Ashes', 4, 'unreviewed', 'Anetheron')").run();

    const promote = await f.post({ action: "review", item_id: "50123", status: "prized" }, SESSION_LOOT);
    assert.equal(promote?.status, 303);
    assert.equal(promote?.headers.get("Location"), "/officers/prized?msg=reviewed");

    const markAll = await f.post({ action: "mark_all_ordinary" }, SESSION_LOOT);
    assert.equal(markAll?.status, 303);
    assert.equal(markAll?.headers.get("Location"), "/officers/prized?msg=all_ordinary");

    const add = await f.post({ action: "add_prized", item: "Crown of Embers" }, SESSION_LOOT);
    assert.equal(add?.status, 303);
    assert.equal(add?.headers.get("Location"), "/officers/prized?msg=added");

    const rows = (await f.d1.prepare("SELECT name, status FROM qm_items ORDER BY name").all<{ readonly name: string; readonly status: string }>()).results;
    assert.deepEqual(rows, [
      { name: "Band of Ashes", status: "ordinary" },
      { name: "Blade of Forever", status: "prized" },
      { name: "Crown of Embers", status: "prized" },
    ]);

    const remove = await f.post({ action: "review", source: "prized", item_name: "Crown of Embers", status: "ordinary" }, SESSION_LOOT);
    assert.equal(remove?.status, 303);
    assert.equal(remove?.headers.get("Location"), "/officers/prized?msg=removed");

    const page = await f.get("/officers/prized?msg=removed", SESSION_LOOT);
    assert.equal(page?.status, 200);
    const html = await page?.text() ?? "";
    assert.match(html, /Removed from the prized list/u);
    assert.match(html, /No new drops to review/u);
    assert.match(html, /Blade of Forever/u);
  } finally {
    f.database.close();
  }
});

test("bad Origin or bad CSRF token returns 403 without mutating D1, and unsupported methods return 405", async () => {
  const f = fixture();

  try {
    await f.session(LOOT_OFFICER, SESSION_LOOT);

    const badOrigin = await f.post({ action: "add_prized", item: "Cross Site Sword" }, SESSION_LOOT, "https://evil.test");
    assert.equal(badOrigin?.status, 403);

    const badCsrf = await f.post({ action: "add_prized", item: "Cross Site Sword", _csrf: "invalid" }, SESSION_LOOT);
    assert.equal(badCsrf?.status, 403);

    const wrongMethod = await runEffect(f.env, handlePrizedWebRequest(new Request(`${ORIGIN}/officers/prized`, { method: "DELETE" }), f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW));
    assert.equal(wrongMethod?.status, 405);
    assert.equal(wrongMethod?.headers.get("Allow"), "GET, HEAD, POST");

    const count = await f.d1.prepare("SELECT COUNT(*) AS n FROM qm_items").first<{ readonly n: number }>();
    assert.equal(count?.n, 0);
  } finally {
    f.database.close();
  }
});

test("a browser save reaches the handler: Origin is the site, and a no-referrer page would make it null and be refused", async () => {
  const f = fixture();

  try {
    await f.session(LOOT_OFFICER, SESSION_LOOT);

    const old = f.browser(SESSION_LOOT, "no-referrer");

    await old.navigate("/officers/prized");
    assert.equal((await old.submitForm("/officers/prized", { action: "add_prized", item: "Old Page Sword" }))?.status, 403);
    assert.equal(old.sent.at(-1)?.headers.get("Origin"), "null");

    const real = f.browser(SESSION_LOOT);

    await real.navigate("/officers/prized");
    assert.ok(real.form("/officers/prized", { action: "add_prized" }), "the page has the add form");
    assert.equal((await real.submitForm("/officers/prized", { action: "add_prized", item: "Real Page Sword" }))?.headers.get("Location"), "/officers/prized?msg=added");
    assert.equal(real.sent.at(-1)?.headers.get("Origin"), ORIGIN);
    assert.deepEqual((await f.d1.prepare("SELECT name FROM qm_items").all<{ readonly name: string }>()).results, [{ name: "Real Page Sword" }]);
  } finally {
    f.database.close();
  }
});

test("rule 36: the season control shows only with more than one season, and the Loot & Gear Officer sets item seasons", async () => {
  const f = fixture();

  try {
    await f.session(LOOT_OFFICER, SESSION_LOOT);
    await f.session(OTHER_OFFICER, SESSION_OTHER);
    f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('gm-1', 'Guild Master', 'gm', '[]', ?)").run(NOW);
    f.database.prepare("INSERT INTO qm_seasons (name, status, seed, started_by, started_at) VALUES ('Season 1', 'open', 'seed', 'gm-1', ?)").run(NOW);
    f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, first_boss, season_id) VALUES (50123, 'Blade of Forever', 4, 'unreviewed', 'Anetheron', 1), (50124, 'Band of Ashes', 4, 'ordinary', 'Anetheron', 1)").run();

    const one = await (await f.get("/officers/prized", SESSION_LOOT))?.text() ?? "";

    assert.doesNotMatch(one, /Loot season|Needs a season|Set season/u, "one season: no season control and no season text");
    f.database.prepare("UPDATE qm_seasons SET status = 'closed'").run();
    f.database.prepare("INSERT INTO qm_seasons (name, status, seed, started_by, started_at) VALUES ('Season 2', 'open', 'seed', 'gm-1', ?)").run(NOW);
    f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, first_boss) VALUES (50125, 'Cloak of Embers', 4, 'ordinary', 'Boss B'), (50126, 'Idol of Sparks', 4, 'ordinary', 'Boss B')").run();

    const two = await (await f.get("/officers/prized", SESSION_LOOT))?.text() ?? "";

    assert.match(two, /Needs a season \(2\)/u);
    assert.match(two, /then it books in the saved order\. If the season is closed, the award goes to the officers as a conflict and nothing books\./u, "the help text names the closed season");
    assert.match(two, /Cloak of Embers/u);
    assert.match(two, /name="action" value="set_season_all"/u);
    assert.match(two, /<option value="Season 1" selected>Season 1 \(closed\)<\/option>/u, "an item with a season shows it selected");
    assert.match(two, /id="season-needs-season-\d+"/u, "the select id names its section, so an item in two sections has two ids");
    assert.equal(new Set(two.match(/id="season-[^"]+"/gu)).size, two.match(/id="season-[^"]+"/gu)?.length, "no select id repeats on the page");
    assert.match(two, /aria-label="Loot season for Blade of Forever"/u, "the select label names the item");
    assert.match(two, /Blade of Forever[\s\S]*?Season 1/u);

    const readonly = await (await f.get("/officers/prized", SESSION_OTHER))?.text() ?? "";

    assert.match(readonly, /Needs a season \(2\)/u, "any officer sees the list");
    assert.doesNotMatch(readonly, /name="action" value="set_season/u, "a read-only officer has no control");

    const refused = await f.post({ action: "set_season", item_id: "50125", season: "Season 2" }, SESSION_OTHER);

    assert.equal(refused?.headers.get("Location"), "/officers/prized?msg=not_authorized");
    assert.equal((await f.post({ action: "set_season", item_id: "50125" }, SESSION_LOOT))?.headers.get("Location"), "/officers/prized?msg=no_season");
    assert.equal((await f.post({ action: "set_season", item_id: "50125", season: "Nope" }, SESSION_LOOT))?.headers.get("Location"), "/officers/prized?msg=no_season");
    assert.equal((await f.post({ action: "set_season", item_id: "50125", season: "Season 2" }, SESSION_LOOT))?.headers.get("Location"), "/officers/prized?msg=season_set");
    assert.equal(f.database.prepare("SELECT season_id FROM qm_items WHERE item_id = 50125").get()?.["season_id"], 2);
    assert.equal(f.database.prepare("SELECT season_id FROM qm_items WHERE item_id = 50126").get()?.["season_id"], null);

    assert.equal((await f.post({ action: "set_season_all", season: "Season 2" }, SESSION_LOOT))?.headers.get("Location"), "/officers/prized?msg=season_set");
    assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM qm_items WHERE season_id IS NULL").get()?.["n"], 0);
    assert.equal(f.database.prepare("SELECT season_id FROM qm_items WHERE item_id = 50123").get()?.["season_id"], 1, "an item with a season keeps it");
    assert.equal((await f.post({ action: "set_season", item_id: "50125", season: "Season 2", _csrf: "bad" }, SESSION_LOOT))?.status, 403, "a bad CSRF token changes nothing");

    const mapped = await (await f.get("/officers/prized", SESSION_LOOT))?.text() ?? "";
    const ordinary = /prized-ordinary-heading[\s\S]*?<\/section>/u.exec(mapped)?.[0] ?? "";

    assert.match(ordinary, /Ordinary items \(3\)/u);
    assert.match(ordinary, /name="item_id" value="50125"[\s\S]*?<option value="Season 2" selected>/u, "the season of a mapped ordinary item shows and can change");
    assert.equal((await f.post({ action: "set_season", item_id: "50125", season: "Season 1" }, SESSION_LOOT))?.headers.get("Location"), "/officers/prized?msg=season_set_closed", "a closed season gets its own notice: held awards go to the officers as a conflict");
    assert.match(await (await f.get("/officers/prized?msg=season_set_closed", SESSION_LOOT))?.text() ?? "", /go to the officers as a conflict/u);
    assert.equal(f.database.prepare("SELECT season_id FROM qm_items WHERE item_id = 50125").get()?.["season_id"], 1, "an officer corrects the season of a mapped ordinary item");

    const readOnly = await (await f.get("/officers/prized", SESSION_OTHER))?.text() ?? "";

    assert.match(readOnly, /Ordinary items \(3\)/u, "any officer sees the list");
    assert.doesNotMatch(/prized-ordinary-heading[\s\S]*?<\/section>/u.exec(readOnly)?.[0] ?? "", /name="action"/u, "a read-only officer has no control");
  } finally {
    f.database.close();
  }
});

test("a bulk change keeps a review that another officer saved while it ran", async () => {
  const f = fixture();

  try {
    await f.session(LOOT_OFFICER, SESSION_LOOT);
    f.database.prepare("INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at, opening_order) VALUES (1, 'Season 1', 'closed', 'seed-1', ?, ?, '{}'), (2, 'Season 2', 'open', 'seed-2', ?, ?, '{}')").run(LOOT_OFFICER, NOW, LOOT_OFFICER, NOW);
    f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, first_boss) VALUES (50123, 'Blade of Forever', 4, 'unreviewed', 'Anetheron'), (50124, 'Band of Ashes', 4, 'unreviewed', 'Anetheron')").run();

    const during = async (fields: Record<string, string>, intervene: () => void) => {
      const visitor = f.browser(SESSION_LOOT);
      let waiting = true;

      await visitor.navigate("/officers/prized");
      Object.assign(f.env, { DB: interceptDatabase(f.d1, {
        async afterBatch(queries) {
          if (!waiting || !queries.some(query => query.includes("FROM qm_items") && query.includes("ORDER BY first_seen_at, id"))) return;
          waiting = false;
          intervene();
        },
      }) });

      const response = await visitor.submitForm("/officers/prized", fields);
      Object.assign(f.env, { DB: f.d1 });
      assert.equal(waiting, false, "the other officer saved during the request");

      return response;
    };

    const marked = await during({ action: "mark_all_ordinary" }, () => {
      f.database.prepare("UPDATE qm_items SET status = 'prized' WHERE item_id = 50123").run();
    });

    assert.equal(marked?.headers.get("Location"), "/officers/prized?msg=all_ordinary");

    const seasoned = await during({ action: "set_season_all", season: "Season 2" }, () => {
      f.database.prepare("UPDATE qm_items SET season_id = 1 WHERE item_id = 50124").run();
    });

    assert.equal(seasoned?.headers.get("Location"), "/officers/prized?msg=season_set");

    const rows = (await f.d1.prepare("SELECT item_id, status, season_id FROM qm_items ORDER BY item_id").all<{ readonly item_id: number; readonly status: string; readonly season_id: number | null }>()).results;

    assert.deepEqual(rows.map(row => ({ ...row })), [
      { item_id: 50123, status: "prized", season_id: 2 },
      { item_id: 50124, status: "ordinary", season_id: 1 },
    ]);
  } finally {
    f.database.close();
  }
});

test("must fail: /officers/prized refuses an ambiguous item name, reports candidate IDs, and keeps auth and CSRF checks", async () => {
  const f = fixture();

  try {
    await f.session(LOOT_OFFICER, SESSION_LOOT);
    await f.session(OTHER_OFFICER, SESSION_OTHER);
    f.database.prepare("INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at, opening_order) VALUES (1, 'Season 1', 'closed', 'seed-1', ?, ?, '{}'), (2, 'Season 2', 'open', 'seed-2', ?, ?, '{}')").run(LOOT_OFFICER, NOW, LOOT_OFFICER, NOW);
    f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, first_boss) VALUES (50202, 'Shared Crown', 4, 'unreviewed', 'Boss A'), (50201, 'Shared Crown', 4, 'ordinary', 'Boss B')").run();

    const add = await f.post({ action: "add_prized", item: "Shared Crown" }, SESSION_LOOT);

    assert.equal(add?.status, 303);
    assert.equal(add?.headers.get("Location"), "/officers/prized?msg=ambiguous&ids=50201,50202");

    const noticePage = await f.get(add?.headers.get("Location") ?? "/officers/prized", SESSION_LOOT);
    const html = await noticePage?.text() ?? "";

    assert.match(html, /50201, 50202/u);

    const postRaw = async (fields: Record<string, string>, token: string) => {
      const visitor = f.browser(token);

      await visitor.navigate("/officers/prized");
      const body = new URLSearchParams({ _csrf: await applicationSignatures(SECRET).sign("csrf", `officer-prized:${token}`), ...fields });

      return visitor.submitBody("/officers/prized", body.toString());
    };

    const review = await postRaw({ action: "review", item_name: "Shared Crown", status: "prized" }, SESSION_LOOT);

    assert.equal(review?.status, 303);
    assert.equal(review?.headers.get("Location"), "/officers/prized?msg=ambiguous&ids=50201,50202");

    const season = await postRaw({ action: "set_season", item_name: "Shared Crown", season: "Season 2" }, SESSION_LOOT);

    assert.equal(season?.status, 303);
    assert.equal(season?.headers.get("Location"), "/officers/prized?msg=ambiguous&ids=50201,50202");

    const unauthorized = await f.post({ action: "add_prized", item: "Shared Crown" }, SESSION_OTHER);

    assert.equal(unauthorized?.status, 303);
    assert.equal(unauthorized?.headers.get("Location"), "/officers/prized?msg=not_authorized");

    const badCsrf = await f.post({ action: "add_prized", item: "Shared Crown", _csrf: "bad" }, SESSION_LOOT);

    assert.equal(badCsrf?.status, 403);

    const rows = (await f.d1.prepare("SELECT item_id, status, season_id FROM qm_items ORDER BY item_id").all<{ readonly item_id: number; readonly status: string; readonly season_id: number | null }>()).results;

    assert.deepEqual(rows.map(row => ({ ...row })), [
      { item_id: 50201, status: "ordinary", season_id: null },
      { item_id: 50202, status: "unreviewed", season_id: null },
    ]);

    f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, first_boss) VALUES (NULL, 'Named Variant', NULL, 'prized', NULL), (50203, 'Named Variant', 4, 'unreviewed', 'Boss C')").run();
    const mixed = await f.post({ action: "add_prized", item: "Named Variant" }, SESSION_LOOT);

    assert.equal(mixed?.status, 303);
    assert.equal(mixed?.headers.get("Location"), "/officers/prized?msg=ambiguous&ids=50203");

    const bulkOrdinary = await f.post({ action: "mark_all_ordinary" }, SESSION_LOOT);

    assert.equal(bulkOrdinary?.status, 303);
    assert.equal(bulkOrdinary?.headers.get("Location"), "/officers/prized?msg=all_ordinary");
    assert.equal(f.database.prepare("SELECT status FROM qm_items WHERE item_id = 50202").get()?.["status"], "ordinary");
    assert.equal(f.database.prepare("SELECT status FROM qm_items WHERE item_id = 50203").get()?.["status"], "ordinary");
  } finally {
    f.database.close();
  }
});

test("prized page uses combined session access, batches revision and items, and denies a guild owner without officer rank", async t => {
  const f = fixture();

  t.after(() => f.database.close());
  await f.session(LOOT_OFFICER, SESSION_LOOT);
  await f.session(RAIDER, SESSION_RAIDER);
  f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, first_seen_at) VALUES (201, 'Starlight Mace', 4, 'prized', '2026-11-01T00:00:00Z')").run();

  const counted = countD1(f.d1);
  const queries: string[] = [];

  const trackedDb: D1Database = {
    ...counted,
    prepare(sql: string) {
      queries.push(sql);

      return counted.prepare(sql);
    },
  };

  const env = { ...f.env, DB: trackedDb };

  const ok = await counted.measure(() => runEffect(
    env,
    handlePrizedWebRequest(
      new Request(`${ORIGIN}/officers/prized`, { headers: { Cookie: `tt_event_session=${SESSION_LOOT}` } }),
      env,
      withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()),
      NOW,
    ),
  ));

  assert.equal(ok.value?.status, 200);
  assert.equal(ok.counts.batches, 1, "prized revision and item list run in one checked D1 batch");
  assert.equal(queries.filter(sql => sql.includes("FROM event_sessions")).length, 1);
  assert.equal(queries.filter(sql => sql.includes("SELECT rank, left_at, display_name FROM members")).length, 0, "no duplicate maySyncMember lookup");

  queries.length = 0;

  const ownerTransport: typeof fetch = async input => {
    const path = new URL(String(input)).pathname;

    if (path.endsWith(`/guilds/${GUILD}`)) return Response.json({ owner_id: RAIDER });

    return f.transport(input);
  };

  const deniedOwner = await runEffect(
    env,
    handlePrizedWebRequest(
      new Request(`${ORIGIN}/officers/prized`, { headers: { Cookie: `tt_event_session=${SESSION_RAIDER}` } }),
      env,
      withDiscordGlobalLimit(ownerTransport, createDiscordGlobalLimit()),
      NOW,
    ),
  );

  assert.equal(deniedOwner?.status, 403, "Discord guild owner without active officer rank stays denied on /officers/prized");
  assert.equal(queries.some(sql => sql.includes("FROM qm_items") || sql.includes("qm_prized_revision")), false, "denied guild owner triggers zero prized queries");
});
