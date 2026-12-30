import {
  DUNGEON_DURATIONS,
  DUNGEON_DURATION_MINUTES,
  DUNGEON_REMINDER_MINUTES,
  RAID_ROLE_DEFAULTS,
  RAID_DURATION_MINUTES,
} from "@tiger/core/contracts";
import { Html } from "effect/ui/html";
import {
  eventCurrentDate,
  eventEditorStart,
  calendarDates,
  eventInstant,
  eventTimeParts,
  eventTimeValue,
  eventGuildTime,
  eventChannelName,
  eventMonthLabel,
  formatCalendarDate,
  type GuildEvent,
} from "../lib/events.ts";
import {
  ref,
  weekdays,
  click,
  control,
  status,
  hidden,
  eventAction,
  type Tags,
  type Model,
  type Fields,
} from "./events-model.ts";
import { Button } from "effect/ui/kit";

const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;

function roles({ tank, healer, dps }: { tank: number; healer: number; dps: number }) {
  return { raidTank: String(tank), raidHealer: String(healer), raidDps: String(dps) };
}

export function newFields(event: GuildEvent | null, kind: string): Fields {
  const start = eventEditorStart(event, zone, new Date().toISOString());
  const parts = eventTimeParts(start.localTime.slice(11));
  const saved = (id: string) => event?.options.find((option) => option.id === id)?.capacity ?? 0;
  const minutes = event ? (Date.parse(event.endsAt) - Date.parse(event.startsAt)) / 60000 : DUNGEON_DURATION_MINUTES;

  return {
    kind: event?.kind ?? kind,
    title: event?.title ?? "",
    description: event?.description ?? "",
    startDate: start.localTime.slice(0, 10),
    startHour: parts.hour,
    startMinute: parts.minute,
    startPeriod: parts.period,
    durationMinutes: String(minutes),
    savedDuration: DUNGEON_DURATIONS.some((choice) => choice.minutes === minutes) ? "" : String(minutes),
    capacity: event?.kind === "battleground" && event.capacity !== null ? String(event.capacity) : "",
    raidSize: String(event?.kind === "raid" && !event.unofficial ? (event.capacity ?? 20) : 20),
    raidSizeNumber: String(event?.unofficial ? (event.capacity ?? 10) : 10),
    ...roles(
      event?.kind === "raid" ? { tank: saved("tank"), healer: saved("healer"), dps: saved("dps") } : RAID_ROLE_DEFAULTS[20],
    ),
    optional: event?.optional ?? false,
    reminder: event?.reminderMinutes.includes(DUNGEON_REMINDER_MINUTES) ?? true,
    repeatWeekly: false,
    repeatUntil: "",
  };
}

export function changeField(fields: Fields, name: string, value: string): Fields {
  const next = { ...fields, [name]: value };

  if (name === "kind")
    return { ...next, durationMinutes: String(value === "raid" ? RAID_DURATION_MINUTES : DUNGEON_DURATION_MINUTES) };
  const size = Number(value);

  if (name === "raidSize" && (size === 10 || size === 20 || size === 40)) return { ...next, ...roles(RAID_ROLE_DEFAULTS[size]) };

  return next;
}

const FIELD_KEYS: readonly (keyof Fields)[] = [
  "kind",
  "title",
  "description",
  "startDate",
  "startHour",
  "startMinute",
  "startPeriod",
  "durationMinutes",
  "savedDuration",
  "capacity",
  "raidSize",
  "raidSizeNumber",
  "raidTank",
  "raidHealer",
  "raidDps",
  "repeatUntil",
  "repeatWeekly",
  "optional",
  "reminder",
];

export function editorDirty(current: Fields, baseline: Fields | null): boolean {
  if (baseline === null) return false;

  return FIELD_KEYS.some((key) => current[key] !== baseline[key]);
}

export interface EditorValidation {
  readonly message: string;
  readonly invalid: readonly string[];
  readonly focus: string;
}

const RAID_ROLE_FIELDS = ["raidTank", "raidHealer", "raidDps"] as const;

function validRoleCount(raw: string): boolean {
  if (raw.trim() === "") return false;
  const value = Number(raw);

  return Number.isInteger(value) && value >= 1 && value <= 40;
}

