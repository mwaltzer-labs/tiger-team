import { sha256Hex } from "@tiger/core/crypto";
import type { AddonClaim, AppliedCommand } from "./stores/addon-calendar-store.ts";
import { failureCode } from "./background-failures.ts";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { bullets, fitRows, section } from "./discord-format.ts";
import { Snowflake } from "./capabilities/discord-id.ts";
import { D1Failed, tryD1 } from "./stores/d1.ts";
import { BountyStore, mapBountyError, type BountyWaitingRow, type BountyOpenRunRow, type BountyWrite } from "./stores/bounty-store.ts";
import { JobsStore } from "./stores/jobs-store.ts";
import { MembershipStore } from "./stores/membership-store.ts";
import { discordFetchWithRetry, type DiscordMessagePayload, type DiscordFetch, DISCORD_API } from "@tiger/core/discord";
import { isServingOfficer } from "./domain/members.ts";
import { commandReply, signCommandId, verifyCommandId, type CommandComponentInput, type CommandInput } from "./command-context.ts";
import { plain } from "./capabilities/plain.ts";
import { renderRun, renderRunDm, runPeople, type Role } from "./bounty-messages.ts";
import { queueChannelMessage, queueDirectMessage } from "./raid-post-queue.ts";
import { discordFailed } from "./discord-calls.ts";

const SCOPE = "bounty";

const AUDIENCE_DAYS = 14;

const MAX_RECRUITS = 3;

const MIN_RECRUITS = 2;

const OFFICERS_ONLY = "Only officers and the GM can send the Bounty Board.";

export type BountyBoardStores = BountyStore | JobsStore;

export type BountyCommandStores = BountyStore | MembershipStore;

export type BountyComponentStores = BountyBoardStores | MembershipStore;

type VerifiedCommandId = NonNullable<Awaited<ReturnType<typeof verifyCommandId>>>;

const useBounty = <A>(
  fn: (store: typeof BountyStore.Service) => Effect.Effect<A, D1Failed>,
): Effect.Effect<A, D1Failed, BountyStore> =>
  Effect.flatMap(BountyStore, fn).pipe(Effect.mapError(mapBountyError));

export interface BountyEnv {
  readonly JOBS: { send(input: { readonly id: string }): Promise<void> };
  readonly DISCORD_BOT_TOKEN: string;
  readonly FORM_SECRET: string;
  readonly DISCORD_LFG_CHANNEL_ID?: string | undefined;
}

interface Person {
  readonly id: string;
  readonly name: string;
}

const ROUTES = [
  { key: "brd hand of justice", label: "BRD — Hand of Justice", patterns: [/\b(?:hand of justice|hoj)\b/u] },
  { key: "stratholme key", label: "Stratholme — Key to the City", patterns: [/\bkey to the city\b/u, /\bstrath(?:olme)? (?:key|barthilas)\b/u] },
  { key: "ubrs blood", label: "UBRS — Drakkisath's blood", patterns: [/\bdrakkisath(?: s|s)? blood\b/u, /\bblood of (?:general )?drakkisath\b/u] },
  { key: "ubrs shoulders", label: "UBRS — Truestrike Shoulders", patterns: [/\btrue ?strike shoulders\b/u] },
  { key: "ubrs dal rend", label: "UBRS — Dal’Rend’s Sacred Charge", patterns: [/\bdal ?rend(?: s|s)? sacred charge\b/u] },
  { key: "route lbrs omokk voone wyrmthalak", label: "LBRS: Omokk, Voone and Wyrmthalak", patterns: [/\bwarlord ?s command\b/u, /^(?!.*\bubrs\b).*\bseal of ascension gems?\b|\blbrs\b.*\bseal of ascension\b/u] },
] as const;

export function needKey(text: string): string {
  const folded = plain(text, 200).normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/^(?:the|a|an|my) /u, "").slice(0, 60).trim();

  return ROUTES.find(route => route.patterns.some(pattern => pattern.test(folded)))?.key ?? folded;
}

function runLabel(key: string, fallback: string): string {
  return ROUTES.find(route => route.key === key)?.label ?? fallback;
}

