import type { RunMember } from "./capabilities/events.ts";
import type { DiscordFetch } from "@tiger/core/discord";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { contentSecurityPolicy, renderPage } from "@tiger/ui";
import { D1Failed } from "./stores/d1.ts";
import { EventAccessStore } from "./stores/event-access-store.ts";
import { findLeaseLost } from "./capabilities/lease.ts";
import { applicationDigest, applicationSignatures, applicationToken } from "./application-security.ts";
import { Snowflake } from "./capabilities/discord-id.ts";
import { AdminHttpError } from "./discord-admin-http.ts";
import { channelPermissions } from "./discord-permissions.ts";
import { toError } from "@tiger/core/error";
import { adminRead, discordFailed } from "./discord-calls.ts";

const digits = Schema.String.check(Schema.isPattern(/^\d+$/u));

const memberSchema = Schema.Struct({
  user: Schema.Struct({
    id: Snowflake,
    username: Schema.optional(Schema.String),
    global_name: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  nick: Schema.optional(Schema.NullOr(Schema.String)),
  roles: Schema.Array(Snowflake),
  pending: Schema.optional(Schema.Boolean),
});

const roleSchema = Schema.Struct({ id: Snowflake, permissions: digits });

const channelSchema = Schema.Struct({
  id: Snowflake,
  guild_id: Snowflake,
  name: Schema.String,
  type: Schema.Finite,
  permission_overwrites: Schema.Array(Schema.Struct({
    id: Snowflake,
    type: Schema.Literals([0, 1]),
    allow: digits,
    deny: digits,
  })),
});

const assignmentRoleSchema = Schema.Struct({
  id: Snowflake,
  name: Schema.String,
  permissions: digits,
  position: Schema.Int,
  managed: Schema.Boolean,
});

const guildOwnerSchema = Schema.Struct({ owner_id: Snowflake });

const decodeMember = Schema.decodeUnknownSync(memberSchema);

const decodeGuildOwner = Schema.decodeUnknownSync(guildOwnerSchema);

const decodeSnowflakeRecord = Schema.decodeUnknownSync(Schema.Record(Schema.String, Snowflake));

const decodeStringRecord = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.String));

const decodeRoles = Schema.decodeUnknownSync(Schema.Array(roleSchema));

const decodeChannel = Schema.decodeUnknownSync(channelSchema);

const decodeChannels = Schema.decodeUnknownSync(Schema.Array(channelSchema));

const decodeAssignmentRoles = Schema.decodeUnknownSync(Schema.Array(assignmentRoleSchema));

const decodeUserId = Schema.decodeUnknownSync(Schema.Struct({ id: Snowflake }));

const decodeAccessToken = Schema.decodeUnknownSync(Schema.Struct({
  access_token: Schema.String.check(Schema.isMinLength(1)),
  token_type: Schema.String.check(Schema.makeFilter(value => value.toLowerCase() === "bearer")),
}));

export interface EventAccessEnv {
  readonly FORM_SECRET: string;
  readonly PUBLIC_SITE_ORIGIN: string;
  readonly DISCORD_APPLICATION_ID: string;
  readonly DISCORD_CLIENT_SECRET: string;
  readonly DISCORD_BOT_TOKEN: string;
  readonly DISCORD_GUILD_ID: string;
  readonly DISCORD_GM_ROLE_ID?: string;
  readonly DISCORD_RANK_ROLE_IDS?: string;
  readonly DISCORD_RAID_SIGNUPS_CHANNEL_ID?: string;
  readonly DISCORD_OPTIONAL_RAIDS_CHANNEL_ID?: string;
}

export type EventMemberEnv = Pick<EventAccessEnv, "FORM_SECRET" | "DISCORD_BOT_TOKEN" | "DISCORD_GUILD_ID" | "DISCORD_GM_ROLE_ID" | "DISCORD_RANK_ROLE_IDS" | "DISCORD_RAID_SIGNUPS_CHANNEL_ID" | "DISCORD_OPTIONAL_RAIDS_CHANNEL_ID">;

