import { requestReport } from "../client/events.ts";
import { ascending, barDescription, decodeReportBootstrap, decodeReportResponse, visibleRows } from "../lib/data-report.ts";
import { chartDates, lineRuns, chartScale, chartSeries, chartTick, isNumber, reportSourceLabel, barPercent, formatCell, type DataReport, type ReportCanvas } from "@tiger/ui/data-report-format";

type Row = DataReport["rows"][number];

const main = document.querySelector<HTMLElement>("#report-main");

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);

  if (text !== undefined) node.textContent = text;

  if (className) node.className = className;

  return node;
}

function showError(heading: string, message: string, options: { readonly retry?: boolean; readonly back?: boolean } = {}) {
  if (!main) return;
  const { retry = false, back = true } = options;
  const section = element("section", undefined, "error");
  section.setAttribute("role", "status");
  section.append(element("h1", heading), element("p", message));
  const actions = element("div", undefined, "error-actions");

  if (retry) {
    const button = element("button", "Try again", "retry primary");
    button.type = "button";
    button.addEventListener("click", () => { void load({ useBootstrap: true }); });
    actions.append(button);
  }

  if (back) {
    const link = element("a", "Back to events", retry ? "secondary" : "primary");
    link.href = "/events";
    actions.append(link);
  }

  if (actions.children.length > 0) section.append(actions);
  main.replaceChildren(section);
}

async function load(options: { readonly useBootstrap?: boolean } = {}) {
  if (!main) return;

  const marker = options.useBootstrap
    ? document.querySelector<HTMLScriptElement>('script[type="application/json"][data-report-bootstrap]')
    : null;

  const bootstrapText = marker?.textContent ?? "";

  marker?.remove();

  const id = new URLSearchParams(location.search).get("id");

  if (!id || !/^\d{16,20}$/.test(id)) return showError("Report unavailable", "This report link is invalid.");

  if (options.useBootstrap) {
    const bootstrapped = decodeReportBootstrap(bootstrapText, id);

    if (bootstrapped !== null) {
      if (bootstrapped.kind === "report") {
        render(bootstrapped.report);

        return;
      }

      if (bootstrapped.kind === "not_found") {
        return showError(
          "This report is private",
          "Only the person who asked can open it. Ask the bot in Discord for your own copy.",
        );
      }

      if (bootstrapped.kind === "unavailable") {
        return showError("Report didn't load", "The guild server did not answer. Try again.", { retry: true });
      }

      return showError("Report didn't load", "The report data could not be read. Try again.", { retry: true });
    }
  }

  main.replaceChildren(element("p", "Loading report…"));

  try {
    const response = await requestReport(id);

    if (response.status === 401) {
      const next = `/events/report?id=${id}`;
      location.assign(`/events/auth/login?next=${encodeURIComponent(next)}`);

      return;
    }

    if (response.status === 403 || response.status === 404) {
      return showError(
        "This report is private",
        "Only the person who asked can open it. Ask the bot in Discord for your own copy.",
      );
    }

    if (!response.ok) {
      return showError("Report didn't load", "The guild server did not answer. Try again.", { retry: true });
    }

    const parsed = decodeReportResponse(await response.json());

    if (parsed === null) {
      return showError("Report didn't load", "The report data could not be read. Try again.", { retry: true });
    }

    render(parsed);
  } catch {
    showError("Report didn't load", "Could not reach the guild server. Check your connection and try again.", { retry: true });
  }
}

