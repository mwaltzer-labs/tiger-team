import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { adopt } from "alchemy/AdoptPolicy";
import { Build } from "alchemy/Command";
import * as Output from "alchemy/Output";
import { Stack } from "alchemy/Stack";
import { fileURLToPath } from "node:url";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import type * as cf from "@cloudflare/workers-types";
import { CRAFT_SNAPSHOT_PREFIX } from "./src/domain/addon-sync.ts";
import type { PiBotService } from "@tiger/core/pi-bot";
import type { AssertAssignable, AssertNoViolations, BindingContractViolations, CheckedOutput } from "../../tools/infra-contract/types.ts";
import type { StandbyEnv, StandbyStub } from "./src/discord-standby.ts";
import type { E2eStageEnv } from "./src/e2e-stage.ts";
import type { EventObjectStub } from "./src/events-object.ts";
import type { Env as BotEnv } from "./src/index.ts";
import type * as BotMain from "./src/main.ts";
import type { PreparationEnv } from "./src/preparation-commands.ts";
import type { RaidJobEnv } from "./src/raid-jobs.ts";
import type { FakeEnv } from "./test/fake-discord/api.ts";
import type * as FakeDiscordWorker from "./test/fake-discord/worker.ts";
import { MEMBER_ROLE_SETTINGS } from "./test/member-role-fixtures.ts";
import { PROD_VARS } from "./prod-vars.ts";
import { requireTestStage } from "./test-stage.ts";
import { protectProduction } from "./protect-production.ts";
import { stageState } from "./stage-state.ts";
import { runtimeConfig } from "./runtime-config.ts";
import { googleCalendarInheritedBindings } from "./cartridges/google-calendar.infra.ts";
import { auctionHouseInheritedBindings } from "./cartridges/auction-house.infra.ts";
import { warcraftLogsInheritedBindings } from "./cartridges/warcraftlogs.infra.ts";
import { coreInheritedProductionSecrets, type PRODUCTION_SECRET_NAMES } from "./production-secrets.ts";
import { issueAlertWebhookProvider } from "./issue-alert-webhook-provider.ts";
import { sentryEnv } from "./sentry-env.ts";
import { BOT_BUNDLE, sentryDebugIds } from "./sentry-debug-id.ts";

const COMPATIBILITY = { date: "2026-09-01", flags: ["nodejs_compat"] };

function workersDevDomain(): string {
  const configured = process.env["WORKERS_DEV_DOMAIN"]?.trim();

  return configured && configured.length > 0 ? configured : "example.workers.dev";
}

function personalContactEnv(prod: boolean) {
  return Effect.gen(function* () {
    if (!prod) return {};
    const profile = Option.filter(yield* Config.option(Config.Redacted("DISCORD_PROFILE_CONTACT_ID")), value => Redacted.value(value) !== "");
    const alert = Option.filter(yield* Config.option(Config.Redacted("ALERT_DM_USER_ID")), value => Redacted.value(value) !== "");

    if (Option.isSome(profile) && Option.isSome(alert)) {
      return { DISCORD_PROFILE_CONTACT_ID: profile.value, ALERT_DM_USER_ID: alert.value };
    }

    if (Option.isSome(profile)) return { DISCORD_PROFILE_CONTACT_ID: profile.value };

    if (Option.isSome(alert)) return { ALERT_DM_USER_ID: alert.value };

    return {};
  });
}

const E2E_CHANNELS = {
  DISCORD_SURVEY_BOT_ROLE_ID: "400000000000000012",
  DISCORD_SURVEY_RESULTS_FORUM_ID: "300000000000000012",
  DISCORD_LIVE_PULLS_FORUM_ID: "300000000000000011",
  DISCORD_OFFICERS_CHANNEL_ID: "300000000000000003",
  DISCORD_CHIEF_OF_STAFF_CHANNEL_ID: "300000000000000003",
  DISCORD_PREP_CHANNEL_ID: "300000000000000004",
  DISCORD_RAID_LEADERSHIP_CHANNEL_ID: "300000000000000006",
  DISCORD_APPLICATION_ARCHIVE_CHANNEL_ID: "300000000000000009",
  DISCORD_PATCHBOT_CHANNEL_ID: "300000000000000010",
  DISCORD_RAID_SIGNUPS_CHANNEL_ID: "820000000000000001",
  DISCORD_LFG_CHANNEL_ID: "820000000000000005",
};

