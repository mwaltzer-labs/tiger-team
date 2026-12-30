import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type { DiscordFetch } from "@tiger/core/discord";
import { isActiveMember } from "./domain/members.ts";
import { AgentRequestStore } from "./stores/agent-request-store.ts";
import { AgentRunQuotaStore } from "./stores/agent-run-quota-store.ts";
import type { D1Failed } from "./stores/d1.ts";
import type { CharacterSpecRunLease } from "./stores/member-command-store.ts";
import type { BotOperation } from "./operation-layer.ts";
import type { BotRequestEnv, RequestEnv } from "./bot-requests.ts";
import { canRead, channelContextTools } from "./channel-context.ts";
import { plannerTools, searchTerms } from "./planner-tools.ts";
import type { OutsideIntake } from "./outside-content.ts";
import { lookTools } from "./look-tools.ts";
import { GameLookupCache, gameLookupTool, type GameLookupCacheState } from "./game-lookup.ts";
import { createWebSearch } from "./web-research.ts";
import { chatTool } from "./capabilities/chat-tool.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { RequestTime } from "./capabilities/contract.ts";
import {
  EarlierAnswersRecords,
  conversation, OwnConversation, earlierAnswers,
} from "./capabilities/history.ts";
import { readTurns, type AgentRequest } from "./agent-turns.ts";
import { publicSearchTool, PublicWebSearch } from "./capabilities/public-search.ts";
import { reactTools } from "./react-tools.ts";
import { createForeverLookupCache, foreverLookup, macroTool, macrosIn, type ForeverLookupCacheState } from "./wow-macro.ts";
import { adminTools } from "./agent-admin.ts";
import { containsText } from "./domain/guild-record-filters.ts";
import { guildFactsTool } from "./agent-guild-facts.ts";
import { guildFeedTools } from "./agent-guild-feeds.ts";
import { discordReadTools } from "./agent-discord.ts";
import { guildProfessionTool, professionTools } from "./agent-professions.ts";
import { specTools } from "./agent-specs.ts";
import { guildTimeOffTool } from "./agent-time-off.ts";
import { applicationStatsTool } from "./agent-application-stats.ts";
import { foreverNewsTool } from "./agent-forever-news.ts";
import { eventTools } from "./agent-events.ts";
import { pollTools } from "./agent-poll.ts";
import { awayTools } from "./agent-away.ts";
import { reminderTools } from "./agent-reminders.ts";
import { characterTools } from "./agent-parity-characters.ts";
import { prepTools } from "./agent-parity-prep.ts";
import { raidOfficerTools } from "./agent-parity-raids.ts";
import { officerMembersTools } from "./agent-parity-officer.ts";
import { eventOfficerTools } from "./agent-parity-events.ts";
import { bossStrategyTools } from "./agent-boss-strategy.ts";
import { confirmedStrategyTools } from "./agent-strategy-read.ts";
import { surveyTools } from "./agent-surveys.ts";
import { channelPostTools } from "./channel-posts.ts";
import { officerDmTools } from "./officer-dms.ts";
import type { ChannelAudience, PrivacyClass, ToolWho } from "./agent-tool-registry.ts";
import { PrivacyLedger } from "./privacy-ledger.ts";
import { projectCatalog, type ToolGroup } from "./agent-catalog.ts";
import { readSkillTool } from "./agent-skills.ts";
import { capabilityDiscoveryTool } from "./agent-discovery.ts";
import { BOT_CARTRIDGE_RUNTIMES } from "./cartridges-runtime.ts";
import { mergeOrderedItems } from "./cartridges/types.ts";

function earlierMacros(row: AgentRequest): Effect.Effect<{ readonly where: string; readonly at: string; readonly text: string }[], D1Failed, AgentRequestStore> {
  const since = new Date(Date.parse(row.created_at) - 14 * 86_400_000).toISOString();

  return Effect.gen(function* () {
    const store = yield* AgentRequestStore;
    const mine = yield* store.listReceivedMacros(row.requester_id, row.channel_id, since, row.message_id);
    const answers = yield* store.listAnswerMacros(row.requester_id, row.channel_id, since, row.message_id);

    return [
      ...mine.flatMap(item => macrosIn(item.content).map(text => ({ where: "your own message", at: item.at, text }))),
      ...answers.flatMap(item => macrosIn(item.content).map(text => ({ where: "my earlier answer to you", at: item.at, text }))),
    ].sort((a, b) => b.at.localeCompare(a.at));
  });
}

function publicSearch(
  env: BotRequestEnv,
  ledger: PrivacyLedger,
  input: { readonly id: string; readonly requester: string; readonly now: string; readonly fallback: string },
): ReadOnlyTextTool<Error | D1Failed, BotOperation>[] {
  const search = createWebSearch(env);

  if (search === null) return [];

  return [publicSearchTool(callId => Context.make(PublicWebSearch, {
    fallback: input.fallback,
    leaks: query => ledger.searchLeaks(query),
    slot: id => Effect.flatMap(AgentRunQuotaStore, store => store.searchSlot(input.id, id)),
    search: ({ query, scope, slot, timeoutMs }) => search({ requestId: `${input.id}.${slot}`, requesterId: input.requester, question: query, now: input.now, timeoutMs }, scope),
    callId,
  }))];
}

