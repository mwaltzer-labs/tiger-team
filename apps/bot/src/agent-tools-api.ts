import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";
import type { DiscordFetch } from "@tiger/core/discord";
import { verifyRunToken } from "@tiger/core/run-token";
import { boundedToolResult, unconfirmedWrite } from "@tiger/core/pi-bot";
import type { RequestEnv } from "./bot-requests.ts";
import type { ChannelAudience, PrivacyClass } from "./agent-tool-registry.ts";
import type { ChannelAudienceInspection } from "./channel-posts.ts";
import type { WriteProgress } from "./agent-rate-limit.ts";
import type { BotOperation } from "./operation-layer.ts";
import type { AdminCallStore } from "./stores/admin-call-store.ts";
import { D1Failed, tryD1 } from "./stores/d1.ts";
import { toolFailure } from "./store-effects.ts";
import { logEffectRecovery, recoverCauseVoid } from "./background-failures.ts";
import { storedStrings } from "./stores/stored-strings.ts";

const bodySchema = Schema.Struct({ callId: Schema.String.check(Schema.isMinCodePoints(1), Schema.isMaxCodePoints(256)), arguments: Schema.String.check(Schema.isMaxCodePoints(32_000)) });

const decodeBody = Schema.decodeUnknownOption(bodySchema, strictFields);

const decodeAnswersEnvelope = Schema.decodeUnknownOption(Schema.Struct({ answers: Schema.Array(Schema.Unknown) }));

const json = (status: number, value: Readonly<Record<string, string | boolean>>): Response => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });

const refuse = (status: number, error: string): Response => json(status, { text: JSON.stringify({ error }), isError: true });

const NEEDS_INTAKE = new Set(["read_source", "look_at_image", "earlier_images"]);

const CHANNEL_READS = new Set(["read_channel_context", "earlier_images"]);

import type { OutsideIntake } from "./outside-content.ts";

const EMPTY_INTAKE: OutsideIntake = { replied: null, repliedHoldsOutside: false, links: [], files: [], images: [] };

const resultEncoder = new TextEncoder();

function isRefusalResult(raw: string): boolean {
  try {
    const parsed: unknown = JSON.parse(raw);

    return Predicate.isObject(parsed) && Object.keys(parsed).length === 1 && Predicate.isString(parsed["error"]);
  } catch {
    return false;
  }
}

function writeProgress(run: string, callId: string, journaled: boolean): Effect.Effect<WriteProgress, D1Failed, AdminCallStore> {
  if (!journaled) return Effect.succeed("unknown");

  return Effect.gen(function* () {
    const { AdminCallStore } = yield* tryD1("agent-tools-api.importAdminCallStore", () => import("./stores/admin-call-store.ts"));

    return (yield* Effect.flatMap(AdminCallStore, store => store.hasCall(run, callId))) ? "maybe" : "none";
  });
}

interface CheckedToolRoute {
  readonly family: string;
  readonly name: string;
  readonly secret: string;
}

interface ParsedToolRequest {
  readonly family: string;
  readonly name: string;
  readonly claims: NonNullable<Awaited<ReturnType<typeof verifyRunToken>>>;
  readonly call: typeof bodySchema.Type;
}

function checkToolRoute(request: Request, env: RequestEnv): CheckedToolRoute | Response {
  const route = /^\/agent-tools\/(read|write)\/([a-z_]{1,64})$/u.exec(new URL(request.url).pathname);

  if (route === null) return refuse(404, "Not found");

  if (request.method !== "POST") {
    const response = refuse(405, "Method not allowed");
    response.headers.set("Allow", "POST");

    return response;
  }

  const secret = env.AGENT_RUN_TOKEN_SECRET;

  if (secret === undefined || secret === "") return refuse(503, "The tool API is not configured.");
  const [, family = "", name = ""] = route;

  return { family, name, secret };
}

async function verifyToolCall(checked: CheckedToolRoute, request: Request, now: string): Promise<ParsedToolRequest | Response> {
  const token = /^Bearer (\S+)$/u.exec(request.headers.get("authorization") ?? "")?.[1] ?? "";
  const claims = await verifyRunToken(checked.secret, token, Date.parse(now));

  if (claims === null) return refuse(401, "The run token is not valid.");
  const text = await request.text();
  const call = text.length > 40_000 ? Option.none() : decodeBody((() => { try { return JSON.parse(text); } catch { return null; } })());

  if (Option.isNone(call)) return refuse(400, "Give a callId and the arguments as JSON text.");

  return { family: checked.family, name: checked.name, claims, call: call.value };
}

