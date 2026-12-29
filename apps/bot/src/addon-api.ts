import { readStreamBytes } from "@tiger/core/bounded-stream";
import { sha256Hex } from "@tiger/core/crypto";
import { benchNights, lockouts, shareLockouts, stampBench } from "./addon-raids.ts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { looseStruct, positiveInt, strictFields } from "@tiger/core/schema";
import { bearer, clientAddress, etagMatches, limited, PRIVATE_NO_STORE_HEADERS, refusal, reply } from "./addon-http.ts";
import { JobsStore, type JobClaimListener, type JobRecord } from "./stores/jobs-store.ts";
import { logEffectRecovery, recoverEffectVoid } from "./background-failures.ts";
import { craftCharacters } from "./domain/addon-crafts.ts";
import { diagnosticsLimit, MAX_DIAGNOSTICS_BYTES, parseDiagnosticsBody, recordDiagnostics } from "./domain/addon-diagnostics.ts";
import {
  ackedSeq,
  allowInstallForget,
  allowInstallPoll,
  allowInstallStart,
  allowLinkAttempt,
  allowLinkPoll,
  allowLinkStart,
  authenticateAddonDevice,
  authenticateAddonUpdateKey,
  countAddonAddress,
  countAddonMember,
  forgetUpdateKey,
  importLegendaryRaid as importLegendaryRaidRecord,
  installOwner,
  isInstallId,
  latestInstall,
  parseAddonJson,
  parseCraftSyncBody,
  parseLinkBody,
  parseLinkPollBody,
  parseLinkStartBody,
  parseSyncBody,
  pollInstallRequest,
  pollLinkRequest,
  readAddonState,
  redeemLinkCode,
  startInstallRequest,
  startLinkRequest,
  storeAddonEvents,
  syncAddonCrafts,
  type AddonDevice,
  type StateOptions,
  type CraftSnapshotBucket,
  type SyncBodyResult,
} from "./domain/addon-sync.ts";
import { parseScanBody, type AddonJson } from "./stores/addon-wire.ts";
import { dueAt, dueRaids, settle } from "./domain/addon-settlement.ts";
import {
  parseWorkOrderAction, parseWorkOrderCreate, WorkOrderStore,
  type CatalogRecipe, type WorkOrderAction, type WorkOrderActionResult, type WorkOrderRefusal,
} from "./stores/work-order-store.ts";
import { raidCrewOf, takeRaidSnapshots } from "./domain/raid-snapshot.ts";
import { CREW_NAMES, type CrewSlug } from "@tiger/core/crews";
import { queueChannelMessage, queueDirectMessage } from "./raid-post-queue.ts";
import { officersChannel, type DiscordFetch } from "@tiger/core/discord";
import { handleStrategiesRequest } from "./addon-strategies.ts";
import { bounties, bossReady, bountyAction, changeSpec, deposit, guildBank } from "./addon-actions.ts";
import { news, syncBundle } from "./addon-bundle.ts";
import { coaching, type CoachEnv } from "./addon-coach.ts";
import type { RequestEnv } from "./bot-requests.ts";
import { AuctionHouse } from "./cartridges/auction-house/service.ts";
import type { BotOperation } from "./operation-layer.ts";
import { handleLedgerRequest } from "./addon-ledger.ts";
import { processStrategyEdits } from "./addon-strategy-edits.ts";
import { processGuildRosters } from "./guild-roster.ts";
import { handleCalendarRequest, pruneCalendarCommands, type CalendarEnv } from "./addon-calendar.ts";
import { failureCode, reportDefect } from "./background-failures.ts";
import type { CraftStore } from "./stores/craft-store.ts";
import { D1Failed, tryD1 } from "./stores/d1.ts";
import type { AddonCalendarStore } from "./stores/addon-calendar-store.ts";
import type { AddonDiagnosticsStore } from "./stores/addon-diagnostics-store.ts";
import type { AddonSettlementStore } from "./stores/addon-settlement-store.ts";
import { AddonStore } from "./stores/addon-store.ts";
import { AddonSyncStore } from "./stores/addon-sync-store.ts";
import type { ApprovalStore } from "./stores/approval-store.ts";
import { type BotStores } from "./stores/layers.ts";
import type { LegendaryEvidenceStore } from "./stores/legendary-evidence-store.ts";
import type { LegendaryPositionsStore } from "./stores/legendary-positions-store.ts";
import type { LegendaryReconciliationStore } from "./stores/legendary-reconciliation-store.ts";
import type { LegendarySnapshotStore } from "./stores/legendary-snapshot-store.ts";
import type { LootRecordsStore } from "./stores/loot-records-store.ts";
import type { MemberKeyStore } from "./stores/member-key-store.ts";
import type { QmItemsStore } from "./stores/qm-items-store.ts";
import type { QuartermasterStore } from "./stores/quartermaster-store.ts";
import type { RaidSnapshotStore } from "./stores/raid-snapshot-store.ts";
import type { RosterNameStore } from "./stores/roster-name-store.ts";
import type { StrategyAccessStore } from "./stores/strategy-access-store.ts";
import type { StrategyStore } from "./stores/strategy-store.ts";
import { CharacterGearStore } from "./stores/character-gear-store.ts";
import { TalentStore } from "./stores/talent-store.ts";

type AddonStores = AddonCalendarStore | AddonSettlementStore | AddonStore | AddonSyncStore | ApprovalStore | QmItemsStore | QuartermasterStore | RaidSnapshotStore | LegendaryEvidenceStore | LegendaryPositionsStore | LegendaryReconciliationStore | LegendarySnapshotStore | LootRecordsStore | MemberKeyStore | RosterNameStore | CraftStore | TalentStore | JobsStore | WorkOrderStore | StrategyAccessStore | StrategyStore;

export type AddonServicesEnv = Omit<AddonEnv, "DB">;

const tryAddon = <A>(operation: string, thunk: () => Promise<A>): Effect.Effect<A, D1Failed> =>
  tryD1(`addon-api.${operation}`, thunk);

const MAX_BODY_BYTES = 262_144;

const SETTLEMENT_KIND = "addon_settlement";

const SYSTEM_ACTOR = { member_id: "addon-settlement" } as const;

const decodeSettlementPayload = Schema.decodeUnknownOption(Schema.Struct({ raid_id: positiveInt }));

