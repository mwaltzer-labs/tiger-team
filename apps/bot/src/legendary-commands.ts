import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  readLegendaryState,
  runLegendaryMemberAction,
  type LegendaryActionsStores,
} from "./domain/legendary-actions.ts";
import { legendaryMemberInput, legendaryOfficerInput } from "@tiger/core/legendary-input";
import { commandReply, integerOption, stringOption, verifyCommandId, type CommandComponentInput, type CommandInput } from "./command-context.ts";
import { DEFAULT_LEGENDARY_CHAIN } from "./capabilities/legendary.ts";
import { legendaryOfficerAction, sendLegendaryNotices, type LegendaryNoticeEnv } from "./legendary-ops.ts";
import { type D1Failed, tryD1Sync as trySync } from "./stores/d1.ts";
import type { JobsStore } from "./stores/jobs-store.ts";

export type LegendaryCommandStores = LegendaryActionsStores | JobsStore;

const decodeMemberInput = Schema.decodeUnknownOption(legendaryMemberInput);

const decodeOfficerInput = Schema.decodeUnknownOption(legendaryOfficerInput);

const decodeDisplayCopy = Schema.decodeUnknownSync(Schema.Struct({ copy_key: Schema.String, raid_id: Schema.Finite, title: Schema.String, decision: Schema.NullOr(Schema.String) }));

const decodeDisplayDecision = Schema.decodeUnknownSync(Schema.Struct({
  state: Schema.String, main: Schema.NullOr(Schema.String), unreported: Schema.Array(Schema.Finite),
  record: Schema.Struct({
    audit: Schema.Array(Schema.Struct({ position: Schema.Finite, member: Schema.String, tier: Schema.String, reason: Schema.String,
      last_change: Schema.optional(Schema.Struct({ kind: Schema.Literals(["main", "role"]), by: Schema.String, at: Schema.String })) })),
    lootMaster: Schema.optional(Schema.NullOr(Schema.String)),
    skipped: Schema.optional(Schema.Record(Schema.String, Schema.Finite)),
    receipts: Schema.Array(Schema.Struct({ to: Schema.String, at: Schema.Finite, late: Schema.Boolean, authority: Schema.String })),
    custody: Schema.Array(Schema.String),
    transfers: Schema.Array(Schema.Struct({ state: Schema.String, id: Schema.String, main: Schema.String })),
  }),
}));

const decodeReportGaps = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({
  installId: Schema.String,
  missing: Schema.Array(Schema.Tuple([Schema.Finite, Schema.Finite])),
  unknownTail: Schema.Boolean,
  lost: Schema.Boolean,
})));

const decodeDetails = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json));

const LEGENDARY_MAX_CHARS = 1_950;

const LEGENDARY_FOOTER_RESERVE = "\nPage 9999 of 9999 (use page: 9999).".length;

function truncateLine(line: string, limit: number): string {
  return line.length <= limit ? line : `${line.slice(0, Math.max(1, limit - 1))}…`;
}

function fitWholeLines(lines: readonly (string | null | undefined)[]): string {
  const entries = lines.filter((line): line is string => line !== null && line !== undefined && line !== "");

  if (entries.length === 0) return "";

  const full = entries.join("\n");

  if (full.length <= LEGENDARY_MAX_CHARS) return full;

  const kept: string[] = [];
  let used = 0;

  for (let index = 0; index < entries.length; index++) {
    const line = entries[index];

    if (line === undefined) break;
    const remainingAfter = entries.length - index - 1;
    const note = remainingAfter === 0 ? "" : `…and ${remainingAfter} more.`;
    const added = kept.length === 0 ? line.length : line.length + 1;
    const noteCost = note === "" ? 0 : note.length + 1;

    if (used + added + noteCost <= LEGENDARY_MAX_CHARS) {
      kept.push(line);
      used += added;
      continue;
    }

    if (kept.length === 0) {
      const cap = Math.max(1, LEGENDARY_MAX_CHARS - noteCost - 1);
      kept.push(`${line.slice(0, cap)}…`);
    }

    const hidden = entries.length - kept.length;

    if (hidden > 0) kept.push(`…and ${hidden} more.`);

    break;
  }

  return kept.join("\n");
}

