import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { decodeHTML } from "entities";
import { readRecipeReagents } from "./domain/addon-crafts.ts";
import { CraftStore } from "./stores/craft-store.ts";
import type { BotOperation } from "./operation-layer.ts";
import type { D1Failed } from "./stores/d1.ts";
import { GAME_ID_MAX } from "@tiger/core/boss-strategy";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { findLeaseLost } from "./capabilities/lease.ts";
import { chatTool } from "./capabilities/chat-tool.ts";
import { GameLookup, RecipeLookup, gameLookup, recipeMaterials, type GameLookupKind, type LookupResult } from "./capabilities/game-lookup.ts";
import type { ResolvedRecipe } from "./capabilities/auction.ts";
import { gameName, RECIPE_PREFIX } from "./capabilities/game-lookup-names.ts";

type Kind = Exclude<GameLookupKind, "any">;

const NAMES: ReadonlyMap<number, Kind> = new Map([[1, "npc"], [3, "item"], [5, "quest"], [6, "spell"]]);

const suggestionItem = looseStruct({
  type: Schema.Finite,
  id: Schema.Finite,
  name: Schema.String,
  rank: Schema.optional(Schema.NullOr(Schema.String)),
  pinDescription: Schema.optional(Schema.NullOr(Schema.String)),
  pinBreadcrumb: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
});

const decodeSuggestions = Schema.decodeUnknownSync(Schema.Struct({
  results: Schema.Array(suggestionItem),
}));

const decodeTooltip = Schema.decodeUnknownSync(looseStruct({ tooltip: Schema.optional(Schema.NullOr(Schema.String)) }));

type SuggestionsPayload = ReturnType<typeof decodeSuggestions>;

type TooltipPayload = ReturnType<typeof decodeTooltip>;

type CachedAnswer =
  | { readonly kind: "suggestions"; readonly body: SuggestionsPayload }
  | { readonly kind: "tooltip"; readonly body: TooltipPayload };

function tooltipText(html: string): string {
  const lines = html.replace(/<!--.*?-->/gsu, "").replace(/<br\s*\/?>|<\/?(?:tr|table|div|p)\b[^>]*>/giu, "\n").replace(/<\/t[dh]>/giu, " ").replace(/<[^>]*>/gu, "");

  return decodeHTML(lines).split("\n").map(line => line.replace(/\s+/gu, " ").trim()).filter(Boolean).join("\n");
}

export interface Reagent {
  readonly item: string;
  readonly itemId: number;
  readonly count: number;
}

const REAGENT_BLOCK = /Reagents:(?:\s|<br\s*\/?>)*<div[^>]*>([\s\S]*?)<\/div>|<div[^>]*whtt-reagents[^>]*>([\s\S]*?)<\/div>/iu;

const REAGENT_LINK = /<a href="\/forever\/item=(\d+)[^"]*"[^>]*>([^<]+)<\/a>((?:\s|&nbsp;|&#160;|\u00a0)*\((\d+)\))?/giu;

export function parseReagents(html: string): Reagent[] | null {
  const block = REAGENT_BLOCK.exec(html.replace(/<!--.*?-->/gsu, ""));
  const list = block?.[1] ?? block?.[2];

  if (list === undefined) return null;
  const reagents = [...list.matchAll(REAGENT_LINK)].map(match => ({ item: decodeHTML(match[2] ?? "").trim(), itemId: Number(match[1]), count: match[4] === undefined ? 1 : Number(match[4]) }));

  return reagents.length > 0 ? reagents : null;
}

function requiredSkill(html: string): string | undefined {
  const found = /Requires <a href="\/forever\/skill=\d+[^"]*"[^>]*>([^<]+)<\/a> \((\d+)\)/u.exec(html);

  return found === null ? undefined : `${decodeHTML(found[1] ?? "")} (${found[2]})`;
}

export const REAGENT_NOTE = "Each count is for one craft. Wowhead writes a count only when it is more than 1, so these counts are exact, including the 1s.";

type JsonDecoder<T> = ReturnType<typeof Schema.decodeUnknownSync<Schema.Decoder<T, never>>>;

class WowheadHttpError extends Data.TaggedError("WowheadHttpError")<{ readonly status: number }> {}