function executeAgentTool(parsed: ParsedToolRequest, entered: number, env: RequestEnv, transport: DiscordFetch, now: string): Effect.Effect<Response, D1Failed, BotOperation> {
  return Effect.gen(function* () {
    const { family, name, claims, call } = parsed;
    const requestNow = new Date(now).toISOString();

    const [{ AgentRequestStore }, { evaluateToolAccess, isChannelScopedPrivateRead, rolesOf, toolAccess, toolPrivacyClass, usesAdminJournal, WHO_REASONS }] = yield* Effect.all([
      tryD1("agent-tools-api.importAgentRequestStore", () => import("./stores/agent-request-store.ts")),
      tryD1("agent-tools-api.importAgentToolRegistry", () => import("./agent-tool-registry.ts")),
    ], { concurrency: 2 });

    const record = yield* Effect.flatMap(AgentRequestStore, store => store.readToolRunRecord(requestNow, claims.run));

    if (record === null || record.requester_id !== claims.requester || record.channel_id !== claims.channel || claims.guild !== env.DISCORD_GUILD_ID) return refuse(403, "This token does not match the run.");
    const { open_run: openRun, lease_owner: leaseOwner, caller_rank: rank, caller_duties: duties, ...row } = record;

    if (openRun === null || ((name === "set_my_character_spec" || name === "manage_my_characters") && (leaseOwner === null || leaseOwner.trim() === ""))) return refuse(409, "The run is closed.");
    const access = toolAccess(name);

    if (access === undefined) return refuse(404, "Unknown tool.");

    if (access.access !== family) return refuse(403, `This tool is in the ${access.access} family.`);
    const holds = rolesOf(rank, storedStrings(duties ?? "[]"));
    const officer = holds.has("officer");

    if (access.who !== "member" && !holds.has(access.who)) {
      const { plannerTrace } = yield* tryD1("agent-tools-api.importBotHistory", () => import("./bot-history.ts"));
      const trace = yield* plannerTrace(claims.run);
      const refusalText = JSON.stringify({ error: `${WHO_REASONS[access.who]} This was refused and nothing was changed.` });
      yield* trace(0, { id: call.callId, type: "function", function: { name, arguments: call.arguments } }, refusalText);

      return json(403, { text: refusalText, isError: true });
    }

    const started = Date.now();

    const [
      { plannerTrace },
      { toolLine },
      { openRunTransport },
      { CHECK_MAX_AGE_MS, READ_MAX_AGE_MS, runReadCache },
      { isRateLimit, rateLimitedResult, waitOutRateLimit },
      { AdminHttpError },
      { failureCode },
      { resolveAgentTool },
      { PrivacyLedger },
      { findLeaseLost },
      { RunStore },
    ] = yield* tryD1("agent-tools-api.importRuntimeModules", () => Promise.all([
      import("./bot-history.ts"),
      import("./bot-progress.ts"),
      import("./bot-run-state.ts"),
      import("./agent-run-reads.ts"),
      import("./agent-rate-limit.ts"),
      import("./discord-admin-http.ts"),
      import("./background-failures.ts"),
      import("./agent-tool-dispatch.ts"),
      import("./privacy-ledger.ts"),
      import("./capabilities/lease.ts"),
      import("./stores/run-store.ts"),
    ]));

    const readCacheOptions = { maxAgeMs: access.access === "write" ? CHECK_MAX_AGE_MS : READ_MAX_AGE_MS, now: () => Date.parse(now) + Date.now() - entered };
    const audienceTransport = runReadCache(claims.run, env.DISCORD_GUILD_ID, transport, readCacheOptions);
    const media = NEEDS_INTAKE.has(name) ? yield* tryD1("agent-tools-api.importLook", () => import("./capabilities/look.ts")) : undefined;
    const scope = media?.intakeScope(name, call.arguments) ?? "none";

    const channelMediaRead = (name === "look_at_image" || name === "read_source") && scope !== "none";

    const strictChannelRead = isChannelScopedPrivateRead(name) || channelMediaRead;

    const needsAudience = !claims.dm && (
      (officer && (access.where === "officers" || name === "discover_capabilities" || name === "post_to_channel"))
      || strictChannelRead
      || name === "create_poll"
    );

    let audience: ChannelAudience | undefined;

    if (needsAudience) {
      const { classifyChannelAudience, readChannelAudience, resolveChannelAudienceStrict } = yield* tryD1("agent-tools-api.importChannelPosts", () => import("./channel-posts.ts"));

      if (strictChannelRead) {
        type StrictAudience =
          | { readonly ok: true; readonly audience: ChannelAudience }
          | { readonly ok: false; readonly kind: "closed" | "fault" };

        const strict = yield* resolveChannelAudienceStrict(env, audienceTransport, claims.channel, "officers").pipe(
          Effect.map((resolved): StrictAudience => ({ ok: true, audience: resolved })),
          Effect.catchDefect((defect): Effect.Effect<StrictAudience> => findLeaseLost(defect) !== null
            ? Effect.succeed({ ok: false, kind: "closed" })
            : Effect.sync(() => {
              logEffectRecovery("agent_tools_recovery", "resolve_channel_audience", defect);

              return { ok: false, kind: "fault" };
            })),
          Effect.catch((error): Effect.Effect<StrictAudience> => {
            if (findLeaseLost(error) !== null) {
              return Effect.succeed({ ok: false, kind: "closed" });
            }

            logEffectRecovery("agent_tools_recovery", "resolve_channel_audience", error);

            return Effect.succeed({ ok: false, kind: "fault" });
          }),
        );

        if (!strict.ok) {
          if (strict.kind === "closed") return refuse(409, "The run is closed.");

          return refuse(200, "The tool did not return data because of a fault in the bot. This says nothing about the server. Call it once more. If it fails again, say what you could not check and what you did check.");
        }

        audience = strict.audience;
      } else {
        const inspected = yield* readChannelAudience(env, audienceTransport, claims.channel).pipe(
          Effect.catchDefect((defect): Effect.Effect<ChannelAudienceInspection | "closed"> => findLeaseLost(defect) !== null
            ? Effect.succeed("closed" as const)
            : Effect.sync(() => {
              logEffectRecovery("agent_tools_recovery", "read_channel_audience", defect);

              return { kind: "resolved" as const, audience: "public" as const };
            })),
          Effect.catch((): Effect.Effect<ChannelAudienceInspection | "closed"> => Effect.succeed("closed" as const)),
        );

        if (inspected === "closed") return refuse(409, "The run is closed.");

        if (inspected.kind === "resolved") {
          audience = inspected.audience;
        } else {
          const { ChannelPostStore } = yield* tryD1("agent-tools-api.importChannelPostStore", () => import("./stores/channel-post-store.ts"));

          const classified = yield* Effect.flatMap(ChannelPostStore, store => store.readActiveMemberRanks(inspected.memberIds)).pipe(
            Effect.map(ranks => classifyChannelAudience(env, inspected.roles, inspected.channel, inspected.ownerId, new Map(ranks.map(entry => [entry.id, entry.rank])))),
            Effect.catchDefect(defect => findLeaseLost(defect) !== null
              ? Effect.succeed("closed" as const)
              : Effect.sync(() => {
                logEffectRecovery("agent_tools_recovery", "read_active_member_ranks", defect);

                return "public" as const;
              })),
            Effect.catch(error => findLeaseLost(error) !== null
              ? Effect.succeed("closed" as const)
              : Effect.sync(() => {
                logEffectRecovery("agent_tools_recovery", "read_active_member_ranks", error);

                return "public" as const;
              })),
          );

          if (classified === "closed") return refuse(409, "The run is closed.");
          audience = classified;
        }
      }
    }

    const decision = evaluateToolAccess(access, { holds, dm: claims.dm, audience });

    if (!decision.allowed) return refuse(403, decision.reason);

    const openTransport = openRunTransport(claims.run, transport);
    const fenced = runReadCache(claims.run, env.DISCORD_GUILD_ID, openTransport, readCacheOptions);
    const ledger = new PrivacyLedger();

    if (name === "web_search" || name === "post_to_channel" || name === "profession_reminder" || name === "post_gif" || name === "create_poll") {
      const [{ HISTORY_TURNS }, { readTurns }] = yield* tryD1("agent-tools-api.importHistory", () => Promise.all([
        import("./capabilities/history.ts"),
        import("./agent-turns.ts"),
      ]));

      const turns = yield* readTurns(row, claims.run, HISTORY_TURNS);
      ledger.say([row.request_text, ...turns.map(turn => turn.request)].join("\n"));
      yield* ledger.load(claims.run);

      if (name !== "post_to_channel") yield* ledger.loadPeople();
    }

    type IntakeResult =
      | { readonly ok: true; readonly intake: OutsideIntake }
      | { readonly ok: false; readonly kind: "closed" | "fault" };

    const intakeRead: IntakeResult = scope === "none"
      ? { ok: true, intake: EMPTY_INTAKE }
      : yield* Effect.flatMap(
        tryD1("agent-tools-api.importOutsideContent", () => import("./outside-content.ts")),
        ({ readIntake }) => waitOutRateLimit(readIntake(env, fenced, claims.run, claims.requester, claims.dm, {
          skipStarter: name !== "look_at_image",
          earlier: scope === "earlier",
        })),
      ).pipe(
        Effect.map((found): IntakeResult => ({ ok: true, intake: found })),
        Effect.catchDefect((defect): Effect.Effect<IntakeResult> => findLeaseLost(defect) !== null
          ? Effect.succeed({ ok: false, kind: "closed" })
          : Effect.sync(() => {
            logEffectRecovery("agent_tools_recovery", "read_intake", defect);

            return { ok: false, kind: "fault" };
          })),
        Effect.catch((error): Effect.Effect<IntakeResult> => findLeaseLost(error) !== null
          ? Effect.succeed({ ok: false, kind: "closed" })
          : Effect.sync(() => {
            logEffectRecovery("agent_tools_recovery", "read_intake", error);

            return { ok: false, kind: "fault" };
          })),
      );

    if (!intakeRead.ok) {
      if (intakeRead.kind === "closed") return refuse(409, "The run is closed.");

      return refuse(200, "I could not read the message history. Try this read again.");
    }

    const intake = intakeRead.intake;

    const runLease = leaseOwner === null || leaseOwner.trim() === ""
      ? undefined
      : { owner: leaseOwner, at: new Date(Date.parse(requestNow) + Math.max(0, Date.now() - entered)).toISOString() };

    let dynamicPrivacy: PrivacyClass | "channel" | undefined;

    const tool = yield* resolveAgentTool(name, env, fenced, row, {
      holds, dm: claims.dm, audience, intake,
      ledger, question: row.request_text,
      runLease,
      onPrivacy: privacy => { dynamicPrivacy = privacy; },
    });

    if (tool === undefined) return refuse(404, "This tool is not available for this request.");
    const line = toolLine(name, call.arguments, row.request_text);

    if (line !== null) {
      const marked = yield* Effect.flatMap(RunStore, store => store.setToolNow(claims.run, leaseOwner, line)).pipe(
        Effect.as("ok" as const),
        Effect.catchDefect(defect => findLeaseLost(defect) !== null
          ? Effect.succeed("closed" as const)
          : Effect.as(recoverCauseVoid("agent_tools_recovery", "set_tool_now", Effect.die(defect)), "ok" as const)),
        Effect.catch(error => findLeaseLost(error) !== null
          ? Effect.succeed("closed" as const)
          : Effect.sync(() => {
            logEffectRecovery("agent_tools_recovery", "set_tool_now", error);

            return "ok" as const;
          })),
      );

      if (marked === "closed") return refuse(409, "The run is closed.");
    }

    const execute = Effect.mapError(Effect.suspend(() => tool.run(call.arguments, { id: call.callId })), toolFailure);

    const executed = yield* (access.access === "write" ? execute : waitOutRateLimit(execute)).pipe(
      Effect.map(raw => ({ ok: true as const, ...boundedToolResult(raw, false) })),
      Effect.catchDefect(defect => Effect.succeed({ ok: false as const, error: defect })),
      Effect.catch(error => Effect.succeed({ ok: false as const, error })),
    );

    let result: string;
    let isError: boolean;

    if (executed.ok) {
      result = executed.text;
      isError = executed.isError;
    } else {
      const error = executed.error;

      if (findLeaseLost(error) !== null) return refuse(409, "The run is closed.");
      console.warn(JSON.stringify({ event: "agent_tool_failed", run: claims.run, tool: name, failure: failureCode(error), retry_after_ms: error instanceof AdminHttpError ? error.retryAfterMs : undefined }));

      const isKnownEvidenceError = yield* tryD1("agent-tools-api.importEvidenceErrors", async () =>
        (name === "set_my_character_spec" && error instanceof (await import("./capabilities/specs.ts")).SetMyCharacterSpecEvidenceUnavailable)
        || (name === "guild_crafts" && error instanceof (await import("./capabilities/crafts.ts")).GuildCraftsReadError)
        || (name === "update_my_professions" && error instanceof (await import("./capabilities/professions.ts")).UpdateMyProfessionsEvidenceUnavailable)
        || (name === "remind_me" && error instanceof (await import("./capabilities/reminders.ts")).RemindMeEvidenceUnavailable)
        || (name === "my_reminders" && error instanceof (await import("./capabilities/reminders.ts")).MyRemindersEvidenceUnavailable)
        || (name === "cancel_reminder" && error instanceof (await import("./capabilities/reminders.ts")).CancelReminderEvidenceUnavailable)
        || (name === "create_work_order" && error instanceof (await import("./capabilities/work-orders.ts")).CreateWorkOrderEvidenceUnavailable)
        || (name === "guild_time_off" && error instanceof (await import("./capabilities/away-data.ts")).GuildTimeOffReadError)
        || (name === "my_time_off" && error instanceof (await import("./capabilities/away-data.ts")).AwayListReadError),
      );

      if (isKnownEvidenceError && error instanceof Error) {
        result = JSON.stringify({ error: error.message });
      } else if (isRateLimit(error)) {
        const progress = access.access === "write" ? yield* writeProgress(claims.run, call.callId, usesAdminJournal(name)) : undefined;
        result = rateLimitedResult(error, progress);
      } else {
        result = access.access === "write" ? unconfirmedWrite.text : JSON.stringify({ error: "The tool did not return data because of a fault in the bot. This says nothing about the server. Call it once more. If it fails again, say what you could not check and what you did check." });
      }

      isError = true;
    }

    if ((access.private || dynamicPrivacy !== undefined) && !isError && !isRefusalResult(result)) {
      const recorded = new PrivacyLedger();
      const privacy = dynamicPrivacy ?? toolPrivacyClass(access, name, audience) ?? "officer";

      const parsedResult = name === "earlier_answers"
        ? yield* Effect.try({ try: () => JSON.parse(result), catch: cause => new D1Failed({ operation: "agent-tools-api.parseAnswers", cause }) })
        : undefined;

      const wholeAnswers = name === "earlier_answers" && Option.isSome(decodeAnswersEnvelope(parsedResult));
      const asChannel = privacy === "channel" || (CHANNEL_READS.has(name) && privacy !== "officer") || (wholeAnswers && privacy !== "officer") || name === "profession_reminder";
      recorded.hold(result, privacy === "channel" ? "member" : privacy);
      yield* recorded.save(claims.run, call.callId, asChannel, access.confirmation === true);
    }

    const otherMemberFile = intake.repliedHoldsOutside && Predicate.isObject(scope)
      && intake.files.some(file => file.handle === scope.file && file.from === "the message you replied to");

    const earlierImage = scope === "earlier" && name === "look_at_image";
    const officerChannelMedia = !claims.dm && audience === "officers" && channelMediaRead;

    if (!isError && (otherMemberFile || earlierImage || officerChannelMedia)) {
      const text = media?.channelMediaText(result);

      if (text !== undefined) {
        const mediaLedger = new PrivacyLedger();
        mediaLedger.holdText(text, audience === "officers" ? "officer" : "member");
        yield* mediaLedger.save(claims.run, call.callId, audience !== "officers");
      }
    }

    const trace = yield* plannerTrace(claims.run);
    yield* trace(0, { id: call.callId, type: "function", function: { name, arguments: call.arguments } }, result);
    console.info(JSON.stringify({ event: "agent_tool_call", run: claims.run, tool: name, access: access.access, ms: Date.now() - started, ok: !isError, bytes: resultEncoder.encode(result).byteLength }));

    return json(200, { text: result, isError });
  });
}

export async function prepareAgentTool(request: Request, env: RequestEnv, transport: DiscordFetch, now: string): Promise<Effect.Effect<Response, D1Failed, BotOperation>> {
  const entered = Date.now();
  const checked = checkToolRoute(request, env);

  if (checked instanceof Response) return Effect.succeed(checked);
  const parsed = await verifyToolCall(checked, request, now);

  return parsed instanceof Response ? Effect.succeed(parsed) : executeAgentTool(parsed, entered, env, transport, now);
}
