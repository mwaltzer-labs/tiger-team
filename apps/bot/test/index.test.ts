import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import { POSTING_VERSION } from "@tiger/core/application";
import type { D1Database } from "@tiger/core/d1-types";
import { handleRequest, type Env } from "../src/index.ts";
import { createApplicationComponentId } from "../src/application-jobs.ts";
import { signCommandId } from "../src/command-context.ts";
import { calendarToken } from "../src/calendar.ts";
import { openMigratedDatabase, requireRow } from "../../../packages/core/test/data-test-adapter.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";

const decodeLooseType = Schema.decodeUnknownSync(looseStruct({ type: Schema.Finite }));

const decodeLooseContent = Schema.decodeUnknownSync(looseStruct({ content: Schema.String }));

const decodeTypeOnly = Schema.decodeUnknownSync(Schema.Struct({ type: Schema.Finite }));

const decodeContentOnly = Schema.decodeUnknownSync(Schema.Struct({ content: Schema.String }));

const countRow = Schema.Struct({ n: Schema.Finite });

const decodeNumericChoices = Schema.decodeUnknownSync(Schema.Struct({ type: Schema.Literal(8), data: Schema.Struct({ choices: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.Int })) }) }));

const decodeInitialReply = Schema.decodeUnknownSync(Schema.Struct({ type: Schema.Finite, data: Schema.optional(Schema.Struct({ content: Schema.optional(Schema.String) })) }));

const APPLICATION_ID = "100000000000000001";

const OTHER_APPLICATION_ID = "100000000000000002";

const GUILD_ID = "200000000000000001";

const OTHER_GUILD_ID = "200000000000000002";

const MEMBER_ID = "300000000000000001";

const PUBLIC_ORIGIN = "https://tiger.example";

const FORM_SECRET = "11".repeat(32);

const PRIVATE_KEYS = {
  about: true,
  absences: true,
  answers: true,
  decided_at: true,
  discord_user_id: true,
  discord_username: true,
  draft: true,
  final: true,
  member_id: true,
  second_role: true,
  token: true,
};

const PRIVATE_SENTINELS = [
  MEMBER_ID,
  "300000000000000009",
  "PRIVATE_DISPLAY_NAME",
  "PRIVATE_DUTIES",
  "PRIVATE_ANSWERS",
] as const;

type SignedPayload = {
  readonly body: string;
  readonly publicKey: string;
  readonly headers: Headers;
};

type TrackedDatabase = {
  readonly database: DatabaseSync;
  readonly db: D1Database;
  calls(): number;
};

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function signPayload(body: string, timestamp = Math.floor(Date.now() / 1000)): Promise<SignedPayload> {
  const keyPair = await globalThis.crypto.subtle.generateKey(
    { name: "Ed25519" },
    true,
    ["sign", "verify"],
  );

  const timestampHeader = String(timestamp);

  const signature = await globalThis.crypto.subtle.sign(
    { name: "Ed25519" },
    keyPair.privateKey,
    new TextEncoder().encode(`${timestampHeader}${body}`),
  );

  const publicKey = hex(await globalThis.crypto.subtle.exportKey("raw", keyPair.publicKey));

  return {
    body,
    publicKey,
    headers: new Headers({
      "X-Signature-Ed25519": hex(signature),
      "X-Signature-Timestamp": timestampHeader,
    }),
  };
}

function requestFromSigned(path: string, payload: SignedPayload): Request {
  return new Request(`https://bot.example${path}`, {
    method: "POST",
    headers: payload.headers,
    body: payload.body,
  });
}

function envFor(db: D1Database, publicKey: string, guildId = GUILD_ID): Env {
  return {
    ...BOT_ENV_DEFAULTS,
    AH_FILES: new MemoryAuctionBucket(),
    DB: db,
    ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) },
    DISCORD_PUBLIC_KEY: publicKey,
    DISCORD_APPLICATION_ID: APPLICATION_ID,
    DISCORD_CLIENT_SECRET: "test-discord-client-secret",
    DISCORD_BOT_TOKEN: "test-discord-bot-token",
    DISCORD_GUILD_ID: guildId,
    DISCORD_APPLICATIONS_CHANNEL_ID: "400000000000000001",
    DISCORD_APPLY_CHANNEL_ID: "400000000000000002",
    DISCORD_TRIAL_ROLE_ID: "400000000000000003",
    DISCORD_RAID_CHANNEL_ID: "400000000000000004",
    DISCORD_REVIEW_CHANNEL_ID: "400000000000000005",
    DISCORD_OFFICERS_CHANNEL_ID: "400000000000000006",
    DISCORD_PREP_CHANNEL_ID: "400000000000000007",
    FILES: { async get() { return null; } },
    FORM_SECRET,
    JOBS: { async send(): Promise<void> {} },
    JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
    AI: { async run() { return { response: "" }; } },
    AI_GATEWAY_NAME: "test-gateway",
    AI_REVIEW_MODEL: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    PUBLIC_SITE_ORIGIN: PUBLIC_ORIGIN,
  };
}

function contextForTests() {
  const tasks: Promise<void>[] = [];

  return {
    context: {
      waitUntil(task: Promise<void>): void {
        tasks.push(task);
      },
    },
    tasks,
  };
}

function trackedDatabase(): TrackedDatabase {
  const { database, d1 } = openMigratedDatabase();
  let calls = 0;

  const db: D1Database = {
    batch: statements => d1.batch(statements),
    prepare(query: string) {
      calls += 1;

      return d1.prepare(query);
    },
  };

  return { database, db, calls: () => calls };
}

function failingDatabase() {
  let calls = 0;

  return {
    db: {
      prepare(): never {
        calls += 1;
        throw new Error("database unavailable");
      },
    },
    calls: () => calls,
  };
}

function commandPayload(
  applicationId = APPLICATION_ID,
  guildId = GUILD_ID,
  name = "raid",
  id = "500000000000000001",
  options: readonly unknown[] = [{ type: 1, name: "schedule" }],
): string {
  return JSON.stringify({
    id,
    type: 2,
    application_id: applicationId,
    guild_id: guildId,
    channel_id: "400000000000000001",
    token: "interaction-token",
    member: { user: { id: MEMBER_ID } },
    data: { name, options },
  });
}

async function componentPayload(guildId = GUILD_ID): Promise<string> {
  const customId = await createApplicationComponentId("view", 1, FORM_SECRET);

  return JSON.stringify({
    id: "500000000000000002",
    type: 3,
    application_id: APPLICATION_ID,
    guild_id: guildId,
    channel_id: "400000000000000001",
    token: "component-interaction-token",
    member: { user: { id: MEMBER_ID } },
    data: { custom_id: customId },
  });
}

