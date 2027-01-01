import { boardAction, eventAction as action, hidden, type Tags, type EventAction } from "./events-model.ts";
import { assistantPanel, conversation } from "./events-commands.ts";
import { assistantDock, messageForm } from "./roster-assistant-dock.ts";
import type { mountEvents } from "./events-ui.ts";
import type { chatMeasure, Seat, Board, Chat, Entry } from "./roster-model.ts";
import type { Request } from "./event-operations.ts";
import { assistantReplySchema, rosterOperations } from "./roster-operations.ts";

import { reportSections } from "@tiger/ui/roster-cards";
import { comparisonCard, readinessCard, customReport } from "./roster-cards.ts";
import { optimizeGroups } from "../lib/raid-planning.ts";
import { replyLine } from "../lib/roster-chat.ts";
import { rosterChanges, rosterSnapshot } from "../lib/raid-roster-state.ts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decodeReportSections = Schema.decodeUnknownOption(reportSections, { onExcessProperty: "error" });

const EMPTY_SECTIONS: typeof reportSections.Type = [];

type Turn = { role: "user" | "assistant"; text: string };

function response(h: Tags, text: string) {
  const rows = text.split(/\r?\n/u).map(replyLine);

  return rows.map((row, index) => {
    if (!row) return null;
    const parts = (item: NonNullable<typeof row>) => item.parts.map((part) => (part.bold ? h.strong(part.text) : part.text));

    if (row.kind === "p") return h.p(parts(row));

    if (row.kind === "h3") return h.h3(parts(row));

    if (rows[index - 1]?.kind === row.kind) return null;
    const items = [];

    for (const item of rows.slice(index)) {
      if (item?.kind !== row.kind) break;
      items.push(h.li(parts(item)));
    }

    return row.kind === "ul" ? h.ul(items) : h.ol(items);
  });
}

function changeCard(h: Tags, entry: Entry, index: number) {
  const { snapshot, next } = entry;

  if (!snapshot || !next) return null;
  const changes = rosterChanges(snapshot.seats, next);

  if (!changes.size) return entry.card === "GroupComparison" ? " No swap improved coverage without a trade-off." : null;
  const place = (seat: Seat | undefined) => (!seat ? "Unassigned" : seat.group === null ? "Reserves" : "Group " + seat.group);
  const preview = entry.action === "apply";

  return [
    entry.card === "GroupComparison" &&
      comparisonCard(h, { ...snapshot, seats: [...snapshot.seats], players: [...snapshot.players] }, [...next]),
    h.div
      .class("assistant-change")
      .attr("data-assistant-change", "")
      .children(
        h.details.attr("open", hidden(changes.size <= 4)).children(
          h.summary(entry.action === "undone" ? "Undone" : changes.size === 1 ? "1 change" : changes.size + " changes"),
          snapshot.players.map((player) => {
            const change = changes.get(player.id);

            if (!change) return null;
            const { from, to } = change;

            return h.p(
              h.strong(player.name),
              place(from) + " → " + place(to),
              from && to && from.role !== to.role && `, ${from.role} → ${to.role}`,
            );
          }),
        ),
        (preview || entry.action === "undo") &&
          h.button
            .class(preview && "events-primary")
            .attrs({ type: "button", "data-preview": hidden(preview) })
            .on("click", action.Change({ index }))
            .children(preview ? "Apply swaps" : "Undo"),
      ),
  ];
}

function renderChatReply(
  h: Tags,
  entry: Entry,
  answer: string,
  index: number,
  narrow: boolean,
  hint: Board["hint"],
  expandedBuffs: Board["expandedBuffs"],
) {
  return h.article
    .class("chat-reply")
    .attr("aria-label", "Raid assistant")
    .children(
      response(h, answer),
      customReport(h, entry.sections),
      entry.card === "RaidReadiness" &&
        entry.snapshot &&
        readinessCard(h, { narrow, hint, expandedBuffs }, index, {
          ...entry.snapshot,
          players: [...entry.snapshot.players],
          seats: [...entry.snapshot.seats],
        }),
      changeCard(h, entry, index),
    );
}

