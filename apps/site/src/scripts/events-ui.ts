import { eventRoster } from "@tiger/core/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { Renderer, type View } from "effect/ui";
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

const PRIMARY_BTN = "events-primary";

const SECONDARY_BTN = "events-secondary";

const QUIET_BTN = "events-quiet";

const ROLE_CURRENT_BTN = "events-role-current";

const PRIMARY_LINK_BTN = "events-primary events-btn-link";

const SIGNUP_OPTIONS_ATTR = "data-signup-options";

const UPCOMING_RUNS_LABEL = "See upcoming runs";

const localTime = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

const shortDay = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric" });

const weekdayLong = new Intl.DateTimeFormat(undefined, { weekday: "long" });

const monthDay = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

const ROLE_ICON_PATHS = {
  tank: "M12 1 22 5V11C22 17 17 21 12 23 7 21 2 17 2 11V5ZM12 4V20C16 18 19 15 19 11V7Z",
  healer: "M8.5 2H15.5V8.5H22V15.5H15.5V22H8.5V15.5H2V8.5H8.5Z",
  dps: "M2 2 7 3 18 14 20 12 22 14 19 17 23 21 21 23 17 19 14 22 12 20 14 18 3 7ZM22 2 21 7 16 12 12 8 17 3ZM8 12 12 16 10 18 12 20 10 22 7 19 3 23 1 21 5 17 2 14 4 12 6 14Z",
} as const;

function roleBadgeIcon(h: Tags, roleId: string) {
  const kind = roleId === "tank" || roleId === "healer" ? roleId : "dps";

  return h.svg
    .class("events-role-icon events-role-icon-" + kind)
    .attrs({ viewBox: "0 0 24 24", "aria-hidden": "true" })
    .children(h.path.attrs({ d: ROLE_ICON_PATHS[kind], "fill-rule": "evenodd" }));
}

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

type Schedule = { mine: Memberships; now: string; memberId: string | null } & (
  | { view: "list"; visible: GuildEvent[]; scheduled: boolean; loaded: boolean; more: boolean; period: Model["period"]; kind: Model["kind"] }
  | {
      view: "calendar";
      month: string;
      today: string;
      selected: string;
      days: { date: string; inMonth: boolean; runs: GuildEvent[] }[];
    }
);

type MyRuns = { runs: Memberships; showAll: boolean; now: string; memberId: string | null };

type Compact = { next: GuildEvent | null; membership: EventMembership | null; label: string; now: string };

function membershipTag(h: Tags, status: EventMembership) {
  return h.span
    .class("events-state")
    .attr("data-tone", status === "Waiting" ? "waiting" : "in")
    .children(status);
}

function stateTagTone(state: "Cancelled" | "Draft" | "Scheduled" | "Ended"): "muted" | "attention" {
  return state === "Cancelled" || state === "Ended" ? "muted" : "attention";
}

function roleArticle(roleLabel: string): string {
  const lower = roleLabel.toLowerCase();

  return lower === "tank" || lower === "healer" ? `a ${lower}` : lower;
}

function press(h: Tags, disabled: boolean, onPress: EventAction) {
  return Button(h, { props: { disabled }, onPress });
}

function help(h: Tags, text: string) {
  return h.p.class("events-help").children(text);
}

function stateCard(h: Tags, heading: string, body: string, actions: View.Children<EventAction, never>, extraClass = "") {
  return h.section
    .class(extraClass ? `${extraClass} events-state-card` : "events-state-card")
    .attr("role", extraClass ? undefined : "status")
    .children(h.h2(heading), h.p(body), h.div.class("events-actions").children(...actions));
}

function runKindLabel(event: GuildEvent): string {
  if (event.kind === "raid") return event.unofficial ? "Member raid group" : "Guild raid";

  if (event.kind === "dungeon") return "Dungeon";

  if (event.kind === "battleground") return "Battleground";

  return "Guild event";
}

function openButton(h: Tags, working: boolean, event: GuildEvent, area: Area) {
  return press(h, working, eventAction.Open({ id: event.id, area }))
    .key(event.id)
    .ref(ref(area + "-" + event.id))
    .attrs({ "data-open-event": event.id, "data-state": event.status });
}

