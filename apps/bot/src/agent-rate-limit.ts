import * as Effect from "effect/Effect";
import { AdminHttpError } from "./discord-admin-http.ts";
import { storeFailure } from "./store-effects.ts";

export const RATE_LIMIT_WAIT_MS = 20_000;

const DEFAULT_WAIT_MS = 2_000;

export const isRateLimit = (error: unknown): error is AdminHttpError => error instanceof AdminHttpError && error.status === 429;

export function waitOutRateLimit<A, E, R>(run: Effect.Effect<A, E, R>, wait: (ms: number) => Effect.Effect<void> = Effect.sleep): Effect.Effect<A, E, R> {
  return Effect.catchCause(run, cause => {
    const error = storeFailure(cause);

    if (!isRateLimit(error) || (error.retryAfterMs ?? DEFAULT_WAIT_MS) > RATE_LIMIT_WAIT_MS) return Effect.failCause(cause);

    return Effect.andThen(wait(Math.max(250, error.retryAfterMs ?? DEFAULT_WAIT_MS)), run);
  });
}

export type WriteProgress = "none" | "maybe" | "unknown";

const NO_SCRIPT_WAIT = "A script cannot wait: it has no timer and its clock stands still. Never loop until a time. End the script and do other work first.";

export function rateLimitedResult(error: AdminHttpError, written?: WriteProgress): string {
  const seconds = error.retryAfterMs === undefined ? undefined : Math.ceil(error.retryAfterMs / 1_000);
  const when = seconds === undefined ? "a few seconds" : `about ${seconds} seconds`;
  const limit = `The limit ends in ${when}.`;
  const unchecked = "If the limit is still on, tell the member that you could not check the result yet and when to ask again.";

  const notes = {
    unknown: `The tool has no change journal, and the result of the change is not known. Do not repeat the change. ${limit} ${NO_SCRIPT_WAIT} Then only read the current state in a later script. ${unchecked}`,
    read: `This read did not run, so it says nothing about the server. ${limit} ${NO_SCRIPT_WAIT} Then repeat this read in a later script. Do not tell the member that a change failed or that you cannot verify it until you have tried again. If the limit is still on, tell the member what you could not read and when to ask again.`,
    none: `Discord limited the bot before this change started. Nothing was changed. ${limit} ${NO_SCRIPT_WAIT} Then call the tool again with the same arguments in a later script. If the limit is still on, tell the member that this change is not made and when to ask again.`,
    maybe: `Discord limited the bot after this change started. Some steps can be applied, and the result is not known. Do not repeat the change with a new call until you have read the live state. ${limit} ${NO_SCRIPT_WAIT} Read the live state (for example list_channels or channel_permissions) in a later script before you say what happened. ${unchecked}`,
  } as const;

  return JSON.stringify({
    ok: written === undefined ? undefined : false,
    rateLimited: true,
    error: "Discord is rate limiting the bot right now.",
    retryAfterSeconds: seconds,
    note: notes[written ?? "read"],
  });
}