function seedPublicData(database: DatabaseSync): void {
  database.prepare(`
    INSERT INTO members (id, display_name, rank, duties, joined_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(MEMBER_ID, "Visible Nick", "raider", "[\"PRIVATE_DUTIES\"]", "2026-01-01T00:00:00Z");
  database.prepare(`
    INSERT INTO members (id, display_name, rank, duties, joined_at)
    VALUES (?, ?, ?, ?, ?)
  `).run("300000000000000009", "PRIVATE_DISPLAY_NAME", "member", "[]", "2026-01-01T00:00:00Z");
  database.prepare(`
    INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(1, MEMBER_ID, "Visible", "Hero", "Warrior", "Protection", "tank", 1, 2, "300000000000000009", "Social", "Friend", "Rogue", "Combat", "melee", 1);
  database.prepare(`
    INSERT INTO raids (id, starts_at, ends_at, instance, size, status)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(1, "2026-09-10T00:00:00Z", "2026-09-10T02:00:00Z", "Visible Instance", 40, "done");
  database.prepare(`
    INSERT INTO raid_bosses (raid_id, boss, position, status, pulls, killed_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(1, "Visible Boss", 1, "killed", 3, "2026-09-10T01:00:00Z");
  database.prepare(`
    INSERT INTO loot (id, raid_id, character_id, item_id, item_name, awarded_by, reason, awarded_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(1, 1, 1, 123, "Visible Item", MEMBER_ID, "Visible Reason", "2026-09-10T01:30:00Z");
  database.prepare(`
    INSERT INTO qm_items (item_id, name, quality, status)
    VALUES (?, ?, ?, ?)
  `).run(7001, "Visible Prized Item", 4, "prized");
  database.prepare(`
    INSERT INTO applications (
      discord_user_id, discord_username, answers, followup, followup_source,
      posting_version, status, created_at, thread_id
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    MEMBER_ID,
    "Private Applicant",
    JSON.stringify({ history: "PRIVATE_ANSWERS" }),
    "Fallback follow-up",
    "fallback",
    POSTING_VERSION,
    "open",
    "2026-09-10T04:00:00Z",
    null,
  );
}


test("signed PING is acknowledged without database calls or deferred work", async () => {
  const tracked = trackedDatabase();
  const { context, tasks } = contextForTests();
  const signed = await signPayload('{"type":1}');

  const response = await handleRequest(
    requestFromSigned("/interactions", signed),
    envFor(tracked.db, signed.publicKey),
    context,
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { type: 1 });
  assert.equal(tracked.calls(), 0);
  assert.equal(tasks.length, 0);
  tracked.database.close();
});

test("a tampered signature returns 401 before parsing, SQL, or deferred work", async () => {
  const tracked = trackedDatabase();
  const { context, tasks } = contextForTests();
  const signed = await signPayload('{"type":1}');
  const signature = signed.headers.get("X-Signature-Ed25519");
  assert.ok(signature);
  signed.headers.set(
    "X-Signature-Ed25519",
    `${signature.slice(0, -1)}${signature.endsWith("0") ? "1" : "0"}`,
  );

  const response = await handleRequest(
    requestFromSigned("/interactions", signed),
    envFor(tracked.db, signed.publicKey),
    context,
  );

  assert.equal(response.status, 401);
  assert.equal(await response.text(), "Invalid signature");
  assert.equal(tracked.calls(), 0);
  assert.equal(tasks.length, 0);
  tracked.database.close();
});

test("a stale signed interaction returns 401 before database calls or deferred work", async () => {
  const tracked = trackedDatabase();
  const { context, tasks } = contextForTests();
  const signed = await signPayload("{\"type\":1}", Math.floor(Date.now() / 1000) - 301);

  const response = await handleRequest(
    requestFromSigned("/interactions", signed),
    envFor(tracked.db, signed.publicKey),
    context,
  );

  assert.equal(response.status, 401);
  assert.equal(await response.text(), "Invalid signature");
  assert.equal(tracked.calls(), 0);
  assert.equal(tasks.length, 0);
  tracked.database.close();
});

test("a signed malformed JSON body returns 400 after signature verification", async () => {
  const tracked = trackedDatabase();
  const { context, tasks } = contextForTests();
  const signed = await signPayload("{not-json");

  const response = await handleRequest(
    requestFromSigned("/interactions", signed),
    envFor(tracked.db, signed.publicKey),
    context,
  );

  assert.equal(response.status, 400);
  assert.equal(await response.text(), "Invalid JSON");
  assert.equal(tracked.calls(), 0);
  assert.equal(tasks.length, 0);
  tracked.database.close();
});


test("application and guild mismatches return 403 before database or deferred work", async () => {
  const cases = [
    ["application", OTHER_APPLICATION_ID, GUILD_ID],
    ["guild", APPLICATION_ID, OTHER_GUILD_ID],
  ] as const;

  for (const [label, applicationId, guildId] of cases) {
    const tracked = trackedDatabase();
    const { context, tasks } = contextForTests();
    const signed = await signPayload(commandPayload(applicationId, guildId));

    const response = await handleRequest(
      requestFromSigned("/interactions", signed),
      envFor(tracked.db, signed.publicKey),
      context,
    );

    assert.equal(response.status, 403, label);
    assert.equal(await response.text(), "Wrong application or server");
    assert.equal(tracked.calls(), 0, label);
    assert.equal(tasks.length, 0, label);
    tracked.database.close();
  }
});


test("signed components dispatch after outer guild validation", async () => {
  const tracked = trackedDatabase();
  const { context, tasks } = contextForTests();
  const signed = await signPayload(await componentPayload());

  const response = await handleRequest(
    requestFromSigned("/interactions", signed),
    envFor(tracked.db, signed.publicKey),
    context,
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    type: 4,
    data: {
      content: "Only the GM or an officer with the recruitment duty can review applications. Ask the GM for the duty.",
      flags: 64,
      allowed_mentions: { parse: [] },
    },
  });
  assert.equal(tracked.calls() > 0, true);
  assert.equal(tasks.length, 0);
  tracked.database.close();

  const wrongGuild = trackedDatabase();
  const wrongGuildContext = contextForTests();
  const wrongGuildSigned = await signPayload(await componentPayload(OTHER_GUILD_ID));

  const wrongGuildResponse = await handleRequest(
    requestFromSigned("/interactions", wrongGuildSigned),
    envFor(wrongGuild.db, wrongGuildSigned.publicKey),
    wrongGuildContext.context,
  );

  assert.equal(wrongGuildResponse.status, 403);
  assert.equal(await wrongGuildResponse.text(), "Wrong application or server");
  assert.equal(wrongGuild.calls(), 0);
  assert.equal(wrongGuildContext.tasks.length, 0);
  wrongGuild.database.close();
});

test("all public feeds set cache headers and omit private keys and values", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedPublicData(database);

  const routes = [
    ["/public/roster.json", "Visible Nick"],
    ["/public/progress.json", "Visible Boss"],
    ["/public/loot.json", "Visible Item"],
    ["/public/prized.json", "Visible Prized Item"],
  ] as const;

  for (const [path, visibleValue] of routes) {
    const { context, tasks } = contextForTests();

    const response = await handleRequest(
      new Request(`https://bot.example${path}`),
      envFor(d1, "00".repeat(32)),
      context,
    );

    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get("Cache-Control"), "public, max-age=300, stale-while-revalidate=600", path);
    assert.match(response.headers.get("ETag") ?? "", /^W\/"[a-f0-9]{64}"$/u, path);
    const body = await response.text();
    assert.equal(body.includes(visibleValue), true, path);

    for (const sentinel of PRIVATE_SENTINELS) {
      assert.equal(body.includes(sentinel), false, `${path} exposes ${sentinel}`);
    }

    JSON.parse(body, (key, value) => {
      assert.equal(Object.hasOwn(PRIVATE_KEYS, key), false, `${path} exposes ${key}`);

      return value;
    });
    assert.equal(tasks.length, 0, path);
  }

  database.close();
});

test("public feed database failures return 503 with no-store for every route", async () => {
  for (const path of ["/public/roster.json", "/public/progress.json", "/public/loot.json", "/public/prized.json"]) {
    const failing = failingDatabase();
    const { context, tasks } = contextForTests();

    const response = await handleRequest(
      new Request(`https://bot.example${path}`),
      envFor(failing.db, "00".repeat(32)),
      context,
    );

    assert.equal(response.status, 503, path);
    assert.equal(response.headers.get("Cache-Control"), "no-store", path);
    assert.deepEqual(await response.json(), {
      error: "The bot didn't get an answer. Try again in a minute.",
    });
    assert.equal(failing.calls() > 0, true, path);
    assert.equal(tasks.length, 0, path);
  }
});

test("unknown paths return 404 and wrong methods return 405 with Allow", async () => {
  const tracked = trackedDatabase();
  const { context, tasks } = contextForTests();

  const notFound = await handleRequest(
    new Request("https://bot.example/not-a-route"),
    envFor(tracked.db, "00".repeat(32)),
    context,
  );

  assert.equal(notFound.status, 404);
  assert.equal(await notFound.text(), "Not found");

  const apiNotFound = await handleRequest(
    new Request("https://bot.example/api/apply", { method: "POST" }),
    envFor(tracked.db, "00".repeat(32)),
    context,
  );

  assert.equal(apiNotFound.status, 404);
  assert.equal(apiNotFound.headers.get("Cache-Control"), "no-store");
  assert.equal(await apiNotFound.text(), "Not found");

  const unsigned = await handleRequest(
    new Request("https://bot.example/hooks/sentry", { method: "POST" }),
    { ...envFor(tracked.db, "00".repeat(32)), SENTRY_WEBHOOK_SECRET: "synthetic", SENTRY_INCIDENTS_ENABLED: "true" },
    context,
  );

  assert.equal(unsigned.status, 401);

  const wrongMethod = await handleRequest(
    new Request("https://bot.example/interactions"),
    envFor(tracked.db, "00".repeat(32)),
    context,
  );

  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get("Allow"), "POST");
  assert.equal(await wrongMethod.text(), "Method not allowed");

  assert.equal(tracked.calls(), 0);
  assert.equal(tasks.length, 0);
  tracked.database.close();
});

