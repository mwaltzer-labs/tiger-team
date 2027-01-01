import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HtmlServer } from "effect/ui/html";
import { editorView, newFields } from "../../src/scripts/events-editor.ts";
import { initialModel, type Model } from "../../src/scripts/events-model.ts";
import { eventsComponent } from "../../src/scripts/events-ui.ts";
import { guildEventSchema } from "../../src/lib/events.ts";

const markup = await readFile(new URL("../../src/components/EventsApp.astro", import.meta.url), "utf8");

const initial = initialModel(false, "2030-06");

const session = { memberId: "1", displayName: "Test member", csrfToken: "fixture", canManage: true, canManageRosters: true };

const event = Schema.decodeUnknownSync(guildEventSchema)({
  id: "10",
  creatorId: "1",
  title: "Practice",
  description: "Fixture",
  kind: "raid",
  unofficial: true,
  startsAt: "2030-06-10T10:00:00Z",
  endsAt: "2030-06-10T11:21:00Z",
  timeZone: "UTC",
  channelId: "3",
  version: 1,
  status: "published",
  capacity: 20,
  options: [{ id: "tank", label: "Tank", capacity: null }],
  repeat: null,
  reminderMinutes: [],
});

function render(changes: Partial<Model>) {
  return Effect.gen(function* () {
    const component = eventsComponent({ ...initial, session, ...changes }, { editorView });
    const result = yield* HtmlServer.renderToHtml(component, {}, { static: true });

    assert.deepEqual(result.failures, []);

    return result.html;
  });
}

it.effect("the app renders its required controls and each field that the save request reads", () =>
  Effect.gen(function* () {
    const page = markup + (yield* render({ editor: newFields(null, "dungeon"), working: true }));

    for (const control of ["data-events-app", "data-events-root", "data-events-bootstrap", "data-create", "data-google-calendar"]) {
      assert.ok(page.includes(control), control);
    }

    for (const field of ["title", "description", "startDate", "startHour", "startMinute", "startPeriod", "durationMinutes", "capacity", "repeatUntil"]) {
      assert.ok(page.includes(`name="${field}"`), field);
    }

    assert.match(page, /<button(?=[^>]*data-create)[^>]*disabled/u);
  }),
);

it.effect("member raids keep saved duration and group capacity without role limits", () =>
  Effect.gen(function* () {
    const editor = newFields(event, "raid");
    const form = yield* render({ editing: event, editor });

    assert.equal(editor.raidSizeNumber, "20");
    assert.match(form, /81 minutes \(saved\)/u);
    assert.doesNotMatch(form, /name="raidTank"/u);
    const details = yield* render({ selected: event, detailTime: "2030-06-01T00:00:00Z" });

    assert.match(details, /Tank <em>0<\/em><\/h4>/u);
    assert.match(details, /data-event-google-calendar/u);
  }),
);

it.effect("opening the roster board skips hidden schedule rows while keeping the hidden rosters landmark closed on schedule", () =>
  Effect.gen(function* () {
    const schedule = yield* render({ events: [event], activeIds: [event.id], upcomingIds: [event.id], loaded: true });

    assert.match(schedule, /data-rosters\b[^>]*\bhidden\b/u);
    assert.match(schedule, /class="events-row"/u);

    const rosterOpen = yield* render({
      events: [event],
      activeIds: [event.id],
      upcomingIds: [event.id],
      loaded: true,
      board: { ...initial.board, open: true },
    });

    assert.match(rosterOpen, /data-events-content\b[^>]*\bhidden\b/u);
    assert.doesNotMatch(rosterOpen, /class="events-row"/u);
  }),
);

it.effect("renders proposal 5 discard confirmation, segmented kind buttons, and inline raid place errors", () =>
  Effect.gen(function* () {
    const raidFields = { ...newFields(null, "raid"), raidHealer: "9" };

    const invalidForm = yield* render({
      editor: raidFields,
      editorTouched: "raidHealer",
      editorInvalid: ["raidHealer"],
      editorDiscard: true,
    });

    assert.match(invalidForm, /name="kind"[^>]*value="raid"[^>]*aria-pressed="true"/u);
    assert.match(invalidForm, /name="raidHealer"[^>]*aria-invalid="true"/u);
    assert.match(invalidForm, /class="events-inline-error"[^>]*data-raid-total[^>]*data-error="true"[^>]*>24 places for a 20-player raid\. Take away 4\.</u);
    assert.match(invalidForm, /Discard changes\?/u);
    assert.match(invalidForm, /data-discard-yes/u);
    assert.match(invalidForm, /data-discard-no/u);
  }),
);