function render(value: ReportCanvas | (DataReport & { answer?: string | undefined })) {
  if (!main) return;
  main.dataset.kind = value.kind;
  document.title = `${value.title} | Tiger Team`;
  const header = element("header");
  header.append(element("h1", value.title));

  if (value.answer) header.append(element("p", value.answer, "takeaway"));
  main.replaceChildren(header);

  if (value.kind !== "Canvas") {
    renderReport(main, value, header);

    return;
  }

  const customOnly = value.sections.every(section => section.type !== "Report" || section.report.source === "custom");

  if (customOnly) header.prepend(element("div", reportSourceLabel.custom, "source"));

  value.sections.forEach((section, index) => {
    const container = element("section", undefined, "canvas-section");
    container.append(element("span", String(index + 1).padStart(2, "0"), "section-number"));

    if (section.type === "Report") {
      const heading = element("header");
      heading.append(element("h2", section.report.title));
      container.append(heading);
      renderReport(container, section.report, heading, !customOnly);
    } else {
      renderBlock(container, section);
    }

    main.append(container);
  });
}

function renderReport(container: HTMLElement, report: DataReport, header: HTMLElement, showSource = true) {
  container.dataset.kind = report.kind;

  if (showSource) header.prepend(element("div", reportSourceLabel[report.source], "source"));

  if (report.subtitle) header.append(element("p", report.subtitle.replaceAll(" \u00b7 ", "    "), "subtitle"));
  const series = report.kind === "TrendChart" ? chartSeries(report) : null;
  const trend = series && Number.isFinite(series.low);
  const figures = trend && report.source === "ah_price" ? report.stats.slice(2) : report.stats;
  const stats = element("div", undefined, "stats");

  for (const stat of figures) {
    const item = element("div", undefined, "stat");
    item.append(element("strong", stat.value), element("span", stat.label));
    stats.append(item);
  }

  if (!trend && figures.length) header.append(stats);

  if (trend) renderChart(container, report, stats, series);
  else if (report.kind === "StatGrid" && report.stats.length) showData(container, report, "View all figures");
  else renderRows(container, report);
}

type ReportBlock = Exclude<ReportCanvas["sections"][number], { type: "Report" }>;

type TitledBlock = Exclude<ReportBlock, { type: "Details" }>;

type TitledBlockType = TitledBlock["type"];

type BlockPropsByType = {
  readonly [Type in TitledBlockType]: Extract<TitledBlock, { type: Type }>["props"];
};

type BlockRenderers = {
  readonly [Type in TitledBlockType]: (container: HTMLElement, props: BlockPropsByType[Type]) => void;
};

function renderProse(container: HTMLElement, text: string) {
  container.append(element("p", text, "canvas-prose"));
}

function renderDefinitionList(container: HTMLElement, rows: readonly { readonly label: string; readonly value: string }[]) {
  const list = element("dl", undefined, "canvas-list");

  for (const row of rows) {
    const item = element("div");
    item.append(element("dt", row.label), element("dd", row.value));
    list.append(item);
  }

  container.append(list);
}

const blockRenderers = {
  Section: (container, props) => renderProse(container, props.text),
  Recommendation: (container, props) => renderProse(container, props.text),
  Metrics: (container, props) => renderDefinitionList(container, props.rows),
  Agenda: (container, props) => renderDefinitionList(container, props.rows),
  Draft: (container, props) => {
    const draft = element("p", props.text, "canvas-prose draft");
    const button = element("button", "Copy draft", "copy-draft");
    const status = element("span", "", "copy-status");
    status.setAttribute("role", "status");
    button.addEventListener("click", () => {
      if (!navigator.clipboard) {
        status.textContent = "Select the text to copy it.";

        return;
      }

      void navigator.clipboard.writeText(props.text).then(() => { status.textContent = "Copied"; }, () => { status.textContent = "Could not copy. Select the text to copy it."; });
    });
    container.append(draft, button, status);
  },
  Comparison: (container, props) => {
    const list = element("div", undefined, "comparison-list");

    for (const option of props.options) {
      const item = element("section");
      item.append(element("h3", option.label), element("p", `Benefit: ${option.benefit}`), element("p", `Drawback: ${option.drawback}`));
      list.append(item);
    }

    container.append(list);
  },
  Checklist: (container, props) => {
    const list = element("ul", undefined, "checklist");

    for (const text of props.items) {
      const item = element("li");
      const label = element("label");
      const input = element("input");
      input.type = "checkbox";
      label.append(input, document.createTextNode(text));
      item.append(label);
      list.append(item);
    }

    container.append(element("p", "Checks stay on this page only.", "checklist-note"), list);
  },
} satisfies BlockRenderers;

