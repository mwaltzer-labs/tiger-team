import { dungeonSignupAction, dungeonSignupLabel, eventRoster } from "@tiger/core/contracts";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { Renderer } from "effect/ui";
import { BrowserHost, Html, HtmlCommand } from "effect/ui/html";
import { Button } from "effect/ui/kit";
import {
  calendarDates,
  calendarRuns,
  eventCanManage,
  eventChannelName,
  eventDate,
  eventHeld,
  eventSettingsText,
  formatCalendarDate,
  memberEvents,
  scheduleEvents,
  eventDayWord,
  eventHasRoles,
  eventMonthLabel,
  eventSignupClosed,
  eventStateLabel,
  organizerName,
  type EventMembership,
  type GuildEvent,
} from "../lib/events.ts";

import {
  eventAction,
  eventsModel,
  weekdays,
  status,
  hidden,
  control,
  click,
  ref,
  type Tags,
  type EventAction,
  type Model,
} from "./events-model.ts";
import { assistantPanel, measureChat, measureHint } from "./events-commands.ts";
import type { editorView as EditorView } from "./events-editor.ts";
import type { rosterView as RosterView } from "./raid-rosters.ts";
import type { Board } from "./roster-model.ts";

export interface EventLazyViews {
  editorView?: typeof EditorView;
  rosterView?: (h: Tags, board: Board) => ReturnType<typeof RosterView>;
}

type Area = NonNullable<Model["opener"]>;

const localTime = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

const shortDay = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric" });

const monthDay = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

const localDateTime = new Intl.DateTimeFormat(undefined, {
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  second: "2-digit",
});

const zone = localTime.resolvedOptions().timeZone;

type Memberships = ReturnType<typeof memberEvents>;

type Schedule = { mine: Memberships; now: string } & (
  | { view: "list"; visible: GuildEvent[]; scheduled: boolean; empty: string }
  | {
      view: "calendar";
      month: string;
      today: string;
      selected: string;
      days: { date: string; inMonth: boolean; runs: GuildEvent[] }[];
    }
);

type MyRuns = { runs: Memberships; expanded: boolean; showAll: boolean; now: string };

type Compact = { next: GuildEvent | null; membership: EventMembership | null; label: string; now: string };

function membershipTag(h: Tags, status: EventMembership) {
  return h.span
    .class("events-state")
    .attr("data-tone", status === "Organizer" ? undefined : "quiet")
    .children(status);
}

function runKindLabel(event: GuildEvent): string {
  return Match.value(event.kind).pipe(
    Match.when("raid", () => event.unofficial
      ? "Member raid group"
      : "Guild raid"),
    Match.when("dungeon", () => "Dungeon"),
    Match.when("battleground", () => "Battleground"),
    Match.orElse(() => "Guild event"),
  );
}

function openButton(h: Tags, working: boolean, event: GuildEvent, area: Area) {
  return Button(h, { props: { disabled: working }, onPress: eventAction.Open({ id: event.id, area }) })
    .key(event.id)
    .ref(ref(area + "-" + event.id))
    .attrs({ "data-open-event": event.id, "data-state": event.status });
}

function runRow(h: Tags, working: boolean, event: GuildEvent, status: EventMembership | null, now: string, area: Area) {
  const start = new Date(event.startsAt);
  const time = localTime.format(start);

  const day = eventDayWord(event.startsAt, now, zone) ?? shortDay.format(start);

  const when = `${day}, ${time}`;

  const subtitle =
    area === "day-runs"
      ? [eventStateLabel(event, now), time, runKindLabel(event)].filter(Boolean).join(" · ")
      : `${when} · ${runKindLabel(event)}`;

  return openButton(h, working, event, area)
    .class("events-mine-run")
    .attr(
      "aria-label",
      `${event.title}, ${when}.${status === null ? "" : ` ${status}.`} View ${event.kind !== "general" ? "run" : "event"}.`,
    )
    .children(h.strong(event.title), h.span.class("events-mine-when").children(subtitle), status && membershipTag(h, status));
}

function personalRuns(h: Tags, { runs, expanded, showAll, now }: MyRuns, working: boolean) {
  return h.div(
    h.h2.id("my-runs-title").children("Your runs"),
    Button(h, { props: { disabled: working }, onPress: eventAction.ToggleRuns() })
      .class("events-mine-toggle")
      .attrs({ "data-mine-toggle": "", "aria-controls": "my-run-list", "aria-expanded": expanded ? "true" : "false" })
      .children(`Your runs (${runs.length})`),
    h.div
      .class("events-mine-list")
      .id("my-run-list")
      .children(
        runs.map(({ event, membership }) => runRow(h, working, event, membership, now, "my-runs-list")),
        runs.length > 2 &&
          !showAll &&
          Button(h, { props: { disabled: working }, onPress: eventAction.ShowAll() })
            .class("events-quiet events-mine-more")
            .children(`Show all ${runs.length}`),
      ),
  );
}

