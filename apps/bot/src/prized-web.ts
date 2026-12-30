import type { DiscordFetch } from "@tiger/core/discord";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import { contentSecurityPolicy, renderPage } from "@tiger/ui";
import { escapeHtml } from "@tiger/ui/escape-html";
import { addonVisitor, type Visitor } from "./addon-visitor.ts";
import { canRunLoot, lootItems, mapItemSeason, reviewLootItems, seasons as readSeasons } from "./domain/quartermaster.ts";
import type { SeasonRow } from "./stores/quartermaster-store.ts";
import { QUALITY_NAMES } from "./domain/qm-items.ts";
import type { LootItem } from "./stores/qm-items-store.ts";
import { settleRaidsNow } from "./addon-api.ts";
import { applicationSignatures } from "./application-security.ts";
import { eventSessionCookie, eventSignInPath, type EventAccessEnv } from "./events-access.ts";
import { setPrizedByRef } from "./loot-items-ops.ts";
import { HANDBOOK_PATH } from "./officer-handbook.ts";
import { AddonSyncStore } from "./stores/addon-sync-store.ts";
import { tryD1, type D1Failed } from "./stores/d1.ts";
import { EventAccessStore } from "./stores/event-access-store.ts";
import { JobsStore } from "./stores/jobs-store.ts";
import { QmItemsStore } from "./stores/qm-items-store.ts";
import { QuartermasterStore } from "./stores/quartermaster-store.ts";

export type PrizedWebStores = AddonSyncStore | EventAccessStore | JobsStore | QmItemsStore | QuartermasterStore;

export type PrizedWebEnv = EventAccessEnv & { readonly JOBS?: { send(input: { readonly id: string }): Promise<void> } | undefined };

const tryPrized = <A>(operation: string, thunk: () => Promise<A>): Effect.Effect<A, D1Failed> =>
  tryD1(`prized-web.${operation}`, thunk);

const NOTICE_MESSAGES = {
  reviewed: { text: "Saved. Changes apply from the next raid.", error: false },
  all_ordinary: { text: "Marked all unreviewed drops as ordinary. Changes apply from the next raid.", error: false },
  added: { text: "Added to the prized list. Changes apply from the next raid.", error: false },
  removed: { text: "Removed from the prized list. Changes apply from the next raid.", error: false },
  season_set: { text: "Saved. The season is set. Awards that waited for it book now, in the saved order.", error: false },
  season_set_closed: { text: "Saved. The season is set. That season is closed, so awards that waited for it go to the officers as a conflict.", error: false },
  no_season: { text: "Choose a loot season. Nothing was changed.", error: true },
  no_item: { text: "Choose an item.", error: true },
  not_found: { text: "I could not find that item.", error: true },
  ambiguous: { text: "More than one item has that name. Use the item ID instead. Nothing was changed.", error: true },
  not_authorized: { text: "Only the Loot & Gear Officer or the Guild Master can make changes here.", error: true },
} as const;

type NoticeCode = keyof typeof NOTICE_MESSAGES;

function isNoticeCode(value: string | null): value is NoticeCode {
  return value !== null && Object.hasOwn(NOTICE_MESSAGES, value);
}

function htmlPage(id: string, title: string, bodyHtml: string, status = 200, lede?: string): Response {
  const options = lede === undefined
    ? { id, title, name: "Tiger Team", back: "Back to the site", wide: true, portal: true, bodyHtml }
    : { id, title, lede, name: "Tiger Team", back: "Back to the site", wide: true, portal: true, bodyHtml };

  return new Response(renderPage(options), {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": contentSecurityPolicy,
      "Cache-Control": "private, no-store",
      "Referrer-Policy": "same-origin",
      "X-Robots-Tag": "noindex, nofollow",
      "Vary": "Cookie",
    },
  });
}

function redirect(code?: NoticeCode, itemIds?: readonly number[]): Response {
  const ids = itemIds !== undefined && itemIds.length > 0 ? `&ids=${itemIds.join(",")}` : "";
  const location = code === undefined ? "/officers/prized" : `/officers/prized?msg=${code}${ids}`;

  return new Response(null, { status: 303, headers: { Location: location, "Cache-Control": "no-store" } });
}

