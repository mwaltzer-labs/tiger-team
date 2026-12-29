import { ISO_DATETIME_UTC_PATTERN } from "./domain/date-patterns.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { looseStruct } from "@tiger/core/schema";
import { D1Failed } from "./stores/d1.ts";
import type { ReplyStore } from "./stores/reply-store.ts";
import { dataReport, type DataReport, type ReportKind, type ReportSource } from "@tiger/ui/data-report";
import { formatCell } from "@tiger/ui/data-report-format";
import { formatCopper } from "./auction-money.ts";
import { SECTIONS, type Section } from "./capabilities/warcraftlogs-sections.ts";

type Table = Omit<DataReport, "kind" | "source">;

type Column = Table["columns"][number];

type Format = Column["format"];

type Cell = string | number | null;

type Row = Table["rows"][number];

type Stat = Table["stats"][number];

type Entry = readonly [ReportKind, Table];

const MAX_ROWS = 100;

const column = (label: string, format: Format): Column => ({ label, format });

function clip(value: string, max: number): string {
  const text = value.replace(/\p{Cc}/gu, " ").replace(/\s+/gu, " ").trim();

  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

const row = (cells: readonly Cell[], detail?: string): Row => detail === undefined ? { cells: [...cells] } : { cells: [...cells], detail: clip(detail, 400) };

const stat = (label: string, value: string): Stat => ({ label: clip(label, 60), value: clip(value, 120) });

function table(title: string, subtitle: string, columns: readonly Column[], rows: readonly Row[], stats: readonly Stat[] = []): Table {
  return { title: clip(title, 180), subtitle: clip(subtitle, 400), columns: [...columns], rows: rows.slice(0, MAX_ROWS), stats: stats.slice(0, 6) };
}

const percent = (value: number): number => Math.min(100, Math.max(0, value));

const round1 = (value: number): number => Math.round(value * 10) / 10;

const clock = (seconds: number): string => `${Math.floor(Math.round(seconds) / 60)}:${String(Math.round(seconds) % 60).padStart(2, "0")}`;

const signed = (value: number): string => `${value > 0 ? "+" : ""}${value}%`;

const text = Schema.String.pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transform({ decode: value => clip(value, 100), encode: value => value }),
  ),
);

const isoDateTime = Schema.String.check(Schema.isPattern(ISO_DATETIME_UTC_PATTERN));

const decodeSaved = <A>(schema: Schema.Decoder<A, never>) => {
  const decode = Schema.decodeUnknownOption(schema);

  return (saved: string): Option.Option<A> => {
    try {
      return decode(JSON.parse(saved));
    } catch {
      return Option.none();
    }
  };
};

const reader = <A>(schema: Schema.Decoder<A, never>, plan: (data: A) => readonly Entry[]) => {
  const read = decodeSaved(schema);

  return (saved: string): readonly Entry[] => {
    const parsed = read(saved);

    return Option.isSome(parsed) ? plan(parsed.value) : [];
  };
};

const ahPoint = looseStruct({ at: isoDateTime, minPrice: Schema.Finite, medianPrice: Schema.Finite, quantity: Schema.Finite });

const ahPrice = looseStruct({
  status: Schema.Literal("ok"),
  itemId: Schema.Finite,
  name: Schema.NullOr(text),
  minPrice: Schema.Finite,
  medianPrice: Schema.Finite,
  quantity: Schema.Finite,
  listings: Schema.Finite,
  syncedAt: Schema.String,
  history: Schema.NullOr(looseStruct({
    window: Schema.String,
    low: Schema.Finite,
    high: Schema.Finite,
    average: Schema.Finite,
    trendPercent: Schema.NullOr(Schema.Finite),
    series: Schema.optional(Schema.Array(ahPoint).check(Schema.isMaxLength(100))),
  })),
});

const asOf = (syncedAt: string): string => `US Horde · Updated ${formatCell(syncedAt, "date")}`;