export function assistantView(h: Tags, m: Board) {
  const { chat, narrow, saving } = m;
  const { open, entries, busy, partial } = chat;
  const close = boardAction("close-assistant");

  const prompt = (text: string, label = text) =>
    h.button.attrs({ type: "button", "data-prompt": text }).on("click", action.Prompt({ text })).children(label);

  const panel = h.dialog
    .ref(assistantPanel)
    .id("roster-assistant")
    .attrs({ "data-assistant": "", "aria-labelledby": "assistant-heading", inert: hidden(saving) });

  return [
    assistantDock(h, m),
    (narrow ? panel.modal(open) : panel.open(open))
      .on("cancel", close)
      .on("close", close)
      .on("click", ({ x, pointerType }) => (pointerType ? action.Backdrop({ x }) : undefined))
      .on("keydown", ({ key }) => (key === "Escape" && !narrow ? close : undefined), { preventDefault: true })
      .children(
        h.header(
          h.h2.id("assistant-heading").children("Raid assistant"),
          h.button
            .class("events-quiet")
            .attrs({
              type: "button",
              "data-assistant-latest": "",
              "aria-label": "Latest reply",
              title: "Latest reply",
              hidden: hidden(!chat.latest),
            })
            .on("click", boardAction("latest"))
            .children("↓"),
          h.button
            .class("events-quiet")
            .attrs({ type: "button", "data-assistant-close": "", "aria-label": "Close assistant" })
            .on("click", close)
            .children("×"),
        ),
        h.section
          .attrs({ "data-assistant-starters": "", hidden: hidden(entries.length > 0) })
          .children(
            h.strong("Plan this raid"),
            prompt("Check raid readiness"),
            prompt("Optimize groups"),
            prompt("Which buffs are missing? Suggest providers without changing the board.", "Find missing buffs"),
          ),
        h.div
          .ref(conversation)
          .attrs({ "data-assistant-log": "", role: "log", "aria-live": "polite", "aria-label": "Conversation" })
          .prop("scrollTop", chat.scroll)
          .on("scroll", action.MeasureChat({ target: "scroll" }))
          .children(
            entries.flatMap((entry, index) => [
              h.article
                .class("chat-question")
                .attr("aria-label", "You")
                .children(entry.question, entry.stopped && h.small("Stopped")),
              entry.answer !== null &&
                h.lazy(
                  renderChatReply,
                  entry,
                  entry.answer,
                  index,
                  narrow,
                  m.hint && (m.hint.scope === `report-${index}` || m.hint.scope.startsWith(`report-${index}-`)) ? m.hint : null,
                  m.expandedBuffs,
                ),
            ]),
            partial &&
              h.article
                .class("chat-reply chat-stream")
                .attrs({ "aria-label": "Raid assistant", "aria-hidden": "true" })
                .children(partial),
          ),
        h.p
          .attrs({ "data-assistant-status": "", role: "status", "data-thinking": busy && !partial ? "true" : undefined })
          .children(
            chat.status,
            chat.retry && " ",
            chat.retry && h.button.attr("type", "button").on("click", boardAction("retry")).children("Retry"),
          ),
        open && messageForm(h, chat),
        h.small("Save a proposal to share it in Discord."),
      ),
  ];
}