function audienceSince(now: string): string {
  return new Date(Date.parse(now) - AUDIENCE_DAYS * 86_400_000).toISOString();
}

export function audience(now: string): Effect.Effect<readonly Person[], D1Failed, BountyStore> {
  return Effect.map(
    useBounty(store => store.listAudience(audienceSince(now))),
    rows => rows.map(row => ({ id: row.id, name: plain(row.display_name, 40) || row.id })),
  );
}

function invitedIds(): Effect.Effect<ReadonlySet<string>, D1Failed, BountyStore> {
  return Effect.map(useBounty(store => store.listInvitedIds()), ids => new Set(ids));
}

async function digest(text: string): Promise<string> {
  return (await sha256Hex(text)).slice(0, 16);
}

async function inviteMessage(secret: string): Promise<DiscordMessagePayload> {
  return {
    content: [
      "**Tiger Team Bounty Board**",
      "Glad you’re here! Need a hand getting ready for raid night?",
      "Add **up to two goals**. Include the dungeon and what you need.\n- Warlord's Command in **LBRS**\n- Drakkisath's blood for Onyxia in **UBRS**\n- Hand of Justice from Emperor Thaurissan in **BRD**",
      "When someone else needs the same run, I’ll post your character name and goal in **#lfg** so guildmates can volunteer to help.",
      "Don't worry if you're not sure where to start. We're happy to help!",
    ].join("\n\n"),
    allowed_mentions: { parse: [] },
    components: [{ type: 1, components: [
      { type: 2, style: 1, label: "Open the Bounty Board", custom_id: await signCommandId(SCOPE, "open", "form", secret) },
      { type: 2, style: 2, label: "Where things stand", custom_id: await signCommandId(SCOPE, "status", "me", secret) },
    ] }],
  };
}

function sendInvites(env: BountyEnv, by: string, now: string, only?: readonly string[]): Effect.Effect<number, D1Failed, BountyBoardStores> {
  return Effect.gen(function* () {
    const invited = yield* invitedIds();
    const chosen = only === undefined ? null : new Set(only);
    const targets = (yield* audience(now)).filter(person => !invited.has(person.id) && (chosen === null || chosen.has(person.id)));
    const message = yield* tryD1("bounty.inviteMessage", () => inviteMessage(env.FORM_SECRET));

    for (const person of targets) {
      yield* queueDirectMessage(env, { jobId: `bounty-invite:${person.id}`, userId: person.id, fallbackChannelId: null }, message, now);
      yield* useBounty(store => store.recordInvite(person.id, by, now));
    }

    return targets.length;
  });
}

function runCampaigns(env: BountyEnv, now: string): Effect.Effect<void, D1Failed, BountyBoardStores> {
  return Effect.gen(function* () {
    const open = yield* useBounty(store => store.listPendingCampaigns());

    for (const campaign of open) {
      const ids = parseIds(campaign.recipients);
      const sent = ids === null ? 0 : yield* sendInvites(env, campaign.created_by, now, ids);

      yield* useBounty(store => store.completeCampaign(campaign.id, sent, now));
    }
  });
}

const decodeIdListOption = Schema.decodeUnknownOption(Schema.Array(Snowflake));

function parseIds(json: string): readonly string[] | null {
  try {
    return Option.getOrNull(decodeIdListOption(JSON.parse(json)));
  } catch {
    return null;
  }
}

