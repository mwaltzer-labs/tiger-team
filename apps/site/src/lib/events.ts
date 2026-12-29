import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { DUNGEON_TIME_ZONE } from "@tiger/core/dungeon-run";

const EMPTY_STRINGS: readonly string[] = [];

const optionSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  capacity: Schema.NullOr(Schema.Finite),
  emoji: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  requiredRoleIds: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(EMPTY_STRINGS))),
  reminders: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
});

const attendeeRoleSchema = Schema.Union([
  Schema.Struct({ mode: Schema.Literal("none") }),
  Schema.Struct({ mode: Schema.Literal("temporary") }),
  Schema.Struct({ mode: Schema.Literal("existing"), roleId: Schema.String }),
]);

const DEFAULT_ATTENDEE_ROLE = { mode: "none" } as const;

const attendeeSchema = Schema.Struct({
  memberId: Schema.String,
  displayName: Schema.String,
  optionId: Schema.String,
  status: Schema.Literals(["confirmed", "waiting"]),
  joinedAt: Schema.String,
  sequence: Schema.Finite,
});

const EMPTY_ATTENDEES: readonly (typeof attendeeSchema.Encoded)[] = [];

export const guildEventSchema = Schema.Struct({
  kind: Schema.Literals(["general", "dungeon", "battleground", "raid"]).pipe(Schema.withDecodingDefault(Effect.succeed("general" as const))),
  id: Schema.String,
  creatorId: Schema.String,
  organizerName: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  title: Schema.String,
  description: Schema.String,
  startsAt: Schema.String,
  endsAt: Schema.String,
  timeZone: Schema.String,
  channelId: Schema.String,
  status: Schema.Literals(["draft", "published", "cancelled"]),
  capacity: Schema.NullOr(Schema.Finite),
  options: Schema.Array(optionSchema),
  reminderMinutes: Schema.Array(Schema.Finite),
  repeat: Schema.NullOr(Schema.Struct({ frequency: Schema.Literals(["daily", "weekly", "monthly"]), interval: Schema.Finite, count: Schema.Finite })),
  publishAt: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  signupClosesAt: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  requiredRoleIds: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(EMPTY_STRINGS))),
  attendeeRole: attendeeRoleSchema.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_ATTENDEE_ROLE))),
  createThread: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  autoDelete: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  unofficial: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  optional: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  reminderMessage: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  version: Schema.Finite,
  deliveryStatus: Schema.optional(Schema.Literals(["draft", "pending", "posted"])),
  cardPosted: Schema.optional(Schema.Boolean),
  cardUnconfirmed: Schema.optional(Schema.Boolean),
  seriesId: Schema.optional(Schema.String),
  attendees: Schema.Array(attendeeSchema).pipe(Schema.withDecodingDefault(Effect.succeed(EMPTY_ATTENDEES))),
});

export const eventSessionSchema = Schema.Struct({
  memberId: Schema.String,
  displayName: Schema.String,
  canManage: Schema.Boolean,
  csrfToken: Schema.String,
  canManageRosters: Schema.optional(Schema.Boolean),
  openRosters: Schema.optional(Schema.Boolean),
});

export const eventListSchema = Schema.Struct({
  events: Schema.Array(guildEventSchema),
  nextCursor: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
});

export const eventGoogleStatusSchema = Schema.Struct({
  configured: Schema.Boolean,
  connected: Schema.Boolean,
  autoSyncCalendarId: Schema.NullOr(Schema.String),
  disconnectPending: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
});

export const eventBootstrapSchema = Schema.Struct({
  session: eventSessionSchema,
  events: Schema.Array(guildEventSchema),
  google: Schema.NullOr(eventGoogleStatusSchema),
  nextCursor: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
});

const decodeInitialReply = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal(200), data: eventBootstrapSchema }));