export default Alchemy.Stack(
  "tiger-team",
  {
    providers: issueAlertWebhookProvider.pipe(Layer.provideMerge(Cloudflare.providers())),
    state: stageState,
  },
  Effect.gen(function* () {
    const { stage } = yield* Stack;
    const prod = stage === "prod";
    const slug = prod ? stage : requireTestStage(stage);
    const named = (base: string) => (prod ? base : `${base}-${slug}`);

    const botName = named("tiger-team");

    const { siteRefresh: refresh, releaseId, buildVersion } = runtimeConfig();

    if (refresh && !releaseId) {
      throw new Error("Site refresh refused. It needs TIGER_TEAM_RELEASE_ID, the release ID of the first run.");
    }

    const release = releaseId ?? buildVersion;
    const workersDev = workersDevDomain();
    const workerOrigin = prod ? "https://tigerteam.gg" : `https://${botName}.${workersDev}`;

    const siteEnv: Record<string, string> = refresh
      ? { PUBLIC_WORKER_URL: workerOrigin, PUBLIC_DATA_REQUIRE_LIVE: "1", PUBLIC_EXPECTED_RELEASE: release }
      : {};

    const site = yield* Build("SiteBuild", {
      command: "npm run build",
      cwd: "../site",
      outdir: "dist",
      memo: false,
      env: siteEnv,
    });

    const db = yield* Cloudflare.D1.Database("Db", {
      name: named("tiger-team-db"),
      migrations: "../../packages/core/migrations",
    }).pipe(protectProduction);

    const files = yield* Cloudflare.R2.Bucket("Files", {
      name: named("tiger-team-files"),
      lifecycleRules: [{
        id: "expire-craft-snapshots",
        prefix: CRAFT_SNAPSHOT_PREFIX,
        deleteObjectsTransition: { condition: { type: "Age", maxAge: 24 * 60 * 60 } },
      }],
    }).pipe(protectProduction);

    const jobs = yield* Cloudflare.Queues.Queue("Jobs", { name: named("tiger-team-jobs") });
    const deadJobs = yield* Cloudflare.Queues.Queue("DeadJobs", { name: named("tiger-team-jobs-dlq") });

    const fake = prod
      ? undefined
      : yield* Cloudflare.Worker("FakeDiscord", {
        name: named("tiger-team-fake-discord"),
        main: "./test/fake-discord/worker.ts",
        compatibility: COMPATIBILITY,
        env: {
          ...MEMBER_ROLE_SETTINGS,
          FAKE_DB: yield* Cloudflare.D1.Database("FakeDiscordDb", { migrations: "./test/fake-discord/migrations" }),
        },
      });

    const alertSecret = yield* Alchemy.makeRandom("AlertWebhookSecret");

    const aiRelayServiceId = process.env["TIGER_TEAM_AI_RELAY_SERVICE_ID"]?.trim();

    const aiRelay = aiRelayServiceId
      ? { AI_RELAY: Cloudflare.VpcService.VpcService.lookup({ serviceId: aiRelayServiceId }) }
      : undefined;

    const stageEnv = fake === undefined
      ? {
        ...PROD_VARS,
        AGENT_USAGE_REPORT: "on",
        AI: Cloudflare.Workers.AI(),
        ...aiRelay,
        BROWSER: Cloudflare.Workers.Browser(),
        ALERT_WEBHOOK_SECRET: alertSecret,
      }
      : {
        ...PROD_VARS,
        DISCORD_STANDBY: "off",
        DISCORD_ACTIVITY_MODE: "disabled",
        WEB_SEARCH_GATEWAY_NAME: "synthetic-web-search",
        ...E2E_CHANNELS,
        ...MEMBER_ROLE_SETTINGS,
        DISCORD_PROFILE_CONTACT_ID: "400000000000000099",
        PUBLIC_SITE_ORIGIN: `https://${botName}.${workersDev}`,
        AI: Cloudflare.WorkerEntrypoint(fake, "FakeAi"),
        DISCORD_FAKE: fake,
        DISCORD_BOT_TOKEN: Redacted.make("local-test-token"),
        DISCORD_CLIENT_SECRET: Redacted.make("local-test-client"),
        DISCORD_PUBLIC_KEY: Config.String("E2E_DISCORD_PUBLIC_KEY"),
        FORM_SECRET: Redacted.make("local-test-form-secret-at-least-32-chars"),
        E2E_KEY: Config.Redacted("E2E_KEY"),
        DISCORD_MENTION_HOOK_SECRET: Redacted.make("local-test-mention-hook-secret"),
        GIPHY_API_KEY: Redacted.make("local-test-giphy-key"),
        KLIPY_API_KEY: Redacted.make("local-test-klipy-key"),
        E2E_FAST_WORKFLOW: "true",
      };

    const sentry = yield* sentryEnv("SENTRY_BOT_DSN", stage, release);
    const personalContacts = yield* personalContactEnv(prod);

    const bot = yield* Cloudflare.Worker("Bot", {
      name: botName,
      main: "./src/main.ts",
      compatibility: COMPATIBILITY,
      build: {
        input: { plugins: [sentryDebugIds()] },
        output: prod ? { dir: fileURLToPath(BOT_BUNDLE), cleanDir: true } : {},
      },
      workersDev: { enabled: true, previewsEnabled: false },
      observability: { enabled: true, issues: { enabled: prod }, redactQueryString: true, logs: { enabled: true, invocationLogs: true } },
      domain: prod ? { name: "tigerteam.gg", aliases: ["www.tigerteam.gg"] } : null,
      assets: {
        directory: site.outdir,
        htmlHandling: "auto-trailing-slash",
        notFoundHandling: "404-page",
        runWorkerFirst: [
          "/*",
          "!/_astro/*",
          "!/fonts/*",
          "!/images/*",
          "!/styles/*",
          "!/favicon*",
          "!/apple-touch-icon.png",
          "!/icon-512.png",
          "!/og.png",
          "!/robots.txt",
        ],
      },
      crons: prod ? ["* * * * *"] : [],
      env: {
        ...stageEnv,
        ...sentry,
        ...personalContacts,
        RELEASE_ID: release,
        DB: db,
        FILES: files,
        AH_FILES: files,
        CRAFT_FILES: files,
        TICK_STATE: files,
        JOBS: jobs,
        JOBS_DLQ_NAME: deadJobs.queueName,
        FUNNEL: Cloudflare.AnalyticsEngine.Dataset("ApplyFunnel", { dataset: named("tiger_team_apply_funnel").replaceAll("-", "_") }),
        RAID_REVIEW: Cloudflare.Workflow(named("tiger-team-raid-review"), { className: "RaidReviewWorkflow" }),
        PREP_DRAFT: Cloudflare.Workflow(named("tiger-team-prep-draft"), { className: "PrepDraftWorkflow" }),
        PROPOSAL_EXECUTION: Cloudflare.DurableObject("ProposalExecution", { className: "ProposalExecution" }),
        CLARIFICATION: Cloudflare.DurableObject("Clarification", { className: "Clarification" }),
        DISCORD_GATEWAY: Cloudflare.DurableObject("DiscordGateway", { className: "DiscordGateway" }),
        EVENT_OBJECT: Cloudflare.DurableObject("EventObject", { className: "EventObject" }),
      },
    }).pipe(protectProduction);

    if (prod) {
      yield* bot.bind("ExistingApplicationSecrets", { bindings: coreInheritedProductionSecrets() });
      const calendarBindings = googleCalendarInheritedBindings();

      if (calendarBindings.length > 0) {
        yield* bot.bind("GoogleCalendarSecrets", { bindings: calendarBindings });
      }

      const auctionHouseBindings = auctionHouseInheritedBindings();

      if (auctionHouseBindings.length > 0) {
        yield* bot.bind("AuctionHouseSecrets", { bindings: auctionHouseBindings });
      }

      const warcraftLogsBindings = warcraftLogsInheritedBindings();

      if (warcraftLogsBindings.length > 0) {
        yield* bot.bind("WarcraftLogsSecrets", { bindings: warcraftLogsBindings });
      }

      yield* bot.bind("PiAgentBinding", { bindings: [{ type: "service", name: "PI_AGENT", service: "tiger-team-pi" }] });
    }

    yield* Cloudflare.Queues.Consumer("JobsConsumer", {
      queueId: jobs.queueId,
      scriptName: bot.workerName,
      deadLetterQueue: deadJobs.queueName,
      settings: { batchSize: 1, maxWaitTimeMs: 5_000, maxRetries: 5 },
    });
    yield* Cloudflare.Queues.Consumer("DeadJobsConsumer", {
      queueId: deadJobs.queueId,
      scriptName: bot.workerName,
      settings: { batchSize: 1, maxRetries: 2 },
    });

    if (prod) {
      const alertWebhook = yield* Cloudflare.Alerting.NotificationWebhook("IssueAlertWebhook", {
        name: "tiger-team issue alerts",
        url: Output.interpolate`${bot.url}/hooks/cloudflare-alert`,
        secret: alertSecret,
      });

      const alertPolicy = yield* Cloudflare.Alerting.NotificationPolicy("IssueAlertPolicy", {
        name: "tiger-team issues",
        // SAFETY: the API accepts any alert type string; Alchemy's list predates Workers Issues.
        alertType: "workers_observability_real_time_issue" as Cloudflare.Alerting.AlertType,
        enabled: true,
        mechanisms: { webhooks: [{ id: alertWebhook.webhookId }] },
      });

      yield* Cloudflare.Workers.IssueAutomation("IssueAlertAutomation", {
        name: "tiger-team alerts to GM DM",
        policyId: alertPolicy.policyId,
        service: botName,
        afterOccurrences: 1,
        enabled: true,
      }).pipe(adopt(true));
    }

    type BotSharedEnv = NonNullable<(typeof bot)["Props"]["env"]> & { readonly ASSETS: cf.Fetcher };

    type BotProdStageEnv = Extract<typeof stageEnv, { readonly AGENT_USAGE_REPORT: string }>;

    type BotTestStageEnv = Extract<typeof stageEnv, { readonly E2E_FAST_WORKFLOW: string }>;

    type BotInheritedSecrets = Readonly<Record<(typeof PRODUCTION_SECRET_NAMES)[number], string>>;

    type BotSentryBindings = typeof sentry;

    type BotPersonalContactBindings = typeof personalContacts;

    type BotProdEnv = BotSharedEnv & BotProdStageEnv & BotInheritedSecrets & { readonly PI_AGENT: PiBotService };

    type BotTestEnv = BotSharedEnv & BotTestStageEnv;

    type FakeDiscordEnv = NonNullable<NonNullable<typeof fake>["Props"]["env"]>;

    type RetainedMigrationStubs = "PROPOSAL_EXECUTION" | "CLARIFICATION" | "RAID_REVIEW";

    type BotStackOutput = {
      readonly url: Output.Output<string, never>;
      readonly fakeDiscordUrl: Output.Output<string, never> | undefined;
    };

    type BotTestTargetEnv = BotEnv & E2eStageEnv & Required<Pick<E2eStageEnv, "DISCORD_FAKE" | "E2E_KEY">>;

    type BotContractCheck = readonly [
      AssertNoViolations<BindingContractViolations<BotProdEnv, BotEnv, RetainedMigrationStubs>>,
      AssertNoViolations<BindingContractViolations<BotTestEnv, BotTestTargetEnv, RetainedMigrationStubs>>,
      AssertNoViolations<BindingContractViolations<BotSentryBindings, Partial<BotEnv>>>,
      AssertNoViolations<BindingContractViolations<BotPersonalContactBindings, Partial<BotEnv>>>,
      AssertAssignable<RaidJobEnv, BotEnv>,
      AssertAssignable<StandbyEnv, BotEnv>,
      AssertAssignable<PreparationEnv, BotEnv>,
      AssertAssignable<
        keyof typeof BotMain,
        "RaidReviewWorkflow" | "PrepDraftWorkflow" | "ProposalExecution" | "Clarification" | "DiscordGateway" | "EventObject"
      >,
      AssertAssignable<StandbyStub, InstanceType<typeof BotMain.DiscordGateway>>,
      AssertAssignable<Required<EventObjectStub>, InstanceType<typeof BotMain.EventObject>>,
      AssertNoViolations<BindingContractViolations<FakeDiscordEnv, FakeEnv, "DISCORD_GUILD_ID">>,
      AssertAssignable<keyof typeof FakeDiscordWorker, "FakeAi">,
    ];

    return {
      url: bot.url.as<string>(),
      fakeDiscordUrl: fake === undefined ? undefined : fake.url.as<string>(),
    } satisfies CheckedOutput<BotStackOutput, BotContractCheck>;
  }),
);