class WowheadLookupError extends Data.TaggedError("WowheadLookupError")<{ readonly cause: unknown }> {}

type WowheadFailure = WowheadHttpError | WowheadLookupError;

class WowheadTransport extends Context.Service<WowheadTransport, typeof fetch>()("@tiger/bot/WowheadTransport") {}

class WowheadLookupCall extends Context.Service<WowheadLookupCall, {
  readonly transport: typeof fetch;
  readonly name: string;
}>()("@tiger/bot/WowheadLookupCall") {}

const RETRY_DELAY: Duration.Input = "300 millis";

const RETRY_TIMES = 1;

const TOOLTIP_URL_PREFIX = "https://nether.wowhead.com/forever/tooltip/";

const ANSWER_KEEP_URLS = 600;

const RESULT_KEEP_NAMES = 300;

const DEFAULT_CACHE_TTL: Duration.Input = "30 minutes";

const isRetryableFailure = (failure: WowheadFailure): boolean =>
  Match.value(failure).pipe(
    Match.tag("WowheadHttpError", error => error.status >= 500),
    Match.tag("WowheadLookupError", error => !Schema.isSchemaError(error.cause) && !(error.cause instanceof SyntaxError)),
    Match.exhaustive,
  );

function loadJsonEffect<T>(url: string, decode: JsonDecoder<T>): Effect.Effect<T, WowheadFailure, WowheadTransport> {
  const attempt = Effect.flatMap(WowheadTransport, transport =>
    Effect.tryPromise({
      try: async () => {
        const response = await transport(url, {
          headers: { Accept: "application/json", "User-Agent": "TigerTeamBot/1.0 (+https://tigerteam.gg)" },
          signal: AbortSignal.timeout(8_000),
        });

        if (response.ok) return decode(await response.json());
        await response.body?.cancel();
        throw new WowheadHttpError({ status: response.status });
      },
      catch: cause => cause instanceof WowheadHttpError ? cause : new WowheadLookupError({ cause }),
    }).pipe(
      Effect.catchTag("WowheadLookupError", error => {
        const lease = findLeaseLost(error.cause);

        return lease !== null ? Effect.die(lease) : Effect.fail(error);
      }),
    ));

  return attempt.pipe(
    Effect.retry({
      schedule: Schedule.spaced(RETRY_DELAY),
      times: RETRY_TIMES,
      while: isRetryableFailure,
    }),
  );
}

export function keepBounded<V>(cache: Map<string, V>, key: string, value: V, limit: number): void {
  cache.delete(key);
  cache.set(key, value);

  if (cache.size > limit) cache.delete(cache.keys().next().value ?? key);
}

type AnswersCache = Cache.Cache<string, CachedAnswer, WowheadFailure, WowheadTransport>;

type ResultCache = Cache.Cache<string, LookupResult, WowheadFailure, WowheadLookupCall>;

export interface GameLookupCacheOptions {
  readonly answerCapacity?: number;
  readonly resultCapacity?: number;
  readonly timeToLive?: Duration.Input;
}

export interface GameLookupCacheState {
  readonly answers: Map<string, CachedAnswer>;
  readonly answerExpires: Map<string, number>;
  readonly pendingAnswers: Map<string, Promise<CachedAnswer>>;
  readonly options: GameLookupCacheOptions;
  answersCache: AnswersCache | undefined;
  resultsCache: ResultCache | undefined;
}

function parseRequestedKind(raw: string): GameLookupKind {
  return Match.value(raw).pipe(
    Match.whenOr("spell", "item", "quest", "npc", kind => kind),
    Match.orElse(() => "any" as const),
  );
}

function answerTtlMillis(options: GameLookupCacheOptions): number {
  return Duration.toMillis(Duration.fromInputUnsafe(options.timeToLive ?? DEFAULT_CACHE_TTL));
}

function readCachedAnswer(cache: GameLookupCacheState, url: string, nowMs: number): CachedAnswer | undefined {
  const cached = cache.answers.get(url);

  if (cached === undefined) return undefined;
  const expiresAt = cache.answerExpires.get(url);

  if (expiresAt !== undefined && nowMs >= expiresAt) {
    cache.answers.delete(url);
    cache.answerExpires.delete(url);

    return undefined;
  }

  return cached;
}

