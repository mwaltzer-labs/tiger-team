import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";

export const MODELS = new Set([
  "@cf/thinkingmachines/inkling-2-small",
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  "@cf/cloudflare/clef-flash",
  "@cf/baai/bge-small-en-v1.5",
  "@cf/huggingface/distilbert-sst-2-int8",
  "typesafe/jev",
]);

export const REQUEST_BYTES = 14 * 1024 * 1024;

export const RESPONSE_BYTES = 4 * 1024 * 1024;

const UPSTREAM_MS = 120_000;

const FEATURE = /^[a-z0-9][a-z0-9-]{0,63}$/u;

const refusal = (status, error) => ({ status, body: { error } });

const isJsonObject = (value) => value !== null && value !== undefined && Object.getPrototypeOf(value) === Object.prototype;

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function parseCall(value) {
  if (!isJsonObject(value) || Object.keys(value).toSorted().join() !== "feature,input,model,skipCache") return null;
  const { model, input, feature, skipCache } = value;

  if (!MODELS.has(model) || !isJsonObject(input) || (input.stream ?? false) !== false) return null;

  if (model === "@cf/cloudflare/clef-flash" && (input.model ?? "clef-flash") !== "clef-flash") return null;

  if (String(feature) !== feature || !FEATURE.test(feature) || (skipCache !== true && skipCache !== false)) return null;

  return { model, input, feature, skipCache };
}

async function readBounded(chunks, limit) {
  const parts = [];
  let size = 0;

  for await (const chunk of chunks) {
    size += chunk.byteLength;

    if (size > limit) return null;
    parts.push(chunk);
  }

  return Buffer.concat(parts).toString("utf8");
}

async function forward({ token, upstream, timeoutMs, url }, call, cancelled) {
  const deadline = AbortSignal.timeout(timeoutMs);

  try {
    const response = await upstream(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.any([cancelled, deadline]),
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "cf-aig-gateway-id": "default",
        "cf-aig-collect-log": "false",
        "cf-aig-skip-cache": String(call.skipCache),
        "cf-aig-metadata": JSON.stringify({ feature: call.feature }),
        "cf-aig-max-attempts": "1",
      },
      body: JSON.stringify({ model: call.model, input: call.input }),
    });

    if (!response.ok) {
      await response.body?.cancel();

      return response.status === 429 ? refusal(429, "upstream_rate_limited") : refusal(502, "upstream_failed");
    }

    const text = await readBounded(response.body, RESPONSE_BYTES);
    const payload = text === null ? undefined : parseJson(text);

    if (payload?.success !== true || (payload.result ?? null) === null) return refusal(502, "upstream_failed");

    return { status: 200, body: payload.result };
  } catch {
    return deadline.aborted ? refusal(504, "upstream_timeout") : refusal(502, "upstream_failed");
  }
}

async function handle(config, request, cancelled) {
  if (request.method !== "POST" || request.url !== "/ai/run") return refusal(404, "not_found");

  if (!/^application\/json(?:\s*;|$)/iu.test(request.headers["content-type"] ?? "")) return refusal(415, "unsupported_media_type");

  if (Number(request.headers["content-length"] ?? 0) > REQUEST_BYTES) return refusal(413, "request_too_large");
  const text = await readBounded(request.iterator({ destroyOnReturn: false }), REQUEST_BYTES);

  if (text === null) return refusal(413, "request_too_large");
  const call = parseCall(parseJson(text));

  return call === null ? refusal(400, "invalid_request") : forward(config, call, cancelled);
}

export function createRelay({ token, accountId, upstream = fetch, timeoutMs = UPSTREAM_MS }) {
  if (!/^[0-9a-f]{32}$/u.test(accountId)) throw new Error("Set a valid Cloudflare account ID.");
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run`;

  let active = 0;

  const server = createServer(async (request, response) => {
    if (active >= 16) {
      response.writeHead(503, { "content-type": "application/json", "cache-control": "no-store", connection: "close" });
      response.end(JSON.stringify({ error: "relay_busy" }));
      request.resume();

      return;
    }

    active += 1;
    const client = new AbortController();

    response.once("close", () => {
      active -= 1;
      client.abort();
    });
    const reply = await handle({ token, upstream, timeoutMs, url }, request, client.signal).catch(() => refusal(400, "invalid_request"));

    response.writeHead(reply.status, {
      "content-type": "application/json",
      "cache-control": "no-store",
      ...(request.complete ? undefined : { connection: "close" }),
    });
    response.end(JSON.stringify(reply.body));
    request.resume();
  });

  server.requestTimeout = 30_000;
  server.maxConnections = 64;

  return server;
}

export function readToken(directory) {
  const token = directory ? readFileSync(path.join(directory, "cloudflare-token"), "utf8").trim() : "";

  if (!/^[\x21-\x7e]+$/u.test(token)) throw new Error("The Cloudflare token credential is missing or not valid.");

  return token;
}
