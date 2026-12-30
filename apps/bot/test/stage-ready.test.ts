import assert from "node:assert/strict";
import { test } from "node:test";
import { stageNotReady, waitForFakeDiscordReady } from "./stage-ready.ts";

const answer = (status: number, type: string) => new Response(null, { status, headers: { "content-type": type } });

const jsonResponse = (body: string, status = 200) => new Response(body, {
  status,
  headers: { "content-type": "application/json" },
});

test("a new stage that answers the roster with a page is asked again", () => {
  assert.equal(stageNotReady("/public/roster.json", answer(200, "text/html; charset=utf-8")), true);
  assert.equal(stageNotReady("/public/roster.json", answer(404, "text/html")), true);
  assert.equal(stageNotReady("/public/roster.json", answer(200, "application/json")), false);
});

test("a server error is never asked again", () => {
  for (const path of ["/public/roster.json", "/interactions", "/__e2e/sql"]) assert.equal(stageNotReady(path, answer(500, "text/html")), false);
});

test("only a stage route that is missing or has an old key is asked again", () => {
  assert.equal(stageNotReady("/__e2e/sql", answer(404, "text/plain")), true);
  assert.equal(stageNotReady("/__e2e/sql", answer(401, "text/plain")), false);
  assert.equal(stageNotReady("/interactions", answer(401, "text/plain")), true);
  assert.equal(stageNotReady("/apply", answer(404, "text/html")), false);
});

test("FakeDiscord readiness retries transient startup 404, 502, 503, and network errors with bounded backoff", async () => {
  const urls: string[] = [];
  const sleeps: number[] = [];
  let clock = 0;

  const responses: readonly (() => Response)[] = [
    () => answer(404, "text/plain"),
    () => answer(502, "text/html"),
    () => { throw new TypeError("fetch failed"); },
    () => answer(503, "text/plain"),
    () => jsonResponse("[]"),
  ];

  let index = 0;

  await waitForFakeDiscordReady("https://fake-discord.example.workers.dev/", {
    timeoutMs: 20_000,
    initialDelayMs: 250,
    maxDelayMs: 1_000,
    now: () => clock,
    sleep: async ms => {
      sleeps.push(ms);
      clock += ms;
    },
    fetchImpl: async input => {
      urls.push(String(input));
      const next = responses[index++];
      assert.ok(next);

      return next();
    },
  });

  assert.equal(urls.length, 5);
  assert.ok(urls.every(url => url === "https://fake-discord.example.workers.dev/__calls?after=0"));
  assert.deepEqual(sleeps, [250, 500, 1_000, 1_000]);
});

test("FakeDiscord readiness fails immediately on non-retryable 4xx, 500, and invalid payloads", async () => {
  for (const status of [400, 401, 403, 405, 500]) {
    let attempts = 0;
    const sleeps: number[] = [];

    await assert.rejects(
      waitForFakeDiscordReady("https://fake-discord.example.workers.dev", {
        sleep: async ms => { sleeps.push(ms); },
        fetchImpl: async () => {
          attempts += 1;

          return answer(status, "text/plain");
        },
      }),
      new RegExp(`non-retryable HTTP ${status}`, "u"),
    );
    assert.equal(attempts, 1, `HTTP ${status} must not retry`);
    assert.deepEqual(sleeps, []);
  }

  let payloadAttempts = 0;

  await assert.rejects(
    waitForFakeDiscordReady("https://fake-discord.example.workers.dev", {
      fetchImpl: async () => {
        payloadAttempts += 1;

        return jsonResponse('{"not":"an array"}');
      },
    }),
    /non-array JSON payload/u,
  );
  assert.equal(payloadAttempts, 1);

  let typeAttempts = 0;

  await assert.rejects(
    waitForFakeDiscordReady("https://fake-discord.example.workers.dev", {
      fetchImpl: async () => {
        typeAttempts += 1;

        return new Response("<html>not json</html>", { status: 200, headers: { "content-type": "text/html" } });
      },
    }),
    /unexpected content-type/u,
  );
  assert.equal(typeAttempts, 1);
});

