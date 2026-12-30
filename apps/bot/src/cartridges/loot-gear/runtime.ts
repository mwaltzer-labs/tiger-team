import type { DiscordFetch } from "@tiger/core/discord";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { Hex } from "effect/encoding";
import { settleRaidsNow } from "../../addon-api.ts";
import { ADDON_LINK_REFUSAL, assignHeldEvents, heldReply, linkReply, unlinkReply } from "../../addon-ops.ts";
import { downloadFor, PLATFORMS, PLATFORM_LABELS, readManifest, type Manifest } from "../../addon-manifest.ts";
import { sendDirectMessage } from "../../discord-rest.ts";
import { callKeyOf, heldViewer, pickRaid } from "../../agent-parity-shared.ts";
import type { RequestEnv } from "../../bot-requests.ts";
import { chatTool } from "../../capabilities/chat-tool.ts";
import { RequestTime } from "../../capabilities/contract.ts";
import {
  DEFAULT_LEGENDARY_CHAIN,
  LegendaryMember,
  LegendaryOfficer,
  LegendaryReads,
  legendaryChainsAction,
  manageLegendaryChainAction,
  myLegendaryAction,
} from "../../capabilities/legendary.ts";
import type { Build, Builds } from "../../capabilities/loot-contracts.ts";
import {
  AddonDownloads,
  AddonGuide,
  AttendanceBook,
  bisList,
  GearLists,
  LootBook,
  LootCaller,
  LootStanding,
  lootAddonDownloads,
  lootGuide,
  lootHistory,
  lootItem,
  lootStandings,
  myAttendance,
  myLoot,
  myLootIncidents,
  prizedLootList,
  type GuildLootFilter,
  type GuildLootRead,
  type LootIncidents,
  type LootServices,
} from "../../capabilities/loot.ts";
import { LootAddon, OfficerUploadStatusReads, manageLootAddonAction, myAddonUploadsAction, type LootAddonJobs } from "../../capabilities/officer-loot-addon.ts";
import {
  lootIncidentsAction,
  manageLootIncidentAction,
  OfficerIncidentCall,
  OfficerIncidentReads,
  OfficerIncidentWrites,
} from "../../capabilities/officer-loot-incidents.ts";
import {
  listLootItemsAction,
  LootAward,
  LootItemReads,
  LootItemReview,
  LootSeason,
  recordLootAwardAction,
  reviewLootItemsAction,
  startLootSeasonAction,
  type LootItemReviewJobs,
  type SaveAwardInput,
} from "../../capabilities/officer-loot.ts";
import type { Call } from "../../capabilities/tool-call.ts";
import type { CartridgeRuntimeRequest } from "../../cartridges-runtime.ts";
import { heldEvents, issueLinkCode, mayInstallMember, maySyncMember, readAgentOfficerUploadStatus, recordLinkDelivery, revokeDevices } from "../../domain/addon-sync.ts";
import { containsText, since } from "../../domain/guild-record-filters.ts";
import { readLegendaryState, runLegendaryMemberAction } from "../../domain/legendary-actions.ts";
import { isServingOfficer } from "../../domain/members.ts";
import {
  checkSeasonItemRefs,
  currentSeason,
  lastAward,
  ledgerStandings,
  lootItems,
  mapItemSeason,
  memberIdByName,
  openingOrder,
  preview,
  prizedRevision,
  readMemberStanding,
  reviewLootItems,
  seasonAwards,
  seasons,
  startSeason,
} from "../../domain/quartermaster.ts";
import { readMemberAttendance } from "../../domain/raid-commands.ts";
import { gameNames } from "@tiger/core/game-name";
import { enqueueGearJob } from "../../gear-jobs.ts";
import { dieUnlessLeaseStop } from "../../lease-stop.ts";
import { legendaryOfficerAction, sendLegendaryNotices } from "../../legendary-ops.ts";
import { LOOT_GUIDE_ADDON_URL, LOOT_GUIDE_POLICY_URL, LOOT_GUIDE_SECTIONS } from "../../loot-guide-data.ts";
import {
  ambiguousItemText,
  itemLine,
  itemRef,
  labelsOf,
  MAP_REFUSALS,
  mapReply,
  notFoundText,
  prizedSaved,
  seasonReply,
  seasonShowReply,
  setPrizedByRef,
} from "../../loot-items-ops.ts";
import { copyLine, incidentLine, myLootIncidentsServices, RECORD_REFUSALS } from "../../loot-records-ops.ts";
import type { BotOperation } from "../../operation-layer.ts";
import { raidLabel } from "../../raid-label.ts";
import { D1Failed } from "../../stores/d1.ts";
import { GearStore, mapGearError } from "../../stores/gear-store.ts";
import { LootRecordsStore, mapLootRecordsError } from "../../stores/loot-records-store.ts";
import { LootViewStore } from "../../stores/loot-view-store.ts";
import { defineCartridgeRuntime } from "../types.ts";
import { lootGearCartridge, lootGearOfficerCartridge } from "./definition.ts";

