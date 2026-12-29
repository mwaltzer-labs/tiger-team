import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { readRepo, type Repo } from "./repo.ts";

export interface Problem {
  readonly file: string;
  readonly line: number;
  readonly rule: string;
  readonly message: string;
}

interface Rule {
  readonly id: string;
  readonly why: string;
  readonly run: (repo: Repo, docs: readonly string[], cache?: RepoCache) => readonly Problem[];
}

const DOC_PATTERNS = [
  /^[^/]+\.md$/u,
  /^\.github\/SECURITY\.md$/u,
  /^docs\/.+\.md$/u,
  /^addon\/[^/]+\.md$/u,
  /^apps\/[^/]+\/README\.md$/u,
  /^packages\/.*README\.md$/u,
  /^apps\/bot\/test\/core\/sim\/[^/]+\.md$/u,
  /^tools\/.*README\.md$/u,
];

const ROOT_MARKDOWN_ALLOWLIST: ReadonlySet<string> = new Set([
  "AGENTS.md",
  "CLAUDE.md",
  "README.md",
  "SPEC.md",
]);

const EXACT_MARKDOWN_ALLOWLIST: ReadonlySet<string> = new Set([
  ".github/SECURITY.md",
  "addon/API-EVIDENCE.md",
  "addon/GUIDE.md",
  "addon/QA.md",
  "addon/README.md",
  "addon/SYNC.md",
  "addon/TigerQuartermaster/Libs/README.md",
]);

const ALLOWED_MARKDOWN_PATTERNS: readonly RegExp[] = [
  /^docs\/(?:[a-z0-9]+(?:-[a-z0-9]+)*\/)*[a-z0-9]+(?:-[a-z0-9]+)*\.md$/u,
  /^addon\/[A-Z][A-Za-z0-9-]*\.spec\.md$/u,
  /^apps\/[a-z0-9-]+\/(?:src\/(?:[a-z0-9-]+\/)*)?[A-Z][A-Za-z0-9-]*\.spec\.md$/u,
  /^packages\/[a-z0-9-]+\/src\/(?:[a-z0-9-]+\/)*[A-Z][A-Za-z0-9-]*\.spec\.md$/u,
  /^tools\/[a-z0-9-]+\/(?:internal|src)\/(?:[a-z0-9-]+\/)*[A-Z][A-Za-z0-9-]*\.spec\.md$/u,
  /^apps\/[a-z0-9-]+\/README\.md$/u,
  /^apps\/bot\/skills\/(?:(?:shared|system)\/)?[a-z0-9]+(?:-[a-z0-9]+)*\.md$/u,
  /^apps\/bot\/test\/core\/sim\/(?:FINDINGS|README)\.md$/u,
  /^apps\/bot\/test\/fixtures\/(?:[a-z0-9-]+\/)*(?:README|[a-z0-9]+(?:-[a-z0-9]+)*)\.md$/u,
  /^apps\/site\/src\/content\/[a-z0-9]+(?:-[a-z0-9]+)*\.md$/u,
  /^packages\/[a-z0-9-]+\/README\.md$/u,
  /^spec\/(?:[a-z0-9-]+\/)*README\.md$/u,
  /^tools\/(?:[a-z0-9-]+\/)*(?:README|UPSTREAM)\.md$/u,
];

const MARKDOWN_FILE = /\.(?:md|markdown|mkd|mdown|mkdn)$/iu;

const SCRATCH_PATH_SEGMENT = /^(?:todo|notes|plans?|scratch|wip|tmp|temp|drafts?)(?:[-_].*)?$/iu;

const SCRATCH_MARKDOWN_BASENAME = /^(?:todo|notes|plan|scratch|wip|tmp|temp|draft)(?:[-_].*)?\.(?:md|markdown|mkd|mdown|mkdn)$/iu;

const CODE_ROOTS = ["apps/", "packages/", "addon/", "scripts/", "tools/"];

const CODE_FILE = /\.(?:ts|tsx|mjs|astro|lua|go|py|sh|sql)$/u;

const SELF = /^scripts\/check-docs/u;

const MIGRATION = /\/migrations\/[^/]+\.sql$/u;

const TOP_LEVEL_DIRS = new Set(["apps", "packages", "addon", "docs", "scripts", "tools", "verify", ".github"]);

const BARE_FILE = /[\w>*]\.(?:ts|tsx|md|sh|go|py|sql|mjs|astro)$/u;

const BUILD_OUTPUT = /(?:^|\/)(?:dist|node_modules|\.alchemy|\.cloudflare)(?:\/|$)/u;

const ADDON_TOC = "addon/TigerQuartermaster/TigerQuartermaster.toc";

const VERSION_CLAIMS = [/\bVersion:\s*v?(\d+\.\d+\.\d+)/gu, /Tiger\s?(?:Quartermaster|Team)\W{1,3}v?(\d+\.\d+\.\d+)/giu];

const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/u;

const ACTIVE_PROSE_DOC = /^(?:README|AGENTS|SPEC)\.md$|^docs\/.+\.md$/u;