function renderTitledBlock<Type extends TitledBlockType>(
  renderers: BlockRenderers,
  container: HTMLElement,
  type: Type,
  props: BlockPropsByType[Type],
) {
  renderers[type](container, props);
}

function renderBlock(container: HTMLElement, block: ReportBlock) {
  const { props } = block;

  if (block.type === "Details") {
    const details = element("details", undefined, "canvas-details");
    details.append(element("summary", block.props.title), element("p", block.props.text, "canvas-prose"));
    container.append(details);

    return;
  }

  container.append(element("h2", props.title));
  renderTitledBlock(blockRenderers, container, block.type, block.props);
}

function renderRows(container: HTMLElement, report: DataReport) {
  const barMeaning = barDescription(report);

  if (barMeaning) container.append(element("p", barMeaning, "bar-description"));
  const toolbar = element("div", undefined, "toolbar");
  const searchLabel = element("label", undefined, "filter");
  const search = element("input");
  search.type = "search";
  search.placeholder = "Filter rows";
  search.setAttribute("aria-label", "Filter rows");
  searchLabel.append(search);
  const sortLabel = element("label", "Sort rows", "mobile-sort");
  const select = element("select");
  select.append(element("option", "Original order"));
  report.columns.forEach((column, index) => {
    for (const direction of ["first", "reverse"]) {
      const up = ascending(report, index, direction === "first" ? 1 : 2);
      const option = element("option", `${column.label} (${up ? "ascending" : "descending"})`);
      option.value = `${index}:${direction}`;
      select.append(option);
    }
  });
  sortLabel.append(select);
  const count = element("span", "", "count");
  count.setAttribute("role", "status");

  if (report.rows.length > 8) toolbar.append(searchLabel);
  toolbar.append(sortLabel, count);
  toolbar.hidden = report.rows.length < 2;
  const wrap = element("div", undefined, "table-wrap");
  const table = element("table");
  const head = element("thead");
  const headRow = element("tr");
  const body = element("tbody");
  const more = element("button", "Show more", "more");
  let sortColumn = -1;
  let sortDirection = 0;
  const pageSize = () => matchMedia("(max-width: 680px)").matches ? 10 : 25;
  let limit = pageSize();
  report.columns.forEach((column, index) => {
    const th = element("th");
    th.scope = "col";
    th.classList.toggle("numeric", !["date", "text"].includes(column.format));
    const button = element("button", column.label);
    button.addEventListener("click", () => {
      sortDirection = sortColumn === index ? (sortDirection + 1) % 3 : 1;
      sortColumn = sortDirection ? index : -1;
      select.value = sortDirection ? `${index}:${sortDirection === 1 ? "first" : "reverse"}` : "Original order";
      update();
    });
    th.append(button);
    headRow.append(th);
  });
  head.append(headRow);
  table.append(head, body);
  wrap.append(table);
  container.append(toolbar, wrap, more);

  function update() {
    const rows = visibleRows(report, search.value, sortColumn, sortDirection);
    headRow.querySelectorAll("th").forEach((th, index) => {
      if (index === sortColumn) th.setAttribute("aria-sort", ascending(report, index, sortDirection) ? "ascending" : "descending");
      else th.removeAttribute("aria-sort");
    });
    body.replaceChildren();
    rows.slice(0, limit).forEach(({ row, rank }) => body.append(makeRow(row, rank, report, Boolean(barMeaning))));
    count.textContent = `${Math.min(limit, rows.length)} of ${report.rows.length} rows`;

    if (!rows.length) {
      const tr = element("tr");
      const td = element("td", "No rows match your search.");
      td.colSpan = report.columns.length;
      tr.append(td); body.append(tr);
    }

    more.hidden = rows.length <= limit;
  }

  search.addEventListener("input", () => { limit = pageSize(); update(); });
  select.addEventListener("change", () => {
    const [index, direction] = select.value.split(":");
    sortColumn = direction ? Number(index) : -1;

    if (direction === "first") sortDirection = 1;
    else if (direction === "reverse") sortDirection = 2;
    else sortDirection = 0;

    update();
  });
  more.addEventListener("click", () => { limit += pageSize(); update(); });
  update();
}

