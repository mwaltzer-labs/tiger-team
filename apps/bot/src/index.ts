import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type { D1Database } from "@tiger/core/d1-types";
import type { DiscordFetch } from "@tiger/core/discord";
import { publicFeeds, type PublicLoot, type PublicPrized, type PublicProgress } from "@tiger/core/public-feeds";
import {
  PUBLIC_FEED_CACHE_CONTROL,
  RELEASE_HEADER,
  encodeUtf8,
  matchesIfNoneMatch,
  notModifiedResponse,
  publicCacheKey,
  publicReleaseId,
  weakEtag,
  withReleaseId,
} from "./public-cache.ts";
import type { PublicCache } from "./request-context.ts";
import { enterStores, tryD1, type D1Failed, type EntryRun, type WaitUntilContext } from "./stores/d1.ts";
import type { PublicRosterSent } from "./stores/public-store.ts";
import type { BotOperation } from "./operation-layer.ts";
import type { DefectTelemetry, StreakStore } from "./background-failures.ts";
import type { LastRuns } from "./stores/tick-schedule-store.ts";
import type { JobRecord } from "./stores/jobs-store.ts";
import type { TelemetryEnv, TelemetryService } from "@tiger/core/telemetry";
import type { SetRankOutcome } from "./stores/membership-store.ts";
import type { EventAppEnv } from "./events.ts";
import type { ApplicationEnv } from "./application.ts";
import type { CommandComponentInput, CommandContext, CommandInput } from "./command-context.ts";
import type { CommandHandlerName } from "./command-routes.ts";
import type { AddonEnv } from "./addon-api.ts";
import type { BlizzardAhEnv } from "./blizzard-ah-client.ts";
import type { SentryHookEnv } from "./sentry-webhook.ts";
import { deferLootBoardRefresh } from "./loot-board-refresh.ts";
import type { LootBoardEnv } from "./loot-board.ts";
import type { ChangelogEnv } from "./changelog.ts";
import type { ProfessionsGuideEnv } from "./professions-guide.ts";
import type { RaidToolsGuideEnv } from "./raid-tools-guide.ts";
import type { PreparationEnv } from "./preparation-commands.ts";
import type { PrepDraftParams } from "./prep-draft-workflow.ts";
import type { ApplicationJobEnv } from "./application-jobs.ts";
import type { RaidJobEnv } from "./raid-jobs.ts";
import type { PatchbotEnv } from "./patchbot-jobs.ts";
import type { BotRequestEnv } from "./bot-requests.ts";
import type { StandbyNamespace } from "./discord-standby.ts";
import type { JobFailure } from "./job-retry.ts";
import type { AiRelayBinding } from "./ai-relay.ts";

export interface Env extends ApplicationEnv, ApplicationJobEnv, RaidJobEnv, SentryHookEnv, PatchbotEnv, ChangelogEnv, ProfessionsGuideEnv, RaidToolsGuideEnv, BotRequestEnv, EventAppEnv, BlizzardAhEnv, LootBoardEnv, TelemetryEnv {
  readonly DB: D1Database;
  readonly JOBS: RaidJobEnv["JOBS"];
  readonly AI: RaidJobEnv["AI"] & BotRequestEnv["AI"];
  readonly AI_RELAY?: AiRelayBinding;
  readonly ASSETS: { fetch(request: Request): Promise<Response> };
  readonly DISCORD_PUBLIC_KEY: string;
  readonly PUBLIC_SITE_ORIGIN: string;
  readonly DISCORD_LFG_CHANNEL_ID: string;
  readonly RELEASE_ID: string;
  readonly SENTRY_ENVIRONMENT: string;
  readonly SENTRY_RELEASE: string;
  readonly AGENT_USAGE_REPORT?: string;
  readonly AGENT_EVAL_SECRET?: string;
  readonly DISCORD_STANDBY: string;
  readonly FOUNDING_ROSTER_OPEN: string;
  readonly WEB_SEARCH_GATEWAY_NAME: string;
  readonly WEB_SEARCH_ENABLED: string;
  readonly AI_APPLICATION_MODEL: string;
  readonly WCL_GUILD_ID: string;
  readonly BLIZZARD_FOREVER_AH_ID: string;
  readonly DISCORD_ACTIVITY_MODE: string;
  readonly DISCORD_APPLICATION_ARCHIVE_CHANNEL_ID: string;
  readonly DISCORD_RAID_SIGNUPS_CHANNEL_ID: string;
  readonly DISCORD_OPTIONAL_RAIDS_CHANNEL_ID: string;
  readonly DISCORD_REVIEW_CHANNEL_ID: string;
  readonly DISCORD_INVITE_URL: string;
  readonly DISCORD_PATCHBOT_CHANNEL_ID: string;
  readonly DISCORD_ADDON_REPORT_CHANNEL_ID: string;
  readonly DISCORD_LOOT_STANDINGS_CHANNEL_ID: string;
  readonly DISCORD_CHANGELOG_CHANNEL_ID: string;
  readonly DISCORD_PROFILE_CONTACT_ID?: string;
  readonly ALERT_DM_USER_ID?: string;
  readonly DISCORD_DUTY_ROLE_IDS: string;
  readonly DISCORD_GATEWAY: StandbyNamespace;
  readonly DISCORD_CHIEF_OF_STAFF_CHANNEL_ID: string;
  readonly DISCORD_OFFICERS_CHANNEL_ID: string;
  readonly DISCORD_SURVEY_BOT_ROLE_ID: string;
  readonly DISCORD_SURVEY_RESULTS_FORUM_ID: string;
  readonly DISCORD_LIVE_PULLS_FORUM_ID: string;
  readonly DISCORD_BOT_LOG_CHANNEL_ID: string;
  readonly DISCORD_PREP_CHANNEL_ID: string;
  readonly DISCORD_RAID_LEADERSHIP_CHANNEL_ID: string;
  readonly AI_PREP_MODEL: string;
  readonly AI_AWAY_MODEL: string;
  readonly PREP_DRAFT: { createBatch(options: { readonly id: string; readonly params: PrepDraftParams }[]): Promise<readonly { readonly id: string }[]> };
  readonly DISCORD_RAIDER_ROLE_ID: string;
  readonly DISCORD_CLASS_ROLE_IDS: string;
  readonly DISCORD_RAID_ROLE_IDS: string;
  readonly DISCORD_RANK_ROLE_IDS: string;
  readonly DISCORD_GM_ROLE_ID: string;
  readonly DISCORD_CREW_ROLE_IDS: string;
  readonly SEAT_CLASSES_JSON: string;
  readonly SEAT_PREFERENCES_JSON: string;
  readonly E2E_KEY?: string;
  readonly JOBS_DLQ_NAME: string;
  readonly FILES: PreparationEnv["FILES"];
  readonly CRAFT_FILES: NonNullable<AddonEnv["CRAFT_FILES"]>;
  readonly TICK_STATE: StreakStore;
  readonly FUNNEL: NonNullable<ApplicationEnv["FUNNEL"]>;
  readonly EVENT_OBJECT: NonNullable<EventAppEnv["EVENT_OBJECT"]>;
}

declare const caches: { default: PublicCache };

const JOB_RETRY_DELAY_SECONDS = 15 * 60;

const pingInteractionSchema = Schema.Struct({ type: Schema.Literal(1) });

const decodePingOption = Schema.decodeUnknownOption(pingInteractionSchema);

const decodeOptionalBoolean = Schema.decodeUnknownSync(Schema.UndefinedOr(Schema.Boolean));

const decodeQueuePayload = Schema.decodeUnknownOption(Schema.Struct({ id: Schema.String.check(Schema.isMinLength(1)) }));

const decodeJobError = Schema.decodeUnknownOption(Schema.Struct({ status: Schema.optional(Schema.Finite), code: Schema.optional(Schema.NullOr(Schema.Finite)) }));

const RETIRED_JOB_KINDS: ReadonlySet<string> = new Set(["shadow_run", "shadow_preview", "bot_request_plan", "raid_review_start"]);

const LOOT_WRITE_COMMANDS = new Set(["loot record", "raid attendance", "raid cancel", "records bench", "qm prized", "qm season", "character main", "character set", "character remove", "legendary member", "legendary officer"]);

const LOOT_WRITE_TOOLS = new Set(["record_loot_award", "record_attendance", "cancel_run", "mark_bench", "review_loot_items", "start_loot_season", "set_member_rank", "manage_my_characters", "my_legendary", "manage_legendary_chain"]);

interface QueueMessage {
  readonly body: unknown;
  ack(): void;
  retry(options: { readonly delaySeconds: number }): void;
}

interface QueueBatch {
  readonly queue?: string;
  readonly messages: readonly QueueMessage[];
}

function isActivityPath(path: string): boolean {
  return path === "/activity" || path === "/activity.html" || path.startsWith("/activity/");
}