function previewReply(env: BountyEnv, now: string): Effect.Effect<Response, D1Failed, BountyStore> {
  return Effect.gen(function* () {
    const everyone = yield* audience(now);
    const invited = yield* invitedIds();
    const fresh = everyone.filter(person => !invited.has(person.id));

    const summary = [
      "**Bounty Board**",
      `Audience: ${everyone.length} · Already invited: ${everyone.length - fresh.length}`,
      `Active trials and members who joined in the last ${AUDIENCE_DAYS} days.`,
      fresh.length === 0 ? "Nobody is left to invite." : "Each member gets one DM with a private form. Their character name and goal will show in #lfg.",
    ].join("\n");

    const lists = [];

    if (fresh.length > 0) lists.push({ title: `To invite now: ${fresh.length}`, rows: bullets(fresh.map(person => person.name)) });
    const waiting = yield* useBounty(store => store.listWaitingNeeds());

    if (waiting.length > 0) {
      const groups = new Map<string, { label: string; names: string[] }>();

      for (const need of waiting) {
        const group = groups.get(need.need_key) ?? { label: need.label, names: [] };

        group.names.push(plain(need.character, 40));
        groups.set(need.need_key, group);
      }

      lists.push({ title: "Waiting for a match", rows: [...groups.values()].flatMap(group => group.names.map(name => `• ${name} · ${group.label}`)) });
    }

    const open = yield* useBounty(store => store.listOpenRunSummaries());

    if (open.length > 0) lists.push({ title: "Open runs", rows: open.map(run => `• ${run.label}: ${run.recruits} recruit${run.recruits === 1 ? "" : "s"}`) });

    let content = summary;

    for (const [index, list] of lists.entries()) {
      const room = 1_950 - content.length - list.title.length - 7 - (lists.length - index - 1) * 60;

      content += `\n\n${section(list.title, [fitRows(list.rows, room)])}`;
    }

    if (fresh.length === 0) return commandReply(content);

    const reference = yield* tryD1("bounty.previewDigest", () => digest(fresh.map(person => person.id).join(",")));
    const customId = yield* tryD1("bounty.signSend", () => signCommandId(SCOPE, "send", reference, env.FORM_SECRET));

    return commandReply(content, [{ type: 1, components: [{ type: 2, style: 3, label: `Send ${fresh.length} invite${fresh.length === 1 ? "" : "s"}`, custom_id: customId }] }]);
  });
}

export function handleBountyCommand(input: CommandInput, ctx: { readonly env: BountyEnv; readonly now: string }): Effect.Effect<Response | null, D1Failed, BountyCommandStores> {
  if (input.name !== "bounty") return Effect.succeed(null);

  return Effect.gen(function* () {
    if (!(yield* isServingOfficer(input.actorId))) return commandReply(OFFICERS_ONLY);

    return yield* previewReply(ctx.env, ctx.now);
  });
}

function confirmSend(env: BountyEnv, input: CommandComponentInput, reference: string, now: string): Effect.Effect<Response, D1Failed, BountyComponentStores> {
  return Effect.gen(function* () {
    if (!(yield* isServingOfficer(input.actorId))) return commandReply(OFFICERS_ONLY);
    const invited = yield* invitedIds();
    const fresh = (yield* audience(now)).filter(person => !invited.has(person.id));

    if (fresh.length === 0) return commandReply("Everyone in the audience already has an invite. Nothing to send.");

    if ((yield* tryD1("bounty.confirmDigest", () => digest(fresh.map(person => person.id).join(",")))) !== reference) return commandReply("The audience changed since the preview. Run the command again.");
    const sent = yield* sendInvites(env, input.actorId, now, fresh.map(person => person.id));

    return commandReply(`Sending ${sent} invite${sent === 1 ? "" : "s"}. Each member gets one DM.`);
  });
}

interface GroupPlan {
  readonly joins: readonly { readonly runId: string; readonly need: BountyWaitingRow }[];
  readonly groups: readonly (readonly BountyWaitingRow[])[];
}

export function planGroups(waiting: readonly BountyWaitingRow[], open: readonly BountyOpenRunRow[]): GroupPlan {
  const joins: { readonly runId: string; readonly need: BountyWaitingRow }[] = [];
  const groups: BountyWaitingRow[][] = [];
  const byKey = new Map<string, BountyWaitingRow[]>();

  for (const need of waiting) byKey.set(need.need_key, [...byKey.get(need.need_key) ?? [], need]);

  for (const [key, queue] of byKey) {
    const people = queue.filter((need, index) => queue.findIndex(other => other.member_id === need.member_id) === index);

    for (const run of open.filter(item => item.need_key === key)) {
      let recruits = run.recruits;

      while (recruits < MAX_RECRUITS && people.length > 0) {
        const next = people.shift();

        if (next === undefined) break;
        joins.push({ runId: run.id, need: next });
        recruits += 1;
      }
    }

    while (people.length >= MIN_RECRUITS) groups.push(people.splice(0, MAX_RECRUITS));
  }

  return { joins, groups };
}

