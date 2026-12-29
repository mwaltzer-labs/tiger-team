import { readBoundedText } from "@tiger/core/bounded-stream";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { plannerTool } from "./capabilities/chat-tool.ts";
import { findLeaseLost, isLeaseStop } from "./capabilities/lease.ts";
import type { Operation } from "./capabilities/contract.ts";
import { callIdOrNew } from "./capabilities/tool-call.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import * as Schema from "effect/Schema";
import { recoverEffectVoid } from "./background-failures.ts";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as SchemaIssue from "effect/SchemaIssue";
import { strictFields } from "@tiger/core/schema";
import { Snowflake } from "./capabilities/discord-id.ts";
import { CHANNEL_BYTE_BUDGET, CHANNEL_CALL_CONFLICT, CHANNEL_LIMIT_ERROR, CHANNEL_READ_FAILED, CHANNEL_READ_LIMIT, CHANNEL_SCOPE, ChannelSource, ContextReply, channelRequestKey, channelSession, ChannelSession, readChannelContext, type ChannelAnchor, type ChannelReadReply, type ChannelReadStore, type StoredChannelRead } from "./capabilities/channel-reads.ts";
import { officersChannel, type DiscordFetch } from "@tiger/core/discord";
import { toError } from "@tiger/core/error";
import type { DiscordAdminEnv } from "./discord-admin.ts";
import { discordCaller, liveServer, type LiveServer } from "./discord-admin-plan.ts";
import { AdminHttpError, adminDiscord, freshDiscordReads } from "./discord-admin-http.ts";
import { channelPermissions } from "./discord-permissions.ts";
import { failureCode } from "./background-failures.ts";
import { ChannelContextStore, type ChannelReadRow } from "./stores/channel-context-store.ts";
import { D1Failed, tryD1Sync } from "./stores/d1.ts";
import type { BotOperation } from "./operation-layer.ts";
import { withForwards } from "./forwarded.ts";

const failContext = (operation: string, cause: Error): D1Failed => new D1Failed({ operation, cause });

const bits = Schema.String.check(Schema.isPattern(/^\d+$/u));

const channel = Schema.Struct({
  id: Snowflake,
  guild_id: Snowflake,
  type: Schema.Int,
  parent_id: Schema.optional(Schema.NullOr(Snowflake)),
  permission_overwrites: Schema.Array(Schema.Struct({ id: Snowflake, type: Schema.Literals([0, 1]), allow: bits, deny: bits })).pipe(Schema.withDecodingDefault(Effect.sync(() => []))),
});

const decodeChannel = Schema.decodeUnknownSync(channel);

const directChannel = Schema.Struct({
  id: Snowflake,
  type: Schema.Int,
  guild_id: Schema.optional(Schema.NullOr(Snowflake)),
  recipients: Schema.optional(Schema.Array(Schema.Struct({ id: Snowflake }))),
});

const decodeDirectChannel = Schema.decodeUnknownSync(directChannel);

const threadMember = Schema.Struct({ id: Snowflake, user_id: Snowflake });

const decodeThreadMember = Schema.decodeUnknownSync(threadMember);

const message = withForwards(Schema.Struct({
  id: Snowflake,
  channel_id: Snowflake,
  guild_id: Schema.optional(Snowflake),
  content: Schema.String,
  timestamp: Schema.String,
  edited_timestamp: Schema.optional(Schema.NullOr(Schema.String)),
  type: Schema.Int,
  author: Schema.Struct({
    id: Snowflake,
    username: Schema.String,
    global_name: Schema.optional(Schema.NullOr(Schema.String)),
    bot: Schema.optional(Schema.Boolean),
  }),
  webhook_id: Schema.optional(Snowflake),
}));

type ContextMessage = typeof message.Type;

const decodeMessage = Schema.decodeUnknownSync(message);

const decodeMessages = Schema.decodeUnknownSync(Schema.Array(message));

const decodeSearchMessages = Schema.decodeUnknownSync(Schema.Struct({
  messages: Schema.Array(Schema.Array(message).check(Schema.isMaxLength(25))).check(Schema.isMaxLength(25)),
}));

const decodeJson = Schema.decodeUnknownSync(Schema.Json);