function isEventPath(path: string): boolean {
  return path.includes("%") || path === "/events" || path === "/events.html" || path.startsWith("/events/")
    || path === "/report" || path === "/report/" || path === "/report.html";
}

function isAddonWebPath(path: string): boolean {
  return path === "/api/addon/latest" || path === "/api/addon/raider-latest" || path.startsWith("/downloads/")
    || path === "/officers/addon" || path === "/officers/handbook" || path.startsWith("/officers/addon/link/")
    || path === "/addon" || path.startsWith("/addon/install/");
}

type BotStores = EntryRun<BotOperation>;

const isSettledSuccess = <A, E, R>(program: Effect.Effect<A, E, R>): program is Exit.Success<A, E> =>
  Exit.isExit(program) && Exit.isSuccess(program);

async function attachStream(
  response: Response | null,
  streaming: boolean,
  handoff: () => (() => Promise<void>) | undefined,
): Promise<Response | null> {
  if (response === null || !streaming || response.body === null) return response;
  const { attachStream: attach } = await import("./events.ts");

  return attach(response, response.body, handoff);
}

async function withBotStores<A>(
  env: Env,
  context: WaitUntilContext | undefined,
  body: (stores: BotStores, scopedContext: WaitUntilContext, handoff: () => (() => Promise<void>) | undefined) => Promise<A>,
  telemetry?: DefectTelemetry,
): Promise<A> {
  const { botOperationLayer } = await import("./operation-layer.ts");

  return enterStores(() => botOperationLayer(env, telemetry), context, body);
}

function interactionMatchesApp(envelope: { readonly application_id: string; readonly guild_id?: string | undefined }, env: Env): boolean {
  return envelope.application_id === env.DISCORD_APPLICATION_ID
    && (envelope.guild_id === undefined || envelope.guild_id === env.DISCORD_GUILD_ID);
}

async function scopeDiscordFetch(transport: typeof fetch): Promise<DiscordFetch> {
  const { createDiscordGlobalLimit, withDiscordGlobalLimit } = await import("@tiger/core/discord");

  return withDiscordGlobalLimit(transport, createDiscordGlobalLimit());
}

async function interactions(request: Request, env: Env, context: WaitUntilContext, discordFetch: DiscordFetch, now: string, telemetry?: DefectTelemetry): Promise<Response> {
  const rawBody = await request.text();
  const { verifyDiscordSignature } = await import("@tiger/core/discord");
  const verified = await verifyDiscordSignature({ rawBody, headers: request.headers, publicKey: env.DISCORD_PUBLIC_KEY });

  if (!verified) {
    return new Response("Invalid signature", { status: 401 });
  }

  let rawJson: unknown;

  try {
    rawJson = JSON.parse(rawBody);
  } catch {
    return new Response("Invalid JSON", { status: 400 });
  }

  if (!Predicate.isObject(rawJson) || Array.isArray(rawJson)) {
    return new Response("Invalid interaction", { status: 400 });
  }

  const kind = rawJson["type"];

  if (kind === 1) {
    return Option.isSome(decodePingOption(rawJson))
      ? Response.json({ type: 1 })
      : new Response("Invalid interaction", { status: 400 });
  }

  if (kind === 4) {
    const { decodeAutocompleteOption, handleAutocomplete } = await import("./autocomplete.ts");
    const decoded = decodeAutocompleteOption(rawJson);

    if (Option.isNone(decoded)) return new Response("Invalid interaction", { status: 400 });

    if (!interactionMatchesApp(decoded.value, env)) return new Response("Wrong application or server", { status: 403 });

    return withBotStores(env, context, async stores => stores(handleAutocomplete(decoded.value, now)), telemetry);
  }

  if (kind === 3 || kind === 5) {
    const rawData = rawJson["data"];
    const customId = Predicate.isObject(rawData) && !Array.isArray(rawData) && Predicate.isString(rawData["custom_id"]) ? rawData["custom_id"] : "";

    if (customId.startsWith("tiger-team:command:")) {
      const [{ decodeCommandComponentOption, normalizeCommandComponent }, { commandReply, deferCommandReply }] = await Promise.all([
        import("./command-dispatch.ts"),
        import("./command-context.ts"),
      ]);

      const decoded = decodeCommandComponentOption(rawJson);

      if (Option.isNone(decoded)) return new Response("Invalid command control", { status: 400 });

      if (!interactionMatchesApp(decoded.value, env)) return new Response("Wrong application or server", { status: 403 });

      return withBotStores(env, context, async (stores, scopedContext) => {
        const input = normalizeCommandComponent(decoded.value);

        if (input === null) return new Response("Invalid command control", { status: 400 });

        const commandContext = { env, context: scopedContext, transport: discordFetch, now };
        const work = () => dispatchCommandComponent(input, commandContext, stores);

        const privatePage = input.customId.startsWith("tiger-team:command:plan:rows:") && Boolean((input.message?.flags ?? 0) & 64);

        return await componentDefers(input, env)
          ? deferCommandReply(input, commandContext, work, { update: privatePage || input.customId.startsWith("tiger-team:command:wcl:pull:") || input.customId.startsWith("tiger-team:command:gear:bis:") })
          : (await work()) ?? commandReply("That button doesn't work anymore.");
      }, telemetry);
    }

    const { decodeApplicationComponentOption, prepareApplicationComponent } = await import("./application-jobs.ts");
    const decoded = decodeApplicationComponentOption(rawJson);

    if (Option.isNone(decoded)) return new Response("Invalid interaction", { status: 400 });

    if (!interactionMatchesApp(decoded.value, env)) return new Response("Wrong application or server", { status: 403 });

    return withBotStores(env, context, async (stores, scopedContext) =>
      (await stores(await prepareApplicationComponent(decoded.value, env, scopedContext, discordFetch)))
      ?? new Response("Invalid interaction", { status: 400 }), telemetry);
  }

  if (kind !== 2) {
    return new Response("Invalid interaction", { status: 400 });
  }

  const [{ commandDispatcher, decodeCommandEnvelopeOption }, { commandReply, deferCommandReply }] = await Promise.all([
    import("./command-dispatch.ts"),
    import("./command-context.ts"),
  ]);

  const decoded = decodeCommandEnvelopeOption(rawJson);

  if (Option.isNone(decoded)) return new Response("Invalid interaction", { status: 400 });

  const command = decoded.value;

  if (!interactionMatchesApp(command, env)) return new Response("Wrong application or server", { status: 403 });

  const memberId = command.member?.user.id ?? command.user?.id;

  if (memberId === undefined) {
    return new Response("Missing user", { status: 400 });
  }

  if (command.data.type === 4) {
    const { eventAppLaunch } = await import("./events.ts");

    return eventAppLaunch(command.guild_id, env);
  }

  return withBotStores(env, context, async (stores, scopedContext) => {
    const runCommand = commandDispatcher(async (normalized, commandContext) => {
      const { env: cmdEnv, context: cmdContext, transport, now: cmdNow } = commandContext;

      if (["raid signup", "officer raid create"].includes(normalized.path.join(" "))) {
        const { eventAppLaunch } = await import("./events.ts");

        return eventAppLaunch(normalized.guildId, cmdEnv);
      }

      const { planCommandRoute, resolveDefaultRaid } = await import("./command-routes.ts");
      const planned = planCommandRoute(normalized);

      const work = async () => {
        const input = planned.defaultRaid === undefined
          ? planned.input
          : await stores(resolveDefaultRaid(planned.input, planned.defaultRaid, cmdNow));

        const reply = await commandHandlers.get(input.name)?.(input, commandContext, stores) ?? null;

        if (LOOT_WRITE_COMMANDS.has(input.path.join(" "))) await stores(deferLootBoardRefresh(cmdEnv, transport, cmdContext));

        return reply;
      };

      if (commandOpensModal(planned.input)) return (await work()) ?? commandReply("That command doesn't work.");

      return deferCommandReply(planned.input, commandContext, work);
    });

    return (await runCommand(command, { env, context: scopedContext, transport: discordFetch, now }))
      ?? commandReply("That doesn't match the command menu. Open the menu and try again.");
  }, telemetry);
}

function commandOpensModal(input: CommandInput): boolean {
  return (input.name === "away" && !input.values.has("when")) || (input.name === "review" && input.path[1] === "trial")
    || (input.name === "professions" && input.path[1] === undefined)
    || input.name === "events";
}

type CommandHandler = (input: CommandInput, context: CommandContext, stores: BotStores) => Promise<Response | null>;