function runRow(
  h: Tags,
  working: boolean,
  event: GuildEvent,
  status: EventMembership | null,
  now: string,
  area: Area,
  featured = false,
  memberId: string | null = null,
) {
  const start = new Date(event.startsAt);
  const time = localTime.format(start);

  const day = eventDayWord(event.startsAt, now, zone) ?? (featured ? weekdayLong.format(start) : shortDay.format(start));

  const when = `${day}, ${time}`;

  const ownRole = memberId
    ? event.options.find((option) =>
        event.attendees.some(
          (attendee) => attendee.memberId === memberId && attendee.status === "confirmed" && attendee.optionId === option.id,
        ),
      )?.label
    : undefined;

  const featuredDetail =
    featured && status !== null
      ? ownRole && eventHasRoles(event)
        ? `${when}. You're ${roleArticle(ownRole)}.`
        : `${when}. ${status}.`
      : null;

  const subtitle =
    area === "day-runs"
      ? [eventStateLabel(event, now), time, runKindLabel(event)].filter(Boolean).join(", ")
      : `${when}, ${runKindLabel(event)}`;

  return openButton(h, working, event, area)
    .class("events-mine-run", featured && "events-next-card")
    .attr(
      "aria-label",
      `${event.title}, ${when}.${status === null ? "" : ` ${status}.`} View ${event.kind !== "general" ? "run" : "event"}.`,
    )
    .children(
      featured && h.span.class("events-next-label").children("Your next run"),
      h.strong(event.title),
      h.span.class("events-mine-when").children(subtitle),
      featuredDetail && h.span.class("events-next-when").children(featuredDetail),
      status && membershipTag(h, status),
      featured && h.span.class("events-next-chevron").attr("aria-hidden", "true").children("›"),
    );
}