test("www redirects to the apex before Worker-first routes run", async () => {
  const tracked = trackedDatabase();
  const { context } = contextForTests();

  const env = {
    ...envFor(tracked.db, "00".repeat(32)),
    ASSETS: { fetch: async () => { throw new Error("Site assets must not run"); } },
  };

  for (const path of ["/roles?from=nav", "/apply/q/1?step=review"]) {
    const response = await handleRequest(new Request(`https://www.tigerteam.gg${path}`), env, context);
    assert.equal(response.status, 301);
    assert.equal(response.headers.get("Location"), `https://tigerteam.gg${path}`);
  }

  tracked.database.close();
});

function rankPayload(actorId: string, targetId: string, rank: string, duties?: string): string {
  const options: { type: number; name: string; value: string }[] = [
    { type: 6, name: "member", value: targetId },
    { type: 3, name: "rank", value: rank },
    { type: 3, name: "name", value: "Recruiter Main" },
    { type: 3, name: "class", value: "priest" },
    { type: 3, name: "role", value: "healer" },
  ];

  if (duties !== undefined) {
    options.push({ type: 3, name: "duties", value: duties });
  }

  return JSON.stringify({
    id: "500000000000000003",
    type: 2,
    application_id: APPLICATION_ID,
    guild_id: GUILD_ID,
    channel_id: "400000000000000001",
    token: "interaction-token",
    member: { user: { id: actorId } },
    data: {
      name: "officer",
      options: [{ type: 2, name: "members", options: [{ type: 1, name: "rank", options }] }],
      resolved: { users: { [targetId]: { id: targetId, username: "Recruiter" } } },
    },
  });
}

interface RankAnswer {
  readonly acknowledged: number;
  readonly content: string;
}

async function rankReply(db: D1Database, payload: string, officersStatus = 200): Promise<RankAnswer> {
  const { context, tasks } = contextForTests();
  const signed = await signPayload(payload);
  const follow: string[] = [];

  const transport = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (String(input).includes("/webhooks/") && init?.body !== undefined) {
      follow.push(String(init.body));
    }

    if (String(input).includes("/channels/") && init?.method === "POST") {
      return Response.json({}, { status: officersStatus });
    }

    return Response.json({ id: "600000000000000001" });
  };

  const response = await handleRequest(
    requestFromSigned("/interactions", signed),
    envFor(db, signed.publicKey),
    context,
    undefined,
    transport,
  );

  const acknowledged = decodeLooseType(await response.json()).type;

  for (const task of tasks) await task.catch(() => undefined);

  const body = decodeLooseContent(JSON.parse(follow[0] ?? "{}"));

  return { acknowledged, content: body.content };
}

function assertPrivateCommandReply(answer: RankAnswer, expected: string): void {
  assert.equal(answer.acknowledged, 5);
  assert.equal(answer.content, expected);
}