function parseCandidateIds(value: string | null): readonly number[] {
  if (value === null || value === "") return [];
  const parts = value.split(",");

  if (parts.length > 20 || parts.some(part => !/^\d{1,9}$/u.test(part))) return [];

  return [...new Set(parts.map(Number))].toSorted((left, right) => left - right);
}

async function csrfToken(env: PrizedWebEnv, session: string): Promise<string> {
  return applicationSignatures(env.FORM_SECRET).sign("csrf", `officer-prized:${session}`);
}

function itemMeta(item: LootItem, seasons: readonly SeasonRow[]): string {
  const parts: string[] = [];

  if (item.quality !== null) parts.push(QUALITY_NAMES.get(item.quality) ?? `Quality ${item.quality}`);
  parts.push(item.item_id === null ? "Added by name" : `ID ${item.item_id}`);

  if (item.first_boss !== null && item.first_boss !== "") parts.push(`First seen at ${item.first_boss}`);

  if (seasons.length > 1) parts.push(seasons.find(season => season.id === item.season_id)?.name ?? "Needs a season");

  return parts.join(" · ");
}

function seasonSelect(seasons: readonly SeasonRow[], selected: number | null, id: string, label: string): string {
  const options = seasons.map(season => `<option value="${escapeHtml(season.name)}"${season.id === selected ? " selected" : ""}>${escapeHtml(season.name)}${season.status === "closed" ? " (closed)" : ""}</option>`).join("");

  return `<select class="prized-select" id="${id}" name="season" aria-label="${escapeHtml(label)}">${selected === null ? '<option value="" selected>Choose a season</option>' : ""}${options}</select>`;
}

function seasonControl(item: LootItem, seasons: readonly SeasonRow[], csrf: string, section: string): string {
  if (seasons.length < 2) return "";

  return `<form class="prized-season" method="post" action="/officers/prized"><input type="hidden" name="_csrf" value="${csrf}"><input type="hidden" name="action" value="set_season">${hiddenItemFields(item)}${seasonSelect(seasons, item.season_id, `season-${section}-${item.id}`, `Loot season for ${item.name}`)}<button class="prized-btn" type="submit">Set season</button></form>`;
}

function seasonIsClosed(name: string): Effect.Effect<boolean, D1Failed, QuartermasterStore> {
  return Effect.map(readSeasons(), rows => rows.some(season => season.name === name && season.status === "closed"));
}

const itemRef = (item: LootItem) => item.item_id === null ? { name: item.name } : { itemId: item.item_id };

function hiddenItemFields(item: LootItem): string {
  return item.item_id === null
    ? `<input type="hidden" name="item_name" value="${escapeHtml(item.name)}">`
    : `<input type="hidden" name="item_id" value="${item.item_id}">`;
}

function itemList(items: readonly LootItem[], seasons: readonly SeasonRow[], canEdit: boolean, empty: string, actions: (item: LootItem) => string): string {
  if (items.length === 0) return `<p class="prized-empty">${empty}</p>`;

  return `<ul class="prized-list">${items.map(item => `<li class="prized-row">
<div class="prized-row-info"><span class="prized-row-title">${escapeHtml(item.name)}</span><span class="prized-row-sub">${escapeHtml(itemMeta(item, seasons))}</span></div>
${canEdit ? `<div class="prized-row-actions">${actions(item)}</div>` : ""}
</li>`).join("")}</ul>`;
}