function compactRun(h: Tags, { next, label, membership, now }: Compact, working: boolean) {
  return h.div(
    h.p.class(next === null ? "events-help" : "events-compact-label").children(label),
    next && runRow(h, working, next, membership, now, "compact-run"),
  );
}

function attendanceLine(event: GuildEvent, now: string): string {
  if (event.status === "cancelled") return "Signups closed.";

  const confirmed = event.attendees.filter((attendee) => attendee.status === "confirmed").length;
  const waiting = event.attendees.length - confirmed;
  const places = event.capacity === null ? `${confirmed} signed up` : `${confirmed} of ${event.capacity} places`;

  if (event.kind === "raid" && event.unofficial) {
    return `${places}${eventSignupClosed(event, now) ? " · Signups closed" : ""}${waiting === 0 ? "" : ` · ${waiting} waiting`}`;
  }

  if (eventHasRoles(event)) {
    const roles = eventRoster(event);
    const needed = roles.filter((role) => role.open !== null && role.open > 0).map((role) => `${role.open} ${role.label}`);

    if (eventSignupClosed(event, now))
      return `${confirmed}/${event.capacity ?? 5} joined · Signups closed${waiting === 0 ? "" : ` · ${waiting} waiting`}`;

    return `${needed.length === 0 ? "Group full" : `Needs ${needed.join(", ")}`}${waiting === 0 ? "" : ` · ${waiting} waiting`}`;
  }

  return `${places}${waiting === 0 ? "" : `, ${waiting} waiting`}`;
}

function eventButton(h: Tags, working: boolean, event: GuildEvent, now: string, calendar = false) {
  const label = event.kind === "general" ? "View event" : "View run";
  const when = localTime.format(new Date(event.startsAt));

  const button = openButton(h, working, event, calendar ? "calendar-grid" : "agenda").attr(
    "aria-label",
    `${label}, ${event.status === "cancelled" ? "cancelled " : ""}${event.title}, ${when}`,
  );

  if (!calendar) return button.class("events-open").children(label);

  return button
    .attr("data-official", String(event.kind === "raid" && !event.unofficial))
    .children(
      h.time.attr("datetime", event.startsAt).children([eventStateLabel(event, now), when].filter(Boolean).join(" · ")),
      event.title,
    );
}

function agendaRow(h: Tags, working: boolean, event: GuildEvent, now: string, scheduled: boolean, status?: EventMembership) {
  const date = new Date(event.startsAt);
  const state = eventStateLabel(event, now);

  const post =
    scheduled && event.publishAt !== null && event.status !== "cancelled"
      ? `Posts ${localDateTime.format(new Date(event.publishAt))}. `
      : "";

  const organizer = organizerName(event);
  const size = event.kind === "raid" && event.capacity !== null ? ` · ${event.capacity} players` : "";

  return h.article
    .key(event.id)
    .class("events-row")
    .attrs({ "data-state": event.status, "data-official": String(event.kind === "raid" && !event.unofficial) })
    .children(
      h.time
        .attr("datetime", event.startsAt)
        .children(h.strong(monthDay.format(date)), localTime.format(date)),
      h.div(
        h.div
          .class("events-row-title")
          .children(h.h2(event.title), state && h.span.class("events-state").children(state), status && membershipTag(h, status)),
        h.p(
          h.strong(runKindLabel(event)),
          `${size}${organizer ? ` · by ${organizer}` : ""} · ${post}${attendanceLine(event, now)}`,
        ),
      ),
      eventButton(h, working, event, now),
    );
}

