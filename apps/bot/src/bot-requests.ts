import { dieOnLeaseStop } from "./lease-stop.ts";
import { AdminHttpError } from "./discord-admin-http.ts";
import { toolFailure } from "./store-effects.ts";
import { LeaseLost, findLeaseLost } from "./capabilities/lease.ts";
import * as Match from "effect/Match";
import { sha256Hex } from "@tiger/core/crypto";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { reportCard, reportSections, reportText, savedReport } from "./discord-report.ts";
import { reportImage, type ReportBrowser } from "./report-image.ts";
import { discordAnswer, savedPlan, type DiscordAnswer } from "./discord-answer.ts";
import type { PiBotService, BotRunBudget } from "@tiger/core/pi-bot";
import { Snowflake } from "./capabilities/discord-id.ts";
import type { BlizzardAhEnv } from "./blizzard-ah-client.ts";
import type { WclEnv } from "./warcraftlogs-client.ts";
import { commandReply, verifyCommandId, type CommandComponentInput, type CommandContext } from "./command-context.ts";
import type { ApplicationAi } from "@tiger/core/application";
import type { BotHistoryStore } from "./stores/bot-history-store.ts";
import type { ChannelContextStore } from "./stores/channel-context-store.ts";
import { D1Failed, tryD1 } from "./stores/d1.ts";
import { DeliveryStore } from "./stores/delivery-store.ts";
import { type BotStores } from "./stores/layers.ts";
import { PUBLIC_RANK_ORDER } from "./stores/public-store.ts";
import { RequestStore, type RequestRecord } from "./stores/request-store.ts";
import { RunStore } from "./stores/run-store.ts";
import { recoverEffectVoid } from "./background-failures.ts";
import type { BotOperation } from "./operation-layer.ts";
import { DiscordHttpError, DiscordWaitBudgetError, discordHttpError, isDefiniteRefusalStatus, discordFetchWithRetry, type DiscordFetch, DISCORD_API } from "@tiger/core/discord";
import { readRankTarget } from "./domain/members.ts";
import { readRequestHook } from "@tiger/core/request-hooks";
import { RELAY_STATUS } from "@tiger/core/relay-ingress";
import { audienceAllowsPrivacy } from "./agent-tool-registry.ts";
import { canRead, checkChannelContext, readDiscord, replyChannelKind } from "./channel-context.ts";
import { resolveChannelAudienceStrict } from "./channel-posts.ts";
import type { WebResearchEnv } from "./web-research.ts";
import { CHANNEL_UNREADABLE_TEXT, PRIVATE_THREAD_TEXT } from "./guide.ts";
import { logBotEvent, logName } from "./bot-log.ts";
import { cancelBotRequest } from "./bot-request-cancel.ts";
import { prepareDiscordUndo, queueApply, type DiscordAdminEnv } from "./discord-admin.ts";
import { saveBotMessage } from "./bot-history.ts";
import { pinRun, queueRun, type RunnerEnv } from "./bot-run-state.ts";
import { NOT_A_MEMBER, guildMembership, isDirectChannel, isDmChannel, markDmChannel } from "./bot-dm.ts";
import { surveyDmReply } from "./survey-dm-reply.ts";
import { CAPPED_TEXT, runAgent } from "./agent-request.ts";
import { actionDeadline, isRateLimit, waitOutActionLimits } from "./agent-rate-limit.ts";
import { createPost, deliverOnce, postedMessage, recordPosted, type DeliverySlot } from "./bot-delivery.ts";
import { deliverEffects, hasUnsentEffects } from "./bot-effects.ts";
import type { LinkBrowser } from "./link-reader.ts";
import type { EventNamespace } from "./events-object.ts";
import type { ParityBindings } from "./agent-parity-shared.ts";
import { failureCode, isTransientFailure, reportDefect } from "./background-failures.ts";
import { PrivacyLedger } from "./privacy-ledger.ts";
import { writeRunEvent } from "./run-log.ts";

export interface BotRequestEnv extends WebResearchEnv {
  readonly ASSETS?: { fetch(request: Request): Promise<Response> };
  readonly AI: ApplicationAi & WebResearchEnv["AI"];
  readonly AI_GATEWAY_NAME: string;
  readonly PI_AGENT?: PiBotService;
  readonly BROWSER?: (LinkBrowser & ReportBrowser) | undefined;
  readonly SEAT_CLASSES_JSON?: string | undefined;
  readonly SEAT_PREFERENCES_JSON?: string | undefined;
  readonly DISCORD_APPLICATION_ID: string;
  readonly DISCORD_GUILD_ID: string;
  readonly DISCORD_BOT_TOKEN: string;
  readonly DISCORD_MENTION_HOOK_SECRET?: string;
  readonly FORM_SECRET: string;
  readonly GIPHY_API_KEY?: string;
  readonly KLIPY_API_KEY?: string;
  readonly PUBLIC_SITE_ORIGIN?: string;
  readonly EVENT_OBJECT?: EventNamespace;
  readonly DISCORD_GM_ROLE_ID?: string;
  readonly DISCORD_ADDON_REPORT_CHANNEL_ID?: string;
  readonly INCIDENT_FIXER_WEBHOOK_URL?: string | undefined;
  readonly DISCORD_RAID_SIGNUPS_CHANNEL_ID?: string;
  readonly DISCORD_OPTIONAL_RAIDS_CHANNEL_ID?: string;
  readonly RELEASE_ID?: string | undefined;
  readonly BOT_AGENT_HINTS?: string | undefined;
  readonly BOT_RUN_MODEL_ROUNDS?: string | undefined;
  readonly BOT_RUN_TOOL_CALLS?: string | undefined;
  readonly BOT_RUN_ELAPSED_MS?: string | undefined;
  readonly BOT_PROGRESS_AFTER_MS?: string | undefined;
  readonly BOT_AGENT_THINKING?: string | undefined;
  readonly AGENT_RUN_TOKEN_SECRET?: string | undefined;
  readonly AGENT_TOOL_URL?: string | undefined;
}

