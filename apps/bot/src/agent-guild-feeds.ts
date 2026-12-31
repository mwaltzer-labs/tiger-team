import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { chatTool } from "./capabilities/chat-tool.ts";
import {
  GuildFeedsReads,
  guildBankStockAction,
  guildBountiesAction,
  raidLockoutsAction,
  type GuildBankStockRead,
  type RaidLockoutsRead,
} from "./capabilities/guild-feeds.ts";
import { parseStoredBankStock, parseStoredLockoutSharing, SHARED_GUILD_BANK_KEY } from "./domain/addon-feed-schemas.ts";
import type { BotOperation } from "./operation-layer.ts";
import { BountyStore } from "./stores/bounty-store.ts";
import type { D1Failed } from "./stores/d1.ts";
import { MemberKeyStore, type ConfirmedIdentity, type ConfirmedSettingsLimits } from "./stores/member-key-store.ts";
import type { SettingEntry } from "./stores/settings-store.ts";

const BANK_ITEM_LIMIT = 20;

const RAID_LOCKOUT_LIMIT = 10;

function aggregateBankStock(
  confirmed: readonly ConfirmedIdentity[],
  settings: readonly SettingEntry[],
  settingsTruncated: boolean,
  itemId: number | undefined,
): GuildBankStockRead {
  const totals = new Map<number, number>();
  let banks = 0;

  const sharedSlot = settings.find(slot => slot.key === SHARED_GUILD_BANK_KEY);

  if (sharedSlot !== undefined) {
    const shared = parseStoredBankStock(sharedSlot.value);

    if (Option.isNone(shared)) {
      return {
        status: "ok",
        items: [],
        banks: 0,
        truncated: false,
        incomplete: false,
      };
    }

    banks = 1;

    for (const reagent of shared.value.reagents) {
      if (itemId !== undefined && reagent.item_id !== itemId) continue;
      totals.set(reagent.item_id, (totals.get(reagent.item_id) ?? 0) + reagent.count);
    }
  } else {
    const officersBySlot = new Map<string, ConfirmedIdentity>();

    for (const row of confirmed) {
      if (row.officer === 1) officersBySlot.set(`qm:bank:${row.member_id}:${row.id}`, row);
    }

    for (const slot of settings) {
      const owner = officersBySlot.get(slot.key);

      if (owner === undefined) continue;
      const saved = parseStoredBankStock(slot.value);

      if (Option.isNone(saved) || owner.name !== saved.value.character) continue;
      banks += 1;

      for (const reagent of saved.value.reagents) {
        if (itemId !== undefined && reagent.item_id !== itemId) continue;
        totals.set(reagent.item_id, (totals.get(reagent.item_id) ?? 0) + reagent.count);
      }
    }
  }

  const sorted = [...totals.entries()]
    .sort(([left], [right]) => left - right)
    .map(([id, count]) => ({ item_id: id, count }));

  return {
    status: "ok",
    items: sorted.slice(0, BANK_ITEM_LIMIT),
    banks,
    truncated: sorted.length > BANK_ITEM_LIMIT,
    incomplete: sharedSlot !== undefined ? false : settingsTruncated,
  };
}

function projectRaidLockouts(
  confirmed: readonly ConfirmedIdentity[],
  settings: readonly SettingEntry[],
  settingsTruncated: boolean,
  scope: "mine" | "guild",
  requester: string,
  nowSeconds: number,
): RaidLockoutsRead {
  const saved = new Map(settings.map(entry => [entry.key, entry.value]));

  const active: {
    readonly character: string;
    readonly instance: string;
    readonly reset_at: number;
    readonly max_players: number;
    readonly bosses_killed: number;
  }[] = [];

  for (const row of confirmed) {
    if (scope === "mine" && row.member_id !== requester) continue;
    const raw = saved.get(`qm:lockouts:${row.member_id}:${row.id}`);

    if (raw === undefined) continue;
    const parsed = parseStoredLockoutSharing(raw);

    if (Option.isNone(parsed) || !parsed.value.shared || parsed.value.character_name !== row.name) continue;

    for (const lock of parsed.value.lockouts) {
      if (lock.reset_at <= nowSeconds) continue;
      active.push({
        character: row.name,
        instance: lock.instance_name,
        reset_at: lock.reset_at,
        max_players: lock.max_players,
        bosses_killed: lock.killed_bosses.length,
      });
    }
  }

  active.sort((left, right) =>
    left.reset_at - right.reset_at
    || left.instance.localeCompare(right.instance)
    || left.character.localeCompare(right.character),
  );

  return {
    status: "ok",
    scope,
    lockouts: active.slice(0, RAID_LOCKOUT_LIMIT),
    truncated: active.length > RAID_LOCKOUT_LIMIT || settingsTruncated,
  };
}

export function guildFeedTools(
  requester: string,
  now: string,
  limits?: ConfirmedSettingsLimits,
): ReadOnlyTextTool<Error | D1Failed, BotOperation>[] {
  const services = Context.make(GuildFeedsReads, {
    readBounties: () => Effect.flatMap(BountyStore, store => store.readAgentBoard(requester)),
    readBankStock: itemId => Effect.flatMap(MemberKeyStore, store =>
      Effect.map(store.readConfirmedSettings({ kind: "bank", memberId: requester }, limits), result =>
        result.status === "not_member"
          ? result
          : aggregateBankStock(result.confirmed, result.settings, result.settingsTruncated, itemId),
      ),
    ),
    readRaidLockouts: scope => Effect.suspend(() => {
      const nowSeconds = Date.parse(now) / 1000;

      if (!Number.isFinite(nowSeconds)) {
        return Effect.die(new Error("Raid lockouts request time must be a valid timestamp."));
      }

      const query = scope === "mine"
        ? { kind: "my_lockouts" as const, memberId: requester }
        : { kind: "guild_lockouts" as const, memberId: requester };

      return Effect.flatMap(MemberKeyStore, store =>
        Effect.map(store.readConfirmedSettings(query, limits), result =>
          result.status === "not_member"
            ? result
            : projectRaidLockouts(result.confirmed, result.settings, result.settingsTruncated, scope, requester, nowSeconds),
        ),
      );
    }),
  });

  return [
    chatTool(guildBountiesAction, services),
    chatTool(guildBankStockAction, services),
    chatTool(raidLockoutsAction, services),
  ];
}