function scheduleView(h: Tags, data: Schedule, working: boolean) {
  const { now, mine } = data;
  const status = new Map(mine.map((item) => [item.event.id, item.membership]));

  if (data.view === "list")
    return h.div
      .class("events-agenda")
      .attr("data-agenda", "")
      .children(
        data.visible.length === 0 && h.p.class("events-empty").children(data.empty),
        data.visible.map((event) => agendaRow(h, working, event, now, data.scheduled, status.get(event.id))),
      );

  const { month, days, selected, today } = data;
  const selectedRuns = days.find((day) => day.date === selected)?.runs ?? [];

  return h.div.attr("data-calendar", "").children(
    h.div.class("events-month").children(
      h.h2.attrs({ "data-month-label": "", "aria-live": "polite" }).children(eventMonthLabel(month)),
      h.div.class("events-actions").children(
        Button(h, { props: { disabled: working }, onPress: eventAction.Month({ step: -1 }) })
          .attrs({ "data-month": "-1", "aria-label": "Previous month" })
          .children("‹"),
        Button(h, { props: { disabled: working }, onPress: eventAction.Month({ step: 0 }) })
          .attr("data-this-month", "")
          .children("This month"),
        Button(h, { props: { disabled: working }, onPress: eventAction.Month({ step: 1 }) })
          .attrs({ "data-month": "1", "aria-label": "Next month" })
          .children("›"),
      ),
    ),
    h.div
      .class("events-calendar")
      .attrs({ "data-calendar-grid": "", "aria-label": "Monthly event calendar" })
      .children(
        weekdays.map((name) => h.div.class("events-weekday").children(name)),
        days.map(({ date, inMonth, runs }) => {
          const number = String(Number(date.slice(-2)));

          return h.div
            .key(date)
            .class("events-day")
            .attrs({ "data-outside": String(!inMonth), "data-today": String(date === today), "aria-label": date })
            .children(
              h.span(number),
              runs.length > 0 &&
                Button(h, { props: { disabled: working }, onPress: eventAction.SelectDay({ date }) })
                  .attrs({
                    "data-run-date": date,
                    "aria-pressed": date === selected ? "true" : "false",
                    "aria-label": `${date}, ${runs.length} ${runs.length === 1 ? "run" : "runs"}`,
                  })
                  .children(number),
              runs.map((run) => eventButton(h, working, run, now, true)),
            );
        }),
      ),
    h.section.attrs({ "data-day-runs": "", "aria-live": "polite", "aria-label": "Runs on the selected day" }).children(
      h.h3(
        selected
          ? formatCalendarDate(selected, { weekday: "long", month: "long", day: "numeric" })
          : "No matching runs this month.",
      ),
      selectedRuns.map((run) => runRow(h, working, run, status.get(run.id) ?? null, now, "day-runs")),
    ),
  );
}

type Detail = { event: GuildEvent; state: string | null; memberId: string | null; closed: boolean; withdrawn: boolean };

const range = new Intl.DateTimeFormat(undefined, {
  weekday: "short",
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZoneName: "short",
});

type Attendee = GuildEvent["attendees"][number];

function signupStatus(event: GuildEvent, own: Attendee | undefined, closed: boolean): string {
  const optionName = event.options.find((option) => option.id === own?.optionId)?.label;
  const subject = event.kind !== "general" ? "run" : "event";

  const closedMessage =
    event.status === "cancelled"
      ? `This ${subject} was cancelled. Signups are closed.`
      : Date.parse(event.endsAt) <= Date.now()
        ? `This ${subject} has ended. Signups are closed.`
        : "Signups are closed.";

  if (closed)
    return `${own === undefined ? "" : `${own.status === "waiting" ? "Waiting" : "Signed up"} as ${optionName ?? "a group member"}. `}${closedMessage}`;

  if (own !== undefined)
    return own.status === "waiting"
      ? `You are waiting for ${optionName ?? "a place"}.`
      : `You are signed up for ${optionName ?? "this event"}.`;

  if (event.kind === "raid" && event.unofficial) return "Choose a role or join the group waiting list.";

  if (eventHasRoles(event)) return "Choose a role or join its waiting list.";

  return event.kind === "battleground"
    ? "Join the group or its waiting list."
    : "Choose an option to sign up. A full option puts you on its waiting list.";
}

function roleSection(
  h: Tags,
  role: ReturnType<typeof eventRoster>[number],
  own: Attendee | undefined,
  closed: boolean,
  working: boolean,
) {
  const selected = own?.optionId === role.id;

  return h.section
    .key(role.id)
    .class("events-role")
    .attr("data-selected", String(selected))
    .children(
      h.div.class("events-role-heading").children(
        h.h4(`${role.label} · ${role.confirmed.length}${role.capacity === null ? "" : `/${role.capacity}`}`),
        !closed &&
          Button(h, { props: { disabled: working }, onPress: eventAction.Signup({ optionId: role.id }) })
            .ref(ref("signup-" + role.id))
            .class(own === undefined && "events-primary")
            .attrs({
              "data-signup-option": role.id,
              "aria-label": dungeonSignupLabel(role, own),
              "aria-pressed": selected ? "true" : "false",
            })
            .children(dungeonSignupAction(role, own)),
      ),
      h.ul(
        role.confirmed.map((attendee) => h.li.key(attendee.memberId).children(attendee.displayName)),
        role.open !== null &&
          role.open > 0 &&
          h.li.class("events-open-place").children(`${role.open} open ${role.open === 1 ? "place" : "places"}`),
      ),
    );
}

function attendeeList(h: Tags, event: GuildEvent, attendees: readonly Attendee[]) {
  if (attendees.length === 0) return [h.li("None yet.")];

  return attendees.map((attendee) =>
    h.li
      .key(attendee.memberId)
      .children(
        attendee.displayName,
        event.kind !== "battleground" && " · ",
        event.kind !== "battleground" && h.span(event.options.find((option) => option.id === attendee.optionId)?.label ?? ""),
      ),
  );
}

