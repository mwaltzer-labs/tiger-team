import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { dungeonSignupAction, dungeonSignupLabel, eventRoster } from "@tiger/core/event-roster";
import { type GuildEvent, addCalendarDays, rosterAccessRecovery, calendarRuns, calendarDates, eventAddMinutes, eventMonthLabel, eventDate, eventDayWord, eventInstant, eventLocalTime, eventEditorStart, eventGuildTime, eventTimeParts, eventTimeValue, eventSettingsText, eventSignupClosed, eventAccessWasLost, eventCanManage, eventChannelName, eventStateLabel, formatCalendarDate, guildEventSchema, memberEvents, moveEventMonth, organizerName, scheduleEvents } from "./events.ts";

const decodeGuildEvent = Schema.decodeUnknownSync(guildEventSchema);

const baseEvent = {
  id: "event-one", creatorId: "organizer", title: "Raid preparation", description: "Read the plan.",
  startsAt: "2026-11-04T02:00:00Z", endsAt: "2026-11-04T04:00:00Z", timeZone: "America/Chicago",
  channelId: "100000000000000001", status: "published", capacity: 20,
  options: [{ id: "attending", label: "Attending", capacity: null }], reminderMinutes: [30], repeat: null,
  version: 1, attendees: [],
};

test("raid organizer names use the API value and only member groups fall back to the creator", () => {
  const attendee = { memberId: "organizer", displayName: "Creator", optionId: "attending", status: "confirmed", joinedAt: baseEvent.startsAt, sequence: 1 };
  const raid = { ...baseEvent, kind: "raid", attendees: [attendee] };
  const missing = decodeGuildEvent(raid);

  assert.equal(missing.organizerName, null);
  assert.equal(organizerName(missing), null);
  assert.equal(organizerName(decodeGuildEvent({ ...raid, organizerName: "  " })), null);
  assert.equal(organizerName(decodeGuildEvent({ ...raid, unofficial: true, organizerName: "  API name  " })), "API name");
  assert.equal(organizerName(decodeGuildEvent({ ...raid, unofficial: true, organizerName: "  " })), "Creator");
  assert.equal(organizerName(decodeGuildEvent({ ...raid, unofficial: true, attendees: [] })), null);
  assert.equal(organizerName(decodeGuildEvent({ ...raid, kind: "dungeon", organizerName: "API name" })), null);
});

test("a member raid group posts in #optional-raids and belongs to its organizer, an official raid stays in #official-raids for officers, and an optional raid goes to #optional-raids", () => {
  const group = decodeGuildEvent({ ...baseEvent, kind: "raid", unofficial: true });
  const official = decodeGuildEvent({ ...baseEvent, kind: "raid" });
  const owner = { memberId: "organizer", canManage: false };

  assert.deepEqual([eventChannelName("raid", group.unofficial), eventChannelName("raid", official.unofficial), eventChannelName("raid", false, true), eventChannelName("dungeon")], ["#optional-raids", "#official-raids", "#optional-raids", "#lfg"]);
  assert.deepEqual([eventCanManage(group, owner), eventCanManage(official, owner)], [true, false]);
});

test("an official raid can be an optional run, and an older event is not optional", () => {
  assert.equal(decodeGuildEvent({ ...baseEvent, kind: "raid" }).optional, false);
  assert.equal(decodeGuildEvent({ ...baseEvent, kind: "raid", optional: true }).optional, true);
});

test("members manage only their own dungeons and battlegrounds while officers manage all event kinds", () => {
  const owner = { memberId: "organizer", canManage: false };

  for (const run of [
    decodeGuildEvent({ ...baseEvent, kind: "dungeon" }),
    decodeGuildEvent({ ...baseEvent, kind: "battleground", capacity: 10, options: [{ id: "player", label: "Player", capacity: null }] }),
  ]) {
    assert.equal(run.creatorId, "organizer");
    assert.equal(eventCanManage(run, owner), true);
    assert.equal(eventCanManage(run, { memberId: "other", canManage: false }), false);
    assert.equal(eventCanManage(run, { memberId: "officer", canManage: true }), true);
    assert.equal(eventCanManage(run, null), false);
  }

  assert.equal(eventCanManage(decodeGuildEvent(baseEvent), owner), false);
});