export function validateEditor(
  fields: Fields,
  editing: GuildEvent | null,
  viewerTimeZone: string,
  touchedField = "",
): EditorValidation | null {
  const value = (name: keyof Fields) => String(fields[name]).trim();
  const timeZone = editing?.timeZone ?? viewerTimeZone;
  const runKind = editing?.kind ?? fields.kind;

  if (value("title") === "") {
    return { message: "Enter a name for this run.", invalid: ["title"], focus: "title" };
  }

  if (value("startDate") === "") {
    return { message: "Choose a start date.", invalid: ["startDate"], focus: "date-toggle" };
  }

  const startTime = eventTimeValue(value("startHour"), value("startMinute"), value("startPeriod"));

  if (startTime === null) {
    const hourNum = Number(value("startHour"));
    const minuteNum = Number(value("startMinute"));
    const badHour = !/^\d{1,2}$/u.test(value("startHour")) || hourNum < 1 || hourNum > 12;
    const badMinute = !/^\d{1,2}$/u.test(value("startMinute")) || minuteNum < 0 || minuteNum > 59;
    const invalid = [...(badHour ? ["startHour"] : []), ...(badMinute ? ["startMinute"] : [])];
    const target = invalid[0] ?? "startHour";

    return {
      message: "Enter an hour from 1 to 12, a minute from 00 to 59, and AM or PM.",
      invalid: invalid.length > 0 ? invalid : ["startHour", "startMinute"],
      focus: target,
    };
  }

  try {
    eventInstant(`${value("startDate")}T${startTime}`, timeZone);
  } catch {
    return {
      message: "Check the start date and time. A clock change can make a local time missing or repeated.",
      invalid: ["startHour", "startMinute"],
      focus: "startHour",
    };
  }

  const minutes = Number(value("durationMinutes"));

  if (!Number.isFinite(minutes) || minutes <= 0) {
    return { message: "Choose a duration.", invalid: ["durationMinutes"], focus: "durationMinutes" };
  }

  const capacityText = runKind === "battleground" ? value("capacity") : "";
  const capacity = capacityText === "" ? null : Number(capacityText);

  if (runKind === "battleground" && capacity !== null && (!Number.isInteger(capacity) || capacity < 1 || capacity > 40)) {
    return {
      message: "Choose 1 to 40 player places, or leave the limit empty.",
      invalid: ["capacity"],
      focus: "capacity",
    };
  }

  const memberGroup = editing?.unofficial === true;

  if (runKind === "raid") {
    const size = Number(memberGroup ? fields.raidSizeNumber : fields.raidSize);

    if (memberGroup && !(Number.isInteger(size) && size >= 10 && size <= 40)) {
      return {
        message: "Choose a group size from 10 to 40 players.",
        invalid: ["raidSizeNumber"],
        focus: "raidSizeNumber",
      };
    }

    if (!memberGroup) {
      const badRoles = RAID_ROLE_FIELDS.filter((field) => !validRoleCount(fields[field]));
      const total = Number(fields.raidTank) + Number(fields.raidHealer) + Number(fields.raidDps);

      if (badRoles.length > 0 || total !== size) {
        const offending =
          badRoles.length > 0
            ? badRoles
            : RAID_ROLE_FIELDS.some((field) => field === touchedField)
              ? [touchedField]
              : [...RAID_ROLE_FIELDS];

        const summary =
          badRoles.length === 0 && Number.isFinite(total)
            ? `${total} places for a ${size}-player raid. ${total > size ? `Take away ${total - size}.` : `Add ${size - total}.`}`
            : `The tank, healer and damage places must add up to ${size}.`;

        return { message: summary, invalid: offending, focus: offending[0] ?? "raidTank" };
      }
    }
  }

  return null;
}

function guildTime(f: Fields, timeZone: string) {
  const time = eventTimeValue(f.startHour, f.startMinute, f.startPeriod);

  try {
    return time === null || !f.startDate
      ? "Enter a date and time to see guild Central Time."
      : `Guild time · ${eventGuildTime(`${f.startDate}T${time}`, timeZone)}.`;
  } catch {
    return "This local time is missing or repeated because of a clock change. Choose another time.";
  }
}

