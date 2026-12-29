import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Command, Renderer } from "effect/ui";
import { Html } from "effect/ui/html";
import { eventAction as action } from "./events-model.ts";
import { chatMeasure } from "./roster-model.ts";

export const panelRef = Html.ref("buff-panel", "section");

export const hintRef = Html.ref("buff-hint", "div");

export const iconRef = Html.ref("buff-icon", "button");

export const measureHint = Command.make(
  "MeasureBuffHint",
  { args: { scope: Schema.String, index: Schema.Number } },
  ({ scope, index }) => Effect.gen(function* () {
    const refs = yield* Renderer.Refs;
    const panel = yield* refs.lookup(panelRef.at(scope));
    const detail = yield* refs.lookup(hintRef.at(scope));
    const icon = yield* refs.lookup(iconRef.at(scope + "-" + index));

    if (Option.isNone(panel) || Option.isNone(detail) || Option.isNone(icon)) return action.Done();
    const bounds = panel.value.getBoundingClientRect();
    const position = icon.value.getBoundingClientRect();
    const left = Math.max(0, Math.min(position.left - bounds.left, bounds.width - detail.value.offsetWidth));
    const height = detail.value.offsetHeight;
    const bottom = position.top < height + 6 ? bounds.bottom - position.bottom - height - 6 : bounds.bottom - position.top + 6;

    return action.PositionHint({ scope, left, bottom });
  }),
);

export const assistantPanel = Html.ref("assistant-panel", "dialog");

export const messageInput = Html.ref("assistant-message", "textarea");

export const conversation = Html.ref("assistant-log", "div");

export const measureChat = Command.make("MeasureChat", { args: { target: chatMeasure } }, ({ target }) =>
  Effect.gen(function* () {
    const refs = yield* Renderer.Refs;

    if (target === "resize") {
      const input = yield* refs.lookup(messageInput);

      return Option.isSome(input) ? action.ChatHeight({ height: input.value.scrollHeight }) : action.Done();
    }

    const log = yield* refs.lookup(conversation);

    if (Option.isNone(log)) return action.Done();
    const { scrollHeight, clientHeight, scrollTop, lastElementChild } = log.value;

    if (target === "scroll") return action.ChatScroll({ scroll: scrollTop, latest: scrollHeight - clientHeight - scrollTop >= 24 });
    const scroll = target === "reply" && lastElementChild instanceof HTMLElement ? lastElementChild.offsetTop - 8 : scrollHeight;

    return action.ChatScroll({ scroll, latest: false });
  }),
);
