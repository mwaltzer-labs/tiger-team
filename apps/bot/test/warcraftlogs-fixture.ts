import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { DiscordFetch } from "@tiger/core/discord";
import { looseStruct } from "@tiger/core/schema";
import type { DatabaseSync } from "node:sqlite";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { warcraftLogsOfficerTools, warcraftLogsSearchTools, warcraftLogsTools, type LogToolEnv } from "../src/agent-warcraftlogs.ts";
import { livePullsEnabled, setLivePulls } from "../src/live-pulls.ts";
import type { BotOperation } from "../src/operation-layer.ts";
import { linkRaidReport } from "../src/warcraftlogs-officer.ts";
import { wclRuntime } from "../src/warcraftlogs-reads.ts";

export const GUILD = 835194;

export const CODE = "AbCdEfGh12345678";

export const OTHER_CODE = "ZyXwVuTs98765432";

export type Json = Schema.Json;

export const ENV_SECRETS = { WCL_CLIENT_ID: "client-id-fixture", WCL_CLIENT_SECRET: "client-secret-fixture", WCL_GUILD_ID: String(GUILD) } as const;

export const RAID = { id: 1, starts_at: "2026-12-14T02:00:00Z", ends_at: "2026-12-14T04:00:00Z", instance: "Hyjal Summit" } as const;

export const NOW = "2026-12-17T12:00:00.000Z";

export const REPORT_START = Date.parse("2026-12-14T01:55:00Z");

export const REPORT_END = Date.parse("2026-12-14T03:55:00Z");

export const testFight = (id: number, encounterID: number, name: string, kill: boolean, start: number, seconds: number, bossPercentage: number) =>
  ({ id, encounterID, name, difficulty: 1, size: 20, kill, bossPercentage, fightPercentage: bossPercentage, startTime: start * 1_000, endTime: (start + seconds) * 1_000, inProgress: false });

export const FIGHTS = [
  testFight(1, 0, "Trash", true, 60, 120, 0),
  testFight(2, 601, "Rage Winterchill", false, 600, 180, 31.4),
  testFight(3, 601, "Rage Winterchill", false, 900, 200, 12.2),
  testFight(4, 601, "Rage Winterchill", true, 1_500, 252, 0),
  testFight(5, 602, "Anetheron", true, 2_400, 300, 0),
];

function fightsAt(fights: Json[], start: number, clock: number | null): Json[] {
  if (clock === null) return fights;

  return fights.flatMap(fight => {
    const item = Schema.decodeUnknownSync(looseStruct({ startTime: Schema.Finite, endTime: Schema.Finite }))(fight);

    if (start + item.startTime > clock) return [];

    return [start + item.endTime > clock ? { ...item, endTime: clock - start, inProgress: true } : fight];
  });
}

export function reportBody(code = CODE, options: { readonly guild?: number | null; readonly start?: number; readonly end?: number; readonly fights?: Json[]; readonly clock?: number | null } = {}) {
  const start = options.start ?? REPORT_START;
  const clock = options.clock ?? null;
  const fights = fightsAt(options.fights ?? FIGHTS, start, clock);

  return {
    code, title: "Hyjal night @everyone [x](y)", startTime: start, endTime: Math.min(options.end ?? REPORT_END, clock ?? Number.POSITIVE_INFINITY),
    guild: options.guild === null ? null : { id: options.guild ?? GUILD }, zone: { name: "Hyjal Summit" }, fights,
  };
}

export const QUOTA = { limitPerHour: 1_000, pointsSpentThisHour: 12, pointsResetIn: 3_000 };

function deaths(fightId: number) {
  const base = FIGHTS.find(item => item.id === fightId)?.startTime ?? 0;

  return { data: { entries: [
    { name: "Nix", id: 11, type: "Mage", deathTime: base + 95_000, killingBlow: { name: "Fire Nova" } },
    { name: "Garrick", id: 12, type: "Warlock", deathTime: base + 40_000, killingBlow: { name: "Fire Nova" } },
    { name: "Hesper", id: 13, type: "Priest", deathTime: base + 120_000, ability: { name: "Shadow Bolt" } },
  ] } };
}

