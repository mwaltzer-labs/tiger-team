import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import { groupBy } from "effect/Array";
import * as Schema from "effect/Schema";
import type { DiscordFetch } from "@tiger/core/discord";
import { positiveInt, strictFields } from "@tiger/core/schema";
import type { AddonServicesEnv } from "./addon-api.ts";
import { reagents } from "./capabilities/addon-reagents.ts";
import { refusal, reply } from "./addon-http.ts";
import { escapeWowText } from "./addon-strategies.ts";
import { changeBountyGoal, claimBounty, finishBounty, type BountyEnv } from "./bounty-board.ts";
import { parseBankStock, parseStoredBankStock, SHARED_GUILD_BANK_KEY } from "./domain/addon-feed-schemas.ts";
import { isServingOfficer } from "./domain/members.ts";
import { commandId, runAddonCommand } from "./addon-command.ts";
import type { AddonClaim } from "./stores/addon-calendar-store.ts";
import type { AddonJson } from "./stores/addon-wire.ts";
import { BountyStore } from "./stores/bounty-store.ts";
import { CraftStore } from "./stores/craft-store.ts";
import { MemberCommandStore } from "./stores/member-command-store.ts";
import { MemberKeyStore, type ConfirmedCharacter } from "./stores/member-key-store.ts";
import { PreparationStore } from "./stores/preparation-store.ts";
import { SettingsStore } from "./stores/settings-store.ts";

const label = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(60), Schema.isPattern(/^[^\p{Cc}]+$/u));

const parseSpec = Schema.decodeUnknownOption(Schema.Struct({
  op: Schema.Literal("set_my_character_spec"), command_id: commandId, character_id: positiveInt, version: commandId, spec: label, role: Schema.optionalKey(label),
}), strictFields);

const parseReady = Schema.decodeUnknownOption(Schema.Struct({
  op: Schema.Literal("mark_boss_ready"), command_id: commandId, raid_id: positiveInt, boss: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
}), strictFields);

const bountyCommand = Schema.Union([
  Schema.Struct({ op: Schema.Literal("add_goal"), command_id: commandId, goal: label }),
  Schema.Struct({ op: Schema.Literal("clear_goal"), command_id: commandId }),
  Schema.Struct({ op: Schema.Literal("claim_spot"), command_id: commandId, run_id: commandId, role: Schema.Literals(["tank", "healer"]) }),
  Schema.Struct({ op: Schema.Literal("complete_run"), command_id: commandId, run_id: commandId }),
]);

const parseBounty = Schema.decodeUnknownOption(bountyCommand, strictFields);

export function changeSpec(member: string, body: AddonJson, now: string) {
  return Effect.gen(function* () {
    const parsed = parseSpec(body);

    if (Option.isNone(parsed)) return refusal("bad_request", 400);
    const input = parsed.value;
    const store = yield* MemberCommandStore;
    const actor = { member_id: member };
    const list = yield* store.characterList(actor);

    if (!list?.characters.some(row => row.id === input.character_id && row.isMain)) return refusal("not_owned", 403);

    const result = yield* store.characterSpecSet(actor, {
      characterId: input.character_id, spec: input.spec, role: input.role, expectedVersion: input.version, now,
      call: { requestId: `addon-spec:${member}`, callId: input.command_id, arguments: JSON.stringify(input) },
    });

    return result.outcome === "updated" || result.outcome === "unchanged" ? reply({ ok: true, outcome: result.outcome }) : refusal(result.outcome, 409);
  });
}

export function bossReady(member: string, body: AddonJson, now: string) {
  return Effect.gen(function* () {
    const parsed = parseReady(body);

    if (Option.isNone(parsed)) return refusal("bad_request", 400);
    const input = parsed.value;
    const store = yield* PreparationStore;
    const assigned = yield* store.addonDuties(member, now);
    const duty = assigned.find(row => row.raid_id === input.raid_id && escapeWowText(row.boss) === input.boss);

    if (duty === undefined) return refusal("not_assigned", 403);
    const result = yield* store.markReady({ member_id: member }, input.raid_id, duty.boss, now, member);

    return result === "ok" || result === "duplicate" ? reply({ ok: true }) : refusal("not_assigned", 403);
  });
}

export function guildBank(snapshot?: readonly ConfirmedCharacter[]) {
  return Effect.gen(function* () {
    const [rows, slots] = yield* Effect.all([
      snapshot !== undefined ? Effect.succeed(snapshot) : Effect.flatMap(MemberKeyStore, store => store.confirmedCharacters()),
      Effect.flatMap(SettingsStore, store => store.listByPrefix("qm:bank:")),
    ], { concurrency: "unbounded" });

    const sharedSlot = slots.find(slot => slot.key === SHARED_GUILD_BANK_KEY);

    if (sharedSlot !== undefined) {
      const saved = parseStoredBankStock(sharedSlot.value);

      return Option.isSome(saved)
        ? { banks: [{ character: "Guild Bank", reagents: saved.value.reagents }] }
        : { banks: [] };
    }

    const officersBySlot = new Map<string, ConfirmedCharacter>();

    for (const row of rows) {
      if (row.officer === 1) officersBySlot.set(`qm:bank:${row.member_id}:${row.id}`, row);
    }

    const banks: { readonly character: string; readonly reagents: readonly { readonly item_id: number; readonly count: number }[] }[] = [];

    for (const slot of slots) {
      const owner = officersBySlot.get(slot.key);

      if (owner === undefined) continue;
      const saved = parseStoredBankStock(slot.value);

      if (Option.isSome(saved) && owner.name === saved.value.character) {
        banks.push({ character: escapeWowText(owner.name), reagents: saved.value.reagents });
      }
    }

    return { banks: banks.sort((a, b) => a.character.localeCompare(b.character)) };
  });
}