const SOURCE_LINE_TARGET = /\.(?:ts|tsx|js|mjs|cjs|astro|lua|go|py|sh|sql)(?:\?[^#\s]*)?(?:#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?|:\d+(?:-\d+)?(?::\d+)?)$/iu;

const SOURCE_LINE_PROSE = /(?<![/\w.-])(?:[\w./-]+\.(?:ts|tsx|js|mjs|cjs|astro|lua|go|py|sh|sql))(?:\?[^#\s`)]*)?(?:#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?|:\d+(?:-\d+)?(?::\d+)?)\b/gu;

const REPO_GITHUB_BLOB_URL = /^https?:\/\/(?:www\.)?github\.com\/mwaltzer-labs\/tiger-team\/(?:blob|blame)\/[^\s)>]+$/iu;

const REPO_GITHUB_BLOB_URL_PROSE = /https?:\/\/(?:www\.)?github\.com\/mwaltzer-labs\/tiger-team\/(?:blob|blame)\/[^\s)>`]+/giu;

const REF_LINK = /(?<!\\)\[(?:[^\]\n]+)\]\[([^\]\n]+)\]|(?<!\\)\[([^\]\n]+)\]\[\]|(?<!\\)\[([^\]\n]+)\](?![([:])/gu;

interface RetiredTerm {
  readonly pattern: RegExp;
  readonly term: string;
  readonly replacement: string;
}

const RETIRED_TERMS: readonly RetiredTerm[] = [
  { pattern: /(?<![\w/-])(?<!\w\.)ratstack(?![\w/-])(?!\.\w)/iu, term: "ratstack", replacement: "tools/oxlint/tiger/ or SPEC.md" },
  { pattern: /(?<![\w/-])(?<!\w\.)wrangler\.(?:toml|jsonc?)(?![\w/-])(?!\.\w)/iu, term: "wrangler config", replacement: "Alchemy stacks (alchemy.run.ts)" },
  { pattern: /(?<![\w/-])(?<!\w\.)eslint(?![\w/-])(?!\.\w)/iu, term: "eslint", replacement: "Oxlint (oxlint.config.ts)" },
  { pattern: /(?<![\w/-])(?<!\w\.)prettier(?![\w/-])(?!\.\w)/iu, term: "prettier", replacement: "repository formatting checks" },
];

const MAP_BUDGETS: ReadonlyMap<string, number> = new Map([
  ["AGENTS.md", 120],
  ["README.md", 180],
]);

interface MarkdownLink {
  readonly raw: string;
  readonly path: string;
  readonly fragment: string;
  readonly external: boolean;
}

interface DocLink {
  readonly line: number;
  readonly link: MarkdownLink;
}

interface CodeSpan {
  readonly start: number;
  readonly end: number;
  readonly content: string;
}

interface Paragraph {
  readonly lines: readonly Line[];
  readonly text: string;
}

interface InlineLinkSpan {
  readonly start: number;
  readonly end: number;
  readonly line: number;
  readonly raw: string;
}

interface DocLinksResult {
  readonly links: readonly DocLink[];
  readonly definitionLines: ReadonlySet<number>;
}

interface Line {
  readonly n: number;
  readonly text: string;
  readonly fenced: boolean;
}

function linesOf(text: string): Line[] {
  let fenceChar = "";
  let fenceLength = 0;

  return text.split("\n").map((raw, index) => {
    if (fenceChar === "") {
      const opener = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(raw);

      if (opener) {
        const marker = opener[1] ?? "";
        const rest = opener[2] ?? "";
        const char = marker[0] ?? "";

        if (char !== "`" || !rest.includes("`")) {
          fenceChar = char;
          fenceLength = marker.length;

          return { n: index + 1, text: raw, fenced: true };
        }
      }

      return { n: index + 1, text: raw, fenced: false };
    }

    const closer = /^ {0,3}(`{3,}|~{3,})\s*$/u.exec(raw);
    const closeMarker = closer?.[1] ?? "";

    if (closeMarker[0] === fenceChar && closeMarker.length >= fenceLength) {
      fenceChar = "";
      fenceLength = 0;
    }

    return { n: index + 1, text: raw, fenced: true };
  });
}

function problem(file: string, line: number, rule: string, message: string): Problem {
  return { file, line, rule, message };
}

function globToRegExp(token: string): RegExp {
  const escaped = token
    .replace(/[.+^${}()|[\]\\]/gu, "\\$&")
    .replace(/<[^>]*>/gu, "[^/]+")
    .replace(/\*\*/gu, "\u0000")
    .replace(/\*/gu, "[^/]*")
    .replaceAll("\u0000", ".*");

  return new RegExp(`^${escaped}(?:/|$)`, "u");
}

interface RepoCache {
  readonly exactFiles: ReadonlySet<string>;
  readonly dirPrefixes: ReadonlySet<string>;
  readonly pathSuffixes: ReadonlySet<string>;
  readonly linesByDoc: Map<string, readonly Line[]>;
  readonly paragraphsByDoc: Map<string, readonly Paragraph[]>;
  readonly linksByDoc: Map<string, DocLinksResult>;
}

function createRepoCache(repo: Repo): RepoCache {
  const exactFiles = new Set<string>();
  const dirPrefixes = new Set<string>();
  const pathSuffixes = new Set<string>();

  for (const file of repo.files) {
    exactFiles.add(file);
    pathSuffixes.add(file);

    for (let slash = file.indexOf("/"); slash !== -1; slash = file.indexOf("/", slash + 1)) {
      dirPrefixes.add(file.slice(0, slash));
      pathSuffixes.add(file.slice(slash + 1));
    }
  }

  return {
    exactFiles,
    dirPrefixes,
    pathSuffixes,
    linesByDoc: new Map(),
    paragraphsByDoc: new Map(),
    linksByDoc: new Map(),
  };
}