type TextField = { [K in keyof Fields]: Fields[K] extends string ? K : never }[keyof Fields];

function input(h: Tags, f: Fields, name: TextField, invalid = false) {
  return h.input
    .ref(Html.ref(name, "input"))
    .attrs({ name, "aria-invalid": invalid ? "true" : undefined })
    .value(f[name])
    .on("input", ({ value }) => eventAction.Field({ name, value }));
}

function select(h: Tags, f: Fields, name: TextField, invalid = false) {
  return h.select
    .ref(Html.ref(name, "select"))
    .attrs({ name, "aria-invalid": invalid ? "true" : undefined })
    .value(f[name])
    .on("change", ({ value }) => eventAction.Field({ name, value }));
}

function check(h: Tags, f: Fields, name: "optional" | "reminder" | "repeatWeekly") {
  return h.input
    .ref(Html.ref(name, "input"))
    .attrs({ type: "checkbox", name })
    .checked(f[name])
    .on("change", ({ checked }) => eventAction.Check({ name, checked }));
}

function keyStep(key: string): number {
  if (key === "ArrowLeft") return -1;

  if (key === "ArrowRight") return 1;

  if (key === "ArrowUp") return -7;

  return key === "ArrowDown" ? 7 : 0;
}

function dateGrid(h: Tags, { month, selected, focus }: { month: string; selected: string; focus: string }, working: boolean) {
  const dates = calendarDates(month);
  const tabDate = dates.some((day) => day.date === focus) ? focus : `${month}-01`;
  const today = eventCurrentDate(zone);

  return h.div
    .class("events-date-grid")
    .attrs({ "data-date-grid": "", role: "group", "aria-label": "Choose start date" })
    .children(
      weekdays.map((day) => h.span(day)),
      dates.map(({ date, inMonth }) =>
        Button(h, { props: { disabled: working }, onPress: eventAction.PickDate({ date }) })
          .key(date)
          .ref(ref("date-" + date))
          .attrs({
            "aria-label": formatCalendarDate(date, { dateStyle: "full" }),
            "aria-pressed": date === selected ? "true" : "false",
            tabindex: date === tabDate ? "0" : "-1",
            "data-date": date,
            "data-outside": String(!inMonth),
            "data-today": String(date === today),
          })
          .on(
            "keydown",
            ({ key }) => {
              const days = keyStep(key);

              return days === 0 ? undefined : eventAction.MoveDate({ date, days });
            },
            { preventDefault: true },
          )
          .children(String(Number(date.slice(-2)))),
      ),
    );
}

