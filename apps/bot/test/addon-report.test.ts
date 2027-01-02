import { deferred } from "./away-fixture.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import * as Schema from "effect/Schema";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { pruneBotHistory } from "../src/bot-history.ts";
import { AUTHOR_LIMIT, MAX_REPORT_LENGTH, REPORT_LEASE_MS, TOTAL_LIMIT, dispatchAddonReport, reportText, type AddonReportMessage } from "../src/addon-report.ts";
import { run } from "./run-effect.ts";

const NOW = "2026-12-12T12:00:00.000Z";

const GUILD = "200000000000000001";

const CHANNEL = "300000000000000009";

const MEMBER = "400000000000000001";

const FIXER_URL = "https://fixer.example.invalid/synthetic-token";

const forwarded = Schema.Struct({ delivery_key: Schema.String, source: Schema.String, name: Schema.String, text: Schema.String, alert_type: Schema.String });

function fixture(t: TestContext, answer: () => Response | Promise<Response> = () => new Response(null, { status: 204 })) {
  const { database, d1 } = openMigratedDatabase();
  database.prepare("INSERT INTO members(id, display_name, joined_at) VALUES (?, 'Member', ?)").run(MEMBER, NOW);
  database.prepare("INSERT INTO members(id, display_name, joined_at, left_at) VALUES ('400000000000000002', 'Gone', ?, ?)").run(NOW, NOW);
  const sent: (typeof forwarded.Type)[] = [];
  const waiters = new Set<() => void>();

  t.mock.method(globalThis, "fetch", async (_url: RequestInfo | URL, init?: RequestInit) => {
    sent.push(Schema.decodeUnknownSync(forwarded)(JSON.parse(String(init?.body))));

    for (const wake of waiters) wake();

    return answer();
  });

  const waitForSent = (count: number): Promise<void> => {
    if (sent.length >= count) return Promise.resolve();
    const ready = deferred<void>();

    const check = () => {
      if (sent.length < count) return;
      waiters.delete(check);
      ready.resolve();
    };

    waiters.add(check);

    return ready.promise;
  };

  const env = { DB: d1, DISCORD_GUILD_ID: GUILD, DISCORD_ADDON_REPORT_CHANNEL_ID: CHANNEL, INCIDENT_FIXER_WEBHOOK_URL: FIXER_URL };

  return { database, env, sent, d1, waitForSent };
}

function post(id: string, overrides: Partial<AddonReportMessage> = {}): AddonReportMessage {
  return { id, guild_id: GUILD, channel_id: CHANNEL, content: "The loot window is empty after a reload.", author: { id: MEMBER }, ...overrides };
}

test("a member post becomes one fixer alert with the fixed contract and nothing of the author", async t => {
  const f = fixture(t);
  t.after(() => f.database.close());
  const id = "500000000000000001";

  assert.equal(await run(f.env, dispatchAddonReport(post(id, { has_attachments: true }), f.env, NOW)), "done");
  assert.equal(f.sent.length, 1);
  const [alert] = f.sent;
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id))), byte => byte.toString(16).padStart(2, "0")).join("");

  assert.equal(alert?.source, "tiger-team-addon-report");
  assert.equal(alert?.alert_type, "addon_bug_report");
  assert.equal(alert?.delivery_key, alert?.name);
  assert.equal(alert?.name, `AddonReport-${hash.slice(0, 24)}`);
  assert.equal(alert?.text, JSON.stringify({ messageId: id, report: "The loot window is empty after a reload.", hasAttachments: true }));
  assert.deepEqual(Object.keys(JSON.parse(alert?.text ?? "")), ["messageId", "report", "hasAttachments"]);
  assert.equal(JSON.stringify(f.sent).includes(MEMBER), false, "no author ID leaves the Worker");
  assert.equal(f.database.prepare("SELECT state FROM addon_reports WHERE message_id = ?").get(id)?.state, "sent");

  assert.equal(await run(f.env, dispatchAddonReport(post(id, { has_attachments: true }), f.env, NOW)), "done");
  assert.equal(f.sent.length, 1, "a repeated delivery sends nothing again");

  assert.equal(await run(f.env, dispatchAddonReport(post("500000000000000002"), f.env, NOW)), "done");
  assert.equal(Schema.decodeUnknownSync(Schema.Struct({ hasAttachments: Schema.Boolean }))(JSON.parse(f.sent[1]?.text ?? "")).hasAttachments, false);
});