export function eventInitialData(text: string): typeof eventBootstrapSchema.Type | null {
  if (text.trim() === "") return null;

  try {
    const reply = decodeInitialReply(JSON.parse(text));

    return reply.data;
  } catch { throw new Error("Events could not be loaded. Try again."); }
}

export const eventGoogleCalendarsSchema = Schema.Struct({ calendars: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })) });

export type GuildEvent = typeof guildEventSchema.Type;

export function organizerName(event: GuildEvent): string | null {
  if (event.kind !== "raid") return null;

  const name = event.organizerName?.trim();

  if (name) return name;

  if (!event.unofficial) return null;

  return event.attendees.find(attendee => attendee.memberId === event.creatorId)?.displayName.trim() || null;
}

export function eventHasRoles(event: Pick<GuildEvent, "kind">): boolean {
  return event.kind === "dungeon" || event.kind === "raid";
}

export function eventChannelName(kind: string, unofficial = false, optional = false): "#official-raids" | "#optional-raids" | "#lfg" {
  return kind === "raid" ? unofficial || optional ? "#optional-raids" : "#official-raids" : "#lfg";
}

export function eventCanManage(event: GuildEvent, viewer: Pick<typeof eventSessionSchema.Type, "memberId" | "canManage"> | null): boolean {
  return viewer !== null && (viewer.canManage || (event.kind === "dungeon" || event.kind === "battleground" || event.kind === "raid" && event.unofficial) && event.creatorId === viewer.memberId);
}

export type EventMembership = "Organizer" | "Signed up" | "Waiting";

export function memberEvents(events: readonly GuildEvent[], memberId: string, now: string): { readonly event: GuildEvent; readonly membership: EventMembership }[] {
  return scheduleEvents(events, "upcoming", now).flatMap(event => {
    if (event.status !== "published") return [];
    const own = event.attendees.find(attendee => attendee.memberId === memberId);

    const membershipOf = () => {
      if (event.creatorId === memberId) return "Organizer";

      if (own === undefined) return null;

      return own.status === "waiting" ? "Waiting" : "Signed up";
    };

    const membership = membershipOf();

    return membership === null ? [] : [{ event, membership }];
  });
}

export function eventHeld(event: GuildEvent): boolean {
  return event.cardPosted !== true && (event.publishAt !== null || event.cardUnconfirmed === true || (event.kind === "raid" && !event.unofficial && !event.optional));
}

export function eventSettingsText(event: GuildEvent, format: (date: Date) => string): string {
  if (event.status === "cancelled") return `Reminders are off for this cancelled ${event.kind !== "general" ? "run" : "event"}.`;

  const unit = Match.value(event.repeat?.frequency).pipe(
    Match.when("daily", () => "day"),
    Match.when("monthly", () => "month"),
    Match.orElse(() => "week"),
  );

  const repeats = event.kind !== "general"
    ? event.seriesId === undefined ? "" : "Repeats every week. Each week has its own signup list."
    : event.repeat === null ? "" : `Repeats every ${event.repeat.interval === 1 ? unit : `${event.repeat.interval} ${unit}s`}, ${event.repeat.count} events.`;

  const reminders = event.reminderMinutes.length === 0 ? "" : `Reminders ${event.reminderMinutes.join(", ")} minutes before start.`;

  const publishingOf = () => {
    if (!eventHeld(event) || event.cardUnconfirmed === true) return "";

    if (event.kind === "raid" && !event.unofficial && !event.optional) return "The roster needs officer confirmation and posts no earlier than 48 hours before the raid.";

    return event.publishAt !== null ? `Posts in Discord ${format(new Date(event.publishAt))}.` : "";
  };

  const publishing = publishingOf();

  const closes = event.kind !== "general" ? "Signups close at the start." : `Signups close ${format(new Date(event.signupClosesAt ?? event.startsAt))}.`;

  const restrictions = event.kind === "general" && event.requiredRoleIds.length > 0 ? "Signup needs one of the selected guild roles." : "";

  return [repeats, reminders, publishing, closes, restrictions].filter(Boolean).join(" ");
}