test("FakeDiscord readiness fails once the bounded startup window expires", async () => {
  let clock = 0;
  let attempts = 0;
  const sleeps: number[] = [];

  await assert.rejects(
    waitForFakeDiscordReady("https://fake-discord.example.workers.dev", {
      timeoutMs: 1_000,
      initialDelayMs: 300,
      maxDelayMs: 1_000,
      now: () => clock,
      sleep: async ms => {
        sleeps.push(ms);
        clock += ms;
      },
      fetchImpl: async () => {
        attempts += 1;

        return answer(404, "text/plain");
      },
    }),
    /not ready within 1000 ms \(last failure: HTTP 404\)/u,
  );

  assert.equal(attempts, 3);
  assert.deepEqual(sleeps, [300, 600, 100]);
  assert.equal(clock, 1_000);
});

test("FakeDiscord readiness rejects responses arriving after the deadline on a simulated clock", async () => {
  let clock = 0;

  await assert.rejects(
    waitForFakeDiscordReady("https://fake-discord.example.workers.dev", {
      timeoutMs: 10,
      initialDelayMs: 5,
      maxDelayMs: 10,
      now: () => clock,
      fetchImpl: async () => {
        clock += 60_010;

        return jsonResponse("[]");
      },
    }),
    /not ready within 10 ms/u,
  );

  let jsonClock = 0;

  await assert.rejects(
    waitForFakeDiscordReady("https://fake-discord.example.workers.dev", {
      timeoutMs: 10,
      initialDelayMs: 5,
      maxDelayMs: 10,
      now: () => jsonClock,
      fetchImpl: async () => {
        jsonClock += 5;

        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            jsonClock += 60_005;
            controller.enqueue(new TextEncoder().encode("[]"));
            controller.close();
          },
        });

        return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
      },
    }),
    /not ready within 10 ms/u,
  );

  let zeroAttempts = 0;

  await assert.rejects(
    waitForFakeDiscordReady("https://fake-discord.example.workers.dev", {
      timeoutMs: 0,
      initialDelayMs: 5,
      maxDelayMs: 10,
      now: () => 0,
      fetchImpl: async () => {
        zeroAttempts += 1;

        return jsonResponse("[]");
      },
    }),
    /not ready within 0 ms/u,
  );

  assert.equal(zeroAttempts, 0);
});

test("FakeDiscord readiness aborts a stalled fetch at the deadline", async () => {
  let capturedSignal: AbortSignal | undefined;
  const startedAt = Date.now();

  await assert.rejects(
    waitForFakeDiscordReady("https://fake-discord.example.workers.dev", {
      timeoutMs: 30,
      initialDelayMs: 10,
      maxDelayMs: 20,
      fetchImpl: async (_input, init) => {
        capturedSignal = init?.signal ?? undefined;

        return new Promise<Response>((resolve, reject) => {
          const fallback = setTimeout(() => {
            resolve(jsonResponse("[]"));
          }, 1_500);

          fallback.unref();

          capturedSignal?.addEventListener("abort", () => {
            clearTimeout(fallback);
            reject(capturedSignal?.reason ?? new DOMException("Aborted", "AbortError"));
          }, { once: true });
        });
      },
    }),
    /not ready within 30 ms/u,
  );

  const elapsedMs = Date.now() - startedAt;

  assert.equal(capturedSignal?.aborted, true, "stalled fetch must receive an AbortSignal that aborts at the deadline");
  assert.ok(elapsedMs < 1_000, `stalled fetch waited ${elapsedMs} ms past the 30 ms deadline`);
});

test("FakeDiscord readiness aborts a stalled response.json() at the deadline", async () => {
  let capturedSignal: AbortSignal | undefined;
  const startedAt = Date.now();

  await assert.rejects(
    waitForFakeDiscordReady("https://fake-discord.example.workers.dev", {
      timeoutMs: 30,
      initialDelayMs: 10,
      maxDelayMs: 20,
      fetchImpl: async (_input, init) => {
        capturedSignal = init?.signal ?? undefined;
        let fallback: ReturnType<typeof setTimeout> | undefined;

        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            fallback = setTimeout(() => {
              controller.enqueue(new TextEncoder().encode("[]"));
              controller.close();
            }, 1_500);
            fallback.unref();
          },
          cancel() {
            if (fallback !== undefined) clearTimeout(fallback);
          },
        });

        return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
      },
    }),
    /not ready within 30 ms/u,
  );

  const elapsedMs = Date.now() - startedAt;

  assert.equal(capturedSignal?.aborted, true, "stalled response.json() must abort the request signal at the deadline");
  assert.ok(elapsedMs < 1_000, `stalled response.json() waited ${elapsedMs} ms past the 30 ms deadline`);
});