export type EventActor = RunMember;

export function privateEventJson<Value>(body: Value, status = 200): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "private, no-store", "Vary": "Cookie", "X-Robots-Tag": "noindex, nofollow" } });
}

export function eventResponse(body: { readonly error: string } | { readonly ok: boolean }, status: number): Response {
  return privateEventJson(body, status);
}

function signInFailed(status: number): Response {
  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": contentSecurityPolicy, "Cache-Control": "private, no-store",
    "Referrer-Policy": "same-origin", "X-Robots-Tag": "noindex, nofollow",
  });

  headers.append("Set-Cookie", eventSetCookie("tt_event_oauth", "", 0));
  headers.append("Set-Cookie", eventSetCookie("tt_event_next", "", 0));

  return new Response(renderPage({
    id: "events-sign-in", title: "Sign-in did not finish", name: "Tiger Team", back: "Back to the site",
    bodyHtml: `<p>${status === 403 ? "This app is for current Tiger Team members." : "Discord sign-in did not finish. Nothing changed."}</p><p><a href="/events/auth/login">Sign in again</a></p>`,
  }), { status, headers });
}

export function eventCookie(request: Request, name: string): string | null {
  const values = (request.headers.get("Cookie") ?? "").split(";").flatMap(part => part.trim().startsWith(`${name}=`) ? [part.trim().slice(name.length + 1)] : []);

  return values.length === 1 ? values[0] ?? null : null;
}

export function eventSessionCookie(request: Request): string | null {
  const cookie = eventCookie(request, "tt_event_session");

  return cookie === null || !/^[a-f0-9]{32}$/u.test(cookie) ? null : cookie;
}

export function eventSetCookie(name: string, value: string, age: number, path = "/events"): string {
  return `${name}=${value}; Path=${path}; Max-Age=${age}; HttpOnly; Secure; SameSite=Lax`;
}

const SESSION_SHARED_PATHS = ["/officers", "/downloads", "/addon", "/api/addon/latest", "/api/addon/raider-latest"] as const;

const SIGN_IN_RETURN = /^(?:\/events\/report\?id=\d{16,20}|\/events\?roster=1|\/officers\/(?:addon(?:\/link\/[a-f0-9]{32})?|handbook|prized)|\/addon(?:\/install\/[a-f0-9]{32})?)$/u;

export function eventSignInPath(returnTo: string): string {
  return `/events/auth/login?next=${encodeURIComponent(returnTo)}`;
}

const failAccess = (operation: string, cause: unknown): D1Failed =>
  cause instanceof D1Failed ? cause : new D1Failed({ operation: `events-access.${operation}`, cause });

const tryAccessPromise = <A>(operation: string, run: () => Promise<A>): Effect.Effect<A, D1Failed> =>
  Effect.tryPromise({ try: run, catch: cause => failAccess(operation, cause) });

export type EventOwnerFailure = {
  readonly kind: "owner";
  readonly cause: unknown;
};

export type EventStoreFailure =
  | { readonly kind: "store"; readonly error: D1Failed }
  | { readonly kind: "defect"; readonly cause: unknown };

export type EventActionCause =
  | Error
  | EventOwnerFailure
  | EventStoreFailure;

export interface EventActionFailure {
  readonly cause: EventActionCause;
}

export const handleEventStoreCause = <A, E>(cause: Cause.Cause<D1Failed>, handle: (failure: EventStoreFailure) => Effect.Effect<A, E>): Effect.Effect<A, E> => {
  if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
  const found = Cause.findErrorOption(cause);

  if (Option.isSome(found)) {
    const lease = findLeaseLost(found.value);

    return lease !== null
      ? Effect.die(lease)
      : handle({ kind: "store", error: found.value });
  }

  const defect = Cause.squash(cause);
  const defectLease = findLeaseLost(defect);

  return defectLease !== null ? Effect.die(defectLease) : handle({ kind: "defect", cause: defect });
};

