import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import type * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { toError } from "../error.ts";
import {
  DiscordGlobalLimit,
  DiscordTransport,
  type DiscordAround,
  type DiscordFetchOptions,
  type DiscordTransportFailure,
} from "./transport.ts";

const discordErrorSchema = Schema.Struct({
  code: Schema.optional(Schema.Finite),
  retry_after: Schema.optional(Schema.Finite),
});

const decodeDiscordError = Schema.decodeUnknownOption(discordErrorSchema);

export class DiscordHttpError extends Error {
  readonly status: number;

  readonly code: number | null;

  constructor(status: number, code: number | null) {
    super(`Discord request failed with status ${status}${code === null ? "" : ` (code ${code})`}`);
    this.status = status;
    this.code = code;
  }
}

export class DiscordRateLimitError extends DiscordHttpError {
  readonly retryAfterMs: number;

  constructor(retryAfterMs: number, code: number | null = null) {
    super(429, code);
    this.retryAfterMs = retryAfterMs;
  }
}

export class DiscordWaitBudgetError extends Error {
  constructor() {
    super("Discord request exceeded the retry budget");
  }
}

export async function discordHttpError(response: Response): Promise<DiscordHttpError> {
  const body: unknown = await response.json().catch(() => null);
  const parsed = decodeDiscordError(body);
  const code = Option.isSome(parsed) ? parsed.value.code ?? null : null;

  if (response.status === 429) {
    const rawRetry = Option.isSome(parsed) && parsed.value.retry_after !== undefined
      ? parsed.value.retry_after
      : response.headers.get("retry-after") ?? response.headers.get("x-ratelimit-reset-after");

    const retrySeconds = rawRetry === null ? Number.NaN : Number(rawRetry);

    if (Number.isFinite(retrySeconds) && retrySeconds >= 0) {
      return new DiscordRateLimitError(Math.ceil(retrySeconds * 1_000), code);
    }
  }

  return new DiscordHttpError(response.status, code);
}

export type DiscordFetch<R = never> = typeof fetch & {
  readonly globalLimitUntil: Ref.Ref<number>;
  readonly around?: DiscordAround<R>;
};

export function createDiscordGlobalLimit(): Ref.Ref<number> {
  return Effect.runSync(Effect.provide(Effect.service(DiscordGlobalLimit), DiscordGlobalLimit.layer));
}

export function withDiscordGlobalLimit(
  transport: typeof fetch,
  globalLimitUntil: Ref.Ref<number>,
): DiscordFetch {
  const send: typeof fetch = (input, init) => transport(input, init);

  return Object.assign(send, { globalLimitUntil });
}

export function aroundDiscordFetch<R0, R>(transport: DiscordFetch<R0>, around: DiscordAround<R, R0>): DiscordFetch<R0 | R> {
  const inner = transport.around;

  const combined: DiscordAround<R0 | R> = inner === undefined ? around : (call, send) => around(call, next => inner(next, send));

  return Object.assign(withDiscordGlobalLimit((input, init) => transport(input, init), transport.globalLimitUntil), { around: combined });
}

export const discordFailureError = (failed: DiscordTransportFailure): Error => Match.value(failed).pipe(
  Match.tag("DiscordGlobalRateLimitError", limited => new DiscordRateLimitError(limited.retryAfterMs)),
  Match.tag("DiscordRetryBudgetError", () => new DiscordWaitBudgetError()),
  Match.orElse(wrapped => toError(wrapped.cause)),
);

export function discordFetchWithRetry<R>(
  transport: DiscordFetch<R>,
  url: string,
  init: RequestInit,
  options: DiscordFetchOptions = {},
): Effect.Effect<Response, Error, R> {
  return DiscordTransport.make(transport, transport.globalLimitUntil, transport.around).fetch(url, init, options).pipe(
    Effect.mapError(discordFailureError),
  );
}