function ahPlan(data: typeof ahPrice.Type): readonly Entry[] {
  const name = data.name ?? `Item ${data.itemId}`;
  const { history } = data;
  const points = history?.series ?? [];
  const now = [stat("Cheapest now", formatCopper(data.minPrice)), stat("Typical now", formatCopper(data.medianPrice))];

  const single = table(`${name} price`, asOf(data.syncedAt), [column("Item", "text"), column("Cheapest", "copper"), column("Typical", "copper"), column("For sale", "number"), column("Listings", "number")],
    [row([name, data.minPrice, data.medianPrice, data.quantity, data.listings])],
    [...now, stat("For sale", `${data.quantity} in ${data.listings} listings`),
      ...history ? [stat("Low", formatCopper(history.low)), stat("High", formatCopper(history.high)), stat("Average", formatCopper(history.average))] : []]);

  if (history === null || points.length < 2) return [["StatGrid", single]];

  const trend = history.trendPercent === null ? [] : [stat("Trend", signed(history.trendPercent))];

  const series = table(`${name} price, last ${history.window}`, asOf(data.syncedAt), [column("Time", "date"), column("Cheapest", "copper"), column("Typical", "copper"), column("For sale", "number")],
    points.map(point => row([point.at, point.minPrice, point.medianPrice, point.quantity])),
    [...now, stat("Low", formatCopper(history.low)), stat("High", formatCopper(history.high)), stat("Average", formatCopper(history.average)), ...trend]);

  return [["TrendChart", series], ["DataTable", series], ["StatGrid", { ...single, stats: series.stats }]];
}

const craftReagent = looseStruct({
  item: text,
  total: Schema.Finite,
  unitPrice: Schema.NullOr(Schema.Finite),
  cost: Schema.NullOr(Schema.Finite),
  enoughForSale: Schema.Boolean,
});

const craftCost = looseStruct({
  status: Schema.Literal("ok"),
  recipe: text,
  count: Schema.Finite,
  reagents: Schema.Array(craftReagent).check(Schema.isMaxLength(100)),
  reagentCost: Schema.Finite,
  unpriced: Schema.Array(text),
  complete: Schema.Boolean,
  finished: Schema.NullOr(looseStruct({ name: Schema.NullOr(text), total: Schema.Finite })),
  savesByCrafting: Schema.NullOr(Schema.Finite),
  syncedAt: Schema.String,
});

function craftPlan(data: typeof craftCost.Type): readonly Entry[] {
  const title = `${data.recipe} x${data.count}`;
  const ordered = [...data.reagents].sort((a, b) => (b.cost ?? -1) - (a.cost ?? -1));

  const shortages = ordered.filter(item => item.cost !== null && !item.enoughForSale).map(item => item.item);
  const minimum = !data.complete || shortages.length > 0;
  const warning = shortages.length ? "Not enough for sale. The craft cost is a minimum." : !data.complete ? "Some prices are missing. The craft cost is a minimum." : "";
  const subtitle = [asOf(data.syncedAt), warning].filter(Boolean).join(" · ");

  const detail = (reagent: typeof craftReagent.Type) => reagent.cost === null ? "No listing. It is not counted in the total." : reagent.enoughForSale ? undefined : "Not enough for sale. The real price is higher.";

  const stats = [
    stat(minimum ? "Reagents (floor)" : "Reagents", formatCopper(data.reagentCost)),
    ...data.finished === null ? [] : [stat("Buy finished", formatCopper(data.finished.total))],
    ...minimum || data.savesByCrafting === null ? [] : [stat(data.savesByCrafting >= 0 ? "Materials cheaper by" : "Buying saves", formatCopper(Math.abs(data.savesByCrafting)))],
    stat("Crafts", String(data.count)),
    ...data.unpriced.length === 0 ? [] : [stat("No listing", String(data.unpriced.length))],
  ];

  const reagents = table(`${title} reagents`, subtitle, [column("Reagent", "text"), column("Cost", "copper"), column("Quantity", "number"), column("Each", "copper")],
    ordered.map(reagent => row([reagent.item, reagent.cost, reagent.total, reagent.unitPrice], detail(reagent))), stats);

  const choice: Entry[] = data.finished === null ? [] : [["ComparisonTable", table(`${title}: craft or buy`, subtitle, [column("Option", "text"), column("Cost", "copper")], [
    row([minimum ? "Materials (minimum)" : "Materials", data.reagentCost], shortages.length ? "Not enough " + shortages.join(", ") + " for sale." : warning || undefined),
    row(["Finished item", data.finished.total]),
  ], stats)]];

  return [["Breakdown", reagents], ["Leaderboard", reagents], ["DataTable", reagents], ["StatGrid", reagents], ...choice];
}