test("cancelled runs keep a clear state regardless of dates or saved attendance", () => {
  const now = "2026-11-03T18:00:00Z";
  const event = decodeGuildEvent({ ...baseEvent, status: "cancelled", publishAt: "2026-11-03T22:00:00Z" });

  assert.equal(eventStateLabel(event, now), "Cancelled");
  assert.equal(eventStateLabel(event, "2026-12-01T00:00:00Z"), "Cancelled");
  assert.equal(eventStateLabel(decodeGuildEvent({ ...baseEvent, status: "draft" }), now), "Draft");
  assert.equal(eventStateLabel(decodeGuildEvent({ ...baseEvent, publishAt: "2026-11-03T22:00:00Z" }), now), "Scheduled");
  assert.equal(eventStateLabel(decodeGuildEvent({ ...baseEvent, publishAt: "2026-11-03T17:00:00Z" }), now), "Scheduled", "a post time that has passed is not a posted card");
  assert.equal(eventStateLabel(decodeGuildEvent({ ...baseEvent, publishAt: "2026-11-03T17:00:00Z", cardPosted: true }), now), null, "the receipt of the card ends the hold");
  assert.equal(eventStateLabel(decodeGuildEvent({ ...baseEvent, cardUnconfirmed: true }), now), "Scheduled", "a card that the bot could not confirm holds the event, with or without a post time");
  assert.equal(eventStateLabel(decodeGuildEvent({ ...baseEvent, cardUnconfirmed: true, cardPosted: true }), now), null, "a card that was posted once is never held again");
  assert.equal(eventStateLabel(decodeGuildEvent(baseEvent), now), null);
  assert.equal(eventStateLabel(decodeGuildEvent(baseEvent), "2026-11-04T05:00:00Z"), "Ended");
});

test("schedule includes an event in progress and separates drafts from past events", () => {
  const current = decodeGuildEvent(baseEvent);
  const past = decodeGuildEvent({ ...baseEvent, id: "past", startsAt: "2026-10-01T02:00:00Z", endsAt: "2026-10-01T04:00:00Z" });
  const draft = decodeGuildEvent({ ...baseEvent, id: "draft", status: "draft" });
  const now = "2026-11-04T03:00:00Z";

  assert.deepEqual(scheduleEvents([past, draft, current], "upcoming", now).map(event => event.id), ["event-one"]);
  assert.deepEqual(scheduleEvents([past, draft, current], "past", now).map(event => event.id), ["past"]);
  assert.deepEqual(scheduleEvents([past, draft, current], "drafts", now).map(event => event.id), ["draft"]);
});

test("calendar includes complete weeks across year and leap month boundaries", () => {
  const days = calendarDates("2028-02");

  assert.equal(days.length % 7, 0);
  assert.equal(days[0]?.date, "2028-01-30");
  assert.ok(days.some(day => day.date === "2028-02-29" && day.inMonth));
  assert.equal(moveEventMonth("2026-12", 1), "2027-01");
  assert.equal(moveEventMonth("2027-01", -1), "2026-12");
});

test("event dates follow the viewer zone when UTC is already the next day", () => {
  assert.equal(eventDate(baseEvent.startsAt, "America/Chicago"), "2026-11-03");
  assert.equal(eventDate(baseEvent.startsAt, "Asia/Tokyo"), "2026-11-04");
});

test("editor preserves a saved named-zone time across the daylight saving change", () => {
  assert.equal(eventLocalTime("2026-10-29T01:00:00Z", "America/Chicago"), "2026-10-28T20:00");
  assert.equal(eventInstant("2026-10-28T20:00", "America/Chicago"), "2026-10-29T01:00:00Z");
  assert.equal(eventInstant("2026-11-04T20:00", "America/Chicago"), "2026-11-05T02:00:00Z");
});