function runId(): string {
  return crypto.randomUUID().replaceAll("-", "").slice(0, 12);
}

function match(env: BountyEnv, now: string): Effect.Effect<void, D1Failed, BountyBoardStores> {
  const channelId = env.DISCORD_LFG_CHANNEL_ID;

  if (channelId === undefined) return Effect.void;

  return Effect.gen(function* () {
    const plan = planGroups(yield* useBounty(store => store.listWaitingNeeds()), yield* useBounty(store => store.listOpenRuns()));

    for (const join of plan.joins) {
      yield* Effect.gen(function* () {
        yield* useBounty(store => store.joinRun({
          runId: join.runId,
          memberId: join.need.member_id,
          needKey: join.need.need_key,
          now,
        }));
        yield* tell(env, `bounty-dm:${join.runId}:${join.need.member_id}:joined`, join.need.member_id, `You are in a Bounty Board run for **${plain(runLabel(join.need.need_key, join.need.label), 60)}**.`, join.runId, now);
      }).pipe(Effect.catch(() => Effect.sync(() => { console.warn(JSON.stringify({ event: "bounty_board", outcome: "join_skipped" })); })));
    }

    for (const group of plan.groups) {
      const first = group[0];

      if (first === undefined) continue;
      const id = runId();

      const created = yield* useBounty(store => store.createGroup({
        id,
        needKey: first.need_key,
        label: runLabel(first.need_key, first.label),
        channelId,
        members: group.map(need => ({ memberId: need.member_id, needKey: need.need_key })),
        now,
      })).pipe(
        Effect.as(true),
        Effect.catch(() => Effect.sync(() => {
          console.warn(JSON.stringify({ event: "bounty_board", outcome: "group_skipped" }));

          return false;
        })),
      );

      if (!created) continue;

      const rendered = yield* renderRun(env, id, false);

      if (rendered !== null) yield* queueChannelMessage(env, { jobId: `bounty-run:${id}`, channelId }, rendered, now);

      for (const need of group) yield* tell(env, `bounty-dm:${id}:${need.member_id}:created`, need.member_id, `A Bounty Board run is up for **${plain(runLabel(first.need_key, first.label), 60)}**.`, id, now);
    }
  });
}

function syncPosts(env: BountyEnv, transport: DiscordFetch, now: string): Effect.Effect<void, D1Failed, BountyBoardStores> {
  return Effect.gen(function* () {
    const waiting = yield* useBounty(store => store.listRunsAwaitingMessage());
    const jobs = yield* JobsStore;
    const queue = env.JOBS;
    const actor = { member_id: "raid-command" };

    for (const run of waiting) {
      const id = `bounty-run:${run.id}`;
      const job = yield* jobs.get(actor, { id });

      if (job === null && run.state === "open") {
        const message = yield* renderRun(env, run.id, true);

        if (message !== null) yield* queueChannelMessage(env, { jobId: id, channelId: run.channel_id }, message, now);
        continue;
      }

      if (job?.state === "failed" && job.result_ref === null) {
        const notBefore = new Date(Date.parse(now) - 15 * 60_000).toISOString();

        if ((yield* jobs.reopen(actor, { id, now, notBefore })) !== null) yield* tryD1("bounty.reopenSend", () => queue.send({ id }));
        continue;
      }

      const ref = job?.result_ref;
      const message = ref?.split(":")[1];

      if (message !== undefined && /^\d{17,20}$/u.test(message)) yield* useBounty(store => store.setRunMessageId(run.id, message));
    }

    const stale = yield* useBounty(store => store.listStaleRuns());

    for (const run of stale) {
      const rendered = yield* renderRun(env, run.id, false);

      if (rendered === null) continue;

      const response = yield* discordFetchWithRetry(transport, `${DISCORD_API}/channels/${encodeURIComponent(run.channel_id)}/messages/${encodeURIComponent(run.message_id)}`, {
        method: "PATCH", headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify(rendered),
      }).pipe(discordFailed("bounty.patchPost"));

      if (!response.ok && response.status !== 404) return yield* Effect.fail(new D1Failed({ operation: "bounty.patchPost", cause: new Error(`The Bounty Board post could not be edited (${response.status})`) }));
      yield* useBounty(store => store.markPostedRevision(run.id, run.revision));
    }
  });
}

