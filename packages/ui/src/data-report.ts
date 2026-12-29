import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { discordBlock, discordTitle, trimmedText } from "./discord-cards.ts";

export const reportSource = Schema.Literals(["ah_price", "craft_cost", "raid_log_summary", "raid_log_fight", "raid_log_compare", "raid_log_pull"]);

export const reportKind = Schema.Literals(["DataTable", "ComparisonTable", "Leaderboard", "TrendChart", "ProgressBar", "Breakdown", "StatGrid"]);

export const reportFormat = Schema.Literals(["text", "number", "copper", "percent", "seconds", "delta", "date"]);

const cell = Schema.Union([Schema.String.check(Schema.isMaxLength(256)), Schema.Finite, Schema.Null]);

const trimmedTitle = Schema.String.pipe(
  Schema.decodeTo(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(180)), SchemaTransformation.trim()),
);

export const dataReportFields = {
  title: trimmedTitle,
  subtitle: Schema.String.check(Schema.isMaxLength(400)),
  kind: reportKind,
  source: Schema.Union([reportSource, Schema.Literal("custom")]),
  columns: Schema.Array(Schema.Struct({ label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(60)), format: reportFormat })).check(Schema.isMinLength(2), Schema.isMaxLength(6)),
  rows: Schema.Array(Schema.Struct({ cells: Schema.Array(cell).check(Schema.isMinLength(2), Schema.isMaxLength(6)), detail: Schema.optional(Schema.String.check(Schema.isMaxLength(800))) })).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  stats: Schema.Array(Schema.Struct({ label: Schema.String.check(Schema.isMaxLength(60)), value: Schema.String.check(Schema.isMaxLength(120)) })).check(Schema.isMaxLength(6)),
} as const;

interface Sized {
  readonly length: number;
}

export const rowsMatchColumns = Schema.makeFilter((report: { readonly columns: Sized; readonly rows: readonly { readonly cells: Sized }[] }) =>
  report.rows.every(row => row.cells.length === report.columns.length));

export const dataReport = Schema.Struct(dataReportFields).check(rowsMatchColumns);

export type DataReport = typeof dataReport.Type;

export type ReportKind = typeof reportKind.Type;

export type ReportSource = typeof reportSource.Type;

export const reportRequest = Schema.Struct({ source: reportSource, kind: reportKind });

export const cardAnswer = trimmedText(1500);

const validCanvasSections = Schema.makeFilter((value: { readonly sections: readonly { readonly type: string }[] }) => {
  const reports = value.sections.filter(item => item.type === "Report").length;
  const controls = value.sections.filter(item => ["Checklist", "Details", "Draft"].includes(item.type));

  return reports >= 1 && reports <= 3 && new Set(controls.map(item => item.type)).size === controls.length;
});

function canvasSectionsSchema<A, E>(report: Schema.Codec<A, E>) {
  const section = Schema.Union([Schema.Struct({ type: Schema.Literal("Report"), report }), discordBlock]);

  return Schema.Array(section).check(Schema.isMinLength(2), Schema.isMaxLength(6));
}

export function canvasSchema<A, E>(report: Schema.Codec<A, E>) {
  return Schema.Struct({
    kind: Schema.Literal("Canvas"),
    title: discordTitle,
    sections: canvasSectionsSchema(report),
  }).check(validCanvasSections);
}

export const reportCanvas = Schema.Struct({
  kind: Schema.Literal("Canvas"),
  title: discordTitle,
  sections: canvasSectionsSchema(dataReport),
  answer: cardAnswer,
}).check(validCanvasSections);

export type ReportCanvas = typeof reportCanvas.Type;