export function deposit(member: string, body: AddonJson, now: string) {
  return Effect.gen(function* () {
    if (!(yield* isServingOfficer(member))) return refusal("not_allowed", 403);
    const parsed = parseBankStock(body);

    if (Option.isNone(parsed)) return refusal("bad_request", 400);
    const roster = yield* (yield* MemberKeyStore).confirmedCharacters(now);
    const bank = roster.find(row => row.officer === 1 && row.member_id === member && row.name === parsed.value.character);

    if (bank === undefined) return refusal("not_owned", 403);

    if (parsed.value.source === "vault") {
      const settings = yield* SettingsStore;
      const existingRaw = yield* settings.read(SHARED_GUILD_BANK_KEY);
      const existing = existingRaw === null ? Option.none() : parseStoredBankStock(existingRaw);

      if (
        Option.isSome(existing)
        && existing.value.scanned_at !== undefined
        && (parsed.value.scanned_at === undefined || parsed.value.scanned_at < existing.value.scanned_at)
      ) {
        return reply({ ok: true });
      }

      yield* settings.upsertByActor(SHARED_GUILD_BANK_KEY, JSON.stringify(parsed.value), now, member);

      return reply({ ok: true });
    }

    const allowed = new Set(reagents);
    const recipes = yield* (yield* CraftStore).listRecipeReagents(null);

    for (const recipe of recipes) {
      for (const line of recipe.reagents) {
        if (line.item_id !== undefined) allowed.add(line.item_id);
      }
    }

    if (parsed.value.reagents.some(row => !allowed.has(row.item_id))) return refusal("not_reagent", 400);
    yield* (yield* SettingsStore).upsertByActor(`qm:bank:${member}:${bank.id}`, JSON.stringify(parsed.value), now, member);

    return reply({ ok: true });
  });
}

export function bounties(member: string, snapshot?: readonly ConfirmedCharacter[]) {
  return Effect.gen(function* () {
    const [board, roster] = yield* Effect.all([
      Effect.flatMap(BountyStore, store => store.readBoard(member)),
      snapshot !== undefined ? Effect.succeed(snapshot) : Effect.flatMap(MemberKeyStore, store => store.confirmedCharacters()),
    ], { concurrency: "unbounded" });

    const { runs, waiting, mine, participants } = board;
    const names = new Map<string, string>();

    for (const row of roster) {
      if (row.is_main === 1) names.set(row.member_id, escapeWowText(row.name));
    }

    const groups = groupBy(participants, row => row.run_id);

    return {
      runs: runs.map(run => {
        const people = groups[run.id] ?? [];

        return {
          run_id: escapeWowText(run.id), label: escapeWowText(run.label), recruits: run.recruits,
          tank: people.some(row => row.role === "tank"), healer: people.some(row => row.role === "healer"),
          my_role: people.find(row => row.member_id === member)?.role ?? null,
          participants: people.flatMap(row => {
            const name = names.get(row.member_id);

            return name === undefined ? [] : [{ name, role: row.role }];
          }),
          goals: people.flatMap(row => row.role === "recruit" && row.goal !== null ? [escapeWowText(row.goal)] : []),
        };
      }),
      waiting: waiting.flatMap(row => {
        const name = names.get(row.member_id);

        return name === undefined ? [] : [{ name, goal: escapeWowText(row.label) }];
      }),
      goals: waiting.map(row => escapeWowText(row.label)), my_goals: mine.map(row => escapeWowText(row.label)),
    };
  });
}

function applyBounty(env: BountyEnv, member: string, command: typeof bountyCommand.Type, discord: DiscordFetch, now: string, claim: AddonClaim) {
  return Match.value(command).pipe(
    Match.when({ op: "add_goal" }, input => changeBountyGoal(env, member, input.goal, discord, now, claim)),
    Match.when({ op: "clear_goal" }, () => changeBountyGoal(env, member, null, discord, now, claim)),
    Match.when({ op: "claim_spot" }, input => claimBounty(env, member, input.run_id, input.role, discord, now, claim)),
    Match.when({ op: "complete_run" }, input => finishBounty(env, member, input.run_id, discord, now, claim)),
    Match.exhaustive,
  );
}

export function bountyAction(env: AddonServicesEnv, member: string, body: AddonJson, discord: DiscordFetch, now: string) {
  return Effect.gen(function* () {
    const parsed = parseBounty(body);

    if (Option.isNone(parsed)) return refusal("bad_request", 400);

    if (!env.DISCORD_BOT_TOKEN || !env.FORM_SECRET || !env.DISCORD_LFG_CHANNEL_ID) return refusal("retryable", 503);
    const command = parsed.value;
    const access = { ...env, DISCORD_BOT_TOKEN: env.DISCORD_BOT_TOKEN, FORM_SECRET: env.FORM_SECRET };

    return yield* runAddonCommand(member, `bounty:${command.command_id}`, command.op, command, now,
      claim => applyBounty(access, member, command, discord, now, claim));
  });
}