const handlers = {
  rank: rankCommand,
  crew: async (input, { env, transport }, stores) => stores((await import("./crew.ts")).crewCommand(input, env, transport)),
  dungeon: async (input, context, stores) => stores(await (await import("./events.ts")).prepareDungeonCommand(input, context)),
  events: async (input, context, stores) => stores((await import("./events.ts")).handleEventCommand(input, context)),
  event: async (input, context, stores) => stores((await import("./events.ts")).handleEventCommand(input, context)),
  character: async (input, context, stores) => stores((await import("./member-commands.ts")).handleMemberCommand(input, context)),
  profile: async (input, context, stores) => stores((await import("./member-commands.ts")).handleMemberCommand(input, context)),
  schedule: async (input, context, stores) => stores((await import("./member-commands.ts")).handleMemberCommand(input, context)),
  away: async (input, context, stores) => stores((await import("./member-commands.ts")).handleMemberCommand(input, context)),
  signup: async (input, context, stores) => stores((await import("./raid-commands.ts")).handleRaidCommand(input, context)),
  roster: async (input, context, stores) => stores((await import("./raid-commands.ts")).handleRaidCommand(input, context)),
  raid: async (input, context, stores) => stores((await import("./raid-commands.ts")).handleRaidCommand(input, context)),
  gear: async (input, context, stores) => stores((await import("./gear-commands.ts")).handleGearCommand(input, context)),
  loot: async (input, context, stores) => stores((await import("./gear-commands.ts")).handleGearCommand(input, context)),
  prep: async (input, context, stores) => stores(input.path[1] === "draft"
    ? (await import("./prep-draft-commands.ts")).requestPrepDraft(input, context)
    : (await import("./preparation-commands.ts")).handlePreparationCommand(input, context)),
  assign: async (input, context, stores) => stores((await import("./preparation-commands.ts")).handlePreparationCommand(input, context)),
  ready: async (input, context, stores) => stores((await import("./preparation-commands.ts")).handlePreparationCommand(input, context)),
  review: async (input, context, stores) => stores((await import("./review-commands.ts")).handleReviewCommand(input, context)),
  legendary: async (input, context, stores) => stores((await import("./legendary-commands.ts")).handleLegendaryCommand(input, context)),
  qm: async (input, context, stores) => stores(await (await import("./loot-commands.ts")).prepareLootCommand(input, context)),
  records: async (input, context, stores) => stores((await import("./loot-records-commands.ts")).handleLootRecordsCommand(input, context)),
  seats: async (input, context, stores) => stores((await import("./seats-command.ts")).handleSeatsCommand(input, context)),
  "agent-usage": async (input, context, stores) => stores((await import("./agent-usage.ts")).handleAgentUsageCommand(input, context)),
  funnel: async (input, context, stores) => stores((await import("./funnel-command.ts")).handleFunnelCommand(input, context)),
  survey: async (input, context, stores) => stores((await import("./survey.ts")).handleSurveyCommand(input, context)),
  bounty: async (input, context, stores) => stores((await import("./bounty-board.ts")).handleBountyCommand(input, context)),
  professions: async (input, context, stores) => stores((await import("./professions.ts")).handleProfessionsCommand(input, context)),
  discord: async (input, context, stores) => stores((await import("./officer-discord.ts")).handleOfficerDiscordCommand(input, context)),
  addon: async (input, context, stores) => stores((await import("./addon-commands.ts")).handleAddonCommand(input, context)),
  craft: async (input, context, stores) => stores((await import("./craft-commands.ts")).handleCraftCommand(input, context.now)),
  ah: async (input, context, stores) => stores((await import("./ah-commands.ts")).handleAhCommand(input, context)),
  wcl: async (input, context, stores) => {
    const { WarcraftLogs } = await import("./cartridges/warcraftlogs/service.ts");

    return stores(Effect.flatMap(WarcraftLogs, service => service.handleCommand(input, context)));
  },
} satisfies Record<CommandHandlerName, CommandHandler>;

const commandHandlers = new Map<string, CommandHandler>(Object.entries(handlers));

async function dispatchCommandComponent(input: CommandComponentInput, context: CommandContext, stores: BotStores): Promise<Response | null> {
  return Match.value(input.customId.split(":")[2]).pipe(
    Match.when("dungeon", async () => stores(await (await import("./events.ts")).prepareDungeonComponent(input, context))),
    Match.when("event", async () => stores(await (await import("./events.ts")).prepareEventComponent(input, context.env, context.transport, context.now))),
    Match.when("miss", async () => stores(await (await import("./planner-misses.ts")).preparePlannerMissComponent(input, context))),
    Match.when("plan", async () => {
      if (input.customId.startsWith("tiger-team:command:plan:rows:")) return stores(await (await import("./discord-report.ts")).prepareReportPage(input, context));

      return stores(await (await import("./discord-answer.ts")).prepareAnswerControl(input, context.env.DISCORD_APPLICATION_ID, context.env.FORM_SECRET));
    }),
    Match.when("request", async () => stores(await (await import("./bot-requests.ts")).prepareBotRequestComponent(input, context))),
    Match.when("admin", async () => (await import("./command-context.ts")).commandReply("That card does not work anymore. Officer requests now apply at once.")),
    Match.when("member", async () => stores(await (await import("./member-commands.ts")).prepareMemberComponent(input, context))),
    Match.when("raid", async () => stores(await (await import("./raid-commands.ts")).prepareRaidCommandComponent(input, context))),
    Match.when("review", async () => stores(await (await import("./review-commands.ts")).prepareReviewComponent(input, context))),
    Match.when("prep", async () => stores(await (await import("./prep-draft-commands.ts")).preparePrepDraftComponent(input, context))),
  ).pipe(
    Match.when("strat", async () => stores(await (await import("./boss-strategy-commands.ts")).prepareBossStrategyComponent(input, context))),
    Match.when("cpost", async () => stores(await (await import("./channel-posts.ts")).prepareChannelPostComponent(input, context))),
    Match.when("odm", async () => stores(await (await import("./officer-dms.ts")).prepareOfficerDmComponent(input, context))),
    Match.when("legend", async () => {
      const reply = await stores(await (await import("./legendary-commands.ts")).prepareLegendaryComponent(input, context));

      if (reply !== null) await stores(deferLootBoardRefresh(context.env, context.transport, context.context));

      return reply;
    }),
    Match.when("loot", async () => (await import("./loot-commands.ts")).handleLootComponent(input, context)),
    Match.when("survey", async () => stores(await (await import("./survey.ts")).prepareSurveyComponent(input, context))),
    Match.when("bounty", async () => stores(await (await import("./bounty-board.ts")).prepareBountyComponent(input, context))),
    Match.when("news", async () => stores(await (await import("./forever-news-role.ts")).prepareNewsComponent(input, context))),
    Match.when("nudge", async () => stores(await (await import("./signup-reminders.ts")).prepareNudgeComponent(input, context))),
    Match.when("professions", async () => stores(await (await import("./professions.ts")).prepareProfessionsComponent(input, context))),
    Match.when("gear", async () => stores(await (await import("./gear-commands.ts")).prepareGearComponent(input, context))),
    Match.when("wcl", async () => {
      const { verifyCommandId } = await import("./command-context.ts");
      const verified = await verifyCommandId(input.customId, context.env.FORM_SECRET);

      if (verified === null || verified.scope !== "wcl") return null;
      const { WarcraftLogs } = await import("./cartridges/warcraftlogs/service.ts");

      return stores(Effect.flatMap(WarcraftLogs, service => service.handleComponent(input, context)));
    }),
    Match.orElse(() => null),
  );
}

const DIRECT_COMPONENT_ACTIONS = new Set(["score", "retry", "edit", "swap", "open", "pick", "guide", "rosters"]);

async function componentDefers(input: CommandComponentInput, env: Env): Promise<boolean> {
  if (input.type === 5) return true;

  if (input.customId.startsWith("tiger-team:command:plan:")) return input.customId.startsWith("tiger-team:command:plan:rows:");

  if (input.customId.startsWith("tiger-team:command:raid:ask:") || input.customId.startsWith("tiger-team:command:prep:g:")) return false;

  if (input.customId.startsWith("tiger-team:command:professions:post:")) return true;

  const { verifyCommandId } = await import("./command-context.ts");
  const verified = await verifyCommandId(input.customId, env.FORM_SECRET);

  return verified !== null && (verified.scope === "request" || !DIRECT_COMPONENT_ACTIONS.has(verified.action));
}