test("a post that is not a member report in the configured channel is ignored", async t => {
  const f = fixture(t);
  t.after(() => f.database.close());

  const ignored: AddonReportMessage[] = [
    post("500000000000000001", { guild_id: "200000000000000099" }),
    post("500000000000000002", { guild_id: undefined }),
    post("500000000000000003", { channel_id: "300000000000000001" }),
    post("500000000000000004", { author: { id: MEMBER, bot: true } }),
    post("500000000000000005", { webhook_id: "600000000000000001" }),
    post("500000000000000006", { type: 7 }),
    post("500000000000000007", { author: { id: "400000000000000002" } }),
    post("500000000000000008", { author: { id: "400000000000000009" } }),
    post("500000000000000009", { content: " \n​ " }),
  ];

  for (const message of ignored) assert.equal(await run(f.env, dispatchAddonReport(message, f.env, NOW)), "ignored", message.id);
  assert.equal(f.sent.length, 0);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM addon_reports").get()?.n, 0, "an ignored post leaves no row");

  assert.equal(await run(f.env, dispatchAddonReport(post("500000000000000010", { type: 19 }), f.env, NOW)), "done", "a reply is a member post");
  assert.equal(await run(f.env, dispatchAddonReport(post("500000000000000011"), { ...f.env, INCIDENT_FIXER_WEBHOOK_URL: undefined }, NOW)), "ignored", "without the fixer URL the intake is off");
  assert.equal(await run(f.env, dispatchAddonReport(post("500000000000000012"), { ...f.env, DISCORD_ADDON_REPORT_CHANNEL_ID: undefined }, NOW)), "ignored", "without the channel the intake is off");
});

test("short chat without an attachment is not a report", async t => {
  const f = fixture(t);
  t.after(() => f.database.close());

  for (const content of ["Done 🙂", "thanks", "same here", "<@123456789012345678> all fixed 👍 !"]) {
    assert.equal(await run(f.env, dispatchAddonReport(post("500000000000000001", { content }), f.env, NOW)), "ignored", content);
  }

  assert.equal(f.sent.length, 0);
  assert.equal(await run(f.env, dispatchAddonReport(post("500000000000000002", { content: "Crashes on login" }), f.env, NOW)), "done");
  assert.equal(await run(f.env, dispatchAddonReport(post("500000000000000003", { content: "broken", has_attachments: true }), f.env, NOW)), "done");
  assert.equal(f.sent.length, 2);
});

test("the text is bounded plain text with no mention IDs, hidden characters or attachment links", () => {
  assert.equal(reportText("a\r\nb‮​c\u0000d\te"), "a\nbcd\te");
  assert.equal(reportText("hi <@123456789012345678> <@!123456789012345678> <@&123456789012345678> in <#123456789012345678>"), "hi @mention @mention @mention in #channel");
  assert.equal(reportText("one\n\n\n\n\ntwo"), "one\n\ntwo");
  assert.equal(reportText("x".repeat(MAX_REPORT_LENGTH + 500)).length, MAX_REPORT_LENGTH);
  assert.equal(reportText("😀".repeat(MAX_REPORT_LENGTH)).length <= MAX_REPORT_LENGTH, true);
  assert.equal([...reportText("😀".repeat(MAX_REPORT_LENGTH))].every(character => character === "😀"), true, "a character pair is never cut in half");
});

test("a failed delivery is a retry, the retry sends once, and the state stays pending until the fixer takes it", async t => {
  let answer: () => Response = () => new Response(null, { status: 503 });
  const f = fixture(t, () => answer());
  t.after(() => f.database.close());
  const id = "500000000000000001";

  assert.equal(await run(f.env, dispatchAddonReport(post(id), f.env, NOW)), "retry");
  assert.equal(f.database.prepare("SELECT state FROM addon_reports WHERE message_id = ?").get(id)?.state, "pending");

  answer = () => { throw new Error("offline"); };

  assert.equal(await run(f.env, dispatchAddonReport(post(id), f.env, NOW)), "retry", "a network failure is a retry too");

  answer = () => new Response(null, { status: 204 });

  assert.equal(await run(f.env, dispatchAddonReport(post(id), f.env, NOW)), "done");
  assert.equal(await run(f.env, dispatchAddonReport(post(id), f.env, NOW)), "done");
  assert.equal(f.sent.length, 3, "two failed tries and one that the fixer took");
  assert.equal(f.sent[2]?.name, f.sent[0]?.name, "every try carries the same alert name");
  assert.equal(f.database.prepare("SELECT state FROM addon_reports WHERE message_id = ?").get(id)?.state, "sent");
});

