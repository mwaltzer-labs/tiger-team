import path from "node:path";
import ts from "typescript";
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Cause, Config, Effect, FileSystem, Option, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import {
  scanMarkupComments,
  scanTsComments,
  withoutComments,
  type SourceComment,
} from "../../architecture/markup-scanner.ts";
import { isTigerVendoredFile } from "./config.ts";

export type SuppressionKind = "added" | "broadened";

export interface Suppression {
  readonly directive: string;
  readonly file: string;
  readonly kind: SuppressionKind;
  readonly line: number;
  readonly reason: string;
}

interface DiffLine {
  readonly file: string;
  readonly hunk: number;
  readonly line: number;
  readonly text: string;
}

interface ParsedDiff {
  readonly added: readonly DiffLine[];
  readonly created: ReadonlySet<string>;
  readonly deleted: ReadonlySet<string>;
  readonly removed: readonly DiffLine[];
  readonly renamedFrom: ReadonlyMap<string, string>;
}

interface Directive extends DiffLine {
  readonly family: "effect" | "go" | "lint" | "shellcheck" | "ts";
  readonly rules: ReadonlyMap<string, number>;
  readonly scope: number;
  readonly shown: string;
  readonly reason: string;
  readonly signature: string;
}

interface ConfigEntry extends DiffLine {
  readonly key: string;
  readonly looseness: number;
  readonly newlyLoose: boolean;
  readonly shown: string;
}

const hunkHeader = /^@@ -(?<old>\d+)(?:,\d+)? \+(?<new>\d+)(?:,\d+)? @@/u;

