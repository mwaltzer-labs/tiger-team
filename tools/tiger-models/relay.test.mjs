import assert from "node:assert/strict";
import { once } from "node:events";
import { connect } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { createRelay, MODELS, readToken, REQUEST_BYTES, RESPONSE_BYTES } from "./relay.mjs";

const TOKEN = "synthetic-token";

const CALL = { model: "@cf/thinkingmachines/inkling-2-small", input: { messages: [{ role: "user", content: "synthetic" }] }, feature: "away-parse", skipCache: true };

async function listen(t, server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });

  return `http://127.0.0.1:${server.address().port}`;
}

const succeed = (result) => (_request, response) => response.end(JSON.stringify({ success: true, errors: [], messages: [], result }));

async function stack(t, answer, options) {
  const seen = [];

  const fake = createServer(async (request, response) => {
    const chunks = await request.toArray();

    seen.push({ url: request.url, headers: request.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
    answer(request, response);
  });

  const origin = await listen(t, fake);
  const targets = [];

  const upstream = (url, init) => {
    targets.push(url);

    return fetch(`${origin}/run`, init);
  };

  const relay = await listen(t, createRelay({ accountId: "a".repeat(32), token: TOKEN, upstream, ...options }));

  return { relay, seen, targets };
}

async function post(relay, body, init) {
  const response = await fetch(`${relay}/ai/run`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), ...init });

  return { status: response.status, body: await response.json() };
}

test("sends the fixed call and drops caller headers", async (t) => {
  const { relay, seen, targets } = await stack(t, succeed({ response: "ok", usage: { prompt_tokens: 1, completion_tokens: 2 } }));
  const answer = await post(relay, CALL, { headers: { "content-type": "application/json; charset=utf-8", authorization: "Bearer caller", "cf-aig-collect-log": "true", "x-extra": "1" } });

  assert.deepEqual(answer, { status: 200, body: { response: "ok", usage: { prompt_tokens: 1, completion_tokens: 2 } } });
  assert.deepEqual(targets, [`https://api.cloudflare.com/client/v4/accounts/${"a".repeat(32)}/ai/run`]);
  assert.deepEqual(seen[0].body, { model: CALL.model, input: CALL.input });
  assert.equal(seen[0].headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(seen[0].headers["cf-aig-gateway-id"], "default");
  assert.equal(seen[0].headers["cf-aig-collect-log"], "false");
  assert.equal(seen[0].headers["cf-aig-skip-cache"], "true");
  assert.equal(seen[0].headers["cf-aig-max-attempts"], "1");
  assert.equal(seen[0].headers["cf-aig-metadata"], "{\"feature\":\"away-parse\"}");
  assert.equal(seen[0].headers["x-extra"], undefined);
});

test("accepts exactly the six bot models", async (t) => {
  assert.equal(MODELS.size, 6);
  const { relay, seen } = await stack(t, succeed({}));

  for (const model of MODELS) assert.equal((await post(relay, { ...CALL, model })).status, 200, model);
  assert.deepEqual(seen.map((call) => call.body.model), [...MODELS]);
});

for (const [name, model, result] of [
  ["a classification array", "@cf/huggingface/distilbert-sst-2-int8", [{ label: "POSITIVE", score: 0.9 }]],
  ["the Jev run envelope", "typesafe/jev", { state: "Completed", result: { answers: {}, usage: { input_tokens: 3, output_tokens: 1 } } }],
]) {
  test(`removes only the REST envelope and keeps ${name}`, async (t) => {
    const { relay, seen } = await stack(t, succeed(result));

    assert.deepEqual(await post(relay, { ...CALL, model, skipCache: false }), { status: 200, body: result });
    assert.equal(seen[0].headers["cf-aig-skip-cache"], "false");
  });
}

test("refuses invalid requests before the upstream call", async (t) => {
  const { relay, seen } = await stack(t, succeed({}));
  const { feature: _feature, ...noFeature } = CALL;

  const bad = [
    noFeature,
    [],
    null,
    { ...CALL, options: { background: true } },
    { ...CALL, model: "@cf/cloudflare/clef" },
    { ...CALL, model: [CALL.model] },
    { ...CALL, input: [] },
    { ...CALL, input: "text" },
    { ...CALL, input: { ...CALL.input, stream: true } },
    { ...CALL, model: "@cf/cloudflare/clef-flash", input: { model: "clef" } },
    { ...CALL, feature: "a\r\nb" },
    { ...CALL, feature: ["away-parse"] },
    { ...CALL, skipCache: "true" },
  ];

  for (const body of bad) assert.deepEqual(await post(relay, body), { status: 400, body: { error: "invalid_request" } }, JSON.stringify(body));
  assert.equal((await post(relay, CALL, { body: "{" })).status, 400);
  assert.equal((await post(relay, CALL, { headers: { "content-type": "text/plain" } })).status, 415);
  assert.equal((await fetch(`${relay}/ai/run`)).status, 404);
  assert.equal((await fetch(`${relay}/ai/run?debug=1`, { method: "POST" })).status, 404);
  assert.equal((await fetch(`${relay}/ai/run/${CALL.model}`, { method: "POST" })).status, 404);
  assert.equal(seen.length, 0);
});

test("refuses a large request with or without a declared length", async (t) => {
  const { relay, seen } = await stack(t, succeed({}));
  const large = "x".repeat(REQUEST_BYTES + 1);

  for (const headers of [{ "content-length": String(large.length) }, { "transfer-encoding": "chunked" }]) {
    const status = await new Promise((resolve, reject) => {
      const sent = httpRequest(`${relay}/ai/run`, { method: "POST", headers: { "content-type": "application/json", ...headers } }, (response) => {
        response.resume();
        resolve(response.statusCode);
      });

      sent.on("error", reject);
      sent.end(large);
    });

    assert.equal(status, 413);
  }

  assert.equal(seen.length, 0);
});

for (const [name, answer, status, error] of [
  ["a rate limit", (_request, response) => response.writeHead(429).end("private upstream text"), 429, "upstream_rate_limited"],
  ["a server error", (_request, response) => response.writeHead(500).end("private upstream text"), 502, "upstream_failed"],
  ["an unsuccessful envelope", (_request, response) => response.end(JSON.stringify({ success: false, result: {}, errors: [{ message: "private" }] })), 502, "upstream_failed"],
  ["a body without an envelope", (_request, response) => response.end(JSON.stringify({ response: "ok" })), 502, "upstream_failed"],
  ["a null result", succeed(null), 502, "upstream_failed"],
  ["text that is not JSON", (_request, response) => response.end("private upstream text"), 502, "upstream_failed"],
  ["a large response", succeed("x".repeat(RESPONSE_BYTES)), 502, "upstream_failed"],
  ["a redirect", (_request, response) => response.writeHead(307, { location: "/other" }).end(), 502, "upstream_failed"],
]) {
  test(`gives a fixed error for ${name} and does not retry`, async (t) => {
    const { relay, seen } = await stack(t, answer);

    assert.deepEqual(await post(relay, CALL), { status, body: { error } });
    assert.deepEqual(seen.map((call) => call.url), ["/run"]);
  });
}

test("stops a slow upstream call at the deadline", async (t) => {
  const { relay } = await stack(t, (_request, response) => response.writeHead(200).write("{"), { timeoutMs: 100 });

  assert.deepEqual(await post(relay, CALL), { status: 504, body: { error: "upstream_timeout" } });
});

test("cancels the upstream call when the caller leaves", { timeout: 5_000 }, async (t) => {
  const started = Promise.withResolvers();
  const closed = Promise.withResolvers();

  const { relay } = await stack(t, (_request, response) => {
    response.on("close", closed.resolve);
    started.resolve();
  });

  const caller = new AbortController();
  const pending = assert.rejects(post(relay, CALL, { signal: caller.signal }), { name: "AbortError" });

  await started.promise;
  caller.abort();
  await pending;
  await closed.promise;
});

test("writes no log for a success or a failure", async (t) => {
  const spies = ["log", "info", "warn", "error", "debug"].map((name) => t.mock.method(console, name));
  const { relay } = await stack(t, succeed(null));

  await post(relay, CALL);
  await post(relay, { ...CALL, model: "unknown" });
  assert.equal(spies.reduce((sum, spy) => sum + spy.mock.callCount(), 0), 0);
});

test("reads one token from the credential directory", (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "tiger-models-"));

  t.after(() => rmSync(directory, { recursive: true }));
  const file = path.join(directory, "cloudflare-token");

  writeFileSync(file, `${TOKEN}\n`);
  assert.equal(readToken(directory), TOKEN);

  for (const text of ["", "two words", "first\nsecond"]) {
    writeFileSync(file, text);
    assert.throws(() => readToken(directory), { message: "The Cloudflare token credential is missing or not valid." });
  }

  assert.throws(() => readToken(undefined), { message: "The Cloudflare token credential is missing or not valid." });
});