test("a burst is cut for one author and for everyone, and a dropped report stays dropped", async t => {
  const f = fixture(t);
  t.after(() => f.database.close());

  for (let index = 0; index < AUTHOR_LIMIT + 2; index += 1) await run(f.env, dispatchAddonReport(post(`50000000000000010${index}`), f.env, NOW));
  assert.equal(f.sent.length, AUTHOR_LIMIT, "one member cannot send more than the author limit in an hour");

  const states = f.database.prepare("SELECT state, COUNT(*) AS n FROM addon_reports GROUP BY state ORDER BY state").all().map(row => [row.state, row.n]);
  assert.deepEqual(states, [["limited", 2], ["sent", AUTHOR_LIMIT]]);

  assert.equal(await run(f.env, dispatchAddonReport(post(`50000000000000010${AUTHOR_LIMIT + 1}`), f.env, NOW)), "done", "the repeat of a dropped report is not an error");
  assert.equal(f.sent.length, AUTHOR_LIMIT, "and it is not sent");

  for (let index = 0; index < TOTAL_LIMIT + 3; index += 1) {
    const author = `4000000000000001${String(index).padStart(2, "0")}`;
    f.database.prepare("INSERT INTO members(id, display_name, joined_at) VALUES (?, 'Other', ?)").run(author, NOW);
    await run(f.env, dispatchAddonReport(post(`50000000000000020${String(index).padStart(2, "0")}`, { author: { id: author } }), f.env, NOW));
  }

  assert.equal(f.sent.length, TOTAL_LIMIT, "everyone together stays under the total limit");

  const later = new Date(Date.parse(NOW) + 3_600_001).toISOString();
  assert.equal(await run(f.env, dispatchAddonReport(post("500000000000000300"), f.env, later)), "done");
  assert.equal(f.sent.length, TOTAL_LIMIT + 1, "the next hour starts a new window");
});

const at = (offset: number): string => new Date(Date.parse(NOW) + offset).toISOString();

const claimRow = (database: ReturnType<typeof fixture>["database"], id: string) => {
  const row = database.prepare("SELECT state, owner, lease_until FROM addon_reports WHERE message_id = ?").get(id);

  return row === undefined ? undefined : { ...row };
};

test("two senders at once send one report: the one that lost the claim retries, and the repeat finds it sent", async t => {
  const answer = deferred<Response>();
  let calls = 0;

  const f = fixture(t, () => {
    calls += 1;

    if (calls === 1) return answer.promise;
    answer.resolve(new Response(null, { status: 204 }));

    return new Response(null, { status: 204 });
  });

  t.after(() => f.database.close());
  const id = "500000000000000001";
  let settled = 0;

  const send = () => run(f.env, dispatchAddonReport(post(id), f.env, NOW)).finally(() => {
    settled += 1;

    if (settled === 2) answer.resolve(new Response(null, { status: 204 }));
  });

  const results = await Promise.all([send(), send(), send()]);

  assert.deepEqual(results.toSorted(), ["done", "retry", "retry"]);
  assert.equal(f.sent.length, 1, "one send in flight, however many deliveries arrive");
  assert.deepEqual(claimRow(f.database, id), { state: "sent", owner: null, lease_until: null });
  assert.equal(await run(f.env, dispatchAddonReport(post(id), f.env, NOW)), "done");
  assert.equal(f.sent.length, 1);
});

test("a claim ends with its lease, only its owner can complete or release it, and a late owner changes nothing", async t => {
  const first = deferred<Response>();
  const second = deferred<Response>();
  const answers = [first.promise, second.promise];
  const f = fixture(t, () => answers.shift() ?? Promise.resolve(new Response(null, { status: 204 })));
  t.after(() => f.database.close());
  const id = "500000000000000001";

  const a = run(f.env, dispatchAddonReport(post(id), f.env, NOW));
  await Promise.race([f.waitForSent(1), a]);
  assert.equal(f.sent.length, 1);
  assert.equal(await run(f.env, dispatchAddonReport(post(id), f.env, at(REPORT_LEASE_MS - 1))), "retry", "the lease holds until its end");
  assert.equal(f.sent.length, 1);

  const b = run(f.env, dispatchAddonReport(post(id), f.env, at(REPORT_LEASE_MS)));
  await Promise.race([f.waitForSent(2), b]);
  assert.equal(f.sent.length, 2, "the sender of an expired lease is replaced");
  const held = claimRow(f.database, id);
  assert.equal(held?.lease_until, at(2 * REPORT_LEASE_MS));

  first.resolve(new Response(null, { status: 503 }));
  assert.equal(await a, "retry");
  assert.deepEqual(claimRow(f.database, id), held, "the late owner did not release the new owner's claim");
  assert.equal(await run(f.env, dispatchAddonReport(post(id), f.env, at(REPORT_LEASE_MS + 1))), "retry");
  assert.equal(f.sent.length, 2);

  second.resolve(new Response(null, { status: 204 }));
  assert.equal(await b, "done");
  assert.deepEqual(claimRow(f.database, id), { state: "sent", owner: null, lease_until: null });
});

