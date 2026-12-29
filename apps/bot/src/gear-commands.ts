import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { postOnce, type DiscordFetch } from "@tiger/core/discord";
import type { CommandComponentInput, CommandContext, CommandInput, CommandReplyActionRow } from "./command-context.ts";
import { commandReply, signCommandId, stringOption, verifyCommandId } from "./command-context.ts";
import { discordMessages, postOnceLedger } from "./discord-rest.ts";
import { resolveCommandRaidContext, resolveCommandRaids } from "./domain/raid-commands.ts";
import { specClassLabel } from "./labels.ts";
import type { RaidCommandRecord } from "./stores/raid-store.ts";
import { D1Failed, tryD1 } from "./stores/d1.ts";
import { GearStore, gearDeliveryPostOnceFence, mapGearError, type GearBisRow, type GearDeliveryRecord, type GearLootRecord, type GearOutcome } from "./stores/gear-store.ts";
import { JobsStore, type JobClaimListener, type JobRecord } from "./stores/jobs-store.ts";
import { recoverEffectVoid } from "./background-failures.ts";
import { PostOnceStore } from "./stores/post-once-store.ts";
import { RaidStore } from "./stores/raid-store.ts";

const MAX_DISCORD_CONTENT = 2_000;

const GEAR_JOB_KINDS = ["gear_review_delivery", "gear_deploy_delivery"] as const;

const GEAR_JOB_KIND_NAMES: ReadonlySet<string> = new Set(GEAR_JOB_KINDS);

const AUTOMATION_ACTOR = { member_id: "gear-automation" } as const;

export type GearJobStores = GearStore | JobsStore | PostOnceStore;

export type GearMaintenanceStores = GearStore | JobsStore;

export type GearCommandStores = GearStore | JobsStore | RaidStore;

export interface GearCommandEnv {
  readonly JOBS: { send(input: { readonly id: string }): Promise<void> };
  readonly DISCORD_APPLICATION_ID: string;
  readonly DISCORD_GUILD_ID: string;
  readonly DISCORD_BOT_TOKEN: string;
  readonly DISCORD_OFFICERS_CHANNEL_ID?: string;
  readonly FORM_SECRET?: string | undefined;
}

export type GearContext = Omit<CommandContext, "env"> & { readonly env: GearCommandEnv };

const decodeGearJobPayload = Schema.decodeUnknownSync(Schema.Struct({ delivery_key: Schema.String.check(Schema.isMinLength(1)) }));

function failGear(operation: string, cause: unknown): D1Failed {
  return new D1Failed({ operation, cause });
}

function withGear<A>(
  work: (store: GearStore["Service"]) => Effect.Effect<A, D1Failed>,
): Effect.Effect<A, D1Failed, GearStore> {
  return Effect.flatMap(GearStore, work).pipe(Effect.mapError(mapGearError));
}

const GEAR_OUTCOME_MESSAGES = {
  not_authorized: "You don't have access to that command.",
  missing_main: "Set a main character first (`/me character set`).",
  invalid: "Something's off with the item, boss, or reason. Check it and try again.",
  not_found: "That isn't found.",
  not_approved: "No approved BiS list for that spec yet. Ask the Loot & Gear Officer.",
  missing_raid: "Can't find that raid.",
  raid_not_current: "Pick the current raid or a past one, not a future one.",
  raid_open: "The addon books the loot of a raid until it settles the raid, or for 6 hours after the raid end when no PC uploads. Record an award here after that. Nothing was changed.",
  addon_booked: "The addon already booked this item from this boss in this raid. To correct the delivery, record it with /officer loot incident. Nothing was changed.",
  target_not_eligible: "That member can't get raid loot.",
  target_archived: "That member isn't active anymore.",
  already_recorded: "Already recorded.",
  duplicate: "That member already has this item recorded for this raid. If they received a second copy, run again with second_copy set to true. Nothing was changed.",
  ok: "Saved.",
} as const satisfies Record<GearOutcome, string>;

