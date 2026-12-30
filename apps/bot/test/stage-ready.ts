import { setTimeout as delay } from "node:timers/promises";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const FAKE_DISCORD_STARTUP_TRANSIENT_STATUSES = new Set([404, 502, 503]);

const decodeCallArray = Schema.decodeUnknownOption(Schema.Array(Schema.Unknown));

export function stageNotReady(path: string, response: Pick<Response, "status" | "headers">): boolean {
  if (path === "/interactions") return response.status === 404 || response.status === 401;

  if (path.startsWith("/__e2e/")) return response.status === 404;

  return path === "/public/roster.json" && response.status < 500 && !(response.headers.get("content-type") ?? "").startsWith("application/json");
}

export interface FakeDiscordReadinessOptions {
  readonly fetchImpl?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  readonly timeoutMs?: number;
  readonly initialDelayMs?: number;
  readonly maxDelayMs?: number;
}

const ignoreRejection = (): undefined => undefined;

function cancelResponseBody(response: Response, controller: AbortController): void {
  if (!controller.signal.aborted) {
    controller.abort();
  }

  const { body } = response;

  if (!body || body.locked) return;

  try {
    Promise.resolve(body.cancel()).catch(ignoreRejection);
  } catch {
    ignoreRejection();
  }
}

function raceWithDeadline<T>(work: Promise<T>, deadlineRejection: Promise<never>): Promise<T> {
  work.catch(ignoreRejection);

  return Promise.race([work, deadlineRejection]);
}

export async function waitForFakeDiscordReady(fakeUrl: string, options: FakeDiscordReadinessOptions = {}): Promise<void> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? (ms => delay(ms));
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const initialDelayMs = options.initialDelayMs ?? 250;
  const maxDelayMs = options.maxDelayMs ?? 2_000;

  if (
    !Number.isFinite(timeoutMs) ||
    !Number.isFinite(initialDelayMs) ||
    !Number.isFinite(maxDelayMs) ||
    timeoutMs < 0 ||
    initialDelayMs <= 0 ||
    maxDelayMs < initialDelayMs
  ) {
    throw new RangeError("Invalid FakeDiscord readiness timing bounds.");
  }

  const target = `${fakeUrl.replace(/\/+$/u, "")}/__calls?after=0`;
  const deadline = now() + timeoutMs;
  let pauseMs = initialDelayMs;
  let lastFailure = "no response";

  for (;;) {
    const attemptRemaining = deadline - now();

    if (attemptRemaining <= 0) {
      throw new Error(`FakeDiscord /__calls was not ready within ${timeoutMs} ms (last failure: ${lastFailure}).`);
    }

    const controller = new AbortController();
    let timedOut = false;
    let rejectOnTimeout: ((error: Error) => void) | undefined;

    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      rejectOnTimeout = reject;
    });

    timeoutPromise.catch(ignoreRejection);

    const timer = setTimeout(() => {
      timedOut = true;
      const timeoutError = new Error(`FakeDiscord /__calls request timed out after ${attemptRemaining} ms.`);

      controller.abort(timeoutError);
      rejectOnTimeout?.(timeoutError);
    }, attemptRemaining);

    try {
      let response: Response | null = null;

      try {
        response = await raceWithDeadline(
          fetchImpl(target, { redirect: "error", signal: controller.signal }),
          timeoutPromise,
        );
      } catch (error) {
        if (timedOut || controller.signal.aborted) {
          throw new Error(
            `FakeDiscord /__calls was not ready within ${timeoutMs} ms (last failure: request timed out).`,
            { cause: error },
          );
        }

        if (!(error instanceof TypeError)) throw error;
        lastFailure = error.message || "network error";
      }

      if (response !== null) {
        if (response.status === 200) {
          if (deadline - now() <= 0) {
            cancelResponseBody(response, controller);
            throw new Error(
              `FakeDiscord /__calls was not ready within ${timeoutMs} ms (last failure: response exceeded deadline).`,
            );
          }

          const contentType = response.headers.get("content-type") ?? "";

          if (!/^application\/json\b/iu.test(contentType)) {
            cancelResponseBody(response, controller);
            throw new Error(`FakeDiscord /__calls returned unexpected content-type: ${contentType || "(missing)"}`);
          }

          let payload: unknown;

          try {
            payload = await raceWithDeadline(response.json(), timeoutPromise);
          } catch (error) {
            const abortedBeforeCleanup = timedOut || controller.signal.aborted;

            cancelResponseBody(response, controller);

            if (abortedBeforeCleanup) {
              throw new Error(
                `FakeDiscord /__calls was not ready within ${timeoutMs} ms (last failure: response body timed out).`,
                { cause: error },
              );
            }

            throw error;
          }

          if (deadline - now() <= 0) {
            throw new Error(
              `FakeDiscord /__calls was not ready within ${timeoutMs} ms (last failure: response exceeded deadline).`,
            );
          }

          const parsed = decodeCallArray(payload);

          if (Option.isNone(parsed)) {
            throw new Error("FakeDiscord /__calls returned a non-array JSON payload.");
          }

          return;
        }

        cancelResponseBody(response, controller);

        if (!FAKE_DISCORD_STARTUP_TRANSIENT_STATUSES.has(response.status)) {
          throw new Error(`FakeDiscord /__calls failed with non-retryable HTTP ${response.status}.`);
        }

        lastFailure = `HTTP ${response.status}`;
      }
    } finally {
      clearTimeout(timer);
    }

    const remaining = deadline - now();

    if (remaining <= 0) {
      throw new Error(`FakeDiscord /__calls was not ready within ${timeoutMs} ms (last failure: ${lastFailure}).`);
    }

    await sleep(Math.min(pauseMs, remaining));
    pauseMs = Math.min(pauseMs * 2, maxDelayMs);
  }
}