export type RequestEnv = BotRequestEnv & Pick<RunnerEnv, "JOBS"> & Partial<Pick<DiscordAdminEnv, "FORM_SECRET" | "DISCORD_OFFICERS_CHANNEL_ID" | "DISCORD_RANK_ROLE_IDS" | "DISCORD_DUTY_ROLE_IDS" | "DISCORD_CREW_ROLE_IDS">> & ParityBindings & WclEnv & BlizzardAhEnv;

export type BotRequestComponentContext = Omit<CommandContext, "env"> & {
  readonly env: RequestEnv;
};

const mentionSchema = Schema.Struct({
  id: Snowflake,
  guild_id: Schema.optional(Snowflake),
  channel_id: Snowflake,
  author: Schema.Struct({
    id: Snowflake,
    username: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
    global_name: Schema.optional(Schema.NullOr(Schema.String)),
    bot: Schema.optional(Schema.Boolean),
  }),
  member: Schema.optional(Schema.Struct({ nick: Schema.optional(Schema.NullOr(Schema.String)) })),
  content: Schema.String.check(Schema.isMaxLength(4_000)),
  mentions: Schema.Array(Schema.Struct({ id: Snowflake })).check(Schema.isMaxLength(100)),
  webhook_id: Schema.optional(Snowflake),
  has_attachments: Schema.optional(Schema.Boolean),
  type: Schema.optional(Schema.Int),
  message_reference: Schema.optional(Schema.Struct({
    message_id: Snowflake,
    channel_id: Schema.optional(Snowflake),
    guild_id: Schema.optional(Snowflake),
  })),
});

type MentionInput = typeof mentionSchema.Type;

const decodeMentionOption = Schema.decodeUnknownOption(mentionSchema);

const messageSchema = Schema.Struct({ id: Snowflake });

const decodeMessage = Schema.decodeUnknownSync(messageSchema);

type RequestMessage = Pick<MentionInput, "id" | "channel_id" | "content" | "author" | "member" | "message_reference">;

function askerName(input: RequestMessage): string {
  const name = [input.member?.nick, input.author.global_name, input.author.username].map(value => value?.trim() ?? "").find(value => value !== "");

  return (name ?? input.author.username).slice(0, 80);
}

const MESSAGE_ROOM = 1_900;

const TABLE_SEPARATOR = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$/u;

function tableCells(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/u, "").replace(/\|$/u, "");

  return trimmed.split("|").map(cell => cell.trim());
}

function formatTableRow(headers: readonly string[], cells: readonly string[]): string | null {
  const paired = cells.flatMap((value, index) => (value === "" ? [] : [{ header: headers[index] ?? "", value }]));

  if (paired.length === 0) return null;
  const [first, ...rest] = paired;

  if (first === undefined) return null;

  if (rest.length === 0) return `- ${first.value}`;
  const lead = /^\*\*.*\*\*$/u.test(first.value) ? first.value : `**${first.value}**`;
  const details = rest.map(entry => (entry.header === "" ? entry.value : `${entry.header} ${entry.value}`)).join(" · ");

  return `- ${lead}: ${details}`;
}

const CODE_FENCE = /^\s*```/u;

const BARE_CODE_FENCE = /^\s*```\s*$/u;