function cachedLines(repo: Repo, cache: RepoCache, doc: string): readonly Line[] {
  const existing = cache.linesByDoc.get(doc);

  if (existing !== undefined) return existing;

  const parsed = linesOf(repo.text.get(doc) ?? "");

  cache.linesByDoc.set(doc, parsed);

  return parsed;
}

function cachedParagraphs(repo: Repo, cache: RepoCache, doc: string): readonly Paragraph[] {
  const existing = cache.paragraphsByDoc.get(doc);

  if (existing !== undefined) return existing;

  const parsed = paragraphsOf(cachedLines(repo, cache, doc));

  cache.paragraphsByDoc.set(doc, parsed);

  return parsed;
}

function cachedDocLinks(repo: Repo, cache: RepoCache, doc: string): DocLinksResult {
  const existing = cache.linksByDoc.get(doc);

  if (existing !== undefined) return existing;

  const parsed = extractDocLinks(cachedLines(repo, cache, doc), cachedParagraphs(repo, cache, doc));

  cache.linksByDoc.set(doc, parsed);

  return parsed;
}

function hasPath(cache: RepoCache, path: string): boolean {
  const clean = normalize(path).replace(/\/$/u, "");

  if (clean === ".") return true;

  return cache.exactFiles.has(clean) || cache.dirPrefixes.has(clean);
}

