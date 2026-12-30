import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { URL } from "node:url";
import * as Schema from "effect/Schema";
import { agentSchemaId } from "../scripts/agent-build-id.ts";
import { AGENT_CONFIG } from "../scripts/agent-config.ts";
import { evaluatePiSchemaGate, releasePi } from "../scripts/pi-release.ts";
import { PiMetadataError, inspectPiWorker, piCloudflare, waitForPiDrain, waitForPiNamespaceReady, type PiCloudflare } from "../scripts/pi-cloudflare.ts";

const decodeQueryRequest = Schema.decodeUnknownSync(Schema.Struct({ queries: Schema.Tuple([Schema.Struct({ sql: Schema.String })]) }));

const decodeFinite = Schema.decodeUnknownSync(Schema.Finite);

function cloudflare(active: (sql: string) => number): PiCloudflare {
  return async <T>(schema: Schema.Decoder<T>, path: string, init?: RequestInit): Promise<T> => {
    if (path.endsWith("/objects?limit=100")) {
      assert.ok(init?.signal);

      return Schema.decodeUnknownSync(schema)({ success: true, result: [{ id: "a".repeat(64), hasStoredData: true }] });
    }

    assert.match(path, /\/query\/v2$/u);
    assert.equal(init?.method, "POST");
    const body = String(init?.body);

    assert.match(body, /"durable_object_id":"a{64}"/u);
    assert.match(body, /"sql":"SELECT /u);
    const { queries: [query] } = decodeQueryRequest(JSON.parse(body));
    const count = query.sql.includes("sqlite_schema") ? 2 : active(query.sql);

    return Schema.decodeUnknownSync(schema)({ success: true, result: { results: [{ rows: [[count]] }] } });
  };
}

test("the release drain accepts two idle namespaces", async () => {
  await waitForPiDrain(cloudflare(() => 0), ["a".repeat(32), "b".repeat(32)]);
});

test("the release drain accepts waiting and sleeping tasks", async () => {
  using database = new DatabaseSync(":memory:");

  database.exec(`
    CREATE TABLE pi_tasks (status TEXT NOT NULL);
    CREATE TABLE pi_submissions (status TEXT NOT NULL);
    INSERT INTO pi_tasks VALUES ('waiting'), ('sleeping'), ('terminal');
    INSERT INTO pi_submissions VALUES ('done'), ('unanswered');
  `);
  await waitForPiDrain(cloudflare(sql => {
    const row = database.prepare(`SELECT (${sql}) AS active`).get();

    return decodeFinite(row?.["active"]);
  }), ["a".repeat(32)], 100, 1);
});

test("the release drain refuses active tasks or submissions", async () => {
  await assert.rejects(waitForPiDrain(cloudflare(() => 1), ["a".repeat(32)], 20, 1), /drain timed out/u);
});

test("the release waits until active runs finish", async () => {
  let polls = 0;

  await waitForPiDrain(cloudflare(() => Number(++polls < 3)), ["a".repeat(32)], 1000, 1);
  assert.equal(polls, 4, "the last scan starts after the run finishes");
});

test("the release drain checks every stored object, at most five at a time", async () => {
  const ids = Array.from({ length: 25 }, (_, index) => index.toString(16).padStart(64, "0"));
  const checked = new Set<string>();
  let busy: string | undefined;
  let open = 0;
  let most = 0;

  const api: PiCloudflare = async (schema, path, init) => {
    if (path.endsWith("/objects?limit=100")) {
      return Schema.decodeUnknownSync(schema)({ success: true, result: ids.map((id, index) => ({ id, hasStoredData: index !== 0 })) });
    }

    const body = String(init?.body);
    const id = ids.find(candidate => body.includes(candidate));
    assert.ok(id);
    checked.add(id);
    most = Math.max(most, ++open);
    await delay(1);
    open--;
    const count = body.includes("sqlite_schema") ? 2 : Number(id === busy);

    return Schema.decodeUnknownSync(schema)({ success: true, result: { results: [{ rows: [[count]] }] } });
  };

  await waitForPiDrain(api, ["a".repeat(32)]);
  assert.deepEqual([...checked].sort(), ids.slice(1));
  assert.equal(most, 5);

  busy = ids[24];
  await assert.rejects(waitForPiDrain(api, ["a".repeat(32)], 100, 1), /drain timed out/u);
});

test("the release drain asks only the busy object again, then checks every object once more", async () => {
  const ids = Array.from({ length: 20 }, (_, index) => index.toString(16).padStart(64, "0"));
  const busy = ids[19];
  const asked: string[] = [];
  let runs = 4;
  let scans = 0;

  const api: PiCloudflare = async (schema, path, init) => {
    if (path.endsWith("/objects?limit=100")) {
      scans++;

      return Schema.decodeUnknownSync(schema)({ success: true, result: ids.map(id => ({ id, hasStoredData: true })) });
    }

    const body = String(init?.body);
    const id = ids.find(candidate => body.includes(candidate));
    assert.ok(id);

    if (body.includes("sqlite_schema")) asked.push(id);
    const count = body.includes("sqlite_schema") ? 2 : id === busy && runs > 0 ? runs-- : 0;

    return Schema.decodeUnknownSync(schema)({ success: true, result: { results: [{ rows: [[count]] }] } });
  };

  await waitForPiDrain(api, ["a".repeat(32)], 1000, 1);
  assert.equal(scans, 2);
  assert.deepEqual(asked.slice(0, 20).sort(), ids);
  assert.deepEqual(asked.slice(20, 24), [busy, busy, busy, busy]);
  assert.deepEqual(asked.slice(24).sort(), ids);
});

test("the agent schema ID stays stable and keeps both SQLite migration tags", async () => {
  assert.equal(await agentSchemaId(), "7c7a456cab8fcde635be41eba1d8f10147d9805df1b447f5f4e6328ee787fe2d");
  assert.deepEqual(AGENT_CONFIG.migrations, [
    { tag: "v1", new_sqlite_classes: ["TigerConversation"] },
    { tag: "v2", new_sqlite_classes: ["BotRun"] },
  ]);
});

interface SchemaBindingInput {
  readonly name: string;
  readonly type: string;
  readonly text?: string | number | null | { readonly value: string };
}

function workerApi(schemaBindings: readonly SchemaBindingInput[], onDrain: () => void): PiCloudflare {
  const namespaces = [
    { name: "CONVERSATIONS", type: "durable_object_namespace", class_name: "TigerConversation", namespace_id: "a".repeat(32) },
    { name: "BOT_RUNS", type: "durable_object_namespace", class_name: "BotRun", namespace_id: "b".repeat(32) },
  ];

  const vpc = AGENT_CONFIG.vpc_services.map(item => ({ name: item.binding, type: "vpc_service", service_id: item.service_id }));

  return async <T>(schema: Schema.Decoder<T>, path: string): Promise<T> => {
    if (path.endsWith("/settings")) {
      return Schema.decodeUnknownSync(schema)({ success: true, result: { bindings: [...namespaces, ...vpc, ...schemaBindings] } });
    }

    if (path.endsWith("/subdomain")) {
      return Schema.decodeUnknownSync(schema)({ success: true, result: { enabled: false, previews_enabled: false } });
    }

    if (path.includes("/objects?")) {
      onDrain();
      throw new Error("unexpected-drain");
    }

    throw new Error(`unexpected-path:${path}`);
  };
}

async function withSchemaEnv(values: { readonly sha?: string; readonly ref?: string }, run: () => Promise<void>) {
  const previousSha = process.env["GITHUB_SHA"];
  const previousRef = process.env["TIGER_TEAM_PI_SCHEMA_REF"];

  if (values.sha === undefined) delete process.env["GITHUB_SHA"];
  else process.env["GITHUB_SHA"] = values.sha;

  if (values.ref === undefined) delete process.env["TIGER_TEAM_PI_SCHEMA_REF"];
  else process.env["TIGER_TEAM_PI_SCHEMA_REF"] = values.ref;

  try {
    await run();
  } finally {
    if (previousSha === undefined) delete process.env["GITHUB_SHA"];
    else process.env["GITHUB_SHA"] = previousSha;

    if (previousRef === undefined) delete process.env["TIGER_TEAM_PI_SCHEMA_REF"];
    else process.env["TIGER_TEAM_PI_SCHEMA_REF"] = previousRef;
  }
}

test("the production release stops when PI_SCHEMA_ID is missing or unreadable without confirmation", async () => {
  const cases: readonly (readonly [string, readonly SchemaBindingInput[], RegExp])[] = [
    ["missing", [], /unknown storage schema.*PI_SCHEMA_ID.*missing/u],
    ["secret binding", [{ name: "PI_SCHEMA_ID", type: "secret_text" }], /unknown storage schema.*PI_SCHEMA_ID.*unreadable/u],
    ["plain text without value", [{ name: "PI_SCHEMA_ID", type: "plain_text" }], /unknown storage schema.*PI_SCHEMA_ID.*unreadable/u],
    ["null plain text", [{ name: "PI_SCHEMA_ID", type: "plain_text", text: null }], /unknown storage schema.*PI_SCHEMA_ID.*unreadable/u],
    ["blank plain text", [{ name: "PI_SCHEMA_ID", type: "plain_text", text: "   " }], /unknown storage schema.*PI_SCHEMA_ID.*unreadable/u],
    [
      "duplicate bindings",
      [
        { name: "PI_SCHEMA_ID", type: "plain_text", text: "a".repeat(64) },
        { name: "PI_SCHEMA_ID", type: "plain_text", text: "b".repeat(64) },
      ],
      /unknown storage schema.*PI_SCHEMA_ID.*unreadable/u,
    ],
  ];

  await withSchemaEnv({ sha: "1111111111111111111111111111111111111111" }, async () => {
    for (const [label, bindings, pattern] of cases) {
      let drained = false;

      await assert.rejects(
        releasePi(workerApi(bindings, () => { drained = true; }), "prod"),
        pattern,
        label,
      );
      assert.equal(drained, false, label);
    }
  });
});

test("inspectPiWorker reports known, missing, and unreadable PI_SCHEMA_ID states", async () => {
  const noop = () => undefined;
  const known = await inspectPiWorker(workerApi([{ name: "PI_SCHEMA_ID", type: "plain_text", text: "c".repeat(64) }], noop), AGENT_CONFIG.name, true);
  const missing = await inspectPiWorker(workerApi([], noop), AGENT_CONFIG.name, true);
  const unreadable = await inspectPiWorker(workerApi([{ name: "PI_SCHEMA_ID", type: "secret_text" }], noop), AGENT_CONFIG.name, true);

  assert.deepEqual(known.schema, { status: "known", id: "c".repeat(64) });
  assert.deepEqual(missing.schema, { status: "unknown", reason: "missing" });
  assert.deepEqual(unreadable.schema, { status: "unknown", reason: "unreadable" });
});

test("malformed PI_SCHEMA_ID bindings are unreadable and allow exact commit override", async t => {
  const sha = "1111111111111111111111111111111111111111";

  const cases: readonly (readonly [string, readonly SchemaBindingInput[]])[] = [
    ["invalid-hash", [{ name: "PI_SCHEMA_ID", type: "plain_text", text: "invalid-hash" }]],
    ["number value", [{ name: "PI_SCHEMA_ID", type: "plain_text", text: 123 }]],
    ["object value", [{ name: "PI_SCHEMA_ID", type: "plain_text", text: { value: "123" } }]],
  ];

  for (const [label, bindings] of cases) {
    await t.test(`${label} reports unknown unreadable`, async () => {
      const inspected = await inspectPiWorker(workerApi(bindings, () => undefined), AGENT_CONFIG.name, true);

      assert.deepEqual(inspected.schema, { status: "unknown", reason: "unreadable" });
    });

    await t.test(`${label} blocks production release without override`, async () => {
      await withSchemaEnv({ sha }, async () => {
        let drained = false;

        await assert.rejects(
          releasePi(workerApi(bindings, () => { drained = true; }), "prod"),
          /unknown storage schema.*PI_SCHEMA_ID.*unreadable/u,
        );
        assert.equal(drained, false);
      });
    });

    await t.test(`${label} proceeds with exact commit match override`, async () => {
      await withSchemaEnv({ sha, ref: sha }, async () => {
        let drained = false;

        await assert.rejects(
          releasePi(workerApi(bindings, () => { drained = true; }), "prod"),
          /unexpected-drain/u,
        );
        assert.equal(drained, true);
      });
    });
  }
});

test("the schema gate distinguishes match, changed, and unknown and checks exact commit confirmation", async () => {
  const expected = await agentSchemaId();
  const sha = "1111111111111111111111111111111111111111";

  assert.deepEqual(evaluatePiSchemaGate({ status: "known", id: expected }, expected, {}), { status: "match" });

  const changed = evaluatePiSchemaGate({ status: "known", id: "0".repeat(64) }, expected, { GITHUB_SHA: sha });

  assert.equal(changed.status, "changed");
  assert.equal(changed.acknowledged, false);
  assert.match(changed.message, /storage contract changed/u);

  const blankSha = evaluatePiSchemaGate({ status: "unknown", reason: "missing" }, expected, { GITHUB_SHA: "   ", TIGER_TEAM_PI_SCHEMA_REF: "   " });

  assert.equal(blankSha.status, "unknown");
  assert.equal(blankSha.acknowledged, false);

  const wrongRef = evaluatePiSchemaGate({ status: "unknown", reason: "unreadable" }, expected, { GITHUB_SHA: sha, TIGER_TEAM_PI_SCHEMA_REF: "2222222222222222222222222222222222222222" });

  assert.equal(wrongRef.status, "unknown");
  assert.equal(wrongRef.acknowledged, false);

  const confirmed = evaluatePiSchemaGate({ status: "unknown", reason: "missing" }, expected, { GITHUB_SHA: sha, TIGER_TEAM_PI_SCHEMA_REF: sha });

  assert.equal(confirmed.status, "unknown");
  assert.equal(confirmed.reason, "missing");
  assert.equal(confirmed.acknowledged, true);

  await withSchemaEnv({ sha }, async () => {
    let drained = false;

    await assert.rejects(releasePi(workerApi([{ name: "PI_SCHEMA_ID", type: "plain_text", text: "0".repeat(64) }], () => { drained = true; }), "prod"), /storage contract changed/u);
    assert.equal(drained, false);

    await assert.rejects(releasePi(workerApi([{ name: "PI_SCHEMA_ID", type: "plain_text", text: expected }], () => { drained = true; }), "prod"), /unexpected-drain/u);
    assert.equal(drained, true);
  });

  await withSchemaEnv({ sha, ref: sha }, async () => {
    for (const bindings of [[], [{ name: "PI_SCHEMA_ID", type: "secret_text" }], [{ name: "PI_SCHEMA_ID", type: "plain_text", text: "0".repeat(64) }]]) {
      let drained = false;

      await assert.rejects(releasePi(workerApi(bindings, () => { drained = true; }), "prod"), /unexpected-drain/u);
      assert.equal(drained, true);
    }
  });

  await withSchemaEnv({}, async () => {
    let drained = false;

    await assert.rejects(releasePi(workerApi([], () => { drained = true; }), "e2e-pi-1-1"), /unexpected-drain/u);
    assert.equal(drained, true);
  });
});

test("the upload guard refuses forced Worker deletes", () => {
  execFileSync(process.execPath, ["--input-type=module", "--eval", `
    import assert from "node:assert/strict";
    import { AGENT_CONFIG } from "./apps/agent/scripts/agent-config.ts";

    const { name } = AGENT_CONFIG;
    const account = "a".repeat(32);
    process.env.TIGER_TEAM_PI_SCRIPT = name;
    process.env.CLOUDFLARE_ACCOUNT_ID = account;
    process.env.CLOUDFLARE_API_TOKEN = "test";
    process.env.TIGER_TEAM_PI_NAMESPACES = "[]";
    process.argv.push("--stage", "prod");
    globalThis.fetch = async () => new Response();
    await import("./apps/agent/scripts/pi-upload-guard.ts");

    const target = "https://api.cloudflare.com/client/v4/accounts/" + account + "/workers/scripts/" + name;
    await assert.rejects(fetch(target + "?force=true", { method: "DELETE" }), /cannot delete the Worker/u);
    await assert.rejects(fetch(target + "/versions/123", { method: "DELETE" }), /cannot delete the Worker/u);
    await assert.rejects(fetch(target + "?bindings_inherit=strict", { method: "PUT", body: new FormData() }), /needs Worker metadata/u);
    assert.equal((await fetch(target + "/settings")).status, 200);
    assert.equal((await fetch(target + "/secrets/OLD", { method: "DELETE" })).status, 200);
  `], { cwd: new URL("../../../", import.meta.url), stdio: "inherit" });
});

test("piCloudflare retries transient 5xx and 429 responses and fails immediately on 4xx or exhausted retries", async () => {
  const account = "a".repeat(32);
  const schema = Schema.Struct({ ok: Schema.Literal(true) });
  const sleeps: number[] = [];
  const statuses = [500, 429, 503, 200];
  let index = 0;

  const recovering = piCloudflare(account, "token", {
    sleep: async ms => { sleeps.push(ms); },
    fetchImpl: async () => {
      const status = statuses[index++] ?? 200;

      return status === 200
        ? new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } })
        : new Response("transient", { status });
    },
  });

  assert.deepEqual(await recovering(schema, "/workers/scripts/test"), { ok: true });
  assert.equal(index, 4);
  assert.deepEqual(sleeps, [2000, 4000, 8000]);

  for (const fatalStatus of [400, 401, 403, 404]) {
    let attempts = 0;
    const fatalSleeps: number[] = [];

    const client = piCloudflare(account, "token", {
      sleep: async ms => { fatalSleeps.push(ms); },
      fetchImpl: async () => {
        attempts += 1;

        return new Response("fatal", { status: fatalStatus });
      },
    });

    await assert.rejects(client(schema, "/workers/scripts/test"), error => error instanceof PiMetadataError && error.status === fatalStatus);
    assert.equal(attempts, 1, `HTTP ${fatalStatus} must not retry`);
    assert.deepEqual(fatalSleeps, []);
  }

  let exhaustedAttempts = 0;
  const exhaustedSleeps: number[] = [];

  const always500 = piCloudflare(account, "token", {
    sleep: async ms => { exhaustedSleeps.push(ms); },
    fetchImpl: async () => {
      exhaustedAttempts += 1;

      return new Response("server error", { status: 500 });
    },
  });

  await assert.rejects(always500(schema, "/workers/scripts/test"), error => error instanceof PiMetadataError && error.status === 500);
  assert.equal(exhaustedAttempts, 5);
  assert.deepEqual(exhaustedSleeps, [2000, 4000, 8000, 16000]);
});