function storeCachedAnswer(cache: GameLookupCacheState, url: string, value: CachedAnswer, nowMs: number): void {
  const limit = cache.options.answerCapacity ?? ANSWER_KEEP_URLS;
  const ttlMs = answerTtlMillis(cache.options);
  cache.answers.delete(url);
  cache.answers.set(url, value);
  cache.answerExpires.set(url, Number.isFinite(ttlMs) ? nowMs + ttlMs : Number.POSITIVE_INFINITY);

  if (cache.answers.size > limit) {
    const oldest = cache.answers.keys().next().value;

    if (oldest !== undefined) {
      cache.answers.delete(oldest);
      cache.answerExpires.delete(oldest);
    }
  }
}

function makeAnswersCache(cache: GameLookupCacheState): Effect.Effect<AnswersCache> {
  const ttl = cache.options.timeToLive ?? DEFAULT_CACHE_TTL;

  return Cache.makeWith<string, CachedAnswer, WowheadFailure, WowheadTransport, "lookup">(
    url => Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      const existing = readCachedAnswer(cache, url, nowMs);

      if (existing !== undefined) return existing;

      const loaded: CachedAnswer = url.startsWith(TOOLTIP_URL_PREFIX)
        ? { kind: "tooltip", body: yield* loadJsonEffect(url, decodeTooltip) }
        : { kind: "suggestions", body: yield* loadJsonEffect(url, decodeSuggestions) };

      const storedAt = yield* Clock.currentTimeMillis;
      storeCachedAnswer(cache, url, loaded, storedAt);

      return loaded;
    }),
    {
      capacity: cache.options.answerCapacity ?? ANSWER_KEEP_URLS,
      timeToLive: exit => Exit.isSuccess(exit) ? ttl : Duration.zero,
      requireServicesAt: "lookup",
    },
  );
}

function ensureAnswersCache(cache: GameLookupCacheState): Effect.Effect<AnswersCache> {
  return Effect.suspend(() => {
    if (cache.answersCache !== undefined) return Effect.succeed(cache.answersCache);

    return Effect.map(makeAnswersCache(cache), created => {
      cache.answersCache ??= created;

      return cache.answersCache;
    });
  });
}

function makeResultsCache(cache: GameLookupCacheState): Effect.Effect<ResultCache> {
  const ttl = cache.options.timeToLive ?? DEFAULT_CACHE_TTL;

  return Cache.makeWith<string, LookupResult, WowheadFailure, WowheadLookupCall, "lookup">(
    key => Effect.gen(function* () {
      const { transport, name } = yield* WowheadLookupCall;
      const separator = key.indexOf(":");
      const requested = parseRequestedKind(separator < 0 ? "any" : key.slice(0, separator));

      const matches = yield* Effect.gen(function* () {
        const found = yield* foreverSearchEffect(name, requested, cache);

        return yield* Effect.forEach(
          found,
          result => Effect.map(
            readTooltipEffect(result.kind, result.id, cache),
            html => {
              const details = tooltipText(html);
              const reagents = parseReagents(html) ?? undefined;

              return {
                kind: result.kind,
                id: result.id,
                name: result.name,
                url: `https://www.wowhead.com/forever/${result.kind}=${result.id}`,
                category: result.category,
                summary: result.summary,
                details: details || undefined,
                reagents,
                reagentNote: reagents === undefined ? undefined : REAGENT_NOTE,
              };
            },
          ),
          { concurrency: "unbounded" },
        );
      }).pipe(Effect.provideService(WowheadTransport, transport));

      return matches.length > 0
        ? { source: "Wowhead Forever database", matches }
        : { matches: [], error: `Wowhead has no Forever ${requested === "any" ? "spell, item, quest or NPC" : requested} named ${name}.` };
    }),
    {
      capacity: cache.options.resultCapacity ?? RESULT_KEEP_NAMES,
      timeToLive: exit => Exit.isSuccess(exit) ? ttl : Duration.zero,
      requireServicesAt: "lookup",
    },
  );
}