function clock(h: Tags, f: Fields, m: Model) {
  const timeZone = m.editing?.timeZone ?? zone;

  const period = (value: string) =>
    h.label(
      h.input
        .ref(Html.ref("startPeriod" + value, "input"))
        .attrs({ type: "radio", name: "startPeriod", "data-start-period": "", value, "aria-label": value, required: "" })
        .checked(f.startPeriod === value)
        .on("change", eventAction.Field({ name: "startPeriod", value })),
      h.span(value),
    );

  const time = (name: "startHour" | "startMinute") =>
    input(h, f, name, m.editorInvalid.includes(name))
      .attrs({ type: "number", step: "1", inputmode: "numeric", required: "" })
      .on("focus", eventAction.SelectTime({ name }))
      .on("click", eventAction.SelectTime({ name }));

  const month = (step: 1 | -1) =>
    h.button
      .disabled(m.working)
      .attrs({
        type: "button",
        "aria-label": (step === 1 ? "Next" : "Previous") + " month for start date",
      })
      .on("click", eventAction.DateMonth({ step }))
      .children(step === 1 ? "Next" : "Previous");

  return [
    h.div.class("events-fields events-start-fields").children(
      h.div.class("events-date-field").children(
        h.span.id("start-date-label").children("Date"),
        input(h, f, "startDate").attrs({ type: "hidden", "data-start-date": "" }),
        control(h, "date-toggle", m.working)
          .class("events-date-trigger")
          .attrs({
            "aria-labelledby": "start-date-label start-date-value",
            "aria-controls": "start-date-calendar",
            "aria-expanded": m.picker ? "true" : "false",
          })
          .children(
            h.span
              .id("start-date-value")
              .children(
                f.startDate
                  ? formatCalendarDate(f.startDate, { dateStyle: "medium" })
                  : "Choose a date",
              ),
            h.span.class("events-chevron").attr("aria-hidden", "true"),
          ),
      ),
      h.fieldset
        .class("events-clock")
        .attr("aria-describedby", "event-editor-zone")
        .children(
          h.legend("Time"),
          h.div
            .class("events-clock-fields")
            .children(
              time("startHour").attrs({ "data-start-time": "", min: "1", max: "12", "aria-label": "Start hour" }),
              h.span.class("events-clock-separator").attr("aria-hidden", "true").children(":"),
              time("startMinute")
                .attrs({ "data-start-minute": "", min: "0", max: "59", "aria-label": "Start minute" })
                .on("blur", click("pad-minute")),
              h.div.class("events-clock-period").children(period("AM"), period("PM")),
            ),
        ),
    ),
    h.div
      .id("start-date-calendar")
      .class("events-date-picker")
      .attrs({ "data-date-picker": "", hidden: hidden(!m.picker) })
      .children(
        h.div
          .class("events-month")
          .children(month(-1), h.h3.attr("data-date-month-label", "").children(eventMonthLabel(m.dateMonth)), month(1)),
        h.div
          .children(m.picker && dateGrid(h, { month: m.dateMonth, selected: f.startDate, focus: m.dateFocus }, m.working)),
      ),
    h.div.class("events-time-help").children(
      h.p
        .class("events-help")
        .id("event-editor-zone")
        .children(timeZone === zone ? "Use your local time." : `Use the saved time zone (${timeZone}).`),
      h.p
        .class("events-help")
        .attrs({ "data-guild-time": "", role: "status", "aria-live": "polite" })
        .children(guildTime(f, timeZone)),
    ),
  ];
}

function raidFields(h: Tags, m: Model, f: Fields) {
  const memberGroup = m.editing?.unofficial === true;
  const size = Number(memberGroup ? f.raidSizeNumber : f.raidSize);
  const total = Number(f.raidTank) + Number(f.raidHealer) + Number(f.raidDps);
  const raid = f.kind === "raid";
  const allRolesValid = RAID_ROLE_FIELDS.every((name) => validRoleCount(f[name]));
  const totalMismatch = !memberGroup && (!allRolesValid || total !== size);
  const touchedRole = RAID_ROLE_FIELDS.some((name) => name === m.editorTouched);

  const roleInvalid = (name: (typeof RAID_ROLE_FIELDS)[number]) =>
    m.editorInvalid.includes(name) ||
    (totalMismatch && (!validRoleCount(f[name]) || (touchedRole ? m.editorTouched === name : true)));

  const role = (label: string, name: (typeof RAID_ROLE_FIELDS)[number]) =>
    h.label(
      label,
      input(h, f, name, roleInvalid(name))
        .disabled(memberGroup)
        .attrs({ type: "number", min: "1", max: "40", step: "1", inputmode: "numeric", required: "" }),
    );

  const totalMessage = () => {
    if (!totalMismatch) return `${total} of ${size} places are assigned.`;

    if (allRolesValid && Number.isFinite(total)) {
      return `${total} places for a ${size}-player raid. ${total > size ? `Take away ${total - size}.` : `Add ${size - total}.`}`;
    }

    return `The tank, healer and damage places must add up to ${size}.`;
  };

  return h.fieldset
    .class("events-raid")
    .attrs({ "data-raid-fields": "", hidden: hidden(!raid) })
    .disabled(!raid)
    .children(
      h.legend("Raid group"),
      h.label.attrs({ "data-official-size-field": "", hidden: hidden(memberGroup) }).children(
        "Raid size",
        select(h, f, "raidSize")
          .attr("data-raid-size", "")
          .disabled(memberGroup)
          .children(Object.keys(RAID_ROLE_DEFAULTS).map((value) => h.option.attr("value", value).children(value + " players"))),
      ),
      h.label
        .attrs({ "data-member-size-field": "", hidden: hidden(!memberGroup) })
        .children(
          "Group size (10 to 40 players)",
          input(h, f, "raidSizeNumber", m.editorInvalid.includes("raidSizeNumber"))
            .disabled(!memberGroup)
            .attrs({ "data-raid-size-number": "", type: "number", min: "10", max: "40", step: "1", inputmode: "numeric" }),
        ),
      !memberGroup &&
        h.div
          .class("events-raid-roles")
          .children(role("Tanks", "raidTank"), role("Healers", "raidHealer"), role("Damage", "raidDps")),
      h.p
        .class(totalMismatch ? "events-inline-error" : "events-help")
        .attrs({
          "data-raid-total": "",
          "data-error": totalMismatch ? "true" : undefined,
          role: "status",
          "aria-live": "polite",
          hidden: hidden(memberGroup),
        })
        .children(totalMessage()),
      h.label
        .class("events-checkbox")
        .attrs({ "data-optional-field": "", hidden: hidden(memberGroup) })
        .children(check(h, f, "optional").attr("data-optional", ""), "Optional run"),
      h.label
        .class("events-checkbox")
        .attrs({ "data-repeat-field": "", hidden: hidden(!!m.editing) })
        .children(check(h, f, "repeatWeekly").attr("data-repeat-weekly", ""), "Repeat weekly"),
      h.label
        .attrs({ "data-repeat-until": "", hidden: hidden(!!m.editing || !f.repeatWeekly) })
        .children(
          h.span("Last date ", h.span.class("events-optional").children("(optional)")),
          input(h, f, "repeatUntil").attr("type", "date"),
        ),
    );
}