export function rosterAssistant(
  views: ReturnType<typeof mountEvents>,
  request: Request,
  get: () => Board,
  patch: (changes: Partial<Board>) => void,
) {
  let serial = 0;
  let controller: AbortController | undefined;
  let history: Turn[] = [];
  const chat = () => get().chat;
  const set = (changes: Partial<Chat>) => patch({ chat: { ...chat(), ...changes } });
  const inputFocus = () => views.focus("assistant-message", true);
  const measure = (target: typeof chatMeasure.Type) => views.send(action.MeasureChat({ target }));

  function board() {
    const { raid, roster, seats, dirty } = get();

    return raid && roster
      ? {
          id: raid.id,
          title: raid.title,
          optional: raid.optional,
          size: raid.size,
          revision: roster.revision,
          seats: [...seats],
          players: [...roster.players],
          dirty,
        }
      : null;
  }

  function close() {
    if (!chat().open) return;
    patch({ hint: null, chat: { ...chat(), open: false, height: 0 } });
    views.focus("assistant-toggle", true);
    measure("resize");
  }

  function open() {
    if (!get().roster || get().saving) return;
    set({ open: true, height: 0 });
    inputFocus();
    measure("resize");
  }

  function reset() {
    controller?.abort();
    controller = undefined;
    serial++;
    history = [];
  }

  const retire = (entries: Chat["entries"]) =>
    entries.map((entry) => (entry.action === "undone" ? entry : { ...entry, action: null }));

  function cancelReply() {
    controller?.abort();
    controller = undefined;
    serial++;
    const { busy, entries, input } = chat();
    const pending = busy ? entries.at(-1) : null;
    const previous = entries.slice(0, -1);
    set({
      busy: false,
      partial: "",
      retry: false,
      status: busy ? "The board changed. Ask again." : "",
      input: input || pending?.question || "",
      entries: pending
        ? input && input !== pending.question
          ? [...previous, { ...pending, stopped: true }]
          : previous
        : entries,
    });
  }

  function invalidate() {
    cancelReply();
    set({ entries: retire(chat().entries), changed: [] });
  }

  function commit(index: number, entry: Entry) {
    if (!entry.next || !entry.snapshot) return;
    patch({ seats: entry.next, dirty: true, selected: null, picker: !get().compact });
    set({
      entries: retire(chat().entries).map((item, i) => (i === index ? { ...item, action: "undo" } : item)),
      changed: [...rosterChanges(entry.snapshot.seats, entry.next).keys()],
    });
  }

  function change(index: number) {
    const entry = chat().entries[index];

    if (chat().busy || !entry?.snapshot) return;
    const snapshot = { ...entry.snapshot, seats: [...entry.snapshot.seats] };

    if (entry.action === "apply" && rosterSnapshot(snapshot).matches(board())) {
      commit(index, entry);
      set({ status: "Swaps applied. Save a proposal when you’re ready." });
    } else if (entry.action === "undo") {
      invalidate();
      history = [];
      patch({ seats: snapshot.seats, dirty: snapshot.dirty, selected: null });
      set({
        status: "Changes undone.",
        entries: chat().entries.map((item, i) => (i === index ? { ...item, action: "undone" } : item)),
      });
      inputFocus();
    }
  }

  interface SendOptions {
    readonly retry?: boolean;
    readonly text?: string;
    readonly preserveInput?: boolean;
    readonly allowBusy?: boolean;
  }

  async function send(options: SendOptions = {}) {
    const { retry = false, preserveInput = false, allowBusy = false } = options;
    const current = board();
    const { input, entries, busy } = chat();
    const text = options.text ?? (retry ? entries.at(-1)?.question : input.trim());

    if (!current || controller !== undefined || (!allowBusy && busy) || !text || text.length > 1000) return;
    const token = ++serial;
    const snapshot = rosterSnapshot(current);
    controller = new AbortController();

    const pending: Entry = {
      question: text,
      stopped: false,
      answer: null,
      sections: [],
      card: null,
      snapshot: null,
      next: null,
      action: null,
    };

    const previous = retry ? entries.slice(0, -1) : entries;
    set({
      busy: true,
      retry: false,
      status: "Checking the roster…",
      input: retry || preserveInput ? input : "",
      entries: [...previous, pending],
      latest: false,
      scroll: 1e7,
    });
    open();

    try {
      const local = /^(?:check raid readiness|raid readiness|are we ready)[?!.]?$/iu.test(text)
        ? "RaidReadiness"
        : /^(?:optimi[sz]e|balance) (?:the )?groups[?!.]?$/iu.test(text)
          ? "GroupComparison"
          : null;

      const result: typeof assistantReplySchema.Type = local
        ? {
            card: local,
            reply: local === "RaidReadiness" ? "Here’s the current lineup." : "I checked healer coverage and group buffs.",
          }
        : await request(rosterOperations.askRoster(current.id), {
            body: JSON.stringify({ revision: current.revision, seats: current.seats, message: text, history: history.slice(-6) }),
            signal: controller.signal,
            onText: (textSoFar) => {
              if (token !== serial || !snapshot.matches(board())) return;
              set({ partial: textSoFar, status: "" });

              if (chat().open && !chat().latest) measure("end");
            },
          });

      if (token !== serial) return;

      if (!snapshot.matches(board())) {
        set({ status: "The board changed. Ask again." });

        return;
      }

      if (result.seats) {
        const ids = new Set<number>();
        const counts = new Map<number, number>();

        for (const seat of result.seats) {
          const player = current.players.find((item) => item.id === seat.id);

          if (
            !player ||
            player.blocked ||
            ids.has(seat.id) ||
            !Number.isInteger(seat.id) ||
            (seat.group !== null && (!Number.isInteger(seat.group) || seat.group < 1 || seat.group > Math.ceil(current.size / 5)))
          )
            throw new Error("The suggested roster is invalid. Try again.");
          ids.add(seat.id);

          if (seat.group !== null) counts.set(seat.group, (counts.get(seat.group) ?? 0) + 1);
        }

        for (const [group, count] of counts)
          if (count > Math.min(5, current.size - (group - 1) * 5)) throw new Error("The suggested roster is invalid. Try again.");
      }

      const sections =
        result.sections === undefined
          ? EMPTY_SECTIONS
          : Option.getOrElse(decodeReportSections(result.sections), () => EMPTY_SECTIONS);

      const preview = result.card === "GroupComparison";
      const next = preview ? optimizeGroups(current) : result.seats;
      const changed = next && rosterChanges(current.seats, next).size > 0;

      const entry: Entry = {
        ...pending,
        answer: result.reply,
        sections,
        card: result.card ?? null,
        snapshot: result.card || next ? current : null,
        next: next ?? null,
        action: preview && changed ? "apply" : null,
      };

      const kept =
        preview && changed ? previous.map((item) => (item.action === "apply" ? { ...item, action: null } : item)) : previous;

      set({ entries: [...kept, entry], status: "" });

      if (!preview && changed) commit(kept.length, entry);

      const notes = sections.map((section) =>
        [section.title, ...section.rows.map((row) => [row.label, row.value].join(" ").trim())].join("\n"),
      );

      history.push({ role: "user", text }, { role: "assistant", text: [result.reply, ...notes].join("\n").slice(0, 2000) });

      if (chat().open && !chat().latest) measure("reply");
    } catch (error) {
      if (token === serial) set({ status: error instanceof Error ? error.message : "Could not get an answer.", retry: true });
    } finally {
      if (token === serial) {
        controller = undefined;
        set({ busy: false, partial: "" });
      }
    }
  }

  function handle(event: EventAction) {
    action.matchOrElse(
      event,
      {
        Conversation: ({ input }) => {
          set({ input, height: 0, status: chat().busy || chat().retry ? chat().status : "" });
          measure("resize");
        },
        Change: ({ index }) => change(index),
        Prompt: ({ text }) => {
          if (chat().input.trim()) inputFocus();
          else void send({ text, preserveInput: true });
        },
        Board: ({ name }) => {
          if (name === "open-assistant") open();
          else if (name === "close-assistant") close();
          else if (name === "send") void send();
          else if (name === "retry") void send({ retry: true });
          else if (name === "optimize") void send({ text: "Optimize groups", preserveInput: true });
          else if (name === "stop") {
            cancelReply();
            set({ status: "Stopped. The roster did not change." });
            inputFocus();
          } else if (name === "latest") {
            measure("end");
            inputFocus();
          }
        },
        ChatHeight: ({ height }) => set({ height }),
        ChatScroll: ({ scroll, latest }) => {
          if (chat().open) set({ scroll, latest });
        },
      },
      () => {},
    );
  }

  return {
    reset,
    invalidate,
    handle,
    close,
    submit: (text: string) => void send({ text, preserveInput: true, allowBusy: true }),
  };
}
