import { existsSync } from "node:fs";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import * as Schema from "effect/Schema";
import { sha256Hex } from "@tiger/core/crypto";
import { countD1, openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { prepareAddonRequest, type AddonEnv } from "../src/addon-api.ts";
import { handleAddonWebRequest, platformFor, type AddonWebEnv } from "../src/addon-web.ts";
import { applicationDigest, applicationSignatures } from "../src/application-security.ts";
import { eventAuth, eventSetCookie } from "../src/events-access.ts";
import { testBrowser } from "./test-browser.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runEffect, type WithDb, runPreparedAddon } from "./run-effect.ts";

const NOW = "2026-11-02T18:00:00.000Z";

const LATER = "2026-11-02T18:11:00.000Z";

const GUILD = "200000000000000001";

const BOT = "100000000000000001";

const OFFICER = "400000000000000002";

const MEMBER = "400000000000000001";

const OTHER_OFFICER = "400000000000000004";

const SESSION_OTHER_OFFICER = "e".repeat(32);

const OFFICER_ROLE = "600000000000000001";

const SESSION_OFFICER = "a".repeat(32);

const SESSION_MEMBER = "b".repeat(32);

const SECRET = "synthetic-addon-form-secret-over-32-characters";

const ORIGIN = "https://tiger.test";

const HASH = "c".repeat(64);

const MANIFEST = {
  addon: { version: "0.4.0", sha256: HASH, size: 11, path: "/downloads/TigerQuartermaster-0.4.0.zip" },
  uploader: {
    version: "0.2.0",
    "windows-amd64": { sha256: HASH, size: 5, path: "/downloads/qm-uploader-0.2.0-windows-amd64.exe" },
    "darwin-arm64": { sha256: HASH, size: 5, path: "/downloads/qm-uploader-0.2.0-darwin-arm64" },
    "darwin-app": { sha256: HASH, size: 3, path: "/downloads/qm-uploader-0.2.0-darwin-arm64.zip" },
    "linux-amd64": { sha256: HASH, size: 5, path: "/downloads/qm-uploader-0.2.0-linux-amd64" },
  },
  installer: {
    version: "0.2.0",
    "windows-amd64": { sha256: HASH, size: 3, path: "/downloads/qm-installer-0.2.0-windows-amd64.exe" },
    "linux-amd64": { sha256: HASH, size: 3, path: "/downloads/qm-installer-0.2.0-linux-amd64" },
  },
};

const STRANGER = "400000000000000003";

const SESSION_STRANGER = "d".repeat(32);

type TestBody = Readonly<Record<string, string>>;

function fixture(options: { readonly manifest?: boolean; readonly installer?: boolean; readonly macInstaller?: boolean; readonly versionOnlyUploader?: boolean } = {}) {
  const { database, d1 } = openMigratedDatabase();

  for (const [id, rank] of [[OFFICER, "officer"], [OTHER_OFFICER, "officer"], [MEMBER, "member"]] as const) {
    database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, '[]', ?)").run(id, id === OFFICER ? "Officer Fern" : id === OTHER_OFFICER ? "Officer Birch" : "Plain Member", rank, NOW);
  }

  const files = new Map<string, string>([
    ["/downloads/qm-uploader-0.2.0-linux-amd64", "linux"], ["/downloads/qm-uploader-0.2.0-darwin-arm64.zip", "app"], ["/downloads/qm-installer-0.2.0-darwin-arm64.zip", "app"], ["/downloads/TigerQuartermaster-0.4.0.zip", "zip"],
    ["/downloads/qm-installer-0.2.0-windows-amd64.exe", "win"], ["/downloads/qm-installer-0.2.0-linux-amd64", "lin"],
  ]);

  if (options.manifest !== false) {
    const withMac = { ...MANIFEST, installer: { ...MANIFEST.installer, "darwin-arm64": { sha256: HASH, size: 3, path: "/downloads/qm-installer-0.2.0-darwin-arm64" }, "darwin-app": { sha256: HASH, size: 3, path: "/downloads/qm-installer-0.2.0-darwin-arm64.zip" } } };

    const selectManifest = () => {
      if (options.versionOnlyUploader === true) return { addon: MANIFEST.addon, uploader: { version: "0.2.0" } };

      if (options.installer === false) return { addon: MANIFEST.addon, uploader: MANIFEST.uploader };

      return options.macInstaller === true ? withMac : MANIFEST;
    };

    files.set("/downloads/manifest.json", JSON.stringify(selectManifest()));
  }

  const env: WithDb<AddonWebEnv & AddonEnv> = {
    DB: d1, FORM_SECRET: SECRET, PUBLIC_SITE_ORIGIN: ORIGIN, DISCORD_APPLICATION_ID: BOT, DISCORD_CLIENT_SECRET: "synthetic-client-secret",
    DISCORD_BOT_TOKEN: "synthetic-bot-token", DISCORD_GUILD_ID: GUILD, DISCORD_RANK_ROLE_IDS: JSON.stringify({ officer: OFFICER_ROLE }),
    JOBS: { async send() {} },
    ASSETS: { async fetch(request) {
      const body = files.get(new URL(request.url).pathname);

      return body === undefined ? new Response("missing", { status: 404 }) : new Response(body, { status: 200, headers: { "Content-Length": String(body.length) } });
    } },
  };

  let oauthUser = OFFICER;

  const transport: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;

    if (path.includes("/members/")) {
      const id = path.split("/").at(-1) ?? "";

      return Response.json({ user: { id, username: "Synthetic" }, pending: false, roles: id === OFFICER || id === OTHER_OFFICER ? [OFFICER_ROLE] : [] });
    }

    if (path.endsWith(`/guilds/${GUILD}`)) return Response.json({ owner_id: "999999999999999999" });

    if (path.endsWith("/oauth2/token")) return Response.json({ access_token: "synthetic-access", token_type: "Bearer" });

    if (path.endsWith("/users/@me") && new Headers(init?.headers).get("Authorization")?.startsWith("Bearer ") === true) return Response.json({ id: oauthUser });

    throw new Error(`Unexpected transport path ${path}`);
  };

  return {
    database, d1, env, transport,
    signInAs(memberId: string) { oauthUser = memberId; },
    async session(memberId: string, token: string) {
      database.prepare("INSERT INTO event_sessions (token_hash, member_id, expires_at) VALUES (?, ?, ?)").run(await applicationDigest(token), memberId, "2026-11-03T18:00:00.000Z");
    },
    web(path: string, init: RequestInit = {}, now = NOW) {
      return runEffect(env, handleAddonWebRequest(new Request(`${ORIGIN}${path}`, init), env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), now));
    },
    browser(options: { readonly session?: string; readonly path?: string; readonly now?: string | undefined; readonly referrerPolicy?: string } = {}) {
      const now = options.now ?? NOW;

      const site = async (request: Request) => {
        const response = (await runEffect(env, eventAuth(request, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), now))) ?? await runEffect(env, handleAddonWebRequest(request, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), now));

        if (response === null || options.referrerPolicy === undefined) return response;
        const replayed = new Response(response.body, response);

        replayed.headers.set("Referrer-Policy", options.referrerPolicy);

        return replayed;
      };

      const browser = testBrowser(site, ORIGIN);

      if (options.session !== undefined) browser.storeCookie(eventSetCookie("tt_event_session", options.session, 86_400, options.path ?? "/"), options.path);

      return browser;
    },
    api(path: string, body: TestBody, address = "203.0.113.7", now = NOW) {
      return runPreparedAddon(env, prepareAddonRequest(new Request(`${ORIGIN}${path}`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", "CF-Connecting-IP": address } }), env, now, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
    },
  };
}

type Fixture = ReturnType<typeof fixture>;

const startReply = Schema.Struct({ request_id: Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/u)), poll_secret: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)), url: Schema.String, expires_in: Schema.Finite });

const pollReply = Schema.Union([Schema.Struct({ status: Schema.Literal("pending") }), Schema.Struct({ status: Schema.Literal("expired") }), Schema.Struct({ status: Schema.Literal("linked"), token: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)), member: Schema.String })]);

async function start(f: Fixture, address?: string) {
  const response = await f.api("/api/addon/link/start", { install_name: "Fern's PC" }, address);

  return Schema.decodeUnknownSync(startReply)(await response?.json());
}

async function poll(f: Fixture, started: { readonly request_id: string; readonly poll_secret: string }, now = NOW) {
  const response = await f.api("/api/addon/link/poll", { request_id: started.request_id, poll_secret: started.poll_secret }, "203.0.113.9", now);

  return Schema.decodeUnknownSync(pollReply)(await response?.json());
}

type ClickOptions = { readonly origin?: string; readonly csrf?: string | null; readonly now?: string };

async function press(f: Fixture, page: { readonly path: string; readonly cookiePath: string; readonly purpose: string }, session: string, options: ClickOptions) {
  const browser = f.browser({ session, path: page.cookiePath, now: options.now });

  await browser.navigate(page.path);
  const signature = browser.form(page.path) === null ? await applicationSignatures(SECRET).sign("csrf", `${page.purpose}:${session}`) : undefined;
  const csrf = options.csrf === undefined ? signature : options.csrf;

  return browser.submitForm(page.path, csrf === undefined ? {} : { _csrf: csrf }, { headers: options.origin === undefined ? undefined : { Origin: options.origin } });
}

function click(f: Fixture, requestId: string, session: string, options: ClickOptions = {}) {
  return press(f, { path: `/officers/addon/link/${requestId}`, cookiePath: "/officers", purpose: `addon-link:${requestId}` }, session, options);
}