export const parseDiff = (diff: string): ParsedDiff => {
  const added: DiffLine[] = [];
  const removed: DiffLine[] = [];
  const created = new Set<string>();
  const deleted = new Set<string>();
  const renamedFrom = new Map<string, string>();
  let file = "";
  let oldPath = "";
  let renameFrom = "";
  let inHunk = false;
  let hunk = 0;
  let oldLine = 0;
  let newLine = 0;

  for (const text of diff.split("\n")) {
    if (text.startsWith("diff --git ")) {
      inHunk = false;
      file = "";
      oldPath = "";
      renameFrom = "";
      continue;
    }

    if (!inHunk) {
      if (text.startsWith("rename from ")) {
        renameFrom = text.slice("rename from ".length);
      } else if (text.startsWith("rename to ")) {
        const target = text.slice("rename to ".length);

        if (renameFrom !== "") {
          renamedFrom.set(target, renameFrom);
        }
      } else if (text.startsWith("--- ")) {
        oldPath = text.slice(4).replace(/^a\//u, "");
      } else if (text.startsWith("+++ ")) {
        const target = text.slice(4);
        file = target === "/dev/null" ? oldPath : target.replace(/^b\//u, "");

        if (target === "/dev/null") {
          deleted.add(file);
        } else if (oldPath === "/dev/null") {
          created.add(file);
        } else if (oldPath !== "" && oldPath !== file) {
          renamedFrom.set(file, oldPath);
        }
      }
    }

    const header = hunkHeader.exec(text)?.groups;

    if (header !== undefined) {
      inHunk = true;
      hunk += 1;
      oldLine = Number(header.old);
      newLine = Number(header.new);
      continue;
    }

    if (!inHunk) {
      continue;
    }

    if (text.startsWith("+")) {
      added.push({ file, hunk, line: newLine, text: text.slice(1) });
      newLine += 1;
    } else if (text.startsWith("-")) {
      removed.push({ file, hunk, line: oldLine, text: text.slice(1) });
      oldLine += 1;
    } else if (text.startsWith(" ")) {
      oldLine += 1;
      newLine += 1;
    }
  }

  return { added, created, deleted, removed, renamedFrom };
};

const sourceFile = /\.(?:[cm]?[jt]sx?|svelte|vue|astro)$/u;

const tsSourceFile = /\.[cm]?[jt]sx?$/u;

const isCheckedSourceFile = (file: string): boolean =>
  !isTigerVendoredFile(file) && sourceFile.test(file);

const goFile = /\.go$/u;

const isCheckedGoFile = (file: string): boolean =>
  !isTigerVendoredFile(file) && goFile.test(file);

const shellFile = /\.(?:sh|bash|zsh|ksh)$/u;

const shellShebang = /^#!\s*(?:\/usr\/bin\/env(?:\s+-\S+)*\s+|\/\S*\/)(?:ba|da|k|z|a)?sh\b/u;

const shellCommentMarker = /#/gu;

const goDirectivePattern =
  /^nolint(?::(?<rules>\s*[A-Za-z0-9_-]+(?:\s*,\s*[A-Za-z0-9_-]+)*))?(?:(?:\s*(?:\/\/|--)\s*(?<reason>.*))|(?:\s+(?<trailing>.*)))?$/u;

const directiveBody =
  /^(?:(?:oxlint|eslint)-disable(?:-next-line|-line)?\b|@effect-diagnostics(?:-next-line)?\b|@ts-(?:expect-error|ignore|nocheck)\b)/u;

const insideString = (prefix: string) => {
  const unescaped = prefix.replaceAll(/\\./gu, "");

  return ['"', "'", "`"].some(
    (quote) => unescaped.split(quote).length % 2 === 0
  );
};

const scanSourceComments = (
  file: string,
  source: string
): readonly SourceComment[] =>
  tsSourceFile.test(file)
    ? scanTsComments(file, source)
    : scanMarkupComments(file, source);

const effectLooseness = new Map([
  ["error", 0],
  ["warning", 1],
  ["message", 2],
  ["suggestion", 3],
  ["off", 4],
]);

const failingEffectSeverity = 1;

const tsScope = new Map([
  ["expect-error", 0],
  ["ignore", 1],
  ["nocheck", 2],
]);

const allRules = "*";

const suppressed = 4;

const directiveRules = (head: string) => {
  const lint =
    /^(?:oxlint|eslint)-disable(?<suffix>-next-line|-line)?\s*(?<rules>.*)$/u.exec(
      head
    )?.groups;

  if (lint !== undefined) {
    const names = (lint.rules ?? "")
      .split(",")
      .map((name) => name.trim())
      .filter((name) => name !== "");

    return {
      family: "lint" as const,
      rules: new Map(
        (names.length === 0 ? [allRules] : names).map((name) => [
          name,
          suppressed,
        ])
      ),
      scope: lint.suffix === undefined ? 1 : 0,
    };
  }

  const effect =
    /^@effect-diagnostics(?<suffix>-next-line)?\s*(?<rules>.*)$/u.exec(
      head
    )?.groups;

  if (effect !== undefined) {
    const rules = new Map<string, number>();

    for (const entry of (effect.rules ?? "").split(/[\s,]+/u)) {
      const [name, severity] = entry.split(":");
      const looseness = effectLooseness.get(severity ?? "");

      if (
        name !== undefined &&
        name !== "" &&
        looseness !== undefined &&
        looseness > failingEffectSeverity
      ) {
        rules.set(name, looseness);
      }
    }

    return {
      family: "effect" as const,
      rules,
      scope: effect.suffix === undefined ? 1 : 0,
    };
  }

  const ts = /^@ts-(?<kind>expect-error|ignore|nocheck)\b/u.exec(head)?.groups;

  return {
    family: "ts" as const,
    rules: new Map([[allRules, suppressed]]),
    scope: tsScope.get(ts?.kind ?? "") ?? 0,
  };
};

const directiveSignature = (
  family: Directive["family"],
  scope: number,
  rules: ReadonlyMap<string, number>
): string =>
  [
    family,
    scope,
    ...[...rules].map(([name, looseness]) => `${name}=${looseness}`).toSorted(),
  ].join("|");

interface GoScanState {
  readonly inRawString: boolean;
  readonly inBlockComment: boolean;
}

const initialGoScanState: GoScanState = {
  inRawString: false,
  inBlockComment: false,
};

const scanGoLine = (
  text: string,
  state: GoScanState
): { readonly comment: string | undefined; readonly state: GoScanState } => {
  let pos = 0;
  let raw = state.inRawString;
  let block = state.inBlockComment;

  while (pos < text.length) {
    const ch = text[pos];

    if (block) {
      if (ch === "*" && text[pos + 1] === "/") {
        block = false;
        pos += 2;
        continue;
      }

      pos += 1;
      continue;
    }

    if (raw) {
      if (ch === "`") {
        raw = false;
      }

      pos += 1;
      continue;
    }

    if (ch === "`") {
      raw = true;
      pos += 1;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      pos += 1;

      while (pos < text.length) {
        if (text[pos] === "\\") {
          pos += 2;
          continue;
        }

        if (text[pos] === quote) {
          pos += 1;
          break;
        }

        pos += 1;
      }

      continue;
    }

    if (ch === "/" && text[pos + 1] === "*") {
      block = true;
      pos += 2;
      continue;
    }

    if (ch === "/" && text[pos + 1] === "/") {
      let start = pos + 2;

      while (text[start] === "/") {
        start += 1;
      }

      return {
        comment: text.slice(start).trimStart().trimEnd(),
        state: initialGoScanState,
      };
    }

    pos += 1;
  }

  return { comment: undefined, state: { inRawString: raw, inBlockComment: block } };
};

const goScanStatesByLine = (source: string): ReadonlyMap<number, GoScanState> => {
  const states = new Map<number, GoScanState>();
  let state = initialGoScanState;
  const lines = source.split("\n");

  for (let index = 0; index < lines.length; index += 1) {
    states.set(index + 1, state);
    state = scanGoLine(lines[index] ?? "", state).state;
  }

  return states;
};

const toGoDirective = (line: DiffLine, state: GoScanState): Directive | undefined => {
  const { comment } = scanGoLine(line.text, state);

  if (comment === undefined || !/^nolint(?=$|[:\s/])/u.test(comment)) {
    return undefined;
  }

  const parsed = goDirectivePattern.exec(comment)?.groups;

  if (parsed === undefined) {
    return undefined;
  }

  const rawNames = (parsed.rules ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");

  const names =
    rawNames.length === 0 || rawNames.some((name) => name.toLowerCase() === "all")
      ? [allRules]
      : rawNames;

  const rules = new Map(names.map((name) => [name, suppressed]));
  const shown = rawNames.length === 0 ? "nolint" : `nolint:${rawNames.join(",")}`;
  const reason = (parsed.reason ?? parsed.trailing ?? "").trim();

  return {
    ...line,
    family: "go",
    reason,
    rules,
    scope: 0,
    shown,
    signature: directiveSignature("go", 0, rules),
  };
};

const toShellCheckDirective = (line: DiffLine): Directive | undefined => {
  for (const match of line.text.matchAll(shellCommentMarker)) {
    if (insideString(line.text.slice(0, match.index))) {
      continue;
    }

    const body = line.text.slice(match.index + 1).trimStart().trimEnd();

    if (!/^shellcheck\b/u.test(body)) {
      continue;
    }

    const split = /\s(?:--|#)(?:\s+|$)/u.exec(body);
    const head = (split === null ? body : body.slice(0, split.index)).trim();
    const reason = split === null ? "" : body.slice(split.index + split[0].length).trim();
    const rules = new Map<string, number>();

    for (const disableMatch of head.matchAll(/\bdisable=(?<codes>[^\s#]+)/gu)) {
      const codes = (disableMatch.groups?.codes ?? "")
        .split(",")
        .map((code) => code.trim())
        .filter((code) => code !== "");

      for (const code of codes) {
        rules.set(code.toLowerCase() === "all" ? allRules : code, suppressed);
      }
    }

    if (rules.size === 0) {
      continue;
    }

    return {
      ...line,
      family: "shellcheck",
      reason,
      rules,
      scope: 0,
      shown: head,
      signature: directiveSignature("shellcheck", 0, rules),
    };
  }

  return undefined;
};

const isExtensionlessFile = (file: string): boolean => !path.posix.basename(file).includes(".");

const detectShellScriptFiles = (
  diff: ParsedDiff,
  heads: ReadonlyMap<string, string>
): ReadonlySet<string> => {
  const shellFiles = new Set<string>();

  for (const line of [...diff.added, ...diff.removed]) {
    if (shellFile.test(line.file)) {
      shellFiles.add(line.file);
      continue;
    }

    if (!isExtensionlessFile(line.file) || shellFiles.has(line.file)) {
      continue;
    }

    if (line.line === 1 && shellShebang.test(line.text)) {
      shellFiles.add(line.file);
      continue;
    }

    const head = heads.get(line.file);

    if (head !== undefined) {
      const firstLine = head.split("\n", 1)[0] ?? "";

      if (shellShebang.test(firstLine)) {
        shellFiles.add(line.file);
      }
    }
  }

  for (const file of diff.renamedFrom.keys()) {
    if (shellFile.test(file)) {
      shellFiles.add(file);
      continue;
    }

    if (!isExtensionlessFile(file) || shellFiles.has(file)) {
      continue;
    }

    const head = heads.get(file);

    if (head !== undefined && shellShebang.test(head.split("\n", 1)[0] ?? "")) {
      shellFiles.add(file);
    }
  }

  return shellFiles;
};

const isCheckedShellFile = (
  file: string,
  shellFiles: ReadonlySet<string>
): boolean => !isTigerVendoredFile(file) && (shellFile.test(file) || shellFiles.has(file));

const parseSourceDirective = (
  file: string,
  line: number,
  hunk: number,
  text: string,
  body: string
): Directive | undefined => {
  const split = /\s--(?:\s+|$)/u.exec(body);
  const head = (split === null ? body : body.slice(0, split.index)).trim();
  const reason =
    split === null ? "" : body.slice(split.index + split[0].length).trim();
  const { family, rules, scope } = directiveRules(head);

  if (rules.size === 0) {
    return undefined;
  }

  const signature = directiveSignature(family, scope, rules);

  return { file, hunk, line, text, family, reason, rules, scope, shown: head, signature };
};

interface MappedLineMeta {
  readonly line: number;
  readonly hunk: number;
  readonly text: string;
}

const directivesFromComment = (
  file: string,
  comment: SourceComment,
  mapLine: (sourceLine: number) => MappedLineMeta
): Directive[] => {
  if (comment.kind === "line") {
    const body = comment.text.replace(/^\/+\s*/u, "").trimEnd();

    if (!directiveBody.test(body)) {
      return [];
    }

    const meta = mapLine(comment.startLine);
    const parsed = parseSourceDirective(file, meta.line, meta.hunk, meta.text, body);

    return parsed === undefined ? [] : [parsed];
  }

  const inner = comment.text.replace(/^\/\*+/u, "").replace(/\*+\/$/u, "");
  const rawLines = inner.split(/\r?\n/u);
  const results: Directive[] = [];
  let active: { readonly startOffset: number; readonly parts: string[] } | undefined;

  const flush = () => {
    if (active === undefined) {
      return;
    }

    const body = active.parts.join(" ").trim();
    const meta = mapLine(comment.startLine + active.startOffset);
    const parsed = parseSourceDirective(file, meta.line, meta.hunk, meta.text, body);

    if (parsed !== undefined) {
      results.push(parsed);
    }

    active = undefined;
  };

  for (let offset = 0; offset < rawLines.length; offset += 1) {
    const rawLine = rawLines[offset] ?? "";
    const cleaned =
      offset === 0
        ? rawLine.trim()
        : rawLine.replace(/^\s*(?:\*+\s*)?/u, "").trimEnd();

    if (cleaned === "") {
      continue;
    }

    if (directiveBody.test(cleaned)) {
      flush();
      active = { startOffset: offset, parts: [cleaned] };
    } else if (active !== undefined) {
      active.parts.push(cleaned);
    }
  }

  flush();

  return results;
};

const reconstructBaseSource = (
  headSource: string,
  added: readonly DiffLine[],
  removed: readonly DiffLine[]
): string => {
  const addedLineSet = new Set(added.map((line) => line.line));
  const baseLines = headSource
    .split("\n")
    .filter((_, index) => !addedLineSet.has(index + 1));

  for (const line of removed.toSorted((left, right) => left.line - right.line)) {
    baseLines.splice(line.line - 1, 0, line.text);
  }

  return baseLines.join("\n");
};

const mapUnchangedLines = (
  baseLineCount: number,
  headLineCount: number,
  removedLineSet: ReadonlySet<number>,
  addedLineSet: ReadonlySet<number>
): ReadonlyMap<number, number> => {
  const map = new Map<number, number>();
  let baseLine = 1;
  let headLine = 1;

  while (baseLine <= baseLineCount && headLine <= headLineCount) {
    if (removedLineSet.has(baseLine)) {
      baseLine += 1;
      continue;
    }

    if (addedLineSet.has(headLine)) {
      headLine += 1;
      continue;
    }

    map.set(baseLine, headLine);
    baseLine += 1;
    headLine += 1;
  }

  return map;
};

const extractSourceFileDirectives = (
  file: string,
  source: string,
  diffLines: readonly DiffLine[]
): Directive[] => {
  const sourceLines = source.split("\n");
  const diffByLine = new Map(diffLines.map((line) => [line.line, line]));
  const directives: Directive[] = [];

  for (const comment of scanSourceComments(file, source)) {
    let commentHunk = -1;

    for (let current = comment.startLine; current <= comment.endLine; current += 1) {
      const entry = diffByLine.get(current);

      if (entry !== undefined) {
        commentHunk = entry.hunk;
        break;
      }
    }

    directives.push(
      ...directivesFromComment(file, comment, (sourceLine) => ({
        line: sourceLine,
        hunk: diffByLine.get(sourceLine)?.hunk ?? commentHunk,
        text: sourceLines[sourceLine - 1] ?? "",
      }))
    );
  }

  return directives;
};

const extractDiffFragmentDirectives = (
  file: string,
  lines: readonly DiffLine[]
): Directive[] => {
  const directives: Directive[] = [];
  const chunks: DiffLine[][] = [];

  for (const line of lines) {
    const current = chunks.at(-1);
    const prev = current?.at(-1);

    if (
      current !== undefined &&
      prev !== undefined &&
      prev.hunk === line.hunk &&
      prev.line + 1 === line.line
    ) {
      current.push(line);
    } else {
      chunks.push([line]);
    }
  }

  for (const chunk of chunks) {
    const joined = chunk.map((line) => line.text).join("\n");

    for (const comment of scanSourceComments(file, joined)) {
      directives.push(
        ...directivesFromComment(file, comment, (offsetLine) => {
          const entry = chunk[offsetLine - 1] ?? chunk[0];

          return {
            line: entry?.line ?? offsetLine,
            hunk: entry?.hunk ?? -1,
            text: entry?.text ?? "",
          };
        })
      );
    }
  }

  return directives;
};

const extractNonJsDirectives = (
  lines: readonly DiffLine[],
  shellFiles: ReadonlySet<string>,
  goStatesByFile: ReadonlyMap<string, ReadonlyMap<number, GoScanState>>
): Directive[] => {
  const directives: Directive[] = [];
  let prevFile = "";
  let prevHunk = -1;
  let prevLine = -1;
  let diffState = initialGoScanState;

  for (const line of lines) {
    if (isTigerVendoredFile(line.file)) {
      continue;
    }

    if (goFile.test(line.file)) {
      const knownStates = goStatesByFile.get(line.file);

      if (knownStates !== undefined) {
        const found = toGoDirective(line, knownStates.get(line.line) ?? initialGoScanState);

        if (found !== undefined) {
          directives.push(found);
        }

        continue;
      }

      if (line.file !== prevFile || line.hunk !== prevHunk || line.line !== prevLine + 1) {
        diffState = initialGoScanState;
      }

      const found = toGoDirective(line, diffState);
      diffState = scanGoLine(line.text, diffState).state;
      prevFile = line.file;
      prevHunk = line.hunk;
      prevLine = line.line;

      if (found !== undefined) {
        directives.push(found);
      }

      continue;
    }

    if (shellFiles.has(line.file)) {
      const found = toShellCheckDirective(line);

      if (found !== undefined) {
        directives.push(found);
      }
    }
  }

  return directives;
};

const loosenessOf = (directive: Directive, rule: string) =>
  directive.rules.get(rule) ?? directive.rules.get(allRules) ?? -1;

const broadens = (after: Directive, before: Directive) =>
  after.scope > before.scope ||
  [...after.rules].some(
    ([rule, looseness]) => looseness > loosenessOf(before, rule)
  );

const takeFirst = <A>(
  pool: A[],
  ...predicates: ((item: A) => boolean)[]
): A | undefined => {
  for (const predicate of predicates) {
    const index = pool.findIndex(predicate);

    if (index !== -1) {
      return pool.splice(index, 1)[0];
    }
  }

  return undefined;
};

const specificityRank = (directive: Directive): number =>
  (directive.rules.has(allRules) ? 1000 : directive.rules.size) + directive.scope * 100;

const takeNarrowest = (
  pool: Directive[],
  predicate: (item: Directive) => boolean
): Directive | undefined => {
  let bestIndex = -1;
  let bestRank = Number.POSITIVE_INFINITY;

  for (let index = 0; index < pool.length; index += 1) {
    const candidate = pool[index];

    if (candidate === undefined || !predicate(candidate)) {
      continue;
    }

    const rank = specificityRank(candidate);

    if (rank < bestRank) {
      bestRank = rank;
      bestIndex = index;
    }
  }

  return bestIndex === -1 ? undefined : pool.splice(bestIndex, 1)[0];
};

const extractGoFileDirectives = (
  file: string,
  source: string,
  diffLines: readonly DiffLine[]
): Directive[] => {
  const diffByLine = new Map(diffLines.map((line) => [line.line, line]));
  const directives: Directive[] = [];
  let state = initialGoScanState;
  const lines = source.split("\n");

  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    const text = lines[index] ?? "";
    const entry = diffByLine.get(lineNumber) ?? {
      file,
      hunk: -1,
      line: lineNumber,
      text,
    };
    const found = toGoDirective(entry, state);

    if (found !== undefined) {
      directives.push(found);
    }

    state = scanGoLine(text, state).state;
  }

  return directives;
};

const extractShellFileDirectives = (
  file: string,
  source: string,
  diffLines: readonly DiffLine[]
): Directive[] => {
  const diffByLine = new Map(diffLines.map((line) => [line.line, line]));
  const directives: Directive[] = [];
  const lines = source.split("\n");

  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    const text = lines[index] ?? "";
    const entry = diffByLine.get(lineNumber) ?? {
      file,
      hunk: -1,
      line: lineNumber,
      text,
    };
    const found = toShellCheckDirective(entry);

    if (found !== undefined) {
      directives.push(found);
    }
  }

  return directives;
};

const diffFullFileDirectives = (
  file: string,
  headSource: string,
  fileAdded: readonly DiffLine[],
  fileRemoved: readonly DiffLine[],
  treatAsNew: boolean,
  extract: (file: string, source: string, diffLines: readonly DiffLine[]) => Directive[],
  removed: Directive[],
  added: Directive[]
): void => {
  const baseSource = treatAsNew
    ? ""
    : reconstructBaseSource(headSource, fileAdded, fileRemoved);

  const baseDirectives =
    baseSource === "" ? [] : extract(file, baseSource, fileRemoved);
  const headDirectives = extract(file, headSource, fileAdded);

  const unchangedMap = mapUnchangedLines(
    baseSource === "" ? 0 : baseSource.split("\n").length,
    headSource.split("\n").length,
    new Set(fileRemoved.map((line) => line.line)),
    new Set(fileAdded.map((line) => line.line))
  );

  const remainingBase = [...baseDirectives];
  const remainingHead: Directive[] = [];

  for (const headDir of headDirectives) {
    const unchangedIndex = remainingBase.findIndex(
      (baseDir) =>
        baseDir.signature === headDir.signature &&
        unchangedMap.get(baseDir.line) === headDir.line
    );

    if (unchangedIndex !== -1) {
      remainingBase.splice(unchangedIndex, 1);
    } else {
      remainingHead.push(headDir);
    }
  }

  removed.push(...remainingBase);
  added.push(...remainingHead);
};

const directiveFindings = (
  diff: ParsedDiff,
  heads: ReadonlyMap<string, string>
): Suppression[] => {
  const shellFiles = detectShellScriptFiles(diff, heads);
  const headGoStates = new Map<string, ReadonlyMap<number, GoScanState>>();

  for (const [file, source] of heads) {
    if (goFile.test(file)) {
      headGoStates.set(file, goScanStatesByLine(source));
    }
  }

  const removed: Directive[] = [];
  const added: Directive[] = [];

  const touchedFiles = [
    ...new Set([
      ...diff.added.map((line) => line.file),
      ...diff.removed.map((line) => line.file),
      ...diff.renamedFrom.keys(),
    ]),
  ];

  for (const file of touchedFiles) {
    const fileAdded = diff.added.filter((line) => line.file === file);
    const fileRemoved = diff.removed.filter((line) => line.file === file);
    const previousPath = diff.renamedFrom.get(file);
    const headSource = heads.get(file);

    if (isCheckedSourceFile(file)) {
      const enteredSourceScope =
        previousPath !== undefined && !isCheckedSourceFile(previousPath);

      if (headSource === undefined) {
        if (!enteredSourceScope) {
          removed.push(...extractDiffFragmentDirectives(file, fileRemoved));
        }

        added.push(...extractDiffFragmentDirectives(file, fileAdded));
      } else {
        diffFullFileDirectives(
          file,
          headSource,
          fileAdded,
          fileRemoved,
          diff.created.has(file) || enteredSourceScope,
          extractSourceFileDirectives,
          removed,
          added
        );
      }

      continue;
    }

    if (isCheckedGoFile(file)) {
      const enteredGoScope =
        previousPath !== undefined && !isCheckedGoFile(previousPath);

      if (headSource === undefined) {
        if (!enteredGoScope) {
          removed.push(...extractNonJsDirectives(fileRemoved, shellFiles, new Map()));
        }

        added.push(...extractNonJsDirectives(fileAdded, shellFiles, headGoStates));
      } else {
        diffFullFileDirectives(
          file,
          headSource,
          fileAdded,
          fileRemoved,
          diff.created.has(file) || enteredGoScope,
          extractGoFileDirectives,
          removed,
          added
        );
      }

      continue;
    }

    if (isCheckedShellFile(file, shellFiles)) {
      const baseFirstLine =
        headSource !== undefined
          ? reconstructBaseSource(headSource, fileAdded, fileRemoved).split("\n", 1)[0] ?? ""
          : "";
      const previousWasExtensionlessShell =
        previousPath !== undefined &&
        !isTigerVendoredFile(previousPath) &&
        isExtensionlessFile(previousPath) &&
        shellShebang.test(baseFirstLine);
      const enteredShellScope =
        previousPath !== undefined &&
        !isCheckedShellFile(previousPath, shellFiles) &&
        !previousWasExtensionlessShell;

      if (headSource === undefined) {
        if (!enteredShellScope) {
          removed.push(...extractNonJsDirectives(fileRemoved, shellFiles, new Map()));
        }

        added.push(...extractNonJsDirectives(fileAdded, shellFiles, headGoStates));
      } else {
        diffFullFileDirectives(
          file,
          headSource,
          fileAdded,
          fileRemoved,
          diff.created.has(file) || enteredShellScope,
          extractShellFileDirectives,
          removed,
          added
        );
      }
    }
  }

  const unmatchedAfterMoves: Directive[] = [];

  for (const directive of added) {
    const moved = takeFirst(
      removed,
      (old) =>
        old.signature === directive.signature && old.file === directive.file,
      (old) => old.signature === directive.signature
    );

    if (moved === undefined) {
      unmatchedAfterMoves.push(directive);
    }
  }

  const unmatchedAfterNarrowing: Directive[] = [];

  for (const directive of unmatchedAfterMoves) {
    const narrowed =
      takeNarrowest(
        removed,
        (old) =>
          old.file === directive.file &&
          old.hunk === directive.hunk &&
          old.family === directive.family &&
          !broadens(directive, old)
      ) ??
      takeNarrowest(
        removed,
        (old) =>
          old.file === directive.file &&
          old.family === directive.family &&
          !broadens(directive, old)
      );

    if (narrowed === undefined) {
      unmatchedAfterNarrowing.push(directive);
    }
  }

  const findings: Suppression[] = [];

  for (const directive of unmatchedAfterNarrowing) {
    const replaced = takeFirst(
      removed,
      (old) =>
        old.file === directive.file &&
        directive.hunk > 0 &&
        old.hunk === directive.hunk &&
        old.family === directive.family
    );

    findings.push({
      directive: directive.shown,
      file: directive.file,
      kind: replaced === undefined ? "added" : "broadened",
      line: directive.line,
      reason: directive.reason,
    });
  }

  return findings;
};

const oxlintConfig =
  /(?:^|\/)(?:oxlint\.config\.[cm]?[jt]s|\.oxlintrc\.json)$/u;

const tsConfig = /(?:^|\/)tsconfig[^/]*\.json$/u;

const tigerConfig = /^tools\/oxlint\/tiger\/config\.ts$/u;

const oxlintLooseness = new Map([
  ["0", 2],
  ["1", 1],
  ["2", 0],
  ["allow", 2],
  ["deny", 0],
  ["error", 0],
  ["off", 2],
  ["warn", 1],
]);

const looseWhenFalse = new Set([
  "alwaysStrict",
  "diagnostics",
  "exactOptionalPropertyTypes",
  "noFallthroughCasesInSwitch",
  "noImplicitAny",
  "noImplicitOverride",
  "noImplicitReturns",
  "noImplicitThis",
  "noPropertyAccessFromIndexSignature",
  "noUncheckedIndexedAccess",
  "noUncheckedSideEffectImports",
  "noUnusedLocals",
  "noUnusedParameters",
  "strict",
  "strictBindCallApply",
  "strictBuiltinIteratorReturn",
  "strictFunctionTypes",
  "strictNullChecks",
  "strictPropertyInitialization",
  "useUnknownInCatchVariables",
]);

const looseWhenTrue = new Set([
  "allowUnreachableCode",
  "allowUnusedLabels",
  "ignoreEffectErrorsInTscExitCode",
  "ignoreEffectWarningsInTscExitCode",
  "skipLibCheck",
]);

const booleanLooseness = (
  key: string,
  value: string
): { readonly looseness: number; readonly newlyLoose: boolean } | undefined => {
  if (value !== "true" && value !== "false") {
    return undefined;
  }

  if (looseWhenTrue.has(key)) {
    const loose = value === "true";

    return { looseness: loose ? 1 : 0, newlyLoose: loose };
  }

  if (looseWhenFalse.has(key)) {
    const loose = value === "false";

    return { looseness: loose ? 1 : 0, newlyLoose: loose };
  }

  return undefined;
};

const toConfigEntry = (line: DiffLine, key: string, value: string): ConfigEntry | undefined => {
  const shown = `${key}: ${value}`;

  if (oxlintConfig.test(line.file) || tigerConfig.test(line.file)) {
    const looseness = oxlintLooseness.get(value);

    return looseness === undefined
      ? undefined
      : { ...line, key, looseness, newlyLoose: looseness === 2, shown };
  }

  if (!tsConfig.test(line.file)) {
    return undefined;
  }

  const severity = effectLooseness.get(value);

  if (severity !== undefined) {
    return {
      ...line,
      key,
      looseness: severity,
      newlyLoose: severity > failingEffectSeverity,
      shown,
    };
  }

  const flag = booleanLooseness(key, value);

  return flag === undefined ? undefined : { ...line, ...flag, key, shown };
};

const configFindings = (added: ConfigEntry[], removed: ConfigEntry[]): Suppression[] => {
  const findings: Suppression[] = [];

  for (const entry of added) {
    const before = takeFirst(
      removed,
      (old) =>
        old.file === entry.file &&
        old.key === entry.key &&
        old.hunk === entry.hunk,
      (old) => old.file === entry.file && old.key === entry.key
    );

    if (
      before === undefined
        ? entry.newlyLoose
        : entry.looseness > before.looseness
    ) {
      findings.push({
        directive:
          before === undefined
            ? entry.shown
            : `${before.shown} → ${entry.shown.slice(entry.key.length + 2)}`,
        file: entry.file,
        kind: before === undefined ? "added" : "broadened",
        line: entry.line,
        reason: "",
      });
    }
  }

  for (const entry of removed) {
    if (entry.looseness === 0) {
      findings.push({
        directive: `${entry.shown} → removed`,
        file: entry.file,
        kind: "broadened",
        line: entry.line,
        reason: "",
      });
    }
  }

  return findings;
};

const listKeys = new Map([
  ["ignorePatterns", oxlintConfig],
  ["allowedDuplicatedPackages", tsConfig],
  ["allowedExperimentalApis", tsConfig],
  ["allowedUnstableApis", tsConfig],
  ["exclude", tsConfig],
  ["tigerVendoredIgnorePatterns", tigerConfig],
]);

const vendoredIgnoreImport =
  /^\s*import\s*\{(?<names>[^}]*)\}\s*from\s*["']\.\/tools\/oxlint\/tiger\/config\.ts["']/gmu;

const vendoredIgnoreShadow =
  /\b(?:const|let|var|function|class)\s+tigerVendoredIgnorePatterns\b/u;

const isVendoredIgnoreSpread = (
  file: string,
  key: string | undefined,
  item: string,
  source: string
): boolean => {
  if (
    file !== "oxlint.config.ts" ||
    key !== "ignorePatterns" ||
    item !== "...tigerVendoredIgnorePatterns"
  ) {
    return false;
  }

  const stripped = withoutComments(source);

  if (vendoredIgnoreShadow.test(stripped)) {
    return false;
  }

  for (const match of stripped.matchAll(vendoredIgnoreImport)) {
    const names = match.groups?.names ?? "";

    if (names.split(",").some((name) => name.trim() === "tigerVendoredIgnorePatterns")) {
      return true;
    }
  }

  return false;
};

const isFirstVendoredIgnore = (
  diff: ParsedDiff,
  file: string,
  key: string | undefined,
  item: string
): boolean =>
  key === "tigerVendoredIgnorePatterns" &&
  diff.created.has(file) &&
  /^["'`]tools\/oxlint\/tiger\/[^"'`/]+["'`]$/u.test(item);

type TsConfigPluginsState = "absent" | "has-effect" | "without-effect";

interface TsConfigEffectPluginState {
  readonly extendsRoot: boolean;
  readonly plugins: TsConfigPluginsState;
  readonly pluginsLine: number | undefined;
}

const extendsRootTsConfig = (file: string, target: string): boolean => {
  if (file === "tsconfig.json" || !target.startsWith(".")) {
    return false;
  }

  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), target));

  return resolved === "tsconfig.json" || resolved === "tsconfig";
};

const decodedPropertyName = (
  name: ts.PropertyName | ts.BindingName,
  tree: ts.SourceFile
): string => {
  if (
    ts.isStringLiteral(name) ||
    ts.isNoSubstitutionTemplateLiteral(name) ||
    ts.isIdentifier(name) ||
    ts.isNumericLiteral(name)
  ) {
    return name.text;
  }

  if (ts.isComputedPropertyName(name)) {
    const expr = name.expression;

    if (
      ts.isStringLiteral(expr) ||
      ts.isNoSubstitutionTemplateLiteral(expr) ||
      ts.isNumericLiteral(expr)
    ) {
      return expr.text;
    }
  }

  return name.getText(tree).replaceAll(/^["']|["']$/gu, "");
};

const inspectTsConfigEffectPlugin = (
  file: string,
  source: string
): TsConfigEffectPluginState => {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JSON);
  const lineOf = (node: ts.Node) =>
    tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1;
  let extendsRoot = false;
  let plugins: TsConfigPluginsState = "absent";
  let pluginsLine: number | undefined;

  const rootStatement = tree.statements[0];

  if (
    rootStatement !== undefined &&
    ts.isExpressionStatement(rootStatement) &&
    ts.isObjectLiteralExpression(rootStatement.expression)
  ) {
    for (const prop of rootStatement.expression.properties) {
      if (
        ts.isPropertyAssignment(prop) &&
        decodedPropertyName(prop.name, tree) === "extends"
      ) {
        if (ts.isStringLiteral(prop.initializer)) {
          extendsRoot = extendsRootTsConfig(file, prop.initializer.text);
        } else if (ts.isArrayLiteralExpression(prop.initializer)) {
          extendsRoot = prop.initializer.elements.some(
            (element) =>
              ts.isStringLiteral(element) && extendsRootTsConfig(file, element.text)
          );
        }
      }
    }
  }

  const visit = (node: ts.Node): void => {
    if (plugins !== "absent") return;

    if (
      ts.isPropertyAssignment(node) &&
      decodedPropertyName(node.name, tree) === "plugins"
    ) {
      pluginsLine = lineOf(node);

      if (ts.isArrayLiteralExpression(node.initializer)) {
        for (const element of node.initializer.elements) {
          if (!ts.isObjectLiteralExpression(element)) continue;

          for (const prop of element.properties) {
            if (
              ts.isPropertyAssignment(prop) &&
              decodedPropertyName(prop.name, tree) === "name" &&
              ts.isStringLiteral(prop.initializer) &&
              prop.initializer.text === "@effect/language-service"
            ) {
              plugins = "has-effect";
              return;
            }
          }
        }
      }

      plugins = "without-effect";
      return;
    }

    ts.forEachChild(node, visit);
  };

  visit(tree);

  return { extendsRoot, plugins, pluginsLine };
};

const hasEffectiveEffectPlugin = (state: TsConfigEffectPluginState): boolean =>
  state.plugins === "has-effect" || (state.plugins === "absent" && state.extendsRoot);

const scopeLists = new Set(["tigerBrowserServerFiles", "tigerFeatureFiles", "tigerJsPlugins", "tigerRuntimeSourceFiles", "tigerScopedRules", "tigerScopedRuleFiles"]);

const isRemovalOnlyList = (file: string, key: string) =>
  (tigerConfig.test(file) && scopeLists.has(key)) ||
  (oxlintConfig.test(file) && key === "jsPlugins");

function readConfig(file: string, source: string, changes: ReadonlyMap<number, DiffLine>) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true,
    file.endsWith(".json") ? ts.ScriptKind.JSON : ts.ScriptKind.TS);
  const entries: { key: string; item: string; line: number }[] = [];
  const settings: ConfigEntry[] = [];

  const lineOf = (node: ts.Node) => tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1;

  function visit(node: ts.Node): void {
    if (ts.isPropertyAssignment(node) || ts.isVariableDeclaration(node)) {
      const key = decodedPropertyName(node.name, tree);
      let value = node.initializer;

      while (value && (ts.isAsExpression(value) || ts.isSatisfiesExpression(value) || ts.isParenthesizedExpression(value))) {
        value = value.expression;
      }

      if (value && (listKeys.get(key)?.test(file) || isRemovalOnlyList(file, key))) {
        const items = ts.isArrayLiteralExpression(value) ? value.elements
          : ts.isObjectLiteralExpression(value) && key === "tigerScopedRuleFiles" ? value.properties : [];

        for (const item of items) {
          entries.push({ key, item: item.getText(tree), line: lineOf(item) });
        }

        return;
      }

      if (value && ts.isPropertyAssignment(node)) {
        const first = ts.isArrayLiteralExpression(value) ? value.elements[0] : value;

        if (first && (ts.isLiteralExpression(first) || first.kind === ts.SyntaxKind.TrueKeyword || first.kind === ts.SyntaxKind.FalseKeyword)) {
          const change = changes.get(lineOf(first)) ?? changes.get(lineOf(node));
          const setting = change && toConfigEntry(change, key, ts.isLiteralExpression(first) ? first.text : first.getText(tree));

          if (setting) settings.push(setting);

          return;
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(tree);

  return { entries, settings };
}

function fragmentSettings(file: string, changes: ReadonlyMap<number, DiffLine>): ConfigEntry[] {
  const lines = [...changes.values()];
  const text = lines.map(line => line.text).join("\n");
  const source = /^\s*(?:["'][^"'\n]+["']|[\w@./\\-]+)\s*:/u.test(text) ? `{${text}}` : text;
  const input = source.trimStart().startsWith("{") && !file.endsWith(".json") ? `(${source})` : source;

  return readConfig(file, input, new Map(lines.map((line, index) => [index + 1, line]))).settings;
}

const configSuppressions = (
  diff: ParsedDiff,
  heads: ReadonlyMap<string, string>
): Suppression[] => {
  const findings: Suppression[] = [];

  const addedSettings: ConfigEntry[] = [];
  const removedSettings: ConfigEntry[] = [];

  for (const file of configFiles(diff)) {
    const source = heads.get(file);
    const added = new Map(diff.added.filter(line => line.file === file).map(line => [line.line, line]));
    const removed = new Map(diff.removed.filter(line => line.file === file).map(line => [line.line, line]));

    if (source === undefined) {
      addedSettings.push(...fragmentSettings(file, added));
      removedSettings.push(...fragmentSettings(file, removed));
      continue;
    }

    const previousPath = diff.renamedFrom.get(file);
    const enteredConfigScope =
      previousPath !== undefined &&
      configKindOf(previousPath) !== configKindOf(file);

    const effectiveRemoved = enteredConfigScope
      ? new Map<number, DiffLine>()
      : removed;

    const effectiveAdded = enteredConfigScope
      ? new Map(
          source.split("\n").map((text, index) => [
            index + 1,
            { file, hunk: 1, line: index + 1, text },
          ] as const)
        )
      : added;

    let previousSource: string;

    if (enteredConfigScope) {
      previousSource = "";
    } else {
      const previous = source.split("\n").filter((_, index) => !added.has(index + 1));

      for (const line of removed.values()) previous.splice(line.line - 1, 0, line.text);

      previousSource = previous.join("\n");
    }

    const before = readConfig(file, previousSource, effectiveRemoved);
    const after = readConfig(file, source, effectiveAdded);
    if (tsConfig.test(file)) {
      const beforeEffectPlugin = inspectTsConfigEffectPlugin(file, previousSource);
      const afterEffectPlugin = inspectTsConfigEffectPlugin(file, source);
      const strippedInheritedOnCreate =
        (diff.created.has(file) || enteredConfigScope) &&
        afterEffectPlugin.extendsRoot &&
        afterEffectPlugin.plugins === "without-effect";

      if (
        (hasEffectiveEffectPlugin(beforeEffectPlugin) &&
          !hasEffectiveEffectPlugin(afterEffectPlugin)) ||
        strippedInheritedOnCreate
      ) {
        findings.push({
          directive: "plugins -= @effect/language-service",
          file,
          kind: strippedInheritedOnCreate ? "added" : "broadened",
          line:
            afterEffectPlugin.pluginsLine ??
            [...removed.values()][0]?.line ??
            [...added.values()][0]?.line ??
            1,
          reason: "",
        });
      }
    }

    removedSettings.push(...before.settings);
    addedSettings.push(...after.settings);

    for (const { key, item, line } of after.entries) {
      const moved = before.entries.findIndex(old => old.key === key && old.item === item);

      if (moved !== -1) {
        before.entries.splice(moved, 1);
        continue;
      }

      if (isRemovalOnlyList(file, key) || isVendoredIgnoreSpread(file, key, item, source) ||
          isFirstVendoredIgnore(diff, file, key, item)) continue;

      findings.push({ directive: `${key} += ${item}`, file, kind: "added", line, reason: "" });
    }

    for (const { key, item, line } of before.entries) {
      if (isRemovalOnlyList(file, key)) findings.push({ directive: `${key} -= ${item}`, file, kind: "broadened", line, reason: "" });
    }
  }

  return [...findings, ...configFindings(addedSettings, removedSettings)];
};

type ConfigKind = "oxlint-json" | "oxlint-ts" | "tiger" | "tsconfig";

const configKindOf = (file: string): ConfigKind | undefined => {
  if (tsConfig.test(file)) {
    return "tsconfig";
  }

  if (tigerConfig.test(file)) {
    return "tiger";
  }

  if (oxlintConfig.test(file)) {
    return file.endsWith(".json") ? "oxlint-json" : "oxlint-ts";
  }

  return undefined;
};

const isConfigFile = (file: string): boolean => configKindOf(file) !== undefined;

export const configFiles = (diff: ParsedDiff) =>
  [
    ...new Set([
      ...diff.added.map((line) => line.file),
      ...diff.removed.map((line) => line.file),
      ...diff.renamedFrom.keys(),
    ]),
  ].filter((file) => !diff.deleted.has(file) && isConfigFile(file));

const headFilesToLoad = (diff: ParsedDiff) =>
  [
    ...new Set([
      ...diff.added.map((line) => line.file),
      ...diff.removed.map((line) => line.file),
      ...diff.renamedFrom.keys(),
    ]),
  ].filter(
    (file) =>
      !diff.deleted.has(file) &&
      (isConfigFile(file) ||
        isCheckedSourceFile(file) ||
        goFile.test(file) ||
        shellFile.test(file) ||
        isExtensionlessFile(file))
  );

export const findSuppressions = (
  diff: string,
  heads: ReadonlyMap<string, string> = new Map()
): Suppression[] => {
  const parsed = parseDiff(diff);

  return [
    ...directiveFindings(parsed, heads),
    ...configSuppressions(parsed, heads),
  ].toSorted((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
};

const cell = (text: string) =>
  text.replaceAll("|", "\\|").replaceAll("\n", " ");

const code = (text: string) => `\`${cell(text.replaceAll("`", "'"))}\``;

export const renderSummary = (findings: readonly Suppression[], base: string) =>
  findings.length === 0
    ? `### Suppressions\n\nNo added or broadened diagnostic suppressions against ${code(base)}.\n`
    : [
        "### Suppressions",
        "",
        `This change adds or broadens ${findings.length} diagnostic suppression${findings.length === 1 ? "" : "s"} against ${code(base)}. AGENTS.md asks for owner sign-off when a change loosens the fence. This check fails when a change adds or broadens a suppression.`,
        "",
        "| File | Line | Directive | Kind | Reason |",
        "| --- | ---: | --- | --- | --- |",
        ...findings.map(
          (finding) =>
            `| ${code(finding.file)} | ${finding.line} | ${code(finding.directive)} | ${finding.kind} | ${finding.reason === "" ? "none" : cell(finding.reason)} |`
        ),
        "",
      ].join("\n");

class SuppressionCheckError extends Schema.TaggedError<
  SuppressionCheckError,
  { readonly brand: unique symbol }
>()("SuppressionCheckError", { base: Schema.String, reason: Schema.String }) {}

const argument = (name: string) => {
  const index = process.argv.indexOf(name);

  if (index === -1) {
    return { present: false as const, value: undefined };
  }

  return { present: true as const, value: process.argv[index + 1] };
};

const git = (args: readonly string[]) =>
  ChildProcess.make("git", ["--no-optional-locks", ...args]);

const unavailable = (detail: string) =>
  `### Suppressions\n\nThe suppression check did not run: ${detail}. This check fails when the comparison cannot run. Fix: fetch full history and pass \`--base <sha>\` to \`node tools/oxlint/tiger/check-suppressions.ts\`.\n`;

const runGit = Effect.fn("CheckSuppressions.git")(function* runGit(
  args: readonly string[]
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(git(args));
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          Stream.mkString(Stream.decodeText(handle.stdout)),
          Stream.mkString(Stream.decodeText(handle.stderr)),
          handle.exitCode,
        ],
        { concurrency: "unbounded" }
      );

      return { exitCode, stderr: stderr.trim(), stdout };
    })
  );
});

interface CheckOutcome {
  readonly exitCode: 0 | 1 | 2;
  readonly report: string;
}

const checkSuppressions = Effect.fn("CheckSuppressions.run")(
  function* checkSuppressions(base: string, head: string) {
    const resolved: string[] = [];

    for (const ref of [base, head]) {
      if (ref === "" || ref.startsWith("-")) {
        return yield* new SuppressionCheckError({
          base,
          reason: `\`${ref}\` is not a valid commit reference`,
        });
      }

      const rev = yield* runGit([
        "rev-parse",
        "--verify",
        "--quiet",
        `${ref}^{commit}`,
      ]);

      if (rev.exitCode !== 0 || rev.stdout.trim() === "") {
        return yield* new SuppressionCheckError({
          base,
          reason: `\`${ref}\` is not a commit in this checkout`,
        });
      }

      resolved.push(rev.stdout.trim());
    }

    const [baseSha = base, headSha = head] = resolved;
    const contained = yield* runGit(["merge-base", "--is-ancestor", headSha, baseSha]);

    if (contained.exitCode === 0) {
      return yield* new SuppressionCheckError({
        base,
        reason: `the base \`${base}\` already contains the head \`${head}\`, so there is no change to compare`,
      });
    }

    const diffRun = yield* runGit([
      "diff",
      "--unified=0",
      "--no-color",
      "--no-ext-diff",
      "--find-renames",
      `${baseSha}...${headSha}`,
      "--",
    ]);

    if (diffRun.exitCode !== 0) {
      return yield* new SuppressionCheckError({
        base,
        reason:
          diffRun.stderr === ""
            ? `git diff failed with exit code ${diffRun.exitCode}`
            : diffRun.stderr,
      });
    }

    const diff = diffRun.stdout;
    const headEntries: (readonly [string, string])[] = [];

    for (const file of headFilesToLoad(parseDiff(diff))) {
      const shown = yield* runGit(["show", `${headSha}:${file}`]);

      if (shown.exitCode !== 0) {
        return yield* new SuppressionCheckError({
          base,
          reason:
            shown.stderr === ""
              ? `git show failed for \`${file}\` with exit code ${shown.exitCode}`
              : shown.stderr,
        });
      }

      headEntries.push([file, shown.stdout] as const);
    }

    const findings = findSuppressions(diff, new Map(headEntries));
    const exitCode: 0 | 1 = findings.length === 0 ? 0 : 1;

    return { exitCode, report: renderSummary(findings, base) } satisfies CheckOutcome;
  }
);

const main = Effect.gen(function* main() {
  const fs = yield* FileSystem.FileSystem;

  const baseArg = argument("--base");

  const headArg = argument("--head");

  const base = baseArg.present ? (baseArg.value ?? "") : "origin/main";

  const head = headArg.present ? (headArg.value ?? "") : "HEAD";

  const summaryPath = yield* Config.option(
    Config.String("GITHUB_STEP_SUMMARY")
  );

  const outcome: CheckOutcome = yield* (
    baseArg.present && baseArg.value === undefined
      ? Effect.fail(
          new SuppressionCheckError({
            base: "",
            reason: "missing value for `--base`",
          })
        )
      : headArg.present && headArg.value === undefined
        ? Effect.fail(
            new SuppressionCheckError({
              base,
              reason: "missing value for `--head`",
            })
          )
        : checkSuppressions(base, head)
  ).pipe(
    Effect.catchTag("SuppressionCheckError", (error) =>
      Effect.succeed<CheckOutcome>({
        exitCode: 2,
        report: unavailable(error.reason),
      })
    ),
    Effect.catchCause((cause) => {
      const error = Cause.squash(cause);

      return Effect.succeed<CheckOutcome>({
        exitCode: 2,
        report: unavailable(
          error instanceof Error ? error.message : String(error)
        ),
      });
    })
  );

  process.stdout.write(outcome.report);

  if (Option.isSome(summaryPath)) {
    yield* fs
      .writeFileString(summaryPath.value, `\n${outcome.report}`, { flag: "a" })
      .pipe(Effect.ignore);
  }

  process.exitCode = outcome.exitCode;
}).pipe(Effect.provide(NodeServices.layer));

if (import.meta.main) {
  NodeRuntime.runMain(main);
}