function detailView(h: Tags, { event, state, closed, memberId, withdrawn }: Detail, working: boolean) {
  const memberGroup = event.kind === "raid" && event.unofficial;
  const organizer = organizerName(event);
  const own = event.attendees.find((attendee) => attendee.memberId === memberId);
  const confirmed = event.attendees.filter((attendee) => attendee.status === "confirmed");

  const waiting = event.attendees
    .filter((attendee) => attendee.status === "waiting")
    .sort((left, right) => left.sequence - right.sequence);

  const roster = eventRoster(event);
  const hasRoles = eventHasRoles(event);
  const battleground = event.kind === "battleground";
  const full = event.capacity !== null && confirmed.length >= event.capacity;

  const join =
    own === undefined ? (full ? "Join waiting list" : "Join group") : own.status === "waiting" ? "On waiting list" : "Joined";

  return h.div(
    h.div
      .class("events-detail-title")
      .children(
        h.h2.id("event-title").attr("tabindex", "-1").children(event.title),
        state && h.span.class("events-state").attr("data-detail-state", "").children(state),
      ),
    h.p
      .class("events-time")
      .children(range.formatRange(new Date(event.startsAt), new Date(event.endsAt))),
    (organizer !== null || memberGroup) &&
      h.p
        .class("events-help")
        .children(
          `${organizer ? `Organized by ${organizer}.` : ""}${memberGroup ? `${organizer ? " " : ""}This is not an official guild raid.` : ""}`,
        ),
    h.p.class("events-description").attr("data-event-description", "").children(event.description),
    event.status !== "draft" &&
      h.section
        .class("events-signup")
        .attrs({ "data-signup": "", "aria-labelledby": "signup-title" })
        .children(
          h.div.class("events-group-heading").children(
            h.h3
              .ref(Html.ref("signup-title", "h3"))
              .id("signup-title")
              .attr("tabindex", "-1")
              .children(event.kind === "general" ? "Your signup" : "Your group"),
            own !== undefined &&
              !closed &&
              Button(h, { props: { disabled: working }, onPress: eventAction.Signup({ optionId: null }) })
                .attr("data-withdraw", "")
                .children("Withdraw"),
          ),
          h.p
            .attrs({ "data-my-signup": "", role: "status" })
            .children(withdrawn ? "Signup withdrawn." : signupStatus(event, own, closed)),
          hasRoles
            ? h.section.attrs({ "data-dungeon-roster": "", "aria-label": "Group roles" }).children(
                h.div
                  .class("events-role-roster")
                  .children(roster.map((role) => roleSection(h, role, own, closed, working))),
              )
            : h.div
                .class("events-actions")
                .attr("data-signup-options", "")
                .children(
                  event.options.map((option) => {
                    const count = roster.find((item) => item.id === option.id)?.confirmed.length ?? 0;
                    const disabled = working || closed || (battleground && own !== undefined);
                    const label = `${option.emoji === null ? "" : `${option.emoji} `}${option.label} · ${count}${option.capacity === null ? "" : ` / ${option.capacity}`}`;

                    return Button(h, { props: { disabled }, onPress: eventAction.Signup({ optionId: option.id }) })
                      .key(option.id)
                      .ref(ref("signup-" + option.id))
                      .attrs({ "data-signup-option": option.id, "aria-pressed": own?.optionId === option.id ? "true" : "false" })
                      .children(battleground ? join : label);
                  }),
                ),
        ),
    h.div
      .class("events-attendance")
      .children(
        !hasRoles &&
          h.section
            .children(
              h.h3
                .children(
                  `${battleground ? "Players" : "Attendees"} · ${confirmed.length}${event.capacity === null ? "" : ` / ${event.capacity}`}`,
                ),
              h.ul.attr("data-attendees", "").children(attendeeList(h, event, confirmed)),
            ),
        (!hasRoles || waiting.length > 0) &&
          h.section
            .children(
              h.h3.attr("data-waiting-heading", "").children(`Waiting list · ${waiting.length}`),
              h.ol.attr("data-waiting", "").children(attendeeList(h, event, waiting)),
            ),
      ),
  );
}

function calendarSelect(h: Tags, { calendars, autoCalendar, eventCalendar }: Model, forEvent: boolean) {
  return h.select
    .value(forEvent ? eventCalendar : autoCalendar)
    .on("change", ({ value }) => eventAction.Calendar({ forEvent, value }))
    .attr(forEvent ? "data-event-google-calendar" : "data-google-calendar", "")
    .attr("aria-label", forEvent ? undefined : "Google Calendar")
    .children(
      h.option.attr("value", "").children(calendars.length === 0 ? "No writable calendars" : "Choose a calendar"),
      calendars.map((calendar) => h.option.key(calendar.id).attr("value", calendar.id).children(calendar.name)),
    );
}

function googleSummary(google: Model["google"]): string {
  if (google === null) return "The calendar connection could not be checked.";

  if (google.disconnectPending) return "Calendar sync is off. Google access removal is pending. Retry disconnect to finish.";

  if (!google.configured) return "Google Calendar is not configured for this app.";

  return google.connected ? "Google Calendar is connected." : "Connect your Google account to sync events.";
}