function releaseDepartures(now: string): Effect.Effect<void, D1Failed, BountyStore> {
  return Effect.gen(function* () {
    const affected = yield* useBounty(store => store.listRunsWithDepartedMembers());

    for (const id of affected) {
      yield* useBounty(store => store.releaseDeparturesFromRun(id, now, MIN_RECRUITS));
    }
  });
}

export function runBountyBoard(env: BountyEnv, now: string, transport: DiscordFetch): Effect.Effect<void, never, BountyBoardStores> {
  return Effect.gen(function* () {
    const steps: readonly Effect.Effect<void, D1Failed, BountyBoardStores>[] = [
      runCampaigns(env, now),
      releaseDepartures(now),
      match(env, now),
      syncPosts(env, transport, now),
    ];

    for (const step of steps) {
      yield* step.pipe(
        Effect.catch(error => Effect.sync(() => {
          console.warn(JSON.stringify({ event: "bounty_board", outcome: "step_failed", error: failureCode(error.cause) }));
        })),
        Effect.catchDefect(defect => Effect.sync(() => {
          console.warn(JSON.stringify({ event: "bounty_board", outcome: "step_failed", error: failureCode(defect) }));
        })),
      );
    }
  });
}

function tell(env: BountyEnv, jobId: string, memberId: string, lead: string, id: string, now: string): Effect.Effect<void, D1Failed, BountyBoardStores> {
  return Effect.gen(function* () {
    const message = yield* renderRunDm(env, id, memberId, lead, false);

    if (message !== null) yield* queueDirectMessage(env, { jobId, userId: memberId, fallbackChannelId: null }, message, now);
  });
}

interface TextInput {
  readonly type: 4;
  readonly custom_id: string;
  readonly style: 1;
  readonly required: boolean;
  readonly max_length: number;
  value?: string;
  placeholder?: string;
}

function formReply(env: BountyEnv, input: CommandComponentInput): Effect.Effect<Response, D1Failed, BountyStore> {
  return Effect.gen(function* () {
    const profile = yield* useBounty(store => store.readProfileCharacter(input.actorId));
    const main = profile === null ? yield* useBounty(store => store.readPrimaryCharacter(input.actorId)) : null;
    const goals = yield* useBounty(store => store.listMemberNeeds(input.actorId));
    const character = profile ?? (main === null ? "" : `${main.first_name} ${main.last_name}`.trim());

    const field = (id: string, label: string, description: string, required: boolean, value: string, max: number, placeholder?: string) => {
      const component: TextInput = { type: 4, custom_id: id, style: 1, required, max_length: max };

      if (value !== "") component.value = value;

      if (placeholder !== undefined) component.placeholder = placeholder;

      return { type: 18, label, description, component };
    };

    const customId = yield* tryD1("bounty.signSave", () => signCommandId(SCOPE, "save", "form", env.FORM_SECRET));

    return Response.json({ type: 9, data: {
      custom_id: customId,
      title: "Bounty Board",
      components: [
        field("character", "Your character", "Shown on the #lfg run post.", true, character, 40),
        field("goal_one", "What do you want done?", "In your own words. It shows on the #lfg run post.", true, goals[0]?.label ?? "", 60, "Seal of Ascension gems in LBRS"),
        field("goal_two", "A second goal (optional)", "Leave empty for none. Clear both with the Clear button.", false, goals[1]?.label ?? "", 60, "Drakkisath's blood for Onyxia in UBRS"),
      ],
    } });
  });
}