function formatWideCodeBlock(lines: readonly string[]): string[] | null {
  if (!lines.some(line => line.trimEnd().length > 60)) return null;

  if (lines.some(line => /^\s*(?:#showtooltip\b|\/)/iu.test(line))) return null;

  const rows: string[] = [];
  let width = 0;

  for (const line of lines) {
    const row = line.trim();

    if (row === "") continue;
    const [label, ...cells] = row.split(/ {2,}/u);

    width ||= cells.length + 1;

    if (label === undefined || width < 4 || cells.length + 1 !== width) return null;
    const details = cells.join(" · ");

    rows.push(label === "#" && rows.length === 0 ? `\\# · ${details}` : `**${label}** · ${details}`);
  }

  return rows;
}

export function replaceMarkdownTables(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let inFence = false;
  let index = 0;

  while (index < lines.length) {
    const line = lines[index] ?? "";

    if (CODE_FENCE.test(line)) {
      if (!inFence && BARE_CODE_FENCE.test(line)) {
        let end = index + 1;

        while (end < lines.length && !CODE_FENCE.test(lines[end] ?? "")) end += 1;

        if (BARE_CODE_FENCE.test(lines[end] ?? "")) {
          const rows = formatWideCodeBlock(lines.slice(index + 1, end));

          if (rows !== null) {
            out.push(...rows);
            index = end + 1;
            continue;
          }
        }
      }

      inFence = !inFence;
      out.push(line);
      index += 1;
      continue;
    }

    const next = lines[index + 1];

    if (!inFence && line.includes("|") && next !== undefined && TABLE_SEPARATOR.test(next)) {
      const headers = tableCells(line);
      let cursor = index + 2;
      const formatted: string[] = [];

      while (cursor < lines.length) {
        const row = lines[cursor] ?? "";

        if (row.trim() === "" || CODE_FENCE.test(row) || !row.includes("|")) break;
        const bullet = formatTableRow(headers, tableCells(row));

        if (bullet !== null) formatted.push(bullet);
        cursor += 1;
      }

      if (formatted.length > 0) {
        out.push(...formatted);
        index = cursor;
        continue;
      }
    }

    out.push(line);
    index += 1;
  }

  return out.join("\n");
}

export function splitMessage(text: string): string[] {
  const parts: string[] = [];
  let rest = text.trim();

  while (rest.length > MESSAGE_ROOM) {
    const window = rest.slice(0, MESSAGE_ROOM - 4);
    const cut = [window.lastIndexOf("\n\n"), window.lastIndexOf("\n"), window.lastIndexOf(" ")].find(index => index > MESSAGE_ROOM / 2) ?? window.length;
    const part = rest.slice(0, cut);
    let fence: string | null = null;

    for (const line of part.split("\n")) {
      if (CODE_FENCE.test(line)) fence = fence === null ? line.trim().slice(0, 64) : null;
    }

    if (fence === null) {
      parts.push(part.trimEnd());
      rest = rest.slice(cut).trimStart();
    } else {
      parts.push(part + "\n```");
      rest = `${fence}\n${rest.slice(cut).replace(/^\n/u, "")}`;
    }
  }

  parts.push(rest);

  return parts;
}

const SUPPRESS_EMBEDS = 4;

function guildReply(requester: string, content: string): string {
  const tag = `<@${requester}>`;
  const nickname = `<@!${requester}>`;
  let rest = content;

  while (true) {
    const text = rest.trimStart();

    if (text.startsWith(tag)) rest = text.slice(tag.length);
    else if (text.startsWith(nickname)) rest = text.slice(nickname.length);
    else break;
  }

  return rest === content ? `${tag} ${content}` : tag + rest;
}

type ReplyCard = DiscordAnswer | Awaited<ReturnType<typeof reportCard>>;

type ReplyCardValue = NonNullable<ReplyCard>;

interface SendAnswerPayload {
  readonly content: string;
  readonly flags: number;
  readonly allowed_mentions: { readonly parse: readonly string[]; readonly users?: readonly string[] };
  readonly embeds?: readonly ReplyCardValue["embeds"][number][];
  readonly components?: readonly ReplyCardValue["components"][number][];
  readonly nonce?: string;
  readonly enforce_nonce?: boolean;
  readonly message_reference?: { readonly message_id: string; readonly fail_if_not_exists: boolean } | undefined;
}

function sendAnswer<R>(env: BotRequestEnv, transport: DiscordFetch<R>, endpoint: string, method: "POST" | "PATCH",
  payload: SendAnswerPayload, card: ReplyCard, images: readonly (Blob | null)[]): Effect.Effect<Response, Error, R> {
  const headers = { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` };

  const plain = discordFetchWithRetry(transport, endpoint, {
    method, headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(payload),
  });

  if (!card || !images.some(Boolean)) return plain;

  return Effect.gen(function* () {
    const form = new FormData();
    const attachments: { id: number; filename: string; description: string }[] = [];
    let index = 0;

    const embeds = card.embeds.map(embed => {
      if (!("footer" in embed)) return embed;
      const image = images[index++];

      if (!image) return embed;
      const id = attachments.length;
      const filename = id === 0 ? "report.png" : "report-" + id + ".png";
      const description = [embed.title, ...embed.fields.map(field => field.name + " " + field.value), embed.description].join("\n").slice(0, 900);
      attachments.push({ id, filename, description });
      form.set("files[" + id + "]", image, filename);

      return { color: embed.color, image: { url: "attachment://" + filename } };
    });

    form.set("payload_json", JSON.stringify({ ...payload, embeds, attachments }));
    const sent = yield* discordFetchWithRetry(transport, endpoint, { method, headers, body: form });

    if (![400, 403, 413].includes(sent.status)) return sent;
    yield* Effect.promise(async () => { await sent.body?.cancel().catch(() => undefined); });

    return yield* plain;
  });
}

function postReply<R>(env: BotRequestEnv, transport: DiscordFetch<R>, channel: string, requester: string, content: string, key: string, reference?: string, ping = true, card: ReplyCard = null, images: readonly (Blob | null)[] = []): Effect.Effect<string, D1Failed, BotHistoryStore | RequestStore | R> {
  return Effect.gen(function* () {
    const nonce = yield* tryD1("bot-requests.digest", () => sha256Hex(key, 12));

    if (ping && (yield* isDmChannel(channel))) ping = false;

    const visible = card?.content ?? content;

    const response = yield* sendAnswer(env, transport, `${DISCORD_API}/channels/${channel}/messages`, "POST", {
      flags: SUPPRESS_EMBEDS, ...card, content: ping ? guildReply(requester, visible) : visible,
      allowed_mentions: { parse: [], users: ping ? [requester] : [] }, nonce, enforce_nonce: true,
      message_reference: reference ? { message_id: reference, fail_if_not_exists: false } : undefined,
    }, card, images).pipe(Effect.mapError(cause => new D1Failed({ operation: "bot-requests.sendAnswer", cause })));

    if (!response.ok) return yield* Effect.fail(new D1Failed({ operation: "bot-requests.postReply", cause: yield* Effect.promise(() => discordHttpError(response)) }));

    const id = yield* tryD1("bot-requests.postReplyJson", async () => decodeMessage(await response.json()).id);
    yield* saveBotMessage({ id, channel, author: env.DISCORD_APPLICATION_ID, direction: "posted", content, reference: reference ?? null, now: new Date().toISOString() });

    return id;
  });
}

const FAILED_TEXT = "That request did not go through. Ask the GM to check it.";

const READ_AUDIENCE = "bot-requests.readAudience";

const audienceFailed = (cause: Error): D1Failed => new D1Failed({ operation: READ_AUDIENCE, cause });

function finishRequest<R>(env: RequestEnv, transport: DiscordFetch<R>, row: RequestRecord, owner: string | undefined, limits: "wait" | "fail"): Effect.Effect<void, D1Failed, BotStores | R> {
  return Effect.gen(function* () {
    const requests = yield* RequestStore;

    if (row.state === "failed" || row.state === "capped") {
      const eventKey = row.state === "capped" ? `request-limit:${row.requester_id}:${row.created_at.slice(0, 10)}:${row.reason ?? "request"}` : `request:${row.message_id}:${row.state}:${row.reason ?? "none"}`;

      yield* logBotEvent(eventKey, `Request from ${yield* logName(row.requester_id)}: not completed (${row.state === "capped" ? "answer limit" : "request failed"}).`, row.created_at);
    }

    if (row.reply_id !== null) {
      if (row.reason !== "answer") return;
      writeRunEvent(row.message_id, { event: "bot_run_reply", kind: "answer", message: "kept", parts: 0, images: 0 });
      yield* finishEffects(env, transport, row);

      return;
    }

    if (row.reason === "answer") {
      const text = replaceMarkdownTables(row.conversation_text ?? "No clue, honestly. An officer will know.");

      if (!(yield* isDmChannel(row.channel_id))) {
        const ledger = new PrivacyLedger();
        yield* ledger.load(row.message_id);

        if (ledger.readPrivacyClass() === "officer") {
          const readAudience = dieOnLeaseStop(resolveChannelAudienceStrict(env, transport, row.channel_id)).pipe(Effect.mapError(audienceFailed));
          const audience = yield* limits === "wait" ? waitOutActionLimits(readAudience, yield* actionDeadline) : readAudience;

          if (!audienceAllowsPrivacy(audience, "officer")) {
            const note = "I can't post that here because not everyone in this channel can see those records. Ask me in a DM or an officers-only channel.";
            const reply = yield* sendRunReply(env, transport, row, owner, note, null, []);

            yield* requests.saveReplyNote(row.message_id, reply.id, note);
            writeRunEvent(row.message_id, { event: "bot_run_reply", kind: "answer", message: reply.message, parts: 1, images: 0 });
            yield* finishEffects(env, transport, row);

            return;
          }
        }
      }

      const data = savedReport(row.answer_card);
      const report = data && text.startsWith(reportText(data)) ? data : null;

      const card = yield* tryD1<ReplyCard>("bot-requests.buildCard", () => report
        ? reportCard(report, row.message_id, env.FORM_SECRET, env.PUBLIC_SITE_ORIGIN, text.slice(reportText(report).length).trim())
        : discordAnswer(text, env.FORM_SECRET, savedPlan(row.answer_card)));

      const browser = env.BROWSER;
      const images = card && report && browser ? yield* tryD1("bot-requests.reportImages", () => Promise.all(reportSections(report).map(section => reportImage(browser, section)))) : [];
      const [first = text, ...more] = card ? [text] : splitMessage(text);
      const reply = yield* sendRunReply(env, transport, row, owner, first, card, images);
      const replyId = reply.id;

      for (const [index, part] of more.entries()) {
        yield* deliverOnce(env, transport, { run: row.message_id, slot: index + 1, channel: row.channel_id, reference: replyId, content: part, owner }, () => postReply(env, transport, row.channel_id, row.requester_id, part, `answer:${row.message_id}:${index + 2}`, replyId, false, null, []));
      }

      yield* requests.saveReplyId(row.message_id, replyId);
      writeRunEvent(row.message_id, { event: "bot_run_reply", kind: "answer", message: reply.message, parts: 1 + more.length, images: images.filter(Boolean).length });
      yield* finishEffects(env, transport, row);

      return;
    }

    const kind = Match.value(row.state).pipe(
      Match.withReturnType<"capped" | "failed" | null>(),
      Match.when("capped", () => "capped"),
      Match.when("failed", () => "failed"),
      Match.orElse(() => null),
    );

    if (kind === null) return;
    const reply = yield* sendRunReply(env, transport, row, owner, kind === "capped" ? CAPPED_TEXT : FAILED_TEXT, null, []);

    yield* requests.saveFailedReply(row.message_id, reply.id);
    writeRunEvent(row.message_id, { event: "bot_run_reply", kind, message: reply.message, parts: 1, images: 0 });
  });
}

function effectsAllowed<R>(env: RequestEnv, transport: DiscordFetch<R>, row: RequestRecord): Effect.Effect<boolean, never, ChannelContextStore | R> {
  return Effect.gen(function* () {
    if (!(yield* checkChannelContext(env, transport, row.message_id, row.requester_id)).valid) return false;

    if (!(yield* canRead(env, transport, row.requester_id, row.channel_id))) return false;
    yield* readDiscord(env, transport, `/channels/${row.channel_id}/messages/${row.message_id}`, raw => raw).pipe(Effect.mapError(cause => new D1Failed({ operation: "bot-requests.checkMessage", cause })));

    return true;
  }).pipe(Effect.catchCause(cause => Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.map(reportDefect("bot_request_effects_allowed", cause), () => false)));
}

function finishEffects<R>(env: RequestEnv, transport: DiscordFetch<R>, row: RequestRecord): Effect.Effect<void, D1Failed, BotStores | R> {
  return Effect.gen(function* () {
    if (!(yield* hasUnsentEffects(row.message_id))) return;

    yield* deliverEffects(env, transport, row.message_id, { gate: () => effectsAllowed(env, transport, row) });
  });
}

export type Background = (work: Promise<void>) => void;

const stripBotMention = (content: string, applicationId: string) =>
  content.replaceAll(new RegExp(`<@!?${applicationId}>`, "gu"), "").trim();

type MentionRead = { readonly kind: "response"; readonly response: Response } | { readonly kind: "input"; readonly input: MentionInput };

async function readMention(request: Request, env: RequestEnv, now: string): Promise<MentionRead> {
  if (!env.DISCORD_MENTION_HOOK_SECRET) return { kind: "response", response: new Response("Not found", { status: RELAY_STATUS.disabled }) };

  const raw = await readRequestHook(request, env.DISCORD_MENTION_HOOK_SECRET, now);

  if (raw === null) return { kind: "response", response: new Response("Unauthorized", { status: 401 }) };

  const parsed = decodeMentionOption(await new Response(raw).json().catch(() => null));

  if (Option.isNone(parsed)) return { kind: "response", response: new Response("Bad request", { status: RELAY_STATUS.refused }) };

  return { kind: "input", input: parsed.value };
}

function receiveGuildMention(input: MentionInput, mentioned: boolean, env: RequestEnv, transport: DiscordFetch, now: string): Effect.Effect<Response, D1Failed, BotStores> {
  return Effect.gen(function* () {
    let replyToBot = false;

    if (input.message_reference) {
      const replyId = input.message_reference.message_id;
      const referenced = yield* Effect.flatMap(RequestStore, store => store.findByReplyId(replyId));

      if (referenced !== null) {
        const closed = referenced.channel_id !== input.channel_id || referenced.state === "cancelled";

        if (closed && !mentioned) return Response.json({ ignored: true });
        replyToBot = !closed && (referenced.reason === "answer" || referenced.reason === "discord_admin");
      }
    }

    const text = stripBotMention(input.content, env.DISCORD_APPLICATION_ID);

    if (!mentioned && !replyToBot) return Response.json({ ignored: true });

    if (text === "" && !mentioned && !input.has_attachments) return Response.json({ ignored: true });

    const kind = yield* replyChannelKind(env, transport, input.channel_id);

    return yield* handleMentionChannelKind(input, text, kind, env, transport, now);
  });
}

function handleMentionChannelKind(input: MentionInput, text: string, kind: "open" | "private_thread" | "unreadable", env: RequestEnv, transport: DiscordFetch, now: string): Effect.Effect<Response, D1Failed, BotStores> {
  if (kind !== "open") {
    return Effect.as(
      postReply(env, transport, input.channel_id, input.author.id, kind === "private_thread" ? PRIVATE_THREAD_TEXT : CHANNEL_UNREADABLE_TEXT, `channel-kind:${input.id}`, input.id, true, null, []),
      Response.json({ ok: true }),
    );
  }

  return acceptRequest(env, transport, input, text, now);
}

const LAST_DM_RANK = PUBLIC_RANK_ORDER.indexOf("member");

function refuseDirect(input: MentionInput, env: RequestEnv, transport: DiscordFetch, now: string): Effect.Effect<Response, D1Failed, BotStores> {
  return Effect.gen(function* () {
    const user = input.author.id;

    if (yield* Effect.flatMap(RequestStore, store => store.claimDmNotice(user, now))) {
      yield* postReply(env, transport, input.channel_id, user, NOT_A_MEMBER, `dm-notice:${user}`, undefined, false, null, []).pipe(
        Effect.tapError(error => error.cause instanceof DiscordHttpError && isDefiniteRefusalStatus(error.cause.status)
          ? Effect.flatMap(RequestStore, store => store.releaseDmNotice(user, now))
          : Effect.void),
      );
    }

    return Response.json({ ignored: true, notified: true });
  });
}

export async function prepareDiscordMention(request: Request, env: RequestEnv, transport: DiscordFetch, now: string): Promise<Effect.Effect<Response, D1Failed, BotStores>> {
  const read = await readMention(request, env, now);

  if (read.kind === "response") return Effect.succeed(read.response);
  const { input } = read;

  if (input.author.bot || input.webhook_id) return Effect.succeed(Response.json({ ignored: true }));

  if (input.guild_id !== undefined) {
    if (input.guild_id !== env.DISCORD_GUILD_ID) return Effect.succeed(Response.json({ ignored: true }));

    const mentioned = input.mentions.some(user => user.id === env.DISCORD_APPLICATION_ID);

    if (!mentioned && !input.message_reference) return Effect.succeed(Response.json({ ignored: true }));

    return receiveGuildMention(input, mentioned, env, transport, now);
  }

  return Effect.gen(function* () {
    const membership = yield* guildMembership(env, transport, input.author.id);

    if (membership === "unknown") return new Response("Try again", { status: 503 });

    if (membership === "other") return yield* refuseDirect(input, env, transport, now);

    const channel = yield* isDirectChannel(env, transport, input.channel_id, input.author.id);

    if (channel === "unknown") return new Response("Try again", { status: 503 });

    if (channel === "other") return Response.json({ ignored: true });

    const target = yield* readRankTarget(input.author.id);
    const order = target === null ? -1 : PUBLIC_RANK_ORDER.indexOf(target.rank);

    if (order < 0 || order > LAST_DM_RANK) return yield* refuseDirect(input, env, transport, now);
    yield* markDmChannel(input.channel_id, input.author.id, now);

    return yield* acceptRequest(env, transport, input, input.content.trim(), now);
  });
}

function acceptRequest(env: RequestEnv, transport: DiscordFetch, input: RequestMessage, text: string, now: string): Effect.Effect<Response, D1Failed, BotStores> {
  return Effect.gen(function* () {
    const reference = input.message_reference?.message_id ?? null;
    const requests = yield* RequestStore;

    yield* requests.insertIncoming({
      messageId: input.id,
      requesterId: input.author.id,
      requesterTag: askerName(input),
      channelId: input.channel_id,
      requestText: text,
      createdAt: now,
      requestDay: now.slice(0, 10),
      referenceId: reference,
    });

    yield* saveBotMessage({ id: input.id, channel: input.channel_id, author: input.author.id, direction: "received", content: text, reference, now });

    const run = yield* pinRun(env, { id: input.id, channel: input.channel_id, requester: input.author.id, now });

    if (run.state !== "queued") {
      writeRunEvent(input.id, { event: "bot_run_queued", outcome: "duplicate" });

      return Response.json({ duplicate: true });
    }

    const queued = yield* queueRun(env, input.id, now).pipe(
      Effect.as(true as const),
      Effect.catch(error => {
        writeRunEvent(input.id, { event: "bot_run_queue_failed", error: failureCode(error.cause) });

        return Effect.succeed(false as const);
      }),
    );

    if (!queued) return new Response("Try again", { status: 503 });

    writeRunEvent(input.id, { event: "bot_run_queued", outcome: "queued" });
    yield* firstTyping(env, transport, input.channel_id);

    return Response.json({ accepted: true });
  });
}

function firstTyping<R>(env: BotRequestEnv, transport: DiscordFetch<R>, channel: string): Effect.Effect<void, never, R> {
  return recoverEffectVoid("bot_requests_recovery", "first_typing", discordFetchWithRetry(transport, `${DISCORD_API}/channels/${channel}/typing`, { method: "POST", headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` } }, { retryRateLimits: false, deadline: Date.now() + 2_000 }));
}