export function googleSectionHidden(m: Pick<Model, "google" | "googleNotice">): boolean {
  return !m.google?.configured && !m.googleNotice.message;
}

function googleSettings(h: Tags, m: Model) {
  const { google, calendars, session, working } = m;
  const automatic = calendars.find((calendar) => calendar.id === google?.autoSyncCalendarId);

  const summary = googleSummary(google);

  return h.details
    .class("events-settings")
    .attrs({ "data-google-section": "", hidden: hidden(googleSectionHidden(m)) })
    .open(m.settings)
    .on("toggle", ({ open }) => eventAction.Settings({ open }))
    .children(
      h.summary("Google Calendar"),
      h.p.class("events-help").attr("data-google-status", "").children(summary),
      h.div.class("events-actions").children(
        control(h, "google-connect", working)
          .class("events-primary")
          .attr("hidden", hidden(!google?.configured || google.connected || google.disconnectPending))
          .children("Connect Google Calendar"),
        control(h, "google-disconnect", working)
          .class("events-quiet")
          .attr("hidden", hidden(!google?.connected && !google?.disconnectPending))
          .children(google?.disconnectPending ? "Retry disconnect" : "Disconnect"),
        control(h, "google-refresh", working).class("events-quiet").children("Refresh connection"),
      ),
      h.div.attrs({ "data-google-connected": "", hidden: hidden(!google?.connected) }).children(
        h.label.attr("data-calendar-setting", "").children("Calendar", calendarSelect(h, m, false)),
        h.p
          .class("events-help")
          .children("Open an event to sync it to this calendar. Later event changes update the synced copy."),
        h.div.attrs({ "data-google-auto": "", hidden: hidden(!session?.canManage) }).children(
          h.p
            .class("events-help")
            .children("Automatically sync future published events that you can access to the selected calendar."),
          h.div
            .class("events-actions")
            .children(
              control(h, "google-auto-save", working).children("Enable automatic sync"),
              control(h, "google-auto-disable", working).class("events-quiet").children("Disable automatic sync"),
            ),
          h.p
            .class("events-help")
            .children(
              google?.autoSyncCalendarId === null
                ? "Automatic sync is off."
                : `Automatic sync uses ${automatic?.name ?? "the saved calendar"}.`,
            ),
        ),
      ),
      status(h, m, "googleNotice"),
    );
}

function filters(h: Tags, { period, kind, view, session, working }: Model) {
  const periodButton = (value: Model["period"], label: string, manager = false) =>
    h.button
      .disabled(working)
      .attrs({
        type: "button",
        "aria-pressed": period === value ? "true" : "false",
        hidden: hidden(manager && !session?.canManage),
      })
      .on("click", eventAction.Period({ period: value }))
      .children(label);

  const viewButton = (value: Model["view"], label: string) =>
    h.button
      .disabled(working)
      .attrs({ type: "button", "data-view": value, "aria-pressed": view === value ? "true" : "false" })
      .on("click", eventAction.View({ view: value }))
      .children(label);

  const kindButton = (value: Model["kind"], label: string) =>
    h.button
      .disabled(working)
      .attrs({ type: "button", "data-kind": value, "aria-pressed": kind === value ? "true" : "false" })
      .on("click", eventAction.Kind({ kind: value }))
      .children(label);

  return [
    h.div.class("events-toolbar").children(
      h.div
        .class("events-periods")
        .attrs({ role: "group", "aria-label": "Show events" })
        .children(
          periodButton("upcoming", "Upcoming"),
          periodButton("past", "Past"),
          periodButton("drafts", "Drafts", true),
          periodButton("scheduled", "Scheduled", true),
        ),
      h.div
        .class("events-browse-actions")
        .children(
          h.div
            .class("events-view")
            .attrs({ role: "group", "aria-label": "Schedule view" })
            .children(viewButton("list", "List"), viewButton("calendar", "Calendar")),
          control(h, "refresh", working).class("events-quiet").children("Refresh"),
        ),
    ),
    h.div
      .class("events-kinds")
      .attrs({ role: "group", "aria-label": "Event type" })
      .children(
        kindButton("all", "All"),
        kindButton("dungeon", "Dungeons"),
        kindButton("battleground", "Battlegrounds"),
        kindButton("raid", "Raids"),
      ),
    h.p.class("events-help events-zone").attr("data-viewer-zone", "").children("All times are local."),
  ];
}

export function upcomingRuns(m: Model) {
  return m.session
    ? memberEvents(
        m.events.filter((event) => m.upcomingIds.includes(event.id)),
        m.session.memberId,
        m.now,
      )
    : [];
}

