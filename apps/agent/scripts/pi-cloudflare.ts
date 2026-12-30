import { setTimeout as delay } from "node:timers/promises";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { nonNegativeInt } from "@tiger/core/schema";
import { AGENT_CONFIG } from "./agent-config.ts";

const identifier = Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/u));

const decodeIdentifier = Schema.decodeUnknownSync(identifier);

const schemaId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));

const binding = Schema.Struct({
  name: Schema.String,
  type: Schema.String,
  class_name: Schema.optional(Schema.String),
  namespace_id: Schema.optional(identifier),
  script_name: Schema.optional(Schema.NullOr(Schema.String)),
  service_id: Schema.optional(Schema.String),
  text: Schema.optional(Schema.NullOr(Schema.String)),
});

const decodeBinding = Schema.decodeUnknownSync(binding);

const namedSchemaBinding = Schema.Struct({ name: Schema.Literal("PI_SCHEMA_ID") });

const isNamedSchemaBinding = Schema.is(namedSchemaBinding);

const decodeSchemaBinding = Schema.decodeUnknownOption(Schema.Struct({
  ...namedSchemaBinding.fields,
  type: Schema.Literal("plain_text"),
  text: schemaId,
}));

export class PiMetadataError extends Error {
  readonly status: number;

  constructor(status: number, path: string) {
    super(`Cloudflare Pi metadata request to ${path.split("?")[0]} failed with HTTP ${status}.`);
    this.status = status;
  }
}

class PiBindingMissing extends Error {}

export function cloudflareCredentials(environment: NodeJS.ProcessEnv = process.env): { readonly account: string; readonly token: string } | null {
  const account = environment["CLOUDFLARE_ACCOUNT_ID"];
  const token = environment["CLOUDFLARE_API_TOKEN"];

  return account && token ? { account, token } : null;
}