export interface AddonEnv extends CoachEnv, Omit<CalendarEnv, "DB" | "FORM_SECRET" | "DISCORD_BOT_TOKEN" | "DISCORD_GUILD_ID"> {
  readonly DISCORD_LFG_CHANNEL_ID?: string | undefined;
  readonly AH_FILES?: RequestEnv["AH_FILES"] | undefined;
  readonly CRAFT_FILES?: CraftSnapshotBucket | undefined;
  readonly JOBS: { send(input: { readonly id: string }, options?: { delaySeconds: number }): Promise<void> };
  readonly DISCORD_OFFICERS_CHANNEL_ID?: string;
  readonly DISCORD_RAID_CHANNEL_ID?: string;
  readonly PUBLIC_SITE_ORIGIN?: string;
  readonly DISCORD_BOT_TOKEN?: string;
  readonly DISCORD_APPLICATION_ID?: string;
  readonly DISCORD_GUILD_ID?: string;
  readonly FORM_SECRET?: string;
}

const UTF8_ENCODER = new TextEncoder();

async function weakOrStrongEtag(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return `"${await sha256Hex(bytes, 16)}"`;
}

export async function replyWithEtag<Value>(request: Request, value: Value, etagValue: Value = value): Promise<Response> {
  const etagBytes = UTF8_ENCODER.encode(JSON.stringify(etagValue));
  const etag = await weakOrStrongEtag(etagBytes);
  const headers = { ...PRIVATE_NO_STORE_HEADERS, ETag: etag };

  if (etagMatches(request.headers.get("If-None-Match"), etag)) return new Response(null, { status: 304, headers });

  const bytes = etagValue === value ? etagBytes : UTF8_ENCODER.encode(JSON.stringify(value));

  return new Response(bytes, { status: 200, headers: { ...headers, "Content-Type": "application/json" } });
}

async function readJson(request: Request, limit = MAX_BODY_BYTES): Promise<{ readonly ok: true; readonly value: AddonJson; readonly bytes: number } | { readonly ok: false; readonly tooLarge: boolean }> {
  const encoding = request.headers.get("Content-Encoding")?.trim().toLowerCase();

  if (encoding !== undefined && encoding !== "" && encoding !== "identity" && encoding !== "gzip") return { ok: false, tooLarge: false };
  const rawBody = request.body;

  if (rawBody === null) return { ok: false, tooLarge: false };
  const stream = encoding === "gzip" ? rawBody.pipeThrough(new DecompressionStream("gzip")) : rawBody;

  try {
    const bytes = await readStreamBytes(stream, limit);

    if (bytes === null) return { ok: false, tooLarge: true };

    return { ok: true, value: parseAddonJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes)), bytes: bytes.byteLength };
  } catch {
    return { ok: false, tooLarge: false };
  }
}

export function settleRaidsNow(
  env: Omit<AddonServicesEnv, "JOBS"> & { readonly JOBS?: AddonEnv["JOBS"] | undefined },
  raidIds: readonly number[],
  now: string,
  key?: string,
): Effect.Effect<void, D1Failed, JobsStore> {
  if (env.JOBS === undefined || raidIds.length === 0) return Effect.void;
  const settlementKey = key === undefined ? `season-${Math.floor(Date.parse(now) / 1_000)}` : `season-call:${key}`;
  const queueEnv: AddonServicesEnv = { ...env, JOBS: env.JOBS };

  return Effect.gen(function* () {
    for (const raidId of raidIds) yield* startSettlement(queueEnv, raidId, settlementKey, now);
  });
}

function startSettlement(env: AddonServicesEnv, raidId: number, key: string, now: string): Effect.Effect<void, D1Failed, JobsStore> {
  return Effect.gen(function* () {
    const jobs = yield* JobsStore;
    const id = `addon-settle:${raidId}:${key}`;

    const claimedId = yield* jobs.claimSettlement({
      id, kind: SETTLEMENT_KIND, payload: JSON.stringify({ raid_id: raidId }), now,
    });

    if (claimedId === null) return;

    yield* tryAddon("sendSettlement", () => env.JOBS.send({ id: claimedId })).pipe(
      Effect.catch(error => recoverEffectVoid(
        "addon_api_recovery",
        "release_settlement_dispatch",
        jobs.releaseDispatch(SYSTEM_ACTOR, { id: claimedId, attempt: 0, reserved_at: now, updated_at: now }),
      ).pipe(
        Effect.andThen(Effect.fail(error)),
      )),
    );
  });
}

function link(request: Request, now: string): Effect.Effect<Response, D1Failed, AddonSyncStore> {
  return Effect.gen(function* () {
    if (!(yield* allowLinkAttempt(request.headers.get("CF-Connecting-IP") ?? "unknown", now))) return refusal("too_many_requests", 429);
    const body = yield* tryAddon("readJson", () => readJson(request));
    const parsed = body.ok ? parseLinkBody(body.value) : null;

    if (parsed === null) return refusal("bad_request", body.ok || !body.tooLarge ? 400 : 413);
    const result = yield* redeemLinkCode(parsed.code, parsed.installName, now);

    if (result.outcome === "ok") return reply({ token: result.token, member: result.member });

    return refusal("bad_code", 400);
  });
}

const SCAN_SERVICES = { crafts: "craft", talents: "talent", gear: "gear" } as const;

function syncFailure(event: string, cause: Cause.Cause<D1Failed>) {
  if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
  const error = Cause.findErrorOption(cause);

  return Effect.map(reportDefect(event, cause), () => {
    if (Option.isSome(error)) console.error(JSON.stringify({ event, outcome: "failure", operation: error.value.operation, failure: failureCode(error.value.cause) }));

    return refusal("retryable", 503);
  });
}

