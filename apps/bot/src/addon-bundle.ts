import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { lockouts } from "./addon-raids.ts";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { CHARACTER_CLASSES } from "@tiger/core/character-classes";
import { bounties, guildBank } from "./addon-actions.ts";
import type { AddonCall } from "./addon-api.ts";
import { memberCalendar } from "./addon-calendar.ts";
import { coaching } from "./addon-coach.ts";
import { etagMatches, PRIVATE_NO_STORE_HEADERS, refusal } from "./addon-http.ts";
import { buildLedgerReply } from "./addon-ledger.ts";
import { AuctionHouse } from "./cartridges/auction-house/service.ts";
import { escapeWowText, memberStrategies } from "./addon-strategies.ts";
import { recoverCauseWith } from "./background-failures.ts";
import { sha256Hex } from "@tiger/core/crypto";
import { tryD1 } from "./stores/d1.ts";
import { MemberKeyStore } from "./stores/member-key-store.ts";
import { NewsStore } from "./stores/news-store.ts";
import { SettingsStore } from "./stores/settings-store.ts";
import { WorkOrderStore, type WorkOrderView } from "./stores/work-order-store.ts";

const MAX_NEWS_CONTENT = 1600;

const MAX_NEWS_URL = 300;

const NEWS_ELLIPSIS = "...";

function trimOddTrailingPipe(text: string): string {
  let pipes = 0;

  for (let index = text.length - 1; index >= 0 && text[index] === "|"; index -= 1) pipes += 1;

  return pipes % 2 === 1 ? text.slice(0, -1) : text;
}

function safeSlicePrefix(text: string, maxUnits: number): string {
  let end = Math.min(text.length, maxUnits);

  if (end > 0) {
    const code = text.charCodeAt(end - 1);

    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }

  return text.slice(0, end);
}

function formatNewsContent(raw: string): string {
  const normalized = escapeWowText(raw.replaceAll(/[\s\u200B-\u200D\u2060]+/gu, " ").trim()).replaceAll(/ {2,}/gu, " ").trim();

  if (normalized.length <= MAX_NEWS_CONTENT) return normalized;
  const limit = MAX_NEWS_CONTENT - NEWS_ELLIPSIS.length;
  const window = safeSlicePrefix(normalized, limit + 1);
  const minSentence = Math.floor(limit * 0.65);
  let cut = -1;

  for (const match of window.matchAll(/[.!?](?=\s)/gu)) {
    if (match.index >= minSentence && match.index < limit) cut = match.index + 1;
  }

  if (cut < 0) {
    const space = window.lastIndexOf(" ");

    cut = space > 0 ? space : limit;
  }

  const candidate = safeSlicePrefix(normalized, cut).replace(/[\s,.;:]+$/u, "");
  const trimmed = trimOddTrailingPipe(candidate.length > 0 ? candidate : safeSlicePrefix(normalized, limit));

  return `${trimmed}${NEWS_ELLIPSIS}`;
}

function formatNewsUrl(raw: string): string {
  const trimmed = raw.trim();

  if (trimmed.length === 0 || !trimmed.startsWith("https://") || /[\s\p{Cc}]/u.test(trimmed)) return "";
  const rest = trimmed.slice(8);
  const authorityEnd = rest.search(/[/?#]/u);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);

  if (authority.length === 0 || authority.includes("@") || authority.includes("\\")) return "";

  if (authority.startsWith("[")) {
    const match = /^\[[^\]]+\](?::(.*))?$/u.exec(authority);

    if (match === null) return "";

    if (match[1] !== undefined) {
      if (!/^\d+$/u.test(match[1])) return "";
      const port = Number(match[1]);

      if (port < 1 || port > 65535) return "";
    }
  } else {
    const colon = authority.indexOf(":");
    const rawHost = colon === -1 ? authority : authority.slice(0, colon);

    if (colon !== -1) {
      const rawPort = authority.slice(colon + 1);

      if (!/^\d+$/u.test(rawPort)) return "";
      const port = Number(rawPort);

      if (port < 1 || port > 65535) return "";
    }

    const host = rawHost.endsWith(".") ? rawHost.slice(0, -1) : rawHost;

    if (host.length === 0 || host.startsWith(".") || host.includes("..")) return "";

    for (const label of host.split(".")) {
      if (label.length === 0 || label.startsWith("-") || label.endsWith("-") || !/^[\w\u0080-\uFFFF-]+$/u.test(label) || !/[A-Za-z0-9\u0080-\uFFFF]/u.test(label)) {
        return "";
      }
    }
  }

  const parsed = URL.parse(trimmed);

  if (parsed === null || parsed.protocol !== "https:" || parsed.hostname.length === 0 || parsed.username.length > 0 || parsed.password.length > 0) return "";
  const encoded = trimmed.replaceAll("|", "%7C");
  const escaped = escapeWowText(encoded);

  return Array.from(escaped).length <= MAX_NEWS_URL ? escaped : "";
}

export function news(now: string) {
  return Effect.gen(function* () {
    const start = new Date(Date.parse(now) - 7 * 86400000).toISOString();
    const posts = yield* (yield* NewsStore).listPostedItemsForDay(start, now);

    return {
      news: posts.filter(post => post.published_at >= start && post.published_at < now).reverse().map(post => {
        const words = new Set(`${post.title} ${post.summary}`.toLowerCase().split(/[^a-z]+/u));

        return {
          id: escapeWowText(post.id), title: escapeWowText(post.title), summary: escapeWowText(post.summary),
          content: formatNewsContent(post.content), url: formatNewsUrl(post.url),
          published_at: escapeWowText(post.published_at), classes: CHARACTER_CLASSES.filter(name => words.has(name) || words.has(`${name}s`)),
        };
      }),
    };
  });
}

function safeOrder(order: WorkOrderView) {
  return Object.fromEntries(Object.entries(order).map(([key, value]) => [key, Predicate.isString(value) ? escapeWowText(value) : value]));
}

const decodeState = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  seq: Schema.Int, domains: Schema.Record(Schema.String, Schema.Struct({ seq: Schema.Int, etag: Schema.String })),
})));