export const externalRunner = <R>(record: (failure: EventActionFailure) => void, services: Context.Context<R>) =>
  <A, E, F>(work: (() => Promise<A>) | Effect.Effect<A, F, R>, onError: () => E): Effect.Effect<A, E> =>
    (Effect.isEffect(work) ? Effect.provideContext(work, services) : Effect.tryPromise({ try: work, catch: error => error })).pipe(
      Effect.catch(error => {
        const lease = findLeaseLost(error);

        if (lease !== null) return Effect.die(lease);

        if (error instanceof D1Failed) {
          record({ cause: { kind: "store", error } });

          return Effect.fail(onError());
        }

        record({ cause: error instanceof Error ? error : { kind: "owner", cause: error } });

        return Effect.fail(onError());
      }),
    );

const refuseUncheckedMember = <A, R>(program: Effect.Effect<A, D1Failed, R>): Effect.Effect<A | Response, never, R> =>
  program.pipe(Effect.catch(failure => {
    const lease = findLeaseLost(failure);

    if (lease !== null) return Effect.die(lease);
    const error = failure.cause;

    return Effect.succeed(eventResponse({ error: error instanceof AdminHttpError && error.status === 404 ? "This app is for current Tiger Team members." : "Guild membership could not be checked. Try again." }, error instanceof AdminHttpError && error.status === 404 ? 403 : 503));
  }));

export function loadEventMember<R>(env: EventMemberEnv, transport: DiscordFetch<R>, memberId: string): Effect.Effect<typeof memberSchema.Type | Response, never, R> {
  return refuseUncheckedMember(Effect.gen(function* () {
    const member = yield* adminRead(env, transport, `/guilds/${env.DISCORD_GUILD_ID}/members/${memberId}`, decodeMember).pipe(discordFailed("events-access.member"));

    return member.user.id !== memberId || member.pending === true ? eventResponse({ error: "This app is for current Tiger Team members." }, 403) : member;
  }));
}

function buildEventActor(
  env: EventMemberEnv,
  memberId: string,
  member: typeof memberSchema.Type,
  guild: typeof guildOwnerSchema.Type,
  rank: string | null,
): Effect.Effect<EventActor, D1Failed> {
  return Effect.gen(function* () {
    const isOwner = guild.owner_id === memberId;
    let canManage = false;

    if (rank === "gm" || rank === "officer") {
      const mapped = yield* Effect.try({ try: () => decodeSnowflakeRecord(JSON.parse(env.DISCORD_RANK_ROLE_IDS ?? "{}")), catch: cause => failAccess("rankRoles", cause) });
      const role = rank === "gm" ? env.DISCORD_GM_ROLE_ID ?? mapped["gm"] : mapped["officer"];
      canManage = role !== undefined && member.roles.includes(role);
    }

    const canManageRosters = canManage || (isOwner && (rank === "gm" || rank === "officer"));

    return {
      memberId,
      displayName: member.nick ?? member.user.global_name ?? member.user.username ?? "Guild member",
      roles: member.roles,
      canManage: canManage || isOwner,
      canManageRosters,
      isOwner,
    };
  });
}

export function loadEventActorWithRank<R>(env: EventMemberEnv, transport: DiscordFetch<R>, memberId: string, rank: string | null): Effect.Effect<EventActor | Response, never, R> {
  return refuseUncheckedMember(Effect.gen(function* () {
    const [member, guildResult] = yield* Effect.all([
      loadEventMember(env, transport, memberId),
      Effect.result(adminRead(env, transport, `/guilds/${env.DISCORD_GUILD_ID}`, decodeGuildOwner).pipe(discordFailed("events-access.guild"))),
    ], { concurrency: "unbounded" });

    if (Result.isFailure(guildResult)) {
      const lease = findLeaseLost(guildResult.failure);

      if (lease !== null) return yield* Effect.die(lease);
    }

    if (member instanceof Response) return member;

    if (Result.isFailure(guildResult)) return yield* Effect.fail(guildResult.failure);

    return yield* buildEventActor(env, memberId, member, guildResult.success, rank);
  }));
}

