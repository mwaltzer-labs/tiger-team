import * as Predicate from "effect/Predicate";
import {
  barScale,
  formatCell,
  isNumber,
  type DataReport,
  type DataReportColumn,
  type DataReportRow,
  type DataReportStat,
  type DiscordBlock,
  type ReportCanvas,
  type ReportCanvasSection,
  type ReportCell,
  type ReportFormat,
  type ReportKind,
  type ReportSource,
} from "@tiger/ui/data-report-format";

export type StoredReportResponse = DataReport & { readonly answer?: string | undefined };

export type ReportResponse = ReportCanvas | StoredReportResponse;

export function barDescription(report: DataReport) {
  if (!barScale(report)) return "";

  if (report.kind === "Leaderboard") return "Bars compare each value with the highest value in the report.";

  if (report.columns[1]?.format === "percent") return "Bars show percentages from 0% to 100%.";

  return "Each share uses the total of all known values in the report.";
}

export function ascending(report: DataReport, index: number, direction: number) {
  const format = report.columns[index]?.format;

  return (format === "text" || format === "date") === (direction === 1);
}

export function visibleRows(report: DataReport, search: string, index: number, direction: number) {
  const query = search.trim().toLowerCase();

  const rows = report.rows.map((row, rank) => ({ row, rank })).filter(({ row }) =>
    !query || row.cells.some((cell, i) => formatCell(cell, report.columns[i]?.format ?? "text").toLowerCase().includes(query)) ||
      row.detail?.toLowerCase().includes(query));

  if (index < 0 || !direction) return rows;
  const sign = ascending(report, index, direction) ? 1 : -1;

  return rows.sort((a, b) => {
    const x = a.row.cells[index], y = b.row.cells[index];

    if (x == null || y == null) return x == null && y == null ? 0 : x == null ? 1 : -1;

    if (report.columns[index]?.format === "date") return sign * (Date.parse(String(x)) - Date.parse(String(y)));

    return sign * (isNumber(x) && isNumber(y) ? x - y : String(x).localeCompare(String(y)));
  });
}

const REPORT_SOURCES: readonly (ReportSource | "custom")[] = [
  "ah_price",
  "craft_cost",
  "raid_log_summary",
  "raid_log_fight",
  "raid_log_compare",
  "raid_log_pull",
  "custom",
];

const REPORT_KINDS: readonly ReportKind[] = [
  "DataTable",
  "ComparisonTable",
  "Leaderboard",
  "TrendChart",
  "ProgressBar",
  "Breakdown",
  "StatGrid",
];

const REPORT_FORMATS: readonly ReportFormat[] = ["text", "number", "copper", "percent", "seconds", "delta", "date"];

const MENTION_OR_FENCE = /<@|@everyone|@here|\x60\x60\x60/iu;

const NEWLINE = /[\r\n]/u;

const CONTROL_BLOCK_TYPES = new Set(["Checklist", "Details", "Draft"]);

function isReportSource(value: unknown): value is ReportSource | "custom" {
  return Predicate.isString(value) && REPORT_SOURCES.some(item => item === value);
}

function isReportKind(value: unknown): value is ReportKind {
  return Predicate.isString(value) && REPORT_KINDS.some(item => item === value);
}

function isReportFormat(value: unknown): value is ReportFormat {
  return Predicate.isString(value) && REPORT_FORMATS.some(item => item === value);
}

function hasOnlyKeys(keys: readonly string[], allowed: ReadonlySet<string>): boolean {
  return keys.every(key => allowed.has(key));
}

function decodeTrimmedString<Input>(input: Input, max: number): string | null {
  if (!Predicate.isString(input)) return null;
  const trimmed = input.trim();

  return trimmed.length >= 1 && trimmed.length <= max ? trimmed : null;
}

function decodeDiscordText<Input>(input: Input, max: number, singleLine = false): string | null {
  const trimmed = decodeTrimmedString(input, max);

  if (trimmed === null || MENTION_OR_FENCE.test(trimmed)) return null;

  if (singleLine && NEWLINE.test(trimmed)) return null;

  return trimmed;
}

const REPORT_KEYS = new Set(["title", "subtitle", "kind", "source", "columns", "rows", "stats"]);

const COLUMN_KEYS = new Set(["label", "format"]);

const ROW_KEYS = new Set(["cells", "detail"]);

