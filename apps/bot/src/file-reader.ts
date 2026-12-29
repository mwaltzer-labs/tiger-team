import { findLeaseLost } from "./capabilities/lease.ts";
import { publicUrl } from "./link-reader.ts";
import { Csv } from "effect/encoding";
import * as Match from "effect/Match";
import * as Stream from "effect/Stream";

export const FILE_BYTE_CAP = 200 * 1024;

export const FILE_TEXT_CAP = 40_000;

export const XLSX_BYTE_CAP = 2 * 1024 * 1024;

const UNPACK_CAP = 6 * 1024 * 1024;

const TEXT_NAME = /\.(?:txt|md|markdown|log|json|csv|tsv)$/iu;

const XLSX_NAME = /\.xlsx$/iu;

const TEXT_TYPES = new Set(["text/plain", "text/markdown", "text/csv", "text/tab-separated-values", "application/json"]);

const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export type FileKind = "text" | "xlsx";

export function fileKind(name: string | undefined, contentType: string | undefined): FileKind | null {
  const type = contentType?.split(";")[0]?.trim().toLowerCase() ?? "";

  if (name !== undefined && XLSX_NAME.test(name) || type === XLSX_TYPE) return "xlsx";

  if (name !== undefined && TEXT_NAME.test(name) || TEXT_TYPES.has(type)) return "text";

  return null;
}

const ATTACHMENT_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);

export function fileLabel(name: string | undefined, fallback: string): string {
  const clean = (name ?? "").replace(/\p{Cc}/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 100);

  return clean === "" ? fallback : clean;
}

export interface FetchedBytes {
  readonly bytes: Uint8Array;
  readonly truncated: boolean;
}

async function readPrefix(reader: ReadableStreamDefaultReader<Uint8Array>, limit: number): Promise<FetchedBytes> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;

  for (;;) {
    const chunk = await reader.read();

    if (chunk.done) break;
    const room = limit - size;

    if (chunk.value.byteLength > room) {
      chunks.push(chunk.value.subarray(0, room));
      size += room;
      truncated = true;
      await reader.cancel().catch(() => undefined);
      break;
    }

    chunks.push(chunk.value);
    size += chunk.value.byteLength;
  }

  const bytes = new Uint8Array(size);
  let offset = 0;

  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }

  return { bytes, truncated };
}

async function readAndRelease(reader: ReadableStreamDefaultReader<Uint8Array>, limit: number): Promise<FetchedBytes> {
  try {
    return await readPrefix(reader, limit);
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

const FETCH_MS = 10_000;

export async function fetchAttachment(transport: typeof fetch, raw: string, cap: number, timeoutMs = FETCH_MS): Promise<FetchedBytes | null> {
  const url = publicUrl(raw);

  if (url === null || !ATTACHMENT_HOSTS.has(url.hostname)) return null;

  try {
    const response = await transport(url.href, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });

    if (!response.ok) {
      await response.body?.cancel();

      return null;
    }

    const reader = response.body?.getReader();

    if (reader === undefined) return null;

    return await readAndRelease(reader, cap);
  } catch (error) {
    const lease = findLeaseLost(error);

    if (lease !== null) throw lease;

    return null;
  }
}

export interface FileText {
  readonly text: string;
  readonly truncated: boolean;
}

const CONTROL = /(?![\n\t])\p{Cc}/gu;

function cut(text: string, limit: number): string {
  return text.length <= limit ? text : text.slice(0, limit).replace(/[\ud800-\udbff]$/u, "");
}

export function decodeText(bytes: Uint8Array, bytesCut: boolean, limit = FILE_TEXT_CAP): FileText | null {
  const utf16 = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : null;

  if (utf16 === null && bytes.subarray(0, 4_096).includes(0)) return null;
  const decoded = new TextDecoder(utf16 ?? "utf-8", { fatal: false }).decode(bytes).replace(/^﻿/u, "");
  const whole = bytesCut ? decoded.replace(/�$/u, "") : decoded;
  const text = whole.replace(/\r\n?/gu, "\n").replace(CONTROL, " ").trim();
  const shown = cut(text, limit);

  return { text: shown, truncated: bytesCut || shown.length < text.length };
}

async function inflateRaw(data: Uint8Array, limit: number): Promise<Uint8Array | null> {
  try {
    // SAFETY: A Uint8Array that was made from a Response body is backed by an ArrayBuffer, which is what Blob needs.
    const source = new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    const result = await readPrefix(source.getReader(), limit);

    return result.truncated ? null : result.bytes;
  } catch { return null; }
}

interface ZipEntry {
  readonly method: number;
  readonly compressed: number;
  readonly size: number;
  readonly offset: number;
}

const ENTRY_LIMIT = 2_000;

function zipEntries(bytes: Uint8Array): Map<string, ZipEntry> | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = -1;

  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 22 - 65_535); at--) {
    if (view.getUint32(at, true) === 0x06054b50) { end = at; break; }
  }

  if (end < 0) return null;
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);

  if (count > ENTRY_LIMIT) return null;
  const entries = new Map<string, ZipEntry>();

  for (let index = 0; index < count; index++) {
    if (at + 46 > bytes.length || view.getUint32(at, true) !== 0x02014b50) return null;
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const commentLength = view.getUint16(at + 32, true);
    const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength));
    entries.set(name, { method: view.getUint16(at + 10, true), compressed: view.getUint32(at + 20, true), size: view.getUint32(at + 24, true), offset: view.getUint32(at + 42, true) });
    at += 46 + nameLength + extraLength + commentLength;
  }

  return entries;
}

