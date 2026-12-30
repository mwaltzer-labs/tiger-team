import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { strictFields } from "@tiger/core/schema";
import { MAX_PRIMARY, PLAN_STATUSES, PRIMARY_PROFESSIONS, SECONDARY_PROFESSIONS, UNDECIDED } from "../src/stores/profession-policy.ts";
import { craftProfessionCodes } from "../src/stores/craft-format.ts";
import type { CharacterMutationResult, ExpectedCharacter } from "../src/stores/member-command-store.ts";
import { characterVersion } from "../src/stores/member-policy.ts";
import { botRunRequest } from "@tiger/core/pi-bot";
import { awayTools } from "../src/agent-away.ts";
import { invokeCapability as invoke, runCapability as run, runPure, runFake } from "./run-effect.ts";

import { guildProfessionTool, professionTools } from "../src/agent-professions.ts";
import { guildTimeOffTool } from "../src/agent-time-off.ts";
import { agentToolDefinitions } from "../src/agent-definitions.ts";
import { characterTools } from "../src/agent-parity-characters.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { AWAY_REASONS } from "../src/capabilities/away-data.ts";
import { awayFile } from "../src/capabilities/away-file.ts";
import { AwayListAccess, AwayListRequest, myTimeOff, projectMyTimeOffTool } from "../src/capabilities/away-list.ts";
import { awayRemove } from "../src/capabilities/away-remove.ts";
import { GuildTimeOffAccess, guildTimeOff } from "../src/capabilities/away.ts";
import { RequestTime, InvalidInput } from "../src/capabilities/contract.ts";
import { joinRunAction } from "../src/capabilities/event-actions.ts";
import { JOIN_RUN_INVALID_MESSAGE, RunChanges, RunRequest, RunRules } from "../src/capabilities/events.ts";
import { guildCraftsAction } from "../src/capabilities/crafts.ts";
import { applicationStats } from "../src/capabilities/application-stats.ts";
import { chatTool } from "../src/capabilities/chat-tool.ts";
import { guildFacts, GuildFactsRecords } from "../src/capabilities/guild-facts.ts";
import { guildBankStockAction, guildBountiesAction, raidLockoutsAction } from "../src/capabilities/guild-feeds.ts";
import { myAddonUploadsAction } from "../src/capabilities/officer-loot-addon.ts";
import { pollTools } from "../src/agent-poll.ts";
import { createPollAction } from "../src/capabilities/poll.ts";
import { guildProfessions, myProfessions, updateMyProfessions, UpdateMyProfessionsRequest, UpdateMyProfessionsAccess, projectUpdateMyProfessionsRefusal } from "../src/capabilities/professions.ts";
import { RaidSignup } from "../src/capabilities/signups.ts";
import {
  MANAGE_MY_CHARACTERS_INVALID_ACTION_MESSAGE,
  MANAGE_MY_CHARACTERS_INVALID_ADD_MESSAGE,
  MANAGE_MY_CHARACTERS_INVALID_ID_MESSAGE,
  MANAGE_MY_CHARACTERS_SPEC_CHANGE_MESSAGE,
  MemberCharacters,
  MemberSettings,
  SET_MY_SETTINGS_INVALID_MESSAGE,
  manageMyCharactersAction,
  manageMyCharactersContract,
  manageMyCharactersInvalidMessage,
  setMySettingsAction,
  setMySettingsContract,
  type CharacterSummary,
  type MemberCharactersJobs,
  type MemberSettingsJobs,
} from "../src/capabilities/characters.ts";
import { specTools } from "../src/agent-specs.ts";
import { setMyCharacterSpec } from "../src/capabilities/specs.ts";
import { discoverCapabilities } from "../src/capabilities/discovery.ts";
import { foreverNews } from "../src/capabilities/forever-news.ts";
import { cancelReminder, myReminders, remindMe } from "../src/capabilities/reminders.ts";
import { createWorkOrder, guildWorkOrdersAction } from "../src/capabilities/work-orders.ts";
import { confirmedStrategy } from "../src/capabilities/strategy-read.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { boundRun, boundTool, effectTools } from "./bound-tools.ts";
import { PrivacyLedger } from "../src/privacy-ledger.ts";

const decodeBotRunRequest = Schema.decodeUnknownSync(botRunRequest, { onExcessProperty: "error" });

const ACTIONS = [
  confirmedStrategy,
  discoverCapabilities,
  foreverNews,
  createWorkOrder,
  guildWorkOrdersAction,
  guildBountiesAction,
  guildBankStockAction,
  raidLockoutsAction,
  myAddonUploadsAction,
  remindMe,
  myReminders,
  cancelReminder,
  createPollAction,
  joinRunAction,
  setMySettingsAction,
  manageMyCharactersAction,
  setMyCharacterSpec,
  guildFacts,
  applicationStats,
  guildCraftsAction,
  myTimeOff,
  awayFile,
  awayRemove,
  guildTimeOff,
  guildProfessions,
  myProfessions,
  updateMyProfessions,
] as const;

const OFFICER_ONLY = new Set(["application_stats", "guild_time_off", "my_addon_uploads"]);

const rootParameterSchema = Schema.Struct({
  $schema: Schema.optional(Schema.Literal("https://json-schema.org/draft/2020-12/schema")),
  type: Schema.Literal("object"),
  properties: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Json)),
  required: Schema.optional(Schema.Array(Schema.String)),
  additionalProperties: Schema.Literal(false),
});

