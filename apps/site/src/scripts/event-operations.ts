import * as Schema from "effect/Schema";
import {
  eventBootstrapSchema,
  eventGoogleCalendarsSchema,
  eventGoogleStatusSchema,
  eventListSchema,
  eventSessionSchema,
  guildEventSchema,
} from "../lib/events.ts";

export type ResponseDecoder<Result> = ReturnType<typeof Schema.decodeUnknownOption<Schema.Decoder<Result>>>;

export interface EventOperation<Result> {
  readonly method: "GET" | "POST" | "PATCH";
  readonly path: string;
  readonly decode: ResponseDecoder<Result>;
  readonly recovery: "session" | "new-run" | "google" | "roster";
  readonly timeoutMs: number;
}

export interface EventRequestOptions {
  readonly body?: string;
  readonly key?: string;
  readonly signal?: AbortSignal | undefined;
  readonly onText?: (text: string) => void;
  readonly onRefusal?: () => void;
}

export type Request = <Result>(operation: EventOperation<Result>, options?: EventRequestOptions) => Promise<Result>;

export type RunEndpoint = "dungeons" | "battlegrounds" | "raids";

const authorizeSchema = Schema.Struct({ url: Schema.String });

const syncSchema = Schema.Struct({ ok: Schema.Literal(true), url: Schema.String });

export const okSchema = Schema.Struct({ ok: Schema.Literal(true) });

const decodeBootstrap = Schema.decodeUnknownOption(eventBootstrapSchema);

const decodeSession = Schema.decodeUnknownOption(eventSessionSchema);

const decodeList = Schema.decodeUnknownOption(eventListSchema);

const decodeGuildEvent = Schema.decodeUnknownOption(guildEventSchema);

const decodeGoogleStatus = Schema.decodeUnknownOption(eventGoogleStatusSchema);

const decodeGoogleCalendars = Schema.decodeUnknownOption(eventGoogleCalendarsSchema);

const decodeAuthorize = Schema.decodeUnknownOption(authorizeSchema);

const decodeSync = Schema.decodeUnknownOption(syncSchema);

const decodeOk = Schema.decodeUnknownOption(okSchema);

export function eventOperation<Result>(
  method: EventOperation<Result>["method"],
  path: string,
  decode: ResponseDecoder<Result>,
  recovery: EventOperation<Result>["recovery"] = "session",
  timeoutMs = 15_000,
): EventOperation<Result> {
  return { method, path, decode, recovery, timeoutMs };
}

const eventPath = (id: string) => `events/${encodeURIComponent(id)}`;

export const eventOperations = {
  bootstrap: eventOperation("GET", "bootstrap", decodeBootstrap),
  session: eventOperation("GET", "session", decodeSession),
  list: (params: URLSearchParams) => eventOperation("GET", `events?${params}`, decodeList),
  read: (id: string) => eventOperation("GET", eventPath(id), decodeGuildEvent),
  signup: (id: string) => eventOperation("POST", `${eventPath(id)}/signup`, decodeGuildEvent),
  publish: (id: string) => eventOperation("POST", `${eventPath(id)}/publish`, decodeGuildEvent),
  cancel: (id: string) => eventOperation("POST", `${eventPath(id)}/cancel`, decodeGuildEvent),
  cancelSeries: (id: string) => eventOperation("POST", `raids/${encodeURIComponent(id)}/cancel-series`, decodeGuildEvent),
  create: (endpoint: RunEndpoint) => eventOperation("POST", endpoint, decodeGuildEvent, "new-run"),
  update: (endpoint: RunEndpoint, id: string) => eventOperation("PATCH", `${endpoint}/${encodeURIComponent(id)}`, decodeGuildEvent),
  googleStatus: eventOperation("GET", "google/status", decodeGoogleStatus, "google"),
  googleCalendars: eventOperation("GET", "google/calendars", decodeGoogleCalendars, "google"),
  googleAuthorize: eventOperation("POST", "google/authorize", decodeAuthorize, "google"),
  googleDisconnect: eventOperation("POST", "google/disconnect", decodeOk, "google"),
  googleSync: eventOperation("POST", "google/sync", decodeSync, "google"),
  googleAutoSync: eventOperation("POST", "google/auto-sync", decodeOk, "google"),
} as const;