test("editor refuses missing and repeated local times instead of silently moving an event", () => {
  assert.throws(() => eventInstant("2026-03-08T02:30", "America/Chicago"));
  assert.throws(() => eventInstant("2026-03-08T02:00", "America/Chicago"));
  assert.equal(eventInstant("2026-03-08T01:59", "America/Chicago"), "2026-03-08T07:59:00Z");
  assert.equal(eventInstant("2026-03-08T03:00", "America/Chicago"), "2026-03-08T08:00:00Z");
  assert.throws(() => eventInstant("2026-11-01T01:00", "America/Chicago"));
  assert.throws(() => eventInstant("2026-11-01T01:30", "America/Chicago"));
  assert.equal(eventInstant("2026-11-01T00:59", "America/Chicago"), "2026-11-01T05:59:00Z");
  assert.equal(eventInstant("2026-11-01T02:00", "America/Chicago"), "2026-11-01T08:00:00Z");
  assert.throws(() => eventInstant("2026-10-04T02:15", "Australia/Lord_Howe"));
  assert.throws(() => eventInstant("2026-04-05T01:45", "Australia/Lord_Howe"));
  assert.throws(() => eventInstant("2026-02-30T12:00", "America/Chicago"));
  assert.throws(() => eventInstant("2026-11-04T20:00", "not-a-time-zone"));
  assert.equal(addCalendarDays("2028-02-28", 1), "2028-02-29");
  assert.equal(addCalendarDays("2028-02-29", 1), "2028-03-01");
  assert.equal(eventAddMinutes("2026-10-29T01:00:00Z", 90), "2026-10-29T02:30:00Z");
  assert.equal(formatCalendarDate("2026-11-04", { weekday: "long", month: "long", day: "numeric" }, "en-US"), "Wednesday, November 4");
});

test("new runs use the device date and zone while edits keep the saved zone", () => {
  const now = "2026-11-04T02:00:00Z";

  assert.deepEqual(eventEditorStart(null, "America/Los_Angeles", now), { timeZone: "America/Los_Angeles", localTime: "2026-11-04T20:00" });
  assert.deepEqual(eventEditorStart(null, "Asia/Tokyo", now), { timeZone: "Asia/Tokyo", localTime: "2026-11-05T20:00" });
  assert.deepEqual(eventEditorStart(baseEvent, "Asia/Tokyo", now), { timeZone: "America/Chicago", localTime: "2026-11-03T20:00" });
  assert.deepEqual(eventEditorStart({ startsAt: now, timeZone: "Europe/London" }, "America/Chicago", now), { timeZone: "Europe/London", localTime: "2026-11-04T02:00" });
});

test("guild time preview uses Central daylight saving rules and includes date rollover", () => {
  assert.match(eventGuildTime("2026-07-04T20:00", "America/Los_Angeles"), /Jul 4, 2026.*10:00 PM CDT/u);
  assert.match(eventGuildTime("2026-11-04T20:00", "America/Los_Angeles"), /Nov 4, 2026.*10:00 PM CST/u);
  assert.match(eventGuildTime("2026-11-05T08:00", "Asia/Tokyo"), /Nov 4, 2026.*5:00 PM CST/u);
  assert.throws(() => eventGuildTime("2026-03-08T02:30", "America/Chicago"));
  assert.throws(() => eventGuildTime("2026-11-01T01:30", "America/Chicago"));
});

test("the time control preserves every minute through twelve-hour editing", () => {
  assert.deepEqual(eventTimeParts("00:00"), { hour: "12", minute: "00", period: "AM" });
  assert.deepEqual(eventTimeParts("12:00"), { hour: "12", minute: "00", period: "PM" });
  assert.deepEqual(eventTimeParts("20:07"), { hour: "8", minute: "07", period: "PM" });

  for (let hour = 0; hour < 24; hour++) {
    for (let minute = 0; minute < 60; minute++) {
      const saved = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
      const parts = eventTimeParts(saved);

      assert.equal(eventTimeValue(parts.hour, parts.minute, parts.period), saved);
    }
  }
});

test("the time control refuses incomplete, out-of-range and fractional values", () => {
  for (const [hour, minute, period] of [["", "00", "PM"], ["8", "", "PM"], ["0", "00", "AM"], ["13", "00", "PM"], ["8", "60", "PM"], ["8", "-1", "PM"], ["1.5", "00", "AM"], ["8", "0.5", "AM"], ["1e1", "00", "AM"], ["8", "00", ""], ["8", "00", "pm"]]) {
    assert.equal(eventTimeValue(hour ?? "", minute ?? "", period ?? ""), null);
  }

  assert.equal(eventTimeValue("8", "7", "PM"), "20:07");
  assert.equal(eventInstant(`2026-11-04T${eventTimeValue("8", "7", "PM")}`, "America/Chicago"), "2026-11-05T02:07:00Z");
});

