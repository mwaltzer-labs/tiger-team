import path from "node:path";
import { fileURLToPath } from "node:url";
import type ts from "typescript";
import type { ConfiguredStack } from "alchemy/Stack";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { AGENT_CONFIG, agentBundle } from "../../apps/agent/scripts/agent-config.ts";
import BotStack from "../../apps/bot/alchemy.run.ts";
import {
  AGENT_EVAL_SECRET_NAMES,
  BLIZZARD_SECRET_NAMES,
  GOOGLE_CALENDAR_SECRET_NAMES,
  INCIDENT_FIXER_SECRET_NAMES,
  PRODUCTION_SECRET_NAMES,
  WARCRAFT_LOGS_SECRET_NAMES,
  productionSecretNames,
} from "../../apps/bot/production-secrets.ts";
import { evaluateStackOffline, extractWorkerSnapshot } from "./alchemy-extract.ts";
import {
  formatFindings,
  verifyAgentContract,
  verifyBotSecretContract,
  verifyBotStagePolicy,
  verifyFakeEntrypoints,
  verifyUnconditionalBindingSymmetry,
  verifyWorkerBindings,
  type DriftFinding,
} from "./model.ts";
import {
  agentConfigSnapshot,
  createProgramForConfig,
  extractAgentConsumerContract,
  extractAgentGeneratedTypes,
  extractConsumerContract,
  extractImplementedRpcMethods,
  extractRequiredRpcMethods,
  mergeConsumerContracts,
} from "./ts-extract.ts";

export const BOT_RETAINED_MIGRATION_STUBS: ReadonlySet<string> = new Set([
  "PROPOSAL_EXECUTION",
  "RAID_REVIEW",
  "CLARIFICATION",
]);

export const ALL_PROTECTED_BOT_SECRETS: readonly string[] = [
  ...PRODUCTION_SECRET_NAMES,
  ...AGENT_EVAL_SECRET_NAMES,
  ...GOOGLE_CALENDAR_SECRET_NAMES,
  ...WARCRAFT_LOGS_SECRET_NAMES,
  ...BLIZZARD_SECRET_NAMES,
  ...INCIDENT_FIXER_SECRET_NAMES,
];

export const SYNTHETIC_AGENT_RELEASE = "synthetic-agent-release";

export const AGENT_BUNDLE_MAIN = fileURLToPath(new URL("worker.js", agentBundle));

export const ALL_BOT_FEATURE_FLAGS = {
  TIGER_TEAM_AGENT_EVAL: "1",
  TIGER_TEAM_GOOGLE_CALENDAR: "1",
  TIGER_TEAM_WARCRAFT_LOGS: "1",
  TIGER_TEAM_BLIZZARD_AH: "1",
  TIGER_TEAM_INCIDENT_FIXER: "1",
} as const;

export const BOT_ALL_FLAGS_CASE = {
  processEnv: ALL_BOT_FEATURE_FLAGS,
  config: {
    SENTRY_BOT_DSN: "https://synthetic@o0.ingest.sentry.io/1",
    SENTRY_WEBHOOK_SECRET: "synthetic-webhook-secret",
    DISCORD_PROFILE_CONTACT_ID: "100000000000000001",
    ALERT_DM_USER_ID: "100000000000000002",
  },
} as const;

export const AGENT_SENTRY_CASE = {
  config: {
    SENTRY_AGENT_DSN: "https://synthetic@o0.ingest.sentry.io/2",
    SENTRY_WEBHOOK_SECRET: "synthetic-webhook-secret",
  },
  processEnv: { TIGER_TEAM_INCIDENT_FIXER: "1" },
} as const;

const decodeAgentStackModule = Schema.decodeUnknownSync(Schema.Struct({
  piAgentStack: Schema.declare((value): value is (release: Effect.Effect<string>) => ConfiguredStack<unknown, unknown> => Predicate.isFunction(value)),
}));

const decodeConfiguredStack = Schema.decodeUnknownSync(
  Schema.declare((value): value is ConfiguredStack<unknown, unknown> => Effect.isEffect(value)),
);

export async function loadAgentStack(release: string): Promise<ConfiguredStack<unknown, unknown>> {
  const agentStackModule: unknown = await import(new URL("../../apps/agent/alchemy.run.ts", import.meta.url).href);

  return decodeConfiguredStack(decodeAgentStackModule(agentStackModule).piAgentStack(Effect.succeed(release)));
}

