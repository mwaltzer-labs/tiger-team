import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Test from "@alchemy.run/test/Vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Match from "effect/Match";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { looseStruct, strictStruct } from "@tiger/core/schema";
import { signRequestHook } from "@tiger/core/request-hooks";
import { questions } from "@tiger/core/application";
import { DISCORD_POST_MARKER_PREFIX, withHiddenMarker } from "@tiger/core/discord";
import { CLASS_IDS, RAID_IDS } from "./member-role-fixtures.ts";
import Stack from "../alchemy.run.ts";
import { PROD_VARS } from "../prod-vars.ts";
import { createApplicationComponentId, type ApplicationAction } from "../src/application-jobs.ts";
import { COMMAND_DEFINITIONS } from "../src/commands.ts";
import type { DiscordApplicationCommand } from "../src/capabilities/command-definition.ts";
import { RELEASES, releaseId } from "../src/release-notes.ts";
import { stageCalls } from "./stage-calls.ts";
import { stageNotReady, waitForFakeDiscordReady } from "./stage-ready.ts";
import { stageCommandCases, stageCommandToken, STAGE_RETRY_TOKEN, type CommandItem } from "./stage-command-cases.ts";
import { AWAY_TEXT, day, shiftDates } from "./e2e-dates.ts";
import { runStep, timeLeft } from "./run-steps.ts";
import { feed, feedItem, icyList, icyPost } from "./patchbot-fixture.ts";

import { requireTestStage } from "../test-stage.ts";
import { APPLICATIONS, AUTOCOMPLETE, COMMANDS, COMMAND_RECORDS, FUNNEL, MEMBER_ROLES, MENTIONS, PATCHBOT, PREP_DRAFT, PROFESSION_PLAN, RAID_CRON, READY, SEAT_BOARD, SEEDED, parseShard, runsStep, specOf } from "./stage-shards.ts";

const shard = parseShard(process.env["E2E_SHARD"]);

const testStage = requireTestStage(process.env.STAGE ?? process.env.ALCHEMY_TEST_STAGE ?? `e2e-local-${crypto.randomUUID().slice(0, 8)}`);

// SAFETY: Ed25519 with sign and verify usages always makes a key pair.
const keyPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]) as CryptoKeyPair;

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

const RUN_ENVIRONMENT = ["E2E_KEY", "TIGER_TEAM_RELEASE_ID", "E2E_DISCORD_PUBLIC_KEY", "TIGER_TEAM_SITE_REFRESH"] as const;

const inheritedEnvironment = RUN_ENVIRONMENT.map(name => [name, process.env[name]] as const);

function restoreEnvironment(): void {
  for (const [name, value] of inheritedEnvironment) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

const e2eKey = hex(crypto.getRandomValues(new Uint8Array(32)).buffer);

process.env.E2E_KEY = e2eKey;

process.env.TIGER_TEAM_RELEASE_ID = `${process.env.GITHUB_SHA ?? "local"}-${crypto.randomUUID().slice(0, 8)}`;

// SAFETY: the "raw" export format always returns bytes, never a JWK.
process.env.E2E_DISCORD_PUBLIC_KEY = hex(await crypto.subtle.exportKey("raw", keyPair.publicKey) as ArrayBuffer);

const testOptions: Test.MakeOptions = { providers: Cloudflare.providers(), state: Alchemy.localState(), stage: testStage };

const { test, beforeAll, afterAll, deploy, destroy } = Test.make(testOptions);

const MINUTES = 60_000;

const FULL_TICK = 5 * MINUTES;

const cronTime = (time: string) => `${day("2026-09-25")}T${time}`;

const deployWhenBucketFree = Effect.gen(function* () {
  for (let attempt = 1; ; attempt++) {
    const result = yield* Effect.exit(deploy(Stack));

    if (Exit.isSuccess(result)) return result.value;
    const until = /same-name recreation is blocked until (\S+?Z)/u.exec(Cause.pretty(result.cause))?.[1];
    const wait = until === undefined ? Number.NaN : Date.parse(until) - Date.now() + 5_000;

    if (attempt > 2 || !Number.isFinite(wait)) return yield* Effect.failCause(result.cause);
    console.warn(`The test bucket name is blocked until ${until}. Deploy again in ${Math.ceil(Math.max(wait, 0) / 1e3)} s.`);
    yield* Effect.sleep(Math.max(wait, 0));
  }
});

let queueReady: Promise<void>;

const stack = beforeAll(Effect.gen(function* () {
  requireTestStage(testStage);

  const first = yield* deployWhenBucketFree;

  yield* Effect.promise(() => waitForTestHooks(first.url));
  const { fakeDiscordUrl } = first;
  assert.ok(fakeDiscordUrl, "a test stage has a fake Discord");
  yield* Effect.promise(() => waitForFakeDiscordReady(fakeDiscordUrl));
  queueReady = queueWarmUp(stage(first.url, fakeDiscordUrl));
  queueReady.catch(() => {});
  process.env.TIGER_TEAM_SITE_REFRESH = "1";

  return yield* deploy(Stack);
}), { timeout: 20 * MINUTES });

afterAll(Effect.suspend(() => {
  if (process.env.KEEP_STAGE === "1") return Effect.void;
  requireTestStage(testStage);

  return destroy(Stack);
}).pipe(Effect.ensuring(Effect.sync(restoreEnvironment))), { timeout: 15 * MINUTES });

const applicationId = "1549160562817114283";

const guildId = "1549162082384224337";

const gm = "400000000000000001";

const officer = "400000000000000002";

const raider = "400000000000000003";

const trial = "400000000000000004";

const decodeString = Schema.decodeUnknownSync(Schema.String);

const decodeNullableString = Schema.decodeUnknownSync(Schema.NullOr(Schema.String));

const decodeNumber = Schema.decodeUnknownSync(Schema.Finite);

const decodeStringMap = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.String));

const decodeOk = Schema.decodeUnknownSync(Schema.Struct({ ok: Schema.Literal(true) }));

const decodeTick = Schema.decodeUnknownSync(Schema.Struct({ ok: Schema.Literal(true), slow: Schema.Record(Schema.String, Schema.Finite) }));

const decodeSqlResult = Schema.decodeUnknownSync(Schema.Array(Schema.Array(Schema.Record(Schema.String, Schema.Any))));

const decodeId = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }));

const decodeRoles = Schema.decodeUnknownSync(Schema.Struct({ roles: Schema.Array(Schema.String) }));

const decodeCrew = Schema.decodeUnknownSync(Schema.NullOr(Schema.Literals(["onyx", "amber"])));

const decodeSpecForm = Schema.decodeUnknownSync(Schema.Struct({ type: Schema.Literal(9), data: Schema.Struct({ custom_id: Schema.String, components: Schema.Array(Schema.Struct({ component: Schema.Struct({ custom_id: Schema.String, options: Schema.Array(Schema.Struct({ value: Schema.String })) }) })) }) }));

const decodeAcceptForm = Schema.decodeUnknownSync(Schema.Struct({ type: Schema.Literal(9), data: Schema.Struct({ custom_id: Schema.String, components: Schema.Array(Schema.Struct({ type: Schema.Literal(18), component: Schema.Struct({ custom_id: Schema.String, options: Schema.optional(Schema.Array(Schema.Struct({ value: Schema.String, default: Schema.Boolean }))) }) })) }) }));

const decodeRoleJobPayload = Schema.decodeUnknownSync(Schema.Struct({ channel_id: Schema.String, message: strictStruct({ content: Schema.String, allowed_mentions: strictStruct({ parse: Schema.Array(Schema.String).check(Schema.isMinLength(0), Schema.isMaxLength(0)) }) }) }));

const decodeOverwritesChannel = Schema.decodeUnknownSync(Schema.Struct({ permission_overwrites: Schema.Array(Schema.Struct({ id: Schema.String, type: Schema.Finite, allow: Schema.String, deny: Schema.String })) }));

const decodeLooseOverwritesChannel = Schema.decodeUnknownSync(Schema.Struct({ permission_overwrites: Schema.Array(looseStruct({ id: Schema.String })) }));

const decodeReplyIdRow = Schema.decodeUnknownSync(Schema.Struct({ reply_id: Schema.String }));

const decodeCommandResult = Schema.decodeUnknownSync(Schema.Struct({ type: Schema.Literals([4, 5, 9]), data: Schema.optional(Schema.Unknown) }));

const decodeLaunchData = Schema.decodeUnknownSync(Schema.Struct({ flags: Schema.Literal(64), components: Schema.Array(Schema.Struct({ components: Schema.Array(Schema.Struct({ type: Schema.Literal(2), style: Schema.Literal(5), url: Schema.String })) })) }));

const decodePrivateFlags = Schema.decodeUnknownSync(Schema.Struct({ flags: Schema.Literal(64) }));

const decodePreview = Schema.decodeUnknownSync(Schema.Struct({ content: Schema.String, components: Schema.Array(Schema.Struct({ components: Schema.Array(Schema.Struct({ type: Schema.Literal(2), style: Schema.Finite, label: Schema.String, custom_id: Schema.optional(Schema.String), url: Schema.optional(Schema.String) })) })) }));

const decodePlanModal = Schema.decodeUnknownSync(Schema.Struct({ type: Schema.Literal(9), data: Schema.Struct({ custom_id: Schema.String, components: Schema.Array(Schema.Struct({ type: Schema.Literal(18), component: Schema.Struct({ custom_id: Schema.String, options: Schema.Array(Schema.Struct({ value: Schema.String, default: Schema.optional(Schema.Boolean) })) }) })) }) }));

const decodeSuggested = Schema.decodeUnknownSync(Schema.Struct({ type: Schema.Literal(8), data: Schema.Struct({ choices: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })) }) }));

const trialRole = decodeString(decodeStringMap(JSON.parse(PROD_VARS.DISCORD_RANK_ROLE_IDS)).trial);

const newMember = "400000000000000006";

const commands = stageCommandCases({ gm, officer, raider, trial, newMember, trialRole, eventDate: day("2026-12-20"), awayText: AWAY_TEXT });

function commandPaths(): string[] {
  const paths: string[] = [];

  // SAFETY: every entry of COMMAND_DEFINITIONS is a DiscordApplicationCommand; the wider type lets one loop read `options`.
  for (const command of COMMAND_DEFINITIONS as readonly DiscordApplicationCommand[]) {
    const options: readonly { readonly type: number; readonly name: string; readonly options?: readonly { readonly name: string }[] }[] = "options" in command ? command.options ?? [] : [];
    let primitive = options.length === 0;

    for (const option of options) {
      if (option.type === 1) paths.push(`${command.name} ${option.name}`);
      else if (option.type === 2) for (const child of option.options ?? []) paths.push(`${command.name} ${option.name} ${child.name}`);
      else primitive = true;
    }

    if (primitive) paths.push(command.name);
  }

  return paths.sort();
}

const RUN_DIGITS = String((crypto.getRandomValues(new Uint32Array(1))[0] ?? 0) % 100_000).padStart(5, "0");