function renderUnreviewedSection(items: readonly LootItem[], seasons: readonly SeasonRow[], canEdit: boolean, csrf: string): string {
  const markAll = canEdit && items.length > 0
    ? `<form method="post" action="/officers/prized"><input type="hidden" name="_csrf" value="${csrf}"><input type="hidden" name="action" value="mark_all_ordinary"><button class="prized-btn prized-btn-quiet" type="submit">Mark all ordinary</button></form>`
    : "";

  const list = itemList(items, seasons, canEdit, "No new drops to review.", item => `
<form method="post" action="/officers/prized"><input type="hidden" name="_csrf" value="${csrf}"><input type="hidden" name="action" value="review">${hiddenItemFields(item)}<input type="hidden" name="status" value="ordinary"><button class="prized-btn" type="submit">Ordinary</button></form>
<form method="post" action="/officers/prized"><input type="hidden" name="_csrf" value="${csrf}"><input type="hidden" name="action" value="review">${hiddenItemFields(item)}<input type="hidden" name="status" value="prized"><button class="prized-btn prized-btn-accent" type="submit">Prized</button></form>
${seasonControl(item, seasons, csrf, "unreviewed")}
`);

  return `<section class="prized-sec" aria-labelledby="prized-review-heading">
<div class="prized-sec-head"><h2 id="prized-review-heading">Needs review (${items.length})</h2>${markAll}</div>
<p class="prized-copy">New drops count as ordinary for the raid where they fell. Legendary items count as prized. Mark chase items as prized; changes apply from the next raid.</p>
${list}
</section>`;
}

function renderPrizedSection(revision: number, items: readonly LootItem[], seasons: readonly SeasonRow[], canEdit: boolean, csrf: string): string {
  const list = itemList(items, seasons, canEdit, "No items are on the prized list yet.", item => `<form method="post" action="/officers/prized"><input type="hidden" name="_csrf" value="${csrf}"><input type="hidden" name="action" value="review"><input type="hidden" name="source" value="prized">${hiddenItemFields(item)}<input type="hidden" name="status" value="ordinary"><button class="prized-btn prized-btn-quiet" type="submit">Remove</button></form>${seasonControl(item, seasons, csrf, "prized")}`);

  const addForm = canEdit
    ? `<form class="prized-form" method="post" action="/officers/prized">
<h3>Add item ahead of time</h3>
<input type="hidden" name="_csrf" value="${csrf}">
<input type="hidden" name="action" value="add_prized">
<div class="prized-form-inline">
<div class="field"><label for="add-prized-item">Item name or ID</label><input id="add-prized-item" name="item" type="text" required maxlength="120" placeholder="Item name or ID"></div>
<button class="prized-btn prized-btn-primary" type="submit">Add to prized</button>
</div>
</form>`
    : "";

  return `<section class="prized-sec" aria-labelledby="prized-list-heading">
<div class="prized-sec-head"><h2 id="prized-list-heading">Published prized list</h2><span class="prized-sec-meta">Revision v${revision}</span></div>
<p class="prized-copy">Published on the <a href="/loot-system#prized-list">loot system page</a> and sent to the addon. Each raid freezes its list 30 minutes before start.</p>
${list}
${addForm}
</section>`;
}

function renderOrdinarySection(items: readonly LootItem[], seasons: readonly SeasonRow[], canEdit: boolean, csrf: string): string {
  if (seasons.length < 2) return "";

  const list = itemList(items, seasons, canEdit, "No ordinary items yet.", item => seasonControl(item, seasons, csrf, "ordinary"));

  return `<section class="prized-sec" aria-labelledby="prized-ordinary-heading">
<div class="prized-sec-head"><h2 id="prized-ordinary-heading">Ordinary items (${items.length})</h2></div>
<p class="prized-copy">Every item that you marked ordinary, with its season. Change the season here if you mapped an item to the wrong one. A closed season never changes.</p>
${list}
</section>`;
}