function syncMemberScans(request: Request, env: AddonServicesEnv, clock: () => string, kind: keyof typeof SCAN_SERVICES): Effect.Effect<Response, never, AddonSyncStore | CharacterGearStore | CraftStore | MemberKeyStore | TalentStore> {
  const service = SCAN_SERVICES[kind];

  return Effect.gen(function* () {
    const now = clock();
    const time = kind === "crafts" ? () => now : clock;
    const addressRetry = yield* countAddonAddress(service, clientAddress(request), now);

    if (addressRetry !== null) return limited(addressRetry);
    const key = bearer(request);
    const member = key === null ? null : yield* authenticateAddonUpdateKey(key, time());

    if (member === null) return refusal("unauthorized", 401);
    const memberRetry = yield* countAddonMember(service, member.memberId, time());

    if (memberRetry !== null) return limited(memberRetry);
    const body = yield* tryAddon("readJson", () => readJson(request));

    if (!body.ok) return refusal(body.tooLarge ? "too_large" : "bad_request", body.tooLarge ? 413 : 400);

    if (kind !== "crafts") {
      const observations = parseScanBody(body.value);

      if (observations === null) return refusal("bad_request", 400);
      const received = clock();
      const nowSeconds = Math.floor(Date.parse(received) / 1000);

      const results = kind === "talents"
        ? yield* Effect.flatMap(TalentStore, scans => scans.applyMember(member, observations, nowSeconds, received))
        : yield* Effect.flatMap(CharacterGearStore, scans => scans.applyMember(member, observations, nowSeconds, received));

      return results === null ? refusal("unauthorized", 401) : reply({ results });
    }

    const parsed = parseCraftSyncBody(body.value);

    if (parsed === null) return refusal("bad_request", 400);
    const result = yield* syncAddonCrafts(env.CRAFT_FILES, member, parsed, clock());

    return result === null ? refusal("unauthorized", 401) : reply(result);
  }).pipe(Effect.catchCause(cause => syncFailure("addon_member_scans", cause)));
}

function syncDiagnostics(request: Request, clock: () => string): Effect.Effect<Response, never, AddonDiagnosticsStore | AddonSyncStore> {
  return Effect.gen(function* () {
    const addressRetry = yield* countAddonAddress("diagnostic", clientAddress(request), clock());

    if (addressRetry !== null) return limited(addressRetry);
    const key = bearer(request);
    const device = key === null ? null : yield* authenticateAddonDevice(key);

    if (device?.outcome === "not_allowed") return refusal("not_allowed", 403);
    const member = device?.outcome === "ok" ? device.device : key === null ? null : yield* authenticateAddonUpdateKey(key, clock());

    if (member === null) return refusal("unauthorized", 401);
    const memberRetry = yield* countAddonMember("diagnostic", member.memberId, clock());

    if (memberRetry !== null) return limited(memberRetry);
    const body = yield* tryAddon("readJson", () => readJson(request, MAX_DIAGNOSTICS_BYTES));

    if (!body.ok) return refusal(body.tooLarge ? "too_large" : "bad_request", body.tooLarge ? 413 : 400);

    if (body.bytes > diagnosticsLimit(body.value)) return refusal("too_large", 413);
    const parsed = parseDiagnosticsBody(body.value);

    if (parsed === null) return refusal("bad_request", 400);
    const kind = device?.outcome === "ok" ? "officer" : "member";

    if (parsed.uploader !== undefined && parsed.uploader.kind !== kind) return refusal("bad_request", 400);
    yield* recordDiagnostics(parsed, clock(), kind);

    return reply({ ok: true });
  }).pipe(Effect.catchCause(cause => syncFailure("addon_diagnostics_sync", cause)));
}

const ORDER_STATUS: Readonly<Record<WorkOrderRefusal, number>> = {
  not_a_member: 403,
  target_not_a_member: 400,
  cannot_target_self: 400,
  recipe_not_found: 404,
  recipe_ambiguous: 409,
  key_conflict: 409,
  unknown_order: 404,
  not_visible: 404,
  stale: 409,
  already_claimed: 409,
  cannot_claim_own: 403,
  not_the_crafter: 403,
  not_the_requester: 403,
  wrong_state: 409,
};

function orderRefusal(reason: WorkOrderRefusal, candidates?: readonly CatalogRecipe[]): Response {
  return candidates === undefined ? reply({ error: reason }, ORDER_STATUS[reason]) : reply({ error: reason, candidates }, ORDER_STATUS[reason]);
}

function orderReply(result: WorkOrderActionResult): Response {
  return result.outcome === "ok" ? reply({ order: result.order }) : orderRefusal(result.reason);
}

interface OrderMemberAuth {
  readonly memberId: string;
  readonly keyHash: string;
}

function updateKeyStillLive(auth: OrderMemberAuth): Effect.Effect<boolean, D1Failed, AddonSyncStore> {
  return Effect.map(
    Effect.flatMap(AddonSyncStore, store => store.readUpdateKey(auth.keyHash)),
    row => row?.member_id === auth.memberId,
  );
}

function orderMember(request: Request, now: string): Effect.Effect<{ readonly response: Response } | OrderMemberAuth, D1Failed, AddonSyncStore> {
  return Effect.gen(function* () {
    const addressRetry = yield* countAddonAddress("order", clientAddress(request), now);

    if (addressRetry !== null) return { response: limited(addressRetry) } as const;

    const key = bearer(request);
    const member = key === null ? null : yield* authenticateAddonUpdateKey(key, now);

    if (member === null) return { response: refusal("unauthorized", 401) } as const;

    const memberRetry = yield* countAddonMember("order", member.memberId, now);

    if (memberRetry !== null) return { response: limited(memberRetry) } as const;

    return { memberId: member.memberId, keyHash: member.keyHash } as const;
  });
}

function readJsonOrRefuse(request: Request, limit = MAX_BODY_BYTES): Effect.Effect<{ readonly response: Response } | { readonly value: AddonJson; readonly bytes: number }, D1Failed> {
  return Effect.map(tryAddon("readJson", () => readJson(request, limit)), body =>
    body.ok ? { value: body.value, bytes: body.bytes } : { response: refusal(body.tooLarge ? "too_large" : "bad_request", body.tooLarge ? 413 : 400) });
}

function withOrderBody<Value, R>(
  request: Request,
  now: string,
  parse: (body: AddonJson) => Value | null,
  run: (auth: OrderMemberAuth, value: Value) => Effect.Effect<Response, D1Failed, R>,
): Effect.Effect<Response, D1Failed, AddonSyncStore | R> {
  return Effect.gen(function* () {
    const auth = yield* orderMember(request, now);

    if ("response" in auth) return auth.response;
    const body = yield* readJsonOrRefuse(request);

    if ("response" in body) return body.response;

    if (!(yield* updateKeyStillLive(auth))) return refusal("unauthorized", 401);
    const value = parse(body.value);

    return value === null ? refusal("bad_request", 400) : yield* run(auth, value);
  });
}