interface ToolboxParts {
  readonly holds: ReadonlySet<ToolWho>;
  readonly dm: boolean;
  readonly audience?: ChannelAudience | undefined;
  readonly intake: OutsideIntake;
  readonly ledger: PrivacyLedger;
  readonly question: string;
  readonly runLease?: CharacterSpecRunLease | undefined;
  readonly onPrivacy?: ((privacy: PrivacyClass | "channel") => void) | undefined;
}

interface ToolRequest {
  readonly env: RequestEnv;
  readonly transport: DiscordFetch<BotOperation>;
  readonly row: AgentRequest;
  readonly parts: ToolboxParts;
  readonly id: string;
  readonly requester: string;
  readonly channel: string;
  readonly now: string;
  readonly lookupCache: GameLookupCacheState;
  readonly macroCache: ForeverLookupCacheState;
}

function conversationTool({ row, id, requester, channel }: ToolRequest): ReadOnlyTextTool<Error | D1Failed, BotOperation> {
  return chatTool(conversation, Context.make(OwnConversation, {
    id,
    turns: (before, limit) => readTurns(row, before, limit),
    macros: () => earlierMacros(row),
    find: words => Effect.flatMap(AgentRequestStore, store => store.searchPastRequests(searchTerms(words), requester, channel, id)),
  }));
}

function earlierAnswersTool({ env, transport, id, requester, channel, now }: ToolRequest): ReadOnlyTextTool<Error | D1Failed, BotOperation> {
  return chatTool(earlierAnswers, Context.make(EarlierAnswersRecords, {
    id,
    isActiveMember: () => isActiveMember(requester),
    canRead: () => canRead(env, transport, requester, channel),
    answers: read => Effect.flatMap(AgentRequestStore, store => store.readEarlierAnswers(channel, read.before, read.since, read.limit)),
    channelMessages: read => Effect.flatMap(AgentRequestStore, store => store.readChannelBotMessages(channel, read.since, containsText(read.query ?? undefined), read.limit)),
  }).pipe(Context.add(RequestTime, { now })));
}

const effectTarget = ({ id, channel, requester }: ToolRequest) => ({ requestId: id, channelId: channel, memberId: requester, messageId: id });