async function rankCommand(input: CommandInput, { env, context, transport }: CommandContext, stores: BotStores): Promise<Response> {
  const [
    { readMemberDisplayName, setRank },
    { KNOWN_DUTIES },
    { SETTABLE_RANKS },
    { commandReply, stringOption },
    { dutyCode, dutyLabel, rankLabel },
    { officerVisibilityText },
    { announceRankChange },
    { parseSlashDuties },
  ] = await Promise.all([
    import("./domain/members.ts"),
    import("@tiger/core/duties"),
    import("./stores/rank-policy.ts"),
    import("./command-context.ts"),
    import("./labels.ts"),
    import("./rank-role-sync.ts"),
    import("./rank-change.ts"),
    import("./capabilities/officer-members.ts"),
  ]);

  const target = stringOption(input, "member");
  const rankOption = stringOption(input, "rank");
  const rank = SETTABLE_RANKS.find(candidate => candidate === rankOption);

  if (target === undefined || rank === undefined) {
    return commandReply("Pick a member and a rank.");
  }

  const actorId = input.actorId;

  const requestedDuties = parseSlashDuties(stringOption(input, "duties"), dutyCode);

  const known = await stores(readMemberDisplayName(target));
  const displayName = known ?? input.users[target]?.username ?? target;
  let outcome: SetRankOutcome;

  try {
    outcome = await stores(setRank(
      { member_id: actorId },
      { memberId: target, displayName, rank, duties: requestedDuties, now: new Date().toISOString(),
        founding: decodeOptionalBoolean(input.values.get("founding")),
        characterName: stringOption(input, "name"), className: stringOption(input, "class"), raidRole: stringOption(input, "role") },
    ));
  } catch {
    return commandReply("The bot didn't get an answer. Try again in a minute.");
  }

  if (outcome === "not_gm") return commandReply("Only the Guild Master or an officer can set a rank.");

  if (outcome === "gm_only") return commandReply("Officers can set Member, Founding Member, Trial, Reserve, and Raider on members who aren't officers. Officer, duties, and changes to an officer are the Guild Master's call.");

  if (outcome === "self") return commandReply("You cannot change your own rank. Ask another Guild Master.");

  if (outcome === "unknown_rank") return commandReply(`Choose one of: ${SETTABLE_RANKS.map(rankLabel).join(", ")}.`);

  if (outcome === "unknown_duty") return commandReply(`Duties must be from: ${KNOWN_DUTIES.map(dutyLabel).join(", ")}.`);

  if (outcome === "missing_character") return commandReply("Add the missing main character name, class, and raid role to this command.");

  if (outcome === "invalid_character") return commandReply("Use a name with two parts of 2 to 12 letters, one of the nine classes, and tank, healer, melee, or ranged.");

  await stores(deferLootBoardRefresh(env, transport, context));

  const { duties } = outcome;
  const dutyText = duties.length === 0 ? "no duties" : duties.map(dutyLabel).join(", ");
  const record = `${displayName} is now ${rankLabel(rank)} with ${dutyText}.`;

  const { roles, dm } = await stores(announceRankChange(env, transport, { actorId, memberId: target, name: displayName, rank, duties, dutyText, key: input.id, now: new Date().toISOString() }, "warn"));

  const roleText = {
    updated: " Discord roles updated.",
    unmapped: " Discord roles were not changed: DISCORD_RANK_ROLE_IDS does not map every rank.",
    rejected: " The guild record is saved, but Discord rejected the role change. Set the role by hand, or run the command again.",
  }[roles];

  const dmText = dm ? " The DM is queued for the member." : " Couldn't queue the DM. Tell them yourself.";

  const visibility = rank === "officer" || duties.length > 0 ? await stores(officerVisibilityText(env, rank, transport)) : "";

  return commandReply(`${record}${roleText}${dmText}${visibility}`);
}

async function publicFeed(request: Request, env: Env, context: WaitUntilContext, cache?: PublicCache, telemetry?: DefectTelemetry): Promise<Response> {
  const url = new URL(request.url);
  const key = publicCacheKey(url.origin, url.pathname, env.RELEASE_ID);
  const bypassCache = Boolean(env.E2E_KEY) && request.headers.get("X-E2E-Bypass") === env.E2E_KEY;
  const cached = bypassCache ? undefined : await cache?.match(key);

  if (cached !== undefined) {
    const response = withReleaseId(cached, env.RELEASE_ID);
    const etag = response.headers.get("ETag");

    if (etag !== null && matchesIfNoneMatch(request.headers.get("If-None-Match"), etag)) {
      return notModifiedResponse(response);
    }

    return response;
  }

  return withBotStores(env, context, async (stores, scopedContext) => {
    const { PublicStore } = await import("./stores/public-store.ts");

    const actor = { member_id: "public" };
    const settings = { seatClassesJson: env.SEAT_CLASSES_JSON, seatPreferencesJson: env.SEAT_PREFERENCES_JSON };

    type PublicFeedPayload = PublicRosterSent | PublicProgress | PublicLoot | PublicPrized;

    try {
      const payload = await stores(Effect.flatMap(PublicStore, (store): Effect.Effect<PublicFeedPayload, D1Failed> => {
        if (url.pathname === publicFeeds.roster.path) return store.publicRoster(actor, settings);

        if (url.pathname === publicFeeds.progress.path) return store.publicProgress(actor);

        return url.pathname === publicFeeds.prized.path ? store.publicPrized(actor) : store.publicLoot(actor);
      }));

      const bytes = encodeUtf8(JSON.stringify(payload));
      const etag = await weakEtag(bytes);

      const response = new Response(bytes, {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": bypassCache ? "no-store" : PUBLIC_FEED_CACHE_CONTROL,
          ETag: etag,
          [RELEASE_HEADER]: publicReleaseId(env.RELEASE_ID),
        },
      });

      if (cache !== undefined && !bypassCache) {
        scopedContext.waitUntil(cache.put(key, response.clone()));
      }

      if (matchesIfNoneMatch(request.headers.get("If-None-Match"), etag)) {
        return notModifiedResponse(response);
      }

      return response;
    } catch {
      return Response.json({ error: "The bot didn't get an answer. Try again in a minute." }, {
        status: 503,
        headers: { "Cache-Control": "no-store", [RELEASE_HEADER]: publicReleaseId(env.RELEASE_ID) },
      });
    }
  }, telemetry);
}

async function applicationJobsEnv(env: Env): Promise<ApplicationJobEnv> {
  const { applicationModel } = await import("./application.ts");
  const modelConfig = applicationModel(env);

  return modelConfig === undefined ? env : { ...env, modelConfig };
}

export async function consumeJobs(batch: QueueBatch, env: Env, transport: typeof fetch = fetch, context?: WaitUntilContext, report?: TelemetryService): Promise<void> {
  const discord = await scopeDiscordFetch(transport);

  const queueTelemetry: DefectTelemetry | undefined = report === undefined ? undefined : { area: "queue", service: report };
  await withBotStores(env, context, (stores, scopedContext) => runConsumeJobs(batch, env, discord, stores, context === undefined ? undefined : scopedContext, report), queueTelemetry);
}