const runSlot = (input: { readonly id: string; readonly channel: string; readonly owner?: string | undefined }): DeliverySlot => ({ run: input.id, slot: 0, channel: input.channel, reference: input.id, owner: input.owner });

export function postProgressLine<R>(env: BotRequestEnv, transport: DiscordFetch<R>, input: { readonly id: string; readonly channel: string; readonly requester: string; readonly owner?: string | undefined }, text: string): Effect.Effect<string, D1Failed, BotHistoryStore | DeliveryStore | RequestStore | R> {
  return deliverOnce(env, transport, runSlot(input), () => postReply(env, transport, input.channel, input.requester, text, `message:${input.id}`, input.id, true, null, []));
}

interface RunReply {
  readonly id: string;
  readonly message: "posted" | "edited";
}

function sendRunReply<R>(env: BotRequestEnv, transport: DiscordFetch<R>, row: RequestRecord, owner: string | undefined, content: string, card: ReplyCard, images: readonly (Blob | null)[]): Effect.Effect<RunReply, D1Failed, BotHistoryStore | DeliveryStore | RequestStore | R> {
  return Effect.gen(function* () {
    const slot = runSlot({ id: row.message_id, channel: row.channel_id, owner });
    const id = yield* postedMessage(env, transport, slot);

    if (id !== null) return yield* editRequestReply(env, transport, row, slot, id, content, card, images);

    return { id: yield* createPost(slot, () => postReply(env, transport, row.channel_id, row.requester_id, content, `message:${row.message_id}`, row.message_id, true, card, images)), message: "posted" };
  });
}