const decodeRootParametersOption = Schema.decodeUnknownOption(rootParameterSchema, strictFields);

const decodeJsonRecord = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json));

type RootParameters = typeof rootParameterSchema.Type;

function readRoot(name: string, raw: (typeof ACTIONS)[number]["contract"]["parameters"]): RootParameters {
  const parsed = decodeRootParametersOption(raw);

  assert.ok(Option.isSome(parsed), `${name}: expected a strict root object schema without combinators or defaults`);

  return parsed.value;
}

function unexpected(): never {
  return assert.fail("The action called a job before the input check.");
}

const character = { id: 7, name: "Alder Stone", className: "mage", spec: "frost", isMain: true, hasPlan: false } as const;

const primaryCodes = [...PRIMARY_PROFESSIONS.map(option => option.code), UNDECIDED];

const secondaryCodes = SECONDARY_PROFESSIONS.map(option => option.code);

const decodeDateField = Schema.decodeUnknownSync(Schema.Struct({
  type: Schema.Literal("string"),
  format: Schema.Literal("date"),
  pattern: Schema.String.check(Schema.isMinLength(1)),
  description: Schema.String.check(Schema.isMinLength(1)),
}), strictFields);

test("member and officer actions emit strict root object schemas that match offline catalogs and the Pi envelope", () => {
  const officer = new Map(agentToolDefinitions("officer").map(entry => [entry.function.name, entry]));
  const member = new Map(agentToolDefinitions("member").map(entry => [entry.function.name, entry]));
  const wireTools: { readonly name: string; readonly description: string; readonly parameters: Readonly<Record<string, Schema.Json>>; readonly access: "read" | "write" }[] = [];

  for (const action of ACTIONS) {
    const { name, description, parameters, access } = action.contract;
    readRoot(name, parameters);
    const serialized = JSON.stringify(parameters);

    assert.equal(serialized.includes('"$ref"'), false, `${name} must not emit $ref`);
    assert.equal(serialized.includes('"$defs"'), false, `${name} must not emit $defs`);

    const officerEntry = officer.get(name);

    assert.ok(officerEntry !== undefined, `${name} is missing from the officer catalog`);
    assert.deepEqual(officerEntry.function.parameters, parameters, name);
    assert.equal(JSON.stringify(officerEntry.function.parameters), serialized, name);

    const memberEntry = member.get(name);

    if (OFFICER_ONLY.has(name)) {
      assert.equal(memberEntry, undefined, `${name} must stay out of the member catalog`);
    } else {
      assert.ok(memberEntry !== undefined, `${name} is missing from the member catalog`);
      assert.deepEqual(memberEntry.function.parameters, parameters, name);
    }

    wireTools.push({
      name,
      description,
      parameters: decodeJsonRecord(JSON.parse(serialized)),
      access: access.access,
    });
  }

  assert.equal(member.has("set_my_signup"), false);
  assert.equal(officer.has("set_my_signup"), false);
  assert.equal(wireTools.length, 27);
  decodeBotRunRequest({ requestId: "req-parity", actorId: "actor-parity", system: "test", prompt: "test", tools: wireTools });
});