function results(h: Tags, m: Model) {
  const { view, month, now, displayedPeriod: period, kind, working } = m;
  const mine = m.session ? memberEvents([...m.events], m.session.memberId, now) : [];

  const visible = scheduleEvents(
    m.events.filter((event) => m.activeIds.includes(event.id)),
    period,
    now,
  ).filter((event) => kind === "all" || event.kind === kind);

  if (view === "calendar") {
    const today = eventDate(now, zone);
    const byDate = calendarRuns(visible, zone);
    const days = calendarDates(month).map((day) => ({ ...day, runs: byDate.get(day.date) ?? [] }));
    const available = days.filter((day) => day.inMonth && day.runs.length);

    const selected =
      days.find((day) => day.date === m.calendarDay && day.runs.length)?.date ??
      available.find((day) => day.date >= today)?.date ??
      available[0]?.date ??
      "";

    return scheduleView(h, { view, mine, now, month, today, days, selected }, working);
  }

  const emptyText = () => {
    if (!m.loaded) return "Loading runs.";

    if (m.more) return "No matches yet. Load more runs.";

    if (kind !== "all") return "No matches. Select All to see other runs.";

    if (period === "drafts") return "No saved drafts.";

    if (period === "scheduled") return "No scheduled posts.";

    return period === "past" ? "No past runs." : "No upcoming runs.";
  };

  const empty = emptyText();

  return scheduleView(h, { view, visible, mine, now, scheduled: period === "scheduled", empty }, working);
}

function content(h: Tags, m: Model, runs: Memberships) {
  if (m.board.open) return h.div.class("events-full-content").attrs({ "data-events-content": "", hidden: "" });

  const { session, working, expanded, showAll, now } = m;

  return h.div
    .class("events-full-content")
    .attrs({ "data-events-content": "", hidden: hidden(m.board.open) })
    .children(
      h.div.class("events-heading").children(
        h.h1("Guild events"),
        h.div.class("run-actions").children(
          control(h, "rosters-open", working)
            .attr("hidden", hidden(!session?.canManageRosters || m.board.open))
            .children("Raid rosters"),
          control(h, "create", working).class("events-primary").attr("hidden", hidden(!session)).children("Organize a run"),
        ),
      ),
      status(h, m, "notice"),
      h.p
        .attrs({ "data-login": "", hidden: hidden(!m.login) })
        .children(
          "Guild members can ",
          h.a.attr("href", "/events/auth/login").children("sign in with Discord"),
          " to see events and sign up.",
        ),
      control(h, "retry-access", working)
        .attr("hidden", hidden(!m.retry))
        .children(m.activity ? "Connect with Discord" : "Try again"),
      h.section.attrs({ "data-schedule": "", hidden: hidden(!session), "aria-label": "Guild events" }).children(
        filters(h, m),
        h.div.class("events-schedule-layout").children(
          h.div
            .class("events-results")
            .children(
              h.div.attr("data-schedule-results", "").children(session && results(h, m)),
              h.div
                .class("events-page-actions")
                .children(
                  control(h, "load-more", working).attr("hidden", hidden(!m.more)).children("Load more runs"),
                  status(h, m, "pageNotice"),
                ),
            ),
          h.section
            .class("events-mine")
            .attrs({
              "data-my-runs": "",
              "aria-labelledby": "my-runs-title",
              hidden: hidden(!runs.length || m.displayedPeriod !== "upcoming" || m.view === "calendar" || m.kind !== "all"),
            })
            .children(personalRuns(h, { runs, expanded, showAll, now }, working)),
        ),
        googleSettings(h, m),
      ),
    );
}

const when = new Intl.DateTimeFormat(undefined, { dateStyle: "full", timeStyle: "short" });

function management(h: Tags, m: Model, event: GuildEvent) {
  const { session, working, cancelChoice } = m;
  const series = cancelChoice?.series === true;
  const subject = event.kind !== "general" ? "run" : "event";
  const started = Date.parse(event.startsAt) <= Date.parse(m.detailTime);

  const unavailable =
    !m.retryCancel &&
    !m.retryPublish &&
    (!eventCanManage(event, session) || event.status === "cancelled" || Date.parse(event.endsAt) <= Date.parse(m.detailTime));

  return h.section
    .class("events-manage")
    .attrs({ "data-event-management": "", hidden: hidden(unavailable), "aria-labelledby": "manage-title" })
    .children(
      h.p
        .id("manage-title")
        .children(event.creatorId === session?.memberId ? `You organize this ${subject}.` : "Officer controls"),
      h.div.class("events-actions").children(
        control(h, "plan-raid", working)
          .attr(
            "hidden",
            hidden(
              !session?.canManageRosters || event.kind !== "raid" || event.unofficial || event.status === "cancelled" || started,
            ),
          )
          .children("Open roster"),
        control(h, "edit", working)
          .attr("hidden", hidden(started))
          .children("Edit " + subject),
        control(h, "publish", working)
          .class("events-primary")
          .attr("hidden", hidden(!session?.canManage || (event.status !== "draft" && !m.retryPublish)))
          .children("Publish in Discord"),
        control(h, "cancel-event", working)
          .class("events-quiet")
          .children("Cancel " + subject),
        control(h, "cancel-series", working)
          .class("events-quiet")
          .attr("hidden", hidden(event.seriesId === undefined || !session?.canManage))
          .children("Stop weekly raid"),
      ),
      h.div
        .attrs({ "data-cancel-confirm": "", hidden: hidden(!cancelChoice) })
        .children(
          h.p
            .children(
              series
                ? "Stop this weekly raid? No new week is posted, and every week that has not ended is cancelled."
                : `Cancel this ${subject} and close signups?`,
            ),
          h.div
            .class("events-actions")
            .children(
              control(h, "cancel-yes", working).children(series ? "Stop weekly raid" : "Cancel " + subject),
              control(h, "cancel-no", working).children(series ? "Keep weekly raid" : "Keep " + subject),
            ),
        ),
    );
}