test("legacy event responses keep the original signup and delivery settings", () => {
  const event = decodeGuildEvent(baseEvent);

  assert.equal(event.publishAt, null);
  assert.equal(event.signupClosesAt, null);
  assert.deepEqual(event.requiredRoleIds, []);
  assert.deepEqual(event.attendeeRole, { mode: "none" });
  assert.equal(event.createThread, false);
  assert.equal(event.autoDelete, false);
  assert.deepEqual(event.options[0], { id: "attending", label: "Attending", capacity: null, emoji: null, requiredRoleIds: [], reminders: true });
});

test("scheduled posts exclude drafts and cards that have a receipt, and follow publication time", () => {
  const later = decodeGuildEvent({ ...baseEvent, id: "later", publishAt: "2026-11-03T22:00:00Z" });
  const earlier = decodeGuildEvent({ ...baseEvent, id: "earlier", publishAt: "2026-11-03T20:00:00Z" });
  const draft = decodeGuildEvent({ ...baseEvent, id: "draft", status: "draft", publishAt: "2026-11-03T19:00:00Z" });
  const posted = decodeGuildEvent({ ...baseEvent, id: "posted", publishAt: "2026-11-03T21:00:00Z", deliveryStatus: "posted", cardPosted: true });
  const overdue = decodeGuildEvent({ ...baseEvent, id: "overdue", publishAt: "2026-11-03T17:00:00Z", deliveryStatus: "pending" });
  const repended = decodeGuildEvent({ ...baseEvent, id: "repended", publishAt: "2026-11-03T16:00:00Z", deliveryStatus: "pending", cardPosted: true });
  const unreceipted = decodeGuildEvent({ ...baseEvent, id: "unreceipted", publishAt: "2026-11-03T15:00:00Z", deliveryStatus: "posted" });

  assert.deepEqual(scheduleEvents([later, draft, posted, repended, earlier, overdue, unreceipted], "scheduled", "2026-11-03T18:00:00Z").map(event => event.id), ["unreceipted", "overdue", "earlier", "later"]);
});

test("signup controls follow a custom deadline before or after the event start", () => {
  const early = decodeGuildEvent({ ...baseEvent, signupClosesAt: "2026-11-04T01:00:00Z" });
  const late = decodeGuildEvent({ ...baseEvent, signupClosesAt: "2026-11-04T03:00:00Z" });

  assert.equal(eventSignupClosed(early, "2026-11-04T01:00:00Z"), true);
  assert.equal(eventSignupClosed(late, "2026-11-04T02:30:00Z"), false);
  assert.equal(eventSignupClosed(late, "2026-11-04T03:00:00Z"), true);
  assert.equal(eventSignupClosed(decodeGuildEvent(baseEvent), baseEvent.startsAt), true);
  const scheduled = decodeGuildEvent({ ...baseEvent, publishAt: "2026-11-04T01:00:00Z" });

  assert.equal(eventSignupClosed(scheduled, "2026-11-04T00:59:59Z"), true);
  assert.equal(eventSignupClosed(scheduled, "2026-11-04T01:00:00Z"), true, "the post time has come, but the card is not posted");
  assert.equal(eventSignupClosed(decodeGuildEvent({ ...baseEvent, publishAt: "2026-11-04T01:00:00Z", cardPosted: true }), "2026-11-04T01:00:00Z"), false);
});

test("event responses retain role restrictions, choice reminders and daily or monthly repeats", () => {
  for (const frequency of ["daily", "monthly"]) {
    const event = decodeGuildEvent({ ...baseEvent, repeat: { frequency, interval: 2, count: 4 },
      requiredRoleIds: ["100000000000000002"], attendeeRole: { mode: "existing", roleId: "100000000000000003" },
      options: [{ ...baseEvent.options[0], requiredRoleIds: ["100000000000000004"], reminders: false }] });

    assert.equal(event.repeat?.frequency, frequency);
    assert.deepEqual(event.requiredRoleIds, ["100000000000000002"]);
    assert.deepEqual(event.attendeeRole, { mode: "existing", roleId: "100000000000000003" });
    assert.equal(event.options[0]?.reminders, false);
    assert.deepEqual(event.options[0]?.requiredRoleIds, ["100000000000000004"]);
  }
});