const logStatus = Schema.Literals(["ok", "partial"]);

const partialNote = (status: typeof logStatus.Type): string => status === "partial" ? " Some data is missing." : "";

const fightLine = looseStruct({
  fight: Schema.Finite,
  boss: text,
  result: text,
  pullAt: isoDateTime,
  durationSeconds: Schema.Finite,
  wipePercent: Schema.NullOr(Schema.Finite),
});

const bossLine = looseStruct({
  boss: text,
  kills: Schema.Finite,
  wipes: Schema.Finite,
  pulls: Schema.Finite,
  bestWipePercent: Schema.NullOr(Schema.Finite),
  killDurationSeconds: Schema.NullOr(Schema.Finite),
});

const raidSummary = looseStruct({
  status: logStatus,
  report: looseStruct({ title: text, zone: Schema.NullOr(text), startedAt: Schema.String, linkedBy: Schema.optional(Schema.String) }),
  totals: looseStruct({ pulls: Schema.Finite, kills: Schema.Finite, wipes: Schema.Finite }),
  bosses: Schema.Array(bossLine).check(Schema.isMaxLength(100)),
  fights: Schema.Array(fightLine).check(Schema.isMaxLength(100)),
  deaths: looseStruct({ total: Schema.NullOr(Schema.Finite) }),
});

const bossLeft = (fight: typeof fightLine.Type): number | null => fight.result === "kill" ? 0 : fight.wipePercent === null ? null : percent(fight.wipePercent);

function summaryPlan(data: typeof raidSummary.Type): readonly Entry[] {
  const title = clip(data.report.title, 80) || "Raid report";
  const subtitle = `${data.report.zone === null ? "" : `${data.report.zone} · `}${formatCell(data.report.startedAt, "date")}.${data.report.linkedBy === "live" ? " Only pulls tracked live are shown." : ""}${partialNote(data.status)}`;

  const stats = [
    stat("Pulls", String(data.totals.pulls)), stat("Kills", String(data.totals.kills)), stat("Wipes", String(data.totals.wipes)),
    ...data.deaths.total === null ? [] : [stat("Deaths", String(data.deaths.total))],
  ];

  const bosses = table(title, subtitle, [column("Boss", "text"), column("Pulls", "number"), column("Kills", "number"), column("Wipes", "number"), column("Best wipe", "percent"), column("Kill time", "seconds")],
    data.bosses.map(boss => row([boss.boss, boss.pulls, boss.kills, boss.wipes, boss.bestWipePercent === null ? null : percent(boss.bestWipePercent), boss.killDurationSeconds])), stats);

  const fights = table(title, subtitle, [column("Pull", "text"), column("Duration", "seconds"), column("Result", "text"), column("Boss left", "percent"), column("Started", "date")],
    data.fights.map(fight => row([`${fight.boss} #${fight.fight}`, fight.durationSeconds, fight.result, bossLeft(fight), fight.pullAt])), stats);

  const progress = table(`${title}: boss progress`, subtitle, [column("Boss", "text"), column("Progress", "percent"), column("Pulls", "number")],
    data.bosses.flatMap(boss => {
      const best = boss.kills > 0 ? 100 : boss.bestWipePercent === null ? null : round1(100 - percent(boss.bestWipePercent));

      return best === null ? [] : [row([boss.boss, best, boss.pulls], `${boss.kills} kills, ${boss.wipes} wipes`)];
    }), stats);

  const main = data.bosses.reduce<typeof bossLine.Type | null>((best, boss) => best === null || boss.pulls > best.pulls ? boss : best, null);

  const trend = table(`${main?.boss ?? "Boss"}: boss health left by pull`, subtitle, [column("Started", "date"), column("Boss left", "percent"), column("Duration", "seconds"), column("Result", "text")],
    data.fights.filter(fight => fight.boss === main?.boss).map(fight =>
      row([fight.pullAt, bossLeft(fight), fight.durationSeconds, fight.result])), stats);

  return [["StatGrid", bosses], ["Breakdown", bosses], ["DataTable", fights], ["ProgressBar", progress], ["TrendChart", trend.rows.filter(point => point.cells[1] !== null).length < 2 ? { ...trend, rows: [] } : trend]];
}