function statusText(memberId: string): Effect.Effect<string, D1Failed, BountyStore> {
  return Effect.gen(function* () {
    const needs = yield* useBounty(store => store.listMemberNeeds(memberId));

    if (needs.length === 0) return "You have no goals on the Bounty Board. Use **Open the Bounty Board** to add up to two.";
    const lines = ["**Your Bounty Board goals**\nOnly your character name and goal show in #lfg."];

    for (const need of needs) {
      const openRunId = yield* useBounty(store => store.findOpenRunForRecruitNeed(memberId, need.need_key));

      if (openRunId === null) {
        lines.push(`• ${need.label}: waiting for another recruit with the same goal.`);
        continue;
      }

      const people = yield* runPeople(openRunId, false);
      const named = (role: Role): string => people.filter(person => person.role === role).map(person => plain(person.display_name, 40)).join(", ") || "open";

      lines.push(`**${need.label}**\nIn a run with ${people.filter(person => person.role === "recruit" && person.member_id !== memberId).map(person => plain(person.character ?? person.display_name, 40)).join(", ")}\nTank: ${named("tank")}\nHealer: ${named("healer")}`);
    }

    return fitRows(lines, 1_950, "\n\n");
  });
}

function dropFromRuns(memberId: string, keep: readonly string[], now: string): Effect.Effect<void, D1Failed, BountyStore> {
  return Effect.gen(function* () {
    const rows = yield* useBounty(store => store.listActiveRecruitRuns(memberId));

    for (const row of rows.filter(item => !keep.includes(item.need_key))) {
      yield* useBounty(store => store.dropRecruitFromRun(row.run_id, memberId, now));
      const left = yield* useBounty(store => store.countActiveRecruits(row.run_id));

      if (left < MIN_RECRUITS) yield* closeRun(row.run_id, "cancelled", now, false);
    }
  });
}

function closeRun(id: string, state: "done" | "cancelled", now: string, clearGoals: boolean, receipt?: AppliedCommand): Effect.Effect<BountyWrite, D1Failed, BountyStore> {
  return useBounty(store => store.closeRun({ id, state, now, clearGoals, receipt }));
}

function saveForm(env: BountyEnv, input: CommandComponentInput, transport: DiscordFetch, now: string): Effect.Effect<Response, D1Failed, BountyBoardStores> {
  const character = plain(input.values.get("character") ?? "", 40);
  const goals: { readonly key: string; label: string }[] = [];

  for (const text of [input.values.get("goal_one") ?? "", input.values.get("goal_two") ?? ""]) {
    const key = needKey(text);
    const seen = goals.find(goal => goal.key === key);

    if (seen !== undefined) seen.label = `${seen.label} + ${plain(text, 60)}`.slice(0, 60);
    else if (key !== "") goals.push({ key, label: plain(text, 60) });
  }

  if (character === "") return Effect.succeed(commandReply("Add the name of your character. Nothing was saved."));

  if (goals.length === 0) return Effect.succeed(commandReply("Write at least one goal. To remove your goals, use the Clear button on the invite. Nothing was changed."));

  return Effect.gen(function* () {
    const previous = yield* useBounty(store => store.listNeedTimestamps(input.actorId));
    const since = new Map(previous.map(row => [row.need_key, row.updated_at]));

    yield* useBounty(store => store.saveProfileAndNeeds({
      memberId: input.actorId,
      character,
      goals: goals.map(goal => ({ key: goal.key, label: goal.label, updatedAt: since.get(goal.key) ?? now })),
      now,
    }));
    yield* dropFromRuns(input.actorId, goals.map(goal => goal.key), now);
    yield* runBountyBoard(env, now, transport);
    const status = yield* statusText(input.actorId);
    const clearId = yield* tryD1("bounty.signClear", () => signCommandId(SCOPE, "clear", "me", env.FORM_SECRET));

    return commandReply(`Saved. Character: **${character}**.\n${status}\n\nThe #lfg post will show your character name and goal, nothing else. Change or clear them any time.`.slice(0, 1_950), [{ type: 1, components: [{ type: 2, style: 4, label: "Clear my goals", custom_id: clearId }] }]);
  });
}

function clearGoals(env: BountyEnv, input: CommandComponentInput, transport: DiscordFetch, now: string): Effect.Effect<Response, D1Failed, BountyBoardStores> {
  return Effect.gen(function* () {
    yield* useBounty(store => store.deleteMemberNeeds(input.actorId, now, MIN_RECRUITS));
    yield* runBountyBoard(env, now, transport);

    return commandReply("Cleared. You are off the Bounty Board. Open the form again any time to add goals.");
  });
}

