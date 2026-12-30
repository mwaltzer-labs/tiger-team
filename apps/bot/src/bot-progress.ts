import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { type AgentToolName } from "./agent-tool-registry.ts";
import { CARTRIDGE_PROGRESS } from "./cartridges.ts";
import { namedProgress, type ProgressInput, type ProgressLine } from "./cartridges/types.ts";
import { EVENT_INDEX_PERIODS, type EventIndexPeriod } from "./stores/event-index-store.ts";
import { recoverCauseVoid } from "./background-failures.ts";

export const PROGRESS_AFTER_MS = 30_000;

export function progressAfterMs(setting: string | undefined): number {
  const value = Number(setting);

  return Number.isInteger(value) && value > 0 ? value : PROGRESS_AFTER_MS;
}

export const PROGRESS_EDIT_GAP_MS = 5_000;

const inputSchema = Schema.Record(Schema.String, Schema.Unknown);

const decodeInput = Schema.decodeUnknownOption(inputSchema);

const named = namedProgress;

const isFileHandle = Schema.is(Schema.String.check(Schema.isPattern(/^file\d$/u)));

const decodePeriod = Schema.decodeUnknownOption(Schema.Literals(EVENT_INDEX_PERIODS));

const PERIOD_WORD: Readonly<Record<EventIndexPeriod, string>> = { upcoming: "upcoming", past: "past", drafts: "draft", scheduled: "scheduled" };

const decodeTopic = Schema.decodeUnknownOption(Schema.Literals(["roster", "raids", "members"]));

const TOPIC_WORD = { raids: "the raid history", members: "the guild members", roster: "the raid roster" } as const;

const LEGACY_LINES = {
  search_knowledge: "Checking the guild notes.",
  game_lookup: named("name", name => `Looking up ${name} in the game data.`, "Checking the game data."),
  web_search: "Searching the web.",
  read_source: ({ handle }) => isFileHandle(handle) ? "Reading the file." : "Reading the link.",
  look_at_image: "Looking at the image.",
  check_macro: "Checking the macro.",
  read_skill: null,
  discover_capabilities: null,
  find_member: named("name", name => `Looking up ${name} in the guild.`, "Looking up a guild member."),
  raid_schedule: "Checking the raid schedule.",
  forever_news: "Checking the Forever news.",
  raid_roster: "Reading the signups and the roster of the raid.",
  guild_runs: ({ period }) => {
    const known = decodePeriod(period);

    return Option.isSome(known) ? `Checking the ${PERIOD_WORD[known.value]} runs and events.` : "Checking the upcoming runs and events.";
  },
  my_characters: "Checking your characters.",
  my_professions: "Checking your professions.",
  guild_professions: "Checking the guild professions.",
  guild_bounties: "Checking the bounty board.",
  guild_bank_stock: "Checking the guild bank stock.",
  raid_lockouts: "Checking the shared raid lockouts.",
  guild_time_off: "Checking who is away.",
  application_stats: "Counting the applications.",
  my_signups: "Checking your signups.",
  read_channel_context: ({ query }) => query === undefined ? "Reading the latest messages here." : "Searching the older messages here.",
  conversation: ({ scope, query }) => {
    if (scope === "macros") return "Looking for your macros.";

    return query === undefined ? "Reading our earlier chat." : "Looking through earlier requests.";
  },
  earlier_answers: "Looking back at my earlier answers here.",
  earlier_images: "Looking for the earlier pictures here.",
  guild_facts: ({ topic }) => {
    const known = decodeTopic(topic);

    return Option.isSome(known) ? `Checking ${TOPIC_WORD[known.value]}.` : "Checking the guild records.";
  },
  my_time_off: "Checking your time off.",
  confirmed_strategy: "Checking the boss plan.",
  file_my_time_off: "Filing your time off.",
  remove_my_time_off: "Removing your time-off notice.",
  remind_me: "Setting your reminder.",
  cancel_reminder: "Cancelling your reminder.",
  my_reminders: "Checking your reminders.",
  update_my_professions: "Saving your professions.",
  set_my_character_spec: "Saving the spec of your character.",
  manage_my_characters: "Updating your characters.",
  set_my_settings: "Saving your settings.",
  raid_plan: "Checking the raid plan.",
  mark_boss_ready: "Marking the boss plan as read.",
  post_raid_roster: "Looking up the confirmed raid roster.",
  join_run: ({ raid }) => raid === undefined ? "Updating your run signup." : "Updating your signup.",
  reschedule_run: "Moving the run.",
  edit_run: "Changing the run.",
  cancel_run: ({ raid }) => raid === undefined ? "Cancelling the run." : "Cancelling the raid night.",
  delete_run: "Deleting the run.",
  cancel_raid_series: "Stopping the weekly raid.",
  create_run: "Setting up the run.",
  react: null,
  post_gif: null,
  create_poll: "Setting up the poll.",
  post_to_channel: "Drafting the post.",
  send_dm_to_members: "Drafting the DM.",
  raid_check: "Running the raid check.",
  raid_attendance: "Reading the recorded raid attendance.",
  record_attendance: "Recording the attendance.",
  draft_raid: "Starting the raid draft.",
  assign_boss_duty: "Saving the boss duty.",
  set_class_seats: "Saving the class seats.",
  set_raid_groups: "Saving the raid groups.",
  set_member_rank: "Setting the member rank.",
  set_member_crew: "Setting the member crew.",
  open_trial_review: "Opening the trial review.",
  mark_bench: "Saving the bench mark.",
  read_strategy_post: "Reading the strategy post.",
  draft_boss_strategy: "Drafting the boss strategy.",
  set_boss_strategy_setup: "Saving the strategy setup.",
  publish_run: "Publishing the event.",
  post_events_launcher: "Queuing the run button post.",
  post_funnel_report: "Queuing the funnel report.",
  profession_reminder: "Queuing the profession reminder.",
  manage_surveys: "Working on the survey.",
  list_channels: "Looking through the channels.",
  list_roles: ({ rank, policy }) => rank === undefined && policy !== true ? "Looking through the roles." : "Checking the rank rules.",
  channel_permissions: ({ roleIds, memberId }) => roleIds === undefined && memberId === undefined ? "Checking the channel permissions." : "Checking who can see what.",
  find_discord_member: "Looking up a Discord member.",
  read_channel_messages: "Reading a channel.",
  recent_admin_changes: "Checking the recent server changes.",
  channel_create: "Creating the channel.",
  channel_update: "Updating the channel.",
  pin_message: ({ action }) => action === "unpin" ? "Unpinning the message." : "Pinning the message.",
  channel_access: "Changing who can see the channel.",
  channel_permissions_set: "Changing the channel permissions.",
  role_create: "Creating the role.",
  role_update: "Updating the role.",
  member_roles: "Changing the roles of the member.",
  member_nickname: "Changing the nickname.",
  member_timeout: "Setting the timeout.",
  guild_settings: "Changing the server settings.",
  channel_delete: "Deleting the channel.",
  role_delete: "Deleting the role.",
  member_kick: "Removing the member.",
  member_ban: "Banning the member.",
  undo: "Undoing the last change.",
} as const satisfies Record<string, ProgressLine>;

