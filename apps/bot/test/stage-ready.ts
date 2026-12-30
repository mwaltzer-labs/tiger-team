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

export async function waitForFakeDiscordReady(fakeUrl: string, options: FakeDiscordReadinessOptions = {}): Promise<void> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? (ms => delay(ms));
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const initialDelayMs = options.initialDelayMs ?? 250;
  const maxDelayMs = options.maxDelayMs ?? 2_000;

  if (timeoutMs < 0 || initialDelayMs <= 0 || maxDelayMs < initialDelayMs) {
    throw new RangeError("Invalid FakeDiscord readiness timing bounds.");
  }

  const target = `${fakeUrl.replace(/\/+$/u, "")}/__calls?after=0`;
  const deadline = now() + timeoutMs;
  let pauseMs = initialDelayMs;
  let lastFailure = "no response";

  for (;;) {
    let response: Response | null = null;

    try {
      response = await fetchImpl(target, { redirect: "error" });
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      lastFailure = error.message || "network error";
    }

    if (response !== null) {
      if (response.status === 200) {
        const contentType = response.headers.get("content-type") ?? "";

        if (!/^application\/json\b/iu.test(contentType)) {
          await response.body?.cancel().catch(() => undefined);
          throw new Error(`FakeDiscord /__calls returned unexpected content-type: ${contentType || "(missing)"}`);
        }

        const parsed = decodeCallArray(await response.json());

        if (Option.isNone(parsed)) {
          throw new Error("FakeDiscord /__calls returned a non-array JSON payload.");
        }

        return;
      }

      await response.body?.cancel().catch(() => undefined);

      if (!FAKE_DISCORD_STARTUP_TRANSIENT_STATUSES.has(response.status)) {
        throw new Error(`FakeDiscord /__calls failed with non-retryable HTTP ${response.status}.`);
      }

      lastFailure = `HTTP ${response.status}`;
    }

    const remaining = deadline - now();

    if (remaining <= 0) {
      throw new Error(`FakeDiscord /__calls was not ready within ${timeoutMs} ms (last failure: ${lastFailure}).`);
    }

    await sleep(Math.min(pauseMs, remaining));
    pauseMs = Math.min(pauseMs * 2, maxDelayMs);
  }
}