function orderCreate(request: Request, now: string): Effect.Effect<Response, D1Failed, WorkOrderStore | AddonSyncStore> {
  return withOrderBody(request, now, parseWorkOrderCreate, ({ memberId }, parsed) =>
    Effect.flatMap(WorkOrderStore, store => store.create({
      source: "addon", key: parsed.request_key, requesterId: memberId, recipe: parsed.recipe,
      quantity: parsed.quantity, materials: parsed.materials, targetMemberId: parsed.target_member_id, note: parsed.note, now,
    })).pipe(Effect.map(result => result.outcome === "refused" ? orderRefusal(result.reason, result.candidates) : reply({ order: result.order, created: result.outcome === "created" }))));
}

function orderAction(request: Request, now: string, action: WorkOrderAction): Effect.Effect<Response, D1Failed, WorkOrderStore | AddonSyncStore> {
  return withOrderBody(request, now, parseWorkOrderAction, ({ memberId }, parsed) =>
    Effect.flatMap(WorkOrderStore, store => store.action(action, { orderId: parsed.order_id, memberId, now, commandId: parsed.command_id })).pipe(Effect.map(orderReply)));
}

function orderLimit(request: Request): number {
  const asked = Number(new URL(request.url).searchParams.get("limit"));

  return Number.isSafeInteger(asked) && asked >= 1 ? Math.min(asked, 50) : 25;
}

function orderRead(request: Request, now: string, read: "available" | "claimedByMe" | "requestedByMe"): Effect.Effect<Response, D1Failed, WorkOrderStore | AddonSyncStore> {
  return Effect.gen(function* () {
    const auth = yield* orderMember(request, now);

    if ("response" in auth) return auth.response;
    const orders = yield* Effect.flatMap(WorkOrderStore, store => store[read](auth.memberId, now, orderLimit(request)));

    if (!(yield* updateKeyStillLive(auth))) return refusal("unauthorized", 401);

    return yield* tryAddon("replyWithEtag", () => replyWithEtag(request, { orders }));
  });
}

function orderLists(request: Request, now: string): Effect.Effect<Response, D1Failed, WorkOrderStore | AddonSyncStore> {
  return Effect.gen(function* () {
    const auth = yield* orderMember(request, now);

    if ("response" in auth) return auth.response;
    const limit = orderLimit(request);
    const lists = yield* Effect.flatMap(WorkOrderStore, store => store.expireAndLists(auth.memberId, now, limit));

    if (!(yield* updateKeyStillLive(auth))) return refusal("unauthorized", 401);

    return yield* tryAddon("replyWithEtag", () => replyWithEtag(request, { available: lists.available, mine: lists.claimedByMe, requested: lists.requestedByMe }));
  });
}

function startRequest(request: Request, env: AddonServicesEnv, now: string, kind: "link" | "install"): Effect.Effect<Response, D1Failed, AddonSyncStore> {
  return Effect.gen(function* () {
    const allow = kind === "link" ? allowLinkStart : allowInstallStart;
    const start = kind === "link" ? startLinkRequest : startInstallRequest;
    const path = kind === "link" ? "/officers/addon/link" : "/addon/install";

    if (!(yield* allow(clientAddress(request), now))) return refusal("too_many_requests", 429);
    const body = yield* tryAddon("readJson", () => readJson(request));
    const parsed = body.ok ? parseLinkStartBody(body.value) : null;

    if (parsed === null) return refusal("bad_request", body.ok || !body.tooLarge ? 400 : 413);
    const started = yield* start(parsed.installName, now);
    const origin = env.PUBLIC_SITE_ORIGIN === undefined ? new URL(request.url).origin : new URL(env.PUBLIC_SITE_ORIGIN).origin;

    return reply({ request_id: started.requestId, poll_secret: started.pollSecret, url: `${origin}${path}/${started.requestId}`, expires_in: started.expiresIn });
  });
}

type PollRequest = { readonly requestId: string; readonly pollSecret: string };

async function readPollRequest(request: Request): Promise<{ readonly parsed: PollRequest } | { readonly response: Response }> {
  const body = await readJson(request);
  const parsed = body.ok ? parseLinkPollBody(body.value) : null;

  return parsed === null ? { response: refusal("bad_request", body.ok || !body.tooLarge ? 400 : 413) } : { parsed };
}

function executeLinkPoll(request: Request, parsed: PollRequest, now: string): Effect.Effect<Response, D1Failed, AddonSyncStore> {
  return Effect.gen(function* () {
    if (!(yield* allowLinkPoll(clientAddress(request), parsed.requestId, now))) return refusal("too_many_requests", 429);

    return reply(yield* pollLinkRequest(parsed.requestId, parsed.pollSecret, now));
  });
}

function executeInstallPoll(request: Request, parsed: PollRequest, now: string): Effect.Effect<Response, D1Failed, AddonSyncStore> {
  return Effect.gen(function* () {
    if (!(yield* allowInstallPoll(clientAddress(request), parsed.requestId, now))) return refusal("too_many_requests", 429);

    return reply(yield* pollInstallRequest(parsed.requestId, parsed.pollSecret, now));
  });
}

function installForget(request: Request, now: string): Effect.Effect<Response, D1Failed, AddonSyncStore> {
  return Effect.gen(function* () {
    if (!(yield* allowInstallForget(clientAddress(request), now))) return refusal("too_many_requests", 429);
    const key = bearer(request);

    return key !== null && (yield* forgetUpdateKey(key)) ? reply({ ok: true }) : refusal("unauthorized", 401);
  });
}

export function authenticated(request: Request): Effect.Effect<{ readonly response: Response } | { readonly device: AddonDevice }, D1Failed, AddonSyncStore> {
  const token = bearer(request);

  if (token === null) return Effect.succeed({ response: refusal("unauthorized", 401) } as const);

  return Effect.map(authenticateAddonDevice(token), auth => {
    if (auth.outcome !== "ok") return { response: auth.outcome === "unknown" ? refusal("unauthorized", 401) : refusal("not_allowed", 403) } as const;

    return { device: auth.device } as const;
  });
}

const isSettledSuccess = <A, E, R>(program: Effect.Effect<A, E, R>): program is Exit.Success<A, E> =>
  Exit.isExit(program) && Exit.isSuccess(program);

function withAuthenticated<R>(
  request: Request,
  run: (device: AddonDevice) => Effect.Effect<Response, D1Failed, R>,
): Effect.Effect<Response, D1Failed, AddonSyncStore | R> {
  const auth = authenticated(request);

  if (isSettledSuccess(auth) && "response" in auth.value) return Effect.succeed(auth.value.response);

  return Effect.flatMap(auth, result => "response" in result ? Effect.succeed(result.response) : run(result.device));
}

