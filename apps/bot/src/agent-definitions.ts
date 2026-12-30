import type { AiToolDefinition } from "@tiger/core/application";
import { withSkillPointer, type Audience } from "./agent-catalog.ts";
import { AGENT_TOOLS, toolAccess, type AgentToolName } from "./agent-tool-registry.ts";
import { BOT_CARTRIDGES } from "./cartridges.ts";
import { mergeOrderedItems, type BotCartridgeDefinition } from "./cartridges/types.ts";
import {
  channelAccessContract, channelCreateContract, channelDeleteContract, channelUpdateContract, channelPermissionsSetContract,
  guildSettingsContract, memberBanContract, memberKickContract,
  memberNicknameContract, memberRolesContract, memberTimeoutContract, pinMessageContract, roleCreateContract,
  roleDeleteContract, roleUpdateContract, undoContract,
} from "./capabilities/admin-contracts.ts";
import { toolDefinition } from "./capabilities/agent.ts";
import { applicationStatsContract } from "./capabilities/application-stats.ts";
import { fileMyTimeOffContract } from "./capabilities/away-file.ts";
import { myTimeOffContract } from "./capabilities/away-list.ts";
import { removeMyTimeOffContract } from "./capabilities/away-remove.ts";
import { guildTimeOffContract } from "./capabilities/away.ts";
import { draftBossStrategyAction, readStrategyPostAction, setBossStrategySetupAction } from "./capabilities/boss-strategy.ts";
import { postToChannelAction } from "./capabilities/channel-posts.ts";
import { sendDmToMembersAction } from "./capabilities/officer-dms.ts";
import { readChannelContextContract } from "./capabilities/channel-reads.ts";
import { manageMyCharactersAction, setMySettingsAction } from "./capabilities/characters.ts";
import type { Contract } from "./capabilities/contract.ts";
import { discordReadActions } from "./capabilities/discord-reads.ts";
import { discoverCapabilitiesContract } from "./capabilities/discovery.ts";
import {
  cancelRaidSeriesAction, cancelRunAction, createRunAction, deleteRunAction, editRunAction,
  guildRunsAction, joinRunAction, publishRunAction, rescheduleRunAction,
} from "./capabilities/event-actions.ts";
import { postEventsLauncherAction, postFunnelReportAction, professionReminderAction } from "./capabilities/event-posts.ts";
import { foreverNewsContract } from "./capabilities/forever-news.ts";
import { gameLookupContract } from "./capabilities/game-lookup.ts";
import { guildFactsContract } from "./capabilities/guild-facts.ts";
import { guildBankStockContract, guildBountiesContract, raidLockoutsContract } from "./capabilities/guild-feeds.ts";
import { conversationContract, earlierAnswersContract } from "./capabilities/history.ts";
import { earlierImagesAction, lookAtImageAction, readSourceAction } from "./capabilities/look.ts";
import { checkMacroContract } from "./capabilities/macros.ts";
import { openTrialReviewAction, setMemberCrewAction, setMemberRankAction } from "./capabilities/officer-members.ts";
import { markBenchAction } from "./capabilities/officer-records.ts";
import {
  findMemberContract, myCharactersContract, mySignupsContract,
  raidRosterContract, raidScheduleContract, searchKnowledgeContract,
} from "./capabilities/planner-contracts.ts";
import { createPollAction } from "./capabilities/poll.ts";
import { guildProfessionsContract, myProfessionsContract, updateMyProfessionsContract } from "./capabilities/professions.ts";
import { publicSearchAction } from "./capabilities/public-search.ts";
import {
  assignBossDutyAction, draftRaidAction, raidAttendanceAction,
  raidCheckAction, recordAttendanceAction, setClassSeatsAction, setRaidGroupsAction,
} from "./capabilities/raid-officer.ts";
import { markBossReadyAction, postRaidRosterAction, raidPlanAction } from "./capabilities/raid-prep.ts";
import { postGifAction, reactAction } from "./capabilities/reactions.ts";
import { cancelReminderContract, myRemindersContract, remindMeContract } from "./capabilities/reminders.ts";
import { readSkillAction } from "./capabilities/skills.ts";
import { setMyCharacterSpecContract } from "./capabilities/specs.ts";
import { confirmedStrategyContract } from "./capabilities/strategy-read.ts";
import { manageSurveysAction } from "./capabilities/surveys.ts";

type Registered = Contract & { readonly name: AgentToolName };

function buildContractDefinitions<
  const Legacy extends readonly Registered[],
  const Cartridges extends readonly BotCartridgeDefinition[],