const CRON_RAID = 1_000 + Number(RUN_DIGITS);

function interactionId(index: number): string {
  return `60000000000${RUN_DIGITS}${String(index).padStart(2, "0")}`;
}

async function runCommand(at: Stage, item: CommandItem, index: number) {
  const response = await signedRequest(at, commandBody(item, index));

  assert.equal(response.status, 200, item.path);
}

function optionType(path: string, optionName: string): number {
  const range = optionName === "from" || optionName === "to";

  if (optionName === "founding" || optionName === "remove") return 5;

  if (optionName === "member" || (path === "officer loot incident" && range)) return 6;

  if (optionName === "priority" || optionName === "minutes" || optionName === "id" || (path === "officer raid bench" && range)) return 4;

  if ((path === "officer server access" || path === "officer professions post") && optionName === "channel") return 7;

  return path === "officer server access" && optionName === "role" ? 8 : 3;
}

function commandBody(item: CommandItem, index: number): string {
  const [name, group, child] = item.path.split(" ");

  const leaf = Object.entries(item.values ?? {}).map(([optionName, value]) => ({
    type: optionType(item.path, optionName),
    name: optionName,
    value,
  }));

  const options = child === undefined ? group === undefined ? leaf : [{ type: 1, name: group, options: leaf }] : [{ type: 2, name: group, options: [{ type: 1, name: child, options: leaf }] }];
  const users = Object.fromEntries(Object.entries(item.values ?? {}).filter(([key]) => key === "member").map(([, value]) => [value, { id: value, username: `Member ${value}` }]));

  return JSON.stringify({
    id: interactionId(index),
    type: 2,
    application_id: applicationId,
    guild_id: guildId,
    channel_id: item.channelId ?? "1549178922602594564",
    token: stageCommandToken(item.path, index),
    member: { user: { id: item.actor } },
    data: { name, options: options.length === 0 ? undefined : options, resolved: Object.keys(users).length === 0 ? undefined : { users } },
  });
}

const callSchema = Schema.Struct({ seq: Schema.Finite, method: Schema.String, path: Schema.String, status: Schema.Finite, body: Schema.optional(Schema.Any) });

const decodeCalls = Schema.decodeUnknownSync(Schema.Array(callSchema));

type Call = typeof callSchema.Type;

interface Statement {
  readonly sql: string;
  readonly params?: readonly (string | number | null)[];
}

type HookBody = { readonly statements: readonly Statement[] } | { readonly time: string } | { readonly id: string };

async function repeatableFetch(input: string, init: RequestInit = {}): Promise<Response> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fetch(input, init);
    } catch (error) {
      if (!(error instanceof TypeError) || attempt === 4) throw error;
      console.warn(`Network error on ${new URL(input).pathname}; asking again (${attempt})`);
      await new Promise((done) => setTimeout(done, attempt * 3_000));
    }
  }
}

function repeatable(path: string, init: RequestInit, body?: HookBody): boolean {
  if ((init.method ?? "GET") === "GET") return true;

  if (path === "/__e2e/roster-cache") return true;

  return path === "/__e2e/sql" && body !== undefined && "statements" in body && body.statements.every((item) => /^\s*SELECT\b/iu.test(item.sql));
}

function stage(url: string, fakeUrl: string) {
  async function worker(path: string, init: RequestInit = {}, body?: HookBody): Promise<Response> {
    const send = () => repeatable(path, init, body) ? repeatableFetch(`${url}${path}`, { ...init, redirect: "manual" }) : fetch(`${url}${path}`, { ...init, redirect: "manual" });
    let response = await send();
    const deadline = Date.now() + MINUTES;

    while (Date.now() < deadline && stageNotReady(path, response)) {
      await new Promise((done) => setTimeout(done, 2_000));
      response = await send();
    }

    if (response.status >= 500) assert.fail(`Worker returned HTTP ${response.status} for ${path}`);

    return response;
  }

  async function hook<T>(path: string, body: HookBody, decode: (value: Parameters<typeof decodeOk>[0]) => T): Promise<T> {
    const response = await worker(path, { method: "POST", body: JSON.stringify(body), headers: { Authorization: `Bearer ${e2eKey}` } }, body);

    assert.equal(response.status, 200, path);

    assert.match(response.headers.get("content-type") ?? "", /^application\/json\b/iu, `Expected JSON from ${path}`);

    return decode(await response.json());
  }

  const sql = async (statements: readonly Statement[]) => hook("/__e2e/sql", { statements }, decodeSqlResult);

  const query = async (text: string, params: Statement["params"] = []) => (await sql([{ sql: text, params }]))[0] ?? [];

  const calls = stageCalls(async after => {
    const response = await repeatableFetch(`${fakeUrl}/__calls?after=${after}`);

    assert.equal(response.status, 200);

    return [...decodeCalls(await response.json())];
  });

  let lastScheduled = 0;

  const nextTick = (minutes = 5): Date => {
    const slot = minutes * MINUTES;

    return new Date(Math.max(Math.ceil(Date.now() / slot), Math.floor(lastScheduled / slot) + 1) * slot);
  };

  const fullTick = () => new Date(Math.max(Math.ceil(Date.now() / FULL_TICK) * FULL_TICK, lastScheduled));

  const scheduled = async (time = fullTick().toISOString()) => {
    const timestamp = Date.parse(time);
    assert.ok(timestamp >= lastScheduled, `The tick at ${time} comes before ${new Date(lastScheduled).toISOString()}`);
    lastScheduled = timestamp;

    const started = Date.now();
    const { slow } = await hook("/__e2e/scheduled", { time }, decodeTick);
    reportSlow(`the tick at ${time}: ${JSON.stringify(slow)}`, started);
  };

  return { url, fakeUrl, worker, hook, sql, query, calls, nextTick, fullTick, scheduled };
}

type Stage = ReturnType<typeof stage>;

const QUEUE_WARM_UP_CHANNEL = "839000000000000001";

async function queueWarmUp(at: Stage): Promise<void> {
  const id = `e2e-queue:${Date.now()}`;
  const payload = JSON.stringify({ channel_id: QUEUE_WARM_UP_CHANNEL, message: { content: "Queue warm-up", allowed_mentions: { parse: [] } } });

  await at.sql([{ sql: "INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES (?, ?, 'raid_command_post', ?, 'created', 0, ?, ?)", params: [id, id, payload, new Date().toISOString(), new Date().toISOString()] }]);
  const send = () => at.hook("/__e2e/queue", { id }, decodeOk);
  await send();
  let sent = Date.now();

  await waitFor(async () => {
    if ((await at.calls()).some((call) => call.method === "POST" && call.path === `/api/v10/channels/${QUEUE_WARM_UP_CHANNEL}/messages`)) return true;

    if (Date.now() - sent >= MINUTES) {
      console.warn("The stage queue is slow; sending its first job again");
      await send().catch(() => console.warn("The stage did not accept the queue job again"));
      sent = Date.now();
    }

    return false;
  }, "the stage queue to deliver its first job", 6);
}

const POLL_MAX_MS = 2_000;

const POLL_FIRST_MS = 250;

const SLOW_MS = 3_000;

function reportSlow(label: string, started: number): void {
  const elapsed = Date.now() - started;

  if (elapsed >= SLOW_MS) console.warn(`Slow stage wait: ${(elapsed / 1e3).toFixed(1)} s for ${label}`);
}

async function waitFor(check: () => boolean | Promise<boolean>, label: string, minutes = 3, steady = false): Promise<void> {
  const started = Date.now();
  const deadline = started + minutes * MINUTES;
  let pause = steady ? POLL_MAX_MS : POLL_FIRST_MS;

  while (Date.now() < deadline) {
    if (await check()) return reportSlow(label, started);
    await new Promise((done) => setTimeout(done, pause));
    pause = Math.min(pause * 2, POLL_MAX_MS);
  }

  assert.fail(`Timed out waiting for ${label}`);
}

async function waitForTestHooks(url: string): Promise<void> {
  let answered = 0;

  await waitFor(async () => {
    const response = await fetch(`${url}/__e2e/sql`, { method: "POST", body: JSON.stringify({ statements: [{ sql: "SELECT 1" }] }), headers: { Authorization: `Bearer ${e2eKey}` } });

    answered = response.status === 200 ? answered + 1 : 0;

    return answered >= 5;
  }, "the stage's test hooks", 3, true);
}

const MAINTENANCE_INTERVAL = 30_000;

async function waitForQueuedJob(at: Stage, check: () => boolean | Promise<boolean>, label: string): Promise<void> {
  let nextMaintenance = Date.now() + MAINTENANCE_INTERVAL;

  await waitFor(async () => {
    if (await check()) return true;

    if (Date.now() >= nextMaintenance) {
      await at.scheduled();
      nextMaintenance = Date.now() + MAINTENANCE_INTERVAL;
    }

    return false;
  }, label);
}

async function settleRun(at: Stage, id: string): Promise<void> {
  await waitFor(async () => {
    const row = (await at.query("SELECT state FROM bot_runs WHERE run_id = ?", [id]))[0];

    return row === undefined || row.state === "done";
  }, `the run of ${id} to end`);
}

async function signedRequest(at: Stage, body: string): Promise<Response> {
  const timestamp = String(Math.floor(Date.now() / 1e3));
  const signature = hex(await crypto.subtle.sign({ name: "Ed25519" }, keyPair.privateKey, new TextEncoder().encode(`${timestamp}${body}`)));

  return at.worker("/interactions", { method: "POST", body, headers: { "X-Signature-Ed25519": signature, "X-Signature-Timestamp": timestamp } });
}

async function runApplication(at: Stage, origin: string): Promise<void> {
  const cookies = new Map<string, string>();

  async function request(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("Cookie", [...cookies].map(([name, value]) => `${name}=${value}`).join("; "));

    if (init.method === "POST") headers.set("Origin", origin);
    const response = await at.worker(path, { ...init, headers });

    for (const value of response.headers.getSetCookie()) {
      const [pair = ""] = value.split(";", 1);
      const separator = pair.indexOf("=");
      const content = pair.slice(separator + 1);

      if (content) cookies.set(pair.slice(0, separator), content);
      else cookies.delete(pair.slice(0, separator));
    }

    return response;
  }

  async function form(path: string): Promise<URLSearchParams> {
    const page = await request(path);
    const html = await page.text();
    assert.equal(page.status, 200, `${path}: ${html.slice(0, 300)}`);
    const values = new URLSearchParams();

    for (const field of html.matchAll(/<input\b[^>]*>/gu)) {
      const name = /\bname="([^"]*)"/u.exec(field[0])?.[1];
      const value = /\bvalue="([^"]*)"/u.exec(field[0])?.[1];

      if ((name === "_csrf" || name === "_revision") && value !== undefined) values.set(name, value);
    }

    assert.ok(values.get("_csrf"), path);
    assert.ok(values.get("_revision"), path);

    return values;
  }

  assert.equal((await request("/apply")).status, 303);

  for (const question of questions) {
    const path = `/apply/q/${question.number}`;
    const values = await form(path);

    const typed = Match.value(question.kind).pipe(
      Match.when("number", () => "34"),
      Match.when("name", () => "Test Raider"),
      Match.when("line", () => "Central"),
      Match.orElse(() => "Ready to help the team and report changes."),
    );

    values.set("answer", question.choices[0]?.value ?? typed);
    values.set("action", "continue");
    const saved = await request(path, { method: "POST", body: values });
    assert.equal(saved.status, 303, `${path}: ${await saved.text()}`);
  }

  const review = await form("/apply/review");
  review.set("confirm", "yes");
  review.set("loot_policy", "yes");
  review.set("addon", "yes");
  review.set("consent", "yes");
  review.set("action", "continue");
  const authorization = await request("/apply/review", { method: "POST", body: review });
  assert.equal(authorization.status, 303);
  const state = new URL(authorization.headers.get("location") ?? "").searchParams.get("state");
  assert.ok(state);
  const callback = await request(`/apply/callback?state=${encodeURIComponent(state)}&code=local-code`);
  assert.equal(callback.status, 303);
  assert.equal(callback.headers.get("location"), "/apply/sent");
  assert.equal((await request("/apply/sent")).status, 200);
}