export function editProgressLine<R>(env: BotRequestEnv, transport: DiscordFetch<R>, input: { readonly id: string; readonly channel: string; readonly requester: string }, messageId: string, text: string): Effect.Effect<void, D1Failed, BotHistoryStore | RequestStore | R> {
  return Effect.gen(function* () {
    const direct = yield* isDmChannel(input.channel);

    const response = yield* discordFetchWithRetry(transport, `${DISCORD_API}/channels/${input.channel}/messages/${messageId}`, {
      method: "PATCH", headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ content: direct ? text : guildReply(input.requester, text), allowed_mentions: { parse: [] } }),
    }).pipe(Effect.mapError(cause => new D1Failed({ operation: "bot-requests.editProgress", cause: cause })));

    if (!response.ok) return yield* Effect.fail(new D1Failed({ operation: "bot-requests.editProgress", cause: new Error("Progress edit failed") }));
    yield* saveBotMessage({ id: messageId, channel: input.channel, author: env.DISCORD_APPLICATION_ID, direction: "posted", content: text, reference: input.id, now: new Date().toISOString() });
  });
}

export interface RunControl {
  readonly start: number;
  readonly budget: BotRunBudget;
  readonly owner?: string | undefined;
  readonly around: <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R | BotOperation>;
}

export function runPersistentRequest(env: RequestEnv, transport: DiscordFetch<BotOperation>, id: string, control: RunControl): Effect.Effect<"done" | "busy", D1Failed, BotOperation> {
  return Effect.gen(function* () {
    const requests = yield* RequestStore;
    const attempt = Date.now();
    const now = new Date(attempt).toISOString();
    const lease = new Date(attempt + 120_000).toISOString();
    const claimed = yield* requests.claimLease(id, lease, now);

    if (!claimed) {
      const leaseUntil = yield* requests.readLeaseUntil(id);

      return leaseUntil !== null && leaseUntil > now ? "busy" : "done";
    }

    const body = Effect.gen(function* () {
      const row = yield* requests.readById(id);

      if (row === null) return yield* Effect.fail(new D1Failed({ operation: "bot-requests.readById", cause: new Error("Request record is missing") }));

      if (row.state === "cancelled") return "done" as const;
      let current = row;

      if (row.reply_id === null && row.conversation_text === null && row.state !== "capped") {
        const result = yield* control.around(Effect.gen(function* () {
          const approval = yield* surveyDmReply(env, transport, row);

          return approval === null ? yield* runAgent(env, transport, row, { start: control.start, budget: control.budget }) : { text: approval, capped: false };
        }));

        yield* requests.saveAgentResult({
          messageId: row.message_id,
          state: result.capped ? "capped" : "gated",
          reason: result.capped ? "answer_limit" : "answer",
          answerCard: result.answerCard ?? null,
          conversationText: result.reaction === undefined ? result.text : `(reacted with ${result.reaction})`,
          replyId: result.reaction === undefined ? null : `reaction:${row.message_id}`,
        });
        const updated = yield* requests.readById(row.message_id);

        if (updated === null) return yield* Effect.fail(new D1Failed({ operation: "bot-requests.readUpdated", cause: new Error("Request record is missing") }));
        current = updated;
      }

      yield* finishRequest(env, transport, current, control.owner, "wait");

      return "done" as const;
    });

    return yield* Effect.onExit(body, () => requests.releaseLease(id, lease));
  });
}