function outcomeMessage(outcome: GearOutcome): string {
  return GEAR_OUTCOME_MESSAGES[outcome];
}

function limitedContent(lines: readonly string[]): string {
  const content = lines.join("\n");

  return content.length <= MAX_DISCORD_CONTENT ? content : `${content.slice(0, MAX_DISCORD_CONTENT - 1)}…`;
}

function bisLine(row: Pick<GearBisRow, "item_slot" | "item_name" | "item_source" | "item_url">): string {
  const line = `${row.item_slot}: ${row.item_name} · ${row.item_source}${row.item_url === null ? "" : ` · ${row.item_url}`}`;

  return line.length <= 1_800 ? line : `${line.slice(0, 1_799)}…`;
}

interface BisPages {
  readonly header: string;
  readonly pages: readonly (readonly string[])[];
}

function bisPages(rows: readonly GearBisRow[]): BisPages {
  const first = rows[0];
  const header = first === undefined ? "" : `**${specClassLabel(first.spec, first.class)} BiS** (${rows.length} items)`;
  const lines = rows.map(bisLine);
  const single = [header, ...lines].join("\n");

  if (single.length <= MAX_DISCORD_CONTENT) return { header, pages: [lines] };

  const footerReserve = "\nPage 999 of 999".length;
  const maxBody = Math.max(1, MAX_DISCORD_CONTENT - header.length - 1 - footerReserve);
  const pages: string[][] = [];
  let current: string[] = [];
  let currentLength = 0;

  for (const rawLine of lines) {
    const line = rawLine.length <= maxBody ? rawLine : `${rawLine.slice(0, Math.max(1, maxBody - 1))}…`;
    const added = current.length === 0 ? line.length : line.length + 1;

    if (current.length > 0 && currentLength + added > maxBody) {
      pages.push(current);
      current = [line];
      currentLength = line.length;
    } else {
      current.push(line);
      currentLength += added;
    }
  }

  if (current.length > 0) pages.push(current);

  return { header, pages };
}

function bisPageReply(
  rows: readonly GearBisRow[],
  requestedPage: number,
  formSecret: string | undefined,
  update: boolean,
): Effect.Effect<Response, D1Failed> {
  if (rows.length === 0) return Effect.succeed(commandReply("No approved list for this spec yet."));

  const classes = [...new Set(rows.map(row => row.class))];

  if (classes.length > 1) {
    const spec = rows[0]?.spec ?? "that spec";
    const options = classes.map(cls => specClassLabel(spec, cls)).join(", ");

    return Effect.succeed(commandReply(`Which class did you mean for ${spec}? Available: ${options}. Pick one from autocomplete or include the class name.`));
  }

  const first = rows[0];
  const { header, pages } = bisPages(rows);
  const total = pages.length;
  const pageIndex = Math.max(0, Math.min(requestedPage, total - 1));
  const pageLines = pages[pageIndex] ?? [];

  const content = total === 1
    ? [header, ...pageLines].join("\n")
    : [header, ...pageLines, `Page ${pageIndex + 1} of ${total}`].join("\n");

  return Effect.gen(function* () {
    let components: CommandReplyActionRow[] | undefined = update ? [] : undefined;

    if (total > 1 && first !== undefined && formSecret !== undefined && formSecret !== "") {
      const prevPage = Math.max(0, pageIndex - 1);
      const nextPage = Math.min(total - 1, pageIndex + 1);

      const [prevId, nextId] = yield* tryD1("gear.signBisPage", () => Promise.all([
        signCommandId("gear", "bis", `${first.list_id}_p_${prevPage}`, formSecret),
        signCommandId("gear", "bis", `${first.list_id}_n_${nextPage}`, formSecret),
      ]));

      components = [{
        type: 1,
        components: [
          { type: 2, style: 2, label: "Previous", custom_id: prevId, disabled: pageIndex === 0 },
          { type: 2, style: 2, label: "Next", custom_id: nextId, disabled: pageIndex >= total - 1 },
        ],
      }];
    }

    if (update) {
      return Response.json({
        type: 7,
        data: { content, allowed_mentions: { parse: [] }, components: components ?? [] },
      });
    }

    return commandReply(content, components);
  });
}

