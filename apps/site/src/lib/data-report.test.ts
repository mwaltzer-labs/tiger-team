import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { chartDates, lineRuns, barPercent, chartSeries, chartScale, chartTick, formatCell, type DataReport } from "@tiger/ui/data-report-format";
import { dataReportFields, reportCanvas, rowsMatchColumns } from "@tiger/ui/data-report";
import { strictFields } from "@tiger/core/schema";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { barDescription, decodeReportBootstrap, decodeReportResponse, visibleRows } from "./data-report.ts";

const trimmedAnswerSchema = Schema.String.pipe(
  Schema.decodeTo(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1500)), SchemaTransformation.trim()),
);

const storedReportSchema = Schema.Struct({ ...dataReportFields, answer: Schema.optional(trimmedAnswerSchema) }).check(rowsMatchColumns);

const decodeCanvasSchema = Schema.decodeUnknownOption(reportCanvas, strictFields);

const decodeStoredSchema = Schema.decodeUnknownOption(storedReportSchema);

const report: DataReport = {
  source: "ah_price", kind: "TrendChart", title: "Prices", subtitle: "", stats: [],
  columns: [{ label: "Time", format: "date" }, { label: "Lowest", format: "copper" }, { label: "Stock", format: "number" }],
  rows: [{ cells: ["2026-12-10T15:00:00Z", 30000, 1] }, { cells: ["2026-12-10T16:00:00Z", null, 0] },
    { cells: ["2026-12-10T19:00:00Z", 10000, 8], detail: "Limited supply" }],
};

test("bar explanations require values that fit the scale", () => {
  const base = { ...report, columns: [{ label: "Name", format: "text" as const }, { label: "Value", format: "percent" as const }],
    rows: [{ cells: ["One", 50] }, { cells: ["Two", null] }] };

  assert.match(barDescription({ ...base, kind: "Leaderboard" }), /highest/u);
  assert.match(barDescription({ ...base, kind: "Breakdown" }), /0% to 100%/u);
  assert.match(barDescription({ ...base, kind: "ProgressBar" }), /0% to 100%/u);
  assert.equal(barDescription({ ...base, kind: "ProgressBar", rows: [{ cells: ["One", 101] }] }), "");
  assert.equal(barDescription({ ...base, kind: "Breakdown", rows: [{ cells: ["One", -1] }] }), "");
  assert.equal(barDescription({ ...base, kind: "ProgressBar", columns: [{ label: "Name", format: "text" }, { label: "Value", format: "number" }] }), "");
});

test("filtered rows keep original ranks and sort by raw price with missing values last", () => {
  const ranks = (query: string, dir: number) => visibleRows(report, query, 1, dir).map(item => item.rank);
  assert.deepEqual(ranks("", 1), [0, 2, 1]);
  assert.deepEqual(ranks("", 2), [2, 0, 1]);
  assert.deepEqual(ranks("", 0), [0, 1, 2]);
  assert.deepEqual(ranks("1g", 0), [2]);
  assert.deepEqual(ranks("SUPPLY", 0), [2]);
  assert.deepEqual(ranks("nothing", 0), []);
});

test("prices use actual sample times and exclude stock from the price axis", () => {
  assert.deepEqual(chartSeries(report), { rows: report.rows, indexes: [1], positions: [0, 0.25, 1], low: 10000, high: 30000, format: "copper" });
  assert.match(formatCell(report.rows[0]?.cells[0], "date"), /9:00 AM CST/u);
  assert.equal(barPercent({ ...report, kind: "Breakdown" }, 10000), 25);
});

test("charts sort whole rows by date and use the table for invalid dates", () => {
  const series = chartSeries({ ...report, rows: report.rows.toReversed() });
  assert.deepEqual(series.rows, report.rows);
  assert.deepEqual(series.positions, [0, 0.25, 1]);
  assert.deepEqual(chartSeries({ ...report, rows: [{ cells: ["invalid", 100, 1] }] }).positions, []);
});

test("a chat trend keeps category order even when a label looks like a date", () => {
  const result = chartSeries({ ...report, source: "custom", columns: [{ label: "Stage", format: "text" }, { label: "Total", format: "number" }],
    rows: [{ cells: ["Round 2", 5] }, { cells: ["Round 1", 10] }, { cells: ["Final", 18] }] });

  assert.deepEqual(result.positions, [0, 0.5, 1]);
  assert.equal(result.rows[0]?.cells[0], "Round 2");
});

