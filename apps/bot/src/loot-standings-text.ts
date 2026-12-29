import type { LegendaryBoard } from "./domain/legendary-actions.ts";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import type { AwardKind, SeasonAward, StandingRow } from "./stores/quartermaster-store.ts";
import type { Ledger } from "@tiger/core/quartermaster";
import { NO_CHARACTER, postName } from "@tiger/core/game-name";
import { section } from "./discord-format.ts";

export const MESSAGE_LIMIT = 1_950;

export const LEDGER_NAMES: Readonly<Record<Ledger, string>> = { ordinary: "Ordinary", prized: "Prized", offspec: "Offspec" };

const LEDGER_SCOPES: Readonly<Record<Ledger, string>> = { ordinary: "Main-spec items", prized: "Prized main-spec items", offspec: "Every contested offspec award" };

const KIND_LABELS: Readonly<Record<AwardKind, string>> = { need: "Need", prized: "Prized", offspec: "Offspec", assigned: "Assigned", free: "Free roll" };

const RECRUITS_HEADING = "**Recruits**";

export function creditCell(value: number): string {
  return `${value > 0 ? "+" : ""}${value.toFixed(2)}`;
}

function plain(text: string): string {
  return text.normalize("NFKC").replace(/\s+/gu, " ").trim().replaceAll("`", "'").replace(/[\\*_~|<>[\]()]/gu, "\\$&").replace(/(https?:|ftp:)\/\//giu, "$1\u200b//").replace(/([<@]|\.(?=\p{L}))/gu, "$1\u200b");
}

function displayLabel(name: string, alias?: string): string {
  if (name !== NO_CHARACTER) return name;
  const trimmed = alias?.trim() ?? "";

  return trimmed === "" ? NO_CHARACTER : postName(trimmed, null);
}

export function standingLine(row: StandingRow): string {
  const mark = row.isNew ? " · new" : row.qualified ? " · ✓" : "";

  return `${row.position}. **${plain(displayLabel(row.name, row.displayName))}** · credit ${creditCell(row.creditDecimal)} · turn ${row.turn} · ${plural(row.wins, "win")}${mark}`;
}

export function tableLines(ledger: Ledger, rows: readonly StandingRow[]): string[] {
  const lines = rows.map(standingLine);
  const split = rows.findIndex(row => !row.qualified);

  if (ledger === "prized" && split > 0) lines[split] = `${RECRUITS_HEADING}\n${lines[split]}`;

  return lines;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

export function ledgerTitle(ledger: Ledger, members: number, prizedItems: number): string {
  const lines = [LEDGER_SCOPES[ledger], plural(members, "member")];

  if (ledger === "prized") {
    lines.push("Qualified members claim first.");

    if (prizedItems === 0) lines.push("No item is on the prized list yet. Legendaries always count.");
  }

  return section(LEDGER_NAMES[ledger], lines);
}

export function listPages(title: (page: number, pages: number) => string, entries: readonly string[]): string[] {
  const pages: string[][] = [];
  let page: string[] = [];
  let size = 0;

  for (const entry of entries) {
    const room = MESSAGE_LIMIT - title(pages.length + 1, 99).length - 2;

    if (page.length > 0 && size + entry.length + 1 > room) {
      pages.push(page);
      page = [];
      size = 0;
    }

    page.push(entry);
    size += entry.length + 1;
  }

  pages.push(page);

  return pages.map((rows, index) => `${title(index + 1, pages.length)}\n\n${rows.join("\n")}`);
}

export function legendaryMessages(board: LegendaryBoard): string[] {
  const title = plain(board.name);

  const status = board.status === "pending_activation"
    ? "Not active yet. Published and waiting for officer activation before it runs in raids."
    : "Active in raids. Uses this season's opening Prized Main Spec order.";

  const head = section(title, [
    status,
    `${plural(board.entries.length, "member")} · Qualified first, then recruits.`,
    "Join with `/me legendary` (`action: join`). Leave with `action: leave`.",
  ]);

  if (board.entries.length === 0) return [`${head}\n\nNo eligible members are opted in yet.`];

  const lines = board.entries.map(entry => `${entry.rank}. **${plain(entry.name)}** · #${entry.position}${entry.qualified ? " · ✓" : ""}`);
  const split = board.entries.findIndex(entry => !entry.qualified);
  const firstRecruit = split > 0 ? lines[split] : undefined;

  if (firstRecruit !== undefined) lines[split] = `${RECRUITS_HEADING}\n${firstRecruit}`;

  return listPages((page, pages) => (page === 1 ? head : section(title, [`Page ${page} of ${pages}`])), lines);
}

export function ledgerMessages(ledger: Ledger, rows: readonly StandingRow[], prizedItems: number): string[] {
  const head = ledgerTitle(ledger, rows.length, prizedItems);

  if (rows.length === 0) return [`${head}\n\nNobody is on this list yet.`];

  return listPages((page, pages) => (page === 1 ? head : section(LEDGER_NAMES[ledger], [`Page ${page} of ${Math.max(pages, page)}`])), tableLines(ledger, rows));
}

const DAY_WORDS_FORMAT = new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: GUILD_TIME_ZONE });

export function dayWords(iso: string): string {
  return DAY_WORDS_FORMAT.format(new Date(iso)).replace(",", "");
}

function changeWords(award: SeasonAward): string {
  return award.changeDecimal === null ? "no cost" : creditCell(award.changeDecimal);
}

export function awardLine(award: SeasonAward): string {
  const winner = plain(displayLabel(award.winner, award.winnerDisplayName));

  if (award.kind === "assigned" || award.kind === "free") return `• **${plain(award.itemName)}** → ${winner} · ${KIND_LABELS[award.kind]}`;

  return `• **${plain(award.itemName)}** → ${winner} · ${KIND_LABELS[award.kind]} · ${plural(award.claimantCount, "claim")} · ${changeWords(award)}`;
}

export function awardGroups(awards: readonly SeasonAward[]): string[] {
  const lines: string[] = [];
  let night = "";

  for (const award of awards) {
    const key = `${award.raidId}`;

    if (key !== night) {
      night = key;

      if (lines.length > 0) lines.push("");
      lines.push(`**${dayWords(award.raidDate)} · ${plain(award.raid)}**`);
    }

    lines.push(awardLine(award));
  }

  return lines;
}