export interface PiCloudflareOptions {
  readonly fetchImpl?: typeof fetch;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export function piCloudflare(account: string, token: string, options: PiCloudflareOptions = {}) {
  const origin = `https://api.cloudflare.com/client/v4/accounts/${decodeIdentifier(account)}`;
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((ms, signal) => delay(ms, undefined, { signal }));

  return async <T>(schema: Schema.Decoder<T>, path: string, init?: RequestInit): Promise<T> => {
    for (let attempt = 0; ; attempt++) {
      const response = await fetchImpl(`${origin}${path}`, {
        ...init,
        redirect: "error",
        signal: AbortSignal.any([AbortSignal.timeout(15000), ...(init?.signal ? [init.signal] : [])]),
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      });

      if (response.ok) return Schema.decodeUnknownSync(schema)(await response.json());

      await response.body?.cancel().catch(() => undefined);

      if (attempt === 4 || (response.status < 500 && response.status !== 429)) throw new PiMetadataError(response.status, path);
      await sleep(2000 * 2 ** attempt, init?.signal ?? undefined);
    }
  };
}

export type PiCloudflare = ReturnType<typeof piCloudflare>;

const settings = Schema.Struct({ success: Schema.Literal(true), result: Schema.Struct({ bindings: Schema.Array(Schema.Unknown) }) });

const subdomain = Schema.Struct({ success: Schema.Literal(true), result: Schema.Struct({ enabled: Schema.Literal(false), previews_enabled: Schema.Literal(false) }) });

export type PiSchemaBinding =
  | { readonly status: "known"; readonly id: string }
  | { readonly status: "unknown"; readonly reason: "missing" | "unreadable" };

function readPiSchemaBinding(matches: readonly PiSchemaBinding[]): PiSchemaBinding {
  const [current] = matches;

  if (current === undefined) return { status: "unknown", reason: "missing" };

  return matches.length === 1 ? current : { status: "unknown", reason: "unreadable" };
}

export async function inspectPiWorker(api: PiCloudflare, name: string, prod: boolean) {
  const path = `/workers/scripts/${name}`;

  const [response] = await Promise.all([
    api(settings, `${path}/settings`),
    api(subdomain, `${path}/subdomain`),
  ]);

  const bindings: (typeof binding.Type)[] = [];
  const schemaMatches: PiSchemaBinding[] = [];

  for (const entry of response.result.bindings) {
    if (isNamedSchemaBinding(entry)) {
      const parsed = decodeSchemaBinding(entry);

      schemaMatches.push(Option.isSome(parsed) ? { status: "known", id: parsed.value.text } : { status: "unknown", reason: "unreadable" });
      continue;
    }

    bindings.push(decodeBinding(entry));
  }

  const namespaces = AGENT_CONFIG.durable_objects.bindings.map(expected => {
    const current = bindings.find(item => item.name === expected.name);

    if (current?.type !== "durable_object_namespace" || current.class_name !== expected.class_name ||
        current.namespace_id === undefined || current.script_name && current.script_name !== name) {
      throw new PiBindingMissing(`The existing Pi Worker needs its ${expected.name} namespace.`);
    }

    return current.namespace_id;
  });

  if (new Set(namespaces).size !== AGENT_CONFIG.durable_objects.bindings.length) {
    throw new Error("The Pi Worker must have separate namespaces.");
  }

  if (prod && AGENT_CONFIG.vpc_services.some(expected => !bindings.some(item =>
    item.name === expected.binding && item.type === "vpc_service" && item.service_id === expected.service_id))) {
    throw new Error("The Pi Worker must use its existing VPC service.");
  }

  return { namespaces, schema: readPiSchemaBinding(schemaMatches) };
}

export async function waitForPiWorker(api: PiCloudflare, name: string, prod: boolean) {
  for (let retry = 0; ; retry++) {
    try {
      return await inspectPiWorker(api, name, prod);
    } catch (error) {
      const pending = error instanceof PiBindingMissing || error instanceof PiMetadataError && error.status === 404;

      if (!pending || retry === 14) throw error;
      await delay(2000);
    }
  }
}

const objects = Schema.Struct({
  success: Schema.Literal(true),
  result: Schema.Array(Schema.Struct({ id: schemaId, hasStoredData: Schema.Boolean })),
  result_info: Schema.optional(Schema.NullOr(Schema.Struct({
    cursors: Schema.optional(Schema.NullOr(Schema.Struct({ after: Schema.optional(Schema.NullOr(Schema.String)) }))),
  }))),
});

const decodeCountRows = Schema.decodeUnknownSync(Schema.Tuple([Schema.Tuple([nonNegativeInt])]));

export async function piQuery(api: PiCloudflare, namespace: string, object: { id: string } | { name: string }, queries: readonly string[]) {
  const targets = "id" in object ? { durable_object_id: object.id } : { durable_object_name: object.name, jurisdiction: "none" };

  const schema = Schema.Struct({
    success: Schema.Literal(true),
    result: Schema.Struct({
      error: Schema.optional(Schema.Undefined),
      results: Schema.Array(Schema.Struct({ rows: Schema.Array(Schema.Array(Schema.Unknown)) })).check(Schema.isMinLength(queries.length), Schema.isMaxLength(queries.length)),
    }),
  });

  const data = await api(schema, `/workers/durable_objects/namespaces/${decodeIdentifier(namespace)}/query/v2`, {
    method: "POST",
    body: JSON.stringify({ ...targets, queries: queries.map(sql => ({ sql })) }),
  });

  return data.result.results;
}

export async function piQueryNumber(api: PiCloudflare, namespace: string, object: { id: string } | { name: string }, sql: string): Promise<number> {
  const result = await piQuery(api, namespace, object, [sql]);

  return decodeCountRows(result[0]?.rows)[0][0];
}

export interface PiNamespaceReadinessOptions {
  readonly maxAttempts?: number;
  readonly initialDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export async function waitForPiNamespaceReady(
  api: PiCloudflare,
  namespace: string,
  object: { id: string } | { name: string },
  options: PiNamespaceReadinessOptions = {},
): Promise<void> {
  const maxAttempts = options.maxAttempts ?? 4;
  const initialDelayMs = options.initialDelayMs ?? 1_000;
  const maxDelayMs = options.maxDelayMs ?? 8_000;
  const sleep = options.sleep ?? (ms => delay(ms));

  if (maxAttempts < 1 || initialDelayMs <= 0 || maxDelayMs < initialDelayMs) {
    throw new RangeError("Invalid Pi namespace readiness bounds.");
  }

  for (let attempt = 0; ; attempt++) {
    try {
      const value = await piQueryNumber(api, namespace, object, "SELECT 1");

      if (value !== 1) {
        throw new Error(`Pi namespace readiness probe returned unexpected value ${value}.`);
      }

      return;
    } catch (error) {
      const transient = error instanceof PiMetadataError && (error.status >= 500 || error.status === 429);

      if (!transient || attempt + 1 >= maxAttempts) throw error;
      await sleep(Math.min(initialDelayMs * 2 ** attempt, maxDelayMs));
    }
  }
}

async function objectHasActiveRuns(api: PiCloudflare, namespace: string, object: { id: string }): Promise<boolean> {
  const tables = await piQueryNumber(api, namespace, object, "SELECT count(*) FROM sqlite_schema WHERE type = 'table' AND name IN ('pi_tasks', 'pi_submissions')");

  if (tables === 0) return false;

  if (tables !== 2) throw new Error("The Pi run tables are incomplete. The release stopped.");

  return await piQueryNumber(api, namespace, object, "SELECT (SELECT count(*) FROM pi_tasks WHERE status IN ('pending', 'running', 'completing')) + (SELECT count(*) FROM pi_submissions WHERE status IN ('queued', 'placed'))") > 0;
}

const DRAIN_CONCURRENCY = 5;

async function findActiveObject(api: PiCloudflare, namespaces: readonly string[]) {
  for (const namespace of namespaces) {
    const path = `/workers/durable_objects/namespaces/${namespace}/objects`;
    let after: string | undefined;
    const seenCursors = new Set<string>();

    do {
      const query = new URLSearchParams({ limit: "100" });

      if (after !== undefined) query.set("cursor", after);
      const page = await api(objects, `${path}?${query}`);
      const stored = page.result.filter(entry => entry.hasStoredData);

      for (let start = 0; start < stored.length; start += DRAIN_CONCURRENCY) {
        const batch = stored.slice(start, start + DRAIN_CONCURRENCY);
        const active = await Promise.all(batch.map(entry => objectHasActiveRuns(api, namespace, entry)));
        const object = batch.find((_, index) => active[index]);

        if (object !== undefined) return { namespace, object };
      }

      after = page.result_info?.cursors?.after ?? undefined;

      if (after !== undefined) {
        if (seenCursors.has(after)) throw new Error("Cloudflare returned the same Pi object cursor twice.");
        seenCursors.add(after);
      }
    } while (after !== undefined);
  }

  return undefined;
}

export async function waitForPiDrain(api: PiCloudflare, namespaces: readonly string[], timeoutMs = 600_000, intervalMs = 5_000) {
  const deadline = AbortSignal.timeout(timeoutMs);
  const boundedApi: PiCloudflare = (schema, path, init) => api(schema, path, { ...init, signal: deadline });

  try {
    for (let active = await findActiveObject(boundedApi, namespaces); active !== undefined; active = await findActiveObject(boundedApi, namespaces)) {
      do {
        await delay(intervalMs, undefined, { signal: deadline });
      } while (await objectHasActiveRuns(boundedApi, active.namespace, active.object));
    }

    deadline.throwIfAborted();
  } catch (error) {
    if (!deadline.aborted) throw error;
    throw new Error("The Pi drain timed out. Wait for active runs to finish and retry the deploy.");
  }
}