export function loadEventActor<R>(env: EventMemberEnv, transport: DiscordFetch<R>, memberId: string): Effect.Effect<EventActor | Response, never, EventAccessStore | R> {
  return refuseUncheckedMember(Effect.gen(function* () {
    const [member, guildResult, rankResult] = yield* Effect.all([
      loadEventMember(env, transport, memberId),
      Effect.result(adminRead(env, transport, `/guilds/${env.DISCORD_GUILD_ID}`, decodeGuildOwner).pipe(discordFailed("events-access.guild"))),
      Effect.result(Effect.flatMap(EventAccessStore, store => store.readActiveMemberRank(memberId))),
    ], { concurrency: "unbounded" });

    if (Result.isFailure(guildResult)) {
      const lease = findLeaseLost(guildResult.failure);

      if (lease !== null) return yield* Effect.die(lease);
    }

    if (Result.isFailure(rankResult)) {
      const lease = findLeaseLost(rankResult.failure);

      if (lease !== null) return yield* Effect.die(lease);
    }

    if (member instanceof Response) return member;

    if (Result.isFailure(guildResult)) return yield* Effect.fail(guildResult.failure);

    if (Result.isFailure(rankResult)) return yield* Effect.fail(rankResult.failure);

    return yield* buildEventActor(env, memberId, member, guildResult.success, rankResult.success);
  }));
}

export interface EventChannel {
  readonly id: string;
  readonly name: string;
  readonly canManageThreads?: boolean;
}

const threadPermissions = (1n << 34n) | (1n << 35n) | (1n << 38n);

export const eventChannels = <R>(env: EventMemberEnv, transport: DiscordFetch<R>, actor: EventActor, purpose: "view" | "organize" | "manage" = "view", botMustPost = true): Effect.Effect<readonly EventChannel[], Error, R> =>
  Effect.gen(function* () {
    const [roles, channels, me] = yield* Effect.all([
      adminRead(env, transport, `/guilds/${env.DISCORD_GUILD_ID}/roles`, decodeRoles),
      adminRead(env, transport, `/guilds/${env.DISCORD_GUILD_ID}/channels`, decodeChannels),
      purpose !== "view"
        ? adminRead(env, transport, "/users/@me", decodeUserId)
        : Effect.succeed(undefined),
    ], { concurrency: "unbounded" });

    if (!roles.some(role => role.id === env.DISCORD_GUILD_ID) || actor.roles.some(id => !roles.some(role => role.id === id))) return yield* Effect.fail(new Error("Incomplete Discord role response."));
    let botRoles: readonly string[] = [];
    const botId = me?.id;

    if (botId !== undefined) {
      botRoles = (yield* adminRead(env, transport, `/guilds/${env.DISCORD_GUILD_ID}/members/${botId}`, decodeMember)).roles;

      if (botRoles.some(id => !roles.some(role => role.id === id))) return yield* Effect.fail(new Error("Incomplete bot role response."));
    }

    return channels.flatMap(channel => {
      const permissions = actor.isOwner ? ~0n : channelPermissions(env.DISCORD_GUILD_ID, roles, channel, actor.roles, actor.memberId);

      const needed = (1n << 10n) | (1n << 11n) | (1n << 14n) | (1n << 16n);
      const botPermissions = purpose !== "view" ? channelPermissions(env.DISCORD_GUILD_ID, roles, channel, botRoles, botId) : 0n;
      const canPost = purpose === "view" || (purpose === "organize" || (permissions & needed) === needed) && (!botMustPost || (botPermissions & needed) === needed);

      return canPost && channel.guild_id === env.DISCORD_GUILD_ID && [0, 5].includes(channel.type) && (permissions & ((1n << 10n) | (1n << 16n))) === ((1n << 10n) | (1n << 16n))
        ? [purpose !== "view" ? { id: channel.id, name: channel.name, canManageThreads: (botPermissions & threadPermissions) === threadPermissions } : { id: channel.id, name: channel.name }] : [];
    });
  });

