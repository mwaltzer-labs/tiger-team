import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { lockouts } from "./addon-raids.ts";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { CHARACTER_CLASSES } from "@tiger/core/character-classes";
import { bounties, guildBank } from "./addon-actions.ts";
import type { AddonCall } from "./addon-api.ts";
import { calendarMembership, memberCalendar } from "./addon-calendar.ts";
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

const MAX_NEWS_CONTENT = 8000;

const MAX_NEWS_URL = 300;

const NEWS_ELLIPSIS = "...";

export type NewsBlockKind = "h2" | "h3" | "li" | "p";

export interface NewsBlock {
  readonly kind: NewsBlockKind;
  readonly text: string;
}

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

function cleanNewsLine(raw: string): string {
  return escapeWowText(raw.replaceAll(/[\s\u200B-\u200D\u2060]+/gu, " ").trim()).replaceAll(/ {2,}/gu, " ").trim();
}

function truncateWowText(normalized: string, maxUnits: number): string {
  if (normalized.length <= maxUnits) return trimOddTrailingPipe(normalized);

  if (maxUnits <= NEWS_ELLIPSIS.length) return trimOddTrailingPipe(safeSlicePrefix(normalized, maxUnits));
  const limit = maxUnits - NEWS_ELLIPSIS.length;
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

function parseNewsBlocks(raw: string): readonly NewsBlock[] {
  const blocks: NewsBlock[] = [];

  for (const rawLine of raw.replaceAll(/\r\n?/gu, "\n").split("\n")) {
    const trimmed = rawLine.trim();

    if (trimmed.length === 0) continue;

    let kind: NewsBlockKind = "p";
    let body = trimmed;

    if (/^###(?:\s+|$)/u.test(trimmed)) {
      kind = "h3";
      body = trimmed.slice(3).trim();
    } else if (/^##(?:\s+|$)/u.test(trimmed)) {
      kind = "h2";
      body = trimmed.slice(2).trim();
    } else if (/^-(?:\s+|$)/u.test(trimmed)) {
      kind = "li";
      body = trimmed.slice(1).trim();
    }

    const text = cleanNewsLine(body);

    if (text.length > 0) blocks.push({ kind, text });
  }

  return blocks;
}

function boundNewsBlocks(parsed: readonly NewsBlock[]): readonly NewsBlock[] {
  const out: NewsBlock[] = [];
  let used = 0;

  for (const block of parsed) {
    const remaining = MAX_NEWS_CONTENT - used;

    if (remaining <= 0) break;

    if (block.text.length <= remaining) {
      out.push({ kind: block.kind, text: trimOddTrailingPipe(block.text) });
      used += block.text.length;
      continue;
    }

    if (remaining <= NEWS_ELLIPSIS.length || block.kind === "h2" || block.kind === "h3") break;
    const truncated = truncateWowText(block.text, remaining);

    if (truncated.length > 0) out.push({ kind: block.kind, text: truncated });
    break;
  }

  return out;
}

export function formatNewsBlocks(raw: string): readonly NewsBlock[] {
  return boundNewsBlocks(parseNewsBlocks(raw));
}

function formatNewsContent(parsed: readonly NewsBlock[]): string {
  return truncateWowText(parsed.map(block => block.text).join(" "), MAX_NEWS_CONTENT);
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
        const parsedBlocks = parseNewsBlocks(post.content);

        return {
          id: escapeWowText(post.id), title: escapeWowText(post.title), summary: escapeWowText(post.summary),
          content: formatNewsContent(parsedBlocks), blocks: boundNewsBlocks(parsedBlocks), url: formatNewsUrl(post.url),
          published_at: escapeWowText(post.published_at), classes: CHARACTER_CLASSES.filter(name => words.has(name) || words.has(`${name}s`)),
        };
      }),
    };
  });
}

function safeOrder(order: WorkOrderView) {
  return Object.fromEntries(Object.entries(order).map(([key, value]) => [key, Predicate.isString(value) ? escapeWowText(value) : value]));
}

const CALENDAR_READ_MS = 5 * 60_000;

const BundleState = Schema.Struct({
  seq: Schema.Int, domains: Schema.Record(Schema.String, Schema.Struct({ seq: Schema.Int, etag: Schema.String })),
  calendar_at: Schema.optional(Schema.String),
});

const decodeState = Schema.decodeUnknownOption(Schema.fromJsonString(BundleState));

type State = typeof BundleState.Type;

type Slice = readonly [string, object | null];

type HeldCalendar = Pick<State, "domains" | "calendar_at">;

function heldCalendar(previous: State | null, since: number, now: string): HeldCalendar | null {
  const calendar = previous?.domains["calendar"];

  if (previous?.calendar_at === undefined || calendar === undefined || since < calendar.seq || since > previous.seq) return null;
  const age = Date.parse(now) - Date.parse(previous.calendar_at);

  return age >= 0 && age < CALENDAR_READ_MS ? { domains: { calendar }, calendar_at: previous.calendar_at } : null;
}

function revisions(member: string, now: string, prior: string | null, previous: State | null, held: HeldCalendar, slices: readonly Slice[], since: number, request: Request) {
  return Effect.gen(function* () {
    const unavailable: string[] = [];
    const available: (readonly [string, object])[] = [];

    for (const [name, data] of slices) {
      if (data === null) unavailable.push(name);
      else available.push([name, data]);
    }

    const etags = yield* tryD1("addon.bundle.hash", () => Promise.all(
      available.map(([, data]) => sha256Hex(JSON.stringify("revision" in data ? data.revision : data))),
    ));

    const versions = new Map(Object.entries(held.domains));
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

      versions.set(name, { seq: version, etag });
      seq = Math.max(seq, version);

      if (version > since || since > last) changed.push([name, data]);
    }

    const domains = Object.fromEntries(versions);
    const state = JSON.stringify({ seq, domains, calendar_at: held.calendar_at });
    const store = yield* SettingsStore;
    const current = state === prior ? (yield* store.read(`qm:bundle:${member}`)) === prior : yield* store.advanceBundle(member, prior, state, now);

    if (!current) return refusal("retryable", 503);
    const tag = yield* tryD1("addon.bundle.tag", () => sha256Hex(JSON.stringify([member, JSON.stringify({ seq, domains }), since, unavailable, changed.map(([key]) => key)])));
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

    const previous = Option.getOrNull(decodeState(prior));
    const held = heldCalendar(previous, since, now);

    const { calendar, ...slices } = yield* Effect.all({
      calendar: held === null
        ? recoverCauseWith("addon_bundle", "calendar", () => null, memberCalendar(env, discord, member, now))
        : recoverCauseWith("addon_bundle", "calendar_membership", () => null, calendarMembership(env, discord, member)),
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

    if (held !== null && calendar === true) return yield* revisions(member, now, prior, previous, held, Object.entries(slices), since, request);
    const data = calendar === null || calendar === true || calendar instanceof Response ? null : calendar.body;

    return yield* revisions(member, now, prior, previous, { domains: {}, calendar_at: data === null ? undefined : now }, Object.entries({ calendar: data, ...slices }), since, request);
  });
}