test("waitForPiNamespaceReady recovers from transient 5xx/429 startup failures and fails immediately on 4xx, bad rows, or exhausted retries", async () => {
  const namespace = "b".repeat(32);
  const sentinel = { name: "adoption-proof" };
  const sleeps: number[] = [];
  let attempts = 0;

  const recoveringApi: PiCloudflare = async (schema, path) => {
    attempts += 1;

    if (attempts === 1) throw new PiMetadataError(500, path);

    if (attempts === 2) throw new PiMetadataError(429, path);

    if (attempts === 3) throw new PiMetadataError(503, path);

    return Schema.decodeUnknownSync(schema)({ success: true, result: { results: [{ rows: [[1]] }] } });
  };

  await waitForPiNamespaceReady(recoveringApi, namespace, sentinel, {
    maxAttempts: 5,
    initialDelayMs: 500,
    maxDelayMs: 1_500,
    sleep: async ms => { sleeps.push(ms); },
  });
  assert.equal(attempts, 4);
  assert.deepEqual(sleeps, [500, 1_000, 1_500]);

  for (const status of [400, 401, 403, 404]) {
    let fatalAttempts = 0;
    const fatalSleeps: number[] = [];

    const fatalApi: PiCloudflare = async (_schema, path) => {
      fatalAttempts += 1;
      throw new PiMetadataError(status, path);
    };

    await assert.rejects(
      waitForPiNamespaceReady(fatalApi, namespace, sentinel, {
        maxAttempts: 4,
        sleep: async ms => { fatalSleeps.push(ms); },
      }),
      error => error instanceof PiMetadataError && error.status === status,
    );
    assert.equal(fatalAttempts, 1, `HTTP ${status} must fail immediately`);
    assert.deepEqual(fatalSleeps, []);
  }

  let badRowAttempts = 0;

  const badRowApi: PiCloudflare = async schema => {
    badRowAttempts += 1;

    return Schema.decodeUnknownSync(schema)({ success: true, result: { results: [{ rows: [[0]] }] } });
  };

  await assert.rejects(
    waitForPiNamespaceReady(badRowApi, namespace, sentinel, { maxAttempts: 4, sleep: async () => undefined }),
    /unexpected value 0/u,
  );
  assert.equal(badRowAttempts, 1);

  let exhaustedAttempts = 0;
  const exhaustedSleeps: number[] = [];

  const alwaysFailingApi: PiCloudflare = async (_schema, path) => {
    exhaustedAttempts += 1;
    throw new PiMetadataError(500, path);
  };

  await assert.rejects(
    waitForPiNamespaceReady(alwaysFailingApi, namespace, sentinel, {
      maxAttempts: 3,
      initialDelayMs: 200,
      maxDelayMs: 500,
      sleep: async ms => { exhaustedSleeps.push(ms); },
    }),
    error => error instanceof PiMetadataError && error.status === 500,
  );
  assert.equal(exhaustedAttempts, 3);
  assert.deepEqual(exhaustedSleeps, [200, 400]);
});