function resolves(repo: Repo, cache: RepoCache, doc: string, token: string): boolean {
  const clean = normalize(token.replace(/^\.\//u, "")).replace(/\/$/u, "");
  const parts = clean.split("/");

  if (/[*<]/u.test(clean)) {
    const exact = globToRegExp(clean);
    const tail = globToRegExp(`**/${clean}`);

    if (repo.files.some((file) => exact.test(file) || tail.test(file))) return true;
    const fixed = parts.slice(0, parts.findIndex((part) => /[*<]/u.test(part)));

    return clean.includes("*") && fixed.length > 0 && hasPath(cache, fixed.join("/"));
  }

  if (hasPath(cache, clean) || hasPath(cache, join(dirname(doc), clean))) return true;

  return !TOP_LEVEL_DIRS.has(parts[0] ?? "") && cache.pathSuffixes.has(clean);
}

function looksLikePath(token: string): boolean {
  if (/\s|:\/\/|^(?:[/~$@-]|\.(?!github|\/))|[=,;(){}|!?'"`]/u.test(token)) return false;

  if (BUILD_OUTPUT.test(token)) return false;
  const stem = token.replace(/^\.\//u, "").replace(/\/$/u, "");

  if (stem.includes("/")) return TOP_LEVEL_DIRS.has(stem.split("/")[0] ?? "");

  return BARE_FILE.test(stem);
}

function scanCodeSpans(text: string): readonly CodeSpan[] {
  const spans: CodeSpan[] = [];
  let index = 0;

  while (index < text.length) {
    if (text[index] === "\\" && index + 1 < text.length && text[index + 1] === "`") {
      index += 2;
      continue;
    }

    if (text[index] !== "`") {
      index += 1;
      continue;
    }

    let openEnd = index;

    while (openEnd < text.length && text[openEnd] === "`") openEnd += 1;
    const tickCount = openEnd - index;
    let cursor = openEnd;
    let closeStart = -1;

    while (cursor < text.length) {
      if (text[cursor] !== "`") {
        cursor += 1;
        continue;
      }

      let runEnd = cursor;

      while (runEnd < text.length && text[runEnd] === "`") runEnd += 1;

      if (runEnd - cursor === tickCount) {
        closeStart = cursor;
        break;
      }

      cursor = runEnd;
    }

    if (closeStart === -1) {
      index = openEnd;
      continue;
    }

    let content = text.slice(openEnd, closeStart).replaceAll("\n", " ");

    if (content.length >= 2 && content.startsWith(" ") && content.endsWith(" ") && /[^ ]/u.test(content)) {
      content = content.slice(1, -1);
    }

    spans.push({ start: index, end: closeStart + tickCount, content });
    index = closeStart + tickCount;
  }

  return spans;
}

const ATX_HEADING_LINE = /^ {0,3}#{1,6}(?:[ \t]|$)/u;

interface StrippedBlockquoteLine {
  readonly depth: number;
  readonly text: string;
}

function stripBlockquotePrefix(text: string): StrippedBlockquoteLine {
  let depth = 0;
  let current = text;

  while (true) {
    const match = /^ {0,3}> ?/u.exec(current);

    if (match === null) break;
    depth += 1;
    current = current.slice(match[0].length);
  }

  return { depth, text: current };
}

function paragraphsOf(lines: readonly Line[]): readonly Paragraph[] {
  const paragraphs: Paragraph[] = [];
  let bucket: Line[] = [];
  let bucketDepth = 0;

  const flush = (): void => {
    if (bucket.length > 0) {
      paragraphs.push({ lines: bucket, text: bucket.map((item) => item.text).join("\n") });
      bucket = [];
    }
  };

  for (const line of lines) {
    if (line.fenced) {
      flush();
      continue;
    }

    const stripped = stripBlockquotePrefix(line.text);

    if (stripped.text.trim() === "") {
      flush();
      continue;
    }

    const normalizedLine: Line = { n: line.n, text: stripped.text, fenced: false };

    if (ATX_HEADING_LINE.test(stripped.text)) {
      flush();
      paragraphs.push({ lines: [normalizedLine], text: stripped.text });
      continue;
    }

    if (bucket.length > 0 && stripped.depth !== bucketDepth) {
      flush();
    }

    bucket.push(normalizedLine);
    bucketDepth = stripped.depth;
  }

  flush();

  return paragraphs;
}

function maskSpanPreservingNewlines(text: string): string {
  return text.replace(/[^\n]/gu, " ");
}

function maskCodeSpansPreserveNewlines(text: string): string {
  const spans = scanCodeSpans(text);

  if (spans.length === 0) return text;
  let out = "";
  let cursor = 0;

  for (const span of spans) {
    out += text.slice(cursor, span.start);
    out += maskSpanPreservingNewlines(text.slice(span.start, span.end));
    cursor = span.end;
  }

  out += text.slice(cursor);

  return out;
}

function isExternalUrl(raw: string): boolean {
  if (raw.includes("://")) return true;

  if (SOURCE_LINE_TARGET.test(raw)) return false;

  return /^[a-z][a-z0-9+.-]*:/iu.test(raw);
}

function isRepoSourceLineUrl(raw: string): boolean {
  const clean = raw.replace(/[.,;:!?]+$/u, "");

  return REPO_GITHUB_BLOB_URL.test(clean) && SOURCE_LINE_TARGET.test(clean);
}

function normalizeLinkLabel(label: string): string {
  return label.trim().replace(/\s+/gu, " ").toLowerCase();
}

function parseLinkTarget(raw: string): MarkdownLink {
  const hash = raw.indexOf("#");

  return {
    raw,
    path: hash === -1 ? raw : raw.slice(0, hash),
    fragment: hash === -1 ? "" : raw.slice(hash + 1),
    external: isExternalUrl(raw),
  };
}

function lineAtOffset(paragraph: Paragraph, offset: number): number {
  let lineIndex = 0;

  for (let index = 0; index < offset && index < paragraph.text.length; index += 1) {
    if (paragraph.text[index] === "\n") lineIndex += 1;
  }

  return paragraph.lines[lineIndex]?.n ?? paragraph.lines[0]?.n ?? 1;
}

function parseLinkDestination(
  text: string,
  start: number,
  forInline: boolean,
): { readonly raw: string; readonly end: number } | null {
  if (start >= text.length) return null;

  if (text[start] === "<") {
    let cursor = start + 1;

    while (cursor < text.length) {
      const ch = text[cursor];

      if (ch === "\n" || ch === "<") break;

      if (ch === "\\" && cursor + 1 < text.length && text[cursor + 1] !== "\n") {
        cursor += 2;
        continue;
      }

      if (ch === ">") {
        const after = text[cursor + 1];

        const validBoundary =
          after === undefined ||
          /\s/u.test(after) ||
          (forInline && after === ")");

        if (validBoundary) {
          return { raw: text.slice(start + 1, cursor), end: cursor + 1 };
        }

        break;
      }

      cursor += 1;
    }
  }

  let cursor = start;
  let parenDepth = 0;

  while (cursor < text.length) {
    const ch = text[cursor];

    if (ch === undefined || /\s/u.test(ch)) break;

    if (ch === "\\" && cursor + 1 < text.length && text[cursor + 1] !== "\n") {
      cursor += 2;
      continue;
    }

    if (ch === "(") {
      parenDepth += 1;
      cursor += 1;
      continue;
    }

    if (ch === ")") {
      if (parenDepth === 0) {
        if (forInline) break;

        return null;
      }

      parenDepth -= 1;
      cursor += 1;
      continue;
    }

    cursor += 1;
  }

  if (parenDepth !== 0 || cursor === start) return null;

  return { raw: text.slice(start, cursor), end: cursor };
}

function parseLinkTitle(text: string, start: number): number {
  const opener = text[start];

  if (opener !== '"' && opener !== "'" && opener !== "(") return -1;
  const closer = opener === "(" ? ")" : opener;
  let cursor = start + 1;

  while (cursor < text.length) {
    const ch = text[cursor];

    if (ch === "\\" && cursor + 1 < text.length) {
      cursor += 2;
      continue;
    }

    if (opener === "(" && ch === "(") return -1;

    if (ch === closer) return cursor + 1;
    cursor += 1;
  }

  return -1;
}

function scanInlineLinks(maskedText: string, paragraph: Paragraph): readonly InlineLinkSpan[] {
  const found: InlineLinkSpan[] = [];
  let index = 0;

  while (index < maskedText.length) {
    if (maskedText[index] !== "]" || maskedText[index + 1] !== "(") {
      index += 1;
      continue;
    }

    let cursor = index + 2;

    while (cursor < maskedText.length && /\s/u.test(maskedText[cursor] ?? "")) cursor += 1;
    const dest = parseLinkDestination(maskedText, cursor, true);

    if (dest === null) {
      index += 1;
      continue;
    }

    cursor = dest.end;
    const wsStart = cursor;

    while (cursor < maskedText.length && /\s/u.test(maskedText[cursor] ?? "")) cursor += 1;

    if (maskedText[cursor] === ")") {
      found.push({
        start: index,
        end: cursor + 1,
        line: lineAtOffset(paragraph, index),
        raw: dest.raw,
      });
      index = cursor + 1;
      continue;
    }

    if (cursor > wsStart) {
      const titleEnd = parseLinkTitle(maskedText, cursor);

      if (titleEnd !== -1) {
        let afterTitle = titleEnd;

        while (afterTitle < maskedText.length && /\s/u.test(maskedText[afterTitle] ?? "")) afterTitle += 1;

        if (maskedText[afterTitle] === ")") {
          found.push({
            start: index,
            end: afterTitle + 1,
            line: lineAtOffset(paragraph, index),
            raw: dest.raw,
          });
          index = afterTitle + 1;
          continue;
        }
      }
    }

    index += 1;
  }

  return found;
}

function stripInlineLinkSpans(text: string, spans: readonly InlineLinkSpan[], marker: string): string {
  if (spans.length === 0) return text;
  let out = "";
  let cursor = 0;

  for (const span of spans) {
    out += text.slice(cursor, span.start);
    const segment = text.slice(span.start, span.end);
    const newlines = segment.replace(/[^\n]/gu, "");
    out += marker + newlines;
    cursor = span.end;
  }

  out += text.slice(cursor);

  return out;
}

function consumeHorizontalWs(text: string, start: number): number {
  let cursor = start;

  while (cursor < text.length && (text[cursor] === " " || text[cursor] === "\t")) cursor += 1;

  return cursor;
}

interface OptionalNewlineWs {
  readonly end: number;
  readonly sawWs: boolean;
}

function consumeOptionalSingleNewlineWs(text: string, start: number): OptionalNewlineWs {
  let cursor = consumeHorizontalWs(text, start);

  if (text[cursor] === "\n") {
    cursor = consumeHorizontalWs(text, cursor + 1);
  }

  return { end: cursor, sawWs: cursor > start };
}

function parseLeadingRefDefinition(
  text: string,
  start: number,
): { readonly label: string; readonly raw: string; readonly end: number } | null {
  let cursor = start;
  let spaces = 0;

  while (cursor < text.length && text[cursor] === " " && spaces < 3) {
    cursor += 1;
    spaces += 1;
  }

  if (text[cursor] !== "[") return null;
  const labelStart = cursor + 1;
  cursor = labelStart;

  while (cursor < text.length) {
    const ch = text[cursor];

    if (ch === "\\" && cursor + 1 < text.length) {
      cursor += 2;
      continue;
    }

    if (ch === "[") return null;

    if (ch === "]") break;
    cursor += 1;
  }

  if (text[cursor] !== "]" || text[cursor + 1] !== ":") return null;
  const label = normalizeLinkLabel(text.slice(labelStart, cursor));

  if (label === "") return null;
  const afterColon = consumeOptionalSingleNewlineWs(text, cursor + 2);
  const dest = parseLinkDestination(text, afterColon.end, false);

  if (dest === null || dest.raw === "") return null;
  const afterDest = consumeOptionalSingleNewlineWs(text, dest.end);
  const destLineEnd = consumeHorizontalWs(text, dest.end);
  const destEndsLine = destLineEnd === text.length || text[destLineEnd] === "\n";

  if (afterDest.sawWs) {
    const titleEnd = parseLinkTitle(text, afterDest.end);

    if (titleEnd !== -1) {
      const afterTitle = consumeHorizontalWs(text, titleEnd);

      if (afterTitle === text.length || text[afterTitle] === "\n") {
        return {
          label,
          raw: dest.raw,
          end: afterTitle === text.length ? afterTitle : afterTitle + 1,
        };
      }
    }
  }

  if (!destEndsLine) return null;

  return {
    label,
    raw: dest.raw,
    end: destLineEnd === text.length ? destLineEnd : destLineEnd + 1,
  };
}

function markLineRange(paragraph: Paragraph, startOffset: number, endOffset: number, target: Set<number>): void {
  const startLine = lineAtOffset(paragraph, startOffset);
  const lastContentOffset = endOffset > startOffset && paragraph.text[endOffset - 1] === "\n" ? endOffset - 1 : endOffset;
  const endLine = lineAtOffset(paragraph, Math.max(startOffset, lastContentOffset - 1));

  for (let lineNo = startLine; lineNo <= endLine; lineNo += 1) {
    target.add(lineNo);
  }
}

function extractDocLinks(lines: readonly Line[], precomputedParagraphs?: readonly Paragraph[]): DocLinksResult {
  const paragraphs = precomputedParagraphs ?? paragraphsOf(lines);
  const definitions = new Map<string, DocLink>();
  const definitionLines = new Set<number>();
  const bodyParagraphs: { readonly paragraph: Paragraph; readonly bodyStart: number }[] = [];

  for (const paragraph of paragraphs) {
    let cursor = 0;

    while (cursor < paragraph.text.length) {
      const parsed = parseLeadingRefDefinition(paragraph.text, cursor);

      if (parsed === null) break;
      const defLine = lineAtOffset(paragraph, cursor);
      markLineRange(paragraph, cursor, parsed.end, definitionLines);

      if (!definitions.has(parsed.label)) {
        definitions.set(parsed.label, { line: defLine, link: parseLinkTarget(parsed.raw) });
      }

      cursor = parsed.end;
    }

    if (cursor < paragraph.text.length) {
      bodyParagraphs.push({ paragraph, bodyStart: cursor });
    }
  }

  const links: DocLink[] = [];
  const usedLabels = new Set<string>();

  for (const { paragraph, bodyStart } of bodyParagraphs) {
    const prefix = maskSpanPreservingNewlines(paragraph.text.slice(0, bodyStart));
    const maskedBody = maskCodeSpansPreserveNewlines(paragraph.text.slice(bodyStart));
    const maskedFull = prefix + maskedBody;
    const inlineSpans = scanInlineLinks(maskedFull, paragraph);

    for (const span of inlineSpans) {
      if (span.raw !== "") links.push({ line: span.line, link: parseLinkTarget(span.raw) });
    }

    if (definitions.size === 0) continue;
    const refProse = stripInlineLinkSpans(maskedFull, inlineSpans, "](");

    for (const match of refProse.matchAll(REF_LINK)) {
      const label = normalizeLinkLabel(match[1] ?? match[2] ?? match[3] ?? "");
      const def = definitions.get(label);

      if (def === undefined) continue;
      usedLabels.add(label);
      links.push({ line: lineAtOffset(paragraph, match.index ?? 0), link: def.link });
    }
  }

  for (const [label, def] of definitions) {
    if (!usedLabels.has(label)) links.push(def);
  }

  return { links, definitionLines };
}

function resolveTarget(doc: string, path: string): string {
  return normalize(path.startsWith("/") ? path.slice(1) : join(dirname(doc), path));
}

function stripInlineLinks(text: string): string {
  let out = "";
  let index = 0;

  while (index < text.length) {
    if (text[index] !== "[") {
      out += text[index] ?? "";
      index += 1;
      continue;
    }

    const closeBracket = text.indexOf("]", index + 1);

    if (closeBracket === -1 || text[closeBracket + 1] !== "(") {
      out += "[";
      index += 1;
      continue;
    }

    let depth = 1;
    let cursor = closeBracket + 2;

    while (cursor < text.length && depth > 0) {
      const ch = text[cursor];

      if (ch === "(") depth += 1;

      if (ch === ")") depth -= 1;
      cursor += 1;
    }

    if (depth === 0) {
      out += text.slice(index + 1, closeBracket);
      index = cursor;
      continue;
    }

    out += "[";
    index += 1;
  }

  return out;
}

function headingSlug(heading: string): string {
  return stripInlineLinks(heading)
    .trim()
    .toLowerCase()
    .replace(/`([^`]*)`/gu, "$1")
    .replace(/(^|[^\p{L}\p{N}])__([^_]+)__(?=[^\p{L}\p{N}]|$)/gu, "$1$2")
    .replace(/(^|[^\p{L}\p{N}])_([^_]+)_(?=[^\p{L}\p{N}]|$)/gu, "$1$2")
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/gu, "-");
}

function nextSlug(base: string, slugs: ReadonlySet<string>): string {
  if (!slugs.has(base)) return base;
  let suffix = 1;

  while (slugs.has(`${base}-${suffix}`)) suffix += 1;

  return `${base}-${suffix}`;
}

function headingSlugs(lines: readonly Line[]): ReadonlySet<string> {
  const slugs = new Set<string>();

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];

    if (!line || line.fenced) continue;
    const atx = /^ {0,3}#{1,6}\s+(.+?)(?:\s+#+)?\s*$/u.exec(line.text);
    const next = lines[index + 1];

    const isSetext =
      !atx &&
      line.text.trim() !== "" &&
      !/^ {0,3}(?:[>#*+-]\s|\d+\.\s|(?:=+|-+)\s*$)/u.test(line.text) &&
      next !== undefined &&
      !next.fenced &&
      /^ {0,3}(?:=+|-+)\s*$/u.test(next.text);

    let rawHeading = "";

    if (atx) rawHeading = atx[1] ?? "";

    if (isSetext) rawHeading = line.text.trim();

    if (rawHeading === "") continue;
    const base = headingSlug(rawHeading);

    if (base === "") continue;
    slugs.add(nextSlug(base, slugs));

    if (isSetext) index += 1;
  }

  return slugs;
}

function retiredTermProse(text: string): string {
  return maskCodeSpansPreserveNewlines(text).replace(/[a-z][a-z0-9+.-]*:\/\/\S+/giu, " ");
}

function lineCount(text: string): number {
  const trimmed = text.endsWith("\n") ? text.slice(0, -1) : text;

  return trimmed === "" ? 0 : trimmed.split("\n").length;
}

const pathRule: Rule = {
  id: "path",
  why: "A backticked repo path names a file or folder that exists.",
  run(repo, docs, cache = createRepoCache(repo)) {
    const found: Problem[] = [];

    for (const doc of docs) {
      for (const paragraph of cachedParagraphs(repo, cache, doc)) {
        for (const span of scanCodeSpans(paragraph.text)) {
          const token = span.content.trim().replace(/(?::\d+(?:-\d+)?){1,2}$|#.*$/u, "");

          if (token !== "" && looksLikePath(token) && !resolves(repo, cache, doc, token)) {
            found.push(problem(doc, lineAtOffset(paragraph, span.start), "path", `no such path: ${token}`));
          }
        }
      }
    }

    return found;
  },
};

const linkRule: Rule = {
  id: "link",
  why: "A relative Markdown link opens a file or folder that exists.",
  run(repo, docs, cache = createRepoCache(repo)) {
    const found: Problem[] = [];

    for (const doc of docs) {
      const { links } = cachedDocLinks(repo, cache, doc);

      for (const { line, link } of links) {
        if (link.external || link.path === "") continue;
        const absolute = resolveTarget(doc, link.path);

        if (!hasPath(cache, absolute)) found.push(problem(doc, line, "link", `broken link: ${link.path}`));
      }
    }

    return found;
  },
};

const anchorRule: Rule = {
  id: "anchor",
  why: "A #heading anchor in a local Markdown link matches a heading in the target file.",
  run(repo, docs, repoCache = createRepoCache(repo)) {
    const slugCache = new Map<string, ReadonlySet<string>>();
    const found: Problem[] = [];

    for (const doc of docs) {
      const { links } = cachedDocLinks(repo, repoCache, doc);

      for (const { line, link } of links) {
        if (link.external || link.fragment === "") continue;
        const target = link.path === "" ? doc : resolveTarget(doc, link.path);

        if (!target.endsWith(".md")) continue;
        const content = repo.text.get(target);

        if (content === undefined) continue;
        let slugs = slugCache.get(target);

        if (!slugs) {
          slugs = headingSlugs(cachedLines(repo, repoCache, target));
          slugCache.set(target, slugs);
        }

        if (!slugs.has(link.fragment.toLowerCase())) found.push(problem(doc, line, "anchor", `broken anchor: ${link.raw}`));
      }
    }

    return found;
  },
};

const sourceLineLinkRule: Rule = {
  id: "source-line-link",
  why: "Active prose docs link to files or headings instead of hard-coded source line numbers.",
  run(repo, docs, cache = createRepoCache(repo)) {
    const found: Problem[] = [];

    for (const doc of docs.filter((file) => ACTIVE_PROSE_DOC.test(file))) {
      const { links, definitionLines } = cachedDocLinks(repo, cache, doc);

      for (const { line, link } of links) {
        if ((!link.external && SOURCE_LINE_TARGET.test(link.raw)) || (link.external && isRepoSourceLineUrl(link.raw))) {
          found.push(problem(doc, line, "source-line-link", `hard-coded source line link: ${link.raw}`));
        }
      }

      for (const paragraph of cachedParagraphs(repo, cache, doc)) {
        const inlineSpans = scanInlineLinks(paragraph.text, paragraph);
        const strippedLines = stripInlineLinkSpans(paragraph.text, inlineSpans, "]").split("\n");

        for (let index = 0; index < paragraph.lines.length; index += 1) {
          const line = paragraph.lines[index];

          if (!line || definitionLines.has(line.n)) continue;
          const withoutInlineLinks = strippedLines[index] ?? "";

          for (const match of withoutInlineLinks.matchAll(REPO_GITHUB_BLOB_URL_PROSE)) {
            if (isRepoSourceLineUrl(match[0])) {
              found.push(problem(doc, line.n, "source-line-link", `hard-coded source line link: ${match[0]}`));
            }
          }

          const withoutLinks = withoutInlineLinks.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/giu, "");

          for (const match of withoutLinks.matchAll(SOURCE_LINE_PROSE)) {
            found.push(problem(doc, line.n, "source-line-link", `hard-coded source line reference: ${match[0]}`));
          }
        }
      }
    }

    return found;
  },
};

const retiredTermRule: Rule = {
  id: "retired-term",
  why: "Active prose docs do not reintroduce retired tool or concept names.",
  run(repo, docs, cache = createRepoCache(repo)) {
    const found: Problem[] = [];

    for (const doc of docs.filter((file) => ACTIVE_PROSE_DOC.test(file))) {
      for (const paragraph of cachedParagraphs(repo, cache, doc)) {
        const proseLines = retiredTermProse(paragraph.text).split("\n");

        for (let index = 0; index < paragraph.lines.length; index += 1) {
          const line = paragraph.lines[index];

          if (!line) continue;
          const prose = proseLines[index] ?? "";

          for (const entry of RETIRED_TERMS) {
            if (entry.pattern.test(prose)) found.push(problem(doc, line.n, "retired-term", `retired term "${entry.term}"; use ${entry.replacement}`));
          }
        }
      }
    }

    return found;
  },
};

const mapBudgetRule: Rule = {
  id: "map-budget",
  why: "AGENTS.md and README.md stay concise map documents and link to docs/ for details.",
  run(repo, docs) {
    const found: Problem[] = [];

    for (const doc of docs) {
      const limit = MAP_BUDGETS.get(doc);

      if (limit === undefined) continue;
      const count = lineCount(repo.text.get(doc) ?? "");

      if (count > limit) found.push(problem(doc, limit + 1, "map-budget", `${doc} has ${count} lines (max ${limit}); move detail into docs/`));
    }

    return found;
  },
};

function commentDocs(line: string): string[] {
  const comment = /(?<!:)\/\/|\/\*|^\s*\*|(?:^|\s)(?:--|#)(?=\s)/u.exec(line);

  return comment ? [...line.slice(comment.index).matchAll(/(?<![/.\w])docs\/[\w./-]+\.md\b/gu)].map((match) => match[0]) : [];
}

const commentDocRule: Rule = {
  id: "comment-doc",
  why: "A code or workflow comment that names docs/<name>.md names a file that exists.",
  run(repo, _docs, cache = createRepoCache(repo)) {
    const found: Problem[] = [];
    const { exactFiles } = cache;

    for (const file of repo.files) {
      const code = CODE_ROOTS.some((root) => file.startsWith(root)) && CODE_FILE.test(file) && !SELF.test(file) && !MIGRATION.test(file);

      if (!code && !WORKFLOW.test(file)) continue;

      const text = repo.text.get(file) ?? "";

      if (!text.includes("docs/")) continue;

      for (const [index, line] of text.split("\n").entries()) {
        if (!line.includes("docs/")) continue;

        for (const doc of commentDocs(line)) {
          if (!exactFiles.has(doc)) found.push(problem(file, index + 1, "comment-doc", `no such doc: ${doc}`));
        }
      }
    }

    return found;
  },
};

function workspaceScripts(repo: Repo): Map<string, ReadonlySet<string>> {
  const scripts = new Map<string, ReadonlySet<string>>();

  for (const file of repo.files) {
    if (!/^(?:apps|packages|tools)\/[^/]+\/package\.json$|^package\.json$/u.test(file)) continue;
    const parsed: { name?: string; scripts?: Record<string, string> } = JSON.parse(repo.text.get(file) ?? "{}");
    const names = new Set(Object.keys(parsed.scripts ?? {}));
    scripts.set(dirname(file), names);

    if (parsed.name) scripts.set(parsed.name, names);
  }

  return scripts;
}

const NPM_RUN = /\bnpm\s+((?:(?:--workspace|-w|--prefix)(?:=|\s+)[^\s`]+\s+)*)run\s+([\w:.<>-]+)((?:\s+(?:--workspace|-w|--prefix)(?:=|\s+)[^\s`]+)?)/gu;

const WORKSPACE_FLAG = /(?:--workspace|-w|--prefix)(?:=|\s+)([^\s`]+)/u;

const trimPunctuation = (word: string): string => word.replace(/[.,;:)]+$/u, "");

const npmScriptRule: Rule = {
  id: "npm-script",
  why: "`npm run <script>` names a script that exists in the root or the named workspace.",
  run(repo, docs, cache = createRepoCache(repo)) {
    const scripts = workspaceScripts(repo);
    const found: Problem[] = [];

    for (const doc of docs) {
      for (const line of cachedLines(repo, cache, doc)) {
        for (const match of line.text.matchAll(NPM_RUN)) {
          const name = trimPunctuation(match[2] ?? "");
          const where = trimPunctuation(WORKSPACE_FLAG.exec(`${match[1] ?? ""} ${match[3] ?? ""}`)?.[1] ?? "") || ".";

          if (name === "") continue;
          const wanted = new RegExp(`^${name.replaceAll(".", "\\.").replace(/<[^>]*>/gu, ".+")}$`, "u");
          const known = scripts.get(where.replace(/\/$/u, ""));

          if (![...(known ?? [])].some((script) => wanted.test(script))) found.push(problem(doc, line.n, "npm-script", `no script "${name}" in ${where}`));
        }
      }
    }

    return found;
  },
};

const addonVersionRule: Rule = {
  id: "addon-version",
  why: "An addon doc names the addon version of the TOC, or writes <version>.",
  run(repo, docs, cache = createRepoCache(repo)) {
    const toc = /^## Version:\s*(\S+)/mu.exec(repo.text.get(ADDON_TOC) ?? "");
    const current = toc?.[1];

    if (!current) return [problem(ADDON_TOC, 1, "addon-version", "the TOC has no Version line")];
    const found: Problem[] = [];

    for (const doc of docs.filter((file) => file.startsWith("addon/") && file.endsWith(".md"))) {
      for (const line of cachedLines(repo, cache, doc)) {
        for (const pattern of VERSION_CLAIMS) {
          for (const match of line.text.matchAll(pattern)) {
            if (match[1] !== current) found.push(problem(doc, line.n, "addon-version", `version ${match[1]} is not ${current}; write <version>`));
          }
        }
      }
    }

    return found;
  },
};

const markdownLayoutRule: Rule = {
  id: "markdown-layout",
  why: "Tracked Markdown files live in approved documentation, skill, content, or spec locations without ad-hoc scratch files.",
  run(repo) {
    const found: Problem[] = [];

    for (const file of repo.files) {
      if (!MARKDOWN_FILE.test(file) || isAllowedMarkdownPath(file)) continue;
      found.push(
        problem(
          file,
          1,
          "markdown-layout",
          `disallowed Markdown path "${file}". Fix: remove scratch notes, or move permanent documentation to lowercase kebab-case under docs/<topic>.md, an app/package/tool README.md, or a Coherence *.spec.md.`,
        ),
      );
    }

    return found;
  },
};

export const RULES: readonly Rule[] = [
  markdownLayoutRule,
  pathRule,
  linkRule,
  anchorRule,
  sourceLineLinkRule,
  retiredTermRule,
  mapBudgetRule,
  commentDocRule,
  npmScriptRule,
  addonVersionRule,
];

export function isAllowedMarkdownPath(file: string): boolean {
  if (!MARKDOWN_FILE.test(file)) return true;

  if (ROOT_MARKDOWN_ALLOWLIST.has(file) || EXACT_MARKDOWN_ALLOWLIST.has(file)) return true;

  const segments = file.split("/");
  const base = segments.at(-1) ?? file;

  if (segments.slice(0, -1).some((segment) => SCRATCH_PATH_SEGMENT.test(segment))) return false;

  if (SCRATCH_MARKDOWN_BASENAME.test(base)) return false;

  return ALLOWED_MARKDOWN_PATTERNS.some((pattern) => pattern.test(file));
}

export function isDoc(file: string): boolean {
  return DOC_PATTERNS.some((pattern) => pattern.test(file));
}

export function checkDocs(repo: Repo): Problem[] {
  const docs = repo.files.filter(isDoc);
  const cache = createRepoCache(repo);

  return RULES.flatMap((rule) => rule.run(repo, docs, cache));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const repo = readRepo(fileURLToPath(new URL("../", import.meta.url)), file =>
    isDoc(file) || MARKDOWN_FILE.test(file) || CODE_FILE.test(file) || WORKFLOW.test(file) || file === ADDON_TOC || /(?:^|\/)package\.json$/u.test(file));

  const problems = checkDocs(repo);

  for (const item of problems) console.error(`${item.file}:${item.line} [${item.rule}] ${item.message}`);

  if (problems.length > 0) {
    console.error(`\n${problems.length} doc problems. Rules:`);

    for (const rule of RULES) console.error(`  ${rule.id}: ${rule.why}`);
    process.exit(1);
  }

  console.log("docs ok");
}
