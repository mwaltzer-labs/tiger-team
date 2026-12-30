import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type { DiscordFetch } from "@tiger/core/discord";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { projectCatalog, type ToolGroup } from "./agent-catalog.ts";
import type { ChannelAudience, PrivacyClass, ToolWho } from "./agent-tool-registry.ts";
import { readTurns, type AgentRequest } from "./agent-turns.ts";
import type { RequestEnv } from "./bot-requests.ts";
import { BOT_CARTRIDGES } from "./cartridges.ts";
import type { BotOperation } from "./operation-layer.ts";
import type { OutsideIntake } from "./outside-content.ts";
import type { PrivacyLedger } from "./privacy-ledger.ts";
import type { D1Failed } from "./stores/d1.ts";
import { tryD1 } from "./stores/d1.ts";
import type { CharacterSpecRunLease } from "./stores/member-command-store.ts";

export interface DispatchToolboxParts {
  readonly holds: ReadonlySet<ToolWho>;
  readonly dm: boolean;
  readonly audience?: ChannelAudience | undefined;
  readonly intake: OutsideIntake;
  readonly ledger: PrivacyLedger;
  readonly question: string;
  readonly runLease?: CharacterSpecRunLease | undefined;
  readonly onPrivacy?: ((privacy: PrivacyClass | "channel") => void) | undefined;
}

interface DispatchRequest {
  readonly env: RequestEnv;
  readonly transport: DiscordFetch<BotOperation>;
  readonly row: AgentRequest;
  readonly parts: DispatchToolboxParts;
  readonly id: string;
  readonly requester: string;
  readonly channel: string;
  readonly now: string;
}

type LegacyGroupName =
  | "planner"
  | "professions"
  | "specs"
  | "events"
  | "away"
  | "reminders"
  | "characters"
  | "raid-prep"
  | "confirmed-strategies"
  | "channel-context"
  | "history"
  | "guild-facts"
  | "forever-news"
  | "game-lookup"
  | "web-search"
  | "look"
  | "polls"
  | "channel-posts"
  | "officer-dms"
  | "reactions"
  | "macros"
  | "skills"
  | "discovery"
  | "guild-professions"
  | "guild-feeds"
  | "guild-time-off"
  | "application-stats"
  | "discord-reads"
  | "discord-admin"
  | "raid-officer"
  | "officer-members"
  | "event-officer"
  | "surveys"
  | "boss-strategy";

