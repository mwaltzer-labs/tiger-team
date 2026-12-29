import * as Predicate from "effect/Predicate";

export type ReportSource =
  | "ah_price"
  | "craft_cost"
  | "raid_log_summary"
  | "raid_log_fight"
  | "raid_log_compare"
  | "raid_log_pull";

export type ReportKind =
  | "DataTable"
  | "ComparisonTable"
  | "Leaderboard"
  | "TrendChart"
  | "ProgressBar"
  | "Breakdown"
  | "StatGrid";

export type ReportFormat = "text" | "number" | "copper" | "percent" | "seconds" | "delta" | "date";

export type ReportCell = string | number | null;

export interface DataReportColumn {
  readonly label: string;
  readonly format: ReportFormat;
}

export interface DataReportRow {
  readonly cells: readonly ReportCell[];
  readonly detail?: string | undefined;
}

export interface DataReportStat {
  readonly label: string;
  readonly value: string;
}

export interface DataReport {
  readonly title: string;
  readonly subtitle: string;
  readonly kind: ReportKind;
  readonly source: ReportSource | "custom";
  readonly columns: readonly DataReportColumn[];
  readonly rows: readonly DataReportRow[];
  readonly stats: readonly DataReportStat[];
}

export type DiscordBlock =
  | { readonly type: "Section"; readonly props: { readonly title: string; readonly text: string } }
  | { readonly type: "Recommendation"; readonly props: { readonly title: string; readonly text: string } }
  | { readonly type: "Details"; readonly props: { readonly title: string; readonly text: string } }
  | { readonly type: "Draft"; readonly props: { readonly title: string; readonly text: string } }
  | { readonly type: "Metrics"; readonly props: { readonly title: string; readonly rows: readonly { readonly label: string; readonly value: string }[] } }
  | { readonly type: "Agenda"; readonly props: { readonly title: string; readonly rows: readonly { readonly label: string; readonly value: string }[] } }
  | { readonly type: "Comparison"; readonly props: { readonly title: string; readonly options: readonly { readonly label: string; readonly benefit: string; readonly drawback: string }[] } }
  | { readonly type: "Checklist"; readonly props: { readonly title: string; readonly items: readonly string[] } };

export type ReportCanvasSection =
  | { readonly type: "Report"; readonly report: DataReport }
  | DiscordBlock;

export interface ReportCanvas {
  readonly kind: "Canvas";
  readonly title: string;
  readonly sections: readonly ReportCanvasSection[];
  readonly answer: string;
}

export const reportSourceLabel: Record<DataReport["source"], string> = {
  custom: "Chat summary",
  ah_price: "Auction House",
  craft_cost: "Auction House",
  raid_log_summary: "Warcraft Logs",
  raid_log_fight: "Warcraft Logs",
  raid_log_compare: "Warcraft Logs",
  raid_log_pull: "Warcraft Logs",
};

const clock = new Intl.DateTimeFormat("en-US", {
  month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "America/Chicago", timeZoneName: "short",
});

const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });

export function formatCell(value: ReportCell | undefined, kind: ReportFormat) {
  if (value == null) return "—";

  if (kind === "date") {
    const date = new Date(value);

    return Number.isFinite(date.getTime()) ? clock.format(date) : "—";
  }

  if (Predicate.isString(value)) return value;
  const numeric = Number(value);

  const formatters = {
    copper: () => {
      const amount = Math.round(Math.abs(numeric));
      const gold = Math.floor(amount / 10000);
      const silver = Math.floor(amount / 100) % 100;
      const copper = amount % 100;

      return (numeric < 0 ? "−" : "") + [gold && number.format(gold) + "g", silver && silver + "s", !gold && (copper || !amount) && copper + "c"].filter(Boolean).join(" ");
    },
    seconds: () => {
      const seconds = Math.round(Math.abs(numeric));

      if (Math.abs(numeric) < 10) return number.format(numeric) + " s";
      const minutes = Math.floor(seconds / 60);
      const start = minutes < 60 ? String(minutes) : Math.floor(minutes / 60) + ":" + String(minutes % 60).padStart(2, "0");

      return (numeric < 0 ? "−" : "") + start + ":" + String(seconds % 60).padStart(2, "0");
    },
    percent: () => number.format(numeric) + "%",
    delta: () => (numeric > 0 ? "+" : "") + number.format(numeric) + "%",
    text: () => number.format(numeric),
    number: () => number.format(numeric),
  } satisfies Record<Exclude<ReportFormat, "date">, () => string>;

  return Object.hasOwn(formatters, kind) ? formatters[kind]() : number.format(numeric);
}

export const isNumber = (value: ReportCell | undefined): value is number => Number.isFinite(value);