const leaseTaken = Effect.suspend(() => Effect.fail(new D1Failed({ operation: "bot-requests.discard", cause: new LeaseLost("The lease of the run was taken.") })));

function canSendLater(error: D1Failed): boolean {
  const failure = toolFailure(error);

  if (failure instanceof DiscordWaitBudgetError) return true;

  if (error.operation === READ_AUDIENCE) return isRateLimit(failure);

  if (failure instanceof DiscordHttpError || failure instanceof AdminHttpError) return !isDefiniteRefusalStatus(failure.status);

  return isTransientFailure(failureCode(failure));
}

export function failPersistentRequest<R>(env: RequestEnv, transport: DiscordFetch<R>, id: string, owner: string, lastTry: boolean): Effect.Effect<void, D1Failed, BotStores | R> {
  return Effect.gen(function* () {
    const requests = yield* RequestStore;
    const row = yield* requests.readById(id);

    if (row === null || row.reply_id !== null || row.state === "cancelled") return;

    if (!["failed", "refused", "capped"].includes(row.state)) yield* requests.markFailed(id, row.state);
    const failed = yield* requests.readById(id);

    if (failed === null) return;

    yield* finishRequest(env, transport, failed, owner, "fail").pipe(Effect.catch(error => {
      if (failed.conversation_text === null || findLeaseLost(error) !== null || (!lastTry && canSendLater(error))) return Effect.fail(error);

      return Effect.gen(function* () {
        const now = new Date().toISOString();

        if (!(yield* Effect.flatMap(RunStore, store => store.leaseHeld(id, owner, now)))) return yield* leaseTaken;
        yield* requests.discardUndelivered(id, owner, now);
        const dropped = yield* requests.readById(id);

        if (dropped === null) return;

        if (dropped.reply_id === null && dropped.conversation_text !== null) return yield* leaseTaken;
        yield* finishRequest(env, transport, dropped, owner, "fail");
      });
    }));
  });
}