const LEGACY_TOOL_GROUPS = {
  find_member: "planner",
  search_knowledge: "planner",
  raid_schedule: "planner",
  raid_roster: "planner",
  my_characters: "planner",
  my_signups: "planner",
  my_professions: "professions",
  update_my_professions: "professions",
  set_my_character_spec: "specs",
  guild_runs: "events",
  join_run: "events",
  reschedule_run: "events",
  edit_run: "events",
  cancel_run: "events",
  delete_run: "events",
  publish_run: "events",
  cancel_raid_series: "events",
  create_run: "events",
  my_time_off: "away",
  file_my_time_off: "away",
  remove_my_time_off: "away",
  remind_me: "reminders",
  my_reminders: "reminders",
  cancel_reminder: "reminders",
  manage_my_characters: "characters",
  set_my_settings: "characters",
  raid_plan: "raid-prep",
  mark_boss_ready: "raid-prep",
  post_raid_roster: "raid-prep",
  confirmed_strategy: "confirmed-strategies",
  read_channel_context: "channel-context",
  conversation: "history",
  earlier_answers: "history",
  guild_facts: "guild-facts",
  forever_news: "forever-news",
  game_lookup: "game-lookup",
  web_search: "web-search",
  earlier_images: "look",
  read_source: "look",
  look_at_image: "look",
  create_poll: "polls",
  post_to_channel: "channel-posts",
  send_dm_to_members: "officer-dms",
  react: "reactions",
  post_gif: "reactions",
  check_macro: "macros",
  read_skill: "skills",
  discover_capabilities: "discovery",
  guild_professions: "guild-professions",
  guild_bounties: "guild-feeds",
  guild_bank_stock: "guild-feeds",
  raid_lockouts: "guild-feeds",
  guild_time_off: "guild-time-off",
  application_stats: "application-stats",
  list_channels: "discord-reads",
  list_roles: "discord-reads",
  channel_permissions: "discord-reads",
  find_discord_member: "discord-reads",
  read_channel_messages: "discord-reads",
  recent_admin_changes: "discord-reads",
  channel_create: "discord-admin",
  channel_update: "discord-admin",
  pin_message: "discord-admin",
  channel_access: "discord-admin",
  channel_permissions_set: "discord-admin",
  role_create: "discord-admin",
  role_update: "discord-admin",
  member_roles: "discord-admin",
  member_nickname: "discord-admin",
  member_timeout: "discord-admin",
  guild_settings: "discord-admin",
  channel_delete: "discord-admin",
  role_delete: "discord-admin",
  member_kick: "discord-admin",
  member_ban: "discord-admin",
  undo: "discord-admin",
  record_attendance: "raid-officer",
  raid_attendance: "raid-officer",
  raid_check: "raid-officer",
  draft_raid: "raid-officer",
  assign_boss_duty: "raid-officer",
  set_class_seats: "raid-officer",
  set_raid_groups: "raid-officer",
  set_member_rank: "officer-members",
  set_member_crew: "officer-members",
  open_trial_review: "officer-members",
  mark_bench: "officer-members",
  post_events_launcher: "event-officer",
  post_funnel_report: "event-officer",
  profession_reminder: "event-officer",
  manage_surveys: "surveys",
  read_strategy_post: "boss-strategy",
  draft_boss_strategy: "boss-strategy",
  set_boss_strategy_setup: "boss-strategy",
} as const satisfies Record<string, LegacyGroupName>;

const LEGACY_GROUP_BY_TOOL: ReadonlyMap<string, LegacyGroupName> = new Map(Object.entries(LEGACY_TOOL_GROUPS));

const CARTRIDGE_BY_TOOL: ReadonlyMap<string, string> = new Map(
  BOT_CARTRIDGES.flatMap(cartridge => Object.keys(cartridge.access).map(toolName => [toolName, cartridge.id] as const)),
);