function ensureResultsCache(cache: GameLookupCacheState): Effect.Effect<ResultCache> {
  return Effect.suspend(() => {
    if (cache.resultsCache !== undefined) return Effect.succeed(cache.resultsCache);

    return Effect.map(makeResultsCache(cache), created => {
      cache.resultsCache ??= created;

      return cache.resultsCache;
    });
  });
}

export function createGameLookupCache(options: GameLookupCacheOptions = {}): GameLookupCacheState {
  return {
    answers: new Map(),
    answerExpires: new Map(),
    pendingAnswers: new Map(),
    options,
    answersCache: undefined,
    resultsCache: undefined,
  };
}

export const lookupCacheSize = (cache: GameLookupCacheState): Effect.Effect<{
  readonly answers: number;
  readonly results: number;
}> =>
  Effect.gen(function* () {
    const results = cache.resultsCache === undefined ? 0 : yield* Cache.size(cache.resultsCache);

    return { answers: cache.answers.size, results };
  });

export class GameLookupCache extends Context.Service<GameLookupCache, GameLookupCacheState>()(
  "@tiger/bot/GameLookupCache",
) {
  static readonly layer: Layer.Layer<GameLookupCache> = Layer.effect(
    GameLookupCache,
    Effect.gen(function* () {
      const state = createGameLookupCache();
      state.answersCache = yield* makeAnswersCache(state);
      state.resultsCache = yield* makeResultsCache(state);

      return state;
    }),
  );
}

function readSuggestionsEffect(
  url: string,
  cache?: GameLookupCacheState,
): Effect.Effect<SuggestionsPayload, WowheadFailure, WowheadTransport> {
  if (cache === undefined) return loadJsonEffect(url, decodeSuggestions);

  return Effect.flatMap(ensureAnswersCache(cache), answersCache =>
    Effect.flatMap(Cache.get(answersCache, url), answer =>
      Match.value(answer).pipe(
        Match.when({ kind: "suggestions" }, cached => Effect.succeed(cached.body)),
        Match.orElse(() => Effect.fail(new WowheadLookupError({ cause: new Error(`Unexpected tooltip entry for ${url}`) }))),
      )));
}

function readTooltipAnswerEffect(
  url: string,
  cache?: GameLookupCacheState,
): Effect.Effect<TooltipPayload, WowheadFailure, WowheadTransport> {
  if (cache === undefined) return loadJsonEffect(url, decodeTooltip);

  return Effect.flatMap(ensureAnswersCache(cache), answersCache =>
    Effect.flatMap(Cache.get(answersCache, url), answer =>
      Match.value(answer).pipe(
        Match.when({ kind: "tooltip" }, cached => Effect.succeed(cached.body)),
        Match.orElse(() => Effect.fail(new WowheadLookupError({ cause: new Error(`Unexpected suggestions entry for ${url}`) }))),
      )));
}

async function loadJsonPromise<T>(transport: typeof fetch, url: string, decode: JsonDecoder<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await transport(url, {
        headers: { Accept: "application/json", "User-Agent": "TigerTeamBot/1.0 (+https://tigerteam.gg)" },
        signal: AbortSignal.timeout(8_000),
      });

      if (response.ok) return decode(await response.json());

      if (response.status < 500 || attempt > 0) throw new Error(`Wowhead HTTP ${response.status}`);
      await response.body?.cancel();
    } catch (error) {
      const lease = findLeaseLost(error);

      if (lease !== null) throw lease;

      if (
        attempt > 0
        || Schema.isSchemaError(error)
        || error instanceof SyntaxError
        || (error instanceof Error && error.message.startsWith("Wowhead HTTP"))
      ) throw error;
    }

    await new Promise(resolve => setTimeout(resolve, 300));
  }
}