const entries = (rows: readonly (readonly [string, number])[]) => ({ data: { entries: rows.map(([name, total], index) => ({ name, id: 11 + index, type: "Mage", total })) } });

export function tableBody(kind: string, fightId: number) {
  switch (kind) {
    case "Deaths": return deaths(fightId);
    case "DamageDone": return entries([["Nix", 1_200_000], ["Garrick", 900_000], ["Hesper", 40_000]]);
    case "Healing": return entries([["Hesper", 1_000_000], ["Nix", 0]]);
    case "DamageTaken": return { data: { entries: [{ name: "Garrick", id: 12, total: 500_000, abilities: [{ name: "Fire Nova", total: 300_000 }, { name: "Melee", total: 200_000 }] }, { name: "Nix", id: 11, total: 200_000, abilities: [{ name: "Fire Nova", total: 150_000 }] }] } };
    case "Buffs": return { data: { auras: [{ name: "Flask of the Titans", totalUptime: 240_000, totalUses: 1 }, { name: "Power Word: Fortitude", totalUptime: 250_000, totalUses: 1 }] } };
    case "Interrupts": return entries([["Nix", 3]]);
    case "Dispels": return { data: { entries: [] } };
    default: return { data: { entries: [] } };
  }
}

export const RANKINGS = { data: [{ roles: { dps: { characters: [{ name: "Nix", rankPercent: 91.2, amount: 4_800, spec: "Fire" }] }, healers: { characters: [{ name: "Hesper", rankPercent: 64, amount: 3_900, spec: "Holy" }] } } }] };

export type Handler = (variables: Readonly<Record<string, Json>>, call: number) => Json | Response;

const bodySchema = Schema.Struct({ operationName: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed("Query"))), query: Schema.optional(Schema.String), variables: Schema.Record(Schema.String, Schema.Json) });

export interface Call {
  readonly operation: string;
  readonly variables: Readonly<Record<string, Json>>;
  readonly query: string;
}

export class FakeWcl {
  public readonly calls: Call[] = [];
  public tokenCalls = 0;
  public tokenReply: (call: number) => Response = call => Response.json({ access_token: `token-${call}`, token_type: "bearer", expires_in: 31_104_000 });
  public readonly authorizations: (string | null)[] = [];
  public readonly unexpected: string[] = [];
  public clock: number | null = null;
  private readonly handlers = new Map<string, Handler>();
  private readonly counts = new Map<string, number>();

  public on(operation: string, handler: Handler): this {
    this.handlers.set(operation, handler);

    return this;
  }

  public standard(code = CODE): this {
    return this
      .on("ReportFights", variables => variables["code"] === code ? { reportData: { report: reportBody(code) }, rateLimitData: QUOTA } : { reportData: { report: null }, rateLimitData: QUOTA })
      .on("FightTable", variables => ({ reportData: { report: { table: tableBody(String(variables["kind"]), Number(variables["fight"])) } }, rateLimitData: QUOTA }))
      .on("FightParses", () => ({ reportData: { report: { rankings: RANKINGS } }, rateLimitData: QUOTA }));
  }

  public count(operation: string): number {
    return this.calls.filter(call => call.operation === operation).length;
  }

  public readonly fetch: typeof fetch = async (input, init) => {
    const url = String(input);

    if (url === "https://www.warcraftlogs.com/oauth/token") {
      this.tokenCalls += 1;
      this.authorizations.push(new Headers(init?.headers).get("authorization"));

      return this.tokenReply(this.tokenCalls);
    }

    if (url !== "https://www.warcraftlogs.com/api/v2/client") {
      this.unexpected.push(url);

      throw new Error(`Unexpected outbound call to ${url}`);
    }

    this.authorizations.push(new Headers(init?.headers).get("authorization"));
    const body = Schema.decodeUnknownSync(bodySchema)(JSON.parse(String(init?.body)));
    const handler = this.handlers.get(body.operationName);

    if (handler === undefined) {
      this.unexpected.push(body.operationName);

      throw new Error(`Unexpected GraphQL operation ${body.operationName}`);
    }

    this.calls.push({ operation: body.operationName, variables: body.variables, query: body.query ?? "" });
    const count = (this.counts.get(body.operationName) ?? 0) + 1;
    this.counts.set(body.operationName, count);
    const answer = handler(body.variables, count);

    return answer instanceof Response ? answer : Response.json({ data: answer });
  };
}