const LEGACY_GROUP_LOADERS: Readonly<Record<Exclude<LegacyGroupName, "discovery">, () => Promise<ToolGroup<DispatchRequest, BotOperation>>>> = {
  planner: async () => {
    const { plannerTools } = await import("./planner-tools.ts");

    return { name: "planner", audience: "member", tools: ({ env, transport, id, requester, channel, now, parts }) => plannerTools(env, { transport, requesterId: requester, channelId: channel, now, requestId: id, onPrivacy: parts.onPrivacy }) };
  },
  professions: async () => {
    const { professionTools } = await import("./agent-professions.ts");

    return { name: "professions", audience: "member", tools: ({ env, id, requester, now }) => professionTools(env, { requester, requestId: id, now }) };
  },
  specs: async () => {
    const { specTools } = await import("./agent-specs.ts");

    return { name: "specs", audience: "member", tools: ({ env, id, requester, now, parts }) => specTools(env, { requester, requestId: id, now, runLease: parts.runLease }) };
  },
  events: async () => {
    const { eventTools } = await import("./agent-events.ts");

    return { name: "events", audience: "member", tools: ({ env, transport, id, requester, channel, now, parts }) => eventTools(env, transport, { requester, now, requestId: id, channelId: channel, onPrivacy: parts.onPrivacy }) };
  },
  away: async () => {
    const { awayTools } = await import("./agent-away.ts");

    return { name: "away", audience: "member", tools: ({ env, requester, now }) => awayTools({ requester, now, eventObjects: env.EVENT_OBJECT }) };
  },
  reminders: async () => {
    const { reminderTools } = await import("./agent-reminders.ts");

    return { name: "reminders", audience: "member", tools: ({ id, requester, channel, now }) => reminderTools({ requester, requestId: id, channelId: channel, now }) };
  },
  characters: async () => {
    const { characterTools } = await import("./agent-parity-characters.ts");

    return { name: "characters", audience: "member", tools: ({ env, transport, id, requester, now, parts }) => characterTools(env, transport, { requester, requestId: id, now, runLease: parts.runLease }) };
  },
  "raid-prep": async () => {
    const { prepTools } = await import("./agent-parity-prep.ts");

    return { name: "raid-prep", audience: "member", tools: ({ env, transport, requester, channel, now, parts }) => prepTools(env, { transport, requester, channelId: channel, now, onPrivacy: parts.onPrivacy }) };
  },
  "confirmed-strategies": async () => {
    const { confirmedStrategyTools } = await import("./agent-strategy-read.ts");

    return { name: "confirmed-strategies", audience: "member", tools: ({ requester }) => confirmedStrategyTools(requester) };
  },
  "channel-context": async () => {
    const { channelContextTools } = await import("./channel-context.ts");

    return { name: "channel-context", audience: "member", tools: ({ env, transport, id, requester }) => channelContextTools(env, transport, id, requester) };
  },
  history: async () => {
    const [
      { chatTool },
      { RequestTime },
      { conversation, earlierAnswers, EarlierAnswersRecords, OwnConversation },
      { isActiveMember },
      { canRead },
      { searchTerms },
      { macrosIn },
      { containsText },
      { AgentRequestStore },
    ] = await Promise.all([
      import("./capabilities/chat-tool.ts"),
      import("./capabilities/contract.ts"),
      import("./capabilities/history.ts"),
      import("./domain/members.ts"),
      import("./channel-context.ts"),
      import("./planner-tools.ts"),
      import("./wow-macro.ts"),
      import("./domain/guild-record-filters.ts"),
      import("./stores/agent-request-store.ts"),
    ]);

    const earlierMacros = (row: AgentRequest) => {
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
    };

    return {
      name: "history",
      audience: "member",
      tools: ({ env, transport, row, id, requester, channel, now }) => [
        chatTool(conversation, Context.make(OwnConversation, {
          id,
          turns: (before, limit) => readTurns(row, before, limit),
          macros: () => earlierMacros(row),
          find: words => Effect.flatMap(AgentRequestStore, store => store.searchPastRequests(searchTerms(words), requester, channel, id)),
        })),
        chatTool(earlierAnswers, Context.make(EarlierAnswersRecords, {
          id,
          isActiveMember: () => isActiveMember(requester),
          canRead: () => canRead(env, transport, requester, channel),
          answers: read => Effect.flatMap(AgentRequestStore, store => store.readEarlierAnswers(channel, read.before, read.since, read.limit)),
          channelMessages: read => Effect.flatMap(AgentRequestStore, store => store.readChannelBotMessages(channel, read.since, containsText(read.query ?? undefined), read.limit)),
        }).pipe(Context.add(RequestTime, { now }))),
      ],
    };
  },
  "guild-facts": async () => {
    const { guildFactsTool } = await import("./agent-guild-facts.ts");

    return { name: "guild-facts", audience: "member", tools: ({ requester, now }) => [guildFactsTool({ requester, now })] };
  },
  "forever-news": async () => {
    const { foreverNewsTool } = await import("./agent-forever-news.ts");

    return { name: "forever-news", audience: "member", tools: ({ now }) => [foreverNewsTool(now)] };
  },
  "game-lookup": async () => {
    const { GameLookupCache, gameLookupTool } = await import("./game-lookup.ts");

    return {
      name: "game-lookup",
      audience: "member",
      tools: ({ transport }) => Effect.map(GameLookupCache, lookupCache => [gameLookupTool(transport, lookupCache)]),
    };
  },
  "web-search": async () => {
    const [{ createWebSearch }, { publicSearchTool, PublicWebSearch }, { AgentRunQuotaStore }] = await Promise.all([
      import("./web-research.ts"),
      import("./capabilities/public-search.ts"),
      import("./stores/agent-run-quota-store.ts"),
    ]);

    return {
      name: "web-search",
      audience: "member",
      tools: ({ env, parts, id, requester, now }) => {
        const search = createWebSearch(env);

        if (search === null) return [];

        return [publicSearchTool(callId => Context.make(PublicWebSearch, {
          fallback: parts.question,
          leaks: query => parts.ledger.searchLeaks(query),
          slot: slotId => Effect.flatMap(AgentRunQuotaStore, store => store.searchSlot(id, slotId)),
          search: ({ query, scope, slot, timeoutMs }) => search({ requestId: `${id}.${slot}`, requesterId: requester, question: query, now, timeoutMs }, scope),
          callId,
        }))];
      },
    };
  },
  look: async () => {
    const { lookTools } = await import("./look-tools.ts");

    return { name: "look", audience: "member", tools: ({ env, transport, parts, id, requester }) => lookTools(env, transport, parts.intake, { requestId: id, actorId: requester }) };
  },
  polls: async () => {
    const { pollTools } = await import("./agent-poll.ts");

    return { name: "polls", audience: "member", tools: ({ env, transport, id, requester, channel, parts }) => pollTools(env, transport, { requestId: id, requester, channelId: channel, dm: parts.dm, audience: parts.audience, ledger: parts.ledger }) };
  },
  "channel-posts": async () => {
    const { channelPostTools } = await import("./channel-posts.ts");

    return { name: "channel-posts", audience: "officer", tools: ({ env, transport, parts, id, requester, channel, now }) => channelPostTools(env, transport, { requester, requestId: id, channelId: channel, now, ledger: parts.ledger, dm: parts.dm, audience: parts.audience }) };
  },
  "officer-dms": async () => {
    const { officerDmTools } = await import("./officer-dms.ts");

    return { name: "officer-dms", audience: "officer", tools: ({ env, transport, parts, id, requester, channel, now }) => officerDmTools(env, transport, { requester, requestId: id, channelId: channel, now, audience: parts.audience }) };
  },
  reactions: async () => {
    const { reactTools } = await import("./react-tools.ts");

    return { name: "reactions", audience: "member", tools: ({ env, transport, id, channel, requester, now, parts }) => reactTools(env, { requestId: id, channelId: channel, memberId: requester, messageId: id, now, transport, ledger: parts.ledger }) };
  },
  macros: async () => {
    const [{ GameLookupCache }, { createForeverLookupCache, foreverLookup, macroTool }] = await Promise.all([
      import("./game-lookup.ts"),
      import("./wow-macro.ts"),
    ]);

    return {
      name: "macros",
      audience: "member",
      tools: ({ transport }) => Effect.map(GameLookupCache, lookupCache => [macroTool(foreverLookup(transport, createForeverLookupCache(lookupCache)))]),
    };
  },
  skills: async () => {
    const { readSkillTool } = await import("./agent-skills.ts");

    return { name: "skills", audience: "member", tools: ({ parts }) => [readSkillTool(parts.holds.has("officer"))] };
  },
  "guild-professions": async () => {
    const { guildProfessionTool } = await import("./agent-professions.ts");

    return { name: "guild-professions", audience: "member", tools: ({ requester }) => [guildProfessionTool(requester)] };
  },
  "guild-feeds": async () => {
    const { guildFeedTools } = await import("./agent-guild-feeds.ts");

    return { name: "guild-feeds", audience: "member", tools: ({ requester, now }) => guildFeedTools(requester, now) };
  },
  "guild-time-off": async () => {
    const { guildTimeOffTool } = await import("./agent-time-off.ts");

    return { name: "guild-time-off", audience: "officer", tools: ({ requester, now }) => [guildTimeOffTool(requester, now)] };
  },
  "application-stats": async () => {
    const { applicationStatsTool } = await import("./agent-application-stats.ts");

    return { name: "application-stats", audience: "officer", tools: ({ requester, now }) => [applicationStatsTool(requester, now)] };
  },
  "discord-reads": async () => {
    const { discordReadTools } = await import("./agent-discord.ts");

    return { name: "discord-reads", audience: "officer", tools: ({ env, transport, requester, channel, parts }) => discordReadTools(env, transport, requester, { dm: parts.dm, audience: parts.audience, channelId: channel, onPrivacy: parts.onPrivacy }) };
  },
  "discord-admin": async () => {
    const { adminTools } = await import("./agent-admin.ts");

    return { name: "discord-admin", audience: "officer", tools: ({ env, transport, id, requester, channel, now }) => adminTools({ env, transport, requestId: id, requester, channelId: channel, now }) };
  },
  "raid-officer": async () => {
    const { raidOfficerTools } = await import("./agent-parity-raids.ts");

    return { name: "raid-officer", audience: "officer", tools: ({ env, transport, id, requester, channel, now, parts }) => raidOfficerTools(env, transport, { requester, requestId: id, channelId: channel, audience: parts.audience, now }) };
  },
  "officer-members": async () => {
    const { officerMembersTools } = await import("./agent-parity-officer.ts");

    return { name: "officer-members", audience: "officer", tools: ({ env, transport, id, requester, channel, now }) => officerMembersTools(env, transport, { requester, requestId: id, channelId: channel, now }) };
  },
  "event-officer": async () => {
    const { eventOfficerTools } = await import("./agent-parity-events.ts");

    return { name: "event-officer", audience: "officer", tools: ({ env, transport, parts, id, requester, now }) => eventOfficerTools(env, transport, { requester, requestId: id, now, ledger: parts.ledger }) };
  },
  surveys: async () => {
    const { surveyTools } = await import("./agent-surveys.ts");

    return { name: "surveys", audience: "officer", tools: ({ env, transport, id, requester, channel, now }) => surveyTools(env, transport, { requester, requestId: id, channelId: channel, now }) };
  },
  "boss-strategy": async () => {
    const { bossStrategyTools } = await import("./agent-boss-strategy.ts");

    return { name: "boss-strategy", audience: "officer", tools: ({ env, transport, id, requester, channel, now, parts }) => bossStrategyTools(env, transport, { requester, requestId: id, channelId: channel, now, dm: parts.dm, audience: parts.audience, onPrivacy: parts.onPrivacy }) };
  },
};