test("chart scale uses round ticks and includes the full range", () => {
  assert.deepEqual(chartScale(10000, 30000), { min: 10000, max: 30000, ticks: [10000, 20000, 30000] });
  assert.deepEqual(chartScale(-3, 7), { min: -5, max: 10, ticks: [-5, 0, 5, 10] });
  assert.deepEqual(chartScale(0, 0), { min: -0.5, max: 0.5, ticks: [-0.5, 0, 0.5] });
});


test("price axes keep a consistent coin unit and distinguish one-copper changes", () => {
  assert.equal(chartTick(0, "copper", 50000), "0g");
  assert.equal(chartTick(25000, "copper", 25000), "2.5g");
  assert.equal(chartTick(20001, "copper", 1), "20,001c");
  assert.deepEqual(chartScale(0, 0, "copper").ticks, [0, 1]);
  assert.equal(chartTick(0.001, "number", 0.001), "0.001");
});


test("a chart separates isolated samples and uses distinct Central time labels", () => {
  assert.deepEqual(lineRuns(report.rows, 1), [[{ index: 0, value: 30000 }], [{ index: 2, value: 10000 }]]);
  assert.deepEqual(chartDates(report.rows, "date"), ["9:00 AM", "11:00 AM", "1:00 PM"]);
  assert.deepEqual(chartSeries({ ...report, rows: report.rows.slice(0, 1) }).positions, [0.5]);
});

test("report responses accept ordered canvas sections and reject invalid reports", () => {
  const canvas = { kind: "Canvas", title: "Plan", answer: "Start here", sections: [
    { type: "Checklist", props: { title: "Before raid", items: ["Bring supplies"] } },
    { type: "Report", report },
    { type: "Draft", props: { title: "Message", text: "Ready to go" } },
    { type: "Report", report: { ...report, title: "More prices" } },
  ] };

  const parsed = decodeReportResponse(canvas);
  assert.notEqual(parsed, null);

  if (parsed !== null && parsed.kind === "Canvas") {
    assert.deepEqual(parsed.sections.map(section => section.type), ["Checklist", "Report", "Draft", "Report"]);
  }

  assert.equal(decodeReportResponse({ ...canvas, sections: [{ type: "Report", report: { ...report, rows: [] } }, canvas.sections[0]] }), null);
  assert.notEqual(decodeReportResponse({ ...report, answer: "A summary" }), null);

  const expected = <Input>(input: Input) => Option.getOrNull(Option.orElse(decodeCanvasSchema(input), () => decodeStoredSchema(input)));

  const parityCases: readonly unknown[] = [
    canvas,
    { ...canvas, title: "  Plan  ", answer: "  Start here  " },
    { ...canvas, extra: true },
    { ...canvas, title: "Line 1\nLine 2" },
    { ...canvas, answer: "ping @everyone" },
    { ...canvas, sections: [canvas.sections[0], canvas.sections[1], canvas.sections[0]] },
    { ...canvas, sections: [canvas.sections[0], { type: "Section", props: { title: "Only prose", text: "No report" } }] },
    { ...canvas, sections: [canvas.sections[1], { type: "Section", props: { title: "Hi", text: "Body", extra: 1 } }] },
    { ...report, title: "  Prices  ", answer: "  Summary  ", extraField: "ignored" },
    { ...report, answer: "   " },
    { ...report, rows: [{ cells: ["only-one"] }] },
    { ...report, columns: [{ label: "A", format: "text" }, { label: "B", format: "bad" }] },
    null,
  ];

  for (const sample of parityCases) {
    assert.deepEqual(decodeReportResponse(sample), expected(sample), JSON.stringify(sample));
  }
});

test("price ticks stay in gold for narrow ranges and fractional seconds remain exact", () => {
  assert.equal(chartTick(85000, "copper", 5000, 95000), "8.5g");
  assert.equal(chartTick(125, "copper", 1, 125), "125c");
  assert.equal(chartTick(12.5, "seconds", 2.5), "12.5 s");
  assert.equal(chartTick(10, "seconds", 2.5), "10 s");
});

class FakeElement {
  readonly tagName: string;
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, Array<() => void>>();
  children: FakeElement[] = [];
  textContent = "";
  className = "";
  hidden = false;
  type = "";
  placeholder = "";
  value = "";
  scope = "";
  colSpan = 1;
  open = false;