function renderSeasonSection(items: readonly LootItem[], seasons: readonly SeasonRow[], canEdit: boolean, csrf: string): string {
  if (seasons.length < 2) return "";

  const bulk = canEdit && items.length > 0
    ? `<form class="prized-season" method="post" action="/officers/prized"><input type="hidden" name="_csrf" value="${csrf}"><input type="hidden" name="action" value="set_season_all">${seasonSelect(seasons, null, "season-all", "Loot season for every item without one")}<button class="prized-btn prized-btn-primary" type="submit">Set all</button></form>`
    : "";

  const list = itemList(items, seasons, canEdit, "Every item has a season.", item => seasonControl(item, seasons, csrf, "needs-season"));

  return `<section class="prized-sec" aria-labelledby="prized-season-heading">
<div class="prized-sec-head"><h2 id="prized-season-heading">Needs a season (${items.length})</h2>${bulk}</div>
<p class="prized-copy">More than one loot season exists. An award of an item with no season waits until you set one, then it books in the saved order. If the season is closed, the award goes to the officers as a conflict and nothing books. A closed season never changes.</p>
${list}
</section>`;
}

function renderPrizedPage(env: PrizedWebEnv, who: Visitor & { readonly kind: "allowed" }, noticeCode: NoticeCode | null, candidateIds: readonly number[]): Effect.Effect<Response, D1Failed, QmItemsStore | QuartermasterStore> {
  return Effect.gen(function* () {
    const [everyItem, seasons, canEdit, csrf] = yield* Effect.all([
      lootItems("all"),
      readSeasons(),
      canRunLoot({ member_id: who.memberId }),
      tryPrized("csrfToken", () => csrfToken(env, who.session)),
    ], { concurrency: "unbounded" });

    const parts: string[] = [`<p>New to the job? Read the <a href="${HANDBOOK_PATH}">loot officer handbook</a>.</p>`];

    if (noticeCode !== null) {
      const notice = NOTICE_MESSAGES[noticeCode];

      const text = noticeCode === "ambiguous" && candidateIds.length > 0
        ? `More than one item has that name (item IDs: ${candidateIds.join(", ")}). Use the item ID instead. Nothing was changed.`
        : notice.text;

      parts.push(`<p class="prized-notice${notice.error ? " is-error" : ""}" role="status">${escapeHtml(text)}</p>`);
    }

    if (!canEdit) {
      parts.push('<p class="prized-notice">Only the Loot &amp; Gear Officer or the Guild Master can make changes here. You are viewing read-only.</p>');
    }

    parts.push(
      renderSeasonSection(everyItem.items.filter(item => item.season_id === null), seasons, canEdit, csrf),
      renderUnreviewedSection(everyItem.items.filter(item => item.status === "unreviewed"), seasons, canEdit, csrf),
      renderOrdinarySection(everyItem.items.filter(item => item.status === "ordinary"), seasons, canEdit, csrf),
      renderPrizedSection(everyItem.revision, everyItem.items.filter(item => item.status === "prized"), seasons, canEdit, csrf),
    );

    return htmlPage(
      "officer-prized",
      "Prized loot",
      `<div class="prized-wrap">${parts.join("")}</div>`,
      200,
      "Review new drops and keep the prized list.",
    );
  });
}