test("a late owner cannot undo a report that the new owner sent, or turn it into a failure", async t => {
  const first = deferred<Response>();
  const answers = [first.promise, Promise.resolve(new Response(null, { status: 204 }))];
  const f = fixture(t, () => answers.shift() ?? Promise.resolve(new Response(null, { status: 204 })));
  t.after(() => f.database.close());
  const id = "500000000000000001";

  const a = run(f.env, dispatchAddonReport(post(id), f.env, NOW));
  await Promise.race([f.waitForSent(1), a]);
  assert.equal(await run(f.env, dispatchAddonReport(post(id), f.env, at(REPORT_LEASE_MS))), "done");
  first.resolve(new Response(null, { status: 400 }));
  assert.equal(await a, "stopped", "the late owner reports what it saw");
  assert.deepEqual(claimRow(f.database, id), { state: "sent", owner: null, lease_until: null });
});

test("408, 429 and 5xx are retried with the claim released, and every other refusal stops for good", async t => {
  let status = 204;
  const f = fixture(t, () => new Response(null, { status }));
  t.after(() => f.database.close());
  let hour = 0;

  for (const code of [408, 429, 500, 502, 503, 504]) {
    const id = `5000000000000${String(code).padStart(5, "0")}`;
    const now = at(hour++ * 2 * 3_600_000);
    status = code;
    assert.equal(await run(f.env, dispatchAddonReport(post(id), f.env, now)), "retry", String(code));
    assert.deepEqual(claimRow(f.database, id), { state: "pending", owner: null, lease_until: null }, `${code} releases the claim`);
    status = 204;
    assert.equal(await run(f.env, dispatchAddonReport(post(id), f.env, now)), "done", `${code} then a good answer`);
  }

  const before = f.sent.length;

  for (const code of [301, 302, 400, 401, 403, 404, 410, 422]) {
    const id = `5000000000001${String(code).padStart(5, "0")}`;
    const now = at(hour++ * 2 * 3_600_000);
    status = code;
    assert.equal(await run(f.env, dispatchAddonReport(post(id), f.env, now)), "stopped", String(code));
    assert.deepEqual(claimRow(f.database, id), { state: "failed", owner: null, lease_until: null }, `${code} is final`);
    status = 204;
    assert.equal(await run(f.env, dispatchAddonReport(post(id), f.env, now)), "stopped", `${code} is not sent again`);
  }

  assert.equal(f.sent.length - before, 8, "one send for each refusal and none after it");
});

test("a fixer URL that cannot work stops the report with no request, and a missing URL turns the intake off", async t => {
  const f = fixture(t);
  t.after(() => f.database.close());
  let hour = 0;

  for (const url of ["http://fixer.example.invalid/synthetic", "not a url", "ftp://fixer.example.invalid/x"]) {
    const id = `50000000000${String(hour).padStart(7, "0")}`;
    assert.equal(await run(f.env, dispatchAddonReport(post(id), { ...f.env, INCIDENT_FIXER_WEBHOOK_URL: url }, at(hour++ * 2 * 3_600_000))), "stopped", url);
    assert.equal(claimRow(f.database, id)?.state, "failed");
  }

  assert.equal(f.sent.length, 0, "no request leaves for an invalid URL");
});

test("every answer of the fixer is cancelled, whatever its status", async t => {
  let cancelled = 0;
  let status = 200;

  const f = fixture(t, () => new Response(new ReadableStream({ cancel() { cancelled += 1; } }), { status }));
  t.after(() => f.database.close());
  let hour = 0;

  for (const code of [200, 503, 400]) {
    status = code;
    await run(f.env, dispatchAddonReport(post(`50000000000${String(code).padStart(7, "0")}`), f.env, at(hour++ * 2 * 3_600_000)));
  }

  assert.equal(cancelled, 3);
});