export type LootGearEnv = Omit<RequestEnv, "DB">;

export type OfficerLootEnv = Parameters<typeof settleRaidsNow>[0] & Pick<RequestEnv, "DISCORD_CHIEF_OF_STAFF_CHANNEL_ID">;

export type OfficerLootAddonEnv = Pick<RequestEnv, "DISCORD_BOT_TOKEN"> & OfficerLootEnv;

const ASSET_BASE = "https://assets.local";

function buildList(builds: Manifest["uploader"], origin: string): Build[] {
  return PLATFORMS.flatMap(platform => {
    const asset = downloadFor(builds, platform);

    return asset === undefined ? [] : [{ system: PLATFORM_LABELS[platform], file: asset.path.slice("/downloads/".length), bytes: asset.size, url: `${origin}${asset.path}` }];
  });
}

const buildsOf = (set: Manifest["uploader"], origin: string): Builds => ({ version: set.version, builds: buildList(set, origin) });

function lootStandingService(memberId: string): LootStanding["Service"] {
  const actor = { member_id: memberId };

  return { read: at => readMemberStanding(actor, at) };
}

function readGuildLoot(input: GuildLootFilter): Effect.Effect<GuildLootRead, D1Failed, LootViewStore> {
  const window = since(input.now, input.days);
  const filter = containsText(input.query);

  return Effect.map(Effect.flatMap(LootViewStore, store => store.readGuildLoot(window, filter, input.limit)), ({ awards, drops }) => ({
    awards: awards.map(row => ({ ...row, ...gameNames(row.name, row.character) })),
    drops,
    note: awards.length === 0 && drops.length === 0
      ? (filter === null ? "No loot was awarded in this window." : "No loot matched that search in this window.")
      : undefined,
  }));
}

function readGearBis(actor: { readonly member_id: string }, spec: string | undefined) {
  if (actor.member_id.trim() === "") {
    return Effect.fail(new D1Failed({ operation: "gear.bis", cause: new Error("actor.member_id must not be empty") }));
  }

  return Effect.flatMap(GearStore, store => store.bis(actor, { spec })).pipe(
    Effect.mapError(mapGearError),
  );
}

