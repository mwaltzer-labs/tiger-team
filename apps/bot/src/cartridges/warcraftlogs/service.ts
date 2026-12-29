import type { DiscordFetch } from "@tiger/core/discord";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type { LeaseLost } from "../../capabilities/lease.ts";
import type { CommandComponentInput, CommandInput } from "../../command-context.ts";
import type { LivePullEnv } from "../../live-pulls.ts";
import type { GoalCheckEnv } from "../../member-goals.ts";
import type { BotOperation } from "../../operation-layer.ts";
import type { D1Failed } from "../../stores/d1.ts";
import type { JobClaimListener, JobRecord } from "../../stores/jobs-store.ts";
import type { WclEnv, WclTransport } from "../../warcraftlogs-client.ts";
import type { LogCommandContext } from "../../warcraftlogs-commands.ts";
import type { Discovery, RaidWindow } from "../../warcraftlogs-link.ts";
import type { LinkRequest, LinkResult } from "../../warcraftlogs-officer.ts";
import type { WclRuntime, WclRuntimeOptions } from "../../warcraftlogs-reads.ts";
import type { WclClientStores } from "../../warcraftlogs-service.ts";

export interface WarcraftLogsStatus {
  readonly configured: boolean;
}

export interface WarcraftLogsRaid extends RaidWindow {
  readonly id: number;
}

export interface AddonCoachTrend {
  readonly raid_id: number;
  readonly character: string;
  readonly kills: number;
  readonly deaths: number | null;
  readonly parse: number | null;
  readonly active_pct: number | null;
  readonly partial: boolean;
}

export interface WarcraftLogsService {
  readonly readAddonCoachTrends: (
    member: string,
    now: string,
    env: WclEnv,
    transport: typeof fetch,
  ) => Effect.Effect<readonly AddonCoachTrend[], D1Failed>;
  readonly status: (env: WclEnv) => Effect.Effect<WarcraftLogsStatus>;
  readonly runtime: <R = never>(
    env: WclEnv,
    transport: WclTransport<R>,
    now: string,
    options?: WclRuntimeOptions,
  ) => Effect.Effect<WclRuntime<R | WclClientStores>>;
  readonly handleCommand: (
    input: CommandInput,
    ctx: LogCommandContext,
  ) => Effect.Effect<Response | null, D1Failed>;
  readonly handleComponent: (
    input: CommandComponentInput,
    ctx: LogCommandContext,
  ) => Effect.Effect<Response | null, D1Failed>;
  readonly discoverRaidReport: (
    env: WclEnv,
    transport: WclTransport,
    raid: WarcraftLogsRaid,
    now: string,
  ) => Effect.Effect<Discovery, D1Failed | LeaseLost>;
  readonly linkRaidReport: (
    request: LinkRequest,
  ) => Effect.Effect<LinkResult, D1Failed | LeaseLost>;
  readonly livePullsEnabled: () => Effect.Effect<boolean, D1Failed>;
  readonly setLivePulls: (
    enabled: boolean,
    actor: string,
    now: string,
  ) => Effect.Effect<boolean, D1Failed>;
  readonly runGoalChecks: (
    env: GoalCheckEnv,
    now: string,
    transport: DiscordFetch,
  ) => Effect.Effect<void, D1Failed>;
  readonly runLivePullWatcher: (
    env: LivePullEnv,
    now: string,
    transport: DiscordFetch,
  ) => Effect.Effect<void, D1Failed, BotOperation>;
  readonly runLivePullMinute: (
    env: LivePullEnv,
    now: string,
    transport?: typeof fetch,
  ) => Effect.Effect<void, D1Failed, BotOperation>;
  readonly processLivePullJob: (
    job: JobRecord,
    env: LivePullEnv,
    transport: DiscordFetch,
    now?: string,
    onClaim?: JobClaimListener,
  ) => Effect.Effect<boolean, D1Failed, BotOperation>;
}

export class WarcraftLogs extends Context.Service<WarcraftLogs, WarcraftLogsService>()(
  "@tiger/bot/cartridges/WarcraftLogs",
) {}
