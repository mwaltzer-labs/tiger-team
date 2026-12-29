import { escapeHtml as esc } from "@tiger/ui/escape-html";
import * as Match from "effect/Match";
import { barScale, chartScale, chartSeries, chartTick, chartDates, lineRuns, reportSourceLabel, barPercent, formatCell, type DataReport } from "@tiger/ui/data-report-format";

export interface ReportBrowser {
  quickAction(action: "screenshot", options: ReportScreenshotOptions): Promise<Response>;
}

export interface ReportScreenshotOptions {
  readonly html: string;
  readonly selector: string;
  readonly viewport: { readonly width: number; readonly height: number; readonly deviceScaleFactor: number };
  readonly gotoOptions: { readonly timeout: number; readonly waitUntil: "domcontentloaded" };
  readonly actionTimeout: number;
  readonly setJavaScriptEnabled: false;
  readonly rejectRequestPattern: readonly string[];
  readonly cacheTTL: 0;
  readonly screenshotOptions: { readonly type: "png"; readonly encoding: "binary" };
}

export const REPORT_IMAGE_DEADLINE_MS = 10_000;

const GOTO_TIMEOUT_MS = 4_000;

const ACTION_TIMEOUT_MS = 6_000;

const IMAGE_LIMIT_BYTES = 4_000_000;

const WIDTH = 800;

const MAX_HEIGHT = 1000;

const MAX_COLUMNS = 4;

const MAX_ROWS = 6;

const MAX_POINTS = 60;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const STYLE = `
*{box-sizing:border-box;margin:0}
body{background:#0f0f0f;color:#e8e6e1;font:24px/32px 'IBM Plex Sans','Helvetica Neue',Arial,'DejaVu Sans',sans-serif;font-variant-numeric:tabular-nums}
main{width:${WIDTH}px;max-height:${MAX_HEIGHT}px;overflow:hidden;padding:26px 32px 22px;background:#0f0f0f}
.eyebrow{display:flex;align-items:center;gap:16px;color:#c9782f;font-size:24px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;margin-bottom:12px}
.rule{width:48px;height:3px;background:#c9782f}
h1,.sub,.legend{overflow-wrap:anywhere}h1{font-size:40px;line-height:46px;font-weight:700}
.clamp{display:-webkit-box;-webkit-box-orient:vertical;overflow:hidden;-webkit-line-clamp:2}
.sub{white-space:pre-wrap;color:#aaa8a2;margin-top:6px}
.stats{display:grid;margin-top:20px;border-top:1px solid #262626;border-bottom:1px solid #262626}
.stat{min-width:0;padding:10px 16px}
.stat:nth-child(3n+1){padding-left:0}
.stat:nth-child(3n+2),.stat:nth-child(3n){border-left:1px solid #262626}
.stat:nth-child(n+4){border-top:1px solid #262626}
.k{color:#aaa8a2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.v{font-size:30px;line-height:38px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.big .v{font-size:40px;line-height:48px}
.wide .stat{padding:10px 12px;border:0;border-bottom:1px solid #262626}
.wide .v,.wide .k{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;white-space:normal;overflow-wrap:anywhere}
.wide .v{font-size:30px;line-height:38px}
table{width:100%;table-layout:fixed;border-collapse:collapse;margin-top:20px}
th{color:#aaa8a2;font-weight:400;text-align:left;padding:8px 0;border-bottom:1px solid #4a4a4a;white-space:nowrap}
td{padding:8px 0;border-bottom:1px solid #262626;white-space:nowrap}
th{white-space:normal;line-height:26px}th,td{overflow:hidden;text-overflow:ellipsis}th:first-child{width:34%}
th,td{padding-right:12px;overflow-wrap:anywhere}
th:last-child,td:last-child{padding-right:0}
td:first-child{font-weight:600}
td span,th span{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;white-space:normal}
.scale{display:flex;justify-content:space-between;gap:12px;color:#aaa8a2;margin-top:20px}
.scale strong{color:#e8e6e1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.scale span,.share{white-space:nowrap}
.share{color:#aaa8a2;display:inline-block;min-width:106px;text-align:right;font-weight:400}
.r{text-align:right;padding-left:16px}
.bars{margin-top:12px}
.bar{padding:10px 0 12px;border-bottom:1px solid #262626}
.top{display:flex;gap:16px;justify-content:space-between}
.top .n{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.top .n b{color:#c9782f;font-weight:700;margin-right:14px}
.top .t{white-space:nowrap;font-weight:700}
.track{height:8px;margin-top:9px;background:#333130}
.fill{height:8px;background:#c9782f}
.chart{padding:26px 32px 22px}
.chart header{display:flex;align-items:baseline;gap:16px;justify-content:space-between}
.chart strong{font-size:36px;white-space:nowrap}
footer{display:flex;flex-wrap:wrap;justify-content:space-between;gap:0 16px;color:#aaa8a2;font-size:19px;line-height:24px;margin-top:8px;overflow-wrap:anywhere}
.chart svg{display:block}
.legend{display:flex;flex-wrap:wrap;gap:6px 32px;margin:20px 0 16px;color:#aaa8a2;font-size:28px;line-height:36px}
.legend span{overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.legend i{display:inline-block;width:36px;border-top:6px solid;margin-right:10px;vertical-align:middle}
.legend span:nth-child(2) i{border-top:4px dashed}
.legend span:nth-child(3) i{border-top:4px dotted}
.legend b{margin-left:6px;color:#e8e6e1;font-size:32px}
.note{color:#aaa8a2;margin-top:14px}
`.replace(/\n/gu, "");