test("the browser link: start, an officer's click, then one poll gets the token and every later poll is expired", async () => {
  const f = fixture();
  await f.session(OFFICER, SESSION_OFFICER);
  const started = await start(f);

  assert.equal(started.url, `${ORIGIN}/officers/addon/link/${started.request_id}`);
  assert.equal(started.expires_in, 600);
  assert.deepEqual(await poll(f, started), { status: "pending" });

  const view = await f.web(`/officers/addon/link/${started.request_id}`, { headers: { Cookie: `tt_event_session=${SESSION_OFFICER}` } });
  const html = await view?.text();

  assert.equal(view?.status, 200);
  assert.match(html ?? "", /<nav class="sitenav" aria-label="Tiger Team">/u);
  assert.match(html ?? "", /Fern&#39;s PC/u);
  assert.match(
    html ?? "",
    /Fern&#39;s PC[\s\S]*Click the button only when you just opened the uploader on this computer[\s\S]*Error reports are on by default[\s\S]*\/qm diagnostics off[\s\S]*Link this PC<\/button>/u,
    "PC name, security warning, and error-report disclosure all appear before the submit button",
  );

  const done = await click(f, started.request_id, SESSION_OFFICER);

  assert.equal(done?.status, 303);
  const linked = await poll(f, started);

  assert.equal(linked.status, "linked");

  if (linked.status !== "linked") return;
  assert.equal(linked.member, "Officer Fern");
  assert.deepEqual(await poll(f, started), { status: "expired" }, "the token shows once");

  const row = f.database.prepare("SELECT * FROM addon_link_requests WHERE request_id = ?").get(started.request_id);
  const device = f.database.prepare("SELECT * FROM addon_devices WHERE member_id = ?").all(OFFICER);

  assert.equal(row?.secret_hash, await sha256Hex(started.poll_secret));
  assert.equal(JSON.stringify([row, device]).includes(linked.token) || JSON.stringify([row, device]).includes(started.poll_secret), false, "no secret and no token is stored in clear");
  assert.equal(device.length, 1);
  assert.equal(device[0]?.token_hash, await sha256Hex(linked.token));
  assert.equal(device[0]?.install_name, "Fern's PC");

  const state = await runPreparedAddon(f.env, prepareAddonRequest(new Request(`${ORIGIN}/api/addon/state`, { headers: { Authorization: `Bearer ${linked.token}` } }), f.env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(state?.status, 200);
  f.database.close();
});

test("Neon 10: another officer who has the request address, and the owner after an unlink, see the expired page, never the computer name", async () => {
  const f = fixture();
  await f.session(OFFICER, SESSION_OFFICER);
  await f.session(OTHER_OFFICER, SESSION_OTHER_OFFICER);
  const started = await start(f);
  const path = `/officers/addon/link/${started.request_id}`;
  const page = (session: string) => f.web(path, { headers: { Cookie: `tt_event_session=${session}` } });

  assert.match(await (await page(SESSION_OTHER_OFFICER))?.text() ?? "", /Link this PC<\/button>/u, "an open request shows to any officer");
  assert.equal((await click(f, started.request_id, SESSION_OFFICER))?.status, 303);
  const other = await page(SESSION_OTHER_OFFICER);

  assert.equal(other?.status, 404, "another officer sees the expired page after the confirm");
  assert.doesNotMatch(await other?.text() ?? "", /Fern|Approved/u, "no name and no status");
  assert.match(await (await page(SESSION_OFFICER))?.text() ?? "", /Approved\. Look at the uploader window on <strong>Fern/u, "the owner sees the approval");
  assert.equal((await poll(f, started)).status, "linked");
  assert.equal((await page(SESSION_OTHER_OFFICER))?.status, 404);
  f.database.prepare("UPDATE addon_devices SET revoked_at = ? WHERE member_id = ?").run(NOW, OFFICER);
  assert.equal((await page(SESSION_OFFICER))?.status, 404, "the owner sees the expired page after the unlink");
  f.database.close();
});

test("Neon 10: the install page of another member is the expired page after the confirm", async () => {
  const f = fixture();
  await f.session(MEMBER, SESSION_MEMBER);
  await f.session(OFFICER, SESSION_OFFICER);
  const started = await installStart(f);

  assert.equal((await installClick(f, started.request_id, SESSION_MEMBER))?.status, 303);
  const other = await f.web(`/addon/install/${started.request_id}`, credential(SESSION_OFFICER));

  assert.equal(other?.status, 404);
  assert.doesNotMatch(await other?.text() ?? "", /Raider/u);
  assert.match(await (await f.web(`/addon/install/${started.request_id}`, credential(SESSION_MEMBER)))?.text() ?? "", /Approved\. Look at the installer window/u, "the member who confirmed sees it");
  f.database.close();
});

test("a second click or a second poll never makes a second device", async () => {
  const f = fixture();
  await f.session(OFFICER, SESSION_OFFICER);
  const started = await start(f);

  await click(f, started.request_id, SESSION_OFFICER);
  await click(f, started.request_id, SESSION_OFFICER);
  const results = await Promise.all([poll(f, started), poll(f, started), poll(f, started)]);

  assert.equal(results.filter(result => result.status === "linked").length, 1);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS count FROM addon_devices").get()?.count, 1);
  f.database.close();
});

test("only an officer or the GM confirms: a signed-out visitor is sent to sign in, and a plain member gets the not-allowed page and cannot click", async () => {
  const f = fixture();
  await f.session(MEMBER, SESSION_MEMBER);
  const started = await start(f);
  const path = `/officers/addon/link/${started.request_id}`;

  const signedOut = await f.web(path);

  assert.equal(signedOut?.status, 302);
  assert.equal(signedOut?.headers.get("Location"), `/events/auth/login?next=${encodeURIComponent(path)}`);

  const page = await f.web(path, { headers: { Cookie: `tt_event_session=${SESSION_MEMBER}` } });

  assert.equal(page?.status, 403);
  assert.doesNotMatch(await page?.text() ?? "", /Fern/u, "the computer name is not shown");

  assert.equal((await click(f, started.request_id, SESSION_MEMBER))?.status, 403);
  assert.deepEqual(await poll(f, started), { status: "pending" });
  assert.equal(f.database.prepare("SELECT COUNT(*) AS count FROM addon_devices").get()?.count, 0);

  await f.session(OFFICER, SESSION_OFFICER);
  f.database.prepare("UPDATE members SET rank = 'member' WHERE id = ?").run(OFFICER);
  assert.equal((await click(f, started.request_id, SESSION_OFFICER))?.status, 403);
  assert.deepEqual(await poll(f, started), { status: "pending" });
  f.database.close();
});

test("the click needs the same origin and the signed form value", async () => {
  const f = fixture();
  await f.session(OFFICER, SESSION_OFFICER);
  const started = await start(f);

  assert.equal((await click(f, started.request_id, SESSION_OFFICER, { origin: "https://other.test" }))?.status, 403);
  assert.equal((await click(f, started.request_id, SESSION_OFFICER, { csrf: null }))?.status, 403);
  assert.equal((await click(f, started.request_id, SESSION_OFFICER, { csrf: "d".repeat(64) }))?.status, 403);

  const path = `/officers/addon/link/${started.request_id}`;
  const open = f.browser({ session: SESSION_OFFICER, path: "/officers" });

  await open.navigate(path);
  open.storeCookie(eventSetCookie("tt_event_session", "9".repeat(32), 86_400, "/officers"), "/officers");
  assert.equal((await open.submitForm(path))?.status, 302, "a click with no valid session is sent to sign in");
  assert.deepEqual(await poll(f, started), { status: "pending" });
  f.database.close();
});

test("a request expires after 10 minutes: the poll says expired and the click does nothing", async () => {
  const f = fixture();
  await f.session(OFFICER, SESSION_OFFICER);
  const started = await start(f);

  assert.deepEqual(await poll(f, started, LATER), { status: "expired" });
  const page = await f.web(`/officers/addon/link/${started.request_id}`, { headers: { Cookie: `tt_event_session=${SESSION_OFFICER}` } }, LATER);

  assert.equal(page?.status, 404);
  await click(f, started.request_id, SESSION_OFFICER, { now: LATER });
  assert.equal(f.database.prepare("SELECT confirmed_at FROM addon_link_requests").get()?.confirmed_at, null);
  f.database.close();
});

test("a wrong poll secret or an unknown request learns nothing and links nothing, and a bad body is refused", async () => {
  const f = fixture();
  await f.session(OFFICER, SESSION_OFFICER);
  const started = await start(f);

  await click(f, started.request_id, SESSION_OFFICER);
  assert.deepEqual(await poll(f, { request_id: started.request_id, poll_secret: "e".repeat(64) }), { status: "expired" });
  assert.deepEqual(await poll(f, { request_id: "f".repeat(32), poll_secret: started.poll_secret }), { status: "expired" });
  assert.equal(f.database.prepare("SELECT COUNT(*) AS count FROM addon_devices").get()?.count, 0);
  assert.equal((await f.api("/api/addon/link/poll", { request_id: "short", poll_secret: "x" }))?.status, 400);
  assert.equal((await f.api("/api/addon/link/start", { install_name: "" }))?.status, 400);
  assert.equal((await f.api("/api/addon/link/start", { install_name: "x".repeat(65) }))?.status, 400);
  assert.equal((await runPreparedAddon(f.env, prepareAddonRequest(new Request(`${ORIGIN}/api/addon/link/start`), f.env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.status, 405);
  f.database.close();
});

test("start and poll have rate limits for each address and for each request", async () => {
  const f = fixture();

  for (let tries = 0; tries < 10; tries += 1) assert.equal((await f.api("/api/addon/link/start", { install_name: "PC" }, "198.51.100.1"))?.status, 200);
  assert.equal((await f.api("/api/addon/link/start", { install_name: "PC" }, "198.51.100.1"))?.status, 429);
  assert.equal((await f.api("/api/addon/link/start", { install_name: "PC" }, "198.51.100.2"))?.status, 200, "another address is not limited");

  const started = await start(f, "198.51.100.3");
  let last = 200;

  for (let tries = 0; tries < 401; tries += 1) last = (await f.api("/api/addon/link/poll", { request_id: started.request_id, poll_secret: started.poll_secret }, `192.0.2.${tries % 250}`))?.status ?? 0;

  assert.equal(last, 429, "one request has a limit of polls");
  f.database.close();
});

test("latest and downloads: no credential is 401, a member is 403, an officer session or a device token is served", async () => {
  const f = fixture();
  await f.session(OFFICER, SESSION_OFFICER);
  await f.session(MEMBER, SESSION_MEMBER);
  const started = await start(f);

  await click(f, started.request_id, SESSION_OFFICER);
  const linked = await poll(f, started);
  const token = linked.status === "linked" ? linked.token : "";
  const file = "/downloads/qm-uploader-0.2.0-linux-amd64";

  for (const path of ["/api/addon/latest", file, "/downloads/manifest.json"]) {
    assert.equal((await f.web(path))?.status, 401, `${path} with no credential`);
    assert.equal((await f.web(path, credential(null, "0".repeat(64))))?.status, 401, `${path} with an unknown token`);
    assert.equal((await f.web(path, credential(SESSION_MEMBER)))?.status, 403, `${path} for a member`);
  }

  const latest = await f.web("/api/addon/latest", credential(SESSION_OFFICER));

  assert.equal(latest?.status, 200);
  assert.deepEqual(await latest?.json(), MANIFEST);
  assert.equal((await f.web("/api/addon/latest", credential(null, token)))?.status, 200);

  const bytes = await f.web(file, credential(null, token));

  assert.equal(bytes?.status, 200);
  assert.equal(await bytes?.text(), "linux");
  assert.match(bytes?.headers.get("Content-Disposition") ?? "", /attachment/u);
  assert.equal(bytes?.headers.get("Cache-Control"), "private, no-store");
  assert.equal((await f.web(file, credential(SESSION_OFFICER)))?.status, 200);
  assert.equal((await f.web("/downloads/missing.bin", credential(SESSION_OFFICER)))?.status, 404);
  assert.equal((await f.web("/downloads/..%2Fsecret", credential(SESSION_OFFICER)))?.status, 404);
  assert.equal((await f.web("/downloads/a/b", credential(SESSION_OFFICER)))?.status, 404);
  assert.equal((await f.web(file, { method: "POST", ...credential(SESSION_OFFICER) }))?.status, 405);

  f.database.prepare("UPDATE members SET rank = 'member' WHERE id = ?").run(OFFICER);
  assert.equal((await f.web("/api/addon/latest", credential(null, token)))?.status, 403);
  f.database.close();
});

test("latest says not published while no downloads exist", async () => {
  const f = fixture({ manifest: false });
  await f.session(OFFICER, SESSION_OFFICER);

  assert.equal((await f.web("/api/addon/latest", { headers: { Cookie: `tt_event_session=${SESSION_OFFICER}` } }))?.status, 404);
  const page = await f.web("/officers/addon", { headers: { Cookie: `tt_event_session=${SESSION_OFFICER}` } });

  assert.equal(page?.status, 200);
  assert.match(await page?.text() ?? "", /not published yet/u);
  f.database.close();
});

test("officer download page explains when a version-only uploader manifest has no download artifacts", async t => {
  const f = fixture({ versionOnlyUploader: true });

  t.after(() => f.database.close());
  await f.session(OFFICER, SESSION_OFFICER);
  const page = await f.web("/officers/addon", { headers: { Cookie: `tt_event_session=${SESSION_OFFICER}` } });
  const html = await page?.text() ?? "";

  assert.equal(page?.status, 200);
  assert.match(html, /currently unavailable/iu);
  assert.doesNotMatch(html, /Three steps|Download the uploader\.|On Linux, open the properties/u);
  assert.match(html, /<dd>0\.2\.0<\/dd><\/div><div><dt>Loot addon<\/dt><dd>0\.4\.0<\/dd>/u);
  assert.match(html, /<a href="\/officers\/prized">/u);
});

test("the officer page shows Loot officer tools, navigation, tiles, three steps, versions, and OS-specific download; others get no page", async () => {
  const f = fixture();
  await f.session(OFFICER, SESSION_OFFICER);
  await f.session(MEMBER, SESSION_MEMBER);
  const windows = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0 Safari/537.36";
  const page = await f.web("/officers/addon", { headers: { Cookie: `tt_event_session=${SESSION_OFFICER}`, "User-Agent": windows } });
  const html = await page?.text() ?? "";

  assert.equal(page?.status, 200);
  assert.match(html, /<h1 id="t-addon">Loot officer tools<\/h1>/u);
  assert.match(html, /<nav class="sitenav" aria-label="Tiger Team">[\s\S]*href="\/addon" aria-current="page">Addon<\/a>/u);
  assert.doesNotMatch(html, /For your computer|the prized list page/u);
  assert.match(html, /<a href="\/officers\/prized"><strong>Prized list<\/strong><span>Sort new drops after the raid\.<\/span><\/a>/u);
  assert.match(html, /<a href="\/officers\/handbook"><strong>Loot officer handbook<\/strong><span>New to the job\? Start here\.<\/span><\/a>/u);
  assert.match(html, /<a href="\/events\?roster=1"><strong>Raid rosters<\/strong><span>Set groups for the next raid\.<\/span><\/a>/u);
  assert.match(html, /Download the uploader\.[\s\S]*Open it\.[\s\S]*Link this PC/u);
  assert.match(html, /<a href="\/downloads\/qm-uploader-0\.2\.0-windows-amd64\.exe" download>Download for Windows<\/a>/u);
  assert.match(html, /Windows SmartScreen reports an unknown publisher or an invalid signature, close the warning/u);
  assert.doesNotMatch(html, /Run anyway/u);
  assert.match(html, /<dd>0\.2\.0<\/dd><\/div><div><dt>Loot addon<\/dt><dd>0\.4\.0<\/dd>/u);
  assert.match(html, /<a href="\/officers\/prized">/u, "the page links to the prized list");

  for (const platform of ["darwin-arm64", "linux-amd64"]) assert.match(html, new RegExp(`qm-uploader-0\\.2\\.0-${platform}`, "u"));
  assert.equal(page?.headers.get("Cache-Control"), "private, no-store");

  assert.equal((await f.web("/officers/addon", { headers: { Cookie: `tt_event_session=${SESSION_MEMBER}` } }))?.status, 403);
  assert.equal((await f.web("/officers/addon"))?.status, 302);
  assert.equal((await f.web("/officers/addon", { method: "POST" }))?.status, 405);
  assert.equal(await f.web("/officers/other"), null);
  f.database.close();
});

const MAC_BROWSER = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15";

for (const [program, path, options, member, session] of [
  ["uploader", "/officers/addon", {}, OFFICER, SESSION_OFFICER],
  ["installer", "/addon", { macInstaller: true }, MEMBER, SESSION_MEMBER],
] as const) {
  test(`a Mac browser gets the ${program} app and steps with no Terminal`, async t => {
    const f = fixture(options);

    t.after(() => f.database.close());
    await f.session(member, session);
    const init = { headers: { Cookie: `tt_event_session=${session}`, "User-Agent": MAC_BROWSER } };
    const html = await (await f.web(path, init))?.text() ?? "";
    const file = `/downloads/qm-${program}-0.2.0-darwin-arm64.zip`;

    assert.ok(html.includes(`<a href="${file}" download>`));
    assert.doesNotMatch(html, /darwin-arm64"/u, "the page never links to the plain Mac program");
    assert.match(html, new RegExp(`double-click <strong>.*Tiger Team</span> ${program}</strong>[\\s\\S]*Privacy &amp; Security[\\s\\S]*Open Anyway`, "u"));
    assert.doesNotMatch(html, /Terminal|chmod|xattr|<pre|You type nothing/u);
    assert.equal(await (await f.web(file, init))?.text(), "app");
  });
}

test("a member cannot download the uploader app", async () => {
  const f = fixture();
  await f.session(MEMBER, SESSION_MEMBER);
  assert.equal((await f.web("/downloads/qm-uploader-0.2.0-darwin-arm64.zip", { headers: { Cookie: `tt_event_session=${SESSION_MEMBER}` } }))?.status, 403);
  f.database.close();
});

test("a Windows browser and a Linux browser get OS-appropriate guidance and steps", async () => {
  const f = fixture();
  await f.session(OFFICER, SESSION_OFFICER);

  const windowsHtml = await (await f.web("/officers/addon", {
    headers: {
      Cookie: `tt_event_session=${SESSION_OFFICER}`,
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0 Safari/537.36",
    },
  }))?.text() ?? "";

  assert.match(windowsHtml, /<li><span>Open it\.<\/span><\/li>/u);
  assert.match(windowsHtml, /<details class="addon-details"><summary>Mac or Linux<\/summary>[\s\S]*On Linux, open the properties of the file first[\s\S]*<\/details>/u);
  const windowsWithoutDetails = windowsHtml.replace(/<details[\s\S]*?<\/details>/gu, "");

  assert.doesNotMatch(windowsWithoutDetails, /On Linux, open the properties of the file first/u, "Windows officers do not see Linux-only advice outside the Mac or Linux disclosure");
  assert.doesNotMatch(windowsHtml, /<pre|chmod/u);

  const linuxHtml = await (await f.web("/officers/addon", {
    headers: {
      Cookie: `tt_event_session=${SESSION_OFFICER}`,
      "User-Agent": "Mozilla/5.0 (X11; Linux x86_64)",
    },
  }))?.text() ?? "";

  assert.match(linuxHtml, /<li><span>Open it\.<\/span><\/li>/u);
  assert.match(linuxHtml, /Download for Linux<\/a>/u);
  const linuxWithoutDetails = linuxHtml.replace(/<details[\s\S]*?<\/details>/gu, "");

  assert.match(linuxWithoutDetails, /On Linux, open the properties of the file first/u, "Linux officers see Linux file properties guidance directly");
  assert.doesNotMatch(linuxHtml, /<pre|chmod/u);

  f.database.close();
});

test("the system of the visitor comes from the browser's own words", () => {
  assert.equal(platformFor("Mozilla/5.0 (Windows NT 10.0; Win64; x64)"), "windows-amd64");
  assert.equal(platformFor("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)"), "darwin-arm64");
  assert.equal(platformFor("Mozilla/5.0 (X11; Linux x86_64)"), "linux-amd64");
  assert.equal(platformFor("Mozilla/5.0 (Linux; Android 14)"), null);
  assert.equal(platformFor("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)"), null);
  assert.equal(platformFor(""), null);
});

async function signIn(f: Fixture, next: string) {
  const browser = f.browser();
  const start = await browser.navigate(`/events/auth/login?next=${encodeURIComponent(next)}`);
  const state = new URL(start?.headers.get("Location") ?? "").searchParams.get("state") ?? "";
  const callback = await browser.navigate(`/events/auth/callback?state=${state}&code=synthetic-code`, { from: "cross-site" });

  return { start, callback, browser };
}

test("the sign-in returns to the addon pages only, and the session reaches the officer and download paths", async () => {
  const f = fixture();

  const request = "f".repeat(32);
  const good = await signIn(f, `/officers/addon/link/${request}`);

  assert.equal(good.callback?.status, 303);
  assert.equal(good.callback?.headers.get("Location"), `/officers/addon/link/${request}`);
  const set = good.callback?.headers.getSetCookie() ?? [];

  for (const path of ["/events", "/officers", "/downloads", "/addon", "/api/addon/latest", "/api/addon/raider-latest"]) assert.ok(set.some(cookie => /^tt_event_session=[a-f0-9]{32}/u.test(cookie) && cookie.includes(`Path=${path};`)), `session cookie for ${path}`);

  for (const next of ["/addon", `/addon/install/${request}`]) assert.equal((await signIn(f, next)).callback?.headers.get("Location"), next, `${next} is a return address`);
  assert.ok(set.every(cookie => !cookie.startsWith("tt_event_session=") || /HttpOnly; Secure; SameSite=Lax/u.test(cookie)));

  for (const bad of ["https://evil.test/officers/addon", "//evil.test", "/events", "/officers/addon/../../events", "/officers/addon/link/not-hex", "/officers/addonx", "/addonx", "/addon/install/not-hex", "/addon/../events"]) {
    const refused = await signIn(f, bad);

    assert.equal(refused.callback?.headers.get("Location"), "/events", `${bad} is not a return address`);
    assert.deepEqual(refused.start?.headers.getSetCookie().filter(cookie => cookie.startsWith("tt_event_next=")).map(cookie => /^tt_event_next=;.*Max-Age=0/u.test(cookie)), [true]);
  }

  f.database.close();
});

test("must fail: after a real Discord sign-in, the browser's cookies reach latest, raider-latest and the downloads", async () => {
  const f = fixture();

  async function browserOf(memberId: string) {
    f.signInAs(memberId);
    const { browser } = await signIn(f, "/addon");

    return (path: string) => browser.navigate(path);
  }

  const officer = await browserOf(OFFICER);

  for (const path of ["/officers/addon", "/addon", "/api/addon/latest", "/api/addon/raider-latest", "/downloads/qm-uploader-0.2.0-linux-amd64", "/downloads/TigerQuartermaster-0.4.0.zip", "/downloads/qm-installer-0.2.0-windows-amd64.exe"]) {
    assert.equal((await officer(path))?.status, 200, `the officer's browser reads ${path}`);
  }

  const member = await browserOf(MEMBER);

  const page = await member("/addon");
  assert.equal(page?.status, 200);
  const link = /<a href="([^"]+)" download>Download the addon ZIP<\/a>/u.exec(await page?.text() ?? "")?.[1];
  assert.equal(link, MANIFEST.addon.path);
  assert.ok(link);
  const zip = await member(link);
  assert.equal(zip?.status, 200);
  assert.equal(await zip?.text(), "zip");

  for (const path of ["/api/addon/raider-latest", "/downloads/qm-installer-0.2.0-windows-amd64.exe"]) {
    assert.equal((await member(path))?.status, 200, `the member's browser reads ${path}`);
  }

  for (const path of ["/api/addon/latest", "/downloads/qm-uploader-0.2.0-linux-amd64"]) assert.equal((await member(path))?.status, 403, `${path} is not for a member: signed in, not allowed`);
  f.database.close();
});

test("a guild member can find the manual addon download when there is no installer", async () => {
  const f = fixture({ installer: false });
  await f.session(MEMBER, SESSION_MEMBER);
  const page = await f.web("/addon", credential(SESSION_MEMBER));
  const html = await page?.text() ?? "";

  assert.equal(page?.status, 200);
  assert.ok(html.includes(`<a href="${MANIFEST.addon.path}" download>Download the addon ZIP</a>`));
  assert.match(html, /Quartermaster is required for guild raids/u);
  assert.doesNotMatch(html, /The addon is optional/u);
  assert.doesNotMatch(html, /Download the installer\./u);
  assert.doesNotMatch(html, /Windows SmartScreen/u);
  f.database.close();
});

const installPollReply = Schema.Union([Schema.Struct({ status: Schema.Literal("pending") }), Schema.Struct({ status: Schema.Literal("expired") }), Schema.Struct({ status: Schema.Literal("ready"), grant: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)), expires_in: Schema.Finite, update_key: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)) })]);

async function installStart(f: Fixture, address?: string) {
  return Schema.decodeUnknownSync(startReply)(await (await f.api("/api/addon/install/start", { install_name: "Raider's PC" }, address))?.json());
}

async function installPoll(f: Fixture, started: { readonly request_id: string; readonly poll_secret: string }, now = NOW) {
  return Schema.decodeUnknownSync(installPollReply)(await (await f.api("/api/addon/install/poll", { request_id: started.request_id, poll_secret: started.poll_secret }, "203.0.113.9", now))?.json());
}

function installClick(f: Fixture, requestId: string, session: string, options: ClickOptions = {}) {
  return press(f, { path: `/addon/install/${requestId}`, cookiePath: "/addon", purpose: `addon-install:${requestId}` }, session, options);
}

function credential(cookie: string | null, token?: string): RequestInit {
  const headers = new Headers();

  if (cookie !== null) headers.set("Cookie", `tt_event_session=${cookie}`);

  if (token !== undefined) headers.set("Authorization", `Bearer ${token}`);

  return { headers };
}

const RAIDER_FILES = ["/api/addon/raider-latest", "/downloads/TigerQuartermaster-0.4.0.zip", "/downloads/qm-installer-0.2.0-windows-amd64.exe"] as const;

test("the raider install: start, a guild member's click, then one poll gets a download grant once", async () => {
  const f = fixture();
  await f.session(MEMBER, SESSION_MEMBER);
  const started = await installStart(f);

  assert.equal(started.url, `${ORIGIN}/addon/install/${started.request_id}`);
  assert.equal(started.expires_in, 600);
  assert.deepEqual(await installPoll(f, started), { status: "pending" });

  const page = await f.web(`/addon/install/${started.request_id}`, credential(SESSION_MEMBER));
  const pageHtml = await page?.text() ?? "";

  assert.equal(page?.headers.get("Referrer-Policy"), "same-origin", "a no-referrer page makes the browser send Origin: null on the click");

  assert.match(pageHtml, /<nav class="sitenav" aria-label="Tiger Team">/u);
  assert.match(pageHtml, /Raider&#39;s PC|Raider's PC/u);
  assert.match(pageHtml, /<button type="submit">Install on this PC<\/button>/u);
  const submitIndex = pageHtml.indexOf('<button type="submit">Install on this PC');

  assert.ok(submitIndex > 0, "Install submit button is rendered");
  const disclosure = pageHtml.slice(0, submitIndex);
  const warningIndex = disclosure.indexOf("Click the button only when you just opened the installer on this computer");
  const factsIndex = disclosure.indexOf('<dl class="addon-facts">');

  assert.ok(warningIndex > 0, "security warning appears before the install button");
  assert.ok(factsIndex > warningIndex, "security warning precedes the privacy facts and submit button");
  assert.match(disclosure, /starts when you log in to this computer/u);
  assert.match(disclosure, /reads this addon's saved file after WoW writes it/u);
  assert.match(disclosure, /sends eligible shared craft scans and withdrawals/u);
  assert.match(disclosure, /Error reports are on by default[\s\S]*\/qm diagnostics off/u);
  assert.match(disclosure, /downloads guild crafts to <code>CraftsData\.lua<\/code>/u);
  assert.match(disclosure, /10-feed guild sync bundle/u);
  assert.match(disclosure, /Personal bags, personal banks, combat logs, and flight times never leave your computer/u);
  assert.match(disclosure, /Log out of WoW or reload its interface to save/u);
  assert.match(disclosure, /loads the new <code>CraftsData\.lua<\/code>/u);
  assert.match(pageHtml, /<form class="addon-download-primary" method="post"/u, "the button has the download button style, so it does not look like plain text");
  assert.equal((await installClick(f, started.request_id, SESSION_MEMBER))?.status, 303, "a plain member, not an officer, can click");

  const ready = await installPoll(f, started);

  assert.equal(ready.status, "ready");
  assert.equal(ready.status === "ready" ? ready.expires_in : 0, 600);
  assert.deepEqual(await installPoll(f, started), { status: "expired" }, "the grant shows once");
  assert.match(await (await f.web(`/addon/install/${started.request_id}`, credential(SESSION_MEMBER)))?.text() ?? "", /Approved\. Look at the installer window/u);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM addon_install_requests WHERE grant_hash IS NOT NULL").get()?.["n"], 1);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM addon_devices").get()?.["n"], 0, "an install makes no device and no sync token");
  f.database.close();
});

test("a browser click on the install page reaches the confirm: Origin is the site, and a no-referrer page would make it null and be refused", async () => {
  const f = fixture();
  await f.session(MEMBER, SESSION_MEMBER);
  const started = await installStart(f);
  const path = `/addon/install/${started.request_id}`;

  const real = f.browser({ session: SESSION_MEMBER, path: "/addon" });

  await real.navigate(path);
  assert.ok(real.form(path), "the page has the install form");
  assert.equal((await real.submitForm(path))?.status, 303);
  assert.equal(real.sent.at(-1)?.headers.get("Origin"), ORIGIN);
  assert.equal((await installPoll(f, started)).status, "ready");

  const second = await installStart(f);
  const secondPath = `/addon/install/${second.request_id}`;
  const old = f.browser({ session: SESSION_MEMBER, path: "/addon", referrerPolicy: "no-referrer" });

  await old.navigate(secondPath);
  const refused = await old.submitForm(secondPath);

  assert.equal(old.sent.at(-1)?.headers.get("Origin"), "null", "a browser sends a null origin on a form post from a no-referrer page");
  assert.equal(refused?.status, 403);
  assert.deepEqual(await installPoll(f, second), { status: "pending" });
  f.database.close();
});

test("a browser click on the officer link page reaches the confirm, and a no-referrer page would be refused", async () => {
  const f = fixture();
  await f.session(OFFICER, SESSION_OFFICER);
  const started = await start(f);
  const path = `/officers/addon/link/${started.request_id}`;
  const old = f.browser({ session: SESSION_OFFICER, path: "/officers", referrerPolicy: "no-referrer" });

  await old.navigate(path);
  assert.equal((await old.submitForm(path))?.status, 403);
  assert.deepEqual(await poll(f, started), { status: "pending" });

  const real = f.browser({ session: SESSION_OFFICER, path: "/officers" });

  await real.navigate(path);
  assert.equal((await real.submitForm(path))?.status, 303);
  assert.equal((await poll(f, started)).status, "linked");
  f.database.close();
});

async function grantFault(t: TestContext, error: string) {
  const f = fixture();

  t.after(() => f.database.close());
  await f.session(MEMBER, SESSION_MEMBER);
  const { grant } = await installAs(f, SESSION_MEMBER);
  let assetReads = 0;

  const env = {
    ...f.env,
    DB: {
      prepare(query: string) {
        if (query.includes("WHERE r.grant_hash")) throw new Error(error);

        return f.d1.prepare(query);
      },
    },
    ASSETS: { fetch(request: Request) {
      assetReads++;

      return f.env.ASSETS.fetch(request);
    } },
  };

  const download = (path: string) => runEffect(env, handleAddonWebRequest(new Request(`${ORIGIN}${path}`, credential(null, grant)), env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW));

  return { download, assetReads: () => assetReads };
}

test("a grant check during D1 overload refuses the manifest and file with a retryable response", async t => {
  const { download, assetReads } = await grantFault(t, "D1_ERROR: D1 DB is overloaded. Requests queued for too long.");

  for (const path of RAIDER_FILES) {
    const response = await download(path);

    assert.equal(response?.status, 503);
    assert.deepEqual(await response?.json(), { error: "retryable" });
  }

  assert.equal(assetReads(), 0);
});

test("a grant check with another D1 error fails and serves no file", async t => {
  const { download, assetReads } = await grantFault(t, "D1_ERROR: no such table: addon_install_grants: SQLITE_ERROR");

  for (const path of RAIDER_FILES) {
    await assert.rejects(download(path), /no such table/);
  }

  assert.equal(assetReads(), 0);
});

test("the download grant reads raider-latest and the raider files for 10 minutes, and nothing of the officers or the sync", async () => {
  const f = fixture();
  await f.session(MEMBER, SESSION_MEMBER);
  const { grant } = await installAs(f, SESSION_MEMBER);
  const latest = await f.web("/api/addon/raider-latest", credential(null, grant));

  assert.equal(latest?.status, 200);
  assert.deepEqual(await latest?.json(), { addon: MANIFEST.addon, installer: MANIFEST.installer }, "the raider answer has no uploader");

  for (const path of RAIDER_FILES) assert.equal((await f.web(path, credential(null, grant)))?.status, 200, `${path} with the grant`);
  assert.equal(await (await f.web("/downloads/TigerQuartermaster-0.4.0.zip", credential(null, grant)))?.text(), "zip");

  for (const path of ["/api/addon/latest", "/downloads/qm-uploader-0.2.0-linux-amd64", "/downloads/manifest.json"]) assert.equal((await f.web(path, credential(null, grant)))?.status, 401, `${path} is not for a grant`);
  const state = await runPreparedAddon(f.env, prepareAddonRequest(new Request(`${ORIGIN}/api/addon/state`, { headers: { Authorization: `Bearer ${grant}` } }), f.env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(state?.status, 401, "a grant is not a sync token");
  assert.equal((await f.web("/api/addon/raider-latest", credential(null, grant), LATER))?.status, 401, "the grant ends after 10 minutes");

  f.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, MEMBER);
  assert.equal((await f.web("/api/addon/raider-latest", credential(null, grant)))?.status, 401, "a member who left the guild loses the grant");
  f.database.close();
});

test("raider routes: no credential is 401, a person who is not a guild member is 403, a member, an officer and a PC token are served", async () => {
  const f = fixture();
  await f.session(OFFICER, SESSION_OFFICER);
  await f.session(MEMBER, SESSION_MEMBER);
  await f.session(STRANGER, SESSION_STRANGER);
  const started = await start(f);

  await click(f, started.request_id, SESSION_OFFICER);
  const linked = await poll(f, started);
  const token = linked.status === "linked" ? linked.token : "";

  for (const path of RAIDER_FILES) {
    assert.equal((await f.web(path))?.status, 401, `${path} with no credential`);
    assert.equal((await f.web(path, credential(null, "0".repeat(64))))?.status, 401, `${path} with an unknown grant`);
    assert.equal((await f.web(path, credential(SESSION_STRANGER)))?.status, 403, `${path} for a person who is not in the guild records`);
    assert.equal((await f.web(path, credential(SESSION_MEMBER)))?.status, 200, `${path} for a member`);
    assert.equal((await f.web(path, credential(SESSION_OFFICER)))?.status, 200, `${path} for an officer`);
    assert.equal((await f.web(path, credential(null, token)))?.status, 200, `${path} for an officer PC`);
  }

  assert.equal((await f.web("/downloads/qm-uploader-0.2.0-linux-amd64", credential(SESSION_MEMBER)))?.status, 403, "the uploader stays officer-only");
  assert.equal((await f.web("/api/addon/raider-latest", { method: "POST" }))?.status, 405);
  f.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, MEMBER);
  assert.equal((await f.web("/api/addon/raider-latest", credential(SESSION_MEMBER)))?.status, 403, "a member who left the guild records");
  f.database.close();
});

test("the /addon page shows one download button for the visitor's system; others get the sign-in or the not-allowed page", async () => {
  const f = fixture();
  await f.session(MEMBER, SESSION_MEMBER);
  await f.session(STRANGER, SESSION_STRANGER);
  const windows = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0 Safari/537.36";
  const page = await f.web("/addon", { headers: { Cookie: `tt_event_session=${SESSION_MEMBER}`, "User-Agent": windows } });
  const html = await page?.text() ?? "";

  assert.equal(page?.status, 200);
  assert.match(html, /<nav class="sitenav" aria-label="Tiger Team">[\s\S]*href="\/addon" aria-current="page">Addon<\/a>/u, "signed-in /addon keeps the shared site menu");
  assert.doesNotMatch(html, />Back to the site<\/a>/u, "signed-in /addon uses full site navigation instead of only Back to the site");
  assert.match(html, /<a href="\/downloads\/qm-installer-0\.2\.0-windows-amd64\.exe" download>Download for Windows<\/a>/u);
  assert.match(html, /Windows SmartScreen reports an unknown publisher or an invalid signature, close the warning/u);
  assert.doesNotMatch(html, /Run anyway/u);
  assert.match(html, /Windows Defender blocks the installer[^<]*<a href="\/downloads\/TigerQuartermaster-0\.4\.0\.zip" download>Download the addon ZIP<\/a>\. Extract <code>TigerQuartermaster<\/code> into the WoW Forever <code>Interface\/AddOns<\/code> folder/u);
  assert.equal(html.match(/>Download for /gu)?.length, 1, "one button");
  assert.match(html, /Install on this PC/u);
  const stepsSection = /<section class="addon-card addon-card-rail" id="raider-steps"[\s\S]*?<\/section>/u.exec(html)?.[0] ?? "";

  assert.ok(stepsSection.length > 0, "steps card renders on /addon");
  assert.match(stepsSection, /starts when you log in to this computer/u);
  assert.match(stepsSection, /reads this addon's saved file after WoW writes it/u);
  assert.match(stepsSection, /sends eligible shared craft scans and withdrawals/u);
  assert.match(stepsSection, /Error reports are on by default[\s\S]*\/qm diagnostics off/u);
  assert.match(stepsSection, /downloads guild crafts/u);
  assert.match(stepsSection, /10-feed guild sync bundle/u);
  assert.match(stepsSection, /Log out of WoW or reload its interface to save/u);
  assert.match(stepsSection, /loads the new <code>CraftsData\.lua<\/code>/u);
  assert.match(html, /30 seconds/u);
  assert.doesNotMatch(html, /qm-uploader/u, "no officer download");
  assert.equal(page?.headers.get("Cache-Control"), "private, no-store");

  const consentIndex = html.indexOf('id="addon-guide-privacy"');
  const updatesIndex = html.indexOf("How the addon stays updated");
  const downloadIndex = html.indexOf("Download for Windows");
  const stepsIndex = html.indexOf('id="raider-steps"');
  const featuresIndex = html.indexOf('id="addon-features-h"');

  assert.ok(downloadIndex > 0, "download button renders on /addon");
  assert.ok(stepsIndex > 0, "three steps card renders on /addon");
  assert.ok(featuresIndex > 0, "feature tour renders on /addon");
  assert.ok(consentIndex > 0, "consent and privacy section is rendered on /addon");
  assert.ok(updatesIndex > 0, "update section is rendered on /addon");
  assert.ok(stepsIndex > downloadIndex && stepsIndex < featuresIndex, "install steps appear beside download and above the feature tour");
  assert.ok(consentIndex > featuresIndex, "consent and privacy appear after the feature tour");
  assert.ok(updatesIndex > consentIndex, "update details appear after consent");

  const privacySection = /<section class="addon-sec" aria-labelledby="addon-guide-privacy">[\s\S]*?<\/section>/u.exec(html)?.[0] ?? "";

  assert.ok(privacySection.length > 0, "privacy section renders with #addon-guide-privacy anchor");
  assert.match(html, /href="#addon-guide-privacy"/u, "page links to #addon-guide-privacy");
  assert.equal(privacySection.match(/<details class="addon-details"/gu)?.length, 6, "all six privacy topics render as native <details> sections");
  assert.equal(privacySection.match(/<details class="addon-details" open>/gu)?.length, 1, "only the first privacy topic opens by default");

  for (const id of ["loot", "raid-tools", "professions", "work-orders", "events", "profile-guild", "flight-hud"]) {
    assert.match(html, new RegExp(`<section class="addon-feature" id="${id}"`, "u"));
  }

  assert.match(html, /id="tab-raid-tools"[^>]*>Raid Tools<\/button>/u, "Raid Tools has its own tab");
  assert.ok(html.indexOf('id="tab-raid-tools"') > html.indexOf('id="tab-loot"'), "the Raid Tools tab follows Loot");
  assert.match(html, /id="tab-professions"[^>]*>Professions &amp; Bank<\/button>/u, "Professions & Bank tab renders");
  assert.match(html, /id="tab-events"[^>]*>Events &amp; Bounties<\/button>/u, "Events & Bounties tab renders");
  assert.match(html, /id="tab-profile-guild"[^>]*>Profile &amp; Directory<\/button>/u, "Profile & Directory tab renders");
  assert.match(html, /id="tab-flight-hud"[^>]*>Flight &amp; HUD<\/button>/u, "Flight & HUD tab renders");
  assert.match(html, /<h4 class="addon-subhead">What it does<\/h4>/u);
  assert.match(html, /<h4 class="addon-subhead">How it works<\/h4>/u);
  assert.match(html, /<h4 class="addon-subhead">Data and privacy<\/h4>/u);
  assert.match(html, /id="addon-privacy-matrix-h">Data and privacy at a glance<\/h2>/u);
  assert.doesNotMatch(html, /·/u, "rendered /addon HTML contains zero middots");
  assert.equal(html.match(/<figure class="shot /gu)?.length, 21, "twenty-one ready screenshots render");
  assert.equal(html.match(/<dialog class="shot-dialog"/gu)?.length, 1, "one screenshot dialog renders");
  assert.equal(html.match(/<script defer src="\/scripts\/addon-features\.js"><\/script>/gu)?.length, 1, "one static addon features script renders");

  for (const file of ["loot-claim", "loot-master", "loot-standings", "professions-bank", "professions-browse", "professions-recipe", "work-orders-request", "work-orders-board", "raid-overview", "raid-strategy", "raid-checks", "raid-groups", "raid-recap", "raid-settings", "events-calendar", "events-list", "events-new", "profile-character", "directory-news", "settings-windows-hud", "settings-general-flight"]) {
    assert.match(html, new RegExp(`<a class="shot-open" data-shot href="/images/addon/${file}(?:-full)?\\.webp\\?v=0\\.16\\.1"[^>]*><img src="/images/addon/${file}-600\\.webp\\?v=0\\.16\\.1" srcset="/images/addon/${file}-600\\.webp\\?v=0\\.16\\.1 600w`, "u"));
    assert.ok(existsSync(new URL(`../../site/public/images/addon/${file}.webp`, import.meta.url)), `${file}.webp exists`);
    assert.ok(existsSync(new URL(`../../site/public/images/addon/${file}-600.webp`, import.meta.url)), `${file}-600.webp exists`);
  }

  assert.match(html, /Cloudflare D1/u, "consent section names D1 storage");
  assert.match(html, /30 days after acknowledgement/u, "consent section states 30-day outbox retention");
  assert.match(html, /<ul class="addon-topic-list"><li>/u, "guide bullet lines render as an HTML list");
  assert.doesNotMatch(html, /<dd>- /u, "no raw bullet marker is left in a topic");
  assert.match(html, /&lt;ACCOUNT&gt;/u, "bullet text stays escaped");
  assert.doesNotMatch(html, /<ACCOUNT>/u, "no raw angle-bracket text from the guide reaches the page");
  assert.match(html, /prints one chat line with both versions and the update address/u, "updates section names the in-game update notice");

  const signedOut = await f.web("/addon");

  assert.equal(signedOut?.status, 200);
  assert.equal(signedOut?.headers.get("Cache-Control"), "private, no-store");
  assert.equal(signedOut?.headers.get("Vary"), "Cookie");
  assert.equal(signedOut?.headers.get("X-Frame-Options"), "DENY");
  assert.equal(signedOut?.headers.get("X-Content-Type-Options"), "nosniff");
  const signedOutHtml = await signedOut?.text() ?? "";
  assert.match(signedOutHtml, /href="\/events\/auth\/login\?next=%2Faddon"/u, "signed-out /addon offers member sign-in with Discord");
  assert.match(signedOutHtml, /href="\/apply"/u, "signed-out /addon offers Apply to Tiger Team");
  assert.match(signedOutHtml, /The download is for current members/u, "signed-out /addon explains membership gate");
  assert.match(signedOutHtml, /width="1200" height="991"/u, "signed-out /addon image uses intrinsic dimensions");
  assert.doesNotMatch(signedOutHtml, /\/downloads\//u, "signed-out /addon exposes no private download paths");
  assert.doesNotMatch(signedOutHtml, /0\.4\.0|0\.2\.0|Plain Member|Officer Fern/u, "signed-out /addon exposes no manifest versions or member data");

  const staleCookie = await f.web("/addon", credential("f".repeat(32)));
  assert.equal(staleCookie?.status, 200, "expired or unknown cookie sees the public front door");
  assert.equal(staleCookie?.headers.get("X-Frame-Options"), "DENY");
  assert.equal(staleCookie?.headers.get("X-Content-Type-Options"), "nosniff");
  assert.doesNotMatch(await staleCookie?.text() ?? "", /\/downloads\//u, "stale cookie sees no private download paths");

  const headSignedOut = await f.web("/addon", { method: "HEAD" });
  assert.equal(headSignedOut?.status, 200);
  assert.equal(headSignedOut?.headers.get("Cache-Control"), "private, no-store");
  assert.equal(headSignedOut?.headers.get("X-Frame-Options"), "DENY");
  assert.equal(headSignedOut?.headers.get("X-Content-Type-Options"), "nosniff");

  assert.equal((await f.web("/api/addon/raider-latest"))?.status, 401, "private addon API stays fail-closed");
  assert.equal((await f.web("/api/addon/latest"))?.status, 401, "officer addon API stays fail-closed");
  assert.equal((await f.web("/downloads/TigerQuartermaster-0.4.0.zip"))?.status, 401, "addon download stays fail-closed");

  assert.equal((await f.web("/addon", credential(SESSION_STRANGER)))?.status, 403);
  assert.equal((await f.web("/addon", { method: "POST" }))?.status, 405);
  assert.equal(await f.web("/addonx"), null);
  f.database.close();
});

test("the install click needs the same origin, the signed form value and a guild member; an old request does nothing", async () => {
  const f = fixture();
  await f.session(MEMBER, SESSION_MEMBER);
  await f.session(STRANGER, SESSION_STRANGER);
  const started = await installStart(f);

  assert.equal((await installClick(f, started.request_id, SESSION_MEMBER, { origin: "https://evil.test" }))?.status, 403);
  assert.equal((await installClick(f, started.request_id, SESSION_MEMBER, { csrf: null }))?.status, 403);
  assert.equal((await installClick(f, started.request_id, SESSION_MEMBER, { csrf: await applicationSignatures(SECRET).sign("csrf", `addon-link:${started.request_id}:${SESSION_MEMBER}`) }))?.status, 403, "a link signature is not an install signature");
  assert.equal((await installClick(f, started.request_id, SESSION_STRANGER))?.status, 403);
  assert.equal((await f.web(`/addon/install/${started.request_id}`))?.status, 302, "a signed-out visitor goes to sign in");
  assert.deepEqual(await installPoll(f, started), { status: "pending" });
  assert.deepEqual(await installPoll(f, { ...started, poll_secret: "e".repeat(64) }), { status: "expired" }, "a wrong secret learns nothing");
  assert.deepEqual(await installPoll(f, started, LATER), { status: "expired" }, "a request ends after 10 minutes");
  assert.equal((await f.web(`/addon/install/${started.request_id}`, credential(SESSION_MEMBER), LATER))?.status, 404);
  assert.equal((await f.api("/api/addon/install/start", { install_name: "" }))?.status, 400);
  f.database.close();
});

test("install start has a limit for each address", async () => {
  const f = fixture();

  for (let tries = 0; tries < 10; tries += 1) assert.equal((await f.api("/api/addon/install/start", { install_name: "PC" }, "203.0.113.50"))?.status, 200);
  assert.equal((await f.api("/api/addon/install/start", { install_name: "PC" }, "203.0.113.50"))?.status, 429);
  assert.equal((await f.api("/api/addon/install/start", { install_name: "PC" }, "203.0.113.51"))?.status, 200, "another address has its own tries");
  f.database.close();
});

async function installAs(f: Fixture, session: string, address?: string) {
  const started = await installStart(f, address);

  await installClick(f, started.request_id, session);
  const ready = await installPoll(f, started);

  assert.equal(ready.status, "ready");

  return ready.status === "ready" ? { started, grant: ready.grant, key: ready.update_key } : { started, grant: "", key: "" };
}

function forget(f: Fixture, key: string | null, address = "203.0.113.20", now = NOW) {
  const headers = new Headers({ "CF-Connecting-IP": address });

  if (key !== null) headers.set("Authorization", `Bearer ${key}`);

  return runPreparedAddon(f.env, prepareAddonRequest(new Request(`${ORIGIN}/api/addon/install/forget`, { method: "POST", headers }), f.env, now, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
}

test("the ready poll gives an update key once, and D1 keeps only its hash with the member and the install name", async () => {
  const f = fixture();
  await f.session(MEMBER, SESSION_MEMBER);
  const { started, grant, key } = await installAs(f, SESSION_MEMBER);

  assert.notEqual(key, grant, "the key and the grant are two values");
  assert.deepEqual(await installPoll(f, started), { status: "expired" }, "the key shows once");

  const rows = f.database.prepare("SELECT * FROM addon_update_keys").all();

  assert.equal(rows.length, 1);
  assert.deepEqual({ ...rows[0] }, { key_hash: await sha256Hex(key), member_id: MEMBER, install_name: "Raider's PC", created_at: NOW, last_used_at: null });
  assert.doesNotMatch(JSON.stringify(rows), new RegExp(key, "u"), "the key itself is not stored");
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM addon_devices").get()?.["n"], 0, "an update key is no device token");

  const craftSync = (headers: HeadersInit) => runPreparedAddon(f.env, prepareAddonRequest(new Request(`${ORIGIN}/api/addon/crafts/sync`, {
    method: "POST", headers, body: '{"operations":[]}',
  }), f.env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal((await craftSync({ Cookie: `tt_event_session=${SESSION_MEMBER}` }))?.status, 401);
  assert.equal((await craftSync({ Authorization: `Bearer ${grant}` }))?.status, 401);
  assert.equal((await craftSync({ Authorization: `Bearer ${key}` }))?.status, 200);
  f.database.close();
});

test("a pending or wrong-secret poll makes no key", async () => {
  const f = fixture();
  await f.session(MEMBER, SESSION_MEMBER);
  const started = await installStart(f);

  assert.deepEqual(await installPoll(f, started), { status: "pending" });
  assert.deepEqual(await installPoll(f, { ...started, poll_secret: "e".repeat(64) }), { status: "expired" });
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM addon_update_keys").get()?.["n"], 0);
  f.database.close();
});

test("a new install of the same member and computer name replaces the old key; another computer keeps its key", async () => {
  const f = fixture();
  await f.session(MEMBER, SESSION_MEMBER);
  const first = await installAs(f, SESSION_MEMBER);
  const second = await installAs(f, SESSION_MEMBER);
  const other = await installStart(f);

  f.database.prepare("UPDATE addon_install_requests SET install_name = 'Laptop' WHERE request_id = ?").run(other.request_id);
  await installClick(f, other.request_id, SESSION_MEMBER);
  const third = await installPoll(f, other);

  assert.equal((await f.web("/api/addon/raider-latest", credential(null, first.key)))?.status, 401, "the old key of the same computer is gone");
  assert.equal((await f.web("/api/addon/raider-latest", credential(null, second.key)))?.status, 200);
  assert.equal(third.status === "ready" ? (await f.web("/api/addon/raider-latest", credential(null, third.update_key)))?.status : 0, 200, "the key of another computer stays");
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM addon_update_keys").get()?.["n"], 2);
  f.database.close();
});

test("the update key reads raider-latest and the raider files long after the grant ended, and sets the last-used time once an hour", async () => {
  const f = fixture();
  await f.session(MEMBER, SESSION_MEMBER);
  const { key } = await installAs(f, SESSION_MEMBER);
  const later = "2026-12-24T18:00:00.000Z";
  const latest = await f.web("/api/addon/raider-latest", credential(null, key), later);

  assert.equal(latest?.status, 200);
  assert.deepEqual(await latest?.json(), { addon: MANIFEST.addon, installer: MANIFEST.installer }, "the raider answer has no uploader");

  for (const path of RAIDER_FILES) assert.equal((await f.web(path, credential(null, key), later))?.status, 200, `${path} with the key`);
  assert.equal(await (await f.web("/downloads/TigerQuartermaster-0.4.0.zip", credential(null, key), later))?.text(), "zip");
  assert.equal(f.database.prepare("SELECT last_used_at FROM addon_update_keys").get()?.["last_used_at"], later);

  await f.web("/api/addon/raider-latest", credential(null, key), "2026-12-24T18:30:00.000Z");
  assert.equal(f.database.prepare("SELECT last_used_at FROM addon_update_keys").get()?.["last_used_at"], later, "a use in the same hour writes nothing");
  await f.web("/api/addon/raider-latest", credential(null, key), "2026-12-24T19:00:00.000Z");
  assert.equal(f.database.prepare("SELECT last_used_at FROM addon_update_keys").get()?.["last_used_at"], "2026-12-24T19:00:00.000Z");
  f.database.close();
});

test("an old file name from a page that was open during a release goes to the current file of the same kind and system", async () => {
  const f = fixture();
  await f.session(MEMBER, SESSION_MEMBER);
  const init = { headers: { Cookie: `tt_event_session=${SESSION_MEMBER}` } };

  for (const [old, current] of [["/downloads/TigerQuartermaster-0.3.9.zip", "/downloads/TigerQuartermaster-0.4.0.zip"], ["/downloads/qm-installer-0.1.5-windows-amd64.exe", "/downloads/qm-installer-0.2.0-windows-amd64.exe"], ["/downloads/qm-installer-0.1.5-linux-amd64", "/downloads/qm-installer-0.2.0-linux-amd64"]] as const) {
    const response = await f.web(old, init);

    assert.equal(response?.status, 302, old);
    assert.equal(response?.headers.get("Location"), current);
  }

  assert.equal((await f.web("/downloads/qm-installer-0.1.5-darwin-arm64", init))?.status, 404, "a system with no current build is not found");
  assert.equal((await f.web("/downloads/TigerQuartermaster-0.3.9.zip"))?.status, 401, "the old name still needs a guild member");
});

test("the update key is refused for the officer files, the sync routes and the state", async () => {
  const f = fixture();
  await f.session(MEMBER, SESSION_MEMBER);
  const { key } = await installAs(f, SESSION_MEMBER);

  for (const path of ["/api/addon/latest", "/downloads/qm-uploader-0.2.0-linux-amd64", "/downloads/manifest.json"]) assert.equal((await f.web(path, credential(null, key)))?.status, 401, `${path} is not for an update key`);
  const state = await runPreparedAddon(f.env, prepareAddonRequest(new Request(`${ORIGIN}/api/addon/state`, { headers: { Authorization: `Bearer ${key}` } }), f.env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(state?.status, 401, "an update key is not a sync token");
  const sync = await runPreparedAddon(f.env, prepareAddonRequest(new Request(`${ORIGIN}/api/addon/sync`, { method: "POST", body: JSON.stringify({ install_id: "a".repeat(20), events: [] }), headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" } }), f.env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(sync?.status, 401);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM addon_events").get()?.["n"], 0);
  assert.equal((await f.web("/api/addon/raider-latest", credential(null, "0".repeat(64))))?.status, 401, "an unknown key");
  f.database.close();
});

test("the update key stops working when the member leaves the guild", async () => {
  const f = fixture();
  await f.session(MEMBER, SESSION_MEMBER);
  const { key } = await installAs(f, SESSION_MEMBER);

  assert.equal((await f.web("/api/addon/raider-latest", credential(null, key)))?.status, 200);
  f.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, MEMBER);
  assert.equal((await f.web("/api/addon/raider-latest", credential(null, key)))?.status, 401);
  assert.equal((await f.web("/downloads/TigerQuartermaster-0.4.0.zip", credential(null, key)))?.status, 401);
  f.database.close();
});

test("forget deletes the key, and the key then reads nothing", async () => {
  const f = fixture();
  await f.session(MEMBER, SESSION_MEMBER);
  const { key, grant } = await installAs(f, SESSION_MEMBER);

  assert.equal((await forget(f, null))?.status, 401, "no key");
  assert.equal((await forget(f, grant))?.status, 401, "a grant is not a key");
  assert.equal((await forget(f, "0".repeat(64)))?.status, 401, "an unknown key");
  assert.equal((await forget(f, key))?.status, 200);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM addon_update_keys").get()?.["n"], 0);
  assert.equal((await f.web("/api/addon/raider-latest", credential(null, key)))?.status, 401);
  assert.equal((await forget(f, key))?.status, 401, "a second forget finds nothing");
  assert.equal((await runPreparedAddon(f.env, prepareAddonRequest(new Request(`${ORIGIN}/api/addon/install/forget`), f.env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.status, 405, "forget is a POST");
  f.database.close();
});

test("forget also works for a member who left the guild", async () => {
  const f = fixture();
  await f.session(MEMBER, SESSION_MEMBER);
  const { key } = await installAs(f, SESSION_MEMBER);

  f.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, MEMBER);
  assert.equal((await forget(f, key))?.status, 200);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM addon_update_keys").get()?.["n"], 0);
  f.database.close();
});

test("forget has a limit for each address, and a key that works has a use limit for each address", async () => {
  const f = fixture();
  await f.session(MEMBER, SESSION_MEMBER);
  const { key } = await installAs(f, SESSION_MEMBER);

  for (let tries = 0; tries < 10; tries += 1) assert.equal((await forget(f, "0".repeat(64), "198.51.100.30"))?.status, 401);
  assert.equal((await forget(f, "0".repeat(64), "198.51.100.30"))?.status, 429);
  assert.equal((await forget(f, "0".repeat(64), "198.51.100.31"))?.status, 401, "another address has its own tries");

  const read = (address: string) => f.web("/api/addon/raider-latest", { headers: { Authorization: `Bearer ${key}`, "CF-Connecting-IP": address } });

  for (let uses = 0; uses < 120; uses += 1) assert.equal((await read("198.51.100.40"))?.status, 200);
  assert.equal((await read("198.51.100.40"))?.status, 429);
  assert.equal((await read("198.51.100.41"))?.status, 200, "another address has its own uses");
  f.database.close();
});

test("the loot officer handbook opens for officers only, returns there after sign-in, and shows pictures that exist", async () => {
  const f = fixture({ manifest: false });

  await f.session(OFFICER, SESSION_OFFICER);
  await f.session(MEMBER, SESSION_MEMBER);
  const read = (session: string) => f.web("/officers/handbook", { headers: { Cookie: `tt_event_session=${session}` } });
  const page = await read(SESSION_OFFICER);

  assert.equal(page?.status, 200);
  assert.equal(page?.headers.get("Cache-Control"), "private, no-store");
  const html = await page?.text() ?? "";

  const images = [...html.matchAll(/<img src="([^"]+)"/gu)].map(match => match[1] ?? "");

  assert.equal(images.length, 8);

  for (const image of images) assert.ok(existsSync(new URL(`../../site/public${image}`, import.meta.url)), `${image} exists`);

  for (const [, anchor] of html.matchAll(/href="#([a-z]+)"/gu)) assert.match(html, new RegExp(`id="${anchor}"`, "u"));

  const denied = await read(SESSION_MEMBER);

  assert.equal(denied?.status, 403);
  assert.doesNotMatch(await denied?.text() ?? "", /Hand out loot/u);

  const signedOut = await f.web("/officers/handbook");

  assert.equal(signedOut?.status, 302);
  assert.equal(signedOut?.headers.get("Location"), "/events/auth/login?next=%2Fofficers%2Fhandbook");
  const login = await runEffect(f.env, eventAuth(new Request(`${ORIGIN}/events/auth/login?next=%2Fofficers%2Fhandbook`), f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW));

  assert.match(login?.headers.get("Set-Cookie") ?? "", /tt_event_next=\/officers\/handbook/u);
  assert.equal((await f.web("/officers/handbook", { method: "POST" }))?.status, 405);

  const head = await f.web("/officers/handbook", { method: "HEAD", headers: { Cookie: `tt_event_session=${SESSION_OFFICER}` } });

  assert.equal(head?.status, 200);
  assert.equal(await head?.text(), "");
  assert.equal(head?.headers.get("Cache-Control"), "private, no-store");
  assert.equal(head?.headers.get("Vary"), "Cookie");
  assert.ok((head?.headers.get("Content-Security-Policy") ?? "").includes("frame-ancestors 'none'"));
  f.database.close();
});

test("repeated signed-in addon views memoize manifest reads per ASSETS binding", async () => {
  const f = fixture();

  try {
    await f.session(OFFICER, SESSION_OFFICER);
    let manifestFetches = 0;
    const baseAssets = f.env.ASSETS;

    const env = {
      ...f.env,
      ASSETS: {
        async fetch(request: Request) {
          if (new URL(request.url).pathname === "/downloads/manifest.json") manifestFetches += 1;

          return baseAssets.fetch(request);
        },
      },
    };

    const read = () => runEffect(
      env,
      handleAddonWebRequest(
        new Request(`${ORIGIN}/addon`, { headers: { Cookie: `tt_event_session=${SESSION_OFFICER}` } }),
        env,
        withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()),
        NOW,
      ),
    );

    const first = await read();
    const second = await read();

    assert.equal(first?.status, 200);
    assert.equal(second?.status, 200);
    assert.equal(await first?.text(), await second?.text());
    assert.equal(manifestFetches, 1);
  } finally {
    f.database.close();
  }
});

test("Proposal 7: mobile /addon directs raiders to their gaming PC without dumping PC download buttons first", async t => {
  const f = fixture({ macInstaller: true });

  t.after(() => f.database.close());
  await f.session(MEMBER, SESSION_MEMBER);
  const phoneUa = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148";
  const page = await f.web("/addon", { headers: { Cookie: `tt_event_session=${SESSION_MEMBER}`, "User-Agent": phoneUa } });
  const html = await page?.text() ?? "";

  assert.equal(page?.status, 200);
  assert.match(html, /<nav class="sitenav" aria-label="Tiger Team">[\s\S]*href="\/addon" aria-current="page">Addon<\/a>/u);
  assert.match(html, /Open this on your gaming PC/u);
  assert.match(html, /Copy the link<\/button>/u);
  assert.match(html, /<details class="addon-details"><summary>Download on this device anyway<\/summary>[\s\S]*Download the addon ZIP<\/a>/u);
  const topWithoutDetails = html.slice(0, html.indexOf('id="addon-features-h"')).replace(/<details[\s\S]*?<\/details>/gu, "");

  assert.doesNotMatch(topWithoutDetails, /\/downloads\//u, "mobile /addon keeps PC download links inside the disclosure");
});

test("Proposal 9: Loot officer tools shows read-only own-PC upload status, respects last_upload vs last_seen, and never leaks other officers' PCs or held records", async t => {
  const f = fixture();

  t.after(() => f.database.close());
  await f.session(OFFICER, SESSION_OFFICER);
  await f.session(OTHER_OFFICER, SESSION_OTHER_OFFICER);

  const checkNow = "2026-06-10T18:00:00.000Z";

  const emptyPage = await f.web("/officers/addon", { headers: { Cookie: `tt_event_session=${SESSION_OFFICER}` } }, checkNow);
  const emptyHtml = await emptyPage?.text() ?? "";

  assert.equal(emptyPage?.status, 200);
  assert.match(emptyHtml, /<h2 id="officer-uploads-h">Your uploads<\/h2>/u);
  assert.match(emptyHtml, /No PC is linked to you\./u);
  assert.match(emptyHtml, /href="#addon-download">Get the uploader<\/a>/u);
  assert.doesNotMatch(emptyHtml, /<form[^>]*unlink|<button[^>]*unlink|<button[^>]*revoke/iu, "no web unlink or revoke buttons");

  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status) VALUES (10, '2026-06-08T01:00:00.000Z', '2026-06-08T03:00:00.000Z', 'Hyjal Summit', 'Hyjal Summit, Amber', 25, 0, 'done')").run();
  f.database.prepare("INSERT INTO addon_raid_settlements (raid_id, state, last_upload_at, settled_at, updated_at) VALUES (10, 'settled', '2026-06-08T03:45:00.000Z', '2026-06-08T03:52:00.000Z', '2026-06-08T03:52:00.000Z')").run();

  f.database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at, last_seen_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run("dev-fern-main", OFFICER, "h1", "FERN-DESKTOP", "2026-04-14T18:00:00.000Z", "2026-06-10T17:00:00.000Z", null);
  f.database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at, last_seen_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run("dev-fern-sync", OFFICER, "h2", "FERN-SYNC-ONLY", "2026-04-20T18:00:00.000Z", "2026-06-10T16:00:00.000Z", null);
  f.database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at, last_seen_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run("dev-fern-laptop", OFFICER, "h3", "FERN-LAPTOP", "2026-05-02T18:00:00.000Z", null, null);
  f.database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at, last_seen_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run("dev-fern-stale", OFFICER, "h4", "FERN-OLD", "2026-04-01T18:00:00.000Z", "2026-06-10T15:00:00.000Z", null);
  f.database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at, last_seen_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run("dev-fern-revoked", OFFICER, "h5", "FERN-REVOKED", "2026-03-01T18:00:00.000Z", "2026-05-01T15:00:00.000Z", "2026-05-15T12:00:00.000Z");
  f.database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at, last_seen_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run("dev-birch-main", OTHER_OFFICER, "h6", "BIRCH-SECRET-PC", "2026-04-10T18:00:00.000Z", "2026-06-10T17:30:00.000Z", null);

  f.database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, raid_id, received_at, ambiguous) VALUES (?, ?, ?, ?, 'roster', ?, '{}', 1, ?, ?, ?)").run("inst-a:1", "dev-fern-main", "inst-a", 1, 1780884000, 10, "2026-06-10T03:14:00.000Z", 0);
  f.database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, raid_id, received_at, ambiguous) VALUES (?, ?, ?, ?, 'roster', ?, '{}', 1, ?, ?, ?)").run("inst-old:1", "dev-fern-stale", "inst-old", 1, 1780365600, 10, "2026-06-02T15:21:00.000Z", 0);
  f.database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, raid_id, received_at, ambiguous) VALUES (?, ?, ?, ?, 'award', ?, '{}', 1, NULL, ?, ?)").run("inst-a:2", "dev-fern-main", "inst-a", 2, 1780884100, "2026-06-10T03:14:00.000Z", 1);
  f.database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, raid_id, received_at, ambiguous) VALUES (?, ?, ?, ?, 'award', ?, '{}', 1, NULL, ?, ?)").run("inst-a:3", "dev-fern-main", "inst-a", 3, 1780884200, "2026-06-10T03:14:00.000Z", 1);
  f.database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, raid_id, received_at, ambiguous) VALUES (?, ?, ?, ?, 'award', ?, '{}', 1, NULL, ?, ?)").run("inst-b:1", "dev-birch-main", "inst-b", 1, 1780884300, "2026-06-10T03:20:00.000Z", 1);
  f.database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, raid_id, received_at, ambiguous) VALUES (?, ?, ?, ?, 'award', ?, '{}', 1, NULL, ?, ?)").run("inst-b:2", "dev-birch-main", "inst-b", 2, 1780884400, "2026-06-10T03:20:00.000Z", 1);
  f.database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, raid_id, received_at, ambiguous) VALUES (?, ?, ?, ?, 'award', ?, '{}', 1, NULL, ?, ?)").run("inst-b:3", "dev-birch-main", "inst-b", 3, 1780884500, "2026-06-10T03:20:00.000Z", 1);

  const populated = await f.web("/officers/addon", { headers: { Cookie: `tt_event_session=${SESSION_OFFICER}` } }, checkNow);
  const html = await populated?.text() ?? "";

  assert.equal(populated?.status, 200);
  const populatedUploads = /<section class="addon-card" id="officer-uploads"[\s\S]*?<\/section>/u.exec(html)?.[0] ?? "";
  const populatedLatestRaid = /<section[^>]*id="latest-raid-status"[\s\S]*?<\/section>/u.exec(html)?.[0] ?? "";

  assert.match(populatedUploads, /Your last upload: Yesterday, 10:14 PM[\s\S]*From FERN-DESKTOP\./u);
  assert.match(populatedLatestRaid, /Latest raid: Hyjal Summit, Amber[\s\S]*Sunday raid settled at 10:52 PM\./u);
  assert.match(html, /<td>FERN-DESKTOP<\/td>[\s\S]*?>Apr 14<\/td>[\s\S]*?>Yesterday, 10:14 PM<\/td>[\s\S]*?>Working<\/span>/u);
  assert.match(html, /<td>FERN-SYNC-ONLY<\/td>[\s\S]*?>Apr 20<\/td>[\s\S]*?>Never<\/td>[\s\S]*?>No uploads yet<\/span>/u, "last_seen_at is not misused as last upload");
  assert.match(html, /<td>FERN-LAPTOP<\/td>[\s\S]*?>May 2<\/td>[\s\S]*?>Never<\/td>[\s\S]*?>Not used yet<\/span>/u);
  assert.match(html, /<td>FERN-OLD<\/td>[\s\S]*?>No upload in 8 days<\/span>/u);
  assert.match(html, /2 loot records do not match a raid\. In Discord, use <code>\/officer addon held<\/code> to choose one\./u, "counts only own held records, never Officer B's");
  assert.match(html, /<code>\/officer addon unlink<\/code>/u);
  assert.doesNotMatch(html, /FERN-REVOKED|BIRCH-SECRET-PC/u, "never exposes revoked PCs or another officer's PC");
  assert.doesNotMatch(html, /<form[^>]*unlink|<button[^>]*unlink|<button[^>]*revoke/iu, "remains strictly read-only");

  f.database.prepare("DELETE FROM addon_raid_settlements WHERE raid_id = 10").run();
  const missingPage = await f.web("/officers/addon", { headers: { Cookie: `tt_event_session=${SESSION_OFFICER}` } }, checkNow);
  const missingHtml = await missingPage?.text() ?? "";

  assert.equal(missingPage?.status, 200);
  const missingLatestRaid = /<section[^>]*id="latest-raid-status"[\s\S]*?<\/section>/u.exec(missingHtml)?.[0] ?? "";

  assert.match(missingLatestRaid, /data-attention="true"[\s\S]*Latest raid: Hyjal Summit, Amber[\s\S]*No raid upload recorded yet for Sunday's raid\./u);
  assert.doesNotMatch(missingHtml, /BIRCH-SECRET-PC/u);

  f.database.prepare("UPDATE members SET rank = 'gm' WHERE id = ?").run(OFFICER);
  const gmEnv = { ...f.env, DISCORD_GM_ROLE_ID: OFFICER_ROLE };

  const gmResponse = await runEffect(gmEnv, handleAddonWebRequest(
    new Request(`${ORIGIN}/officers/addon`, { headers: { Cookie: `tt_event_session=${SESSION_OFFICER}` } }),
    gmEnv,
    withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()),
    checkNow,
  ));

  const gmHtml = await gmResponse?.text() ?? "";

  assert.equal(gmResponse?.status, 200);
  assert.doesNotMatch(gmHtml, /BIRCH-SECRET-PC/u, "even a GM sees only own PCs on Loot officer tools");
  assert.match(gmHtml, /2 loot records do not match a raid/u, "even a GM sees only own held records on Loot officer tools");
});

test("Proposal 9 security: signed-out and non-officer requests to /officers/addon run zero device or upload queries and return zero private data", async t => {
  const f = fixture();

  t.after(() => f.database.close());
  await f.session(MEMBER, SESSION_MEMBER);
  await f.session(OFFICER, SESSION_OFFICER);
  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status) VALUES (11, '2026-11-01T01:00:00.000Z', '2026-11-01T03:00:00.000Z', 'Black Temple', 'Black Temple', 25, 0, 'done')").run();
  f.database.prepare("INSERT INTO addon_raid_settlements (raid_id, state, last_upload_at, settled_at, updated_at) VALUES (11, 'settled', ?, ?, ?)").run(NOW, NOW, NOW);
  f.database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at) VALUES ('dev-priv', ?, 'h-priv', 'OFFICER-PRIVATE-PC', ?)").run(OFFICER, NOW);

  const queries: string[] = [];

  const env = {
    ...f.env,
    DB: {
      prepare(query: string) {
        queries.push(query);

        return f.d1.prepare(query);
      },
      batch: f.d1.batch?.bind(f.d1),
    },
  };

  const ask = (path: string, init: RequestInit = {}) => runEffect(
    env,
    handleAddonWebRequest(new Request(`${ORIGIN}${path}`, init), env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW),
  );

  const signedOut = await ask("/officers/addon");

  assert.equal(signedOut?.status, 302);
  assert.equal(signedOut?.headers.get("Location"), "/events/auth/login?next=%2Fofficers%2Faddon");
  assert.equal(queries.length, 0, "signed-out /officers/addon performs zero D1 queries");

  const member = await ask("/officers/addon", credential(SESSION_MEMBER));
  const memberHtml = await member?.text() ?? "";

  assert.equal(member?.status, 403);
  assert.doesNotMatch(memberHtml, /OFFICER-PRIVATE-PC|Black Temple|0\.4\.0|0\.2\.0|\/downloads\//u, "non-officer receives zero device, raid, version, or download data");
  assert.equal(
    queries.some(query => query.includes("addon_devices") || query.includes("addon_raid_settlements") || query.includes("addon_events")),
    false,
    "non-officer request stops before reading device or upload tables",
  );

  const stale = await ask("/officers/addon", credential("f".repeat(32)));

  assert.equal(stale?.status, 302);
  assert.equal(stale?.headers.get("Location"), "/events/auth/login?next=%2Fofficers%2Faddon");

  const signedOutAddon = await ask("/addon");
  const signedOutAddonHtml = await signedOutAddon?.text() ?? "";

  assert.equal(signedOutAddon?.status, 200);
  assert.doesNotMatch(signedOutAddonHtml, /OFFICER-PRIVATE-PC|Black Temple|0\.4\.0|0\.2\.0|\/downloads\//u);
});

test("Astra review: Officer A never sees Officer B's upload timestamp under Your uploads when only Officer B uploaded", async t => {
  const f = fixture();

  t.after(() => f.database.close());
  await f.session(OFFICER, SESSION_OFFICER);
  await f.session(OTHER_OFFICER, SESSION_OTHER_OFFICER);

  const checkNow = "2026-06-08T17:00:00.000Z";

  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status) VALUES (10, '2026-06-08T01:00:00.000Z', '2026-06-08T03:00:00.000Z', 'Hyjal Summit', 'Hyjal Summit, Amber', 25, 0, 'done')").run();
  f.database.prepare("INSERT INTO addon_raid_settlements (raid_id, state, last_upload_at, settled_at, updated_at) VALUES (10, 'collecting', '2026-06-08T16:42:00.000Z', NULL, '2026-06-08T16:42:00.000Z')").run();
  f.database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at, last_seen_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run("dev-fern-main", OFFICER, "h1", "FERN-DESKTOP", "2026-04-14T18:00:00.000Z", null, null);
  f.database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at, last_seen_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run("dev-birch-main", OTHER_OFFICER, "h2", "BIRCH-PC", "2026-04-10T18:00:00.000Z", "2026-06-08T16:42:00.000Z", null);
  f.database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, raid_id, received_at, ambiguous) VALUES (?, ?, ?, ?, 'roster', ?, '{}', 1, ?, ?, ?)").run("inst-b:1", "dev-birch-main", "inst-b", 1, 1780884000, 10, "2026-06-08T16:42:00.000Z", 0);

  const response = await f.web("/officers/addon", { headers: { Cookie: `tt_event_session=${SESSION_OFFICER}` } }, checkNow);
  const html = await response?.text() ?? "";

  assert.equal(response?.status, 200);
  const uploadsSection = /<section class="addon-card" id="officer-uploads"[\s\S]*?<\/section>/u.exec(html)?.[0] ?? "";

  assert.ok(uploadsSection.length > 0, "Your uploads section renders");
  assert.doesNotMatch(html, /11:42/u, "Officer B's upload timestamp is never shown to Officer A");
  assert.doesNotMatch(uploadsSection, /Last upload at|raid is uploaded/u, "Your uploads never attributes another officer's upload to Officer A");
  assert.match(uploadsSection, /No uploads from your PCs yet/u, "Your uploads states Officer A's PCs have not uploaded yet");
  assert.match(uploadsSection, /<td>FERN-DESKTOP<\/td>[\s\S]*?>Never<\/td>[\s\S]*?>Not used yet<\/span>/u);
  assert.doesNotMatch(html, /BIRCH-PC/u);

  const latestRaidSection = /<section[^>]*id="latest-raid-status"[\s\S]*?<\/section>/u.exec(html)?.[0] ?? "";

  assert.ok(latestRaidSection.length > 0, "latest guild raid status renders outside Your uploads");
  assert.match(latestRaidSection, /Latest raid: Hyjal Summit, Amber/u);
  assert.match(latestRaidSection, /collecting records/iu);
});

test("Astra review: /addon mobile and desktop pages emit zero inline script tags and enforce script-src self", async t => {
  const f = fixture({ macInstaller: true });

  t.after(() => f.database.close());
  await f.session(MEMBER, SESSION_MEMBER);
  await f.session(OFFICER, SESSION_OFFICER);

  const phoneUa = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148";
  const desktopUa = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0 Safari/537.36";

  const checkNoInlineScripts = (label: string, html: string, requireScripts: boolean) => {
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/giu)];

    if (requireScripts) assert.ok(scripts.length > 0, `${label} loads static script tags`);

    for (const [, attrs = "", body = ""] of scripts) {
      const src = /\bsrc="([^"]+)"/u.exec(attrs)?.[1] ?? "";

      assert.match(src, /^\/[^/]/u, `${label} script uses a same-origin path: ${attrs}`);
      assert.equal(body.trim(), "", `${label} script body must be empty`);
    }
  };

  const mobile = await f.web("/addon", { headers: { Cookie: `tt_event_session=${SESSION_MEMBER}`, "User-Agent": phoneUa } });
  const mobileHtml = await mobile?.text() ?? "";

  assert.equal(mobile?.status, 200);
  checkNoInlineScripts("mobile /addon", mobileHtml, true);
  assert.match(mobile?.headers.get("Content-Security-Policy") ?? "", /script-src 'self';/u, "signed-in /addon drops unsafe-inline from script-src");
  assert.match(mobileHtml, /<script defer src="\/scripts\/addon-copy\.js"><\/script>/u);
  assert.match(mobileHtml, /<script defer src="\/scripts\/addon-features\.js"><\/script>/u);

  const desktop = await f.web("/addon", { headers: { Cookie: `tt_event_session=${SESSION_MEMBER}`, "User-Agent": desktopUa } });
  const desktopHtml = await desktop?.text() ?? "";

  assert.equal(desktop?.status, 200);
  checkNoInlineScripts("desktop /addon", desktopHtml, true);
  assert.doesNotMatch(desktopHtml, /addon-copy\.js/u, "desktop /addon omits mobile-only copy script");

  const door = await f.web("/addon");
  const doorHtml = await door?.text() ?? "";

  assert.equal(door?.status, 200);
  assert.match(door?.headers.get("Content-Security-Policy") ?? "", /script-src 'self';/u, "signed-out GET /addon drops unsafe-inline from script-src");
  checkNoInlineScripts("signed-out /addon door", doorHtml, true);

  const doorHead = await f.web("/addon", { method: "HEAD" });

  assert.equal(doorHead?.status, 200);
  assert.match(doorHead?.headers.get("Content-Security-Policy") ?? "", /script-src 'self';/u, "signed-out HEAD /addon drops unsafe-inline from script-src");

  const handbook = await f.web("/officers/handbook", { headers: { Cookie: `tt_event_session=${SESSION_OFFICER}` } });
  const handbookHtml = await handbook?.text() ?? "";

  assert.equal(handbook?.status, 200);
  assert.match(handbook?.headers.get("Content-Security-Policy") ?? "", /script-src 'self';/u);
  checkNoInlineScripts("/officers/handbook", handbookHtml, true);

  assert.ok(existsSync(new URL("../../site/public/scripts/addon-copy.js", import.meta.url)), "addon-copy.js static asset exists");
  assert.ok(existsSync(new URL("../../site/src/pages/scripts/addon-features.js.ts", import.meta.url)), "addon-features.js static route exists");

  const officerDesktop = await f.web("/officers/addon", { headers: { Cookie: `tt_event_session=${SESSION_OFFICER}`, "User-Agent": desktopUa } });
  const officerHtml = await officerDesktop?.text() ?? "";

  assert.match(desktopHtml, /\.m \.body \.addon-card p,[^}]*margin:0/u, "member addon card resets p margin above .m .body p + p specificity");
  assert.match(officerHtml, /\.m \.body \.addon-card p,[^}]*margin:0/u, "officer addon card resets p margin above .m .body p + p specificity");
  assert.match(mobileHtml, /\.addon-card \.addon-actions\{margin-top:0\}/u, "mobile addon card action row keeps uniform 16px card gap");

  for (const [label, html] of [["member /addon", desktopHtml], ["/officers/addon", officerHtml], ["/officers/handbook", handbookHtml]] as const) {
    assert.match(html, /<main class="page page-wide page-portal"/u, `${label} uses shared page-portal heading class`);
  }

  assert.doesNotMatch(doorHtml, /page-portal/u, "signed-out /addon public door keeps public hero heading scale");
  assert.match(desktopHtml, /@media\(max-width:560px\)\{\.addon-tabs:not\(\[hidden\]\)\{[^}]*display:grid;grid-template-columns:1fr 1fr/u, "/addon wraps feature tabs into a two-column grid on phones");
});