const neverSettlingPromise = <T>(): Promise<T> => new Promise<T>(() => undefined);

const keepStreamOpen = (): void => undefined;

function createStalledCancelResponse(status: number, contentType: string): Response {
  const stream = new ReadableStream<Uint8Array>({
    start: keepStreamOpen,
    cancel: () => neverSettlingPromise<void>(),
  });

  return new Response(stream, { status, headers: { "content-type": contentType } });
}

async function raceWithWatchdog<T>(work: Promise<T>, limitMs: number): Promise<T> {
  let watchdog: ReturnType<typeof setTimeout> | undefined;

  const limit = new Promise<never>((_resolve, reject) => {
    watchdog = setTimeout(() => {
      reject(new Error(`waitForFakeDiscordReady hung past ${limitMs} ms watchdog`));
    }, limitMs);
    watchdog.unref();
  });

  try {
    return await Promise.race([work, limit]);
  } finally {
    if (watchdog !== undefined) clearTimeout(watchdog);
  }
}

async function expectNoUnhandledRejectionsOrLeakedTimers(runCase: () => Promise<void>): Promise<void> {
  const unhandled: string[] = [];

  const onUnhandled: NodeJS.UnhandledRejectionListener = reason => {
    unhandled.push(reason instanceof Error ? reason.message : String(reason));
  };

  process.on("unhandledRejection", onUnhandled);
  const timeoutsBefore = process.getActiveResourcesInfo().filter(resource => resource === "Timeout").length;

  try {
    await runCase();
    await new Promise<void>(resolve => { setImmediate(resolve); });
    await new Promise<void>(resolve => { setTimeout(resolve, 20); });
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }

  const timeoutsAfter = process.getActiveResourcesInfo().filter(resource => resource === "Timeout").length;

  assert.deepEqual(unhandled, [], "cleanup must not emit unhandled rejections");
  assert.ok(
    timeoutsAfter <= timeoutsBefore,
    `cleanup leaked timers (before=${timeoutsBefore}, after=${timeoutsAfter})`,
  );
}

test("FakeDiscord readiness does not hang past the deadline when body.cancel() stalls on HTTP 503", async () => {
  await expectNoUnhandledRejectionsOrLeakedTimers(async () => {
    const startedAt = Date.now();

    await assert.rejects(
      raceWithWatchdog(
        waitForFakeDiscordReady("https://fake-discord.example.workers.dev", {
          timeoutMs: 40,
          initialDelayMs: 10,
          maxDelayMs: 20,
          fetchImpl: async () => createStalledCancelResponse(503, "text/plain"),
        }),
        400,
      ),
      /not ready within 40 ms \(last failure: HTTP 503\)/u,
    );

    const elapsedMs = Date.now() - startedAt;

    assert.ok(elapsedMs < 300, `stalled 503 body.cancel() waited ${elapsedMs} ms past the 40 ms deadline`);
  });
});

test("FakeDiscord readiness does not hang when body.cancel() stalls on non-retryable HTTP 400", async () => {
  await expectNoUnhandledRejectionsOrLeakedTimers(async () => {
    const startedAt = Date.now();

    await assert.rejects(
      raceWithWatchdog(
        waitForFakeDiscordReady("https://fake-discord.example.workers.dev", {
          timeoutMs: 500,
          initialDelayMs: 10,
          maxDelayMs: 20,
          fetchImpl: async () => createStalledCancelResponse(400, "text/plain"),
        }),
        400,
      ),
      /non-retryable HTTP 400/u,
    );

    const elapsedMs = Date.now() - startedAt;

    assert.ok(elapsedMs < 300, `stalled 400 body.cancel() waited ${elapsedMs} ms`);
  });
});

test("FakeDiscord readiness does not hang when body.cancel() stalls on invalid content-type", async () => {
  await expectNoUnhandledRejectionsOrLeakedTimers(async () => {
    const startedAt = Date.now();

    await assert.rejects(
      raceWithWatchdog(
        waitForFakeDiscordReady("https://fake-discord.example.workers.dev", {
          timeoutMs: 500,
          initialDelayMs: 10,
          maxDelayMs: 20,
          fetchImpl: async () => createStalledCancelResponse(200, "text/html"),
        }),
        400,
      ),
      /unexpected content-type: text\/html/u,
    );

    const elapsedMs = Date.now() - startedAt;

    assert.ok(elapsedMs < 300, `stalled invalid content-type body.cancel() waited ${elapsedMs} ms`);
  });
});

