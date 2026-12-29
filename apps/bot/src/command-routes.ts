import * as Effect from "effect/Effect";
import type { CommandInput } from "./command-context.ts";
import { resolveCommandRaids } from "./domain/raid-commands.ts";
import { type D1Failed } from "./stores/d1.ts";
import { RaidStore } from "./stores/raid-store.ts";
import { RaidViewStore } from "./stores/raid-view-store.ts";

interface Route {
  readonly path: readonly [string, ...string[]];
  readonly rename?: Readonly<Record<string, string>>;
  readonly defaults?: Readonly<Record<string, string>>;
  readonly raid?: "next" | "last";
}

const routes = [
  ["raid signup", { path: ["signup", "add"] }],
  ["raid withdraw", { path: ["signup", "withdraw"] }],
  ["raid schedule", { path: ["schedule"] }],
  ["raid roster", { path: ["roster", "show"] }],
  ["raid ready", { path: ["ready"] }],
  ["raid log", { path: ["wcl", "show"], raid: "last" }],
  ["me legendary", { path: ["legendary", "member"] }],
  ["me profile", { path: ["profile"] }],
  ["me settings", { path: ["profile"] }],
  ["me character set", { path: ["character", "set"] }],
  ["me character main", { path: ["character", "main"] }],
  ["me character remove", { path: ["character", "remove"] }],
  ["me professions", { path: ["professions"] }],
  ["loot legendary", { path: ["legendary", "list"] }],
  ["loot me", { path: ["qm", "me"] }],
  ["loot item", { path: ["qm", "item"] }],
  ["loot why", { path: ["qm", "why"] }],
  ["loot standings", { path: ["qm", "standings"] }],
  ["loot history", { path: ["qm", "history"] }],
  ["loot prized", { path: ["qm", "published"] }],
  ["loot bis", { path: ["gear", "bis"] }],
  ["loot incidents", { path: ["records", "mine"] }],
  ["loot guide", { path: ["qm", "guide"] }],
  ["officer agent-usage", { path: ["agent-usage"] }],
  ["officer raid create", { path: ["raid", "create"], defaults: { type: "raid" } }],
  ["officer raid cancel", { path: ["raid", "cancel"] }],
  ["officer raid roster", { path: ["roster", "build"], raid: "next" }],
  ["officer raid check", { path: ["raid", "check"], raid: "next" }],
  ["officer raid plan", { path: ["prep", "draft"], raid: "next" }],
  ["officer raid attendance", { path: ["raid", "attendance"] }],
  ["officer raid assign", { path: ["assign"], rename: { duty: "role" } }],
  ["officer raid seats", { path: ["seats"] }],
  ["officer raid log", { path: ["wcl", "link"] }],
  ["officer raid bench", { path: ["records", "bench"] }],
  ["officer loot legendary", { path: ["legendary", "officer"] }],
  ["officer loot record", { path: ["loot", "record"] }],
  ["officer loot prized", { path: ["qm", "prized"] }],
  ["officer loot season", { path: ["qm", "season"] }],
  ["officer loot incident", { path: ["records", "incident"] }],
  ["officer loot resolve", { path: ["records", "resolve"] }],
  ["officer loot incidents", { path: ["records", "incidents"] }],
  ["officer events create", { path: ["event", "create"] }],
  ["officer events launcher", { path: ["dungeon", "launcher"] }],
  ["officer members rank", { path: ["rank", "set"] }],
  ["officer members crew", { path: ["crew"] }],
  ["officer members trial", { path: ["review", "trial"] }],
  ["officer members funnel", { path: ["funnel"] }],
  ["officer members survey", { path: ["survey"] }],
  ["officer members bounty-board", { path: ["bounty"] }],
  ["officer professions report", { path: ["professions", "report"] }],
  ["officer professions preview", { path: ["professions", "preview"] }],
  ["officer professions post", { path: ["professions", "announce"] }],
  ["officer server access", { path: ["discord", "access"] }],
  ["officer server role-create", { path: ["discord", "role-create"] }],
  ["officer addon link", { path: ["addon", "link"] }],
  ["officer addon unlink", { path: ["addon", "unlink"] }],
  ["officer addon held", { path: ["addon", "held"] }],
] as const satisfies readonly (readonly [string, Route])[];

const ROUTES = new Map<string, Route>(routes);

const raidPlanHandler = "prep";

export type CommandHandlerName = typeof routes[number][1]["path"][0] | typeof raidPlanHandler | "away" | "events" | "craft" | "ah";

const defaultRaid = (which: "next" | "last", now: string): Effect.Effect<string | null, D1Failed, RaidStore | RaidViewStore> => {
  if (which === "last") {
    return Effect.flatMap(RaidViewStore, store => store.readLatestStartedRaidId(now)).pipe(
      Effect.map(id => id === null ? null : String(id)),
    );
  }

  return resolveCommandRaids(undefined, now).pipe(
    Effect.map(([next]) => next === undefined ? null : String(next.id)),
  );
};

export interface PlannedCommandRoute {
  readonly input: CommandInput;
  readonly defaultRaid?: "next" | "last";
}

export const planCommandRoute = (input: CommandInput): PlannedCommandRoute => {
  const key = input.path.join(" ");

  if (key === "raid plan") return { input: { ...input, name: raidPlanHandler, path: [raidPlanHandler, input.values.has("boss") ? "boss" : "show"] } };

  const route = ROUTES.get(key);

  if (route === undefined) return { input };

  const values = new Map(input.values);

  for (const [from, to] of Object.entries(route.rename ?? {})) {
    const value = values.get(from);

    values.delete(from);

    if (value !== undefined) values.set(to, value);
  }

  for (const [name, value] of Object.entries(route.defaults ?? {})) {
    if (!values.has(name)) values.set(name, value);
  }

  const mapped: CommandInput = { ...input, name: route.path[0], path: route.path, values };

  return route.raid === undefined || values.has("raid")
    ? { input: mapped }
    : { input: mapped, defaultRaid: route.raid };
};

export const resolveDefaultRaid = (
  input: CommandInput,
  which: "next" | "last",
  now: string,
): Effect.Effect<CommandInput, D1Failed, RaidStore | RaidViewStore> =>
  defaultRaid(which, now).pipe(
    Effect.map(raid => {
      if (raid === null) return input;
      const values = new Map(input.values);
      values.set("raid", raid);

      return { ...input, values };
    }),
  );

export const routeCommand = (
  input: CommandInput,
  now: string,
): Effect.Effect<CommandInput, D1Failed, RaidStore | RaidViewStore> => {
  const planned = planCommandRoute(input);

  return planned.defaultRaid === undefined
    ? Effect.succeed(planned.input)
    : resolveDefaultRaid(planned.input, planned.defaultRaid, now);
};
