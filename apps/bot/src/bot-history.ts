import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { AiToolCall } from "@tiger/core/application";
import { GUIDE_SECTIONS } from "./guide.ts";
import { BotHistoryStore } from "./stores/bot-history-store.ts";
import { D1Failed } from "./stores/d1.ts";

export interface SaveBotMessageInput {
  readonly id: string;
  readonly channel: string;
  readonly author: string;
  readonly direction: "received" | "posted";
  readonly content: string;
  readonly reference?: string | null;
  readonly now: string;
}

export const saveBotMessage = (
  input: SaveBotMessageInput,
): Effect.Effect<void, D1Failed, BotHistoryStore> =>
  Effect.flatMap(BotHistoryStore, store => store.saveMessage({
    id: input.id,
    channel: input.channel,
    author: input.author,
    direction: input.direction,
    content: input.content.slice(0, 4_000),
    reference: input.reference ?? null,
    now: input.now,
  }));

export type PlannerTrace = (round: number, call: AiToolCall, result: string) => Effect.Effect<void, D1Failed>;

export const plannerTrace = (
  requestId: string,
): Effect.Effect<PlannerTrace, never, BotHistoryStore> =>
  Effect.map(BotHistoryStore, store => (round, call, result) => store.savePlannerTrace({
    requestId,
    round,
    callId: call.id,
    tool: call.function.name,
    arguments: call.function.arguments,
    result,
    now: new Date().toISOString(),
  }));

const decodeKnowledge = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ title: Schema.String.check(Schema.isMaxLength(300)), url: Schema.String.check(Schema.isMaxLength(300)), text: Schema.String.check(Schema.isMaxLength(4_000)) })).check(Schema.isMaxLength(500)));

export interface KnowledgeSyncEnv {
  readonly ASSETS?: { fetch(request: Request): Promise<Response> };
  readonly RELEASE_ID?: string | undefined;
}

export const syncKnowledge = (
  env: KnowledgeSyncEnv,
): Effect.Effect<void, D1Failed, BotHistoryStore> => {
  if (!env.ASSETS) return Effect.void;
  const assets = env.ASSETS;

  return Effect.gen(function* () {
    const sections = yield* Effect.tryPromise({
      try: async () => {
        const response = await assets.fetch(new Request("https://assets.local/kb.json"));

        if (!response.ok) return null;
        const guide = GUIDE_SECTIONS.map(section => ({ title: section.name, url: "/", text: section.lines.join("\n") }));

        return [...decodeKnowledge(await response.json()), ...guide];
      },
      catch: cause => new D1Failed({ operation: "bot-history.syncKnowledge", cause }),
    });

    if (sections === null) return;
    yield* Effect.flatMap(BotHistoryStore, store => store.syncKnowledgeSections(sections, env.RELEASE_ID));
  });
};

export const ensureKnowledgeSynced = (
  env: KnowledgeSyncEnv,
): Effect.Effect<void, D1Failed, BotHistoryStore> => {
  if (!env.ASSETS) return Effect.void;

  return Effect.gen(function* () {
    const state = yield* Effect.flatMap(BotHistoryStore, store => store.readKnowledgeSyncState());
    const releaseId = env.RELEASE_ID !== undefined && env.RELEASE_ID !== "" ? env.RELEASE_ID : undefined;

    if (state.hasRows && (releaseId === undefined || state.releaseId === releaseId)) return;
    yield* syncKnowledge(env);
  });
};

export const syncRequestSearch = (now: string): Effect.Effect<void, D1Failed, BotHistoryStore> => {
  const since = new Date(Date.parse(now) - 2 * 86_400_000).toISOString();

  return Effect.flatMap(BotHistoryStore, store => store.syncRequestSearch(since));
};

export const pruneBotHistory = (now: string): Effect.Effect<void, D1Failed, BotHistoryStore> => {
  const day = 86_400_000;
  const before = (days: number) => new Date(Date.parse(now) - days * day).toISOString();

  return Effect.flatMap(BotHistoryStore, store => store.pruneHistory({
    memberMemory: before(180),
    botMessages: before(90),
    professionToolCalls: before(30),
    characterSpecCalls: before(30),
    wclQueryCalls: before(1),
    agentChannelReads: before(1),
    plannerToolTraces: before(30),
    plannerRounds: before(30),
    serverSnapshots: before(30),
    webSearchRequests: before(35),
    botEffects: before(90),
    botLoopRequests: before(90),
    addonDiagnostics: before(30),
    addonDiagnosticSamples: before(30),
    addonReports: before(7),
    now,
  }));
};
