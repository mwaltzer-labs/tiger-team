import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { eventInitialData } from "../../site/src/lib/events.ts";
import { decodeReportBootstrap } from "../../site/src/lib/data-report.ts";
import { eventPerformanceRuntime, type EventPerformanceSettings } from "./events-performance-runtime.ts";

const cookie = `tt_event_session=${"b".repeat(32)}`;

const marker = '<script type="application/json" data-events-bootstrap></script>';

async function pageFixture(settings: EventPerformanceSettings, html = `<!doctype html><h1>Guild runs</h1>${marker}`) {
  const directory = await mkdtemp(join(tmpdir(), "tiger-initial-events-"));
  await writeFile(join(directory, "events.html"), html);
  const fixture = await eventPerformanceRuntime({ ...settings, assetsDirectory: directory });

  return { ...fixture, async dispose() { await fixture.runtime.dispose(); await rm(directory, { recursive: true }); } };
}

function embedded(html: string) {
  const text = /<script type="application\/json" data-events-bootstrap>(.*?)<\/script>/su.exec(html)?.[1];

  assert.ok(text);

  return eventInitialData(text);
}

test("protected HTML reuses current access, escapes closing scripts and removes conditional validators", async () => {
  const title = '</script>\u2028\u2029<img src=x onerror="throw 1">';
  const fixture = await pageFixture({ rows: 6, privateEvery: 3, staleChannel: "0000000000000001", title });

  try {
    for (const path of ["/events", "/events.html", "/events/index.html", "/%65vents"]) {
      fixture.resetMetrics();

      const response = await fixture.runtime.dispatchFetch(`https://events.example${path}`, {
        headers: { Cookie: cookie, "If-None-Match": "*", "If-Modified-Since": "Wed, 31 Dec 2099 23:59:59 GMT", Range: "bytes=0-10" },
      });

      const html = await response.text();
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("Cache-Control"), "private, no-store");
      assert.equal(response.headers.get("Vary"), "Cookie");
      assert.equal(response.headers.get("ETag"), null);
      assert.equal(response.headers.get("Last-Modified"), null);
      assert.equal(response.headers.get("Content-Length"), null);
      assert.equal(html.includes(title), false);
      const data = embedded(html);
      assert.equal(data?.events.length, 3);
      assert.ok(data?.events.every(event => event.attendees.length === 7));
      assert.ok(data?.events.every(event => event.title === title && event.channelId === "300000000000000001"));
      assert.equal(data?.session.canManage, false);
      assert.ok(data?.session.csrfToken);
      assert.equal(fixture.metrics().discordGets, 4);
    }

    fixture.resetMetrics();
    const head = await fixture.runtime.dispatchFetch("https://events.example/events", { method: "HEAD", headers: { Cookie: cookie } });
    assert.equal(head.headers.get("Content-Length"), null);
    assert.equal(await head.text(), "");
    assert.equal(fixture.metrics().discordGets, 2);
    fixture.hideChannel();
    const hidden = await fixture.runtime.dispatchFetch("https://events.example/events", { headers: { Cookie: cookie } });
    assert.equal(embedded(await hidden.text())?.events.length, 0);
    fixture.revokeMembership();
    const removed = await fixture.runtime.dispatchFetch("https://events.example/events", { headers: { Cookie: cookie } });
    assert.equal(removed.status, 403);
    assert.equal((await removed.text()).includes("Fixture run"), false);
  } finally { await fixture.dispose(); }
});

test("old HTML, HEAD and visitor requests do not load private initial data", async () => {
  const fixture = await pageFixture({ rows: 1 }, "<!doctype html><h1>Old app</h1>");

  try {
    const old = await fixture.runtime.dispatchFetch("https://events.example/events", { headers: { Cookie: cookie } });
    assert.equal(old.status, 200);
    assert.equal(await old.text(), "<!doctype html><h1>Old app</h1>");
    assert.equal(fixture.metrics().discordGets, 2);
    fixture.resetMetrics();
    const head = await fixture.runtime.dispatchFetch("https://events.example/events", { method: "HEAD", headers: { Cookie: cookie } });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
    assert.equal(fixture.metrics().discordGets, 2);
    fixture.resetMetrics();
    const visitor = await fixture.runtime.dispatchFetch("https://events.example/events", { redirect: "manual" });
    assert.equal(visitor.status, 200);
    assert.equal(visitor.headers.get("Cache-Control"), "private, no-store");
    const visitorHtml = await visitor.text();
    assert.match(visitorHtml, /href="\/events\/auth\/login"/u);
    assert.match(visitorHtml, /href="\/apply"/u);
    assert.doesNotMatch(visitorHtml, /Old app|data-events-bootstrap/u);
    assert.equal(fixture.metrics().discordGets, 0);
  } finally { await fixture.dispose(); }
});