test("derived parameter schemas preserve exact field names, required lists, descriptions, bounds, enums, and narrowing", () => {
  const byName = new Map(ACTIONS.map(action => [action.contract.name, readRoot(action.contract.name, action.contract.parameters)]));

  const schemaOf = (name: (typeof ACTIONS)[number]["contract"]["name"]): RootParameters => {
    const found = byName.get(name);

    assert.ok(found !== undefined, `missing schema for ${name}`);

    return found;
  };

  assert.deepEqual(schemaOf("create_poll"), {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {
      question: { type: "string", minLength: 1, maxLength: 300, description: "The poll question." },
      answers: { minItems: 2, maxItems: 10, type: "array", items: { type: "string", minLength: 1, maxLength: 55 }, description: "The answers, 2 to 10." },
      durationHours: { description: "How long the poll stays open, in hours. Default 24.", default: 24, type: "integer", minimum: 1, maximum: 768 },
      multiselect: { description: "True to allow more than one answer. Default false.", default: false, type: "boolean" },
    },
    required: ["question", "answers"],
    additionalProperties: false,
  });
  assert.deepEqual(Object.keys(schemaOf("create_poll").properties), ["question", "answers", "durationHours", "multiselect"]);
  assert.deepEqual(schemaOf("create_poll").required, ["question", "answers"]);

  assert.deepEqual(schemaOf("join_run"), {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {
      eventId: { description: "The eventId from guild_runs.", type: "string", pattern: "^[a-f0-9]{16}$" },
      option: { description: "The role or option label to join, for example Tank, Healer, DPS, Player or a guild event option. Leave out for an event with one option. Use only with eventId.", type: "string", minLength: 1, maxLength: 60 },
      withdraw: { description: "true to take the caller off the run. Do not give option with it. Use only with eventId.", type: "boolean" },
      raid: { description: "The raid id from raid_schedule or my_signups. Do not mix with eventId, option or withdraw.", type: "integer", minimum: 1, maximum: 999999999 },
      state: { description: "in to sign up, out to withdraw. Use only with raid.", type: "string", enum: ["in", "out"] },
      characterId: { description: "Only with raid and state in: the id of one of the caller's own active characters from my_characters. Leave out for the main.", type: "integer", minimum: 1, maximum: 999999999999 },
    },
    additionalProperties: false,
  });
  assert.deepEqual(Object.keys(schemaOf("join_run").properties), ["eventId", "option", "withdraw", "raid", "state", "characterId"]);
  assert.equal(schemaOf("join_run").required, undefined);

  assert.deepEqual(schemaOf("set_my_character_spec"), {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {
      characterId: { type: "integer", minimum: 1, maximum: 999999999999, description: "The id of an owned active character from my_characters." },
      spec: { type: "string", minLength: 1, maxLength: 40, description: "The new spec of the class of this character, for example fury or beast mastery." },
      role: { description: "Only for a feral druid: tank or melee. Leave out for every other spec.", type: "string", enum: ["tank", "healer", "melee", "ranged"] },
      readToken: { type: "string", maxLength: 100, description: "The signed read receipt of this character from my_characters in this run." },
    },
    required: ["characterId", "spec", "readToken"],
    additionalProperties: false,
  });
  assert.deepEqual(Object.keys(schemaOf("set_my_character_spec").properties), ["characterId", "spec", "role", "readToken"]);
  assert.deepEqual(schemaOf("set_my_character_spec").required, ["characterId", "spec", "readToken"]);

  assert.deepEqual(schemaOf("guild_crafts"), {
    type: "object",
    properties: {
      query: { type: "string", minLength: 1, maxLength: 120 },
      profession: { type: "string", enum: craftProfessionCodes },
      character: { type: "string", minLength: 1, maxLength: 48 },
      limit: { default: 10, type: "integer", minimum: 1, maximum: 25 },
    },
    required: ["query"],
    additionalProperties: false,
  });

  const facts = schemaOf("guild_facts");

  assert.deepEqual(facts, {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {
      topic: { type: "string", enum: ["roster", "raids", "members"] },
      offset: { type: "integer", minimum: 0, maximum: 9007199254740991 },
      query: { type: "string" },
      days: { type: "integer", minimum: 1, maximum: 365 },
      limit: { type: "integer", minimum: 1, maximum: 40 },
    },
    required: ["topic"],
    additionalProperties: false,
  });
  assert.deepEqual(Object.keys(facts.properties), ["topic", "offset", "query", "days", "limit"]);
  assert.deepEqual(facts.required, ["topic"]);
  assert.equal("default" in facts.properties["offset"], false, "offset must not advertise a default for non-roster topics");
  assert.equal("default" in facts.properties["limit"], false, "limit defaults differ between roster (40) and other topics (15)");

  assert.deepEqual(schemaOf("my_time_off"), { type: "object", properties: {}, additionalProperties: false });

  const fileAway = schemaOf("file_my_time_off");

  assert.deepEqual(Object.keys(fileAway.properties), ["from", "to", "reason"]);
  assert.deepEqual(fileAway.required, ["from", "to", "reason"]);
  assert.equal(decodeDateField(fileAway.properties["from"]).description, "First day away, YYYY-MM-DD.");
  assert.equal(decodeDateField(fileAway.properties["to"]).description, "Last day away, YYYY-MM-DD. The same as from for one day.");
  assert.deepEqual(fileAway.properties["reason"], {
    type: "string",
    enum: [...AWAY_REASONS],
    description: "The kind of reason the member gave.",
  });

  const removeAway = schemaOf("remove_my_time_off");

  assert.deepEqual(Object.keys(removeAway.properties), ["noticeId"]);
  assert.deepEqual(removeAway.required, ["noticeId"]);
  assert.deepEqual(removeAway.properties["noticeId"], {
    type: "string",
    minLength: 1,
    maxLength: 40,
    description: "The noticeId of one notice from my_time_off.",
  });

  const guildAway = schemaOf("guild_time_off");

  assert.deepEqual(Object.keys(guildAway.properties), ["from", "to"]);
  assert.equal(guildAway.required, undefined);
  assert.equal(decodeDateField(guildAway.properties["from"]).description, "First day of the range, YYYY-MM-DD. Default: today in guild time.");
  assert.equal(decodeDateField(guildAway.properties["to"]).description, "Last day of the range, YYYY-MM-DD. Default: no end.");

  assert.deepEqual(schemaOf("guild_professions"), {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {},
    additionalProperties: false,
  });

  const myProf = schemaOf("my_professions");

  assert.deepEqual(Object.keys(myProf.properties), ["characterId"]);
  assert.equal(myProf.required, undefined);
  assert.deepEqual(myProf.properties["characterId"], {
    type: "integer",
    minimum: 1,
    maximum: 999_999_999_999,
    description: "An owned active character ID from my_professions.",
  });

  const updateProf = schemaOf("update_my_professions");

  assert.deepEqual(Object.keys(updateProf.properties), ["characterId", "revision", "readToken", "primary", "secondary", "status", "flexible"]);
  assert.deepEqual(updateProf.required, ["characterId", "revision", "readToken"]);
  assert.deepEqual(updateProf.properties["characterId"], myProf.properties["characterId"]);
  assert.deepEqual(updateProf.properties["revision"], {
    type: "integer",
    minimum: 0,
    maximum: 999_999_999,
    description: "The exact revision returned by my_professions; 0 means no saved plan.",
  });
  assert.deepEqual(updateProf.properties["readToken"], {
    type: "string",
    maxLength: 100,
    description: "The signed read receipt from my_professions in this run.",
  });
  assert.deepEqual(updateProf.properties["primary"], {
    description: "Replace the complete primary list. Omit to keep it. Undecided fills an unchosen slot.",
    minItems: 1,
    maxItems: MAX_PRIMARY,
    type: "array",
    items: { type: "string", enum: primaryCodes },
    uniqueItems: true,
  });
  assert.deepEqual(updateProf.properties["secondary"], {
    description: "Replace the complete secondary list. [] removes all. Omit to keep it. For no First Aid with Cooking and Fishing, send only cooking and fishing.",
    maxItems: SECONDARY_PROFESSIONS.length,
    type: "array",
    items: { type: "string", enum: secondaryCodes },
    uniqueItems: true,
  });
  assert.deepEqual(updateProf.properties["status"], {
    description: "Omit to keep the saved answer. Ask the member if no plan exists.",
    type: "string",
    enum: [...PLAN_STATUSES],
  });
  assert.deepEqual(updateProf.properties["flexible"], {
    description: "Would switch for guild coverage. Omit to keep the saved answer. Ask if no plan exists.",
    type: "boolean",
  });
});