const fightRow = looseStruct({ name: text, value: Schema.NullOr(Schema.Finite), count: Schema.NullOr(Schema.Finite), label: Schema.NullOr(text) });

const fightSection = looseStruct({
  status: logStatus,
  fight: looseStruct({ id: Schema.Finite, boss: text, result: text, durationSeconds: Schema.Finite }),
  section: Schema.Literals(SECTIONS),
  rows: Schema.Array(fightRow).check(Schema.isMaxLength(100)),
  totalRows: Schema.Finite,
  truncated: Schema.Boolean,
});

interface SectionView { readonly label: string; readonly value: string; readonly format: Format; readonly extra?: { readonly column: Column; readonly of: (row: typeof fightRow.Type) => Cell } }

const SECTION: Readonly<Record<Section, SectionView>> = {
  deaths: { label: "Deaths", value: "Time of death", format: "seconds", extra: { column: column("Killed by", "text"), of: item => item.label } },
  damage_done: { label: "Damage done", value: "Damage", format: "number" },
  healing: { label: "Healing", value: "Healing", format: "number" },
  damage_taken: { label: "Damage taken", value: "Damage taken", format: "number" },
  buffs: { label: "Buffs", value: "Total raid uptime", format: "seconds", extra: { column: column("Uses", "number"), of: item => item.count } },
  consumables: { label: "Consumables", value: "Total raid uptime", format: "seconds", extra: { column: column("Uses", "number"), of: item => item.count } },
  interrupts: { label: "Interrupts", value: "Interrupts", format: "number" },
  dispels: { label: "Dispels", value: "Dispels", format: "number" },
  parses: { label: "Parses", value: "Percent rank", format: "percent", extra: { column: column("Per second", "number"), of: item => item.count } },
};

function fightPlan(data: typeof fightSection.Type): readonly Entry[] {
  const view = SECTION[data.section];

  const { fight } = data;
  const isDeaths = data.section === "deaths";
  const shown = data.rows.length;

  const subtitle = `Fight ${fight.id}, ${fight.result}, ${clock(fight.durationSeconds)}.${data.truncated || data.totalRows > shown ? ` ${shown} of ${data.totalRows} rows.` : ""}${partialNote(data.status)}`;
  const title = `${fight.boss}: ${view.label}`;
  const ordered = [...data.rows].sort((a, b) => isDeaths ? (a.value ?? Infinity) - (b.value ?? Infinity) : (b.value ?? -1) - (a.value ?? -1));
  const columns = [column("Name", "text"), column(view.value, view.format), ...view.extra === undefined ? [] : [view.extra.column]];
  const cells = (item: typeof fightRow.Type): Cell[] => [item.name, item.value, ...view.extra === undefined ? [] : [view.extra.of(item)]];

  const all = table(title, subtitle, columns, ordered.map(item => row(cells(item))));
  const ranked = { ...all, rows: ordered.filter(item => item.value !== null).map(item => row(cells(item))) };

  if (view.format === "seconds") return [["DataTable", all]];

  if (view.format === "percent") return [["ProgressBar", ranked], ["Leaderboard", ranked], ["DataTable", all]];

  return [["Leaderboard", ranked], ["Breakdown", ranked], ["DataTable", all]];
}