export function eventSession(request: Request, env: EventAccessEnv, transport: DiscordFetch, now: string): Effect.Effect<{ readonly actor: EventActor; readonly csrfToken: string } | Response, D1Failed, EventAccessStore> {
  const token = eventSessionCookie(request);

  if (token === null) return Effect.succeed(eventResponse({ error: "Sign in with Discord." }, 401));

  return Effect.gen(function* () {
    const tokenHash = yield* tryAccessPromise("digest", () => applicationDigest(token));
    const access = yield* Effect.flatMap(EventAccessStore, store => store.readSessionAccess(tokenHash, now));

    if (access === null) return eventResponse({ error: "Sign in with Discord." }, 401);
    const actor = yield* loadEventActorWithRank(env, transport, access.memberId, access.rank);

    return actor instanceof Response ? actor : { actor, csrfToken: yield* tryAccessPromise("signCsrf", () => applicationSignatures(env.FORM_SECRET).sign("csrf", `events:${token}`)) };
  });
}

export async function eventWriteAllowed(request: Request, env: EventAccessEnv): Promise<boolean> {
  const token = eventCookie(request, "tt_event_session");
  const signature = request.headers.get("X-CSRF-Token");

  return request.headers.get("Origin") === new URL(env.PUBLIC_SITE_ORIGIN).origin && token !== null && signature !== null
    && applicationSignatures(env.FORM_SECRET).verify("csrf", `events:${token}`, signature);
}

export function eventAuth(request: Request, env: EventAccessEnv, transport: DiscordFetch, now: string): Effect.Effect<Response | null, D1Failed, EventAccessStore> {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path === "/events/auth/login" && request.method === "GET") {
    return Effect.gen(function* () {
      const token = applicationToken();
      const tokenHash = yield* tryAccessPromise("digest", () => applicationDigest(token));
      const expiresAt = new Date(Date.parse(now) + 600_000).toISOString();
      yield* Effect.flatMap(EventAccessStore, store => store.createOAuthState(tokenHash, expiresAt));
      const destination = new URL("https://discord.com/oauth2/authorize");
      destination.search = new URLSearchParams({ client_id: env.DISCORD_APPLICATION_ID, redirect_uri: new URL("/events/auth/callback", env.PUBLIC_SITE_ORIGIN).href, response_type: "code", scope: "identify", state: token }).toString();

      const next = url.searchParams.get("next");
      const headers = new Headers({ Location: destination.href, "Cache-Control": "no-store" });
      headers.append("Set-Cookie", eventSetCookie("tt_event_oauth", token, 600));

      headers.append("Set-Cookie", next !== null && SIGN_IN_RETURN.test(next) ? eventSetCookie("tt_event_next", next, 600) : eventSetCookie("tt_event_next", "", 0));

      return new Response(null, { status: 302, headers });
    });
  }

  if (path !== "/events/auth/callback" || request.method !== "GET") return Effect.succeed(null);
  const token = eventCookie(request, "tt_event_oauth");

  if (token === null || !/^[a-f0-9]{32}$/u.test(token) || url.searchParams.get("state") !== token) return Effect.succeed(signInFailed(400));

  return Effect.gen(function* () {
    const store = yield* EventAccessStore;
    const tokenHash = yield* tryAccessPromise("digest", () => applicationDigest(token));
    const consumed = yield* store.consumeOAuthState(tokenHash, now);

    if (!consumed || !url.searchParams.get("code")) return signInFailed(400);

    return yield* Effect.gen(function* () {
      const reply = yield* tryAccessPromise("oauthToken", () => transport("https://discord.com/api/v10/oauth2/token", { method: "POST", redirect: "manual", signal: AbortSignal.timeout(6000), headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: env.DISCORD_APPLICATION_ID, client_secret: env.DISCORD_CLIENT_SECRET, grant_type: "authorization_code", code: url.searchParams.get("code") ?? "", redirect_uri: new URL("/events/auth/callback", env.PUBLIC_SITE_ORIGIN).href }) }));

      if (!reply.ok) return signInFailed(503);
      const access = yield* tryAccessPromise("decodeToken", async () => decodeAccessToken(await reply.json()));
      const identified = yield* tryAccessPromise("oauthUser", () => transport("https://discord.com/api/v10/users/@me", { headers: { Authorization: `Bearer ${access.access_token}` }, redirect: "manual", signal: AbortSignal.timeout(6000) }));

      if (!identified.ok) return signInFailed(503);
      const user = yield* tryAccessPromise("decodeUser", async () => decodeUserId(await identified.json()));
      const member = yield* loadEventMember(env, transport, user.id);

      if (member instanceof Response) return signInFailed(member.status);
      const session = applicationToken();
      const sessionHash = yield* tryAccessPromise("digest", () => applicationDigest(session));
      const expiresAt = new Date(Date.parse(now) + 86_400_000).toISOString();
      yield* store.createSession(sessionHash, member.user.id, expiresAt);
      const next = eventCookie(request, "tt_event_next");
      const headers = new Headers({ Location: next !== null && SIGN_IN_RETURN.test(next) ? next : "/events", "Cache-Control": "no-store" });
      headers.append("Set-Cookie", eventSetCookie("tt_event_session", session, 86_400));
      headers.append("Set-Cookie", eventSetCookie("tt_event_oauth", "", 0));
      headers.append("Set-Cookie", eventSetCookie("tt_event_next", "", 0));

      for (const sharedPath of SESSION_SHARED_PATHS) headers.append("Set-Cookie", eventSetCookie("tt_event_session", session, 86_400, sharedPath));

      return new Response(null, { status: 303, headers });
    }).pipe(Effect.catch(() => Effect.succeed(signInFailed(503))));
  });
}