test("dungeon role roster retains names, open places and the waiting-list order", () => {
  const event = decodeGuildEvent({ ...baseEvent, kind: "dungeon", capacity: 5,
    options: [{ id: "tank", label: "Tank", capacity: 1 }, { id: "healer", label: "Healer", capacity: 1 }, { id: "dps", label: "DPS", capacity: 3 }],
    attendees: [
      { memberId: "tank", displayName: "<img src=x onerror=alert(1)>", optionId: "tank", status: "confirmed", sequence: 1, joinedAt: baseEvent.startsAt },
      { memberId: "dps-later", displayName: "Later", optionId: "dps", status: "waiting", sequence: 4, joinedAt: baseEvent.startsAt },
      { memberId: "dps", displayName: "DPS", optionId: "dps", status: "confirmed", sequence: 2, joinedAt: baseEvent.startsAt },
      { memberId: "dps-first", displayName: "First", optionId: "dps", status: "waiting", sequence: 3, joinedAt: baseEvent.startsAt },
    ] });

  const roster = eventRoster(event);

  assert.deepEqual(roster.map(role => [role.label, role.confirmed.length, role.open]), [["Tank", 1, 0], ["Healer", 0, 1], ["DPS", 1, 2]]);
  assert.equal(roster[0]?.confirmed[0]?.displayName, "<img src=x onerror=alert(1)>", "roster names remain text for DOM textContent");
  assert.deepEqual(roster[2]?.waiting.map(attendee => attendee.displayName), ["First", "Later"]);
  const tank = roster[0];
  const healer = roster[1];
  assert.ok(tank && healer);
  assert.equal(dungeonSignupAction(tank), "Waitlist");
  assert.equal(dungeonSignupAction(healer), "Join");
  assert.equal(dungeonSignupAction(tank, { optionId: "tank", status: "confirmed" }), "Joined");
  assert.equal(dungeonSignupAction(tank, { optionId: "tank", status: "waiting" }), "Waiting");
  assert.equal(dungeonSignupLabel(tank), "Join waiting list as Tank");
  assert.equal(dungeonSignupLabel(healer), "Join as Healer");
  assert.equal(dungeonSignupLabel(tank, { optionId: "tank", status: "confirmed" }), "Joined as Tank");
  assert.equal(dungeonSignupLabel(tank, { optionId: "tank", status: "waiting" }), "Waiting as Tank");
});

test("event-specific not-found replies revoke private event views without treating unrelated 404s as access loss", () => {
  const id = "abcdef0123456789";

  for (const path of [`events/${id}`, `events/${id}/signup`, `events/${id}/publish`, `events/${id}/cancel`, `dungeons/${id}`, "battlegrounds/0123456789abcdef"]) {
    assert.equal(eventAccessWasLost(path, 404), true, path);
    assert.equal(eventAccessWasLost(path, 200), false, path);
  }

  for (const path of ["events", "dungeons", "google/status", "google/calendars", "presets/missing", `events/${id}/unrelated`]) {
    assert.equal(eventAccessWasLost(path, 404), false, path);
  }
});


test("date picker and schedule month labels support Gregorian display locales", () => {
  assert.equal(eventMonthLabel("2026-11", "en-US"), "November 2026");
  assert.equal(eventMonthLabel("2026-11", "de-DE"), "November 2026");
  assert.ok(eventMonthLabel("2026-11").includes("2026"));
});

test("your runs lists upcoming published runs that the member organizes or joined", () => {
  const now = "2026-11-03T18:00:00Z";
  const attendee = (memberId: string, status: "confirmed" | "waiting") => ({ memberId, displayName: memberId, optionId: "attending", status, joinedAt: now, sequence: 1 });
  const organized = decodeGuildEvent({ ...baseEvent, id: "organized", kind: "dungeon", creatorId: "me", startsAt: "2026-11-05T02:00:00Z", endsAt: "2026-11-05T04:00:00Z" });
  const joined = decodeGuildEvent({ ...baseEvent, id: "joined", attendees: [attendee("me", "confirmed")] });
  const waiting = decodeGuildEvent({ ...baseEvent, id: "waiting", startsAt: "2026-11-04T03:00:00Z", attendees: [attendee("me", "waiting")] });
  const other = decodeGuildEvent({ ...baseEvent, id: "other" });
  const cancelled = decodeGuildEvent({ ...baseEvent, id: "cancelled", creatorId: "me", status: "cancelled" });
  const draft = decodeGuildEvent({ ...baseEvent, id: "draft", creatorId: "me", status: "draft" });
  const ended = decodeGuildEvent({ ...baseEvent, id: "ended", creatorId: "me", startsAt: "2026-10-01T02:00:00Z", endsAt: "2026-10-01T04:00:00Z" });

  assert.deepEqual(memberEvents([organized, joined, waiting, other, cancelled, draft, ended], "me", now).map(item => [item.event.id, item.membership]),
    [["joined", "You're in"], ["waiting", "Waiting"], ["organized", "You lead"]]);
});

