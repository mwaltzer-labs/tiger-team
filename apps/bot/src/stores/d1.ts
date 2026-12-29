import type { D1Database, D1PreparedStatement, D1Result, D1Row } from "@tiger/core/d1-types";
import * as Cause from "effect/Cause";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";

export class D1Failed extends Data.TaggedError("D1Failed")<{ readonly operation: string; readonly cause: unknown }> {}

export interface WaitUntilContext {
  waitUntil(task: Promise<void>): void;
}

export type EntryRun<R> = <A>(program: Effect.Effect<A, D1Failed, R>) => Promise<A>;

export const d1Failure = (operation: string, cause: unknown): D1Failed => new D1Failed({ operation, cause });

export const failD1 = (operation: string, cause: D1Failed["cause"]): Effect.Effect<never, D1Failed> =>
  Effect.fail(d1Failure(operation, cause));

export const storeFail = <E>(
  createCause: (input: { readonly operation: string; readonly reason: string }) => E,
) => (operation: string, reason: string): Effect.Effect<never, D1Failed> =>
  failD1(operation, createCause({ operation, reason }));

export const batchRequiredError = <E>(
  createCause: (input: { readonly operation: string; readonly reason: string }) => E,
  reason: string,
) => (operation: string): D1Failed =>
  d1Failure(operation, createCause({ operation, reason }));

export const tryD1Sync = <A>(operation: string, run: () => A): Effect.Effect<A, D1Failed> =>
  Effect.try({ try: run, catch: cause => d1Failure(operation, cause) });

export const tryD1 = <A>(operation: string, run: () => Promise<A>): Effect.Effect<A, D1Failed> =>
  Effect.tryPromise({ try: run, catch: cause => d1Failure(operation, cause) });

export function likeLiteral(text: string): string {
  return text.replaceAll(/[\\%_]/gu, "\\$&");
}

export function requireD1Batch(
  db: D1Database,
  operation: string,
  batchRequired: (operation: string) => D1Failed,
): Effect.Effect<(statements: readonly D1PreparedStatement[]) => Promise<readonly D1Result[]>, D1Failed> {
  const batch = db.batch?.bind(db);

  return batch === undefined ? Effect.fail(batchRequired(operation)) : Effect.succeed(batch);
}

export function d1Text(row: D1Row, key: string): string {
  const value = row[key];

  if (Predicate.isString(value)) return value;

  throw new Error(`Expected text column ${key}`);
}

export function d1OptText(row: D1Row, key: string): string | null {
  const value = row[key];

  if (value === null || value === undefined) return null;

  if (Predicate.isString(value)) return value;

  throw new Error(`Expected nullable text column ${key}`);
}

export function d1Num(row: D1Row, key: string): number {
  const value = row[key];

  if (Predicate.isNumber(value)) return value;

  throw new Error(`Expected numeric column ${key}`);
}

export function d1OptNum(row: D1Row, key: string): number | null {
  const value = row[key];

  if (value === null || value === undefined) return null;

  if (Predicate.isNumber(value)) return value;

  throw new Error(`Expected nullable numeric column ${key}`);
}

export function d1BatchRows(result: D1Result | undefined): readonly D1Row[] {
  if (result?.success !== true || !Array.isArray(result.results)) {
    throw new Error("Expected successful D1 batch query results");
  }

  return result.results;
}

export function runCheckedD1BatchWith(
  db: D1Database,
  operation: string,
  build: () => readonly D1PreparedStatement[],
): Effect.Effect<readonly D1Result[], D1Failed> {
  if (db.batch === undefined) return failD1(operation, new Error(`${operation} requires D1 batch`));

  return Effect.flatMap(tryD1Sync(operation, build), statements =>
    tryD1(operation, () => runCheckedD1Batch(db, operation, statements)));
}

export function runD1Batch(
  db: D1Database,
  operation: string,
  batchRequired: (operation: string) => D1Failed,
  statements: readonly D1PreparedStatement[],
): Effect.Effect<readonly D1Result[], D1Failed> {
  return Effect.flatMap(requireD1Batch(db, operation, batchRequired), batch => tryD1(operation, () => batch(statements)));
}

