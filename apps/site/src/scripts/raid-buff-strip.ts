import { eventAction as action, type Tags } from "./events-model.ts";
import { hintRef, iconRef, panelRef } from "./events-commands.ts";
import type { Board } from "./roster-model.ts";
import { PARTY_BUFF_RULES, RAID_BUFF_RULES } from "@tiger/core/contracts";

function capitalize(value: string) {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function providerName(rule: (typeof PARTY_BUFF_RULES)[number]): string {
  const requirement = rule.requirement;

  if (requirement.kind === "pet") return "Warlock with Imp";
  const spec = requirement.kind === "spec" ? capitalize(requirement.specSubstring.replace("marksman", "marksmanship")) + " " : "";

  return spec + capitalize(requirement.className);
}

export function buffHint(rule: (typeof PARTY_BUFF_RULES)[number], ready: boolean, hasWarlock: boolean) {
  const requirement = rule.requirement;

  if (requirement.kind === "pet")
    return hasWarlock
      ? "Blood Pact needs an Imp. Check which pet your Warlock has out."
      : "Blood Pact is missing. Add a Warlock with an Imp.";

  const provider = providerName(rule);

  return ready ? `A ${provider} can provide ${rule.name}.` : `${rule.name} is missing. Add a ${provider}.`;
}

export function buffStrip(
  h: Tags,
  board: Pick<Board, "hint" | "narrow" | "expandedBuffs">,
  scope: string,
  provided: readonly string[],
  group?: number,
  hasWarlock = false,
) {
  const rules = group ? PARTY_BUFF_RULES : RAID_BUFF_RULES;
  const hint = board.hint?.scope === scope ? board.hint : null;
  const hide = action.Hint({ scope, hint: "", index: -1 });
  const expanded = board.expandedBuffs.includes(scope);

  const escape = scope.startsWith("report-") && !board.narrow ? action.Board({ name: "close-assistant" }) : hide;

  const present = rules.filter((rule) => provided.includes(rule.name));
  const missing = rules.filter((rule) => !provided.includes(rule.name));

  const toggleLabel = expanded
    ? "Hide missing"
    : group
      ? `${missing.length} more possible`
      : `${missing.length} missing`;

  return h.section
    .ref(panelRef.at(scope))
    .class("buff-panel")
    .attrs({ "aria-label": (group ? "Group " + group : "Raid") + " buffs", "data-buffs": scope })
    .children(
      !group &&
        h.strong(
          missing.length === 0
            ? `All ${rules.length} raid buffs covered`
            : `Raid buffs ${present.length}/${rules.length}`,
        ),
      h.div
        .class("buff-strip")
        .on("pointerleave", hide)
        .on("keydown", ({ key }) => (key === "Escape" ? escape : undefined))
        .children(
          present.length > 0
            ? present.map((rule, index) => {
                const label = buffHint(rule, true, hasWarlock);
                const show = action.Hint({ scope, hint: label, index });

                return h.button
                  .key(rule.icon)
                  .ref(iconRef.at(scope + "-" + index))
                  .attrs({ type: "button", title: rule.name, "aria-label": label, "data-state": "ready" })
                  .on("focus", show)
                  .on("blur", hide)
                  .on("click", show)
                  .on("pointerenter", show)
                  .children(h.img.attrs({ src: `/images/buffs/${rule.icon}.jpg`, alt: "", draggable: "false" }));
              })
            : h.span.class("buff-none").children(group ? "No group buffs yet" : "No raid buffs yet"),
          missing.length > 0 &&
            h.button
              .class("buff-more-toggle")
              .attrs({
                type: "button",
                "data-buff-toggle": scope,
                "aria-expanded": expanded ? "true" : "false",
              })
              .on("click", action.ToggleBuffs({ scope }))
              .children(toggleLabel),
        ),
      expanded &&
        missing.length > 0 &&
        h.ul.class("buff-missing-list").children(
          missing.map((rule) => {
            const uncertain = rule.requirement.kind === "pet" && hasWarlock;

            return h.li
              .key(rule.icon)
              .children(
                h.strong(rule.name),
                " ",
                h.span(uncertain ? "(check Imp)" : `(${providerName(rule)})`),
              );
          }),
        ),
      h.div
        .ref(hintRef.at(scope))
        .class("buff-hint")
        .style({ left: hint && hint.left + "px", bottom: hint && hint.bottom + "px" })
        .children(hint?.hint ?? ""),
    );
}
