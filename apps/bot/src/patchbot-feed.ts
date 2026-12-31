import { readBoundedText } from "./bounded-text.ts";
import { decodeHTML } from "entities";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { isValidUrl, looseStruct, positiveInt } from "@tiger/core/schema";

export const PATCHBOT_FEED_URL = "https://www.wowhead.com/news/rss/forever";

export const ICY_FOREVER_URL = "https://wp-prod.icy-veins.com/wp-json/wp/v2/posts?categories=2910&per_page=20&_fields=id,date_gmt,slug,title,excerpt,content,categories";

const ICY_FOREVER_CATEGORY = 2910;

const FOREVERCHANGES_URL = "https://foreverchanges.pro/patch-notes";

const MAX_FEED_BYTES = 1_000_000;

const MAX_JSON_BYTES = 2_000_000;

export const CONTENT_LIMIT = 8_000;

const MAX_PAGE_BYTES = 3_000_000;

const INLINE_TAG = /<\/?(?:a|span|strong|b|em|i|u|s|del|ins|code|kbd|samp|var|small|big|sub|sup|mark|abbr|acronym|time|cite|q|font|wbr|label|data|bdi|bdo)\b[^>]*>/giu;

const categorySchema = looseStruct({ category: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.sync(() => []))) });

const itemSchema = looseStruct({
  category: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.sync(() => []))),
  title: Schema.String.check(Schema.isMinLength(1)),
  description: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  "content:encoded": Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  link: Schema.String.check(Schema.makeFilter(isValidUrl)),
  guid: Schema.optional(Schema.String),
  pubDate: Schema.String.check(Schema.isMinLength(1)),
});

const feedSchema = Schema.Struct({ rss: Schema.Struct({ channel: Schema.Struct({
  title: Schema.String.check(Schema.isMinLength(1)),
  item: Schema.Array(categorySchema).pipe(Schema.withDecodingDefault(Effect.sync(() => []))),
}) }) });

const decodeFeed = Schema.decodeUnknownSync(feedSchema);

const decodeItem = Schema.decodeUnknownSync(itemSchema);

export interface PatchbotItem {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly content: string;
  readonly url: string;
  readonly published_at: string;
}

function safeSlicePrefix(text: string, maxUnits: number): string {
  let end = Math.min(text.length, maxUnits);

  if (end > 0) {
    const code = text.charCodeAt(end - 1);

    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }

  return text.slice(0, end);
}

function stripTags(html: string): string {
  return html.replace(INLINE_TAG, "").replace(/<[^>]*>/gu, " ");
}

function plainText(html: string): string {
  return stripTags(decodeHTML(stripTags(html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, " "))))
    .replace(/Continue reading\s*»\s*$/iu, "")
    .replace(/[\s\u200B-\u200D\u2060]+/gu, " ").trim();
}

function flattenHeadingInner(inner: string): string {
  return stripTags(inner).replace(/[\s\u200B-\u200D\u2060]+/gu, " ").trim();
}

export function structuredArticleText(html: string): string {
  let work = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, " ")
    .replace(/<!--[\s\S]*?-->/gu, "");

  work = /<[a-z]/iu.test(work) ? work.replace(/\r\n?|\n/gu, " ") : work.replace(/\r\n?/gu, "\n");
  work = work
    .replace(/<h[12]\b[^>]*>([\s\S]*?)<\/h[12]>/giu, (_, inner: string) => {
      const heading = flattenHeadingInner(inner);

      return heading.length > 0 ? `\n\n## ${heading}\n\n` : "\n\n";
    })
    .replace(/<h[34]\b[^>]*>([\s\S]*?)<\/h[34]>/giu, (_, inner: string) => {
      const heading = flattenHeadingInner(inner);

      return heading.length > 0 ? `\n\n### ${heading}\n\n` : "\n\n";
    })
    .replace(/<li\b[^>]*>\s*(?:<p\b[^>]*>\s*)*/giu, "\n- ")
    .replace(/<\/li>/giu, "\n")
    .replace(/<br\s*\/?>/giu, "\n")
    .replace(/<\/?(?:p|div|blockquote|section|article|header|footer|ul|ol|dl|dt|dd|tr|table|hr|h[56]|summary|details)\b[^>]*>/giu, "\n\n");

  const decoded = decodeHTML(stripTags(work)).replace(INLINE_TAG, "").replace(/<\/?[a-z!][^>]*>/giu, " ");

  const cleanedLines = decoded.split("\n").map(rawLine =>
    rawLine
      .replace(/[ \t\f\v\u00A0\u200B-\u200D\u2060]+/gu, " ")
      .replace(/ ([:.,;])/gu, "$1")
      .trim(),
  );

  const normalized: string[] = [];
  let pendingBlank = false;

  for (const rawLine of cleanedLines) {
    const line = rawLine === "##" || rawLine === "###" || rawLine === "-" ? "" : rawLine;

    if (line === "") {
      pendingBlank = true;
      continue;
    }

    if (normalized.length > 0 && pendingBlank) {
      const prev = normalized[normalized.length - 1] ?? "";

      if (!(prev.startsWith("- ") && line.startsWith("- "))) normalized.push("");
    }

    normalized.push(line);
    pendingBlank = false;
  }

  while (normalized.length > 0) {
    const last = normalized[normalized.length - 1] ?? "";
    const stripped = last.replace(/Continue reading\s*»\s*$/iu, "").trim();

    if (stripped !== last) {
      if (stripped === "" || stripped === "##" || stripped === "###" || stripped === "-") {
        normalized.pop();

        while (normalized.length > 0 && normalized[normalized.length - 1] === "") normalized.pop();
        continue;
      }

      normalized[normalized.length - 1] = stripped;
    }

    break;
  }

  return safeSlicePrefix(normalized.join("\n"), CONTENT_LIMIT);
}