export async function runCheckedD1Batch(
  db: D1Database,
  operation: string,
  statements: readonly D1PreparedStatement[],
): Promise<readonly D1Result[]> {
  if (db.batch === undefined) {
    throw new Error(`${operation} requires D1 batch`);
  }

  const results = await db.batch(statements);

  if (!Array.isArray(results) || results.length !== statements.length) {
    throw new Error(`${operation} batch returned ${Array.isArray(results) ? results.length : "invalid"} results for ${statements.length} statements`);
  }

  for (let index = 0; index < results.length; index++) {
    if (results[index]?.success !== true) {
      throw new Error(`${operation} batch statement ${index} did not succeed`);
    }
  }

  return results;
}

export function runD1BatchWith(
  db: D1Database,
  operation: string,
  batchRequired: (operation: string) => D1Failed,
  build: () => readonly D1PreparedStatement[],
): Effect.Effect<readonly D1Result[], D1Failed> {
  return Effect.flatMap(requireD1Batch(db, operation, batchRequired), batch => tryD1(operation, () => batch(build())));
}

export function buildAndRunD1Batch(
  db: D1Database,
  operation: string,
  batchRequired: (operation: string) => D1Failed,
  build: () => readonly D1PreparedStatement[],
): Effect.Effect<readonly D1Result[], D1Failed> {
  return Effect.flatMap(tryD1(`${operation}.build`, async () => build()), statements => runD1Batch(db, operation, batchRequired, statements));
}

export const entryRuntime = { open: <R>(layer: Layer.Layer<R>) => ManagedRuntime.make(layer) };

const isSettledExit = <A, E, R>(program: Effect.Effect<A, E, R>): program is Exit.Exit<A, E> => Exit.isExit(program);

const unwrapStoreExit = <A>(exit: Exit.Exit<A, D1Failed>): A => {
  if (Exit.isSuccess(exit)) return exit.value;
  const found = Cause.findErrorOption(exit.cause);

  throw Option.isSome(found) ? found.value.cause : Cause.squash(exit.cause);
};

export async function enterStores<R, A>(
  layer: () => Layer.Layer<R>,
  context: WaitUntilContext | undefined,
  body: (run: EntryRun<R>, context: WaitUntilContext, handoff: () => (() => Promise<void>) | undefined) => Promise<A>,
): Promise<A> {
  let owned: ManagedRuntime.ManagedRuntime<R, never> | undefined;
  let closed = false;
  let handedOff = false;
  const pending = new Set<Promise<void>>();

  const run: EntryRun<R> = async program => {
    if (closed) throw new Error("The store scope is closed.");

    if (isSettledExit(program)) return unwrapStoreExit(program);
    owned ??= entryRuntime.open(layer());

    return unwrapStoreExit(await owned.runPromiseExit(program));
  };

  const scoped: WaitUntilContext = {
    waitUntil(task) {
      if (closed) throw new Error("The store scope is closed.");

      const settled = task.then(() => undefined, () => undefined).finally(() => { pending.delete(settled); });

      pending.add(settled);

      try {
        context?.waitUntil(settled);
      } catch (error) {
        pending.delete(settled);
        throw error;
      }
    },
  };

  let drained: Promise<void> | undefined;

  const drain = (): Promise<void> => drained ??= (async () => {
    while (pending.size > 0) await Promise.allSettled(pending);
    closed = true;
    await owned?.dispose();
  })();

  try {
    return await body(run, scoped, () => (owned === undefined ? undefined : (handedOff = true, drain)));
  } finally {
    if (!handedOff) {
      if (context === undefined || pending.size === 0) await drain();
      else {
        const draining = drain();

        try { context.waitUntil(draining); } catch { await draining; }
      }
    }
  }
}

const scheduleDeferred = (context: WaitUntilContext, run: () => Promise<void>): void => {
  let start = (): void => undefined;
  const started = new Promise<void>(resolve => { start = resolve; });

  context.waitUntil(started.then(run));
  start();
};

export const deferWork = <R>(context: WaitUntilContext, work: Effect.Effect<void, never, R>): Effect.Effect<void, never, R> =>
  Effect.flatMap(Effect.context<R>(), services => Effect.sync(() => scheduleDeferred(context, () => Effect.runPromiseWith(services)(work))));

export const deferPlainWork = (context: WaitUntilContext, work: Effect.Effect<void>): void =>
  scheduleDeferred(context, () => Effect.runPromise(work));