const STAGE_FORM_SECRET = "local-test-form-secret-at-least-32-chars";

const APPLICATIONS_CHANNEL = PROD_VARS.DISCORD_APPLICATIONS_CHANNEL_ID;

async function cardButton(action: ApplicationAction, applicationId: number): Promise<string> {
  return createApplicationComponentId(action, applicationId, STAGE_FORM_SECRET);
}

function cardInteraction(type: 3 | 5, customId: string, token: string, fields: Readonly<Record<string, string>> = {}, channelId: string = APPLICATIONS_CHANNEL): string {
  const components = Object.entries(fields).map(([id, value]) => {
    if (id === "rank" || id === "duty" || id === "founding" || id === "spec") return { type: 18, component: { type: 3, custom_id: id, values: [value] } };
    const component = { type: 4, custom_id: id, value };

    return fields.rank === undefined ? { type: 1, components: [component] } : { type: 18, component };
  });

  return JSON.stringify({
    id: `90000000000000${token.length}${Date.now() % 10_000}`,
    type,
    application_id: applicationId,
    guild_id: guildId,
    channel_id: channelId,
    token,
    member: { user: { id: officer } },
    data: type === 3 ? { custom_id: customId } : { custom_id: customId, components },
  });
}

async function officerFlow(at: Stage, fakeUrl: string, applicant: string): Promise<void> {
  const [application] = await at.query("SELECT id, thread_id FROM applications WHERE discord_user_id = ?", [applicant]);
  const id = decodeNumber(application?.id);
  const threadId = decodeString(application?.thread_id);

  const askId = await cardButton("ask", id);
  const askModal = await signedRequest(at, cardInteraction(3, askId, "local-ask-open"));
  assert.equal((await askModal.json()).type, 9, "ask opens a modal");
  const asked = await signedRequest(at, cardInteraction(5, askId, "local-ask", { message: "Which boss did you call the interrupts on?" }));
  assert.ok(asked.status === 200, "ask submit");
  await waitFor(async () => (await at.query("SELECT COUNT(*) AS count FROM application_questions WHERE application_id = ? AND message_id IS NOT NULL", [id]))[0]?.count === 1, "question posted in the thread");

  const reply = { channel: threadId, author: applicant, content: "The second boss. I called them in voice and swapped to backup kicks after a miss." };
  assert.equal((await fetch(`${fakeUrl}/__thread-reply`, { method: "POST", body: JSON.stringify(reply) })).status, 204);
  await at.scheduled();
  await waitFor(async () => (await at.query("SELECT answer FROM application_questions WHERE application_id = ?", [id]))[0]?.answer === reply.content, "answer saved");

  assert.equal((await fetch(`${fakeUrl}/__thread-reply`, { method: "POST", body: JSON.stringify({ ...reply, content: "" }) })).status, 204);
  await signedRequest(at, cardInteraction(5, askId, "local-ask-2", { message: "And which boss gave you the most trouble?" }));
  await waitFor(async () => (await at.query("SELECT COUNT(*) AS count FROM application_questions WHERE application_id = ? AND message_id IS NOT NULL", [id]))[0]?.count === 2, "second question posted");
  await waitFor(async () => (await at.calls()).some((call) => call.method === "PATCH" && call.path.startsWith(`/api/v10/channels/${APPLICATIONS_CHANNEL}/messages/`)
    && JSON.stringify(call.body).includes("waiting on the applicant since")), "card shows who it waits on");
  const reviewThread = decodeString((await at.query("SELECT review_thread_id FROM applications WHERE id = ?", [id]))[0]?.review_thread_id);

  const recruitmentRole = decodeString(decodeStringMap(JSON.parse(PROD_VARS.DISCORD_DUTY_ROLE_IDS)).recruitment);

  const notices = (await at.calls()).filter(call => call.method === "POST" && call.path === `/api/v10/channels/${reviewThread}/messages`
    && (String(call.body?.content ?? "").includes("a follow-up:") || String(call.body?.content ?? "").includes("** answered.")));

  assert.ok(notices.some(call => String(call.body?.content ?? "").includes("a follow-up:")), "question notice is posted");
  assert.ok(notices.some(call => String(call.body?.content ?? "").includes("** answered.")), "answer notice is posted");

  for (const notice of notices) {
    if (String(notice.body?.content ?? "").includes("a follow-up:")) {
      assert.deepEqual(notice.body?.allowed_mentions, { parse: [] }, "question notices have no pings");
      assert.doesNotMatch(String(notice.body?.content ?? ""), /<@/u, "question notices have no mentions");
    } else {
      assert.deepEqual(notice.body?.allowed_mentions, { parse: [], roles: [PROD_VARS.DISCORD_GM_ROLE_ID, recruitmentRole] }, "only GM and Recruiting Officer roles get answer mentions");
      assert.doesNotMatch(String(notice.body?.content ?? ""), /<@!?\d+>/u, "answer notices have no individual mentions");
    }
  }

  const askedAt = new Date(Date.now() - 8 * 86_400_000).toISOString();
  await at.query("UPDATE application_questions SET asked_at = ? WHERE application_id = ? AND answered_at IS NULL", [askedAt, id]);
  await at.scheduled();
  const posts = async (channel: string, text: string) => (await at.calls()).some((call) => call.method === "POST" && call.path === `/api/v10/channels/${channel}/messages` && String(call.body?.content ?? "").includes(text));
  await waitFor(() => posts(threadId, `<@${applicant}> Reminder: we asked you a question here`), "applicant reminder");
  await waitFor(() => posts(reviewThread, "Use **Archive** on the card"), "officer archive prompt");

  await waitFor(() => posts(reviewThread, "**Officer actions"), "action buttons in the officer thread");
  const actions = (await at.calls()).find((call) => call.method === "POST" && call.path === `/api/v10/channels/${reviewThread}/messages` && String(call.body?.content ?? "").includes("**Officer actions"));
  assert.equal(actions?.body?.components?.length, 2, "the thread gets both button rows");
  await waitFor(async () => (await at.calls()).some((call) => call.method === "PUT" && call.path.startsWith(`/api/v10/channels/${reviewThread}/pins/`)), "the action message is pinned");
  await waitFor(() => posts(threadId, `Officers: the buttons for this application are in <#${reviewThread}>`), "the applicant thread points officers to the buttons");

  const memberAdds = async () => (await at.calls()).filter((call) => call.method === "PUT" && call.path.startsWith(`/api/v10/channels/${threadId}/thread-members/`)).map((call) => call.path.split("/").at(-1));
  assert.ok((await memberAdds()).includes(applicant) && (await memberAdds()).includes(officer), "the applicant and the officer are thread members");
  const firstPost = (await at.calls()).find((call) => call.method === "POST" && call.path === `/api/v10/channels/${threadId}/messages`);
  assert.deepEqual(firstPost?.body?.allowed_mentions?.users, [applicant], "the thread's first post pings only the applicant");
  const joined = await (await signedRequest(at, cardInteraction(3, await cardButton("join", id), "local-join", {}, reviewThread))).json();
  assert.ok(JSON.stringify(joined).includes("Added you to"), JSON.stringify(joined));

  const reviewId = await cardButton("review", id);
  assert.equal((await (await signedRequest(at, cardInteraction(3, reviewId, "local-review-open", {}, reviewThread))).json()).type, 9, "Record review opens its modal from the officer thread");
  const reviewed = await signedRequest(at, cardInteraction(5, reviewId, "local-review", { scores: "3 2.5 3 2 2", reason: "Clear interrupt calls and a fix after the miss." }));
  assert.equal(reviewed.status, 200, "review submit");

  const dms = async (open: boolean) => assert.equal((await fetch(`${fakeUrl}/__dms`, { method: "POST", body: JSON.stringify({ open }) })).status, 204);

  await dms(true);
  const acceptId = await cardButton("accept", id);
  const specForm = decodeSpecForm(await (await signedRequest(at, cardInteraction(3, acceptId, "local-spec-open"))).json());
  assert.equal(specForm.data.components[0]?.component.custom_id, "spec");
  assert.ok(specForm.data.components[0]?.component.options.some(option => option.value === "protection"));
  const savedSpec = await (await signedRequest(at, cardInteraction(5, specForm.data.custom_id, "local-spec-save", { spec: "protection" }))).json();
  assert.equal(savedSpec.type, 4);
  assert.equal((await at.query("SELECT acceptance_spec FROM applications WHERE id = ?", [id]))[0]?.acceptance_spec, "protection");
  const opened = await (await signedRequest(at, cardInteraction(3, acceptId, "local-accept-open"))).json();
  const form = decodeAcceptForm(opened);
  assert.deepEqual(form.data.components[0]?.component.options?.filter(option => option.default).map(option => option.value), ["raider"], "Raider is the default rank for a founding acceptance");
  assert.deepEqual(form.data.components[2]?.component.options?.filter(option => option.default).map(option => option.value), ["yes"], "the founding roster is open");
  assert.deepEqual(form.data.components[1]?.component.options?.filter(option => option.default).map(option => option.value), ["raid_lead"], "the posting duty is pre-selected");
  const accepted = await signedRequest(at, cardInteraction(5, form.data.custom_id, "local-accept", { reason: "Ready for an officer duty.", message: "Welcome to the team.", rank: "officer", duty: "healing_lead", founding: "yes" }));
  assert.equal(accepted.status, 200, "accept submit");
  await waitFor(async () => (await at.calls()).some((call) => call.method === "POST" && call.path === `/api/v10/channels/${threadId}/messages`
    && String(call.body?.content ?? "").startsWith(`<@${applicant}> Your application was accepted`)
    && JSON.stringify(call.body?.allowed_mentions?.users) === JSON.stringify([applicant])), "decision post names the applicant");
  await waitFor(() => posts(reviewThread, "Done: "), "officer thread says the acceptance is done");
  const member = `/api/v10/guilds/${guildId}/members/${applicant}`;
  const memberCalls = (await at.calls()).filter((call) => call.path.startsWith(member));
  assert.ok(memberCalls.some((call) => call.method === "PUT" && call.path === `${member}/roles/1549163194352926730`), "Officer role");
  assert.ok(memberCalls.some((call) => call.method === "PUT" && call.path === `${member}/roles/1556158429259763881`), "Founding Member with Officer");
  assert.ok(memberCalls.some((call) => call.method === "PUT" && call.path === `${member}/roles/1550178394266935370`), "Healing Lead role");
  assert.ok(memberCalls.some((call) => call.method === "DELETE" && call.path === `${member}/roles/1549163500146790411`), "no Trial role");
  assert.ok(!memberCalls.some((call) => call.method === "PATCH" && call.path === member && call.body?.nick !== undefined), "an application alone cannot set the nickname");
  assert.ok(await posts(reviewThread, "is now an Officer (Healing Lead)"), "the Done note names the rank");
  const chosen = (await at.query("SELECT rank, duties, rank_set_by, founding FROM members WHERE id = ?", [applicant]))[0];
  assert.equal(chosen?.founding, 1);
  assert.equal(chosen?.rank, "officer");
  assert.equal(chosen?.duties, '["healing_lead"]');
  assert.equal(chosen?.rank_set_by, officer, "a recruitment officer may choose Officer on Accept");
  const decision = (await at.query("SELECT acceptance_rank, acceptance_duty FROM applications WHERE id = ?", [id]))[0];
  assert.equal(decision?.acceptance_rank, "officer");
  assert.equal(decision?.acceptance_duty, "healing_lead");
  assert.ok((await at.calls()).some(call => call.method === "POST" && call.path === "/api/v10/channels/600000000000000099/messages" && String(call.body?.content).includes("Your rank is Officer.") && String(call.body?.content).includes("Your duty is Healing Lead.")), "the welcome DM uses the saved rank and duty");
  assert.ok((await at.calls()).some(call => call.method === "POST" && call.path === `/api/v10/channels/${threadId}/messages` && String(call.body?.content).includes("Your rank is Officer.") && String(call.body?.content).includes("Your duty is Healing Lead.")), "the decision post uses the saved rank and duty");
  await waitFor(async () => (await at.calls()).some((call) => call.method === "POST" && call.path === "/api/v10/channels/600000000000000099/messages"
    && String(call.body?.content ?? "").includes("https://guildsforever.com/guilds/tiger-team")), "the accepted member gets the Guilds Forever DM");
  await at.scheduled(at.nextTick().toISOString());
  const main = (await at.query("SELECT class, role FROM characters WHERE member_id = ? AND is_main = 1 AND archived_at IS NULL", [applicant]))[0];
  assert.ok(main);
  const classRole = CLASS_IDS[String(main.class).toLowerCase()];
  const raidRole = RAID_IDS[String(main.role)];
  assert.ok(classRole && raidRole);
  const rolePosts = (await at.calls()).filter(call => call.method === "PUT" && call.status === 204 && call.path.startsWith(`${member}/roles/`));
  assert.ok(rolePosts.some(call => call.path.endsWith(`/${classRole}`)), "application class role");
  assert.ok(rolePosts.some(call => call.path.endsWith(`/${raidRole}`)), "application raid role");
  await dms(false);
}