export function parsePatchbotFeed(xml: string): readonly PatchbotItem[] {
  if (/<!DOCTYPE|<!ENTITY/iu.test(xml) || XMLValidator.validate(xml) !== true) {
    throw new Error("Patchbot received invalid XML");
  }

  const parser = new XMLParser({
    parseTagValue: false,
    isArray: (name) => name === "item" || name === "category",
  });

  const feed = decodeFeed(parser.parse(xml));
  const items = new Map<string, PatchbotItem>();

  for (const raw of feed.rss.channel.item) {
    if (!raw.category.includes("Forever")) continue;
    const item = decodeItem(raw);
    const url = new URL(item.link);
    const id = /^https:\/\/(?:www\.)?wowhead\.com\/news=(\d+)(?:\/|$)/u.exec(item.guid ?? item.link)?.[1];
    const published = Date.parse(item.pubDate);
    const title = plainText(item.title);

    if (url.protocol !== "https:" || url.hostname !== "www.wowhead.com" || url.username || url.password
      || !/^\/news(?:=\d+|\/)/u.test(url.pathname) || id === undefined || !Number.isFinite(published) || title.length === 0) {
      throw new Error("Patchbot received an invalid Forever item");
    }

    items.set(id, {
      id,
      title: title.slice(0, 256),
      summary: plainText(item.description).slice(0, 300),
      content: structuredArticleText(item["content:encoded"]),
      url: url.href,
      published_at: new Date(published).toISOString(),
    });
  }

  return [...items.values()];
}

async function fetchBounded(transport: typeof fetch, url: string, accept: string, limit: number): Promise<string> {
  const response = await transport(url, {
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
    headers: { Accept: accept, "User-Agent": "TigerTeamRSS/1.0 (+https://tigerteam.gg)" },
  });

  if (!response.ok || response.redirected || Number(response.headers.get("Content-Length")) > limit) {
    await response.body?.cancel();
    throw new Error(`Patchbot feed request failed: ${response.status}`);
  }

  const reader = response.body?.getReader();

  if (reader === undefined) throw new Error("Patchbot received an empty response");

  try {
    const text = await readBoundedText(reader, limit, new TextDecoder("utf-8", { fatal: true }));

    if (text === null) throw new Error("Patchbot feed exceeded the size limit");

    return text;
  } finally {
    try {
      await reader.cancel().catch(() => undefined);
    } finally {
      reader.releaseLock();
    }
  }
}

export async function fetchPatchbotFeed(transport: typeof fetch): Promise<readonly PatchbotItem[]> {
  return parsePatchbotFeed(await fetchBounded(transport, PATCHBOT_FEED_URL, "application/rss+xml, application/xml, text/xml", MAX_FEED_BYTES));
}

const icyListSchema = Schema.Array(looseStruct({ categories: Schema.Array(Schema.Finite).pipe(Schema.withDecodingDefault(Effect.sync(() => []))) }));

const icyPostSchema = Schema.Struct({
  id: positiveInt,
  date_gmt: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/u)),
  slug: Schema.String.check(Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u), Schema.isMaxLength(200)),
  title: Schema.Struct({ rendered: Schema.String }),
  excerpt: Schema.optional(Schema.Struct({ rendered: Schema.String })),
  content: Schema.optional(Schema.Struct({ rendered: Schema.String })),
});

const decodeIcyList = Schema.decodeUnknownSync(icyListSchema);

const decodeIcyPost = Schema.decodeUnknownSync(icyPostSchema);

function exactUtc(local: string): number {
  const time = Date.parse(`${local}Z`);

  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, local.length) !== local) throw new Error("Patchbot received an invalid Forever item");

  return time;
}

export function parseIcyForeverNews(json: string): readonly PatchbotItem[] {
  let value: unknown;

  try {
    value = JSON.parse(json);
  } catch {
    throw new Error("Patchbot received invalid data");
  }

  const items = new Map<string, PatchbotItem>();

  for (const raw of decodeIcyList(value)) {
    if (!raw.categories.includes(ICY_FOREVER_CATEGORY)) continue;
    const post = decodeIcyPost(raw);
    const published = exactUtc(post.date_gmt);
    const title = plainText(post.title.rendered);

    if (title.length === 0) throw new Error("Patchbot received an invalid Forever item");
    const id = `icy-${post.id}`;

    items.set(id, {
      id,
      title: title.slice(0, 256),
      summary: plainText(post.excerpt?.rendered ?? "").slice(0, 300),
      content: structuredArticleText(post.content?.rendered ?? ""),
      url: `https://www.icy-veins.com/wow-forever/news/${post.slug}/`,
      published_at: new Date(published).toISOString(),
    });
  }

  return [...items.values()];
}