async function runConsumeJobs(batch: QueueBatch, env: Env, transport: DiscordFetch, stores: BotStores, context?: WaitUntilContext, report?: TelemetryService): Promise<void> {
  const [
    { JobsStore },
    { afterFailure, afterMissedClaim, attemptLimitReached, isTerminalJobState },
    { PREPARATION_POST_JOB_KIND },
    { noopTelemetry },
    { failureCode },
    { isLastPullJobKind, JOB_ATTEMPT_LIMIT_ERROR, jobLeaseMs, JobRetryError, LAST_PULL_RETRY_DELAY_SECONDS, logJobError },
    { DiscordRateLimitError },
    { deferRunDelivery, settleUndeliveredRunJob },
    { RUN_JOB_KIND },
    { SENTRY_JOB, deliverSentryIssue },
  ] = await Promise.all([
    import("./stores/jobs-store.ts"),
    import("@tiger/core/lifecycle/job"),
    import("./stores/preparation-store.ts"),
    import("@tiger/core/telemetry"),
    import("./background-failures.ts"),
    import("./job-retry.ts"),
    import("@tiger/core/discord"),
    import("./bot-run-state.ts"),
    import("./stores/run-store.ts"),
    import("./sentry-webhook.ts"),
  ]);

  const telemetry = report ?? noopTelemetry;
  const actor = { member_id: env.DISCORD_APPLICATION_ID };
  const refreshes: Promise<void>[] = [];
  const onLootWrite = context === undefined ? undefined : () => { refreshes.push(stores(deferLootBoardRefresh(env, transport, context))); };

  const runJobs = <A>(fn: (store: typeof JobsStore.Service) => Effect.Effect<A, D1Failed>): Promise<A> => stores(Effect.flatMap(JobsStore, fn));

  const reportJobFailure = (kind: string, final: boolean, code: string, cause: Error | undefined): void => {
    if (kind === SENTRY_JOB) return;
    const area = kind === RUN_JOB_KIND ? "agent-run" : "queue";

    telemetry.event("job_failed", { kind, code, final });

    telemetry.failure(area, kind, code, cause);
  };

  const logJobRetry = (kind: string, delaySeconds: number): void => {
    console.warn(JSON.stringify({ event: "job_retry", kind, delay_seconds: delaySeconds }));
    telemetry.event("job_retry", { kind, delay_seconds: delaySeconds });
  };

  for (const message of batch.messages) {
    const parsed = decodeQueuePayload(message.body);

    if (Option.isNone(parsed)) {
      message.ack();
      continue;
    }

    let job: JobRecord | null;

    try {
      job = await runJobs(store => store.get(actor, { id: parsed.value.id }));
    } catch (cause) {
      message.retry({ delaySeconds: 30 });

      try {
        telemetry.event("queue_lookup_retry", { code: failureCode(cause), delay_seconds: 30 });
      } catch {}

      continue;
    }

    if (job === null) {
      message.ack();
      continue;
    }

    if (isTerminalJobState(job.state)) {
      message.ack();
      continue;
    }

    if (RETIRED_JOB_KINDS.has(job.kind)) {
      const retired = await runJobs(store => store.claim(actor, { id: job.id, now: new Date().toISOString(), stale_after_ms: 0 }));

      if (retired !== null) await runJobs(store => store.complete(actor, { id: retired.id, attempt: retired.lease, now: new Date().toISOString() }));
      message.ack();
      continue;
    }

    const deadLetter = batch.queue === env.JOBS_DLQ_NAME;

    const preparationPost = job.kind === PREPARATION_POST_JOB_KIND;

    if (attemptLimitReached({ attempts: job.attempts, deadLetter, preparationPost })) {
      const now = new Date().toISOString();
      const error = deadLetter ? "Queue delivery limit reached" : JOB_ATTEMPT_LIMIT_ERROR;

      if (job.kind === RUN_JOB_KIND) {
        try {
          const settled = await stores(settleUndeliveredRunJob(job, now, error));

          if (settled.state === "busy") await deferRunDelivery(env, job.id, settled.leaseUntil, now);

          if (settled.state !== "failed") {
            message.ack();
            continue;
          }

          await stores((await import("./bot-runner.ts")).failBotRun(env, transport, job, undefined, telemetry)).catch(() => undefined);
        } catch (failure) {
          message.retry({ delaySeconds: failure instanceof JobRetryError ? failure.delaySeconds : 30 });
          continue;
        }
      } else {
        const countUnclaimedDelivery = deadLetter && (job.kind === "application_cleanup" || job.kind === "application_join_grant");

        const failed = await runJobs(store => store.fail(actor, {
          id: job.id,
          attempt: job.lease,
          now,
          error,
          countUnclaimedDelivery,
          stale_after_ms: jobLeaseMs(job.kind),
        }));

        if (failed === null) {
          message.ack();
          continue;
        }
      }

      logJobError(job.kind, { status: null, code: null }, true, deadLetter ? "QueueDeliveryLimit" : "JobAttemptLimit");
      reportJobFailure(job.kind, true, deadLetter ? "queue_delivery_limit" : "job_attempt_limit", undefined);
      message.ack();
      continue;
    }

    const jobId = job.id;
    let claimedAttempt: number | null = null;

    const onClaim = (claimed: JobRecord): void => {
      if (claimed.id === jobId) claimedAttempt = claimed.lease;
    };

    try {
      if (job.kind === SENTRY_JOB) {
        await stores(deliverSentryIssue(job, env, onClaim));
        message.ack();
        continue;
      }

      const handled = await stores((await import("./bot-runner.ts")).processBotRunJob(job, env, transport, undefined, onClaim, telemetry))
        || await stores((await import("./discord-admin.ts")).processDiscordAdminJob(job, env, transport, undefined, onClaim))
        || await stores((await import("./preparation-commands.ts")).processPreparationJob(job, env, transport, deadLetter, onClaim, telemetry))
        || await stores((await import("./profession-forum.ts")).processProfessionForumJob(job, env, transport, undefined, onClaim))
        || await stores((await import("./gear-commands.ts")).processGearCommandJob(job, env, transport, undefined, onClaim))
        || await stores(Effect.flatMap((await import("./cartridges/warcraftlogs/service.ts")).WarcraftLogs, service => service.processLivePullJob(job, env, transport, undefined, onClaim)))
        || await stores((await import("./agent-eval.ts")).processAgentEvalJob(job, env, transport, undefined, onClaim))
        || await stores((await import("./raid-jobs.ts")).processRaidJob(job, env, transport, onClaim))
        || await stores((await import("./addon-api.ts")).processAddonSettlementJob(job, env, undefined, onLootWrite, onClaim))
        || await stores((await import("./raid-commands.ts")).processRaidCommandJob(job, env, transport, undefined, onClaim))
        || await stores((await import("./application-jobs.ts")).processApplicationJob(job, await applicationJobsEnv(env), transport, onClaim));

      if (!handled) {
        const failNow = new Date().toISOString();

        const failed = await runJobs(store => store.fail(actor, {
          id: job.id,
          attempt: job.lease,
          now: failNow,
          error: `Unknown job kind: ${job.kind}`,
          stale_after_ms: jobLeaseMs(job.kind),
        }));

        if (failed !== null) {
          logJobError(job.kind, { status: null, code: null }, true, "UnknownJobKind");

          try {
            reportJobFailure(job.kind, true, "unknown_job_kind", undefined);
          } catch {}

          message.ack();
          continue;
        }

        const current = await runJobs(store => store.get(actor, { id: job.id }));
        const missed = afterMissedClaim(current, jobLeaseMs(job.kind));

        if (missed.action === "ack") {
          message.ack();
        } else {
          logJobRetry(job.kind, missed.delaySeconds);
          message.retry({ delaySeconds: missed.delaySeconds });
        }

        continue;
      }

      message.ack();
    } catch (error) {
      const current = await runJobs(store => store.get(actor, { id: job.id }));
      const parsedError = decodeJobError(error);

      const failure: JobFailure = Option.isSome(parsedError)
        ? { status: parsedError.value.status ?? null, code: parsedError.value.code ?? null }
        : { status: null, code: null };

      const rateLimitDelaySeconds = isLastPullJobKind(job.kind) && error instanceof DiscordRateLimitError
        ? Math.max(LAST_PULL_RETRY_DELAY_SECONDS, Math.ceil(error.retryAfterMs / 1_000))
        : null;

      const defaultRetryDelaySeconds = job.kind === RUN_JOB_KIND
        ? 30
        : rateLimitDelaySeconds ?? (isLastPullJobKind(job.kind) ? LAST_PULL_RETRY_DELAY_SECONDS : JOB_RETRY_DELAY_SECONDS);

      const decision = afterFailure(current, {
        retryDelaySeconds: error instanceof JobRetryError ? error.delaySeconds : null,
        status: failure.status,
        code: failure.code,
        claimedAttempt,
        preparationPost,
        defaultRetryDelaySeconds,
      });

      const reportError = (isFinal: boolean): void => {
        logJobError(job.kind, failure, isFinal, error instanceof Error ? error.name : "NonError");

        try {
          reportJobFailure(job.kind, isFinal, failureCode(error), error instanceof Error ? error : undefined);
        } catch {}
      };

      if (decision.action === "ack") {
        if (decision.logRetryDelaySeconds !== null) logJobRetry(job.kind, decision.logRetryDelaySeconds);

        if (decision.reportError) reportError(decision.reportFinal);
        message.ack();
      } else if (decision.action === "fail" && current !== null) {
        const failNow = new Date().toISOString();

        if (job.kind === RUN_JOB_KIND && !decision.ownsAttempt) {
          try {
            const settled = await stores(settleUndeliveredRunJob(current, failNow, "Job could not be delivered"));

            if (settled.state === "busy") await deferRunDelivery(env, current.id, settled.leaseUntil, failNow);

            if (settled.state === "failed") {
              reportError(true);
              await stores((await import("./bot-runner.ts")).failBotRun(env, transport, { ...current, finished_at: failNow }, failNow, telemetry)).catch(() => undefined);
            }
          } catch (settlementError) {
            message.retry({ delaySeconds: settlementError instanceof JobRetryError ? settlementError.delaySeconds : 30 });
            continue;
          }

          message.ack();
          continue;
        }

        const failed = await runJobs(store => store.fail(actor, decision.ownsAttempt
          ? { id: current.id, attempt: current.lease, now: failNow, error: "Job could not be delivered" }
          : { id: current.id, attempt: current.lease, now: failNow, error: "Job could not be delivered", stale_after_ms: jobLeaseMs(job.kind) }));

        if (failed !== null) {
          reportError(true);
          await stores((await import("./bot-runner.ts")).failBotRun(env, transport, current, undefined, telemetry)).catch(() => undefined);
        }

        message.ack();
      } else if (decision.action === "retry") {
        if (decision.logRetry) logJobRetry(job.kind, decision.delaySeconds);

        if (decision.reportError) reportError(false);
        message.retry({ delaySeconds: decision.delaySeconds });
      }
    }
  }

  if (refreshes.length > 0) await Promise.allSettled(refreshes);
}