function lootText(record: GearLootRecord): string {
  return `Loot recorded · ${record.item_name} · ${record.character_first_name} ${record.character_last_name} · ${record.boss ?? "boss not recorded"} · ${record.reason ?? "reason not recorded"}`;
}

function postDelivery(
  env: GearCommandEnv,
  transport: DiscordFetch,
  delivery: GearDeliveryRecord,
  content: string,
  threadId: string,
  now: string,
): Effect.Effect<void, D1Failed, GearStore | PostOnceStore> {
  return Effect.gen(function* () {
    const ledger = postOnceLedger({
      now: () => now,
      readResultRef: () => Effect.map(withGear(store => store.getDelivery(delivery.key)), row => row?.result_ref ?? null),
      setResultRef: (_jobId, result) => Effect.flatMap(
        withGear(store => store.setDeliveryResult(delivery.key, result, now)),
        saved => saved ? Effect.void : Effect.fail(failGear("gear.postDelivery", new Error("Gear delivery result was not stored"))),
      ),
      fence: gearDeliveryPostOnceFence(delivery.key),
    });

    const resultRef = yield* Effect.mapError(postOnce({
      jobId: delivery.key,
      jobKey: delivery.key,
      channelId: threadId,
      message: {
        content: limitedContent([content]),
        allowed_mentions: { parse: [] },
      },
    }, {
      ledger,
      transport: discordMessages(env, transport),
      botUserId: env.DISCORD_APPLICATION_ID,
    }), cause => new D1Failed({ operation: "gear.postDelivery", cause }));

    if (resultRef.length === 0) return yield* Effect.fail(failGear("gear.postDelivery", new Error("Gear delivery result is empty")));
  });
}

function completeJob(job: JobRecord, resultRef: string | undefined, now: string): Effect.Effect<void, D1Failed, JobsStore> {
  return Effect.gen(function* () {
    const jobs = yield* JobsStore;

    const completed = resultRef === undefined
      ? yield* jobs.complete(AUTOMATION_ACTOR, { id: job.id, attempt: job.lease, now })
      : yield* jobs.complete(AUTOMATION_ACTOR, { id: job.id, attempt: job.lease, result_ref: resultRef, now });

    if (completed === null) return yield* Effect.fail(failGear("gear.completeJob", new Error("Gear job completion was not stored")));
  });
}

function processReviewDelivery(
  env: GearCommandEnv,
  delivery: GearDeliveryRecord,
  transport: DiscordFetch,
  now: string,
): Effect.Effect<boolean, D1Failed, GearStore | PostOnceStore> {
  return Effect.gen(function* () {
    if (delivery.loot_id === null) return yield* Effect.fail(failGear("gear.processReviewDelivery", new Error("Loot review delivery has no loot row")));
    const lootId = delivery.loot_id;
    const record = yield* withGear(store => store.getLoot(lootId));

    if (record === null) return yield* Effect.fail(failGear("gear.processReviewDelivery", new Error("Loot review record is missing")));
    const raid = yield* withGear(store => store.readRaidDiscordThread(record.raid_id));

    if (raid?.discord_thread === null || raid?.discord_thread === undefined) {
      yield* withGear(store => store.setDeliveryWaiting(delivery.key, now));

      return false;
    }

    const threadId = raid.discord_thread;

    yield* withGear(store => store.setDeliveryThread(delivery.key, threadId, now));
    yield* postDelivery(env, transport, { ...delivery, thread_ref: threadId }, lootText(record), threadId, now);

    return true;
  });
}