test("initial run failures return one safe error while optional calendar failures preserve the schedule", async () => {
  for (const failedRead of [false, true]) {
    const fixture = await pageFixture({ rows: 2, google: "unavailable" });

    try {
      const headers = new Headers({ Cookie: cookie });

      if (failedRead) headers.set("X-Benchmark-Read-Failure", "0000000000000001");
      const response = await fixture.runtime.dispatchFetch("https://events.example/events", { headers: [...headers.entries()] });

      const html = await response.text();
      assert.equal(response.status, 200);

      if (failedRead) {
        assert.match(html, /"status":503/u);
        assert.equal(html.includes("Fixture run"), false);
        assert.throws(() => embedded(html), /Events could not be loaded/u);
      } else {
        assert.equal(embedded(html)?.google, null);
        assert.equal(embedded(html)?.events.length, 2);
      }

      fixture.membershipUnavailable();
      const unavailable = await fixture.runtime.dispatchFetch("https://events.example/events", { headers: { Cookie: cookie } });
      assert.equal(unavailable.status, 503);
      assert.equal((await unavailable.text()).includes("Fixture run"), false);
    } finally { await fixture.dispose(); }
  }
});

test("native direct HTTP exposes the static shell before delayed private data and counts completed work", async () => {
  const fixture = await pageFixture({ rows: 1, directHttp: true });

  try {
    const direct = await fixture.runtime.unsafeGetDirectURL("events-performance");
    const response = await fetch(new URL("/events", direct), { headers: { Cookie: cookie, "X-Benchmark-Object-Delay": "500" } });
    assert.ok(response.body);
    assert.equal(response.headers.get("X-Benchmark-Reads"), "0");
    const reader = response.body.getReader();
    let html = "";
    const decoder = new TextDecoder();

    while (!html.includes("Guild runs")) {
      const part = await reader.read();
      assert.equal(part.done, false);
      html += decoder.decode(part.value, { stream: true });
    }

    assert.equal(html.includes('"status":200'), false);

    while (true) {
      const part = await reader.read();

      if (part.done) break;
      html += decoder.decode(part.value, { stream: true });
    }

    assert.equal(embedded(html)?.events.length, 1);
    const stats = await fetch(new URL(`/__request_metrics?id=${response.headers.get("X-Benchmark-Request")}`, direct));
    assert.deepEqual(await stats.json(), { reads: 1, peak: 1 });
    assert.equal(fixture.metrics().discordGets, 4);
  } finally { await fixture.dispose(); }
});


test("encoded asset headers keep a valid body after initial data changes its length", async () => {
  const fixture = await pageFixture({ rows: 1, directHttp: true });

  try {
    const direct = await fixture.runtime.unsafeGetDirectURL("events-performance");

    const response = await fetch(new URL("/events", direct), { headers: {
      Cookie: cookie, "Accept-Encoding": "gzip", "X-Benchmark-Asset-Encoding": "gzip",
    } });

    assert.equal(response.headers.get("Content-Encoding"), "gzip");
    assert.equal(response.headers.get("Content-Length"), null);
    assert.equal(embedded(await response.text())?.events.length, 1);
  } finally { await fixture.dispose(); }
});

test("new page requests observe officer loss and logout before private initial data", async () => {
  const fixture = await pageFixture({ rows: 4, draftsEvery: 2, officer: true });

  try {
    const officer = await fixture.runtime.dispatchFetch("https://events.example/events", { headers: { Cookie: cookie } });
    assert.equal(embedded(await officer.text())?.events.length, 2);
    fixture.loseOfficerRole();
    const member = await fixture.runtime.dispatchFetch("https://events.example/events", { headers: { Cookie: cookie } });
    const data = embedded(await member.text());
    assert.equal(data?.session.canManage, false);
    assert.equal(data?.events.length, 2);
    assert.ok(data);

    const logout = await fixture.runtime.dispatchFetch("https://events.example/events/auth/logout", { method: "POST", redirect: "manual", headers: {
      Cookie: cookie, Origin: "https://events.example", "X-CSRF-Token": data.session.csrfToken,
    } });

    assert.equal(logout.status, 303);
    fixture.resetMetrics();
    const loggedOut = await fixture.runtime.dispatchFetch("https://events.example/events", { redirect: "manual", headers: { Cookie: cookie } });
    assert.equal(loggedOut.status, 200);
    assert.equal(loggedOut.headers.get("Cache-Control"), "private, no-store");
    const loggedOutHtml = await loggedOut.text();
    assert.doesNotMatch(loggedOutHtml, /data-events-bootstrap|data-events-app/u);
    assert.match(loggedOutHtml, /href="\/events\/auth\/login"/u);
    assert.equal(fixture.metrics().discordGets, 0);
  } finally { await fixture.dispose(); }
});