const LEGACY_AGENT_TOOL_GROUPS: readonly ToolGroup<ToolRequest, BotOperation>[] = [
  { name: "planner", audience: "member", tools: ({ env, transport, id, requester, channel, now, parts }) => plannerTools(env, { transport, requesterId: requester, channelId: channel, now, requestId: id, onPrivacy: parts.onPrivacy }) },
  { name: "professions", audience: "member", tools: ({ env, id, requester, now }) => professionTools(env, { requester, requestId: id, now }) },
  { name: "specs", audience: "member", tools: ({ env, id, requester, now, parts }) => specTools(env, { requester, requestId: id, now, runLease: parts.runLease }) },
  { name: "events", audience: "member", tools: ({ env, transport, id, requester, channel, now, parts }) => eventTools(env, transport, { requester, now, requestId: id, channelId: channel, onPrivacy: parts.onPrivacy }) },
  { name: "away", audience: "member", tools: ({ env, requester, now }) => awayTools({ requester, now, eventObjects: env.EVENT_OBJECT }) },
  { name: "reminders", audience: "member", tools: ({ id, requester, channel, now }) => reminderTools({ requester, requestId: id, channelId: channel, now }) },
  { name: "characters", audience: "member", tools: ({ env, transport, id, requester, now, parts }) => characterTools(env, transport, { requester, requestId: id, now, runLease: parts.runLease }) },
  { name: "raid-prep", audience: "member", tools: ({ env, transport, requester, channel, now, parts }) => prepTools(env, { transport, requester, channelId: channel, now, onPrivacy: parts.onPrivacy }) },
  { name: "confirmed-strategies", audience: "member", tools: ({ requester }) => confirmedStrategyTools(requester) },
  { name: "channel-context", audience: "member", tools: ({ env, transport, id, requester }) => channelContextTools(env, transport, id, requester) },
  { name: "history", audience: "member", tools: request => [conversationTool(request), earlierAnswersTool(request)] },
  { name: "guild-facts", audience: "member", tools: ({ requester, now }) => [guildFactsTool({ requester, now })] },
  { name: "forever-news", audience: "member", tools: ({ now }) => [foreverNewsTool(now)] },
  { name: "game-lookup", audience: "member", tools: ({ transport, lookupCache }) => [gameLookupTool(transport, lookupCache)] },
  { name: "web-search", audience: "member", tools: ({ env, parts, id, requester, now }) => publicSearch(env, parts.ledger, { id, requester, now, fallback: parts.question }) },
  { name: "look", audience: "member", tools: ({ env, transport, parts, id, requester }) => lookTools(env, transport, parts.intake, { requestId: id, actorId: requester }) },
  { name: "polls", audience: "member", tools: ({ env, transport, id, requester, channel, parts }) => pollTools(env, transport, { requestId: id, requester, channelId: channel, dm: parts.dm, audience: parts.audience, ledger: parts.ledger }) },
  { name: "channel-posts", audience: "officer", tools: ({ env, transport, parts, id, requester, channel, now }) => channelPostTools(env, transport, { requester, requestId: id, channelId: channel, now, ledger: parts.ledger, dm: parts.dm, audience: parts.audience }) },
  { name: "officer-dms", audience: "officer", tools: ({ env, transport, parts, id, requester, channel, now }) => officerDmTools(env, transport, { requester, requestId: id, channelId: channel, now, audience: parts.audience }) },
  { name: "reactions", audience: "member", tools: request => reactTools(request.env, { ...effectTarget(request), now: request.now, transport: request.transport, ledger: request.parts.ledger }) },
  { name: "macros", audience: "member", tools: ({ transport, macroCache }) => [macroTool(foreverLookup(transport, macroCache))] },
  { name: "skills", audience: "member", tools: ({ parts }) => [readSkillTool(parts.holds.has("officer"))] },
  { name: "discovery", audience: "member", tools: ({ parts }, listed) => [capabilityDiscoveryTool(parts, listed)] },
  { name: "guild-professions", audience: "member", tools: ({ requester }) => [guildProfessionTool(requester)] },
  { name: "guild-feeds", audience: "member", tools: ({ requester, now }) => guildFeedTools(requester, now) },
  { name: "guild-time-off", audience: "officer", tools: ({ requester, now }) => [guildTimeOffTool(requester, now)] },
  { name: "application-stats", audience: "officer", tools: ({ requester, now }) => [applicationStatsTool(requester, now)] },
  { name: "discord-reads", audience: "officer", tools: ({ env, transport, requester, channel, parts }) => discordReadTools(env, transport, requester, { dm: parts.dm, audience: parts.audience, channelId: channel, onPrivacy: parts.onPrivacy }) },
  { name: "discord-admin", audience: "officer", tools: ({ env, transport, id, requester, channel, now }) => adminTools({ env, transport, requestId: id, requester, channelId: channel, now }) },
  { name: "raid-officer", audience: "officer", tools: ({ env, transport, id, requester, channel, now, parts }) => raidOfficerTools(env, transport, { requester, requestId: id, channelId: channel, audience: parts.audience, now }) },
  { name: "officer-members", audience: "officer", tools: ({ env, transport, id, requester, channel, now }) => officerMembersTools(env, transport, { requester, requestId: id, channelId: channel, now }) },
  { name: "event-officer", audience: "officer", tools: ({ env, transport, parts, id, requester, now }) => eventOfficerTools(env, transport, { requester, requestId: id, now, ledger: parts.ledger }) },
  { name: "surveys", audience: "officer", tools: ({ env, transport, id, requester, channel, now }) => surveyTools(env, transport, { requester, requestId: id, channelId: channel, now }) },
  { name: "boss-strategy", audience: "officer", tools: ({ env, transport, id, requester, channel, now, parts }) => bossStrategyTools(env, transport, { requester, requestId: id, channelId: channel, now, dm: parts.dm, audience: parts.audience, onPrivacy: parts.onPrivacy }) },
];

export const AGENT_TOOL_GROUPS: readonly ToolGroup<ToolRequest, BotOperation>[] = mergeOrderedItems(
  LEGACY_AGENT_TOOL_GROUPS,
  BOT_CARTRIDGE_RUNTIMES.map(runtime => {
    const placement = runtime.placement;

    const item = {
      name: runtime.id,
      audience: runtime.audience,
      tools: (request: ToolRequest, listed: () => readonly ReadOnlyTextTool<Error, BotOperation>[]) => runtime.buildTools(request, listed),
    };

    if (placement === undefined) return { items: [item] };

    return "beforeGroup" in placement
      ? { beforeKey: placement.beforeGroup, items: [item] }
      : { afterKey: placement.afterGroup, items: [item] };
  }),
  group => group.name,
);

export function toolbox(
  env: RequestEnv,
  transport: DiscordFetch<BotOperation>,
  row: AgentRequest,
  parts: ToolboxParts,
  groups: readonly ToolGroup<ToolRequest, BotOperation>[] = AGENT_TOOL_GROUPS,
): Effect.Effect<ReadOnlyTextTool<Error, BotOperation>[], never, BotOperation> {
  return Effect.gen(function* () {
    const { created_at: now, message_id: id, requester_id: requester, channel_id: channel } = row;
    const lookupCache = yield* GameLookupCache;
    const macroCache = createForeverLookupCache(lookupCache);
    const request: ToolRequest = { env, transport, row, parts, id, requester, channel, now, lookupCache, macroCache };

    return yield* projectCatalog(groups, request, parts);
  });
}