test("start days near now read as today or tomorrow in the viewer's time zone", () => {
  const now = "2026-11-11T22:00:00Z";

  assert.equal(eventDayWord("2026-11-12T02:00:00Z", now, "America/Chicago"), "Today");
  assert.equal(eventDayWord("2026-11-12T18:00:00Z", now, "America/Chicago"), "Tomorrow");
  assert.equal(eventDayWord("2026-11-12T02:00:00Z", now, "Europe/Berlin"), "Tomorrow");
  assert.equal(eventDayWord("2026-11-14T02:00:00Z", now, "America/Chicago"), null);
});

test("roster access loss leaves a visible recovery action on both surfaces", () => {
  for (const status of [401, 403]) {
    const activity = rosterAccessRecovery(status, "activity");
    const website = rosterAccessRecovery(status, "website");

    assert.ok(activity.message && activity.retry && !activity.login);
    assert.ok(website.message && (status === 401 ? website.login : website.retry));
  }
});

test("the phone calendar keeps both runs on the same local night across UTC midnight", () => {
  const earlier = decodeGuildEvent({ ...baseEvent, id: "early", startsAt: "2026-11-03T23:30:00Z" });
  const later = decodeGuildEvent(baseEvent);

  assert.deepEqual(calendarRuns([earlier, later], "America/Chicago").get("2026-11-03"), [earlier, later]);
  assert.deepEqual(calendarRuns([earlier, later], "UTC").get("2026-11-04"), [later]);
});

test("event settings show held publication and preserve signup rules", () => {
  const format = (date: Date): string => date.toISOString();
  const settings = (changes: Partial<GuildEvent>): string => eventSettingsText(decodeGuildEvent({ ...baseEvent, ...changes }), format);
  assert.equal(settings({ kind: "raid", seriesId: "weekly" }), "Repeats every week. Each week has its own signup list. Reminders 30 minutes before start. The roster needs officer confirmation and posts no earlier than 48 hours before the raid. Signups close at the start.");
  assert.equal(settings({ kind: "raid", optional: true, publishAt: "2026-11-03T22:00:00Z", reminderMinutes: [] }), "Posts in Discord 2026-11-03T22:00:00.000Z. Signups close at the start.");
  assert.equal(settings({ kind: "raid", unofficial: true, publishAt: "2026-11-03T22:00:00Z" }), "Reminders 30 minutes before start. Posts in Discord 2026-11-03T22:00:00.000Z. Signups close at the start.");
  assert.equal(settings({ kind: "dungeon", reminderMinutes: [] }), "Signups close at the start.");
  assert.equal(settings({ kind: "battleground", reminderMinutes: [] }), "Signups close at the start.");
  assert.equal(settings({ repeat: { frequency: "weekly", interval: 2, count: 3 }, publishAt: "2026-11-03T22:00:00Z", reminderMinutes: [] }), "Repeats every 2 weeks, 3 events. Posts in Discord 2026-11-03T22:00:00.000Z. Signups close 2026-11-04T02:00:00.000Z.");
  assert.equal(settings({ kind: "raid", unofficial: true, publishAt: "2026-11-03T22:00:00Z", cardUnconfirmed: true }), "Reminders 30 minutes before start. Signups close at the start.");
  assert.equal(settings({ kind: "raid", cardPosted: true }), "Reminders 30 minutes before start. Signups close at the start.");
  assert.equal(settings({ kind: "raid", status: "cancelled" }), "Reminders are off for this cancelled run.");
  assert.equal(settings({ signupClosesAt: "2026-11-03T22:00:00Z", requiredRoleIds: ["role"] }), "Reminders 30 minutes before start. Signups close 2026-11-03T22:00:00.000Z. Signup needs one of the selected guild roles.");
});