export async function settleExpiredJobs(env: Env, now: string, transport: DiscordFetch, stores: BotStores, report?: TelemetryService): Promise<void> {
  const [
    { DEFAULT_JOB_STALE_AFTER_MS, JobsStore },
    { MAX_JOB_ATTEMPTS },
    { PREPARATION_POST_JOB_KIND },
    { CUSTOM_JOB_LEASES, JOB_ATTEMPT_LIMIT_ERROR, failExpiredLimitJobEffect, logJobError, reportJobAttemptLimit },
    { settleUndeliveredRunJob },
    { RUN_JOB_KIND },
    { SENTRY_JOB },
  ] = await Promise.all([
    import("./stores/jobs-store.ts"),
    import("@tiger/core/lifecycle/job"),
    import("./stores/preparation-store.ts"),
    import("./job-retry.ts"),
    import("./bot-run-state.ts"),
    import("./stores/run-store.ts"),
    import("./sentry-webhook.ts"),
  ]);

  const actor = { member_id: env.DISCORD_APPLICATION_ID };
  let firstError: unknown;
  let hasError = false;

  const candidates = await stores(Effect.flatMap(JobsStore, store => store.listExpiredAtLimit(actor, {
    now,
    minAttempts: MAX_JOB_ATTEMPTS,
    defaultStaleAfterMs: DEFAULT_JOB_STALE_AFTER_MS,
    leaseBuckets: [...CUSTOM_JOB_LEASES, { kinds: [RUN_JOB_KIND], stale_after_ms: 0 }],
    excludeKinds: [PREPARATION_POST_JOB_KIND, ...RETIRED_JOB_KINDS],
  })));

  for (const job of candidates) {
    try {
      if (job.kind === RUN_JOB_KIND) {
        const settled = await stores(settleUndeliveredRunJob(job, now, JOB_ATTEMPT_LIMIT_ERROR));

        if (settled.state !== "failed") continue;
        await stores((await import("./bot-runner.ts")).failBotRun(env, transport, { ...job, finished_at: now }, now, report)).catch(() => undefined);
        reportJobAttemptLimit(job.kind, "agent-run", report);
        continue;
      }

      const failed = await stores(failExpiredLimitJobEffect(actor, job, now));

      if (failed === null) continue;

      if (job.kind === SENTRY_JOB) logJobError(job.kind, { status: null, code: null }, true, "JobAttemptLimit");
      else reportJobAttemptLimit(job.kind, "queue", report);
    } catch (error) {
      if (!hasError) {
        hasError = true;
        firstError = error;
      }
    }
  }

  if (hasError) throw firstError;
}

interface ScheduledController {
  readonly scheduledTime: number;
}

export async function handleRequest(request: Request, env: Env, context: WaitUntilContext, cache?: PublicCache, discordFetch: typeof fetch = fetch, clock: () => Date = () => new Date(), report?: TelemetryService): Promise<Response> {
  const url = new URL(request.url);

  if (url.hostname === "www.tigerteam.gg") {
    url.hostname = "tigerteam.gg";
    url.protocol = "https:";

    return Response.redirect(url, 301);
  }

  const path = url.pathname;
  const httpTelemetry: DefectTelemetry | undefined = report === undefined ? undefined : { area: "http", service: report };
  let pendingDiscord: Promise<DiscordFetch> | undefined;
  const getDiscord = (): Promise<DiscordFetch> => (pendingDiscord ??= scopeDiscordFetch(discordFetch));

  if (isActivityPath(path)) {
    const discord = await getDiscord();
    const program = await (await import("./events-activity.ts")).prepareActivityRequest(request, env, discord, clock);

    if (isSettledSuccess(program)) {
      if (program.value !== null) return program.value;
    } else {
      const activityResponse = await withBotStores(env, context, async (stores, _scoped, handoff) => {
        const response = await stores(program);

        return attachStream(response, response?.headers.get("Content-Type") === "application/x-ndjson", handoff);
      }, httpTelemetry);

      if (activityResponse !== null) return activityResponse;
    }
  }

  if (isEventPath(path)) {
    const discord = await getDiscord();
    const program = (await import("./events.ts")).handleEventRequest(request, env, discord, clock);

    if (isSettledSuccess(program)) {
      if (program.value !== null) return program.value;
    } else {
      let decodedPath = path;

      try { decodedPath = decodeURIComponent(path); } catch {}

      const eventResponse = await withBotStores(env, context, async (stores, _scoped, handoff) => {
        const response = await stores(program);

        if (response === null) return null;
        const contentType = response.headers.get("Content-Type");
        const htmlStream = !decodedPath.startsWith("/events/api/") && decodedPath !== "/events/report" && request.method === "GET" && response.status === 200 && contentType?.startsWith("text/html") === true;

        return attachStream(response, htmlStream || contentType === "application/x-ndjson", handoff);
      }, httpTelemetry);

      if (eventResponse !== null) return eventResponse;
    }
  }

  if (path === "/apply" || path.startsWith("/apply/")) {
    if (cache === undefined) {
      return new Response(null, { status: 503, headers: { "Cache-Control": "no-store" } });
    }

    const discord = await getDiscord();

    const { prepareApplicationRequest } = await import("./application.ts");

    return withBotStores(env, context, async (stores, scopedContext) => {
      const program = await prepareApplicationRequest(request, env, scopedContext, cache, discord, clock, application =>
        Effect.flatMap(
          tryD1("application.loadJobs", () => import("./application-jobs.ts")),
          jobs => jobs.prepareCheckApplicantJoined(env, application, discord, clock().toISOString()),
        ),
      );

      return stores(program);
    }, httpTelemetry);
  }

  if (isAddonWebPath(path)) {
    const discord = await getDiscord();
    const { handleAddonWebRequest } = await import("./addon-web.ts");
    const program = handleAddonWebRequest(request, env, discord, clock().toISOString());

    if (isSettledSuccess(program)) {
      if (program.value !== null) return program.value;
    } else {
      const addonWebResponse = await withBotStores(env, context, stores => stores(program), httpTelemetry);

      if (addonWebResponse !== null) return addonWebResponse;
    }
  }

  if (path === "/officers/prized") {
    const discord = await getDiscord();
    const { handlePrizedWebRequest } = await import("./prized-web.ts");

    const prizedWebResponse = await withBotStores(env, context, async (stores, scopedContext) => {
      const response = await stores(handlePrizedWebRequest(request, env, discord, clock().toISOString()));

      if (response !== null && request.method === "POST") await stores(deferLootBoardRefresh(env, discord, scopedContext));

      return response;
    }, httpTelemetry);

    if (prizedWebResponse !== null) return prizedWebResponse;
  }

  if (path.startsWith("/api/addon/")) {
    const discord = await getDiscord();
    let triggerLootRefresh: (() => void) | undefined;
    const prepared = await (await import("./addon-api.ts")).prepareAddonRequest(request, env, clock().toISOString(), () => clock().toISOString(), discord, () => { triggerLootRefresh?.(); });

    if (prepared.kind === "response") {
      if (prepared.response !== null) return prepared.response;
    } else if (prepared.kind === "order") {
      const [{ merge }, { AddonSyncStore }, { WorkOrderStore }] = await Promise.all([
        import("effect/Layer"),
        import("./stores/addon-sync-store.ts"),
        import("./stores/work-order-store.ts"),
      ]);

      return enterStores(() => merge(AddonSyncStore.layer(env.DB), WorkOrderStore.layer(env.DB)), context, run => run(prepared.effect));
    } else {
      const addonResponse = await withBotStores(env, context, async (stores, scopedContext) => {
        const refreshes: Promise<void>[] = [];
        triggerLootRefresh = () => { refreshes.push(stores(deferLootBoardRefresh(env, discord, scopedContext))); };

        const response = await stores(prepared.effect);

        if (refreshes.length > 0) await Promise.allSettled(refreshes);

        return response;
      }, httpTelemetry);

      if (addonResponse !== null) return addonResponse;
    }
  }

  if (path === "/api" || path.startsWith("/api/")) {
    return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
  }

  if (path.startsWith("/calendar/")) {
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405, headers: { Allow: "GET", "Cache-Control": "no-store" } });
    const program = await (await import("./calendar.ts")).prepareCalendarFeed(request, env, clock().toISOString());

    return isSettledSuccess(program) ? program.value : withBotStores(env, context, stores => stores(program), httpTelemetry);
  }

  if (path === "/agent-eval") {
    const program = await (await import("./agent-eval.ts")).prepareAgentEvalRequest(request, env, clock().toISOString());

    return isSettledSuccess(program) ? program.value : withBotStores(env, context, stores => stores(program), httpTelemetry);
  }

  if (path.startsWith("/agent-tools/")) {
    const discord = await getDiscord();
    const program = await (await import("./agent-tools-api.ts")).prepareAgentTool(request, env, discord, clock().toISOString());

    if (isSettledSuccess(program)) return program.value;

    return withBotStores(env, context, async (stores, scopedContext) => {
      const response = await stores(program);

      if (request.method === "POST" && path.startsWith("/agent-tools/write/") && LOOT_WRITE_TOOLS.has(path.slice("/agent-tools/write/".length))) {
        await stores(deferLootBoardRefresh(env, discord, scopedContext));
      }

      return response;
    }, httpTelemetry);
  }

  const requiredMethod = Match.value(path).pipe(
    Match.whenOr(publicFeeds.roster.path, publicFeeds.progress.path, publicFeeds.loot.path, publicFeeds.prized.path, () => "GET" as const),
    Match.whenOr("/interactions", "/hooks/cloudflare-alert", "/hooks/sentry", "/hooks/discord-mention", "/hooks/discord-gateway", () => "POST" as const),
    Match.orElse(() => null),
  );

  if (requiredMethod === null) {
    return env.ASSETS.fetch(request);
  }

  if (request.method !== requiredMethod) {
    return new Response("Method not allowed", { status: 405, headers: { Allow: requiredMethod } });
  }

  if (path === "/hooks/discord-mention") {
    const program = await (await import("./bot-requests.ts")).prepareDiscordMention(request, env, await getDiscord(), clock().toISOString());

    return isSettledSuccess(program) ? program.value : withBotStores(env, context, stores => stores(program), httpTelemetry);
  }

  if (path === "/hooks/discord-gateway") return (await import("./discord-standby.ts")).handleDiscordGatewayHook(request, env, clock().toISOString());

  if (path === "/hooks/sentry") {
    const program = await (await import("./sentry-webhook.ts")).prepareSentryIssue(request, env, clock().toISOString());

    return isSettledSuccess(program) ? program.value : withBotStores(env, context, stores => stores(program), httpTelemetry);
  }

  if (path === "/hooks/cloudflare-alert") {
    return withBotStores(env, context, async (stores, scopedContext) =>
      stores(await (await import("./alert-webhook.ts")).prepareCloudflareAlert(request, env, clock().toISOString(), work => scopedContext.waitUntil(work))), httpTelemetry);
  }

  return path === "/interactions"
    ? interactions(request, env, context, await getDiscord(), clock().toISOString(), httpTelemetry)
    : publicFeed(request, env, context, cache, httpTelemetry);
}