  readonly classList = {
    contains: (name: string) => this.className.split(/\s+/u).includes(name),
    toggle: (name: string, force?: boolean) => {
      const classes = new Set(this.className.split(/\s+/u).filter(Boolean));
      const next = force ?? !classes.has(name);

      if (next) classes.add(name);
      else classes.delete(name);

      this.className = [...classes].join(" ");

      return next;
    },
  };

  constructor(tagName: string, textContent = "") {
    this.tagName = tagName;
    this.textContent = textContent;
  }

  append(...nodes: FakeElement[]) {
    this.children.push(...nodes);
  }

  prepend(...nodes: FakeElement[]) {
    this.children.unshift(...nodes);
  }

  replaceChildren(...nodes: FakeElement[]) {
    this.children = [...nodes];
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }

  removeAttribute(name: string) {
    this.attributes.delete(name);
  }

  removed = false;

  remove() {
    this.removed = true;
  }

  addEventListener(name: string, handler: () => void) {
    const list = this.listeners.get(name) ?? [];
    list.push(handler);
    this.listeners.set(name, list);
  }

  click() {
    for (const handler of this.listeners.get("click") ?? []) handler();
  }

  querySelectorAll(selector: string): FakeElement[] {
    const matches: FakeElement[] = [];
    const byClass = selector.startsWith(".");
    const expected = byClass ? selector.slice(1) : selector.toLowerCase();

    for (const child of this.children) {
      if (byClass ? child.classList.contains(expected) : child.tagName === expected) {
        matches.push(child);
      }

      matches.push(...child.querySelectorAll(selector));
    }

    return matches;
  }
}

