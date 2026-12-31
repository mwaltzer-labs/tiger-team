import { readCopy } from "./page-copy.ts";
import { guildDate, localStart, longDate, nextRaidNight } from "../lib/raid-band.ts";

const cell = document.querySelector<HTMLElement>("[data-next-night]");

const copy = readCopy(cell?.dataset["copy"]);

const word = (key: string): string => copy[`home.next.${key}`] ?? "";

const quantity = (key: string, count: number): string => (word(key).split("|")[count === 1 ? 0 : 1] ?? "").trim().replace("{count}", String(count));

function update(): void {
  if (cell === null) return;
  const now = new Date();
  const night = nextRaidNight(now);
  const label = cell.querySelector<HTMLElement>("[data-next-label]");
  const date = cell.querySelector<HTMLElement>("[data-next-date]");
  const detail = cell.querySelector<HTMLElement>("[data-next-detail]");
  const countdown = cell.querySelector<HTMLElement>("[data-next-countdown]");

  if (night === null) {
    cell.dataset["state"] = "none";

    if (label) label.textContent = word("none.label");

    if (date) date.textContent = word("none.date");

    if (detail) detail.textContent = "";

    if (countdown) countdown.textContent = "";

    return;
  }

  const remaining = night.startsAt.getTime() - now.getTime();
  const live = remaining <= 0;
  const tonight = guildDate(now) === night.date && !live;

  const stateOf = () => {
    if (live) return "live";

    if (tonight) return "tonight";

    return night.first ? "first" : "next";
  };

  cell.dataset["state"] = stateOf();

  if (label) label.textContent = live || tonight ? longDate(night.date) : word(night.first ? "first" : "next");

  if (date) date.textContent = live ? word("live") : tonight ? word("tonight") : longDate(night.date);

  if (countdown) {
    const minutes = Math.max(0, Math.floor(remaining / 60000));
    const days = Math.floor(minutes / 1440);
    const hours = Math.floor(minutes % 1440 / 60);
    countdown.textContent = live ? "" : word("in").replace("{duration}", days ? `${quantity("days", days)} ${quantity("hours", hours)}` : hours ? `${quantity("hours", hours)} ${quantity("minutes", minutes % 60)}` : quantity("minutes", Math.max(1, minutes)));
  }

  if (detail) {
    const formatDetail = (): string => {
      if (live) return word("live.detail");

      const base = tonight ? word("tonight.detail") : word("time");
      const local = localStart(night.startsAt);

      if (!local) return base;

      const yours = word("local").replace("{time}", local);

      return base.endsWith(".") ? `${base} ${yours}.` : `${base}, ${yours}`;
    };

    detail.textContent = formatDetail();
  }
}

if (cell !== null) {
  update();
  setInterval(update, 60000);
}
