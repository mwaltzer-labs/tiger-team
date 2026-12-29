import { sha256Hex } from "@tiger/core/crypto";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ADDON_NAME_LIMITS, RESIST_SCHOOLS, type BossStrategy } from "@tiger/core/boss-strategy";
import { strictFields } from "@tiger/core/schema";
import { given } from "./capabilities/given.ts";
import { bearer, clientAddress, limited, refusal, replyWithRevision } from "./addon-http.ts";
import { reportDefect } from "./background-failures.ts";
import { authenticateAddonUpdateKey, countAddonAddress, countAddonMember } from "./domain/addon-sync.ts";
import { AddonSyncStore } from "./stores/addon-sync-store.ts";
import { PreparationStore } from "./stores/preparation-store.ts";
import { checkMacro } from "./wow-macro.ts";
import { D1Failed, tryD1 } from "./stores/d1.ts";
import { StrategyAccessStore } from "./stores/strategy-access-store.ts";
import { StrategyStore, mapStrategyError } from "./stores/strategy-store.ts";
import { readRosterNames, strategyNames, type StrategyNames } from "./strategy-names.ts";

const REPLY_SCHEMA_VERSION = 1;

const ONE_NIGHT = "wednesday";

const ONE_NIGHT_LABEL = "All raids";

const text = Schema.String;

const replySchema = Schema.Struct({
  schema: Schema.Literal(REPLY_SCHEMA_VERSION),
  revision: Schema.String.check(Schema.isPattern(/^s1-[0-9a-f]{64}$/u)),
  nights: Schema.Tuple([Schema.Struct({ key: Schema.Literal(ONE_NIGHT), label: text })]),
  my_nights: Schema.Tuple([]),
  strategies: Schema.Array(Schema.Struct({
    id: Schema.Int,
    night: Schema.Literal(ONE_NIGHT),
    boss: text,
    boss_key: text,
    summary: Schema.optional(text),
    phases: Schema.Array(Schema.Struct({ name: text, lines: Schema.Array(text) })),
    cooldowns: Schema.Array(Schema.Struct({ when: text, player: text, ability: text, note: Schema.optional(text) })),
    pull_check: Schema.Struct({
      buffs: Schema.Array(text),
      consumables: Schema.Array(text),
      consumable_ids: Schema.optional(Schema.Array(Schema.Struct({ name: text, item_id: Schema.Int, aura_spell_id: Schema.optional(Schema.Int) }))),
      resistances: Schema.Array(Schema.Struct({ school: Schema.Literals(RESIST_SCHOOLS), min: Schema.Int })),
      min_durability_pct: Schema.optional(Schema.Int),
    }),
    confirmed_at: text,
  })),
});

const decodeReply = Schema.decodeUnknownSync(replySchema, strictFields);

type StrategyReply = typeof replySchema.Type;

const WOW_ESCAPE_PATTERN = /[\p{Cc}|]/u;

export function escapeWowText(value: string): string {
  return WOW_ESCAPE_PATTERN.test(value) ? value.replaceAll(/\p{Cc}/gu, "").replaceAll("|", "||") : value;
}

type AddonStrategy = StrategyReply["strategies"][number];

const UTF8_ENCODER = new TextEncoder();

const utf8Bytes = (value: string): number => UTF8_ENCODER.encode(value).length;

function addonStrategy(id: number, bossKeyValue: string, confirmedAt: string, strategy: BossStrategy, names: StrategyNames): AddonStrategy {
  const check = strategy.pull_check;
  const limits = ADDON_NAME_LIMITS;
  const inSummary = (value: string): string => names.expand(value, expanded => expanded.length <= limits.summary);
  const inLine = (value: string): string => names.expand(value, expanded => expanded.length <= limits.line);
  const asOwner = (value: string): string => names.expand(value, expanded => expanded.length <= limits.player && utf8Bytes(expanded) <= limits.playerBytes);

  const pull = {
    buffs: check.buffs.map(escapeWowText),
    consumables: check.consumables.map(escapeWowText),
    resistances: check.resistances.map(item => ({ school: item.school, min: item.min })),
    ...given({ min_durability_pct: check.min_durability_pct }),
  };

  return {
    id,
    night: ONE_NIGHT,
    boss: escapeWowText(strategy.boss),
    boss_key: escapeWowText(bossKeyValue),
    phases: strategy.phases.map(phase => ({ name: escapeWowText(phase.name), lines: phase.lines.map(line => escapeWowText(inLine(line))) })),
    cooldowns: strategy.cooldowns.map(cooldown => ({
      when: escapeWowText(cooldown.when), player: escapeWowText(asOwner(cooldown.player)), ability: escapeWowText(cooldown.ability),
      ...given({ note: cooldown.note === undefined ? undefined : escapeWowText(cooldown.note) }),
    })),
    pull_check: check.consumable_ids === undefined ? pull : {
      ...pull,
      consumable_ids: check.consumable_ids.map(entry => ({
        name: escapeWowText(entry.name), item_id: entry.item_id, ...given({ aura_spell_id: entry.aura_spell_id }),
      })),
    },
    confirmed_at: confirmedAt,
    ...given({ summary: strategy.summary === undefined ? undefined : escapeWowText(inSummary(strategy.summary)) }),
  };
}

export type StrategyReplyStores = StrategyAccessStore | StrategyStore;