function withSyncBody<R>(
  request: Request,
  invalidError: string | null,
  run: (device: AddonDevice, parsed: Extract<SyncBodyResult, { readonly ok: true }>) => Effect.Effect<Response, D1Failed, R>,
): Effect.Effect<Response, D1Failed, AddonSyncStore | R> {
  return withAuthenticated(request, device => Effect.gen(function* () {
    const body = yield* readJsonOrRefuse(request);

    if ("response" in body) return body.response;
    const parsed = parseSyncBody(body.value);

    return parsed.ok ? yield* run(device, parsed) : refusal(invalidError ?? parsed.error, 400);
  }));
}

function officerState(request: Request, device: AddonDevice, now: string, options: StateOptions) {
  return Effect.gen(function* () {
    const current = yield* readAddonState(device.id, now, options);
    const counts = yield* benchNights(now);
    const verified = yield* authenticated(request);

    if ("response" in verified) return verified.response;

    return { ...current, bench_nights_30d: counts };
  });
}

function sync(request: Request, env: AddonServicesEnv, clock: () => string, discord: DiscordFetch, onLootWrite?: () => void): Effect.Effect<Response, D1Failed, BotStores> {
  return withSyncBody(request, null, (device, parsed) => Effect.gen(function* () {
    const now = clock();
    const stored = yield* storeAddonEvents(device, parsed.installId, parsed.events, now);

    if (stored.refused !== undefined) return refusal(stored.refused, 409);

    const fresh = stored.generations ?? [];

    if (fresh.length > 0) onLootWrite?.();
    yield* processStrategyEdits({
      ...env,
      DISCORD_APPLICATION_ID: env.DISCORD_APPLICATION_ID ?? "",
      DISCORD_GUILD_ID: env.DISCORD_GUILD_ID ?? "",
    }, discord, device, now);
    yield* processGuildRosters(env, now);
    const acked = yield* ackedSeq(parsed.installId);

    for (const { raid_id: raidId, upload_generation: generation } of fresh) {
      yield* recoverEffectVoid("addon_api_recovery", "start_settlement", startSettlement(env, raidId, `kick-g${generation}`, now));
    }

    const current = yield* officerState(request, device, now, {
      raidId: parsed.raidId, installId: parsed.installId, addonVersion: parsed.addonVersion ?? null,
      uploadedRaidId: stored.raids.length === 1 ? stored.raids[0] ?? null : null,
    });

    return current instanceof Response ? current : reply({ acked_seq: acked, state: current });
  }));
}

function importLegendaryRaid(request: Request, env: AddonServicesEnv, clock: () => string): Effect.Effect<Response, D1Failed, BotStores> {
  return withSyncBody(request, "bad_request", (device, parsed) => Effect.gen(function* () {
    if (parsed.raidId === null) return refusal("bad_request", 400);
    const raidId = parsed.raidId;
    const now = clock();

    const result = yield* importLegendaryRaidRecord({
      actorId: device.memberId,
      raidId, installId: parsed.installId, events: parsed.events, now,
    });

    if (result.outcome !== "imported") return refusal(result.outcome, result.outcome === "not_authorized" ? 403 : 409);

    for (const targetRaidId of result.raids) yield* startSettlement(env, targetRaidId, `import-${parsed.installId}-${Math.floor(Date.parse(now) / 60_000)}`, now);

    return reply(result);
  }));
}

function state(request: Request, now: string): Effect.Effect<Response, D1Failed, BotStores> {
  return withAuthenticated(request, device => Effect.gen(function* () {
    const query = new URL(request.url).searchParams;
    const asked = query.get("install_id");
    const installId = isInstallId(asked) ? asked : yield* latestInstall(device.id);
    const owner = installId === null ? null : yield* installOwner(installId);

    if (owner !== null && owner !== device.id) return refusal("install_in_use", 409);
    const askedRaid = Number(query.get("raid_id"));
    const current = yield* officerState(request, device, now, { installId, addonVersion: query.get("addon_version"), raidId: Number.isSafeInteger(askedRaid) && askedRaid > 0 ? askedRaid : null });

    if (current instanceof Response) return current;
    const ackedSeqValue = installId === null ? 0 : current.acked[installId] ?? 0;

    return yield* tryAddon("replyWithEtag", () => replyWithEtag(request, { acked_seq: ackedSeqValue, state: current }, { acked_seq: ackedSeqValue, state: { ...current, generated_at: 0 } }));
  }));
}

const decodeOwnerBody = Schema.decodeUnknownOption(Schema.Struct({ character: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(48)) }), strictFields);

function orderOwner(request: Request, now: string): Effect.Effect<Response, D1Failed, AddonSyncStore | CraftStore> {
  return withOrderBody(request, now, body => Option.getOrNull(decodeOwnerBody(body)), (auth, parsed) => Effect.gen(function* () {
    const characters = yield* craftCharacters();

    if (!(yield* updateKeyStillLive(auth))) return refusal("unauthorized", 401);

    return characters(parsed.character)?.memberId === auth.memberId ? reply({ owned: true }) : refusal("not_owned", 403);
  }));
}

export interface AddonCall {
  readonly request: Request;
  readonly env: AddonServicesEnv;
  readonly now: string;
  readonly clock: () => string;
  readonly discord: DiscordFetch;
  readonly onLootWrite: (() => void) | undefined;
}

type AddonRoute =
  | { readonly kind: "effect"; readonly method: "GET" | "POST"; readonly run: (call: AddonCall) => Effect.Effect<Response, D1Failed, BotOperation> }
  | { readonly kind: "order"; readonly method: "GET" | "POST"; readonly run: (request: Request, now: string) => Effect.Effect<Response, D1Failed, WorkOrderStore | AddonSyncStore> }
  | { readonly kind: "poll"; readonly method: "POST"; readonly run: (request: Request, parsed: PollRequest, now: string) => Effect.Effect<Response, D1Failed, AddonSyncStore> };

const reads = (run: (call: AddonCall) => Effect.Effect<Response, D1Failed, BotOperation>): AddonRoute => ({ kind: "effect", method: "GET", run });

const writes = (run: (call: AddonCall) => Effect.Effect<Response, D1Failed, BotOperation>): AddonRoute => ({ kind: "effect", method: "POST", run });

const orderPost = (run: (request: Request, now: string) => Effect.Effect<Response, D1Failed, WorkOrderStore | AddonSyncStore>): AddonRoute => ({ kind: "order", method: "POST", run });

