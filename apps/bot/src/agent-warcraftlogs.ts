import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type { DiscordFetch } from "@tiger/core/discord";
import { isActiveMember } from "./domain/members.ts";
import { raidIsHeld } from "./domain/raid-commands.ts";
import type { PrivacyClass } from "./agent-tool-registry.ts";
import { heldViewer, officerRefusal, pickRaid } from "./agent-parity-shared.ts";

import type { WclEnv } from "./warcraftlogs-client.ts";
import { chatTool } from "./capabilities/chat-tool.ts";
import type { Operation } from "./capabilities/contract.ts";
import type { BotOperation } from "./operation-layer.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import {
  compareReportAction, linkRaidLogAction, livePullAnalysisAction, LivePullSetting, raidLogCompareAction, raidLogFightAction, raidLogPlayerAction, raidLogPullAction, RaidLinks, RaidLogReads, raidLogSummaryAction, MEMBERS_ONLY, ReportCompares, WclSearch, wclSearchAction,
} from "./capabilities/warcraftlogs.ts";
import type { LinkRequest, LinkResult } from "./warcraftlogs-officer.ts";
import { linkedFor, readReportCompare } from "./warcraftlogs-compare.ts";
import { PlayerReviews, reviewPlayerAction } from "./capabilities/player-review.ts";
import { readPlayerReview } from "./warcraftlogs-player-review.ts";
import { NightReviews, raidNightReviewAction } from "./capabilities/night-review.ts";
import { NO_RAID } from "./capabilities/raid-common.ts";
import { dropGoalAction, MemberGoals, myGoalsAction, saveGoalAction } from "./capabilities/member-goals.ts";
import { readNightReview } from "./warcraftlogs-night.ts";
import { dropGoal, listGoals, saveGoal } from "./member-goals.ts";
import { parseReportCode, readLinkByCode } from "./warcraftlogs-link.ts";
import { discoveredReport, searchReports } from "./warcraftlogs-search.ts";
import { foreignNames } from "./warcraftlogs-names.ts";
import { WCL_QUERY_CALLS, wclQueryAction, type ReportGuard } from "./capabilities/warcraftlogs-query.ts";
import { wclQueryServices } from "./warcraftlogs-query.ts";
import { readComparison, readFight, readPlayer, readPull, readSummary, type WclRuntime } from "./warcraftlogs-reads.ts";
import { D1Failed } from "./stores/d1.ts";
import { LogReportStore } from "./stores/log-report-store.ts";

export type LogToolEnv = WclEnv & { readonly DISCORD_OFFICERS_CHANNEL_ID?: string; readonly DISCORD_BOT_TOKEN?: string; readonly DISCORD_GUILD_ID?: string };

type Transport = DiscordFetch<BotOperation>;

function logAccess(env: LogToolEnv, transport: Transport, context: LogAccessContext) {
  let cachedViewer: string | undefined;

  const viewer = () => cachedViewer !== undefined
    ? Effect.succeed(cachedViewer)
    : Effect.tap(heldViewer(env, context.requester, context.channelId, transport), resolved => Effect.sync(() => {
      cachedViewer = resolved;
    }));

  const isMember = () => isActiveMember(context.requester);
  const memberRefusal = () => Effect.map(isMember(), member => member ? null : { error: MEMBERS_ONLY });

  const pickLoggedRaid = (raid: number | undefined) => Effect.gen(function* () {
    const resolved = yield* viewer();

    const found = raid !== undefined
      ? yield* pickRaid(context.now, raid, "last", resolved)
      : yield* Effect.flatMap(
        Effect.flatMap(LogReportStore, store => store.readLatestLoggedRaidId(context.now, resolved)),
        latestId => pickRaid(context.now, latestId ?? undefined, "last", resolved),
      );

    if (found !== null && resolved !== "" && (yield* raidIsHeld(found.id))) context.onPrivacy?.("officer");

    return found;
  });

  const pickLoggedRaidId = (raid: number | undefined) => Effect.map(pickLoggedRaid(raid), found => found?.id ?? null);

  const pickVisibleRaid = (raid: number | undefined) => Effect.flatMap(viewer(), resolved => pickRaid(context.now, raid, "last", resolved));

  return { isMember, memberRefusal, viewer, pickLoggedRaidId, pickVisibleRaid };
}