export function resolveAgentToolOwner(name: string): string | undefined {
  return LEGACY_GROUP_BY_TOOL.get(name) ?? CARTRIDGE_BY_TOOL.get(name);
}

export function resolveAgentTool(
  name: string,
  env: RequestEnv,
  transport: DiscordFetch<BotOperation>,
  row: AgentRequest,
  parts: DispatchToolboxParts,
): Effect.Effect<ReadOnlyTextTool<Error, BotOperation> | undefined, D1Failed, BotOperation> {
  return Effect.gen(function* () {
    const legacyGroup = LEGACY_GROUP_BY_TOOL.get(name);

    if (legacyGroup === "discovery") {
      const { toolbox } = yield* tryD1("agent-tool-dispatch.importToolbox", () => import("./agent-tools.ts"));
      const tools = yield* toolbox(env, transport, row, parts);

      return tools.find(item => item.definition.function.name === name);
    }

    const request: DispatchRequest = {
      env,
      transport,
      row,
      parts,
      id: row.message_id,
      requester: row.requester_id,
      channel: row.channel_id,
      now: row.created_at,
    };

    if (legacyGroup !== undefined) {
      const group = yield* tryD1(`agent-tool-dispatch.import:${legacyGroup}`, LEGACY_GROUP_LOADERS[legacyGroup]);
      const tools = yield* projectCatalog([group], request, parts);

      return tools.find(item => item.definition.function.name === name);
    }

    const cartridgeId = CARTRIDGE_BY_TOOL.get(name);

    if (cartridgeId === undefined) return undefined;
    const { BOT_CARTRIDGE_RUNTIMES } = yield* tryD1("agent-tool-dispatch.importCartridges", () => import("./cartridges-runtime.ts"));
    const runtime = BOT_CARTRIDGE_RUNTIMES.find(entry => entry.id === cartridgeId);

    if (runtime === undefined) return undefined;

    const group: ToolGroup<DispatchRequest, BotOperation> = {
      name: runtime.id,
      audience: runtime.audience,
      tools: (dispatchRequest, listed) => runtime.buildTools(dispatchRequest, listed),
    };

    const tools = yield* projectCatalog([group], request, parts);

    return tools.find(item => item.definition.function.name === name);
  });
}