function buildLootServices(env: LootGearEnv, context: { readonly requester: string; readonly now: string }, incidents: Context.Context<LootCaller | LootIncidents>): Context.Context<LootServices> {
  const { requester, now } = context;
  const actor = { member_id: requester };
  const origin = env.PUBLIC_SITE_ORIGIN ?? new URL(LOOT_GUIDE_ADDON_URL).origin;

  const book: LootBook["Service"] = {
    season: currentSeason(),
    preview: (item, at) => preview(requester, item, at),
    lastAward: item => lastAward(item),
    lists: (seasonId, at) => ledgerStandings(seasonId, at),
    memberByName: name => memberIdByName(name),
    awards: filter => seasonAwards(filter),
    prized: lootItems("prized"),
    guild: filter => readGuildLoot(filter),
  };

  const lists = { bis: (spec: string | undefined) => readGearBis(actor, spec) };

  const attendance: AttendanceBook["Service"] = {
    read: limit => readMemberAttendance(actor, limit),
  };

  const guide = { policyUrl: LOOT_GUIDE_POLICY_URL, addonUrl: LOOT_GUIDE_ADDON_URL, sections: LOOT_GUIDE_SECTIONS };

  const downloads = {
    mayInstall: mayInstallMember(requester),
    isOfficer: maySyncMember(requester),
    published: Effect.promise(async () => {
      const manifest = await readManifest(env, ASSET_BASE);

      return manifest === null ? null : { addonVersion: manifest.addon.version, installer: manifest.installer === undefined ? null : buildsOf(manifest.installer, origin), uploader: buildsOf(manifest.uploader, origin) };
    }),
    origin,
    page: LOOT_GUIDE_ADDON_URL,
  };

  return incidents.pipe(
    Context.add(LootBook, book),
    Context.add(LootStanding, lootStandingService(requester)),
    Context.add(GearLists, lists),
    Context.add(AttendanceBook, attendance),
    Context.add(AddonGuide, guide),
    Context.add(AddonDownloads, downloads),
    Context.add(RequestTime, { now }),
  );
}

export function lootGearTools(env: LootGearEnv, context: { readonly requester: string; readonly requestId: string; readonly now: string }): ReadOnlyTextTool<Error | D1Failed, BotOperation>[] {
  const { requester, requestId, now } = context;
  const incidents = myLootIncidentsServices(requester);
  const services = buildLootServices(env, { requester, now }, incidents);

  const legendaryReads = Context.make(LegendaryReads, {
    read: ({ raid, page, copy }) => readLegendaryState(requester, DEFAULT_LEGENDARY_CHAIN, raid, page, now, copy),
  });

  const legendaryMember = (call: Call) => Context.make(LegendaryMember, {
    callKey: callKeyOf(requestId, call),
    member: (input, key) => runLegendaryMemberAction({ memberId: requester, now, key }, DEFAULT_LEGENDARY_CHAIN, input),
  });

  return [
    chatTool(legendaryChainsAction, legendaryReads), chatTool(myLegendaryAction, legendaryMember),
    chatTool(myLoot, services), chatTool(lootItem, services), chatTool(lootStandings, services), chatTool(lootHistory, services), chatTool(prizedLootList, services),
    chatTool(lootGuide, services), chatTool(lootAddonDownloads, services), chatTool(bisList, services), chatTool(myAttendance, services), chatTool(myLootIncidents, services),
  ];
}

function officerCheck(requester: string) {
  return () => isServingOfficer(requester);
}