test("guild_facts preserves per-topic defaults and strict cross-branch rejection", async () => {
  const seen: ({ readonly topic: string } & Readonly<Record<string, string | number | undefined>>)[] = [];

  const clock = Context.make(RequestTime, { now: "2026-12-16T12:00:00Z" });

  const baseJobs = {
    caller: () => Effect.succeed({ rank: "raider", lead: 0 }),
    roster: unexpected,
    raids: unexpected,
    members: unexpected,
  };

  const services = Context.add(clock, GuildFactsRecords, {
    ...baseJobs,
    roster: values => {
      seen.push({ ...values });

      return Effect.succeed({ members: [], nextOffset: null });
    },
    raids: values => {
      seen.push({ ...values });

      return Effect.succeed({ totals: { raidsHeld: 0, raidsUpcoming: 0, raidsCancelled: 0, firstRaid: null, latestRaid: null }, upcoming: [], past: [], bosses: [] });
    },
  });

  assert.ok(Result.isSuccess(await run(guildFacts, { topic: "roster" }, services)));
  assert.ok(Result.isSuccess(await run(guildFacts, { topic: "raids" }, services)));
  assert.deepEqual(seen, [
    { topic: "roster", offset: 0, limit: 40 },
    { topic: "raids", limit: 15 },
  ]);

  const tool = chatTool(guildFacts, Context.add(clock, GuildFactsRecords, { ...baseJobs, caller: unexpected }));

  for (const invalid of [
    { topic: "roster", query: "Alder" },
    { topic: "roster", offset: -1 },
    { topic: "roster", limit: 41 },
    { topic: "raids", offset: 0 },
    { topic: "raids", days: 0 },
    { topic: "raids", days: 366 },
    { topic: "raids", days: 1.5 },
    { topic: "raids", limit: 0 },
    { topic: "raids", query: "x".repeat(121) },
    { topic: "raids", extra: 1 },
    { topic: "raids", ["__proto__"]: {} },
  ]) {
    const refused = await runFake(tool.run(JSON.stringify(invalid)));

    assert.match(JSON.parse(refused).error, /^Give a topic from roster/u, JSON.stringify(invalid));
  }
});