test("data-report script renders all canvas sections and handles Copy draft", async t => {
  const main = new FakeElement("main");

  const fakeDocument = {
    title: "",
    querySelector(selector: string) {
      return selector === "#report-main" ? main : null;
    },
    createElement(tag: string) {
      return new FakeElement(tag);
    },
    createTextNode(text: string) {
      return new FakeElement("#text", text);
    },
  };

  const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");

  const setNavigator = (clipboard: { writeText: (text: string) => Promise<void> } | undefined) => {
    Object.defineProperty(globalThis, "navigator", { value: { clipboard }, configurable: true });
  };

  Object.defineProperty(globalThis, "document", { value: fakeDocument, configurable: true });
  Object.defineProperty(globalThis, "location", { value: { search: "?id=1234567890123456", assign() {} }, configurable: true });
  Object.defineProperty(globalThis, "matchMedia", { value: () => ({ matches: false }), configurable: true });
  setNavigator(undefined);

  t.after(() => {
    Reflect.deleteProperty(globalThis, "document");
    Reflect.deleteProperty(globalThis, "location");
    Reflect.deleteProperty(globalThis, "matchMedia");

    if (previousNavigator) Object.defineProperty(globalThis, "navigator", previousNavigator);
    else Reflect.deleteProperty(globalThis, "navigator");
  });

  const tableReport: DataReport = {
    source: "custom", kind: "DataTable", title: "Summary table", subtitle: "", stats: [],
    columns: [{ label: "Item", format: "text" }, { label: "Count", format: "number" }],
    rows: [{ cells: ["Flask", 4] }],
  };

  let sequence = 0;

  async function loadCanvas(payload: { kind: "Canvas"; title: string; answer: string; sections: readonly object[] }) {
    t.mock.method(globalThis, "fetch", async () => Response.json(payload));
    sequence += 1;
    await import(`../scripts/data-report.ts?test=${sequence}`);
    await new Promise(resolve => setImmediate(resolve));
  }

  await loadCanvas({
    kind: "Canvas",
    title: "Weekly notes",
    answer: "Review before reset",
    sections: [
      { type: "Report", report: tableReport },
      { type: "Section", props: { title: "Overview", text: "Supplies are ready." } },
      { type: "Recommendation", props: { title: "Next move", text: "Keep current stock." } },
      { type: "Metrics", props: { title: "Totals", rows: [{ label: "Open", value: "3" }, { label: "Closed", value: "9" }] } },
      { type: "Agenda", props: { title: "Order", rows: [{ label: "First", value: "Check counts" }] } },
      { type: "Draft", props: { title: "Post draft", text: "Bring four flasks." } },
    ],
  });

  assert.equal(fakeDocument.title, "Weekly notes | Tiger Team");
  assert.equal(main.dataset.kind, "Canvas");

  const firstSections = main.querySelectorAll(".canvas-section");
  assert.equal(firstSections.length, 6);
  assert.equal(firstSections[1]?.querySelectorAll("h2")[0]?.textContent, "Overview");
  assert.equal(firstSections[1]?.querySelectorAll(".canvas-prose")[0]?.textContent, "Supplies are ready.");
  assert.equal(firstSections[2]?.querySelectorAll("h2")[0]?.textContent, "Next move");
  assert.equal(firstSections[2]?.querySelectorAll(".canvas-prose")[0]?.textContent, "Keep current stock.");
  assert.deepEqual(firstSections[3]?.querySelectorAll("dt").map(node => node.textContent), ["Open", "Closed"]);
  assert.deepEqual(firstSections[3]?.querySelectorAll("dd").map(node => node.textContent), ["3", "9"]);
  assert.deepEqual(firstSections[4]?.querySelectorAll("dt").map(node => node.textContent), ["First"]);
  assert.deepEqual(firstSections[4]?.querySelectorAll("dd").map(node => node.textContent), ["Check counts"]);

  const draftSection = firstSections[5];
  assert.ok(draftSection);
  assert.equal(draftSection.querySelectorAll(".draft")[0]?.textContent, "Bring four flasks.");

  const copyButton = draftSection.querySelectorAll(".copy-draft")[0];
  const copyStatus = draftSection.querySelectorAll(".copy-status")[0];
  assert.ok(copyButton);
  assert.ok(copyStatus);
  assert.equal(copyButton.textContent, "Copy draft");
  assert.equal(copyStatus.attributes.get("role"), "status");

  copyButton.click();
  assert.equal(copyStatus.textContent, "Select the text to copy it.");

  const copied: string[] = [];
  setNavigator({ writeText: async text => { copied.push(text); } });
  copyButton.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(copied, ["Bring four flasks."]);
  assert.equal(copyStatus.textContent, "Copied");

  setNavigator({ writeText: () => Promise.reject(new TypeError("denied")) });
  copyButton.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(copyStatus.textContent, "Could not copy. Select the text to copy it.");

  await loadCanvas({
    kind: "Canvas",
    title: "Options",
    answer: "Pick one plan",
    sections: [
      { type: "Report", report: tableReport },
      {
        type: "Comparison",
        props: {
          title: "Choices",
          options: [
            { label: "Plan A", benefit: "Faster start", drawback: "Less buffer" },
            { label: "Plan B", benefit: "More buffer", drawback: "Later start" },
          ],
        },
      },
      { type: "Checklist", props: { title: "Before pull", items: ["Check repairs", "Pack food"] } },
      { type: "Details", props: { title: "Extra note", text: "Local note only." } },
    ],
  });

  const secondSections = main.querySelectorAll(".canvas-section");
  assert.equal(secondSections.length, 4);
  assert.deepEqual(secondSections[1]?.querySelectorAll("h3").map(node => node.textContent), ["Plan A", "Plan B"]);
  assert.deepEqual(
    secondSections[1]?.querySelectorAll("p").map(node => node.textContent),
    ["Benefit: Faster start", "Drawback: Less buffer", "Benefit: More buffer", "Drawback: Later start"],
  );

  const checklistSection = secondSections[2];
  assert.ok(checklistSection);
  assert.equal(checklistSection.querySelectorAll(".checklist-note")[0]?.textContent, "Checks stay on this page only.");
  assert.deepEqual(checklistSection.querySelectorAll("input").map(node => node.type), ["checkbox", "checkbox"]);
  assert.deepEqual(checklistSection.querySelectorAll("#text").map(node => node.textContent), ["Check repairs", "Pack food"]);

  const detailsSection = secondSections[3];
  assert.ok(detailsSection);
  assert.equal(detailsSection.querySelectorAll("summary")[0]?.textContent, "Extra note");
  assert.equal(detailsSection.querySelectorAll(".canvas-prose")[0]?.textContent, "Local note only.");

  t.mock.method(globalThis, "fetch", async () => new Response("Not found", { status: 404 }));
  sequence += 1;
  await import(`../scripts/data-report.ts?test=${sequence}`);
  await new Promise(resolve => setImmediate(resolve));
  const privateCard = main.querySelectorAll(".error")[0];
  assert.ok(privateCard);
  assert.equal(privateCard.querySelectorAll("h1")[0]?.textContent, "This report is private");
  const backLink = privateCard.querySelectorAll("a")[0];
  assert.ok(backLink);
  assert.equal(backLink.textContent, "Back to events");
});