export function processGearCommandJob(
  job: JobRecord,
  env: GearCommandEnv,
  transport: DiscordFetch,
  clock: () => Date = () => new Date(),
  onClaim?: JobClaimListener,
): Effect.Effect<boolean, D1Failed, GearJobStores> {
  if (!GEAR_JOB_KIND_NAMES.has(job.kind)) return Effect.succeed(false);

  if (job.state === "done" || job.state === "failed") return Effect.succeed(true);

  return Effect.gen(function* () {
    const jobs = yield* JobsStore;
    const now = clock().toISOString();
    const working = yield* jobs.claim(AUTOMATION_ACTOR, { id: job.id, now }, onClaim);

    if (working === null) return true;

    return yield* Effect.gen(function* () {
      const payload = yield* Effect.try({
        try: () => decodeGearJobPayload(JSON.parse(working.payload)),
        catch: cause => failGear("gear.decodePayload", cause),
      });

      const delivery = yield* withGear(store => store.getDelivery(payload.delivery_key));

      if (delivery === null || delivery.result_ref !== null || working.kind === "gear_deploy_delivery") {
        yield* completeJob(working, delivery?.result_ref ?? undefined, now);

        return true;
      }

      if (delivery.loot_id !== null) {
        const lootId = delivery.loot_id;
        const record = yield* withGear(store => store.getLoot(lootId));
        const raid = record === null ? null : yield* withGear(store => store.readRaidDiscordThread(record.raid_id));

        if (raid?.discord_thread === null || raid === null) {
          yield* withGear(store => store.setDeliveryWaiting(delivery.key, now));
          yield* completeJob(working, undefined, now);

          return true;
        }
      }

      yield* processReviewDelivery(env, delivery, transport, now);

      const latest = yield* withGear(store => store.getDelivery(delivery.key));

      yield* completeJob(working, latest?.result_ref ?? undefined, now);

      return true;
    }).pipe(Effect.catch(error => Effect.gen(function* () {
      yield* jobs.retry(AUTOMATION_ACTOR, { id: working.id, attempt: working.lease, now });

      return yield* Effect.fail(error);
    })));
  });
}

export function runGearCommandMaintenance(
  env: GearCommandEnv,
  now = new Date().toISOString(),
): Effect.Effect<void, D1Failed, GearMaintenanceStores> {
  return Effect.gen(function* () {
    const waiting = yield* withGear(store => store.listPendingDeliveries());
    const jobs = yield* JobsStore;

    for (const row of waiting) yield* jobs.reopenDone(row.key, now);

    const recoverable = yield* jobs.listRecoverable(AUTOMATION_ACTOR, { now, kinds: [...GEAR_JOB_KINDS] });

    for (const job of recoverable) {
      yield* recoverEffectVoid(
        "gear_commands_recovery",
        "enqueue_gear_job",
        tryD1("gear.enqueue", () => env.JOBS.send({ id: job.id })).pipe(
          Effect.andThen(jobs.markEnqueued(AUTOMATION_ACTOR, { id: job.id, now })),
        ),
      );
    }
  });
}

import { enqueueGearJob } from "./gear-jobs.ts";

export function selectedRaid(
  input: CommandInput,
  ctx: Pick<GearContext, "now">,
): Effect.Effect<RaidCommandRecord | null, D1Failed, RaidStore> {
  const selector = stringOption(input, "raid");

  return Effect.gen(function* () {
    if (selector === undefined) return yield* resolveCommandRaidContext(input.channelId, ctx.now);
    const rows = yield* resolveCommandRaids(selector, ctx.now, GUILD_TIME_ZONE, input.actorId);

    if (rows.length !== 1) return null;
    const raid = rows[0];

    return raid?.status === "planned" || raid?.status === "live" || raid?.status === "done" ? raid : null;
  });
}

const GEAR_SERVICE_ERROR = "The gear service did not answer. The saved award can be retried by the bot.";