const STAT_KEYS = new Set(["label", "value"]);

const CANVAS_KEYS = new Set(["kind", "title", "sections", "answer"]);

const REPORT_SECTION_KEYS = new Set(["type", "report"]);

const BLOCK_SECTION_KEYS = new Set(["type", "props"]);

const PROSE_KEYS = new Set(["title", "text"]);

const ROWS_BLOCK_KEYS = new Set(["title", "rows"]);

const ROW_ENTRY_KEYS = new Set(["label", "value"]);

const COMPARISON_KEYS = new Set(["title", "options"]);

const OPTION_KEYS = new Set(["label", "benefit", "drawback"]);

const CHECKLIST_KEYS = new Set(["title", "items"]);

function isValidCell(value: unknown): value is ReportCell {
  return value === null || (Predicate.isString(value) && value.length <= 256) || (Predicate.isNumber(value) && Number.isFinite(value));
}

function decodeDataReport<Input>(input: Input, strict: boolean): DataReport | null {
  if (!Predicate.isReadonlyObject(input)) return null;

  if (strict && !hasOnlyKeys(Object.keys(input), REPORT_KEYS)) return null;

  const title = decodeTrimmedString(Object.hasOwn(input, "title") ? input["title"] : undefined, 180);
  const subtitle = Object.hasOwn(input, "subtitle") ? input["subtitle"] : undefined;
  const kind = Object.hasOwn(input, "kind") ? input["kind"] : undefined;
  const source = Object.hasOwn(input, "source") ? input["source"] : undefined;
  const columnsRaw = Object.hasOwn(input, "columns") ? input["columns"] : undefined;
  const rowsRaw = Object.hasOwn(input, "rows") ? input["rows"] : undefined;
  const statsRaw = Object.hasOwn(input, "stats") ? input["stats"] : undefined;

  if (
    title === null ||
    !Predicate.isString(subtitle) ||
    subtitle.length > 400 ||
    !isReportKind(kind) ||
    !isReportSource(source) ||
    !Array.isArray(columnsRaw) ||
    columnsRaw.length < 2 ||
    columnsRaw.length > 6 ||
    !Array.isArray(rowsRaw) ||
    rowsRaw.length < 1 ||
    rowsRaw.length > 100 ||
    !Array.isArray(statsRaw) ||
    statsRaw.length > 6
  ) {
    return null;
  }

  const columns: DataReportColumn[] = [];

  for (const item of columnsRaw) {
    if (!Predicate.isReadonlyObject(item)) return null;

    if (strict && !hasOnlyKeys(Object.keys(item), COLUMN_KEYS)) return null;
    const label = Object.hasOwn(item, "label") ? item["label"] : undefined;
    const format = Object.hasOwn(item, "format") ? item["format"] : undefined;

    if (!Predicate.isString(label) || label.length < 1 || label.length > 60 || !isReportFormat(format)) {
      return null;
    }

    columns.push({ label, format });
  }

  const rows: DataReportRow[] = [];

  for (const item of rowsRaw) {
    if (!Predicate.isReadonlyObject(item)) return null;

    if (strict && !hasOnlyKeys(Object.keys(item), ROW_KEYS)) return null;
    const cellsRaw = Object.hasOwn(item, "cells") ? item["cells"] : undefined;

    if (!Array.isArray(cellsRaw) || cellsRaw.length < 2 || cellsRaw.length > 6 || cellsRaw.length !== columns.length) {
      return null;
    }

    const cells: ReportCell[] = [];

    for (const rawCell of cellsRaw) {
      if (!isValidCell(rawCell)) return null;
      cells.push(rawCell);
    }

    if (Object.hasOwn(item, "detail")) {
      const detail = item["detail"];

      if (detail !== undefined && (!Predicate.isString(detail) || detail.length > 800)) return null;
      rows.push({ cells, detail });
    } else {
      rows.push({ cells });
    }
  }

  const stats: DataReportStat[] = [];

  for (const item of statsRaw) {
    if (!Predicate.isReadonlyObject(item)) return null;

    if (strict && !hasOnlyKeys(Object.keys(item), STAT_KEYS)) return null;
    const label = Object.hasOwn(item, "label") ? item["label"] : undefined;
    const value = Object.hasOwn(item, "value") ? item["value"] : undefined;

    if (!Predicate.isString(label) || label.length > 60 || !Predicate.isString(value) || value.length > 120) {
      return null;
    }

    stats.push({ label, value });
  }

  return { title, subtitle, kind, source, columns, rows, stats };
}