async function readAnswerPromise(
  transport: typeof fetch,
  url: string,
  cache?: GameLookupCacheState,
): Promise<CachedAnswer> {
  if (cache !== undefined) {
    const cached = readCachedAnswer(cache, url, Date.now());

    if (cached !== undefined) return cached;
    const active = cache.pendingAnswers.get(url);

    if (active !== undefined) return active;
  }

  const read: Promise<CachedAnswer> = url.startsWith(TOOLTIP_URL_PREFIX)
    ? loadJsonPromise(transport, url, decodeTooltip).then(body => ({ kind: "tooltip", body }))
    : loadJsonPromise(transport, url, decodeSuggestions).then(body => ({ kind: "suggestions", body }));

  cache?.pendingAnswers.set(url, read);

  try {
    const answer = await read;

    if (cache !== undefined) storeCachedAnswer(cache, url, answer, Date.now());

    return answer;
  } finally {
    cache?.pendingAnswers.delete(url);
  }
}

export interface ForeverMatch {
  readonly kind: Kind;
  readonly id: number;
  readonly name: string;
  readonly summary: string | undefined;
  readonly category: string | undefined;
  readonly rank: string | undefined;
}

function mapSuggestions(body: SuggestionsPayload, kind: Kind | "any"): ForeverMatch[] {
  return body.results.flatMap(result => {
    const matchedKind = NAMES.get(result.type);

    if (matchedKind === undefined || (kind !== "any" && matchedKind !== kind)) return [];

    return [{
      kind: matchedKind,
      id: result.id,
      name: result.name,
      summary: result.pinDescription ?? undefined,
      category: result.pinBreadcrumb?.join(" / "),
      rank: result.rank ?? undefined,
    }];
  });
}

function foreverSearchEffect(
  name: string,
  kind: Kind | "any",
  cache?: GameLookupCacheState,
): Effect.Effect<ForeverMatch[], WowheadFailure, WowheadTransport> {
  const url = `https://www.wowhead.com/forever/search/suggestions-template?q=${encodeURIComponent(gameName(name))}`;

  return Effect.map(readSuggestionsEffect(url, cache), body => mapSuggestions(body, kind));
}

export async function foreverSearch(
  transport: typeof fetch,
  name: string,
  kind: Kind | "any" = "any",
  cache?: GameLookupCacheState,
): Promise<ForeverMatch[]> {
  const url = `https://www.wowhead.com/forever/search/suggestions-template?q=${encodeURIComponent(gameName(name))}`;
  const answer = await readAnswerPromise(transport, url, cache);

  if (answer.kind !== "suggestions") throw new Error(`Unexpected tooltip entry for ${url}`);

  return mapSuggestions(answer.body, kind);
}