interface BountyDecision {
  readonly applied: BountyWrite;
  readonly message: string;
}

function bountyDecision(applied: BountyWrite, message: string): BountyDecision {
  return { applied, message };
}

export function changeBountyGoal(env: BountyEnv, member: string, goal: string | null, transport: DiscordFetch, now: string, claim: AddonClaim) {
  return Effect.gen(function* () {
    const store = yield* BountyStore;

    const receipt = { ...claim, message: goal === null ? "Goals cleared." : "Goal saved." };

    if (goal === null) {
      const result = yield* store.deleteMemberNeeds(member, now, MIN_RECRUITS, receipt);

      if (result === "claim_lost") return bountyDecision(result, receipt.message);
    } else {
      const character = yield* store.readPrimaryCharacter(member);
      const key = needKey(goal);
      const current = yield* store.listMemberNeeds(member);

      if (character === null || !key) return bountyDecision(false, "Set your character and a dungeon goal.");
      const other = current.filter(item => item.need_key !== key);

      if (other.length >= 2) return bountyDecision(false, "Clear a goal first.");
      const since = new Map((yield* store.listNeedTimestamps(member)).map(item => [item.need_key, item.updated_at]));

      const result = yield* store.saveProfileAndNeeds({
        receipt, memberId: member, character: `${character.first_name} ${character.last_name}`.trim(), now,
        goals: [...other, { need_key: key, label: plain(goal, 60) }].map(item => ({
          key: item.need_key, label: item.label, updatedAt: since.get(item.need_key) ?? now,
        })),
      });

      if (result === "claim_lost") return bountyDecision(result, receipt.message);
    }

    yield* runBountyBoard(env, now, transport);

    return bountyDecision(true, receipt.message);
  });
}

export function claimBounty(env: BountyEnv, actorId: string, id: string, role: "tank" | "healer", transport: DiscordFetch, now: string, claim?: AddonClaim): Effect.Effect<BountyDecision, D1Failed, BountyBoardStores> {
  return Effect.gen(function* () {
    const run = yield* useBounty(store => store.readRunSummary(id));

    if (run?.state !== "open") return bountyDecision(false, "This run is closed.");

    const eligible = yield* useBounty(store => store.hasActiveRoleCharacter(actorId, role));

    if (!eligible) return bountyDecision(false, `Only members with a ${role} character can claim this. Add one with \`/me character set\`.`);

    const message = `You have the ${role} spot. Reach out to the recruits to pick a time.`;
    const receipt = claim && { ...claim, message };

    const claimed = yield* useBounty(store => store.claimSeat({ runId: id, memberId: actorId, role, now, receipt })).pipe(
      Effect.map(ok => ({ ok: true as const, value: ok })),
      Effect.catch(error => Effect.succeed({ ok: false as const, error })),
    );

    if (!claimed.ok) {
      const people = yield* runPeople(id, false);

      if (people.some(person => person.member_id === actorId)) return bountyDecision(false, people.some(person => person.member_id === actorId && person.role === role) ? `You already have the ${role} spot.` : "You are already in this run.");

      if (people.some(person => person.role === role)) return bountyDecision(false, `The ${role} spot is taken.`);

      if (claim) return yield* Effect.fail(claimed.error);

      return bountyDecision(false, "Could not save your claim. Try again.");
    }

    if (claimed.value === "claim_lost") return bountyDecision(claimed.value, message);

    if (!claimed.value) return bountyDecision(false, "This run is closed.");

    const people = yield* runPeople(id, false);

    if (people.some(person => person.role === "tank") && people.some(person => person.role === "healer")) {
      for (const person of people.filter(item => item.role === "recruit")) yield* tell(env, `bounty-dm:${id}:${person.member_id}:ready`, person.member_id, `Your **${plain(run.label, 60)}** run has a tank and a healer. Pick a time with them.`, id, now);
    }

    yield* runBountyBoard(env, now, transport);

    return bountyDecision(true, message);
  });
}