function makeRow(row: Row, index: number, report: DataReport, showBars: boolean) {
  const tr = element("tr");
  row.cells.forEach((cell, i) => {
    const column = report.columns[i];

    if (!column) return;
    const td = element("td");
    td.dataset.label = column.label;
    td.classList.toggle("numeric", !["date", "text"].includes(column.format));

    if (cell == null) td.setAttribute("aria-label", "No data");

    const share = i === 1 && report.kind === "Breakdown" && column.format !== "percent" && isNumber(cell) && showBars
      ? " (" + formatCell(barPercent(report, cell), "percent") + ")" : "";

    const value = cell == null ? "No data" : formatCell(cell, column.format) + share;
    td.append(document.createTextNode(i === 0 && report.kind === "Leaderboard" && row.cells[1] != null ? `${index + 1}. ${value}` : value));

    if (i === 1 && isNumber(cell) && showBars) {
      const bar = element("span", undefined, "bar");
      const fill = element("span");
      const amount = barPercent(report, cell);
      fill.style.width = `${Math.max(0, Math.min(100, amount))}%`;
      bar.setAttribute("aria-hidden", "true"); bar.append(fill); td.append(bar);
    }

    if (i === 0 && row.detail) {
      const details = element("details", undefined, "detail");
      details.append(element("summary", "Details"), element("p", row.detail));
      td.append(details);
    }

    tr.append(td);
  });

  return tr;
}

function showData(container: HTMLElement, report: DataReport, label: string, open = false) {
  const details = element("details", undefined, "chart-table");
  details.open = open;
  details.append(element("summary", label));
  renderRows(details, report);
  container.append(details);
}