function handlePost(request: Request, env: PrizedWebEnv, who: Visitor & { readonly kind: "allowed" }, now: string): Effect.Effect<Response, D1Failed, JobsStore | QmItemsStore | QuartermasterStore> {
  return Effect.gen(function* () {
    const reload = () => htmlPage("officer-prized", "Prized loot", "<p>Reload the page and try again.</p>", 403);
    const body = yield* tryPrized("requestText", () => request.text());

    if (request.headers.get("Origin") !== new URL(env.PUBLIC_SITE_ORIGIN).origin || body.length > 4_096) return reload();
    const params = new URLSearchParams(body);
    const signature = params.get("_csrf");

    if (signature === null || !(yield* tryPrized("verifyCsrf", () => applicationSignatures(env.FORM_SECRET).verify("csrf", `officer-prized:${who.session}`, signature)))) return reload();

    const actor = { member_id: who.memberId };
    const action = params.get("action");

    const rawId = params.get("item_id")?.trim() ?? "";
    const rawName = params.get("item_name")?.trim() ?? "";
    const ref = /^\d{1,9}$/u.test(rawId) ? { itemId: Number(rawId) } : rawName !== "" ? { name: rawName } : null;

    if (action === "review") {
      const status = params.get("status");

      if (status !== "ordinary" && status !== "prized") return redirect("not_found");

      if (ref === null) return redirect("no_item");
      const result = yield* reviewLootItems(actor, [{ ref, status }], now);

      if (result.outcome === "not_authorized") return redirect("not_authorized");

      if (result.outcome === "ambiguous") return redirect("ambiguous", result.ambiguous.itemIds);

      if (result.value.changed === 0) return redirect("not_found");

      return redirect(params.get("source") === "prized" && status === "ordinary" ? "removed" : "reviewed");
    }

    if (action === "set_season" || action === "set_season_all") {
      const season = params.get("season")?.trim() ?? "";

      if (season === "") return redirect("no_season");

      const refs = action === "set_season_all"
        ? (yield* lootItems("all")).items.filter(item => item.season_id === null).map(itemRef)
        : ref === null ? [] : [ref];

      if (refs.length === 0) return redirect(action === "set_season_all" ? "season_set" : "no_item");
      const result = yield* mapItemSeason(actor, { refs, season, now, onlyUnset: action === "set_season_all" });

      if (result.outcome === "ambiguous") return redirect("ambiguous", result.ambiguous.itemIds);

      if (result.outcome !== "ok") return redirect(result.outcome);

      if (result.value.changed === 0) return redirect("not_found");
      yield* settleRaidsNow(env, result.value.raidIds, now);

      return redirect((yield* seasonIsClosed(season)) ? "season_set_closed" : "season_set");
    }

    if (action === "mark_all_ordinary") {
      const pending = (yield* lootItems("unreviewed")).items;

      if (pending.length === 0) return redirect("all_ordinary");

      const reviews = pending.map(item => ({
        ref: itemRef(item),
        status: "ordinary" as const,
        onlyFrom: "unreviewed" as const,
      }));

      const result = yield* reviewLootItems(actor, reviews, now);

      if (result.outcome === "ambiguous") return redirect("ambiguous", result.ambiguous.itemIds);

      return redirect(result.outcome === "not_authorized" ? "not_authorized" : "all_ordinary");
    }

    if (action === "add_prized") {
      const raw = params.get("item")?.trim() ?? "";

      if (raw === "") return redirect("no_item");
      const result = yield* setPrizedByRef(actor, raw, true, now);

      if (result.outcome === "ambiguous") return redirect("ambiguous", result.ambiguous.itemIds);

      return redirect(result.outcome === "ok" ? "added" : result.outcome);
    }

    return redirect("not_found");
  });
}

export function handlePrizedWebRequest(request: Request, env: PrizedWebEnv, transport: DiscordFetch, now: string): Effect.Effect<Response | null, D1Failed, PrizedWebStores> {
  const url = new URL(request.url);

  if (url.pathname !== "/officers/prized") return Effect.succeed(null);

  if (request.method !== "GET" && request.method !== "HEAD" && request.method !== "POST") {
    return Effect.succeed(new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD, POST", "Cache-Control": "no-store" } }));
  }

  const cookie = eventSessionCookie(request);

  const signIn = () => new Response(null, { status: 302, headers: { Location: eventSignInPath("/officers/prized"), "Cache-Control": "no-store" } });

  if (cookie === null) return Effect.succeed(signIn());

  return Effect.gen(function* () {
    const who = yield* addonVisitor(request, env, transport, now, "officer", cookie);

    if (who.kind !== "allowed") {
      return Match.value(who).pipe(
        Match.discriminatorsExhaustive("kind")({
          signed_out: signIn,
          denied: () => htmlPage("officer-prized-denied", "Not allowed", "<p>This page is for Tiger Team officers and the GM.</p>", 403),
          failed: current => current.response,
        }),
      );
    }

    if (request.method === "POST") return yield* handlePost(request, env, who, now);

    const msg = url.searchParams.get("msg");

    return yield* renderPrizedPage(env, who, isNoticeCode(msg) ? msg : null, parseCandidateIds(url.searchParams.get("ids")));
  });
}