>(
  legacy: Exclude<AgentToolName, Legacy[number]["name"] | Cartridges[number]["contracts"][number]["name"]> extends never ? Legacy : never,
  cartridges: Cartridges,
): readonly AiToolDefinition[] {
  const merged = mergeOrderedItems<Contract>(
    legacy,
    cartridges.map(cartridge => {
      const placement = cartridge.placement;

      if (placement === undefined) return { items: cartridge.contracts };

      return "beforeTool" in placement
        ? { beforeKey: placement.beforeTool, items: cartridge.contracts }
        : { afterKey: placement.afterTool, items: cartridge.contracts };
    }),
    contract => contract.name,
  );

  return merged.map(contract => toolDefinition(contract));
}

const CONTRACT_DEFINITIONS = buildContractDefinitions([
  findMemberContract,
  searchKnowledgeContract,
  raidScheduleContract,
  raidRosterContract,
  myCharactersContract,
  mySignupsContract,
  myProfessionsContract,
  updateMyProfessionsContract,
  setMyCharacterSpecContract,
  guildRunsAction.contract,
  joinRunAction.contract,
  rescheduleRunAction.contract,
  editRunAction.contract,
  cancelRunAction.contract,
  deleteRunAction.contract,
  publishRunAction.contract,
  cancelRaidSeriesAction.contract,
  createRunAction.contract,
  myTimeOffContract,
  fileMyTimeOffContract,
  removeMyTimeOffContract,
  remindMeContract,
  myRemindersContract,
  cancelReminderContract,
  manageMyCharactersAction.contract,
  setMySettingsAction.contract,
  raidPlanAction.contract,
  markBossReadyAction.contract,
  postRaidRosterAction.contract,
  confirmedStrategyContract,
  readChannelContextContract,
  conversationContract,
  earlierAnswersContract,
  guildFactsContract,
  foreverNewsContract,
  gameLookupContract,
  publicSearchAction.contract,
  earlierImagesAction.contract,
  readSourceAction.contract,
  lookAtImageAction.contract,
  createPollAction.contract,
  postToChannelAction.contract,
  sendDmToMembersAction.contract,
  reactAction.contract,
  postGifAction.contract,
  checkMacroContract,
  readSkillAction.contract,
  discoverCapabilitiesContract,
  guildProfessionsContract,
  guildBountiesContract,
  guildBankStockContract,
  raidLockoutsContract,
  guildTimeOffContract,
  applicationStatsContract,
  ...discordReadActions.map(action => action.contract),
  channelCreateContract,
  channelUpdateContract,
  pinMessageContract,
  channelAccessContract,
  channelPermissionsSetContract,
  roleCreateContract,
  roleUpdateContract,
  memberRolesContract,
  memberNicknameContract,
  memberTimeoutContract,
  guildSettingsContract,
  channelDeleteContract,
  roleDeleteContract,
  memberKickContract,
  memberBanContract,
  undoContract,
  recordAttendanceAction.contract,
  raidAttendanceAction.contract,
  raidCheckAction.contract,
  draftRaidAction.contract,
  assignBossDutyAction.contract,
  setClassSeatsAction.contract,
  setRaidGroupsAction.contract,
  setMemberRankAction.contract,
  setMemberCrewAction.contract,
  openTrialReviewAction.contract,
  markBenchAction.contract,
  postEventsLauncherAction.contract,
  postFunnelReportAction.contract,
  professionReminderAction.contract,
  manageSurveysAction.contract,
  readStrategyPostAction.contract,
  draftBossStrategyAction.contract,
  setBossStrategySetupAction.contract,
], BOT_CARTRIDGES);

export function projectOfflineDefinitions(
  definitions: readonly AiToolDefinition[],
): Readonly<Record<Audience, readonly AiToolDefinition[]>> {
  const seen = new Set<string>();
  const member: AiToolDefinition[] = [];
  const officer: AiToolDefinition[] = [];

  for (const definition of definitions) {
    const name = definition.function.name;

    if (seen.has(name)) throw new Error(`Duplicate offline agent tool definition: ${name}.`);
    seen.add(name);
    const access = toolAccess(name);

    if (access === undefined) throw new Error(`The tool ${name} is not in the registry of the agent tools.`);

    officer.push(withSkillPointer(definition, "officer"));

    if (access.who === "member") member.push(withSkillPointer(definition, "member"));
  }

  const missing = Object.keys(AGENT_TOOLS).filter(name => !seen.has(name));

  if (missing.length > 0) throw new Error(`Missing offline agent tool definitions: ${missing.join(", ")}.`);

  return { member, officer };
}

const catalogs = projectOfflineDefinitions(CONTRACT_DEFINITIONS);

export function agentToolDefinitions(audience: Audience): readonly AiToolDefinition[] {
  return catalogs[audience];
}