export function eventStateLabel(event: GuildEvent, now: string): "Cancelled" | "Draft" | "Scheduled" | "Ended" | null {
  if (event.status === "cancelled") return "Cancelled";

  if (event.status === "draft") return "Draft";

  if (eventHeld(event)) return "Scheduled";

  return Date.parse(event.endsAt) <= Date.parse(now) ? "Ended" : null;
}

export type EventPeriod = "upcoming" | "past" | "drafts" | "scheduled";

export function scheduleEvents(events: readonly GuildEvent[], period: EventPeriod, now: string): GuildEvent[] {
  const instant = Date.parse(now);

  const kept = events.filter(event => Match.value(period).pipe(
    Match.when("drafts", () => event.status === "draft"),
    Match.when("scheduled", () => event.status === "published" && eventHeld(event) && Date.parse(event.endsAt) > instant),
    Match.orElse(() => event.status !== "draft" && (period === "past" ? Date.parse(event.endsAt) <= instant : Date.parse(event.endsAt) > instant)),
  ));

  return kept.sort((left, right) => Match.value(period).pipe(
    Match.when("past", () => right.startsAt.localeCompare(left.startsAt)),
    Match.when("scheduled", () => (left.publishAt ?? left.startsAt).localeCompare(right.publishAt ?? right.startsAt)),
    Match.orElse(() => left.startsAt.localeCompare(right.startsAt)),
  ));
}

export function eventSignupClosed(event: GuildEvent, now: string): boolean {
  return event.status !== "published" || eventHeld(event)
    || Date.parse(event.signupClosesAt ?? event.startsAt) <= Date.parse(now);
}

type ResolvedTimeZone =
  | { readonly kind: "offset"; readonly offsetMs: number }
  | { readonly kind: "iana"; readonly formatter: Intl.DateTimeFormat };

interface DateTimeParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

const ISO_TIME_ZONE_PATTERN =
  /^([+-]\d{6}|\d{4})-?(\d{2})-?(\d{2})(?:[Tt ](\d{2})(?::?(\d{2})(?::?(\d{2})(?:[.,]\d+)?)?)?)?(?:([Zz])|([+-]\d{2}(?::?\d{2}(?::?\d{2}(?:[.,]\d+)?)?)?))?((?:\[[^\]]+\])*)$/u;

function utcMillis(year: number, month: number, day: number, hour = 0, minute = 0, second = 0, ms = 0): number {
  const date = new Date(0);

  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, ms);

  return date.getTime();
}

function memoize<Key, Value>(build: (key: Key) => Value): (key: Key) => Value {
  const entries = new Map<Key, Value>();

  return key => {
    const cached = entries.get(key);

    if (cached !== undefined) return cached;
    const value = build(key);

    if (entries.size >= 128) entries.clear();
    entries.set(key, value);

    return value;
  };
}

const zonedFormatter = memoize((timeZone: string) =>
  new Intl.DateTimeFormat("en-US", {
    timeZone,
    era: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }),
);

function parseOffsetTimeZone(value: string): number | null {
  const match = /^([+-])(\d{2})(?::?(\d{2}))?$/u.exec(value);

  if (match === null) return null;
  const hours = Number(match[2]);
  const minutes = match[3] === undefined ? 0 : Number(match[3]);

  if (hours > 23 || minutes > 59) return null;
  const totalMs = (hours * 60 + minutes) * 60_000;

  if (totalMs === 0) return 0;

  return match[1] === "-" ? -totalMs : totalMs;
}

function resolveDirectTimeZone(value: string): ResolvedTimeZone {
  const offsetMs = parseOffsetTimeZone(value);

  if (offsetMs !== null) return { kind: "offset", offsetMs };

  if (/^[+-]/u.test(value)) throw new RangeError(`Invalid time zone: ${value}`);

  if (value.toUpperCase() === "UTC") return { kind: "offset", offsetMs: 0 };

  return { kind: "iana", formatter: zonedFormatter(value) };
}