interface InfraContractReport {
  readonly ok: boolean;
  readonly findings: readonly DriftFinding[];
  readonly summary: {
    readonly botProdBindings: number;
    readonly botAllFlagsProdBindings: number;
    readonly botTestBindings: number;
    readonly fakeDiscordBindings: number;
    readonly agentProdBindings: number;
    readonly agentTestBindings: number;
  };
}

export function botContractRootFiles(repoRoot: string): readonly string[] {
  const root = path.resolve(repoRoot);

  return [
    path.join(root, "apps/bot/src/cloudflare-workflows.d.ts"),
    path.join(root, "apps/bot/src/index.ts"),
    path.join(root, "apps/bot/src/main.ts"),
    path.join(root, "apps/bot/src/e2e-stage.ts"),
    path.join(root, "apps/bot/test/fake-discord/api.ts"),
    path.join(root, "apps/bot/test/fake-discord/worker.ts"),
    path.join(root, "packages/core/src/pi-bot.ts"),
  ];
}

export function agentContractRootFiles(repoRoot: string): readonly string[] {
  const root = path.resolve(repoRoot);

  return [
    path.join(root, "apps/agent/worker-configuration.d.ts"),
    path.join(root, "apps/agent/src/worker.ts"),
  ];
}

interface InfraContractCheckOptions {
  readonly getBotProgram?: () => ts.Program;
  readonly getAgentProgram?: () => ts.Program;
}

function extractBotContracts(root: string, getBotProgram?: () => ts.Program) {
  let botProgram: ts.Program | undefined = getBotProgram !== undefined
    ? getBotProgram()
    : createProgramForConfig(
        path.join(root, "tools/infra-contract/tsconfig.json"),
        botContractRootFiles(root),
      );

  const botEnvConsumer = extractConsumerContract(botProgram, {
    envFilePath: path.join(root, "apps/bot/src/index.ts"),
    envTypeName: "Env",
    entryFilePath: path.join(root, "apps/bot/src/main.ts"),
  });

  const botE2eConsumer = extractConsumerContract(botProgram, {
    envFilePath: path.join(root, "apps/bot/src/e2e-stage.ts"),
    envTypeName: "E2eStageEnv",
    entryFilePath: path.join(root, "apps/bot/src/main.ts"),
  });

  const fakeConsumer = extractConsumerContract(botProgram, {
    envFilePath: path.join(root, "apps/bot/test/fake-discord/api.ts"),
    envTypeName: "FakeEnv",
    entryFilePath: path.join(root, "apps/bot/test/fake-discord/worker.ts"),
  });

  const requiredRpcMethods = extractRequiredRpcMethods(botProgram, path.join(root, "packages/core/src/pi-bot.ts"));
  botProgram = undefined;

  return {
    botEnvConsumer,
    botTestConsumer: mergeConsumerContracts([botEnvConsumer, botE2eConsumer]),
    fakeConsumer,
    requiredRpcMethods,
  };
}

function extractAgentContracts(root: string, getAgentProgram?: () => ts.Program) {
  const agentProgram = getAgentProgram !== undefined
    ? getAgentProgram()
    : createProgramForConfig(
        path.join(root, "apps/agent/tsconfig.json"),
        agentContractRootFiles(root),
      );

  const dtsPath = path.join(root, "apps/agent/worker-configuration.d.ts");
  const workerPath = path.join(root, "apps/agent/src/worker.ts");

  return {
    agentConsumer: extractAgentConsumerContract(agentProgram, dtsPath, workerPath),
    agentGeneratedTypes: extractAgentGeneratedTypes(agentProgram, dtsPath),
    implementedRpcMethods: extractImplementedRpcMethods(agentProgram, workerPath),
  };
}