function paginateWholeLines(
  header: string,
  lines: readonly (string | null | undefined)[],
  pageNumber: number,
): string {
  const entries = lines.filter((line): line is string => line !== null && line !== undefined && line !== "");
  const all = header === "" ? entries : [header, ...entries];

  if (all.length === 0) return "";

  const single = all.join("\n");

  if (single.length <= LEGENDARY_MAX_CHARS) return single;

  const pageHeader = truncateLine(header, 200);
  const headerCost = pageHeader === "" ? 0 : pageHeader.length + 1;
  const maxBody = Math.max(1, LEGENDARY_MAX_CHARS - headerCost - LEGENDARY_FOOTER_RESERVE);
  const pages: string[][] = [];
  let current: string[] = [];
  let used = 0;

  for (const rawLine of entries) {
    const line = truncateLine(rawLine, maxBody);
    const added = current.length === 0 ? line.length : line.length + 1;

    if (current.length > 0 && used + added > maxBody) {
      pages.push(current);
      current = [line];
      used = line.length;
    } else {
      current.push(line);
      used += added;
    }
  }

  if (current.length > 0) pages.push(current);

  if (pages.length === 0) return pageHeader;

  const total = pages.length;
  const page = Math.max(1, Math.min(pageNumber, total));
  const pageLines = pages[page - 1] ?? [];
  const footer = page < total ? `Page ${page} of ${total} (use page: ${page + 1}).` : `Page ${page} of ${total}.`;

  return (pageHeader === "" ? [...pageLines, footer] : [pageHeader, ...pageLines, footer]).join("\n");
}

