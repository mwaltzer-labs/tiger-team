import assert from "node:assert/strict";
import { test } from "node:test";
import { formatCell, type DataReport } from "@tiger/ui/data-report-format";
import { reportImage, type ReportBrowser } from "../src/report-image.ts";

type Options = Parameters<ReportBrowser["quickAction"]>[1];

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);

const png = () => new Response(PNG, { headers: { "content-type": "image/png" } });

function browser(answer: (options: Options) => Response | Promise<Response> = png) {
  const calls: Options[] = [];

  const binding: ReportBrowser = {
    async quickAction(action, options) {
      assert.equal(action, "screenshot");
      calls.push(options);

      return answer(options);
    },
  };

  return { calls, binding };
}

const text = { label: "Name", format: "text" } as const;

function report(overrides: Partial<DataReport> = {}): DataReport {
  return {
    title: "Synthetic title",
    subtitle: "Synthetic subtitle",
    kind: "DataTable",
    source: "ah_price",
    columns: [text, { label: "Price", format: "copper" }],
    rows: [{ cells: ["Alpha", 123456] }, { cells: ["Beta", 789] }],
    stats: [],
    ...overrides,
  };
}

async function html(overrides: Partial<DataReport> = {}) {
  const { binding, calls } = browser();
  await reportImage(binding, report(overrides));

  return calls[0]?.html ?? "";
}