function extractBracketedTimeZone(annotations: string, original: string): string | null {
  if (annotations === "") return null;
  let zone: string | null = null;
  let index = 0;

  for (const match of annotations.matchAll(/\[([^\]]+)\]/gu)) {
    const raw = match[1] ?? "";
    const content = raw.startsWith("!") ? raw.slice(1) : raw;

    if (content.includes("=")) {
      if (!/^[a-z_][a-z0-9_-]*=[A-Za-z0-9_-]+$/u.test(content)) {
        throw new RangeError(`Invalid time zone: ${original}`);
      }
    } else {
      if (index !== 0 || content === "") throw new RangeError(`Invalid time zone: ${original}`);
      zone = content;
    }

    index += 1;
  }

  return zone;
}

function resolveTimeZoneUncached(timeZone: string): ResolvedTimeZone {
  const directOffset = parseOffsetTimeZone(timeZone);

  if (directOffset !== null) return { kind: "offset", offsetMs: directOffset };

  const iso = ISO_TIME_ZONE_PATTERN.exec(timeZone);

  if (iso !== null) {
    parseDateParts(`${iso[1]}-${iso[2]}-${iso[3]}`);

    if (iso[4] !== undefined) {
      const hour = Number(iso[4]);
      const minute = iso[5] === undefined ? 0 : Number(iso[5]);
      const second = iso[6] === undefined ? 0 : Number(iso[6]);

      if (hour > 23 || minute > 59 || second > 60) throw new RangeError(`Invalid time zone: ${timeZone}`);
    }

    const bracketed = extractBracketedTimeZone(iso[9] ?? "", timeZone);

    if (bracketed !== null) return resolveDirectTimeZone(bracketed);

    if (iso[4] === undefined) throw new RangeError(`Invalid time zone: ${timeZone}`);

    if (iso[7] !== undefined) return { kind: "offset", offsetMs: 0 };

    if (iso[8] !== undefined) {
      const offsetMs = parseOffsetTimeZone(iso[8]);

      if (offsetMs === null) throw new RangeError(`Invalid time zone: ${timeZone}`);

      return { kind: "offset", offsetMs };
    }

    throw new RangeError(`Invalid time zone: ${timeZone}`);
  }

  return resolveDirectTimeZone(timeZone);
}

const resolveTimeZone = memoize(resolveTimeZoneUncached);

function createCalendarDateFormatter() {
  const entries = new Map<string, Intl.DateTimeFormat>();

  return (locale: string | undefined, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat => {
    let key = locale ?? "";

    for (const [name, value] of Object.entries(options).sort(([left], [right]) => left.localeCompare(right))) {
      if (value !== undefined) key += `|${name}=${String(value)}`;
    }

    const cached = entries.get(key);

    if (cached !== undefined) return cached;
    const formatter = new Intl.DateTimeFormat(locale, { ...options, timeZone: "UTC" });

    if (entries.size >= 128) entries.clear();
    entries.set(key, formatter);

    return formatter;
  };
}

const calendarDateFormatter = createCalendarDateFormatter();

const guildTimeFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: DUNGEON_TIME_ZONE,
  weekday: "short",
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZoneName: "short",
});

const monthLabelFormatter = memoize((locale: string) =>
  new Intl.DateTimeFormat(locale === "" ? undefined : locale, { month: "long", year: "numeric", timeZone: "UTC" }),
);

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function pad4(value: number): string {
  if (value < 0) return `-${String(Math.abs(value)).padStart(6, "0")}`;

  if (value > 9999) return `+${String(value).padStart(6, "0")}`;

  return String(value).padStart(4, "0");
}