function release(env: BountyEnv, input: CommandComponentInput, id: string, transport: DiscordFetch, now: string): Effect.Effect<Response, D1Failed, BountyBoardStores> {
  return Effect.gen(function* () {
    if (!(yield* useBounty(store => store.releaseSeat(id, input.actorId, now)))) return commandReply("You have no claim on this run.");
    yield* useBounty(store => store.bumpRunRevision(id, now));
    yield* runBountyBoard(env, now, transport);

    return commandReply("Released. The spot is open again.");
  });
}

export function finishBounty(env: BountyEnv, actorId: string, id: string, transport: DiscordFetch, now: string, claim?: AddonClaim): Effect.Effect<BountyDecision, D1Failed, BountyComponentStores> {
  return Effect.gen(function* () {
    if ((yield* useBounty(store => store.readRunState(id))) !== "open") return bountyDecision(false, "This run is closed.");
    const people = yield* runPeople(id, false);

    if (!people.some(person => person.member_id === actorId && person.role !== "recruit") && !(yield* isServingOfficer(actorId))) {
      if ((yield* useBounty(store => store.readRunState(id))) !== "open") return bountyDecision(false, "This run is closed.");

      return bountyDecision(false, "Only the tank, the healer or an officer can mark the run done.");
    }

    const message = "Marked done. The recruits' goals for this run are cleared.";

    const closed = yield* closeRun(id, "done", now, true, claim && { ...claim, message });

    if (closed === "claim_lost") return bountyDecision(closed, message);

    if (!closed) return bountyDecision(false, "This run is closed.");
    yield* runBountyBoard(env, now, transport);

    return bountyDecision(true, message);
  });
}

function dispatchVerifiedComponent(input: CommandComponentInput, verified: VerifiedCommandId, ctx: { readonly env: BountyEnv; readonly now: string; readonly transport: DiscordFetch }): Effect.Effect<Response | null, D1Failed, BountyComponentStores> {
  return Effect.gen(function* () {
    if ((yield* useBounty(store => store.readActiveMember(input.actorId))) === null) return commandReply("Only current Tiger Team members can use this.");
    const { env, now, transport } = ctx;

    const action = Match.value(verified.action).pipe(
      Match.when("open", () => input.type === 3 ? formReply(env, input) : Effect.succeed(null)),
      Match.when("save", () => input.type === 5 ? saveForm(env, input, transport, now) : Effect.succeed(null)),
      Match.when("clear", () => clearGoals(env, input, transport, now)),
      Match.when("status", () => Effect.map(statusText(input.actorId), text => commandReply(text))),
      Match.when("tank", () => Effect.map(claimBounty(env, input.actorId, verified.reference, "tank", transport, now), result => commandReply(result.message))),
      Match.when("healer", () => Effect.map(claimBounty(env, input.actorId, verified.reference, "healer", transport, now), result => commandReply(result.message))),
      Match.when("release", () => release(env, input, verified.reference, transport, now)),
      Match.when("done", () => Effect.map(finishBounty(env, input.actorId, verified.reference, transport, now), result => commandReply(result.message))),
      Match.when("send", () => confirmSend(env, input, verified.reference, now)),
      Match.orElse(() => Effect.succeed(null)),
    );

    return yield* action.pipe(
      Effect.catch(() => Effect.succeed(commandReply("The bot didn't get an answer. Try again in a minute."))),
      Effect.catchDefect(() => Effect.succeed(commandReply("The bot didn't get an answer. Try again in a minute."))),
    );
  });
}

export async function prepareBountyComponent(input: CommandComponentInput, ctx: { readonly env: BountyEnv; readonly now: string; readonly transport: DiscordFetch }): Promise<Effect.Effect<Response | null, D1Failed, BountyComponentStores>> {
  if (!input.customId.startsWith(`tiger-team:command:${SCOPE}:`)) return Effect.succeed(null);
  const verified = await verifyCommandId(input.customId, ctx.env.FORM_SECRET);

  return verified !== null && verified.scope === SCOPE ? dispatchVerifiedComponent(input, verified, ctx) : Effect.succeed(null);
}