test("sends one inline page with no URL, no script and no outside request", async () => {
  const { binding, calls } = browser();
  const image = await reportImage(binding, report({ stats: [{ label: "Items", value: "2" }] }));

  assert.equal(calls.length, 1);
  const options = calls[0];
  assert.ok(options);
  assert.ok(!("url" in options));
  assert.equal(options.setJavaScriptEnabled, false);
  assert.deepEqual(options.viewport, { width: 800, height: 1000, deviceScaleFactor: 2 });
  assert.equal(options.selector, "#report");
  assert.equal(options.cacheTTL, 0);
  assert.equal(options.screenshotOptions.type, "png");
  assert.ok(options.gotoOptions.timeout <= 5_000 && options.actionTimeout <= 8_000);

  const refuse = new RegExp(options.rejectRequestPattern[0] ?? "");
  assert.ok(refuse.test("https://cdn.example.invalid/font.woff2"));
  assert.ok(refuse.test("http://example.invalid/"));
  assert.ok(!refuse.test("about:blank"));
  assert.ok(!refuse.test("data:text/html,x"));

  const page = options.html;
  assert.match(page, /Content-Security-Policy" content="default-src 'none'/u);
  assert.doesNotMatch(page, /<script|<link|<img|<iframe|@import|url\(|\ssrc=|\shref=|https?:\/\/(?!www\.w3\.org\/2000\/svg)/iu);
  assert.equal(image?.type, "image/png");
  assert.ok(image);
  assert.deepEqual(new Uint8Array(await image.arrayBuffer()), PNG);
});

test("escapes every report value", async () => {
  const hostile = `<img src=x onerror=alert(1)>&"'`;
  const escaped = "&lt;img src=x onerror=alert(1)&gt;&amp;&quot;&#39;";

  const page = await html({
    title: hostile,
    subtitle: hostile,
    columns: [{ label: hostile, format: "text" }, { label: "<b>", format: "text" }],
    rows: [{ cells: [hostile, "<script>alert(1)</script>"] }],
    stats: [{ label: hostile, value: "</style><script>1</script>" }],
  });

  assert.ok(page.includes(escaped));
  assert.doesNotMatch(page, /<img|<script|<b>|<\/style><script/u);
});

test("draws the source as an eyebrow for the Auction House and Warcraft Logs", async () => {
  assert.match(await html({ source: "craft_cost" }), /class="rule"><\/i>Auction House</u);
  assert.match(await html({ source: "raid_log_pull" }), /class="rule"><\/i>Warcraft Logs</u);
});

test("a table keeps four columns and six rows and notes the rest", async () => {
  const columns = Array.from({ length: 6 }, (_, index) => ({ label: `Col${index}`, format: "text" as const }));
  const rows = Array.from({ length: 11 }, (_, row) => ({ cells: columns.map((_, index) => `r${row}c${index}`) }));
  const page = await html({ kind: "ComparisonTable", columns, rows });

  assert.match(page, /Col3/u);
  assert.doesNotMatch(page, /Col4/u);
  assert.match(page, /r5c3/u);
  assert.doesNotMatch(page, /r6c0/u);
  assert.match(page, /\+5 more rows, \+2 more columns/u);
});

test("a table formats cells with the shared formatter and aligns numbers right", async () => {
  const page = await html();

  assert.ok(page.includes(`<td>Alpha</td><td class="r">${formatCell(123456, "copper")}</td>`));
  assert.match(page, /<th class="r">Price<\/th>/u);
});

test("a leaderboard ranks rows and scales bars to the best value", async () => {
  const page = await html({
    kind: "Leaderboard",
    columns: [text, { label: "Damage", format: "number" }],
    rows: [{ cells: ["A", 200] }, { cells: ["B", 100] }, { cells: ["C", 0] }, { cells: ["D", null] }],
  });

  assert.deepEqual([...page.matchAll(/class="fill" style="width:([\d.]+)%"/gu)].map(match => match[1]), ["100.0", "50.0", "0.0"]);
  assert.match(page, /<b>1<\/b>A/u);
  assert.doesNotMatch(page, /<b>4<\/b>D/u);
  assert.match(page, /class="t">No data</u);
});

test("a progress bar or breakdown shows a table for invalid percentages", async () => {
  for (const kind of ["ProgressBar", "Breakdown"] as const) {
    const page = await html({
      kind,
      columns: [text, { label: "Share", format: "percent" }],
      rows: [{ cells: ["Over", 150] }, { cells: ["Under", -5] }, { cells: ["Half", 50.25] }, { cells: ["Text", "n/a"] }],
    });

    assert.doesNotMatch(page, /class="fill"/u);
    assert.match(page, /<table>.*150%.*-5%/su);
    assert.doesNotMatch(page, /<b>1<\/b>/u);
  }
});

test("a trend chart draws one orange line, breaks it at a null and marks the end", async () => {
  const page = await html({
    kind: "TrendChart",
    columns: [{ label: "When", format: "date" }, { label: "Price", format: "copper" }, { label: "Low", format: "copper" }, { label: "Sold", format: "number" }],
    rows: [
      { cells: ["2026-12-05T12:00:00Z", 10000, 5000, 5] },
      { cells: ["2026-12-03T12:00:00Z", 20000, 6000, 4] },
      { cells: ["2026-12-04T12:00:00Z", null, 7000, 3] },
      { cells: ["2026-12-06T12:00:00Z", 40000, null, 2] },
      { cells: ["2026-12-07T12:00:00Z", 50000, 8000, 1] },
    ],
  });

  const paths = [...page.matchAll(/<path d="([^"]*)" fill="none" stroke="(#[0-9a-f]{6})"/gu)];

  assert.equal(paths.length, 2, "Sold is in another unit, so it is not drawn on this axis");
  assert.equal(paths.at(-1)?.[2], "#de8e44", "the solid price line draws over the comparison");
  assert.equal(paths[0]?.[1]?.match(/M/gu)?.length, 2, "the null opens a gap in the first line");
  assert.equal(paths[1]?.[1]?.match(/M/gu)?.length, 2, "the null in the second line opens a gap");
  assert.ok(page.includes(`<b>${formatCell(50000, "copper")}</b>`), "the key gives the latest value with its unit");
  assert.match(page, /<circle [^>]*r="7" fill="#de8e44"/u);
  assert.match(page, /Dec 3<.*Dec 7</u);
  assert.match(page, /Price <b>5g<.*Low <b>80s</u);
  assert.equal(page.match(/<polygon /gu)?.length, 1, "the fill cannot bridge the gap");
  assert.doesNotMatch(page, /Sold|NaN|Infinity/u);
});

test("a trend chart with one point or no number still draws", async () => {
  const one = await html({ kind: "TrendChart", columns: [{ label: "When", format: "date" }, { label: "Price", format: "number" }], rows: [{ cells: ["2026-12-03T12:00:00Z", 7] }] });
  const none = await html({ kind: "TrendChart", columns: [{ label: "When", format: "date" }, { label: "Price", format: "number" }], rows: [{ cells: ["2026-12-03T12:00:00Z", null] }, { cells: ["2026-12-04T12:00:00Z", null] }] });

  for (const page of [one, none]) assert.doesNotMatch(page, /NaN|Infinity/u);
  assert.match(one, /r="7"/u);
});

test("a stat grid shows its stats in one band with thin rules and no boxes", async () => {
  const stats = Array.from({ length: 6 }, (_, index) => ({ label: `Stat ${index}`, value: `${index}k` }));
  const page = await html({ kind: "StatGrid", stats });

  assert.equal(page.match(/class="stat"/gu)?.length, 6);
  assert.match(page, /repeat\(3,1fr\)/u);
  assert.match(page, /\.stat:nth-child\(3n\+2\),\.stat:nth-child\(3n\)\{border-left:1px solid #262626\}/u);
  assert.doesNotMatch(page, /border-radius|box-shadow/u);
});

test("a stat grid without stats shows its first rows as stats", async () => {
  const page = await html({ kind: "StatGrid", columns: [text, { label: "Value", format: "percent" }], rows: [{ cells: ["Hit", 91.5] }], stats: [] });

  assert.match(page, /class="k">Hit<.*class="v">91.5%</u);
});

test("the page stays inside 800 px and 1000 px", async () => {
  const page = await html();

  assert.match(page, /main\{width:800px;max-height:1000px;overflow:hidden/u);
  assert.match(page, /font:24px\/32px/u);
});

test("returns null when the browser fails, throws or sends something that is not a PNG", async () => {
  const bad: (() => Response | Promise<Response>)[] = [
    () => new Response("nope", { status: 500, headers: { "content-type": "image/png" } }),
    () => new Response(PNG, { headers: { "content-type": "application/json" } }),
    () => new Response(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]), { headers: { "content-type": "image/png" } }),
    () => new Response(new Uint8Array(), { headers: { "content-type": "image/png" } }),
    () => new Response(PNG, { headers: { "content-type": "image/png", "content-length": "99000000" } }),
    () => { throw new Error("browser down"); },
    () => Promise.reject(new Error("browser down")),
  ];

  for (const answer of bad) assert.equal(await reportImage(browser(answer).binding, report()), null);
});

test("returns null at the deadline and ignores a late answer", async () => {
  let release: (response: Response) => void = () => undefined;
  const late = new Promise<Response>(resolve => { release = resolve; });
  const started = Date.now();

  assert.equal(await reportImage(browser(() => late).binding, report(), 20), null);
  assert.ok(Date.now() - started < 1_000);
  release(png());
  await late;
});

test("a report that cannot be drawn gives null and does not throw", async () => {
  const broken = report();
  Object.defineProperty(broken, "title", { get() { throw new Error("bad title"); } });

  assert.equal(await reportImage(browser().binding, broken), null);
});

test("wide comparisons keep the price trend or wipe change in the image", async () => {
  for (const label of ["7d trend", "Wipe change (points)"]) {
    const page = await html({ kind: "ComparisonTable", columns: [text, text, text, text, { label, format: "number" }],
      rows: [{ cells: ["First", null, null, null, -7.5] }] });

    assert.ok(page.includes(label));
    assert.ok(page.includes("-7.5"));
  }
});

test("a raid summary image includes the boss rows below the totals", async () => {
  const page = await html({ source: "raid_log_summary", kind: "StatGrid", stats: [{ label: "Kills", value: "2" }],
    columns: [text, { label: "Pulls", format: "number" }], rows: [{ cells: ["Moroes", 1] }, { cells: ["Maiden", 3] }] });

  assert.match(page, /Kills.*Moroes.*Maiden/u);
});

test("price charts show the observed dates, direct values and a distinct second line without repeating the stats", async () => {
  const page = await html({
    title: "Silverbloom price, last 7d", kind: "TrendChart", subtitle: "US Horde · Updated Dec 15, 6:00 AM CST",
    columns: [{ label: "When", format: "date" }, { label: "Cheapest", format: "copper" }, { label: "Typical", format: "copper" }],
    rows: [{ cells: ["2026-12-10T12:00:00Z", 91000, 98000] }, { cells: ["2026-12-15T12:00:00Z", 23500, 26900] }],
    stats: [{ label: "Trend", value: "-74.2%" }, { label: "High", value: "9g 10s" }],
  });

  assert.doesNotMatch(page, /class="stats|last 7d/u);
  assert.match(page, /Cheapest.*2g 35s.*Typical.*2g 69s/u);
  assert.match(page, /stroke-dasharray/u);
  assert.match(page, /Dec 10.*Dec 15/u);
  assert.match(page, /-74.2%/u);
  assert.match(page, /<footer><span>US Horde AH<\/span><span>Updated Dec 15, 6:00 AM CST<\/span><\/footer>/u);
});

test("bars name the measure and distinguish a share from rank and completion", async () => {
  const rows = [{ cells: ["One", 20] }, { cells: ["Two", 60] }, { cells: ["Unknown", null] }];
  const columns = [text, { label: "Cost", format: "number" as const }];
  const parts = await html({ kind: "Breakdown", rows, columns });
  assert.match(parts, /Cost.*Share of known total.*25%.*75%.*No data/su);
  const rank = await html({ kind: "Leaderboard", rows, columns });
  assert.match(rank, /Cost.*Relative to highest/su);
  assert.doesNotMatch(rank, /<b>3<\/b>Unknown/u);
  const progress = await html({ kind: "ProgressBar", rows, columns: [text, { label: "Cleared", format: "percent" }] });
  assert.match(progress, /Cleared.*Out of 100%.*20\.0%/su);
});

test("a wide custom comparison keeps the change and a stat grid points to omitted figures", async () => {
  const page = await html({ source: "custom", kind: "ComparisonTable",
    columns: [text, text, text, text, { label: "Change", format: "delta" }],
    rows: [{ cells: ["One", "A", "B", "C", 12] }] });

  assert.match(page, /Change.*\+12%/su);
  const grid = await html({ kind: "StatGrid", source: "custom", rows: Array.from({ length: 8 }, (_, i) => ({ cells: [String(i), i] })) });
  assert.match(grid, /2 more figures/u);
});

test("an empty cost breakdown falls back to all three columns without an omission note", async () => {
  const page = await html({ source: "craft_cost", kind: "Breakdown",
    columns: [text, { label: "Cost", format: "copper" }, { label: "Quantity", format: "number" }],
    rows: [{ cells: ["Unlisted", null, 4] }] });

  assert.match(page, /<table>.*Quantity.*Unlisted/su);
  assert.doesNotMatch(page, /more column/u);
});