function personalRuns(h: Tags, { runs, showAll, now, memberId }: MyRuns, working: boolean) {
  return h.div(
    h.h2.id("my-runs-title").children("Your runs"),
    h.div
      .class("events-mine-list")
      .id("my-run-list")
      .children(
        runs.map(({ event, membership }, index) => runRow(h, working, event, membership, now, "my-runs-list", index === 0, memberId)),
        runs.length > 1 &&
          !showAll &&
          press(h, working, eventAction.ShowAll())
            .class("events-quiet events-mine-more")
            .attr("data-mine-toggle", "")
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

function attendanceLine(event: GuildEvent, now: string, membership?: EventMembership): string {
  if (event.status === "cancelled") return "Cancelled";

  const confirmed = event.attendees.filter((a) => a.status === "confirmed").length;
  const wait = event.attendees.length - confirmed;
  const waitText = wait ? `${wait} waiting` : "";
  const places = event.capacity === null ? `${confirmed} in` : `${confirmed} of ${event.capacity} in`;

  if (event.kind === "raid" && event.unofficial) {
    const organizer = organizerName(event);

    return [places, organizer && `Led by ${organizer}`, eventSignupClosed(event, now) && "Signups closed", waitText]
      .filter(Boolean)
      .join(". ");
  }

  if (eventHeld(event)) {
    if (event.kind === "raid" && !event.unofficial && !event.optional) {
      return `${membership === "You're in" ? "You're in. " : ""}Posts after officers confirm the roster`;
    }

    if (event.publishAt !== null) return `Posts ${localDateTime.format(new Date(event.publishAt))}`;
  }

  if (eventHasRoles(event)) {
    const needed = eventRoster(event)
      .filter((r) => r.open !== null && r.open > 0)
      .map((r) => `${r.open} ${r.label.toLowerCase()}`);

    if (eventSignupClosed(event, now)) {
      return [`${confirmed} of ${event.capacity ?? 5} in`, "Signups closed", waitText].filter(Boolean).join(". ");
    }

    return [
      event.kind === "raid" && event.capacity !== null && places,
      needed.length === 0 ? "Group full" : `Needs ${needed.join(", ")}`,
      waitText,
    ]
      .filter(Boolean)
      .join(". ");
  }

  return waitText ? `${places}. ${waitText}` : places;
}

function eventButton(h: Tags, working: boolean, event: GuildEvent, now: string, calendar = false) {
  const label = event.kind === "general" ? "View event" : "View run";
  const start = new Date(event.startsAt);
  const when = localTime.format(start);
  const day = eventDayWord(event.startsAt, now, zone) ?? shortDay.format(start);

  const button = openButton(h, working, event, calendar ? "calendar-grid" : "agenda").attr(
    "aria-label",
    `${label}, ${event.status === "cancelled" ? "cancelled " : ""}${event.title}, ${day}, ${when}`,
  );

  if (!calendar) return button.class("events-open").children(label);

  return button
    .attr("data-official", String(event.kind === "raid" && !event.unofficial))
    .children(
      h.time.attr("datetime", event.startsAt).children([eventStateLabel(event, now), when].filter(Boolean).join(", ")),
      event.title,
    );
}

function agendaRow(h: Tags, working: boolean, event: GuildEvent, now: string, scheduled: boolean, status?: EventMembership) {
  const date = new Date(event.startsAt);
  const state = eventStateLabel(event, now);

  const post =
    scheduled && event.publishAt !== null && event.status !== "cancelled" && !eventHeld(event)
      ? `Posts ${localDateTime.format(new Date(event.publishAt))}. `
      : "";

  const isMine = status === "You're in" || status === "You lead";

  return h.article
    .key(event.id)
    .class("events-row")
    .attrs({
      "data-state": event.status,
      "data-official": String(event.kind === "raid" && !event.unofficial),
      "data-mine": isMine ? "true" : undefined,
    })
    .children(
      h.time.attr("datetime", event.startsAt).children(localTime.format(date)),
      h.div.class("events-row-body").children(
        h.div.class("events-row-title").children(
          h.h3(event.title),
          h.div.class("events-row-tags").children(
            state && h.span.class("events-state").attr("data-tone", stateTagTone(state)).children(state),
            status && membershipTag(h, status),
          ),
        ),
        h.p(h.strong(runKindLabel(event)), `, ${post}${attendanceLine(event, now, status)}`),
      ),
      eventButton(h, working, event, now),
    );
}

function skeletons(h: Tags) {
  return h.div
    .class("events-skeletons")
    .attr("aria-hidden", "true")
    .children(Array.from({ length: 5 }, (_, index) => h.div.key(String(index)).class("events-skeleton")));
}

function emptyCard(h: Tags, data: Extract<Schedule, { view: "list" }>, working: boolean) {
  if (!data.loaded) {
    return h.div.class("events-loading-list").children(
      h.p.class("events-help").attrs({ role: "status", "aria-live": "polite" }).children("Loading runs."),
      skeletons(h),
    );
  }

  const btn = (onPress: EventAction, label: string, primary = false) =>
    press(h, working, onPress).class(primary ? PRIMARY_BTN : SECONDARY_BTN).children(label);

  if (data.more) {
    return stateCard(h, "No matches loaded yet", "Load older entries to keep looking.", [btn(click("load-more"), "Load more runs", true)], "events-empty");
  }

  if (data.kind !== "all") {
    return stateCard(
      h,
      "No matching runs",
      "Nothing matches this filter right now.",
      [btn(eventAction.Kind({ kind: "all" }), "Show all runs", true), btn(click("create"), "Organize a run")],
      "events-empty",
    );
  }

  if (data.period === "past") {
    return stateCard(
      h,
      "No past runs",
      "Completed runs appear here after they end.",
      [btn(eventAction.Period({ period: "upcoming" }), UPCOMING_RUNS_LABEL, true)],
      "events-empty",
    );
  }

  if (data.period === "drafts" || data.period === "scheduled") {
    return stateCard(
      h,
      data.period === "drafts" ? "No saved drafts" : "No scheduled posts",
      "Drafts and scheduled posts appear here until they go live.",
      [btn(click("create"), "Organize a run", true), btn(eventAction.Period({ period: "upcoming" }), UPCOMING_RUNS_LABEL)],
      "events-empty",
    );
  }

  return stateCard(
    h,
    "Nothing is planned yet",
    "Pick a night and the guild will see it in #lfg.",
    [btn(click("create"), "Organize a run", true), btn(eventAction.Period({ period: "past" }), "See past runs")],
    "events-empty",
  );
}

function scheduleView(h: Tags, data: Schedule, working: boolean) {
  const { now, mine } = data;
  const status = new Map(mine.map((item) => [item.event.id, item.membership]));

  if (data.view === "list") {
    const groups: { readonly key: string; readonly first: GuildEvent; readonly events: GuildEvent[] }[] = [];

    for (const event of data.visible) {
      const key = eventDate(event.startsAt, zone);
      const last = groups.at(-1);

      if (last?.key === key) last.events.push(event);
      else groups.push({ key, first: event, events: [event] });
    }

    return h.div
      .class("events-agenda")
      .attr("data-agenda", "")
      .children(
        data.visible.length === 0
          ? emptyCard(h, data, working)
          : groups.flatMap(({ key, first, events }, groupIndex) => {
              const date = new Date(first.startsAt);
              const word = eventDayWord(first.startsAt, now, zone);
              const primary = word ?? weekdayLong.format(date);
              const secondary = word ? shortDay.format(date) : monthDay.format(date);

              return [
                h.h2
                  .key("day-" + key)
                  .class("events-day-heading")
                  .children(
                    h.b(primary),
                    h.span(secondary),
                    groupIndex === 0 && h.span.class("events-zone-inline").attr("data-viewer-zone", "").children("All times are local"),
                  ),
                ...events.map((event) => agendaRow(h, working, event, now, data.scheduled, status.get(event.id))),
              ];
            }),
      );
  }

  const { month, days, selected, today } = data;
  const selectedRuns = days.find((day) => day.date === selected)?.runs ?? [];

  return h.div.attr("data-calendar", "").children(
    h.div.class("events-month").children(
      h.h2.attrs({ "data-month-label": "", "aria-live": "polite" }).children(eventMonthLabel(month)),
      h.div.class("events-actions").children(
        press(h, working, eventAction.Month({ step: -1 }))
          .attrs({ "data-month": "-1", "aria-label": "Previous month" })
          .children("‹"),
        press(h, working, eventAction.Month({ step: 0 }))
          .attr("data-this-month", "")
          .children("This month"),
        press(h, working, eventAction.Month({ step: 1 }))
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
                press(h, working, eventAction.SelectDay({ date }))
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

type Detail = { event: GuildEvent; state: ReturnType<typeof eventStateLabel>; memberId: string | null; closed: boolean; withdrawn: boolean; now: string };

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

function signupBanner(
  event: GuildEvent,
  roster: ReturnType<typeof eventRoster>,
  confirmedCount: number,
  own: Attendee | undefined,
  closed: boolean,
  withdrawn: boolean,
  now: string,
) {
  const optionName = event.options.find((o) => o.id === own?.optionId)?.label;
  const subject = event.kind !== "general" ? "run" : "event";
  const hasRoles = eventHasRoles(event);
  const bg = event.kind === "battleground";
  const countLine = event.capacity === null ? `${confirmedCount} in.` : `${confirmedCount} of ${event.capacity} in.`;
  const inHeadline = `You're in${hasRoles && optionName ? ` as ${roleArticle(optionName)}` : ""}`;
  const waitTitle = "You're on the waiting list";
  const closedNote = "Signups are closed.";
  const waitFor = `waiting for ${optionName ?? "a place"}`;
  const waitDetail = bg ? "On the waiting list." : `W${waitFor.slice(1)}.`;

  if (withdrawn) {
    return {
      headline: "Signup withdrawn.",
      detail: hasRoles ? "Pick another role anytime before the start." : "You can rejoin anytime before the start.",
      signedIn: false,
    };
  }

  if (closed) {
    if (event.status === "cancelled" || Date.parse(event.endsAt) <= Date.parse(now)) {
      const headline = `This ${subject} ${event.status === "cancelled" ? "was cancelled" : "has ended"}`;
      let ownNote = "";

      if (own) {
        if (own.status === "waiting") ownNote = `You were ${bg ? "on the waiting list" : waitFor}. `;
        else ownNote = `You were in${optionName && hasRoles ? ` as ${roleArticle(optionName)}` : ""}. `;
      }

      return { headline, detail: `${ownNote}${closedNote}`, signedIn: false };
    }

    if (!own) return { headline: "Signups are closed", detail: countLine, signedIn: false };

    if (own.status === "waiting") {
      return { headline: waitTitle, detail: bg ? closedNote : `${waitDetail} ${closedNote}`, signedIn: false };
    }

    return { headline: inHeadline, detail: closedNote, signedIn: true };
  }

  const needed = roster.filter((r) => r.open !== null && r.open > 0).map((r) => `${r.open} ${r.label.toLowerCase()}`);
  const totalOpen = roster.reduce((sum, r) => sum + (r.open ?? 0), 0);

  if (own) {
    if (own.status === "waiting") {
      return { headline: waitTitle, detail: waitDetail, signedIn: false };
    }

    const needLine = hasRoles ? (needed.length ? `Still needs ${needed.join(" and ")}.` : "Group is full.") : "";

    return {
      headline: inHeadline,
      detail: needLine ? `${countLine} ${needLine}` : countLine,
      signedIn: true,
    };
  }

  if (hasRoles) {
    if (event.unofficial) {
      return { headline: event.capacity !== null && confirmedCount >= event.capacity ? "Group is full" : "Pick a role", detail: countLine, signedIn: false };
    }

    return {
      headline: totalOpen > 0 ? "Pick a role" : "Group is full",
      detail: totalOpen > 0 ? `${totalOpen} ${totalOpen === 1 ? "place is" : "places are"} open.` : "Join a role's waiting list.",
      signedIn: false,
    };
  }

  if (bg) {
    const open = event.capacity === null ? null : Math.max(0, event.capacity - confirmedCount);
    let headline = "Open group";

    if (open === 0) headline = "Group is full";
    else if (open !== null) headline = `${open} ${open === 1 ? "place" : "places"} open`;

    return { headline, detail: countLine, signedIn: false };
  }

  return { headline: "Pick an option", detail: "Choose an option to sign up. A full option puts you on its waiting list.", signedIn: false };
}

function roleActionInfo(role: ReturnType<typeof eventRoster>[number], own: Attendee | undefined) {
  if (own?.optionId === role.id) {
    const text = own.status === "waiting" ? "Waiting" : "You're in";

    return { text, ariaLabel: `${text} as ${role.label}`, cls: ROLE_CURRENT_BTN };
  }

  if (role.open === 0) return { text: "Waitlist", ariaLabel: `Join waiting list as ${role.label}`, cls: SECONDARY_BTN };

  if (own) return { text: `Switch to ${role.label}`, ariaLabel: `Switch to ${role.label}`, cls: SECONDARY_BTN };

  return { text: "Join", ariaLabel: `Join as ${role.label}`, cls: PRIMARY_BTN };
}

function attendeeLi(
  h: Tags,
  attendee: Pick<Attendee, "memberId" | "displayName">,
  memberId: string | null,
  optionLabel?: string,
) {
  const me = memberId !== null && attendee.memberId === memberId;

  return h.li
    .key(attendee.memberId)
    .class(me && "events-me")
    .children(me ? `${attendee.displayName} (you)` : attendee.displayName, optionLabel && ", ", optionLabel && h.span(optionLabel));
}

function optionBtn(
  h: Tags,
  disabled: boolean,
  optionId: string,
  cls: string,
  selected: boolean,
  label: string,
  ariaLabel?: string,
) {
  return press(h, disabled, eventAction.Signup({ optionId }))
    .key(optionId)
    .ref(ref("signup-" + optionId))
    .class(cls)
    .attrs({
      "data-signup-option": optionId,
      "aria-label": ariaLabel,
      "aria-pressed": selected ? "true" : "false",
    })
    .children(label);
}

function roleSection(
  h: Tags,
  role: ReturnType<typeof eventRoster>[number],
  own: Attendee | undefined,
  memberId: string | null,
  closed: boolean,
  working: boolean,
) {
  const selected = own?.optionId === role.id;
  const action = roleActionInfo(role, own);

  return h.section
    .key(role.id)
    .class("events-role")
    .attr("data-selected", String(selected))
    .children(
      h.div.class("events-role-heading").children(
        h.h4(
          roleBadgeIcon(h, role.id),
          role.capacity === null ? [role.label, " ", h.em(String(role.confirmed.length))] : [role.label, " ", h.em(`${role.confirmed.length} of ${role.capacity}`)],
        ),
        !closed && optionBtn(h, working, role.id, action.cls, selected, action.text, action.ariaLabel),
      ),
      h.ul(
        role.confirmed.map((a) => attendeeLi(h, a, memberId)),
        role.open !== null && role.open > 0 && h.li.class("events-open-place").children(`${role.open} open`),
      ),
    );
}

function attendeeItems(h: Tags, event: GuildEvent, attendees: readonly Attendee[], memberId: string | null) {
  return attendees.map((a) =>
    attendeeLi(h, a, memberId, event.kind === "battleground" ? undefined : (event.options.find((o) => o.id === a.optionId)?.label ?? "")),
  );
}

function detailView(h: Tags, { event, state, closed, memberId, withdrawn, now }: Detail, working: boolean) {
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
  const banner = signupBanner(event, roster, confirmed.length, own, closed, withdrawn, now);
  const bgOption = battleground ? event.options[0] : undefined;

  return h.div(
    h.div
      .class("events-detail-title")
      .children(
        h.h2.id("event-title").attr("tabindex", "-1").children(event.title),
        state && h.span.class("events-state").attr("data-detail-state", "").attr("data-tone", stateTagTone(state)).children(state),
      ),
    h.p
      .class("events-time")
      .children(range.formatRange(new Date(event.startsAt), new Date(event.endsAt))),
    (organizer !== null || memberGroup) &&
      help(
        h,
        `${organizer ? `Organized by ${organizer}.` : ""}${memberGroup ? `${organizer ? " " : ""}This is not an official guild raid.` : ""}`,
      ),
    h.p.class("events-description").attr("data-event-description", "").children(event.description),
    event.status !== "draft" &&
      h.section
        .class("events-signup")
        .attrs({ "data-signup": "", "aria-labelledby": "signup-title" })
        .children(
          h.div
            .class("events-signup-status")
            .attrs({ "data-signed-in": banner.signedIn ? "true" : undefined })
            .children(
              h.div(
                h.h3
                  .ref(Html.ref("signup-title", "h3"))
                  .id("signup-title")
                  .attr("tabindex", "-1")
                  .children(banner.headline),
                h.p.attrs({ "data-my-signup": "", role: "status" }).children(banner.detail),
              ),
              own !== undefined &&
                !closed &&
                press(h, working, eventAction.Signup({ optionId: null }))
                  .class(QUIET_BTN)
                  .attr("data-withdraw", "")
                  .children("Leave"),
              battleground &&
                bgOption &&
                !closed &&
                own === undefined &&
                h.div
                  .class("events-actions")
                  .attr(SIGNUP_OPTIONS_ATTR, "")
                  .children(
                    optionBtn(h, working, bgOption.id, full ? SECONDARY_BTN : PRIMARY_BTN, false, full ? "Join waiting list" : "Join group"),
                  ),
            ),
          hasRoles
            ? h.section.attrs({ "data-dungeon-roster": "", "aria-label": "Group roles" }).children(
                h.div
                  .class("events-role-roster")
                  .children(roster.map((role) => roleSection(h, role, own, memberId, closed, working))),
              )
            : !battleground
              ? h.div
                  .class("events-actions")
                  .attr(SIGNUP_OPTIONS_ATTR, "")
                  .children(
                    event.options.map((option) => {
                      const bucket = roster.find((item) => item.id === option.id);
                      const count = bucket?.confirmed.length ?? 0;
                      const label = `${option.emoji === null ? "" : `${option.emoji} `}${option.label} (${count}${option.capacity === null ? "" : `/${option.capacity}`})`;

                      return optionBtn(
                        h,
                        working || closed,
                        option.id,
                        own === undefined && bucket?.open !== 0 ? PRIMARY_BTN : SECONDARY_BTN,
                        own?.optionId === option.id,
                        label,
                      );
                    }),
                  )
              : own !== undefined &&
                bgOption &&
                h.div
                  .class("events-actions")
                  .attr(SIGNUP_OPTIONS_ATTR, "")
                  .children(
                    optionBtn(h, true, bgOption.id, ROLE_CURRENT_BTN, true, own.status === "waiting" ? "On waiting list" : "You're in"),
                  ),
        ),
    h.div
      .class("events-attendance")
      .children(
        !hasRoles &&
          h.section
            .class("events-role")
            .children(
              h.h3
                .children(
                  `${battleground ? "Players" : "Attendees"} `,
                  h.em(`${confirmed.length}${event.capacity === null ? "" : ` of ${event.capacity}`}`),
                ),
              confirmed.length === 0
                ? h.p.class("events-help").attr("data-attendees", "").children("None yet")
                : h.ul.attr("data-attendees", "").children(attendeeItems(h, event, confirmed, memberId)),
            ),
        (!hasRoles || waiting.length > 0) &&
          h.section
            .class("events-role")
            .children(
              h.h3.attr("data-waiting-heading", "").children("Waiting list ", h.em(String(waiting.length))),
              waiting.length === 0
                ? h.p.class("events-help").attr("data-waiting", "").children("None yet")
                : h.ol.attr("data-waiting", "").children(attendeeItems(h, event, waiting, memberId)),
            ),
      ),
  );
}

function calendarSelect(h: Tags, { calendars, calendarsLoading, autoCalendar, eventCalendar }: Model, forEvent: boolean) {
  return h.select
    .value(forEvent ? eventCalendar : autoCalendar)
    .on("change", ({ value }) => eventAction.Calendar({ forEvent, value }))
    .attr(forEvent ? "data-event-google-calendar" : "data-google-calendar", "")
    .attr("aria-label", forEvent ? undefined : "Google Calendar")
    .children(
      h.option
        .attr("value", "")
        .children(calendarsLoading ? "Loading calendars…" : calendars.length === 0 ? "No writable calendars" : "Choose a calendar"),
      calendars.map((calendar) => h.option.key(calendar.id).attr("value", calendar.id).children(calendar.name)),
    );
}

export const GOOGLE_CHECK_FAILED = "The calendar connection could not be checked.";

function googleSummary(google: Model["google"]): string {
  if (google === null) return GOOGLE_CHECK_FAILED;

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
          .class(PRIMARY_BTN)
          .attr("hidden", hidden(!google?.configured || google.connected || google.disconnectPending))
          .children("Connect Google Calendar"),
        control(h, "google-disconnect", working)
          .class(QUIET_BTN)
          .attr("hidden", hidden(!google?.connected && !google?.disconnectPending))
          .children(google?.disconnectPending ? "Retry disconnect" : "Disconnect"),
        control(h, "google-refresh", working).class(QUIET_BTN).children("Refresh connection"),
      ),
      h.div.attrs({ "data-google-connected": "", hidden: hidden(!google?.connected) }).children(
        h.label.attr("data-calendar-setting", "").children("Calendar", calendarSelect(h, m, false)),
        help(h, "Open an event to sync it to this calendar. Later event changes update the synced copy."),
        h.div.attrs({ "data-google-auto": "", hidden: hidden(!session?.canManage) }).children(
          help(h, "Automatically sync future published events that you can access to the selected calendar."),
          h.div
            .class("events-actions")
            .children(
              control(h, "google-auto-save", working).class(SECONDARY_BTN).children("Enable automatic sync"),
              control(h, "google-auto-disable", working).class(QUIET_BTN).children("Disable automatic sync"),
            ),
          help(
            h,
            google?.autoSyncCalendarId === null
              ? "Automatic sync is off."
              : `Automatic sync uses ${automatic?.name ?? "the saved calendar"}.`,
          ),
        ),
      ),
      status(h, m, "googleNotice"),
    );
}

const PERIODS: readonly (readonly [Model["period"], string, boolean?])[] = [
  ["upcoming", "Upcoming"],
  ["past", "Past"],
  ["drafts", "Drafts", true],
  ["scheduled", "Scheduled", true],
];

const VIEWS: readonly (readonly [Model["view"], string])[] = [
  ["list", "List"],
  ["calendar", "Calendar"],
];

const KINDS: readonly (readonly [Model["kind"], string])[] = [
  ["all", "All"],
  ["dungeon", "Dungeons"],
  ["battleground", "Battlegrounds"],
  ["raid", "Raids"],
];

function filters(h: Tags, { period, kind, view, session, working }: Model) {
  const toggle = (pressed: boolean, onClick: EventAction, label: string, extra?: Record<string, string | undefined>) =>
    h.button
      .disabled(working)
      .attrs({ type: "button", "aria-pressed": pressed ? "true" : "false", ...extra })
      .on("click", onClick)
      .children(label);

  return [
    h.div.class("events-toolbar").children(
      h.div
        .class("events-periods")
        .attrs({ role: "group", "aria-label": "Show events" })
        .children(
          PERIODS.map(([value, label, manager]) =>
            toggle(period === value, eventAction.Period({ period: value }), label, { hidden: hidden(!!manager && !session?.canManage) }),
          ),
        ),
      h.div
        .class("events-browse-actions")
        .children(
          h.div
            .class("events-view")
            .attrs({ role: "group", "aria-label": "Schedule view" })
            .children(VIEWS.map(([value, label]) => toggle(view === value, eventAction.View({ view: value }), label, { "data-view": value }))),
        ),
    ),
    h.div.class("events-kinds-bar").children(
      h.div
        .class("events-kinds")
        .attrs({ role: "group", "aria-label": "Event type" })
        .children(KINDS.map(([value, label]) => toggle(kind === value, eventAction.Kind({ kind: value }), label, { "data-kind": value }))),
      control(h, "refresh", working)
        .class("events-icon-btn")
        .attrs({ "aria-label": "Refresh events", title: "Refresh events" })
        .children(
          h.svg
            .attrs({ viewBox: "0 0 24 24", "aria-hidden": "true" })
            .children(h.path.attr("d", "M20 11a8 8 0 1 0-2.3 6.3M20 4v7h-7")),
        ),
    ),
    view === "calendar" && h.p.class("events-help events-zone").attr("data-viewer-zone", "").children("All times are local."),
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
  const memberId = m.session?.memberId ?? null;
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

    return scheduleView(h, { view, mine, now, memberId, month, today, days, selected }, working);
  }

  return scheduleView(
    h,
    { view, visible, mine, now, memberId, scheduled: period === "scheduled", loaded: m.loaded, more: m.more, period, kind },
    working,
  );
}

function accessStateCard(h: Tags, m: Model) {
  const { access, working, activity, notice } = m;

  if (access === "loading") {
    return h.div.class("events-loading-state").children(status(h, m, "notice"), skeletons(h));
  }

  const retryBtn = (primary: boolean) =>
    control(h, "retry-access", working)
      .class(primary ? PRIMARY_BTN : SECONDARY_BTN)
      .children(activity ? "Connect with Discord" : "Try again");

  if (access === "expired") {
    const body =
      notice.message && notice.message !== "Working…" && notice.message !== "Loading runs."
        ? notice.message
        : "Your Discord session ended.";

    return stateCard(
      h,
      "Sign in again",
      body,
      [
        activity
          ? retryBtn(true)
          : h.a.class(PRIMARY_LINK_BTN).attrs({ href: "/events/auth/login", "data-login": "" }).children("Sign in with Discord"),
      ],
    );
  }

  if (access === "denied") {
    return stateCard(
      h,
      "This page is for the guild",
      "Your Discord account is not in Tiger Team right now. If that is wrong, ask an officer.",
      [
        !activity && h.a.class(PRIMARY_LINK_BTN).attr("href", "/apply").children("Apply to Tiger Team"),
        retryBtn(activity),
      ],
    );
  }

  const raw = notice.failed && notice.message && notice.message !== "Working…" ? notice.message : "";

  const body = raw
    ? raw.includes("signups are safe")
      ? raw
      : `${raw} Your signups are safe.`
    : "The guild server did not answer. Your signups are safe.";

  return stateCard(h, "Events didn't load", body, [retryBtn(true)]);
}

function content(h: Tags, m: Model, runs: Memberships) {
  if (m.board.open) return h.div.class("events-full-content").attrs({ "data-events-content": "", hidden: "" });

  const { session, working, showAll, now } = m;

  return h.div
    .class("events-full-content")
    .attrs({ "data-events-content": "" })
    .children(
      h.div.class("events-heading").children(
        h.h1("Guild events"),
        h.div.class("run-actions").children(
          control(h, "rosters-open", working)
            .class(SECONDARY_BTN)
            .attr("hidden", hidden(!session?.canManageRosters || m.board.open))
            .children("Raid rosters"),
          control(h, "create", working).class(PRIMARY_BTN).attr("hidden", hidden(!session)).children("Organize a run"),
        ),
      ),
      session ? status(h, m, "notice") : accessStateCard(h, m),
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
            .children(personalRuns(h, { runs, showAll, now, memberId: session?.memberId ?? null }, working)),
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
          .class(SECONDARY_BTN)
          .attr(
            "hidden",
            hidden(
              !session?.canManageRosters || event.kind !== "raid" || event.unofficial || event.status === "cancelled" || started,
            ),
          )
          .children("Open roster"),
        control(h, "edit", working)
          .class(SECONDARY_BTN)
          .attr("hidden", hidden(started))
          .children("Edit " + subject),
        control(h, "publish", working)
          .class(PRIMARY_BTN)
          .attr("hidden", hidden(!session?.canManage || (event.status !== "draft" && !m.retryPublish)))
          .children("Publish in Discord"),
        control(h, "cancel-event", working)
          .class(QUIET_BTN)
          .children("Cancel " + subject),
        control(h, "cancel-series", working)
          .class(QUIET_BTN)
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
              control(h, "cancel-no", working).class(SECONDARY_BTN).children(series ? "Keep weekly raid" : "Keep " + subject),
            ),
        ),
    );
}

function dialogLabel(event: GuildEvent): string {
  if (event.kind === "dungeon") return "Dungeon run in #lfg";

  if (event.kind === "battleground") return "Battleground in #lfg";

  if (event.kind !== "raid") return "Guild event";

  if (event.unofficial) return "Member raid group in #optional-raids";

  return `${event.seriesId === undefined ? "Guild raid" : "Weekly guild raid"} in ${eventChannelName("raid", false, event.optional)}`;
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
        .children(detailView(h, { event, closed, state, withdrawn, now: detailTime, memberId: m.session?.memberId ?? null }, working)),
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
            control(h, "google-sync", working).class(SECONDARY_BTN).children("Sync this event"),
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
                    control(h, "logout", m.working).class(QUIET_BTN).attr("hidden", hidden(!m.session)).children("Sign out"),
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
          SelectDay: ({ date }) => $.set({ ...$.model, calendarDay: date }),
          Kind: ({ kind }) => $.set({ ...$.model, kind }),
          View: ({ view }) => $.set({ ...$.model, view }),
          Check: (check) =>
            $.model.editor
              ? $.set({ ...$.model, editorDiscard: false, editor: { ...$.model.editor, [check.name]: check.checked } })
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
