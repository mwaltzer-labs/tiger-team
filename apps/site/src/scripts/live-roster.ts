import { readCopy } from "./page-copy.ts";
import type { PublicRoster } from "@tiger/core/contracts";
import { loadPublicFeed } from "../client/public-feed.ts";
import { publicRosterFeed } from "../client/public-roster-feed.ts";
import { updatedText } from "../lib/updated.ts";
import { crewSeam, crewSideEntries, say, type CrewCopy, type CrewMember } from "../lib/crew-seam.ts";

function carving(): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "seat-carving");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", "#seat-carving");
  svg.append(use);

  return svg;
}

function person(member: CrewMember, names: boolean, words: CrewCopy, crew?: string): HTMLElement {
  const item = document.createElement("li");
  const link = Object.assign(document.createElement("a"), { className: `crew-person${member.seat ? "" : " non-seat"}`, title: member.label });

  link.href = names ? member.armory : "/team";

  if (names) Object.assign(link, { target: "_blank", rel: "noopener" });

  link.setAttribute("aria-label", names ? say(words, "team.crews.armory", { label: member.label }) : member.label);

  if (crew) link.dataset["crew"] = crew;

  if (member.icon !== null) {
    const mark = Object.assign(document.createElement("i"), { className: "class-mark" });
    mark.dataset["class"] = member.className.toLowerCase();
    mark.setAttribute("aria-hidden", "true");
    link.append(mark);
  }

  const name = Object.assign(document.createElement("span"), { className: "crew-name", textContent: member.name });

  const kind = Object.assign(document.createElement("small"), { textContent: member.className });

  kind.dataset["class"] = member.className.toLowerCase();
  name.append(Object.assign(document.createElement("small"), { textContent: member.duty }), kind);
  link.append(name);
  item.append(link);

  return item;
}

function drawTeam(roster: PublicRoster): void {
  const words = readCopy(document.querySelector<HTMLElement>("[data-crew-seam]")?.dataset["copy"]);
  const seam = crewSeam(roster, words);
  const countText = (count: number) => say(words, "team.crews.count", { count });

  for (const crew of seam.crews) {
    const band = document.querySelector<HTMLElement>(`[data-band-crew="${crew.slug}"]`);
    const line = band?.querySelector("p");

    if (band) band.hidden = !seam.placed;

    if (line) line.textContent = seam.placed ? crew.needs : "";
  }

  for (const root of document.querySelectorAll<HTMLElement>("[data-crew-seam]")) {
    root.dataset["placed"] = String(seam.placed);
    const count = root.querySelector(".crew-intro p");

    if (count) count.textContent = root.dataset["names"] === "true" ? countText(seam.count) : say(words, "team.crews.intro", { members: countText(seam.count) });

    for (const crew of seam.crews) {
      const head = root.querySelector(`.crew-heads [data-crew="${crew.slug}"]`);
      const paragraphs = head?.querySelectorAll("p");

      if (paragraphs?.[0]) paragraphs[0].textContent = seam.placed ? countText(crew.count) : "";

      if (paragraphs?.[1]) paragraphs[1].textContent = seam.placed ? crew.needs : "";
    }

    const elements = root.querySelectorAll(".crew-row");
    seam.rows.forEach((row, index) => {
      const element = elements[index];
      const hidden = element?.querySelector("h3 .sr-only");
      const rowCount = element?.querySelector<HTMLElement>("[data-row-count]");

      if (rowCount) rowCount.textContent = countText(row.onyx.members.length + row.amber.members.length);

      if (hidden) hidden.textContent = seam.placed ? seam.crews.map(crew => say(words, "team.crews.seats", { crew: crew.name, filled: row[crew.slug].filled, target: row[crew.slug].target })).join(", ") : "";

      for (const crew of seam.crews) {
        const side = element?.querySelector(`.crew-side[data-crew="${crew.slug}"]`);
        side?.setAttribute("aria-label", seam.placed ? `${crew.name} ${row.label}` : row.label);
        const list = side?.querySelector("ul");
        const tally = side?.querySelector(".crew-tally");

        if (tally) tally.textContent = `${row[crew.slug].filled}/${row[crew.slug].target}`;

        if (list) {
          const items = crewSideEntries(row[crew.slug], seam.placed).map(entry => {
            if (entry !== null) return person(entry, root.dataset["names"] === "true", words, crew.slug);

            const li = document.createElement("li");
            const link = Object.assign(document.createElement("a"), { className: "crew-open", href: row[crew.slug].href });
            link.setAttribute("aria-label", say(words, "team.crews.open_seat", { role: row.role, crew: crew.name }));
            link.append(carving());
            li.append(link);

            return li;
          });

          list.replaceChildren(...items);
        }
      }
    });
    const unassigned = root.querySelector<HTMLElement>(".crew-unassigned");

    if (unassigned) {
      unassigned.hidden = seam.unassigned.length === 0;
      unassigned.querySelector("ul")?.replaceChildren(...seam.unassigned.map(member => person(member, root.dataset["names"] === "true", words)));
    }
  }
}

function drawUpdated(roster: PublicRoster): void {
  for (const line of document.querySelectorAll<HTMLElement>("[data-updated]")) {
    const text = updatedText(line.dataset["template"] ?? "Updated {when}", roster.updated_at);

    if (text === null) {
      line.replaceChildren();
      continue;
    }

    const time = Object.assign(document.createElement("time"), { dateTime: roster.updated_at ?? "", textContent: text });

    line.replaceChildren(time);
  }
}

function isNode(value: EventTarget | null | undefined): value is Node {
  return value != null && "nodeType" in value;
}

function focusInsideRoster(target: EventTarget | null | undefined): boolean {
  if (!isNode(target)) return false;

  return Array.from(document.querySelectorAll<HTMLElement>("[data-crew-seam]")).some(root => root.contains(target));
}

function startLiveRoster(): void {
  let pendingRoster: PublicRoster | null = null;

  function applyRoster(roster: PublicRoster): void {
    if (focusInsideRoster(document.activeElement)) {
      pendingRoster = roster;

      return;
    }

    pendingRoster = null;
    drawTeam(roster);
    drawUpdated(roster);
  }

  document.addEventListener("focusout", event => {
    if (pendingRoster === null || focusInsideRoster(event.relatedTarget)) return;

    const next = pendingRoster;
    pendingRoster = null;
    drawTeam(next);
    drawUpdated(next);
  });

  async function refresh(): Promise<void> {
    if (document.querySelector("[data-crew-seam], [data-updated]") === null) return;

    const roster = await loadPublicFeed(publicRosterFeed);

    if (roster === null) return;
    applyRoster(roster);
  }

  void refresh();
}

startLiveRoster();

function bindCrewHints(): void {
  let showHint = false;

  document.addEventListener("pointerdown", event => {
    const target = event.target;
    const link = target instanceof Element ? target.closest<HTMLAnchorElement>(".crew-seam:not(.crew-seam-names) .crew-person") : null;
    showHint = event.pointerType === "touch" && link !== null && document.activeElement !== link;
  });

  document.addEventListener("click", event => {
    if (!showHint) return;

    const target = event.target;
    const link = target instanceof Element ? target.closest<HTMLAnchorElement>(".crew-seam:not(.crew-seam-names) .crew-person") : null;

    if (link) { event.preventDefault(); link.focus(); }

    showHint = false;
  });

  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && document.activeElement instanceof HTMLElement && document.activeElement.matches(".crew-seam:not(.crew-seam-names) .crew-person")) document.activeElement.blur();
  });
}

bindCrewHints();