interface LogAccessContext {
  readonly requester: string;
  readonly channelId?: string | undefined;
  readonly now: string;
  readonly onPrivacy?: ((privacy: PrivacyClass | "channel") => void) | undefined;
}

interface LogToolContext extends LogAccessContext {
  readonly runtime: () => Operation<WclRuntime<BotOperation>>;
}

interface OfficerLogToolContext extends LogAccessContext {
  readonly linkReport: (request: LinkRequest) => Operation<LinkResult>;
  readonly configured: () => Operation<boolean>;
  readonly livePulls: {
    readonly enabled: () => Operation<boolean>;
    readonly set: (enabled: boolean) => Operation<boolean>;
  };
}

interface LogSearchContext extends LogToolContext {
  readonly requestId: string;
  readonly requestText?: string | undefined;
}

type LogTool = ReadOnlyTextTool<Error | D1Failed, BotOperation>;

const WCL_NOT_CONFIGURED = "Warcraft Logs is not set up for the bot yet.";

const withRuntime = <A>(open: () => Operation<WclRuntime<BotOperation>>, fn: (runtime: WclRuntime<BotOperation>) => Operation<A>): Operation<A> =>
  Effect.flatMap(open(), fn);

export function warcraftLogsTools(env: LogToolEnv, transport: Transport, context: LogToolContext): LogTool[] {
  const access = logAccess(env, transport, context);
  const openRuntime = context.runtime;
  const use = <A>(fn: (runtime: WclRuntime<BotOperation>) => Operation<A>) => withRuntime(openRuntime, fn);

  const pickLoggedRaidId = (raid: number | undefined): Operation<number | null> => Effect.gen(function* () {
    const rt = yield* openRuntime();

    if (rt.client === null) return raid ?? 1;

    return yield* access.pickLoggedRaidId(raid);
  });

  const reads = Context.make(RaidLogReads, {
    isMember: access.isMember,
    pick: pickLoggedRaidId,
    summary: raid => use(rt => readSummary(rt, raid)),
    fight: (raid, fight, section) => use(rt => readFight(rt, raid, fight, section)),
    pull: (raid, fight) => use(rt => readPull(rt, raid, fight)),
    player: (raid, player) => use(rt => readPlayer(rt, raid, player)),
    compare: (raid, baseline, fight) => use(rt => Effect.gen(function* () {
      if (rt.client === null) return yield* readComparison(rt, raid, baseline, fight, "");
      const resolved = yield* access.viewer();
      const result = yield* readComparison(rt, raid, baseline, fight, resolved);

      if (resolved !== "" && (result.status === "ok" || result.status === "partial") && result.data.against !== null && (yield* raidIsHeld(result.data.against.raid))) {
        context.onPrivacy?.("officer");
      }

      return result;
    })),
  });

  return [
    chatTool(raidLogSummaryAction, reads),
    chatTool(raidLogFightAction, reads),
    chatTool(raidLogPullAction, reads),
    chatTool(raidLogPlayerAction, reads),
    chatTool(raidLogCompareAction, reads),
  ];
}

export function warcraftLogsOfficerTools(env: LogToolEnv, transport: Transport, context: OfficerLogToolContext): LogTool[] {
  const { requester, now, linkReport, configured, livePulls } = context;
  const access = logAccess(env, transport, context);

  const links = Context.make(RaidLinks, {
    refusal: () => officerRefusal(requester),
    link: request => Effect.gen(function* () {
      if (!(yield* configured())) {
        return { outcome: "refused" as const, message: `${WCL_NOT_CONFIGURED} Nothing was changed.` };
      }

      const raid = yield* access.pickVisibleRaid(request.raid);

      return raid === null ? null : yield* linkReport({ env, transport, actor: requester, raid, report: request.report, confirm: request.confirm, replaces: request.replaces, now });
    }),
  });

  const setting = Context.make(LivePullSetting, {
    refusal: () => Effect.gen(function* () {
      const denied = yield* officerRefusal(requester);

      if (denied !== null) return denied;

      if (!(yield* configured())) {
        return { error: `${WCL_NOT_CONFIGURED} Nothing was changed.` };
      }

      return null;
    }),
    enabled: () => livePulls.enabled(),
    set: enabled => livePulls.set(enabled),
  });

  return [chatTool(linkRaidLogAction, links), chatTool(livePullAnalysisAction, setting)];
}