const LINES = {
  ...LEGACY_LINES,
  ...CARTRIDGE_PROGRESS,
} as const satisfies Record<AgentToolName, ProgressLine>;

const LINE_OF = new Map<string, ProgressLine>(Object.entries(LINES));

export function toolLine(name: string, args: string, said: string): string | null {
  const line = LINE_OF.get(name);

  if (!(line instanceof Function)) return line ?? null;
  let input: ProgressInput = {};

  try { input = Option.getOrElse(decodeInput(JSON.parse(args)), () => ({})); } catch {}

  return line(input, said);
}

export interface ProgressPorts<E, R> {
  readonly currentLine: Effect.Effect<string | null, E, R>;
  readonly post: (text: string) => Effect.Effect<string, E, R>;
  readonly edit: (messageId: string, text: string) => Effect.Effect<void, E, R>;
  readonly save: (messageId: string, text: string) => Effect.Effect<void, E, R>;
}

export interface ProgressState {
  readonly startedMs: number;
  readonly afterMs?: number | undefined;
  readonly messageId: string | null;
  readonly text: string | null;
  readonly delivered?: boolean;
}

export interface ProgressReporter<R> {
  readonly tick: (nowMs: number) => Effect.Effect<void, never, R>;
  readonly stop: Effect.Effect<string | null>;
}

export function progressReporter<E, R>(ports: ProgressPorts<E, R>, state: ProgressState): ProgressReporter<R> {
  let messageId = state.messageId;
  let text = state.text;
  let lastMs = 0;
  let stopped = state.delivered === true;

  const step = (nowMs: number): Effect.Effect<void, E, R> => Effect.gen(function* () {
    const line = (yield* ports.currentLine) ?? "On it.";

    if (stopped) return;

    if (messageId === null) {
      const id = yield* ports.post(line);

      messageId = id;
      text = line;
      lastMs = nowMs;
      yield* ports.save(id, line);

      return;
    }

    if (line === text) return;
    yield* ports.edit(messageId, line);
    text = line;
    lastMs = nowMs;
    yield* ports.save(messageId, line);
  });

  return {
    tick: nowMs => {
      if (stopped || nowMs - state.startedMs < (state.afterMs ?? PROGRESS_AFTER_MS)) return Effect.void;

      if (messageId !== null && nowMs - lastMs < PROGRESS_EDIT_GAP_MS) return Effect.void;

      return Effect.uninterruptible(recoverCauseVoid("bot_progress_recovery", "progress_tick", step(nowMs)));
    },
    stop: Effect.sync(() => {
      stopped = true;

      return messageId;
    }),
  };
}

export const withProgress = <A, E, R, PR>(reporter: ProgressReporter<PR>, answer: Effect.Effect<A, E, R>): Effect.Effect<A, E, R | PR> =>
  Effect.gen(function* () {
    const ticker = yield* Effect.forkChild(Effect.delay(Effect.repeat(
      Effect.suspend(() => reporter.tick(Date.now())),
      { schedule: Schedule.spaced(Duration.seconds(1)) },
    ), Duration.seconds(1)));

    return yield* Effect.ensuring(answer, Effect.andThen(reporter.stop, Fiber.interrupt(ticker)));
  });