async function unpack(bytes: Uint8Array, entries: ReadonlyMap<string, ZipEntry>, name: string): Promise<string | null> {
  const entry = entries.get(name);

  if (entry === undefined || entry.size > UNPACK_CAP || entry.offset + 30 > bytes.length) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  if (view.getUint32(entry.offset, true) !== 0x04034b50) return null;
  const start = entry.offset + 30 + view.getUint16(entry.offset + 26, true) + view.getUint16(entry.offset + 28, true);
  const data = bytes.subarray(start, start + entry.compressed);

  const raw = await Match.value(entry.method).pipe(
    Match.when(0, () => data),
    Match.when(8, () => inflateRaw(data, UNPACK_CAP)),
    Match.orElse(() => null),
  );

  return raw === null ? null : new TextDecoder().decode(raw);
}

const ENTITIES = new Map([["amp", "&"], ["lt", "<"], ["gt", ">"], ["quot", "\""], ["apos", "'"]]);

export function unescapeXml(text: string): string {
  return text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/giu, (_all, hex: string | undefined, dec: string | undefined, name: string | undefined) => {
    if (name !== undefined) return ENTITIES.get(name.toLowerCase()) ?? "";
    const code = hex === undefined ? Number(dec) : Number.parseInt(hex, 16);

    return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
  });
}

function attributes(tag: string): Map<string, string> {
  const found = new Map<string, string>();

  for (const match of tag.matchAll(/([\w:.-]+)="([^"]*)"/gu)) found.set(match[1] ?? "", unescapeXml(match[2] ?? ""));

  return found;
}

interface Element {
  readonly attrs: string;
  readonly body: string | null;
  readonly start: number;
  readonly end: number;
}

function* elements(xml: string, tag: string, withBody = true): Generator<Element> {
  const open = `<${tag}`;
  const close = `</${tag}>`;
  let from = 0;

  for (;;) {
    const start = xml.indexOf(open, from);

    if (start < 0) return;
    const after = start + open.length;

    if (/\w/u.test(xml.charAt(after))) {
      from = after;
      continue;
    }

    const gt = xml.indexOf(">", after);

    if (gt < 0) return;
    const inside = xml.slice(after, gt);

    if (inside.endsWith("/")) {
      yield { attrs: inside.slice(0, -1), body: null, start, end: gt + 1 };
      from = gt + 1;
      continue;
    }

    if (!withBody) {
      yield { attrs: inside, body: null, start, end: gt + 1 };
      from = gt + 1;
      continue;
    }

    const end = xml.indexOf(close, gt + 1);

    if (end < 0) return;
    yield { attrs: inside, body: xml.slice(gt + 1, end), start, end: end + close.length };
    from = end + close.length;
  }
}

function itemText(xml: string): string {
  let kept = "";
  let at = 0;

  for (const run of elements(xml, "rPh")) {
    kept += xml.slice(at, run.start);
    at = run.end;
  }

  kept += xml.slice(at);

  return [...elements(kept, "t")].map(part => unescapeXml(part.body ?? "")).join("");
}