const BUILDS_LIST = '<ol class="bt-builds pn-builds">';

const BUILD_ENTRY = new RegExp(
  '<li id="([^"]{1,40})"[^>]*><div class="bt-build-id"><h2><time dateTime="(\\d{4}-\\d{2}-\\d{2})">([^<]{1,40})</time></h2>'
  + '<span class="pn-version">([^<]{1,80})</span>(?:<span class="bt-build-tag">[^<]{0,40}</span>)?</div>'
  + '<div class="bt-build-body">(?:<p>([\\s\\S]{0,4000}?)</p>)?', "gu");

const ENTRY_BODY = '<div class="bt-build-body">';

const BUILD_ID = /^(?:\d+(?:\.\d+){3}|(?:hotfix|announced)-\d{4}-\d{2}-\d{2})$/u;

const LIST_TAG = /<ol\b|<\/ol>/gu;

const ENTRY_OPEN = /<li\s(?:[^>]*\s)?id\s*=\s*(?:"([^"]{1,40})"|'([^']{1,40})')/gu;

function buildsListBody(html: string): string {
  const open = html.indexOf(BUILDS_LIST);

  if (open < 0) throw new Error("Patchbot received invalid data");
  const from = open + BUILDS_LIST.length;
  let depth = 1;

  for (const tag of html.slice(from).matchAll(LIST_TAG)) {
    depth += tag[0] === "</ol>" ? -1 : 1;

    if (depth === 0) return html.slice(from, from + tag.index);
  }

  throw new Error("Patchbot received invalid data");
}

function entryEnd(starts: readonly number[], from: number, end: number): number {
  return starts.find(start => start > from) ?? end;
}

const ADJACENT_CSS_LABELS = /(<\/(?:span|small|a|time|data|label)>)(?=<(?:span|small|a|time|data|label)\b)/giu;

function separateCssSpacedLabels(html: string): string {
  return html.replace(/<!--[\s\S]*?-->/gu, "").replace(ADJACENT_CSS_LABELS, "$1 ");
}

export function parseForeverChangesNews(html: string): readonly PatchbotItem[] {
  const list = buildsListBody(html);
  const items = new Map<string, PatchbotItem>();
  const starts = [...list.matchAll(ENTRY_OPEN)].map(open => open.index);

  for (const match of list.matchAll(BUILD_ENTRY)) {
    const [whole, entry = "", date = "", dateText = "", label = "", summary = ""] = match;

    if (!BUILD_ID.test(entry)) continue;

    const published = exactUtc(`${date}T00:00:00`);
    const id = `fc-${entry}`;

    items.set(id, {
      id,
      title: `ForeverChanges: ${plainText(label)}, ${plainText(dateText)}`.slice(0, 256),
      summary: plainText(separateCssSpacedLabels(summary)).slice(0, 300),
      content: structuredArticleText(separateCssSpacedLabels(list.slice(match.index + whole.indexOf(ENTRY_BODY), entryEnd(starts, match.index, list.length)))),
      url: `https://foreverchanges.pro/patch-notes#${entry}`,
      published_at: new Date(published).toISOString(),
    });
  }

  for (const [, double = "", single = ""] of list.matchAll(ENTRY_OPEN)) {
    const entry = double || single;

    if (BUILD_ID.test(entry) && !items.has(`fc-${entry}`)) throw new Error("Patchbot received invalid data");
  }

  if (items.size === 0 && /<li[\s>]/u.test(list)) throw new Error("Patchbot received invalid data");

  return [...items.values()];
}

export async function fetchIcyForeverNews(transport: typeof fetch): Promise<readonly PatchbotItem[]> {
  return parseIcyForeverNews(await fetchBounded(transport, ICY_FOREVER_URL, "application/json", MAX_JSON_BYTES));
}

export async function fetchForeverChangesNews(transport: typeof fetch): Promise<readonly PatchbotItem[]> {
  return parseForeverChangesNews(await fetchBounded(transport, FOREVERCHANGES_URL, "text/html", MAX_PAGE_BYTES));
}

export interface PatchbotSource {
  readonly url: string;
  readonly key: "wowhead" | "icy-veins" | "foreverchanges";
  readonly fetch: (transport: typeof fetch) => Promise<readonly PatchbotItem[]>;
}

export const PATCHBOT_SOURCES: readonly PatchbotSource[] = [
  { key: "wowhead", url: PATCHBOT_FEED_URL, fetch: fetchPatchbotFeed },
  { key: "icy-veins", url: ICY_FOREVER_URL, fetch: fetchIcyForeverNews },
  { key: "foreverchanges", url: FOREVERCHANGES_URL, fetch: fetchForeverChangesNews },
];