export function officerLootAccess(
  env: OfficerLootEnv,
  transport: DiscordFetch<BotOperation>,
  context: { readonly requester: string; readonly requestId: string; readonly channelId?: string | undefined; readonly now: string },
) {
  const { requester, requestId, now } = context;
  const actor = { member_id: requester };
  const officer = officerCheck(requester);
  const gearEnv = env.JOBS === undefined ? null : { JOBS: env.JOBS };

  const awardBase = {
    officer,
    raid: (id: number) => Effect.map(Effect.flatMap(heldViewer(env, requester, context.channelId, transport), viewer => pickRaid(now, id, "last", viewer)), raid =>
      raid === null ? null : { id: raid.id, status: raid.status, label: raidLabel(raid) }),
    save: (entry: SaveAwardInput) => Effect.gen(function* () {
      if (actor.member_id.trim() === "") return yield* Effect.die(new Error("actor.member_id must not be empty"));
      const result = yield* Effect.flatMap(GearStore, store => store.recordLoot(actor, { ...entry, now })).pipe(Effect.mapError(mapGearError));

      if (result.record !== null && result.created && gearEnv !== null) {
        if (result.reviewJobId !== null) yield* enqueueGearJob(gearEnv, result.reviewJobId, now);
      }

      return result;
    }),
  };

  const award = (call: Call) => Context.make(LootAward, { ...awardBase, callKey: callKeyOf(requestId, call) });

  const list = Context.make(LootItemReads, {
    officer,
    lootItems, seasons,
    words: { itemLine, seasonNames: labelsOf },
  });

  const reviewBase: Omit<LootItemReviewJobs, "callKey"> = {
    officer,
    setPrized: (item, prized, callKey) => Effect.map(setPrizedByRef(actor, item, prized, now, callKey), result => {
      if (result.outcome === "not_authorized") return { outcome: "not_authorized" } as const;

      if (result.outcome === "not_found") return { outcome: "not_found", text: notFoundText(item, prized) } as const;

      if (result.outcome === "ambiguous") return { outcome: "ambiguous", text: ambiguousItemText(result.ambiguous) } as const;

      return { outcome: "saved", revision: result.revision, text: prizedSaved(result.revision) } as const;
    }),
    lootItems, prizedRevision, seasons,
    checkSeasonRefs: (refs, callKey) => checkSeasonItemRefs(actor, refs, callKey),
    reviewLootItems: (reviews, callKey) => reviewLootItems(actor, reviews, now, callKey),
    mapItemSeason: input => mapItemSeason(actor, { ...input, now }),
    words: { itemRef, prizedSaved, ambiguousItem: ambiguousItemText, mapReply, mapRefusals: MAP_REFUSALS },
    settle: (raidIds, callKey) => settleRaidsNow(env, raidIds, now, callKey),
  };

  const review = (call: Call) => Context.make(LootItemReview, { ...reviewBase, callKey: callKeyOf(requestId, call) });

  const season = Context.make(LootSeason, {
    officer,
    seed: () => Effect.sync(() => Hex.encode(crypto.getRandomValues(new Uint8Array(16)))),
    start: (name, seed) => Effect.gen(function* () {
      const started = yield* startSeason(actor, { name, seed, now });
      const reply = seasonReply(started, name, seed, started.outcome === "ok" ? yield* openingOrder(name) : null);

      return { outcome: started.outcome, text: reply.text, from: started.outcome === "ok" ? started.value.from : null, members: started.outcome === "ok" ? [...started.value.orders.values()][0]?.length ?? 0 : 0 };
    }),
    reprint: show => Effect.map(openingOrder(), order => seasonShowReply(show, order)),
  });

  return { award, list, review, season };
}

export function officerLootAddonAccess(
  env: OfficerLootAddonEnv,
  transport: DiscordFetch<BotOperation>,
  context: { readonly requester: string; readonly requestId: string; readonly channelId?: string | undefined; readonly now: string },
) {
  const { requester, requestId, now } = context;
  const officer = officerCheck(requester);

  const addonBase: Omit<LootAddonJobs, "callKey"> = {
    officer,
    issueCode: key => Effect.map(issueLinkCode(requester, now, key), issued => {
      if (issued.outcome === "repeat") return issued;

      return issued.outcome === "ok" ? { outcome: "ok", code: issued.code } as const : { outcome: "refused", text: ADDON_LINK_REFUSAL } as const;
    }),
    sendCode: (code, key) => Effect.gen(function* () {
      const sent = yield* dieUnlessLeaseStop(sendDirectMessage(env.DISCORD_BOT_TOKEN, transport, requester, linkReply(code)));

      if (sent !== null) yield* recordLinkDelivery(requester, key, sent);

      return sent;
    }),
    revoke: () => revokeDevices(requester, now),
    unlinked: unlinkReply,
    held: () => Effect.map(heldEvents(requester), heldReply),
    heldRaid: id => Effect.map(Effect.flatMap(heldViewer(env, requester, context.channelId, transport), viewer => pickRaid(now, id, "next", viewer)), raid =>
      raid === null ? null : { id: raid.id, label: raidLabel(raid) }),
    moveHeld: (raid, uploader) => assignHeldEvents({ env, now }, requester, raid.id, raid.label, uploader),
  };

  return (call: Call) => Context.make(LootAddon, { ...addonBase, callKey: callKeyOf(requestId, call) });
}

