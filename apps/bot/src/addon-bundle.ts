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

export function news(now: string) {
  return Effect.gen(function* () {
    const start = new Date(Date.parse(now) - 7 * 86400000).toISOString();
    const posts = yield* (yield* NewsStore).listPostedItemsForDay(start, now);

    return {
      news: posts.filter(post => post.published_at >= start && post.published_at < now).reverse().map(post => {
        const words = new Set(`${post.title} ${post.summary}`.toLowerCase().split(/[^a-z]+/u));

        return {
          id: escapeWowText(post.id), title: escapeWowText(post.title), summary: escapeWowText(post.summary),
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
