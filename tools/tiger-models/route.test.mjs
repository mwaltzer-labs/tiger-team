import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { withAiRelay } from "../../apps/bot/src/ai-relay.ts";
import { createRelay, MODELS } from "./relay.mjs";

test("the bot sends each model ID through the relay once and preserves the result", async t => {
  const seen = [];

  const relay = createRelay({
    accountId: "b".repeat(32),
    token: "synthetic",
    upstream: async (_url, options) => {
      const { model } = JSON.parse(options.body);

      seen.push(model);
      assert.equal(options.headers["cf-aig-collect-log"], "false");

      return Response.json({ success: true, result: model.includes("distilbert") ? [{ label: "POSITIVE" }] : { model } });
    },
  });

  relay.listen(0, "127.0.0.1");
  t.after(() => relay.close());
  await once(relay, "listening");
  const origin = `http://127.0.0.1:${relay.address().port}`;
  const env = withAiRelay({ AI_RELAY: { fetch: (url, init) => fetch(origin + new URL(url).pathname, init) } });

  for (const model of MODELS) {
    const answer = await env.AI.run(model, {}, { gateway: { id: "default", metadata: { feature: "synthetic-check" }, skipCache: true, collectLog: false } });

    assert.deepEqual(answer, model.includes("distilbert") ? [{ label: "POSITIVE" }] : { model });
  }

  assert.deepEqual(seen, [...MODELS]);
});