function decodeProseProps<Input>(input: Input, maxText: number): { readonly title: string; readonly text: string } | null {
  if (!Predicate.isReadonlyObject(input) || !hasOnlyKeys(Object.keys(input), PROSE_KEYS)) return null;
  const title = decodeDiscordText(Object.hasOwn(input, "title") ? input["title"] : undefined, 80, true);
  const text = decodeDiscordText(Object.hasOwn(input, "text") ? input["text"] : undefined, maxText);

  return title === null || text === null ? null : { title, text };
}

function decodeLabeledRowsProps<Input>(
  input: Input,
  maxRows: number,
  maxValue: number,
): { readonly title: string; readonly rows: readonly { readonly label: string; readonly value: string }[] } | null {
  if (!Predicate.isReadonlyObject(input) || !hasOnlyKeys(Object.keys(input), ROWS_BLOCK_KEYS)) return null;
  const title = decodeDiscordText(Object.hasOwn(input, "title") ? input["title"] : undefined, 80, true);
  const rowsRaw = Object.hasOwn(input, "rows") ? input["rows"] : undefined;

  if (title === null || !Array.isArray(rowsRaw) || rowsRaw.length < 1 || rowsRaw.length > maxRows) {
    return null;
  }

  const rows: { readonly label: string; readonly value: string }[] = [];

  for (const item of rowsRaw) {
    if (!Predicate.isReadonlyObject(item) || !hasOnlyKeys(Object.keys(item), ROW_ENTRY_KEYS)) return null;
    const label = decodeDiscordText(Object.hasOwn(item, "label") ? item["label"] : undefined, 24, true);
    const value = decodeDiscordText(Object.hasOwn(item, "value") ? item["value"] : undefined, maxValue, true);

    if (label === null || value === null) return null;
    rows.push({ label, value });
  }

  return { title, rows };
}

function decodeDiscordBlock<Input>(input: Input): DiscordBlock | null {
  if (!Predicate.isReadonlyObject(input) || !hasOnlyKeys(Object.keys(input), BLOCK_SECTION_KEYS)) return null;
  const type = Object.hasOwn(input, "type") ? input["type"] : undefined;
  const propsRaw = Object.hasOwn(input, "props") ? input["props"] : undefined;

  if (type === "Section" || type === "Recommendation" || type === "Details") {
    const props = decodeProseProps(propsRaw, 1024);

    return props === null ? null : { type, props };
  }

  if (type === "Draft") {
    const props = decodeProseProps(propsRaw, 1020);

    return props === null ? null : { type, props };
  }

  if (type === "Metrics") {
    const props = decodeLabeledRowsProps(propsRaw, 4, 12);

    return props === null ? null : { type, props };
  }

  if (type === "Agenda") {
    const props = decodeLabeledRowsProps(propsRaw, 6, 100);

    return props === null ? null : { type, props };
  }

  if (type === "Comparison") {
    if (!Predicate.isReadonlyObject(propsRaw) || !hasOnlyKeys(Object.keys(propsRaw), COMPARISON_KEYS)) return null;
    const title = decodeDiscordText(Object.hasOwn(propsRaw, "title") ? propsRaw["title"] : undefined, 80, true);
    const optionsRaw = Object.hasOwn(propsRaw, "options") ? propsRaw["options"] : undefined;

    if (title === null || !Array.isArray(optionsRaw) || optionsRaw.length < 2 || optionsRaw.length > 4) {
      return null;
    }

    const options: { readonly label: string; readonly benefit: string; readonly drawback: string }[] = [];

    for (const item of optionsRaw) {
      if (!Predicate.isReadonlyObject(item) || !hasOnlyKeys(Object.keys(item), OPTION_KEYS)) return null;
      const label = decodeDiscordText(Object.hasOwn(item, "label") ? item["label"] : undefined, 50, true);
      const benefit = decodeDiscordText(Object.hasOwn(item, "benefit") ? item["benefit"] : undefined, 80, true);
      const drawback = decodeDiscordText(Object.hasOwn(item, "drawback") ? item["drawback"] : undefined, 80, true);

      if (label === null || benefit === null || drawback === null) return null;
      options.push({ label, benefit, drawback });
    }

    return { type, props: { title, options } };
  }

  if (type === "Checklist") {
    if (!Predicate.isReadonlyObject(propsRaw) || !hasOnlyKeys(Object.keys(propsRaw), CHECKLIST_KEYS)) return null;
    const title = decodeDiscordText(Object.hasOwn(propsRaw, "title") ? propsRaw["title"] : undefined, 80, true);
    const itemsRaw = Object.hasOwn(propsRaw, "items") ? propsRaw["items"] : undefined;

    if (title === null || !Array.isArray(itemsRaw) || itemsRaw.length < 1 || itemsRaw.length > 10) {
      return null;
    }

    const items: string[] = [];

    for (const item of itemsRaw) {
      const parsedItem = decodeDiscordText(item, 96, true);

      if (parsedItem === null) return null;
      items.push(parsedItem);
    }

    return { type, props: { title, items } };
  }

  return null;
}

