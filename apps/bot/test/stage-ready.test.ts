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