const ARCHIVE_CHANNEL = "300000000000000009";

async function expectFiled(at: Stage, id: number, cardId: string, reviewThread: string | null): Promise<void> {
  const calls = async () => at.calls();

  await waitFor(async () => (await calls()).some((call) => call.method === "POST" && call.path === `/api/v10/channels/${ARCHIVE_CHANNEL}/messages`
    && (reviewThread === null || String(call.body?.content ?? "").includes(`<#${reviewThread}>`)) && JSON.stringify(call.body?.embeds ?? []).includes(`Application #${id}`)), `application ${id} card in the archive channel`);
  await waitFor(async () => (await calls()).some((call) => call.method === "DELETE" && call.path === `/api/v10/channels/${APPLICATIONS_CHANNEL}/messages/${cardId}`), `application ${id} card deleted from #applications`);

  if (reviewThread !== null) assert.ok((await calls()).some((call) => call.method === "PATCH" && call.path === `/api/v10/channels/${reviewThread}` && call.body?.archived === true), `application ${id} officer thread closed`);
  const applicantThread = decodeNullableString((await at.query("SELECT thread_id FROM applications WHERE id = ?", [id]))[0]?.thread_id ?? null);

  if (applicantThread !== null) {
    await waitFor(async () => (await calls()).some((call) => call.method === "PATCH" && call.path === `/api/v10/channels/${applicantThread}` && call.body?.archived === true), `application ${id} applicant thread closed`);
  }

  await waitFor(async () => (await at.query("SELECT card_id FROM applications WHERE id = ?", [id]))[0]?.card_id === null, `application ${id} card cleared`);
}

async function archiveOpen(at: Stage, applicant: string): Promise<void> {
  await waitFor(async () => (await at.query("SELECT card_id FROM applications WHERE discord_user_id = ?", [applicant]))[0]?.card_id != null, "the unjoined applicant's card");
  const [row] = await at.query("SELECT id, card_id, review_thread_id FROM applications WHERE discord_user_id = ?", [applicant]);
  const id = decodeNumber(row?.id);
  const archiveId = await cardButton("archive", id);

  assert.equal((await (await signedRequest(at, cardInteraction(3, archiveId, "local-archive-open"))).json()).type, 9, "archive on an open application asks for a reason");
  const archived = await (await signedRequest(at, cardInteraction(5, archiveId, "local-archive", { reason: "Never joined the server." }))).json();
  assert.ok(JSON.stringify(archived).includes("Archived."), JSON.stringify(archived));
  const closed = (await at.query("SELECT status, archived_at, decision_message FROM applications WHERE id = ?", [id]))[0];
  assert.equal(closed?.status, "declined");
  assert.ok(closed?.archived_at);
  assert.equal(closed?.decision_message, null, "the applicant gets no decision message");
  await expectFiled(at, id, decodeString(row?.card_id), decodeNullableString(row?.review_thread_id));
}

async function archiveDecided(at: Stage, applicant: string): Promise<void> {
  const [row] = await at.query("SELECT id, card_id, review_thread_id, status FROM applications WHERE discord_user_id = ?", [applicant]);
  const id = decodeNumber(row?.id);
  const archived = await (await signedRequest(at, cardInteraction(3, await cardButton("archive", id), "local-archive-decided"))).json();

  assert.equal(archived.type, 4, "a decided application archives without a modal");
  assert.ok(JSON.stringify(archived).includes("Archived."), JSON.stringify(archived));
  assert.equal((await at.query("SELECT status FROM applications WHERE id = ?", [id]))[0]?.status, row?.status, "the decision stays");
  await expectFiled(at, id, decodeString(row?.card_id), decodeNullableString(row?.review_thread_id));
}

async function memberRoleScenario(at: Stage, fakeUrl: string): Promise<void> {
  const start = (await at.calls()).at(-1)?.seq ?? 0;
  const roleCalls = async () => (await at.calls()).filter(call => call.seq > start && call.path.includes(`/members/${newMember}/roles/`));

  const syncUntil = async (check: (calls: Call[]) => boolean, label: string): Promise<void> => {
    for (let step = 0; step < 4; step += 1) {
      await at.scheduled(at.nextTick(10).toISOString());

      if (check(await roleCalls())) return;
    }

    assert.fail(`The role sync did not deliver ${label}: ${JSON.stringify(await at.query("SELECT last_error, attempts, revision, completed_revision FROM member_role_sync WHERE member_id = ?", [newMember]))}`);
  };

  assert.equal((await fetch(`${fakeUrl}/__role-failure`, { method: "POST", body: JSON.stringify({ memberId: newMember }) })).status, 204);
  await at.scheduled(at.nextTick(10).toISOString());
  const failed = (await at.query("SELECT last_error, completed_revision, revision FROM member_role_sync WHERE member_id = ?", [newMember]))[0];
  assert.equal(failed?.last_error, "discord_403");
  assert.ok(Number(failed?.completed_revision) < Number(failed?.revision));
  await syncUntil(calls => [CLASS_IDS["priest"], RAID_IDS["healer"]].every(role => calls.some(call => call.method === "PUT" && call.status === 204 && call.path.endsWith(`/${role}`))), "the priest and healer roles");
  assert.equal((await at.query("SELECT revision = completed_revision AS done FROM member_role_sync WHERE member_id = ?", [newMember]))[0]?.done, 1);

  await at.query("UPDATE characters SET class = 'mage', role = 'ranged', spec = '' WHERE member_id = ? AND is_main = 1", [newMember]);
  await syncUntil(calls => calls.some(call => call.method === "DELETE" && call.path.endsWith(`/${CLASS_IDS["priest"]}`))
    && [CLASS_IDS["mage"], RAID_IDS["ranged"]].every(role => calls.some(call => call.method === "PUT" && call.path.endsWith(`/${role}`))), "the change to mage and ranged");

  await at.query("UPDATE characters SET is_main = 0, archived_at = ? WHERE member_id = ?", [at.nextTick().toISOString(), newMember]);
  await syncUntil(calls => [CLASS_IDS["mage"], RAID_IDS["ranged"]].every(role => calls.some(call => call.method === "DELETE" && call.path.endsWith(`/${role}`))), "the removal of the mage and ranged roles");
  const removed = await roleCalls();
  assert.ok(!removed.some(call => call.method === "DELETE" && call.path.endsWith("/1549163194352926730")), "class and raid-role sync keeps Officer");
}