interface VerifiedRequestControl {
  readonly action: "cancel" | "undo";
  readonly reference: string;
}

async function verifyRequestControl(customId: string, secret: string): Promise<VerifiedRequestControl | null> {
  const verified = await verifyCommandId(customId, secret);

  if (verified?.scope !== "request" || (verified.action !== "cancel" && verified.action !== "undo")) return null;

  return { action: verified.action, reference: verified.reference };
}

function runBotRequestComponent(verified: VerifiedRequestControl, input: CommandComponentInput, ctx: BotRequestComponentContext): Effect.Effect<Response, D1Failed, BotStores> {
  return Effect.gen(function* () {
    const requests = yield* RequestStore;
    const row = yield* requests.readById(verified.reference);

    if (row === null || input.channelId !== row.channel_id) return commandReply("Use the control in the request's channel.");

    if (input.type === 3 && (input.messageId === null || input.messageId !== row.reply_id)) return commandReply("Use the control on the bot's request reply.");

    if (verified.action === "cancel") return input.type === 3
      ? commandReply(yield* cancelBotRequest(ctx.env, ctx.transport, row.message_id, input.actorId, ctx.now))
      : commandReply("Use the request button.");

    if (row.state === "cancelled") return commandReply("That request is cancelled.");

    const rank = yield* requests.readActiveMemberRank(input.actorId);

    if (rank === null) return commandReply("Only an active guild member can use this control.");

    if (input.type !== 3 || input.messageId === null) return commandReply("Use the request button.");

    if (!["gm", "officer"].includes(rank)) return commandReply("Only an active officer or the GM can undo a change.");

    return commandReply(yield* undoFromButton(ctx.env, row, input, input.messageId, ctx.now));
  });
}