const BIS_READ_ERROR = "I couldn't load the BiS list. Try again in a minute.";

function gearCommand(input: CommandInput, ctx: GearContext): Effect.Effect<Response, never, GearCommandStores> {
  const actor = { member_id: input.actorId };
  const [group, action] = input.path.slice(1);

  if (group === "bis" && action === undefined) {
    return withGear(store => store.bis(actor, { spec: stringOption(input, "spec") })).pipe(
      Effect.flatMap(result => result.outcome === "ok"
        ? bisPageReply(result.rows, 0, ctx.env.FORM_SECRET, false)
        : Effect.succeed(commandReply(outcomeMessage(result.outcome)))),
      Effect.catch(() => Effect.succeed(commandReply(BIS_READ_ERROR))),
    );
  }

  return Effect.succeed(commandReply("That gear command doesn't work."));
}

export async function prepareGearComponent(
  input: CommandComponentInput,
  ctx: GearContext,
): Promise<Effect.Effect<Response | null, never, GearCommandStores>> {
  const secret = ctx.env.FORM_SECRET;

  if (secret === undefined || secret === "") return Effect.succeed(null);
  const verified = await verifyCommandId(input.customId, secret);

  if (verified?.scope !== "gear" || verified.action !== "bis") return Effect.succeed(null);
  const match = /^(\d+)_[pn]_(\d+)$/u.exec(verified.reference);

  if (match === null) return Effect.succeed(commandReply("That BiS page button is no longer valid."));
  const listId = Number(match[1]);
  const page = Number(match[2]);

  return withGear(store => store.bisForListSpec({ member_id: input.actorId }, listId)).pipe(
    Effect.flatMap(result => result.outcome === "ok"
      ? bisPageReply(result.rows, page, secret, true)
      : Effect.succeed(commandReply(outcomeMessage(result.outcome)))),
    Effect.catch(() => Effect.succeed(commandReply(BIS_READ_ERROR))),
  );
}

function lootCommand(input: CommandInput, ctx: GearContext): Effect.Effect<Response, never, GearCommandStores> {
  const actor = { member_id: input.actorId };
  const action = input.path[1];

  if (action !== "record") return Effect.succeed(commandReply("This loot command is not available."));
  const memberId = stringOption(input, "member");
  const itemName = stringOption(input, "item");
  const boss = stringOption(input, "boss");
  const reason = stringOption(input, "reason");
  const secondCopy = input.values.get("second_copy") === true;

  if (memberId === undefined || itemName === undefined || boss === undefined || reason === undefined) {
    return Effect.succeed(commandReply("Give the item, member, boss, and a one-line reason."));
  }

  return Effect.gen(function* () {
    const raid = yield* selectedRaid(input, ctx);

    if (raid === null) return commandReply("Pick the current raid, or run this in its review thread.");
    const baseInput = { raidId: raid.id, memberId, itemName, boss, reason, interactionId: input.id, now: ctx.now };
    const recordInput = secondCopy ? { ...baseInput, secondCopy: true } : baseInput;

    const result = yield* withGear(store => store.recordLoot(actor, recordInput));

    if (result.record === null) return commandReply(outcomeMessage(result.outcome));

    if (!result.created) return commandReply("Already recorded.");

    if (result.reviewJobId !== null) yield* enqueueGearJob(ctx.env, result.reviewJobId, ctx.now);

    return commandReply("Loot saved. The review is queued.");
  }).pipe(Effect.catch(() => Effect.succeed(commandReply(GEAR_SERVICE_ERROR))));
}

export function handleGearCommand(
  input: CommandInput,
  ctx: GearContext,
): Effect.Effect<Response | null, never, GearCommandStores> {
  if (input.name !== "gear" && input.name !== "loot") return Effect.succeed(null);

  return input.name === "gear" ? gearCommand(input, ctx) : lootCommand(input, ctx);
}