test("saved bracketed and offset time zones open and save at the exact local time", () => {
  const start = "2027-01-04T19:00:00Z";
  const bracketed = "2027-01-04T13:00-06:00[America/Chicago]";
  const editor = eventEditorStart({ startsAt: start, timeZone: bracketed }, "UTC", start);

  assert.deepEqual(editor, { timeZone: bracketed, localTime: "2027-01-04T13:00" });
  assert.deepEqual(eventTimeParts(editor.localTime.slice(11)), { hour: "1", minute: "00", period: "PM" });
  assert.equal(eventInstant(editor.localTime, bracketed), start);
  assert.match(eventGuildTime(editor.localTime, bracketed), /Jan 4, 2027.*1:00 PM CST/u);

  for (const [zone, expectedLocal] of [
    ["-06:00", "2027-01-04T13:00"],
    ["-0600", "2027-01-04T13:00"],
    ["-06", "2027-01-04T13:00"],
    ["+05:30", "2027-01-05T00:30"],
    ["+00:00", "2027-01-04T19:00"],
    ["-00:00", "2027-01-04T19:00"],
    ["2027-01-04T19:00:00Z[America/Chicago]", "2027-01-04T13:00"],
    ["2027-01-04T13:00-06:00[!America/Chicago]", "2027-01-04T13:00"],
    ["2027-01-04T13:00-06:00[America/Chicago][u-ca=iso8601]", "2027-01-04T13:00"],
    ["2027-01-04T13:00-06:00[u-ca=iso8601]", "2027-01-04T13:00"],
    ["2027-01-04T13:00-06:00[+05:30]", "2027-01-05T00:30"],
    ["2027-01-04T13:00-06:00", "2027-01-04T13:00"],
    ["2027-01-04T19:00:00Z", "2027-01-04T19:00"],
    ["2027-01-04[America/Chicago]", "2027-01-04T13:00"],
  ] as const) {
    assert.equal(eventLocalTime(start, zone), expectedLocal, zone);
    assert.equal(eventInstant(expectedLocal, zone), start, zone);
    assert.equal(eventDate(start, zone), expectedLocal.slice(0, 10), zone);
  }

  for (const invalid of [
    "Z",
    "+24:00",
    "+05:30:00",
    "2027-01-04",
    "2027-01-04T13:00-06:00:30",
    "2027-01-04T13:00Z[+06:00:00]",
    "-000000-01-04T13:00Z",
    "2027-01-04T13:00-06:00[u-ca=iso8601][America/Chicago]",
    "[America/Chicago]",
  ]) {
    assert.throws(() => eventLocalTime(start, invalid), invalid);
    assert.throws(() => eventInstant("2027-01-04T13:00", invalid), invalid);
  }

  assert.equal(eventLocalTime(start, "+002027-01-04T13:00-06:00[America/Chicago]"), "2027-01-04T13:00");
  assert.equal(eventInstant("2027-01-04T13:00", "+002027-01-04T13:00-06:00[America/Chicago]"), start);
});

test("years 0000 to 0099 keep literal calendar years instead of mapping into the 1900s", () => {
  const days = calendarDates("0099-12");

  assert.equal(days.length % 7, 0);
  assert.ok(days.every(day => !day.date.startsWith("1999-")));
  assert.ok(days.some(day => day.date === "0099-12-01" && day.inMonth));
  assert.ok(days.some(day => day.date === "0099-12-31" && day.inMonth));
  assert.equal(eventInstant("0099-12-10T12:30", "UTC"), "0099-12-10T12:30:00Z");
  assert.equal(addCalendarDays("0099-12-31", 1), "0100-01-01");
  assert.equal(eventLocalTime("0000-06-15T18:00:00Z", "America/Chicago").slice(0, 4), "0000");

  const janZero = calendarDates("0000-01");

  assert.equal(janZero[0]?.date, "-000001-12-26");
  assert.doesNotThrow(() => formatCalendarDate(janZero[0]?.date ?? "", { month: "short", day: "numeric" }));
});

test("new runs advance past skipped local calendar days across dateline jumps", () => {
  assert.deepEqual(
    eventEditorStart(null, "Pacific/Apia", "2011-12-29T17:30:00Z"),
    { timeZone: "Pacific/Apia", localTime: "2011-12-31T20:00" },
  );
  assert.deepEqual(
    eventEditorStart(null, "Pacific/Kwajalein", "1993-08-20T12:00:00Z"),
    { timeZone: "Pacific/Kwajalein", localTime: "1993-08-22T20:00" },
  );
});
