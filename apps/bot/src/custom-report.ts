import { ISO_DATETIME_OFFSET_PATTERN } from "@tiger/core/schema";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { dataReport, reportFormat, reportKind, type DataReport } from "@tiger/ui/data-report";
import { barScale, formatCell } from "@tiger/ui/data-report-format";

const noUnsafeText = Schema.makeFilter((value: string) => !/[\r\n]|<@|@everyone|@here|\x60\x60\x60|https?:\/\//iu.test(value));

const line = (max: number) => Schema.String.pipe(
  Schema.decodeTo(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(max), noUnsafeText), SchemaTransformation.trim()),
);

const cellLine = line(160);

const heading = line(60);

const columnObject = Schema.Struct({ label: heading, format: reportFormat });

const column = Schema.Union([
  heading.pipe(Schema.decodeTo(
    columnObject,
    SchemaTransformation.transform({ decode: (label): typeof columnObject.Type => ({ label, format: "text" }), encode: value => value.label }),
  )),
  columnObject,
]);

const cells = Schema.Array(Schema.Union([cellLine, Schema.Finite, Schema.Null])).check(Schema.isMinLength(2), Schema.isMaxLength(6));

const rowObject = Schema.Struct({ cells, detail: Schema.optional(cellLine) });

const row = Schema.Union([
  cells.pipe(Schema.decodeTo(
    rowObject,
    SchemaTransformation.transform({ decode: (values): typeof rowObject.Type => ({ cells: values }), encode: value => value.cells }),
  )),
  Schema.Struct({ cells, detail: cellLine }),
]);

const rawCustomReport = Schema.Struct({
  kind: reportKind,
  title: line(100),
  subtitle: Schema.Union([cellLine, Schema.Literal("")]).pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  columns: Schema.Array(column).check(Schema.isMinLength(2), Schema.isMaxLength(6)),
  rows: Schema.Array(row).check(Schema.isMinLength(1), Schema.isMaxLength(40)),
}).check(Schema.makeFilter(({ rows, columns }) => rows.every(item => item.cells.length === columns.length && item.cells[0] != null && item.cells.every((cell, i) => {
  if (cell === null) return true;
  const format = columns[i]?.format;

  if (format === "date") return Predicate.isString(cell) && ISO_DATETIME_OFFSET_PATTERN.test(cell);

  return format === "text" || Number.isFinite(cell);
}))));

export const customReport = rawCustomReport.pipe(Schema.decodeTo(
  dataReport,
  SchemaTransformation.transform({
    decode: ({ kind, title, subtitle, columns, rows }): DataReport => {
      const value = columns[1]?.format ?? "text";
      const numeric = value !== "text" && value !== "date" && rows.some(item => item.cells[1] != null);

      const trend = numeric && columns.length <= 4 && columns.slice(1).every((item, i) =>
        item.format === value && rows.filter(row => row.cells[i + 1] != null).length >= 2);

      const supports = () => {
        if (kind === "TrendChart") return trend;

        if (kind === "StatGrid") return columns.length === 2 && rows.length <= 6;

        return ["ProgressBar", "Breakdown", "Leaderboard"].includes(kind) ? barScale({ kind, rows, columns }) !== null : true;
      };

      const supported = supports();

      const layout = supported ? kind : "DataTable";
      const ordered = [...rows];

      if (layout === "Leaderboard") ordered.sort((a, b) => Number(b.cells[1] ?? -1) - Number(a.cells[1] ?? -1));

      if (layout === "TrendChart" && columns[0]?.format === "date") ordered.sort((a, b) => Date.parse(String(a.cells[0])) - Date.parse(String(b.cells[0])));

      const stats = layout === "StatGrid" ? ordered.slice(0, 6).map(item => ({
        label: formatCell(item.cells[0], columns[0]?.format ?? "text"), value: formatCell(item.cells[1], value),
      })) : [];

      const oversized = stats.some(stat => stat.label.length > 32 || stat.value.length > 32);

      return { title, subtitle, kind: oversized ? "DataTable" : layout, source: "custom", columns, rows: ordered, stats: oversized ? [] : stats };
    },
    encode: (value): typeof rawCustomReport.Type => ({
      kind: value.kind,
      title: value.title,
      subtitle: value.subtitle,
      columns: value.columns,
      rows: value.rows,
    }),
  }),
));
