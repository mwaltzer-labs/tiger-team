import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { AGENT_CONFIG, agentConfigSchema } from "../../agent/scripts/agent-config.ts";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { Stack } from "alchemy/Stack";
import * as Output from "alchemy/Output";
import { inMemoryState } from "alchemy/State";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";
import ts from "typescript";
import BotStack from "../alchemy.run.ts";
import { memberRoleConfig } from "../src/member-roles.ts";
import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import { MEMBER_ROLE_SETTINGS } from "./member-role-fixtures.ts";
import {
  AGENT_EVAL_SECRET_NAMES,
  BLIZZARD_SECRET_NAMES,
  GOOGLE_CALENDAR_SECRET_NAMES,
  INCIDENT_FIXER_SECRET_NAMES,
  PRODUCTION_SECRET_NAMES,
  WARCRAFT_LOGS_SECRET_NAMES,
  productionSecretNames,
} from "../production-secrets.ts";
import { evaluateStackOffline, extractWorkerSnapshot } from "../../../tools/infra-contract/alchemy-extract.ts";
import {
  AGENT_BUNDLE_MAIN,
  AGENT_SENTRY_CASE,
  ALL_BOT_FEATURE_FLAGS,
  ALL_PROTECTED_BOT_SECRETS,
  BOT_ALL_FLAGS_CASE,
  BOT_RETAINED_MIGRATION_STUBS,
  agentContractRootFiles,
  botContractRootFiles,
  loadAgentStack,
  runInfraContractCheck,
  SYNTHETIC_AGENT_RELEASE,
} from "../../../tools/infra-contract/check.ts";
import {
  formatFindings,
  verifyAgentContract,
  verifyBotSecretContract,
  verifyBotStagePolicy,
  verifyFakeEntrypoints,
  verifyUnconditionalBindingSymmetry,
  verifyWorkerBindings,
  type StageKind,
} from "../../../tools/infra-contract/model.ts";
import {
  agentConfigSnapshot,
  createProgramForConfig,
  extractAgentConsumerContract,
  extractAgentGeneratedTypes,
  extractConsumerContract,
  extractImplementedRpcMethods,
  extractRequiredRpcMethods,
  parseAgentConfigJson,
} from "../../../tools/infra-contract/ts-extract.ts";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

const INFRA_TSCONFIG = path.join(REPO_ROOT, "tools/infra-contract/tsconfig.json");

const AGENT_TSCONFIG = path.join(REPO_ROOT, "apps/agent/tsconfig.json");

const BOT_INDEX = path.join(REPO_ROOT, "apps/bot/src/index.ts");

const BOT_MAIN = path.join(REPO_ROOT, "apps/bot/src/main.ts");

const FAKE_API = path.join(REPO_ROOT, "apps/bot/test/fake-discord/api.ts");

const FAKE_WORKER = path.join(REPO_ROOT, "apps/bot/test/fake-discord/worker.ts");

const AGENT_DTS = path.join(REPO_ROOT, "apps/agent/worker-configuration.d.ts");

const AGENT_WORKER = path.join(REPO_ROOT, "apps/agent/src/worker.ts");

const PI_BOT = path.join(REPO_ROOT, "packages/core/src/pi-bot.ts");

const VALID_FILE = path.join(REPO_ROOT, "tools/infra-contract/__synthetic_type_valid.ts");

const DRIFTED_FILE = path.join(REPO_ROOT, "tools/infra-contract/__synthetic_type_drift.ts");

const validSource = `
import type * as Cloudflare from "@alchemy.run/cloudflare";
import type { AssertNoViolations, BindingContractViolations } from "./types.ts";

interface SyntheticConsumer {
  readonly DB: { prepare(sql: string): { first(): Promise<null> } };
  readonly FILES: { get(key: string): Promise<null> };
  readonly AI_RELAY?: { fetch(url: string): Promise<Response> };
  readonly API_KEY: string;
}

interface SyntheticProvided {
  readonly DB: Cloudflare.D1.Database;
  readonly FILES: Cloudflare.R2.Bucket;
  readonly AI_RELAY: Cloudflare.VpcService.VpcService | undefined;
  readonly API_KEY: string;
}

export type Valid = AssertNoViolations<BindingContractViolations<SyntheticProvided, SyntheticConsumer>>;

interface ModeConsumer {
  readonly MODE: string;
  readonly LABEL: string;
}

type CompleteVariants =
  | { readonly MODE: "a"; readonly LABEL: string }
  | { readonly MODE: "b"; readonly LABEL: string };

export type ValidUnion = AssertNoViolations<BindingContractViolations<CompleteVariants, ModeConsumer>>;
`;

const driftedSource = `
import type * as Cloudflare from "@alchemy.run/cloudflare";
import type { AssertNoViolations, BindingContractViolations } from "./types.ts";

interface SyntheticConsumer {
  readonly DB: { prepare(sql: string): { first(): Promise<null> } };
  readonly FILES: { get(key: string): Promise<null> };
  readonly API_KEY: string;
}

interface MissingDbProvided {
  readonly FILES: Cloudflare.R2.Bucket;
  readonly API_KEY: string;
}

interface MistypedFilesProvided {
  readonly DB: Cloudflare.D1.Database;
  readonly FILES: Cloudflare.D1.Database;
  readonly API_KEY: string;
}

interface UndeclaredProvided {
  readonly DB: Cloudflare.D1.Database;
  readonly FILES: Cloudflare.R2.Bucket;
  readonly API_KEY: string;
  readonly EXTRA_TYPO: string;
}

type FilesContract = Pick<SyntheticConsumer, "FILES">;
export type OptionalFiles = AssertNoViolations<BindingContractViolations<{ FILES?: Cloudflare.R2.Bucket }, FilesContract>>;
export type MaybeFiles = AssertNoViolations<BindingContractViolations<{ FILES: Cloudflare.R2.Bucket | undefined }, FilesContract>>;
export type NoFiles = AssertNoViolations<BindingContractViolations<{ FILES: undefined }, FilesContract>>;
export type Missing = AssertNoViolations<BindingContractViolations<MissingDbProvided, SyntheticConsumer>>;
export type Mistyped = AssertNoViolations<BindingContractViolations<MistypedFilesProvided, SyntheticConsumer>>;
export type Undeclared = AssertNoViolations<BindingContractViolations<UndeclaredProvided, SyntheticConsumer>>;
export type NeverProvided = AssertNoViolations<BindingContractViolations<never, SyntheticConsumer>>;

interface ModeConsumer {
  readonly MODE: string;
  readonly LABEL: string;
}

type AbsentInOneVariant =
  | { readonly MODE: "a"; readonly LABEL: string }
  | { readonly MODE: "b" };

type OptionalInOneVariant =
  | { readonly MODE: "a"; readonly LABEL: string }
  | { readonly MODE: "b"; readonly LABEL?: undefined };

export type AbsentVariant = AssertNoViolations<BindingContractViolations<AbsentInOneVariant, ModeConsumer>>;
export type OptionalVariant = AssertNoViolations<BindingContractViolations<OptionalInOneVariant, ModeConsumer>>;
`;


const BOT_ROOT_FILES = botContractRootFiles(REPO_ROOT);

const AGENT_ROOT_FILES = agentContractRootFiles(REPO_ROOT);

const agentConfig = agentConfigSnapshot(AGENT_CONFIG);

const IMPORT_GUARD = `
import { subscribe } from "node:diagnostics_channel";
const denied = new Set();
for (const channel of ["fs", "child", "net", "worker", "addon", "wasi", "inspector"]) {
  subscribe("node:permission-model:" + channel, (message) => denied.add(message.permission));
}
process.on("exit", () => process.stdout.write(JSON.stringify([...denied].toSorted())));
await import(process.argv[1]);
`;

const decodeDenied = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)));

interface ImportGuardOutcome {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly errorMessage?: string | undefined;
}