export function officerLootIncidentsAccess(
  context: { readonly requester: string; readonly requestId: string; readonly now: string },
) {
  const { requester, requestId, now } = context;
  const actor = { member_id: requester };
  const officer = officerCheck(requester);

  const runRecord = <A>(program: Effect.Effect<A, D1Failed, LootRecordsStore>) =>
    program.pipe(Effect.mapError(mapLootRecordsError));

  const incidents = Context.make(OfficerIncidentReads, {
    officer,
    recentCopies: filter => runRecord(Effect.flatMap(LootRecordsStore, store => store.recentCopies(actor, filter))),
    list: filter => runRecord(Effect.flatMap(LootRecordsStore, store => store.list(actor, filter))),
    incidentLine,
    copyLine,
    notAuthorized: RECORD_REFUSALS.not_authorized,
  });

  const writes = Context.make(OfficerIncidentWrites, {
    officer,
    record: input => runRecord(Effect.flatMap(LootRecordsStore, store => store.record(actor, { ...input, now }))),
    resolve: input => runRecord(Effect.flatMap(LootRecordsStore, store => store.resolve(actor, { ...input, now }))),
    incidentLine,
    refusals: RECORD_REFUSALS,
  });

  const manageIncident = (call: Call) => Context.add(writes, OfficerIncidentCall, {
    callKey: callKeyOf(requestId, call),
  });

  return { incidents, manageIncident };
}

export function lootGearOfficerTools(
  env: RequestEnv,
  transport: DiscordFetch<BotOperation>,
  context: { readonly requester: string; readonly requestId: string; readonly channelId?: string | undefined; readonly now: string },
): ReadOnlyTextTool<Error | D1Failed, BotOperation>[] {
  const { requester, requestId, now } = context;
  const loot = officerLootAccess(env, transport, context);
  const addon = officerLootAddonAccess(env, transport, context);

  const uploadStatus = Context.make(OfficerUploadStatusReads, {
    read: () => readAgentOfficerUploadStatus(requester, now),
  });

  const records = officerLootIncidentsAccess({ requester, requestId, now });

  const legendaryEnv = env.JOBS === undefined || env.FORM_SECRET === undefined || env.DISCORD_BOT_TOKEN === undefined
    ? null
    : { ...env, JOBS: env.JOBS, FORM_SECRET: env.FORM_SECRET, DISCORD_BOT_TOKEN: env.DISCORD_BOT_TOKEN };

  const legendaryOfficer = (call: Call) => Context.make(LegendaryOfficer, {
    officer: officerCheck(requester),
    callKey: callKeyOf(requestId, call),
    legendary: legendaryEnv === null ? null : {
      officer: (input, key) => legendaryOfficerAction(legendaryEnv, { memberId: requester, now, key }, DEFAULT_LEGENDARY_CHAIN, input),
      notify: (result, key) => sendLegendaryNotices(legendaryEnv, result, key, now),
    },
  });

  return [
    chatTool(recordLootAwardAction, call => loot.award(call)),
    chatTool(listLootItemsAction, loot.list),
    chatTool(reviewLootItemsAction, call => loot.review(call)),
    chatTool(manageLegendaryChainAction, call => legendaryOfficer(call)),
    chatTool(startLootSeasonAction, loot.season),
    chatTool(manageLootAddonAction, call => addon(call)),
    chatTool(myAddonUploadsAction, uploadStatus),
    chatTool(manageLootIncidentAction, call => records.manageIncident(call)),
    chatTool(lootIncidentsAction, records.incidents),
  ];
}

export const lootGearRuntime = defineCartridgeRuntime({
  id: lootGearCartridge.id,
  audience: lootGearCartridge.audience,
  placement: lootGearCartridge.placement,
  buildTools: ({ env, id, requester, now }: CartridgeRuntimeRequest) =>
    lootGearTools(env, { requester, requestId: id, now }),
});

export const lootGearOfficerRuntime = defineCartridgeRuntime({
  id: lootGearOfficerCartridge.id,
  audience: lootGearOfficerCartridge.audience,
  placement: lootGearOfficerCartridge.placement,
  buildTools: ({ env, transport, id, requester, channel, now }: CartridgeRuntimeRequest) =>
    lootGearOfficerTools(env, transport, { requester, requestId: id, channelId: channel, now }),
});