const SERIES_COLOURS = ["#c9782f", "#8f8d88", "#e8e6e1"];

type Cell = DataReport["rows"][number]["cells"][number];

const showCell = (report: DataReport, cells: readonly Cell[], index: number) => esc(formatCell(cells[index], report.columns[index]?.format ?? "text"));

const isText = (report: DataReport, index: number) => ["text", "date"].includes(report.columns[index]?.format ?? "text");

function stat(label: string, value: string) {
  return `<div class="stat"><div class="k">${esc(label)}</div><div class="v">${esc(value)}</div></div>`;
}

function table(report: DataReport) {
  const indexes = report.columns.slice(0, MAX_COLUMNS).map((_, i) => i);

  if (report.kind === "ComparisonTable" && report.columns.length > MAX_COLUMNS) {
    const change = report.columns.findIndex(column => column.format === "delta");

    if (change >= MAX_COLUMNS) indexes[3] = change;

    if (report.source === "ah_price" && report.columns.length === 5) indexes[3] = 4;
    else if (report.source === "raid_log_compare" && report.rows.some(row => row.cells[4] != null)) indexes.splice(1, 3, 1, 3, 4);
  }

  const wrap = (text: string) => text.length > 9 ? `<span>${text}</span>` : text;
  const head = indexes.map(index => `<th${isText(report, index) ? "" : ' class="r"'}>${wrap(esc(report.columns[index]?.label ?? ""))}</th>`).join("");

  const body = report.rows.slice(0, rowLimit(report)).map(row => `<tr>${indexes.map(index => `<td${isText(report, index) ? "" : ' class="r"'}>${wrap(showCell(report, row.cells, index))}</td>`).join("")}</tr>`).join("");

  return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

function bars(report: DataReport, ranked: boolean) {
  const rows = report.rows.slice(0, rowLimit(report));

  const measure = report.columns[1];
  const parts = report.kind === "Breakdown" && measure?.format !== "percent";
  const scale = barScale(report);

  if (!scale) return table(report);

  return `<div class="scale"><strong>${esc(measure?.label ?? "")}</strong><span>${scale.label}</span></div><div class="bars">${rows.map((row, index) => {
    const value = row.cells[1];
    const share = barPercent(report, value);

    const name = showCell(report, row.cells, 0);

    if (value == null) return `<div class="bar"><div class="top"><div class="n">${name}</div><div class="t">No data</div></div></div>`;
    const fraction = parts ? `<span class="share">${formatCell(share, "percent")}</span>` : "";

    return `<div class="bar"><div class="top"><div class="n">${ranked ? `<b>${index + 1}</b>` : ""}${name}</div><div class="t">${showCell(report, row.cells, 1)}${fraction}</div></div><div class="track"><div class="fill" style="width:${share.toFixed(1)}%"></div></div></div>`;
  }).join("")}</div>`;
}

const CHART = { width: WIDTH - 64, top: 24, height: 246, right: WIDTH - 76 };

function trend(report: DataReport) {
  const { rows, indexes, format, positions, low, high } = chartSeries(report, MAX_POINTS);
  const last = rows.at(-1);

  if (!last || !Number.isFinite(low)) return '<div class="note">No values to plot.</div>';
  const { min, max, ticks } = chartScale(low, high, format);
  const labels = ticks.map(value => chartTick(value, format, (max - min) / (ticks.length - 1), max));
  const left = Math.min(202, 22 + 15 * Math.max(...labels.map(label => label.length)));
  const bottom = CHART.top + CHART.height;

  const x = (index: number) => (left + (positions[index] ?? 0) * (CHART.right - left)).toFixed(1);
  const y = (value: number) => (bottom - (value - min) / (max - min) * CHART.height).toFixed(1);

  const grid = ticks.map((value, i) => `<g transform="translate(0 ${y(value)})"><line x1="${left}" x2="${CHART.right}" stroke="#4a4a4a" stroke-opacity=".65" stroke-width="2"/><text x="${left - 16}" y="8" text-anchor="end">${esc(labels[i] ?? "")}</text></g>`).join("");

  const lines = indexes.map((column, series) => {
    const colour = SERIES_COLOURS[series];
    const runs = lineRuns(rows, column);
    const segments = runs.map(run => run.map(point => `${x(point.index)} ${y(point.value)}`));
    const path = segments.map(points => "M" + points.join("L")).join("");

    const dash = Match.value(series).pipe(
      Match.when(1, () => ' stroke-dasharray="13 10"'),
      Match.when(2, () => ' stroke-dasharray="3 10"'),
      Match.orElse(() => ""),
    );

    const markers = runs.map(run => {
      const point = run.at(-1);

      if (!point || (run.length > 1 && point.index !== rows.length - 1)) return "";

      return `<circle cx="${x(point.index)}" cy="${y(point.value)}" r="${series ? 6 : 7}" fill="${colour}" stroke="#0f0f0f" stroke-width="3"/>`;
    }).join("");

    const area = series ? "" : runs.map((run, i) => {
      const first = run[0];
      const end = run.at(-1);

      if (!first || !end || first === end) return "";

      return `<polygon points="${x(first.index)} ${bottom} ${segments[i]?.join(" ")} ${x(end.index)} ${bottom}" fill="${colour}" fill-opacity=".10"/>`;
    }).join("");

    return `${area}<path d="${path}" fill="none" stroke="${colour}" stroke-width="${series ? 4 : 6}" stroke-linecap="round" stroke-linejoin="round"${dash}/>${markers}`;
  }).reverse().join("");

  const dates = chartDates(rows, report.columns[0]?.format ?? "text");

  const axis = dates.map((label, i) => {
    const position = dates.length === 1 ? 0.5 : i / (dates.length - 1);

    const anchor = Match.value(position).pipe(
      Match.when(0, () => "start"),
      Match.when(1, () => "end"),
      Match.orElse(() => "middle"),
    );

    return `<text x="${left + position * (CHART.right - left)}" y="${bottom + 48}" text-anchor="${anchor}">${esc(label.length > 16 && dates.length > 1 ? label.slice(0, 15) + "…" : label)}</text>`;
  }).join("");

  const legend = indexes.map((column, series) => {
    const label = report.columns[column]?.label ?? "";
    const current = formatCell(last.cells[column], format);

    return `<span><i style="border-color:${SERIES_COLOURS[series]}"></i>${esc(label)} <b>${esc(current)}</b></span>`;
  }).join("");

  return `<div class="legend">${legend}</div><svg xmlns="http://www.w3.org/2000/svg" width="${CHART.width}" height="${bottom + 56}" fill="#8f8d88" font-size="26">${grid}${lines}${axis}</svg>`;
}

function body(report: DataReport) {
  return Match.value(report.kind).pipe(
    Match.when("Leaderboard", () => bars(report, true)),
    Match.whenOr("ProgressBar", "Breakdown", () => bars(report, false)),
    Match.when("StatGrid", () => report.source === "raid_log_summary" ? table(report) : ""),
    Match.orElse(() => table(report)),
  );
}

function rowLimit(report: DataReport) {
  return report.stats.length > 3 ? 4 : MAX_ROWS;
}

function note(report: DataReport) {
  if (report.kind === "StatGrid" && report.source !== "raid_log_summary") {
    if (report.stats.length && report.source !== "custom") return report.rows.length > 1 ? "Browse rows for the full report" : "";

    return report.rows.length > 6 ? `+${report.rows.length - 6} more figures` : "";
  }

  if (report.kind === "TrendChart") return report.rows.length > MAX_POINTS ? `Showing the latest ${MAX_POINTS} of ${report.rows.length} points` : "";
  const extra = report.rows.length - rowLimit(report);
  const bars = barScale(report) !== null;
  const columns = report.columns.length - (bars ? 2 : MAX_COLUMNS);

  return [extra > 0 && `+${extra} more row${extra === 1 ? "" : "s"}`,
    columns > 0 && `+${columns} more column${columns === 1 ? "" : "s"}`].filter(Boolean).join(", ");
}

function html(report: DataReport) {
  const grid = report.kind === "StatGrid";

  const stats = grid && report.stats.length === 0
    ? report.rows.slice(0, 6).map(row => ({ label: formatCell(row.cells[0], "text"), value: formatCell(row.cells[1], report.columns[1]?.format ?? "text") }))
    : report.stats.slice(0, 6);

  const wide = grid && report.source === "custom" && stats.some(item => item.value.length > 9 || item.label.length > 15);
  const strip = stats.length === 0 ? "" : `<div class="stats${grid ? " big" : ""}${wide ? " wide" : ""}" style="grid-template-columns:repeat(${Math.min(stats.length, wide ? 2 : 3)},1fr)">${stats.map(item => stat(item.label, item.value)).join("")}</div>`;
  const text = note(report);
  const subtitle = report.subtitle.trim();

  const price = report.source === "ah_price";
  const title = price ? report.title.replace(/ price, last \d+d$/u, "") : report.title;
  const change = price ? report.stats.find(item => item.label === "Trend")?.value : undefined;
  const market = price && subtitle.startsWith("US Horde · ");
  const source = market ? "US Horde AH" : reportSourceLabel[report.source];
  const details = market ? subtitle.slice("US Horde · ".length) : subtitle;
  const footer = [source, ...details.split(" · "), text].map(part => part ? `<span>${esc(part)}</span>` : "").join("");

  const content = report.kind === "TrendChart"
    ? `<main id="report" class="chart"><header><h1 class="clamp">${esc(title)}</h1>${change ? `<strong>${esc(change)}</strong>` : ""}</header>${trend(report)}<footer>${footer}</footer></main>`
    : `<main id="report"><div class="eyebrow"><i class="rule"></i>${esc(reportSourceLabel[report.source])}</div><h1 class="clamp">${esc(report.title)}</h1>${subtitle ? `<div class="sub clamp">${esc(subtitle.replaceAll(" · ", "    "))}</div>` : ""}${strip}${body(report)}${text ? `<div class="note">${esc(text)}</div>` : ""}</main>`;

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>${STYLE}</style></head><body>${content}</body></html>`;
}

async function isPng(image: Blob) {
  const head = new Uint8Array(await image.slice(0, PNG_SIGNATURE.length).arrayBuffer());

  return head.length === PNG_SIGNATURE.length && PNG_SIGNATURE.every((byte, index) => head[index] === byte);
}

export async function reportImage(browser: ReportBrowser, report: DataReport, deadlineMs = REPORT_IMAGE_DEADLINE_MS): Promise<Blob | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;

  const draw = async (): Promise<Blob | null> => {
    const response = await browser.quickAction("screenshot", {
      html: html(report),
      selector: "#report",
      viewport: { width: WIDTH, height: MAX_HEIGHT, deviceScaleFactor: 2 },
      gotoOptions: { timeout: GOTO_TIMEOUT_MS, waitUntil: "domcontentloaded" },
      actionTimeout: ACTION_TIMEOUT_MS,
      setJavaScriptEnabled: false,
      rejectRequestPattern: ["^https?://"],
      cacheTTL: 0,
      screenshotOptions: { type: "png", encoding: "binary" },
    });

    const length = Number(response.headers.get("content-length") ?? 0);

    if (expired || !response.ok || length > IMAGE_LIMIT_BYTES || !response.headers.get("content-type")?.startsWith("image/png")) {
      await response.body?.cancel().catch(() => undefined);

      return null;
    }

    const image = await response.blob();

    return expired || image.size === 0 || image.size > IMAGE_LIMIT_BYTES || !await isPng(image) ? null : image.slice(0, image.size, "image/png");
  };

  try {
    return await Promise.race([
      draw(),
      new Promise<null>(resolve => { timer = setTimeout(() => { expired = true; resolve(null); }, deadlineMs); }),
    ]);
  } catch { return null; } finally { clearTimeout(timer); }
}