const pullCard = looseStruct({
  status: logStatus,
  fight: looseStruct({ id: Schema.Finite, boss: text, result: text, durationSeconds: Schema.Finite, wipePercent: Schema.NullOr(Schema.Finite) }),
  pull: looseStruct({ number: Schema.Finite, of: Schema.Finite }),
  best: looseStruct({ killed: Schema.Boolean, wipePercent: Schema.NullOr(Schema.Finite) }),
  deaths: Schema.NullOr(looseStruct({
    total: Schema.Finite,
    first: Schema.NullOr(looseStruct({ name: text, at: Schema.Finite, by: Schema.NullOr(text) })),
    causes: Schema.Array(looseStruct({ name: text, count: Schema.Finite })).check(Schema.isMaxLength(100)),
  })),
  damageTaken: Schema.NullOr(looseStruct({ top: Schema.Array(looseStruct({ name: text, value: Schema.Finite })).check(Schema.isMaxLength(100)) })),
  interrupts: Schema.NullOr(Schema.Finite),
  dispels: Schema.NullOr(Schema.Finite),
});

function pullPlan(data: typeof pullCard.Type): readonly Entry[] {
  const { fight, deaths } = data;
  const firstDeath = deaths?.first ?? null;
  const topDamage = data.damageTaken?.top[0];
  const topKiller = deaths?.causes[0];
  const title = `${fight.boss}: pull ${data.pull.number} of ${data.pull.of}`;
  const subtitle = `Fight ${fight.id}, ${fight.result}, ${clock(fight.durationSeconds)}.${partialNote(data.status)}`;
  const left = fight.result === "kill" ? 0 : fight.wipePercent === null ? null : percent(fight.wipePercent);

  const stats = [
    stat("Result", fight.result),
    stat("Best try", data.best.killed ? "Kill" : data.best.wipePercent === null ? "Wipe" : `Wipe at ${percent(data.best.wipePercent)}%`),
    ...firstDeath === null ? [] : [stat("First death", `${firstDeath.name} at ${clock(firstDeath.at)}${firstDeath.by === null ? "" : ` to ${firstDeath.by}`}`)],
    ...topDamage === undefined ? [] : [stat("Most damage taken", topDamage.name)],
    ...topKiller === undefined ? [] : [stat("Top killer", topKiller.name)],
  ];

  const card = table(title, subtitle, [column("Pull", "text"), column("Duration", "seconds"), column("Boss left", "percent"), column("Deaths", "number"), column("Interrupts", "number"), column("Dispels", "number")],
    [row([`${fight.boss} #${fight.id}`, fight.durationSeconds, left, deaths?.total ?? null, data.interrupts, data.dispels])], stats);

  const damage = table(`${title}: damage taken`, subtitle, [column("Ability", "text"), column("Damage taken", "number")],
    (data.damageTaken?.top ?? []).map(item => row([item.name, item.value])), stats);

  const killers = table(`${title}: what killed players`, subtitle, [column("Cause", "text"), column("Deaths", "number")],
    (deaths?.causes ?? []).map(item => row([item.name, item.count])), stats);

  return [["StatGrid", card], ["DataTable", card], ["Breakdown", damage], ["Leaderboard", killers]];
}

const compareSide = looseStruct({ kills: Schema.Finite, wipes: Schema.Finite, killDurationSeconds: Schema.NullOr(Schema.Finite), bestWipePercent: Schema.NullOr(Schema.Finite) });

const raidCompare = looseStruct({
  status: logStatus,
  baseline: Schema.Literals(["last_week", "best_kill"]),
  lines: Schema.Array(looseStruct({
    boss: text,
    current: compareSide,
    baseline: Schema.NullOr(compareSide),
    killDeltaSeconds: Schema.NullOr(Schema.Finite),
    wipeDeltaPercent: Schema.NullOr(Schema.Finite),
  })).check(Schema.isMaxLength(100)),
});

