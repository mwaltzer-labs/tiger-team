import assert from "node:assert/strict";
import { test } from "node:test";
import { raidForDate, type CalendarDate } from "@tiger/core/raid-schedule";
import { addCalendarDays, eventInstant } from "./events.ts";
import { FIRST_RAID_DATE, guildDate, localStart, longDate, nextRaidNight } from "./raid-band.ts";

test("the first raid date includes the day of the week", () => {
  assert.equal(longDate(FIRST_RAID_DATE), "Wednesday, December 9");
});

test("before the first raid night, the next night is the first one, at 8:00 pm Central", () => {
  const night = nextRaidNight(new Date("2026-11-09T12:00:00Z"));

  assert.deepEqual(night, { date: "2026-12-09", startsAt: new Date("2026-12-10T02:00:00Z"), first: true });
  assert.equal(nextRaidNight(new Date("2026-12-06T18:00:00Z"))?.date, "2026-12-09", "the Sunday before is not a raid night yet");
});

test("a raid night stays the next night until it ends at 10:00 pm Central", () => {
  assert.equal(nextRaidNight(new Date("2026-12-14T03:59:00Z"))?.date, "2026-12-13", "9:59 pm Central on the night");
  assert.deepEqual(nextRaidNight(new Date("2026-12-14T04:00:00Z")), { date: "2026-12-16", startsAt: new Date("2026-12-17T02:00:00Z"), first: false });
  assert.equal(nextRaidNight(new Date("2026-12-17T12:00:00Z"))?.date, "2026-12-20", "Thursday gives Sunday");
});

test("the start follows daylight time", () => {
  assert.deepEqual(nextRaidNight(new Date("2027-07-05T12:00:00Z")), { date: "2027-07-07", startsAt: new Date("2027-07-08T01:00:00Z"), first: false });
  assert.equal(guildDate(new Date("2027-03-14T05:30:00Z")), "2027-03-13", "late evening Central is still the same guild day");
  assert.equal(nextRaidNight(new Date("2027-03-14T12:00:00Z"))?.startsAt.toISOString(), "2027-03-15T01:00:00.000Z", "the night of the spring change starts at 8:00 pm daylight time");
});

test("the start follows the fall-back change of the first Sunday in November 2027", () => {
  assert.equal(nextRaidNight(new Date("2027-11-03T12:00:00Z"))?.startsAt.toISOString(), "2027-11-04T01:00:00.000Z", "Wednesday before the change: 8:00 pm daylight time");
  assert.deepEqual(nextRaidNight(new Date("2027-11-07T12:00:00Z")), { date: "2027-11-07", startsAt: new Date("2027-11-08T02:00:00Z"), first: false }, "Sunday of the change: 8:00 pm standard time");
  assert.equal(guildDate(new Date("2027-11-07T05:30:00Z")), "2027-11-07", "12:30 am daylight time, before the clocks go back");
  assert.equal(guildDate(new Date("2027-11-08T05:30:00Z")), "2027-11-07", "11:30 pm standard time is still Sunday");
  assert.equal(nextRaidNight(new Date("2027-11-08T03:59:00Z"))?.date, "2027-11-07", "9:59 pm standard time");
  assert.deepEqual(nextRaidNight(new Date("2027-11-08T04:00:00Z")), { date: "2027-11-10", startsAt: new Date("2027-11-11T02:00:00Z"), first: false });
});

test("the raid nights and hours are those of the shared raid schedule, on every day across two years of time changes", () => {
  const anyFirstDate = "2000-01-01";

  const calendarDate = (isoDate: string): CalendarDate<{ readonly epochMilliseconds: number; readonly epochNanoseconds: bigint }> => {
    const utcDay = new Date(`${isoDate}T00:00:00Z`).getUTCDay();

    return {
      dayOfWeek: utcDay === 0 ? 7 : utcDay,
      toZonedDateTime({ timeZone, plainTime }) {
        const epochMilliseconds = Date.parse(eventInstant(`${isoDate}T${plainTime}`, timeZone));

        return {
          toInstant() {
            return { epochMilliseconds, epochNanoseconds: BigInt(epochMilliseconds) * 1_000_000n };
          },
        };
      },
    };
  };

  for (let isoDate = "2026-12-01"; isoDate <= "2028-12-31"; isoDate = addCalendarDays(isoDate, 1)) {
    const raid = raidForDate(calendarDate(isoDate));
    const midday = new Date(`${isoDate}T18:00:00Z`);

    if (raid === null) {
      assert.notEqual(nextRaidNight(midday, anyFirstDate)?.date, isoDate, `${isoDate} has no raid`);
      continue;
    }

    const start = raid.startsAt.epochMilliseconds;
    const end = raid.endsAt.epochMilliseconds;

    assert.equal(nextRaidNight(midday, anyFirstDate)?.startsAt.getTime(), start, `${isoDate} starts with the shared schedule`);
    assert.equal(nextRaidNight(new Date(end - 1), anyFirstDate)?.date, isoDate, `${isoDate} is still the next night just before it ends`);
    assert.notEqual(nextRaidNight(new Date(end), anyFirstDate)?.date, isoDate, `${isoDate} ends with the shared schedule`);
  }
});

test("the reader's time shows only when their clock is not the guild's", () => {
  const start = new Date("2026-12-14T02:00:00Z");

  assert.equal(localStart(start, "America/Chicago"), null);
  assert.equal(localStart(start, "US/Central"), null, "another name for the same clock");
  assert.equal(localStart(start, "America/New_York"), "9:00 pm");
  assert.equal(localStart(start, "America/Los_Angeles"), "6:00 pm");
  assert.equal(localStart(start, "Europe/Berlin"), "Monday 3:00 am", "another calendar day names its weekday");
});