async function roleReconciliationScenario(at: Stage, fakeUrl: string): Promise<void> {
  const ranks = decodeStringMap(JSON.parse(PROD_VARS.DISCORD_RANK_ROLE_IDS));
  const duties = decodeStringMap(JSON.parse(PROD_VARS.DISCORD_DUTY_ROLE_IDS));
  const unmanaged = "990000000000000001";
  const base = `${fakeUrl}/api/v10/guilds/${guildId}/members/${raider}`;
  const extras = [ranks.member, ranks.founding, duties.loot, CLASS_IDS.mage, RAID_IDS.ranged, unmanaged];
  const crews = decodeStringMap(JSON.parse(PROD_VARS.DISCORD_CREW_ROLE_IDS));
  const crew = decodeCrew((await at.query("SELECT crew FROM members WHERE id = ?", [raider]))[0]?.crew ?? null);
  const crewRole = crew === null ? undefined : crews[crew];
  const missing = [ranks.raider, CLASS_IDS.warrior, RAID_IDS.tank];
  const expected = [...missing, ...(crewRole === undefined ? [] : [crewRole]), unmanaged];

  for (const role of extras) assert.equal((await fetch(`${base}/roles/${role}`, { method: "PUT" })).status, 204);

  for (const role of missing) assert.equal((await fetch(`${base}/roles/${role}`, { method: "DELETE" })).status, 204);
  const time = at.nextTick(15).toISOString();
  const slot = Date.parse(time) / (5 * MINUTES);
  const start = (await at.calls()).at(-1)?.seq ?? 0;

  await at.scheduled(time);
  const actual = decodeRoles(await (await fetch(base)).json()).roles;
  assert.deepEqual(new Set(actual), new Set(expected), "one maintenance run repairs managed role drift and keeps other roles");

  const slotJob = `role-reconciled:${slot}`;
  await waitFor(async () => (await at.query("SELECT state FROM jobs WHERE id = ?", [slotJob]))[0]?.state === "done", "this slot's reconciliation post job");

  const payload = decodeRoleJobPayload(JSON.parse(String((await at.query("SELECT payload FROM jobs WHERE id = ?", [slotJob]))[0]?.payload)));

  assert.equal(payload.channel_id, PROD_VARS.DISCORD_BOT_LOG_CHANNEL_ID);
  assert.match(payload.message.content, /^\*\*Fixed roles for \d+ members?\*\*\n• /u);
  const wire = withHiddenMarker(payload.message, `${DISCORD_POST_MARKER_PREFIX}${slotJob}`);
  assert.ok((await at.calls()).some(call => call.seq > start && call.method === "POST" && call.status === 200 && call.path === `/api/v10/channels/${PROD_VARS.DISCORD_BOT_LOG_CHANNEL_ID}/messages`
    && call.body?.content === wire.content && JSON.stringify(call.body?.allowed_mentions) === JSON.stringify({ parse: [] })), "the bot-log post is the job's exact payload with its hidden marker");

  const injected = decodeString(ranks.member);
  const jobsBefore = (await at.query("SELECT id FROM jobs WHERE id LIKE 'role-reconciled:%' ORDER BY id")).map(row => String(row.id));
  assert.equal((await fetch(`${base}/roles/${injected}`, { method: "PUT" })).status, 204);
  await at.scheduled(time);
  const held = decodeRoles(await (await fetch(base)).json()).roles;
  assert.ok(held.includes(injected), "a second tick in the same slot does not run another pass");
  assert.equal(Number((await at.query("SELECT last_slot FROM member_reconciliation WHERE id = 1"))[0]?.last_slot), slot);
  assert.deepEqual((await at.query("SELECT id FROM jobs WHERE id LIKE 'role-reconciled:%' ORDER BY id")).map(row => String(row.id)), jobsBefore, "no new correction job");
  assert.equal((await fetch(`${base}/roles/${injected}`, { method: "DELETE" })).status, 204);
}

const decodeRoster = Schema.decodeUnknownSync(Schema.Struct({ characters: Schema.Array(Schema.Struct({ first_name: Schema.String, rank: Schema.String, founding: Schema.Boolean })) }));

async function liveRoster(at: Stage, fakeUrl: string): Promise<void> {
  const reserve = "400000000000000005";
  const seeded = [gm, officer, raider, trial, reserve, newMember];
  const setServer = async (ids: readonly string[] | null) => assert.equal((await fetch(`${fakeUrl}/__guild-members`, { method: "POST", body: JSON.stringify(ids) })).status, 204);

  const expectRoster = async (names: readonly string[], label: string, founding = false) => waitFor(async () => {
    const roster = decodeRoster(await (await at.worker("/public/roster.json", { headers: { "X-E2E-Bypass": e2eKey } })).json());

    return JSON.stringify(roster.characters.map((character) => `${character.first_name} ${character.rank}`)) === JSON.stringify(names)
      && (roster.characters.find(character => character.first_name === "New")?.founding ?? false) === founding;
  }, label);

  await expectRoster(["Officer officer", "Raider raider", "Trial trial", "Reserve reserve"], "the roster shows the raid ranks and leaves the Member off");

  await runCommand(at, { path: "officer members rank", actor: gm, values: { member: newMember, rank: "raider", founding: true } }, 92);
  await expectRoster(["Officer officer", "New raider", "Raider raider", "Trial trial", "Reserve reserve"], "a founding Raider keeps the mark on the roster", true);

  await runCommand(at, { path: "officer members rank", actor: gm, values: { member: newMember, rank: "member" } }, 93);
  await expectRoster(["Officer officer", "Raider raider", "Trial trial", "Reserve reserve"], "a Member leaves the roster");
  await waitFor(async () => (await at.query("SELECT founding FROM members WHERE id = ?", [newMember]))[0]?.founding === 1, "Member keeps the founding mark after a rank change");
  await runCommand(at, { path: "officer members rank", actor: officer, values: { member: newMember, rank: "member", founding: true } }, 94);
  await waitFor(async () => (await at.query("SELECT rank_set_by FROM members WHERE id = ?", [newMember]))[0]?.rank_set_by === officer, "the officer's founding command is saved");
  await expectRoster(["Officer officer", "Raider raider", "Trial trial", "Reserve reserve"], "the founding mark keeps the Member rank and off the roster");
  assert.equal((await at.query("SELECT founding FROM members WHERE id = ?", [newMember]))[0]?.founding, 1);
  await runCommand(at, { path: "officer members rank", actor: officer, values: { member: newMember, rank: "member", founding: false } }, 95);
  await waitFor(async () => (await at.query("SELECT founding FROM members WHERE id = ?", [newMember]))[0]?.founding === 0, "the founding mark can be cleared");

  await setServer(seeded.filter((id) => id !== reserve));
  await at.scheduled(at.nextTick().toISOString());
  await expectRoster(["Officer officer", "Raider raider", "Trial trial"], "a leaver drops off the roster");

  await setServer(seeded);
  await at.scheduled(at.nextTick().toISOString());
  assert.notEqual((await at.query("SELECT left_at FROM members WHERE id = ?", [reserve]))[0]?.left_at, null, "a rejoin alone does not restore the rank");
  await runCommand(at, { path: "officer members rank", actor: gm, values: { member: reserve, rank: "reserve" } }, 91);
  await expectRoster(["Officer officer", "Raider raider", "Trial trial", "Reserve reserve"], "an officer restores the rejoined member");

  await setServer(null);
}

async function mentionScenario(at: Stage, fakeUrl: string): Promise<void> {
  const channel = "300000000000000003";

  async function send(path: string, body: string, secret: string): Promise<Response> {
    const timestamp = String(Math.floor(Date.now() / 1_000));

    const response = await at.worker(path, { method: "POST", body, headers: {
      "X-Hook-Timestamp": timestamp, "X-Hook-Signature": await signRequestHook(secret, timestamp, body),
    } });

    if (response.status === 200 && path === "/hooks/discord-mention") await settleRun(at, decodeId(JSON.parse(body)).id);

    return response;
  }

  const request = (id: string, text: string) => JSON.stringify({ id, guild_id: guildId, channel_id: channel,
    author: { id: officer, username: "Officer" }, content: `<@${applicationId}> ${text}`, mentions: [{ id: applicationId }],
  });

  const body = request("800000000000000001", "when is raid?");
  assert.equal((await send("/hooks/discord-mention", body, "wrong-secret")).status, 401);
  assert.equal((await send("/hooks/discord-mention", body, "local-test-mention-hook-secret")).status, 200);
  assert.equal((await send("/hooks/discord-mention", body, "local-test-mention-hook-secret")).status, 200);
  assert.equal((await at.query("SELECT COUNT(*) AS n FROM bot_requests WHERE message_id = ?", ["800000000000000001"]))[0]?.n, 1, "a repeated hook keeps one request");
  assert.deepEqual((await at.query("SELECT owner, loop FROM bot_runs WHERE run_id = ?", ["800000000000000001"]))[0], { owner: "runner", loop: "agent" });
  assert.equal((await at.calls()).filter(call => call.path.startsWith("/repos/")).length, 0);

  for (const path of ["/hooks/bot-request-status", "/hooks/bot-request-result"]) assert.ok([404, 405].includes((await send(path, "{}", "local-test-mention-hook-secret")).status));

  const accessId = interactionId(95);
  await runCommand(at, { path: "officer server access", actor: officer, values: { channel: "820000000000000003", role: trialRole, level: "access" }, channelId: channel }, 95);
  await waitForQueuedJob(at, async () => (await at.query("SELECT state FROM discord_admin_requests WHERE message_id = ?", [accessId]))[0]?.state === "applied", "the /officer server access change");
  const barrens = decodeOverwritesChannel(await (await fetch(`${fakeUrl}/api/v10/channels/820000000000000003`)).json());
  assert.deepEqual(barrens.permission_overwrites.find(overwrite => overwrite.id === trialRole), { id: trialRole, type: 0, allow: String(1024 + 2048 + 65536 + 64 + 16384 + 32768), deny: "0" });
  const accessReply = decodeReplyIdRow((await at.query("SELECT reply_id FROM bot_requests WHERE message_id = ?", [accessId]))[0]).reply_id;
  await waitFor(async () => (await at.calls()).some(call => call.method === "PATCH" && call.path === `/api/v10/channels/${channel}/messages/${accessReply}` && call.body?.content?.startsWith(`<@${officer}> Done.`)), "the /officer server access Done reply");
  const accessDone = (await at.calls()).find(call => call.method === "PATCH" && call.path === `/api/v10/channels/${channel}/messages/${accessReply}` && call.body?.content?.startsWith(`<@${officer}> Done.`));
  const accessUndo = decodeString(accessDone?.body.components?.[0]?.components?.[0]?.custom_id);

  assert.equal((await signedRequest(at, JSON.stringify({ id: "810000000000000095", type: 3, application_id: applicationId, guild_id: guildId,
    channel_id: channel, token: "local-access-undo", member: { user: { id: officer } }, message: { id: accessReply }, data: { custom_id: accessUndo },
  }))).status, 200);
  await waitForQueuedJob(at, async () => (await at.query("SELECT state FROM discord_admin_requests WHERE undo_of = ?", [accessId]))[0]?.state === "applied", "the /officer server access undo");
  const restoredBarrens = decodeLooseOverwritesChannel(await (await fetch(`${fakeUrl}/api/v10/channels/820000000000000003`)).json());
  assert.ok(!restoredBarrens.permission_overwrites.some(overwrite => overwrite.id === trialRole), "Undo removes the overwrite the command added");
}

const decodeSeatBoard = Schema.decodeUnknownSync(Schema.Struct({
  classes_by_role: Schema.Struct({ tank: Schema.Array(Schema.String), healer: Schema.Array(Schema.String), melee: Schema.Array(Schema.String) }),
  crews: Schema.Array(Schema.Struct({ slug: Schema.String, seats: Schema.Array(Schema.Struct({ role: Schema.String, filled: Schema.Finite })) })),
}));