export function warcraftLogsSearchTools(env: LogToolEnv, transport: Transport, context: LogSearchContext): LogTool[] {
  const { requester, now } = context;
  const access = logAccess(env, transport, context);
  const linkedOf = (code: string | null) => linkedFor(context.channelId, now, context.requestText ?? "", code);
  const openRuntime = context.runtime;
  const use = <A>(fn: (runtime: WclRuntime<BotOperation>) => Operation<A>) => withRuntime(openRuntime, fn);
  const refusal = access.memberRefusal;

  const pickLoggedRaidId = (raid: number | undefined): Operation<number | null> => Effect.gen(function* () {
    const rt = yield* openRuntime();

    if (rt.client === null) return raid ?? 1;

    return yield* access.pickLoggedRaidId(raid);
  });

  const search = chatTool(
    wclSearchAction,
    Context.make(WclSearch, {
      search: input => use(rt => searchReports(rt, context.requestId, input)),
    }),
    refusal,
  );

  const guardOf = (runtime: WclRuntime<BotOperation>): ReportGuard => codes => Effect.gen(function* () {
    const linkedCodes = yield* Effect.all(codes.map(code => readLinkByCode(code)), { concurrency: "unbounded" });
    const unlinked = codes.filter((_code, index) => linkedCodes[index] === null);
    const foreign: string[] = [];

    const checks = yield* Effect.all(unlinked.map(code => Effect.gen(function* () {
      const source = yield* discoveredReport(runtime, context.requestId, code);
      const known = source !== null || (yield* linkedOf(code)).has(code);

      return { code, source, known };
    })), { concurrency: "unbounded" });

    for (const { code, source, known } of checks) {
      if (source === "guild") continue;

      if (!known) return { ok: false as const, message: "That report is not linked in this channel. Use wcl_search to find it or paste its link here." };
      foreign.push(code);
    }

    if (foreign.length === 0) return { ok: true as const, names: new Map<string, string>(), reload: null };
    const names = yield* foreignNames(runtime, foreign);

    return names === null
      ? { ok: false as const, message: "I could not read the players of that report, so I read nothing: their names must stay hidden. Try again later." }
      : { ok: true as const, names, reload: () => foreignNames(runtime, foreign, true) };
  });

  const query = chatTool(
    wclQueryAction(WCL_QUERY_CALLS),
    call => Effect.map(openRuntime(), rt => wclQueryServices(rt, guardOf(rt), context.requestId, WCL_QUERY_CALLS, call)),
    refusal,
  );

  const compare = chatTool(compareReportAction, Context.make(ReportCompares, {
    refusal,
    pick: pickLoggedRaidId,
    compare: (raid, request) => use(rt => Effect.gen(function* () {
      const linked = yield* linkedOf(parseReportCode(request.theirs));

      return yield* readReportCompare(rt, raid, { theirs: request.theirs, linked, boss: request.boss, fight: request.fight });
    })),
  }));

  const review = chatTool(reviewPlayerAction, Context.make(PlayerReviews, {
    refusal,
    pick: pickLoggedRaidId,
    review: (raid, request) => use(rt => Effect.gen(function*() {
      const linked = request.compareWith === undefined ? new Map<string, number | null>() : yield* linkedOf(parseReportCode(request.compareWith));

      return yield* readPlayerReview(rt, raid, { ...request, requester, linked });
    })),
  }));

  const night = chatTool(raidNightReviewAction, Context.make(NightReviews, {
    refusal,
    pick: pickLoggedRaidId,
    review: (raid, request) => use(rt => readNightReview(rt, raid, request)),
  }));

  const goals = Context.make(MemberGoals, {
    refusal,
    save: input => Effect.gen(function*() {
      const rt = yield* openRuntime();

      if (rt.client === null) return yield* Effect.fail({ error: `${WCL_NOT_CONFIGURED} Nothing was saved.` });
      const raid = yield* access.pickLoggedRaidId(input.raid);

      if (raid === null) return yield* Effect.fail({ error: NO_RAID });

      return yield* saveGoal(rt, { requester, raid, id: crypto.randomUUID().slice(0, 8), now }, input);
    }),
    list: () => listGoals(requester),
    drop: id => dropGoal(requester, id),
  });

  return [search, query, compare, review, night, chatTool(saveGoalAction, goals), chatTool(myGoalsAction, goals), chatTool(dropGoalAction, goals)];
}