test("member /addon and /api/addon/raider-latest auth uses one D1 query and one Discord member lookup while enforcing live revocation", async t => {
  const f = fixture();

  t.after(() => f.database.close());
  await f.session(MEMBER, SESSION_MEMBER);

  const discordPaths: string[] = [];
  const d1Queries: string[] = [];
  const counted = countD1(f.d1);
  let memberStatus = 200;
  let memberPending = false;

  const trackedDb = {
    ...counted,
    prepare(sql: string) {
      d1Queries.push(sql);

      return counted.prepare(sql);
    },
  };

  const trackedTransport: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    discordPaths.push(path);

    if (path.endsWith(`/members/${MEMBER}`)) {
      if (memberStatus !== 200) return new Response("unavailable", { status: memberStatus });

      return Response.json({ user: { id: MEMBER, username: "Plain Member" }, pending: memberPending, roles: [] });
    }

    return f.transport(input, init);
  };

  const env = { ...f.env, DB: trackedDb };

  const ask = (path: string, cookie = SESSION_MEMBER, now = NOW) => runEffect(
    env,
    handleAddonWebRequest(
      new Request(`${ORIGIN}${path}`, { headers: { Cookie: `tt_event_session=${cookie}` } }),
      env,
      withDiscordGlobalLimit(trackedTransport, createDiscordGlobalLimit()),
      now,
    ),
  );

  const pageMeasure = await counted.measure(() => ask("/addon"));
  assert.equal(pageMeasure.value?.status, 200);
  assert.deepEqual(pageMeasure.counts, { statements: 1, batches: 0 }, "signed-in member /addon executes one combined D1 session+member query");
  assert.deepEqual(discordPaths, [`/api/v10/guilds/${GUILD}/members/${MEMBER}`], "member /addon skips GET /guilds/{id} owner lookup");
  assert.equal(d1Queries.some(query => query.includes("addon_devices") || query.includes("addon_raid_settlements")), false, "member /addon runs zero officer queries");

  discordPaths.length = 0;
  const latestMeasure = await counted.measure(() => ask("/api/addon/raider-latest"));
  assert.equal(latestMeasure.value?.status, 200);
  assert.deepEqual(latestMeasure.counts, { statements: 1, batches: 0 });
  assert.deepEqual(discordPaths, [`/api/v10/guilds/${GUILD}/members/${MEMBER}`]);

  discordPaths.length = 0;
  memberPending = true;
  assert.equal((await ask("/addon"))?.status, 403, "pending Discord screening is refused");
  assert.deepEqual(discordPaths, [`/api/v10/guilds/${GUILD}/members/${MEMBER}`]);

  discordPaths.length = 0;
  memberPending = false;
  memberStatus = 503;
  assert.equal((await ask("/addon"))?.status, 503, "unavailable Discord membership check refuses access");
  assert.deepEqual(discordPaths, [`/api/v10/guilds/${GUILD}/members/${MEMBER}`]);

  discordPaths.length = 0;
  memberStatus = 200;
  f.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, MEMBER);
  const departedMeasure = await counted.measure(() => ask("/addon"));
  assert.equal(departedMeasure.value?.status, 403, "departed member loses access immediately");
  assert.deepEqual(departedMeasure.counts, { statements: 1, batches: 0 });
  assert.deepEqual(discordPaths, [`/api/v10/guilds/${GUILD}/members/${MEMBER}`]);

  discordPaths.length = 0;
  const expiredMeasure = await counted.measure(() => ask("/api/addon/raider-latest", SESSION_MEMBER, "2026-11-04T00:00:00.000Z"));
  assert.equal(expiredMeasure.value?.status, 401, "expired session returns 401");
  assert.deepEqual(expiredMeasure.counts, { statements: 1, batches: 0 });
  assert.deepEqual(discordPaths, [], "expired session makes zero Discord calls");
});

