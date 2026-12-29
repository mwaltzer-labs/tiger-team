import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { escapeWowText } from "../../addon-strategies.ts";
import { livePullsEnabled, processLivePullJob, runLivePullMinute, runLivePullWatcher, setLivePulls } from "../../live-pulls.ts";
import { runGoalChecks } from "../../member-goals.ts";
import type { CharacterStore } from "../../stores/character-store.ts";
import { D1Failed, tryD1 } from "../../stores/d1.ts";
import { MemberGoalStore } from "../../stores/member-goal-store.ts";
import type { PostOnceStore } from "../../stores/post-once-store.ts";
import type { SettingsStore } from "../../stores/settings-store.ts";
import { wclConfig, type WclEnv } from "../../warcraftlogs-client.ts";
import { handleWarcraftLogsCommand, prepareWarcraftLogsComponent, type LogCommandStores } from "../../warcraftlogs-commands.ts";
import { discoverReport } from "../../warcraftlogs-link.ts";
import { linkRaidReport } from "../../warcraftlogs-officer.ts";
import { readNightReview } from "../../warcraftlogs-night.ts";
import { wclRuntime } from "../../warcraftlogs-reads.ts";
import { WarcraftLogs } from "./service.ts";

export type WarcraftLogsLiveStores = LogCommandStores | MemberGoalStore | PostOnceStore | CharacterStore | SettingsStore;

function readAddonCoachTrends(member: string, now: string, env: WclEnv, transport: typeof fetch) {
  return Effect.gen(function* () {
    const runtime = yield* wclRuntime(env, transport, now);

    if (runtime.client === null) return [];
    const raids = yield* (yield* MemberGoalStore).coachingRaids(member, now);

    const trends = yield* Effect.forEach(raids, raid => Effect.gen(function* () {
      const read = yield* readNightReview(runtime, raid.raid_id, { boss: undefined, aura: undefined }).pipe(
        Effect.mapError(cause => new D1Failed({ operation: "addon.coach.review", cause })),
      );

      if (!("data" in read)) return [];
      const players = read.data.players.filter(player => player.name.toLowerCase() === raid.character.toLowerCase());
      const player = players.length === 1 ? players[0] : undefined;

      return player === undefined ? [] : [{
        raid_id: raid.raid_id, character: escapeWowText(raid.character), kills: player.kills, deaths: player.deaths,
        parse: player.parse, active_pct: player.activePct, partial: read.status === "partial",
      }];
    }));

    return trends.flat();
  });
}

export const WarcraftLogsLive: Layer.Layer<WarcraftLogs, never, WarcraftLogsLiveStores> = Layer.effect(
  WarcraftLogs,
  Effect.map(Effect.context<WarcraftLogsLiveStores>(), services =>
    WarcraftLogs.of({
      readAddonCoachTrends: (member, now, env, transport) =>
        Effect.provideContext(readAddonCoachTrends(member, now, env, transport), services),
      status: env => Effect.succeed({ configured: wclConfig(env) !== null }),
      runtime: (env, transport, now, options) => wclRuntime(env, transport, now, options),
      handleCommand: (input, ctx) => Effect.provideContext(handleWarcraftLogsCommand(input, ctx), services),
      handleComponent: (input, ctx) =>
        Effect.flatMap(
          tryD1("warcraftlogs.prepareComponent", () => prepareWarcraftLogsComponent(input, ctx)),
          program => Effect.provideContext(program, services),
        ),
      discoverRaidReport: (env, transport, raid, now) =>
        Effect.provideContext(
          Effect.flatMap(wclRuntime(env, transport, now), rt => discoverReport(rt.client, rt.guildId, raid, now)),
          services,
        ),
      linkRaidReport: request => Effect.provideContext(linkRaidReport(request), services),
      livePullsEnabled: () => Effect.provideContext(livePullsEnabled(), services),
      setLivePulls: (enabled, actor, now) => Effect.provideContext(setLivePulls(enabled, actor, now), services),
      runGoalChecks: (env, now, transport) => Effect.provideContext(runGoalChecks(env, now, transport), services),
      runLivePullWatcher: (env, now, transport) => runLivePullWatcher(env, now, transport),
      runLivePullMinute: (env, now, transport) => runLivePullMinute(env, now, transport),
      processLivePullJob: (job, env, transport, now, onClaim) => processLivePullJob(job, env, transport, now, onClaim),
    }),
  ),
);
