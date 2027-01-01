import type * as Data from "effect/Data";
import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { eventGoogleCalendarsSchema, eventGoogleStatusSchema, eventSessionSchema, guildEventSchema } from "../lib/events.ts";
import { initialRoster, rosterModel, rosterActions } from "./roster-model.ts";

const text = Schema.String;

const flag = Schema.Boolean;

const period = Schema.Literals(["upcoming", "past", "drafts", "scheduled"]);

const view = Schema.Literals(["list", "calendar"]);

const kind = Schema.Literals(["all", "dungeon", "battleground", "raid"]);

const eventArea = Schema.Literals(["agenda", "calendar-grid", "day-runs", "my-runs-list", "compact-run"]);

const accessState = Schema.Literals(["loading", "ready", "expired", "denied", "failed"]);

const notice = Schema.Struct({ message: text, failed: flag });

const fields = Schema.Struct({
  kind: text,
  title: text,
  description: text,
  startDate: text,
  startHour: text,
  startMinute: text,
  startPeriod: text,
  durationMinutes: text,
  savedDuration: text,
  capacity: text,
  raidSize: text,
  raidSizeNumber: text,
  raidTank: text,
  raidHealer: text,
  raidDps: text,
  repeatUntil: text,
  repeatWeekly: flag,
  optional: flag,
  reminder: flag,
});

export type Fields = typeof fields.Type;

const model = Schema.Struct({
  session: Schema.NullOr(eventSessionSchema),
  events: Schema.Array(guildEventSchema),
  selected: Schema.NullOr(guildEventSchema),
  editing: Schema.NullOr(guildEventSchema),
  period,
  displayedPeriod: period,
  view,
  kind,
  calendarDay: text,
  month: text,
  showAll: flag,
  now: text,
  activeIds: Schema.Array(text),
  upcomingIds: Schema.Array(text),
  more: flag,
  upcomingMore: flag,
  loaded: flag,
  opener: Schema.NullOr(eventArea),
  working: flag,
  progress: text,
  access: accessState,
  browse: flag,
  height: Schema.Number,
  top: Schema.Number,
  activity: flag,
  notice,
  detailNotice: notice,
  googleNotice: notice,
  editorNotice: notice,
  pageNotice: notice,
  editor: Schema.NullOr(fields),
  editorDiscard: flag,
  editorInvalid: Schema.Array(text),
  editorTouched: text,
  dateMonth: text,
  dateFocus: text,
  picker: flag,
  google: Schema.NullOr(eventGoogleStatusSchema),
  calendars: eventGoogleCalendarsSchema.fields.calendars,
  calendarsLoading: flag,
  autoCalendar: text,
  eventCalendar: text,
  link: text,
  settings: flag,
  cancelChoice: Schema.NullOr(Schema.Struct({ id: text, version: Schema.Number, series: flag })),
  retryPublish: flag,
  retryCancel: flag,
  withdrawn: flag,
  detailTime: text,
  board: rosterModel,
});

export type Model = typeof model.Type;

export const eventsModel = model;

export const blank = { message: "", failed: false };

export function initialModel(activity: boolean, month: string): Model {
  return {
    session: null,
    events: [],
    selected: null,
    editing: null,
    editor: null,
    editorDiscard: false,
    editorInvalid: [],
    editorTouched: "",
    period: "upcoming",
    displayedPeriod: "upcoming",
    view: "list",
    kind: "all",
    calendarDay: "",
    month,
    showAll: false,
    now: new Date().toISOString(),
    activeIds: [],
    upcomingIds: [],
    more: false,
    upcomingMore: false,
    loaded: false,
    opener: null,
    working: false,
    progress: "",
    access: "loading",
    browse: true,
    height: 0,
    top: 0,
    activity,
    notice: { message: "Loading runs.", failed: false },
    detailNotice: blank,
    editorNotice: blank,
    pageNotice: blank,
    googleNotice: blank,
    dateMonth: month,
    dateFocus: "",
    picker: false,
    google: null,
    calendars: [],
    calendarsLoading: false,
    autoCalendar: "",
    eventCalendar: "",
    link: "",
    settings: false,
    cancelChoice: null,
    retryPublish: false,
    retryCancel: false,
    withdrawn: false,
    detailTime: "",
    board: initialRoster(),
  };
}

export const eventAction = UiSchema.TaggedEnum({
  ...rosterActions,
  Replace: { model },
  Focus: { name: text, preventScroll: flag },
  SelectTime: { name: text },
  Scroll: { name: text, start: flag },
  Done: {},
  Open: { id: text, area: eventArea },
  ShowAll: {},
  Month: { step: Schema.Literals([-1, 0, 1]) },
  SelectDay: { date: text },
  Signup: { optionId: Schema.NullOr(text) },
  PickDate: { date: text },
  MoveDate: { date: text, days: Schema.Number },
  Period: { period },
  View: { view },
  Kind: { kind },
  Browse: { open: flag },
  Settings: { open: flag },
  Calendar: { forEvent: flag, value: text },
  Field: { name: text, value: text },
  Check: { name: text, checked: flag },
  DateMonth: { step: Schema.Literals([-1, 1]) },
  Click: {
    name: Schema.Literals([
      "create",
      "edit",
      "close-editor",
      "discard-yes",
      "discard-no",
      "close-detail",
      "save",
      "date-toggle",
      "pad-minute",
      "refresh",
      "load-more",
      "publish",
      "cancel-event",
      "cancel-series",
      "cancel-yes",
      "cancel-no",
      "logout",
      "retry-access",
      "website-link",
      "google-refresh",
      "google-connect",
      "google-disconnect",
      "google-auto-save",
      "google-auto-disable",
      "google-sync",
      "rosters-open",
      "plan-raid",
      "roster-create",
    ]),
  },
});

export type EventAction = typeof eventAction.Type;

export type Tags = Html.H<EventAction>;

export type Click = Data.TaggedEnum.Value<EventAction, "Click">["name"];

export const boardAction = (name: Data.TaggedEnum.Value<EventAction, "Board">["name"]) => eventAction.Board({ name });

export const click = (name: Click) => eventAction.Click({ name });

export const ref = (name: string) => Html.ref(name, "button");

export function control(h: Tags, name: Click, disabled: boolean) {
  return h.button
    .attr("type", "button")
    .attr("data-" + name, "")
    .disabled(disabled)
    .ref(ref(name))
    .on("click", click(name));
}

export const hidden = (value: boolean) => (value ? "" : undefined);

export type Notice = "notice" | "editorNotice" | "detailNotice" | "googleNotice" | "pageNotice";

export function status(h: Tags, model: Model, name: Notice) {
  const { message, failed } = model[name];
  const attribute = "data-" + name.replace("Notice", "-notice");

  return h.p
    .class(name === "pageNotice" ? "events-help" : "events-notice")
    .attr(attribute, "")
    .attrs({
      role: "status",
      "aria-live": "polite",
      "data-error": String(failed),
      "data-busy": model.progress === name ? "true" : undefined,
    })
    .children(message);
}

export const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