const orderGet = (run: (request: Request, now: string) => Effect.Effect<Response, D1Failed, WorkOrderStore | AddonSyncStore>): AddonRoute => ({ kind: "order", method: "GET", run });

const orderStep = (step: WorkOrderAction): AddonRoute => orderPost((request, now) => orderAction(request, now, step));

const calendar = ({ request, env, now, discord }: AddonCall) => handleCalendarRequest(request, env, now, discord);

type MemberRead = (call: AddonCall, member: string, keyHash: string | undefined) => Effect.Effect<object, D1Failed, BotOperation>;

type MemberWrite = (call: AddonCall, member: string, body: AddonJson) => Effect.Effect<Response, D1Failed, BotStores>;

function feed(call: AddonCall, run: MemberRead, device = false) {
  return Effect.gen(function* () {
    const { request, now } = call;
    const retry = yield* countAddonAddress("feed", clientAddress(request), now);

    if (retry !== null) return limited(retry);
    const key = bearer(request);

    if (key === null) return refusal("unauthorized", 401);
    const auth = yield* authenticateAddonUpdateKey(key, now);
    const officer = auth === null && device ? yield* authenticateAddonDevice(key) : null;
    const member = auth?.memberId ?? (officer?.outcome === "ok" ? officer.device.memberId : null);

    if (member === null) return refusal("unauthorized", 401);
    const memberRetry = yield* countAddonMember("feed", member, now);

    if (memberRetry !== null) return limited(memberRetry);
    const result = yield* run(call, member, auth?.keyHash);

    if (request.method === "GET" && auth !== null && !(yield* (yield* AddonSyncStore).readUpdateKey(auth.keyHash))) return refusal("unauthorized", 401);

    return result instanceof Response ? result : yield* tryAddon("feed", () => replyWithEtag(request, result));
  }).pipe(Effect.catchCause(cause => syncFailure("addon_feed", cause)));
}

const memberRead = (run: MemberRead) => reads(call => feed(call, run));

const memberWrite = (run: MemberWrite, device = false) => writes(call => feed(call, (_, member, keyHash) => Effect.gen(function* () {
  const body = yield* readJsonOrRefuse(call.request, 32_768);

  if ("response" in body) return body.response;

  if (keyHash === undefined) {
    const verified = yield* authenticated(call.request);

    if ("response" in verified) return verified.response;

    if (verified.device.memberId !== member) return refusal("unauthorized", 401);
  } else if ((yield* (yield* AddonSyncStore).readUpdateKey(keyHash))?.member_id !== member) return refusal("unauthorized", 401);

  return yield* run({ ...call, now: call.clock() }, member, body.value);
}), device));

const uploads = new Map<string, AddonRoute>([
  ["/api/addon/guild-bank", memberWrite(({ now }, member, body) => deposit(member, body, now), true)],
  ["/api/addon/lockouts", memberWrite(({ now }, member, body) => shareLockouts(member, body, now))],
]);

function bench({ request, clock }: AddonCall) {
  return withAuthenticated(request, () => Effect.gen(function* () {
    const body = yield* readJsonOrRefuse(request, 32_768);

    if ("response" in body) return body.response;

    return yield* withAuthenticated(request, device => stampBench(device.memberId, body.value, clock()));
  })).pipe(Effect.catchCause(cause => syncFailure("addon_bench", cause)));
}

const ADDON_ROUTES: ReadonlyMap<string, AddonRoute> = new Map<string, AddonRoute>([
  ["/api/addon/market", memberRead(({ env }) => Effect.gen(function* () {
    return yield* (yield* AuctionHouse).readAddonMarket(env.AH_FILES);
  }))],
  ["/api/addon/news", memberRead(({ now }) => news(now))],
  ["/api/addon/coach", memberRead(({ env, discord, now }, member) => coaching(member, now, env, discord))],
  ["/api/addon/ledger/spec", memberWrite(({ now }, member, body) => changeSpec(member, body, now))],
  ["/api/addon/strategies/ready", memberWrite(({ now }, member, body) => bossReady(member, body, now))],
  ["/api/addon/bounties", memberRead((_, member) => bounties(member))],
  ["/api/addon/bounties/action", memberWrite(({ env, discord, now }, member, body) => bountyAction(env, member, body, discord, now))],
  ["/api/addon/guild-bank", memberRead(() => guildBank())],
  ["/api/addon/lockouts", memberRead(({ now }) => lockouts(now))],
  ["/api/addon/bench", writes(bench)],
  ["/api/addon/sync-bundle", memberRead(syncBundle)],
  ["/api/addon/gear", writes(({ request, env, clock }) => syncMemberScans(request, env, clock, "gear"))],
  ["/api/addon/link", writes(({ request, now }) => link(request, now))],
  ["/api/addon/link/start", writes(({ request, env, now }) => startRequest(request, env, now, "link"))],
  ["/api/addon/link/poll", { kind: "poll", method: "POST", run: executeLinkPoll }],
  ["/api/addon/install/start", writes(({ request, env, now }) => startRequest(request, env, now, "install"))],
  ["/api/addon/install/poll", { kind: "poll", method: "POST", run: executeInstallPoll }],
  ["/api/addon/install/forget", writes(({ request, now }) => installForget(request, now))],
  ["/api/addon/crafts/sync", writes(({ request, env, clock }) => syncMemberScans(request, env, clock, "crafts"))],
  ["/api/addon/talents/sync", writes(({ request, env, clock }) => syncMemberScans(request, env, clock, "talents"))],
  ["/api/addon/gear/sync", writes(({ request, env, clock }) => syncMemberScans(request, env, clock, "gear"))],
  ["/api/addon/diagnostics", writes(({ request, clock }) => syncDiagnostics(request, clock))],
  ["/api/addon/strategies", reads(({ request, now }) => handleStrategiesRequest(request, now))],
  ["/api/addon/ledger", reads(({ request, now }) => handleLedgerRequest(request, now))],
  ["/api/addon/calendar", reads(calendar)],
  ["/api/addon/calendar/action", writes(calendar)],
  ["/api/addon/sync", writes(({ request, env, clock, discord, onLootWrite }) => sync(request, env, clock, discord, onLootWrite))],
  ["/api/addon/legendary/import", writes(({ request, env, clock }) => importLegendaryRaid(request, env, clock))],
  ["/api/addon/state", reads(({ request, now }) => state(request, now))],
  ["/api/addon/orders", orderPost(orderCreate)],
  ["/api/addon/orders/owner", writes(({ request, now }) => orderOwner(request, now))],
  ["/api/addon/orders/available", orderGet((request, now) => orderRead(request, now, "available"))],
  ["/api/addon/orders/mine", orderGet((request, now) => orderRead(request, now, "claimedByMe"))],
  ["/api/addon/orders/requested", orderGet((request, now) => orderRead(request, now, "requestedByMe"))],
  ["/api/addon/orders/lists", orderGet(orderLists)],
  ["/api/addon/orders/claim", orderStep("claim")],
  ["/api/addon/orders/ready", orderStep("ready")],
  ["/api/addon/orders/complete", orderStep("complete")],
  ["/api/addon/orders/cancel", orderStep("cancel")],
  ["/api/addon/orders/release", orderStep("release")],
]);

