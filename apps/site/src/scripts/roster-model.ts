import * as Schema from "effect/Schema";

export const raidSchema = Schema.Struct({
  id: Schema.Finite,
  eventId: Schema.optional(Schema.NullOr(Schema.String)),
  title: Schema.String,
  startsAt: Schema.String,
  size: Schema.Finite,
  optional: Schema.Boolean,
  crew: Schema.NullOr(Schema.Literals(["onyx", "amber"])),
  draft: Schema.Boolean,
  confirmed: Schema.Boolean,
});

export const playerSchema = Schema.Struct({
  id: Schema.Finite,
  name: Schema.String,
  class: Schema.String,
  spec: Schema.NullOr(Schema.String),
  role: Schema.String,
  crew: Schema.NullOr(Schema.String),
  rank: Schema.String,
  state: Schema.NullOr(Schema.String),
  blocked: Schema.NullOr(Schema.String),
});

export const seatSchema = Schema.Struct({
  id: Schema.Finite,
  group: Schema.NullOr(Schema.Finite),
  role: Schema.String,
});

const proposedSeatSchema = Schema.Struct({
  ...seatSchema.fields,
  role: Schema.Literals(["tank", "healer", "melee", "ranged"]),
});

export const assistantReplySchema = Schema.Struct({
  sections: Schema.optional(Schema.Json),
  card: Schema.optional(Schema.Literals(["RaidReadiness", "GroupComparison"])),
  reply: Schema.String,
  seats: Schema.optional(Schema.Array(proposedSeatSchema)),
});

export const rosterSchema = Schema.Struct({
  revision: Schema.String,
  needsProposal: Schema.Boolean,
  players: Schema.Array(playerSchema),
  seats: Schema.Array(seatSchema),
  source: Schema.Literals(["draft", "confirmed", "signups"]),
});

export const listSchema = Schema.Struct({ raids: Schema.Array(raidSchema) });

export const okSchema = Schema.Struct({ ok: Schema.Literal(true) });

export type Raid = typeof raidSchema.Type;

export type Roster = typeof rosterSchema.Type;

export type Seat = typeof seatSchema.Type;

const text = Schema.String;

const flag = Schema.Boolean;

const id = Schema.Number;

const group = Schema.NullOr(id);

const seats = Schema.Array(seatSchema);

const snapshot = Schema.Struct({
  id,
  title: text,
  revision: text,
  size: id,
  optional: flag,
  dirty: flag,
  seats,
  players: Schema.Array(playerSchema),
});

const reportSection = Schema.Struct({
  type: Schema.Literals(["Metrics", "Groups", "Players", "Buffs", "Checklist", "Options", "Note"]),
  title: text,
  rows: Schema.Array(Schema.Struct({ label: text, value: text })),
});

const entry = Schema.Struct({
  question: text,
  stopped: flag,
  answer: Schema.NullOr(text),
  sections: Schema.Array(reportSection),
  card: Schema.NullOr(Schema.Literals(["RaidReadiness", "GroupComparison"])),
  snapshot: Schema.NullOr(snapshot),
  next: Schema.NullOr(seats),
  action: Schema.NullOr(Schema.Literals(["apply", "undo", "undone"])),
});

const chat = Schema.Struct({
  open: flag,
  busy: flag,
  status: text,
  retry: flag,
  input: text,
  partial: text,
  latest: flag,
  entries: Schema.Array(entry),
  changed: Schema.Array(id),
  height: id,
  scroll: id,
});

export type Chat = typeof chat.Type;

export type Entry = typeof entry.Type;

export const emptyChat: Chat = {
  open: false,
  busy: false,
  status: "",
  retry: false,
  input: "",
  partial: "",
  latest: false,
  entries: [],
  changed: [],
  height: 0,
  scroll: 0,
};

export const filters = Schema.Struct({ query: text, role: text, crew: text, signup: text, className: text, showBlocked: flag });

export const emptyFilters: typeof filters.Type = { query: "", role: "", crew: "", signup: "", className: "", showBlocked: false };

export const rosterModel = Schema.Struct({
  open: flag,
  loading: flag,
  saving: flag,
  dirty: flag,
  choices: flag,
  picker: flag,
  narrow: flag,
  compact: flag,
  raids: Schema.Array(raidSchema),
  raid: Schema.NullOr(raidSchema),
  roster: Schema.NullOr(rosterSchema),
  seats,
  selected: group,
  jump: group,
  drag: text,
  message: text,
  filters,
  chat,
  prompt: Schema.NullOr(Schema.Struct({ question: text, action: text })),
  hint: Schema.NullOr(Schema.Struct({ scope: text, hint: text, left: id, bottom: id })),
  expandedBuffs: Schema.Array(text),
});

export type Board = typeof rosterModel.Type;

export const COMPACT_ROSTER_QUERY = "(max-width: 48.999rem)";

export const NARROW_ROSTER_QUERY = "(width < 68rem)";

export function initialRoster(): Board {
  const compact = globalThis.window?.matchMedia(COMPACT_ROSTER_QUERY).matches ?? false;

  return {
    open: false,
    loading: false,
    saving: false,
    dirty: false,
    choices: false,
    picker: !compact,
    compact,
    narrow: globalThis.window?.matchMedia(NARROW_ROSTER_QUERY).matches ?? false,
    raids: [],
    raid: null,
    roster: null,
    seats: [],
    selected: null,
    jump: null,
    drag: "",
    message: "",
    filters: emptyFilters,
    chat: emptyChat,
    prompt: null,
    hint: null,
    expandedBuffs: [],
  };
}

export const chatMeasure = Schema.Literals(["resize", "scroll", "end", "reply"]);

export const rosterActions = {
  Board: {
    name: Schema.Literals([
      "save",
      "back",
      "raids",
      "close-raids",
      "accept",
      "keep",
      "open-assistant",
      "close-assistant",
      "latest",
      "send",
      "retry",
      "stop",
      "optimize",
    ]),
  },
  ChooseRaid: { id },
  Player: { id },
  Remove: { id },
  Role: { id, role: text },
  Place: { group, id: group, swap: group },
  Jump: { group: id, focus: flag },
  Drag: { target: text },
  Filter: { filters },
  Picker: { open: flag },
  Hint: { scope: text, hint: text, index: id },
  ToggleBuffs: { scope: text },
  MeasureHint: { scope: text, index: id },
  PositionHint: { scope: text, left: id, bottom: id },
  MeasureChat: { target: chatMeasure },
  ChatHeight: { height: id },
  ChatScroll: { scroll: id, latest: flag },
  Backdrop: { x: id },
  Conversation: { input: text },
  Prompt: { text },
  Change: { index: id },
};