export function buildStrategyReply(): Effect.Effect<StrategyReply, D1Failed, StrategyReplyStores> {
  return Effect.gen(function* () {
    const [records, rosterNames] = yield* Effect.all([
      Effect.flatMap(StrategyStore, store => store.listLive()).pipe(Effect.mapError(mapStrategyError)),
      readRosterNames(),
    ], { concurrency: "unbounded" });

    const names = strategyNames(rosterNames);
    const nights = [{ key: ONE_NIGHT, label: ONE_NIGHT_LABEL }] as const;
    const strategies = records.map(record => addonStrategy(record.id, record.boss_key, record.decided_at ?? record.created_at, record.strategy, names));
    const content = { schema: REPLY_SCHEMA_VERSION, nights, my_nights: [], strategies } as const;
    const digest = yield* Effect.tryPromise({ try: () => sha256Hex(JSON.stringify(content)), catch: cause => new D1Failed({ operation: "addon-strategies.sha256Hex", cause }) });
    const revision = `s1-${digest}`;

    return yield* Effect.try({
      try: () => decodeReply({ schema: REPLY_SCHEMA_VERSION, revision, nights, my_nights: [], strategies }),
      catch: cause => new D1Failed({ operation: "addon-strategies.decodeReply", cause }),
    });
  });
}

const assignments = [
  ["tanks", /\btanks?\b/iu],
  ["interrupts", /\b(?:interrupts?|kicks?)\b/iu],
  ["dispels", /\b(?:dispels?|cleanse|purge)\b/iu],
  ["control", /\b(?:control|cc|sheep|banish)\b/iu],
  ["healing_cover", /\bheal(?:s|ing|er)?(?:_cover)?\b/iu],
] as const;

type Duty = typeof assignments[number][0];

const dutySpells: Record<Duty, ReadonlyMap<string, string>> = {
  tanks: new Map([["warrior", "Taunt"], ["druid", "Growl"]]),
  interrupts: new Map([["paladin", "Rebuke"], ["warrior", "Pummel"], ["rogue", "Kick"], ["mage", "Counterspell"], ["shaman", "Earth Shock"], ["druid", "Skull Bash"]]),
  dispels: new Map([["shaman", "Purge"], ["priest", "Dispel Magic"], ["paladin", "Cleanse"], ["druid", "Remove Curse"], ["mage", "Remove Lesser Curse"]]),
  control: new Map([["mage", "Polymorph"], ["warlock", "Banish"], ["priest", "Shackle Undead"], ["rogue", "Blind"]]),
  healing_cover: new Map([["priest", "Flash Heal"], ["druid", "Healing Touch"], ["shaman", "Healing Wave"], ["paladin", "Flash of Light"]]),
};

function dutyMacro(categories: readonly Duty[], className: string | null, position: string) {
  for (const duty of categories) {
    const spell = dutySpells[duty].get(className?.toLowerCase() ?? "");

    if (spell === undefined) continue;
    const target = duty === "healing_cover" || (duty === "dispels" && spell !== "Purge") ? "[@mouseover,help,nodead][help,nodead]" : "[@focus,harm,nodead][harm,nodead]";

    return `#showtooltip\n/cast ${target} ${spell}`;
  }

  return `/raid Ready for ${position} ${categories.join(", ").replaceAll("_", " ") || "duty"}.`;
}

export function memberStrategies(member: string, now: string) {
  return Effect.gen(function* () {
    const [reply, rows] = yield* Effect.all([
      buildStrategyReply(),
      Effect.flatMap(PreparationStore, store => store.addonDuties(member, now)),
    ], { concurrency: "unbounded" });

    const duties = yield* Effect.forEach(rows, row => Effect.gen(function* () {
      const text = escapeWowText(row.role_text ?? "");
      const categories = assignments.flatMap(([category, pattern]) => pattern.test(text) ? [category] : []);
      const position = /\bback[ -]?up\b/iu.test(text) ? "backup" : "primary";
      const macro = dutyMacro(categories, row.class, position);
      const report = yield* tryD1("addon.duty.macro", () => checkMacro(macro, async () => null));

      return { raid_id: row.raid_id, boss: escapeWowText(row.boss), text, categories, position, marked_ready: row.read_at !== null, macro: report.ok && report.names.every(name => name.found) ? macro : null };
    }));

    const digest = yield* tryD1("addon.duty.revision", () => sha256Hex(JSON.stringify([reply.revision, duties])));

    return { ...reply, duties, revision: `s1-${digest}` };
  });
}

export function handleStrategiesRequest(request: Request, now: string) {
  return Effect.gen(function* () {
    const addressRetry = yield* countAddonAddress("strategy", clientAddress(request), now);

    if (addressRetry !== null) return limited(addressRetry);
    const key = bearer(request);
    const member = key === null ? null : yield* authenticateAddonUpdateKey(key, now);

    if (member === null) return refusal("unauthorized", 401);
    const memberRetry = yield* countAddonMember("strategy", member.memberId, now);

    if (memberRetry !== null) return limited(memberRetry);
    const body = yield* memberStrategies(member.memberId, now);

    if ((yield* (yield* AddonSyncStore).readUpdateKey(member.keyHash))?.member_id !== member.memberId) return refusal("unauthorized", 401);

    return replyWithRevision(request, body, body.revision);
  }).pipe(Effect.catchCause(cause => Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.map(reportDefect("addon_strategies_request", cause), () =>
    Response.json({ error: "retryable" }, { status: 503, headers: { "Cache-Control": "private, no-store" } }),
  )));
}