function formatUtcDate(date: Date): string {
  return `${pad4(date.getUTCFullYear())}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
}

function parseDateParts(date: string) {
  const match = /^([+-]\d{6}|\d{4})-(\d{2})-(\d{2})$/u.exec(date);

  if (match === null || match[1] === "-000000") throw new RangeError(`Invalid date: ${date}`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const check = new Date(utcMillis(year, month, day));

  if (check.getUTCFullYear() !== year || check.getUTCMonth() + 1 !== month || check.getUTCDate() !== day) {
    throw new RangeError(`Invalid date: ${date}`);
  }

  return { year, month, day };
}

function parseYearMonth(month: string) {
  const match = /^(\d{4})-(\d{2})$/u.exec(month);

  if (match === null) throw new RangeError(`Invalid month: ${month}`);
  const year = Number(match[1]);
  const monthNumber = Number(match[2]);

  if (monthNumber < 1 || monthNumber > 12) throw new RangeError(`Invalid month: ${month}`);

  return { year, month: monthNumber };
}

function parseLocalDateTime(localTime: string): DateTimeParts {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/u.exec(localTime);

  if (match === null || match[1] === undefined) throw new RangeError(`Invalid local time: ${localTime}`);
  const date = parseDateParts(match[1]);
  const hour = Number(match[2]);
  const minute = Number(match[3]);
  const second = match[4] === undefined ? 0 : Number(match[4]);

  if (hour > 23 || minute > 59 || second > 59) throw new RangeError(`Invalid local time: ${localTime}`);

  return { ...date, hour, minute, second };
}

function zonedDateTimeParts(epochMs: number, zone: ResolvedTimeZone): DateTimeParts {
  if (zone.kind === "offset") {
    const shifted = new Date(epochMs + zone.offsetMs);

    return {
      year: shifted.getUTCFullYear(),
      month: shifted.getUTCMonth() + 1,
      day: shifted.getUTCDate(),
      hour: shifted.getUTCHours(),
      minute: shifted.getUTCMinutes(),
      second: shifted.getUTCSeconds(),
    };
  }

  const parts = zone.formatter.formatToParts(new Date(epochMs));
  const read = (type: Intl.DateTimeFormatPartTypes): number => Number(parts.find(part => part.type === type)?.value ?? "NaN");
  const era = parts.find(part => part.type === "era")?.value;
  const rawYear = read("year");
  const rawHour = read("hour");

  return {
    year: era === "BC" || era === "B" ? 1 - rawYear : rawYear,
    month: read("month"),
    day: read("day"),
    hour: rawHour === 24 ? 0 : rawHour,
    minute: read("minute"),
    second: read("second"),
  };
}

function zonedAsUtcMs(epochMs: number, zone: ResolvedTimeZone): number {
  const parts = zonedDateTimeParts(epochMs, zone);

  return utcMillis(parts.year, parts.month, parts.day, parts.hour, parts.minute, parts.second);
}

function matchingInstants(target: DateTimeParts, zone: ResolvedTimeZone): readonly number[] {
  const guessMs = utcMillis(target.year, target.month, target.day, target.hour, target.minute, target.second);

  if (zone.kind === "offset") return [guessMs - zone.offsetMs];

  const candidates = new Set<number>();

  for (const probe of [guessMs - 86_400_000, guessMs, guessMs + 86_400_000]) {
    const offset = zonedAsUtcMs(probe, zone) - probe;
    const candidate = guessMs - offset;
    candidates.add(candidate);
    const refinedOffset = zonedAsUtcMs(candidate, zone) - candidate;
    candidates.add(guessMs - refinedOffset);
  }

  const matches: number[] = [];

  for (const candidate of candidates) {
    const parts = zonedDateTimeParts(candidate, zone);

    if (
      parts.year === target.year &&
      parts.month === target.month &&
      parts.day === target.day &&
      parts.hour === target.hour &&
      parts.minute === target.minute &&
      parts.second === target.second
    ) {
      matches.push(candidate);
    }
  }

  return matches.toSorted((left, right) => left - right);
}

function compatibleInstant(target: DateTimeParts, zone: ResolvedTimeZone): number {
  const matches = matchingInstants(target, zone);

  if (matches[0] !== undefined) return matches[0];
  const guessMs = utcMillis(target.year, target.month, target.day, target.hour, target.minute, target.second);
  const beforeOffset = zonedAsUtcMs(guessMs - 86_400_000, zone) - (guessMs - 86_400_000);

  return guessMs - beforeOffset;
}

function formatUtcInstant(epochMs: number): string {
  return new Date(epochMs).toISOString().replace(/\.000Z$/u, "Z");
}

export function addCalendarDays(date: string, days: number): string {
  const { year, month, day } = parseDateParts(date);

  return formatUtcDate(new Date(utcMillis(year, month, day + days)));
}

export function formatCalendarDate(date: string, options: Intl.DateTimeFormatOptions, locale?: string): string {
  const { year, month, day } = parseDateParts(date);

  return calendarDateFormatter(locale, options).format(new Date(utcMillis(year, month, day)));
}

export function eventCurrentDate(timeZone: string, now: Date = new Date()): string {
  return eventDate(now.toISOString(), timeZone);
}

export function eventAddMinutes(instant: string, minutes: number): string {
  const epochMs = Date.parse(instant);

  if (!Number.isFinite(epochMs)) throw new RangeError(`Invalid instant: ${instant}`);

  return formatUtcInstant(epochMs + Math.round(minutes * 60_000));
}

export function eventLocalTime(instant: string, timeZone: string): string {
  const epochMs = Date.parse(instant);

  if (!Number.isFinite(epochMs)) throw new RangeError(`Invalid instant: ${instant}`);
  const parts = zonedDateTimeParts(epochMs, resolveTimeZone(timeZone));

  return `${pad4(parts.year)}-${pad2(parts.month)}-${pad2(parts.day)}T${pad2(parts.hour)}:${pad2(parts.minute)}`;
}

export function eventInstant(localTime: string, timeZone: string): string {
  const target = parseLocalDateTime(localTime);
  const matches = matchingInstants(target, resolveTimeZone(timeZone));

  if (matches.length !== 1 || matches[0] === undefined) {
    throw new RangeError(`Ambiguous or missing local time ${localTime} in ${timeZone}`);
  }

  return formatUtcInstant(matches[0]);
}

export function eventEditorStart(event: Pick<GuildEvent, "startsAt" | "timeZone"> | null, viewerTimeZone: string, now: string) {
  if (event !== null) return { timeZone: event.timeZone, localTime: eventLocalTime(event.startsAt, event.timeZone) };
  const epochMs = Date.parse(now);

  if (!Number.isFinite(epochMs)) throw new RangeError(`Invalid instant: ${now}`);
  const zone = resolveTimeZone(viewerTimeZone);
  const current = zonedDateTimeParts(epochMs, zone);
  const nextDay = new Date(utcMillis(current.year, current.month, current.day + 1));

  const shiftedMs = compatibleInstant(
    {
      year: nextDay.getUTCFullYear(),
      month: nextDay.getUTCMonth() + 1,
      day: nextDay.getUTCDate(),
      hour: current.hour,
      minute: current.minute,
      second: current.second,
    },
    zone,
  );

  const shifted = zonedDateTimeParts(shiftedMs, zone);

  const eveningMs = compatibleInstant(
    { year: shifted.year, month: shifted.month, day: shifted.day, hour: 20, minute: 0, second: 0 },
    zone,
  );

  const evening = zonedDateTimeParts(eveningMs, zone);

  return {
    timeZone: viewerTimeZone,
    localTime: `${pad4(evening.year)}-${pad2(evening.month)}-${pad2(evening.day)}T${pad2(evening.hour)}:${pad2(evening.minute)}`,
  };
}

export function eventGuildTime(localTime: string, timeZone: string): string {
  return guildTimeFormatter.format(new Date(eventInstant(localTime, timeZone)));
}

interface EventTimeParts { hour: string; minute: string; period: "AM" | "PM" }

export function eventTimeParts(time: string): EventTimeParts {
  const match = /^(\d{2}):(\d{2})(?::(\d{2}))?$/u.exec(time);

  if (match === null) throw new RangeError(`Invalid time: ${time}`);
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const second = match[3] === undefined ? 0 : Number(match[3]);

  if (hour > 23 || minute > 59 || second > 59) throw new RangeError(`Invalid time: ${time}`);

  return { hour: String(hour % 12 || 12), minute: pad2(minute), period: hour < 12 ? "AM" : "PM" };
}

export function eventTimeValue(hour: string, minute: string, period: string): string | null {
  if (!/^\d{1,2}$/u.test(hour) || !/^\d{1,2}$/u.test(minute) || period !== "AM" && period !== "PM") return null;
  const hours = Number(hour);
  const minutes = Number(minute);

  if (hours < 1 || hours > 12 || minutes > 59) return null;

  return `${String(hours % 12 + (period === "PM" ? 12 : 0)).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

export function calendarDates(month: string): { date: string; inMonth: boolean }[] {
  const { year, month: monthNumber } = parseYearMonth(month);
  const first = new Date(utcMillis(year, monthNumber, 1));
  const firstWeekday = first.getUTCDay();
  const daysInMonth = new Date(utcMillis(year, monthNumber + 1, 0)).getUTCDate();
  const count = Math.ceil((firstWeekday + daysInMonth) / 7) * 7;

  return Array.from({ length: count }, (_, index) => {
    const date = new Date(utcMillis(year, monthNumber, 1 - firstWeekday + index));

    return { date: formatUtcDate(date), inMonth: date.getUTCMonth() + 1 === monthNumber };
  });
}

export function moveEventMonth(month: string, change: number): string {
  const { year, month: monthNumber } = parseYearMonth(month);
  const total = year * 12 + (monthNumber - 1) + change;
  const nextYear = Math.floor(total / 12);
  const nextMonth = total - nextYear * 12 + 1;

  return `${pad4(nextYear)}-${pad2(nextMonth)}`;
}

export function eventDate(instant: string, timeZone: string): string {
  const epochMs = Date.parse(instant);

  if (!Number.isFinite(epochMs)) throw new RangeError(`Invalid instant: ${instant}`);
  const parts = zonedDateTimeParts(epochMs, resolveTimeZone(timeZone));

  return `${pad4(parts.year)}-${pad2(parts.month)}-${pad2(parts.day)}`;
}

export function calendarRuns(events: readonly GuildEvent[], timeZone: string) {
  const days = new Map<string, GuildEvent[]>();

  for (const event of events) {
    const date = eventDate(event.startsAt, timeZone);
    const runs = days.get(date);

    if (runs) runs.push(event);
    else days.set(date, [event]);
  }

  return days;
}

export function eventDayWord(instant: string, now: string, timeZone: string): "Today" | "Tomorrow" | null {
  const day = eventDate(instant, timeZone);
  const today = eventDate(now, timeZone);

  return day === today ? "Today" : day === addCalendarDays(today, 1) ? "Tomorrow" : null;
}

export function eventAccessWasLost(path: string, status: number): boolean {
  return status === 404 && /^(?:events|dungeons|battlegrounds|raids)\/[a-f0-9]{16}(?:\/(?:signup|publish|cancel|cancel-series))?$/u.test(path);
}

export function eventMonthLabel(month: string, locale?: string): string {
  const { year, month: monthNumber } = parseYearMonth(month);

  return monthLabelFormatter(locale ?? "").format(new Date(utcMillis(year, monthNumber, 1)));
}

export function rosterAccessRecovery(status: number, surface: "activity" | "website") {
  const expired = status === 401;

  return {
    message: expired ? "Your session expired. Sign in again." : "Roster access changed. Reconnect to Events.",
    login: expired && surface === "website",
    retry: !expired || surface === "activity",
  };
}