function importUnderGuardAsync(specifier: string): Promise<ImportGuardOutcome> {
  return new Promise(resolve => {
    const child = spawn(
      process.execPath,
      ["--permission", "--allow-fs-read=*", "--input-type=module", "--eval", IMPORT_GUARD, specifier],
      { env: {}, stdio: ["ignore", "pipe", "pipe"] },
    );

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const finish = (outcome: ImportGuardOutcome) => {
      if (settled) return;

      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({
        status: null,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        errorMessage: `timed out after 60000ms: ${specifier}`,
      });
    }, 60_000);

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    child.on("error", error => {
      finish({
        status: null,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        errorMessage: error.message,
      });
    });

    child.on("close", status => {
      finish({
        status,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}

function decodeGuardOutcome(specifier: string, outcome: ImportGuardOutcome): readonly string[] {
  assert.equal(outcome.errorMessage, undefined, `${specifier}\n${outcome.errorMessage ?? ""}`);
  assert.equal(outcome.status, 0, `${specifier}\n${outcome.stderr}`);

  return decodeDenied(outcome.stdout);
}

const GUARDED_STACKS = ["../alchemy.run.ts", "../../agent/alchemy.run.ts"] as const;

const IMPURE_GUARD_TARGET = path.join(tmpdir(), `tiger-import-guard-${process.pid}`);

const IMPURE_GUARD_SPECIFIER = `data:text/javascript,${encodeURIComponent(`
    import { spawnSync } from "node:child_process";
    import { writeFileSync } from "node:fs";
    try { writeFileSync(${JSON.stringify(IMPURE_GUARD_TARGET)}, "written"); } catch {}
    setTimeout(() => { try { spawnSync(process.execPath, ["--version"]); } catch {} }, 10);
    await fetch("http://127.0.0.1:47999/").catch(() => {});
  `)}`;

const stackGuardRuns = new Map<string, Promise<ImportGuardOutcome>>(
  GUARDED_STACKS.map(stack => [stack, importUnderGuardAsync(new URL(stack, import.meta.url).href)]),
);

const impureGuardRun = importUnderGuardAsync(IMPURE_GUARD_SPECIFIER);

after(async () => {
  await Promise.allSettled([...stackGuardRuns.values(), impureGuardRun]);
});

const prodBot = extractWorkerSnapshot(await evaluateStackOffline(BotStack, { stage: "prod" }), "Bot", "bot");

let cachedRepoReport: ReturnType<typeof runInfraContractCheck> | undefined;

function getRepoReport(): ReturnType<typeof runInfraContractCheck> {
  cachedRepoReport ??= runInfraContractCheck(REPO_ROOT, {
    getBotProgram,
    getAgentProgram,
  });

  return cachedRepoReport;
}

let cachedBotProgram: ts.Program | undefined;

function getBotProgram(): ts.Program {
  cachedBotProgram ??= createProgramForConfig(INFRA_TSCONFIG, BOT_ROOT_FILES);

  return cachedBotProgram;
}

let cachedAgentProgram: ts.Program | undefined;

function getAgentProgram(): ts.Program {
  cachedAgentProgram ??= createProgramForConfig(AGENT_TSCONFIG, AGENT_ROOT_FILES);

  return cachedAgentProgram;
}

let cachedBotEnvConsumer: ReturnType<typeof extractConsumerContract> | undefined;

function getBotEnvConsumer(): ReturnType<typeof extractConsumerContract> {
  cachedBotEnvConsumer ??= extractConsumerContract(getBotProgram(), {
    envFilePath: BOT_INDEX,
    envTypeName: "Env",
    entryFilePath: BOT_MAIN,
  });

  return cachedBotEnvConsumer;
}

let cachedFakeConsumer: ReturnType<typeof extractConsumerContract> | undefined;

function getFakeConsumer(): ReturnType<typeof extractConsumerContract> {
  cachedFakeConsumer ??= extractConsumerContract(getBotProgram(), {
    envFilePath: FAKE_API,
    envTypeName: "FakeEnv",
    entryFilePath: FAKE_WORKER,
  });

  return cachedFakeConsumer;
}

let cachedAgentConsumer: ReturnType<typeof extractAgentConsumerContract> | undefined;

function getAgentConsumer(): ReturnType<typeof extractAgentConsumerContract> {
  cachedAgentConsumer ??= extractAgentConsumerContract(getAgentProgram(), AGENT_DTS, AGENT_WORKER);

  return cachedAgentConsumer;
}

let cachedRequiredRpcMethods: readonly string[] | undefined;

function getRequiredRpcMethods(): readonly string[] {
  cachedRequiredRpcMethods ??= extractRequiredRpcMethods(getBotProgram(), PI_BOT);

  return cachedRequiredRpcMethods;
}

test("compile-time type contracts accept valid bindings and reject missing, mistyped, and undeclared bindings", () => {
  let typeContractProgram: ts.Program | undefined = createProgramForConfig(
    INFRA_TSCONFIG,
    [VALID_FILE, DRIFTED_FILE],
    {
      overlayFiles: new Map([[VALID_FILE, validSource], [DRIFTED_FILE, driftedSource]]),
      oldProgram: getBotProgram(),
    },
  );

  try {
    const validSf = typeContractProgram.getSourceFile(VALID_FILE);

    assert.ok(validSf !== undefined);
    assert.deepEqual(typeContractProgram.getSemanticDiagnostics(validSf), []);

    const driftedSf = typeContractProgram.getSourceFile(DRIFTED_FILE);

    assert.ok(driftedSf !== undefined);

    const messages = typeContractProgram
      .getSemanticDiagnostics(driftedSf)
      .map(diagnostic => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));

    assert.equal(messages.length, 9, messages.join("\n---\n"));
    assert.equal(messages.filter(message => message.includes('"missing-required"') && message.includes('"FILES"')).length, 3);
    assert.equal(messages.filter(message => message.includes('"missing-required"') && message.includes('"LABEL"')).length, 2);
    assert.ok(messages.some(message => message.includes('"missing-required"') && message.includes('"DB"')));
    assert.ok(messages.some(message => message.includes('"missing-required", RequiredPropertyKeys<SyntheticConsumer>')));
    assert.ok(messages.some(message => message.includes('"kind-mismatch"') && message.includes('"FILES"')));
    assert.ok(messages.some(message => message.includes('"undeclared"') && message.includes('"EXTRA_TYPO"')));
  } finally {
    typeContractProgram = undefined;
  }
});

test("repository infrastructure contract check passes with zero drift across bot and agent", async () => {
  const report = await getRepoReport();

  assert.equal(report.ok, true, formatFindings(report.findings));
  assert.ok(report.summary.botProdBindings > 0);
  assert.ok(report.summary.botTestBindings > 0);
  assert.ok(report.summary.fakeDiscordBindings > 0);
  assert.ok(report.summary.agentProdBindings > report.summary.agentTestBindings, "only production binds the VPC gateway");
});

test("the checker reports enabled agent previews and deployment refuses them", () => {
  const config = Schema.decodeUnknownSync(agentConfigSchema, strictFields)(AGENT_CONFIG);

  for (const flag of ["workers_dev", "preview_urls"]) {
    const changed = { ...config, [flag]: true };
    const snapshot = parseAgentConfigJson(JSON.stringify(changed));

    assert.equal(snapshot.workersDev, flag === "workers_dev");
    assert.equal(snapshot.previewUrls, flag === "preview_urls");
    assert.equal(Option.isSome(Schema.decodeUnknownOption(agentConfigSchema, strictFields)(changed)), false);
  }

  assert.throws(() => parseAgentConfigJson(JSON.stringify({ ...config, unmapped: true })));
});

test("the command context includes optional bindings of the handlers it calls", () => {
  const botProgram = getBotProgram();

  const bindings = (file: string, envTypeName: string) => extractConsumerContract(botProgram, {
    envFilePath: path.join(REPO_ROOT, "apps/bot/src", file),
    envTypeName,
    entryFilePath: BOT_MAIN,
  }).properties;

  const commands = bindings("command-context.ts", "CommandEnv");

  const handlers = [
    ["channel-posts.ts", "ChannelPostEnv"],
    ["away-parser.ts", "AwayParserEnv"],
    ["bounty-board.ts", "BountyEnv"],
    ["loot-board.ts", "LootBoardEnv"],
    ["survey.ts", "SurveyEnv"],
  ] as const;

  const missing = handlers.flatMap(([file, name]) => [...bindings(file, name).keys()].filter(key => !commands.has(key)));

  assert.deepEqual(missing, []);
  const worker = bindings("index.ts", "Env");
  assert.deepEqual([...commands.keys()].filter(key => !worker.has(key)), []);
});

test("bot sub-env consumers are satisfied by production Bot bindings", async () => {
  const subEnvs: readonly (readonly [string, string])[] = [
    ["apps/bot/src/raid-jobs.ts", "RaidJobEnv"],
    ["apps/bot/src/discord-standby.ts", "StandbyEnv"],
    ["apps/bot/src/preparation-commands.ts", "PreparationEnv"],
    ["apps/bot/src/application.ts", "ApplicationEnv"],
    ["apps/bot/src/application-jobs.ts", "ApplicationJobEnv"],
    ["apps/bot/src/events.ts", "EventAppEnv"],
    ["apps/bot/src/sentry-webhook.ts", "SentryHookEnv"],
  ];

  const botProgram = getBotProgram();

  for (const [relativeFile, typeName] of subEnvs) {
    const consumer = extractConsumerContract(botProgram, {
      envFilePath: path.join(REPO_ROOT, relativeFile),
      envTypeName: typeName,
      entryFilePath: BOT_MAIN,
    });

    const findings = verifyWorkerBindings({
      snapshot: prodBot,
      consumer,
      allowedUndeclared: new Set(prodBot.bindings.keys()),
    });

    assert.deepEqual(findings, [], `${typeName} drift:\n${formatFindings(findings)}`);
  }
});

test("only an opted-in production Bot binds the private AI relay, and Workers AI stays bound", async () => {
  const aiBindings = async (stage: string, serviceId: string) => {
    const stack = await evaluateStackOffline(BotStack, {
      stage,
      processEnv: { TIGER_TEAM_AI_RELAY_SERVICE_ID: serviceId },
      config: { E2E_KEY: "synthetic-e2e-key", E2E_DISCORD_PUBLIC_KEY: "00" },
    });

    const snapshot = extractWorkerSnapshot(stack, "Bot", "bot");

    if (stage === "prod") {
      assert.deepEqual(verifyWorkerBindings({
        snapshot,
        consumer: getBotEnvConsumer(),
        allowedUndeclared: BOT_RETAINED_MIGRATION_STUBS,
        stageKindOverrides: new Map([["AI", ["ai"]]]),
      }), []);
    }

    const { bindings } = snapshot;
    const relay = bindings.get("AI_RELAY");

    return { ai: bindings.get("AI")?.kind, relay: relay && [relay.kind, relay.service] };
  };

  assert.deepEqual(await aiBindings("prod", " synthetic-relay "), { ai: "ai", relay: ["vpc_service", "synthetic-relay"] });
  assert.deepEqual(await aiBindings("prod", "  "), { ai: "ai", relay: undefined });
  assert.deepEqual(await aiBindings("prod", ""), { ai: "ai", relay: undefined });
  assert.deepEqual(await aiBindings("e2e-contract", "synthetic-relay"), { ai: "service", relay: undefined });
});

test("bot secret inheritance and conditional Sentry bindings follow feature flags without leaking across stages", async () => {
  const flagCases: readonly (readonly [Readonly<Record<string, string>>, readonly string[]])[] = [
    [{}, PRODUCTION_SECRET_NAMES],
    [{ TIGER_TEAM_AGENT_EVAL: "1" }, [...PRODUCTION_SECRET_NAMES, ...AGENT_EVAL_SECRET_NAMES]],
    [{ TIGER_TEAM_GOOGLE_CALENDAR: "1" }, [...PRODUCTION_SECRET_NAMES, ...GOOGLE_CALENDAR_SECRET_NAMES]],
    [{ TIGER_TEAM_WARCRAFT_LOGS: "1" }, [...PRODUCTION_SECRET_NAMES, ...WARCRAFT_LOGS_SECRET_NAMES]],
    [{ TIGER_TEAM_BLIZZARD_AH: "1" }, [...PRODUCTION_SECRET_NAMES, ...BLIZZARD_SECRET_NAMES]],
    [{ TIGER_TEAM_INCIDENT_FIXER: "1" }, [...PRODUCTION_SECRET_NAMES, ...INCIDENT_FIXER_SECRET_NAMES]],
  ];

  for (const [flags, expected] of flagCases) {
    const stack = await evaluateStackOffline(BotStack, { stage: "prod", processEnv: flags });
    const snapshot = extractWorkerSnapshot(stack, "Bot", "bot");

    const findings = verifyBotSecretContract({
      snapshot,
      expectedInherited: expected,
      allProtectedNames: ALL_PROTECTED_BOT_SECRETS,
      consumer: getBotEnvConsumer(),
    });

    assert.deepEqual(findings, [], formatFindings(findings));
    assert.deepEqual(productionSecretNames(flags), expected);
  }

  const sentryProdStack = await evaluateStackOffline(BotStack, {
    stage: "prod",
    processEnv: { TIGER_TEAM_INCIDENT_FIXER: "1" },
    config: {
      SENTRY_BOT_DSN: "https://synthetic@o0.ingest.sentry.io/1",
      SENTRY_WEBHOOK_SECRET: "synthetic-webhook-secret",
    },
  });

  const sentryProdBot = extractWorkerSnapshot(sentryProdStack, "Bot", "bot");

  assert.equal(sentryProdBot.bindings.get("SENTRY_ENVIRONMENT")?.text, "production");
  assert.equal(sentryProdBot.bindings.get("SENTRY_DSN")?.kind, "secret");
  assert.equal(sentryProdBot.bindings.get("SENTRY_WEBHOOK_SECRET")?.kind, "secret");
  assert.equal(sentryProdBot.bindings.get("SENTRY_INCIDENTS_ENABLED")?.text, "true");

  assert.deepEqual(
    verifyWorkerBindings({
      snapshot: sentryProdBot,
      consumer: getBotEnvConsumer(),
      allowedUndeclared: BOT_RETAINED_MIGRATION_STUBS,
    }),
    [],
  );

  const sentryTestStack = await evaluateStackOffline(BotStack, {
    stage: "e2e-contract",
    processEnv: { TIGER_TEAM_INCIDENT_FIXER: "1" },
    config: {
      E2E_KEY: "synthetic-e2e-key",
      E2E_DISCORD_PUBLIC_KEY: "00",
      SENTRY_BOT_DSN: "https://synthetic@o0.ingest.sentry.io/1",
      SENTRY_WEBHOOK_SECRET: "synthetic-webhook-secret",
    },
  });

  const sentryTestBot = extractWorkerSnapshot(sentryTestStack, "Bot", "bot");

  assert.equal(sentryTestBot.bindings.get("SENTRY_ENVIRONMENT")?.text, "test");
  assert.equal(sentryTestBot.bindings.has("SENTRY_DSN"), false);
  assert.equal(sentryTestBot.bindings.has("SENTRY_WEBHOOK_SECRET"), false);
  assert.equal(sentryTestBot.bindings.has("SENTRY_INCIDENTS_ENABLED"), false);

  const agentStack = await loadAgentStack(SYNTHETIC_AGENT_RELEASE);
  const agentProdStack = await evaluateStackOffline(agentStack, { stage: "prod", ...AGENT_SENTRY_CASE });
  const agentTestStack = await evaluateStackOffline(agentStack, { stage: "e2e-contract", ...AGENT_SENTRY_CASE });
  const agentProd = extractWorkerSnapshot(agentProdStack, "PiAgent", "agent");
  const agentTest = extractWorkerSnapshot(agentTestStack, "PiAgent", "agent");

  assert.equal(agentProd.bindings.get("SENTRY_ENVIRONMENT")?.text, "production");
  assert.equal(agentProd.bindings.get("SENTRY_DSN")?.kind, "secret");
  assert.equal(agentProd.bindings.has("SENTRY_WEBHOOK_SECRET"), false);
  assert.equal(agentProd.bindings.has("SENTRY_INCIDENTS_ENABLED"), false);
  assert.equal(agentTest.bindings.get("SENTRY_ENVIRONMENT")?.text, "test");
  assert.equal(agentTest.bindings.has("SENTRY_DSN"), false);
});

test("personal contact user IDs bind as prod secrets only when provided and never leak to test stages", async () => {
  const contactProdStack = await evaluateStackOffline(BotStack, {
    stage: "prod",
    config: {
      DISCORD_PROFILE_CONTACT_ID: "100000000000000001",
      ALERT_DM_USER_ID: "100000000000000002",
    },
  });

  const contactProdBot = extractWorkerSnapshot(contactProdStack, "Bot", "bot");

  assert.equal(contactProdBot.bindings.get("DISCORD_PROFILE_CONTACT_ID")?.kind, "secret");
  assert.equal(contactProdBot.bindings.get("ALERT_DM_USER_ID")?.kind, "secret");
  assert.deepEqual(
    verifyWorkerBindings({
      snapshot: contactProdBot,
      consumer: getBotEnvConsumer(),
      allowedUndeclared: BOT_RETAINED_MIGRATION_STUBS,
      stageKindOverrides: new Map([["AI", ["ai"]]]),
    }),
    [],
  );

  const emptyProdStack = await evaluateStackOffline(BotStack, {
    stage: "prod",
    config: {
      DISCORD_PROFILE_CONTACT_ID: "",
      ALERT_DM_USER_ID: "",
    },
  });

  const emptyProdBot = extractWorkerSnapshot(emptyProdStack, "Bot", "bot");

  assert.equal(emptyProdBot.bindings.has("DISCORD_PROFILE_CONTACT_ID"), false);
  assert.equal(emptyProdBot.bindings.has("ALERT_DM_USER_ID"), false);

  const contactTestStack = await evaluateStackOffline(BotStack, {
    stage: "e2e-contract",
    config: {
      E2E_KEY: "synthetic-e2e-key",
      E2E_DISCORD_PUBLIC_KEY: "00",
      DISCORD_PROFILE_CONTACT_ID: "100000000000000001",
      ALERT_DM_USER_ID: "100000000000000002",
    },
  });

  const contactTestBot = extractWorkerSnapshot(contactTestStack, "Bot", "bot");

  assert.equal(contactTestBot.bindings.get("DISCORD_PROFILE_CONTACT_ID")?.kind, "text");
  assert.equal(contactTestBot.bindings.get("DISCORD_PROFILE_CONTACT_ID")?.text, "400000000000000099");
  assert.equal(contactTestBot.bindings.has("ALERT_DM_USER_ID"), false);
});

test("deliberate Alchemy binding drift in a synthetic stack fails for missing, mistyped, undeclared, and duplicate bindings", async () => {
  const syntheticStack = Alchemy.Stack(
    "synthetic-drift",
    {
      providers: Cloudflare.providers(),
      state: inMemoryState(),
    },
    Effect.gen(function* () {
      const { stage } = yield* Stack;
      const wrongDb = yield* Cloudflare.D1.Database("WrongFiles", { name: `synthetic-files-${stage}` });

      const worker = yield* Cloudflare.Worker("Bot", {
        name: "tiger-team",
        main: "./src/main.ts",
        workersDev: { enabled: true, previewsEnabled: true },
        env: {
          FILES: wrongDb,
          TYPO_UNUSED_VAR: "drift",
          DISCORD_FAKE: "leak",
        },
      });

      yield* worker.bind("GeneratedService", { bindings: [
        Output.map(Output.literal("test"), () => ({ type: "service" as const, name: "GENERATED", service: "agent", entrypoint: "Chat" })),
      ] });
      yield* worker.bind("DuplicateFiles", { bindings: [{ type: "plain_text", name: "FILES", text: "dup" }] });

      return { ok: true };
    }),
  );

  const compiled = await evaluateStackOffline(syntheticStack, { stage: "prod" });
  const snapshot = extractWorkerSnapshot(compiled, "Bot", "bot");
  const findings = verifyWorkerBindings({ snapshot, consumer: getBotEnvConsumer() });

  assert.equal(snapshot.bindings.get("GENERATED")?.service, "agent");
  assert.equal(snapshot.bindings.get("GENERATED")?.entrypoint, "Chat");
  assert.ok(findings.some(item => item.code === "missing_required_binding" && item.binding === "DB"));
  assert.ok(findings.some(item => item.code === "undeclared_binding" && item.binding === "TYPO_UNUSED_VAR"));
  assert.ok(findings.some(item => item.code === "duplicate_binding" && item.binding === "FILES"));
  assert.ok(
    findings.some(
      item =>
        item.code === "binding_kind_mismatch"
        && item.binding === "FILES"
        && item.actual === "text",
    ),
  );

  const mistypedStack = Alchemy.Stack(
    "synthetic-mistype",
    {
      providers: Cloudflare.providers(),
      state: inMemoryState(),
    },
    Effect.gen(function* () {
      const wrongDb = yield* Cloudflare.D1.Database("WrongFiles", { name: "synthetic-wrong-files" });

      yield* Cloudflare.Worker("Bot", {
        name: "tiger-team",
        main: "./src/main.ts",
        env: { FILES: wrongDb },
      });

      return { ok: true };
    }),
  );

  const mistypedCompiled = await evaluateStackOffline(mistypedStack, { stage: "prod" });
  const mistypedSnapshot = extractWorkerSnapshot(mistypedCompiled, "Bot", "bot");
  const mistypedFindings = verifyWorkerBindings({ snapshot: mistypedSnapshot, consumer: getBotEnvConsumer() });

  assert.ok(
    mistypedFindings.some(
      item =>
        item.code === "binding_kind_mismatch"
        && item.binding === "FILES"
        && item.actual === "d1"
        && item.expected.includes("r2_bucket"),
    ),
  );

  const testStack = await evaluateStackOffline(BotStack, {
    stage: "e2e-contract",
    config: { E2E_KEY: "synthetic-e2e-key", E2E_DISCORD_PUBLIC_KEY: "00" },
  });

  const testBot = extractWorkerSnapshot(testStack, "Bot", "bot");
  const policyFindings = verifyBotStagePolicy({ prod: snapshot, test: testBot });

  assert.ok(policyFindings.some(item => item.code === "stage_policy_violation" && item.rule === "no-test-bindings-in-prod"));
  assert.ok(policyFindings.some(item => item.code === "stage_policy_violation" && item.rule === "previews-disabled"));
  assert.ok(policyFindings.some(item => item.code === "stage_policy_violation" && item.rule === "prod-deletion-protection"));
  assert.ok(
    policyFindings.some(
      item => item.code === "stage_policy_violation" && item.rule === "prod-bindings-present" && item.detail.includes("PI_AGENT"),
    ),
  );
});

test("deliberate consumer Env and class export drift via synthetic TypeScript overlays fails verification", async () => {
  const testStack = await evaluateStackOffline(BotStack, {
    stage: "e2e-contract",
    config: { E2E_KEY: "synthetic-e2e-key", E2E_DISCORD_PUBLIC_KEY: "00" },
  });

  const testBot = extractWorkerSnapshot(testStack, "Bot", "bot");

  const driftedIndex = readFileSync(BOT_INDEX, "utf8").replace(
    "readonly PUBLIC_SITE_ORIGIN: string;",
    "readonly PUBLIC_SITE_ORIGIN: string;\n  readonly UNWIRED_REQUIRED_BINDING: string;",
  );

  const driftedMain = readFileSync(BOT_MAIN, "utf8").replace(
    "export const EventObject =",
    "const EventObject =",
  );

  const driftedFakeWorker = readFileSync(FAKE_WORKER, "utf8").replace(
    "export class FakeAi",
    "class FakeAi",
  );

  const driftedProgram = createProgramForConfig(INFRA_TSCONFIG, BOT_ROOT_FILES, {
    overlayFiles: new Map([
      [BOT_INDEX, driftedIndex],
      [BOT_MAIN, driftedMain],
      [FAKE_WORKER, driftedFakeWorker],
    ]),
    oldProgram: getBotProgram(),
  });

  const driftedBotConsumer = extractConsumerContract(driftedProgram, {
    envFilePath: BOT_INDEX,
    envTypeName: "Env",
    entryFilePath: BOT_MAIN,
  });

  const driftedFakeConsumer = extractConsumerContract(driftedProgram, {
    envFilePath: FAKE_API,
    envTypeName: "FakeEnv",
    entryFilePath: FAKE_WORKER,
  });

  const botFindings = verifyWorkerBindings({
    snapshot: prodBot,
    consumer: driftedBotConsumer,
    allowedUndeclared: BOT_RETAINED_MIGRATION_STUBS,
  });

  assert.ok(botFindings.some(item => item.code === "missing_required_binding" && item.binding === "UNWIRED_REQUIRED_BINDING"));
  assert.ok(botFindings.some(item => item.code === "missing_class_export" && item.symbol === "EventObject"));

  const fakeFindings = verifyFakeEntrypoints(testBot, driftedFakeConsumer);

  assert.ok(fakeFindings.some(item => item.code === "missing_class_export" && item.symbol === "FakeAi"));
});

test("deliberate agent config, generated type, evaluated stack, and RPC drift fails verification", async () => {
  const driftedAgentStack = Alchemy.Stack(
    "synthetic-agent-drift",
    {
      providers: Cloudflare.providers(),
      state: inMemoryState(),
    },
    Effect.gen(function* () {
      yield* Cloudflare.Worker("PiAgent", {
        name: "tiger-team-pi-renamed",
        main: "./synthetic/worker.js",
        domain: "agent.example.com",
        workersDev: { enabled: false, previewsEnabled: false },
        compatibility: { date: "2020-01-01", flags: ["nodejs_compat"] },
        observability: { enabled: false, logs: { enabled: true, invocationLogs: true } },
        env: {
          ...agentConfig.vars,
          PI_RELEASE_ID: SYNTHETIC_AGENT_RELEASE,
          SENTRY_INCIDENTS_ENABLED: "true",
          AI: Cloudflare.Workers.AI(),
          CONVERSATIONS: Cloudflare.DurableObject("CONVERSATIONS", { className: "TigerConversation" }),
          BOT_RUNS: Cloudflare.DurableObject("BOT_RUNS", { className: "WrongRun" }),
          MODEL_GATEWAY: Cloudflare.VpcService.VpcService.lookup({ serviceId: "synthetic-wrong-service" }),
        },
      });

      return { workerName: "tiger-team-pi" };
    }),
  );

  const driftedProd = extractWorkerSnapshot(await evaluateStackOffline(driftedAgentStack, { stage: "prod" }), "PiAgent", "agent");
  const driftedTest = extractWorkerSnapshot(await evaluateStackOffline(driftedAgentStack, { stage: "e2e-contract" }), "PiAgent", "agent");

  const driftedAgentConfig = parseAgentConfigJson(JSON.stringify({
    ...AGENT_CONFIG,
    migrations: [
      AGENT_CONFIG.migrations[0],
      { tag: "v1", new_sqlite_classes: [] },
    ],
  }));

  const driftedDts = readFileSync(AGENT_DTS, "utf8").replace(
    '\tBOT_RUNS: DurableObjectNamespace<import("./src/worker").BotRun>;\n',
    "",
  );

  const driftedWorker = readFileSync(AGENT_WORKER, "utf8").replace("async describeImage(", "async renamedImage(").replace(
    "async pollBot(",
    "async renamedPollBot(",
  );

  const driftedAgentProgram = createProgramForConfig(AGENT_TSCONFIG, AGENT_ROOT_FILES, {
    overlayFiles: new Map([
      [AGENT_DTS, driftedDts],
      [AGENT_WORKER, driftedWorker],
    ]),
    oldProgram: getAgentProgram(),
  });

  const findings = verifyAgentContract({
    config: driftedAgentConfig,
    generatedTypes: extractAgentGeneratedTypes(driftedAgentProgram, AGENT_DTS),
    consumer: extractAgentConsumerContract(driftedAgentProgram, AGENT_DTS, AGENT_WORKER),
    rpcContract: {
      requiredMethods: getRequiredRpcMethods(),
      implementedMethods: extractImplementedRpcMethods(driftedAgentProgram, AGENT_WORKER),
    },
    prod: driftedProd,
    test: driftedTest,
    release: SYNTHETIC_AGENT_RELEASE,
    bundleMain: AGENT_BUNDLE_MAIN,
    botProdSnapshot: prodBot,
  });

  const violates = (stage: StageKind, rule: string, text = ""): boolean =>
    findings.some(item => item.code === "stage_policy_violation" && item.stage === stage && item.rule === rule && item.detail.includes(text));

  for (const rule of [
    "agent-name",
    "stack-output",
    "prebuilt-bundle",
    "no-domain",
    "compatibility-date",
    "compatibility-flags",
    "observability",
    "adopt-existing",
    "prod-deletion-protection",
    "schema-id",
    "no-incident-hooks",
    "durable-object",
    "prod-vpc-service",
  ]) {
    assert.ok(violates("prod", rule), `prod ${rule}\n${formatFindings(findings)}`);
  }

  assert.ok(violates("prod", "text-binding", "SENTRY_RELEASE"));
  assert.ok(violates("test", "text-binding", "MODEL_FALLBACK_ID"));
  assert.ok(violates("test", "no-vpc-in-test", "MODEL_GATEWAY"));
  assert.ok(!violates("test", "test-destroyable"));
  assert.ok(findings.some(item => item.code === "missing_class_export" && item.symbol === "WrongRun"));
  assert.ok(findings.some(item => item.code === "agent_config_drift" && item.detail.includes("duplicate migration tag v1")));
  assert.ok(findings.some(item => item.code === "agent_config_drift" && item.detail.includes("no SQLite migration")));
  assert.ok(findings.some(item => item.code === "agent_config_drift" && item.detail.includes("missing from __BaseEnv_Env")));
  assert.ok(findings.some(item => item.code === "cross_worker_service_mismatch" && item.detail.includes("tiger-team-pi-renamed")));
  assert.ok(findings.some(item => item.code === "cross_worker_service_mismatch" && item.detail.includes("pollBot")));
  assert.ok(!findings.some(item => item.detail.includes("describeImage")), "the image RPC is optional");
});

for (const stack of GUARDED_STACKS) {
  test(`importing ${stack} writes no file, uses no network and starts no process`, async () => {
    const run = stackGuardRuns.get(stack);

    assert.ok(run !== undefined);
    assert.deepEqual(decodeGuardOutcome(new URL(stack, import.meta.url).href, await run), []);
  });
}

test("the stack import guard records a write, a request and a delayed process that the module hides", async () => {
  assert.deepEqual(decodeGuardOutcome(IMPURE_GUARD_SPECIFIER, await impureGuardRun), ["ChildProcess", "FileSystemWrite", "Net"]);
  assert.equal(existsSync(IMPURE_GUARD_TARGET), false);
});

test("JOBS_DLQ_NAME is required on Bot Env and matches the stage DeadJobs queue in prod and test", async () => {
  assert.equal(getBotEnvConsumer().properties.get("JOBS_DLQ_NAME")?.required, true);

  const testStack = await evaluateStackOffline(BotStack, {
    stage: "e2e-contract",
    config: { E2E_KEY: "synthetic-e2e-key", E2E_DISCORD_PUBLIC_KEY: "00" },
  });

  const testBot = extractWorkerSnapshot(testStack, "Bot", "bot");

  assert.equal(prodBot.bindings.get("JOBS_DLQ_NAME")?.text, "tiger-team-jobs-dlq");
  assert.equal(prodBot.bindings.get("JOBS_DLQ_NAME")?.text, prodBot.resourceNames.get("DeadJobs"));
  assert.equal(testBot.bindings.get("JOBS_DLQ_NAME")?.text, "tiger-team-jobs-dlq-e2e-contract");
  assert.equal(testBot.bindings.get("JOBS_DLQ_NAME")?.text, testBot.resourceNames.get("DeadJobs"));

  const wrongDlqStack = Alchemy.Stack(
    "synthetic-dlq-mismatch",
    {
      providers: Cloudflare.providers(),
      state: inMemoryState(),
    },
    Effect.gen(function* () {
      const { stage } = yield* Stack;
      yield* Cloudflare.Queues.Queue("DeadJobs", { name: `tiger-team-jobs-dlq-${stage}` });

      yield* Cloudflare.Worker("Bot", {
        name: `tiger-team-${stage}`,
        main: "./src/main.ts",
        env: {
          JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
        },
      });

      return { ok: true };
    }),
  );

  const wrongTest = extractWorkerSnapshot(await evaluateStackOffline(wrongDlqStack, { stage: "e2e-contract" }), "Bot", "bot");
  const policyFindings = verifyBotStagePolicy({ prod: prodBot, test: wrongTest });

  assert.ok(
    policyFindings.some(item => item.code === "stage_policy_violation" && item.stage === "test" && item.rule === "jobs-dlq-name"),
    formatFindings(policyFindings),
  );
});

test("marking an unconditional Alchemy binding as optional on Bot or Agent Env fails symmetry verification", async () => {
  const testStack = await evaluateStackOffline(BotStack, {
    stage: "e2e-contract",
    config: { E2E_KEY: "synthetic-e2e-key", E2E_DISCORD_PUBLIC_KEY: "00" },
  });

  const testBot = extractWorkerSnapshot(testStack, "Bot", "bot");

  const optionalBotIndex = readFileSync(BOT_INDEX, "utf8")
    .replace("readonly CRAFT_FILES: NonNullable<AddonEnv[\"CRAFT_FILES\"]>;", "readonly CRAFT_FILES?: AddonEnv[\"CRAFT_FILES\"];")
    .replace("readonly RELEASE_ID: string;", "readonly RELEASE_ID?: string;");

  const driftedBotProgram = createProgramForConfig(INFRA_TSCONFIG, BOT_ROOT_FILES, {
    overlayFiles: new Map([[BOT_INDEX, optionalBotIndex]]),
    oldProgram: getBotProgram(),
  });

  const driftedBotConsumer = extractConsumerContract(driftedBotProgram, {
    envFilePath: BOT_INDEX,
    envTypeName: "Env",
    entryFilePath: BOT_MAIN,
  });

  const botFindings = verifyUnconditionalBindingSymmetry({
    prod: prodBot,
    test: testBot,
    consumer: driftedBotConsumer,
    allowedUndeclared: BOT_RETAINED_MIGRATION_STUBS,
  });

  assert.ok(
    botFindings.some(item => item.code === "optional_unconditional_binding" && item.worker === "bot" && item.binding === "CRAFT_FILES"),
    formatFindings(botFindings),
  );
  assert.ok(
    botFindings.some(item => item.code === "optional_unconditional_binding" && item.worker === "bot" && item.binding === "RELEASE_ID"),
    formatFindings(botFindings),
  );
  assert.equal(botFindings.some(item => "binding" in item && item.binding === "GIPHY_API_KEY"), false, "optional secrets stay exempt");
  assert.equal(botFindings.some(item => "binding" in item && item.binding === "PI_AGENT"), false, "prod-only bindings stay exempt");

  const agentStack = await loadAgentStack(SYNTHETIC_AGENT_RELEASE);
  const agentProd = extractWorkerSnapshot(await evaluateStackOffline(agentStack, { stage: "prod", ...AGENT_SENTRY_CASE }), "PiAgent", "agent");
  const agentTest = extractWorkerSnapshot(await evaluateStackOffline(agentStack, { stage: "e2e-contract", ...AGENT_SENTRY_CASE }), "PiAgent", "agent");

  const optionalAgentWorker = readFileSync(AGENT_WORKER, "utf8").replace(
    "readonly SENTRY_ENVIRONMENT: string;",
    "readonly SENTRY_ENVIRONMENT?: string | undefined;",
  );

  const driftedAgentProgram = createProgramForConfig(AGENT_TSCONFIG, AGENT_ROOT_FILES, {
    overlayFiles: new Map([[AGENT_WORKER, optionalAgentWorker]]),
    oldProgram: getAgentProgram(),
  });

  const driftedAgentConsumer = extractAgentConsumerContract(driftedAgentProgram, AGENT_DTS, AGENT_WORKER);

  const agentFindings = verifyUnconditionalBindingSymmetry({
    prod: agentProd,
    test: agentTest,
    consumer: driftedAgentConsumer,
    allowedUndeclared: new Set(["PI_SCHEMA_ID"]),
  });

  assert.ok(
    agentFindings.some(item => item.code === "optional_unconditional_binding" && item.worker === "agent" && item.binding === "SENTRY_ENVIRONMENT"),
    formatFindings(agentFindings),
  );
  assert.equal(agentFindings.some(item => "binding" in item && item.binding === "MODEL_GATEWAY"), false, "prod-only VPC bindings stay exempt");
  assert.equal(agentFindings.some(item => "binding" in item && item.binding === "SENTRY_DSN"), false, "optional secrets stay exempt");
});

test("BOT_ENV_DEFAULTS keeps JSON role maps parseable when combined with MEMBER_ROLE_SETTINGS", () => {
  const config = memberRoleConfig({ ...BOT_ENV_DEFAULTS, ...MEMBER_ROLE_SETTINGS });

  assert.ok(config !== null, "memberRoleConfig must parse BOT_ENV_DEFAULTS + MEMBER_ROLE_SETTINGS");
});

test("undecodable wire bindings and unresolved Output bindings emit undecoded_binding drift instead of being skipped", async () => {
  const stack = Alchemy.Stack(
    "synthetic-undecoded-binding",
    {
      providers: Cloudflare.providers(),
      state: inMemoryState(),
    },
    Effect.gen(function* () {
      const worker = yield* Cloudflare.Worker("Bot", {
        name: "tiger-team",
        main: "./src/main.ts",
        env: {},
      });

      yield* worker.bind("UnmappedVersion", {
        bindings: [{ type: "version_metadata", name: "UNMAPPED_VERSION" }],
      });
      yield* worker.bind("UnresolvedOutput", {
        bindings: [Output.literal({ type: "plain_text", name: "UNRESOLVED_OUT", text: "x" })],
      });

      return { ok: true };
    }),
  );

  const compiled = await evaluateStackOffline(stack, { stage: "prod" });
  const snapshot = extractWorkerSnapshot(compiled, "Bot", "bot");
  const findings = verifyWorkerBindings({ snapshot, consumer: getBotEnvConsumer() });

  assert.ok(
    findings.some(item => item.code === "undecoded_binding" && item.binding === "UNMAPPED_VERSION"),
    formatFindings(findings),
  );
  assert.ok(
    findings.some(item => item.code === "undecoded_binding" && item.detail.includes("Output")),
    formatFindings(findings),
  );
});

test("Output-wrapped binding containers resolve offline or emit undecoded_binding drift", async () => {
  const stack = Alchemy.Stack(
    "synthetic-output-containers",
    {
      providers: Cloudflare.providers(),
      state: inMemoryState(),
    },
    Effect.gen(function* () {
      const worker = yield* Cloudflare.Worker("Bot", {
        name: "tiger-team",
        main: "./src/main.ts",
        env: {},
      });

      yield* worker.bind(
        "LiteralWrapped",
        Output.literal({
          bindings: [{ type: "plain_text", name: "LITERAL_WRAPPED_VAR", text: "ok" }],
        }),
      );
      yield* worker.bind(
        "MappedWrapped",
        Output.map(Output.literal("mapped-value"), value => ({
          bindings: [{ type: "plain_text", name: "MAPPED_WRAPPED_VAR", text: value }],
        })),
      );
      yield* worker.bind(
        "OpaqueWrapped",
        Output.fromEffect(Effect.succeed({
          bindings: [{ type: "plain_text", name: "OPAQUE_WRAPPED_VAR", text: "hidden" }],
        })),
      );

      return { ok: true };
    }),
  );

  const compiled = await evaluateStackOffline(stack, { stage: "prod" });
  const snapshot = extractWorkerSnapshot(compiled, "Bot", "bot");
  const findings = verifyWorkerBindings({ snapshot, consumer: getBotEnvConsumer() });

  assert.equal(snapshot.bindings.get("LITERAL_WRAPPED_VAR")?.text, "ok");
  assert.equal(snapshot.bindings.get("MAPPED_WRAPPED_VAR")?.text, "mapped-value");
  assert.ok(
    findings.some(item => item.code === "undeclared_binding" && item.binding === "LITERAL_WRAPPED_VAR"),
    formatFindings(findings),
  );
  assert.ok(
    findings.some(item => item.code === "undeclared_binding" && item.binding === "MAPPED_WRAPPED_VAR"),
    formatFindings(findings),
  );
  assert.ok(
    findings.some(item => item.code === "undecoded_binding" && item.binding === "OpaqueWrapped"),
    formatFindings(findings),
  );
});

test("unresolved Output fields on binding entries emit undecoded_binding and cannot bypass entrypoint checks", async () => {
  const fakeConsumer = getFakeConsumer();

  const stack = Alchemy.Stack(
    "synthetic-unresolved-fields",
    {
      providers: Cloudflare.providers(),
      state: inMemoryState(),
    },
    Effect.gen(function* () {
      const worker = yield* Cloudflare.Worker("Bot", {
        name: "tiger-team",
        main: "./src/main.ts",
        env: {},
      });

      yield* worker.bind("UnresolvedEntrypoint", {
        bindings: [{
          type: "service",
          name: "AI",
          service: "fake-discord",
          entrypoint: Output.fromEffect(Effect.succeed("MissingFakeEntrypoint")),
        }],
      });
      yield* worker.bind("UnresolvedService", {
        bindings: [{
          type: "service",
          name: "PI_AGENT",
          service: Output.fromEffect(Effect.succeed("tiger-team-pi")),
        }],
      });
      yield* worker.bind("UnresolvedText", {
        bindings: [{
          type: "plain_text",
          name: "PUBLIC_SITE_ORIGIN",
          text: Output.fromEffect(Effect.succeed("https://example.invalid")),
        }],
      });
      yield* worker.bind("UnresolvedDataset", {
        bindings: [{
          type: "analytics_engine",
          name: "FUNNEL",
          dataset: Output.fromEffect(Effect.succeed("wrong_dataset")),
        }],
      });

      return { ok: true };
    }),
  );

  const compiled = await evaluateStackOffline(stack, { stage: "e2e-contract" });
  const snapshot = extractWorkerSnapshot(compiled, "Bot", "bot");
  const findings = verifyWorkerBindings({ snapshot, consumer: getBotEnvConsumer() });
  const fakeFindings = verifyFakeEntrypoints(snapshot, fakeConsumer);

  for (const name of ["AI", "PI_AGENT", "PUBLIC_SITE_ORIGIN", "FUNNEL"]) {
    assert.ok(
      findings.some(item => item.code === "undecoded_binding" && item.binding === name),
      `expected undecoded_binding for ${name}\n${formatFindings(findings)}`,
    );
  }

  assert.ok(
    fakeFindings.some(item => item.code === "undecoded_binding" && item.binding === "AI"),
    formatFindings(fakeFindings),
  );
});

test("generated Output.map service bindings resolve literal objects and fail closed on unresolvable inputs", async () => {
  const fakeConsumer = getFakeConsumer();

  const literalObjectStack = Alchemy.Stack(
    "synthetic-generated-service-literal-object",
    {
      providers: Cloudflare.providers(),
      state: inMemoryState(),
    },
    Effect.gen(function* () {
      const worker = yield* Cloudflare.Worker("Bot", {
        name: "tiger-team",
        main: "./src/main.ts",
        env: {},
      });

      yield* worker.bind("GeneratedFakeAi", {
        bindings: [
          Output.map(Output.literal({ name: "MissingFakeEntrypoint" }), v => ({
            type: "service" as const,
            name: "AI",
            service: "tiger-team-fake-discord-e2e-contract",
            entrypoint: v.name,
          })),
        ],
      });

      return { ok: true };
    }),
  );

  const literalCompiled = await evaluateStackOffline(literalObjectStack, { stage: "e2e-contract" });
  const literalSnapshot = extractWorkerSnapshot(literalCompiled, "Bot", "bot");
  const literalFakeFindings = verifyFakeEntrypoints(literalSnapshot, fakeConsumer);

  assert.equal(literalSnapshot.bindings.get("AI")?.entrypoint, "MissingFakeEntrypoint");
  assert.ok(
    literalFakeFindings.some(
      item => item.code === "missing_class_export" && item.binding === "AI" && item.symbol === "MissingFakeEntrypoint",
    ),
    formatFindings(literalFakeFindings),
  );

  const unresolvableInputStack = Alchemy.Stack(
    "synthetic-generated-service-unresolvable-input",
    {
      providers: Cloudflare.providers(),
      state: inMemoryState(),
    },
    Effect.gen(function* () {
      const worker = yield* Cloudflare.Worker("Bot", {
        name: "tiger-team",
        main: "./src/main.ts",
        env: {},
      });

      yield* worker.bind("OpaqueMappedService", {
        bindings: [
          Output.map(Output.fromEffect(Effect.succeed({ name: "MissingFakeEntrypoint" })), v => ({
            type: "service" as const,
            name: "AI",
            service: "tiger-team-fake-discord-e2e-contract",
            entrypoint: v.name,
          })),
        ],
      });

      return { ok: true };
    }),
  );

  const unresolvableCompiled = await evaluateStackOffline(unresolvableInputStack, { stage: "e2e-contract" });
  const unresolvableSnapshot = extractWorkerSnapshot(unresolvableCompiled, "Bot", "bot");
  const unresolvableFindings = verifyWorkerBindings({ snapshot: unresolvableSnapshot, consumer: getBotEnvConsumer() });
  const unresolvableFakeFindings = verifyFakeEntrypoints(unresolvableSnapshot, fakeConsumer);

  assert.equal(unresolvableSnapshot.bindings.has("AI"), false);
  assert.ok(
    unresolvableFindings.some(item => item.code === "undecoded_binding"),
    formatFindings(unresolvableFindings),
  );
  assert.ok(
    unresolvableFakeFindings.some(item => item.code === "undecoded_binding"),
    formatFindings(unresolvableFakeFindings),
  );
});

test("nested Output.map chains and Output-wrapped binding names resolve offline or record undecoded_binding", async () => {
  const stack = Alchemy.Stack(
    "synthetic-nested-outputs-and-names",
    {
      providers: Cloudflare.providers(),
      state: inMemoryState(),
    },
    Effect.gen(function* () {
      const worker = yield* Cloudflare.Worker("Bot", {
        name: "tiger-team",
        main: "./src/main.ts",
        env: {},
      });

      yield* worker.bind(
        "ChainedContainer",
        Output.map(
          Output.map(Output.literal(["CHAIN_VAR", "chain-value"]), items => ({ key: items[0], val: items[1] })),
          pair => ({
            bindings: [{ type: "plain_text" as const, name: pair.key ?? "", text: pair.val ?? "" }],
          }),
        ),
      );
      yield* worker.bind("LiteralNameEntry", {
        bindings: [{ type: "plain_text", name: Output.literal("LITERAL_NAME_VAR"), text: "ok" }],
      });
      yield* worker.bind("UnresolvedNameEntry", {
        bindings: [{ type: "plain_text", name: Output.fromEffect(Effect.succeed("HIDDEN_VAR")), text: "ok" }],
      });

      return { ok: true };
    }),
  );

  const compiled = await evaluateStackOffline(stack, { stage: "prod" });
  const snapshot = extractWorkerSnapshot(compiled, "Bot", "bot");
  const findings = verifyWorkerBindings({ snapshot, consumer: getBotEnvConsumer() });

  assert.equal(snapshot.bindings.get("CHAIN_VAR")?.text, "chain-value");
  assert.equal(snapshot.bindings.get("LITERAL_NAME_VAR")?.text, "ok");
  assert.ok(
    findings.some(item => item.code === "undeclared_binding" && item.binding === "CHAIN_VAR"),
    formatFindings(findings),
  );
  assert.ok(
    findings.some(item => item.code === "undeclared_binding" && item.binding === "LITERAL_NAME_VAR"),
    formatFindings(findings),
  );
  assert.ok(
    findings.some(item => item.code === "undecoded_binding" && item.detail.includes("name")),
    formatFindings(findings),
  );
});

test("runInfraContractCheck evaluates BotStack with all feature flags enabled so flagged bindings are checked against BotEnv", async () => {
  const report = await getRepoReport();

  assert.equal(report.ok, true, formatFindings(report.findings));
  assert.ok(
    report.summary.botAllFlagsProdBindings > report.summary.botProdBindings,
    `expected botAllFlagsProdBindings > ${report.summary.botProdBindings}, got ${report.summary.botAllFlagsProdBindings}`,
  );

  const calendarFile = path.join(REPO_ROOT, "apps/bot/src/cartridges/google-calendar/service.ts");
  const driftedCalendar = readFileSync(calendarFile, "utf8").replace("readonly GOOGLE_CLIENT_ID?: string;\n", "");

  const driftedProgram = createProgramForConfig(INFRA_TSCONFIG, BOT_ROOT_FILES, {
    overlayFiles: new Map([[calendarFile, driftedCalendar]]),
    oldProgram: getBotProgram(),
  });

  const driftedBotConsumer = extractConsumerContract(driftedProgram, {
    envFilePath: BOT_INDEX,
    envTypeName: "Env",
    entryFilePath: BOT_MAIN,
  });

  const allFlagsStack = await evaluateStackOffline(BotStack, {
    stage: "prod",
    ...BOT_ALL_FLAGS_CASE,
  });

  const allFlagsBot = extractWorkerSnapshot(allFlagsStack, "Bot", "bot");

  const defaultFindings = verifyWorkerBindings({
    snapshot: prodBot,
    consumer: driftedBotConsumer,
    allowedUndeclared: BOT_RETAINED_MIGRATION_STUBS,
    stageKindOverrides: new Map([["AI", ["ai"]]]),
  });

  assert.equal(
    defaultFindings.some(item => "binding" in item && item.binding === "GOOGLE_CLIENT_ID"),
    false,
    "default-flag prod stack omits Google Calendar bindings",
  );

  const allFlagsFindings = [
    ...verifyWorkerBindings({
      snapshot: allFlagsBot,
      consumer: driftedBotConsumer,
      allowedUndeclared: BOT_RETAINED_MIGRATION_STUBS,
      stageKindOverrides: new Map([["AI", ["ai"]]]),
    }),
    ...verifyBotSecretContract({
      snapshot: allFlagsBot,
      expectedInherited: productionSecretNames(ALL_BOT_FEATURE_FLAGS),
      allProtectedNames: ALL_PROTECTED_BOT_SECRETS,
      consumer: driftedBotConsumer,
    }),
  ];

  assert.ok(
    allFlagsFindings.some(item => item.code === "undeclared_binding" && item.binding === "GOOGLE_CLIENT_ID"),
    formatFindings(allFlagsFindings),
  );
  assert.ok(
    allFlagsFindings.some(item => item.code === "secret_contract_drift" && item.binding === "GOOGLE_CLIENT_ID"),
    formatFindings(allFlagsFindings),
  );
});

test("swapped Durable Object and Workflow binding className targets emit binding_class_mismatch for Bot and Agent", async () => {
  const swappedBotStack = Alchemy.Stack(
    "synthetic-swapped-targets",
    {
      providers: Cloudflare.providers(),
      state: inMemoryState(),
    },
    Effect.gen(function* () {
      yield* Cloudflare.Worker("Bot", {
        name: "tiger-team",
        main: "./src/main.ts",
        env: {
          DISCORD_GATEWAY: Cloudflare.DurableObject("DiscordGateway", { className: "EventObject" }),
          EVENT_OBJECT: Cloudflare.DurableObject("EventObject", { className: "DiscordGateway" }),
          PREP_DRAFT: Cloudflare.Workflow("synthetic-prep-draft", { className: "RaidReviewWorkflow" }),
        },
      });

      return { ok: true };
    }),
  );

  const swappedBot = extractWorkerSnapshot(await evaluateStackOffline(swappedBotStack, { stage: "prod" }), "Bot", "bot");
  const botFindings = verifyWorkerBindings({ snapshot: swappedBot, consumer: getBotEnvConsumer() });

  assert.ok(
    botFindings.some(item => item.code === "binding_class_mismatch" && item.binding === "DISCORD_GATEWAY"),
    formatFindings(botFindings),
  );
  assert.ok(
    botFindings.some(item => item.code === "binding_class_mismatch" && item.binding === "EVENT_OBJECT"),
    formatFindings(botFindings),
  );
  assert.ok(
    botFindings.some(item => item.code === "binding_class_mismatch" && item.binding === "PREP_DRAFT"),
    formatFindings(botFindings),
  );

  const outputSwappedStack = Alchemy.Stack(
    "synthetic-output-classname-targets",
    {
      providers: Cloudflare.providers(),
      state: inMemoryState(),
    },
    Effect.gen(function* () {
      const worker = yield* Cloudflare.Worker("Bot", {
        name: "tiger-team",
        main: "./src/main.ts",
        env: {},
      });

      yield* worker.bind("SwappedDoLiteralOutput", {
        bindings: [{
          type: "durable_object_namespace",
          name: "EVENT_OBJECT",
          className: Output.literal("DiscordGateway"),
        }],
      });
      yield* worker.bind("SwappedWorkflowApplyOutput", {
        bindings: [{
          type: "workflow",
          name: "PREP_DRAFT",
          workflowName: "synthetic-prep-draft",
          className: Output.map(Output.literal("RaidReview"), prefix => `${prefix}Workflow`),
        }],
      });
      yield* worker.bind("UnresolvedDoClassName", {
        bindings: [{
          type: "durable_object_namespace",
          name: "DISCORD_GATEWAY",
          className: Output.fromEffect(Effect.succeed("EventObject")),
        }],
      });

      return { ok: true };
    }),
  );

  const outputSwappedBot = extractWorkerSnapshot(await evaluateStackOffline(outputSwappedStack, { stage: "prod" }), "Bot", "bot");
  const outputFindings = verifyWorkerBindings({ snapshot: outputSwappedBot, consumer: getBotEnvConsumer() });

  assert.ok(
    outputFindings.some(item => item.code === "binding_class_mismatch" && item.binding === "EVENT_OBJECT" && item.actual === "DiscordGateway"),
    formatFindings(outputFindings),
  );
  assert.ok(
    outputFindings.some(item => item.code === "binding_class_mismatch" && item.binding === "PREP_DRAFT" && item.actual === "RaidReviewWorkflow"),
    formatFindings(outputFindings),
  );
  assert.ok(
    outputFindings.some(item => item.code === "undecoded_binding" && item.binding === "DISCORD_GATEWAY"),
    formatFindings(outputFindings),
  );

  const genericEnvFile = path.join(REPO_ROOT, "tools/infra-contract/__synthetic_generic_env.ts");

  const genericEnvSource = `
import type * as cf from "@cloudflare/workers-types";
import type { DiscordGateway, EventObject, PrepDraftWorkflow } from "../../apps/bot/src/main.ts";
import type { PrepDraftParams } from "../../apps/bot/src/prep-draft-workflow.ts";

type BrandedDo<T> = T & cf.Rpc.DurableObjectBranded;

export interface GenericBotEnv {
  readonly DISCORD_GATEWAY: cf.DurableObjectNamespace<BrandedDo<InstanceType<typeof DiscordGateway>>>;
  readonly EVENT_OBJECT: cf.DurableObjectNamespace<BrandedDo<InstanceType<typeof EventObject>>>;
  readonly PREP_DRAFT: cf.Workflow<PrepDraftParams>;
  readonly PREP_DRAFT_CLASS: cf.Workflow<InstanceType<typeof PrepDraftWorkflow>>;
}
`;

  const genericProgram = createProgramForConfig(INFRA_TSCONFIG, [...BOT_ROOT_FILES, genericEnvFile], {
    overlayFiles: new Map([[genericEnvFile, genericEnvSource]]),
    oldProgram: getBotProgram(),
  });

  const genericSf = genericProgram.getSourceFile(genericEnvFile);

  assert.ok(genericSf !== undefined);
  assert.deepEqual(
    genericProgram.getSemanticDiagnostics(genericSf).map(d => ts.flattenDiagnosticMessageText(d.messageText, "\n")),
    [],
  );

  const genericConsumer = extractConsumerContract(genericProgram, {
    envFilePath: genericEnvFile,
    envTypeName: "GenericBotEnv",
    entryFilePath: BOT_MAIN,
  });

  const genericStack = Alchemy.Stack(
    "synthetic-generic-targets",
    {
      providers: Cloudflare.providers(),
      state: inMemoryState(),
    },
    Effect.gen(function* () {
      yield* Cloudflare.Worker("Bot", {
        name: "tiger-team",
        main: "./src/main.ts",
        env: {
          DISCORD_GATEWAY: Cloudflare.DurableObject("DiscordGateway", { className: "EventObject" }),
          EVENT_OBJECT: Cloudflare.DurableObject("EventObject", { className: "DiscordGateway" }),
          PREP_DRAFT: Cloudflare.Workflow("synthetic-prep-draft", { className: "RaidReviewWorkflow" }),
          PREP_DRAFT_CLASS: Cloudflare.Workflow("synthetic-prep-draft-class", { className: "RaidReviewWorkflow" }),
        },
      });

      return { ok: true };
    }),
  );

  const genericSnapshot = extractWorkerSnapshot(await evaluateStackOffline(genericStack, { stage: "prod" }), "Bot", "bot");
  const genericFindings = verifyWorkerBindings({ snapshot: genericSnapshot, consumer: genericConsumer });

  for (const binding of ["DISCORD_GATEWAY", "EVENT_OBJECT", "PREP_DRAFT", "PREP_DRAFT_CLASS"]) {
    assert.ok(
      genericFindings.some(item => item.code === "binding_class_mismatch" && item.binding === binding),
      `expected binding_class_mismatch for ${binding}\n${formatFindings(genericFindings)}`,
    );
  }

  const validGenericStack = Alchemy.Stack(
    "synthetic-generic-valid",
    {
      providers: Cloudflare.providers(),
      state: inMemoryState(),
    },
    Effect.gen(function* () {
      yield* Cloudflare.Worker("Bot", {
        name: "tiger-team",
        main: "./src/main.ts",
        env: {
          DISCORD_GATEWAY: Cloudflare.DurableObject("DiscordGateway", { className: "DiscordGateway" }),
          EVENT_OBJECT: Cloudflare.DurableObject("EventObject", { className: "EventObject" }),
          PREP_DRAFT: Cloudflare.Workflow("synthetic-prep-draft", { className: "PrepDraftWorkflow" }),
          PREP_DRAFT_CLASS: Cloudflare.Workflow("synthetic-prep-draft-class", { className: "PrepDraftWorkflow" }),
        },
      });

      return { ok: true };
    }),
  );

  const validGenericSnapshot = extractWorkerSnapshot(await evaluateStackOffline(validGenericStack, { stage: "prod" }), "Bot", "bot");

  assert.deepEqual(
    verifyWorkerBindings({ snapshot: validGenericSnapshot, consumer: genericConsumer }),
    [],
  );

  const agentConsumer = getAgentConsumer();

  const swappedAgentStack = Alchemy.Stack(
    "synthetic-swapped-agent-do",
    {
      providers: Cloudflare.providers(),
      state: inMemoryState(),
    },
    Effect.gen(function* () {
      yield* Cloudflare.Worker("PiAgent", {
        name: "tiger-team-pi",
        main: "./synthetic/worker.js",
        env: {
          CONVERSATIONS: Cloudflare.DurableObject("CONVERSATIONS", { className: "BotRun" }),
          BOT_RUNS: Cloudflare.DurableObject("BOT_RUNS", { className: "TigerConversation" }),
        },
      });

      return { ok: true };
    }),
  );

  const swappedAgent = extractWorkerSnapshot(await evaluateStackOffline(swappedAgentStack, { stage: "prod" }), "PiAgent", "agent");
  const agentFindings = verifyWorkerBindings({ snapshot: swappedAgent, consumer: agentConsumer });

  assert.ok(
    agentFindings.some(item => item.code === "binding_class_mismatch" && item.binding === "CONVERSATIONS"),
    formatFindings(agentFindings),
  );
  assert.ok(
    agentFindings.some(item => item.code === "binding_class_mismatch" && item.binding === "BOT_RUNS"),
    formatFindings(agentFindings),
  );
});

test("Bot static asset routing bypasses the Worker only for pure static assets and keeps dynamic routes worker-first", () => {
  assert.ok(Array.isArray(prodBot.runWorkerFirst), "Bot assets.runWorkerFirst must use explicit path rules");

  const rules = prodBot.runWorkerFirst;

  assert.equal(rules[0], "/*");

  const matchesGlob = (pattern: string, pathname: string): boolean => {
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/gu, "\\$&").replace(/\*/gu, ".*");

    return new RegExp(`^${escaped}$`, "u").test(pathname);
  };

  const runsWorkerFirst = (pathname: string): boolean => {
    const negative = rules.filter(rule => rule.startsWith("!/")).map(rule => rule.slice(1));

    if (negative.some(pattern => matchesGlob(pattern, pathname))) return false;

    return rules.filter(rule => rule.startsWith("/")).some(pattern => matchesGlob(pattern, pathname));
  };

  for (const staticPath of [
    "/_astro/events-app.test.js",
    "/fonts/Cinzel-Regular.woff2",
    "/images/hero-crest-440.webp",
    "/styles/site.test.css",
    "/favicon.ico",
    "/favicon.svg",
    "/favicon-32.png",
    "/apple-touch-icon.png",
    "/icon-512.png",
    "/og.png",
    "/robots.txt",
  ]) {
    assert.equal(runsWorkerFirst(staticPath), false, `${staticPath} should bypass the Worker`);
  }

  for (const workerPath of [
    "/",
    "/team",
    "/loot",
    "/apply",
    "/apply/submit",
    "/events",
    "/events.html",
    "/%65vents",
    "/events/report",
    "/events/api/session",
    "/events/api/reports/900000000000000045",
    "/activity",
    "/activity/favicon.svg/extra",
    "/public/roster.json",
    "/public/progress.json",
    "/public/loot.json",
    "/public/prized.json",
    "/data/roster.json",
    "/api/addon/latest",
    "/discord/callback",
    "/hooks/sentry",
    "/interactions",
    "/officers/addon",
  ]) {
    assert.equal(runsWorkerFirst(workerPath), true, `${workerPath} must run through the Worker first`);
  }
});

function extractAgentOverlayContract(overlayFiles: ReadonlyMap<string, string>) {
  const program = createProgramForConfig(AGENT_TSCONFIG, AGENT_ROOT_FILES, {
    overlayFiles,
    oldProgram: getAgentProgram(),
  });

  return {
    generatedTypes: extractAgentGeneratedTypes(program, AGENT_DTS),
    consumer: extractAgentConsumerContract(program, AGENT_DTS, AGENT_WORKER),
    implementedMethods: extractImplementedRpcMethods(program, AGENT_WORKER),
  };
}

test("scoped TS programs detect required bindings added in separate global or module augmentation files", async () => {
  const agentStack = await loadAgentStack(SYNTHETIC_AGENT_RELEASE);
  const agentProd = extractWorkerSnapshot(await evaluateStackOffline(agentStack, { stage: "prod", ...AGENT_SENTRY_CASE }), "PiAgent", "agent");
  const agentTest = extractWorkerSnapshot(await evaluateStackOffline(agentStack, { stage: "e2e-contract", ...AGENT_SENTRY_CASE }), "PiAgent", "agent");

  const extraAgentEnvFile = path.join(REPO_ROOT, "apps/agent/src/__synthetic_review_env.ts");

  const extraAgentEnvSource = [
    "export {};",
    "declare global {",
    "  interface Env {",
    "    readonly REVIEW_REQUIRED: string;",
    "  }",
    "}",
    "",
  ].join("\n");

  const augmentedAgent = extractAgentOverlayContract(new Map([[extraAgentEnvFile, extraAgentEnvSource]]));

  const augmentedAgentFindings = verifyAgentContract({
    config: agentConfig,
    generatedTypes: augmentedAgent.generatedTypes,
    consumer: augmentedAgent.consumer,
    rpcContract: {
      requiredMethods: getRequiredRpcMethods(),
      implementedMethods: augmentedAgent.implementedMethods,
    },
    prod: agentProd,
    test: agentTest,
    release: SYNTHETIC_AGENT_RELEASE,
    bundleMain: AGENT_BUNDLE_MAIN,
    botProdSnapshot: prodBot,
  });

  assert.ok(
    augmentedAgentFindings.some(item => item.code === "missing_required_binding" && item.stage === "prod" && item.binding === "REVIEW_REQUIRED"),
    formatFindings(augmentedAgentFindings),
  );
  assert.ok(
    augmentedAgentFindings.some(item => item.code === "missing_required_binding" && item.stage === "test" && item.binding === "REVIEW_REQUIRED"),
    formatFindings(augmentedAgentFindings),
  );

  const extraBotEnvFile = path.join(REPO_ROOT, "tools/infra-contract/__synthetic_bot_env_aug.ts");

  const extraBotEnvSource = [
    "export {};",
    'declare module "../../apps/bot/src/index.ts" {',
    "  interface Env {",
    "    readonly REVIEW_BOT_AUGMENTED: string;",
    "  }",
    "}",
    "",
  ].join("\n");

  const augmentedBotConsumer = extractConsumerContract(
    createProgramForConfig(INFRA_TSCONFIG, BOT_ROOT_FILES, {
      overlayFiles: new Map([[extraBotEnvFile, extraBotEnvSource]]),
      oldProgram: getBotProgram(),
    }),
    {
      envFilePath: BOT_INDEX,
      envTypeName: "Env",
      entryFilePath: BOT_MAIN,
    },
  );

  const augmentedBotFindings = verifyWorkerBindings({
    snapshot: prodBot,
    consumer: augmentedBotConsumer,
    allowedUndeclared: BOT_RETAINED_MIGRATION_STUBS,
    stageKindOverrides: new Map([["AI", ["ai"]]]),
  });

  assert.ok(
    augmentedBotFindings.some(item => item.code === "missing_required_binding" && item.binding === "REVIEW_BOT_AUGMENTED"),
    formatFindings(augmentedBotFindings),
  );
});

test("scoped TS programs preserve global Env declarations moved into separate declaration or source files", async () => {
  const agentStack = await loadAgentStack(SYNTHETIC_AGENT_RELEASE);
  const agentProd = extractWorkerSnapshot(await evaluateStackOffline(agentStack, { stage: "prod", ...AGENT_SENTRY_CASE }), "PiAgent", "agent");
  const agentTest = extractWorkerSnapshot(await evaluateStackOffline(agentStack, { stage: "e2e-contract", ...AGENT_SENTRY_CASE }), "PiAgent", "agent");

  const workerSource = readFileSync(AGENT_WORKER, "utf8");
  const globalEnvMatch = /declare global \{\n[\s\S]*?\n\}\n/u.exec(workerSource);

  assert.ok(globalEnvMatch !== null, "expected declare global Env block in apps/agent/src/worker.ts");

  const workerWithoutGlobalEnv = workerSource.replace(globalEnvMatch[0], "");
  const movedEnvSource = `import type { TelemetryEnv } from "@tiger/core/telemetry";\n\n${globalEnvMatch[0]}`;

  for (const movedFileName of ["__synthetic_sentry_env.d.ts", "__synthetic_sentry_env.ts"]) {
    const movedEnvFile = path.join(REPO_ROOT, "apps/agent/src", movedFileName);

    const movedAgent = extractAgentOverlayContract(new Map([
      [AGENT_WORKER, workerWithoutGlobalEnv],
      [movedEnvFile, movedEnvSource],
    ]));

    assert.equal(movedAgent.consumer.properties.get("SENTRY_ENVIRONMENT")?.required, true, movedFileName);
    assert.equal(movedAgent.consumer.properties.get("SENTRY_RELEASE")?.required, true, movedFileName);
    assert.equal(movedAgent.consumer.properties.has("SENTRY_DSN"), true, movedFileName);

    const movedFindings = verifyAgentContract({
      config: agentConfig,
      generatedTypes: movedAgent.generatedTypes,
      consumer: movedAgent.consumer,
      rpcContract: {
        requiredMethods: getRequiredRpcMethods(),
        implementedMethods: movedAgent.implementedMethods,
      },
      prod: agentProd,
      test: agentTest,
      release: SYNTHETIC_AGENT_RELEASE,
      bundleMain: AGENT_BUNDLE_MAIN,
      botProdSnapshot: prodBot,
    });

    assert.deepEqual(movedFindings, [], `${movedFileName}:\n${formatFindings(movedFindings)}`);
  }
});

test("scoped TS programs follow triple-slash reference directives in standalone source files", async () => {
  const agentStack = await loadAgentStack(SYNTHETIC_AGENT_RELEASE);
  const agentProd = extractWorkerSnapshot(await evaluateStackOffline(agentStack, { stage: "prod", ...AGENT_SENTRY_CASE }), "PiAgent", "agent");
  const agentTest = extractWorkerSnapshot(await evaluateStackOffline(agentStack, { stage: "e2e-contract", ...AGENT_SENTRY_CASE }), "PiAgent", "agent");

  const cases: readonly {
    readonly label: string;
    readonly binding: string;
    readonly overlayFiles: ReadonlyMap<string, string>;
  }[] = [
    {
      label: "reference path",
      binding: "REVIEW_REF_PATH_REQUIRED",
      overlayFiles: new Map([
        [
          path.join(REPO_ROOT, "apps/agent/src/__synthetic_ref_path_entry.ts"),
          '/// <reference path="../__synthetic_ref_path_env.d.ts" />\nexport {};\n',
        ],
        [
          path.join(REPO_ROOT, "apps/agent/__synthetic_ref_path_env.d.ts"),
          "interface Env {\n  readonly REVIEW_REF_PATH_REQUIRED: string;\n}\n",
        ],
      ]),
    },
    {
      label: "reference types",
      binding: "REVIEW_REF_TYPES_REQUIRED",
      overlayFiles: new Map([
        [
          path.join(REPO_ROOT, "apps/agent/src/__synthetic_ref_types_entry.ts"),
          '/// <reference types="__synthetic_env_types" />\nexport {};\n',
        ],
        [
          path.join(REPO_ROOT, "node_modules/@types/__synthetic_env_types/index.d.ts"),
          "interface Env {\n  readonly REVIEW_REF_TYPES_REQUIRED: string;\n}\n",
        ],
      ]),
    },
  ];

  for (const testCase of cases) {
    const referencedAgent = extractAgentOverlayContract(testCase.overlayFiles);

    const findings = verifyAgentContract({
      config: agentConfig,
      generatedTypes: referencedAgent.generatedTypes,
      consumer: referencedAgent.consumer,
      rpcContract: {
        requiredMethods: getRequiredRpcMethods(),
        implementedMethods: referencedAgent.implementedMethods,
      },
      prod: agentProd,
      test: agentTest,
      release: SYNTHETIC_AGENT_RELEASE,
      bundleMain: AGENT_BUNDLE_MAIN,
      botProdSnapshot: prodBot,
    });

    assert.ok(
      findings.some(item => item.code === "missing_required_binding" && item.stage === "prod" && item.binding === testCase.binding),
      `${testCase.label} (prod):\n${formatFindings(findings)}`,
    );
    assert.ok(
      findings.some(item => item.code === "missing_required_binding" && item.stage === "test" && item.binding === testCase.binding),
      `${testCase.label} (test):\n${formatFindings(findings)}`,
    );
  }
});

test("createProgramForConfig sees edited declarations on disk on the second call", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tiger-infra-ts-decl-"));

  try {
    const tsconfigPath = path.join(dir, "tsconfig.json");
    const entryPath = path.join(dir, "entry.ts");
    const localDtsPath = path.join(dir, "local.d.ts");
    const pkgDtsDir = path.join(dir, "node_modules", "synthetic-pkg");
    const pkgDtsPath = path.join(pkgDtsDir, "index.d.ts");

    mkdirSync(pkgDtsDir, { recursive: true });
    writeFileSync(
      tsconfigPath,
      JSON.stringify({
        compilerOptions: {
          target: "ES2023",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noEmit: true,
          types: [],
        },
        include: ["./**/*.ts"],
      }),
    );
    writeFileSync(localDtsPath, "declare const LOCAL_VAL: string;\n");
    writeFileSync(pkgDtsPath, "export declare const PKG_VAL: string;\n");
    writeFileSync(
      entryPath,
      [
        'import { PKG_VAL } from "synthetic-pkg";',
        "export const checkLocal: string = LOCAL_VAL;",
        "export const checkPkg: string = PKG_VAL;",
        "",
      ].join("\n"),
    );

    const firstProgram = createProgramForConfig(tsconfigPath);
    const firstEntrySf = firstProgram.getSourceFile(entryPath);

    assert.ok(firstEntrySf !== undefined);
    assert.deepEqual(firstProgram.getSemanticDiagnostics(firstEntrySf), []);

    writeFileSync(localDtsPath, "declare const LOCAL_VAL: number;\n");
    writeFileSync(pkgDtsPath, "export declare const PKG_VAL: number;\n");

    const secondProgram = createProgramForConfig(tsconfigPath);
    const secondEntrySf = secondProgram.getSourceFile(entryPath);

    assert.ok(secondEntrySf !== undefined);

    const secondCodes = secondProgram.getSemanticDiagnostics(secondEntrySf).map(d => d.code);

    assert.equal(
      secondCodes.filter(code => code === 2322).length,
      2,
      `expected two TS2322 errors after editing local and node_modules declarations, got: ${JSON.stringify(secondCodes)}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createProgramForConfig discovers newly added source files on disk on the second call", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tiger-infra-ts-added-"));

  try {
    const tsconfigPath = path.join(dir, "tsconfig.json");
    const entryPath = path.join(dir, "entry.ts");
    const addedPath = path.join(dir, "added.ts");

    writeFileSync(
      tsconfigPath,
      JSON.stringify({
        compilerOptions: {
          target: "ES2023",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noEmit: true,
          types: [],
        },
        include: ["./**/*.ts"],
      }),
    );
    writeFileSync(entryPath, "export const initialValue = 1;\n");

    const firstProgram = createProgramForConfig(tsconfigPath);

    assert.equal(firstProgram.getSourceFile(addedPath), undefined);

    writeFileSync(addedPath, "export const newlyAdded: number = 1;\n");

    const secondProgram = createProgramForConfig(tsconfigPath);

    assert.ok(secondProgram.getSourceFile(addedPath) !== undefined, "expected newly added source file to be discovered on second call");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createProgramForConfig honors explicit tsconfig files when applying declaration overlays", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tiger-infra-ts-files-"));

  try {
    const strictTsconfigPath = path.join(dir, "tsconfig.json");
    const strictEntryPath = path.join(dir, "entry.ts");
    const excludedOverlayDtsPath = path.join(dir, "excluded.d.ts");

    writeFileSync(
      strictTsconfigPath,
      JSON.stringify({
        compilerOptions: {
          target: "ES2023",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noEmit: true,
          types: [],
        },
        files: ["entry.ts"],
      }),
    );
    writeFileSync(strictEntryPath, "export const missingGlobal = EXCLUDED_OVERLAY_GLOBAL;\n");

    const overlayFiles = new Map([
      [excludedOverlayDtsPath, "declare const EXCLUDED_OVERLAY_GLOBAL: string;\n"],
    ]);

    for (const rootFiles of [undefined, [strictEntryPath]] as const) {
      const restrictedProgram = createProgramForConfig(strictTsconfigPath, rootFiles, { overlayFiles });
      const restrictedEntrySf = restrictedProgram.getSourceFile(strictEntryPath);

      assert.ok(restrictedEntrySf !== undefined);

      const restrictedCodes = restrictedProgram.getSemanticDiagnostics(restrictedEntrySf).map(d => d.code);

      assert.ok(
        restrictedCodes.includes(2304),
        `expected TS2304 when overlay .d.ts is excluded by tsconfig files (rootFiles=${String(rootFiles !== undefined)}), got: ${JSON.stringify(restrictedCodes)}`,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