test("update_my_professions keeps runtime case-folding, receipt order, and slot-specific errors despite narrowed model enums", async () => {
  const base = { characterId: 7, revision: 0 };

  const update = {
    run: boundRun({ prepare: unexpected }, () => professionTools({ FORM_SECRET: "synthetic-profession-test-secret" }, { requester: "member", requestId: "request", now: "2026-12-16T12:00:00Z" }), 1),
  };

  const badReceipt = await update.run(JSON.stringify({ ...base, readToken: "receipt", primary: ["jewelcrafting"] }));

  assert.match(JSON.parse(badReceipt).error, /Read this character's plan/u);

  const savedCalls: { readonly primary: readonly string[]; readonly secondary: readonly string[] }[] = [];

  const services = Context.make(UpdateMyProfessionsRequest, { source: "chat" }).pipe(
    Context.add(RequestTime, { now: "2026-12-16T12:00:00Z" }),
    Context.add(UpdateMyProfessionsAccess, {
      authorize: () => Effect.succeed({
        memberId: "member",
        view: () => Effect.succeed({ character, plan: null }),
        replay: () => Effect.succeed({ status: "none" as const }),
        save: input => {
          savedCalls.push({ primary: input.choices.primary, secondary: input.choices.secondary });

          return Effect.succeed("created" as const);
        },
      }),
    }),
  );

  const folded = await run(updateMyProfessions, {
    ...base,
    primary: [" Alchemy ", "UNDECIDED"],
    secondary: [" FISHING "],
    status: "tentative",
    flexible: true,
  }, services);

  assert.ok(Result.isSuccess(folded));

  for (const [primary, secondary, error] of [
    [["alchemy", "alchemy"], [], "invalid_primary"],
    [["alchemy"], ["mining"], "invalid_secondary"],
  ] as const) {
    const denied = await invoke(updateMyProfessions, {
      ...base, primary: [...primary], secondary: [...secondary], status: "confirmed", flexible: false,
    }, services);

    assert.ok(denied.outcome === "refused");
    assert.equal(projectUpdateMyProfessionsRefusal(denied).error, error);
  }

  assert.deepEqual(savedCalls, [{ primary: ["alchemy", "undecided"], secondary: ["fishing"] }]);

  for (const invalid of [
    { ...base, primary: [] },
    { ...base, primary: ["alchemy", "mining", "tailoring"] },
    { ...base, secondary: ["cooking", "fishing", "first_aid", "extra"] },
    { ...base, extra: true },
  ]) {
    const refused = await update.run(JSON.stringify({ ...invalid, readToken: "receipt" }));

    assert.equal(JSON.parse(refused).error, "Invalid profession update. No changes were made.", JSON.stringify(invalid));
  }
});

test("remaining member and officer actions preserve defaults, optional fields, and input bounds at runtime", async () => {
  const guildProfDenied = await boundTool({ prepare: unexpected }, guildProfessionTool("officer")).run('{"extra":1}');

  assert.equal(guildProfDenied, JSON.stringify({ error: "Guild profession totals take no arguments." }));

  const read = {
    run: boundRun({ prepare: unexpected }, () => professionTools({}, { requester: "member", requestId: "request", now: "2026-12-16T12:00:00Z" }), 0),
  };

  assert.equal(JSON.parse(await read.run('{"characterId":0}')).error, "Give an optional characterId only.");

  const ignored = await runPure(projectMyTimeOffTool(() => Effect.promise(async () => ({ today: "2026-12-16", count: 0, more: 0, notices: [] }))).run("{"));

  assert.equal(ignored, '{"today":"2026-12-16","count":0,"more":0,"notices":[]}');

  const myAway = await invoke(myTimeOff, null, Context.make(AwayListRequest, { source: "chat" }).pipe(
    Context.add(RequestTime, { now: "2026-12-16T18:00:00.000Z" }),
    Context.add(AwayListAccess, {
      authorize: () => Effect.succeed({
        memberId: "raider",
        rank: "raider",
        list: () => Effect.succeed({ status: "ok", notices: [], omittedCount: 0 }),
      }),
    }),
  ));

  assert.deepEqual(myAway, { outcome: "empty", source: "chat", today: "2026-12-16", count: 0, more: 0, notices: [] });

  const awayRanges: (readonly [string, string])[] = [];

  const guildAway = await invoke(guildTimeOff, {}, Context.make(RequestTime, { now: "2026-12-16T18:00:00.000Z" }).pipe(
    Context.add(GuildTimeOffAccess, {
      authorize: () => Effect.succeed({
        memberId: "officer",
        list: ({ from, to }) => {
          awayRanges.push([from, to]);

          return Effect.succeed({ status: "ok", notices: [], truncated: false });
        },
      }),
    }),
  ));

  assert.deepEqual(awayRanges, [["2026-12-16", "9999-12-31"]]);
  assert.equal(guildAway.outcome, "empty");
  assert.deepEqual(guildAway.range, { from: "2026-12-16", to: null });

  const invalidDate = await boundTool({ prepare: unexpected }, guildTimeOffTool("officer", "2026-12-16T18:00:00.000Z")).run('{"from":"2026-02-30"}');

  assert.match(invalidDate, /YYYY-MM-DD/u);

  const fileAwayTool = {
    run: boundRun({ prepare: unexpected }, () => awayTools({ requester: "member", now: "2026-12-16T18:00:00.000Z" }), 1),
  };

  const removeAwayTool = {
    run: boundRun({ prepare: unexpected }, () => awayTools({ requester: "member", now: "2026-12-16T18:00:00.000Z" }), 2),
  };

  assert.match(await fileAwayTool.run(JSON.stringify({ from: "2026-02-30", to: "2026-12-18", reason: "work" })), /YYYY-MM-DD/u);
  assert.match(await removeAwayTool.run(JSON.stringify({ noticeId: "" })), /noticeId/u);
  assert.match(await removeAwayTool.run(JSON.stringify({ noticeId: "x".repeat(41) })), /noticeId/u);

  const [poll] = pollTools({ DISCORD_BOT_TOKEN: "test", DISCORD_GUILD_ID: "guild" }, withDiscordGlobalLimit(unexpected, createDiscordGlobalLimit()), { requestId: "poll", requester: "member", channelId: "channel", dm: true, audience: undefined, ledger: new PrivacyLedger() });

  assert.ok(poll);

  for (const invalidPoll of [
    { question: "   ", answers: ["Yes", "No"] },
    { question: "q".repeat(301), answers: ["Yes", "No"] },
    { question: "Pick one", answers: ["a".repeat(56), "No"] },
    { question: "Pick one", answers: ["Yes", "No"], durationHours: 0 },
    { question: "Pick one", answers: ["Yes", "No"], durationHours: 769 },
    { question: "Pick one", answers: ["Yes", "No"], extra: true },
  ]) {
    assert.match(await runFake(poll.run(JSON.stringify(invalidPoll))), /No poll was posted/u, JSON.stringify(invalidPoll));
  }

  const joinServices = Context.make(RequestTime, { now: "2026-12-16T18:00:00.000Z" }).pipe(
    Context.add(RunRequest, { requestId: "req-parity", optionalRaidsChannelId: undefined }),
    Context.add(RunChanges, {
      reschedule: unexpected, edit: unexpected, cancel: unexpected, cancelSeries: unexpected,
      publish: unexpected, remove: unexpected, join: unexpected, create: unexpected,
    }),
    Context.add(RunRules, { discordTime: unexpected, zoneTime: unexpected, memberRun: unexpected }),
    Context.add(RaidSignup, {
      raid: unexpected, label: unexpected, previous: unexpected, hasEvent: unexpected,
      withdraw: unexpected, character: unexpected, signup: unexpected,
    }),
  );

  const joinTool = chatTool(joinRunAction, joinServices);

  for (const invalidSignup of [
    {},
    { eventId: "not-hex" },
    { eventId: "abcdef0123456789", option: "   " },
    { eventId: "abcdef0123456789", option: "x".repeat(61) },
    { eventId: "abcdef0123456789", option: "Tank", withdraw: true },
    { eventId: "abcdef0123456789", raid: 1 },
    { eventId: "abcdef0123456789", state: "in" },
    { eventId: "abcdef0123456789", characterId: 1 },
    { raid: 0, state: "in" },
    { raid: 1_000_000_000, state: "in" },
    { raid: 1, state: "in", characterId: 0 },
    { raid: 1, state: "in", characterId: 1_000_000_000_000 },
    { raid: 1, state: "in", eventId: "abcdef0123456789" },
    { raid: 1, state: "in", option: "Tank" },
    { raid: 1, state: "in", withdraw: false },
    { raid: 1, state: "in", extra: true },
    { raid: 1, state: "in", ["__proto__"]: {} },
  ]) {
    const failed = await run(joinRunAction, invalidSignup, joinServices);

    assert.ok(Result.isFailure(failed) && failed.failure instanceof InvalidInput, JSON.stringify(invalidSignup));
    assert.equal(await runFake(joinTool.run(JSON.stringify(invalidSignup))), JSON.stringify({ error: JOIN_RUN_INVALID_MESSAGE }), JSON.stringify(invalidSignup));
  }

  const spec = {
    run: boundRun({ prepare: unexpected }, () => specTools({}, { requester: "member", requestId: "request", now: "2026-11-12T12:00:00Z" }), 0),
  };


  for (const invalidSpec of [
    { characterId: 1, spec: "", readToken: "tok" },
    { characterId: 1, spec: "x".repeat(41), readToken: "tok" },
    { characterId: 1, spec: "fury", readToken: "x".repeat(101) },
    { characterId: 1, spec: "fury", role: "caster", readToken: "tok" },
    { characterId: 1, spec: "fury", readToken: "tok", extra: 1 },
  ]) {
    assert.equal(await spec.run(JSON.stringify(invalidSpec)), '{"error":"Invalid spec change. Give characterId, spec and readToken. Nothing was changed."}');
  }
});

test("character and settings contracts keep access, metadata, and chat invalid-input replies", async () => {
  assert.equal(setMySettingsAction.contract, setMySettingsContract);
  assert.equal(manageMyCharactersAction.contract, manageMyCharactersContract);

  const member = new Map(agentToolDefinitions("member").map(entry => [entry.function.name, entry]));
  const officer = new Map(agentToolDefinitions("officer").map(entry => [entry.function.name, entry]));

  for (const action of [setMySettingsAction, manageMyCharactersAction] as const) {
    assert.deepEqual(member.get(action.contract.name), officer.get(action.contract.name), action.contract.name);
    assert.deepEqual(action.contract.access, { access: "write", who: "member", where: "anywhere", private: true }, action.contract.name);
    assert.deepEqual(action.contract.annotations, { readOnly: false }, action.contract.name);
  }

  const tools = effectTools({ prepare: unexpected }, characterTools({ DISCORD_BOT_TOKEN: "token", FORM_SECRET: "synthetic-character-test-secret-32c!" }, withDiscordGlobalLimit(unexpected, createDiscordGlobalLimit()), { requester: "410000000000000001", requestId: "req-char-pin", now: "2026-12-17T12:00:00.000Z" }));

  assert.deepEqual(tools.map(tool => tool.definition.function.name), ["manage_my_characters", "set_my_settings"]);
  const [manageTool, settingsTool] = tools;

  assert.ok(manageTool !== undefined && settingsTool !== undefined);

  const invalidSettings = JSON.stringify({ error: SET_MY_SETTINGS_INVALID_MESSAGE });

  for (const raw of ["{", "null", "[]", "{}", '{"timezone":"ab"}', '{"timezone":"  ab  "}', JSON.stringify({ timezone: "x".repeat(65) }), '{"surveys":"maybe"}', '{"signupReminders":"yes"}', '{"newsPing":"later"}', '{"memory":"off"}', '{"forget":"all"}', '{"extra":1}', '{"timezone":1e400}']) {
    assert.equal(await runPure(settingsTool.run(raw)), invalidSettings, raw);
  }

  const invalidAction = JSON.stringify({ error: MANAGE_MY_CHARACTERS_INVALID_ACTION_MESSAGE });
  const invalidAdd = JSON.stringify({ error: MANAGE_MY_CHARACTERS_INVALID_ADD_MESSAGE });
  const invalidId = JSON.stringify({ error: MANAGE_MY_CHARACTERS_INVALID_ID_MESSAGE });

  for (const [raw, expected] of [
    ["{", invalidAction],
    ["null", invalidAction],
    ["[]", invalidAction],
    ["123", invalidAction],
    ["{}", invalidAction],
    ['{"action":1}', invalidAction],
    ['{"action":"fly"}', invalidAction],
    ['{"action":"toString"}', invalidAction],
    ['{"action":"__proto__"}', invalidAction],
    ['{"action":"add","name":1e400}', invalidAction],
    ['{"action":"main","characterId":1e400,"readToken":"t"}', invalidAction],
    ['{"action":"add"}', invalidAdd],
    ['{"action":"add","name":"ab","class":"rogue","spec":"subtlety"}', invalidAdd],
    ['{"action":"add","name":"Nix Daemon","class":"rogue","spec":"subtlety","extra":1}', invalidAdd],
    ['{"action":"add","__proto__":{}}', invalidAdd],
    ['{"action":"main"}', invalidId],
    ['{"action":"main","characterId":1}', invalidId],
    ['{"action":"main","characterId":0,"readToken":"t"}', invalidId],
    ['{"action":"main","characterId":1,"readToken":"t","extra":1}', invalidId],
    ['{"action":"remove"}', invalidId],
    ['{"action":"remove","characterId":1.5,"readToken":"t"}', invalidId],
  ] as const) {
    assert.equal(await runPure(manageTool.run(raw)), expected, raw);
  }

  assert.equal(manageMyCharactersInvalidMessage(Object.assign(Object.create({ action: "add" }), {})), MANAGE_MY_CHARACTERS_INVALID_ACTION_MESSAGE);
  assert.equal(manageMyCharactersInvalidMessage({ action: "add" }), MANAGE_MY_CHARACTERS_INVALID_ADD_MESSAGE);
  assert.equal(manageMyCharactersInvalidMessage({ action: "remove" }), MANAGE_MY_CHARACTERS_INVALID_ID_MESSAGE);

  const [unconfiguredManage] = effectTools({ prepare: unexpected }, characterTools({ DISCORD_BOT_TOKEN: "token" }, withDiscordGlobalLimit(unexpected, createDiscordGlobalLimit()), { requester: "410000000000000001", requestId: "req-char-pin", now: "2026-12-17T12:00:00.000Z" }));

  assert.ok(unconfiguredManage !== undefined);
  assert.equal(await runPure(unconfiguredManage.run('{"action":"remove","characterId":1,"readToken":"tok","__proto__":{}}')), JSON.stringify({ error: "Character changes are not configured. Nothing was changed." }));
  assert.equal(await runPure(unconfiguredManage.run(JSON.stringify({ action: "remove", characterId: 1, readToken: "tok" }))), JSON.stringify({ error: "Character changes are not configured. Nothing was changed." }));
});

test("character and settings capabilities cover run, chatTool, receipts, refusals, and defects", async () => {
  const unusedSettings = Context.make(MemberSettings, { profileSettings: unexpected, news: unexpected, goalMessages: unexpected, profile: unexpected });

  for (const bad of [{}, { timezone: "ab" }, { memory: "off" }, { forget: "all" }, { timezone: "UTC", extra: true }] as const) {
    const failed = await run(setMySettingsAction, bad, unusedSettings);

    assert.ok(Result.isFailure(failed) && failed.failure instanceof InvalidInput);
  }

  const settingsJobs: MemberSettingsJobs = {
    profileSettings: patch => {
      assert.deepEqual(patch, { timezone: "UTC", surveys: "off", signupReminders: "on" });

      return Effect.succeed({ outcome: "saved", timezone: "UTC", surveys: "off", signupReminders: "on" });
    },
    news: choice => Effect.succeed({ outcome: "saved", message: `News ${choice}.` }),
    goalMessages: choice => Effect.succeed({ outcome: "saved", message: `Goal messages: ${choice}.` }),
    profile: () => Effect.succeed({ rank: "raider", duties: [], timezone: "America/Chicago", surveyOptIn: true, signupReminders: false }),
  };

  const savedAll = await run(setMySettingsAction, { timezone: " UTC ", surveys: "off", signupReminders: "on", newsPing: "on" }, Context.make(MemberSettings, settingsJobs));

  assert.deepEqual(savedAll, Result.succeed({
    outcome: "saved",
    saved: ["Time zone saved: UTC.", "Surveys: off.", "Signup reminders: on.", "News on."],
    results: {
      timezone: { outcome: "saved", message: "Time zone saved: UTC." },
      surveys: { outcome: "saved", message: "Surveys: off." },
      signupReminders: { outcome: "saved", message: "Signup reminders: on." },
      newsPing: { outcome: "saved", message: "News on." },
    },
    timezone: "UTC",
    surveys: "off",
    signupReminders: "on",
  }));

  const refusedSettings = await run(setMySettingsAction, { timezone: "UTC", newsPing: "on" }, Context.make(MemberSettings, {
    profileSettings: () => Effect.succeed({ error: "Settings could not be saved. Nothing was changed. Try again." }),
    news: unexpected,
    goalMessages: unexpected,
    profile: () => Effect.succeed(null),
  }));

  assert.deepEqual(refusedSettings, Result.fail({ error: "Settings could not be saved. Nothing was changed. Try again." }));

  const settingsDefect = new Error("post-dispatch-settings-fault");

  await assert.rejects(
    runFake(chatTool(setMySettingsAction, Context.make(MemberSettings, {
      profileSettings: () => Effect.die(settingsDefect),
      news: unexpected,
      goalMessages: unexpected,
      profile: () => Effect.succeed(null),
    })).run(JSON.stringify({ timezone: "UTC" }))),
    caught => caught === settingsDefect,
  );

  const unusedCharacters = Context.make(MemberCharacters, {
    verify: unexpected, active: unexpected, find: unexpected, main: unexpected, choose: unexpected,
    add: unexpected, promote: unexpected, remove: unexpected, list: unexpected,
  });

  const directChat = chatTool(manageMyCharactersAction, unusedCharacters);
  assert.equal(await runFake(directChat.run('{"action":"add"}')), JSON.stringify({ error: MANAGE_MY_CHARACTERS_INVALID_ADD_MESSAGE }));
  assert.equal(await runFake(directChat.run('{"action":"remove"}')), JSON.stringify({ error: MANAGE_MY_CHARACTERS_INVALID_ID_MESSAGE }));

  for (const bad of [{}, { action: "fly" }, { action: "add", name: "ab", class: "rogue", spec: "subtlety" }, { action: "main", characterId: 0, readToken: "t" }, { action: "remove", characterId: 1, readToken: "t", extra: 1 }] as const) {
    const failed = await run(manageMyCharactersAction, bad, unusedCharacters);

    assert.ok(Result.isFailure(failed) && failed.failure instanceof InvalidInput);
  }

  const existing: ExpectedCharacter = { id: 9, firstName: "Fern", lastName: "Moss", className: "druid", spec: "feral", role: "tank", isMain: false };
  const version = await characterVersion(existing);
  const summary: readonly CharacterSummary[] = [{ id: 9, name: "Fern Moss", class: "mage", spec: "frost", role: "ranged", isMain: false }];

  const defaultCharacters: MemberCharactersJobs = {
    verify: receipt => Effect.succeed(Match.value(receipt).pipe(
      Match.when("good", () => ({ characterId: 9, version })),
      Match.when("stale", () => ({ characterId: 9, version: "old" })),
      Match.orElse(() => null),
    )),
    active: id => Effect.succeed(id === 9 ? existing : null),
    find: () => Effect.succeed(existing),
    main: () => Effect.succeed({ id: 1, name: "Alder Stone" }),
    choose: (_className, value) => Match.value(value).pipe(
      Match.when("frost", () => ({ spec: "frost", role: "ranged" })),
      Match.when("balance", () => ({ spec: "balance", role: "ranged" })),
      Match.orElse(() => ({ spec: "feral", role: "tank" })),
    ),
    add: () => Effect.succeed<CharacterMutationResult>({ outcome: "updated" }),
    promote: () => Effect.succeed<CharacterMutationResult>({ outcome: "main_set" }),
    remove: () => Effect.succeed<CharacterMutationResult>({ outcome: "removed" }),
    list: () => Effect.succeed(summary),
  };

  const withCharacters = (overrides: Partial<MemberCharactersJobs>) => Context.make(MemberCharacters, {
    ...defaultCharacters,
    ...overrides,
  });

  assert.deepEqual(
    await run(manageMyCharactersAction, { action: "add", name: "Fern Moss", class: "druid", spec: "feral", role: "tank" }, withCharacters({ verify: null, add: unexpected, list: unexpected })),
    Result.succeed({ outcome: "unchanged", message: "The caller has this character with this class, spec and role already. Nothing was changed." }),
  );
  assert.deepEqual(
    await run(manageMyCharactersAction, { action: "add", name: "Fern Moss", class: "druid", spec: "balance", characterId: 9, readToken: "good" }, withCharacters({ add: unexpected, list: unexpected })),
    Result.fail({ error: MANAGE_MY_CHARACTERS_SPEC_CHANGE_MESSAGE }),
  );
  assert.deepEqual(
    await run(manageMyCharactersAction, { action: "remove", characterId: 9, readToken: "stale" }, withCharacters({ remove: unexpected })),
    Result.fail({ error: "The character changed after your read. Nothing was changed. Read my_characters again and check the request first." }),
  );
  assert.deepEqual(
    await run(manageMyCharactersAction, { action: "remove", characterId: 9, readToken: "good" }, withCharacters({ remove: () => Effect.succeed({ outcome: "future_signup" }), list: unexpected })),
    Result.fail({ outcome: "refused", error: "That character is signed up for a coming raid. Withdraw with join_run (state out) first. Nothing was changed." }),
  );
  assert.deepEqual(
    await run(manageMyCharactersAction, { action: "main", characterId: 9, readToken: "good" }, withCharacters({})),
    Result.succeed({ outcome: "main_set", message: "Main character set.", characters: summary }),
  );
  assert.deepEqual(
    await run(manageMyCharactersAction, { action: "remove", characterId: 9, readToken: "good" }, withCharacters({})),
    Result.succeed({ outcome: "removed", message: "Character removed.", characters: summary }),
  );
  const leaseError = new LeaseLost("The run is closed.");

  await assert.rejects(
    run(manageMyCharactersAction, { action: "add", name: "Nix Daemon", class: "mage", spec: "frost" }, withCharacters({ find: () => Effect.succeed(null), add: () => Effect.die(leaseError) })),
    caught => caught === leaseError,
  );
});