test("decodeReportBootstrap handles empty, matching, mismatched, error, and invalid payloads", () => {
  const id = "1234567890123456";
  assert.equal(decodeReportBootstrap("", id), null);
  assert.equal(decodeReportBootstrap(" \n ", id), null);
  assert.equal(decodeReportBootstrap(JSON.stringify({ status: 200, id: "9999999999999999", data: report }), id), null);
  assert.deepEqual(decodeReportBootstrap(JSON.stringify({ status: 200, id, data: report }), id), { kind: "report", report });
  assert.deepEqual(decodeReportBootstrap(JSON.stringify({ status: 404, id }), id), { kind: "not_found" });
  assert.deepEqual(decodeReportBootstrap(JSON.stringify({ status: 503, id }), id), { kind: "unavailable" });
  assert.deepEqual(decodeReportBootstrap("{", id), { kind: "invalid" });
  assert.deepEqual(decodeReportBootstrap(JSON.stringify({ status: 200, id, data: {} }), id), { kind: "invalid" });
  assert.deepEqual(decodeReportBootstrap(JSON.stringify({ status: 418, id }), id), { kind: "invalid" });
});

test("data-report script uses embedded bootstrap without fetching and falls back on empty marker or retry", async t => {
  const pageMarkup = await readFile(new URL("../pages/report.astro", import.meta.url), "utf8");
  assert.ok(pageMarkup.includes('<script is:inline type="application/json" data-report-bootstrap></script>'));

  const id = "1234567890123456";
  const main = new FakeElement("main");
  let marker: FakeElement | null = null;

  const fakeDocument = {
    title: "",
    querySelector(selector: string) {
      if (selector === "#report-main") return main;

      if (selector === 'script[type="application/json"][data-report-bootstrap]') return marker && !marker.removed ? marker : null;

      return null;
    },
    createElement(tag: string) {
      return new FakeElement(tag);
    },
    createTextNode(text: string) {
      return new FakeElement("#text", text);
    },
  };

  Object.defineProperty(globalThis, "document", { value: fakeDocument, configurable: true });
  Object.defineProperty(globalThis, "location", { value: { search: `?id=${id}`, assign() {} }, configurable: true });
  Object.defineProperty(globalThis, "matchMedia", { value: () => ({ matches: false }), configurable: true });

  t.after(() => {
    Reflect.deleteProperty(globalThis, "document");
    Reflect.deleteProperty(globalThis, "location");
    Reflect.deleteProperty(globalThis, "matchMedia");
  });

  const tableReport: DataReport = {
    source: "ah_price",
    kind: "DataTable",
    title: "Bootstrapped prices",
    subtitle: "",
    stats: [],
    columns: [{ label: "Item", format: "text" }, { label: "Price", format: "copper" }],
    rows: [{ cells: ["Lotus", 15000] }],
  };

  let fetchCalls = 0;
  let fetchResponse: () => Response = () => Response.json(tableReport);

  t.mock.method(globalThis, "fetch", async () => {
    fetchCalls += 1;

    return fetchResponse();
  });

  let sequence = 100;

  async function runScript(bootstrapContent: string | null) {
    const created = bootstrapContent === null ? null : new FakeElement("script", bootstrapContent);
    marker = created;
    sequence += 1;
    await import(`../scripts/data-report.ts?bootstrap=${sequence}`);
    await new Promise(resolve => setImmediate(resolve));

    return created;
  }

  const firstMarker = await runScript(JSON.stringify({ status: 200, id, data: tableReport }));
  assert.equal(fetchCalls, 0);
  assert.equal(firstMarker?.removed, true);
  assert.equal(fakeDocument.title, "Bootstrapped prices | Tiger Team");
  assert.equal(main.dataset.kind, "DataTable");

  await runScript(JSON.stringify({ status: 404, id }));
  assert.equal(fetchCalls, 0);
  assert.equal(main.querySelectorAll(".error h1")[0]?.textContent ?? main.querySelectorAll("h1")[0]?.textContent, "This report is private");

  await runScript(JSON.stringify({ status: 503, id }));
  assert.equal(fetchCalls, 0);
  const retryButton = main.querySelectorAll(".retry")[0];
  assert.ok(retryButton);
  retryButton.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fetchCalls, 1);
  assert.equal(fakeDocument.title, "Bootstrapped prices | Tiger Team");

  fetchResponse = () => Response.json({ ...tableReport, title: "Fallback prices" });
  await runScript("");
  assert.equal(fetchCalls, 2);
  assert.equal(fakeDocument.title, "Fallback prices | Tiger Team");
});