function comparePlan(data: typeof raidCompare.Type): readonly Entry[] {
  const against = data.baseline === "last_week" ? "last week" : "the best kill";
  const side = (value: typeof compareSide.Type) => `${value.kills} kills, ${value.wipes} wipes`;

  const lines = data.lines.map(line => {
    const { current, baseline } = line;
    const killed = current.killDurationSeconds;
    const was = baseline?.killDurationSeconds ?? null;
    const bothKills = killed !== null && was !== null && was > 0;
    const change = bothKills ? round1(((killed - was) / was) * 100) : line.wipeDeltaPercent;

    const detail = baseline === null ? `This raid ${side(current)}. No pull of this boss to compare with.`
      : `This raid ${side(current)}. Baseline ${side(baseline)}.${bothKills ? "" : change === null ? "" : ` Best wipe changed by ${change} points of boss health.`}`;

    return { line, bothKills, change, detail };
  });

  const faster = lines.filter(item => item.bothKills && (item.line.killDeltaSeconds ?? 0) < 0).length;
  const slower = lines.filter(item => item.bothKills && (item.line.killDeltaSeconds ?? 0) > 0).length;

  const stats = [stat("Compared with", against), stat("Bosses compared", String(lines.filter(item => item.line.baseline !== null).length)), stat("Faster kills", String(faster)), stat("Slower kills", String(slower))];

  const compared = table("Raid log comparison", `This raid against ${against}.${partialNote(data.status)}`, [column("Boss", "text"), column("This raid", "seconds"), column("Baseline", "seconds"), column("Kill time change", "delta"), column("Wipe change (points)", "number")],
    lines.map(item => row([item.line.boss, item.line.current.killDurationSeconds, item.line.baseline?.killDurationSeconds ?? null, item.bothKills ? item.change : null, item.bothKills ? null : item.change], item.detail)), stats);

  return [["ComparisonTable", compared], ["DataTable", compared], ["StatGrid", compared]];
}

const PLANS: Readonly<Record<ReportSource, (saved: string) => readonly Entry[]>> = {
  ah_price: reader(ahPrice, ahPlan),
  craft_cost: reader(craftCost, craftPlan),
  raid_log_summary: reader(raidSummary, summaryPlan),
  raid_log_fight: reader(fightSection, fightPlan),
  raid_log_pull: reader(pullCard, pullPlan),
  raid_log_compare: reader(raidCompare, comparePlan),
};

const LATEST_TRACES = 50;

const priceSchema = Schema.Union([ahPrice, Schema.Struct({
  status: Schema.Literal("not_listed"), itemId: Schema.Finite, name: Schema.NullOr(text), syncedAt: Schema.String,
})]);

const readPrice = decodeSaved(priceSchema);

function itemComparison(results: readonly { result: string }[], kind: ReportKind): DataReport | null {
  const items = new Map<number, typeof priceSchema.Type>();

  for (const result of results) {
    const price = readPrice(result.result);

    if (Option.isSome(price) && !items.has(price.value.itemId)) items.set(price.value.itemId, price.value);
  }

  if (items.size < 2) return null;

  const prices = [...items.values()].reverse();
  const windows = new Set(prices.flatMap(price => price.status === "ok" && price.history ? [price.history.window] : []));
  const window = windows.size === 1 ? [...windows][0] : undefined;
  const columns = [column("Item", "text"), column("Lowest", "copper"), column("Typical", "copper"), column("For sale", "number")];

  if (window) columns.push(column(window + " trend", "delta"));

  const rows = prices.map(price => {
    const name = price.name || "Item " + price.itemId;
    const cells: Cell[] = price.status === "ok" ? [name, price.minPrice, price.medianPrice, price.quantity] : [name, null, null, 0];

    if (window) cells.push(price.status === "ok" ? price.history?.trendPercent ?? null : null);

    return row(cells, price.status === "ok" ? asOf(price.syncedAt) : "No listings.");
  });

  const times = new Set(prices.map(price => price.syncedAt));
  const subtitle = times.size === 1 ? asOf(prices[0]?.syncedAt ?? "") : "US Horde · See each item for its update time.";

  return { ...table("Auction prices", subtitle, columns, rows), source: "ah_price", kind: kind === "DataTable" ? kind : "ComparisonTable" };
}

