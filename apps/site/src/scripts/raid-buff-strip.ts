import { eventAction as action, type Tags } from "./events-model.ts";
import { hintRef, iconRef, panelRef } from "./events-commands.ts";
import type { Board } from "./roster-model.ts";
import { PARTY_BUFF_RULES, RAID_BUFF_RULES } from "@tiger/core/contracts";

function capitalize(value: string) {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

export function buffHint(rule: (typeof PARTY_BUFF_RULES)[number], ready: boolean, hasWarlock: boolean) {
  const requirement = rule.requirement;

  if (requirement.kind === "pet")
    return hasWarlock
      ? "Blood Pact needs an Imp. Check which pet your Warlock has out."
      : "Blood Pact is missing. Add a Warlock with an Imp.";

  const spec = requirement.kind === "spec" ? capitalize(requirement.specSubstring.replace("marksman", "marksmanship")) + " " : "";
  const provider = spec + capitalize(requirement.className);

  return ready ? `A ${provider} can provide ${rule.name}.` : `${rule.name} is missing. Add a ${provider}.`;
}

export function buffStrip(h: Tags, board: Pick<Board, "hint" | "narrow">, scope: string, provided: readonly string[], group?: number, hasWarlock = false) {
  const rules = group ? PARTY_BUFF_RULES : RAID_BUFF_RULES;
  const hint = board.hint?.scope === scope ? board.hint : null;
  const hide = action.Hint({ scope, hint: "", index: -1 });

  const escape = scope.startsWith("report-") && !board.narrow ? action.Board({ name: "close-assistant" }) : hide;

  return h.section
    .ref(panelRef.at(scope))
    .class("buff-panel")
    .attrs({ "aria-label": (group ? "Group " + group : "Raid") + " buffs", "data-buffs": scope })
    .children(
      h.strong(`${group ? "Buffs" : "Raid buffs"} ${provided.length}/${rules.length}`),
      h.div
        .class("buff-strip")
        .on("pointerleave", hide)
        .on("keydown", ({ key }) => (key === "Escape" ? escape : undefined))
        .children(
          rules.map((rule, index) => {
            const ready = provided.includes(rule.name);
            const uncertain = rule.requirement.kind === "pet" && hasWarlock;
            const label = buffHint(rule, ready, hasWarlock);
            const show = action.Hint({ scope, hint: label, index });

            return h.button
              .ref(iconRef.at(scope + "-" + index))
              .attrs({ type: "button", "aria-label": label, "data-state": ready ? "ready" : uncertain ? "check" : "missing" })
              .on("focus", show)
              .on("blur", hide)
              .on("click", show)
              .on("pointerenter", show)
              .children(h.img.attrs({ src: `/images/buffs/${rule.icon}.jpg`, alt: "", draggable: "false" }));
          }),
        ),
      h.div
        .ref(hintRef.at(scope))
        .class("buff-hint")
        .style({ left: hint && hint.left + "px", bottom: hint && hint.bottom + "px" })
        .children(hint?.hint ?? ""),
    );
}