test("a row keeps no report text, and rows older than seven days are pruned in every state", async t => {
  const f = fixture(t);
  t.after(() => f.database.close());
  assert.deepEqual(f.database.prepare("SELECT name FROM pragma_table_info('addon_reports') ORDER BY cid").all().map(column => column.name), ["message_id", "author_id", "created_at", "state", "owner", "lease_until", "retry_until"]);

  const insert = f.database.prepare("INSERT INTO addon_reports (message_id, author_id, created_at, state, owner, lease_until) VALUES (?, ?, ?, ?, ?, ?)");
  const old = at(-7 * 86_400_000 - 1);
  const recent = at(-6 * 86_400_000);

  for (const [index, state] of ["pending", "sent", "limited", "failed"].entries()) {
    insert.run(`6000000000000000${index}1`, MEMBER, old, state, null, null);
    insert.run(`6000000000000000${index}2`, MEMBER, recent, state, null, null);
  }

  insert.run("600000000000000091", MEMBER, old, "pending", "owner", at(-1));
  await run(f.d1, pruneBotHistory(NOW));
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM addon_reports WHERE created_at = ?").get(old)?.n, 0, "an old row is gone, even one with an abandoned claim");
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM addon_reports WHERE created_at = ?").get(recent)?.n, 4);
});

test("the report table rejects invalid states and incomplete claims", () => {
  const { database } = openMigratedDatabase();

  assert.equal(database.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'addon_reports_recent'").get()?.name, "addon_reports_recent");

  const bad = (state: string, owner: string | null, lease: string | null) => () => database.prepare("INSERT INTO addon_reports (message_id, author_id, created_at, state, owner, lease_until) VALUES ('700000000000000099', ?, ?, ?, ?, ?)").run(MEMBER, NOW, state, owner, lease);
  assert.throws(bad("unknown", null, null), /CHECK/u, "an unknown state");
  assert.throws(bad("pending", "owner", null), /CHECK/u, "an owner with no lease");
  assert.throws(bad("pending", null, NOW), /CHECK/u, "a lease with no owner");
  assert.throws(bad("sent", "owner", NOW), /CHECK/u, "a claim on a final state");
  assert.doesNotThrow(bad("pending", "owner", NOW));
  database.close();
});

test("a lost acknowledgement cannot resend after the automated issue triage duplicate window", async t => {
  const f = fixture(t);
  t.after(() => f.database.close());
  const id = "500000000000000098";
  f.database.exec("CREATE TRIGGER lost BEFORE UPDATE OF state ON addon_reports WHEN NEW.state = 'sent' BEGIN SELECT RAISE(ABORT, 'lost'); END");
  await assert.rejects(run(f.env, dispatchAddonReport(post(id), f.env, NOW)), /lost/u);
  f.database.exec("DROP TRIGGER lost");
  assert.equal(await run(f.env, dispatchAddonReport(post(id), f.env, at(3_600_000))), "stopped");
  assert.equal(f.sent.length, 1);
});

test("a network timeout keeps the original deadline through a later refusal", async t => {
  let timeout = true;

  const f = fixture(t, () => {
    if (timeout) throw new Error("timeout");

    return new Response(null, { status: 429 });
  });

  t.after(() => f.database.close());
  const message = post("500000000000000097");
  assert.equal(await run(f.env, dispatchAddonReport(message, f.env, NOW)), "retry");
  timeout = false;
  assert.equal(await run(f.env, dispatchAddonReport(message, f.env, at(50 * 60_000))), "retry");
  assert.equal(await run(f.env, dispatchAddonReport(message, f.env, at(55 * 60_000))), "stopped");
  assert.equal(f.sent.length, 2);

  const refused = post("500000000000000096");
  assert.equal(await run(f.env, dispatchAddonReport(refused, f.env, NOW)), "retry");
  assert.equal(await run(f.env, dispatchAddonReport(refused, f.env, at(60 * 60_000))), "retry");
  assert.equal(f.sent.length, 4);
});

test("a gateway timeout can follow acceptance and must keep the retry deadline", async t => {
  const f = fixture(t, () => new Response(null, { status: 504 }));
  t.after(() => f.database.close());
  const message = post("500000000000000095");
  assert.equal(await run(f.env, dispatchAddonReport(message, f.env, NOW)), "retry");
  assert.equal(await run(f.env, dispatchAddonReport(message, f.env, at(60 * 60_000))), "stopped");
  assert.equal(f.sent.length, 1);
});