const FULL_TICK_MINUTES = 5;

async function runLivePullTick(env: Env, now: string, transport: DiscordFetch, stores: BotStores, report?: TelemetryService): Promise<void> {
  const [{ noopTelemetry }, { WarcraftLogs }] = await Promise.all([
    import("@tiger/core/telemetry"),
    import("./cartridges/warcraftlogs/service.ts"),
  ]);

  const telemetry = report ?? noopTelemetry;

  try {
    await telemetry.step("scheduled", "live pull minute", () => stores(Effect.flatMap(WarcraftLogs, service => service.runLivePullMinute(env, now, transport))));
  } catch (cause) {
    const { failureCode, isTransientFailure } = await import("./background-failures.ts");
    const failure = failureCode(cause);
    console.warn(JSON.stringify({ event: "background_run_failed", job: "live pulls", failure }));
    telemetry.event("background_run_failed", { kind: "live pulls", code: failure, final: !isTransientFailure(failure) });
    telemetry.failure("scheduled", "live pulls", failure, cause instanceof Error ? cause : undefined);

    if (!isTransientFailure(failure)) await stores((await import("./bot-log.ts")).logBotEvent(`background-run:live pulls:${now.slice(0, 13)}`, `Background run failed: live pulls (${failure}).`, now));
  }
}

export default {
  fetch(request: Request, env: Env, context: WaitUntilContext, report?: TelemetryService): Promise<Response> {
    return handleRequest(request, env, context, caches.default, fetch, undefined, report);
  },
  queue(batch: QueueBatch, env: Env, context: WaitUntilContext, report?: TelemetryService): Promise<void> {
    return consumeJobs(batch, env, fetch, context, report);
  },
  async scheduled(controller: ScheduledController, env: Env, report?: TelemetryService): Promise<void> {
    const now = new Date(controller.scheduledTime).toISOString();
    const startedMs = Date.now();
    const isExtraMinute = new Date(controller.scheduledTime).getUTCMinutes() % FULL_TICK_MINUTES !== 0;

    if (isExtraMinute) {
      const guildId = Number(env.WCL_GUILD_ID);

      const liveConfigured = env.PI_AGENT !== undefined
        && /^\d{17,20}$/u.test(env.DISCORD_LIVE_PULLS_FORUM_ID?.trim() ?? "")
        && (env.WCL_CLIENT_ID?.trim() ?? "") !== ""
        && (env.WCL_CLIENT_SECRET?.trim() ?? "") !== ""
        && Number.isSafeInteger(guildId)
        && guildId > 0;

      if (!liveConfigured) return;

      let hasWatches: boolean;

      try {
        hasWatches = await (await import("./stores/pull-store.ts")).hasFreshLivePullWatches(env.DB, now);
      } catch (cause) {
        const [{ noopTelemetry }, { failureCode, isTransientFailure }] = await Promise.all([
          import("@tiger/core/telemetry"),
          import("./background-failures.ts"),
        ]);

        const telemetry = report ?? noopTelemetry;
        const failure = failureCode(cause);
        console.warn(JSON.stringify({ event: "background_run_failed", job: "live pulls", failure }));
        telemetry.event("background_run_failed", { kind: "live pulls", code: failure, final: !isTransientFailure(failure) });
        telemetry.failure("scheduled", "live pulls", failure, cause instanceof Error ? cause : undefined);

        if (!isTransientFailure(failure)) {
          const [{ BotLogStore }, { logBotEvent }] = await Promise.all([
            import("./stores/bot-log-store.ts"),
            import("./bot-log.ts"),
          ]);

          await Effect.runPromise(
            logBotEvent(`background-run:live pulls:${now.slice(0, 13)}`, `Background run failed: live pulls (${failure}).`, now)
              .pipe(Effect.provide(BotLogStore.layer(env.DB))),
          );
        }

        return;
      }

      if (!hasWatches) return;
    }

    const [transport, { botOperationLayer }] = await Promise.all([
      scopeDiscordFetch(fetch),
      import("./operation-layer.ts"),
    ]);

    const scheduledTelemetry: DefectTelemetry | undefined = report === undefined ? undefined : { area: "scheduled", service: report };
    await enterStores(() => botOperationLayer(env, scheduledTelemetry), undefined, stores => {
      if (isExtraMinute) {
        return runLivePullTick(env, now, transport, stores, report);
      }

      return runFullScheduledTick(env, now, transport, startedMs, stores, report);
    });
  },
};