export function barScale(report: Pick<DataReport, "kind" | "columns" | "rows">) {
  const format = report.columns[1]?.format;

  if (!format || ["text", "date", "delta"].includes(format)) return null;
  const values = report.rows.map(row => row.cells[1]).filter(value => value != null);

  if (!values.length || !values.every(value => isNumber(value) && value >= 0)) return null;
  const numbers = values.map(Number);
  const highest = Math.max(...numbers);

  if (report.kind === "Leaderboard") return { base: highest, label: "Relative to highest" };

  if (report.kind === "ProgressBar") return format === "percent" && highest <= 100 ? { base: 100, label: "Out of 100%" } : null;

  if (report.kind !== "Breakdown") return null;
  const total = numbers.reduce((sum, value) => sum + value, 0);

  if (!Number.isFinite(total) || total <= 0) return null;

  if (format === "percent") return total <= 100.01 ? { base: 100, label: "Out of 100%" } : null;

  return { base: total, label: "Share of known total" };
}

export function barPercent(report: DataReport, value: number | string | null | undefined) {
  const scale = barScale(report);

  return scale?.base && isNumber(value) ? Math.max(0, Math.min(100, value / scale.base * 100)) : 0;
}

export function chartSeries(report: DataReport, limit = report.rows.length) {
  const format = report.columns[1]?.format ?? "number";
  const indexes = report.columns.flatMap((column, i) => i > 0 && column.format === format ? [i] : []).slice(0, 3);
  const dated = report.columns[0]?.format === "date";
  const time = (row: DataReport["rows"][number]) => Date.parse(String(row.cells[0]));
  const ordered = !dated ? report.rows : report.rows.every(row => Number.isFinite(time(row))) ? report.rows.toSorted((a, b) => time(a) - time(b)) : [];
  const rows = ordered.slice(-limit);
  const values = rows.flatMap(row => indexes.map(i => row.cells[i]).filter(isNumber));

  const times = rows.map((row, i) => dated ? time(row) : i);
  const start = times[0] ?? 0;
  const span = (times.at(-1) ?? start) - start;
  const positions = times.map((time, i) => span > 0 ? (time - start) / span : times.length === 1 ? 0.5 : i / (times.length - 1));
  const low = Math.min(...values), high = Math.max(...values);

  return { rows, indexes, positions, format, low, high };
}

export function chartScale(low: number, high: number, unit: ReportFormat = "number") {
  const range = high - low || Math.abs(high) * 0.2 || 1;
  const raw = range / 3;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const rounded = [1, 2, 2.5, 5, 10].map(n => n * magnitude).find(n => n >= raw) ?? magnitude * 10;
  const step = unit === "copper" ? Math.max(1, Math.ceil(rounded)) : rounded;
  let min = Math.floor(low / step) * step;
  let max = Math.ceil(high / step) * step;

  if (min === max) { min -= step; max += step; }

  if (unit === "copper" && low >= 0) min = Math.max(0, min);
  const count = Math.round((max - min) / step);
  const ticks = Array.from({ length: count + 1 }, (_, i) => Number((min + i * step).toPrecision(12)));

  return { min, max, ticks };
}

export function chartTick(value: number, format: ReportFormat, step: number, maximum = step) {
  if (format === "copper") {
    if (step >= 100 && maximum >= 10000) return number.format(value / 10000) + "g";

    if (step >= 100) return number.format(value / 100) + "s";

    return number.format(value) + "c";
  }

  if (format === "seconds" && (!Number.isInteger(step) || maximum < 60)) return String(value) + " s";

  if (step < 1) {
    const suffix = format === "seconds" ? " s" : format === "percent" || format === "delta" ? "%" : "";

    return String(value) + suffix;
  }

  return formatCell(value, format);
}

export function lineRuns(rows: DataReport["rows"], column: number) {
  const runs: { index: number; value: number }[][] = [];
  let run: { index: number; value: number }[] = [];

  rows.forEach((row, index) => {
    const value = row.cells[column];

    if (!isNumber(value)) {
      run = [];

      return;
    }

    if (!run.length) runs.push(run);
    run.push({ index, value });
  });

  return runs;
}

const dayLabel = new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", month: "short", day: "numeric" });

const hourLabel = new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", hour: "numeric", minute: "2-digit" });

export function chartDates(rows: DataReport["rows"], format: ReportFormat) {
  const first = rows[0]?.cells[0];
  const last = rows.at(-1)?.cells[0];

  if (format !== "date") return rows.length === 1 ? [formatCell(first, format)] : [formatCell(first, format), formatCell(last, format)];
  const start = Date.parse(String(first));
  const end = Date.parse(String(last));

  if (start === end) return [formatCell(first, format)];
  const label = dayLabel.format(start) === dayLabel.format(end) ? hourLabel : dayLabel;
  const middle = label.format(start + (end - start) / 2);
  const ends = [label.format(start), label.format(end)];

  if (!ends.includes(middle)) ends.splice(1, 0, middle);

  return ends;
}