test("/officer members rank promotes a member when the Guild Master runs it", async () => {
  const tracked = trackedDatabase();
  tracked.database.prepare(
    "INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, 'gm', '[]', ?)",
  ).run("300000000000000001", "GM", "2026-09-01T00:00:00.000Z");

  assertPrivateCommandReply(await rankReply(tracked.db, rankPayload("300000000000000001", "300000000000000002", "officer", "recruitment")),
    "Recruiter is now Officer with Recruitment Officer. Discord roles were not changed: DISCORD_RANK_ROLE_IDS does not map every rank. The DM is queued for the member.");

  // SAFETY: the statement selects exactly the two columns read below.
  const row = tracked.database.prepare("SELECT rank, duties FROM members WHERE id = ?").get("300000000000000002") as { rank: string; duties: string };

  assert.equal(row.rank, "officer");
  assert.deepEqual(JSON.parse(row.duties), ["recruitment"]);
  tracked.database.close();
});

test("rank changes are logged with the caller and do not depend on an officers post", async () => {
  const tracked = trackedDatabase();
  tracked.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'GM', 'gm', '[]', ?)")
    .run("300000000000000001", "2026-09-01T00:00:00.000Z");

  const answer = await rankReply(tracked.db, rankPayload("300000000000000001", "300000000000000002", "officer", "recruitment"), 403);

  assertPrivateCommandReply(answer, "Recruiter is now Officer with Recruitment Officer. Discord roles were not changed: DISCORD_RANK_ROLE_IDS does not map every rank. The DM is queued for the member.");
  assert.match(String(tracked.database.prepare("SELECT line FROM bot_log_events WHERE key LIKE 'rank:%'").get()?.line), /GM set.*Officer.*Discord roles not updated/u);
  tracked.database.close();
});