function dialogLabel(event: GuildEvent): string {
  if (event.kind === "dungeon") return "Dungeon run · #lfg";

  if (event.kind === "battleground") return "Battleground · #lfg";

  if (event.kind !== "raid") return "Guild event";

  if (event.unofficial) return "Member raid group · #optional-raids";

  return `${event.seriesId === undefined ? "Guild raid" : "Weekly guild raid"} · ${eventChannelName("raid", false, event.optional)}`;
}

function dialogHeading(event: GuildEvent): string {
  if (event.status === "draft") return "Draft";

  if (event.status !== "cancelled" && eventHeld(event)) return "Scheduled post";

  if (event.status !== "cancelled" && event.deliveryStatus === "pending")
    return `Run saved. Posting to ${eventChannelName(event.kind, event.unofficial, event.optional)}.`;

  return dialogLabel(event);
}

function dialog(h: Tags, m: Model, event: GuildEvent) {
  const { working, detailTime, withdrawn } = m;
  const closed = eventSignupClosed(event, detailTime);
  const state = eventStateLabel(event, detailTime);

  const heading = dialogHeading(event);

  return h.dialog
    .key("detail")
    .class("events-dialog")
    .modal(true)
    .on("cancel", click("close-detail"))
    .on("close", click("close-detail"))
    .attrs({
      "data-detail": "",
      "aria-labelledby": "event-title",
      "data-kind": event.kind,
      "data-state": event.status,
      "data-short-viewport": hidden(m.height > 0 && m.height <= 576),
      "data-live-state": state ?? "",
      "data-signup-closed": String(closed),
    })
    .children(
      h.div
        .class("events-dialog-head")
        .children(
          h.p.attr("data-event-status", "").children(heading),
          control(h, "close-detail", working).attr("aria-label", "Close event").children("Close"),
        ),
      h.div
        .class("events-detail-body")
        .attr("data-run-details", "")
        .children(detailView(h, { event, closed, state, withdrawn, memberId: m.session?.memberId ?? null }, working)),
      h.footer.class("events-detail-footer").children(
        management(h, m, event),
        h.p
          .class("events-help")
          .attr("data-event-settings", "")
          .children(eventSettingsText(event, (date) => when.format(date))),
        h.div
          .class("events-calendar-sync")
          .attrs({
            "data-event-google": "",
            hidden: hidden(!m.google?.connected || !m.calendars.length || event.status === "draft"),
          })
          .children(
            h.label.attr("data-run-calendar", "").children("Google Calendar", calendarSelect(h, m, true)),
            control(h, "google-sync", working).children("Sync this event"),
            h.p
              .class("events-help")
              .attr("data-event-google-link", "")
              .children(
                m.link &&
                  h.a
                    .attrs({ href: m.link, target: "_blank", rel: "noopener noreferrer" })
                    .children("Open event in Google Calendar"),
              ),
          ),
        status(h, m, "detailNotice"),
      ),
    );
}

function nextRunLabel(m: Model, hasNext: boolean, hasOwn: boolean): string {
  if (hasNext) return hasOwn ? "Your next run" : "Next guild run";

  if (!m.session) return "Connect with Discord to view runs.";

  if (!m.loaded) return "Open Browse options to view upcoming runs.";

  return m.upcomingMore ? "Open Browse options to load more runs." : "No upcoming runs. Open Browse options to organize one.";
}