const USE_SPELL_LINK = /Use:(?:\s|&nbsp;|&#160;|\u00a0)*<a href="\/forever\/spell=(\d{1,10})(?=[/"?#])/giu;

export function parseUseSpell(html: string): number | null {
  const spells = new Set([...html.replace(/<!--.*?-->/gsu, "").matchAll(USE_SPELL_LINK)].map(match => Number(match[1])));

  for (const spell of spells) if (spell < 1 || spell > GAME_ID_MAX) return null;

  const [only] = spells;

  return spells.size === 1 && only !== undefined ? only : null;
}

function readTooltipEffect(kind: Kind, id: number, cache?: GameLookupCacheState): Effect.Effect<string, never, WowheadTransport> {
  return readTooltipAnswerEffect(`${TOOLTIP_URL_PREFIX}${kind}/${id}`, cache).pipe(
    Effect.map(body => body.tooltip ?? ""),
    Effect.catch(() => Effect.succeed("")),
  );
}

export async function foreverUseSpell(transport: typeof fetch, itemId: number, cache?: GameLookupCacheState): Promise<number | null> {
  try {
    const answer = await readAnswerPromise(transport, `${TOOLTIP_URL_PREFIX}item/${itemId}`, cache);

    return answer.kind === "tooltip" ? parseUseSpell(answer.body.tooltip ?? "") : null;
  } catch (error) {
    const lease = findLeaseLost(error);

    if (lease !== null) throw lease;

    return null;
  }
}

export function gameLookupTool(transport: typeof fetch = fetch, cache: GameLookupCacheState = createGameLookupCache()): ReadOnlyTextTool {
  const services = Context.make(GameLookup, {
    lookup: (name, requested) => Effect.flatMap(
      ensureResultsCache(cache),
      resultsCache => Cache.get(resultsCache, `${requested}:${name.toLowerCase()}`),
    ).pipe(
      Effect.provideService(WowheadLookupCall, { transport, name }),
      Effect.catch(() => Effect.succeed<LookupResult>({
        matches: [],
        error: "The Wowhead lookup is unavailable. I cannot verify that game data. This says nothing about whether the name exists.",
      })),
      Effect.flatMap(reply => "error" in reply ? Effect.fail(reply) : Effect.succeed(reply)),
    ),
  });

  return chatTool(gameLookup, services);
}

export type ResolvedRecipeResult = ResolvedRecipe | { readonly error: string; readonly unavailable?: true };

function resolveRecipeFromWowhead(
  transport: typeof fetch,
  wanted: string,
  cache: GameLookupCacheState,
): Effect.Effect<ResolvedRecipeResult> {
  const same = (name: string) => name.replace(RECIPE_PREFIX, "").toLowerCase() === wanted.toLowerCase();

  return Effect.gen(function* () {
    const found = yield* foreverSearchEffect(wanted, "any", cache);

    const order = [
      ...found.filter(match => match.kind === "spell" && same(match.name)),
      ...found.filter(match => match.kind === "item" && RECIPE_PREFIX.test(match.name) && same(match.name)),
      ...found.filter(match => match.kind === "spell" && !same(match.name)),
    ].slice(0, 4);

    for (const match of order) {
      const html = yield* readTooltipEffect(match.kind, match.id, cache);
      const reagents = parseReagents(html);

      if (reagents === null) continue;
      const name = match.name.replace(RECIPE_PREFIX, "");

      return {
        basis: "wowhead" as const,
        source: "Wowhead Forever database (no guild scan has this recipe yet)",
        name,
        recipe: { name, url: `https://www.wowhead.com/forever/${match.kind}=${match.id}`, requires: requiredSkill(html) },
        makes: undefined,
        reagents,
        note: `${REAGENT_NOTE} Totals assume one item for each craft.`,
      };
    }

    return { error: `I found no reagent list for ${wanted} in Wowhead's Forever data. Say that you could not confirm the materials; do not guess the counts.` };
  }).pipe(
    Effect.provideService(WowheadTransport, transport),
    Effect.catch(() => Effect.succeed<ResolvedRecipeResult>({
      error: "The Wowhead lookup is unavailable, so the materials are not confirmed. Say so; do not guess the counts.",
      unavailable: true,
    })),
  );
}

export const resolveRecipe = (
  transport: typeof fetch,
  wanted: string,
): Effect.Effect<ResolvedRecipeResult, never, CraftStore | GameLookupCache> =>
  Effect.gen(function* () {
    const cache = yield* GameLookupCache;

    const scanned = yield* readRecipeReagents(wanted).pipe(
      Effect.catch(error => {
        const lease = findLeaseLost(error);

        return lease !== null ? Effect.die(lease) : Effect.succeed(null);
      }),
    );

    if (scanned !== null) {
      return {
        basis: "in_game_scan",
        source: "The guild's shared in-game craft scans (the addon read these counts in the game)",
        name: scanned.recipeName,
        recipe: { name: scanned.recipeName, profession: scanned.profession, recipeId: scanned.recipeId, scannedAt: new Date(scanned.observedAt * 1_000).toISOString().slice(0, 10) },
        makes: scanned.itemName ?? undefined,
        reagents: scanned.reagents.map(reagent => ({ item: reagent.name, itemId: reagent.item_id, count: reagent.count })),
        note: "Each count is for one craft, read in the game. Totals assume one item for each craft.",
      };
    }

    return yield* resolveRecipeFromWowhead(transport, wanted, cache);
  });

export const recipeMaterialsTool = (
  transport: typeof fetch = fetch,
): Effect.Effect<ReadOnlyTextTool<Error | D1Failed, BotOperation>, never, GameLookupCache> =>
  Effect.map(GameLookupCache, cache =>
    chatTool(recipeMaterials, Context.make(RecipeLookup, {
      resolve: wanted => resolveRecipe(transport, wanted).pipe(
        Effect.provideService(GameLookupCache, cache),
        Effect.flatMap(resolved => "error" in resolved ? Effect.fail(resolved) : Effect.succeed(resolved)),
      ),
    })));