test("officer /officers/addon auth runs Discord lookups concurrently, overlaps manifest and upload reads, and enforces officer rank and role loss", async t => {
  const f = fixture();

  t.after(() => f.database.close());
  await f.session(OFFICER, SESSION_OFFICER);
  await f.session(MEMBER, SESSION_MEMBER);

  let discordInFlight = 0;
  let peakDiscord = 0;
  let discordArrived = 0;
  let releaseDiscord: (() => void) | undefined;
  let discordBarrier = new Promise<void>(resolve => { releaseDiscord = resolve; });

  let postAuthInFlight = 0;
  let peakPostAuth = 0;
  let postAuthArrived = 0;
  let releasePostAuth: (() => void) | undefined;
  let postAuthBarrier = new Promise<void>(resolve => { releasePostAuth = resolve; });

  let memberStatus = 200;
  let memberPending = false;
  let officerHasRole = true;
  let guildStatus = 200;
  let guildOwner = "999999999999999999";

  const resetBarriers = () => {
    discordInFlight = 0;
    peakDiscord = 0;
    discordArrived = 0;
    discordBarrier = new Promise<void>(resolve => { releaseDiscord = resolve; });
    postAuthInFlight = 0;
    peakPostAuth = 0;
    postAuthArrived = 0;
    postAuthBarrier = new Promise<void>(resolve => { releasePostAuth = resolve; });
  };

  const counted = countD1(f.d1);
  const queries: string[] = [];

  const trackedDb = {
    prepare(sql: string) {
      queries.push(sql);

      return counted.prepare(sql);
    },
    async batch(statements: readonly Parameters<NonNullable<typeof f.d1.batch>>[0][number][]) {
      postAuthInFlight += 1;
      peakPostAuth = Math.max(peakPostAuth, postAuthInFlight);
      postAuthArrived += 1;

      if (postAuthArrived === 2) releasePostAuth?.();
      await Promise.race([postAuthBarrier, new Promise(resolve => setTimeout(resolve, 100))]);

      try {
        if (counted.batch === undefined) throw new Error("missing batch");

        return await counted.batch(statements);
      } finally {
        postAuthInFlight -= 1;
      }
    },
  };

  const baseAssets = f.env.ASSETS;

  const freshAssets = {
    async fetch(request: Request) {
      if (new URL(request.url).pathname === "/downloads/manifest.json") {
        postAuthInFlight += 1;
        peakPostAuth = Math.max(peakPostAuth, postAuthInFlight);
        postAuthArrived += 1;

        if (postAuthArrived === 2) releasePostAuth?.();
        await Promise.race([postAuthBarrier, new Promise(resolve => setTimeout(resolve, 100))]);

        try {
          return await baseAssets.fetch(request);
        } finally {
          postAuthInFlight -= 1;
        }
      }

      return baseAssets.fetch(request);
    },
  };

  const trackedTransport: typeof fetch = async (input) => {
    const path = new URL(String(input)).pathname;
    const isAuthLookup = path.includes("/members/") || path.endsWith(`/guilds/${GUILD}`);

    if (isAuthLookup) {
      discordInFlight += 1;
      peakDiscord = Math.max(peakDiscord, discordInFlight);
      discordArrived += 1;

      if (discordArrived === 2) releaseDiscord?.();
      await Promise.race([discordBarrier, new Promise(resolve => setTimeout(resolve, 100))]);
    }

    try {
      if (path.includes("/members/")) {
        if (memberStatus !== 200) return new Response("no", { status: memberStatus });
        const id = path.split("/").at(-1) ?? "";

        return Response.json({ user: { id, username: "Synthetic" }, pending: memberPending, roles: id === OFFICER && officerHasRole ? [OFFICER_ROLE] : [] });
      }

      if (path.endsWith(`/guilds/${GUILD}`)) {
        if (guildStatus !== 200) return new Response("no", { status: guildStatus });

        return Response.json({ owner_id: guildOwner });
      }

      throw new Error(`Unexpected path ${path}`);
    } finally {
      if (isAuthLookup) discordInFlight -= 1;
    }
  };

  const env = { ...f.env, DB: trackedDb, ASSETS: freshAssets };

  const ask = (path: string, cookie: string) => runEffect(
    env,
    handleAddonWebRequest(
      new Request(`${ORIGIN}${path}`, { headers: { Cookie: `tt_event_session=${cookie}` } }),
      env,
      withDiscordGlobalLimit(trackedTransport, createDiscordGlobalLimit()),
      NOW,
    ),
  );

  const officerMeasure = await counted.measure(() => ask("/officers/addon", SESSION_OFFICER));
  assert.equal(officerMeasure.value?.status, 200);
  assert.equal(peakDiscord, 2, "officer Discord member and guild lookups run concurrently");
  assert.equal(peakPostAuth, 2, "manifest read and officer upload status batch overlap concurrently");
  assert.equal(officerMeasure.counts.batches, 1, "upload status runs in one D1 batch");
  assert.equal(officerMeasure.counts.statements, 5, "1 combined session+member query + 4 statements inside the single upload-status batch");
  assert.equal(
    queries.some(query => query.includes("SELECT rank FROM members") || query.includes("SELECT rank, left_at, display_name FROM members")),
    false,
    "no separate readActiveMemberRank or maySyncMember query",
  );

  resetBarriers();
  queries.length = 0;
  guildOwner = MEMBER;
  const ownerMember = await ask("/officers/addon", SESSION_MEMBER);
  assert.equal(ownerMember?.status, 403, "Discord guild owner with non-officer rank stays denied on /officers/addon");
  assert.equal((await ask("/api/addon/latest", SESSION_MEMBER))?.status, 403, "Discord guild owner with non-officer rank stays denied on /api/addon/latest");
  assert.equal(queries.some(query => query.includes("addon_devices") || query.includes("addon_raid_settlements")), false, "denied guild owner triggers zero device or upload queries");

  resetBarriers();
  queries.length = 0;
  officerHasRole = false;
  guildOwner = "999999999999999999";
  assert.equal((await ask("/officers/addon", SESSION_OFFICER))?.status, 403, "loss of officer role denies access immediately");
  assert.equal(queries.some(query => query.includes("addon_devices") || query.includes("addon_raid_settlements")), false);

  resetBarriers();
  guildOwner = OFFICER;
  f.database.prepare("UPDATE members SET rank = 'gm' WHERE id = ?").run(OFFICER);
  assert.equal((await ask("/officers/addon", SESSION_OFFICER))?.status, 200, "active GM who is guild owner keeps access");

  resetBarriers();
  memberStatus = 404;
  guildStatus = 503;
  assert.equal((await ask("/officers/addon", SESSION_OFFICER))?.status, 403, "member 404 takes 403 precedence over concurrent guild 503");

  resetBarriers();
  memberStatus = 200;
  memberPending = true;
  guildStatus = 503;
  assert.equal((await ask("/officers/addon", SESSION_OFFICER))?.status, 403, "pending member takes 403 precedence over concurrent guild 503");

  resetBarriers();
  memberPending = false;
  guildStatus = 503;
  assert.equal((await ask("/officers/addon", SESSION_OFFICER))?.status, 503, "guild lookup 503 denies access when member lookup succeeds");
});
