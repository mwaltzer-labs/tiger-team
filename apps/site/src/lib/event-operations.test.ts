import assert from "node:assert/strict";
import { test } from "node:test";
import { eventOperations } from "../scripts/event-operations.ts";
import { rosterOperations } from "../scripts/roster-operations.ts";

const id = "0123456789abcdef";

test("each event operation keeps its request line, recovery and deadline", () => {
  const operations = [
    eventOperations.bootstrap,
    eventOperations.session,
    eventOperations.list(new URLSearchParams({ period: "past", cursor: "a b" })),
    eventOperations.read("a/b"),
    eventOperations.signup(id),
    eventOperations.publish(id),
    eventOperations.cancel(id),
    eventOperations.cancelSeries(id),
    eventOperations.create("dungeons"),
    eventOperations.create("battlegrounds"),
    eventOperations.create("raids"),
    eventOperations.update("raids", id),
    eventOperations.googleStatus,
    eventOperations.googleCalendars,
    eventOperations.googleAuthorize,
    eventOperations.googleDisconnect,
    eventOperations.googleSync,
    eventOperations.googleAutoSync,
    rosterOperations.rosters,
    rosterOperations.rostersForEvent("a/b"),
    rosterOperations.roster(7),
    rosterOperations.saveRoster(7),
    rosterOperations.askRoster(7),
  ];

  assert.deepEqual(operations.map(({ method, path, recovery, timeoutMs }) => `${method} ${path} ${recovery} ${timeoutMs}`), [
    "GET bootstrap session 15000",
    "GET session session 15000",
    "GET events?period=past&cursor=a+b session 15000",
    "GET events/a%2Fb session 15000",
    `POST events/${id}/signup session 15000`,
    `POST events/${id}/publish session 15000`,
    `POST events/${id}/cancel session 15000`,
    `POST raids/${id}/cancel-series session 15000`,
    "POST dungeons new-run 15000",
    "POST battlegrounds new-run 15000",
    "POST raids new-run 15000",
    `PATCH raids/${id} session 15000`,
    "GET google/status google 15000",
    "GET google/calendars google 15000",
    "POST google/authorize google 15000",
    "POST google/disconnect google 15000",
    "POST google/sync google 15000",
    "POST google/auto-sync google 15000",
    "GET rosters roster 15000",
    "GET rosters?eventId=a%2Fb roster 15000",
    "GET rosters/7 roster 15000",
    "POST rosters/7 roster 15000",
    "POST rosters/7/assistant roster 90000",
  ]);
});