it.effect("renders proposal 2 day headings with distinct tags, proposal 3 switch buttons and empty waitlist, and proposal 6 recovery states", () =>
  Effect.gen(function* () {
    const dungeonEvent = Schema.decodeUnknownSync(guildEventSchema)({
      id: "11",
      creatorId: "2",
      title: "Shadow Labyrinth",
      description: "Bring consumes",
      kind: "dungeon",
      startsAt: "2030-06-10T20:00:00Z",
      endsAt: "2030-06-10T22:00:00Z",
      timeZone: "UTC",
      channelId: "3",
      version: 1,
      status: "published",
      capacity: 5,
      options: [
        { id: "tank", label: "Tank", capacity: 1 },
        { id: "healer", label: "Healer", capacity: 1 },
        { id: "dps", label: "Damage", capacity: 3 },
      ],
      attendees: [
        { memberId: "1", displayName: "Brakka", optionId: "tank", status: "confirmed", joinedAt: "2030-06-10T10:00:00Z", sequence: 1 },
      ],
      repeat: null,
      reminderMinutes: [15],
    });

    const bgEvent = Schema.decodeUnknownSync(guildEventSchema)({
      ...dungeonEvent,
      id: "13",
      kind: "battleground",
      title: "Alterac Valley",
      capacity: 10,
      options: [{ id: "group", label: "Group", capacity: 10 }],
      attendees: [],
    });

    const listHtml = yield* render({
      events: [dungeonEvent],
      activeIds: ["11"],
      upcomingIds: ["11"],
      loaded: true,
      now: "2030-06-10T12:00:00Z",
    });

    assert.match(listHtml, /class="events-day-heading"/u);
    assert.match(listHtml, /<b>Today<\/b>/u);
    assert.match(listHtml, /data-tone="in">You're in<\/span>/u);

    const detailHtml = yield* render({ selected: dungeonEvent, detailTime: "2030-06-10T12:00:00Z" });
    assert.match(detailHtml, /You're in as a tank/u);
    assert.match(detailHtml, /Switch to Healer/u);
    assert.match(detailHtml, /Switch to Damage/u);

    const bgHtml = yield* render({ selected: bgEvent, detailTime: "2030-06-10T12:00:00Z" });
    assert.match(bgHtml, /class="events-primary"[^>]*data-signup-option="group"[^>]*>Join group<\/button>/u);
    assert.match(bgHtml, /<p class="events-help" data-waiting>None yet<\/p>/u);

    const expiredHtml = yield* render({ session: null, access: "expired", notice: { message: "Your Discord session ended.", failed: true } });
    assert.match(expiredHtml, /Sign in again/u);
    assert.match(expiredHtml, /Sign in with Discord/u);
    assert.doesNotMatch(expiredHtml, /data-retry-access/u);

    const deniedHtml = yield* render({ session: null, access: "denied" });
    assert.match(deniedHtml, /Apply to Tiger Team/u);
    assert.match(deniedHtml, /Try again/u);

    const failedHtml = yield* render({ session: null, access: "failed" });
    assert.match(failedHtml, /Your signups are safe\./u);

    const emptyHtml = yield* render({ events: [], activeIds: [], upcomingIds: [], loaded: true });
    assert.match(emptyHtml, /Nothing is planned yet/u);
    assert.match(emptyHtml, /See past runs/u);

    const loadingHtml = yield* render({ session: null, access: "loading" });
    assert.match(loadingHtml, /class="events-skeleton"/u);
  }),
);

it.effect("future unposted official raids use present tense with single Signups are closed text, past and cancelled use past tense, and waiting battleground players avoid Group", () =>
  Effect.gen(function* () {
    const officialRaid = Schema.decodeUnknownSync(guildEventSchema)({
      id: "14",
      creatorId: "2",
      title: "Hyjal Summit",
      description: "Main raid",
      kind: "raid",
      unofficial: false,
      optional: false,
      cardPosted: false,
      startsAt: "2030-06-15T20:00:00Z",
      endsAt: "2030-06-15T22:00:00Z",
      timeZone: "UTC",
      channelId: "3",
      version: 1,
      status: "published",
      capacity: 20,
      options: [
        { id: "tank", label: "Tank", capacity: 2 },
        { id: "healer", label: "Healer", capacity: 5 },
        { id: "dps", label: "Damage", capacity: 13 },
      ],
      attendees: [],
      repeat: null,
      reminderMinutes: [15],
    });

    const tankAttendee = {
      memberId: "1",
      displayName: "Test member",
      optionId: "tank",
      status: "confirmed" as const,
      joinedAt: "2030-06-10T10:00:00Z",
      sequence: 1,
    };

    const healerWaiting = {
      memberId: "1",
      displayName: "Test member",
      optionId: "healer",
      status: "waiting" as const,
      joinedAt: "2030-06-10T10:00:00Z",
      sequence: 2,
    };

    const confirmedHtml = yield* render({
      selected: { ...officialRaid, attendees: [tankAttendee] },
      detailTime: "2030-06-10T12:00:00Z",
    });

    assert.match(confirmedHtml, /<h3[^>]*id="signup-title"[^>]*>You're in as a tank<\/h3>/u);
    assert.match(confirmedHtml, /data-signed-in="true"/u);
    assert.doesNotMatch(confirmedHtml, /You were in/u);
    assert.equal(confirmedHtml.match(/Signups are closed/gu)?.length ?? 0, 1);

    const waitingHtml = yield* render({
      selected: { ...officialRaid, attendees: [healerWaiting] },
      detailTime: "2030-06-10T12:00:00Z",
    });

    assert.match(waitingHtml, /<h3[^>]*id="signup-title"[^>]*>You're on the waiting list<\/h3>/u);
    assert.match(waitingHtml, /Waiting for Healer\. Signups are closed\./u);
    assert.doesNotMatch(waitingHtml, /You were waiting/u);
    assert.equal(waitingHtml.match(/Signups are closed/gu)?.length ?? 0, 1);

    const unsignedHtml = yield* render({
      selected: officialRaid,
      detailTime: "2030-06-10T12:00:00Z",
    });

    assert.match(unsignedHtml, /<h3[^>]*id="signup-title"[^>]*>Signups are closed<\/h3>/u);
    assert.equal(unsignedHtml.match(/Signups are closed/gu)?.length ?? 0, 1);

    const endedHtml = yield* render({
      selected: { ...officialRaid, attendees: [tankAttendee] },
      detailTime: "2030-06-15T23:00:00Z",
    });

    assert.match(endedHtml, /This run has ended/u);
    assert.match(endedHtml, /You were in as a tank\. Signups are closed\./u);

    const cancelledHtml = yield* render({
      selected: { ...officialRaid, status: "cancelled", attendees: [healerWaiting] },
      detailTime: "2030-06-10T12:00:00Z",
    });

    assert.match(cancelledHtml, /This run was cancelled/u);
    assert.match(cancelledHtml, /You were waiting for Healer\. Signups are closed\./u);

    const waitingBg = Schema.decodeUnknownSync(guildEventSchema)({
      ...officialRaid,
      id: "15",
      kind: "battleground",
      title: "Warsong Gulch",
      cardPosted: true,
      capacity: 1,
      options: [{ id: "group", label: "Group", capacity: 1 }],
      attendees: [
        { memberId: "2", displayName: "Leader", optionId: "group", status: "confirmed", joinedAt: "2030-06-10T09:00:00Z", sequence: 1 },
        { memberId: "1", displayName: "Test member", optionId: "group", status: "waiting", joinedAt: "2030-06-10T10:00:00Z", sequence: 2 },
      ],
    });

    const waitingBgHtml = yield* render({
      selected: waitingBg,
      detailTime: "2030-06-10T12:00:00Z",
    });

    assert.match(waitingBgHtml, /<h3[^>]*id="signup-title"[^>]*>You're on the waiting list<\/h3>/u);
    assert.match(waitingBgHtml, /data-my-signup[^>]*>On the waiting list\.<\/p>/u);
    assert.doesNotMatch(waitingBgHtml, /Waiting for Group/u);
  }),
);

it.effect("google calendar settings show a loading label while calendars load and empty text only after completion", () =>
  Effect.gen(function* () {
    const connected = { configured: true, connected: true, autoSyncCalendarId: null, disconnectPending: false };

    const loadingHtml = yield* render({
      google: connected,
      settings: true,
      calendars: [],
      calendarsLoading: true,
    });

    assert.match(loadingHtml, /<option[^>]*>Loading calendars…<\/option>/u);
    assert.doesNotMatch(loadingHtml, /No writable calendars/u);

    const emptyHtml = yield* render({
      google: connected,
      settings: true,
      calendars: [],
      calendarsLoading: false,
    });

    assert.match(emptyHtml, /<option[^>]*>No writable calendars<\/option>/u);
    assert.doesNotMatch(emptyHtml, /Loading calendars…/u);
  }),
);