export function handleLegendaryCommand(
  input: CommandInput,
  ctx: { readonly env: LegendaryNoticeEnv; readonly now: string },
): Effect.Effect<Response | null, D1Failed, LegendaryCommandStores> {
  if (input.name !== "legendary") return Effect.succeed(null);
  const subcommand = input.path[1];

  if (subcommand !== "list" && subcommand !== "member" && subcommand !== "officer") return Effect.succeed(null);

  const action = stringOption(input, "action");
  const slug = stringOption(input, "chain") ?? DEFAULT_LEGENDARY_CHAIN;
  const actor = { memberId: input.actorId, now: ctx.now, key: input.id };
  const copy = stringOption(input, "copy");
  const reference = integerOption(input, "record");
  const raidId = integerOption(input, "raid");

  if (subcommand === "member") {
    const args = decodeMemberInput({ action: action ?? "status", copy, record: reference });

    if (Option.isNone(args)) return Effect.succeed(commandReply("Choose an action and give the copy or record number when it needs one."));
    const parsedArgs = args.value;

    return Effect.map(runLegendaryMemberAction(actor, slug, parsedArgs), result => commandReply(fitWholeLines(result.text.split("\n"))));
  }

  if (subcommand === "officer") {
    const reason = stringOption(input, "reason");
    const details = stringOption(input, "details");
    let fields: Readonly<Record<string, Schema.Json>> = {};

    if (details !== undefined) {
      try { fields = decodeDetails(JSON.parse(details)); } catch { return Effect.succeed(commandReply("I couldn't read the details. Use a JSON object.")); }
    }

    const args = decodeOfficerInput({ ...fields, action, reason, copy, record: reference, raidId, memberId: stringOption(input, "member"), installId: stringOption(input, "install") });

    if (Option.isNone(args)) return Effect.succeed(commandReply("Give the action and its details."));
    const parsedArgs = args.value;

    return Effect.gen(function* () {
      const result = yield* legendaryOfficerAction(ctx.env, actor, slug, parsedArgs);
      yield* sendLegendaryNotices(ctx.env, result, input.id, ctx.now);

      return commandReply(fitWholeLines(result.text.split("\n")));
    });
  }

  return Effect.gen(function* () {
    const pageNumber = Math.max(1, integerOption(input, "page") ?? 1);
    const read = yield* readLegendaryState(actor.memberId, slug, raidId, pageNumber - 1, ctx.now, copy);

    if (read === null) return commandReply("I couldn't find that Legendary list.");

    const incidents = read.incidents.map(row => {
      const statusOf = () => {
        if (row.resolved_at !== null) return " · Resolved";

        if (row.superseded_at !== null) return " · Superseded";

        return row.pending === 1 ? " · Waiting for evidence" : "";
      };

      const status = statusOf();

      return `Incident · ${row.kind.replaceAll("_", " ")}${status}`;
    });

    const key = copy === undefined ? undefined : (yield* trySync("legendary-commands.decodeCopy", () => read.copies.map(row => decodeDisplayCopy(row)))).find(row => row.copy_key === copy);

    if (key?.decision != null) {
      const rawDecision = key.decision;
      const decision = yield* trySync("legendary-commands.decodeDecision", () => decodeDisplayDecision(JSON.parse(rawDecision)));
      const notices = decision.unreported.map(raid => `Decided while raid #${raid} was unreported.`);

      const receipts = decision.record.receipts.map(row => `${row.to} at <t:${row.at}:t>${row.late ? " (recorded late)" : ""}${row.authority === "unsupported_master" ? " (given by an unsupported addon)" : ""}`);
      const copies = decision.record.transfers.map(row => `Transfer #${row.id} · ${row.main} · ${row.state}`);

      const audit = decision.record.audit.map(row => {
        const change = row.last_change;
        const updated = change === undefined ? "" : ` · ${change.kind} changed by <@${change.by}> on ${change.at.slice(0, 10)}`;

        return `#${row.position} ${row.member} · ${row.tier} · ${row.reason}${updated}`;
      });

      const skips = Object.entries(decision.record.skipped ?? {}).map(([reason, count]) => `${count} · ${reason}`);
      const writer = decision.record.lootMaster == null ? null : `Loot master <@${decision.record.lootMaster}>`;

      return commandReply(paginateWholeLines(
        `Raid #${key.raid_id} · ${decision.state.replaceAll("_", " ")}`,
        [decision.main, writer, ...notices, ...receipts, ...copies, ...incidents, ...skips, ...audit],
        pageNumber,
      ));
    }

    const lines = read.list.map(row => `#${row["position"]} ${row["main"]} · ${row.tier} · ${row.basis} · ${String(row["recorded_at"]).slice(0, 10)}`);

    const reports = yield* trySync("legendary-commands.decodeReports", () => read.reports.flatMap(row => {
      const gaps = decodeReportGaps(JSON.parse(row.gaps));

      return [`Raid #${row.raid_id} · ${row.state.replaceAll("_", " ")}`, ...gaps.map(gap => {
        const missing = gap.missing.map(([first, last]) => first === last ? String(first) : `${first}-${last}`).join(", ");
        const tail = gap.unknownTail ? " · Some later events may be missing" : "";

        return `${gap.installId} · ${gap.lost ? "Writer lost" : "Report incomplete"}${missing === "" ? "" : ` · Missing ${missing}`}${tail}`;
      })];
    }));

    const copies = read.copies.map(row => String(row["copy_key"]));
    const versions = read.versions.map(row => `Version ${row["version"]} · ${row["effective_at"]}`);

    const orderNote = "Current season's opening Prized Main Spec order, fixed for the season. Qualified first, then recruits; late enrollees join the back.";

    return commandReply(fitWholeLines([read.chain.name, orderNote, ...versions, ...lines, ...reports, ...incidents, ...copies]));
  });
}

export async function prepareLegendaryComponent(
  input: CommandComponentInput,
  ctx: { readonly env: Pick<LegendaryNoticeEnv, "FORM_SECRET">; readonly now: string },
): Promise<Effect.Effect<Response | null, D1Failed, LegendaryActionsStores>> {
  const verified = await verifyCommandId(input.customId, ctx.env.FORM_SECRET);

  if (verified?.scope !== "legend" || (verified.action !== "invite" && verified.action !== "void")) return Effect.succeed(null);
  const args = decodeMemberInput({ action: verified.action === "invite" ? "confirm_invite" : "confirm_void", record: Number(verified.reference) });

  if (Option.isNone(args)) return Effect.succeed(commandReply("I couldn't find that record."));
  const parsedArgs = args.value;

  return Effect.map(
    runLegendaryMemberAction({ memberId: input.actorId, now: ctx.now, key: input.id }, DEFAULT_LEGENDARY_CHAIN, parsedArgs),
    result => commandReply(result.text),
  );
}
