import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { D1Failed } from "./stores/d1.ts";
import { MembershipStore } from "./stores/membership-store.ts";
import { ReplyStore } from "./stores/reply-store.ts";
import { dataReportFields, rowsMatchColumns, type DataReport, type ReportCanvas, cardAnswer } from "@tiger/ui/data-report";
import { formatCell, reportSourceLabel } from "@tiger/ui/data-report-format";
import type { DiscordButtonComponent } from "@tiger/core/discord";
import { commandReply, signCommandId, verifyCommandId, type CommandComponentInput, type CommandContext, type CommandReplyActionRow } from "./command-context.ts";
import { isActiveMember } from "./domain/members.ts";
import { guildMembership } from "./bot-dm.ts";
import { controls, renderBlock, savedCanvas } from "./discord-answer.ts";

function rowsPerPage(report: DataReport) {
  const width = Math.max(...report.rows.map(row => {
    const cells = row.cells.reduce<number>((size, cell, i) => size + (report.columns[i]?.label.length ?? 0)
      + formatCell(cell, report.columns[i]?.format ?? "text").length + 4, 0);

    return cells + (row.detail?.length ?? 0) + 10;
  }));

  return Math.max(1, Math.min(5, Math.floor(1800 / width)));
}

const storedReport = Schema.Struct({ ...dataReportFields, answer: Schema.optional(cardAnswer) }).check(rowsMatchColumns);

const decodeStoredReport = Schema.decodeUnknownOption(storedReport);

type ReportReply = typeof storedReport.Type | ReportCanvas;

export function reportSections(report: ReportReply): DataReport[] {
  return report.kind === "Canvas" ? report.sections.flatMap(section => section.type === "Report" ? [section.report] : []) : [report];
}

export function savedReport(saved: string | null) {
  if (!saved) return null;

  try {
    const report = Option.getOrUndefined(decodeStoredReport(JSON.parse(saved)));

    return report ?? savedCanvas(saved);
  } catch {
    return null;
  }
}

type ReportStores = ReplyStore | MembershipStore;

type ReportPageContext = Omit<CommandContext, "env"> & { readonly env: Omit<CommandContext["env"], "DB"> };

export function memberReport(id: string, member: string): Effect.Effect<ReportReply | null, D1Failed, ReportStores> {
  return Effect.gen(function* () {
    const answerCard = yield* Effect.flatMap(ReplyStore, store => store.readMemberAnswerCard(id, member));
    const report = savedReport(answerCard);

    if (report && reportSections(report).some(item => item.source.startsWith("raid_log")) && !(yield* isActiveMember(member))) return null;

    return report;
  });
}

function rowText(report: DataReport, index: number) {
  const row = report.rows[index];

  if (!row) return "";
  const cells = report.columns.map((column, i) => formatCell(row.cells[i], column.format));
  const rank = report.kind === "Leaderboard" && row.cells[1] != null ? (index + 1) + ". " : "";

  return rank + cells.join(" · ");
}

export function reportText(report: ReportReply): string {
  if (report.kind === "Canvas") {
    const limit = Math.floor((3700 - report.answer.length - report.title.length) / report.sections.length);

    const sections = report.sections.map(section => {
      const text = section.type === "Report" ? reportText(section.report)
        : section.props.title + "\n" + renderBlock(section);

      return text.length <= limit ? text : text.slice(0, limit - 1) + "…";
    });

    return report.answer + "\n\n" + [report.title, ...sections].join("\n").replace(/\n{2,}/gu, "\n");
  }

  const lines = [report.title, report.subtitle, report.columns.map(column => column.label).join(" · ")];

  if (report.answer) lines.unshift(report.answer, "");

  for (const [i] of report.rows.entries()) {
    const line = rowText(report, i);

    if (lines.join("\n").length + line.length > 3800) {
      lines.push(`+${report.rows.length - i} more rows`);
      break;
    }

    lines.push(line);
  }

  return lines.join("\n");
}

