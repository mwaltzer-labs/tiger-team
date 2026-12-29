import * as Effect from "effect/Effect";
import { escapeWowText } from "./addon-strategies.ts";
import type { RequestEnv } from "./bot-requests.ts";
import { WarcraftLogs } from "./cartridges/warcraftlogs/service.ts";
import { MemberGoalStore } from "./stores/member-goal-store.ts";

export type CoachEnv = Pick<RequestEnv, "WCL_CLIENT_ID" | "WCL_CLIENT_SECRET" | "WCL_GUILD_ID">;

export function coaching(member: string, now: string, env: CoachEnv, transport: typeof fetch) {
  return Effect.gen(function* () {
    const store = yield* MemberGoalStore;
    const empty = { member_goals: [], trends: [] };
    const goals = yield* store.coachingGoals(member, now);

    if (goals.length === 0) return empty;
    const trends = yield* (yield* WarcraftLogs).readAddonCoachTrends(member, now, env, transport);

    if (yield* store.muted(member)) return empty;

    return {
      member_goals: goals.map(goal => ({
        created_at: escapeWowText(goal.created_at), character: escapeWowText(goal.character), boss: escapeWowText(goal.boss), role: goal.role, metric: goal.metric,
        metric_name: goal.metric_name === null ? null : escapeWowText(goal.metric_name), target: goal.target,
        direction: goal.direction, value_then: goal.value_then, checked_value: goal.checked_value, state: goal.state,
      })),
      trends,
    };
  });
}
