import { DUNGEON_TIME_ZONE, raidBuffs, rosterAbsences } from "@tiger/core/contracts";
import type * as Data from "effect/Data";
import { Html } from "effect/ui/html";
import { assistantDock } from "./roster-assistant-dock.ts";
import { buffStrip } from "./raid-buff-strip.ts";
import { raidPicker, roleIcon, rosterName } from "./raid-picker.ts";
import { classIconPath } from "../lib/live-roster.ts";
import { moveRosterSeat } from "../lib/raid-roster-state.ts";
import { boardAction, eventAction as action, hidden, click, ref, type EventAction, type Tags } from "./events-model.ts";
import type { mountEvents } from "./events-ui.ts";
import type { assistantView as AssistantView, rosterAssistant as RosterAssistant } from "./roster-assistant.ts";
import {
  COMPACT_ROSTER_QUERY,
  NARROW_ROSTER_QUERY,
  initialRoster,
  emptyChat,
  emptyFilters,
  type Board,
  type Roster,
  type Seat,
  type Raid,
} from "./roster-model.ts";
import type { Request } from "./event-operations.ts";
import { rosterOperations } from "./roster-operations.ts";

type AssistantRenderer = (h: Tags, m: Board) => ReturnType<typeof assistantDock> | ReturnType<typeof AssistantView>;

type AssistantController = ReturnType<typeof RosterAssistant>;

interface AssistantModule {
  readonly assistantView: typeof AssistantView;
  readonly rosterAssistant: typeof RosterAssistant;
}