test("missing officers channel stops roster writes before work starts", async () => {
  const tracked = trackedDatabase();

  const { context, tasks } = contextForTests();

  const payload = JSON.stringify({
    id: "500000000000000008", type: 2, application_id: APPLICATION_ID, guild_id: GUILD_ID,
    channel_id: "400000000000000001", token: "interaction-token",
    member: { user: { id: MEMBER_ID } },
    data: { name: "officer", options: [{ type: 2, name: "raid", options: [{ type: 1, name: "roster", options: [{ type: 3, name: "raid", value: "1" }] }] }] },
  });

  const signed = await signPayload(payload);
  const env = envFor(tracked.db, signed.publicKey);
  Object.defineProperty(env, "DISCORD_OFFICERS_CHANNEL_ID", { value: undefined });
  const follow: string[] = [];

  const transport: typeof fetch = async (_url, init) => {
    if (init?.method === "PATCH") follow.push(String(init.body));

    return Response.json({ id: "600000000000000001" });
  };

  const response = await handleRequest(requestFromSigned("/interactions", signed), env, context, undefined, transport);
  assert.equal(decodeTypeOnly(await response.json()).type, 5);
  await Promise.all(tasks);
  assert.match(follow.at(-1) ?? "", /officers.*(?:not configured|isn't set up)/u);

  assert.equal(tracked.database.prepare("SELECT COUNT(*) AS count FROM raid_roster_proposals").get()?.["count"], 0);
  assert.equal(tracked.database.prepare("SELECT COUNT(*) AS count FROM gear_deliveries").get()?.["count"], 0);
  tracked.database.close();
});

test("/officer members rank refuses Officer from an officer, and any rank from a raider", async () => {
  const tracked = trackedDatabase();
  const insert = tracked.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, ?, ?)");

  insert.run("300000000000000003", "Recruiter", "officer", "[\"recruitment\"]", "2026-09-01T00:00:00.000Z");
  insert.run("300000000000000007", "Raider", "raider", "[]", "2026-09-01T00:00:00.000Z");

  assertPrivateCommandReply(await rankReply(tracked.db, rankPayload("300000000000000003", "300000000000000004", "officer")),
    "Officers can set Member, Founding Member, Trial, Reserve, and Raider on members who aren't officers. Officer, duties, and changes to an officer are the Guild Master's call.");
  assertPrivateCommandReply(await rankReply(tracked.db, rankPayload("300000000000000007", "300000000000000004", "raider")),
    "Only the Guild Master or an officer can set a rank.");

  // SAFETY: the statement selects one COUNT(*) column.
  const created = tracked.database.prepare("SELECT COUNT(*) AS n FROM members WHERE id = ?").get("300000000000000004") as { n: number };

  assert.equal(created.n, 0);
  tracked.database.close();
});

test("/officer members rank refuses an unknown duty without changing state", async () => {
  const tracked = trackedDatabase();
  tracked.database.prepare(
    "INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, 'gm', '[]', ?)",
  ).run("300000000000000005", "GM", "2026-09-01T00:00:00.000Z");

  assertPrivateCommandReply(await rankReply(tracked.db, rankPayload("300000000000000005", "300000000000000006", "officer", "treasurer")),
    "Duties must be from: Raid Lead, Tank Lead, Healing Lead, Recruitment Officer, Loot & Gear Officer, Logistics Officer.");
  const created = requireRow(tracked.database, "SELECT COUNT(*) AS n FROM members WHERE id = ?", ["300000000000000006"], countRow);
  assert.equal(created.n, 0);
  tracked.database.close();
});

async function commandComponentPayload(action: string, type: 3 | 5, flags = 0): Promise<string> {
  const customId = action === "rows" ? await signCommandId("plan", action, "900000000000000001_0", FORM_SECRET)
    : await signCommandId("review", action, "abcdefgh", FORM_SECRET);

  return JSON.stringify({
    id: "500000000000000003",
    type,
    application_id: APPLICATION_ID,
    guild_id: GUILD_ID,
    channel_id: "400000000000000001",
    token: "component-interaction-token",
    message: action === "rows" ? { id: "800000000000000011", flags, author: { id: APPLICATION_ID } } : undefined,
    member: { user: { id: MEMBER_ID } },
    data: { custom_id: customId, component_type: type === 3 ? 2 : undefined, components: type === 5 ? [] : undefined },
  });
}

async function componentResponseType(action: string, type: 3 | 5, flags = 0): Promise<number> {
  const tracked = trackedDatabase();
  const { context, tasks } = contextForTests();
  const signed = await signPayload(await commandComponentPayload(action, type, flags));
  const transport = async (): Promise<Response> => Response.json({ id: "600000000000000001" });

  const response = await handleRequest(
    requestFromSigned("/interactions", signed),
    envFor(tracked.db, signed.publicKey),
    context,
    undefined,
    transport,
  );

  const body = decodeLooseType(await response.json());

  for (const task of tasks) await task.catch(() => undefined);

  tracked.database.close();

  return body.type;
}

test("confirm and decision controls acknowledge first, and modal-opening controls answer directly", async () => {
  assert.equal(await componentResponseType("decide", 3), 5);
  assert.equal(await componentResponseType("confirm", 3), 5);

  for (const action of ["score", "retry", "edit", "swap", "pick"]) {
    assert.notEqual(await componentResponseType(action, 3), 5, `${action} must answer without deferring`);
  }

  assert.equal(await componentResponseType("score", 5), 5);
});

test("personal calendar shows future raids and only the signed member's away notices", async () => {
  const { database, d1 } = openMigratedDatabase();
  const now = "2026-09-23T19:00:00.000Z";
  const otherId = "300000000000000002";
  database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Member', 'raider', ?), (?, 'Other', 'raider', ?)")
    .run(MEMBER_ID, now, otherId, now);
  database.prepare(`
    INSERT INTO raids (id, starts_at, ends_at, instance, size, status, title, discord_msg, discord_thread) VALUES
      (1, '2026-09-24T01:00:00.000Z', '2026-09-24T03:00:00.000Z', 'Molten Core', 20, 'planned', 'Core, phase; one', '500000000000000001', NULL),
      (2, '2026-09-25T01:00:00.000Z', '2026-09-25T03:00:00.000Z', 'Onyxia', 20, 'planned', '', NULL, '500000000000000002'),
      (3, '2026-09-26T01:00:00.000Z', '2026-09-26T03:00:00.000Z', 'Cancelled', 20, 'cancelled', '', NULL, NULL),
      (4, '2026-09-22T01:00:00.000Z', '2026-09-22T03:00:00.000Z', 'Past', 20, 'done', '', NULL, NULL)
  `).run();
  database.prepare("INSERT INTO signups (raid_id, member_id, state, updated_at) VALUES (1, ?, 'late', ?), (2, ?, 'in', ?)")
    .run(MEMBER_ID, now, otherId, now);
  database.prepare("INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at) VALUES (?, '2026-09-25', '2026-09-27', 'travel', ?), (?, '2026-10-01', '2026-10-02', 'family', ?)")
    .run(MEMBER_ID, now, otherId, now);

  const token = await calendarToken(MEMBER_ID, FORM_SECRET);
  const response = await handleRequest(new Request(`https://bot.example/calendar/${token}.ics`), envFor(d1, ""), contextForTests().context, undefined, fetch, () => new Date(now));
  const body = (await response.text()).replaceAll("\r\n ", "");

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Content-Type"), "text/calendar; charset=utf-8");
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
  assert.match(body, /^BEGIN:VCALENDAR\r\nVERSION:2\.0\r\n/u);
  assert.equal((body.match(/BEGIN:VEVENT/gu) ?? []).length, 3);
  assert.match(body, /DTSTART:20260924T010000Z\r\nDTEND:20260924T030000Z/u);
  assert.match(body, /SUMMARY:Core\\, phase\\; one/u);
  assert.match(body, /DESCRIPTION:Sign-up: Late\\nDiscord: https:\/\/discord\.com\/channels\/200000000000000001\/400000000000000004\/500000000000000001/u);
  assert.match(body, /DESCRIPTION:Sign-up: Not signed up\\nDiscord: https:\/\/discord\.com\/channels\/200000000000000001\/500000000000000002/u);
  assert.match(body, /DTSTART;VALUE=DATE:20260925\r\nDTEND;VALUE=DATE:20260928/u);
  assert.doesNotMatch(body, /Cancelled|Past|family/u);
  assert.ok(body.endsWith("END:VCALENDAR\r\n"));
  database.close();
});

test("calendar rejects invalid, changed, and inactive member tokens", async () => {
  const tracked = trackedDatabase();
  const now = "2026-09-23T19:00:00.000Z";
  tracked.database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Member', 'raider', ?)").run(MEMBER_ID, now);
  const token = await calendarToken(MEMBER_ID, FORM_SECRET);
  const changed = `${token.slice(0, MEMBER_ID.length + 1)}${token[MEMBER_ID.length + 1] === "A" ? "B" : "A"}${token.slice(MEMBER_ID.length + 2)}`;
  const env = envFor(tracked.db, "");
  const context = contextForTests().context;
  const call = (path: string, method = "GET") => handleRequest(new Request(`https://bot.example${path}`, { method }), env, context);

  assert.equal((await call(`/calendar/${changed}.ics`)).status, 404);
  assert.equal((await call("/calendar/invalid.ics")).status, 404);
  assert.equal(tracked.calls(), 0, "invalid tokens do not query the database");
  const post = await call(`/calendar/${token}.ics`, "POST");
  assert.equal(post.status, 405);
  assert.equal(post.headers.get("Allow"), "GET");
  assert.equal(tracked.calls(), 0);
  tracked.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(now, MEMBER_ID);
  const inactive = await call(`/calendar/${token}.ics`);
  assert.equal(inactive.status, 404);
  assert.equal(inactive.headers.get("Cache-Control"), "private, no-store");
  tracked.database.close();
});

test("/me profile gives the member a working private calendar link", async () => {
  const { database, d1 } = openMigratedDatabase();
  const now = "2026-09-23T19:00:00.000Z";
  database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Member', 'raider', ?)").run(MEMBER_ID, now);
  const signed = await signPayload(commandPayload(APPLICATION_ID, GUILD_ID, "me", undefined, [{ type: 1, name: "profile" }]));
  const { context, tasks } = contextForTests();
  const sent: string[] = [];

  const transport: typeof fetch = async (_input, init) => {
    if (init?.body !== undefined) sent.push(String(init.body));

    return Response.json({ id: "600000000000000001" });
  };

  const env = envFor(d1, signed.publicKey);
  const response = await handleRequest(requestFromSigned("/interactions", signed), env, context, undefined, transport, () => new Date(now));

  assert.equal(decodeTypeOnly(await response.json()).type, 5);

  for (const task of tasks) await task;

  const reply = decodeContentOnly(JSON.parse(sent[0] ?? "{}"));
  const link = /https:\/\/tiger\.example\/calendar\/[^\s]+\.ics/u.exec(reply.content)?.[0];

  assert.ok(link);
  assert.match(reply.content, /Keep this link private\./u);
  assert.equal((await handleRequest(new Request(link), env, context)).status, 200);
  database.close();
});

test("public roster cache bypass needs a bound E2E key and a matching header", async () => {
  for (const [key, header, bypass] of [
    [undefined, undefined, false],
    [undefined, "test-e2e-key", false],
    ["test-e2e-key", undefined, false],
    ["test-e2e-key", "wrong", false],
    ["", "", false],
    ["test-e2e-key", "test-e2e-key", true],
  ] as const) {
    for (const hit of [false, true]) {
      const tracked = trackedDatabase();
      seedPublicData(tracked.database);
      const { context, tasks } = contextForTests();
      let matches = 0;
      let puts = 0;

      const cache = {
        async match(request: Request) {
          matches += 1;
          assert.equal(request.url, "https://bot.example/public/roster.json?release=local");

          return hit ? Response.json({ cached: true }) : undefined;
        },
        async put(request: Request, response: Response) {
          puts += 1;
          assert.equal(request.url, "https://bot.example/public/roster.json?release=local");
          assert.equal(response.headers.get("Cache-Control"), "public, max-age=300, stale-while-revalidate=600");
        },
      };

      try {
        const base = envFor(tracked.db, "00".repeat(32));
        const env = key === undefined ? base : { ...base, E2E_KEY: key };
        const headers = header === undefined ? {} : { "X-E2E-Bypass": header };
        const response = await handleRequest(new Request("https://bot.example/public/roster.json?fresh=1", { headers }), env, context, cache);
        await Promise.all(tasks);
        assert.equal(response.status, 200);
        assert.equal(matches, bypass ? 0 : 1);
        assert.equal(puts, !bypass && !hit ? 1 : 0);
        assert.equal(tracked.calls() > 0, bypass || !hit);

        if (bypass) {
          assert.equal(response.headers.get("Cache-Control"), "no-store");
          assert.match(await response.text(), /Visible/u);
        }

        if (hit && !bypass) assert.deepEqual(await response.json(), { cached: true });
      } finally { tracked.database.close(); }
    }
  }
});

test("the public roster cache is keyed by the release, so a new version never serves the previous answer", async () => {
  const tracked = trackedDatabase();
  seedPublicData(tracked.database);
  const { context, tasks } = contextForTests();
  const keys: string[] = [];

  const cache = {
    async match(request: Request) {
      keys.push(request.url);

      return undefined;
    },
    async put() {},
  };

  try {
    for (const build of ["aaa111", "bbb222", "abc123-0f0f0f0f0f0f"]) {
      const response = await handleRequest(new Request("https://bot.example/public/roster.json"), { ...envFor(tracked.db, "00".repeat(32)), RELEASE_ID: build }, context, cache);
      assert.equal(response.headers.get("X-Release-Id"), build);
    }

    await Promise.all(tasks);
    assert.deepEqual(keys, ["https://bot.example/public/roster.json?release=aaa111", "https://bot.example/public/roster.json?release=bbb222", "https://bot.example/public/roster.json?release=abc123-0f0f0f0f0f0f"]);
  } finally { tracked.database.close(); }
});

test("every public feed response names the release, fresh or from the cache", async () => {
  const tracked = trackedDatabase();
  seedPublicData(tracked.database);
  const { context, tasks } = contextForTests();
  const stored = new Map<string, Response>();

  const cache = {
    async match(request: Request) { return stored.get(request.url)?.clone(); },
    async put(request: Request, response: Response) { stored.set(request.url, response.clone()); },
  };

  try {
    for (const path of ["/public/roster.json", "/public/progress.json", "/public/loot.json", "/public/prized.json"]) {
      const env = { ...envFor(tracked.db, "00".repeat(32)), RELEASE_ID: "release-1" };
      const fresh = await handleRequest(new Request(`https://bot.example${path}`), env, context, cache);

      await Promise.all(tasks);
      assert.equal(fresh.headers.get("X-Release-Id"), "release-1", `${path} fresh`);

      const hit = await handleRequest(new Request(`https://bot.example${path}`), env, context, cache);

      assert.equal(hit.headers.get("X-Release-Id"), "release-1", `${path} cached`);
      assert.deepEqual(await hit.json(), await fresh.json());

      const next = await handleRequest(new Request(`https://bot.example${path}`), { ...env, RELEASE_ID: "release-2" }, context, cache);

      assert.equal(next.headers.get("X-Release-Id"), "release-2", `${path} next release`);
    }
  } finally { tracked.database.close(); }
});

test("a cached public feed answer carries this Worker's release ID even if the stored copy has another", async () => {
  const tracked = trackedDatabase();
  const { context } = contextForTests();
  const cache = { async match() { return Response.json({ cached: true }, { headers: { "X-Release-Id": "stale" } }); }, async put() {} };

  try {
    const response = await handleRequest(new Request("https://bot.example/public/loot.json"), { ...envFor(tracked.db, "00".repeat(32)), RELEASE_ID: "release-9" }, context, cache);

    assert.equal(response.headers.get("X-Release-Id"), "release-9");
    assert.deepEqual(await response.json(), { cached: true });
  } finally { tracked.database.close(); }
});

test("public feed cache hits return 200 or 304 without initializing bot stores or querying D1", async () => {
  const tracked = trackedDatabase();
  seedPublicData(tracked.database);
  const { context, tasks } = contextForTests();
  const stored = new Map<string, Response>();

  const cache = {
    async match(request: Request) { return stored.get(request.url)?.clone(); },
    async put(request: Request, response: Response) { stored.set(request.url, response.clone()); },
  };

  try {
    const baseEnv = { ...envFor(tracked.db, "00".repeat(32)), RELEASE_ID: "release-etag" };
    const first = await handleRequest(new Request("https://bot.example/public/roster.json"), baseEnv, context, cache);
    await Promise.all(tasks);

    assert.equal(first.status, 200);
    assert.equal(first.headers.get("Cache-Control"), "public, max-age=300, stale-while-revalidate=600");
    const etag = first.headers.get("ETag");
    assert.ok(etag !== null && /^W\/"[a-f0-9]{64}"$/u.test(etag));
    const firstBody = await first.text();

    let dbReads = 0;

    const noStoreEnv: Env = {
      ...baseEnv,
      get DB(): Env["DB"] {
        dbReads += 1;
        throw new Error("DB binding must not be accessed on a public feed cache hit");
      },
    };

    const hit200 = await handleRequest(new Request("https://bot.example/public/roster.json"), noStoreEnv, context, cache);

    assert.equal(hit200.status, 200);
    assert.equal(hit200.headers.get("ETag"), etag);
    assert.equal(await hit200.text(), firstBody);
    assert.equal(dbReads, 0);

    const hit304 = await handleRequest(
      new Request("https://bot.example/public/roster.json", { headers: { "If-None-Match": etag } }),
      noStoreEnv,
      context,
      cache,
    );

    assert.equal(hit304.status, 304);
    assert.equal(hit304.headers.get("ETag"), etag);
    assert.equal(hit304.headers.get("Cache-Control"), "public, max-age=300, stale-while-revalidate=600");
    assert.equal(hit304.headers.get("X-Release-Id"), "release-etag");
    assert.equal(await hit304.text(), "");
    assert.equal(dbReads, 0);

    const agedCache = {
      async match(request: Request) {
        const entry = stored.get(request.url)?.clone();

        if (entry === undefined) return undefined;
        const headers = new Headers(entry.headers);

        headers.set("Age", "120");

        return new Response(entry.body, { status: entry.status, headers });
      },
      async put() {},
    };

    const aged304 = await handleRequest(
      new Request("https://bot.example/public/roster.json", { headers: { "If-None-Match": etag } }),
      noStoreEnv,
      context,
      agedCache,
    );

    assert.equal(aged304.status, 304);
    assert.equal(aged304.headers.get("Age"), "120");
    assert.equal(aged304.headers.get("ETag"), etag);
    assert.equal(aged304.headers.get("Cache-Control"), "public, max-age=300, stale-while-revalidate=600");
    assert.equal(aged304.headers.get("X-Release-Id"), "release-etag");
    assert.equal(await aged304.text(), "");
    assert.equal(dbReads, 0);

    const strongTag = etag.slice(2);

    const hit304List = await handleRequest(
      new Request("https://bot.example/public/roster.json", { headers: { "If-None-Match": `W/"old", ${strongTag}` } }),
      noStoreEnv,
      context,
      cache,
    );

    assert.equal(hit304List.status, 304);
    assert.equal(await hit304List.text(), "");
    assert.equal(dbReads, 0);

    const mismatched = await handleRequest(
      new Request("https://bot.example/public/roster.json", { headers: { "If-None-Match": 'W/"mismatch"' } }),
      noStoreEnv,
      context,
      cache,
    );

    assert.equal(mismatched.status, 200);
    assert.equal(mismatched.headers.get("ETag"), etag);
    assert.equal(await mismatched.text(), firstBody);
    assert.equal(dbReads, 0);

    const miss304 = await handleRequest(
      new Request("https://bot.example/public/roster.json", { headers: { "If-None-Match": etag } }),
      baseEnv,
      context,
      { async match() { return undefined; }, async put() {} },
    );

    assert.equal(miss304.status, 304);
    assert.equal(miss304.headers.get("ETag"), etag);
    assert.equal(await miss304.text(), "");
  } finally { tracked.database.close(); }
});

test("private event report and API endpoints stay private no-store and never touch the public cache", async () => {
  const { database, d1 } = openMigratedDatabase();
  const { context } = contextForTests();
  const session = "c".repeat(32);
  const reportId = "900000000000000045";
  const now = "2026-11-02T18:00:00.000Z";
  const { applicationDigest } = await import("../src/application-security.ts");

  const report = {
    source: "ah_price",
    kind: "DataTable",
    title: "Prices",
    subtitle: "",
    stats: [],
    columns: [{ label: "Item", format: "text" }, { label: "Lowest", format: "copper" }],
    rows: [{ cells: ["Lotus", 123] }],
  };

  let cacheMatches = 0;
  let cachePuts = 0;

  const cache = {
    async match() {
      cacheMatches += 1;

      return undefined;
    },
    async put() {
      cachePuts += 1;
    },
  };

  const discordFetch: typeof fetch = async (input) => {
    const url = input instanceof Request ? input.url : String(input);

    if (url.includes(`/members/${MEMBER_ID}`)) {
      return Response.json({ user: { id: MEMBER_ID, username: "Test member" }, roles: [] });
    }

    return Response.json({ owner_id: "400000000000000002" });
  };

  try {
    database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Member', 'raider', '[]', ?)").run(MEMBER_ID, now);
    database.prepare("INSERT INTO event_sessions (token_hash, member_id, expires_at) VALUES (?, ?, ?)").run(await applicationDigest(session), MEMBER_ID, "2026-12-01T00:00:00.000Z");
    database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, reason, reply_id, answer_card) VALUES (?, ?, 'member', '300000000000000001', 'prices', ?, ?, 'answer', ?, ?)").run(reportId, MEMBER_ID, now, now.slice(0, 10), APPLICATION_ID, JSON.stringify(report));

    const env: Env = {
      ...envFor(d1, "00".repeat(32)),
      ASSETS: { async fetch() { return new Response("<!doctype html><title>Private Report</title>", { headers: { "Content-Type": "text/html; charset=utf-8", ETag: '"asset-etag"' } }); } },
    };

    const headers = { Cookie: `tt_event_session=${session}` };

    const reportPage = await handleRequest(new Request(`https://tiger.example/events/report?id=${reportId}`, { headers }), env, context, cache, discordFetch, () => new Date(now));

    assert.equal(reportPage.status, 200);
    assert.equal(reportPage.headers.get("Cache-Control"), "private, no-store");
    assert.equal(reportPage.headers.get("ETag"), null);

    const reportApi = await handleRequest(new Request(`https://tiger.example/events/api/reports/${reportId}`, { headers }), env, context, cache, discordFetch, () => new Date(now));

    assert.equal(reportApi.status, 200);
    assert.equal(reportApi.headers.get("Cache-Control"), "private, no-store");
    assert.equal(reportApi.headers.get("ETag"), null);
    assert.deepEqual(await reportApi.json(), report);

    const sessionApi = await handleRequest(new Request("https://tiger.example/events/api/session", { headers }), env, context, cache, discordFetch, () => new Date(now));

    assert.equal(sessionApi.status, 200);
    assert.equal(sessionApi.headers.get("Cache-Control"), "private, no-store");
    assert.equal(sessionApi.headers.get("ETag"), null);

    assert.equal(cacheMatches, 0);
    assert.equal(cachePuts, 0);
  } finally { database.close(); }
});