export const PRELOAD_LIMIT = 30;

export const PRELOAD_MIN = 25;

export const PRELOAD_PAGES = 5;

const PRELOAD_PAGING_MS = 5_000;

export const PRELOAD_CALL = "preload-channel";

export const REPLY_CALL = "preload-reply";

const PRELOAD_TEXT = 12_000;

const EXCERPT_MIN = 120;

const EXCERPT_MAX = 800;

const EVIDENCE_LIMIT = 60;

const Source = Schema.Struct({
  ...ChannelSource.fields, id: Snowflake, channel_id: Snowflake, author_id: Schema.optional(Snowflake),
});

type Source = typeof Source.Type;

const savedMessages = Schema.Array(Source).check(Schema.isMaxLength(EVIDENCE_LIMIT));

const decodeEvidence = Schema.decodeUnknownOption(Schema.Struct({ messages: savedMessages }));

const decodeContextReply = Schema.decodeUnknownSync(Schema.Struct({ ...ContextReply.fields, messages: savedMessages }));

export type PreloadMessage = Source;

export type MessageAuthor = { readonly id: string; readonly username: string; readonly global_name?: string | null | undefined };

export function serverNames(authors: readonly MessageAuthor[]): Effect.Effect<ReadonlyMap<string, string>, never, ChannelContextStore> {
  const ids = [...new Set(authors.map(author => author.id))].slice(0, 100);

  if (ids.length === 0) return Effect.succeed(new Map());

  return Effect.flatMap(ChannelContextStore, store => store.readServerNames(ids)).pipe(
    Effect.map(rows => new Map(rows.map(row => [row.id, row.display_name]))),
    Effect.catch(error => {
      const lease = findLeaseLost(error);

      return lease !== null ? Effect.die(lease) : Effect.succeed(new Map<string, string>());
    }),
  );
}

export function authorName(author: MessageAuthor, names: ReadonlyMap<string, string>): string {
  const name = [names.get(author.id), author.global_name, author.username].map(value => value?.trim() ?? "").find(value => value !== "");

  return (name ?? author.username).slice(0, 80);
}