function decodeReportCanvas<Input>(input: Input): ReportCanvas | null {
  if (!Predicate.isReadonlyObject(input) || !hasOnlyKeys(Object.keys(input), CANVAS_KEYS)) return null;

  if ((Object.hasOwn(input, "kind") ? input["kind"] : undefined) !== "Canvas") return null;
  const title = decodeDiscordText(Object.hasOwn(input, "title") ? input["title"] : undefined, 80, true);
  const answer = decodeDiscordText(Object.hasOwn(input, "answer") ? input["answer"] : undefined, 1500);
  const sectionsRaw = Object.hasOwn(input, "sections") ? input["sections"] : undefined;

  if (title === null || answer === null || !Array.isArray(sectionsRaw) || sectionsRaw.length < 2 || sectionsRaw.length > 6) {
    return null;
  }

  const sections: ReportCanvasSection[] = [];
  let reportCount = 0;
  const seenControls = new Set<string>();

  for (const item of sectionsRaw) {
    if (!Predicate.isReadonlyObject(item)) return null;
    const type = Object.hasOwn(item, "type") ? item["type"] : undefined;

    if (type === "Report") {
      if (!hasOnlyKeys(Object.keys(item), REPORT_SECTION_KEYS)) return null;
      const report = decodeDataReport(Object.hasOwn(item, "report") ? item["report"] : undefined, true);

      if (report === null) return null;
      reportCount += 1;
      sections.push({ type: "Report", report });
      continue;
    }

    const block = decodeDiscordBlock(item);

    if (block === null) return null;

    if (CONTROL_BLOCK_TYPES.has(block.type)) {
      if (seenControls.has(block.type)) return null;
      seenControls.add(block.type);
    }

    sections.push(block);
  }

  if (reportCount < 1 || reportCount > 3) return null;

  return { kind: "Canvas", title, sections, answer };
}

function decodeStoredReport<Input>(input: Input): StoredReportResponse | null {
  const report = decodeDataReport(input, false);

  if (report === null || !Predicate.isReadonlyObject(input)) return null;

  if (!Object.hasOwn(input, "answer")) return report;
  const rawAnswer = input["answer"];

  if (rawAnswer === undefined) return { ...report, answer: undefined };
  const answer = decodeTrimmedString(rawAnswer, 1500);

  return answer === null ? null : { ...report, answer };
}

export const decodeReportResponse = <Input>(input: Input): ReportResponse | null =>
  decodeReportCanvas(input) ?? decodeStoredReport(input);

export type ReportBootstrapResult =
  | { readonly kind: "report"; readonly report: ReportResponse }
  | { readonly kind: "not_found" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "invalid" };

export function decodeReportBootstrap(text: string, expectedId: string): ReportBootstrapResult | null {
  if (text.trim() === "") return null;

  let parsed: unknown;

  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "invalid" };
  }

  if (!Predicate.isReadonlyObject(parsed)) return { kind: "invalid" };
  const id = Object.hasOwn(parsed, "id") ? parsed["id"] : undefined;

  if (id !== expectedId) return null;
  const status = Object.hasOwn(parsed, "status") ? parsed["status"] : undefined;

  if (status === 404) return { kind: "not_found" };

  if (status === 503) return { kind: "unavailable" };

  if (status === 200 && Object.hasOwn(parsed, "data")) {
    const report = decodeReportResponse(parsed["data"]);

    return report === null ? { kind: "invalid" } : { kind: "report", report };
  }

  return { kind: "invalid" };
}