test("report controls defer before a member lookup and only edit private messages", async () => {
  assert.equal(await componentResponseType("rows", 3), 5);
  assert.equal(await componentResponseType("rows", 3, 64), 6);
});

test("signed Legendary commands, integer raid autocomplete, and confirmation buttons route through /interactions", async () => {
  const { database, d1 } = openMigratedDatabase();
  const now = "2026-09-23T19:00:00.000Z";
  const otherId = "300000000000000002";

  try {
    database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Member', 'raider', '[]', ?), (?, 'Loot Officer', 'officer', '[\"loot\"]', ?)")
      .run(MEMBER_ID, now, otherId, now);
    database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Taldra', 'Seeker', 'Druid', 'Balance', 'ranged', 1)")
      .run(MEMBER_ID);
    database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status, title) VALUES (42, '2026-09-20T01:00:00.000Z', '2026-09-20T03:00:00.000Z', 'Black Temple', 25, 'done', 'Black Temple')")
      .run();
    database.prepare("INSERT INTO qm_chain_events (id, chain_id, member_id, kind, source, by, at, fact_key) VALUES (7, 1, ?, 'invite', 'officer', ?, ?, 'seed:invite:7')")
      .run(MEMBER_ID, otherId, now);

    const send = async (payload: Schema.JsonObject, responseId: string) => {
      const { context, tasks } = contextForTests();
      const followups: string[] = [];

      const transport: typeof fetch = async (_input, init) => {
        if (init?.body !== undefined) followups.push(String(init.body));

        return Response.json({ id: responseId });
      };

      const signed = await signPayload(JSON.stringify(payload));

      const response = await handleRequest(
        requestFromSigned("/interactions", signed),
        envFor(d1, signed.publicKey),
        context,
        undefined,
        transport,
        () => new Date(now),
      );

      const initial = await response.json();
      await Promise.all(tasks);

      return { initial, followups };
    };

    const runSlash = async (actorId: string, name: string, options: readonly Schema.Json[]) => {
      const { initial, followups } = await send({
        id: `5000000000000000${actorId.slice(-2)}`,
        type: 2,
        application_id: APPLICATION_ID,
        guild_id: GUILD_ID,
        channel_id: "400000000000000001",
        token: "interaction-token",
        member: { user: { id: actorId } },
        data: { name, options },
      }, "600000000000000001");

      assert.equal(decodeTypeOnly(initial).type, 5);

      return decodeContentOnly(JSON.parse(followups.at(-1) ?? "{}")).content;
    };

    const statusText = await runSlash(MEMBER_ID, "me", [{ type: 1, name: "legendary", options: [{ type: 3, name: "action", value: "status" }] }]);
    assert.match(statusText, /You can join the list here\./u);

    const listText = await runSlash(MEMBER_ID, "loot", [{ type: 1, name: "legendary", options: [{ type: 4, name: "raid", value: 42 }] }]);
    assert.match(listText, /Taldramir/u);

    const refusedOfficer = await runSlash(MEMBER_ID, "officer", [{
      type: 2,
      name: "loot",
      options: [{ type: 1, name: "legendary", options: [{ type: 3, name: "action", value: "invite" }, { type: 6, name: "member", value: otherId }, { type: 3, name: "reason", value: "Test" }] }],
    }]);

    assert.match(refusedOfficer, /Guild Master or Loot & Gear Officer/u);

    const autoSigned = await signPayload(JSON.stringify({
      id: "500000000000000050",
      type: 4,
      application_id: APPLICATION_ID,
      guild_id: GUILD_ID,
      member: { user: { id: MEMBER_ID } },
      data: { name: "loot", options: [{ type: 1, name: "legendary", options: [{ type: 4, name: "raid", value: "42", focused: true }] }] },
    }));

    const autoRes = await handleRequest(
      requestFromSigned("/interactions", autoSigned),
      envFor(d1, autoSigned.publicKey),
      contextForTests().context,
      undefined,
      fetch,
      () => new Date(now),
    );

    const autoBody = decodeNumericChoices(await autoRes.json());
    assert.equal(autoBody.data.choices[0]?.value, 42);

    const customId = await signCommandId("legend", "invite", "7", FORM_SECRET);

    const clickButton = async (actorId: string, id: string) => {
      const { initial: body, followups } = await send({
        id: `5000000000000000${actorId.slice(-2)}`,
        type: 3,
        application_id: APPLICATION_ID,
        token: "component-token",
        user: { id: actorId },
        data: { custom_id: id, component_type: 2 },
      }, "600000000000000002");

      const initial = decodeInitialReply(body);

      return { initial, followup: followups.length === 0 ? null : decodeContentOnly(JSON.parse(followups.at(-1) ?? "{}")).content };
    };

    const tampered = await clickButton(MEMBER_ID, `${customId.slice(0, -1)}${customId.endsWith("A") ? "B" : "A"}`);
    assert.equal(tampered.initial.type, 4);
    assert.equal(tampered.initial.data?.content, "That button doesn't work anymore.");

    const wrongMember = await clickButton(otherId, customId);
    assert.equal(wrongMember.initial.type, 5);
    assert.match(wrongMember.followup ?? "", /couldn't find that record for you/u);

    const invitedMember = await clickButton(MEMBER_ID, customId);
    assert.equal(invitedMember.initial.type, 5);
    assert.match(invitedMember.followup ?? "", /You're in/u);
    assert.equal(database.prepare("SELECT COUNT(*) AS n FROM qm_chain_events WHERE member_id = ? AND kind = 'opt_in'").get(MEMBER_ID)?.["n"], 1);
  } finally {
    database.close();
  }
});

test("signed-out addon, events, and download doors settle without touching D1 and preserve security headers", async () => {
  const { db, calls } = failingDatabase();
  const env = envFor(db, "00".repeat(32));
  const { context } = contextForTests();

  for (const path of ["/addon", "/events"]) {
    const first = await handleRequest(new Request(`${PUBLIC_ORIGIN}${path}`), env, context);
    const second = await handleRequest(new Request(`${PUBLIC_ORIGIN}${path}`), env, context);
    const head = await handleRequest(new Request(`${PUBLIC_ORIGIN}${path}`, { method: "HEAD" }), env, context);

    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");

    const firstBody = await first.text();
    const secondBody = await second.text();

    assert.equal(firstBody, secondBody);
    assert.ok(firstBody.includes("Member sign-in with Discord"));

    for (const response of [first, second, head]) {
      assert.equal(response.headers.get("Cache-Control"), "private, no-store");
      assert.equal(response.headers.get("Vary"), "Cookie");
      assert.equal(response.headers.get("X-Frame-Options"), "DENY");
      assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
      assert.ok((response.headers.get("Content-Security-Policy") ?? "").includes("frame-ancestors 'none'"));
    }
  }

  const download = await handleRequest(new Request(`${PUBLIC_ORIGIN}/downloads/TigerQuartermaster-0.4.0.zip`), env, context);

  assert.equal(download.status, 401);
  assert.equal(download.headers.get("Cache-Control"), "private, no-store");
  assert.equal(calls(), 0);
});