export const eventRoles = <R>(env: EventMemberEnv, transport: DiscordFetch<R>, actor: EventActor, purpose: "settings" | "delivery" = "settings"): Effect.Effect<readonly { readonly id: string; readonly name: string; readonly assignable: boolean }[], Error, R> =>
  Effect.gen(function* () {
    const roles = yield* adminRead(env, transport, `/guilds/${env.DISCORD_GUILD_ID}/roles`, decodeAssignmentRoles);
    const botId = (yield* adminRead(env, transport, "/users/@me", decodeUserId)).id;
    const bot = yield* adminRead(env, transport, `/guilds/${env.DISCORD_GUILD_ID}/members/${botId}`, decodeMember);
    const botRoles = roles.filter(role => bot.roles.includes(role.id) || role.id === env.DISCORD_GUILD_ID);
    const actorRoles = roles.filter(role => actor.roles.includes(role.id) || role.id === env.DISCORD_GUILD_ID);
    const permissions = (items: readonly (typeof assignmentRoleSchema.Type)[]) => items.reduce((mask, role) => mask | BigInt(role.permissions), 0n);
    const manages = (mask: bigint) => (mask & ((1n << 3n) | (1n << 28n))) !== 0n;
    const botTop = Math.max(0, ...botRoles.map(role => role.position));
    const actorTop = Math.max(0, ...actorRoles.map(role => role.position));
    const rankRoles = new Set(Object.values(yield* Effect.try({ try: () => decodeStringRecord(JSON.parse(env.DISCORD_RANK_ROLE_IDS ?? "{}")), catch: toError })));

    if (env.DISCORD_GM_ROLE_ID !== undefined) rankRoles.add(env.DISCORD_GM_ROLE_ID);

    const safePermissions = [0n, 6n, 8n, 9n, 10n, 11n, 12n, 14n, 15n, 16n, 18n, 20n, 21n, 25n, 26n, 31n, 32n, 35n, 36n, 37n, 38n, 39n, 42n, 45n, 46n, 49n, 50n].reduce((mask, bit) => mask | (1n << bit), 0n);

    return roles.filter(role => role.id !== env.DISCORD_GUILD_ID).map(role => ({ id: role.id, name: role.name,
      assignable: (purpose === "delivery" || !role.name.startsWith("tiger-event-")) && !role.managed && !rankRoles.has(role.id) && (BigInt(role.permissions) & ~safePermissions) === 0n && manages(permissions(botRoles))
        && (actor.isOwner || manages(permissions(actorRoles))) && role.position < botTop && (actor.isOwner || role.position < actorTop) }));
  });

