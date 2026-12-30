import { PARTY_BUFF_RULES, readiness, type PlanningBoard } from "@tiger/core/contracts";
import { buffStrip } from "./raid-buff-strip.ts";
import { cardProps, type ReportSections } from "@tiger/ui/roster-cards";
import { eventAction as action, type Tags } from "./events-model.ts";
import type { Board } from "./roster-model.ts";
import * as Match from "effect/Match";

export function readinessCard(h: Tags, m: Pick<Board, "hint" | "narrow" | "expandedBuffs">, index: number, board: PlanningBoard) {
  const data = cardProps("RaidReadiness", readiness(board));

  const counts = [
    `${data.filled}/${data.size} seated`,
    `${data.reserves} ${data.reserves === 1 ? "reserve" : "reserves"}`,
    `${data.away.length} away`,
  ];

  if (data.withdrawn.length) counts.push(`${data.withdrawn.length} withdrawn`);
  const overview = counts.join(" · ");
  const stats = { Open: data.size - data.filled, Tanks: data.tanks, Healers: data.healers, DPS: data.damage };

  return h.section.class("raid-report").children(
    h.strong(data.title),
    h.div
      .class("raid-totals")
      .children(Object.entries(stats).map(([label, value]) => h.div(h.strong(String(value)), h.span(label)))),
    data.away.length || data.withdrawn.length
      ? h.details(
          h.summary(overview),
          data.away.length > 0 && h.p("Away · " + data.away.join(", ")),
          data.withdrawn.length > 0 && h.p("Withdrawn · " + data.withdrawn.join(", ")),
        )
      : h.span(overview),
    buffStrip(h, m, "report-" + index, data.provided),
    data.groups.map((party) => {
      const notes = [`Group ${party.group}`, `${party.count}/${party.capacity}`];

      if (party.count && !party.healers) notes.push("No healer");

      return h.details(
        h.summary(notes.join(" · ")),
        buffStrip(h, m, `report-${index}-${party.group}`, party.provided, party.group, party.warlock),
      );
    }),
    h.button
      .attr("type", "button")
      .on("click", action.Board({ name: "optimize" }))
      .children("Optimize groups"),
  );
}

export function comparisonCard(h: Tags, board: PlanningBoard, seats: PlanningBoard["seats"]) {
  const { before, after } = cardProps("GroupComparison", {
    before: readiness(board).groups,
    after: readiness({ ...board, seats }).groups,
  });

  const covered = (groups: typeof before) => groups.filter((group) => group.healers > 0).length;
  const buffs = (groups: typeof before) => groups.reduce((total, group) => total + group.provided.length, 0);
  const gain = buffs(after) - buffs(before);

  return h.section.class("raid-report").children(
    h.strong("Group changes"),
    covered(after) > covered(before) && h.span(`Groups with a healer · ${covered(before)} → ${covered(after)}`),
    gain !== 0 && h.span(`+${gain} group buff${gain === 1 ? "" : "s"} across the raid`),
    before.map((old, index) => {
      const next = after[index];

      if (!next) return null;
      const gained = next.provided.filter((name) => !old.provided.includes(name));
      const lost = old.provided.filter((name) => !next.provided.includes(name));

      if (!gained.length && !lost.length && old.healers === next.healers) return null;

      return h.details(
        h.summary(`Group ${old.group} · ${old.provided.length} → ${next.provided.length} buffs`),
        old.healers !== next.healers && h.p(`Healers · ${old.healers} → ${next.healers}`),
        PARTY_BUFF_RULES.map((rule) => {
          const improved = gained.includes(rule.name);

          return (
            (improved || lost.includes(rule.name)) &&
            h.p
              .attr("data-gain", String(improved))
              .children(h.img.attrs({ alt: "", src: `/images/buffs/${rule.icon}.jpg` }), (improved ? "+ " : "− ") + rule.name)
          );
        }),
      );
    }),
  );
}

export function customReport(h: Tags, sections: ReportSections) {
  return sections.map((block) =>
    h.section.class("raid-report").children(
      h.strong(block.title),
      h.div
        .attr("data-report", block.type)
        .class(block.type === "Metrics" ? "raid-totals" : "report-rows")
        .children(
          block.rows.map(({ label, value }) =>
            Match.value(block.type).pipe(
              Match.when("Checklist", () => h.label(h.input.attr("type", "checkbox"), h.span(label))),
              Match.when("Metrics", () => h.div(h.strong(value), h.span(label))),
              Match.orElse(() => h.div(h.span(label), value && h.span(value))),
            ),
          ),
        ),
    ),
  );
}