function columnOf(ref: string): number {
  let column = 0;

  for (const letter of /^[A-Z]+/u.exec(ref)?.[0] ?? "") column = column * 26 + letter.charCodeAt(0) - 64;

  return column;
}

const COLUMN_LIMIT = 200;

async function sheetCsv(xml: string, strings: readonly string[], limit: number): Promise<FileText> {
  const lines: string[] = [];
  let length = 0;
  let truncated = false;
  let last = 0;

  function* sheetRows(): Generator<readonly string[]> {
    for (const row of elements(xml, "row")) {
      const number = Number(attributes(row.attrs).get("r")) || last + 1;
      const cells: string[] = [];

      for (const cell of elements(row.body ?? "", "c")) {
        const attrs = attributes(cell.attrs);
        const body = cell.body ?? "";
        const column = columnOf(attrs.get("r") ?? "");
        const raw = elements(body, "v").next().value?.body ?? undefined;
        const type = attrs.get("t");

        const value = Match.value(type).pipe(
          Match.when("s", () => strings[Number(unescapeXml(raw ?? ""))] ?? ""),
          Match.when("inlineStr", () => itemText(body)),
          Match.when("b", () => (raw === "1" ? "TRUE" : "FALSE")),
          Match.orElse(() => unescapeXml(raw ?? "")),
        );

        if (column === 0 || value === "") continue;

        if (column > COLUMN_LIMIT) {
          truncated = true;
          continue;
        }

        while (cells.length < column - 1) cells.push("");
        cells[column - 1] = value;
      }

      for (let gap = last + 1; gap < Math.min(number, last + 4); gap++) yield [];
      last = number;
      yield cells;
    }
  }

  const encodedChunks = Stream.fromIterable(sheetRows(), { chunkSize: 64 }).pipe(
    Stream.pipeThroughChannel(Csv.encodeString({ newline: "\n" })),
    Stream.chunks,
  );

  for await (const chunk of Stream.toAsyncIterable(encodedChunks)) {
    for (const encoded of chunk) {
      length += encoded.length;

      if (length > limit) {
        truncated = true;

        return { text: lines.join("\n").trim(), truncated };
      }

      lines.push(encoded.endsWith("\n") ? encoded.slice(0, -1) : encoded);
    }
  }

  return { text: lines.join("\n").trim(), truncated };
}

export interface Workbook {
  readonly sheets: readonly string[];
  readonly sheet: string;
  readonly text: string;
  readonly truncated: boolean;
}

export async function readWorkbook(bytes: Uint8Array, which: string | undefined, limit = FILE_TEXT_CAP): Promise<Workbook | null> {
  const entries = zipEntries(bytes);

  if (entries === null) return null;
  const book = await unpack(bytes, entries, "xl/workbook.xml");

  if (book === null) return null;
  const relations = new Map<string, string>();

  for (const tag of elements(await unpack(bytes, entries, "xl/_rels/workbook.xml.rels") ?? "", "Relationship", false)) {
    const attrs = attributes(tag.attrs);
    const id = attrs.get("Id");
    const target = attrs.get("Target");

    if (id !== undefined && target !== undefined) relations.set(id, target.startsWith("/") ? target.slice(1) : `xl/${target}`);
  }

  const sheets = [...elements(book, "sheet", false)].flatMap((tag, index) => {
    const attrs = attributes(tag.attrs);
    const target = relations.get(attrs.get("r:id") ?? "") ?? `xl/worksheets/sheet${index + 1}.xml`;

    return [{ name: attrs.get("name") ?? `Sheet${index + 1}`, target }];
  });

  const name = which?.trim().toLowerCase() ?? "";

  const chosen = name === "" ? sheets[0] : sheets.find(sheet => sheet.name.toLowerCase() === name)
    ?? (/^\d{1,3}$/u.test(name) ? sheets[Number(name) - 1] : undefined);

  if (chosen === undefined) return null;
  const strings = [...elements(await unpack(bytes, entries, "xl/sharedStrings.xml") ?? "", "si")].map(item => itemText(item.body ?? ""));
  const xml = await unpack(bytes, entries, chosen.target);

  if (xml === null) return null;
  const table = await sheetCsv(xml, strings, limit);

  return { sheets: sheets.map(sheet => sheet.name), sheet: chosen.name, text: table.text, truncated: table.truncated };
}

export interface GoogleExport {
  readonly kind: "sheet" | "doc";
  readonly url: string;
}

const GOOGLE_ID = /^[\w-]{10,120}$/u;