export const eventSettingsAllowed = <R>(env: EventMemberEnv, transport: DiscordFetch<R>, actor: EventActor, input: import("./events-domain.ts").EventInput, permittedChannel?: EventChannel): Effect.Effect<Response | null, Error, R> =>
  Effect.gen(function* () {
    const required = [...input.requiredRoleIds, ...input.options.flatMap(option => option.requiredRoleIds)];

    if (required.length > 0 || input.attendeeRole.mode !== "none") {
      const roles = yield* eventRoles(env, transport, actor);

      if (required.some(id => !roles.some(role => role.id === id))) return eventResponse({ error: "A required Discord role no longer exists." }, 400);

      const attendeeRole = input.attendeeRole;

      if (attendeeRole.mode === "existing" && roles.some(role => role.id === attendeeRole.roleId && role.name.startsWith("tiger-event-"))) return eventResponse({ error: "Temporary event roles cannot be shared as existing roles. Rename the role first to keep and share it." }, 403);

      if (attendeeRole.mode === "existing" && !roles.some(role => role.id === attendeeRole.roleId && role.assignable)) return eventResponse({ error: "You and the bot must be able to manage the selected attendee role. Staff and privileged roles cannot be used." }, 403);

      if (input.attendeeRole.mode === "temporary") {
        const liveRoles = yield* adminRead(env, transport, `/guilds/${env.DISCORD_GUILD_ID}/roles`, decodeAssignmentRoles);
        const botId = (yield* adminRead(env, transport, "/users/@me", decodeUserId)).id;
        const bot = yield* adminRead(env, transport, `/guilds/${env.DISCORD_GUILD_ID}/members/${botId}`, decodeMember);
        const hasManage = (ids: readonly string[]) => (liveRoles.filter(role => ids.includes(role.id) || role.id === env.DISCORD_GUILD_ID).reduce((mask, role) => mask | BigInt(role.permissions), 0n) & ((1n << 3n) | (1n << 28n))) !== 0n;

        if (!hasManage(bot.roles) || !actor.isOwner && !hasManage(actor.roles)) return eventResponse({ error: "You and the bot need Manage Roles to create an attendee role." }, 403);
      }
    }

    if (input.createThread) {
      if (permittedChannel?.id === input.channelId && permittedChannel.canManageThreads !== undefined) {
        return permittedChannel.canManageThreads ? null : eventResponse({ error: "The bot needs permission to create and manage event threads." }, 403);
      }

      const [roles, channel, me] = yield* Effect.all([
        adminRead(env, transport, `/guilds/${env.DISCORD_GUILD_ID}/roles`, decodeRoles),
        adminRead(env, transport, `/channels/${input.channelId}`, decodeChannel),
        adminRead(env, transport, "/users/@me", decodeUserId),
      ], { concurrency: "unbounded" });

      const botId = me.id;
      const bot = yield* adminRead(env, transport, `/guilds/${env.DISCORD_GUILD_ID}/members/${botId}`, decodeMember);
      const mask = channelPermissions(env.DISCORD_GUILD_ID, roles, channel, bot.roles, botId);

      if ((mask & threadPermissions) !== threadPermissions) return eventResponse({ error: "The bot needs permission to create and manage event threads." }, 403);
    }

    return null;
  });

const decodeErrorBodyOption = Schema.decodeUnknownOption(Schema.Struct({ error: Schema.String }));

export async function readEventError(refusal: Response, fallback = "Guild membership could not be checked."): Promise<string> {
  const payload = await refusal.json().catch(() => null);
  const parsed = decodeErrorBodyOption(payload);

  return Option.isSome(parsed) ? parsed.value.error : fallback;
}