export async function runInfraContractCheck(
  repoRoot: string,
  options?: InfraContractCheckOptions,
): Promise<InfraContractReport> {
  const root = path.resolve(repoRoot);
  const { botEnvConsumer, botTestConsumer, fakeConsumer, requiredRpcMethods } = extractBotContracts(root, options?.getBotProgram);
  const { agentConsumer, agentGeneratedTypes, implementedRpcMethods } = extractAgentContracts(root, options?.getAgentProgram);

  const agentConfig = agentConfigSnapshot(AGENT_CONFIG);

  const rpcContract = {
    requiredMethods: requiredRpcMethods,
    implementedMethods: implementedRpcMethods,
  };

  const prodStack = await evaluateStackOffline(BotStack, { stage: "prod" });
  const allFlagsProdStack = await evaluateStackOffline(BotStack, { stage: "prod", ...BOT_ALL_FLAGS_CASE });

  const testStack = await evaluateStackOffline(BotStack, {
    stage: "e2e-contract",
    config: { E2E_KEY: "synthetic-e2e-key", E2E_DISCORD_PUBLIC_KEY: "00" },
  });

  const prodBot = extractWorkerSnapshot(prodStack, "Bot", "bot");
  const allFlagsProdBot = extractWorkerSnapshot(allFlagsProdStack, "Bot", "bot");
  const testBot = extractWorkerSnapshot(testStack, "Bot", "bot");
  const fakeDiscord = extractWorkerSnapshot(testStack, "FakeDiscord", "fake-discord");

  const agentStack = await loadAgentStack(SYNTHETIC_AGENT_RELEASE);
  const agentProdStack = await evaluateStackOffline(agentStack, { stage: "prod", ...AGENT_SENTRY_CASE });
  const agentTestStack = await evaluateStackOffline(agentStack, { stage: "e2e-contract", ...AGENT_SENTRY_CASE });
  const agentProd = extractWorkerSnapshot(agentProdStack, "PiAgent", "agent");
  const agentTest = extractWorkerSnapshot(agentTestStack, "PiAgent", "agent");

  const findings: DriftFinding[] = [
    ...verifyWorkerBindings({
      snapshot: prodBot,
      consumer: botEnvConsumer,
      allowedUndeclared: BOT_RETAINED_MIGRATION_STUBS,
      stageKindOverrides: new Map([["AI", ["ai"]]]),
    }),
    ...verifyWorkerBindings({
      snapshot: allFlagsProdBot,
      consumer: botEnvConsumer,
      allowedUndeclared: BOT_RETAINED_MIGRATION_STUBS,
      stageKindOverrides: new Map([["AI", ["ai"]]]),
    }),
    ...verifyWorkerBindings({
      snapshot: testBot,
      consumer: botTestConsumer,
      allowedUndeclared: BOT_RETAINED_MIGRATION_STUBS,
      stageKindOverrides: new Map([["AI", ["service"]]]),
    }),
    ...verifyWorkerBindings({
      snapshot: fakeDiscord,
      consumer: fakeConsumer,
      allowedUndeclared: new Set(["DISCORD_GUILD_ID"]),
    }),
    ...verifyFakeEntrypoints(testBot, fakeConsumer),
    ...verifyUnconditionalBindingSymmetry({
      prod: prodBot,
      test: testBot,
      consumer: botEnvConsumer,
      allowedUndeclared: BOT_RETAINED_MIGRATION_STUBS,
    }),
    ...verifyBotStagePolicy({ prod: prodBot, test: testBot }),
    ...verifyBotSecretContract({
      snapshot: prodBot,
      expectedInherited: productionSecretNames({}),
      allProtectedNames: ALL_PROTECTED_BOT_SECRETS,
      consumer: botEnvConsumer,
    }),
    ...verifyBotSecretContract({
      snapshot: allFlagsProdBot,
      expectedInherited: productionSecretNames(ALL_BOT_FEATURE_FLAGS),
      allProtectedNames: ALL_PROTECTED_BOT_SECRETS,
      consumer: botEnvConsumer,
    }),
    ...verifyAgentContract({
      config: agentConfig,
      generatedTypes: agentGeneratedTypes,
      consumer: agentConsumer,
      rpcContract,
      prod: agentProd,
      test: agentTest,
      release: SYNTHETIC_AGENT_RELEASE,
      bundleMain: AGENT_BUNDLE_MAIN,
      botProdSnapshot: prodBot,
    }),
  ];

  return {
    ok: findings.length === 0,
    findings,
    summary: {
      botProdBindings: prodBot.bindings.size,
      botAllFlagsProdBindings: allFlagsProdBot.bindings.size,
      botTestBindings: testBot.bindings.size,
      fakeDiscordBindings: fakeDiscord.bindings.size,
      agentProdBindings: agentProd.bindings.size,
      agentTestBindings: agentTest.bindings.size,
    },
  };
}

function isMainModule(): boolean {
  const invoked = process.argv[1];

  return invoked !== undefined && path.resolve(invoked) === fileURLToPath(import.meta.url);
}

if (isMainModule()) {
  const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
  const report = await runInfraContractCheck(repoRoot);

  if (!report.ok) {
    console.error(formatFindings(report.findings));
    process.exitCode = 1;
  } else {
    console.log(JSON.stringify({ ok: true, ...report.summary }));
  }
}