export type PreparedAddonRequest =
  | { readonly kind: "response"; readonly response: Response | null }
  | { readonly kind: "order"; readonly effect: Effect.Effect<Response, D1Failed, WorkOrderStore | AddonSyncStore> }
  | { readonly kind: "effect"; readonly effect: Effect.Effect<Response | null, D1Failed, BotOperation> };

export async function prepareAddonRequest(
  request: Request,
  env: AddonServicesEnv,
  now: string,
  clock: () => string = () => now,
  discord: DiscordFetch,
  onLootWrite?: () => void,
): Promise<PreparedAddonRequest> {
  const path = new URL(request.url).pathname;
  const upload = uploads.get(path);
  const route = upload && request.method === "POST" ? upload : ADDON_ROUTES.get(path);

  if (route === undefined) return { kind: "effect", effect: Effect.succeed(null) };

  if (request.method !== route.method) return { kind: "effect", effect: Effect.succeed(new Response("Method not allowed", { status: 405, headers: { Allow: upload ? "GET, POST" : route.method, "Cache-Control": "no-store" } })) };

  if (route.kind === "order") return { kind: "order", effect: route.run(request, now) };

  if (route.kind === "effect") return { kind: "effect", effect: route.run({ request, env, now, clock, discord, onLootWrite }) };
  const read = await readPollRequest(request);

  if ("response" in read) return { kind: "response", response: read.response };

  return { kind: "effect", effect: route.run(request, read.parsed, now) };
}

export function runAddonSettlementMaintenance(env: AddonServicesEnv, now: string): Effect.Effect<void, D1Failed, AddonStores> {
  return Effect.gen(function* () {
    yield* Effect.flatMap(WorkOrderStore, store => store.expireStale(now));
    yield* pruneCalendarCommands(now);
    yield* processGuildRosters(env, now);
    yield* takeRaidSnapshots(now);
    yield* notifyUnreportedLegendaryRaids(env, now).pipe(Effect.catchCause(cause => Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.map(reportDefect("legendary_report_notice", cause), () => {
      console.error(JSON.stringify({ event: "legendary_report_notice", outcome: "failure" }));
    })));
    yield* notifyLegendaryEvidence(env, now).pipe(Effect.catchCause(cause => Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.map(reportDefect("legendary_evidence_notice", cause), () => {
      console.error(JSON.stringify({ event: "legendary_evidence_notice", outcome: "failure" }));
    })));

    const tick = `tick-${Math.floor(Date.parse(now) / 300_000)}`;
    const failures: Cause.Cause<D1Failed>[] = [];

    for (const raidId of yield* dueRaids(now)) {
      yield* startSettlement(env, raidId, tick, now).pipe(
        Effect.catchCause(cause => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
          const found = Cause.findErrorOption(cause);
          const failure = Option.isSome(found) ? found.value.cause : Cause.squash(cause);

          failures.push(cause);

          return Effect.map(reportDefect("addon_settlement_start", cause), () => {
            console.error(JSON.stringify({ event: "addon_settlement_start", outcome: "failure", raidId, failure: failureCode(failure) }));
          });
        }),
      );
    }

    if (failures[0] !== undefined) return yield* Effect.failCause(failures[0]);
  });
}

function notifyLegendaryEvidence(env: AddonServicesEnv, now: string): Effect.Effect<void, D1Failed, AddonStore | JobsStore> {
  return Effect.gen(function* () {
    const store = yield* AddonStore;
    yield* store.releasePendingChainIncidents(now);

    if (env.DISCORD_BOT_TOKEN === undefined) return;
    const messaging = { JOBS: env.JOBS, DISCORD_BOT_TOKEN: env.DISCORD_BOT_TOKEN };
    const officer = officersChannel(env);

    const notices = yield* store.listPendingChainMemberNotices(now);

    for (const row of notices) {
      const content = {
        pass: `You passed on the Bough at <t:${row.at}:t>. Tell an officer if you did not.`,
        possession: "Your addon showed that you have the Bough. Tell me with /me legendary so I can save it.",
        unresolved: "The raid report still has no receipt for your Bough. Use /me legendary to tell me if you got it.",
      }[row.kind];

      yield* queueDirectMessage(messaging, { jobId: `legendary:member:${yield* tryAddon("sha256Hex", () => sha256Hex(row.notice_key))}`, userId: row.member_id, fallbackChannelId: null },
        { content, allowed_mentions: { parse: [] } }, now);
      yield* store.markChainMemberNoticeNotified(row.notice_key, now);
    }

    if (officer === null) return;

    const incidents = yield* store.listPendingChainIncidents();

    for (const row of incidents) {
      const what = row.kind.startsWith("unsupported_given") ? "given by an unsupported addon" : row.kind.replaceAll("_", " ");

      const location = row.kind === "unsupported_given_raid_unknown" ? ["The upload matches more than one raid."] :
        row.raid_id === null ? [] : [`Raid #${row.raid_id}.`];

      yield* queueChannelMessage(messaging, { jobId: `legendary:incident:${yield* tryAddon("sha256Hex", () => sha256Hex(row.incident_key))}`, channelId: officer },
        { content: ["Bough record.", ...location, `${what}. Check /loot legendary${row.copy_key === null ? "." : ` for ${row.copy_key}.`}`].join(" "), allowed_mentions: { parse: [] } }, now);
      yield* store.markChainIncidentNotified(row.incident_key, now);
    }
  });
}

function crewName(crew: CrewSlug | null): string | null {
  return crew === null ? null : CREW_NAMES[crew];
}