type Slice = readonly [string, object | null];

function revisions(member: string, now: string, prior: string | null, slices: readonly Slice[], since: number, request: Request) {
  return Effect.gen(function* () {
    const previous = Option.getOrNull(decodeState(prior));
    const unavailable: string[] = [];
    const available: (readonly [string, object])[] = [];

    for (const [name, data] of slices) {
      if (data === null) unavailable.push(name);
      else available.push([name, data]);
    }

    const etags = yield* tryD1("addon.bundle.hash", () => Promise.all(
      available.map(([, data]) => sha256Hex(JSON.stringify("revision" in data ? data.revision : data))),
    ));

    const domains: Record<string, { seq: number; etag: string }> = {};
    const changed: Slice[] = [];
    const last = previous?.seq ?? 0;
    let seq = last;

    for (let index = 0; index < available.length; index += 1) {
      const entry = available[index];
      const etag = etags[index];

      if (entry === undefined || etag === undefined) continue;
      const [name, data] = entry;
      const old = previous?.domains[name];
      const version = old?.etag === etag ? old.seq : last + 1;

      domains[name] = { seq: version, etag };
      seq = Math.max(seq, version);

      if (version > since || since > last) changed.push([name, data]);
    }

    const state = JSON.stringify({ seq, domains });
    const store = yield* SettingsStore;
    const current = state === prior ? (yield* store.read(`qm:bundle:${member}`)) === prior : yield* store.advanceBundle(member, prior, state, now);

    if (!current) return refusal("retryable", 503);
    const tag = yield* tryD1("addon.bundle.tag", () => sha256Hex(JSON.stringify([member, state, since, unavailable, changed.map(([key]) => key)])));
    const headers = { ETag: `"${tag}"`, ...PRIVATE_NO_STORE_HEADERS };

    if (etagMatches(request.headers.get("If-None-Match"), headers.ETag)) return new Response(null, { status: 304, headers });

    return Response.json({ schema: 1, seq, unavailable, slices: Object.fromEntries(changed) }, { headers });
  });
}

export function syncBundle({ env, request, discord, now }: AddonCall, member: string) {
  return Effect.gen(function* () {
    const since = Number(new URL(request.url).searchParams.get("seq") ?? 0);

    if (!Number.isSafeInteger(since) || since < 0) return refusal("bad_request", 400);

    const [prior, roster] = yield* Effect.all([
      Effect.flatMap(SettingsStore, store => store.read(`qm:bundle:${member}`)),
      Effect.flatMap(MemberKeyStore, store => store.confirmedCharacters()),
    ], { concurrency: "unbounded" });

    const { calendar, ...slices } = yield* Effect.all({
      calendar: recoverCauseWith("addon_bundle", "calendar", () => null, memberCalendar(env, discord, member, now)),
      orders: Effect.map(
        Effect.flatMap(WorkOrderStore, orders => orders.expireAndLists(member, now, 25)),
        lists => ({ available: lists.available.map(safeOrder), mine: lists.claimedByMe.map(safeOrder), requested: lists.requestedByMe.map(safeOrder) }),
      ),
      strategies: memberStrategies(member, now),
      ledger: buildLedgerReply(member, now, roster),
      bounties: bounties(member, roster),
      market: (yield* AuctionHouse).readAddonMarket(env.AH_FILES),
      coach: coaching(member, now, env, discord),
      news: news(now),
      guild_bank: guildBank(roster),
      lockouts: lockouts(now, roster),
    }, { concurrency: "unbounded" });

    if (calendar instanceof Response && calendar.status < 500) return calendar;
    const data = calendar instanceof Response ? null : calendar?.body ?? null;

    return yield* revisions(member, now, prior, Object.entries({ calendar: data, ...slices }), since, request);
  });
}