function formLabel(kind: Fields["kind"]): string {
  if (kind === "dungeon") return "Dungeon";

  if (kind === "battleground") return "Battleground";

  return kind === "raid" ? "Raid" : "Event";
}

function postSummary(f: Fields, memberGroup: boolean): string {
  if (memberGroup) return `Posts in #optional-raids as a member raid group. ${Number(f.raidSizeNumber)} players.`;

  if (f.kind === "raid" && f.optional) return "Optional raids post in #optional-raids.";

  if (f.kind === "dungeon") return "1 tank, 1 healer and 3 DPS.";

  if (f.kind === "battleground") return "All roles share one waiting list.";

  return f.kind === "raid" ? "Confirm the roster in Discord before it posts in #official-raids." : "The channel and signup options stay the same.";
}

export function editorView(h: Tags, m: Model, f: Fields) {
  const { editing, session, working } = m;
  const legacy = f.kind === "general";
  const raid = f.kind === "raid";
  const memberGroup = editing?.unofficial === true;
  const label = formLabel(f.kind);

  const summary = postSummary(f, memberGroup);

  const saveLabel = () => {
    if (editing) return "Save changes";

    if (!raid) return `Post run in ${eventChannelName(f.kind)}`;

    return session?.canManageRosters ? "Save and open roster" : "Save raid";
  };

  const save = saveLabel();

  const escapeAction = m.picker ? click("date-toggle") : m.editorDiscard ? click("discard-no") : click("close-editor");

  const kindOption = (value: string, text: string, hide = false, extra?: Record<string, string | undefined>) =>
    h.button
      .disabled(working || !!editing || (value === "raid" && !session?.canManage))
      .attrs({
        type: "button",
        name: "kind",
        value,
        "aria-pressed": f.kind === value ? "true" : "false",
        hidden: hidden(hide),
        ...extra,
      })
      .on("click", eventAction.Field({ name: "kind", value }))
      .children(text);

  return h.dialog
    .key("editor")
    .class("events-dialog events-editor")
    .attrs({ "data-editor": "", "aria-labelledby": "editor-title" })
    .modal(true)
    .on("cancel", escapeAction)
    .on("close", click("close-editor"))
    .on("keydown", ({ key }) => (key === "Escape" ? escapeAction : undefined), { preventDefault: true })
    .children(
      h.div
        .class("events-dialog-head")
        .children(
          h.h2.id("editor-title").children(!editing ? "Organize a run" : legacy ? "Edit event" : "Edit run"),
          control(h, "close-editor", working).attr("aria-label", "Close form").children("Close"),
        ),
      h.form
        .attrs({ "data-event-form": "", novalidate: "" })
        .on("submit", click("save"))
        .children(
          h.div.class("events-form-fields").children(
            h.div.class("events-form-column").children(
              h.div.class("events-kind-field").attr("data-kind-field", "").children(
                h.span.id("editor-kind-label").class("events-field-label").children("What is it?"),
                h.div
                  .class("events-kind-group")
                  .attrs({ role: "group", "aria-labelledby": "editor-kind-label" })
                  .children(
                    legacy
                      ? kindOption("general", "Guild event")
                      : [
                          kindOption("dungeon", "Dungeon"),
                          kindOption("battleground", "Battleground"),
                          kindOption("raid", memberGroup ? "Member raid group" : "Raid", !session?.canManage, {
                            "data-raid-kind": "",
                          }),
                        ],
                  ),
              ),
              h.p.class("events-help").attr("data-run-summary", "").children(summary),
              h.label(
                h.span.attr("data-name-label", "").children(legacy ? "Event name" : memberGroup ? "Raid group" : label),
                input(h, f, "title", m.editorInvalid.includes("title")).attrs({
                  "data-name-input": "",
                  required: "",
                  maxlength: "120",
                  autocomplete: "off",
                  placeholder: label + " name",
                }),
              ),
              clock(h, f, m),
              h.label(
                "Duration",
                select(h, f, "durationMinutes", m.editorInvalid.includes("durationMinutes")).children(
                  DUNGEON_DURATIONS.map((choice) => h.option.attr("value", String(choice.minutes)).children(choice.label)),
                  f.savedDuration &&
                    h.option
                      .attrs({ "data-saved-duration": "", value: f.savedDuration })
                      .children(f.savedDuration + " minutes (saved)"),
                ),
              ),
            ),
            h.div.class("events-form-column").children(
              h.label.attrs({ "data-capacity-field": "", hidden: hidden(f.kind !== "battleground") }).children(
                h.span("Player places ", h.span.class("events-optional").children("(optional)")),
                input(h, f, "capacity", m.editorInvalid.includes("capacity"))
                  .disabled(f.kind !== "battleground")
                  .attrs({ "data-capacity": "", type: "number", min: "1", max: "40", step: "1", placeholder: "No limit" }),
              ),
              raidFields(h, m, f),
              h.label(
                h.span("Notes ", h.span.class("events-optional").children("(optional)")),
                h.textarea
                  .ref(Html.ref("description", "textarea"))
                  .attrs({
                    name: "description",
                    maxlength: "2000",
                    rows: "2",
                    placeholder: "What should the group bring or know?",
                  })
                  .value(f.description)
                  .on("input", ({ value }) => eventAction.Field({ name: "description", value })),
              ),
              h.label
                .class("events-checkbox")
                .attrs({ "data-reminder-field": "", hidden: hidden(legacy) })
                .children(check(h, f, "reminder"), `Remind the group ${DUNGEON_REMINDER_MINUTES} minutes before the start`),
            ),
          ),
          h.footer.class("events-form-footer").children(
            m.editorDiscard
              ? h.div.class("events-discard-confirm").attrs({ "data-discard-confirm": "", role: "alert" }).children(
                  h.p.class("events-inline-error").children("Discard changes? Your entries will not be saved."),
                  h.div
                    .class("events-actions")
                    .children(
                      control(h, "discard-yes", working).class("events-secondary").children("Discard changes"),
                      control(h, "discard-no", working).class("events-primary").children("Keep editing"),
                    ),
                )
              : [
                  status(h, m, "editorNotice"),
                  h.div
                    .class("events-actions")
                    .children(
                      h.button
                        .class("events-quiet")
                        .disabled(working)
                        .attrs({ type: "button", "data-discard": "" })
                        .on("click", click("close-editor"))
                        .children("Discard"),
                      h.button
                        .class("events-primary")
                        .disabled(working)
                        .attrs({ type: "submit", "data-save": "" })
                        .children(save),
                    ),
                ],
          ),
        ),
    );
}