async function seatBoardScenario(at: Stage): Promise<void> {
  const welcomeChannel = PROD_VARS.DISCORD_APPLY_CHANNEL_ID;
  const messageId = "777000000000000001";
  const messagePath = `/api/v10/channels/${welcomeChannel}/messages/${messageId}`;
  const seatCalls = async (after: number) => (await at.calls()).filter(call => call.seq > after && call.path.startsWith(`/api/v10/channels/${welcomeChannel}/messages`));

  const roster = async () => decodeSeatBoard(await (await at.worker("/public/roster.json", { headers: { "X-E2E-Bypass": e2eKey } })).json());

  const setOnyx = async (member: string, index: number): Promise<void> => {
    const path = "officer members crew";
    await runCommand(at, { path, actor: gm, values: { member, crew: "onyx" } }, index);

    const replyPath = `/api/v10/webhooks/${applicationId}/${stageCommandToken(path, index)}/messages/@original`;
    const reply = async () => (await at.calls()).find(call => call.method === "PATCH" && call.path === replyPath && call.status === 200);
    await waitFor(async () => (await reply()) !== undefined, "the crew command reply");
    assert.match(String((await reply())?.body?.content), /is now in the Onyx crew\. Discord roles updated\./u);
  };

  await at.sql([
    { sql: "INSERT INTO settings (key, value, updated_at) VALUES ('welcome_seat_board', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at", params: [JSON.stringify({ channel_id: welcomeChannel, message_id: messageId, fingerprint: null, updated_at: null, pin_pending: false, creation: null }), cronTime("05:30:00Z")] },
    { sql: "UPDATE characters SET role = 'melee' WHERE role = 'tank' AND id <> 1" },
  ]);
  await setOnyx(officer, 98);
  await setOnyx(raider, 99);

  let start = (await at.calls()).at(-1)?.seq ?? 0;

  await at.scheduled(cronTime("06:00:00Z"));
  let calls = await seatCalls(start);
  assert.deepEqual(calls.map(call => `${call.method} ${call.path}`), [`PATCH ${messagePath}`], "the first run edits the stored message once");
  assert.match(String(calls[0]?.body?.content), /^\*\*The team\*\*\n\*\*Onyx\*\* · 2\/20\nTanks: <:tt_warrior:\d+> ▢ 1\/2\n/u);
  assert.match(String(calls[0]?.body?.content), /\*\*Amber\*\* · 0\/20\nTanks: ▢ ▢ 0\/2\n/u);
  await waitFor(async () => (await roster()).crews.find(crew => crew.slug === "onyx")?.seats.find(seats => seats.role === "tank")?.filled === 1, "one Onyx tank seat is filled");

  const rankPath = "officer members rank";
  await runCommand(at, { path: rankPath, actor: gm, values: { member: "400000000000000007", rank: "raider", name: "Seat Warrior", class: "warrior", role: "tank" } }, 196);
  const rankReplyPath = `/api/v10/webhooks/${applicationId}/${stageCommandToken(rankPath, 196)}/messages/@original`;
  const rankReply = async () => (await at.calls()).find(call => call.method === "PATCH" && call.path === rankReplyPath && call.status === 200);
  await waitFor(async () => (await rankReply()) !== undefined, "the rank command reply");
  assert.match(String((await rankReply())?.body?.content), /is now Raider with no duties\. Discord roles updated\./u);
  await setOnyx("400000000000000007", 100);
  start = (await at.calls()).at(-1)?.seq ?? 0;
  const updated = cronTime("06:15:00.000Z");
  await at.scheduled(updated);
  calls = await seatCalls(start);
  assert.deepEqual(calls.map(call => `${call.method} ${call.path}`), [`PATCH ${messagePath}`], "one PATCH, no POST or DELETE");
  assert.match(String(calls[0]?.body?.content), /\*\*Onyx\*\* · 3\/20\nTanks: <:tt_warrior:\d+><:tt_warrior:\d+> 2\/2\nHealers: /u);
  assert.ok(String(calls[0]?.body?.content).includes(`Updated <t:${Math.floor(Date.parse(updated) / 1_000)}:f>`), "the footer is the content update time");
  await waitFor(async () => (await roster()).crews.find(crew => crew.slug === "onyx")?.seats.find(seats => seats.role === "tank")?.filled === 2, "the public JSON shows the warrior in the Onyx tank seats");

  start = (await at.calls()).at(-1)?.seq ?? 0;
  await at.scheduled(cronTime("06:30:00Z"));
  assert.deepEqual(await seatCalls(start), []);
  assert.equal(JSON.parse(String((await at.query("SELECT value FROM settings WHERE key = 'welcome_seat_board'"))[0]?.value)).updated_at, updated);

  await runCommand(at, { path: "officer raid seats", actor: gm, values: { role: "healer", classes: "Druid, Priest" } }, 97);
  await waitFor(async () => JSON.stringify((await roster()).classes_by_role.healer) === JSON.stringify(["druid", "priest"]), "the endpoint shows the new healer classes");
  start = (await at.calls()).at(-1)?.seq ?? 0;
  await at.scheduled(cronTime("06:45:00Z"));
  calls = await seatCalls(start);
  assert.deepEqual(calls.map(call => `${call.method} ${call.path}`), [`PATCH ${messagePath}`]);
  assert.match(String(calls[0]?.body?.content), /Looking for: Tanks, Healers, Melee, Ranged\n-# Tanks: .*\n-# Healers: Druid, Priest · prefer Holy Paladin\n/u, String(calls[0]?.body?.content));
}

async function funnelReportScenario(at: Stage): Promise<void> {
  const log = PROD_VARS.DISCORD_BOT_LOG_CHANNEL_ID;
  const posts = async (after: number) => (await at.calls()).filter(call => call.seq > after && call.method === "POST" && call.path === `/api/v10/channels/${log}/messages` && String(call.body?.content ?? "").startsWith("**Application funnel**"));

  const due = cronTime("16:00:00Z");
  const next = `${day("2026-10-02")}T16:00:00Z`;
  await at.query("INSERT INTO settings (key, value, updated_at) VALUES ('funnel_report', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [JSON.stringify({ next_at: due }), cronTime("06:00:00Z")]);
  const start = (await at.calls()).at(-1)?.seq ?? 0;

  await at.scheduled(due);
  await waitFor(async () => (await posts(start)).length === 1, "the funnel report in #bot-log");
  const content = String((await posts(start))[0]?.body?.content);

  assert.match(content, /^\*\*Application funnel\*\*\nLast 7 days \(since launch\)\nStarted \d+ \(\d+\)\nSubmitted \d+ \(\d+\)/u);
  assert.equal(JSON.parse(String((await at.query("SELECT value FROM settings WHERE key = 'funnel_report'"))[0]?.value)).next_at, next);
  assert.ok(Number((await at.query("SELECT COUNT(*) AS n FROM funnel_records"))[0]?.n) >= 2, "the records cover the applications this run made");

  await at.scheduled(cronTime("16:05:00Z"));
  await at.scheduled(cronTime("17:00:00Z"));
  await new Promise(done => setTimeout(done, 5_000));
  assert.equal((await posts(start)).length, 1, "no second post before the next boundary");
}

const RUN_MINUTES = 30;

let runDeadline = 0;

let at: Stage;

const passed = new Set<string>();

function step(name: string, body: () => Promise<void>): void {
  const { needs } = specOf(name);

  if (runsStep(shard, name)) test(name, Effect.promise(() => runStep(passed, runDeadline, name, needs, body)), { timeout: RUN_MINUTES * MINUTES });
}

if (runsStep(shard, READY)) test(READY, Effect.gen(function* () {
  const { url, fakeDiscordUrl } = yield* stack;
  assert.ok(fakeDiscordUrl, "a test stage has a fake Discord");
  runDeadline = Date.now() + RUN_MINUTES * MINUTES;
  yield* Test.getWhenReady(`${url}/public/roster.json`).pipe(Effect.timeout(timeLeft(runDeadline, READY)));
  yield* Effect.promise(() => runStep(passed, runDeadline, READY, [], async () => {
    at = stage(url, fakeDiscordUrl);
    await waitForTestHooks(url);
    await waitForFakeDiscordReady(fakeDiscordUrl);
  }));
}), { timeout: RUN_MINUTES * MINUTES });

const NEW_RELEASES = 2;

step(SEEDED, async () => {
  const seed = shiftDates(readFileSync(new URL("./e2e-seed.sql", import.meta.url), "utf8"));
  const statements = seed.split(/;\s*\n/u).map((text) => text.trim()).filter(Boolean).map((text) => ({ sql: text }));

  try {
    await at.sql(statements);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    await new Promise((done) => setTimeout(done, 3_000));

    if ((await at.query("SELECT COUNT(*) AS count FROM members WHERE id = '400000000000000001'"))[0]?.count === 0) await at.sql(statements);
  }

  await at.query("INSERT OR IGNORE INTO settings (key, value, updated_at, updated_by) SELECT 'bot_changelog_pinned:' || value, 'seeded', ?, 'e2e' FROM json_each(?)",
    [new Date().toISOString(), JSON.stringify(RELEASES.slice(NEW_RELEASES).map(releaseId))]);

  const ranks = decodeStringMap(JSON.parse(PROD_VARS.DISCORD_RANK_ROLE_IDS));

  for (const [member, role] of [[gm, PROD_VARS.DISCORD_GM_ROLE_ID], [officer, decodeString(ranks.officer)]]) {
    assert.equal((await fetch(`${at.fakeUrl}/api/v10/guilds/${guildId}/members/${member}/roles/${role}`, { method: "PUT" })).status, 204);
  }

  if (runsStep(shard, MENTIONS)) {
    await liveRoster(at, at.fakeUrl);
    const notes = (await at.calls()).filter(call => call.method === "POST" && call.status === 200 && call.path === `/api/v10/channels/${PROD_VARS.DISCORD_CHANGELOG_CHANNEL_ID}/messages`);
    assert.equal(notes.length, NEW_RELEASES, "a tick posts only the release notes that are not posted yet");
  }
});

step(MENTIONS, async () => {
  await queueReady;
  await mentionScenario(at, at.fakeUrl);
});

step(COMMANDS, async () => {
  await queueReady;
  const { calls } = at;
  const ping = await signedRequest(at, JSON.stringify({ type: 1 }));
  assert.equal(ping.status, 200);
  assert.deepEqual(await ping.json(), { type: 1 });
  assert.deepEqual(commands.map((item) => item.path).sort(), commandPaths());

  const channelResponse = await fetch(`${at.fakeUrl}/api/v10/guilds/${guildId}/channels`, {
    method: "POST", body: JSON.stringify({ name: "lfg", type: 0, permission_overwrites: [] }),
  });

  assert.equal(channelResponse.status, 200);

  const lfg = decodeId(await channelResponse.json());

  for (const [offset, item] of commands.entries()) {
    const index = offset + 1;
    const token = stageCommandToken(item.path, index);
    const commandResponse = await signedRequest(at, commandBody(item, index));
    assert.equal(commandResponse.status, 200, item.path);
    const commandResult = decodeCommandResult(await commandResponse.json());
    const replies = async () => (await calls()).filter((call) => call.path.includes(`/webhooks/${applicationId}/${token}/`));
    let responses: Call[] = [];

    if (commandResult.type === 5) {
      await waitFor(async () => {
        responses = await replies();

        return responses.some(call => call.method === "PATCH" && call.status === 200);
      }, item.path);
    } else {
      responses = await replies();
    }

    const answer = JSON.stringify(commandResult) + JSON.stringify(responses.map(call => call.body));
    assert.equal(answer.includes("This command is not available yet."), false, item.path);
    assert.equal(answer.includes("This gear command is not available."), false, item.path);

    if (item.path === "craft order") assert.ok(answer.includes("No shared guild scan lists that recipe."), answer);

    if (["events create", "events browse", "raid signup", "officer raid create"].includes(item.path)) {
      assert.equal(commandResult.type, 4, "The website path is the first private reply while the Activity is disabled.");
      const launch = decodeLaunchData(commandResult.data);

      assert.equal(launch.components[0]?.components[0]?.url, new URL("/events", at.url).href);
    }

    if (item.path === "officer events launcher") {
      assert.equal(commandResult.type, 5, "The first reply defers the preview.");
      assert.equal(decodePrivateFlags(commandResult.data).flags, 64);
      const patches = responses.filter(call => call.method === "PATCH");
      assert.ok(patches.length > 0, "The preview edits the private reply.");
      assert.equal(patches.at(-1)?.status, 200, "Discord accepts the preview reply.");
      const preview = decodePreview(patches.at(-1)?.body);
      assert.match(preview.content, /^Preview for #lfg\./u);
      const buttons = preview.components.flatMap(row => row.components);
      const organize = buttons.find(button => button.label === "Organize a run");
      assert.equal(organize?.style, 1);
      assert.ok(organize?.custom_id);
      assert.deepEqual(buttons.find(button => button.label === "Open events"), { type: 2, style: 5, label: "Open events", url: new URL("/events", at.url).href });
      const confirm = buttons.find(button => button.label === "Post in #lfg");
      assert.equal(confirm?.style, 1);
      assert.ok(confirm?.custom_id);
      assert.equal((await calls()).filter(call => call.method === "POST" && call.path === `/api/v10/channels/${lfg.id}/messages`).length, 0, "The preview sends no channel post.");
    }

    if (item.path === "away") assert.ok(answer.includes("Away notice") && answer.includes(`From: ${new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "long", month: "long", day: "numeric" }).format(new Date(`${day("2026-09-23")}T00:00:00Z`))}`) && !answer.includes("Draft by assistant"), answer);

    if (item.path === "me character set") assert.ok(answer.includes("Gamma Alt — Warrior · Arms · Melee DPS"), answer);

    if (item.path === "me professions") assert.equal(commandResult.type, 9, "one character, so the form is the first reply");

    if (item.path === "officer professions report") assert.ok(answer.includes("Profession plans"), answer);

    if (item.path === "officer loot record") assert.ok(answer.includes("Loot saved."), answer);

    if (item.path === "officer professions post") assert.ok(answer.includes("Preview for <#300000000000000003>") && !answer.includes("Posting the"), answer);
  }
});

step(PROFESSION_PLAN, async () => {
  const { query } = at;
  const planModal = async (index: number) => decodePlanModal(await (await signedRequest(at, commandBody({ path: "me professions", actor: raider }, index))).json());
  let submitted = 0;

  const submit = (customId: string, token: string, answers: Readonly<Record<string, readonly string[]>>) => signedRequest(at, JSON.stringify({
    id: `91000000000000${String(++submitted).padStart(3, "0")}`, type: 5, application_id: applicationId, guild_id: guildId, channel_id: "1549178922602594564", token, member: { user: { id: raider } },
    data: { custom_id: customId, components: Object.entries(answers).map(([id, values]) => ({ type: 18, component: { type: 3, custom_id: id, values } })) },
  }));

  const replied = (token: string, text: string) => waitFor(async () => (await at.calls()).some((call) => call.method === "PATCH" && call.path.includes(`/${token}/`) && String(call.body?.content).includes(text)), text);

  try {
    const opened = await planModal(95);
    assert.ok(opened.data.custom_id.includes(":professions:save:2_0:"), "the seeded main, no plan yet");
    assert.equal((await submit(opened.data.custom_id, "local-professions-save", { primary: ["alchemy", "herbalism"], secondary: ["cooking"], status: ["tentative"], flexible: ["yes"] })).status, 200);
    await replied("local-professions-save", "Saved. **Raider Main:** Alchemy + Herbalism (tentative). Secondary: Cooking. Would switch to cover a gap.");
    assert.deepEqual((await query("SELECT status, flexible, revision FROM profession_plans WHERE character_id = 2"))[0], { status: "tentative", flexible: 1, revision: 1 });

    const again = await planModal(97);
    assert.ok(again.data.custom_id.includes(":professions:save:2_1:"), "the form carries the saved revision");
    const preselected = again.data.components.map((label) => [label.component.custom_id, label.component.options.filter((option) => option.default === true).map((option) => option.value)]);
    assert.deepEqual(preselected, [["primary", ["alchemy", "herbalism"]], ["secondary", ["cooking"]], ["status", ["tentative"]], ["flexible", ["yes"]]]);
    assert.equal((await submit(opened.data.custom_id, "local-professions-stale", { primary: ["mining"], secondary: [], status: ["confirmed"], flexible: ["no"] })).status, 200);
    await replied("local-professions-stale", "changed after you opened the form");
    assert.equal((await submit(again.data.custom_id, "local-professions-edit", { primary: ["tailoring", "undecided"], secondary: [], status: ["confirmed"], flexible: ["no"] })).status, 200);
    await replied("local-professions-edit", "Updated. **Raider Main:** Tailoring + Undecided (confirmed). Secondary: none. Keeping this plan.");
    assert.deepEqual((await query("SELECT profession FROM profession_plan_entries WHERE character_id = 2 ORDER BY profession")).map((row) => row.profession), ["tailoring", "undecided"]);

    await runCommand(at, { path: "officer professions report", actor: officer }, 96);
    await replied("local-command-96", "\n1 undecided · 0 willing to switch\n");
  } finally {
    await query("DELETE FROM profession_plan_entries WHERE character_id = 2");
    await query("DELETE FROM profession_plans WHERE character_id = 2");
  }
});

step(MEMBER_ROLES, async () => {
  await memberRoleScenario(at, at.fakeUrl);
  await roleReconciliationScenario(at, at.fakeUrl);
});

step(AUTOCOMPLETE, async () => {
  const start = new Date(Date.now() + 7 * 86_400_000);
  const end = new Date(start.getTime() + 2 * 3_600_000);
  await at.query("INSERT INTO raids (id, starts_at, ends_at, instance, size, is_optional, status, title) VALUES (101, ?, ?, 'Autocomplete Instance', 20, 0, 'planned', 'Autocomplete Raid')", [start.toISOString(), end.toISOString()]);

  try {
    const suggest = await signedRequest(at, JSON.stringify({
      id: "700000000000000001", type: 4, application_id: applicationId, guild_id: guildId, token: "local-autocomplete",
      member: { user: { id: raider } },
      data: { name: "raid", options: [{ type: 1, name: "withdraw", options: [{ type: 3, name: "raid", value: "", focused: true }] }] },
    }));

    const suggested = decodeSuggested(await suggest.json());
    assert.ok(suggested.data.choices.some((raid) => raid.value === "101"), "the next raids are suggested");
    assert.ok(suggested.data.choices.every((raid) => /^\d+$/u.test(raid.value) && raid.name.includes(" · ")), JSON.stringify(suggested));
  } finally {
    await at.query("DELETE FROM raids WHERE id = 101");
  }
});

step(PREP_DRAFT, async () => {
  const { query, calls } = at;
  await waitForQueuedJob(at, async () => (await query("SELECT status FROM prep_ai_drafts WHERE raid_id = 2 ORDER BY created_at DESC LIMIT 1"))[0]?.status === "ready", "prep draft Workflow");
  const leadershipPost = (await calls()).find((call) => call.method === "POST" && call.path === "/api/v10/channels/300000000000000006/messages");
  assert.ok(leadershipPost?.body?.content?.includes("Draft by assistant"), "prep draft post");
  assert.ok(leadershipPost?.body.embeds?.[0]?.description?.includes("Boss One"));
  const controls: { label: string; custom_id: string }[] | undefined = leadershipPost?.body.components?.[0]?.components;
  const approveId = controls?.find((control) => control.label === "Approve")?.custom_id;
  const editId = controls?.find((control) => control.label === "Edit")?.custom_id;
  assert.ok(approveId && editId);

  const componentBody = (actor: string, customId: string, token: string, id: string, values?: readonly string[]) => JSON.stringify({ id, type: 3, application_id: applicationId, guild_id: guildId,
    channel_id: "300000000000000006", token, member: { user: { id: actor } }, data: { custom_id: customId, values } });

  const refused = await signedRequest(at, componentBody(raider, approveId, "local-prep-refused", "800000000000000001"));
  assert.equal((await refused.json()).type, 5);
  await waitFor(async () => (await calls()).some((call) => call.path.includes("/webhooks/") && call.path.includes("local-prep-refused")), "prep refusal");
  assert.equal((await query("SELECT status FROM prep_ai_drafts WHERE raid_id = 2"))[0]?.status, "ready");

  const edit = await signedRequest(at, componentBody(officer, editId, "local-prep-edit", "800000000000000002"));
  const editResult = await edit.json();
  assert.equal(editResult.type, 4);
  const menu = editResult.data?.components?.[0]?.components?.[0];
  const notes = menu?.options?.find((option: { label: string; description: string }) => option.label === "Edit notes" && option.description === "Boss One");
  assert.ok(menu?.custom_id && notes, JSON.stringify(editResult));
  const modal = await (await signedRequest(at, componentBody(officer, menu.custom_id, "local-prep-notes", "800000000000000005", [notes.value]))).json();
  assert.equal(modal.type, 9);
  assert.equal(modal.data?.title, "Notes · Boss One");

  await query("INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at) VALUES (?, ?, ?, ?, ?)", [raider, day("2026-09-22"), day("2026-09-22"), "work", `${day("2026-09-22")}T18:00:00Z`]);
  const stale = await signedRequest(at, componentBody(officer, approveId, "local-prep-stale", "800000000000000004"));
  assert.equal((await stale.json()).type, 5);
  await waitFor(async () => (await calls()).some((call) => call.path.includes("local-prep-stale") && call.body?.content?.includes("away notices changed")), "stale prep refusal");
  assert.equal((await query("SELECT status FROM prep_ai_drafts WHERE raid_id = 2"))[0]?.status, "ready");
  await query("DELETE FROM absences WHERE member_id = ? AND from_date = ?", [raider, day("2026-09-22")]);

  const seededBossMessage = [{
    id: "500000000000000003", channel_id: "300000000000000004", guild_id: guildId,
    author: { id: applicationId, username: "Tiger Team" }, type: 0,
    content: "PREP · Boss One", timestamp: `${day("2026-09-22")}T18:00:00.000Z`, edited_timestamp: null,
  }];

  assert.equal((await fetch(`${at.fakeUrl}/__channel-context`, { method: "POST", body: JSON.stringify(seededBossMessage) })).status, 204);

  try {
    const approve = await signedRequest(at, componentBody(officer, approveId, "local-prep-approve", "800000000000000003"));
    assert.equal((await approve.json()).type, 5);
    let approvalReply: Call | undefined;
    await waitFor(async () => {
      approvalReply = (await calls()).find((call) => call.method === "PATCH" && call.path.includes("/local-prep-approve/") && call.status === 200);

      return approvalReply !== undefined;
    }, "prep approval reply");
    assert.match(String(approvalReply?.body?.content ?? ""), /^Approved prep brief:/u, JSON.stringify(approvalReply?.body));
    assert.equal((await query("SELECT status FROM prep_ai_drafts WHERE raid_id = 2"))[0]?.status, "approved");
    const afterApprove = await calls();
    assert.ok(afterApprove.some((call) => call.method === "GET" && call.path === "/api/v10/channels/300000000000000004/messages/500000000000000003" && call.status === 200));
    assert.ok(afterApprove.some((call) => call.method === "PATCH" && call.path === "/api/v10/channels/300000000000000004/messages/500000000000000004" && call.body?.embeds?.[0]?.description?.includes("Draft by assistant")));
    assert.ok(afterApprove.some((call) => call.method === "PATCH" && call.path === "/api/v10/channels/300000000000000004/messages/500000000000000003"));
  } finally {
    assert.equal((await fetch(`${at.fakeUrl}/__channel-context`, { method: "POST", body: "[]" })).status, 204);
  }
});

step(COMMAND_RECORDS, async () => {
  const { query, calls } = at;
  assert.equal((await query("SELECT COUNT(*) AS count FROM raid_roster_proposals WHERE raid_id = 1 AND status = 'draft'"))[0]?.count, 1);
  assert.equal((await query("SELECT status FROM raids WHERE id = 1"))[0]?.status, "cancelled");
  assert.equal((await query("SELECT status FROM attendance WHERE raid_id = 2 AND member_id = '400000000000000003'"))[0]?.status, "present");
  assert.equal((await query("SELECT COUNT(*) AS count FROM loot WHERE raid_id = 3"))[0]?.count, 1);
  assert.equal((await query("SELECT COUNT(*) AS count FROM trial_reviews WHERE member_id = '400000000000000004'"))[0]?.count, 1);
  assert.equal((await query("SELECT rank FROM members WHERE id = '400000000000000006'"))[0]?.rank, "officer");
  await runCommand(at, { path: "officer members rank", actor: officer, values: { member: trial, rank: "raider" } }, 90);
  await waitFor(async () => (await query("SELECT rank FROM members WHERE id = ?", [trial]))[0]?.rank === "raider", "an officer promotes a trial to raider");
  const afterCommands = await calls();
  const retryCalls = afterCommands.filter(call => call.path.includes(`/${STAGE_RETRY_TOKEN}/`) && call.method === "PATCH");

  assert.deepEqual(retryCalls.map(call => call.status), [429, 200]);
});

step(APPLICATIONS, async () => {
  const { url, query, calls } = at;
  const applicationStart = (await calls()).at(-1)?.seq ?? 0;
  const applicationCalls = async () => (await calls()).filter((call) => call.seq > applicationStart);
  await queueReady;
  await runApplication(at, url);
  await waitFor(async () => (await applicationCalls()).some((call) => call.method === "POST" && call.path === `/api/v10/channels/${APPLICATIONS_CHANNEL}/messages`), "application card");
  assert.equal((await query("SELECT status FROM applications ORDER BY id DESC LIMIT 1"))[0]?.status, "open");
  assert.ok((await applicationCalls()).some((call) => call.path === "/api/v10/oauth2/token"));
  assert.ok((await applicationCalls()).some((call) => call.path === "/api/v10/users/@me"));
  await waitFor(async () => (await applicationCalls()).some((call) => call.status === 403 && call.path === "/api/v10/users/@me/channels"), "Discord DM refusal");
  await waitFor(async () => (await query("SELECT applicant_dm_status FROM applications ORDER BY id DESC LIMIT 1"))[0]?.applicant_dm_status === "refused", "DM refusal recorded");

  await officerFlow(at, at.fakeUrl, "500000000000000001");

  const unjoined = "500000000000000099";
  assert.equal((await fetch(`${at.fakeUrl}/__oauth-user`, { method: "POST", body: unjoined })).status, 204);
  await runApplication(at, url);
  await waitFor(async () => (await calls()).some((call) => call.status === 404 && call.path.endsWith(`/members/${unjoined}`)), "Discord member 404");
  await waitFor(async () => (await query("SELECT status FROM applications WHERE discord_user_id = ?", [unjoined]))[0]?.status === "awaiting_join", "unjoined application");
  await archiveOpen(at, unjoined);
  await archiveDecided(at, "500000000000000001");
});

step(RAID_CRON, async () => {
  await queueReady;
  const { query, calls } = at;

  if (shard === "mentions") await query("UPDATE raids SET status = 'cancelled' WHERE id = 1 AND status = 'planned'");

  const raidJobs = async (kind: string) => (await query("SELECT COUNT(*) AS count FROM jobs WHERE kind = ? AND json_extract(payload, '$.raid_id') = ? AND state = 'done'", [kind, CRON_RAID]))[0]?.count;
  const iso = (ms: number) => new Date(ms).toISOString();

  const reminderTick = at.fullTick().getTime();
  await query("INSERT INTO raids (id, starts_at, ends_at, instance, size, is_optional, status, title) VALUES (?, ?, ?, 'Test Instance', 20, 0, 'planned', 'Raid Night E2E')", [CRON_RAID, iso(reminderTick + 5 * MINUTES), iso(reminderTick + 125 * MINUTES)]);
  await at.scheduled(iso(reminderTick));
  await waitForQueuedJob(at, async () => await raidJobs("raid_reminder") === 1, "raid reminder job");

  const cardTick = at.fullTick().getTime();
  const cardStart = Math.floor((Date.now() + cardTick) / 2);
  await query("UPDATE raids SET starts_at = ?, ends_at = ? WHERE id = ?", [iso(cardStart), iso(cardStart + 120 * MINUTES), CRON_RAID]);
  await at.scheduled(iso(cardTick));
  await waitForQueuedJob(at, async () => await raidJobs("raid_card") === 1, "raid card job");

  const lastPullTick = at.fullTick().getTime();
  const lastPullEnd = lastPullTick + 1 * MINUTES;
  await query("UPDATE raids SET starts_at = ?, ends_at = ? WHERE id = ?", [iso(lastPullEnd - 120 * MINUTES), iso(lastPullEnd), CRON_RAID]);
  await at.scheduled(iso(lastPullTick));
  await waitForQueuedJob(at, async () => await raidJobs("raid_last_pull") === 1, "raid last pull job");

  const threadTick = at.fullTick().getTime();
  const threadEnd = Date.now() - 10 * MINUTES;
  await query("UPDATE raids SET starts_at = ?, ends_at = ? WHERE id = ?", [iso(threadEnd - 120 * MINUTES), iso(threadEnd), CRON_RAID]);
  await at.scheduled(iso(threadTick));
  await waitForQueuedJob(at, async () => await raidJobs("raid_thread") === 1, "raid thread job");
  assert.ok(Predicate.isString((await query("SELECT discord_thread FROM raids WHERE id = ?", [CRON_RAID]))[0]?.discord_thread));

  const raidPosts = (await calls()).filter((call) => call.method === "POST" && call.path.includes("/channels/1549178922602594564/messages"));
  assert.ok(raidPosts.some((call) => call.body?.content?.includes("Raid in 30 minutes")));
  assert.ok(raidPosts.some((call) => call.body?.embeds?.[0]?.title?.includes(`raid #${CRON_RAID}`)));
  assert.ok(raidPosts.some((call) => call.body?.content?.includes("Last pull window")));
});

step(PATCHBOT, async () => {
  const { query, calls } = at;
  await at.sql([
    { sql: "DELETE FROM patchbot_items" },
    { sql: "UPDATE patchbot_state SET initialized_at = NULL, backfilled_at = ?, last_poll_slot = -1, lease_token = NULL, lease_until = 0", params: [cronTime("00:00:00.000Z")] },
    { sql: "UPDATE patchbot_sources SET initialized_at = NULL, last_success_at = ?", params: [cronTime("00:00:00.000Z")] },
  ]);
  const patchbotStart = (await calls()).at(-1)?.seq ?? 0;
  const patchbotCalls = async () => (await calls()).filter(call => call.seq > patchbotStart);

  const setFeed = async (xml: string, source = "") => {
    const response = await fetch(`${at.fakeUrl}/__patchbot-feed${source}`, { method: "POST", body: JSON.stringify({ xml }) });

    assert.equal(response.status, 204);
  };

  await setFeed(feed(feedItem(1, "Forever", cronTime("04:00:00Z"))));
  await setFeed(icyList(icyPost(7, [2910], cronTime("04:00:00"))), "/icy-veins");
  await at.scheduled(cronTime("04:30:00Z"));
  assert.equal((await query("SELECT state FROM patchbot_items WHERE id = '1'"))[0]?.state, "skipped");
  assert.equal((await query("SELECT state FROM patchbot_items WHERE id = 'icy-7'"))[0]?.state, "skipped");
  await setFeed(feed(feedItem(1), feedItem(2, "Forever", cronTime("04:40:00Z"), "Forever news"), feedItem(3, "WoW", cronTime("04:40:00Z"))));
  await setFeed(icyList(icyPost(7, [2910], cronTime("04:00:00")), icyPost(8, [2910], cronTime("04:41:00"), "icy-new"), icyPost(9, [7], cronTime("04:42:00"))), "/icy-veins");
  await at.scheduled(cronTime("04:55:00Z"));
  await at.scheduled(cronTime("05:00:00Z"));
  await at.scheduled(cronTime("05:00:00Z"));
  const threadIds = new Set((await query(`SELECT thread_id FROM forever_news_days WHERE thread_id IS NOT NULL`)).map(row => String(row.thread_id)));
  const patchbotPosts = (await patchbotCalls()).filter(call => call.method === "POST" && [...threadIds].some(id => call.path === `/api/v10/channels/${id}/messages`));

  assert.ok(threadIds.size >= 1, "the news day thread opened");
  assert.equal(patchbotPosts.length, 2);
  assert.deepEqual(patchbotPosts.map(post => post.body?.embeds?.[0]?.title), ["Forever news", "Forever – news & more"]);
  assert.equal((await patchbotCalls()).filter(call => call.path === "/__patchbot-feed").length, 2);
  assert.equal((await patchbotCalls()).filter(call => call.path === "/__patchbot-feed/icy-veins").length, 2);
  assert.equal((await query("SELECT state FROM patchbot_items WHERE id = '2'"))[0]?.state, "posted");
});

step(SEAT_BOARD, () => seatBoardScenario(at));

step(FUNNEL, () => funnelReportScenario(at));

