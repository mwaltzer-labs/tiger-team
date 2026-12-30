import { boardAction, eventAction as action, hidden, ref, type Tags } from "./events-model.ts";
import { messageInput } from "./events-commands.ts";
import type { Board, Chat } from "./roster-model.ts";

export function messageForm(h: Tags, { input, busy, height, open }: Chat) {
  return h.form
    .attr("data-assistant-form", "")
    .on("submit", boardAction("send"))
    .children(
      !open &&
        h.button
          .ref(ref("assistant-toggle"))
          .attrs({
            type: "button",
            "data-assistant-toggle": "",
            "aria-label": "Open raid assistant",
            title: "Open raid assistant",
            "aria-controls": "roster-assistant",
            "aria-haspopup": "dialog",
          })
          .on("click", boardAction("open-assistant")),
      h.textarea
        .id("assistant-message")
        .ref(messageInput)
        .attrs({
          "aria-label": "Message the raid assistant",
          placeholder: "Ask a question",
          "data-assistant-input": "",
          rows: "1",
          maxlength: "1000",
          required: "",
        })
        .value(input)
        .style({ height: height ? height + "px" : "auto" })
        .on("input", ({ value }) => action.Conversation({ input: value }))
        .on(
          "keydown",
          ({ key, shift, composing }) =>
            key === "Escape" && open
              ? boardAction("close-assistant")
              : key === "Enter" && !shift && !composing
                ? boardAction(input.trim() ? "send" : "open-assistant")
                : undefined,
          { preventDefault: true },
        ),
      h.button
        .attrs({
          type: "button",
          "data-assistant-stop": "",
          "aria-label": "Stop reply",
          title: "Stop reply",
          hidden: hidden(!busy),
        })
        .on("click", boardAction("stop"))
        .children(
          h.svg
            .attrs({ viewBox: "0 0 24 24", "aria-hidden": "true" })
            .children(h.rect.attrs({ x: "6", y: "6", width: "12", height: "12", rx: "2", fill: "currentColor" })),
        ),
      h.button
        .class("events-primary")
        .disabled(busy || !input.trim())
        .attrs({ type: "submit", "data-assistant-send": "", "aria-label": "Send message", hidden: hidden(busy) })
        .children(
          h.svg.attrs({ viewBox: "0 0 24 24", "aria-hidden": "true" }).children(h.path.attr("d", "M12 20V4m-7 7 7-7 7 7")),
        ),
    );
}

export function assistantDock(h: Tags, m: Board) {
  return h.div
    .attrs({ "data-assistant-dock": "", hidden: hidden(!m.roster || m.compact), inert: hidden(m.saving) })
    .children(!m.compact && !m.chat.open && messageForm(h, m.chat));
}
