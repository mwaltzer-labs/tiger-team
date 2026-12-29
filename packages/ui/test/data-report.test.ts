import assert from "node:assert/strict";
import { test } from "node:test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { reportFormat, type DataReport as SchemaDataReport, type ReportCanvas as SchemaReportCanvas } from "../src/data-report.ts";
import { formatCell, type DataReport as FormatDataReport, type ReportCanvas as FormatReportCanvas } from "../src/data-report-format.ts";

type AssertAssignable<To, From extends To> = [To, From];

export type DataReportParity = [
  AssertAssignable<FormatDataReport, SchemaDataReport>,
  AssertAssignable<SchemaDataReport, FormatDataReport>,
  AssertAssignable<FormatReportCanvas, SchemaReportCanvas>,
  AssertAssignable<SchemaReportCanvas, FormatReportCanvas>,
];

test("reportFormat rejects unknown names and prototype keys", () => {
  const decode = Schema.decodeUnknownOption(reportFormat);

  for (const kind of ["unknown", "toString", "__proto__", "constructor", "valueOf"]) {
    assert.ok(Option.isNone(decode(kind)), kind);
  }
});

test("formatCell keeps supported numeric formats unchanged", () => {
  assert.equal(formatCell(null, "number"), "—");
  assert.equal(formatCell(12345, "copper"), "1g 23s");
  assert.equal(formatCell(75, "seconds"), "1:15");
  assert.equal(formatCell(42.5, "percent"), "42.5%");
  assert.equal(formatCell(5, "delta"), "+5%");
  assert.equal(formatCell(1234.5, "number"), "1,234.5");
  assert.equal(formatCell(1234.5, "text"), "1,234.5");
});