async function runFullScheduledTick(env: Env, now: string, transport: DiscordFetch, startedMs: number, stores: BotStores, report?: TelemetryService): Promise<void> {
    const [
      { ReportedStepError, noopTelemetry },
      { TRANSIENT_ALERT_TICKS, failureCode, isTransientFailure, recordTransientTick },
      { isDue, loadLastRuns, saveRuns },
      { runFoundingRanks },
      { logBotEvent, runBotLog },
    ] = await Promise.all([
      import("@tiger/core/telemetry"),
      import("./background-failures.ts"),
      import("./tick-schedule.ts"),
      import("./founding-ranks.ts"),
      import("./bot-log.ts"),
    ]);

    const telemetry = report ?? noopTelemetry;

    const reportBackgroundFailure = (label: string, failure: string, cause: unknown, transient: boolean): void => {
      telemetry.event("background_run_failed", { kind: label, code: failure, final: !transient });

      telemetry.failure("scheduled", label, failure, cause instanceof Error ? cause : undefined);
    };

    let rosterRefresh: Promise<void> | undefined;
    let memberSnapshot: Map<string, { readonly id: string; readonly shownName: string; readonly roles?: readonly string[]; readonly nick?: string | null; readonly user?: { readonly username?: string | null; readonly global_name?: string | null } }> | undefined;

    try {
      await stores(runFoundingRanks(env, now));
    } catch (cause) {
      console.warn(JSON.stringify({ event: "founding_ranks", outcome: "failed" }));

      try {
        telemetry.event("maintenance_failed", { operation: "founding_ranks", code: failureCode(cause) });
      } catch {}
    }

    const maintenance = [
      ["planner checks", async () => stores((await import("./planner-misses.ts")).runPlannerMissSummary(env, now))],
      ["knowledge index", async () => stores((await import("./bot-history.ts")).syncKnowledge(env))],
      ["request index", async () => stores((await import("./bot-history.ts")).syncRequestSearch(now))],
      ["history cleanup", async () => stores((await import("./bot-history.ts")).pruneBotHistory(now))],
      ["request runs", async () => stores((await import("./bot-runner.ts")).runBotRunMaintenance(env, transport, undefined, telemetry))],
      ["application maintenance", async () => stores((await import("./application-jobs.ts")).runApplicationMaintenance(await applicationJobsEnv(env), transport, now))],
      ["raid maintenance", async () => stores((await import("./raid-jobs.ts")).runRaidMaintenance(env, now, telemetry))],
      ["goal checks", async () => stores(Effect.flatMap((await import("./cartridges/warcraftlogs/service.ts")).WarcraftLogs, service => service.runGoalChecks(env, now, transport)))],
      ["event maintenance", async () => stores((await import("./events.ts")).runEventMaintenance(env, now, transport))],
      ["raid messages", async () => stores((await import("./raid-commands.ts")).runRaidCommandMaintenance(env, now))],
      ["channel posts", async () => stores((await import("./channel-posts.ts")).runChannelPostMaintenance(env, now, transport)).then(() => undefined)],
      ["Sentry issues", async () => stores((await import("./sentry-webhook.ts")).recoverSentryIssues(env, now))],
      ["addon diagnostics", async () => stores((await import("./alert-webhook.ts")).forwardAddonDiagnostics(env))],
      ["loot addon settlement", async () => stores((await import("./addon-api.ts")).runAddonSettlementMaintenance(env, now))],
      ["profession forum", async () => stores((await import("./profession-forum.ts")).runProfessionForumMaintenance(env, now))],
      ["trial reviews", async () => stores((await import("./review-commands.ts")).runReviewCommandMaintenance(env, now, transport))],
      ["live pulls", async () => stores(Effect.flatMap((await import("./cartridges/warcraftlogs/service.ts")).WarcraftLogs, service => service.runLivePullWatcher(env, now, transport)))],
      ["preparation", async () => stores((await import("./preparation-commands.ts")).runPreparationMaintenance(env, now, transport))],
      ["gear messages", async () => stores((await import("./gear-commands.ts")).runGearCommandMaintenance(env, now))],
      ["daily digest", async () => stores((await import("./officer-digest.ts")).runOfficerDigest(env, now))],
      ["pipeline checks", async () => stores((await import("./health-check.ts")).runHealthCheck(now))],
      ["member check", async () => stores((await import("./member-sync.ts")).runMemberSync(env, now, transport, () => { rosterRefresh = stores(deferLootBoardRefresh(env, transport)); }, snapshot => { memberSnapshot = new Map(snapshot); }))],
      ["surveys", async () => stores((await import("./survey.ts")).runSurveys(env, now, transport))],
      ["bounty board", async () => stores((await import("./bounty-board.ts")).runBountyBoard(env, now, transport))],
      ["bounty results", async () => stores((await import("./survey-forum.ts")).syncBountyForum(env, transport, now))],
      ["legacy rosters", async () => stores((await import("./raid-commands.ts")).publishDueLegacyRosters(env, now))],
      ["roster launchers", async () => stores((await import("./events-rosters.ts")).queueRosterLaunchers(env, now))],
      ["officer roster reminders", async () => {
        const [{ runRosterReminders }, { queueChannelMessage }] = await Promise.all([
          import("./roster-reminders.ts"),
          import("./raid-post-queue.ts"),
        ]);

        return stores(runRosterReminders(env, now, queueChannelMessage));
      }],
      ["signup reminders", async () => stores((await import("./signup-reminders.ts")).runSignupReminders(env, now, transport, () => new Date().toISOString())).then(() => undefined)],
      ["patch notes", async () => stores((await import("./patchbot-jobs.ts")).runPatchbot(await applicationJobsEnv(env), now, transport))],
      ["release notes", async () => stores((await import("./changelog.ts")).runChangelog(env, now, transport))],
      ["professions guide", async () => stores((await import("./professions-guide.ts")).runProfessionsGuide(env, now, transport))],
      ["raid tools guide", async () => stores((await import("./raid-tools-guide.ts")).runRaidToolsGuide(env, now, transport))],
      ["Discord changes", async () => stores((await import("./discord-admin.ts")).runDiscordAdminMaintenance(env, now, transport))],
      ["Discord standby", async () => (await import("./discord-standby.ts")).ensureDiscordStandby(env)],
      ["agent eval", async () => stores((await import("./agent-eval.ts")).advanceAgentEval(env, now))],
      ["agent usage report", async () => stores((await import("./agent-usage.ts")).runAgentUsageReport(env, transport, now))],
      ["funnel report", async () => stores((await import("./funnel-report.ts")).runFunnelReport(env, now))],
      ["command sync", async () => stores((await import("./command-sync.ts")).runCommandSync(env, now, transport))],
      ["reminders", async () => stores((await import("./reminders.ts")).runReminders(env, transport, now))],
    ] as const;

    let firstFailure: Error | undefined;
    const transient: Error[] = [];
    let failures = 0;

    const lastRuns: LastRuns = await stores(loadLastRuns()).catch(() => {
      console.warn(JSON.stringify({ event: "tick_schedule", outcome: "unreadable" }));
      telemetry.event("schedule_state_failed", { stage: "read" });

      return new Map();
    });

    const ran: string[] = [];
    const due = maintenance.filter(([name]) => isDue(name, lastRuns, now));
    const stepMs: Record<string, number> = {};

    const sinceStart = (label: string, started: number): void => {
      stepMs[label] = Date.now() - started;
    };

    async function runTailStep(label: string, run: () => Promise<boolean | void>): Promise<void> {
      if (!isDue(label, lastRuns, now)) return;

      const started = Date.now();

      try {
        if (await telemetry.step("scheduled", label, run) !== false) ran.push(label);
      } catch (cause) {
        failures++;
        const failure = failureCode(cause);
        const error = new ReportedStepError(`Background run failed: ${label} (${failure}).`);
        console.warn(JSON.stringify({ event: "background_run_failed", job: label, failure }));
        reportBackgroundFailure(label, failure, cause, isTransientFailure(failure));

        if (isTransientFailure(failure)) {
          transient.push(error);

          return;
        }

        firstFailure ??= error;
        await stores(logBotEvent(`background-run:${label}:${now.slice(0, 13)}`, error.message, now));
      } finally {
        sinceStart(label, started);
      }
    }

    for (let offset = 0; offset < due.length; offset += 3) {
      const group = due.slice(offset, offset + 3);

      const results = await Promise.allSettled(group.map(async ([label, run]) => {
        const started = Date.now();

        try {
          return await telemetry.step("scheduled", label, () => run());
        } finally {
          sinceStart(label, started);
        }
      }));

      for (const [index, result] of results.entries()) {
        const label = group[index]?.[0] ?? "maintenance";

        if (result.status === "fulfilled") {
          if (result.value === "member_list_unavailable") failures++;
          else ran.push(label);
          continue;
        }

        failures++;
        const failure = failureCode(result.reason);
        const error = new ReportedStepError(`Background run failed: ${label} (${failure}).`);
        console.warn(JSON.stringify({ event: "background_run_failed", job: label, failure }));
        reportBackgroundFailure(label, failure, result.reason, isTransientFailure(failure));

        if (isTransientFailure(failure)) {
          transient.push(error);
          continue;
        }

        firstFailure ??= error;
        await stores(logBotEvent(`background-run:${label}:${now.slice(0, 13)}`, `Background run failed: ${label} (${failure}).`, now));
      }
    }

    await runTailStep("expired jobs", () => settleExpiredJobs(env, now, transport, stores, telemetry));
    await runTailStep("member role sync", async () => stores((await import("./member-role-sync.ts")).runMemberRoleSync(env, now, transport, null, memberId => { memberSnapshot?.delete(memberId); })));
    await runTailStep("role reconciliation", async () => stores((await import("./role-reconciliation.ts")).runRoleReconciliation(env, now, transport, Date.now, memberSnapshot)));
    await runTailStep("welcome board", async () => stores((await import("./welcome-board.ts")).runWelcomeBoard(env, now, transport)));
    await runTailStep("loot standings board", async () => stores((await import("./loot-board.ts")).runLootBoard(env, now, transport, "cron")));
    await runTailStep("auction house sync", async () => stores(Effect.flatMap((await import("./cartridges/auction-house/service.ts")).AuctionHouse, service => service.runMaintenance(env, now, transport, Date.now))));
    await rosterRefresh;

    try {
      await stores(saveRuns(ran, now));
    } catch {
      console.warn(JSON.stringify({ event: "tick_schedule", outcome: "record_failed" }));
      telemetry.event("schedule_state_failed", { stage: "write" });
    }

    try {
      await stores(runBotLog(env, now));
    } catch (cause) {
      console.warn(JSON.stringify({ event: "bot_log", outcome: "failed" }));

      try {
        telemetry.event("maintenance_failed", { operation: "bot_log", code: failureCode(cause) });
      } catch {}
    }

    const streak = await recordTransientTick(env.TICK_STATE, transient.length > 0, Date.parse(now));

    console.info(JSON.stringify({ event: "background_run_completed", jobs: due.length, failures, ms: Date.now() - startedMs, steps: stepMs }));
    telemetry.event("background_run_completed", { jobs: due.length, failures, duration_ms: Date.now() - startedMs });

    if (firstFailure) throw firstFailure;

    const outage = transient[0];

    if (outage === undefined) return;

    if (streak === null || streak >= TRANSIENT_ALERT_TICKS) throw outage;
    console.warn(JSON.stringify({ event: "background_run_transient", failures: transient.length, streak }));
    telemetry.event("background_run_transient", { failures: transient.length, streak });
}