async function readBody(response: Response): Promise<Schema.Json> {
  const reader = response.body?.getReader();

  if (!reader) throw new Error("Discord returned no message data.");

  try {
    const text = await readBoundedText(reader, 256_000, new TextDecoder());

    if (text === null) throw new Error("Discord message data is too large.");

    return decodeJson(JSON.parse(text));
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

export const readJson = (response: Response): Effect.Effect<Schema.Json, Error> =>
  Effect.tryPromise({ try: () => readBody(response), catch: toError });

export const readDiscord = <A, R>(env: Pick<DiscordAdminEnv, "DISCORD_BOT_TOKEN">, transport: DiscordFetch<R>, path: string, decode: (raw: Schema.Json) => A, method = "GET", body?: Schema.Json): Effect.Effect<A, Error, R> =>
  adminDiscord(env, transport, path, method, body).pipe(
    Effect.flatMap(readJson),
    Effect.flatMap(raw => Effect.try({ try: () => decode(raw), catch: toError })),
  );

const PRIVATE_THREAD = 12;

export function replyChannelKind(env: Pick<DiscordAdminEnv, "DISCORD_BOT_TOKEN" | "DISCORD_GUILD_ID" | "DISCORD_OFFICERS_CHANNEL_ID">, transport: DiscordFetch, channelId: string): Effect.Effect<"open" | "private_thread" | "unreadable"> {
  return readDiscord(env, transport, `/channels/${channelId}`, decodeChannel).pipe(
    Effect.map(current => {
      if (current.id !== channelId || current.guild_id !== env.DISCORD_GUILD_ID) return "unreadable" as const;
      const officers = officersChannel(env);

      return current.type === PRIVATE_THREAD && (officers === null || current.parent_id !== officers) ? "private_thread" as const : "open" as const;
    }),
    Effect.catch(() => Effect.succeed("unreadable" as const)),
  );
}

function permissionTarget<R>(env: Pick<DiscordAdminEnv, "DISCORD_BOT_TOKEN" | "DISCORD_GUILD_ID">, transport: DiscordFetch<R>, server: LiveServer, channelId: string) {
  return Effect.map(readDiscord(env, transport, `/channels/${channelId}`, decodeChannel), current => {
    if (current.id !== channelId || current.guild_id !== env.DISCORD_GUILD_ID) return null;

    if ([10, 11, 12].includes(current.type)) {
      const parent = server.channels.find(item => item.id === current.parent_id);

      return parent ? { current, target: { ...current, permission_overwrites: parent.permission_overwrites } } : null;
    }

    return [0, 2, 5].includes(current.type) ? { current, target: current } : null;
  });
}

export type ReadableChannel =
  | { readonly kind: "own-message" }
  | { readonly kind: "direct" }
  | { readonly kind: "guild"; readonly id: string; readonly type: number; readonly parentId: string | null };

export function readableChannel<R>(env: Pick<DiscordAdminEnv, "DISCORD_BOT_TOKEN" | "DISCORD_GUILD_ID">, transport: DiscordFetch<R>, requester: string, channelId: string): Effect.Effect<ReadableChannel | null, D1Failed, ChannelContextStore | R> {
  return Effect.gen(function* () {
    const owner = yield* Effect.flatMap(ChannelContextStore, store => store.readDmOwner(channelId));

    if (owner !== null) {
      if (owner.user_id !== requester) return null;
      const current = yield* readDiscord(env, transport, `/channels/${channelId}`, decodeDirectChannel).pipe(Effect.mapError(cause => failContext("channel-context.readDirectChannel", cause)));

      return current.id === channelId && current.type === 1 && current.guild_id == null
        && current.recipients?.length === 1 && current.recipients[0]?.id === requester
        ? { kind: "direct" }
        : null;
    }

    return yield* Effect.gen(function* () {
      const server = yield* liveServer(env, transport);
      const caller = yield* discordCaller(env, transport, requester, server.roles);
      const found = yield* permissionTarget(env, transport, server, channelId);

      if (found === null) return null;
      const { current, target } = found;
      const permissions = caller.owner ? ~0n : channelPermissions(env.DISCORD_GUILD_ID, server.roles, target, caller.roles, caller.id);
      const history = 1024n | 65536n;

      if ((permissions & history) !== history) return null;

      if (current.type === 2) return { kind: "own-message" as const };

      if (current.type === PRIVATE_THREAD && (permissions & (1n << 34n)) === 0n) {
        const member = yield* readDiscord(env, transport, `/channels/${channelId}/thread-members/${requester}`, decodeThreadMember);

        if (member.id !== channelId || member.user_id !== requester) return null;
      }

      return { kind: "guild" as const, id: current.id, type: current.type, parentId: current.parent_id ?? null };
    }).pipe(Effect.mapError(cause => failContext("channel-context.readGuildChannel", cause)));
  });
}

export function canRead<R>(env: Pick<DiscordAdminEnv, "DISCORD_BOT_TOKEN" | "DISCORD_GUILD_ID">, transport: DiscordFetch<R>, requester: string, channelId: string): Effect.Effect<boolean, D1Failed, ChannelContextStore | R> {
  return Effect.map(readableChannel(env, transport, requester, channelId), access => access !== null && access.kind !== "own-message");
}

export function readChannelAnchor(requestId: string, requester: string): Effect.Effect<Option.Option<ChannelAnchor>, D1Failed, ChannelContextStore> {
  return Effect.map(Effect.flatMap(ChannelContextStore, store => store.readAnchor(requestId, requester)), row =>
    row === null ? Option.none() : Option.some({ channelId: row.channel_id, referenceId: row.reference_id }));
}

function requireChannelAnchor(requestId: string, requester: string): Effect.Effect<ChannelAnchor, D1Failed, ChannelContextStore> {
  return Effect.flatMap(readChannelAnchor(requestId, requester), saved =>
    Option.isNone(saved)
      ? Effect.fail(failContext("channel-context.requireAnchor", new Schema.SchemaError(new SchemaIssue.InvalidValue({ message: "Channel anchor is missing or invalid" }))))
      : Effect.succeed(saved.value));
}

function decodeBoundedMessages(raw: Schema.Json, limit: number): ContextMessage[] {
  const items = decodeMessages(raw);

  if (items.length > limit) throw new Schema.SchemaError(new SchemaIssue.InvalidValue({ message: `Expected at most ${limit} messages` }));

  return [...items];
}

function recentMessages<R>(env: DiscordAdminEnv, transport: DiscordFetch<R>, saved: ChannelAnchor, requestId: string, limit: number): Effect.Effect<ContextMessage[], Error, R> {
  return Effect.gen(function* () {
    const messages = yield* readDiscord(env, transport, `/channels/${saved.channelId}/messages?before=${requestId}&limit=${limit}`, raw => decodeBoundedMessages(raw, limit));

    if (saved.referenceId && !messages.some(item => item.id === saved.referenceId)) {
      const target = yield* readDiscord(env, transport, `/channels/${saved.channelId}/messages/${saved.referenceId}`, decodeMessage).pipe(
        Effect.catch(error => error instanceof AdminHttpError && error.status === 404 ? Effect.succeed(null) : Effect.fail(error)),
      );

      if (target !== null) messages.unshift(target);
    }

    return messages;
  });
}

const MESSAGE_ENCODER = new TextEncoder();

function pickMessages(env: DiscordAdminEnv, channelId: string, requestId: string, messages: readonly ContextMessage[], names: ReadonlyMap<string, string>, seen: Set<string>, budget: number, cap: number) {
  const selected: Source[] = [];
  let used = 0;

  for (const item of messages) {
    if (!eligible(env, channelId, requestId, item) || seen.has(item.id)) continue;

    if (seen.size >= 25) break;
    const entry = sourceOf(env, item, item.content.slice(0, EXCERPT_MAX), names);
    const size = MESSAGE_ENCODER.encode(JSON.stringify(entry)).length;

    if (budget - used < size) break;
    used += size;
    seen.add(item.id);
    selected.push(entry);

    if (selected.length === cap) break;
  }

  return { selected, used };
}

function eligible(env: DiscordAdminEnv, channelId: string, requestId: string, item: ContextMessage): boolean {
  return item.channel_id === channelId && (!item.guild_id || item.guild_id === env.DISCORD_GUILD_ID) && BigInt(item.id) < BigInt(requestId)
    && [0, 19].includes(item.type) && !item.author.bot && !item.webhook_id && item.content.trim() !== "";
}

const sourceOf = (env: DiscordAdminEnv, item: ContextMessage, content: string, names: ReadonlyMap<string, string>): Source => ({ id: item.id, channel_id: item.channel_id, author: authorName(item.author, names), author_id: item.author.id, timestamp: item.timestamp, edited_timestamp: item.edited_timestamp ?? null, content, url: `https://discord.com/channels/${env.DISCORD_GUILD_ID}/${item.channel_id}/${item.id}` });

function replySource(env: DiscordAdminEnv, channelId: string, requestId: string, target: ContextMessage, names: ReadonlyMap<string, string>): Effect.Effect<Source | null, D1Failed, ChannelContextStore> {
  const shown = sourceOf(env, target, target.content.slice(0, EXCERPT_MAX), names);

  if (eligible(env, channelId, requestId, target)) return Effect.succeed(shown);

  if (target.author.id !== env.DISCORD_APPLICATION_ID || !eligible(env, channelId, requestId, { ...target, author: { ...target.author, bot: false } })) return Effect.succeed(null);

  return Effect.map(Effect.flatMap(ChannelContextStore, store => store.hasBotMessage(target.id)), has =>
    has ? null : { ...shown, author: "you (the bot)", author_id: undefined });
}

export function excerptLimit(lengths: readonly number[], budget: number): number {
  const fits = (limit: number) => lengths.reduce((sum, length) => sum + Math.min(length, limit), 0) <= budget;
  let low = EXCERPT_MIN;
  let high = EXCERPT_MAX;

  if (fits(high)) return high;

  while (low < high) {
    const middle = Math.ceil((low + high) / 2);

    if (fits(middle)) low = middle;
    else high = middle - 1;
  }

  return low;
}

export function excerpt(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 1).trimEnd()}…`;
}

export type Preload = { readonly messages: readonly Source[]; readonly replyTarget: Source | null; readonly replyTo: string | null } | { readonly error: string };

export function readPreload<R>(env: DiscordAdminEnv, transport: DiscordFetch<R>, requestId: string, requester: string, until: number = Date.now() + PRELOAD_PAGING_MS): Effect.Effect<Preload, never, ChannelContextStore | R> {
  return Effect.gen(function* () {
    const saved = yield* requireChannelAnchor(requestId, requester);

    if (!(yield* canRead(env, transport, requester, saved.channelId))) return { error: "You cannot read message history here." };

    const { newest, target } = yield* Effect.gen(function* () {
      const readPage = (before: string) => readDiscord(env, transport, `/channels/${saved.channelId}/messages?before=${before}&limit=${PRELOAD_LIMIT}`, raw => decodeBoundedMessages(raw, PRELOAD_LIMIT));
      let page = yield* readPage(requestId);
      const pages = [...page];
      const found = new Map<string, ContextMessage>();

      const take = (items: readonly ContextMessage[]) => { for (const item of items) if (item.id !== saved.referenceId && eligible(env, saved.channelId, requestId, item)) found.set(item.id, item); };

      take(page);

      for (let read = 1; found.size < PRELOAD_MIN && page.length === PRELOAD_LIMIT && read < PRELOAD_PAGES && Date.now() < until; read++) {
        const oldest = page.reduce((low, item) => BigInt(item.id) < BigInt(low.id) ? item : low).id;
        const older = yield* Effect.result(readPage(oldest));

        if (Result.isFailure(older)) {
          console.warn(JSON.stringify({ event: "channel_preload_older_failed", requestId, failure: failureCode(older.failure) }));
          break;
        }

        page = older.success;
        pages.push(...page);
        take(page);
      }

      let foundTarget = saved.referenceId === null ? undefined : pages.find(item => item.id === saved.referenceId);

      if (saved.referenceId !== null && foundTarget === undefined) {
        foundTarget = yield* readDiscord(env, transport, `/channels/${saved.channelId}/messages/${saved.referenceId}`, decodeMessage).pipe(
          Effect.catch(error => error instanceof AdminHttpError && error.status === 404 ? Effect.succeed(undefined) : Effect.fail(error)),
        );
      }

      return { newest: [...found.values()].sort((a, b) => Number(BigInt(b.id) - BigInt(a.id))).slice(0, PRELOAD_LIMIT), target: foundTarget };
    }).pipe(Effect.mapError(cause => failContext("channel-context.readPreload", cause)));

    const names = yield* serverNames([...newest, ...target === undefined ? [] : [target]].map(item => item.author));
    const replyTarget = target === undefined ? null : yield* replySource(env, saved.channelId, requestId, target, names);
    const limit = excerptLimit(newest.map(item => item.content.length), PRELOAD_TEXT);
    const messages = newest.reverse().map(item => sourceOf(env, item, excerpt(item.content, limit), names));

    return { messages, replyTarget, replyTo: replyTarget?.url ?? null };
  }).pipe(
    Effect.catch(() => Effect.succeed({ error: "I could not read channel messages. Check access or try again later." })),
  );
}

export function recordPreload(requestId: string, preload: Preload): Effect.Effect<void, D1Failed, ChannelContextStore> {
  if ("error" in preload) return Effect.void;

  return Effect.gen(function* () {
    const store = yield* ChannelContextStore;
    yield* store.recordPreloadTrace(requestId, PRELOAD_CALL, JSON.stringify({ messages: preload.messages }), new Date().toISOString());

    if (preload.replyTarget !== null) {
      yield* store.recordPreloadTrace(requestId, REPLY_CALL, JSON.stringify({ messages: [preload.replyTarget] }), new Date().toISOString());
    }
  });
}

export function readSavedPreload(requestId: string): Effect.Effect<Preload | null, D1Failed, ChannelContextStore> {
  return Effect.map(Effect.flatMap(ChannelContextStore, store => store.readSavedPreloadTraces(requestId, PRELOAD_CALL, REPLY_CALL)), rows => {
    const saved = new Map<string, readonly Source[]>();

    for (const row of rows) {
      try {
        const parsed = decodeEvidence(JSON.parse(row.result));

        if (Option.isSome(parsed)) saved.set(row.call_id, parsed.value.messages);
      } catch {}
    }

    const messages = saved.get(PRELOAD_CALL);

    if (messages === undefined) return null;
    const replyTarget = saved.get(REPLY_CALL)?.[0] ?? null;

    return { messages, replyTarget, replyTo: replyTarget?.url ?? null };
  });
}

const CHANNEL_READ_LEASE_MS = 15_000;

const CHANNEL_READ_POLL_MIN_MS = 50;

const CHANNEL_READ_POLL_MAX_MS = 500;

const CHANNEL_CAS_ATTEMPTS = 8;

const decodeStoredSeenIds = Schema.decodeUnknownSync(Schema.Array(Schema.String));

type ChannelClaim =
  | { readonly kind: "owned" }
  | { readonly kind: "done"; readonly result: StoredChannelRead };

const freshChannelRead = (reply: ChannelReadReply): StoredChannelRead => ({ kind: "fresh", reply });

const decodeErrorReplyOption = Schema.decodeUnknownOption(Schema.Struct({ error: Schema.String }), strictFields);

function savedChannelRead(raw: string): StoredChannelRead {
  const data: unknown = JSON.parse(raw);
  const refusal = decodeErrorReplyOption(data);

  return { kind: "saved", reply: Option.isSome(refusal) ? refusal.value : decodeContextReply(data) };
}

export function d1ChannelStore(requestId: string): ChannelReadStore {
  const slots = JSON.stringify(Array.from({ length: CHANNEL_READ_LIMIT }, (_, i) => i + 1));

  return {
    run: (callId, query, execute) => Effect.gen(function* () {
      const readRow = (id: string) => Effect.flatMap(ChannelContextStore, store => store.readChannelRead(requestId, id));

      const reserve = (id: string, requestKey: string, owner: string) => {
        const now = Date.now();

        return Effect.flatMap(ChannelContextStore, store => store.reserveChannelRead({
          requestId,
          callId: id,
          requestKey,
          owner,
          leaseUntil: now + CHANNEL_READ_LEASE_MS,
          createdAt: new Date(now).toISOString(),
          slotsJson: slots,
        }));
      };

      const waitOrTakeOver = (id: string, requestKey: string, owner: string): Operation<ChannelClaim> => Effect.gen(function* () {
        const deadline = (yield* Clock.currentTimeMillis) + CHANNEL_READ_LEASE_MS;

        let limitMs = CHANNEL_READ_POLL_MAX_MS;

        const poll: Operation<ChannelClaim | undefined> = Effect.gen(function* () {
          let existing = yield* readRow(id);

          if (existing === null) {
            if ((yield* reserve(id, requestKey, owner)) !== null) return { kind: "owned" };
            existing = yield* readRow(id);

            if (existing === null) return { kind: "done", result: freshChannelRead({ error: CHANNEL_LIMIT_ERROR }) };
          }

          if (existing.request_key !== requestKey) return { kind: "done", result: freshChannelRead({ error: CHANNEL_CALL_CONFLICT }) };

          if (existing.result !== null) return { kind: "done", result: savedChannelRead(existing.result) };
          const now = yield* Clock.currentTimeMillis;

          if (existing.lease_until <= now) {
            const previousOwner = existing.owner;

            const taken = yield* Effect.flatMap(ChannelContextStore, store => store.takeOverChannelRead({
              owner,
              leaseUntil: now + CHANNEL_READ_LEASE_MS,
              requestId,
              callId: id,
              previousOwner,
              nowMs: now,
            }));

            return taken ? { kind: "owned" } : undefined;
          }

          limitMs = Math.min(existing.lease_until - now, deadline - now);

          return now >= deadline ? { kind: "done", result: freshChannelRead({ error: CHANNEL_READ_FAILED }) } : undefined;
        });

        const wait = Schedule.exponential(CHANNEL_READ_POLL_MIN_MS).pipe(
          Schedule.modifyDelay(({ duration }) => Effect.succeed(Duration.min(duration, Duration.millis(Math.min(limitMs, CHANNEL_READ_POLL_MAX_MS))))),
        );

        const claim = yield* poll.pipe(Effect.repeat({ schedule: wait, until: found => found !== undefined }));

        return claim ?? { kind: "done", result: freshChannelRead({ error: CHANNEL_READ_FAILED }) };
      });

      const requestKey = channelRequestKey(query);
      const owner = crypto.randomUUID();
      const inserted = yield* reserve(callId, requestKey, owner);

      if (inserted === null) {
        const claim = yield* waitOrTakeOver(callId, requestKey, owner);

        if (claim.kind === "done") return claim.result;
      }

      const outcome = yield* execute().pipe(
        Effect.tapCause(cause => isLeaseStop(cause)
          ? recoverEffectVoid("channel_context_recovery", "release_channel_read", Effect.flatMap(ChannelContextStore, store => store.releaseChannelRead(requestId, callId, owner)))
          : Effect.void),
      );

      if (outcome.kind === "reply") {
        const replyJson = JSON.stringify(outcome.reply);

        for (let attempt = 0; attempt < CHANNEL_CAS_ATTEMPTS; attempt += 1) {
          const updated = yield* Effect.flatMap(ChannelContextStore, store => store.saveChannelReadReply(requestId, callId, owner, replyJson));

          if (updated) return freshChannelRead(outcome.reply);
          const settled = yield* waitOrTakeOver(callId, requestKey, owner);

          if (settled.kind === "done") return settled.result;
        }

        return freshChannelRead({ error: CHANNEL_READ_FAILED });
      }

      for (let attempt = 0; attempt < CHANNEL_CAS_ATTEMPTS; attempt += 1) {
        const rows = yield* Effect.flatMap(ChannelContextStore, store => store.listChannelReads(requestId));
        let committed = 0;
        let usedBytes = 0;
        const seen = new Set<string>();
        let mine: ChannelReadRow | undefined;

        for (const row of rows) {
          if (row.call_id === callId) mine = row;

          if (row.result === null) continue;
          committed += 1;
          usedBytes += row.used_bytes;

          for (const id of decodeStoredSeenIds(JSON.parse(row.seen_ids))) seen.add(id);
        }

        if (mine === undefined) return freshChannelRead({ error: CHANNEL_LIMIT_ERROR });

        if (mine.result !== null) return savedChannelRead(mine.result);

        if (mine.owner !== owner) {
          const settled = yield* waitOrTakeOver(callId, requestKey, owner);

          if (settled.kind === "done") return settled.result;
          continue;
        }

        const picked = outcome.pick(seen, Math.max(0, CHANNEL_BYTE_BUDGET - usedBytes));
        const reply: ChannelReadReply = { messages: picked.selected, scope: CHANNEL_SCOPE, limited: true };
        const addedIds = picked.selected.map(item => item.id);

        const updated = yield* Effect.flatMap(ChannelContextStore, store => store.commitChannelRead({
          usedBytes: picked.used,
          seenIdsJson: JSON.stringify(addedIds),
          resultJson: JSON.stringify(reply),
          requestId,
          callId,
          owner,
          committed,
          byteBudget: CHANNEL_BYTE_BUDGET,
        }));

        if (updated) return freshChannelRead(reply);
      }

      return freshChannelRead({ error: CHANNEL_READ_FAILED });
    }),
  };
}

function buildChannelSession(env: DiscordAdminEnv, transport: DiscordFetch<BotOperation>, requestId: string, requester: string) {
  return channelSession({
    anchor: () => requireChannelAnchor(requestId, requester),
    canRead: channelId => canRead(env, freshDiscordReads(transport), requester, channelId),
    fetch: (saved, query) => Effect.gen(function* () {
      let messages: ContextMessage[];

      if (query) {
        const params = new URLSearchParams({ content: query, channel_id: saved.channelId, max_id: requestId, limit: "6", sort_by: "timestamp", sort_order: "desc" });
        const response = yield* adminDiscord(env, transport, `/guilds/${env.DISCORD_GUILD_ID}/messages/search?${params}`);

        if (response.status === 202) return null;
        const raw = yield* readJson(response);
        messages = yield* Effect.try({ try: () => decodeSearchMessages(raw).messages.flat(), catch: toError });
      } else {
        messages = yield* recentMessages(env, transport, saved, requestId, 25);
      }

      const names = yield* serverNames(messages.map(item => item.author));

      return (seen: Set<string>, remaining: number) => pickMessages(env, saved.channelId, requestId, messages, names, seen, remaining, query === undefined ? 25 : 6);
    }).pipe(Effect.mapError(cause => failContext("channel-context.fetch", cause))),
  }, d1ChannelStore(requestId));
}

export function channelContextTools(env: DiscordAdminEnv, transport: DiscordFetch<BotOperation>, requestId: string, requester: string): ReadOnlyTextTool<Error | D1Failed, BotOperation>[] {
  return [
    plannerTool(readChannelContext, call => Context.make(ChannelSession, { ...buildChannelSession(env, transport, requestId, requester), callId: callIdOrNew(call?.id) })),
  ];
}

type ChannelCheck = { readonly valid: boolean; readonly urls: readonly string[]; readonly retry?: boolean };

export function checkChannelContext<R>(env: DiscordAdminEnv, transport: DiscordFetch<R>, requestId: string, requester: string): Effect.Effect<ChannelCheck, D1Failed, ChannelContextStore | R> {
  return Effect.gen(function* () {
    const rows = yield* Effect.flatMap(ChannelContextStore, store => store.listChannelContextTraces(requestId));

    if (rows.length === 0) return { valid: true, urls: [] };

    return yield* Effect.gen(function* () {
      const saved = yield* requireChannelAnchor(requestId, requester);

      if (!(yield* canRead(env, transport, requester, saved.channelId))) return { valid: false, urls: [] };

      const parsedRows = yield* tryD1Sync("channel-context.parseTraces", () => {
        const sources = new Map<string, Source>();
        const linked = new Map<string, Source>();

        for (const row of rows) {
          if (row.call_id === PRELOAD_CALL) continue;
          const parsed = decodeEvidence(JSON.parse(row.result));

          if (Option.isNone(parsed)) continue;

          for (const item of parsed.value.messages) {
            if (item.channel_id !== saved.channelId || item.url !== `https://discord.com/channels/${env.DISCORD_GUILD_ID}/${saved.channelId}/${item.id}`) return null;
            sources.set(item.id, item);

            if (row.call_id !== REPLY_CALL) linked.set(item.id, item);
          }
        }

        return { sources, linked };
      });

      if (parsedRows === null) return { valid: false, urls: [] };
      const { sources, linked } = parsedRows;

      if (sources.size > EVIDENCE_LIMIT) return { valid: false, urls: [] };

      if (sources.size === 0) return { valid: true, urls: [] };

      const matched = yield* Effect.gen(function* () {
        const recent = yield* readDiscord(env, transport, `/channels/${saved.channelId}/messages?before=${requestId}&limit=${PRELOAD_LIMIT}`, raw => decodeBoundedMessages(raw, PRELOAD_LIMIT));
        const current = new Map(recent.map(item => [item.id, item]));

        for (const item of sources.values()) {
          const live = current.get(item.id) ?? (yield* readDiscord(env, transport, `/channels/${saved.channelId}/messages/${item.id}`, decodeMessage));

          if (live.id !== item.id || live.channel_id !== saved.channelId || live.guild_id && live.guild_id !== env.DISCORD_GUILD_ID
            || live.content.slice(0, 800) !== item.content || (live.edited_timestamp ?? null) !== item.edited_timestamp) return false;
        }

        return true;
      }).pipe(Effect.mapError(cause => failContext("channel-context.verifyLive", cause)));

      if (!matched) return { valid: false, urls: [] };

      return { valid: yield* canRead(env, transport, requester, saved.channelId), urls: [...linked.values()].slice(0, 3).map(item => item.url) };
    }).pipe(
      Effect.catch(failure => {
        const cause = failure.cause;
        const retry = !(cause instanceof AdminHttpError && [403, 404].includes(cause.status));
        console.warn(JSON.stringify({ event: "channel_context_check_failed", requestId, failure: failureCode(cause) }));

        return Effect.succeed({ valid: false, urls: [], retry });
      }),
    );
  });
}