function render(h: Tags, m: Model, lazyViews: EventLazyViews) {
  const skipSchedule = m.board.open && !m.activity;
  const runs = skipSchedule ? [] : upcomingRuns(m);
  const own = runs[0];

  const next = skipSchedule
    ? undefined
    : own?.event ??
      scheduleEvents(
        m.events.filter((event) => m.upcomingIds.includes(event.id)),
        "upcoming",
        m.now,
      ).find((event) => event.status === "published" && !eventHeld(event));

  const label = skipSchedule ? "" : nextRunLabel(m, next !== undefined, own !== undefined);

  return h.div
    .attr("aria-busy", m.working ? "true" : "false")
    .style({
      "--events-viewport-height": m.height ? m.height + "px" : undefined,
      "--events-viewport-top": m.top + "px",
    })
    .children(
      h.main.id("events-main").children(
        h.section
          .class("events-compact")
          .attr("aria-label", "Next run")
          .children(
            h.h1("Guild events"),
            h.div
              .attr("data-compact-run", "")
              .children(compactRun(h, { next: next ?? null, label, now: m.now, membership: own?.membership ?? null }, m.working)),
          ),
        h.details
          .class("events-full-view")
          .attr("data-browse-options", "")
          .open(m.browse)
          .on("toggle", ({ open }) => eventAction.Browse({ open }))
          .children(
            h.summary("Browse options"),
            h.header
              .class("events-header")
              .children(
                m.activity &&
                  h.a
                    .class("events-home")
                    .attrs({ "data-website-link": "", href: "https://tigerteam.gg/events" })
                    .on("click", click("website-link"), { preventDefault: true })
                    .children("Open website"),
                h.div
                  .class("events-account")
                  .children(
                    h.span.attr("data-account", "").children(m.session?.displayName ?? ""),
                    control(h, "logout", m.working).class("events-quiet").attr("hidden", hidden(!m.session)).children("Sign out"),
                  ),
              ),
            m.board.open && lazyViews.rosterView
              ? lazyViews.rosterView(h, m.board)
              : h.section
                  .ref(Html.ref("rosters", "section"))
                  .attrs({ "data-rosters": "", "aria-label": "Raid rosters", hidden: "" }),
            content(h, m, runs),
          ),
      ),
      m.selected && dialog(h, m, m.selected),
      m.editor && lazyViews.editorView?.(h, m, m.editor),
    );
}

export function eventsComponent(initial: Model, lazyViews: EventLazyViews = {}) {
  const done = () => eventAction.Done();

  return Html.component({ name: "GuildEvents", model: eventsModel, message: eventAction, events: eventAction }).make({
    init: () => initial,
    update: ($, message) =>
      eventAction.matchOrElse(
        message,
        {
          Replace: ({ model }) => $.set(model),
          MeasureChat: ({ target }) => $.run(measureChat.make({ target })),
          MeasureHint: ({ scope, index }) => $.run(measureHint.make({ scope, index })),
          Backdrop: ({ x }) =>
            $.run(
              HtmlCommand.measure(assistantPanel, (panel) =>
                Option.isSome(panel) && x < panel.value.left ? eventAction.Board({ name: "close-assistant" }) : done(),
              ),
            ),
          Done: () => $.model,
          Focus: ({ name, preventScroll }) =>
            $.run(HtmlCommand.focus(Renderer.ref<HTMLElement>(name), done, { preventScroll })),
          SelectTime: ({ name }) => $.run(HtmlCommand.select(Html.ref(name, "input"), done)),
          Scroll: ({ name, start }) =>
            $.run(
              HtmlCommand.scrollIntoView(Renderer.ref<HTMLElement>(name), done, {
                block: start ? "start" : "nearest",
              }),
            ),
          Calendar: ({ forEvent, value }) => $.set({ ...$.model, [forEvent ? "eventCalendar" : "autoCalendar"]: value }),
          Settings: ({ open }) => $.set({ ...$.model, settings: open }),
          ToggleRuns: () => $.set({ ...$.model, expanded: !$.model.expanded }),
          SelectDay: ({ date }) => $.set({ ...$.model, calendarDay: date }),
          Kind: ({ kind }) => $.set({ ...$.model, kind }),
          View: ({ view }) => $.set({ ...$.model, view }),
          Check: (check) =>
            $.model.editor
              ? $.set({ ...$.model, editor: { ...$.model.editor, [check.name]: check.checked } })
              : $.emit(check),
        },
        (forwarded) => $.emit(forwarded),
      ),
    view: (h, m) => render(h, m, lazyViews),
  });
}

export function mountEvents(
  container: HTMLElement,
  initial: Model,
  onEmit: (message: EventAction) => void,
  lazyViews: EventLazyViews = {},
) {
  const scope = Scope.makeUnsafe();
  const component = eventsComponent(initial, lazyViews);

  const root = Effect.runSync(
    BrowserHost.mountEffect(component, {}, container, {
      head: false,
      onEmit,
      fallback: (_, h) =>
        h.p
          .class("events-notice")
          .attrs({ "data-notice": "", role: "alert" })
          .children("Events could not load. Refresh and try again."),
    }).pipe(Scope.provide(scope)),
  );

  const get = () => root.model() ?? initial;
  const patch = (changes: Partial<Model>) => root.send(eventAction.Replace({ model: { ...get(), ...changes } }));
  const focus = (name: string, preventScroll = false) => root.send(eventAction.Focus({ name, preventScroll }));
  const scroll = (name: string, start = false) => root.send(eventAction.Scroll({ name, start }));

  return { get, patch, focus, scroll, send: root.send, dispose: (): void => { void Effect.runFork(Scope.close(scope, Exit.void)); } };
}