export async function prepareBotRequestComponent(input: CommandComponentInput, ctx: BotRequestComponentContext): Promise<Effect.Effect<Response, D1Failed, BotStores>> {
  const verified = await verifyRequestControl(input.customId, ctx.env.FORM_SECRET);

  return verified === null ? Effect.succeed(commandReply("This request control is not valid.")) : runBotRequestComponent(verified, input, ctx);
}

function undoFromButton(env: RequestEnv, row: RequestRecord, input: CommandComponentInput, replyId: string, now: string): Effect.Effect<string, D1Failed, BotStores> {
  return Effect.gen(function* () {
    const requests = yield* RequestStore;

    yield* requests.insertUndo({
      messageId: input.id,
      requesterId: input.actorId,
      channelId: row.channel_id,
      createdAt: now,
      requestDay: now.slice(0, 10),
      replyId: `discord-admin:${input.id}`,
      undoReplyId: replyId,
      referenceId: replyId,
    });

    const outcome = yield* prepareDiscordUndo(env, { message_id: input.id, requester_id: input.actorId, channel_id: row.channel_id, created_at: now, undo_reply_id: replyId });

    if (outcome !== "pending") {
      yield* requests.markRefused(input.id, `discord_admin_reason:${outcome.reason}`);

      return outcome.reason;
    }

    yield* queueApply(env, input.id, now);

    return "I will check that Undo request and post the result here.";
  });
}

function editRequestReply<R>(env: BotRequestEnv, transport: DiscordFetch<R>, row: RequestRecord, slot: DeliverySlot, replyId: string, content: string, card: ReplyCard, images: readonly (Blob | null)[]): Effect.Effect<RunReply, D1Failed, BotHistoryStore | DeliveryStore | RequestStore | R> {
  return Effect.gen(function* () {
    const direct = yield* isDmChannel(row.channel_id);
    const visible = card?.content ?? content;

    const response = yield* sendAnswer(env, transport, `${DISCORD_API}/channels/${row.channel_id}/messages/${replyId}`, "PATCH", {
      embeds: [], components: [], flags: SUPPRESS_EMBEDS, ...card,
      content: direct ? visible : guildReply(row.requester_id, visible), allowed_mentions: { parse: [] },
    }, card, images).pipe(Effect.mapError(cause => new D1Failed({ operation: "bot-requests.editReply", cause })));

    if (response.ok) {
      yield* saveBotMessage({ id: replyId, channel: row.channel_id, author: env.DISCORD_APPLICATION_ID, direction: "posted", content, reference: row.message_id, now: new Date().toISOString() });

      return { id: replyId, message: "edited" };
    }

    if (response.status !== 404) return yield* Effect.fail(new D1Failed({ operation: "bot-requests.editReply", cause: yield* Effect.promise(() => discordHttpError(response)) }));

    const posted = yield* postReply(env, transport, row.channel_id, row.requester_id, content, `progress:${row.message_id}:${replyId}`, row.message_id, true, card, images);

    yield* recordPosted(slot, posted);

    return { id: posted, message: "posted" };
  });
}