test("FakeDiscord readiness handles stalled locked JSON streams and stalled body.cancel() within the deadline", async () => {
  await expectNoUnhandledRejectionsOrLeakedTimers(async () => {
    const startedReal = Date.now();

    await assert.rejects(
      raceWithWatchdog(
        waitForFakeDiscordReady("https://fake-discord.example.workers.dev", {
          timeoutMs: 40,
          initialDelayMs: 10,
          maxDelayMs: 20,
          fetchImpl: async () => createStalledCancelResponse(200, "application/json"),
        }),
        400,
      ),
      /not ready within 40 ms \(last failure: response body timed out\)/u,
    );

    assert.ok(Date.now() - startedReal < 300, "real locked JSON stream exceeded deadline");

    const startedLocked = Date.now();
    let cancelCalledOnLocked = false;

    await assert.rejects(
      raceWithWatchdog(
        waitForFakeDiscordReady("https://fake-discord.example.workers.dev", {
          timeoutMs: 40,
          initialDelayMs: 10,
          maxDelayMs: 20,
          fetchImpl: async () => {
            const response = new Response(null, { status: 200, headers: { "content-type": "application/json" } });

            Object.defineProperty(response, "json", {
              value: () => neverSettlingPromise<never>(),
            });
            Object.defineProperty(response, "body", {
              value: {
                locked: true,
                cancel() {
                  cancelCalledOnLocked = true;

                  return neverSettlingPromise<void>();
                },
              },
            });

            return response;
          },
        }),
        400,
      ),
      /not ready within 40 ms \(last failure: response body timed out\)/u,
    );

    const elapsedLocked = Date.now() - startedLocked;

    assert.equal(cancelCalledOnLocked, false, "locked response.body must not have cancel() invoked");
    assert.ok(elapsedLocked < 300, `stalled locked JSON stream waited ${elapsedLocked} ms past the 40 ms deadline`);
  });
});

test("FakeDiscord readiness absorbs rejecting and synchronously throwing body.cancel() without unhandled rejections", async () => {
  await expectNoUnhandledRejectionsOrLeakedTimers(async () => {
    await assert.rejects(
      raceWithWatchdog(
        waitForFakeDiscordReady("https://fake-discord.example.workers.dev", {
          timeoutMs: 200,
          fetchImpl: async () => {
            const response = new Response(null, { status: 400, headers: { "content-type": "text/plain" } });

            Object.defineProperty(response, "body", {
              value: {
                locked: false,
                cancel: () => Promise.reject(new Error("async cancel failure")),
              },
            });

            return response;
          },
        }),
        400,
      ),
      /non-retryable HTTP 400/u,
    );

    await assert.rejects(
      raceWithWatchdog(
        waitForFakeDiscordReady("https://fake-discord.example.workers.dev", {
          timeoutMs: 200,
          fetchImpl: async () => {
            const response = new Response(null, { status: 400, headers: { "content-type": "text/plain" } });

            Object.defineProperty(response, "body", {
              value: {
                locked: false,
                cancel: () => {
                  throw new Error("sync cancel failure");
                },
              },
            });

            return response;
          },
        }),
        400,
      ),
      /non-retryable HTTP 400/u,
    );

    let clock = 0;

    await assert.rejects(
      raceWithWatchdog(
        waitForFakeDiscordReady("https://fake-discord.example.workers.dev", {
          timeoutMs: 10,
          initialDelayMs: 5,
          maxDelayMs: 10,
          now: () => clock,
          fetchImpl: async () => {
            clock += 20;

            return createStalledCancelResponse(200, "application/json");
          },
        }),
        400,
      ),
      /not ready within 10 ms \(last failure: response exceeded deadline\)/u,
    );

    await assert.rejects(
      raceWithWatchdog(
        waitForFakeDiscordReady("https://fake-discord.example.workers.dev", {
          timeoutMs: 200,
          fetchImpl: async () => jsonResponse("{invalid json"),
        }),
        400,
      ),
      SyntaxError,
    );
  });
});