export function strictThis(inner: typeof fetch): typeof fetch {
  async function transport(this: typeof globalThis | undefined, input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> {
    if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");

    return inner(input, init);
  }

  return transport;
}

export const NO_CALLS: typeof fetch = async input => { throw new Error(`Unexpected outbound call to ${String(input)}`); };

export interface Fixture {
  readonly database: DatabaseSync;
  readonly db: ReturnType<typeof openMigratedDatabase>["d1"];
}

export function fixture(): Fixture {
  const { database, d1 } = openMigratedDatabase();

  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (?, ?, ?, ?, 20, 'done')").run(RAID.id, RAID.starts_at, RAID.ends_at, RAID.instance);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('400000000000000001', 'Officer', 'officer', '[]', '2026-09-01T00:00:00Z')").run();
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('400000000000000002', 'Member', 'raider', '[]', '2026-09-01T00:00:00Z')").run();

  return { database, db: d1 };
}

export const OFFICER_ID = "400000000000000001";

export const MEMBER_ID = "400000000000000002";

export const LEFT_ID = "400000000000000003";

export function addLeftMember(database: Fixture["database"]): void {
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, 'Gone', 'raider', '[]', '2026-09-01T00:00:00Z', '2026-12-01T00:00:00Z')").run(LEFT_ID);
}

export function guildReports(reports: Json[], hasMore = false) {
  return { reportData: { reports: { has_more_pages: hasMore, data: reports } }, rateLimitData: QUOTA };
}

export function searchHit(code: string, options: { readonly guild?: number; readonly start?: number; readonly end?: number; readonly tag?: string | undefined; readonly clock?: number | null } = {}) {
  return { code, title: "Hyjal night", startTime: options.start ?? REPORT_START, endTime: Math.min(options.end ?? REPORT_END, options.clock ?? Number.POSITIVE_INFINITY), guild: { id: options.guild ?? GUILD }, guildTag: options.tag === undefined ? null : { id: 91, name: options.tag }, zone: { name: "Hyjal Summit" } };
}

export function livePull(f: Fixture, code: string, fight: number, state: string, raid = 1): void {
  f.database.prepare("INSERT INTO live_pulls (report_code, fight, raid_id, boss, pull_number, state, created_at, updated_at) VALUES (?, ?, ?, 'Rage Winterchill', 1, ?, ?, ?)").run(code, fight, raid, state, NOW, NOW);
}

export function testWclTools(
  env: LogToolEnv,
  transport: DiscordFetch<BotOperation>,
  context: Omit<Parameters<typeof warcraftLogsTools>[2], "runtime">,
) {
  return warcraftLogsTools(env, transport, { ...context, runtime: () => wclRuntime(env, transport, context.now) });
}

export function testWclOfficerTools(
  env: LogToolEnv,
  transport: DiscordFetch<BotOperation>,
  context: Omit<Parameters<typeof warcraftLogsOfficerTools>[2], "linkReport" | "configured" | "livePulls">,
) {
  return warcraftLogsOfficerTools(env, transport, {
    ...context,
    linkReport: linkRaidReport,
    configured: () => Effect.succeed(true),
    livePulls: { enabled: livePullsEnabled, set: enabled => setLivePulls(enabled, context.requester, context.now) },
  });
}

export function testWclSearchTools(
  env: LogToolEnv,
  transport: DiscordFetch<BotOperation>,
  context: Omit<Parameters<typeof warcraftLogsSearchTools>[2], "runtime">,
) {
  return warcraftLogsSearchTools(env, transport, { ...context, runtime: () => wclRuntime(env, transport, context.now) });
}