function renderChart(container: HTMLElement, source: DataReport, stats: HTMLElement, series: ReturnType<typeof chartSeries>) {
  const { rows, indexes, positions, format, low, high } = series;
  const report = { ...source, rows };
  const scale = chartScale(low, high, format);

  const frame = element("div", undefined, "plot");
  const readout = element("div", undefined, "readout");
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 1000 240");
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("aria-hidden", "true");

  const x = (i: number) => 10 + (positions[i] ?? 0) * 980;
  const y = (value: number) => 240 - 240 * (value - scale.min) / (scale.max - scale.min);
  const chart = element("div", undefined, "chart-plot");
  const labels = element("div", undefined, "y-axis");
  labels.setAttribute("aria-hidden", "true");

  for (const tick of scale.ticks.toReversed()) {
    const line = document.createElementNS(svg.namespaceURI, "line");
    line.setAttribute("x1", "0"); line.setAttribute("x2", "1000");
    line.setAttribute("y1", String(y(tick))); line.setAttribute("y2", String(y(tick)));
    svg.append(line);
    const label = element("span", chartTick(tick, format, (scale.max - scale.min) / (scale.ticks.length - 1), scale.max));
    label.style.top = y(tick) / 2.4 + "%";
    labels.append(label);
  }

  labels.style.minWidth = `${Math.max(...Array.from(labels.children, label => label.textContent?.length ?? 0)) + 1}ch`;

  for (const i of indexes.toReversed()) {
    const path = document.createElementNS(svg.namespaceURI, "path");
    const runs = lineRuns(rows, i);
    const segments = runs.map(run => run.map(point => `${x(point.index)} ${y(point.value)}`));

    if (i === indexes[0]) {
      runs.forEach((run, n) => {
        const first = run[0];
        const last = run.at(-1);

        if (!first || !last || first === last) return;
        const area = document.createElementNS(svg.namespaceURI, "polygon");
        area.setAttribute("points", `${x(first.index)} 240 ${segments[n]?.join(" ")} ${x(last.index)} 240`);
        svg.append(area);
      });
    }

    path.setAttribute("d", segments.map(points => "M" + points.join("L") + (points.length === 1 ? "h0.1" : "")).join(""));
    path.setAttribute("class", `series series-${indexes.indexOf(i) + 1}`);
    svg.append(path);
  }

  const cursor = element("div", undefined, "cursor");
  const markers = indexes.map(() => element("span"));
  cursor.append(...markers);
  const pointLabel = (i: number) => formatCell(report.rows[i]?.cells[0], report.columns[0]?.format ?? "text");
  const axis = element("div", undefined, "axis");
  const dates = chartDates(rows, report.columns[0]?.format ?? "text");

  for (const label of dates) axis.append(element("span", label));
  frame.append(svg, cursor);
  chart.append(labels, frame, axis);
  readout.setAttribute("aria-live", "polite");
  readout.setAttribute("aria-atomic", "true");
  frame.tabIndex = 0;
  frame.setAttribute("role", "slider");
  frame.setAttribute("aria-label", "Chart reading");
  frame.setAttribute("aria-valuemin", "1");
  frame.setAttribute("aria-valuemax", String(report.rows.length));
  let active = -1;

  function select(index: number) {
    const row = report.rows[index];

    if (!row || active === index) return;
    active = index;
    cursor.style.left = x(index) / 10 + "%";
    readout.replaceChildren(element("span", pointLabel(index)));
    indexes.forEach((i, n) => {
      const value = row.cells[i];
      const marker = markers[n];

      if (!marker) return;
      marker.hidden = !isNumber(value);

      if (isNumber(value)) marker.style.top = y(value) / 2.4 + "%";
      const item = element("div", undefined, `reading reading-${n + 1}`);
      item.append(element("span", report.columns[i]?.label), element("strong", formatCell(value, format)));
      readout.append(item);
    });
    frame.setAttribute("aria-valuenow", String(index + 1));
    frame.setAttribute("aria-valuetext", Array.from(readout.children, item => item.children.length ? Array.from(item.children, part => part.textContent).join(" ") : item.textContent).join(", "));
  }

  function inspect(event: PointerEvent) {
    const rect = frame.getBoundingClientRect();
    const at = ((event.clientX - rect.left) / rect.width - 0.01) / 0.98;
    select(positions.reduce((best, pos, i) => Math.abs(at - pos) < Math.abs(at - (positions[best] ?? 0)) ? i : best, 0));
  }

  frame.addEventListener("pointerdown", event => { frame.setPointerCapture(event.pointerId); inspect(event); });
  frame.addEventListener("pointermove", event => { if (event.pointerType === "mouse" || frame.hasPointerCapture(event.pointerId)) inspect(event); });
  frame.addEventListener("pointerleave", event => { if (event.pointerType === "mouse" && !frame.matches(":focus-visible")) select(rows.length - 1); });
  frame.addEventListener("keydown", event => {
    if (event.key === "Home") select(0);
    else if (event.key === "End") select(report.rows.length - 1);
    else if (["ArrowLeft", "ArrowDown"].includes(event.key)) select(active - 1);
    else if (["ArrowRight", "ArrowUp"].includes(event.key)) select(active + 1);
    else return;
    event.preventDefault();
  });
  select(report.rows.length - 1);
  container.append(readout, chart);

  if (stats.childElementCount) container.append(stats);
  showData(container, report, "View chart data", !container.classList.contains("canvas-section"));
}

void load({ useBootstrap: true });