export async function membershipFailure(response: Response) {
  const message = await readEventError(response);

  if (response.status === 401) return { status: 401, reason: "unauthorized", message } as const;

  if (response.status === 403) return { status: 403, reason: "not_allowed", message } as const;

  return { reason: "membership", message } as const;
}

export type EventActionEnv<Objects extends object = object> = Omit<EventMemberEnv, "FORM_SECRET">
  & { readonly FORM_SECRET?: string | undefined; readonly EVENT_OBJECT?: Objects | undefined };

export type EventActionDeniedReason =
  | { readonly status: 401; readonly reason: "unauthorized"; readonly message: string }
  | { readonly status: 403; readonly reason: "not_allowed"; readonly message: string }
  | { readonly status: 404; readonly reason: "not_found"; readonly message: string };

export type EventActionUnavailableReason = {
  readonly reason: "binding" | "membership" | "read" | "access";
  readonly message: string;
};

export type ManagedEventRefusal = {
  readonly error: string;
  readonly status: 403 | 404;
};

export function authorizeManagedEvent<
  R,
  Objects extends object,
  Managed extends object,
  Target extends { readonly actor: EventActor },
  Denied,
  Unavailable,
>(
  env: EventActionEnv<Objects>,
  transport: DiscordFetch<R>,
  request: {
    readonly memberId: string;
    readonly verifiedMember?: EventActor | undefined;
    readonly verified?: Target | undefined;
  },
  storeContext: Context.Context<EventAccessStore | R>,
  tryExternal: <A, E, F>(work: Effect.Effect<A, F, R>, onError: () => E) => Effect.Effect<A, E>,
  options: {
    readonly lookup: (
      access: EventMemberEnv,
      objects: Objects,
      actor: EventActor,
      onRead: () => void,
    ) => Effect.Effect<Managed | ManagedEventRefusal, Error, R>;
    readonly build: (managed: Managed, actor: EventActor, access: EventMemberEnv) => Target;
    readonly denied: (failure: EventActionDeniedReason) => Denied;
    readonly unavailable: (failure: EventActionUnavailableReason) => Unavailable;
  },
): Effect.Effect<Target, Denied | Unavailable> {
  return Effect.gen(function* () {
    const secret = env.FORM_SECRET;

    if (secret === undefined || secret === "") {
      return yield* Effect.fail(options.unavailable({ reason: "binding", message: "Events are not available here." }));
    }

    if (request.verified !== undefined) {
      if (request.verified.actor.memberId !== request.memberId) {
        return yield* Effect.die(new Error("Verified actor does not match memberId."));
      }

      return request.verified;
    }

    const objects = env.EVENT_OBJECT;

    if (objects === undefined) {
      return yield* Effect.fail(options.unavailable({ reason: "binding", message: "Events are not available here." }));
    }

    const access: EventMemberEnv = { ...env, FORM_SECRET: secret };
    const loadedActor = request.verifiedMember ?? (yield* Effect.provideContext(loadEventActor(access, transport, request.memberId), storeContext));

    if (loadedActor instanceof Response) {
      const failure = yield* Effect.tryPromise({
        try: () => membershipFailure(loadedActor),
        catch: () => options.unavailable({ reason: "membership", message: "Guild membership could not be checked." }),
      });

      return yield* Effect.fail(failure.reason === "membership"
        ? options.unavailable(failure)
        : options.denied(failure));
    }

    if (loadedActor.memberId !== request.memberId) {
      return yield* Effect.die(new Error("Verified actor does not match memberId."));
    }

    let readDone = false;

    const managed = yield* tryExternal(
      options.lookup(access, objects, loadedActor, () => { readDone = true; }),
      () => options.unavailable(
        readDone
          ? { reason: "access", message: "Event access could not be checked. Try again." }
          : { reason: "read", message: "The event could not be read. Try again." },
      ),
    );

    if ("error" in managed) {
      return yield* Effect.fail(options.denied(
        managed.status === 404
          ? { status: 404, reason: "not_found", message: managed.error }
          : { status: 403, reason: "not_allowed", message: managed.error },
      ));
    }

    return options.build(managed, loadedActor, access);
  });
}