const withReplyStore = <A>(
  run: (store: ReplyStore["Service"]) => Effect.Effect<A, D1Failed>,
): Effect.Effect<A, D1Failed, ReplyStore> =>
  Effect.gen(function* () {
    const { ReplyStore: replyStore } = yield* Effect.tryPromise({
      try: () => import("./stores/reply-store.ts"),
      catch: (cause) => new D1Failed({ operation: "report-data.importReplyStore", cause }),
    });

    const store = yield* replyStore;

    return yield* run(store);
  });

export function buildDataReport(requestId: string, source: ReportSource, kind: ReportKind): Effect.Effect<DataReport | null, D1Failed, ReplyStore> {
  return Effect.map(withReplyStore(store => store.listReportTraces(requestId, source, LATEST_TRACES)), results => projectReport(results, source, kind));
}

const decodeDataReport = Schema.decodeUnknownOption(dataReport);

function reportsOf(source: ReportSource, saved: string): readonly DataReport[] {
  return PLANS[source](saved).flatMap(([kind, shown]) => {
    const report = decodeDataReport({ ...shown, kind, source });

    return Option.isSome(report) ? [report.value] : [];
  });
}

function latestReports(results: readonly { result: string }[], source: ReportSource): readonly DataReport[] {
  for (const { result } of results) {
    const reports = reportsOf(source, result);

    if (reports.length > 0) return reports;
  }

  return [];
}

export function projectReport(results: readonly { result: string }[], source: ReportSource, kind?: ReportKind): DataReport | null {
  if (source === "ah_price" && kind !== "TrendChart") {
    const comparison = itemComparison(results, kind ?? "ComparisonTable");

    if (comparison) return Option.getOrNull(decodeDataReport(comparison));
  }

  const reports = latestReports(results, source);

  return reports.find(report => report.kind === kind) ?? reports[0] ?? null;
}

export function suggestedReport(reads: ReadonlyMap<ReportSource, readonly { result: string }[]>) {
  const recipe = reads.get("craft_cost");

  if (recipe && reads.size === 2 && reads.has("ah_price")) return reportHint("craft_cost", recipe);
  const first = reads.entries().next();

  if (reads.size !== 1 || first.done) return null;

  return reportHint(...first.value);
}

function reportHint(source: ReportSource, results: readonly { result: string }[]) {
  const report = projectReport(results, source);

  if (!report || (source === "ah_price" && report.kind === "StatGrid")) return null;

  return { source, kind: report.kind };
}

export function requestReportReads(id: string): Effect.Effect<Map<ReportSource, { result: string }[]>, D1Failed, ReplyStore> {
  return Effect.gen(function* () {
    const sources = Object.keys(PLANS);
    const results = yield* withReplyStore(store => store.listRequestReportTraces(id, sources, LATEST_TRACES));

    const reads = new Map<ReportSource, { result: string }[]>();

    for (const row of results) {
      const group = reads.get(row.tool) ?? [];
      group.push(row);
      reads.set(row.tool, group);
    }

    return reads;
  });
}

export function reportChoices(reads: ReadonlyMap<ReportSource, readonly { result: string }[]>) {
  return [...reads].flatMap(([source, results]) => {
    const kinds = choiceKinds(source, results);

    return kinds.length === 0 ? [] : [{ source, kinds }];
  });
}

function choiceKinds(source: ReportSource, results: readonly { result: string }[]): ReportKind[] {
  const first = projectReport(results, source);

  if (first === null) return [];
  const kinds = latestReports(results, source).map(report => report.kind);

  if (source !== "ah_price" || first.kind !== "ComparisonTable") return [...new Set([first.kind, ...kinds])];

  return kinds.includes("TrendChart") ? ["ComparisonTable", "DataTable", "TrendChart"] : ["ComparisonTable", "DataTable"];
}
