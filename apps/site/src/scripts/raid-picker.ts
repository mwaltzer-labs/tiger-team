import { classIconPath } from "../lib/live-roster.ts";
import { eventAction as action, type Tags } from "./events-model.ts";
import type { Board, Roster } from "./roster-model.ts";

type Player = Roster["players"][number];

const classes = ["Warrior", "Paladin", "Hunter", "Rogue", "Priest", "Shaman", "Mage", "Warlock", "Druid"];

export function rosterName(h: Tags, name: string, initial = false) {
  const [first = "", last = ""] = name.trim().split(/\s+/u);

  return h.span
    .class("roster-name")
    .children(last ? `${first} ${initial ? Array.from(last)[0] + "." : last}` : first);
}

export function roleIcon(h: Tags, role: string, announce = false) {
  const kind = role === "tank" || role === "healer" ? role : "dps";

  const symbols = {
    tank: "M12 1 22 5V11C22 17 17 21 12 23 7 21 2 17 2 11V5ZM12 4V20C16 18 19 15 19 11V7Z",
    healer: "M8.5 2H15.5V8.5H22V15.5H15.5V22H8.5V15.5H2V8.5H8.5Z",
    dps: "M2 2 7 3 18 14 20 12 22 14 19 17 23 21 21 23 17 19 14 22 12 20 14 18 3 7ZM22 2 21 7 16 12 12 8 17 3ZM8 12 12 16 10 18 12 20 10 22 7 19 3 23 1 21 5 17 2 14 4 12 6 14Z",
  };

  return h.svg
    .class("roster-icon roster-icon-" + kind)
    .attrs({ viewBox: "0 0 24 24", "aria-hidden": announce ? undefined : "true", "aria-label": announce ? role : undefined })
    .children(h.path.attrs({ d: symbols[kind], "fill-rule": "evenodd" }));
}

function tile(h: Tags, player: Player, selected: number | null) {
  const details = [player.name, player.class, player.spec, player.role, player.crew, player.rank, player.state, player.blocked]
    .filter(Boolean)
    .join(" · ");

  const icon = classIconPath(player.class);

  const button = h.button
    .key(String(player.id))
    .class("roster-picker-tile")
    .attrs({
      type: "button",
      "data-player": String(player.id),
      "data-class": player.class.toLowerCase().replaceAll(" ", ""),
      "aria-pressed": selected === player.id ? "true" : "false",
      "aria-disabled": player.blocked ? "true" : undefined,
      title: details,
      "aria-label": details,
    })
    .on("click", action.Player({ id: player.id }));

  return (player.blocked ? button.attr("draggable", "false") : button.draggable({ "text/plain": String(player.id) })).children(
    icon && h.img.class("roster-class-icon").attrs({ src: icon, alt: "", draggable: "false" }),
    rosterName(h, player.name),
    player.spec && h.span.class("roster-picker-spec").children(player.spec),
    roleIcon(h, player.role),
  );
}

export function raidPicker(h: Tags, players: readonly Player[], { selected, filters }: Pick<Board, "selected" | "filters">) {
  const { query, role, crew, signup, className, showBlocked } = filters;
  const change = (patch: Partial<Board["filters"]>) => action.Filter({ filters: { ...filters, ...patch } });

  const filter = (name: "role" | "crew" | "signup", label: string, empty: string, values: (string | null)[]) => {
    const value = filters[name];
    const choices = ["", ...new Set([value, ...values].filter((v): v is string => Boolean(v)))];

    return h.select
      .attr("aria-label", label)
      .value(value)
      .on("change", ({ value }) => change({ [name]: value }))
      .children(
        choices.map((item) =>
          h.option
            .attr("value", item)
            .children(!item ? empty : item === "in" ? "Signed up" : item.charAt(0).toUpperCase() + item.slice(1)),
        ),
      );
  };

  const matches = players.filter(
    (p) =>
      (!role || p.role === role) &&
      (!crew || p.crew === crew) &&
      (!signup || p.state === signup) &&
      [p.name, p.class, p.spec, p.rank].some((v) => v?.toLowerCase().includes(query.toLowerCase())),
  );

  const visible = matches.filter((p) => (showBlocked || !p.blocked) && (!className || p.class.toLowerCase() === className));

  return h.section.class("roster-picker").children(
    h.h2(`Not placed (${players.length})`),
    h.input
      .attrs({ type: "search", placeholder: "Search by name, class or spec", "aria-label": "Search players", "data-picker-search": "true" })
      .value(query)
      .on("input", ({ value }) => change({ query: value })),
    h.div.class("roster-picker-filters").children(
      filter(
        "role",
        "Role",
        "All roles",
        players.map((p) => p.role),
      ),
      filter(
        "crew",
        "Crew",
        "All crews",
        players.map((p) => p.crew),
      ),
      filter(
        "signup",
        "Signup",
        "Any signup",
        players.map((p) => p.state),
      ),
    ),
    h.div.class("roster-picker-classes").children(
      classes.map((name) => {
        const key = name.toLowerCase();
        const count = matches.filter((p) => p.class.toLowerCase() === key && (showBlocked || !p.blocked)).length;
        const title = `${name}: ${count}`;

        return h.button
          .attrs({
            type: "button",
            title,
            "aria-label": title,
            "aria-pressed": className === key ? "true" : "false",
            "data-empty": count === 0 ? "true" : undefined,
          })
          .on("click", change({ className: className === key ? "" : key }))
          .children(h.img.attrs({ src: `/images/classes/${key}.webp`, alt: "" }), h.span(String(count)));
      }),
    ),
    h.label.class("roster-picker-toggle").children(
      h.input
        .attr("type", "checkbox")
        .checked(showBlocked)
        .on("change", ({ checked }) => change({ showBlocked: checked })),
      "Show unavailable",
    ),
    h.div.class("roster-picker-list").children(
      !visible.length
        ? players.length
          ? "No players match these filters."
          : "No players available."
        : [false, true].flatMap((blocked) => {
            const members = visible.filter((player) => Boolean(player.blocked) === blocked);

            return [...new Set(members.map((p) => p.class))].sort().flatMap((name) => [
              h.h3(blocked ? name + " · Unavailable" : name),
              h.div.class("roster-picker-grid").children(
                members
                  .filter((p) => p.class === name)
                  .sort((a, b) => a.name.localeCompare(b.name))
                  .map((p) => tile(h, p, selected)),
              ),
            ]);
          }),
    ),
  );
}