export function legendaryReportNotice(raid: { readonly id: number; readonly crew: string | null; readonly startsAt: string; readonly missing: boolean; readonly writers: readonly string[]; readonly gapInstalls: readonly string[] }): string {
  const when = `<t:${Math.floor(Date.parse(raid.startsAt) / 1000)}:D>`;
  const name = `Raid #${raid.id} (${raid.crew ?? "crew unknown"}, ${when})`;
  const writer = raid.writers.length === 0 ? "The loot master is unknown: no addon uploaded for this raid." : `Loot master addon: ${raid.writers.map(id => `<@${id}>`).join(", ")}.`;
  const fix = ["The loot master runs the uploader on the PC that ran loot.", "Members who got a Bough tell me with /me legendary."];

  for (const install of raid.gapInstalls) fix.splice(-1, 0, `If the saved data of install ${install} is gone, record /officer loot legendary action:writer_lost raid:${raid.id} install:${install}.`);

  return [raid.missing ? `${name} has no Legendary loot report.` : `${name} has an incomplete Legendary loot report: events are missing or in conflict. See /loot legendary.`, writer, `To fix it: ${fix.join(" ")}`].join("\n");
}

const decodeRaidGaps = Schema.decodeUnknownSync(
  Schema.Array(looseStruct({ installId: Schema.String, lost: Schema.Boolean })),
);

function notifyUnreportedLegendaryRaids(env: AddonServicesEnv, now: string): Effect.Effect<void, D1Failed, AddonStore | JobsStore | RaidSnapshotStore> {
  const token = env.DISCORD_BOT_TOKEN;

  if (token === undefined) return Effect.void;
  const messaging = { JOBS: env.JOBS, DISCORD_BOT_TOKEN: token };
  const officer = officersChannel(env);
  const loot = env.DISCORD_RAID_CHANNEL_ID ?? null;

  return Effect.gen(function* () {
    const store = yield* AddonStore;
    const due = yield* store.listUnreportedLegendaryRaids(now);

    if (due.length === 0) return;

    const officers = yield* store.listLootOfficerIds();

    for (const raid of due) {
      const writers = yield* store.listInstallWriterMemberIds(raid.history ?? "[]");

      const gaps = yield* Effect.try({
        try: () => decodeRaidGaps(JSON.parse(raid.gaps ?? "[]")),
        catch: cause => new D1Failed({ operation: "addon-api.decodeRaidGaps", cause }),
      }).pipe(
        Effect.catch(error => Effect.sync(() => {
          logEffectRecovery("legendary_report_notice", "decode_raid_gaps", error);

          return null;
        })),
      );

      if (gaps === null) continue;

      const text = legendaryReportNotice({ id: raid.id, crew: crewName(yield* raidCrewOf(raid.id, raid.title)), startsAt: raid.starts_at,
        missing: (raid.writer_count ?? 0) === 0, writers, gapInstalls: gaps.flatMap(gap => (gap.lost ? [] : [gap.installId])) });

      if (officer !== null) yield* queueChannelMessage(messaging, { jobId: `legendary:missing:${raid.id}:officers`, channelId: officer },
        { content: text, allowed_mentions: { parse: [] } }, now);

      if (loot !== null) yield* queueChannelMessage(messaging, { jobId: `legendary:missing:${raid.id}:loot`, channelId: loot },
        { content: `If you got a Bough in raid #${raid.id}, tell me with /me legendary.`, allowed_mentions: { parse: [] } }, now);

      for (const memberId of new Set([...officers, ...writers])) yield* queueDirectMessage(messaging,
        { jobId: `legendary:missing:${raid.id}:${memberId}`, userId: memberId, fallbackChannelId: null },
        { content: text, allowed_mentions: { parse: [] } }, now);
      yield* store.markLegendaryRaidUnreported(raid.id, now);
    }
  });
}

export function processAddonSettlementJob(job: JobRecord, env: AddonServicesEnv, clock: () => Date = () => new Date(), onLootWrite?: () => void, onClaim?: JobClaimListener): Effect.Effect<boolean, D1Failed, AddonStores> {
  if (job.kind !== SETTLEMENT_KIND) return Effect.succeed(false);

  return Effect.gen(function* () {
    const jobs = yield* JobsStore;
    const working = yield* jobs.claim(SYSTEM_ACTOR, { id: job.id, now: clock().toISOString() }, onClaim);

    if (working === null) return true;

    return yield* Effect.gen(function* () {
      const parsed = yield* Effect.try<unknown, D1Failed>({
        try: () => JSON.parse(working.payload),
        catch: cause => new D1Failed({ operation: "addon-api.parseSettlementPayload", cause }),
      });

      const payload = decodeSettlementPayload(parsed);

      if (Option.isSome(payload)) {
        const now = clock().toISOString();
        const result = yield* settle(payload.value.raid_id, now, { officers: officersChannel(env), raid: env.DISCORD_RAID_CHANNEL_ID ?? null });

        if (result.outcome !== "not_due" && result.outcome !== "busy") onLootWrite?.();

        for (const id of result.jobIds) {
          yield* tryAddon("sendSettlementJob", () => env.JOBS.send({ id })).pipe(
            Effect.andThen(jobs.markCreatedEnqueued(id, now)),
            Effect.catchCause(cause => Cause.hasInterruptsOnly(cause) ? Effect.interrupt : reportDefect("addon_settlement_send_job", cause)),
          );
        }

        if (result.outcome === "more") yield* startSettlement(env, payload.value.raid_id, `more-${crypto.randomUUID()}`, now);

        if (result.outcome === "not_due") {
          const due = yield* dueAt(payload.value.raid_id);

          if (due !== null) {
            const delaySeconds = Math.min(43_200, Math.max(1, due - Math.floor(Date.parse(now) / 1000) + 5));

            yield* tryAddon("deferSettlementJob", () => env.JOBS.send({ id: working.id }, { delaySeconds }));
            const sent = clock();
            const wakeAt = new Date(sent.getTime() + delaySeconds * 1000).toISOString();

            yield* jobs.deferRunningWithWakeAt({
              id: working.id, attempt: working.lease, now: sent.toISOString(), wakeAt,
            });

            return true;
          }
        }
      }

      yield* jobs.complete(SYSTEM_ACTOR, { id: working.id, attempt: working.lease, now: clock().toISOString() });

      return true;
    }).pipe(
      Effect.catchCause(cause => jobs.releaseRunningToCreated({
        id: working.id, attempt: working.lease, now: clock().toISOString(),
      }).pipe(Effect.andThen(Effect.failCause(cause)))),
    );
  });
}