function label(text: string, max: number) {
  const line = text.replace(/[\r\n]+/gu, " ").replace(/([*_~`|\\[\]])/gu, "\\$1");

  return line.length <= max ? line : line.slice(0, max - 1) + "…";
}

function pageEmbed(report: DataReport, page: number, expanded: boolean) {
  const pageSize = rowsPerPage(report);
  const start = !expanded && report.kind === "TrendChart" ? Math.max(0, report.rows.length - pageSize) : page * pageSize;
  const rows = report.rows.slice(start, start + pageSize);
  const source = reportSourceLabel[report.source];
  const caption = `${source}    Rows ${start + 1}–${start + rows.length} of ${report.rows.length}`;

  if (!expanded && report.kind === "TrendChart") rows.reverse();

  const lines = rows.map((row, index) => {
    const first = formatCell(row.cells[0], report.columns[0]?.format ?? "text");
    const rank = report.kind === "Leaderboard" && row.cells[1] != null ? (start + index + 1) + ". " : "";

    const values = report.columns.slice(1).map((column, i) =>
      label(column.label, 120) + " " + label(formatCell(row.cells[i + 1], column.format), expanded ? 320 : 48));

    const detail = expanded && row.detail ? "\n" + label(row.detail.replaceAll(" · ", "    "), 800) : "";

    return `${rank}**${label(first, expanded ? 320 : 80)}**\n${values.join(values.length > 2 ? "\n" : "    ")}${detail}`;
  });

  return {
    title: label(report.title, 220), color: 0xc9782f,
    description: [label(report.subtitle.replaceAll(" · ", "    "), 320), ...lines].filter(Boolean).join("\n\n"),
    fields: expanded && page !== 0 ? [] : report.stats.map(stat => ({ name: label(stat.label, 48), value: label(stat.value, 88), inline: true })),
    footer: { text: caption },
  };
}

async function pageButton(id: string, page: number, title: string, secret: string): Promise<{ readonly type: 2; readonly style: 2; readonly label: string; readonly custom_id: string }> {
  return { type: 2, style: 2, label: title, custom_id: await signCommandId("plan", "rows", id + "_" + page, secret) };
}

function reportLink(origin: string | undefined, id: string) {
  if (!origin?.startsWith("https://")) return [];

  return [{ type: 2, style: 5, label: "Open my report", url: new URL("/events/report?id=" + id, origin).href }];
}

async function canvasCard(canvas: ReportCanvas, id: string, secret: string, origin: string | undefined, content: string) {
  const embeds = [];
  const buttons = [];
  const actions = [];
  const count = reportSections(canvas).length;
  let index = 0;

  for (const section of canvas.sections) {
    if (section.type === "Report") {
      const report = section.report;
      const prefix = count > 1 ? String(index + 1) + ". " : "";
      const embed = pageEmbed(report, 0, false);
      const title = label(report.title, 120);
      const summary = report.kind === "StatGrid" ? embed.fields.map(field => field.name + "  " + field.value).join("\n") : "";
      const full = summary || embed.description;
      const preview = full.slice(0, 480);

      embeds.push({ ...embed, title, description: preview.length < full.length ? preview + "…" : preview,
        fields: [], footer: { text: reportSourceLabel[report.source] } });
      buttons.push(await pageButton(id + "_" + index, 0, prefix + "View " + report.title.slice(0, 32), secret));
      index++;
      continue;
    }

    if (section.type === "Checklist" || section.type === "Draft" || section.type === "Details") {
      const control = controls[section.type];
      const custom_id = await signCommandId("plan", control.action, "0_" + embeds.length, secret);
      actions.push({ type: 2, style: control.style, label: control.label, custom_id });
    }

    if (section.type === "Details") continue;
    const draft = section.type === "Draft";
    const name = (draft ? "Draft (not posted)  " : "") + section.props.title;
    const value = (draft ? ">>> " : "") + renderBlock(section);
    embeds.push({ color: 0xe69644, description: undefined, fields: [{ name, value }] });
  }

  const links = reportLink(origin, id);
  const components = [];
  components.push({ type: 1, components: buttons });

  if (actions.length || links.length) components.push({ type: 1, components: [...actions, ...links] });

  return { content, flags: 0, embeds, components };
}

export async function reportCard(report: ReportReply, id: string, secret: string, origin: string | undefined, notice: string) {
  const heading = report.kind === "Canvas" ? "**" + label(report.title, 140) + "**" : "";
  const content = [heading, report.answer, notice].filter(Boolean).join("\n\n");

  if (content.length > 1900) return null;

  if (report.kind === "Canvas") return canvasCard(report, id, secret, origin, content);
  const title = report.rows.some(row => row.detail) && report.rows.length <= rowsPerPage(report) ? "Show details" : "Browse rows";
  const buttons = [await pageButton(id, 0, title, secret), ...reportLink(origin, id)];

  return {
    content, flags: 0, embeds: [pageEmbed(report, 0, false)],
    components: [{ type: 1, components: buttons }],
  };
}

const invalidReportReply = () => commandReply("This report is unavailable. Ask for it again.");

interface ParsedReportPage {
  readonly id: string;
  readonly section: string | undefined;
  readonly key: string;
  readonly page: number;
  readonly channelId: string;
  readonly messageId: string;
  readonly update: boolean;
}

function parseReportPageRef(
  input: CommandComponentInput,
  ctx: ReportPageContext,
  signed: Awaited<ReturnType<typeof verifyCommandId>>,
): ParsedReportPage | null {
  const message = input.message;
  const channelId = input.channelId;

  if (input.type !== 3 || signed?.scope !== "plan" || signed.action !== "rows" || !channelId ||
      !message || message.author?.id !== ctx.env.DISCORD_APPLICATION_ID) return null;

  const match = /^(\d{16,20})(?:_([0-2]))?_(\d{1,2})$/u.exec(signed.reference);

  if (!match) return null;
  const id = match[1] ?? "";
  const section = match[2];

  return {
    id,
    section,
    key: section === undefined ? id : id + "_" + section,
    page: Number(match[3]),
    channelId,
    messageId: message.id,
    update: Boolean((message.flags ?? 0) & 64),
  };
}

function renderReportPage(parsed: ParsedReportPage, input: CommandComponentInput, ctx: ReportPageContext): Effect.Effect<Response, D1Failed, ReportStores> {
  return Effect.gen(function* () {
    const row = yield* Effect.flatMap(ReplyStore, store => store.readChannelAnswerCard(parsed.id, parsed.channelId));

    if (!row?.reply_id || (!parsed.update && row.reply_id !== parsed.messageId)) return invalidReportReply();
    const layout = savedReport(row.answer_card);

    if (!layout || (layout.kind === "Canvas") !== (parsed.section !== undefined)) return invalidReportReply();
    const report = reportSections(layout)[Number(parsed.section ?? 0)];

    if (!report) return invalidReportReply();
    const pageSize = rowsPerPage(report);

    if (parsed.page * pageSize >= report.rows.length) return invalidReportReply();

    const membership = yield* guildMembership(ctx.env, ctx.transport, input.actorId);

    if (membership !== "member") return invalidReportReply();

    if (report.source.startsWith("raid_log") && !(yield* isActiveMember(input.actorId))) return invalidReportReply();

    const buttons: DiscordButtonComponent[] = [];

    if (parsed.page) {
      buttons.push(yield* Effect.tryPromise({
        try: () => pageButton(parsed.key, parsed.page - 1, "Previous", ctx.env.FORM_SECRET),
        catch: cause => new D1Failed({ operation: "discord-report.pageButton", cause }),
      }));
    }

    if ((parsed.page + 1) * pageSize < report.rows.length) {
      buttons.push(yield* Effect.tryPromise({
        try: () => pageButton(parsed.key, parsed.page + 1, "Next", ctx.env.FORM_SECRET),
        catch: cause => new D1Failed({ operation: "discord-report.pageButton", cause }),
      }));
    }

    const components: readonly CommandReplyActionRow[] = buttons.length ? [{ type: 1, components: buttons }] : [];
    const embeds = [pageEmbed(report, parsed.page, true)];

    return parsed.update
      ? Response.json({ type: 7, data: { content: "", embeds, components, allowed_mentions: { parse: [] } } })
      : commandReply("", components, embeds);
  });
}

export async function prepareReportPage(input: CommandComponentInput, ctx: ReportPageContext): Promise<Effect.Effect<Response, D1Failed, ReportStores>> {
  const signed = await verifyCommandId(input.customId, ctx.env.FORM_SECRET);
  const parsed = parseReportPageRef(input, ctx, signed);

  return parsed === null ? Effect.succeed(invalidReportReply()) : renderReportPage(parsed, input, ctx);
}