export function keepSheetTab(raw: string, url: URL): URL {
  if (url.hostname !== "docs.google.com" || url.searchParams.has("gid")) return url;
  const gid = /#gid=(\d{1,12})\b/u.exec(raw)?.[1];

  if (gid !== undefined) url.searchParams.set("gid", gid);

  return url;
}

interface GoogleLink {
  readonly kind: "sheet" | "doc";
  readonly id: string;
  readonly gid: string | undefined;
}

function googleLink(raw: string): GoogleLink | null {
  const url = publicUrl(raw);

  if (url === null || url.hostname !== "docs.google.com") return null;
  const match = /^\/(spreadsheets|document)\/(?:u\/\d+\/)?d\/([\w-]+)/u.exec(url.pathname);
  const id = match?.[2];

  if (match === null || id === undefined || !GOOGLE_ID.test(id)) return null;

  return { kind: match[1] === "document" ? "doc" : "sheet", id, gid: /^\d{1,12}$/u.exec(url.searchParams.get("gid") ?? "")?.[0] };
}

export function googleExport(raw: string): GoogleExport | null {
  const link = googleLink(raw);

  if (link === null) return null;

  if (link.kind === "doc") return { kind: "doc", url: `https://docs.google.com/document/d/${link.id}/export?format=txt` };

  return { kind: "sheet", url: `https://docs.google.com/spreadsheets/d/${link.id}/export?format=csv${link.gid === undefined ? "" : `&gid=${link.gid}`}` };
}

export function googleSheetRef(raw: string): { readonly id: string; readonly gid: string | undefined } | null {
  const link = googleLink(raw);

  return link === null || link.kind !== "sheet" ? null : { id: link.id, gid: link.gid };
}

export type GoogleResult =
  | { readonly kind: "text"; readonly file: FileText }
  | { readonly kind: "private" }
  | { readonly kind: "failed" };

export type GoogleBytes =
  | { readonly kind: "bytes"; readonly bytes: Uint8Array; readonly truncated: boolean }
  | { readonly kind: "private" }
  | { readonly kind: "failed" };

const GOOGLE_HOST = /^(?:docs\.google\.com|(?:[\w-]+\.)?googleusercontent\.com)$/u;

const HOP_LIMIT = 3;

export interface GoogleFetchOptions {
  readonly accept: string;
  readonly cap: number;
  readonly html?: boolean;
  readonly timeoutMs?: number;
}

export async function fetchGoogleBytes(transport: typeof fetch, address: string, options: GoogleFetchOptions): Promise<GoogleBytes> {
  const signal = AbortSignal.timeout(options.timeoutMs ?? FETCH_MS * 2);
  let current = address;

  try {
    for (let hop = 0; hop <= HOP_LIMIT; hop++) {
      const url = publicUrl(current);

      if (url === null || !GOOGLE_HOST.test(url.hostname)) return { kind: "private" };
      const response = await transport(url.href, { redirect: "manual", signal, headers: { Accept: options.accept } });

      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        const location = response.headers.get("location");

        if (location === null) return { kind: "failed" };
        current = new URL(location, url).href;
        continue;
      }

      if ([401, 403, 404].includes(response.status)) {
        await response.body?.cancel();

        return { kind: "private" };
      }

      if (!response.ok) {
        await response.body?.cancel();

        return { kind: "failed" };
      }

      if (options.html !== true && /text\/html/iu.test(response.headers.get("content-type") ?? "")) {
        await response.body?.cancel();

        return { kind: "private" };
      }

      const reader = response.body?.getReader();

      if (reader === undefined) return { kind: "failed" };

      return { kind: "bytes", ...await readAndRelease(reader, options.cap) };
    }

    return { kind: "failed" };
  } catch (error) {
    const lease = findLeaseLost(error);

    if (lease !== null) throw lease;

    return { kind: "failed" };
  }
}

export async function fetchGoogleExport(transport: typeof fetch, target: GoogleExport, timeoutMs = FETCH_MS * 2): Promise<GoogleResult> {
  const body = await fetchGoogleBytes(transport, target.url, { accept: "text/csv, text/plain", cap: FILE_BYTE_CAP, timeoutMs });

  if (body.kind !== "bytes") return body;
  const file = decodeText(body.bytes, body.truncated);

  return file === null || file.text === "" ? { kind: "failed" } : { kind: "text", file };
}