test("idle tunnel connections leave room for a model call", { timeout: 5000 }, async t => {
  const { relay } = await stack(t, succeed({ response: "ok" }));
  const sockets = Array.from({ length: 16 }, () => connect(Number(new URL(relay).port), "127.0.0.1"));

  t.after(() => sockets.forEach(socket => socket.destroy()));
  await Promise.all(sockets.map(socket => once(socket, "connect")));
  assert.equal((await post(relay, CALL)).status, 200);
});

test("the relay refuses a seventeenth active call before it reaches the provider", { timeout: 5000 }, async t => {
  const ready = Promise.withResolvers();
  const replies = [];

  const { relay, seen } = await stack(t, (_request, response) => {
    replies.push(response);

    if (replies.length === 16) ready.resolve();
  });

  const pending = Promise.all(Array.from({ length: 16 }, () => post(relay, CALL)));

  await ready.promise;
  assert.deepEqual(await post(relay, CALL), { status: 503, body: { error: "relay_busy" } });
  assert.equal(seen.length, 16);

  for (const reply of replies) succeed({ response: "ok" })(null, reply);
  await pending;
  assert.equal((await fetch(relay)).status, 404);
});


test("the account ID cannot change the upstream host or path", () => {
  for (const accountId of [undefined, "", "a".repeat(32) + "/other", "https://example.invalid"]) {
    assert.throws(() => createRelay({ accountId, token: TOKEN }), /account ID/u);
  }
});