test("report HTML embeds authorized report JSON with escaping, enforces ownership and active membership, and keeps API fallback intact", async t => {
  const reportMarker = '<script type="application/json" data-report-bootstrap></script>';
  const directory = await mkdtemp(join(tmpdir(), "tiger-initial-report-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "report.html"), `<!doctype html><main id="report-main"></main>${reportMarker}`);
  const fixture = await eventPerformanceRuntime({ rows: 0, assetsDirectory: directory });
  t.after(() => fixture.runtime.dispose());

  const extractReportBootstrap = (html: string, id: string) => {
    const match = /<script type="application\/json" data-report-bootstrap>(.*?)<\/script>/su.exec(html);
    assert.ok(match !== null, "report bootstrap script marker stays present");

    return { raw: match[1] ?? "", decoded: decodeReportBootstrap(match[1] ?? "", id) };
  };

  await fixture.database.exec(
    "CREATE TABLE bot_requests (message_id TEXT PRIMARY KEY, requester_id TEXT NOT NULL, requester_tag TEXT NOT NULL, channel_id TEXT NOT NULL, request_text TEXT NOT NULL, created_at TEXT NOT NULL, request_day TEXT NOT NULL, reason TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'done', answer_card TEXT, reply_id TEXT)",
  );

  const dangerousTitle = '</script>\u2028\u2029<img src=x onerror="1"> & prices';
  const priceReportId = "900000000000000045";
  const raidLogReportId = "900000000000000046";
  const undeliveredId = "900000000000000047";

  const priceReport = {
    source: "ah_price",
    kind: "DataTable",
    title: dangerousTitle,
    subtitle: "Live & checked",
    stats: [],
    columns: [{ label: "Item", format: "text" }, { label: "Lowest", format: "copper" }],
    rows: [{ cells: ["Lotus <fresh>", 12300] }],
  };

  const raidLogReport = {
    source: "raid_log_summary",
    kind: "DataTable",
    title: "Secret raid log summary",
    subtitle: "",
    stats: [],
    columns: [{ label: "Boss", format: "text" }, { label: "Pulls", format: "number" }],
    rows: [{ cells: ["Moroes", 3] }],
  };

  const insert = fixture.database.prepare(
    "INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, reason, answer_card, reply_id) VALUES (?, ?, 'member', '300000000000000001', 'report', '2026-11-02T18:00:00.000Z', '2026-11-02', 'answer', ?, ?)",
  );

  await insert.bind(priceReportId, "400000000000000001", JSON.stringify(priceReport), "800000000000000011").run();
  await insert.bind(raidLogReportId, "400000000000000001", JSON.stringify(raidLogReport), "800000000000000012").run();
  await insert.bind(undeliveredId, "400000000000000001", JSON.stringify(priceReport), null).run();

  fixture.resetMetrics();

  const response = await fixture.runtime.dispatchFetch(`https://events.example/events/report?id=${priceReportId}`, {
    headers: { Cookie: cookie, "If-None-Match": "*", "If-Modified-Since": "Wed, 31 Dec 2099 23:59:59 GMT", Range: "bytes=0-10" },
  });

  const html = await response.text();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
  assert.equal(response.headers.get("Vary"), "Cookie");
  assert.equal(response.headers.get("X-Robots-Tag"), "noindex, nofollow");
  assert.equal(response.headers.get("ETag"), null);
  assert.equal(response.headers.get("Last-Modified"), null);
  assert.equal(response.headers.get("Content-Length"), null);
  assert.equal(fixture.metrics().discordGets, 2);

  const parsed = extractReportBootstrap(html, priceReportId);
  assert.equal(parsed.raw.includes("<"), false);
  assert.equal(parsed.raw.includes(">"), false);
  assert.equal(parsed.raw.includes("&"), false);
  assert.equal(parsed.raw.includes("\u2028"), false);
  assert.equal(parsed.raw.includes("\u2029"), false);
  assert.deepEqual(parsed.decoded, { kind: "report", report: priceReport });

  fixture.resetMetrics();

  const head = await fixture.runtime.dispatchFetch(`https://events.example/events/report?id=${priceReportId}`, {
    method: "HEAD",
    headers: { Cookie: cookie },
  });

  assert.equal(head.status, 200);
  assert.equal(head.headers.get("Content-Length"), null);
  assert.equal(await head.text(), "");
  assert.equal(fixture.metrics().discordGets, 2);

  const apiFallback = await fixture.runtime.dispatchFetch(`https://events.example/events/api/reports/${priceReportId}`, {
    headers: { Cookie: cookie },
  });

  assert.equal(apiFallback.status, 200);
  assert.equal(apiFallback.headers.get("Cache-Control"), "private, no-store");
  assert.equal(apiFallback.headers.get("Vary"), "Cookie");
  assert.deepEqual(await apiFallback.json(), priceReport);

  const undelivered = await fixture.runtime.dispatchFetch(`https://events.example/events/report?id=${undeliveredId}`, {
    headers: { Cookie: cookie },
  });

  const undeliveredHtml = await undelivered.text();
  assert.equal(undelivered.status, 200);
  assert.equal(undeliveredHtml.includes("Lotus"), false);
  assert.deepEqual(extractReportBootstrap(undeliveredHtml, undeliveredId).decoded, { kind: "not_found" });

  const raidActive = await fixture.runtime.dispatchFetch(`https://events.example/events/report?id=${raidLogReportId}`, {
    headers: { Cookie: cookie },
  });

  assert.deepEqual(extractReportBootstrap(await raidActive.text(), raidLogReportId).decoded, { kind: "report", report: raidLogReport });

  await fixture.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").bind("2026-11-02T17:00:00.000Z", "400000000000000001").run();

  const departedRaidLog = await fixture.runtime.dispatchFetch(`https://events.example/events/report?id=${raidLogReportId}`, {
    headers: { Cookie: cookie },
  });

  const departedHtml = await departedRaidLog.text();
  assert.equal(departedRaidLog.status, 200);
  assert.equal(departedHtml.includes("Secret raid log summary"), false);
  assert.deepEqual(extractReportBootstrap(departedHtml, raidLogReportId).decoded, { kind: "not_found" });

  await fixture.database.prepare("UPDATE members SET left_at = NULL WHERE id = ?").bind("400000000000000001").run();
  await fixture.switchMember("400000000000000099");

  const nonOwner = await fixture.runtime.dispatchFetch(`https://events.example/events/report?id=${priceReportId}`, {
    headers: { Cookie: cookie },
  });

  const nonOwnerHtml = await nonOwner.text();
  assert.equal(nonOwner.status, 200);
  assert.equal(nonOwnerHtml.includes("Lotus"), false);
  assert.deepEqual(extractReportBootstrap(nonOwnerHtml, priceReportId).decoded, { kind: "not_found" });

  fixture.resetMetrics();
  const unauth = await fixture.runtime.dispatchFetch(`https://events.example/events/report?id=${priceReportId}`, { redirect: "manual" });
  assert.equal(unauth.status, 302);
  assert.equal(unauth.headers.get("Location"), `/events/auth/login?next=${encodeURIComponent(`/events/report?id=${priceReportId}`)}`);
  assert.equal(fixture.metrics().discordGets, 0);

  await fixture.database.exec("DROP TABLE bot_requests");

  const dbFailed = await fixture.runtime.dispatchFetch(`https://events.example/events/report?id=${priceReportId}`, {
    headers: { Cookie: cookie },
  });

  const dbFailedHtml = await dbFailed.text();
  assert.equal(dbFailed.status, 200);
  assert.deepEqual(extractReportBootstrap(dbFailedHtml, priceReportId).decoded, { kind: "unavailable" });

  fixture.revokeMembership();

  const revoked = await fixture.runtime.dispatchFetch(`https://events.example/events/report?id=${priceReportId}`, {
    headers: { Cookie: cookie },
  });

  assert.equal(revoked.status, 403);
  assert.equal((await revoked.text()).includes("data-report-bootstrap"), false);
});
