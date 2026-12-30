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

  assert.equal(attempts, 4);
  assert.deepEqual(sleeps, [300, 600, 100]);
  assert.equal(clock, 1_000);
});