const guildTime = new Intl.DateTimeFormat("en-US", {
  timeZone: DUNGEON_TIME_ZONE,
  weekday: "short",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

function describeRaid(h: Tags, item: Raid) {
  const crewLabel = () => {
    if (item.optional) return "Optional";

    if (item.crew === "onyx") return "Onyx";

    return item.crew === "amber" ? "Amber" : "Guild raid";
  };

  return [
    h.strong
      .attr("data-crew", item.crew ?? "")
      .children(crewLabel()),
    h.time.attr("datetime", item.startsAt).children(guildTime.format(new Date(item.startsAt)) + " guild time"),
    h.span(item.draft ? (item.confirmed ? "Confirmed, new draft" : "Draft") : item.confirmed ? "Confirmed" : "Signups"),
  ];
}

const accepts = ["text/plain"];

const zoneName = (group: number | null) => "zone-" + String(group);

const playerRef = (id: number) => "player-" + id;

function seatRow(
  h: Tags,
  playerById: ReadonlyMap<number, NonNullable<Board["roster"]>["players"][number]>,
  changedIds: ReadonlySet<number>,
  selected: number | null,
  seat: Seat,
) {
  const player = playerById.get(seat.id);

  if (!player) return h.div();
  const { id, group } = seat;
  const changed = changedIds.has(id);
  const title = [player.name, player.class, player.spec, player.rank, seat.role].filter(Boolean).join(", ");
  const path = classIconPath(player.class);

  const button = h.button
    .ref(ref(playerRef(id)))
    .attrs({
      type: "button",
      "data-player": String(id),
      title,
      "aria-label": title + (changed ? ", changed by bot" : ""),
      "aria-pressed": selected === id ? "true" : "false",
      "data-class": player.class.toLowerCase().replaceAll(" ", ""),
    })
    .on("click", action.Player({ id }))
    .dropTarget({ accepts })
    .on("drop", ({ data }) => action.Place({ id: Number(data["text/plain"]), group, swap: id }))
    .on("dragenter", action.Drag({ target: zoneName(group) }))
    .on("dragleave", action.Drag({ target: "" }));

  return h.div
    .key(String(id))
    .class("roster-seat", changed && "assistant-moved")
    .children(
      (player.blocked ? button.attr("draggable", "false") : button.draggable({ "text/plain": String(id) })).children(
        path && h.img.attrs({ src: path, alt: "", draggable: "false" }),
        rosterName(h, player.name),
      ),
      h.label
        .class("roster-role")
        .attr("title", `Change ${player.name}’s role`)
        .children(
          roleIcon(h, seat.role),
          h.select
            .attr("aria-label", "Role for " + player.name)
            .value(seat.role)
            .on("change", ({ value }) => action.Role({ id, role: value }))
            .children(
              ["tank", "healer", "melee", "ranged"].map((role) =>
                h.option.attr("value", role).children(role.charAt(0).toUpperCase() + role.slice(1)),
              ),
            ),
        ),
      h.button
        .attrs({ type: "button", "aria-label": "Remove " + player.name })
        .on("click", action.Remove({ id }))
        .children("×"),
    );
}

function zone(h: Tags, drag: string, group: number | null) {
  const target = zoneName(group);

  return h.section
    .ref(Html.ref(target, "section"))
    .class(group === null ? "roster-reserve" : "roster-group", drag === target && "drag-target")
    .dropTarget({ accepts })
    .on("dragenter", action.Drag({ target }))
    .on("dragleave", action.Drag({ target: "" }))
    .on("drop", ({ data }) => action.Place({ id: Number(data["text/plain"]), group, swap: null }));
}

function lazyPicker(
  h: Tags,
  raid: Raid,
  roster: NonNullable<Board["roster"]>,
  seats: Board["seats"],
  selected: number | null,
  filters: Board["filters"],
) {
  const absences = rosterAbsences(roster.players, raid.optional);
  const absent = new Set([...absences.away, ...absences.withdrawn].map((p) => p.id));
  const seated = new Set(seats.map((seat) => seat.id));
  const pool = roster.players.filter((p) => !absent.has(p.id) && !seated.has(p.id));

  return raidPicker(h, pool, { selected, filters });
}

function renderRosterBody(
  h: Tags,
  raid: Raid | null,
  roster: Board["roster"],
  seats: Board["seats"],
  selected: number | null,
  drag: string,
  picker: boolean,
  jump: number | null,
  filters: Board["filters"],
  hint: Board["hint"],
  expandedBuffs: Board["expandedBuffs"],
  changed: Board["chat"]["changed"],
  narrow: boolean,
  loading: boolean,
  saving: boolean,
) {
  const container = h.div.attrs({
    "data-roster-body": "",
    "aria-busy": loading ? "true" : undefined,
    inert: hidden(saving),
  });

  if (!raid || !roster) return container;

  const playerById = new Map(roster.players.map((player) => [player.id, player]));
  const changedIds = new Set(changed);
  const seated = seats.filter((seat) => seat.group !== null);
  const tanks = seated.filter((seat) => seat.role === "tank").length;
  const healers = seated.filter((seat) => seat.role === "healer").length;
  const damage = seated.length - tanks - healers;
  const openCount = Math.max(0, raid.size - seated.length);

  const buffs = raidBuffs(
    seated.flatMap((seat) => {
      const player = playerById.get(seat.id);

      return player && seat.group !== null
        ? [{ class: player.class, spec: player.spec, group: seat.group }]
        : [];
    }),
  );

  const absences = rosterAbsences(roster.players, raid.optional);
  const absent = new Set([...absences.away, ...absences.withdrawn].map((player) => player.id));
  const seatedIds = new Set(seats.map((seat) => seat.id));
  const unplacedCount = roster.players.filter((player) => !absent.has(player.id) && !seatedIds.has(player.id)).length;

  const groups = Array.from({ length: Math.ceil(raid.size / 5) }, (_, index) => {
    const number = index + 1;
    const members = seats.filter((seat) => seat.group === number);
    const capacity = Math.min(5, raid.size - index * 5);
    const warlock = members.some((seat) => playerById.get(seat.id)?.class.toLowerCase() === "warlock");

    return { number, members, capacity, filled: members.length, warlock };
  });

  const many = groups.length > 2;
  const reserves = seats.filter((seat) => seat.group === null);

  const empty = (group: number | null, index: number) =>
    h.button
      .ref(ref(`empty-${group}-${index}`))
      .attr("type", "button")
      .class(group === null ? "roster-reserve-add" : "roster-empty")
      .on("click", action.Place({ group, id: null, swap: null }))
      .children(group === null ? "Add to reserves" : selected === null ? "Open slot" : "Place here");

  const away = (heading: string, players: typeof absences.away) =>
    players.length > 0 &&
    h.section.class("roster-away").children(
      h.h3(heading, h.span(String(players.length))),
      players.map((player) =>
        h.div
          .class("roster-seat")
          .children(
            rosterName(h, player.name).attr("data-class", player.class.toLowerCase().replaceAll(" ", "")),
            roleIcon(h, player.role, true),
          ),
      ),
    );

  const hintContext = { hint, narrow, expandedBuffs };

  return container.children(
    h.div.class("roster-summary").children(
      h.span(h.strong(`${seated.length} of ${raid.size}`), " placed"),
      h.span(roleIcon(h, "tank"), `${tanks} ${tanks === 1 ? "tank" : "tanks"}`),
      h.span(roleIcon(h, "healer"), `${healers} ${healers === 1 ? "healer" : "healers"}`),
      h.span(roleIcon(h, "dps"), `${damage} damage`),
      openCount > 0 && h.span.class("roster-summary-open").children(`${openCount} open`),
    ),
    buffStrip(h, hintContext, "raid", buffs.raid.provided).key("raid-buffs"),
    h.div.class("roster-layout", many && "roster-many").children(
      h.details
        .class("roster-picker-disclosure")
        .open(picker)
        .on("toggle", ({ open }) => action.Picker({ open }))
        .children(
          h.summary.ref(Html.ref("picker", "summary")).children(`Add a player (${unplacedCount})`),
          h.lazy(lazyPicker, raid, roster, seats, selected, filters),
        ),
      h.section.class("group-board").children(
        h.h2(`Groups (${seated.length}/${raid.size})`),
        many &&
          h.nav
            .class("roster-shortcuts")
            .attr("aria-label", "Jump to group")
            .children(
              groups.map(({ number, filled, capacity }) =>
                h.button
                  .class(filled === capacity && "is-full")
                  .attrs({
                    type: "button",
                    "aria-label": `Go to group ${number}, ${filled} of ${capacity} filled`,
                    "aria-current": jump === number ? "true" : "false",
                  })
                  .on("click", action.Jump({ group: number, focus: true }))
                  .dropTarget({ accepts })
                  .on("dragenter", action.Jump({ group: number, focus: false }))
                  .children(String(number)),
              ),
            ),
        h.div
          .class("roster-groups")
          .style({ "--group-count": String(Math.min(4, groups.length)) })
          .attrs({ role: many ? "region" : undefined, "aria-label": many ? "Raid groups" : undefined })
          .children(
            groups.map(({ number, filled, capacity, members, warlock }) =>
              zone(h, drag, number)
                .attrs({ "data-group": String(number), "data-full": String(filled === capacity) })
                .children(
                  h.h3("Group " + number, h.span(filled < capacity ? `${capacity - filled} open` : "Full")),
                  members.map((seat) => seatRow(h, playerById, changedIds, selected, seat)),
                  Array.from({ length: Math.max(0, capacity - filled) }, (_, index) => empty(number, index)),
                  buffStrip(h, hintContext, "group-" + number, buffs.groups[number]?.provided ?? [], number, warlock),
                ),
            ),
          ),
        h.div.class("roster-bench").children(
          zone(h, drag, null).children(
            h.h3("Reserves", h.span(String(reserves.length))),
            reserves.map((seat) => seatRow(h, playerById, changedIds, selected, seat)),
            empty(null, 0),
          ),
          away("Away", absences.away),
          away("Withdrawn", absences.withdrawn),
        ),
      ),
    ),
  );
}

function boardView(h: Tags, m: Board) {
  const boardHint = m.hint && !m.hint.scope.startsWith("report-") ? m.hint : null;

  return h.lazy(
    renderRosterBody,
    m.raid,
    m.roster,
    m.seats,
    m.selected,
    m.drag,
    m.picker,
    m.jump,
    m.filters,
    boardHint,
    m.expandedBuffs,
    m.chat.changed,
    m.narrow,
    m.loading,
    m.saving,
  );
}

export function rosterView(h: Tags, m: Board, renderAssistant: AssistantRenderer = assistantDock) {
  const title = m.raid?.title ?? "Raid rosters";
  const icon = (d: string) => h.svg.attrs({ "aria-hidden": "true", viewBox: "0 0 24 24" }).children(h.path.attr("d", d));
  const disabled = !m.roster || !m.seats.some((s) => s.group !== null) || m.saving || (!m.dirty && !m.roster.needsProposal);

  const button = (name: Data.TaggedEnum.Value<EventAction, "Board">["name"]) =>
    h.button.attr("type", "button").on("click", boardAction(name));

  const saveButton = () =>
    button("save")
      .class("events-primary")
      .disabled(disabled)
      .attrs({ "data-roster-save": "", title: "Send to #chief-of-staff for officer confirmation" })
      .children(icon("M21 3 3 10l7 3 3 8 8-18Zm0 0L10 13"), "Save proposal");

  return h.section
    .ref(Html.ref("rosters", "section"))
    .class(m.chat.open && "assistant-open")
    .attrs({ "data-rosters": "", "aria-label": "Raid rosters", hidden: hidden(!m.open) })
    .children(
      h.div.class("raid-heading").children(
        button("back")
          .class("events-quiet")
          .attrs({ "data-rosters-back": "", "aria-label": "Back to events", title: "Back to events" })
          .children(icon("M20 12H4m7-7-7 7 7 7")),
        h.div.class("raid-identity").children(
          h.h1(
            button("raids")
              .disabled(!m.raids.length)
              .attrs({
                "data-roster-raid": "",
                "aria-haspopup": "dialog",
                "aria-controls": "raid-choices",
                title: "Switch raid",
                "aria-label": title + ", switch raid",
              })
              .children(h.span.attr("data-raid-title", "").children(title), icon("m6 9 6 6 6-6")),
          ),
          h.div
            .class("raid-meta")
            .attr("data-raid-meta", "")
            .children(m.raid && describeRaid(h, m.raid)),
        ),
        h.div
          .class("roster-actions")
          .children(
            h.span.class("roster-save-note").children("Send to #chief-of-staff to confirm"),
            h.button
              .class(m.compact ? "events-quiet" : "events-secondary")
              .attrs({ type: "button", "data-roster-create": "", "aria-label": "Organize a run", title: "Organize a run" })
              .on("click", click("roster-create"))
              .children(icon("M12 4v16M4 12h16"), h.span("Organize a run")),
            !m.compact && saveButton(),
          ),
      ),
      h.dialog
        .class("events-dialog")
        .id("raid-choices")
        .attr("aria-labelledby", "raid-choices-title")
        .modal(m.choices)
        .on("cancel", boardAction("close-raids"))
        .on("close", boardAction("close-raids"))
        .children(
          h.div
            .class("events-dialog-head")
            .children(
              h.h2.id("raid-choices-title").children("Upcoming raids"),
              button("close-raids").attrs({ "aria-label": "Close raid list", "data-close-raids": "" }).children("×"),
            ),
          h.div
            .class("events-detail-body")
            .attr("data-raid-list", "")
            .children(
              m.raids.map((item) =>
                h.button
                  .ref(ref("raid-" + item.id))
                  .attrs({ type: "button", "aria-current": item.id === m.raid?.id ? "true" : undefined })
                  .on("click", action.ChooseRaid({ id: item.id }))
                  .children(h.strong(item.title), h.span.class("raid-meta").children(describeRaid(h, item))),
              ),
            ),
        ),
      h.p.class("events-notice").attrs({ "data-roster-notice": "", role: "status", "aria-live": "polite" }).children(m.message),
      h.div
        .class("roster-workspace")
        .children(
          boardView(h, m),
          renderAssistant(h, m),
        ),
      m.compact &&
        h.div.class("roster-mobile-dock").attrs({ hidden: hidden(m.chat.open), inert: hidden(m.saving) }).children(
          m.roster &&
            h.button
              .ref(ref("assistant-toggle"))
              .class("roster-mobile-claw events-secondary")
              .attrs({
                type: "button",
                "data-assistant-toggle": "",
                "aria-label": "Open raid assistant",
                title: "Open raid assistant",
                "aria-controls": "roster-assistant",
                "aria-haspopup": "dialog",
              })
              .on("click", boardAction("open-assistant")),
          saveButton(),
        ),
      m.prompt &&
        h.dialog
          .class("events-dialog")
          .attr("aria-labelledby", "roster-question")
          .modal(true)
          .on("cancel", boardAction("keep"))
          .on("close", boardAction("keep"))
          .children(
            h.p.id("roster-question").class("events-detail-body").children(m.prompt.question),
            h.div
              .class("roster-bar")
              .children(
                button("keep").children("Keep editing"),
                button("accept").class("events-primary").children(m.prompt.action),
              ),
          ),
    );
}

export interface RosterLoaders {
  readonly assistant?: () => Promise<AssistantModule>;
}

export function raidRosters(
  views: ReturnType<typeof mountEvents>,
  request: Request,
  createRaid: () => void,
  signal?: AbortSignal,
  loaders: RosterLoaders = {},
) {
  const get = () => views.get().board;
  const patch = (changes: Partial<Board>) => views.patch({ board: { ...get(), ...changes } });
  const message = (text: string) => patch({ message: text });
  const { focus, scroll } = views;
  const loadAssistantModule = loaders.assistant ?? (() => import("./roster-assistant.ts"));
  let assistantModule: AssistantModule | null = null;
  let assistantController: AssistantController | null = null;
  let assistantPromise: Promise<AssistantController> | null = null;
  let generation = 0;
  let assistantOpenTicket = 0;
  let submitTicket = 0;
  let pendingSubmit: { readonly ticket: number; readonly text: string } | null = null;
  let attempt: { body: string; key: string } | null = null;
  let proceed: (() => void) | null = null;

  async function loadAssistant(): Promise<AssistantController> {
    if (assistantController) return assistantController;

    if (!assistantPromise) {
      assistantPromise = (async () => {
        try {
          const loaded = await loadAssistantModule();
          assistantModule = loaded;
          assistantController = loaded.rosterAssistant(views, request, get, patch);

          return assistantController;
        } catch (cause) {
          assistantPromise = null;
          throw cause;
        }
      })();
    }

    return assistantPromise;
  }

  function cancelPendingSubmit(status: string): boolean {
    if (pendingSubmit === null) return false;
    const { text } = pendingSubmit;
    pendingSubmit = null;
    const current = get().chat;
    patch({
      chat: {
        ...current,
        busy: false,
        partial: "",
        retry: false,
        status,
        input: current.input || text,
      },
    });

    return true;
  }

  function invalidateAssistant(): void {
    if (assistantController) {
      assistantController.invalidate();

      return;
    }

    cancelPendingSubmit("The board changed. Ask again.");
  }

  async function openAssistantAsync(revision: number, openTicket: number): Promise<void> {
    try {
      const controller = await loadAssistant();

      if (revision !== generation || openTicket !== assistantOpenTicket || !get().open) return;
      controller.handle(boardAction("open-assistant"));
    } catch (cause) {
      if (revision !== generation || openTicket !== assistantOpenTicket || !get().open) return;
      reportError(cause);
      message(cause instanceof Error ? cause.message : "Could not load the raid assistant. Try again.");
    }
  }

  function submitAssistantAsync(text: string, clearInput: boolean): void {
    const trimmed = text.trim();

    if (!get().roster || get().saving || pendingSubmit !== null || !trimmed || trimmed.length > 1000) return;
    const revision = generation;
    const ticket = ++submitTicket;
    pendingSubmit = { ticket, text: trimmed };
    const current = get().chat;
    patch({
      chat: {
        ...current,
        busy: true,
        retry: false,
        status: "Checking the roster…",
        input: clearInput ? "" : current.input,
        height: clearInput ? 0 : current.height,
      },
    });

    if (clearInput) views.send(action.MeasureChat({ target: "resize" }));

    void (async () => {
      try {
        const controller = await loadAssistant();

        if (revision !== generation || !get().open || pendingSubmit?.ticket !== ticket) return;
        pendingSubmit = null;
        controller.submit(trimmed);
      } catch (cause) {
        if (revision !== generation || !get().open || pendingSubmit?.ticket !== ticket) return;
        pendingSubmit = null;
        const latest = get().chat;
        patch({
          chat: {
            ...latest,
            busy: false,
            status: "",
            input: latest.input || trimmed,
          },
        });
        reportError(cause);
        message(cause instanceof Error ? cause.message : "Could not load the raid assistant. Try again.");
      }
    })();
  }

  async function handleAssistantAsync(event: EventAction, revision: number): Promise<void> {
    try {
      const controller = await loadAssistant();

      if (revision !== generation || !get().open) return;
      controller.handle(event);
    } catch (cause) {
      if (revision !== generation || !get().open) return;
      reportError(cause);
      message(cause instanceof Error ? cause.message : "Could not load the raid assistant. Try again.");
    }
  }

  function handleAssistant(event: EventAction) {
    if (assistantController) {
      assistantController.handle(event);

      return;
    }

    action.matchOrElse(
      event,
      {
        Conversation: ({ input }) => {
          const current = get().chat;
          patch({ chat: { ...current, input, height: 0, status: current.busy || current.retry ? current.status : "" } });
          views.send(action.MeasureChat({ target: "resize" }));
          void loadAssistant().catch(() => undefined);
        },
        ChatHeight: ({ height }) => patch({ chat: { ...get().chat, height } }),
        Board: ({ name }) => {
          if (name === "close-assistant") closeAssistant();
          else if (name === "send") submitAssistantAsync(get().chat.input, true);
          else if (name === "optimize") submitAssistantAsync("Optimize groups", false);
          else if (name === "open-assistant") void openAssistantAsync(generation, ++assistantOpenTicket);
          else if (name === "stop") {
            if (cancelPendingSubmit("Stopped. The roster did not change.")) focus("assistant-message", true);
          } else void handleAssistantAsync(event, generation);
        },
        Prompt: ({ text }) => {
          if (get().chat.input.trim()) focus("assistant-message", true);
          else submitAssistantAsync(text, false);
        },
        Change: () => {
          void handleAssistantAsync(event, generation);
        },
      },
      () => {},
    );
  }

  function closeAssistant() {
    assistantOpenTicket++;
    assistantController?.close();
  }

  function ask(question: string, action: string, yes: () => void) {
    proceed = yes;
    patch({ prompt: { question, action } });
  }

  function leave(yes: () => void) {
    if (get().saving) return;

    if (get().dirty) ask("Discard your unsaved roster changes?", "Discard changes", yes);
    else yes();
  }

  function locationFor(open: boolean) {
    if (views.get().activity) return;
    const url = new URL(location.href);

    if (open) {
      url.searchParams.delete("event");
      url.searchParams.set("roster", "1");
    } else url.searchParams.delete("roster");
    history.replaceState(null, "", url);
  }

  function clear() {
    generation++;
    assistantOpenTicket++;
    pendingSubmit = null;
    assistantController?.reset();
    proceed = null;
    attempt = null;
    patch(initialRoster());
  }

  function back() {
    clear();
    locationFor(false);
  }

  function edit(seats: readonly Seat[]) {
    invalidateAssistant();
    patch({ seats, dirty: true, picker: !get().compact, hint: null });
  }

  function move(id: number, group: number | null, swapId?: number) {
    const { roster, raid, seats } = get();
    const player = roster?.players.find((item) => item.id === id);

    if (!player || player.blocked || swapId === id) return;
    const next = moveRosterSeat([...seats], id, player.role, group, raid?.size ?? 0, swapId);

    if (!next) {
      message("This group is full. Select a player to swap.");

      return;
    }

    edit(next);
    patch({ selected: null, message: "" });
    focus(playerRef(id));
  }

  function select(id: number) {
    const m = get();
    const player = m.roster?.players.find((p) => p.id === id);
    const seat = m.seats.find((s) => s.id === id);

    if (!seat && player?.blocked) {
      message(player.blocked);

      return;
    }

    if (seat && m.selected !== null && m.selected !== id) {
      move(m.selected, seat.group, id);

      return;
    }

    const selected = m.selected === id ? null : id;
    patch({ selected, message: selected ? `${player?.name} selected. Choose a slot or swap players.` : "" });

    if (selected && m.compact && m.picker) {
      patch({ picker: false });
      focus("picker", true);
      scroll("picker");
    }
  }

  function remove(id: number) {
    const { seats } = get();
    const seat = seats.find((s) => s.id === id);

    if (!seat) return;
    const siblings = seats.filter((item) => item.group === seat.group);
    const index = siblings.indexOf(seat);
    const adjacent = siblings[index + 1] ?? siblings[index - 1];
    edit(seats.filter((s) => s.id !== id));
    patch({ selected: null, message: "" });
    focus(adjacent ? playerRef(adjacent.id) : `empty-${seat.group}-0`);
  }

  async function loadRaid(id: number) {
    const revision = ++generation;
    assistantOpenTicket++;
    pendingSubmit = null;
    assistantController?.reset();
    attempt = null;
    patch({
      raid: get().raids.find((item) => item.id === id) ?? null,
      roster: null,
      seats: [],
      dirty: false,
      selected: null,
      loading: true,
      message: "",
      jump: null,
      hint: null,
      expandedBuffs: [],
      filters: emptyFilters,
      picker: !get().compact,
      chat: emptyChat,
    });

    const loading = window.setTimeout(() => {
      if (revision === generation) message("Loading roster…");
    }, 350);

    try {
      const roster = await request(rosterOperations.roster(id));

      if (revision === generation) patch({ roster, seats: roster.seats, message: "" });
    } catch (error) {
      if (revision === generation) message(error instanceof Error ? error.message : "Could not load roster.");
    } finally {
      window.clearTimeout(loading);

      if (revision === generation) patch({ loading: false });
    }
  }

  async function saveRoster(accepted = false) {
    const { roster, raid, seats, saving, raids } = get();

    if (!roster || !raid || saving) return;

    const missing = roster.players.filter(
      (player) =>
        ["in", "late", "reserve", "tentative"].includes(player.state ?? "") && !seats.some((seat) => seat.id === player.id),
    );

    if (missing.length && !accepted) {
      ask(
        `These signed-up players are not in the roster: ${missing.map((player) => player.name).join(", ")}. If confirmed, they will be marked out. Save anyway?`,
        "Save proposal",
        () => {
          void saveRoster(true);
        },
      );

      return;
    }

    const id = raid.id;
    const revision = generation;
    const body = JSON.stringify({ revision: roster.revision, seats });

    if (attempt?.body !== body) attempt = { body, key: crypto.randomUUID() };
    invalidateAssistant();
    patch({ saving: true });

    try {
      await request(rosterOperations.saveRoster(id), { body, key: attempt.key });

      if (generation !== revision) return;
      attempt = null;
      const next = { ...raid, draft: true };
      patch({
        dirty: false,
        raid: next,
        roster: { ...roster, needsProposal: false },
        raids: raids.map((item) => (item.id === id ? next : item)),
        message: "Proposal saved. Confirm in #chief-of-staff to sync groups to Quartermaster.",
      });
      const refreshed = await request(rosterOperations.roster(id));

      if (generation === revision) patch({ roster: refreshed, seats: refreshed.seats, selected: null });
    } catch (error) {
      if (generation === revision)
        message(
          attempt === null
            ? "Proposal saved. Reopen the roster to check for updates."
            : error instanceof Error
              ? error.message
              : "Could not save roster.",
        );
    } finally {
      if (generation === revision) patch({ saving: false });
    }
  }

  function applyLoadedRaid(raid: Raid | null, roster: Roster) {
    assistantOpenTicket++;
    pendingSubmit = null;
    assistantController?.reset();
    attempt = null;
    patch({
      raid,
      roster,
      seats: roster.seats,
      dirty: false,
      selected: null,
      loading: false,
      message: "",
      jump: null,
      hint: null,
      expandedBuffs: [],
      filters: emptyFilters,
      picker: !get().compact,
      chat: emptyChat,
    });
  }

  async function open(eventId?: string) {
    if (!views.get().session?.canManageRosters || get().open) return;
    const revision = ++generation;
    const compact = compactMedia.matches;
    const narrow = narrowMedia.matches;
    patch({ open: true, compact, narrow, picker: !compact });

    if (compact) scroll("rosters", true);
    locationFor(true);

    try {
      const { raids, initial } = await request(
        eventId ? rosterOperations.rostersForEvent(eventId) : rosterOperations.rosters,
      );

      if (revision !== generation) return;
      patch({ raids });
      const target = eventId ? raids.find((item) => item.eventId === eventId) : raids[0];

      if (target) {
        if (initial?.raidId === target.id) {
          applyLoadedRaid(target, initial.roster);
        } else {
          await loadRaid(target.id);
        }
      } else
        message(
          eventId
            ? "This raid is not on the board yet. Reopen it from Events."
            : "No upcoming raids. Organize a run to start a roster.",
        );
    } catch (error) {
      if (revision === generation) message(error instanceof Error ? error.message : "Could not load raids.");
    }
  }

  function handle(event: EventAction) {
    const m = get();

    if (!m.open || m.saving) return;

    action.matchOrElse(
      event,
      {
        Board: (board) => {
          if (board.name === "back") leave(back);
          else if (board.name === "save") void saveRoster();
          else if (board.name === "raids") {
            patch({ choices: true });

            if (m.raid) focus("raid-" + m.raid.id);
          } else if (board.name === "close-raids") patch({ choices: false });
          else if (board.name === "accept" || board.name === "keep") {
            const yes = proceed;
            proceed = null;
            patch({ prompt: null });

            if (board.name === "accept") yes?.();
          } else handleAssistant(board);
        },
        ChooseRaid: ({ id }) => {
          patch({ choices: false });

          if (id !== m.raid?.id)
            leave(() => {
              void loadRaid(id);
            });
        },
        Player: ({ id }) => select(id),
        Place: (place) => {
          patch({ drag: "" });
          const id = place.id ?? m.selected;

          if (id === null) message("Select a player first.");
          else move(id, place.group, place.swap ?? undefined);
        },
        Remove: ({ id }) => remove(id),
        Role: ({ id, role }) => edit(m.seats.map((item) => (item.id === id ? { ...item, role } : item))),
        Jump: (jump) => {
          patch({ jump: jump.group });
          scroll(zoneName(jump.group));
          const first = m.seats.find((s) => s.group === jump.group);

          if (jump.focus) focus(first ? playerRef(first.id) : `empty-${jump.group}-0`, true);
        },
        Drag: ({ target }) => patch({ drag: target }),
        Filter: ({ filters }) => patch({ filters }),
        Picker: ({ open }) => patch({ picker: open }),
        Hint: ({ scope, hint, index }) => {
          if (hint) {
            patch({ hint: { scope, hint, left: 0, bottom: 0 } });
            views.send(action.MeasureHint({ scope, index }));
          } else if (m.hint?.scope === scope) patch({ hint: null });
        },
        ToggleBuffs: ({ scope }) => {
          const open = m.expandedBuffs.includes(scope);
          patch({
            expandedBuffs: open ? m.expandedBuffs.filter((item) => item !== scope) : [...m.expandedBuffs, scope],
          });
        },
        PositionHint: (position) => {
          if (m.hint?.scope !== position.scope) return handleAssistant(position);
          patch({ hint: { ...m.hint, left: position.left, bottom: position.bottom } });
        },
      },
      (forwarded) => handleAssistant(forwarded),
    );
  }

  const listenerOptions = signal ? { signal } : undefined;
  const compactMedia = window.matchMedia(COMPACT_ROSTER_QUERY);
  const narrowMedia = window.matchMedia(NARROW_ROSTER_QUERY);

  function syncViewportMedia(): void {
    const current = get();
    const compact = compactMedia.matches;
    const narrow = narrowMedia.matches;
    const picker = current.open ? current.picker : !compact;

    if (current.compact !== compact || current.narrow !== narrow || current.picker !== picker) {
      patch({ compact, narrow, picker });
    }
  }

  syncViewportMedia();

  compactMedia.addEventListener("change", (event) => patch({ compact: event.matches, picker: !event.matches }), listenerOptions);
  narrowMedia.addEventListener("change", (event) => {
    closeAssistant();
    patch({ narrow: event.matches });
  }, listenerOptions);
  window.addEventListener("beforeunload", (event) => {
    if (get().dirty) event.preventDefault();
  }, listenerOptions);

  return {
    clear,
    back,
    open,
    message,
    handle,
    view: (h: Tags, m: Board) => rosterView(h, m, assistantModule ? assistantModule.assistantView : assistantDock),
    create: () => leave(createRaid),
    closeAssistant,
    setAccess(canManage: boolean) {
      if (!canManage && get().open) clear();
    },
  };
}
